/**
 * The release app (apps/alert-release) imports these modules straight from
 * tools/src and bundles them into AppEngine functions, where `node:*` modules
 * and npm packages are not available. This test walks every static import
 * reachable from them and fails on anything that is not a relative path.
 * A module the app starts importing goes on APP_SHARED_ENTRIES.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Paths relative to tools/src. */
export const APP_SHARED_ENTRIES: string[] = [
  'lib/detector-publish.ts',
  'lib/detector-binding.ts',
  'lib/detector-notebook-read.ts',
  'lib/detector-value.ts',
  'lib/decision-states.ts',
  'lib/output-lint.ts',
  'lib/dql-command.ts',
  'lib/env-id.ts',
  'lib/detector-gates.ts',
  'lib/approval-sync.ts',
  'lib/audit-drift.ts',
  'lib/plan-signing.ts',
  'lib/release-log.ts',
  'lib/health-flags.ts',
  'lib/alert-release.ts',
  'lib/run-sequential.ts',
  'lib/function-error.ts',
  'dynatrace/bizevents.ts',
  'dynatrace/dql.ts',
  'dynatrace/settings.ts',
  'dynatrace/document.ts',
];

// Any import or re-export: `import … from '…'`, `export … from '…'`, a bare
// `import '…'`, type-only forms included. The bundler erases type imports, but
// the app's build type-checks every file they reach, and a node: import there
// fails it ("Cannot find name 'node:fs'", measured 2026-11-24).
const IMPORT_RE = /^\s*(import|export)\s+(type\s+)?(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]/gm;

function specifiersOf(file: string): string[] {
  const text = readFileSync(file, 'utf8');
  return [...text.matchAll(IMPORT_RE)].map((m) => m[3]!);
}

function unsafeImports(entries: string[]): string[] {
  const bad: string[] = [];
  const seen = new Set<string>();
  const visit = (abs: string, rel: string): void => {
    if (seen.has(abs)) return;
    seen.add(abs);
    let specs: string[];
    try {
      specs = specifiersOf(abs);
    } catch {
      bad.push(`${rel} (missing file)`);
      return;
    }
    for (const spec of specs) {
      if (!spec.startsWith('.')) {
        bad.push(`${rel} → ${spec}`);
        continue;
      }
      const next = resolve(dirname(abs), spec);
      visit(next, next.slice(SRC.length + 1).replace(/\\/g, '/'));
    }
  };
  for (const e of entries) visit(join(SRC, e), e);
  return bad;
}

describe('app-shared imports', () => {
  it('modules the app imports reach no node: or package import', () => {
    assert.deepEqual(unsafeImports(APP_SHARED_ENTRIES), []);
  });

  it('the walker catches a node: import (self-check)', () => {
    // This test file itself imports node:fs.
    assert.ok(unsafeImports(['lib/app-shared-imports.test.ts']).some((b) => b.includes('node:fs')));
  });
});
