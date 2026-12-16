// Filesystem containment helpers. Model-influenced JSON may name artifacts, but it may not
// turn those names into absolute paths, `..` traversal, or symlinks out of the run/workspace root.
import fs from 'node:fs';
import path from 'node:path';
import { runDir } from './store.mjs';

function insideReal(realRoot, realTarget) {
  return realTarget === realRoot || realTarget.startsWith(realRoot + path.sep);
}

export function containedPath(root, rel, { mustExist = false } = {}) {
  if (typeof rel !== 'string' || !rel.trim()) throw new Error('path must be a non-empty relative path');
  if (path.isAbsolute(rel) || /^[A-Za-z]:[\\/]/.test(rel)) throw new Error(`absolute paths are not allowed: ${rel}`);
  const rootResolved = path.resolve(root);
  const target = path.resolve(rootResolved, rel);
  if (!insideReal(rootResolved, target)) throw new Error(`path escapes its workspace: ${rel}`);
  const realRoot = fs.realpathSync(rootResolved);
  if (fs.existsSync(target)) {
    const realTarget = fs.realpathSync(target);
    if (!insideReal(realRoot, realTarget)) throw new Error(`symlink escapes its workspace: ${rel}`);
  } else {
    if (mustExist) throw new Error(`path does not exist: ${rel}`);
    // A not-yet-created file can still escape through a symlinked parent. Resolve the nearest
    // existing ancestor, then append the missing suffix back onto its real location.
    const missing = [];
    let ancestor = target;
    while (!fs.existsSync(ancestor)) {
      missing.unshift(path.basename(ancestor));
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
    if (fs.existsSync(ancestor)) {
      const realTarget = path.resolve(fs.realpathSync(ancestor), ...missing);
      if (!insideReal(realRoot, realTarget)) throw new Error(`symlink escapes its workspace: ${rel}`);
    }
  }
  return target;
}

export function safeRunPath(runId, rel, opts = {}) {
  return containedPath(runDir(runId), rel, opts);
}

export function safeJoinOrNull(root, rel) {
  try { return containedPath(root, decodeURIComponent(rel)); } catch { return null; }
}
