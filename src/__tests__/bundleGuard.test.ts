import fs from 'fs';
import path from 'path';

// The renderer bundle loads at launch. Heavy libraries that only one
// feature needs must not be imported statically (2026-12-21: renderer.js
// was 3 MB; mediabunny alone ~1.1 MB before minify, lodash ~0.5 MB for one
// debounce, framer-motion ~0.4 MB for one tab fade).
const root = path.join(__dirname, '../renderer');

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });
}

const offenders = (pattern: RegExp) =>
  sources(root)
    .filter((file) => pattern.test(fs.readFileSync(file, 'utf8')))
    .map((file) => path.relative(root, file));

describe('renderer bundle guard', () => {
  it('loads mediabunny only when a recording starts (dynamic import)', () => {
    // `import type` is erased at build time; a value import is not.
    expect(offenders(/^import\s+(?!type\b)[^;]*from 'mediabunny'/m)).toEqual(
      [],
    );
  });

  it('imports lodash per function, never the whole library', () => {
    expect(offenders(/from 'lodash'/)).toEqual([]);
  });

  it('does not use framer-motion (a CSS animation does the tab fade)', () => {
    expect(offenders(/from 'framer-motion'/)).toEqual([]);
  });

  it('loads the meeting screen (RTM client, useMeeting) only when opened', () => {
    const app = fs.readFileSync(path.join(root, 'App.tsx'), 'utf8');
    expect(app).not.toMatch(/^import Meeting from/m);
    expect(app).toMatch(
      /lazy\(\(\) => import\('\.\/features\/Meeting\/Meeting'\)\)/,
    );
  });
});
