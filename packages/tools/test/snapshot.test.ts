import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, linkSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { captureWorkspace, restoreWorkspace, writeSeedFile } from '../src/environment/snapshot.js';

const temporary: string[] = [];
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'agentos-snapshot-'));
  temporary.push(root);
  const workspace = join(root, 'workspace');
  const store = join(root, 'store');
  const outside = join(root, 'outside');
  mkdirSync(join(workspace, 'nested'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(workspace, 'nested/file'), 'snapshot');
  writeFileSync(join(outside, 'file'), 'private');
  const snapshot = captureWorkspace({ workspaceDir: workspace, storeDir: store, kind: 'test' });
  return { root, workspace, store, outside, snapshot };
}

describe('workspace snapshot confinement and integrity', () => {
  it('restores verified contents, skips unchanged files, and removes only extra regular files', () => {
    const f = fixture();
    expect(restoreWorkspace(f.snapshot)).toEqual({ written: 0, skipped: 1, removed: 0 });
    writeFileSync(join(f.workspace, 'nested/file'), 'changed');
    writeFileSync(join(f.workspace, 'extra'), 'extra');
    expect(restoreWorkspace(f.snapshot, { removeExtra: true })).toEqual({ written: 1, skipped: 0, removed: 1 });
    expect(readFileSync(join(f.workspace, 'nested/file'), 'utf8')).toBe('snapshot');
    expect(existsSync(join(f.workspace, 'extra'))).toBe(false);
  });

  it.each(['../outside/file', '/tmp/escaped', 'nested/../../outside/file', 'nested\\..\\file', '.git/config', 'nested//file'])('rejects manifest path %s before writing', (path) => {
    const f = fixture();
    const file = f.snapshot.files![0]!;
    f.snapshot.files = [{ ...file, path }];
    expect(() => restoreWorkspace(f.snapshot)).toThrow(/snapshot file/i);
    expect(readFileSync(join(f.outside, 'file'), 'utf8')).toBe('private');
  });

  it('rejects directory symlinks without touching external files', () => {
    const f = fixture();
    rmSync(join(f.workspace, 'nested'), { recursive: true });
    symlinkSync(f.outside, join(f.workspace, 'nested'));
    expect(() => restoreWorkspace(f.snapshot)).toThrow(/real directory/);
    expect(readFileSync(join(f.outside, 'file'), 'utf8')).toBe('private');
  });

  it('rejects a symlinked target file', () => {
    const f = fixture();
    rmSync(join(f.workspace, 'nested/file'));
    symlinkSync(join(f.outside, 'file'), join(f.workspace, 'nested/file'));
    expect(() => restoreWorkspace(f.snapshot)).toThrow(/regular file/);
    expect(readFileSync(join(f.outside, 'file'), 'utf8')).toBe('private');
  });

  it('replaces a hardlinked target without changing its external inode', () => {
    const f = fixture();
    rmSync(join(f.workspace, 'nested/file'));
    linkSync(join(f.outside, 'file'), join(f.workspace, 'nested/file'));
    expect(restoreWorkspace(f.snapshot).written).toBe(1);
    expect(readFileSync(join(f.outside, 'file'), 'utf8')).toBe('private');
    expect(readFileSync(join(f.workspace, 'nested/file'), 'utf8')).toBe('snapshot');
  });

  it('rejects a symlinked workspace root', () => {
    const f = fixture();
    rmSync(f.workspace, { recursive: true });
    symlinkSync(f.outside, f.workspace);
    expect(() => restoreWorkspace(f.snapshot)).toThrow(/real directory/);
  });

  it('rejects a symlinked blob and corrupt blob contents', () => {
    const f = fixture();
    const blob = join(f.store, 'blobs', f.snapshot.files![0]!.sha256);
    writeFileSync(blob, 'tampered');
    expect(() => restoreWorkspace(f.snapshot)).toThrow(/integrity/);
    rmSync(blob);
    symlinkSync(join(f.outside, 'file'), blob);
    expect(() => restoreWorkspace(f.snapshot)).toThrow(/regular file/);
  });

  it('rejects a symlinked blob directory during capture and restore', () => {
    const f = fixture();
    rmSync(join(f.store, 'blobs'), { recursive: true });
    symlinkSync(f.outside, join(f.store, 'blobs'));
    expect(() => captureWorkspace({ workspaceDir: f.workspace, storeDir: f.store, kind: 'test' })).toThrow(/real directory/);
    expect(() => restoreWorkspace(f.snapshot)).toThrow(/real directory/);
  });

  it('rejects invalid hashes, sizes and duplicate entries', () => {
    const f = fixture();
    const file = f.snapshot.files![0]!;
    for (const fields of [{ sha256: '../file' }, { size: -1 }, { size: 0.5 }]) {
      expect(() => restoreWorkspace({ ...f.snapshot, files: [{ ...file, ...fields }] })).toThrow(/metadata/);
    }
    expect(() => restoreWorkspace({ ...f.snapshot, files: [file, file] })).toThrow(/metadata/);
  });

  it('does not capture symlinked files or directories', () => {
    const f = fixture();
    symlinkSync(join(f.outside, 'file'), join(f.workspace, 'linked-file'));
    symlinkSync(f.outside, join(f.workspace, 'linked-directory'));
    expect(captureWorkspace({ workspaceDir: f.workspace, storeDir: f.store, kind: 'test' }).files).toHaveLength(1);
  });

  it('rejects unsafe seed paths and directory symlinks', () => {
    const f = fixture();
    expect(() => writeSeedFile(f.workspace, '../outside/file', 'bad')).toThrow(/snapshot file/);
    symlinkSync(f.outside, join(f.workspace, 'linked'));
    expect(() => writeSeedFile(f.workspace, 'linked/file', 'bad')).toThrow(/real directory/);
    expect(readFileSync(join(f.outside, 'file'), 'utf8')).toBe('private');
  });
});
