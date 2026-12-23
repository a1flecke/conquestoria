import { createHash, type Hash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';

function addTree(hash: Hash, root: string): void {
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = resolve(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) hash.update(relative(root, path)).update('\0').update(readFileSync(path)).update('\0');
    }
  };
  walk(root);
}

/** Content hash of one or more source trees (relative paths and bytes), whatever directory they sit in. */
export function treeDigest(...roots: string[]): string {
  const hash = createHash('sha256');
  for (const root of roots) addTree(hash, root);
  return hash.digest('hex');
}
