import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DockerExecutionEnvironment, type DockerRunner, type DockerRunResult } from '../src/index.js';

function recordingRunner(handler?: (args: string[]) => Partial<DockerRunResult>): { runner: DockerRunner; calls: string[][] } {
  const calls: string[][] = [];
  const runner: DockerRunner = {
    run: async (args) => {
      calls.push(args);
      const override = handler?.(args) ?? {};
      const defaultStdout = args[0] === 'run' ? 'container123\n' : args[0] === 'inspect' ? 'true' : '';
      return {
        code: override.code ?? 0,
        stdout: override.stdout ?? defaultStdout,
        stderr: override.stderr ?? '',
        timedOut: override.timedOut ?? false,
        durationMs: 5,
      };
    },
  };
  return { runner, calls };
}

describe('docker environment', () => {
  it('creates a locked-down container: no network, dropped capabilities, resource caps', async () => {
    const { runner, calls } = recordingRunner();
    const environment = new DockerExecutionEnvironment({
      workspaceDir: '/tmp/ws',
      image: 'node:20-bookworm-slim',
      runner,
    });
    await environment.create();
    const args = calls[0] ?? [];
    expect(args.slice(0, 3)).toEqual(['run', '-d', '--rm']);
    expect(args).toContain('--network');
    expect(args[args.indexOf('--network') + 1]).toBe('none');
    expect(args).toContain('--cap-drop');
    expect(args[args.indexOf('--cap-drop') + 1]).toBe('ALL');
    expect(args).toContain('--pids-limit');
    expect(args).toContain('--memory');
    expect(args).toContain('--security-opt');
    expect(args).toContain('/tmp/ws:/workspace');
    expect(await environment.isReady()).toBe(true);
  });

  it('enables the bridge network only when explicitly configured', async () => {
    const { runner, calls } = recordingRunner();
    const environment = new DockerExecutionEnvironment({ workspaceDir: '/tmp/ws', image: 'img', networkEnabled: true, runner });
    await environment.create();
    const args = calls[0] ?? [];
    expect(args[args.indexOf('--network') + 1]).toBe('bridge');
  });

  it('executes commands through docker exec in the container workdir', async () => {
    const { runner, calls } = recordingRunner((args) => (args[0] === 'exec' ? { stdout: 'output' } : {}));
    const environment = new DockerExecutionEnvironment({ workspaceDir: '/tmp/ws', image: 'img', runner });
    await environment.create();
    const result = await environment.execute({ command: 'npm', args: ['test'] });
    expect(result.stdout).toBe('output');
    const execArgs = calls[1] ?? [];
    expect(execArgs.slice(0, 2)).toEqual(['exec', '-i']);
    expect(execArgs.join(' ')).toContain('npm');
    expect(environment.containerWorkspaceDir()).toBe('/workspace');
  });

  it('quotes arguments so a crafted argument cannot inject another command', async () => {
    const { runner, calls } = recordingRunner();
    const environment = new DockerExecutionEnvironment({ workspaceDir: '/tmp/ws', image: 'img', runner });
    await environment.create();
    await environment.execute({ command: 'echo', args: ['x; rm -rf /'] });
    const execArgs = calls[1] ?? [];
    expect(execArgs[execArgs.length - 1]).toBe("echo 'x; rm -rf /'");
  });

  it('reports a failed container start with a retryable error', async () => {
    const { runner } = recordingRunner(() => ({ code: 125, stderr: 'image not found' }));
    const environment = new DockerExecutionEnvironment({ workspaceDir: '/tmp/ws', image: 'missing', runner });
    await expect(environment.create()).rejects.toMatchObject({ code: 'environment.docker_start_failed', retryable: true });
  });

  it('clears a stale deterministic container after a name conflict and retries', async () => {
    let starts = 0;
    const { runner, calls } = recordingRunner((args) => {
      if (args[0] === 'run' && starts++ === 0) return { code: 409, stderr: 'Conflict: container name is already in use' };
      return {};
    });
    const environment = new DockerExecutionEnvironment({ workspaceDir: '/tmp/ws', image: 'img', runner });
    await environment.create();
    expect(calls.map((args) => args[0])).toEqual(['run', 'rm', 'run']);
    expect(calls[1]?.slice(0, 2)).toEqual(['rm', '-f']);
    expect(await environment.isReady()).toBe(true);
  });

  it('destroys the container on cleanup', async () => {
    const { runner, calls } = recordingRunner();
    const environment = new DockerExecutionEnvironment({ workspaceDir: '/tmp/ws', image: 'img', runner });
    await environment.create();
    await environment.destroy();
    expect(calls[1]).toEqual(['rm', '-f', 'container123']);
    expect(await environment.isReady()).toBe(false);
  });
});


const snapshotFixtures: string[] = [];
afterEach(() => { for (const dir of snapshotFixtures.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function snapshotFixture(handler?: (args: string[]) => Partial<DockerRunResult>) {
  const root = mkdtempSync(join(tmpdir(), 'agentos-docker-snapshot-'));
  snapshotFixtures.push(root);
  const workspace = join(root, 'workspace');
  const recorded = recordingRunner(handler);
  const environment = new DockerExecutionEnvironment({ workspaceDir: workspace, image: 'test', runner: recorded.runner });
  return { root, workspace, environment, ...recorded };
}

describe('Docker snapshot lifecycle', () => {
  it('creates once and uses a stable exclusive name for each workspace', async () => {
    const f = snapshotFixture();
    await f.environment.create();
    await f.environment.create();
    expect(f.calls).toHaveLength(1);
    const args = f.calls[0]!;
    const name = args[args.indexOf('--name') + 1];
    expect(name).toMatch(/^kazi-agentos-[a-f0-9]{24}$/);
    const second = new DockerExecutionEnvironment({ workspaceDir: f.workspace, image: 'test', runner: f.runner });
    await second.create();
    expect(f.calls[1]![f.calls[1]!.indexOf('--name') + 1]).toBe(name);
  });

  it('pauses all container writers before capture and restore and stores blobs outside the mount', async () => {
    let capturing = true;
    const f = snapshotFixture((args) => {
      if (args[0] === 'pause' && capturing) writeFileSync(join(f.workspace, 'file'), 'captured after pause');
      if (args[0] === 'unpause' && !capturing) expect(readFileSync(join(f.workspace, 'file'), 'utf8')).toBe('captured after pause');
      return {};
    });
    await f.environment.create();
    const snapshot = await f.environment.snapshot();
    expect(String(snapshot.handle?.['storeDir']).startsWith(`${f.workspace}/`)).toBe(false);
    expect(f.calls.slice(-2).map((args) => args[0])).toEqual(['pause', 'unpause']);
    capturing = false;
    writeFileSync(join(f.workspace, 'file'), 'changed');
    await f.environment.restore(snapshot);
    expect(f.calls.slice(-2).map((args) => args[0])).toEqual(['pause', 'unpause']);
  });

  it('fails closed without writing if the container cannot be paused', async () => {
    let refusePause = false;
    const f = snapshotFixture((args) => args[0] === 'pause' && refusePause ? { code: 1 } : {});
    await f.environment.create();
    writeFileSync(join(f.workspace, 'file'), 'before');
    const snapshot = await f.environment.snapshot();
    writeFileSync(join(f.workspace, 'file'), 'must remain');
    refusePause = true;
    await expect(f.environment.restore(snapshot)).rejects.toMatchObject({ code: 'environment.pause_failed' });
    expect(readFileSync(join(f.workspace, 'file'), 'utf8')).toBe('must remain');
    await expect(f.environment.snapshot()).rejects.toMatchObject({ code: 'environment.pause_failed' });
  });

  it('unpauses even when snapshot validation fails', async () => {
    const f = snapshotFixture();
    await f.environment.create();
    mkdirSync(join(f.workspace, 'nested'));
    writeFileSync(join(f.workspace, 'nested/file'), 'before');
    const snapshot = await f.environment.snapshot();
    const outside = join(f.root, 'outside');
    mkdirSync(outside);
    rmSync(join(f.workspace, 'nested'), { recursive: true });
    symlinkSync(outside, join(f.workspace, 'nested'));
    await expect(f.environment.restore(snapshot)).rejects.toThrow(/real directory/);
    expect(f.calls.slice(-2).map((args) => args[0])).toEqual(['pause', 'unpause']);
  });

  it('rejects foreign snapshot roots and stores before pausing or writing', async () => {
    const f = snapshotFixture();
    await f.environment.create();
    const snapshot = await f.environment.snapshot();
    const calls = f.calls.length;
    await expect(f.environment.restore({ ...snapshot, workspaceDir: f.root })).rejects.toMatchObject({ code: 'environment.snapshot_mismatch' });
    await expect(f.environment.restore({ ...snapshot, handle: { storeDir: f.root } })).rejects.toMatchObject({ code: 'environment.snapshot_mismatch' });
    expect(f.calls).toHaveLength(calls);
  });

  it('reports an unpause failure instead of pretending the environment is ready', async () => {
    const f = snapshotFixture((args) => args[0] === 'unpause' ? { code: 1 } : {});
    await f.environment.create();
    await expect(f.environment.snapshot()).rejects.toMatchObject({ code: 'environment.unpause_failed' });
  });

  it('preserves both restore and unpause failures', async () => {
    let refuseResume = false;
    const f = snapshotFixture((args) => args[0] === 'unpause' && refuseResume ? { code: 1 } : {});
    await f.environment.create();
    writeFileSync(join(f.workspace, 'file'), 'before');
    const snapshot = await f.environment.snapshot();
    rmSync(join(f.workspace, 'file'));
    symlinkSync(join(f.root, 'outside'), join(f.workspace, 'file'));
    refuseResume = true;
    await expect(f.environment.restore(snapshot)).rejects.toMatchObject({
      name: 'AggregateError',
      errors: [expect.any(Error), expect.objectContaining({ code: 'environment.unpause_failed' })],
    });
  });

  it('refuses blob storage inside the untrusted container mount', () => {
    expect(() => new DockerExecutionEnvironment({ workspaceDir: '/tmp/workspace', image: 'test', snapshotStoreDir: '/tmp/workspace/blobs' }))
      .toThrow(/outside the mounted workspace/);
  });
});
