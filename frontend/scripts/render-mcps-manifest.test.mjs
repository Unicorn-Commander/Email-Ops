import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, 'render-mcps-manifest.mjs');
const COMMITTED = path.join(HERE, '..', 'public', '.well-known', 'mcps.json');

function run(target, env) {
  return spawnSync(process.execPath, [SCRIPT, target], {
    encoding: 'utf8',
    env: { ...process.env, NEXT_PUBLIC_SITE_URL: '', NEXT_PUBLIC_API_URL: '', ...env },
  });
}

function tempManifest() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcps-render-'));
  const target = path.join(dir, 'mcps.json');
  copyFileSync(COMMITTED, target);
  return { dir, target };
}

test('production origin render: mcp_endpoint is the site origin + /api/v1/mcp, no dogfood text', () => {
  const { dir, target } = tempManifest();
  try {
    const res = run(target, { NEXT_PUBLIC_SITE_URL: 'https://email-ops.unicorncommander.ai' });
    assert.equal(res.status, 0, res.stderr);
    const manifest = JSON.parse(readFileSync(target, 'utf8'));
    assert.equal(manifest.mcp_endpoint, 'https://email-ops.unicorncommander.ai/api/v1/mcp');
    assert.ok(!readFileSync(target, 'utf8').includes('magicunicorn.dev'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('production render fails when the manifest still names magicunicorn.dev elsewhere', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcps-render-'));
  const target = path.join(dir, 'mcps.json');
  const poisoned = readFileSync(COMMITTED, 'utf8').replace(
    '"mcp_endpoint"',
    '"support_docs": "https://email-ops.example.com/docs",\n  "mcp_endpoint"'
  );
  try {
    writeFileSync(target, poisoned);
    const res = run(target, { NEXT_PUBLIC_SITE_URL: 'https://email-ops.unicorncommander.ai' });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /magicunicorn\.dev/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('NEXT_PUBLIC_API_URL origin wins over the site URL for mcp_endpoint', () => {
  const { dir, target } = tempManifest();
  try {
    const res = run(target, {
      NEXT_PUBLIC_SITE_URL: 'https://email-ops.unicorncommander.ai',
      NEXT_PUBLIC_API_URL: 'https://email-ops.unicorncommander.ai/api/v1',
    });
    assert.equal(res.status, 0, res.stderr);
    const manifest = JSON.parse(readFileSync(target, 'utf8'));
    assert.equal(manifest.mcp_endpoint, 'https://email-ops.unicorncommander.ai/api/v1/mcp');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('env unset: file is left byte-for-byte as committed', () => {
  const { dir, target } = tempManifest();
  try {
    const before = readFileSync(target, 'utf8');
    const res = run(target, {});
    assert.equal(res.status, 0, res.stderr);
    assert.equal(readFileSync(target, 'utf8'), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
