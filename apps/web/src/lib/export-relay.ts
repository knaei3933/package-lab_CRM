/**
 * P7 csv (L4-web): what the CSV relay does when its upstream (the API) fails while a file is streaming, or
 * when the browser stops reading.
 *
 * Why this exists. A route handler hands Next a Response; Next copies its body to the socket with
 * `pipeToNodeResponse`, whose write waits for the socket's 'drain' (or 'close') before it looks at anything
 * else — and a stream that is errored while a write is in flight is not aborted until that write settles.
 * So a client that has stopped reading keeps (a) its connection and (b) the several MB the kernel and Node
 * have buffered for it, even after the API side has failed and the relay's own stream has errored: the
 * response is torn down only when the client reads or goes away. `controller.error()` alone does not close it
 * (measured against Next 15.5: logs-fix4/exp-*.log).
 *
 * What it does about it. The relay marks its Response with an internal header carrying a random id; a small
 * wrapper around ServerResponse (installed once, here) swallows that header and remembers the response under
 * the id. When the upstream read fails, or the client takes nothing for `relayStallMs()`, the relay destroys
 * that response — the connection is closed at once and the buffered bytes are released — and cancels the
 * upstream read, so the API frees its snapshot and slot too. If the capture does not work (a Next change that
 * no longer sets headers through appendHeader/setHeader), the stream is still errored: the behaviour falls back
 * to what it was before (closed when the client next reads), never to anything worse. A test drives Next's own
 * `sendResponse`, so such a change is noticed by the test suite.
 */
import { randomUUID } from 'node:crypto';
import http from 'node:http';

export const RELAY_ID_HEADER = 'x-kanei-export-relay-id';
/** The relay gives a client that takes nothing for this long up (the API's own idle limit is 300 s; a browser that has paused the download for a minute is cut). */
export const DEFAULT_RELAY_STALL_MS = 60_000;

const REGISTRY = Symbol.for('kanei.exportRelay.responses');
const PATCHED = Symbol.for('kanei.exportRelay.patched');
type Registry = Map<string, http.ServerResponse>;
const globals = globalThis as unknown as Record<symbol, unknown>;

function responses(): Registry {
  return (globals[REGISTRY] ??= new Map<string, http.ServerResponse>()) as Registry;
}

/** KANEI_EXPORT_RELAY_STALL_MS (positive integer, milliseconds) or 60000. */
export function relayStallMs(env: Readonly<Record<string, string | undefined>> = process.env): number {
  const raw = env.KANEI_EXPORT_RELAY_STALL_MS;
  return raw !== undefined && /^[1-9][0-9]{0,8}$/.test(raw) ? Number(raw) : DEFAULT_RELAY_STALL_MS;
}

/** Wraps ServerResponse.appendHeader/setHeader once: the relay's id header is remembered, never sent. */
export function installRelayCapture(): void {
  const proto = http.ServerResponse.prototype as unknown as Record<symbol | string, unknown>;
  if (proto[PATCHED] === true) return;
  proto[PATCHED] = true;
  for (const method of ['appendHeader', 'setHeader'] as const) {
    const original = proto[method] as ((this: http.ServerResponse, name: string, value: unknown) => unknown) | undefined;
    if (typeof original !== 'function') continue;
    proto[method] = function patched(this: http.ServerResponse, name: string, value: unknown) {
      if (typeof name === 'string' && name.toLowerCase() === RELAY_ID_HEADER) {
        const id = String(Array.isArray(value) ? value[0] : value);
        responses().set(id, this);
        this.once('close', () => responses().delete(id));
        return this;
      }
      return original.call(this, name, value);
    };
  }
}

/** Closes the client connection of the relay response `id` (if Next has started it). Returns whether it was found. */
export function destroyRelayConnection(id: string, reason: Error): boolean {
  const response = responses().get(id);
  if (response === undefined) return false;
  responses().delete(id);
  response.destroy(reason);
  return true;
}

export function newRelayId(): string {
  return randomUUID();
}

/**
 * The upstream body as the relay's answer: the same bytes, plus the teardowns above.
 * - the upstream read fails while the client is reading → the stream errors and the client connection is
 *   destroyed at once (Next would also tear this case down, but not the next one);
 * - the client takes nothing for `stallMs` (a chunk waits in the queue, `pull` is not called) → the upstream
 *   read is cancelled and the client connection is destroyed — whether or not the upstream is still alive.
 *   The timer runs only while a chunk waits for the client, never while the API is slow to produce the next one;
 * - the client goes away → the upstream read is cancelled.
 * A failure of the upstream while the client is NOT reading cannot be seen sooner: with the queue full the
 * socket to the API is paused and Node does not read its close (measured: logs-fix4/exp-*.log), so the stall
 * limit is what ends that case — within `stallMs`, not at the client's convenience.
 */
export function guardRelayBody(
  upstream: ReadableStream<Uint8Array>,
  options: { id: string; stallMs: number }
): ReadableStream<Uint8Array> {
  const reader = upstream.getReader();
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let ended = false;
  const stopTimer = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const fail = (error: unknown, cancelUpstream: boolean) => {
    if (ended) return;
    ended = true;
    stopTimer();
    const reason = error instanceof Error ? error : new Error(String(error));
    if (cancelUpstream) void reader.cancel(reason).catch(() => undefined);
    controllerRef?.error(reason);
    destroyRelayConnection(options.id, reason);
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      // If the upstream stream errors by itself (not only on a read), act on it at once.
      reader.closed.then(() => undefined, (error: unknown) => fail(error, false));
    },
    async pull(controller) {
      stopTimer(); // the client took the previous chunk
      try {
        const { done, value } = await reader.read();
        if (ended) return;
        if (done) {
          ended = true;
          controller.close();
          return;
        }
        controller.enqueue(value);
        timer = setTimeout(() => fail(new Error('export relay: the client stopped reading'), true), options.stallMs);
      } catch (error) {
        fail(error, false);
      }
    },
    cancel(reason) {
      ended = true;
      stopTimer();
      return reader.cancel(reason);
    }
  });
}
