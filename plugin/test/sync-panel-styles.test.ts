import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const css = readFileSync(fileURLToPath(new URL('../../styles.css', import.meta.url)), 'utf8');
const bare = css.replace(/\/\*[\s\S]*?\*\//g, '');
/** The body of the first rule whose selector is exactly `selector`. */
const rule = (selector: string): string => {
  const start = bare.indexOf(`${selector} {`);
  expect(start, selector).toBeGreaterThanOrEqual(0);
  return bare.slice(start, bare.indexOf('}', start));
};

describe('styles.css sync panel', () => {
  it('makes the phone panel a bottom sheet with 16 px top corners and the safe-area inset', () => {
    const sheet = rule('.is-phone .modal.slatio-sheet');
    expect(sheet).toMatch(/border-radius:\s*16px 16px 0 0/);
    expect(sheet).toMatch(/bottom:\s*0/);
    expect(sheet).toMatch(/width:\s*100%/);
    expect(sheet).toContain('env(safe-area-inset-bottom)');
  });

  it('uses no !important, so the sheet rules are won by specificity', () => {
    expect(bare).not.toContain('!important');
  });

  it('gives phone buttons and rows a 44 px hit height', () => {
    expect(rule('.slatio-sheet .slatio-btn')).toMatch(/min-height:\s*44px/);
    expect(rule('.slatio-sheet .slatio-row')).toMatch(/min-height:\s*44px/);
  });

  it('wraps copy paths anywhere in monospace so they cannot overflow', () => {
    const path = rule('.slatio-path');
    expect(path).toMatch(/overflow-wrap:\s*anywhere/);
    expect(path).toContain('var(--font-monospace)');
  });

  it('lets the row text shrink so buttons never push it past the panel', () => {
    expect(rule('.slatio-row-main')).toMatch(/min-width:\s*0/);
  });

  it('spins the sync badge glyph only under no-preference motion', () => {
    const at = bare.indexOf('@media (prefers-reduced-motion: no-preference)');
    expect(at).toBeGreaterThanOrEqual(0);
    expect(bare.indexOf('.slatio-badge[data-spin="true"]')).toBeGreaterThan(at);
  });

  it('colors the badge glyph by role with the status tokens', () => {
    for (const role of ['ok', 'work', 'warn', 'err', 'off']) {
      expect(bare).toContain(`.slatio-badge[data-role="${role}"] .slatio-glyph`);
    }
  });
});
