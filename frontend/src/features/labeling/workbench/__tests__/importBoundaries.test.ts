/// <reference types="vite/client" />
import { describe, expect, it } from 'vitest';

const uiAndShortcutSources = {
  ...import.meta.glob('/src/features/labeling/workbench/ui/**/*.{ts,tsx}', {
    query: '?raw',
    import: 'default',
    eager: true,
  }),
  ...import.meta.glob('/src/features/labeling/workbench/shortcuts/**/*.{ts,tsx}', {
    query: '?raw',
    import: 'default',
    eager: true,
  }),
} as Record<string, string>;

const allWorkbenchSources = import.meta.glob(
  '/src/features/labeling/workbench/**/*.{ts,tsx}',
  { query: '?raw', import: 'default', eager: true },
) as Record<string, string>;

const pageSource = import.meta.glob('/src/features/labeling/LabelingWorkbenchPage.tsx', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

interface ImportStatement {
  specifier: string;
  typeOnly: boolean;
}

function parseImports(source: string): ImportStatement[] {
  const imports: ImportStatement[] = [];
  const fromRe = /(?:^|\n)\s*(import|export)\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g;
  let match: RegExpExecArray | null;
  while ((match = fromRe.exec(source))) {
    const kind = match[1];
    const clause = match[2];
    imports.push({
      specifier: match[3],
      typeOnly: kind === 'export' ? /^type\b/.test(clause) : /^type\b/.test(clause),
    });
  }
  const sideEffectRe = /(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g;
  while ((match = sideEffectRe.exec(source))) {
    imports.push({ specifier: match[1], typeOnly: false });
  }
  return imports;
}

const WORKBENCH_SUBDIRS = ['session', 'draft', 'canvas', 'navigation', 'dataset', 'shortcuts', 'ui'];

describe('workbench module import boundaries', () => {
  it('keeps UI and shortcut modules away from API runtime and module internals', () => {
    const violations: string[] = [];
    for (const [file, source] of Object.entries(uiAndShortcutSources)) {
      for (const { specifier, typeOnly } of parseImports(source)) {
        if (specifier.includes('/api/')) {
          if (!specifier.endsWith('/api/types') || !typeOnly) {
            violations.push(`${file}: API import must be type-only api/types (${specifier})`);
          }
        }
        if (/(?:^|\/)(workbenchUtils|useWorkbenchRefs)(?:$|[./])/.test(specifier)) {
          violations.push(`${file}: retired shared ref/util import (${specifier})`);
        }
        if (specifier.includes('navigation')) {
          violations.push(`${file}: presentation/shortcut layer must not import navigation flows (${specifier})`);
        }
        for (const subdir of WORKBENCH_SUBDIRS) {
          if (subdir === 'ui' || subdir === 'shortcuts') continue;
          // Deep imports like ../session/useWorkbenchLease or ../draft/runtime are forbidden;
          // the public directory entry (`../session`) is allowed.
          if (new RegExp(`(?:^|/)${subdir}/(?!index$)`).test(specifier)) {
            violations.push(`${file}: deep import into ${subdir} internals (${specifier})`);
          }
          if (subdir === 'session' && new RegExp(`(?:^|/)session(?:/index)?$`).test(specifier) && !typeOnly) {
            violations.push(`${file}: runtime import from session public entry (${specifier})`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('has the composition root import only workbench subdirectory public indexes', () => {
    const [file, source] = Object.entries(pageSource)[0];
    expect(file).toContain('LabelingWorkbenchPage.tsx');
    const imports = parseImports(source);
    const workbenchImports = imports.filter((i) => i.specifier.startsWith('./workbench/'));
    expect(workbenchImports.length).toBeGreaterThan(0);
    for (const { specifier } of workbenchImports) {
      expect(specifier).toMatch(/^\.\/workbench\/[a-z]+$/);
    }
  });

  it('retires the cross-module ref bag and shared workbench utils', () => {
    for (const file of Object.keys(allWorkbenchSources)) {
      expect(file).not.toMatch(/\/(useWorkbenchRefs|workbenchUtils)\.(ts|tsx)$/);
    }
    const staleImports = Object.entries(allWorkbenchSources).flatMap(([file, source]) =>
      parseImports(source)
        .filter(({ specifier }) => /(?:^|\/)(workbenchUtils|useWorkbenchRefs)(?:$|[./])/.test(specifier))
        .map(({ specifier }) => `${file} -> ${specifier}`),
    );
    expect(staleImports).toEqual([]);
  });
});
