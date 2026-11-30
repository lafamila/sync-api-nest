import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const checker = fileURLToPath(new URL('../dist/cli-profiles/check-public-assets.js', import.meta.url));

function check(cwd) {
  const result = spawnSync(process.execPath, [checker], { cwd, encoding: 'utf8' });
  assert.ifError(result.error);
  return result;
}

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'sync-profile-image-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const root = join(cwd, 'assets/cli-profiles');
  for (const version of ['v1', 'v2']) {
    const dir = join(root, version);
    mkdirSync(dir, { recursive: true });
    for (const name of ['manifest.json', 'manifest.sig', 'claude-native-v1.json', 'codex-native-v1.json']) {
      writeFileSync(join(dir, name), name === 'manifest.sig' ? Buffer.alloc(64) : '{}', { mode: 0o444 });
    }
  }
  return { cwd, root };
}

function expectUnavailable(cwd, version) {
  const result = check(cwd);
  assert.equal(result.status, 1);
  assert.equal(result.stderr.trim(), `Cannot serve the packaged public CLI profile bundle: ${version}`);
}

for (const version of ['v1', 'v2']) {
  test(`compiled image check fails for a missing ${version} sibling even with the other bundle installed`, t => {
    const { cwd, root } = fixture(t);
    const result = check(cwd);
    assert.equal(result.status, 0, result.stderr);
    rmSync(join(root, version, 'codex-native-v1.json'));
    expectUnavailable(cwd, version);
  });
}

test('compiled image check fails on unreadable files and non-traversable directories', {
  skip: !process.getuid || process.getuid() === 0,
}, t => {
  const { cwd, root } = fixture(t);
  const dir = join(root, 'v2');
  const profile = join(dir, 'claude-native-v1.json');
  chmodSync(profile, 0o000);
  expectUnavailable(cwd, 'v2');
  chmodSync(profile, 0o444);
  chmodSync(dir, 0o600);
  try {
    expectUnavailable(cwd, 'v2');
  } finally {
    chmodSync(dir, 0o755);
  }
  const result = check(cwd);
  assert.equal(result.status, 0, result.stderr);
});
