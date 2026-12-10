// SPDX-FileCopyrightText: 2026 Magic Unicorn Unconventional Technology & Stuff Inc.
// SPDX-License-Identifier: Apache-2.0
//
// EO-RETIRED-PRICE-1 (KIT-244-1, seat CLFB-1208F-107 item 5G): fail when a
// retired price or retired plan name appears in any customer-facing source
// file under frontend/. Patterns live in retired-pricing.json next to this
// test. Scans sources only — the compiled bundle (dist/ or build/, when a
// build exists at test time) is scanned too. Test-only guard: this file must
// not be edited by the copy it guards.

import assert from 'node:assert/strict';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { describe, it } from 'node:test';

const FRONTEND_ROOT = __dirname;
const PATTERN_FILE = join(FRONTEND_ROOT, 'retired-pricing.json');

const SOURCE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.vue',
  '.json',
  '.html',
  '.md',
  '.jinja',
  '.j2',
  '.txt',
]);

const SKIPPED_DIRECTORIES = new Set([
  'node_modules',
  'dist',
  'build',
  '.next',
  'coverage',
  'test',
  'tests',
  '__tests__',
  '__test__',
]);

interface RetiredPattern {
  pattern: string;
  why: string;
}

interface RetiredPricingFile {
  patterns: RetiredPattern[];
}

interface Hit {
  file: string;
  line: number;
  column: number;
  text: string;
  why: string;
}

function toRepoPath(absolutePath: string): string {
  return relative(FRONTEND_ROOT, absolutePath).split(sep).join('/');
}

async function* walk(dir: string): AsyncGenerator<string> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'dist' || entry.name === 'build') continue;
      yield* walk(fullPath);
    } else if (entry.isFile()) {
      yield fullPath;
    }
  }
}

async function isUnderSkippedDirectory(filePath: string): Promise<boolean> {
  const rel = relative(FRONTEND_ROOT, filePath);
  const parts = rel.split(sep);
  return parts.slice(0, -1).some((part) => SKIPPED_DIRECTORIES.has(part));
}

async function collectSourceFiles(): Promise<string[]> {
  const files: string[] = [];
  for await (const filePath of walk(FRONTEND_ROOT)) {
    if (filePath === PATTERN_FILE) continue;
    const ext = '.' + (filePath.split('.').pop() ?? '');
    if (!SOURCE_EXTENSIONS.has(ext)) continue;
    if (await isUnderSkippedDirectory(filePath)) continue;
    files.push(filePath);
  }
  return files.sort((a, b) => toRepoPath(a).localeCompare(toRepoPath(b)));
}

async function collectBundleFiles(): Promise<string[]> {
  const bundleDirs = ['dist', 'build'];
  const files: string[] = [];
  for (const dirName of bundleDirs) {
    const dir = join(FRONTEND_ROOT, dirName);
    let info;
    try {
      info = await stat(dir);
    } catch {
      continue;
    }
    if (!info.isDirectory()) continue;
    for await (const filePath of walk(dir)) {
      const ext = '.' + (filePath.split('.').pop() ?? '');
      if (!SOURCE_EXTENSIONS.has(ext)) continue;
      files.push(filePath);
    }
  }
  return files.sort((a, b) => toRepoPath(a).localeCompare(toRepoPath(b)));
}

async function scanFiles(files: string[], patterns: RetiredPattern[]): Promise<Hit[]> {
  const hits: Hit[] = [];
  for (const filePath of files) {
    const content = await readFile(filePath, 'utf8');
    const lines = content.split('\n');
    for (const { pattern, why } of patterns) {
      const regex = new RegExp(pattern, 'g');
      for (let i = 0; i < lines.length; i++) {
        regex.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = regex.exec(lines[i])) !== null) {
          hits.push({
            file: toRepoPath(filePath),
            line: i + 1,
            column: match.index + 1,
            text: lines[i].trim(),
            why,
          });
          if (match.index === regex.lastIndex) regex.lastIndex++;
        }
      }
    }
  }
  return hits;
}

async function loadPatterns(): Promise<RetiredPattern[]> {
  const raw = JSON.parse(await readFile(PATTERN_FILE, 'utf8')) as RetiredPricingFile;
  assert.ok(Array.isArray(raw.patterns) && raw.patterns.length > 0, 'retired-pricing.json must list patterns');
  for (const entry of raw.patterns) {
    assert.ok(typeof entry.pattern === 'string' && entry.pattern.length > 0, 'pattern must be a non-empty string');
    assert.ok(typeof entry.why === 'string' && entry.why.length > 0, 'why must be a non-empty string');
    new RegExp(entry.pattern);
  }
  return raw.patterns;
}

describe('EO-RETIRED-PRICE-1 retired price and plan name guard', () => {
  it('has no retired price or plan name in customer-facing sources', async (t) => {
    const patterns = await loadPatterns();
    const sourceFiles = await collectSourceFiles();
    assert.ok(sourceFiles.length > 0, 'expected at least one customer-facing source file under frontend/');
    console.log(`retired-pricing guard: scanned ${sourceFiles.length} source files under frontend/`);
    t.diagnostic(`scanned ${sourceFiles.length} source files, ${patterns.length} patterns`);

    const hits = await scanFiles(sourceFiles, patterns);

    const bundleFiles = await collectBundleFiles();
    let bundleNote = '';
    if (bundleFiles.length > 0) {
      t.diagnostic(`scanning ${bundleFiles.length} files in dist/ or build/`);
      const bundleHits = await scanFiles(bundleFiles, patterns);
      hits.push(...bundleHits);
      bundleNote = ` and ${bundleFiles.length} bundle files`;
    } else {
      bundleNote = ' (no dist/ or build/ present, bundle scan skipped)';
    }

    assert.equal(
      hits.length,
      0,
      `retired price/plan name hits (${hits.length})${bundleNote}:\n` +
        hits
          .map((h) => `${h.file}:${h.line}:${h.column}: ${h.text}  [${h.why}]`)
          .join('\n')
    );
  });
});
