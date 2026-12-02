import { createHash } from 'node:crypto';
import {
  closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import type { EnvironmentSnapshot } from '@kazi-ai/agentos-core';

const IGNORED_DIRS = new Set(['.git', 'node_modules', '.kazi-snapshots']);
const SHA256 = /^[a-f0-9]{64}$/;

function digest(contents: Buffer): string {
  return createHash('sha256').update(contents).digest('hex');
}

/** Reject symlinks in every component, including the workspace and store roots. */
function directory(path: string, create = false): void {
  const absolute = resolve(path);
  const root = parse(absolute).root;
  let current = root;
  for (const part of absolute.slice(root.length).split(sep).filter(Boolean)) {
    current = join(current, part);
    let entry;
    try {
      entry = lstatSync(current);
    } catch (error) {
      if (!create || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      mkdirSync(current);
      entry = lstatSync(current);
    }
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      throw new Error(`Snapshot path is not a real directory: ${current}`);
    }
  }
}

function filePath(root: string, name: string): string {
  const parts = name.split('/');
  if (!name || isAbsolute(name) || name.includes('\\') || name.includes('\0') ||
      parts.some((part) => !part || part === '.' || part === '..' || IGNORED_DIRS.has(part))) {
    throw new Error(`Invalid snapshot file path: ${name}`);
  }
  const target = resolve(root, ...parts);
  const rel = relative(root, target);
  if (!rel || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Snapshot file escapes workspace: ${name}`);
  }
  return target;
}

function regularFile(path: string): Buffer {
  directory(dirname(path));
  const entry = lstatSync(path);
  if (entry.isSymbolicLink() || !entry.isFile()) throw new Error(`Snapshot path is not a regular file: ${path}`);
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`Snapshot path is not a regular file: ${path}`);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Replace the directory entry instead of overwriting a potentially hard-linked inode. */
function replaceFile(target: string, contents: Buffer | string): void {
  directory(dirname(target), true);
  try {
    const entry = lstatSync(target);
    if (entry.isSymbolicLink() || !entry.isFile()) throw new Error(`Snapshot target is not a regular file: ${target}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const temporary = mkdtempSync(join(dirname(target), '.kazi-restore-'));
  try {
    const staged = join(temporary, 'file');
    writeFileSync(staged, contents, { flag: 'wx' });
    directory(dirname(target));
    renameSync(staged, target);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

export interface CaptureOptions {
  workspaceDir: string;
  /** Directory holding the content-addressed blob store for snapshots. */
  storeDir: string;
  kind: string;
}

/**
 * Capture regular files as immutable, content-addressed blobs. Symlinks are not
 * captured. Callers must quiesce untrusted workspace writers during snapshot
 * operations; portable path checks cannot lock directory entries against races.
 */
export function captureWorkspace(options: CaptureOptions): EnvironmentSnapshot {
  const workspaceDir = resolve(options.workspaceDir);
  const blobDir = join(resolve(options.storeDir), 'blobs');
  directory(blobDir, true);
  const files: Array<{ path: string; sha256: string; size: number }> = [];

  const walk = (dir: string): void => {
    directory(dir);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const name = relative(workspaceDir, full).split(sep).join('/');
      filePath(workspaceDir, name);
      const buffer = regularFile(full);
      const sha256 = digest(buffer);
      const blob = join(blobDir, sha256);
      try {
        writeFileSync(blob, buffer, { flag: 'wx' });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (digest(regularFile(blob)) !== sha256) throw new Error(`Snapshot blob is corrupt: ${sha256}`, { cause: error });
      }
      files.push({ path: name, sha256, size: buffer.byteLength });
    }
  };
  if (existsSync(workspaceDir)) walk(workspaceDir);
  files.sort((left, right) => left.path.localeCompare(right.path));

  return {
    kind: options.kind,
    workspaceDir,
    files,
    capturedAt: Date.now(),
    handle: { storeDir: resolve(options.storeDir), fileCount: files.length },
  };
}

export interface RestoreOptions {
  /** Remove workspace files that are not present in the snapshot. */
  removeExtra?: boolean;
}

/** Restore verified regular files. Callers must quiesce untrusted workspace writers. */
export function restoreWorkspace(snapshot: EnvironmentSnapshot, options: RestoreOptions = {}): { written: number; skipped: number; removed: number } {
  const storeDir = typeof snapshot.handle?.['storeDir'] === 'string' ? snapshot.handle['storeDir'] : undefined;
  if (!storeDir) throw new Error(`Snapshot ${snapshot.kind} has no blob store; cannot restore`);
  const blobDir = join(resolve(storeDir), 'blobs');
  const workspaceDir = resolve(snapshot.workspaceDir);
  const expected = new Set<string>();
  // Validate the whole manifest before making any workspace changes.
  const files = (snapshot.files ?? []).map((file) => {
    const target = filePath(workspaceDir, file.path);
    if (!SHA256.test(file.sha256) || !Number.isSafeInteger(file.size) || file.size < 0 || expected.has(file.path)) {
      throw new Error(`Invalid snapshot metadata: ${file.path}`);
    }
    expected.add(file.path);
    return { ...file, target };
  });
  directory(blobDir);
  directory(workspaceDir, true);
  let written = 0;
  let skipped = 0;

  for (const file of files) {
    const blob = regularFile(join(blobDir, file.sha256));
    if (blob.byteLength !== file.size || digest(blob) !== file.sha256) {
      throw new Error(`Snapshot blob integrity check failed for ${file.path}`);
    }
    directory(dirname(file.target), true);
    try {
      const existing = regularFile(file.target);
      if (existing.byteLength === file.size && digest(existing) === file.sha256) {
        skipped += 1;
        continue;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    replaceFile(file.target, blob);
    written += 1;
  }

  let removed = 0;
  if (options.removeExtra) {
    const walk = (dir: string): void => {
      directory(dir);
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && !expected.has(relative(workspaceDir, full).split(sep).join('/'))) {
          directory(dirname(full));
          rmSync(full);
          removed += 1;
        }
      }
    };
    walk(workspaceDir);
  }
  return { written, skipped, removed };
}

export function writeSeedFile(workspaceDir: string, name: string, contents: string): void {
  replaceFile(filePath(resolve(workspaceDir), name), contents);
}

export function workspaceSizeBytes(workspaceDir: string): number {
  let total = 0;
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    directory(dir);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const metadata = lstatSync(full);
        if (metadata.isFile()) total += metadata.size;
      }
    }
  };
  walk(workspaceDir);
  return total;
}
