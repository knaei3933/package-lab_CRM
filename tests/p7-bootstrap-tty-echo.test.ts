import { describe, expect, it, vi } from 'vitest';
import type { SpawnSyncOptions } from 'node:child_process';

/**
 * D8 review L-2: restoring the terminal must not run stty inside the signalled
 * process group. This pins the spawnSync option, without repeating the heavier
 * real-PTY signal matrix in p7-bootstrap-int.
 */
const spawnSyncCalls = vi.hoisted(() => [] as Array<Parameters<typeof import('node:child_process').spawnSync>>);

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawnSync: (...args: Parameters<typeof import('node:child_process').spawnSync>) => {
      spawnSyncCalls.push(args);
      return { status: 0 };
    }
  };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    openSync: vi.fn(() => 42)
  };
});

const { configureTtyEcho } = await import('../scripts/bootstrap-admin.js');

describe('bootstrap terminal echo restore', () => {
  it('runs stty detached on the descriptor opened before echo was disabled', () => {
    configureTtyEcho(false);
    expect(spawnSyncCalls).toHaveLength(1);
    const [command, args] = spawnSyncCalls[0]!;
    const options = spawnSyncCalls[0]![2] as SpawnSyncOptions & { detached?: boolean, stdio: unknown[] };
    expect(command).toBe('stty');
    expect(args).toEqual(['-echo']);
    expect(options?.detached).toBe(true);
    expect(options?.stdio[0]).toBe(42);
  });
});
