import http from 'node:http';
import net from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RELAY_STALL_MS, relayStallMs } from '../apps/web/src/lib/export-relay.js';
import type { AddressInfo } from 'node:net';

/**
 * L4-web: the CSV relay and the client connection. The relay's Response goes through Next's own
 * `sendResponse` (the code that copies a route handler's Response to the socket), against a real HTTP server
 * and a stand-in API, so what is measured is what Next really does: a client that does not read keeps its
 * connection — and the bytes buffered for it — unless the relay closes it itself.
 */
const state = vi.hoisted(() => ({ apiBase: '' }));
vi.mock('../apps/web/src/lib/api.js', () => ({
  SESSION_COOKIE: 'kanei_mvp_session',
  get apiBaseUrl() { return state.apiBase; },
  apiTimeoutMs: () => 10_000,
  readSessionToken: async () => 'tok-relay'
}));
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined }) }));

const PROJECT = '01a21130-0000-7000-8000-000000000001';
const CHUNK = Buffer.alloc(65536, 0x78);

interface Fixture {
  apiPort: number;
  webPort: number;
  apiRequests: http.IncomingMessage[];
  apiSockets: net.Socket[];
  webSockets: net.Socket[];
  upstreamBytes: () => number;
  close: () => Promise<void>;
}

/** A stand-in API: streams `totalMb` of chunked CSV; `failAfterMs` drops its connection mid-file. */
async function fixture(options: { totalMb: number; failAfterMs?: number; paceMs?: number; routePath: string }): Promise<Fixture> {
  const apiRequests: http.IncomingMessage[] = [];
  const apiSockets: net.Socket[] = [];
  let upstream = 0;
  const api = http.createServer((request, response) => {
    apiRequests.push(request);
    response.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="fake.csv"', 'transfer-encoding': 'chunked' });
    let sent = 0;
    const pump = () => {
      while (sent < options.totalMb * 1024 * 1024) {
        const ok = response.write(CHUNK);
        sent += CHUNK.length;
        upstream += CHUNK.length;
        if (options.paceMs !== undefined) { setTimeout(pump, options.paceMs); return; }
        if (!ok) { response.once('drain', pump); return; }
      }
      response.end();
    };
    pump();
    if (options.failAfterMs !== undefined) setTimeout(() => response.socket?.destroy(), options.failAfterMs);
  });
  api.on('connection', (socket) => { apiSockets.push(socket); socket.on('error', () => undefined); });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', () => resolve()));
  const apiPort = (api.address() as AddressInfo).port;
  state.apiBase = `http://127.0.0.1:${apiPort}`;

  const { GET } = await import('../apps/web/src/app/api/exports/[kind]/route.js');
  const { sendResponse } = await import('next/dist/server/send-response.js');
  const { NodeNextRequest, NodeNextResponse } = await import('next/dist/server/base-http/node.js');
  const webSockets: net.Socket[] = [];
  const web = http.createServer(async (request, response) => {
    const url = `http://127.0.0.1:${(web.address() as AddressInfo).port}${request.url}`;
    const answer = await GET(new Request(url, { headers: { 'sec-fetch-site': 'same-origin' } }), { params: Promise.resolve({ kind: 'audit-events' }) });
    try {
      await sendResponse(new NodeNextRequest(request), new NodeNextResponse(response), answer);
    } catch {
      // Next logs "failed to pipe response" here; the connection is already down.
    }
  });
  web.on('connection', (socket) => { webSockets.push(socket); socket.on('error', () => undefined); });
  await new Promise<void>((resolve) => web.listen(0, '127.0.0.1', () => resolve()));
  return {
    apiPort,
    webPort: (web.address() as AddressInfo).port,
    apiRequests,
    apiSockets,
    webSockets,
    upstreamBytes: () => upstream,
    close: async () => {
      for (const socket of [...apiSockets, ...webSockets]) socket.destroy();
      await Promise.all([new Promise((resolve) => api.close(resolve)), new Promise((resolve) => web.close(resolve))]);
    }
  };
}

/** A client whose receive buffer is small and that reads nothing until told to. */
function stalledClient(port: number, path: string): Promise<net.Socket> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' }, () => {
      socket.pause();
      socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nSec-Fetch-Site: same-origin\r\n\r\n`);
      resolve(socket);
    });
    socket.on('error', () => undefined);
  });
}

async function until(check: () => boolean, ms: number): Promise<boolean> {
  const stop = Date.now() + ms;
  while (Date.now() < stop) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return check();
}

const path = `/api/exports/audit-events?projectId=${PROJECT}&code=PRJ`;
let fx: Fixture | undefined;
beforeEach(() => { vi.stubEnv('KANEI_EXPORT_RELAY_STALL_MS', ''); });
afterEach(async () => {
  vi.unstubAllEnvs();
  await fx?.close();
  fx = undefined;
});

describe('web csv relay: the client connection of a failed or stalled export (L4-web)', () => {
  it('closes the client connection of an export whose upstream failed while the client was not reading (within the stall limit, injected short)', async () => {
    vi.stubEnv('KANEI_EXPORT_RELAY_STALL_MS', '1500');
    fx = await fixture({ totalMb: 40, failAfterMs: 1000, routePath: path });
    const client = await stalledClient(fx.webPort, path);
    // the relay has started streaming and is backed up on the client that does not read
    expect(await until(() => fx!.webSockets[0] !== undefined && fx!.webSockets[0].bytesWritten > 100_000 && fx!.webSockets[0].writableLength > 0, 8000)).toBe(true);
    const serverSide = fx.webSockets[0]!;
    expect(serverSide.destroyed).toBe(false);
    // the API drops its connection (failAfterMs); the client connection must follow, without the client reading
    expect(await until(() => serverSide.destroyed, 8000), 'the relay closed the client connection of the failed export').toBe(true);
    client.destroy();
  });

  it('closes the client connection at once when the upstream fails while the client IS reading, and the file ends without its terminating chunk', async () => {
    fx = await fixture({ totalMb: 40, failAfterMs: 600, paceMs: 5, routePath: path });
    const received: Buffer[] = [];
    const socket = net.connect({ port: fx.webPort, host: '127.0.0.1' }, () => {
      socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nSec-Fetch-Site: same-origin\r\n\r\n`);
    });
    socket.on('data', (data) => { received.push(data); });
    socket.on('error', () => undefined);
    const closed = await new Promise<boolean>((resolve) => { socket.on('close', () => resolve(true)); setTimeout(() => resolve(false), 8000); });
    expect(closed).toBe(true);
    const text = Buffer.concat(received).toString('latin1');
    expect(text.startsWith('HTTP/1.1 200')).toBe(true);
    expect(text.endsWith('0\r\n\r\n')).toBe(false);
  });

  it('closes the client connection of a client that stopped reading, and stops reading the upstream (stall limit, injected short)', async () => {
    vi.stubEnv('KANEI_EXPORT_RELAY_STALL_MS', '700');
    fx = await fixture({ totalMb: 60, routePath: path });
    const client = await stalledClient(fx.webPort, path);
    expect(await until(() => fx!.webSockets[0] !== undefined && fx!.webSockets[0].writableLength > 0, 8000)).toBe(true);
    const serverSide = fx.webSockets[0]!;
    expect(await until(() => serverSide.destroyed, 8000), 'the relay gave up on the client that stopped reading').toBe(true);
    // and the API read was cancelled: its connection goes away too
    expect(await until(() => fx!.apiSockets.every((socket) => socket.destroyed), 8000)).toBe(true);
    client.destroy();
  });
});

describe('web csv relay: the ordinary download is unchanged', () => {
  async function download(port: number, readChunk?: { bytes: number; everyMs: number }): Promise<{ head: string; body: Buffer; ended: string }> {
    return new Promise((resolve) => {
      const socket = net.connect({ port, host: '127.0.0.1' }, () => {
        socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nSec-Fetch-Site: same-origin\r\nConnection: close\r\n\r\n`);
      });
      const parts: Buffer[] = [];
      let ended = 'eof';
      socket.on('data', (data) => {
        parts.push(data);
        if (readChunk !== undefined) {
          socket.pause();
          setTimeout(() => socket.resume(), readChunk.everyMs);
        }
      });
      socket.on('error', () => { ended = 'error'; });
      socket.on('close', () => {
        const raw = Buffer.concat(parts);
        const split = raw.indexOf('\r\n\r\n');
        resolve({ head: raw.subarray(0, split).toString('utf8'), body: raw.subarray(split + 4), ended });
      });
      void readChunk;
    });
  }

  it('streams the whole file to a client that reads normally, with the headers and without the internal relay header', async () => {
    fx = await fixture({ totalMb: 2, routePath: path });
    const { head, body, ended } = await download(fx.webPort);
    expect(ended).toBe('eof');
    expect(head).toMatch(/^HTTP\/1\.1 200 OK/);
    expect(head.toLowerCase()).toContain('content-type: text/csv; charset=utf-8');
    expect(head.toLowerCase()).toContain('content-disposition: attachment; filename="fake.csv"');
    expect(head.toLowerCase()).toContain('cache-control: no-store');
    expect(head.toLowerCase()).not.toContain('x-kanei-export-relay-id');
    // chunked framing: the decoded payload is exactly the 2 MB the API sent, and the stream ended cleanly
    expect(body.toString('latin1').endsWith('0\r\n\r\n')).toBe(true);
    let payload = 0;
    let offset = 0;
    for (;;) {
      const lineEnd = body.indexOf('\r\n', offset);
      const size = parseInt(body.subarray(offset, lineEnd).toString('latin1'), 16);
      if (size === 0) break;
      payload += size;
      offset = lineEnd + 2 + size + 2;
    }
    expect(payload).toBe(2 * 1024 * 1024);
  });

  /** Decodes a chunked body; returns the payload size and whether the terminating 0-chunk arrived. */
  function chunked(body: Buffer): { payload: number; complete: boolean } {
    let payload = 0;
    let offset = 0;
    for (;;) {
      const lineEnd = body.indexOf('\r\n', offset);
      if (lineEnd < 0) return { payload, complete: false };
      const size = parseInt(body.subarray(offset, lineEnd).toString('latin1'), 16);
      if (Number.isNaN(size)) return { payload, complete: false };
      if (size === 0) return { payload, complete: true };
      payload += size;
      offset = lineEnd + 2 + size + 2;
    }
  }

  it('L-T1: a download that takes much longer than the stall limit, with every chunk taken in time, is not cut (the timer is stopped when the client takes a chunk)', async () => {
    // stall limit 400 ms; the API gives a chunk every 100 ms for 20 chunks: the whole file takes ~2 s (5x the
    // limit) while no chunk ever waits for the client longer than a few ms. A timer that is not stopped at the
    // next pull fires 400 ms after the first chunk and cuts every such download.
    vi.stubEnv('KANEI_EXPORT_RELAY_STALL_MS', '400');
    fx = await fixture({ totalMb: 1.25, paceMs: 100, routePath: path });
    const started = Date.now();
    const { body, ended } = await download(fx.webPort);
    expect(Date.now() - started).toBeGreaterThan(3 * 400);
    expect(ended).toBe('eof');
    expect(chunked(body)).toEqual({ payload: 1.25 * 1024 * 1024, complete: true });
  });

  it('L-T2: an upstream that is slower than the stall limit between chunks is not cut while the client keeps reading (the timer measures waiting for the client, not for the API)', async () => {
    // stall limit 300 ms; the API takes 700 ms for each of 4 chunks. The client reads at once, so nothing waits
    // for it. A timer armed before the upstream read fires after 300 ms and cuts a correct, merely slow, export.
    vi.stubEnv('KANEI_EXPORT_RELAY_STALL_MS', '300');
    fx = await fixture({ totalMb: 0.25, paceMs: 700, routePath: path });
    const { body, ended } = await download(fx.webPort);
    expect(ended).toBe('eof');
    expect(chunked(body)).toEqual({ payload: 0.25 * 1024 * 1024, complete: true });
  });

  it('stops reading the API when the client goes away', async () => {
    fx = await fixture({ totalMb: 60, routePath: path });
    const client = await stalledClient(fx.webPort, path);
    expect(await until(() => fx!.webSockets[0] !== undefined && fx!.webSockets[0].bytesWritten > 100_000, 8000)).toBe(true);
    client.destroy();
    expect(await until(() => fx!.apiSockets.every((socket) => socket.destroyed), 8000)).toBe(true);
  });
});

describe('web csv relay: the stall limit setting', () => {
  it('is 60 seconds unless KANEI_EXPORT_RELAY_STALL_MS holds a positive integer', () => {
    expect(DEFAULT_RELAY_STALL_MS).toBe(60_000);
    expect(relayStallMs({})).toBe(60_000);
    expect(relayStallMs({ KANEI_EXPORT_RELAY_STALL_MS: '700' })).toBe(700);
    for (const bad of ['', '0', '-5', '1e3', 'abc', '1234567890']) expect(relayStallMs({ KANEI_EXPORT_RELAY_STALL_MS: bad }), bad).toBe(60_000);
  });
});
