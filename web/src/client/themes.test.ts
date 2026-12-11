import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, test } from 'vitest';
import { DEFAULT_THEME, isThemeId, resolveTheme, THEMES, THEME_BOOT_SCRIPT, THEME_STORAGE_KEY, themeStylesheet } from './themes';

const classic = resolveTheme(DEFAULT_THEME);
type Role = keyof typeof classic.colors;
const textPairs: Partial<Record<Role, Role[]>> = {
  text: ['bg','panel','card','field','button','popover','termBar','commandBg','selectedBg','turnBg','secondaryBg'],
  muted: ['bg','panel','card','field','termBar','commandBg'], faint: ['bg'],
  accent: ['bg','panel','commandBg','button','accentFill','accentBadge','accentTab','secondaryBg'],
  onAccent: ['accent'], brandText: ['accent'], warn: ['bg','panel','warnBadge','termBar'], noticeText: ['warnBg'],
  danger: ['dangerBg','panel'], successText: ['selectedBg'], previewText: ['field'], termText: ['termBg'],
  xtermFg: ['xtermBg'], helperTermText: ['helperTermBg'],
};
const indicatorPairs: Partial<Record<Role, Role[]>> = {
  accent: ['bg','panel','termBar','commandBg'], accentStrong: ['selectedBg','accentTab','card','panel','termBar','bg'],
  info: ['bg','panel'], warn: ['bg'], invalid: ['field'], dangerMark: ['panel'],
};

function luminance(hex: string) {
  const linear = (offset: number) => {
    const channel = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
  };
  return .2126 * linear(1) + .7152 * linear(3) + .0722 * linear(5);
}

test('theme IDs and labels are unique and stable', () => {
  expect(THEMES.map(t => t.id)).toEqual(['altcli-classic','altcli-light','dracula','nord','one-dark','tokyo-night','catppuccin-mocha','catppuccin-latte',
    'gruvbox-dark','gruvbox-light','solarized-dark','solarized-light']);
  expect(new Set(THEMES.map(t => t.label)).size).toBe(THEMES.length);
  expect(isThemeId(DEFAULT_THEME)).toBe(true);
  expect(isThemeId('constructor')).toBe(false);
  expect(resolveTheme('altcli-light').terminal).toEqual(classic.terminal);
  // Light themes keep their dark sibling's terminal.
  expect(resolveTheme('catppuccin-latte').terminal).toEqual(resolveTheme('catppuccin-mocha').terminal);
  expect(resolveTheme('gruvbox-light').terminal).toEqual(resolveTheme('gruvbox-dark').terminal);
  expect(resolveTheme('solarized-light').terminal).toEqual(resolveTheme('solarized-dark').terminal);
});

test('Classic retains the original palette with a stronger selected border', () => {
  expect(classic.colors).toMatchObject({
    bg:'#101719', panel:'#172125', card:'#121c20', field:'#101a1d', button:'#223136', popover:'#0e1618', line:'#2c3b40',
    text:'#ecf1ed', muted:'#a0b2b7', faint:'#82979d', accent:'#bde785', onAccent:'#162210', brandText:'#132013',
    warn:'#e7c793', danger:'#f1bbb0', info:'#9fc7d2', stageBg:'#0b1113', termBar:'#111a1d', commandBg:'#1a2629',
    termBg:'#070b0d', termText:'#d5e0dd', previewText:'#d5e0dd', xtermBg:'#101719', xtermFg:'#dae4e2',
    accentFill:'#202e25', accentBadge:'#23342a', accentTab:'#293b33', selectedBg:'#1a261e', secondaryBg:'#283b30',
    accentLine:'#3a5140', accentStrong:'#6d895d', commandEdge:'#3a5140', successText:'#cfe3c4', turnBg:'#283126',
    turnLine:'#526149', warnBg:'#28251d', warnBadge:'#393123', warnLine:'#5a4c31', warnEdge:'#61543e', noticeText:'#d8c398',
    warnDim:'#b6976b', cautionLine:'#8a5a3a', dangerBg:'#332624', dangerLine:'#64453e', dangerMark:'#c97b6e',
    invalid:'#aa5555', idle:'#3d4d53', pendingBg:'#1c2327', stageLine:'#33454b', helperLine:'#7a808855',
    helperWarn:'#ad7f20', helperTermBg:'#10151d', helperTermText:'#e6ecf5',
  });
});

const rules = themeStylesheet().split('\n');
test.each(THEMES)('$label has a complete stylesheet, terminal palette and distinct surfaces', theme => {
  const { id, scheme, colors, terminal } = theme;
  const selector = (id === DEFAULT_THEME ? ':root, ' : '') + `[data-theme="${id}"]`;
  const rule = rules[THEMES.indexOf(theme)]!;
  expect(rule.startsWith(selector + '{color-scheme:' + scheme + ';')).toBe(true);
  expect(Object.keys(colors).sort()).toEqual(Object.keys(classic.colors).sort());
  for (const [role, value] of Object.entries(colors)) {
    const format = role.endsWith('Rgb') ? /^\d{1,3} \d{1,3} \d{1,3}$/ : /^#[a-f\d]{6}(?:[a-f\d]{2})?$/;
    expect(value,role).toMatch(format);
    const cssName = role.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase());
    expect(rule).toContain(`--${cssName}:${value}`);
  }
  expect(Object.keys(terminal)).toHaveLength(21); // bg, fg, two cursor colors, selection and 16 ANSI colors
  for (const value of Object.values(terminal)) expect(value).toMatch(/^#[a-f\d]{6}(?:[a-f\d]{2})?$/);
  expect(colors.stageBg).not.toBe(colors.panel);
  expect(colors.termBg).not.toBe(colors.commandBg);
});

test.each(THEMES)('$label text and meaningful indicators meet contrast targets', ({ colors }) => {
  for (const [pairs, minimum] of [[textPairs, 4.5], [indicatorPairs, 3]] as const) {
    for (const [role, backgrounds] of Object.entries(pairs)) {
      for (const bg of backgrounds) {
        const a = luminance(colors[role as Role]), b = luminance(colors[bg]);
        const ratio = (Math.max(a,b) + .05) / (Math.min(a,b) + .05);
        expect(ratio, role + ' on ' + bg).toBeGreaterThanOrEqual(minimum);
      }
    }
  }
});

test('the head script reads only the theme preference and validates it before updating the root', () => {
  for (const saved of ['nord', DEFAULT_THEME, 'bogus', '', null, new Error('storage unavailable')]) {
    const dataset: {theme?: string} = {};
    const keys: string[] = [];
    runInNewContext(THEME_BOOT_SCRIPT, { document: { documentElement: { dataset } },
      localStorage: { getItem(key: string) { keys.push(key); if (saved instanceof Error) throw saved; return saved; } } });
    expect(keys).toEqual([THEME_STORAGE_KEY]);
    expect(dataset.theme).toBe(saved === 'nord' ? saved : undefined);
  }
});

test('app color declarations use palette roles, including fallbacks and shadows', () => {
  for (const file of ['../app/globals.css', '../components/GlobalAI.module.css']) {
    const css = readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const declarations = /(?:[;{]\s*)([\w-]+)\s*:\s*([^;}]+)/g;
    for (const [,property,value] of css.matchAll(declarations)) {
      if (!/(?:color|shadow)$|^(?:background|outline|border(?:-(?:top|right|bottom|left))?)$/.test(property!)) continue;
      const rest = value!.replace(/var\(\s*--[\w-]+\s*\)/g, ' ')
        .replace(/\brgb\(\s*\/\s*[\d.%]+\s*\)/g, ' ')
        .replace(/(?:\d*\.)?\d+(?:px|rem|em|%)?/g, ' ')
        .replace(/\b(?:inset|solid|dashed|dotted|none|transparent|currentColor|inherit|auto)\b/gi, ' ');
      expect(rest, file + ' ' + property + ': ' + value).not.toMatch(/[#a-z]/i);
    }
  }
});
