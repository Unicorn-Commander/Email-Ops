import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// EO-WELLKNOWN-HOST-1: the production build must actually pass the origin
// build arg, or the render never fires and the dogfood host ships. This test
// reads the production compose file as text and asserts the Email-Ops
// frontend build block sets NEXT_PUBLIC_SITE_URL to an https origin on
// unicorncommander.ai. It FAILS if the arg is removed.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const COMPOSE = path.join(HERE, '..', '..', 'infrastructure', 'docker-compose.your-prod-host.prod.yml');

function frontendBuildBlock(text) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => /^ {2}email-ops-prod-frontend:\s*$/.test(l));
  assert.notEqual(start, -1, 'email-ops-prod-frontend service not found in compose file');
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^ {2}\S/.test(lines[i]) || /^(volumes|networks):/.test(lines[i])) {
      end = i;
      break;
    }
  }
  const block = lines.slice(start, end).join('\n');
  const buildStart = block.search(/^ {4}build:\s*$/m);
  assert.notEqual(buildStart, -1, 'frontend service has no build: block');
  let buildEnd = block.length;
  const rest = block.slice(buildStart + '    build:'.length);
  const m = rest.match(/^ {4}\S/m);
  if (m) buildEnd = buildStart + '    build:'.length + m.index;
  return block.slice(buildStart, buildEnd);
}

test('your-prod-host prod compose passes NEXT_PUBLIC_SITE_URL (https, unicorncommander.ai) to the frontend build', () => {
  const buildBlock = frontendBuildBlock(readFileSync(COMPOSE, 'utf8'));
  const m = buildBlock.match(/^\s*NEXT_PUBLIC_SITE_URL:\s*(\S+)\s*$/m);
  assert.ok(m, 'frontend build block does not set NEXT_PUBLIC_SITE_URL');
  const url = new URL(m[1]);
  assert.equal(url.protocol, 'https:');
  assert.equal(url.hostname, 'email-ops.unicorncommander.ai');
  assert.equal(url.pathname, '/');
});
