import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

// supabase-js signs out *globally* when no scope is given. Every sign-out in
// Binder used to do that, so signing out on one device ended the account's
// sessions on all the others; the next start there failed with "Invalid
// Refresh Token: Refresh Token Not Found" and showed the sign-in screen.
// Measured 2026-12-20 on the owner's tablet. Every sign-out names its scope.

function filesUnder(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

const root = new URL('..', import.meta.url).pathname;
const sources = [...filesUnder(join(root, 'src')), join(root, 'site/admin/admin.js')]
  .filter((path) => /\.(ts|tsx|js)$/.test(path));

test('no sign-out falls back to the global default', () => {
  const offenders: string[] = [];
  for (const path of sources) {
    const text = readFileSync(path, 'utf8');
    for (const match of text.matchAll(/auth\.signOut\(([^)]*)\)/g)) {
      if (!/scope:\s*'local'/.test(match[1] ?? '')) offenders.push(`${path.slice(root.length)}: ${match[0]}`);
    }
  }
  assert.deepEqual(offenders, []);
});
