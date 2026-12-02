import { afterEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import type { ExecutionEnvironment } from '@kazi-ai/agentos-core';
import * as environmentTools from '@kazi-ai/agentos-tools';
import { createHarness, type Harness } from './harness.js';

let harness: Harness | undefined;
afterEach(async () => { await harness?.cleanup(); harness = undefined; vi.restoreAllMocks(); });

async function dockerHarness() {
  let workspace = '';
  const environment: ExecutionEnvironment = {
    kind: 'docker', isolating: true,
    create: vi.fn(async () => undefined),
    execute: vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '', durationMs: 0, timedOut: false, stdoutTruncated: false, stderrTruncated: false })),
    snapshot: vi.fn(async () => ({ kind: 'docker', workspaceDir: workspace, files: [], capturedAt: Date.now(), handle: { storeDir: join(workspace, '..', 'snapshots') } })),
    restore: vi.fn(async () => undefined),
    destroy: vi.fn(async () => undefined),
    workspaceDir: () => workspace,
    isReady: async () => true,
    metadata: () => ({ kind: 'docker' }),
  };
  const create = vi.fn(async (run: { workspaceDir: string }) => {
    workspace = run.workspaceDir;
    await environment.create();
    return environment;
  });
  vi.spyOn(environmentTools, 'createEnvironmentProvider').mockReturnValue({ kind: 'docker', create, available: async () => true });
  const dataDir = mkdtempSync(join(tmpdir(), 'agentos-docker-runtime-'));
  harness = await createHarness({ dataDir, runtime: { environment: { kind: 'docker', workspaceRoot: join(dataDir, 'workspaces') } } });
  const run = await harness.runtime.createRun(harness.runInput());
  const ref = await harness.runtime.checkpoint(run.id);
  const checkpoint = await harness.runtime.checkpoints.get(ref.id);
  return { harness, environment, create, run, checkpoint };
}

describe('runtime Docker checkpoint routing', () => {
  it('uses the managed snapshot and restore lifecycle, records run ownership, and creates once', async () => {
    const f = await dockerHarness();
    expect(f.environment.snapshot).toHaveBeenCalledOnce();
    expect(f.environment.create).toHaveBeenCalledOnce();
    expect(f.checkpoint.environmentSnapshot?.handle?.['runId']).toBe(f.run.id);
    await f.harness.runtime.checkpoints.restore(f.checkpoint.id);
    expect(f.environment.restore).toHaveBeenCalledWith(f.checkpoint.environmentSnapshot);
    expect(f.create).toHaveBeenCalledOnce();
  });

  it('fails closed for legacy snapshots without run ownership', async () => {
    const f = await dockerHarness();
    const snapshot = f.checkpoint.environmentSnapshot!;
    await f.harness.store.checkpoints.save({ ...f.checkpoint, environmentSnapshot: { ...snapshot, handle: { storeDir: '/tmp/legacy' } } });
    await expect(f.harness.runtime.checkpoints.restore(f.checkpoint.id)).rejects.toThrow(/without run ownership/);
    expect(f.environment.restore).not.toHaveBeenCalled();
  });

  it('rejects a snapshot workspace that differs from the persisted run', async () => {
    const f = await dockerHarness();
    await f.harness.store.checkpoints.save({ ...f.checkpoint, environmentSnapshot: { ...f.checkpoint.environmentSnapshot!, workspaceDir: '/tmp/foreign-workspace' } });
    await expect(f.harness.runtime.checkpoints.restore(f.checkpoint.id)).rejects.toThrow(/does not match/);
    expect(f.environment.restore).not.toHaveBeenCalled();
  });
});
