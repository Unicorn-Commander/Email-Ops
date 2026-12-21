#!/usr/bin/env node
// EO-WELLKNOWN-HOST-1: bake the ring's own origin into the static
// /.well-known/mcps.json at BUILD time (shape copied from Project-Ops
// frontend/scripts/render-mcps-manifest.mjs), so a production build can never
// ship the committed dogfood host.
//
// Inputs (build-time env):
//   NEXT_PUBLIC_SITE_URL  public origin of THIS frontend, e.g.
//                         https://email-ops.unicorncommander.ai
//   NEXT_PUBLIC_API_URL   optional API base; when set, its origin wins for
//                         mcp_endpoint (same rule as lib/mcpPublicUrl.ts).
// Email-Ops serves /api/v1/mcp on the SAME origin as the site, so
// mcp_endpoint = <origin>/api/v1/mcp.
//
// When neither env var is set the file is left exactly as committed
// (local dev). An optional argv path overrides the manifest target so tests
// can render into a temp copy without touching the committed file.

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MANIFEST = path.join(HERE, '..', 'public', '.well-known', 'mcps.json');

function fail(message) {
  console.error(`render-mcps-manifest: ${message}`);
  process.exit(1);
}

function originOf(value, label) {
  const trimmed = (value ?? '').trim();
  if (!trimmed) return '';
  try {
    return new URL(trimmed).origin;
  } catch {
    fail(`${label} is not a valid absolute URL: ${trimmed}`);
  }
}

const manifestPath = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_MANIFEST;

const siteOrigin = originOf(process.env.NEXT_PUBLIC_SITE_URL, 'NEXT_PUBLIC_SITE_URL');
const apiOrigin = originOf(process.env.NEXT_PUBLIC_API_URL, 'NEXT_PUBLIC_API_URL');
const endpointOrigin = apiOrigin || siteOrigin;

if (!endpointOrigin) {
  console.log(
    'render-mcps-manifest: NEXT_PUBLIC_SITE_URL/NEXT_PUBLIC_API_URL unset — ' +
      `leaving ${manifestPath} as committed (local dev).`
  );
  process.exit(0);
}

const endpoint = `${endpointOrigin}/api/v1/mcp`;
const raw = readFileSync(manifestPath, 'utf8');
if (!/"mcp_endpoint"\s*:\s*"[^"]*"/.test(raw)) {
  fail(`no "mcp_endpoint" key found in ${manifestPath}`);
}
const rendered = raw.replace(/"mcp_endpoint"\s*:\s*"[^"]*"/, `"mcp_endpoint": ${JSON.stringify(endpoint)}`);

// GUARD: a production (unicorncommander.ai) build must not ship any
// magicunicorn.dev (dogfood) text — fail the build instead.
const endpointHost = new URL(endpointOrigin).hostname;
if (endpointHost === 'unicorncommander.ai' || endpointHost.endsWith('.unicorncommander.ai')) {
  if (rendered.includes('magicunicorn.dev')) {
    fail(
      `production build blocked: ${manifestPath} still contains magicunicorn.dev ` +
        `while rendering for production origin ${endpointOrigin}. Fix the manifest source.`
    );
  }
}

writeFileSync(manifestPath, rendered);
console.log(`render-mcps-manifest: ${manifestPath} mcp_endpoint = ${endpoint}`);
