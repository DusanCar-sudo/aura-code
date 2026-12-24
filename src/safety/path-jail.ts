import * as fs from 'fs';
import * as path from 'path';

/**
 * Filesystem containment: every file tool must keep its target inside the
 * project root. Without this, a model-issued (or prompt-injected) path like
 * `../../../home/user/.ssh/authorized_keys` or an absolute `/etc/passwd`
 * resolves and reads/writes freely with the user's full privileges.
 */
export class PathJailError extends Error {
  constructor(public readonly inputPath: string, root?: string) {
    // Naming the root lets a model fix a guessed absolute path instead of retrying it.
    super(root
      ? `Path escapes the project root (${root}): ${inputPath}. Use a path relative to the project root.`
      : `Path escapes the project root: ${inputPath}`);
    this.name = 'PathJailError';
  }
}

/**
 * Resolve the deepest existing ancestor of `p` through the real filesystem
 * (following symlinks), then re-append the not-yet-existing tail. This makes
 * containment checks robust against symlink escapes: a symlink anywhere in
 * the existing prefix is resolved to its real location before we compare,
 * while still allowing writes to paths that don't exist yet.
 */
export function realpathAllowingMissing(p: string): string {
  let existing = path.resolve(p);
  const tail: string[] = [];
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break; // reached the filesystem root
    tail.unshift(path.basename(existing));
    existing = parent;
  }
  let real: string;
  try { real = fs.realpathSync(existing); }
  catch { real = existing; }
  return tail.length ? path.join(real, ...tail) : real;
}

/**
 * Resolve `inputPath` (relative to `root`, or absolute) and guarantee the
 * result stays within `root`. Throws {@link PathJailError} on escape.
 * Absolute paths outside the root, `..` traversal, and symlink escapes are
 * all rejected.
 */
export function resolveInRoot(root: string, inputPath: string): string {
  const realRoot = realpathAllowingMissing(root);
  // path.resolve ignores realRoot when inputPath is absolute; the containment
  // check below is what actually rejects an out-of-root absolute path.
  const candidate = realpathAllowingMissing(path.resolve(realRoot, inputPath ?? ''));

  const rel = path.relative(realRoot, candidate);
  const escapes = rel === '..'
    || rel.startsWith('..' + path.sep)
    || path.isAbsolute(rel);
  if (escapes) throw new PathJailError(inputPath, realRoot);

  return candidate;
}

// CLI grants apply only to file tools for this project, never to plugin loading.
let project = '';
const extraDirs = new Set<string>();

export function addToolDirectory(root: string, dir: string): void {
  if (!dir || !fs.statSync(dir).isDirectory()) throw new Error('Expected a directory');
  const next = fs.realpathSync(root);
  if (next !== project) extraDirs.clear();
  project = next;
  extraDirs.add(fs.realpathSync(dir));
}

export function resolveToolPath(root: string, input: string): string {
  try { return resolveInRoot(root, input); }
  catch (error) {
    if (!(error instanceof PathJailError) || realpathAllowingMissing(root) !== project) throw error;
    const target = path.resolve(project, input);
    for (const dir of extraDirs) {
      try { return resolveInRoot(dir, target); }
      catch (e) { if (!(e instanceof PathJailError)) throw e; }
    }
    throw error;
  }
}
