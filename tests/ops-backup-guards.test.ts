import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
import { link, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * The backup script's guards that act before any database work: the two lock files (state folder and TMPDIR). These runs never
 * reach a database: both URLs name port 1 on 127.0.0.1, and psql/createdb/dropdb/pg_dump/pg_restore are stand-ins that record
 * their call and fail. BACKUP_SCRIPT may name another copy of the script (mutation runs).
 */
const script = process.env.BACKUP_SCRIPT ?? path.join(process.cwd(), 'scripts/backup-kanei.sh');
const FAKE_URL = 'postgresql://kanei_guard@127.0.0.1:1/kanei_backup_guard_source';
const FAKE_VERIFY_URL = 'postgresql://kanei_guard@127.0.0.1:1/kanei_backup_verify_guard';
let dir = '';
let bin = '';
/** A child environment that holds only what is listed (nothing of this process leaks in), typed for execFile. */
const childEnv = (values: Record<string, string>): NodeJS.ProcessEnv => ({ NODE_ENV: 'test', ...values });

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kbg-'));
  bin = path.join(dir, 'bin');
  await mkdir(bin, { mode: 0o700 });
  for (const tool of ['psql', 'createdb', 'dropdb', 'pg_dump', 'pg_restore']) {
    // dropdb "succeeds" so a run whose key check passes goes on to the createdb stand-in (which fails): the call list then shows
    // exactly how far toward creating the verification database a run got.
    const exit = tool === 'dropdb' ? 'exit 0' : 'exit 1';
    await writeFile(path.join(bin, tool), ['#!/bin/sh', 'printf "%s %s\\n" "$(basename "$0")" "$*" >> "$GUARD_CALLS"', exit].join('\n'), { mode: 0o700 });
  }
});

/** gpg homes made by the keyring tests: their agents are stopped before the folders go. */
const gpgHomes: string[] = [];
afterAll(async () => {
  for (const home of gpgHomes) {
    await new Promise(resolve => execFile('gpgconf', ['--homedir', home, '--kill', 'gpg-agent'], { timeout: 10_000 }, resolve));
  }
  if (dir) await rm(dir, { recursive: true, force: true });
});

let caseNumber = 0;
/** A fresh set of folders for one run. `documents` does not exist unless asked for, so a run that passes both locks stops right after them. */
async function makeCase(options: { documents?: boolean } = {}) {
  caseNumber += 1;
  const root = path.join(dir, `c${caseNumber}`);
  const c = {
    root,
    state: path.join(root, 'state'),
    tmp: path.join(root, 'tmp'),
    primary: path.join(root, 'primary'),
    secondary: path.join(root, 'secondary'),
    documents: path.join(root, 'documents'),
    key: path.join(root, 'public.asc'),
    home: path.join(root, 'gnupg'),
    calls: path.join(root, 'calls.txt')
  };
  for (const folder of [root, c.state, c.tmp, c.primary, c.home]) await mkdir(folder, { mode: 0o700, recursive: true });
  if (options.documents) await mkdir(c.documents, { mode: 0o700 });
  await writeFile(c.key, 'not a key: the guards under test stop before it is used\n', { mode: 0o600 });
  return c;
}
type Case = Awaited<ReturnType<typeof makeCase>>;

/** `pathPrefix` puts more stand-ins in front of the shared ones; `timeoutMs` bounds a run that could block (it is then SIGKILLed). */
function runScript(c: Case, extra: Record<string, string> = {}, options: { pathPrefix?: string; timeoutMs?: number; cwd?: string } = {}) {
  return new Promise<{ code: number; stdout: string; stderr: string; killed: boolean }>(resolve => {
    execFile('bash', [script], {
      cwd: options.cwd ?? process.cwd(),
      timeout: options.timeoutMs ?? 60_000,
      killSignal: 'SIGKILL',
      env: childEnv({
        PATH: `${options.pathPrefix ? `${options.pathPrefix}:` : ''}${bin}:${process.env.PATH ?? ''}`,
        HOME: c.root,
        GUARD_CALLS: c.calls,
        DATABASE_URL: FAKE_URL,
        BACKUP_VERIFY_DATABASE_URL: FAKE_VERIFY_URL,
        DOCUMENT_STORAGE_DIR: c.documents,
        BACKUP_ROOT: c.primary,
        BACKUP_SECONDARY_ROOT: c.secondary,
        BACKUP_STATE_DIR: c.state,
        BACKUP_GPG_PUBLIC_KEY: c.key,
        BACKUP_GPG_HOMEDIR: c.home,
        BACKUP_MIN_FREE_MB: '1',
        TMPDIR: c.tmp,
        KANEI_PREFLIGHT_TMPDIR: c.tmp,
        ...extra
      })
    }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : -1) : 0;
      const killed = Boolean(error && (error as { killed?: boolean }).killed);
      resolve({ code, stdout: String(stdout), stderr: String(stderr), killed });
    });
  });
}

/**
 * L-A: a stat stand-in that reports another owner (uid 0) for what is open on descriptor `fd`, and is the real stat for every other
 * call. Another local user cannot be made here, so this is how a lock file someone else created in a shared sticky TMPDIR is shown
 * to the script. The descriptor is inherited by the stand-in (and by the real stat it runs), so /proc/self/fd/<fd> names the same file.
 */
async function foreignOwnerStat(c: Case, fd: string) {
  const realStat = ['/usr/bin/stat', '/bin/stat'].find(candidate => existsSync(candidate));
  expect(realStat, 'a real stat binary').toBeDefined();
  const fakeBin = path.join(c.root, 'stat-bin');
  await mkdir(fakeBin, { mode: 0o700 });
  await writeFile(path.join(fakeBin, 'stat'), [
    '#!/bin/bash',
    `out=$(${realStat} "$@") || exit $?`,
    `case " $* " in *" /proc/self/fd/${fd}"|*" /proc/self/fd/${fd} "*) [[ "$out" == "$(id -u)" ]] && out=0 ;; esac`,
    'printf "%s\\n" "$out"'
  ].join('\n'), { mode: 0o700 });
  return fakeBin;
}

// p7-ops2-accept10 Low-1: line readers for the CI strace test (no YAML reader is added). A YAML line comment starts at
// a `#` after a space or tab; a key may be quoted (`'if':`, `"if":`), which GitHub reads as the bare key.
const yamlWithoutComment = (text: string) => text.replace(/\s#.*$/, '');
const installsStrace = (text: string) => /^\s*(- )?run: .*\bapt-get install -y strace\b/.test(yamlWithoutComment(text));
const stepIfKey = (text: string) => /^\s*(- )?['"]?if['"]?\s*:/.test(text);
const jobIfKey = (text: string) => /^ {4}['"]?if['"]?\s*:/.test(text);

const LOCKS = [
  ['the run lock in the state folder', (c: Case) => path.join(c.state, 'backup.lock')],
  ['the TMPDIR lock', (c: Case) => path.join(c.tmp, '.kanei-backup-tmp.lock')]
] as const;
const PRECIOUS = Buffer.from('precious bytes: a lock path that already names a file must never empty it\n\u0000ÿ tail\n', 'latin1');

describe('backup lock files', () => {
  // L-1: the locks are opened without truncating. A regular file (or a hard link to one, which no symlink check sees) already at
  // the lock path keeps every byte, and the run still passes the lock (it stops at the next check, the missing documents folder).
  for (const [label, lockPath] of LOCKS) {
    it(`keeps every byte of a regular file with content already at ${label}`, async () => {
      const c = await makeCase();
      await writeFile(lockPath(c), PRECIOUS, { mode: 0o600 });
      const result = await runScript(c);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('DOCUMENT_STORAGE_DIR is not a directory');
      expect(readFileSync(lockPath(c)).equals(PRECIOUS)).toBe(true);
    });

    it(`keeps every byte of the file a hard link at ${label} points to`, async () => {
      const c = await makeCase();
      const victim = path.join(c.root, 'victim-key.asc');
      await writeFile(victim, PRECIOUS, { mode: 0o600 });
      await link(victim, lockPath(c));
      const inode = statSync(victim).ino;
      const result = await runScript(c);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('DOCUMENT_STORAGE_DIR is not a directory');
      expect(statSync(victim).ino).toBe(inode);
      expect(readFileSync(victim).equals(PRECIOUS)).toBe(true);
    });

    // L-3: a real directory at the lock path is refused like the other lock refusals (rc 2, one fixed line), not by a bash error.
    it(`refuses a real directory at ${label} with rc 2 and a fixed line`, async () => {
      const c = await makeCase();
      await mkdir(lockPath(c), { mode: 0o700 });
      await writeFile(path.join(lockPath(c), 'inside.txt'), PRECIOUS, { mode: 0o600 });
      const result = await runScript(c);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain(`refused: ${lockPath(c)} is not a regular file`);
      expect(result.stderr).not.toMatch(/line \d+:|Is a directory/);
      expect(result.stdout).not.toContain('backup stage');
      expect(readFileSync(path.join(lockPath(c), 'inside.txt')).equals(PRECIOUS)).toBe(true);
    });

    // L-C: a FIFO at the lock path must be refused by the same check, before any open: a read-only open of a FIFO with no writer
    // blocks forever. The run is bounded (SIGKILL after 15 s) so a regression shows up as a failed test, not a hung suite.
    it(`refuses a FIFO at ${label} with rc 2 and a fixed line, without blocking`, async () => {
      const c = await makeCase();
      await new Promise<void>((resolve, reject) => execFile('mkfifo', ['-m', '0600', lockPath(c)], error => error ? reject(error) : resolve()));
      const started = Date.now();
      const result = await runScript(c, {}, { timeoutMs: 15_000 });
      expect(result.killed, 'the run blocked on the FIFO and was killed').toBe(false);
      expect(Date.now() - started).toBeLessThan(15_000);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain(`refused: ${lockPath(c)} is not a regular file`);
      expect(result.stdout).not.toContain('backup stage');
      expect(statSync(lockPath(c)).isFIFO()).toBe(true);
    });
  }

  // fix3 L-4: an operator who searches the runbook for a lock refusal line finds it, worded as the script prints it.
  it('lists every lock refusal line of the script in the runbook (§11), with what to do', () => {
    const source = readFileSync(script, 'utf8');
    const runbook = readFileSync(path.join(process.cwd(), 'ops/BACKUP_RESTORE_OPERATIONS.md'), 'utf8');
    const section = runbook.slice(runbook.indexOf('## 11.'));
    for (const words of ['is a symbolic link', 'is not a regular file', 'changed while it was opened', 'could not be opened for reading', 'is owned by another user']) {
      for (const lock of ['$state_dir/backup.lock', '$tmp_root/.kanei-backup-tmp.lock']) {
        expect(source, `${lock} ${words} in the script`).toContain(`"refused: ${lock} ${words}"`);
      }
      // one list line per refusal: the line exactly as printed, then "→" and what to do
      const line = section.split('\n').find(text => text.trimStart().startsWith(`- \`refused: <パス> ${words}\``));
      expect(line, `"- \`refused: <パス> ${words}\`" in §11`).toBeDefined();
      expect(line, `what to do for "${words}"`).toMatch(new RegExp(`^\\s*- \`refused: <パス> ${words}\` → \\S`));
    }
    for (const words of ['another backup is already running', 'another backup is using this TMPDIR']) {
      expect(source).toContain(`'${words}'`);
      expect(section).toContain(`\`${words}\``);
    }
  });

  // fix4 (decision 2 of accept4 §11): two runs that share BACKUP_GPG_HOMEDIR can stop each other's gpg-agent (L-2). The runbook
  // says to give parallel runs their own keyring too, and names the two failure reasons such a run can end with, as the script
  // writes them, so an operator does not rebuild a keyring that is fine.
  it('tells in §11 to give parallel runs their own keyring, naming the two reasons exactly as the script writes them', () => {
    const source = readFileSync(script, 'utf8');
    const runbook = readFileSync(path.join(process.cwd(), 'ops/BACKUP_RESTORE_OPERATIONS.md'), 'utf8');
    const section = runbook.slice(runbook.indexOf('## 11.'), runbook.indexOf('\n## ', runbook.indexOf('## 11.') + 1));
    const line = section.split('\n').find(text => text.includes('並行させるなら鍵束も分ける'));
    expect(line, 'the parallel keyring line in §11').toBeDefined();
    for (const reason of ['verification keyring has no secret key', 'isolated restore verification failed']) {
      expect(source, `the script writes "${reason}"`).toContain(`failure_reason='${reason}'`);
      expect(line, `§11 names "${reason}" as written`).toContain(`\`${reason}\``);
    }
    expect(line).toContain('`BACKUP_GPG_HOMEDIR`');
    expect(line).toContain('鍵束はこわれていない');
  });

  // fix7 L-2: the restore proof stops its keyring's agent first; the backup stops it in cleanup. §11 and §8 tell to give the monthly
  // drill a keyring of its own (or timers that do not overlap). p7/sigterm5 item 6: the restore proof's cleanup stops its keyring's
  // agent too (before, it left it), and §11 and §8 say so.
  it('tells in §11 and §8 to give the drill its own keyring and that the restore proof stops the agent at its end too, as the scripts do (fix7 L-2, p7/sigterm5 item 6)', () => {
    const scripts = path.dirname(script);
    const runbook = readFileSync(path.join(process.cwd(), 'ops/BACKUP_RESTORE_OPERATIONS.md'), 'utf8');
    const sectionOf = (heading: string) => runbook.slice(runbook.indexOf(heading), runbook.indexOf('\n## ', runbook.indexOf(heading) + 1));
    const line = sectionOf('## 11.').split('\n').find(text => text.includes('月例の復元訓練'));
    expect(line, 'the drill keyring line in §11').toBeDefined();
    for (const words of ['`run-restore-drill.sh`', '`kanei-restore-drill.timer`', '`kanei-backup.timer`', '`RESTORE_GPG_HOMEDIR`', '`BACKUP_GPG_HOMEDIR`',
      '別の鍵束にする', '2 つの timer が重ならないようにする', 'はじめにその鍵束の gpg-agent を止める',
      '終わりに鍵束の gpg-agent（`--no-options` で起きた物）を止める', '`backup-kanei.sh` の `cleanup` と `restore-verification.sh` の `cleanup`']) {
      expect(line, `says ${words}`).toContain(words);
    }
    const drillStep = sectionOf('## 8.').split('\n').find(text => text.includes('訓練の `RESTORE_GPG_HOMEDIR`'));
    expect(drillStep, 'the §8 step points to §11').toContain('バックアップの鍵束と分ける（§11');
    expect(drillStep).toContain('始めと終わりに鍵束の gpg-agent を止める');

    // the code the lines describe
    const code = (name: string) => readFileSync(path.join(scripts, name), 'utf8').split('\n').filter(text => !/^\s*#/.test(text));
    const restore = code('restore-verification.sh');
    const restoreGpgconf = restore.filter(text => /\bgpgconf\s/.test(text));
    expect(restoreGpgconf, 'the restore proof\'s gpgconf: the stop at its start and the stop in its cleanup, of its keyring only').toEqual([
      '    gpgconf --homedir "$RESTORE_GPG_HOMEDIR" --kill gpg-agent >/dev/null 2>&1 &',
      '  gpgconf --homedir "$home" --kill gpg-agent >/dev/null 2>&1 || return 1'
    ]);
    expect(restore.filter(text => /stop_keyring_agent "\$/.test(text)), 'it stops RESTORE_GPG_HOMEDIR\'s agent once').toEqual(['if ! stop_keyring_agent "$RESTORE_GPG_HOMEDIR"; then']);
    const restoreText = restore.join('\n');
    expect(restoreText.slice(restoreText.indexOf('cleanup() {'), restoreText.indexOf('\n}', restoreText.indexOf('cleanup() {'))), 'the restore proof\'s cleanup stops its keyring\'s agent')
      .toContain('gpgconf --homedir "$RESTORE_GPG_HOMEDIR" --kill gpg-agent');
    const backup = code('backup-kanei.sh').join('\n');
    expect(backup.slice(backup.indexOf('cleanup() {'), backup.indexOf('\n}', backup.indexOf('cleanup() {'))), 'the backup\'s cleanup stops its keyring\'s agent')
      .toContain('gpgconf --homedir "$BACKUP_GPG_HOMEDIR" --kill gpg-agent');
    const drill = code('run-restore-drill.sh').join('\n');
    expect(drill, 'the drill runs restore-verification.sh').toContain('"$script_dir/restore-verification.sh"');
    expect(drill, 'with RESTORE_GPG_HOMEDIR').toContain('RESTORE_GPG_HOMEDIR="$RESTORE_GPG_HOMEDIR"');
    expect(drill, 'the drill stops no agent itself').not.toMatch(/gpgconf|gpg-agent/);
    for (const timer of ['kanei-backup.timer', 'kanei-restore-drill.timer']) {
      expect(existsSync(path.join(process.cwd(), 'ops/systemd', timer)), `ops/systemd/${timer}`).toBe(true);
    }
  });

  // fix3 M-1: a gpg without --homedir uses the runner's ~/.gnupg (fails under ProtectHome=true; its gpg.conf changes the output).
  it('names --homedir "$BACKUP_GPG_HOMEDIR" on every gpg call of the backup script (dump, documents, manifest, keyring checks)', () => {
    const calls = readFileSync(script, 'utf8').split('\n').filter(line => /(^|[\s|(])gpg\s/.test(line) && !/^\s*#/.test(line));
    expect(calls.length).toBeGreaterThanOrEqual(6);
    // fix5 Low-A: and --no-options, so the keyring's own gpg.conf (recipient, symmetric, show-session-key, ...) is not read either
    expect(calls.filter(line => !line.includes('gpg --no-options --homedir "$BACKUP_GPG_HOMEDIR" '))).toEqual([]);
  });

  it('names --no-options --homedir "$RESTORE_GPG_HOMEDIR" on every gpg call of the restore proof (fix5 Low-A)', () => {
    const restoreSource = readFileSync(path.join(path.dirname(script), 'restore-verification.sh'), 'utf8');
    const calls = restoreSource.split('\n').filter(line => /(^|[\s|(])gpg\s/.test(line) && !/^\s*#/.test(line));
    expect(calls).toHaveLength(3);
    expect(calls.filter(line => !line.includes('gpg --no-options --homedir "$RESTORE_GPG_HOMEDIR" '))).toEqual([]);
  });

  it('says in BACKUP_KEY_CUSTODY.md that the keyring\'s own gpg.conf is not read, as the scripts do (fix5 Low-A)', () => {
    const custody = readFileSync(path.join(process.cwd(), 'ops/BACKUP_KEY_CUSTODY.md'), 'utf8');
    const line = custody.split('\n').find(text => text.includes('`BACKUP_GPG_HOMEDIR` そのものの `gpg.conf`'));
    expect(line, 'the custody line about the keyring\'s own gpg.conf').toBeDefined();
    expect(line).toContain('読まない');
    expect(line).toContain('`--no-options`');
    expect(line, 'no longer says the gpg.conf is read').not.toContain('gpg に読まれる');
    for (const option of ['recipient', 'hidden-recipient', 'recipient-file', 'hidden-recipient-file', 'symmetric', 'passphrase']) {
      expect(line, `names ${option}`).toContain(`\`${option}\``);
    }
    for (const file of [script, path.join(path.dirname(script), 'restore-verification.sh')]) {
      const calls = readFileSync(file, 'utf8').split('\n').filter(text => /(^|[\s|(])gpg\s/.test(text) && !/^\s*#/.test(text));
      expect(calls.length, file).toBeGreaterThan(0);
      expect(calls.filter(text => !text.includes('gpg --no-options ')), `${file}: every gpg names --no-options`).toEqual([]);
    }
  });

  // fix6 Low-1: the agent gpg starts read the keyring's gpg-agent.conf (log-file + debug wrote the secret key and the session keys
  // to a file; pinentry-program made a decryption wait), and an agent already running was used as it was.
  for (const [name, homeVariable] of [['backup-kanei.sh', 'BACKUP_GPG_HOMEDIR'], ['restore-verification.sh', 'RESTORE_GPG_HOMEDIR']] as const) {
    it(`${name}: stops the ${homeVariable} agent before its first gpg and names --agent-program '<gpg-agent>|--no-options' on every gpg (fix6 Low-1)`, () => {
      const lines = readFileSync(path.join(path.dirname(script), name), 'utf8').split('\n');
      const code = lines.map((text, index) => ({ text, index })).filter(({ text }) => !/^\s*#/.test(text));
      const calls = code.filter(({ text }) => /(^|[\s|(])gpg\s/.test(text));
      expect(calls.length).toBeGreaterThanOrEqual(name === 'backup-kanei.sh' ? 6 : 3);
      expect(calls.filter(({ text }) => !text.includes(`gpg --no-options --homedir "$${homeVariable}" --agent-program "$keyring_agent_option" `)).map(({ text }) => text),
        'every gpg names the --no-options agent').toEqual([]);
      const option = code.find(({ text }) => /^\s*keyring_agent_option=/.test(text));
      expect(option?.text, 'keyring_agent_option is the agent program followed by |--no-options').toMatch(/^\s*keyring_agent_option="\$\{?keyring_agent_program\}?\|--no-options"$/);
      // the stop: the keyring's own agent only (gpgconf --homedir "$<that keyring>"), then a wait until it no longer answers
      const stop = code.find(({ text }) => /^\s*stop_keyring_agent "\$/.test(text) || /^\s*if ! stop_keyring_agent "\$/.test(text));
      expect(stop?.text, 'the stop names the keyring\'s own homedir').toContain(`stop_keyring_agent "$${homeVariable}"`);
      expect(stop!.index, 'the agent is stopped before the first gpg').toBeLessThan(calls[0]!.index);
      expect(option!.index, 'the option is set before the first gpg').toBeLessThan(calls[0]!.index);
      const body = lines.join('\n');
      expect(body).toMatch(/stop_keyring_agent\(\) \{[^}]*gpgconf --homedir "\$home" --kill gpg-agent/);
      expect(body).toMatch(/stop_keyring_agent\(\) \{[^}]*gpg-connect-agent --homedir "\$home" --no-autostart 'GETINFO pid' \/bye/);
      // gpgconf --kill is used on no other homedir
      expect(code.filter(({ text }) => /gpgconf\s/.test(text) && !text.includes(`gpgconf --homedir "$home" --kill gpg-agent`)
        && !text.includes(`gpgconf --homedir "$${homeVariable}" --kill gpg-agent`)).map(({ text }) => text)).toEqual([]);
    });
  }

  // fix7 L-1: run from a terminal with a passphrase key, the --no-options agent drew its default pinentry there and waited. Every
  // decrypting gpg names --pinentry-mode error. (The encryptions and the secret-key listing ask for no passphrase.)
  for (const [name, decryptions] of [['backup-kanei.sh', 1], ['restore-verification.sh', 3]] as const) {
    it(`${name}: every decrypting gpg names --pinentry-mode error (fix7 L-1)`, () => {
      const lines = readFileSync(path.join(path.dirname(script), name), 'utf8').split('\n');
      const calls: string[] = [];
      lines.forEach((text, index) => {
        if (/^\s*#/.test(text) || !/(^|[\s|(])gpg\s/.test(text)) return;
        let call = text;
        for (let next = index; lines[next]!.trimEnd().endsWith('\\'); next += 1) call += `\n${lines[next + 1]}`;
        calls.push(call);
      });
      const decrypting = calls.filter(call => /\s--decrypt\b/.test(call));
      expect(decrypting, 'the decrypting gpg calls').toHaveLength(decryptions);
      expect(decrypting.filter(call => !/^[^#\n]*gpg --no-options [^\n]*--pinentry-mode error /.test(call)), 'decryptions without --pinentry-mode error').toEqual([]);
    });
  }

  it('says in BACKUP_KEY_CUSTODY.md what a passphrase key does now, as the scripts do (fix7 L-1)', () => {
    const custody = readFileSync(path.join(process.cwd(), 'ops/BACKUP_KEY_CUSTODY.md'), 'utf8');
    const line = custody.split('\n').find(text => text.includes('`BACKUP_GPG_HOMEDIR` そのものの `gpg.conf`'));
    expect(line, 'the custody line about the keyring\'s own configuration').toBeDefined();
    expect(line, 'no longer says only "it stops at the round trip"').not.toContain('パスフレーズつきの鍵は往復で止まる');
    for (const words of ['`--pinentry-mode error`', '端末から走らせても pinentry を出さず、すぐに断る', '暗号化と秘密鍵の一覧には付けない']) {
      expect(line, `says ${words}`).toContain(words);
    }
    const backup = readFileSync(script, 'utf8');
    const reason = 'verification keyring cannot decrypt a test message encrypted to BACKUP_GPG_PUBLIC_KEY';
    expect(backup, 'the backup writes the reason the line names').toContain(`failure_reason='${reason}'`);
    expect(line, 'names the backup\'s reason as written').toContain(`\`${reason}\``);
    expect(line, 'names what gpg says in the restore proof').toContain('`decryption failed: No secret key`');
    expect(readFileSync(path.join(path.dirname(script), 'restore-verification.sh'), 'utf8')).toContain('--pinentry-mode error');
  });

  // fix8 L-A: with a passphrase key the restore proof on its own ends with gpg's "No secret key" (though the secret key is there)
  // and, at the database stage, pg_restore's "input file is too short", rc 1 or 2. The custody line says so, so it is not read
  // as a wrong keyring or a broken dump. The code it describes: set -euo pipefail, and the database decryption piped to pg_restore.
  it('says in BACKUP_KEY_CUSTODY.md how the restore proof refuses a passphrase key (No secret key, pg_restore, rc 1 or 2), as the script does (fix8 L-A)', () => {
    const custody = readFileSync(path.join(process.cwd(), 'ops/BACKUP_KEY_CUSTODY.md'), 'utf8');
    const line = custody.split('\n').find(text => text.includes('`BACKUP_GPG_HOMEDIR` そのものの `gpg.conf`'));
    expect(line, 'the custody line about the keyring\'s own configuration').toBeDefined();
    // fix9 L-1: a keyring without the recipient's secret key gives the very same stderr and rc, so the line no longer says it is
    // not a wrong keyring; it tells how to tell the two apart, and that the English text is the one of LANG=C.
    for (const words of ['`decryption failed: No secret key`', '受け手の秘密鍵が鍵束に無いとき（鍵束のまちがい）にも、秘密鍵にパスフレーズがあるときにも、同じに出る',
      '`gpg --homedir "$RESTORE_GPG_HOMEDIR" --list-secret-keys`', 'あればパスフレーズ、無ければ鍵束のまちがい', '`LANG=C`', 'locale によっては訳された文が出る',
      '`pg_restore` の `input file is too short`', 'ダンプのこわれではない', '終わりの rc は 1 か 2', '`pipefail`']) {
      expect(line, `says ${words}`).toContain(words);
    }
    expect(line, 'no longer says it is not a wrong keyring').not.toContain('とは読まない');
    // fix9 L-3 (ii): each rc is tied to its stage (accept9 O5 swapped them and the word checks above still passed)
    expect(line, 'database stage: pipefail gives pg_restore\'s 1').toContain('database の段で断ると `pipefail` で `pg_restore` の 1');
    expect(line, 'manifest stage: gpg\'s 2').toContain('manifest の段で断ると gpg の 2');
    const restore = readFileSync(path.join(path.dirname(script), 'restore-verification.sh'), 'utf8').split('\n');
    expect(restore, 'the restore proof runs with pipefail').toContain('set -euo pipefail');
    const database = restore.findIndex(text => /^gpg --no-options .*--pinentry-mode error .*--decrypt "\$BACKUP_DATABASE_GPG" \\$/.test(text));
    expect(database, 'the database decryption').toBeGreaterThanOrEqual(0);
    expect(restore[database + 1], 'is piped to pg_restore').toMatch(/^\s*\| "\$\{PG_RESTORE_CMD:-pg_restore\}" /);
  });

  // fix9 L-2: from the drill the same refusal is followed by the drill's own line and rc 1 at either stage, and DRILL_REPORT is
  // not written (the restore proof writes RESTORE_REPORT only at its very end, after the three decryptions).
  it('says in BACKUP_KEY_CUSTODY.md what the drill adds to that refusal (its line, rc 1, no report), as the drill script does (fix9 L-2)', () => {
    const custody = readFileSync(path.join(process.cwd(), 'ops/BACKUP_KEY_CUSTODY.md'), 'utf8');
    const line = custody.split('\n').find(text => text.includes('`BACKUP_GPG_HOMEDIR` そのものの `gpg.conf`'));
    expect(line, 'the custody line about the keyring\'s own configuration').toBeDefined();
    const drillLine = 'restore drill failed; report remains for diagnosis';
    for (const words of ['drill（`scripts/run-restore-drill.sh`）から呼ぶと', `\`${drillLine}\``, 'rc はどちらの段でも 1 になる',
      '`DRILL_REPORT` のレポートは書かれていない']) {
      expect(line, `says ${words}`).toContain(words);
    }
    const drill = readFileSync(path.join(path.dirname(script), 'run-restore-drill.sh'), 'utf8').split('\n');
    const said = drill.findIndex(text => text.trim() === `echo '${drillLine}' >&2`);
    expect(said, 'the drill writes that line').toBeGreaterThanOrEqual(0);
    expect(drill[said + 1]?.trim(), 'and ends with rc 1 whatever the restore proof\'s rc was').toBe('exit 1');
    expect(drill.slice(0, said).some(text => text.trim() === '"$script_dir/restore-verification.sh"; then'), 'right after the restore proof fails').toBe(true);
    expect(drill.some(text => text.includes('RESTORE_REPORT="$DRILL_REPORT"')), 'the report is the restore proof\'s RESTORE_REPORT').toBe(true);
    const proof = readFileSync(path.join(path.dirname(script), 'restore-verification.sh'), 'utf8').split('\n');
    const lastDecryption = proof.findIndex(text => text.includes('--decrypt "$BACKUP_MANIFEST_GPG"'));
    expect(lastDecryption, 'the manifest decryption (the last of the three)').toBeGreaterThanOrEqual(0);
    const reportWriter = proof.findIndex(text => text.startsWith('node "$script_dir/restore-verification.mjs"'));
    expect(reportWriter, 'the report is written by restore-verification.mjs').toBeGreaterThan(lastDecryption);
  });

  // fix8 decision 1 (a): the strace tests below fail without strace, so CI installs it before the full vitest run.
  // fix9 L-3 (i): the order of lines in the file was not enough (accept9 O3: the step moved to another job before `verify`;
  // O6: the step given `if: ${{ false }}`). The job that runs vitest is cut out of the file (no YAML reader is added), and in
  // that job's steps the strace step must come before the vitest step and carry no `if:` (neither the step nor the job).
  // p7-ops2-accept10 Low-1: the install is looked for in the `run:` value without its YAML line comment (` #` and after;
  // accept10 Cv1 `run: echo skip # sudo apt-get install -y strace`), and a quoted key (`'if':`, `"if":`) is an `if:` too
  // (accept10 Ciiq `'if': false`; GitHub reads it as `if`).
  it('installs strace in CI before the vitest run, for the strace tests (fix8 decision 1)', () => {
    const lines = readFileSync(path.join(process.cwd(), '.github/workflows/ci.yml'), 'utf8').split('\n');
    const code = (text: string) => !/^\s*#/.test(text);
    const jobsAt = lines.findIndex(text => /^jobs:\s*$/.test(text));
    expect(jobsAt, 'the jobs: map').toBeGreaterThanOrEqual(0);
    const jobHeads = lines.map((text, index) => ({ text, index })).filter(({ text, index }) => index > jobsAt && /^ {2}[A-Za-z0-9_-]+:\s*$/.test(text));
    const jobs = jobHeads.map(({ text, index }, at) => ({ name: text.trim().slice(0, -1), lines: lines.slice(index, jobHeads[at + 1]?.index ?? lines.length) }));
    const vitestJobs = jobs.filter(job => job.lines.some(text => code(text) && /^\s*- run: npx vitest run\b/.test(text)));
    expect(vitestJobs.map(job => job.name), 'exactly one job runs vitest').toHaveLength(1);
    const job = vitestJobs[0]!;
    const stepsAt = job.lines.findIndex(text => /^ {4}steps:\s*$/.test(text));
    expect(stepsAt, 'that job has steps').toBeGreaterThan(0);
    expect(job.lines.slice(1, stepsAt).filter(text => code(text) && jobIfKey(text)), 'the job itself has no if:').toEqual([]);
    const stepLines = job.lines.slice(stepsAt + 1);
    const stepHeads = stepLines.map((text, index) => ({ text, index })).filter(({ text }) => /^ {6}- /.test(text));
    const steps = stepHeads.map(({ index }, at) => stepLines.slice(index, stepHeads[at + 1]?.index ?? stepLines.length).filter(code));
    const install = steps.findIndex(step => step.some(installsStrace));
    const vitest = steps.findIndex(step => step.some(text => /^\s*- run: npx vitest run\b/.test(text)));
    expect(install, `a step of the ${job.name} job that runs apt-get install -y strace`).toBeGreaterThanOrEqual(0);
    expect(vitest, 'the vitest step').toBeGreaterThanOrEqual(0);
    expect(install, 'strace is installed before vitest runs, in the same job').toBeLessThan(vitest);
    expect(steps[install]!.filter(stepIfKey), 'the strace step has no if: (it is never skipped)').toEqual([]);
    expect(readFileSync(path.join(process.cwd(), 'tests/ops-backup-guards.test.ts'), 'utf8'), 'the strace tests still fail (not skip) without strace')
      .toContain('strace is required for this test');
  });

  // p7-ops2-accept10 Low-1: the two readers above, on fixed lines (so a looser reader fails here even while ci.yml is right).
  it('reads a YAML line comment as no command and a quoted if key as if, in the CI strace test (p7-ops2-accept10 Low-1)', () => {
    expect(installsStrace('        run: sudo apt-get update && sudo apt-get install -y strace'), 'the real install line').toBe(true);
    expect(installsStrace('      - run: sudo apt-get install -y strace # for the strace tests'), 'a comment after the command').toBe(true);
    expect(installsStrace('        run: echo skip # sudo apt-get install -y strace'), 'the install only in the line comment (Cv1)').toBe(false);
    expect(installsStrace('        run: echo skip\t# sudo apt-get install -y strace'), 'the comment after a tab').toBe(false);
    for (const line of ['        if: false', "        'if': false", '        "if": false', "        'if' : false", '      - if: ${{ false }}']) {
      expect(stepIfKey(line), line).toBe(true);
    }
    for (const line of ['        iff: false', '        name: run if needed', "        'ifx': false"]) {
      expect(stepIfKey(line), line).toBe(false);
    }
    for (const line of ['    if: false', "    'if': false", '    "if": false']) {
      expect(jobIfKey(line), line).toBe(true);
    }
    expect(jobIfKey('      if: false'), 'a deeper key is not the job\'s own').toBe(false);
  });

  it('says in BACKUP_KEY_CUSTODY.md that the keyring\'s gpg-agent.conf is not read either, and why, as the scripts do (fix6 Low-1)', () => {
    const custody = readFileSync(path.join(process.cwd(), 'ops/BACKUP_KEY_CUSTODY.md'), 'utf8');
    const line = custody.split('\n').find(text => text.includes('`BACKUP_GPG_HOMEDIR` そのものの `gpg.conf`'));
    expect(line, 'the custody line about the keyring\'s own configuration').toBeDefined();
    expect(line, 'no longer says gpg-agent.conf is outside --no-options').not.toContain('`--no-options` の外');
    for (const words of ['`gpg-agent.conf` も読まない', '`--agent-program \'<gpg-agent>|--no-options\'`', 'まずその鍵束の gpg-agent だけを止め',
      'ほかの鍵束の agent は止めない', '`log-file`', '`debug-level`', '秘密鍵の値とセッション鍵', '`pinentry-program`', '`scdaemon.conf`',
      '`dirmngr.conf`', '`--pinentry-mode loopback`']) {
      expect(line, `says ${words}`).toContain(words);
    }
    for (const file of [script, path.join(path.dirname(script), 'restore-verification.sh')]) {
      const source = readFileSync(file, 'utf8');
      expect(source, `${file} sets the agent option the line names`).toContain('keyring_agent_option="${keyring_agent_program}|--no-options"');
      expect(source, `${file} has scdaemon / dirmngr nowhere`).not.toMatch(/^[^#]*\b(scdaemon|dirmngr)\b/m);
    }
  });

  it('creates a missing lock file as an empty regular file and passes it', async () => {
    const c = await makeCase();
    const result = await runScript(c);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('DOCUMENT_STORAGE_DIR is not a directory');
    for (const [, lockPath] of LOCKS) {
      expect(statSync(lockPath(c)).isFile()).toBe(true);
      expect(statSync(lockPath(c)).size).toBe(0);
    }
  });

  // L-2: the symlink check and the open are two steps, so a link swapped in between could still be followed. The open itself
  // must not be able to create or change anything (no O_CREAT, no truncation): a missing lock is made with noclobber (O_EXCL never
  // follows a link) and the lock is opened read-only. The source is read here because the race cannot be hit on demand.
  it('opens both locks read-only after a noclobber create, never for writing', () => {
    const source = readFileSync(script, 'utf8');
    for (const [fd, lock] of [['9', '"$state_dir/backup.lock"'], ['8', '"$tmp_root/.kanei-backup-tmp.lock"']] as const) {
      expect(source).toContain(`[[ -e ${lock} ]] || ( set -o noclobber; : > ${lock} ) 2>/dev/null || true`);
      expect(source).toContain(`if ! { exec ${fd}<${lock}; } 2>/dev/null; then`);
      expect(source).toContain(`if ! lock_fd_matches_path ${fd} ${lock}; then`);
      expect(source).not.toMatch(new RegExp(`exec ${fd}(>|>>|<>)`));
    }
  });

  // L-2: after the open, what was opened must be the regular file now at the path (same device and inode). The function is cut out
  // of the script and run in a harness that opens fd 9 and then changes the path, the way a swap after the check would.
  describe('lock_fd_matches_path (L-2)', () => {
    async function harness(swap: string) {
      const c = await makeCase();
      const file = path.join(c.root, 'harness.sh');
      await writeFile(file, [
        '#!/bin/bash',
        'set -u',
        `body=$(awk '/^lock_fd_matches_path\\(\\) \\{/ {on=1} on {print} on && /^\\}/ {exit}' ${JSON.stringify(script)})`,
        '[[ -n "$body" ]] || { echo no-function; exit 9; }',
        'eval "$body"',
        'cd "$1"',
        'printf "first\\n" > lock; printf "other\\n" > other; mkdir d',
        'exec 9<lock',
        swap,
        'if lock_fd_matches_path 9 "$1/lock"; then echo MATCH; else echo REFUSE; fi'
      ].join('\n'), { mode: 0o700 });
      return new Promise<string>(resolve => execFile('bash', [file, c.root], { timeout: 30_000 }, (_e, stdout) => resolve(String(stdout).trim())));
    }
    it('matches the regular file that is still at the path', async () => {
      expect(await harness(':')).toBe('MATCH');
    });
    it('matches when a hard link to the same file is put at the path (same inode)', async () => {
      expect(await harness('ln -f lock lock.hard && mv -fT lock.hard lock')).toBe('MATCH');
    });
    it('refuses when the path became a symbolic link to the opened file', async () => {
      expect(await harness('mv lock kept && ln -s "$1/kept" lock')).toBe('REFUSE');
    });
    it('refuses when the path became another regular file', async () => {
      expect(await harness('mv -fT other lock')).toBe('REFUSE');
    });
    it('refuses when the path is gone', async () => {
      expect(await harness('mv lock gone')).toBe('REFUSE');
    });
    it('refuses when what was opened is not a regular file', async () => {
      // the directory itself is moved to the path, so device and inode agree and only the file type refuses it
      expect(await harness('exec 9<d && mv lock lock.old && mv d lock')).toBe('REFUSE');
    });
  });

  // L-B: a lock file this user cannot read (0200) fails the read-only open. Nothing changed, so it must not be reported as a race
  // ("changed while it was opened"), but as the open failure it is. Root reads any file, so this needs a non-root user.
  for (const [label, lockPath] of LOCKS) {
    it(`refuses an unreadable file at ${label} as "could not be opened for reading", not as a change`, async () => {
      expect(process.getuid?.(), 'this check needs a non-root user').not.toBe(0);
      const c = await makeCase();
      await writeFile(lockPath(c), PRECIOUS, { mode: 0o200 });
      const result = await runScript(c);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain(`refused: ${lockPath(c)} could not be opened for reading`);
      expect(result.stderr).not.toContain('changed while it was opened');
      expect(result.stderr).not.toMatch(/line \d+:|Permission denied/);
      expect(statSync(lockPath(c)).mode & 0o777).toBe(0o200);
      expect(statSync(lockPath(c)).size).toBe(PRECIOUS.length);
    });
  }

  it('records the unreadable TMPDIR lock refusal as failed with that reason', async () => {
    const c = await makeCase();
    const lock = path.join(c.tmp, '.kanei-backup-tmp.lock');
    await writeFile(lock, '', { mode: 0o200 });
    const result = await runScript(c);
    expect(result.code).toBe(2);
    const state = JSON.parse(readFileSync(path.join(c.state, 'last-attempt.json'), 'utf8')) as { status: string; reason: string };
    expect(state).toMatchObject({ status: 'failed', reason: `refused: ${lock} could not be opened for reading` });
  });

  // L-A: the locks are opened read-only, so in a shared sticky TMPDIR (/tmp) a lock file another user made (and keeps flocked)
  // would open fine and refuse every run "quietly" (no state, no alert). What was opened must belong to this user.
  describe('lock file owned by another user (L-A)', () => {
    it('lock_fd_owned_by_me refuses an existing file this user does not own (opened read-only, never written)', async () => {
      expect(process.getuid?.(), 'this check needs a non-root user').not.toBe(0);
      const foreign = ['/etc/passwd', '/etc/group', '/etc/hostname'].find(candidate => existsSync(candidate) && statSync(candidate).uid !== process.getuid?.());
      expect(foreign, 'an existing readable file owned by someone else').toBeDefined();
      const before = readFileSync(foreign as string);
      const c = await makeCase();
      const file = path.join(c.root, 'owner-harness.sh');
      await writeFile(file, [
        '#!/bin/bash',
        'set -u',
        `body=$(awk '/^lock_fd_owned_by_me\\(\\) \\{/ {on=1} on {print} on && /^\\}/ {exit}' ${JSON.stringify(script)})`,
        '[[ -n "$body" ]] || { echo no-function; exit 9; }',
        'eval "$body"',
        'printf "mine\\n" > "$2"',
        'exec 9<"$1"',
        'if lock_fd_owned_by_me 9; then echo FOREIGN-MATCH; else echo FOREIGN-REFUSE; fi',
        'exec 9<"$2"',
        'if lock_fd_owned_by_me 9; then echo OWN-MATCH; else echo OWN-REFUSE; fi'
      ].join('\n'), { mode: 0o700 });
      const out = await new Promise<string>(resolve => execFile('bash', [file, foreign as string, path.join(c.root, 'own')], { timeout: 30_000 }, (_e, stdout) => resolve(String(stdout).trim())));
      expect(out.split('\n')).toEqual(['FOREIGN-REFUSE', 'OWN-MATCH']);
      expect(readFileSync(foreign as string).equals(before)).toBe(true);
    });

    it('refuses a TMPDIR lock owned by another user with rc 2 and a fixed line, recorded as failed and alerted (not quietly)', async () => {
      const c = await makeCase();
      const lock = path.join(c.tmp, '.kanei-backup-tmp.lock');
      await writeFile(lock, '', { mode: 0o644 });
      const alert = path.join(c.root, 'alert.txt');
      const result = await runScript(c, { BACKUP_ALERT_CMD: `cat > ${JSON.stringify(alert)}` }, { pathPrefix: await foreignOwnerStat(c, '8') });
      const line = `refused: ${lock} is owned by another user`;
      expect(result.code).toBe(2);
      expect(result.stderr).toContain(line);
      expect(result.stderr).not.toContain('another backup is using this TMPDIR');
      expect(result.stderr).not.toContain('DOCUMENT_STORAGE_DIR');
      const state = JSON.parse(readFileSync(path.join(c.state, 'last-attempt.json'), 'utf8')) as { status: string; reason: string };
      expect(state.status).toBe('failed');
      expect(state.reason).toBe(line);
      expect(readFileSync(alert, 'utf8')).toMatch(/^KANEI backup FAILED /);
      expect(readFileSync(alert, 'utf8')).toContain(`reason: ${line};`);
    });

    it('refuses a run lock in the state folder owned by another user with rc 2 and a fixed line', async () => {
      const c = await makeCase();
      const lock = path.join(c.state, 'backup.lock');
      await writeFile(lock, '', { mode: 0o644 });
      const result = await runScript(c, {}, { pathPrefix: await foreignOwnerStat(c, '9') });
      expect(result.code).toBe(2);
      expect(result.stderr).toContain(`refused: ${lock} is owned by another user`);
      expect(result.stderr).not.toContain('DOCUMENT_STORAGE_DIR');
    });

    it('still passes both locks when they are this user\'s own files (the stand-in changes nothing else)', async () => {
      const c = await makeCase();
      const result = await runScript(c, {}, { pathPrefix: await foreignOwnerStat(c, '7') });
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('DOCUMENT_STORAGE_DIR is not a directory');
    });
  });

  /**
   * fix3 L-1: a refusal of the run lock in the state folder because of its shape (not "another backup is already running") used to
   * leave nothing but a stderr line. It now calls BACKUP_ALERT_CMD once. last-attempt.json is still not written: the run does not hold
   * the run lock, so it could overwrite the record of the run that does.
   */
  describe('state-folder run lock refusals are alerted, not recorded (L-1)', () => {
    /** A stat stand-in that reports another inode for `stat -c %d:%i:%F -- <lie path>` (what is open on the fd is reported truly). */
    async function changedInodeStat(c: Case, liePath: string) {
      const realStat = ['/usr/bin/stat', '/bin/stat'].find(candidate => existsSync(candidate));
      expect(realStat, 'a real stat binary').toBeDefined();
      const fakeBin = path.join(c.root, 'inode-bin');
      await mkdir(fakeBin, { mode: 0o700 });
      await writeFile(path.join(fakeBin, 'stat'), [
        '#!/bin/bash',
        `out=$(${realStat} "$@") || exit $?`,
        `case " $* " in *" -- ${liePath} "*) out=\${out/:/:9} ;; esac`,
        'printf "%s\\n" "$out"'
      ].join('\n'), { mode: 0o700 });
      return fakeBin;
    }
    const SHAPES: [string, string, (c: Case, lock: string) => Promise<{ pathPrefix?: string }>][] = [
      ['a symbolic link', 'is a symbolic link', async (c, lock) => {
        await writeFile(path.join(c.root, 'target'), PRECIOUS, { mode: 0o600 });
        await symlink(path.join(c.root, 'target'), lock);
        return {};
      }],
      ['a directory', 'is not a regular file', async (_c, lock) => { await mkdir(lock, { mode: 0o700 }); return {}; }],
      ['a file that changed while it was opened', 'changed while it was opened', async (c, lock) => {
        await writeFile(lock, '', { mode: 0o600 });
        return { pathPrefix: await changedInodeStat(c, lock) };
      }],
      ['an unreadable file', 'could not be opened for reading', async (_c, lock) => {
        expect(process.getuid?.(), 'this check needs a non-root user').not.toBe(0);
        await writeFile(lock, '', { mode: 0o200 });
        return {};
      }],
      ['a file owned by another user', 'is owned by another user', async (c, lock) => {
        await writeFile(lock, '', { mode: 0o644 });
        return { pathPrefix: await foreignOwnerStat(c, '9') };
      }]
    ];
    // fix4 Low-3 (i): the URLs carry a marker password, which must not reach the alert (nor stdout/stderr) of a refusal.
    const URL_MARKER = 'lockmarker5e8d21';
    const markedLockUrl = (database: string) => {
      const url = new URL(`postgresql://kanei_guard@127.0.0.1:1/${database}`);
      url.password = URL_MARKER;
      return url.toString();
    };
    for (const [label, words, prepare] of SHAPES) {
      it(`refuses ${label} at the run lock with rc 2, alerts once, and writes no last-attempt.json`, async () => {
        const c = await makeCase();
        const lock = path.join(c.state, 'backup.lock');
        const alert = path.join(c.root, 'alert.txt');
        const options = await prepare(c, lock);
        const result = await runScript(c, {
          BACKUP_ALERT_CMD: `cat >> ${JSON.stringify(alert)}`,
          DATABASE_URL: markedLockUrl('kanei_backup_guard_source'),
          BACKUP_VERIFY_DATABASE_URL: markedLockUrl('kanei_backup_verify_guard')
        }, { ...options, timeoutMs: 15_000 });
        const line = `refused: ${lock} ${words}`;
        expect(result.code).toBe(2);
        expect(readFileSync(alert, 'utf8'), 'the alert holds no value of DATABASE_URL (Low-3 i)').not.toContain(URL_MARKER);
        expect(readFileSync(alert, 'utf8')).not.toContain('kanei_backup_guard_source');
        expect(result.stderr + result.stdout).not.toContain(URL_MARKER);
        expect(result.stderr).toContain(line);
        expect(result.stdout).not.toContain('backup stage');
        expect(existsSync(path.join(c.state, 'last-attempt.json'))).toBe(false);
        expect(existsSync(alert), 'an alert was sent').toBe(true);
        const text = readFileSync(alert, 'utf8');
        expect(text.match(/^KANEI backup /gm)).toEqual(['KANEI backup ']);
        expect(text).toMatch(/^KANEI backup FAILED \d{14}\n/);
        expect(text).toContain(`reason: ${line};`);
        expect(text).toContain('last-attempt.json was not written');
        // nothing of the TMPDIR side was touched: the run stopped at the first lock
        expect(await readdir(c.tmp)).toEqual([]);
      });
    }

    it('still refuses "another backup is already running" quietly: no alert, no last-attempt.json (unchanged)', async () => {
      const c = await makeCase();
      const lock = path.join(c.state, 'backup.lock');
      const alert = path.join(c.root, 'alert.txt');
      await writeFile(lock, '', { mode: 0o600 });
      const holder = spawn('flock', ['-o', lock, 'sleep', '30'], { detached: true, stdio: 'ignore' });
      try {
        let held = false;
        for (let tenth = 0; tenth < 100 && !held; tenth += 1) {
          held = await new Promise<boolean>(resolve => execFile('flock', ['-n', lock, 'true'], error => resolve(Boolean(error))));
          if (!held) await new Promise(resolve => setTimeout(resolve, 100));
        }
        expect(held, 'the stand-in run holds the lock').toBe(true);
        const result = await runScript(c, { BACKUP_ALERT_CMD: `cat >> ${JSON.stringify(alert)}` }, { timeoutMs: 15_000 });
        expect(result.code).toBe(2);
        expect(result.stderr).toContain('another backup is already running');
        expect(existsSync(path.join(c.state, 'last-attempt.json'))).toBe(false);
        expect(existsSync(alert)).toBe(false);
      } finally {
        try { process.kill(-holder.pid!, 'SIGKILL'); } catch { /* gone */ }
      }
    });
  });
});


function gpg(home: string, args: string[], input?: string) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile('gpg', ['--homedir', home, '--batch', '--quiet', ...args], { timeout: 60_000 }, (error, stdout) => error ? reject(error) : resolve(String(stdout)));
    if (input !== undefined) child.stdin?.end(input);
  });
}

/**
 * The verification keyring check (seven-accept1 L-3): `gpg --list-secret-keys` ends with rc 0 on a keyring with no secret key, so
 * the check now looks for a `sec` record in the --with-colons listing. A keyring with no secret key stops the run with rc 2 and a
 * fixed line before the verification database is touched (no dropdb/createdb call); a keyring with one goes on to createdb.
 * Real gpg, with keyrings in this run's own folder under TMPDIR.
 */
describe('backup verification keyring check', () => {
  const NO_SECRET = 'verification keyring has no secret key';
  const CANNOT_ENCRYPT = 'BACKUP_GPG_PUBLIC_KEY cannot encrypt a test message (no usable encryption key: missing, expired or revoked)';
  const CANNOT_DECRYPT = 'verification keyring cannot decrypt a test message encrypted to BACKUP_GPG_PUBLIC_KEY';
  type Kind = 'empty' | 'public-only' | 'secret' | 'stub-primary' | 'stub-primary-no-encryption-secret' | 'encryption-secret-removed'
    | 'other-key' | 'sign-only' | 'expired' | 'revoked';
  /** What each keyring shape must do (L-E: the review's table of 10). */
  const EXPECTED: Record<Kind, string | 'createdb'> = {
    empty: NO_SECRET,
    'public-only': NO_SECRET,
    secret: 'createdb',
    'stub-primary': 'createdb',
    'stub-primary-no-encryption-secret': NO_SECRET,
    'encryption-secret-removed': CANNOT_DECRYPT,
    'other-key': CANNOT_DECRYPT,
    'sign-only': CANNOT_ENCRYPT,
    expired: CANNOT_ENCRYPT,
    revoked: CANNOT_ENCRYPT
  };

  /** Fingerprint `index` of `who` in `home` (0 = primary, 1 = its first subkey). */
  async function fingerprint(home: string, who: string, index: 0 | 1) {
    const listing = await gpg(home, ['--with-colons', '--list-keys', who]);
    const found = listing.split('\n').filter(line => line.startsWith('fpr:')).map(line => line.split(':')[9])[index];
    if (!found) throw new Error(`no fingerprint ${index} for ${who}`);
    return found;
  }
  /** A new key in its own maker home under this run's TMPDIR folder: ed25519 primary and, unless sign-only, a cv25519 encryption subkey. */
  async function makeKey(c: Case, name: string, shape: 'normal' | 'sign-only' | 'expired') {
    const maker = path.join(c.root, `gm-${name}`);
    await mkdir(maker, { mode: 0o700 });
    gpgHomes.push(maker);
    const who = `${name}@test.invalid`;
    const uid = `Kanei Guard ${name} <${who}>`;
    if (shape === 'normal') {
      await gpg(maker, ['--passphrase', '', '--quick-generate-key', uid, 'future-default', 'default', '0']);
    } else if (shape === 'sign-only') {
      await gpg(maker, ['--passphrase', '', '--quick-generate-key', uid, 'ed25519', 'sign', '0']);
    } else {
      // made in 2020 with one day of validity, so both keys are long expired now
      const past = ['--faked-system-time', '20200101T000000!', '--passphrase', ''];
      await gpg(maker, [...past, '--quick-generate-key', uid, 'ed25519', 'sign', '1d']);
      await gpg(maker, [...past, '--quick-add-key', await fingerprint(maker, who, 0), 'cv25519', 'encr', '1d']);
    }
    return { maker, who };
  }

  async function keyringCase(kind: Kind) {
    const c = await makeCase({ documents: true });
    gpgHomes.push(c.home);
    if (kind !== 'empty') {
      const shape = kind === 'sign-only' ? 'sign-only' : kind === 'expired' ? 'expired' : 'normal';
      const { maker, who } = await makeKey(c, 'a', shape);
      if (kind === 'revoked') {
        // the revocation certificate gpg wrote at creation, armed (its BEGIN line carries a ':' so it cannot be imported by accident)
        const primary = await fingerprint(maker, who, 0);
        const certificate = readFileSync(path.join(maker, 'openpgp-revocs.d', `${primary}.rev`), 'utf8').replace(/^:-----BEGIN/m, '-----BEGIN');
        await gpg(maker, ['--import'], certificate);
      }
      await writeFile(c.key, await gpg(maker, ['--armor', '--export', who]), { mode: 0o600 });
      if (kind === 'public-only') {
        await gpg(c.home, ['--import'], await gpg(maker, ['--armor', '--export', who]));
      } else if (kind === 'other-key') {
        const other = await makeKey(c, 'b', 'normal');
        await gpg(c.home, ['--import'], await gpg(other.maker, ['--armor', '--export-secret-keys', other.who]));
      } else if (kind === 'stub-primary' || kind === 'stub-primary-no-encryption-secret') {
        await gpg(c.home, ['--import'], await gpg(maker, ['--armor', '--export-secret-subkeys', who]));
      } else {
        await gpg(c.home, ['--import'], await gpg(maker, ['--armor', '--export-secret-keys', who]));
      }
      if (kind === 'stub-primary-no-encryption-secret' || kind === 'encryption-secret-removed') {
        // only the secret of the encryption subkey goes ("fpr!" names that one subkey); its public half stays
        await gpg(c.home, ['--yes', '--delete-secret-keys', `${await fingerprint(c.home, who, 1)}!`]);
      }
    }
    const before = await readdir(c.tmp);
    const result = await runScript(c);
    return { c, result, before, after: await readdir(c.tmp) };
  }

  for (const [kind, expected] of Object.entries(EXPECTED) as [Kind, string][]) {
    if (expected === 'createdb') {
      it(`goes on to the verification database with a keyring that can restore the backup (${kind})`, async () => {
        const { c, result } = await keyringCase(kind);
        expect(result.stderr).not.toMatch(/no secret key|cannot encrypt|cannot decrypt/);
        expect(result.stderr).toContain('could not create isolated restore verification database');
        expect(readFileSync(c.calls, 'utf8')).toMatch(/^createdb .*kanei_backup_verify_guard$/m);
      });
    } else {
      it(`stops with rc 2 and "${expected}" on a keyring that cannot restore the backup (${kind}), before any database call`, async () => {
        const { c, result, before, after } = await keyringCase(kind);
        expect(result.code).toBe(2);
        expect(result.stderr).toContain(expected);
        expect(result.stdout).not.toContain('backup stage');
        expect(existsSync(c.calls)).toBe(false); // no dropdb, no createdb: the verification database is never touched
        const state = JSON.parse(readFileSync(path.join(c.state, 'last-attempt.json'), 'utf8')) as { status: string; reason: string };
        expect(state).toMatchObject({ status: 'failed', reason: expected });
        // nothing of the round trip is left in TMPDIR (only the TMPDIR lock is new)
        expect(after.filter(name => !before.includes(name))).toEqual(['.kanei-backup-tmp.lock']);
      });
    }
  }

  // fix3 L-2: the keyring's gpg-agent (started by the round trip, or already running) was left behind after the run. The script's
  // cleanup now stops the agent of BACKUP_GPG_HOMEDIR, whichever way the run ends. Only this test's own keyrings are looked at.
  it('sees the gpg-agent of a test keyring while it runs (the look below is not blind)', async () => {
    const c = await makeCase();
    gpgHomes.push(c.home);
    await new Promise(resolve => execFile('gpg-connect-agent', ['--homedir', c.home, '/bye'], { timeout: 30_000 }, resolve));
    expect((await agentsOf(c.home)).length).toBe(1);
    await new Promise(resolve => execFile('gpgconf', ['--homedir', c.home, '--kill', 'gpg-agent'], { timeout: 10_000 }, resolve));
    expect(await agentsOf(c.home)).toEqual([]);
  });
  for (const kind of ['secret', 'encryption-secret-removed'] as const) {
    it(`leaves no gpg-agent of the keyring when the run fails (${kind})`, async () => {
      const { c, result } = await keyringCase(kind);
      expect(result.code).toBe(2);
      expect(result.stderr).toMatch(kind === 'secret' ? /could not create isolated restore verification database/ : /cannot decrypt/);
      expect(await agentsOf(c.home)).toEqual([]);
    });
  }

  // fix4 Low-3 (ii): a run refused quietly because another run uses its TMPDIR ("another backup is using this TMPDIR") must not
  // stop the keyring agent: that agent may belong to the run that holds the TMPDIR (it is decrypting with it).
  it('leaves the keyring agent running when the run is refused quietly at the TMPDIR lock (another run may be using it)', async () => {
    const c = await makeCase({ documents: true });
    gpgHomes.push(c.home);
    await new Promise(resolve => execFile('gpg-connect-agent', ['--homedir', c.home, '/bye'], { timeout: 30_000 }, resolve));
    expect((await agentsOf(c.home)).length, 'an agent of the test keyring runs, as in the run that holds the TMPDIR').toBe(1);
    const lock = path.join(c.tmp, '.kanei-backup-tmp.lock');
    await writeFile(lock, '', { mode: 0o600 });
    const holder = spawn('flock', ['-o', lock, 'sleep', '30'], { detached: true, stdio: 'ignore' });
    try {
      let held = false;
      for (let tenth = 0; tenth < 100 && !held; tenth += 1) {
        held = await new Promise<boolean>(resolve => execFile('flock', ['-n', lock, 'true'], error => resolve(Boolean(error))));
        if (!held) await new Promise(resolve => setTimeout(resolve, 100));
      }
      expect(held, 'the stand-in run holds the TMPDIR lock').toBe(true);
      const alert = path.join(c.root, 'alert.txt');
      const result = await runScript(c, { BACKUP_ALERT_CMD: `cat >> ${JSON.stringify(alert)}` }, { timeoutMs: 15_000 });
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('another backup is using this TMPDIR');
      expect(existsSync(alert)).toBe(false);
      expect((await agentsOf(c.home)).length, 'the agent the other run uses is still running').toBe(1);
    } finally {
      try { process.kill(-holder.pid!, 'SIGKILL'); } catch { /* gone */ }
    }
  });
});

/** The pids of the gpg-agent processes whose command line names `home` as --homedir (this test's own keyrings only). */
async function agentsOf(home: string) {
  const alive = (pid: number) => {
    try { return !readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.startsWith('Z'); } catch { return false; }
  };
  const found: number[] = [];
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    let args: string[] = [];
    try { args = readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0'); } catch { continue; }
    if (path.basename(args[0] ?? '') !== 'gpg-agent') continue;
    const at = args.indexOf('--homedir');
    if (at >= 0 && args[at + 1] === home) found.push(Number(entry));
  }
  // a stopped agent may still be on its way out: look again for up to 2 s before reporting one
  for (let tenth = 0; tenth < 20 && found.some(alive); tenth += 1) await new Promise(resolve => setTimeout(resolve, 100));
  return found.filter(alive);
}

/**
 * D4: restore-verification.sh refuses a TMPDIR (or KANEI_PREFLIGHT_TMPDIR) longer than 60 characters right after the token check,
 * before its mktemp work folder and before any database call. psql and gpg are stand-ins that record their call; the URL names
 * port 1. RESTORE_SCRIPT may name another copy of the script (mutation runs).
 */
describe('restore-verification early TMPDIR length check (D4)', () => {
  const restoreScript = process.env.RESTORE_SCRIPT ?? path.join(process.cwd(), 'scripts/restore-verification.sh');
  async function restoreCase(tmpLength: number, which: 'TMPDIR' | 'KANEI_PREFLIGHT_TMPDIR') {
    const c = await makeCase({ documents: true });
    const fakeBin = path.join(c.root, 'restore-bin');
    await mkdir(fakeBin, { mode: 0o700 });
    for (const tool of ['psql', 'gpg', 'pg_restore']) {
      await writeFile(path.join(fakeBin, tool), ['#!/bin/sh', 'printf "%s %s\\n" "$(basename "$0")" "$*" >> "$GUARD_CALLS"', 'exit 1'].join('\n'), { mode: 0o700 });
    }
    // a directory whose path is exactly tmpLength characters long
    const base = path.join(c.root, 'w');
    const sized = base + 'x'.repeat(tmpLength - base.length);
    expect(sized.length).toBe(tmpLength);
    await mkdir(sized, { mode: 0o700 });
    const short = path.join(c.root, 'tmp');
    const restored = path.join(c.root, 'restored');
    await mkdir(restored, { mode: 0o700 });
    for (const segment of ['db.gpg', 'docs.gpg', 'manifest.gpg']) await writeFile(path.join(c.root, segment), 'segment\n', { mode: 0o600 });
    const env = {
      PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
      HOME: c.root,
      GUARD_CALLS: c.calls,
      RESTORE_DATABASE_URL: 'postgresql://kanei_guard@127.0.0.1:1/kanei_restore_drill_guard',
      RESTORE_TARGET_DB: 'kanei_restore_drill_guard',
      RESTORE_CONFIRM_TOKEN: 'kanei-restore-confirm-20261119',
      BACKUP_DATABASE_GPG: path.join(c.root, 'db.gpg'),
      BACKUP_DOCUMENTS_GPG: path.join(c.root, 'docs.gpg'),
      BACKUP_MANIFEST_GPG: path.join(c.root, 'manifest.gpg'),
      RESTORE_GPG_HOMEDIR: c.home,
      RESTORED_STORAGE_DIR: restored,
      RESTORE_SOURCE_STORAGE_DIR: c.documents,
      RESTORE_REPORT: path.join(c.root, 'report.json'),
      TMPDIR: which === 'TMPDIR' ? sized : short,
      ...(which === 'KANEI_PREFLIGHT_TMPDIR' ? { KANEI_PREFLIGHT_TMPDIR: sized } : {})
    };
    const result = await new Promise<{ code: number; stdout: string; stderr: string }>(resolve => {
      execFile('bash', [restoreScript], { cwd: process.cwd(), env: childEnv(env), timeout: 60_000 }, (error, stdout, stderr) => {
        const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : -1) : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      });
    });
    const calls = existsSync(c.calls) ? readFileSync(c.calls, 'utf8') : '';
    const workFolders = [...await readdir(sized), ...await readdir(short)].filter(name => name.startsWith('kanei-restore-'));
    return { ...result, calls, workFolders };
  }

  for (const which of ['TMPDIR', 'KANEI_PREFLIGHT_TMPDIR'] as const) {
    it(`refuses a ${which} of 61 characters with rc 2 before any work folder or database call`, async () => {
      const result = await restoreCase(61, which);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('TMPDIR is too long for the schema preflight tool');
      expect(result.stdout).not.toContain('restore stage');
      expect(result.workFolders).toEqual([]);
      expect(result.calls).toBe('');
    });

    it(`goes on past the length check with a ${which} of exactly 60 characters (it reaches the first psql call)`, async () => {
      const result = await restoreCase(60, which);
      expect(result.stderr).not.toContain('too long');
      expect(result.stdout).toContain('restore stage: preparation');
      expect(result.calls).toMatch(/^psql /m);
      expect(result.workFolders).toEqual([]); // the script's own trap removed its work folder
    });
  }
});

/**
 * D5 / M-3 (i)(ii): "the password is never written to a file" was checked only by scanning the run folder every 25 ms, which cannot
 * see a file written outside that folder, or one written and removed between two scans. Here the scripts run under strace and every
 * write(2)-family call to a path (not a pipe, socket or /dev/* other than /dev/shm and /dev/mqueue) is checked for a marker password,
 * wherever the file is and however briefly it exists; the bytes written to each file are joined first, so a password written in
 * pieces is found too, and any sendfile/splice/copy_file_range into a file fails the test (L-D). strace -y prints the path behind
 * each descriptor. The URLs name port 1; psql/gpg/... are stand-ins.
 */

/** write(2)-family calls whose bytes are printed, plus the calls that move bytes between descriptors without a user buffer. */
const TRACED_CALLS = 'write,writev,pwrite64,pwritev,pwritev2,sendfile,splice,copy_file_range';
/**
 * A path behind a descriptor (strace -y) that counts as a file: any absolute path but /dev/*, except /dev/shm and /dev/mqueue, which
 * are real (tmpfs) files (L-D). Pipes and sockets print as `pipe:[n]` / `socket:[n]` and never match.
 */
const WATCHED_PATH = /^\/(?!dev\/(?!shm\/|mqueue\/))/;
const WRITE_CALL = /^(?:\[pid\s+)?\d*\]?\s*(write|writev|pwrite64|pwritev2?)\((\d+)<([^>]*)>, (.*)$/;
const COPY_CALL = /^(?:\[pid\s+)?\d*\]?\s*(sendfile|splice|copy_file_range)\((.*)$/;
/** Descriptor -> path notes in argument order, e.g. `5</home/x/out>` -> '/home/x/out'. */
const descriptorPaths = (args: string) => [...args.matchAll(/\b\d+<([^>]*)>/g)].map(match => match[1] ?? '');
/** Every quoted (C-escaped) string of the call, joined: a write's buffer, or a writev's iov_base pieces in order. */
const quotedBytes = (args: string) => [...args.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(match => match[1] ?? '').join('');

/**
 * Reads an strace log: the watched file writes, the bytes written to each file joined in call order (a marker written in two or
 * more calls to one file is still found), the files whose joined bytes hold the marker, and every sendfile/splice/copy_file_range
 * whose DESTINATION is a watched file (their bytes are not printed, so any such copy is listed and the tests refuse it).
 */
function readTrace(lines: string[], marker: string) {
  const fileWrites: string[] = [];
  const bytesByFile = new Map<string, string>();
  const copies: { call: string; destination: string; line: string }[] = [];
  for (const line of lines) {
    const [, , , file = '', args = ''] = WRITE_CALL.exec(line) ?? [];
    if (file && WATCHED_PATH.test(file)) {
      fileWrites.push(line);
      bytesByFile.set(file, (bytesByFile.get(file) ?? '') + quotedBytes(args));
      continue;
    }
    const [, call = '', copyArgs = ''] = COPY_CALL.exec(line) ?? [];
    if (call) {
      // sendfile(out, in, ...) names the destination first; splice(in, off, out, ...) and copy_file_range(in, off, out, ...) third
      const destination = descriptorPaths(copyArgs)[call === 'sendfile' ? 0 : 1];
      if (destination !== undefined && WATCHED_PATH.test(destination)) copies.push({ call, destination, line });
    }
  }
  const marked = [...bytesByFile].filter(([, bytes]) => bytes.includes(marker)).map(([file]) => file);
  return { fileWrites, marked, copies };
}

/**
 * fix7 L-3: both scripts refuse a gpg-agent found as a path with "|" in it (the --agent-program value '<gpg-agent>|--no-options' would
 * be cut there, and the agent would not start with --no-options) or as a relative path (one PATH entry that is not absolute). The
 * refusal had no test. Here the PATH starts with a folder of that shape holding a stand-in gpg-agent that only records its call;
 * the scripts must refuse with the reason, before any gpg, and never run that stand-in.
 */
describe('a gpg-agent path with "|" or a relative one is refused (fix7 L-3)', () => {
  const restoreScript = process.env.RESTORE_SCRIPT ?? path.join(process.cwd(), 'scripts/restore-verification.sh');
  const REASON = 'gpg-agent was not found as an absolute path without "|" (needed to start the keyring agent with --no-options)';
  /** A folder named `folder` under the case root holding a gpg-agent stand-in; returns the PATH entry naming it. */
  async function agentFolder(c: Case, shape: 'pipe' | 'relative') {
    const folder = shape === 'pipe' ? 'agent|bin' : 'relagentbin';
    await mkdir(path.join(c.root, folder), { mode: 0o700 });
    const agentCalls = path.join(c.root, 'agent-calls.txt');
    await writeFile(path.join(c.root, folder, 'gpg-agent'), ['#!/bin/sh', `echo called >> ${JSON.stringify(agentCalls)}`, 'exit 1', ''].join('\n'), { mode: 0o700 });
    // the relative entry is resolved against the run's cwd, which is the case root
    return { entry: shape === 'pipe' ? path.join(c.root, folder) : folder, agentCalls };
  }

  for (const shape of ['pipe', 'relative'] as const) {
    it(`backup-kanei.sh refuses a gpg-agent ${shape === 'pipe' ? 'whose path holds "|"' : 'found through a relative PATH entry'} with the reason, before any gpg`, async () => {
      const c = await makeCase({ documents: true });
      gpgHomes.push(c.home);
      const { entry, agentCalls } = await agentFolder(c, shape);
      const result = await runScript(c, {}, { pathPrefix: entry, cwd: c.root });
      expect(result.code).toBe(2);
      expect(result.stderr).toContain(REASON);
      expect(JSON.parse(readFileSync(path.join(c.state, 'last-attempt.json'), 'utf8')).reason).toBe(REASON);
      expect(result.stdout, 'no backup stage was reached').not.toContain('backup stage');
      expect(existsSync(agentCalls), 'the stand-in gpg-agent was never run').toBe(false);
      expect(existsSync(c.calls) ? readFileSync(c.calls, 'utf8') : '', 'no database tool was called').toBe('');
      expect(readdirSyncSafe(c.home).filter(name => name.startsWith('S.gpg-agent')), 'no agent socket in the keyring').toEqual([]);
    });

    it(`restore-verification.sh refuses a gpg-agent ${shape === 'pipe' ? 'whose path holds "|"' : 'found through a relative PATH entry'} with the reason, before any gpg`, async () => {
      const c = await makeCase({ documents: true });
      gpgHomes.push(c.home);
      const { entry, agentCalls } = await agentFolder(c, shape);
      const fakeBin = path.join(c.root, 'restore-bin');
      await mkdir(fakeBin, { mode: 0o700 });
      for (const tool of ['psql', 'gpg', 'pg_restore']) {
        await writeFile(path.join(fakeBin, tool), ['#!/bin/sh', 'printf "%s %s\\n" "$(basename "$0")" "$*" >> "$GUARD_CALLS"', 'exit 1'].join('\n'), { mode: 0o700 });
      }
      const restored = path.join(c.root, 'restored');
      await mkdir(restored, { mode: 0o700 });
      for (const segment of ['db.gpg', 'docs.gpg', 'manifest.gpg']) await writeFile(path.join(c.root, segment), 'segment\n', { mode: 0o600 });
      const result = await new Promise<{ code: number; stdout: string; stderr: string }>(resolve => {
        execFile('bash', [restoreScript], {
          cwd: c.root,
          timeout: 60_000,
          env: childEnv({
            PATH: `${entry}:${fakeBin}:${process.env.PATH ?? ''}`,
            HOME: c.root,
            GUARD_CALLS: c.calls,
            RESTORE_DATABASE_URL: 'postgresql://kanei_guard@127.0.0.1:1/kanei_restore_drill_guard',
            RESTORE_TARGET_DB: 'kanei_restore_drill_guard',
            RESTORE_CONFIRM_TOKEN: 'kanei-restore-confirm-20261119',
            BACKUP_DATABASE_GPG: path.join(c.root, 'db.gpg'),
            BACKUP_DOCUMENTS_GPG: path.join(c.root, 'docs.gpg'),
            BACKUP_MANIFEST_GPG: path.join(c.root, 'manifest.gpg'),
            RESTORE_GPG_HOMEDIR: c.home,
            RESTORED_STORAGE_DIR: restored,
            RESTORE_SOURCE_STORAGE_DIR: c.documents,
            RESTORE_REPORT: path.join(c.root, 'report.json'),
            TMPDIR: c.tmp
          })
        }, (error, stdout, stderr) => {
          const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : -1) : 0;
          resolve({ code, stdout: String(stdout), stderr: String(stderr) });
        });
      });
      expect(result.code).toBe(2);
      expect(result.stderr).toContain(REASON);
      expect(result.stdout, 'no restore stage was reached').not.toContain('restore stage');
      expect(existsSync(agentCalls), 'the stand-in gpg-agent was never run').toBe(false);
      expect(existsSync(c.calls) ? readFileSync(c.calls, 'utf8') : '', 'no gpg / psql / pg_restore was called').toBe('');
    });
  }
});
/** The names in `folder`, or none when it cannot be read. */
function readdirSyncSafe(folder: string) {
  try { return readdirSync(folder); } catch { return []; }
}

describe('no write of the password to any file, seen by the kernel (strace)', () => {
  // fix6 Low-2: this run's own marker (pid and a random nonce), so another run sharing TMPDIR never writes the same one
  const MARKER = `guardmarker7f3a9c-${process.pid}-${randomBytes(8).toString('hex')}`;
  /** A port-1 URL for `database` whose password is the marker (set through URL, so no credential URL is written out here). */
  const markedUrl = (database: string) => {
    const url = new URL(`postgresql://kanei_guard@127.0.0.1:1/${database}`);
    url.password = MARKER;
    return url.toString();
  };
  const restoreScript = process.env.RESTORE_SCRIPT ?? path.join(process.cwd(), 'scripts/restore-verification.sh');

  /**
   * L-3: the strace log is never a file. strace pipes it to `cat >&3` (its -o '|command' form, an untraced child of strace), and fd 3
   * is a socket this process reads; the log holds the marker (pipe writes) and the keyring round-trip text, so a log file would be left
   * behind by a SIGKILLed vitest. The traced bash first closes its own copy of fd 3, so only strace's cat holds it, and it ends when
   * strace does. The run is SIGKILLed after 120 s.
   */
  function traced(c: Case, target: string, env: Record<string, string>) {
    return new Promise<{ code: number; stderr: string; traceText: string } & ReturnType<typeof readTrace>>((resolve, reject) => {
      const child = spawn('strace', ['-f', '-qq', '-y', '-s', '65536', '-e', `trace=${TRACED_CALLS}`, '-o', '|cat >&3',
        'bash', '-c', 'exec 3>&-; exec bash "$0"', target], { cwd: process.cwd(), env: childEnv(env), stdio: ['ignore', 'ignore', 'pipe', 'pipe'] });
      const stderr: Buffer[] = [];
      const trace: Buffer[] = [];
      child.stdio[2]?.on('data', (chunk: Buffer) => stderr.push(chunk));
      child.stdio[3]?.on('data', (chunk: Buffer) => trace.push(chunk));
      const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
      child.once('error', error => {
        clearTimeout(timer);
        reject(/ENOENT/.test(String(error.message)) ? new Error('strace is required for this test (install it, e.g. apt-get install strace)') : error);
      });
      child.once('close', (exitCode, signal) => {
        clearTimeout(timer);
        const traceText = Buffer.concat(trace).toString('utf8');
        resolve({ code: signal ? -1 : exitCode ?? -1, stderr: Buffer.concat(stderr).toString('utf8'), traceText, ...readTrace(traceText.split('\n'), MARKER) });
      });
    });
  }

  // L-D: the reader is checked on synthetic strace lines (no file is written under /dev/shm or anywhere else for this).
  describe('strace log reader (L-D)', () => {
    const line = (pid: number, call: string) => `${pid} ${call}`;
    it('counts writes to /dev/shm and /dev/mqueue as file writes, and still leaves other /dev/* out', () => {
      const trace = readTrace([
        line(10, `write(3</dev/shm/kanei-x>, "${MARKER}", 17) = 17`),
        line(10, `write(4</dev/mqueue/q>, "${MARKER}", 17) = 17`),
        line(10, `write(5</dev/null>, "${MARKER}", 17) = 17`),
        line(10, `write(2</dev/pts/0>, "${MARKER}", 17) = 17`),
        line(10, `write(6<pipe:[123]>, "${MARKER}", 17) = 17`)
      ], MARKER);
      expect(trace.marked).toEqual(['/dev/shm/kanei-x', '/dev/mqueue/q']);
    });
    it('finds the marker written to one file in pieces (write, then pwrite64/writev), but not pieces spread over two files', () => {
      // the pieces are cut from this run's own marker (fix6 Low-2: it is no longer one constant)
      const [p1, p2, p3] = [MARKER.slice(0, 6), MARKER.slice(6, 9), MARKER.slice(9)];
      const [q1, q2] = [MARKER.slice(0, 8), MARKER.slice(8)];
      const trace = readTrace([
        line(10, `write(3</home/x/split>, "${p1}", ${p1.length}) = ${p1.length}`),
        line(11, `writev(3</home/x/split>, [{iov_base="${p2}", iov_len=${p2.length}}, {iov_base="${p3}", iov_len=${p3.length}}], 2) = ${p2.length + p3.length}`),
        line(10, `write(4</home/x/a>, "${q1}", ${q1.length}) = ${q1.length}`),
        line(10, `pwrite64(5</home/x/b>, "${q2}", ${q2.length}, 0) = ${q2.length}`)
      ], MARKER);
      expect(trace.marked).toEqual(['/home/x/split']);
    });
    it('reads the arguments of an interrupted call from its "<unfinished ...>" line', () => {
      const trace = readTrace([line(12, `write(7</home/x/u>, "${MARKER}", 17 <unfinished ...>`), line(12, '<... write resumed>) = 17')], MARKER);
      expect(trace.marked).toEqual(['/home/x/u']);
    });
    it('lists sendfile, splice and copy_file_range calls whose destination is a file, and not those into a pipe or socket', () => {
      const trace = readTrace([
        line(10, 'sendfile(5</home/x/out>, 3</home/x/in>, NULL, 4096) = 10'),
        line(10, 'sendfile(6<socket:[9]>, 3</home/x/in>, NULL, 4096) = 10'),
        line(10, 'splice(3<pipe:[1]>, NULL, 5</dev/shm/s>, NULL, 4096, 0) = 10'),
        line(10, 'splice(3</home/x/in>, NULL, 4<pipe:[2]>, NULL, 4096, 0) = 10'),
        line(10, 'copy_file_range(3</home/x/in>, NULL, 4</home/x/copy>, NULL, 4096, 0) = 10')
      ], MARKER);
      expect(trace.copies.map(copy => copy.destination)).toEqual(['/home/x/out', '/dev/shm/s', '/home/x/copy']);
    });
  });

  async function restoreEnv(c: Case, form: 'PGPASSWORD' | 'URL') {
    const fakeBin = path.join(c.root, 'trace-bin');
    await mkdir(fakeBin, { mode: 0o700 });
    // psql says the target is empty, so the run goes on to the database stage, where the gpg stand-in fails
    await writeFile(path.join(fakeBin, 'psql'), ['#!/bin/sh', 'echo 0'].join('\n'), { mode: 0o700 });
    for (const tool of ['gpg', 'pg_restore']) await writeFile(path.join(fakeBin, tool), ['#!/bin/sh', 'exit 1'].join('\n'), { mode: 0o700 });
    const restored = path.join(c.root, 'restored');
    await mkdir(restored, { mode: 0o700 });
    for (const segment of ['db.gpg', 'docs.gpg', 'manifest.gpg']) await writeFile(path.join(c.root, segment), 'segment\n', { mode: 0o600 });
    return {
      PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
      HOME: c.root,
      TMPDIR: c.tmp,
      RESTORE_DATABASE_URL: form === 'URL'
        ? markedUrl('kanei_restore_drill_guard')
        : 'postgresql://kanei_guard@127.0.0.1:1/kanei_restore_drill_guard',
      ...(form === 'PGPASSWORD' ? { PGPASSWORD: MARKER } : {}),
      RESTORE_TARGET_DB: 'kanei_restore_drill_guard',
      RESTORE_CONFIRM_TOKEN: 'kanei-restore-confirm-20261119',
      BACKUP_DATABASE_GPG: path.join(c.root, 'db.gpg'),
      BACKUP_DOCUMENTS_GPG: path.join(c.root, 'docs.gpg'),
      BACKUP_MANIFEST_GPG: path.join(c.root, 'manifest.gpg'),
      RESTORE_GPG_HOMEDIR: c.home,
      RESTORED_STORAGE_DIR: restored,
      RESTORE_SOURCE_STORAGE_DIR: c.documents,
      RESTORE_REPORT: path.join(c.root, 'report.json')
    };
  }

  /**
   * fix3 L-3: the strace log itself held the marker (the pipe writes) and the keyring round-trip text, in a file in the case folder,
   * which a SIGKILLed vitest left behind. No file under the case folder may hold either after a traced run.
   */
  const ROUND_TRIP_TEXT = 'kanei backup keyring probe';
  async function filesHolding(folder: string, needles: string[]) {
    const hits: string[] = [];
    for (const entry of await readdir(folder, { withFileTypes: true, recursive: true })) {
      if (!entry.isFile()) continue;
      const file = path.join(entry.parentPath, entry.name);
      let bytes: Buffer;
      try { bytes = readFileSync(file); } catch { continue; }
      if (needles.some(needle => bytes.includes(needle))) hits.push(path.relative(folder, file));
    }
    return hits;
  }

  /**
   * fix4 Low-3 (iii): filesHolding sees the case folder only, so a copy of the strace log written next to it (directly in this
   * process's TMPDIR, or in /dev/shm) was not seen. The files in the folders below (fix5 Low-B) are listed (inode, size, mtime) before a
   * traced run; after it, a file there that is new or was written again (one copy name reused by every traced test) and holds a
   * needle is a hit. Other test files may make files there at the same time, so a new file without
   * a needle is not one (the marker and the round-trip text are in no other test's files). Unreadable files (another user's) are skipped.
   */
  /**
   * fix5 Low-B: the look went only one level deep (folders skipped) and saw neither the cwd nor, with TMPDIR elsewhere, /tmp. Now
   * [folder, depth]: tmpdir() down to depth 3 (tmpdir()/a/b/file), the cwd down to depth 2 (not into node_modules, .git, .next),
   * /dev/shm directly, and /tmp directly when tmpdir() is not /tmp. Symbolic links are not followed. Only files that are new or
   * were written again between the two listings are opened, and only to look for the test's own needles: a file that cannot be
   * read is skipped (one larger than 32 MiB was too, until fix6 Low-3), and nothing of any file's content is printed (a hit is its path).
   */
  /**
   * fix6 Low-3: the look still missed a copy four levels down in tmpdir(), one in tmpdir()/.git (the skipped names applied to every
   * root), one larger than 32 MiB (skipped), and one in /var/tmp or directly in the home folder. Now: tmpdir() is listed to any
   * depth, with a cap on the number of files (OUTSIDE_MAX_FILES; reaching it fails the test with the reason, it is not a silent
   * stop); node_modules / .git / .next are skipped under the cwd only; /var/tmp and os.homedir() are listed directly, like /dev/shm
   * (and /tmp when tmpdir() is elsewhere). A folder that is a root of its own is listed by that root only. A file of any size is read
   * from the start in chunks (up to its size when listed) until a needle is found. Only new or rewritten files are opened, only to
   * look for this run's own needles, and nothing of any file's content is printed or logged (a hit is its path).
   */
  const OUTSIDE_CHUNK_BYTES = 1024 * 1024;
  const OUTSIDE_MAX_FILES = 200_000;
  const CWD_SKIPPED_FOLDERS = new Set(['node_modules', '.git', '.next']);
  type OutsideRoot = { folder: string; depth: number; skip: Set<string> };
  const OUTSIDE_ROOTS: OutsideRoot[] = (() => {
    const roots = new Map<string, OutsideRoot>();
    const add = (where: string, depth: number, skip = new Set<string>()) => {
      const folder = path.resolve(where);
      const had = roots.get(folder);
      // the same folder twice: the wider look wins (the deeper depth, and only the names both skip)
      roots.set(folder, had
        ? { folder, depth: Math.max(had.depth, depth), skip: new Set([...had.skip].filter(name => skip.has(name))) }
        : { folder, depth, skip });
    };
    add(tmpdir(), Number.POSITIVE_INFINITY);
    add(process.cwd(), 2, CWD_SKIPPED_FOLDERS);
    add('/dev/shm', 1);
    add('/var/tmp', 1);
    add(homedir(), 1);
    if (path.resolve(tmpdir()) !== '/tmp') add('/tmp', 1);
    return [...roots.values()];
  })();
  /** What a file is (inode, size, mtime): a file written again under the same name counts as new. */
  const identity = (file: string) => {
    try { const s = statSync(file); return `${s.ino}:${s.size}:${s.mtimeMs}`; } catch { return ''; }
  };
  /** The regular files of the roots (symbolic links are not followed; unreadable folders are skipped). Throws past `maxFiles`. */
  async function collectOutsideFiles(roots: OutsideRoot[], maxFiles = OUTSIDE_MAX_FILES) {
    const files = new Set<string>();
    const rootFolders = new Set(roots.map(root => root.folder));
    const walk = async (root: OutsideRoot, folder: string, depth: number): Promise<void> => {
      for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
        const full = path.join(folder, entry.name);
        if (entry.isFile()) {
          files.add(full);
          if (files.size > maxFiles) {
            throw new Error(`the look outside the case folder found more than ${maxFiles} files (in ${root.folder}); `
              + 'run with a TMPDIR of this run\'s own so that every new file can be looked at');
          }
        } else if (entry.isDirectory() && depth > 1 && !root.skip.has(entry.name) && !rootFolders.has(full)) {
          await walk(root, full, depth - 1);
        }
      }
    };
    for (const root of roots) await walk(root, root.folder, root.depth);
    return files;
  }
  async function outsideNames() {
    const names = new Map<string, string>();
    for (const file of await collectOutsideFiles(OUTSIDE_ROOTS)) names.set(file, identity(file));
    return names;
  }
  /** True when the file holds one of the needles: read from the start in chunks (with an overlap), up to `size` bytes. */
  function fileHolds(file: string, size: number, needles: string[]) {
    const wanted = needles.map(needle => Buffer.from(needle));
    const overlap = Math.max(...wanted.map(needle => needle.length)) - 1;
    let descriptor: number;
    try { descriptor = openSync(file, 'r'); } catch { return false; }
    try {
      const buffer = Buffer.alloc(OUTSIDE_CHUNK_BYTES + overlap);
      let carried = 0;
      for (let done = 0; done < size;) {
        let read = 0;
        try { read = readSync(descriptor, buffer, carried, OUTSIDE_CHUNK_BYTES, null); } catch { return false; }
        if (read === 0) return false;
        done += read;
        const end = carried + read;
        const window = buffer.subarray(0, end);
        if (wanted.some(needle => window.includes(needle))) return true;
        carried = Math.min(overlap, end);
        buffer.copyWithin(0, end - carried, end);
      }
      return false;
    } finally {
      closeSync(descriptor);
    }
  }
  async function newOutsideFilesHolding(before: Map<string, string>, needles: string[]) {
    const hits: string[] = [];
    for (const file of await collectOutsideFiles(OUTSIDE_ROOTS)) {
      const now = identity(file);
      if (!now || before.get(file) === now) continue;
      if (fileHolds(file, Number(now.split(':')[1]), needles)) hits.push(file);
    }
    return hits.sort();
  }

  it('sees a new file holding the marker directly in TMPDIR or /dev/shm (the look outside the case folder is not blind)', async () => {
    const before = await outsideNames();
    const probe = path.join(tmpdir(), `kbg-outside-probe-${process.pid}-${Date.now()}`);
    await writeFile(probe, `x ${MARKER} x\n`, { mode: 0o600 });
    try {
      expect(await newOutsideFilesHolding(before, [MARKER])).toEqual([probe]);
      // the same name written again after a new listing is seen too (a later traced test reusing one copy name)
      const again = await outsideNames();
      expect(await newOutsideFilesHolding(again, [MARKER])).toEqual([]);
      await new Promise(resolve => setTimeout(resolve, 20));
      await writeFile(probe, `y ${MARKER} y y\n`, { mode: 0o600 });
      expect(await newOutsideFilesHolding(again, [MARKER])).toEqual([probe]);
    } finally {
      await rm(probe, { force: true });
    }
    expect(await newOutsideFilesHolding(before, [MARKER])).toEqual([]);
  });

  it('sees a new file holding the marker two and three levels down in TMPDIR and in the cwd, and lists /tmp when TMPDIR is elsewhere (fix5 Low-B)', async () => {
    const roots = new Map(OUTSIDE_ROOTS.map(root => [root.folder, root.depth]));
    expect(roots.get(path.resolve(tmpdir())) ?? 0, 'tmpdir() at least 3 deep (any depth since fix6 Low-3)').toBeGreaterThanOrEqual(3);
    expect(roots.get(path.resolve(process.cwd())) ?? 0).toBeGreaterThanOrEqual(2);
    expect(roots.get('/dev/shm') ?? 0).toBeGreaterThanOrEqual(1);
    // /tmp is only listed here, not written to: it is no folder of this test's own when TMPDIR points elsewhere
    expect(roots.get('/tmp') ?? 0, '/tmp directly, also when TMPDIR is not /tmp').toBeGreaterThanOrEqual(1);
    const before = await outsideNames();
    const tag = `kbg-low-b-${process.pid}-${Date.now()}`;
    const sub = path.join(tmpdir(), tag);
    const two = path.join(sub, 'copy.log');
    const three = path.join(sub, 'inner', 'copy.log');
    const quiet = path.join(sub, 'inner', 'other.log');
    const inCwd = path.join(process.cwd(), `${tag}.log`);
    try {
      await mkdir(path.join(sub, 'inner'), { recursive: true, mode: 0o700 });
      for (const file of [two, three, inCwd]) await writeFile(file, `x ${MARKER} x\n`, { mode: 0o600 });
      await writeFile(quiet, 'no needle here\n', { mode: 0o600 });
      expect(await newOutsideFilesHolding(before, [MARKER])).toEqual([two, three, inCwd].sort());
    } finally {
      await rm(sub, { recursive: true, force: true });
      await rm(inCwd, { force: true });
    }
    expect(await newOutsideFilesHolding(before, [MARKER])).toEqual([]);
  });

  it('sees a new file holding the marker at any depth in TMPDIR, in TMPDIR\'s .git / node_modules / .next, and in a file of any size; lists /var/tmp and the home folder (fix6 Low-3)', async () => {
    const byFolder = new Map(OUTSIDE_ROOTS.map(root => [root.folder, root]));
    expect(byFolder.get(path.resolve(tmpdir()))?.depth, 'tmpdir() to any depth').toBe(Number.POSITIVE_INFINITY);
    expect([...(byFolder.get(path.resolve(tmpdir()))?.skip ?? ['?'])], 'nothing is skipped under tmpdir()').toEqual([]);
    expect([...(byFolder.get(path.resolve(process.cwd()))?.skip ?? [])].sort(), 'the cwd skips these only').toEqual(['.git', '.next', 'node_modules']);
    // /var/tmp and the home folder are only listed here, not written to: they are no folders of this test's own
    for (const folder of ['/var/tmp', homedir(), '/dev/shm']) {
      expect(byFolder.get(path.resolve(folder))?.depth ?? 0, `${folder} directly`).toBeGreaterThanOrEqual(1);
    }
    const before = await outsideNames();
    const sub = path.join(tmpdir(), `kbg-low3-${process.pid}-${Date.now()}`);
    const deep = path.join(sub, 'a', 'b', 'c', 'd', 'copy.log');
    const inGit = path.join(sub, '.git', 'copy.log');
    const inModules = path.join(sub, 'node_modules', 'pkg', 'copy.log');
    const inNext = path.join(sub, '.next', 'copy.log');
    const big = path.join(sub, 'big.log');
    const straddle = path.join(sub, 'straddle.log');
    const quiet = path.join(sub, 'a', 'b', 'c', 'd', 'other.log');
    try {
      for (const file of [deep, inGit, inModules, inNext]) {
        await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        await writeFile(file, `x ${MARKER} x\n`, { mode: 0o600 });
      }
      await writeFile(quiet, 'no needle here\n', { mode: 0o600 });
      // the marker after 33 MiB of zeros, and one split over the first chunk boundary
      await writeFile(big, Buffer.concat([Buffer.alloc(33 * 1024 * 1024), Buffer.from(` ${MARKER}\n`)]), { mode: 0o600 });
      await writeFile(straddle, Buffer.concat([Buffer.alloc(OUTSIDE_CHUNK_BYTES - 5), Buffer.from(`${MARKER}\n`)]), { mode: 0o600 });
      expect(await newOutsideFilesHolding(before, [MARKER])).toEqual([deep, inGit, inModules, inNext, big, straddle].sort());
    } finally {
      await rm(sub, { recursive: true, force: true });
    }
    expect(await newOutsideFilesHolding(before, [MARKER])).toEqual([]);
  });

  it('fails with the reason when a root holds more files than the cap, instead of stopping the look quietly (fix6 Low-3)', async () => {
    const sub = await mkdtemp(path.join(tmpdir(), 'kbg-low3-cap-'));
    try {
      for (const name of ['1', '2', '3', '4']) await writeFile(path.join(sub, name), '', { mode: 0o600 });
      await expect(collectOutsideFiles([{ folder: sub, depth: Number.POSITIVE_INFINITY, skip: new Set() }], 3))
        .rejects.toThrow(/found more than 3 files \(in .*kbg-low3-cap-.*\); run with a TMPDIR of this run's own/);
      expect((await collectOutsideFiles([{ folder: sub, depth: Number.POSITIVE_INFINITY, skip: new Set() }], 4)).size).toBe(4);
    } finally {
      await rm(sub, { recursive: true, force: true });
    }
  });

  /**
   * fix6 Low-2: the marker was one constant, so another run of this file sharing TMPDIR (whose visibility test writes the marker
   * into TMPDIR) made this run's look outside see a "copy". The marker is now this run's own (pid and a random nonce); a file
   * holding another run's marker (the constant of before, or one of another pid and nonce) is not a hit.
   */
  it('does not count a file holding another run\'s marker in TMPDIR as a copy: the marker is this run\'s own (fix6 Low-2)', async () => {
    const legacy = 'guardmarker7f3a9c';
    expect(MARKER, 'the marker names this process and a nonce').toMatch(new RegExp(`^${legacy}-${process.pid}-[0-9a-f]{16}$`));
    const before = await outsideNames();
    const sub = path.join(tmpdir(), `kbg-low2-${process.pid}-${Date.now()}`);
    const neighbour = path.join(sub, 'inner', 'copy.log');
    const own = path.join(sub, 'own.log');
    try {
      await mkdir(path.join(sub, 'inner'), { recursive: true, mode: 0o700 });
      await writeFile(neighbour, `x ${legacy} x\ny ${legacy}-${process.pid + 1}-${'0'.repeat(16)} y\n`, { mode: 0o600 });
      // fix7 L-4: a run of the same pid (a pid used again, another PID namespace) differs from this one by the nonce alone. Its markers
      // (the fixed all-zero and all-one nonces, and a fresh random one) are not hits: so a nonce fixed to one of those values fails here.
      // (A random nonce of 16 zeros or 16 ones comes once in 2^63 runs.)
      const ownNonce = MARKER.slice(-16);
      expect(/^(.)\1{15}$/.test(ownNonce), 'the nonce is not one character repeated (a fixed stand-in)').toBe(false);
      const samePid = path.join(sub, 'inner', 'same-pid.log');
      let randomNonce = randomBytes(8).toString('hex');
      while (randomNonce === ownNonce) randomNonce = randomBytes(8).toString('hex');
      await writeFile(samePid, ['0'.repeat(16), '1'.repeat(16), randomNonce].map(nonce => `z ${legacy}-${process.pid}-${nonce} z\n`).join(''), { mode: 0o600 });
      await writeFile(own, `x ${MARKER} x\n`, { mode: 0o600 });
      expect(await newOutsideFilesHolding(before, [MARKER]), 'only the file with this run\'s own marker').toEqual([own]);
    } finally {
      await rm(sub, { recursive: true, force: true });
    }
  });

  for (const form of ['PGPASSWORD', 'URL'] as const) {
    it(`restore-verification.sh writes the password (given by ${form}) to no file`, async () => {
      const c = await makeCase({ documents: true });
      const env = await restoreEnv(c, form);
      const outsideBefore = await outsideNames();
      const result = await traced(c, restoreScript, env);
      expect(await newOutsideFilesHolding(outsideBefore, [MARKER]), 'no copy of the log next to the case folder (Low-3 iii)').toEqual([]);
      expect(result.stderr).not.toContain('too long');
      // it got as far as the database stage: it wrote its own connection file, so file writes are seen at all
      expect(result.fileWrites.some(line => line.includes('/connection.tsv>'))).toBe(true);
      expect(result.marked).toEqual([]);
      expect(result.copies).toEqual([]);
      expect(await filesHolding(c.root, [MARKER]), 'no file (the strace log neither) holds the marker (L-3)').toEqual([]);
    });
  }

  it('backup-kanei.sh writes the URL password to no file up to the verification database', async () => {
    const c = await makeCase({ documents: true });
    gpgHomes.push(c.home);
    const maker = path.join(c.root, 'gm');
    await mkdir(maker, { mode: 0o700 });
    gpgHomes.push(maker);
    await gpg(maker, ['--passphrase', '', '--quick-generate-key', 'Kanei Guard Test <guard@test.invalid>', 'default', 'default', '0']);
    await gpg(c.home, ['--import'], await gpg(maker, ['--armor', '--export-secret-keys', 'guard@test.invalid']));
    await writeFile(c.key, await gpg(maker, ['--armor', '--export', 'guard@test.invalid']), { mode: 0o600 });
    const outsideBefore = await outsideNames();
    const result = await traced(c, script, {
      PATH: `${bin}:${process.env.PATH ?? ''}`, HOME: c.root, GUARD_CALLS: c.calls,
      DATABASE_URL: markedUrl('kanei_backup_guard_source'),
      BACKUP_VERIFY_DATABASE_URL: markedUrl('kanei_backup_verify_guard'),
      DOCUMENT_STORAGE_DIR: c.documents, BACKUP_ROOT: c.primary, BACKUP_SECONDARY_ROOT: c.secondary, BACKUP_STATE_DIR: c.state,
      BACKUP_GPG_PUBLIC_KEY: c.key, BACKUP_GPG_HOMEDIR: c.home, BACKUP_MIN_FREE_MB: '1', TMPDIR: c.tmp, KANEI_PREFLIGHT_TMPDIR: c.tmp
    });
    expect(result.stderr).toContain('could not create isolated restore verification database');
    expect(result.fileWrites.some(line => line.includes('/last-attempt.json>') || line.includes('.last-attempt.'))).toBe(true);
    expect(result.marked).toEqual([]);
    expect(result.copies).toEqual([]);
    // the trace did see the round trip (it is in the pipe writes), and no file of the case folder holds it or the marker (L-3)
    expect(result.traceText).toContain(ROUND_TRIP_TEXT);
    expect(result.traceText).toContain(MARKER);
    expect(await filesHolding(c.root, [MARKER, ROUND_TRIP_TEXT])).toEqual([]);
    // outside the case folder, the round trip is looked for as THIS run's own text (its timestamp and the script's pid): the fixed
    // prefix alone is in files of others too (a shell history, another run's log), which a rewrite would make look new (fix6 Low-3)
    const ownRoundTrip = result.traceText.match(new RegExp(`${ROUND_TRIP_TEXT} \\d{14} \\d+`))?.[0];
    expect(ownRoundTrip, 'the round trip text of this run, with its timestamp and pid').toBeDefined();
    expect(await newOutsideFilesHolding(outsideBefore, [MARKER, ownRoundTrip!]), 'no copy of the log next to the case folder (Low-3 iii)').toEqual([]);
  });
});
