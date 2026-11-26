/**
 * p7/health: the production compose healthchecks use only what the images ship
 * (node), agree with the API health answer, and the dependency chain waits for
 * healthy services. The runbook describes the same rule. Nothing is started.
 */
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';

type Service = { lines: string[] };

/** Minimal reader for the compose layout used here: services at 2 spaces, keys at 4. */
type Name = 'db' | 'api' | 'web' | 'caddy';
function services(file: string): Record<Name, Service> {
  const out: Record<string, Service> = {};
  let current: Service | null = null;
  let inServices = false;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (/^services:\s*$/.test(line)) { inServices = true; continue; }
    if (/^\S/.test(line)) { inServices = false; current = null; continue; }
    if (!inServices) continue;
    const head = /^ {2}([a-z_]+):\s*$/.exec(line);
    if (head?.[1]) { current = { lines: [] }; out[head[1]] = current; continue; }
    current?.lines.push(line);
  }
  return out as Record<Name, Service>;
}

function healthTest(service: Service): string[] {
  const line = service.lines.find((entry) => /^ {6}test: \[/.test(entry));
  if (!line) throw new Error('no healthcheck test');
  return JSON.parse(line.replace(/^ {6}test: /, '')) as string[];
}

function scalar(service: Service, key: string): string | undefined {
  return service.lines.map((entry) => new RegExp(`^ {6}${key}: (.+)$`).exec(entry)?.[1]).find(Boolean);
}

function dependsOn(service: Service): Record<string, string> {
  const start = service.lines.findIndex((entry) => /^ {4}depends_on:\s*$/.test(entry));
  const found: Record<string, string> = {};
  if (start < 0) return found;
  for (let index = start + 1; index < service.lines.length; index += 1) {
    const line = service.lines[index] ?? '';
    if (/^ {4}\S/.test(line)) break;
    const name = /^ {6}([a-z_]+):\s*$/.exec(line);
    const condition = /^ {8}condition: (\S+)$/.exec(line);
    if (name?.[1]) found[name[1]] = '';
    const last = Object.keys(found).at(-1);
    if (condition?.[1] && last) found[last] = condition[1];
  }
  return found;
}

describe('docker-compose.prod.yml healthchecks', () => {
  const all = services('docker-compose.prod.yml');

  it('chains db → api → web → caddy with service_healthy', () => {
    expect(dependsOn(all.api)).toEqual({ db: 'service_healthy' });
    expect(dependsOn(all.web)).toEqual({ api: 'service_healthy' });
    expect(dependsOn(all.caddy)).toEqual({ web: 'service_healthy' });
  });

  it('gives db, api and web a healthcheck with test, interval, timeout, retries', () => {
    for (const name of ['db', 'api', 'web'] as const) {
      expect(scalar(all[name], 'interval'), name).toMatch(/^\d+s$/);
      expect(scalar(all[name], 'timeout'), name).toMatch(/^\d+s$/);
      expect(Number(scalar(all[name], 'retries')), name).toBeGreaterThan(0);
      expect(healthTest(all[name]).length, name).toBeGreaterThan(1);
    }
    expect(scalar(all.api, 'start_period')).toMatch(/^\d+s$/);
    expect(scalar(all.web, 'start_period')).toMatch(/^\d+s$/);
  });

  it('api check uses only node (in the image), asks /api/health on 3081 and needs status and db ok', () => {
    const test = healthTest(all.api);
    expect(test.slice(0, 2)).toEqual(['CMD', 'node']);
    const script = test[3] ?? '';
    expect(script).toContain('http://127.0.0.1:3081/api/health');
    expect(script).toContain('r.status===200');
    expect(script).toContain("b.status==='ok'");
    expect(script).toContain("b.db==='ok'");
    expect(script).toContain('AbortSignal.timeout');
    expect(test.join(' ')).not.toMatch(/\b(curl|wget|grep)\b/);
  });

  it('api check exits 0 only for the real ok answer (run against a local stand-in server)', async () => {
    const script = healthTest(all.api)[3] ?? '';
    const { createServer } = await import('node:http');
    const answers = [
      { code: 200, body: { status: 'ok', db: 'ok' }, rc: 0 },
      { code: 200, body: { status: 'ok', db: 'down' }, rc: 1 },
      { code: 503, body: { status: 'error', db: 'down' }, rc: 1 },
      { code: 200, body: { status: 'ok' }, rc: 1 }
    ];
    for (const answer of answers) {
      const server = createServer((_request, response) => {
        response.writeHead(answer.code, { 'content-type': 'application/json' });
        response.end(JSON.stringify(answer.body));
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const port = (server.address() as { port: number }).port;
      const run = await new Promise<number | null>((resolve) => {
        const child = spawn(process.execPath, ['-e', script.replace('3081', String(port))], { stdio: 'ignore' });
        const timer = setTimeout(() => { child.kill(); resolve(-1); }, 8000);
        child.on('exit', (code) => { clearTimeout(timer); resolve(code); });
      });
      await new Promise<void>((resolve) => server.close(() => resolve()));
      expect(run, JSON.stringify(answer)).toBe(answer.rc);
    }
  });

  it('web check asks the web /api/health on 3080 with node and a timeout', () => {
    const test = healthTest(all.web);
    expect(test.slice(0, 2)).toEqual(['CMD', 'node']);
    expect(test[3] ?? '').toContain('http://127.0.0.1:3080/api/health');
    expect(test[3] ?? '').toContain('AbortSignal.timeout');
    expect(test.join(' ')).not.toMatch(/\b(curl|wget)\b/);
  });

  it('check timeouts leave room for the 4 s request deadline', () => {
    for (const name of ['api', 'web'] as const) expect(Number((scalar(all[name], 'timeout') ?? '0').replace('s', ''))).toBeGreaterThan(4);
  });
});

describe('runbook health section', () => {
  const text = readFileSync('docs/reports/NAS_CUTOVER_RUNBOOK_20261125.md', 'utf8');
  it('states the 503/db=down rule and no longer claims the compose check sees status only', () => {
    expect(text).toContain('HTTP 503 + `status=error` + `db=down`');
    expect(text).toContain('200 + `status=ok` + `db=ok` のときだけ healthy');
    expect(text).not.toContain('`status:"ok"`のみ見る');
    expect(text).not.toContain('`p7/health` の確定を待つ');
  });
});
