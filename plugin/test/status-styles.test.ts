import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import tokens from '../src/ui/tokens.json';

const css = readFileSync(fileURLToPath(new URL('../../styles.css', import.meta.url)), 'utf8');
const bare = css.replace(/\/\*[\s\S]*?\*\//g, '');
const ROLES = ['ok', 'work', 'warn', 'err', 'off'] as const;
const contrast = bare.indexOf('@media (prefers-contrast: more)');
const THEMES = { light: ['light', bare.slice(0, contrast)], dark: ['dark', bare.slice(0, contrast)], 'high-light': ['light', bare.slice(contrast)], 'high-dark': ['dark', bare.slice(contrast)] } as const;

describe('styles.css status colors', () => {
  for (const theme of Object.keys(THEMES) as Array<keyof typeof THEMES>) {
    it(`matches tokens.json for the ${theme} theme`, () => {
      const [name, part] = THEMES[theme];
      const block = new RegExp(`\\.theme-${name}\\s*\\{([^}]*)\\}`).exec(part);
      expect(block, `.theme-${name} block`).not.toBeNull();
      const declared = new Map<string, string>();
      for (const match of block![1]!.matchAll(/--slatio-(\w+)-glyph:\s*(#[0-9A-Fa-f]{6})\s*;/g)) declared.set(match[1]!, match[2]!.toUpperCase());
      expect([...declared.keys()].sort()).toEqual([...ROLES].sort());
      const expected = tokens[theme] as Record<string, string>;
      for (const role of ROLES) expect(declared.get(role), `${role}-glyph (${theme})`).toBe(expected[`${role}-glyph`]!.toUpperCase());
    });
  }

  for (const theme of Object.keys(THEMES) as Array<keyof typeof THEMES>) {
    it(`takes the pairing code accent from the brand token for the ${theme} theme`, () => {
      const [name, part] = THEMES[theme];
      const block = new RegExp(`\\.theme-${name}\\s*\\{([^}]*)\\}`).exec(part);
      const accent = /--slatio-code:\s*(#[0-9A-Fa-f]{6})\s*;/.exec(block![1]!);
      expect(accent?.[1]?.toUpperCase()).toBe((tokens[theme] as Record<string, string>).brand!.toUpperCase());
    });
  }

  it('has no status hex outside the glyph and code declarations', () => {
    const hexes = bare.match(/#[0-9A-Fa-f]{6}\b/g) ?? [];
    expect(hexes).toHaveLength((ROLES.length + 1) * 4);
  });

  it('prefixes every class selector with slatio- (theme blocks excepted)', () => {
    const preludes = bare.match(/[^{}]+(?=\{)/g) ?? [];
    const classes = preludes.flatMap(prelude => [...prelude.matchAll(/\.([A-Za-z_][\w-]*)/g)].map(match => match[1]!));
    expect(classes.length).toBeGreaterThan(0);
    const HOST = ['is-phone', 'modal', 'setting-item', 'view-header'];
    for (const prelude of preludes) {
      for (const selector of prelude.split(',')) {
        const names = [...selector.matchAll(/\.([A-Za-z_][\w-]*)/g)].map(match => match[1]!);
        const hasSlatio = names.some(name => name.startsWith('slatio-'));
        for (const name of names) {
          const allowed = name.startsWith('slatio-') || name === 'theme-light' || name === 'theme-dark' || (HOST.includes(name) && hasSlatio);
          expect(allowed, `${name} in "${selector.trim()}"`).toBe(true);
        }
      }
    }
  });

  it('animates the spin only under reduced-motion: no-preference', () => {
    const at = bare.indexOf('@media (prefers-reduced-motion: no-preference)');
    const animations = [...bare.matchAll(/animation:/g)].map(match => match.index ?? -1);
    expect(at).toBeGreaterThanOrEqual(0);
    expect(animations.length).toBeGreaterThan(0);
    expect(animations.every(index => index > at)).toBe(true);
  });
});
