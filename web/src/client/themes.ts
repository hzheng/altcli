import type { ITheme } from '@xterm/xterm';

export const THEME_STORAGE_KEY = 'altcli.theme';
export const DEFAULT_THEME = 'altcli-classic';

type BaseRole = 'bg' | 'panel' | 'card' | 'field' | 'button' | 'popover' | 'line'
  | 'text' | 'muted' | 'faint' | 'accent' | 'onAccent' | 'warn' | 'danger' | 'info'
  | 'stageBg' | 'termBar' | 'commandBg' | 'termBg' | 'termText';
type BaseColors = Record<BaseRole, string>;
type AnsiRow = readonly [string, string, string, string, string, string, string, string];

function terminalPalette(background: string, foreground: string, normal: AnsiRow, bright: AnsiRow,
  cursor = foreground, cursorAccent = background, selectionBackground = foreground + '4d') {
  const [black, red, green, yellow, blue, magenta, cyan, white] = normal;
  const [brightBlack, brightRed, brightGreen, brightYellow, brightBlue, brightMagenta, brightCyan, brightWhite] = bright;
  return { background, foreground, cursor, cursorAccent, selectionBackground, black, red, green, yellow, blue, magenta, cyan, white,
    brightBlack, brightRed, brightGreen, brightYellow, brightBlue, brightMagenta, brightCyan, brightWhite } satisfies ITheme;
}

// Classic retains the ANSI, cursor and selection defaults of the installed xterm 6.
const classicTerminal = terminalPalette('#101719', '#dae4e2',
  ['#2e3436', '#cc0000', '#4e9a06', '#c4a000', '#3465a4', '#75507b', '#06989a', '#d3d7cf'],
  ['#555753', '#ef2929', '#8ae234', '#fce94f', '#729fcf', '#ad7fa8', '#34e2e2', '#eeeeec'],
  '#ffffff', '#000000', '#ffffff4d');

// Adapted from the named Alacritty palettes (Apache-2.0). See NOTICE for revision and source paths.
const solarizedTerminal = terminalPalette('#002b36', '#839496',
  ['#073642', '#dc322f', '#859900', '#b58900', '#268bd2', '#d33682', '#2aa198', '#eee8d5'],
  ['#002b36', '#cb4b16', '#586e75', '#657b83', '#839496', '#6c71c4', '#93a1a1', '#fdf6e3']);
const catppuccinMochaTerminal = terminalPalette('#1e1e2e', '#cdd6f4',
  ['#45475a','#f38ba8','#a6e3a1','#f9e2af','#89b4fa','#f5c2e7','#94e2d5','#bac2de'],
  ['#585b70','#f38ba8','#a6e3a1','#f9e2af','#89b4fa','#f5c2e7','#94e2d5','#a6adc8'],
  '#f5e0dc', '#1e1e2e', '#f5e0dc4d');
const gruvboxDarkTerminal = terminalPalette('#282828', '#ebdbb2',
  ['#282828','#cc241d','#98971a','#d79921','#458588','#b16286','#689d6a','#a89984'],
  ['#928374','#fb4934','#b8bb26','#fabd2f','#83a598','#d3869b','#8ec07c','#ebdbb2']);

function mix(from: string, to: string, weight: number): string {
  const channels = [1, 3, 5].map(offset => {
    const a = parseInt(from.slice(offset, offset + 2), 16);
    const b = parseInt(to.slice(offset, offset + 2), 16);
    return Math.round(a + (b - a) * weight).toString(16).padStart(2, '0');
  });
  return '#' + channels.join('');
}

function derived(b: BaseColors, terminal: ReturnType<typeof terminalPalette>) {
  return {
    accentFill: mix(b.panel, b.accent, .09), accentBadge: mix(b.panel, b.accent, .11),
    accentTab: mix(b.panel, b.accent, .12), selectedBg: mix(b.card, b.accent, .08),
    secondaryBg: mix(b.button, b.accent, .06), accentLine: mix(b.line, b.accent, .35),
    accentStrong: b.accent, commandEdge: mix(b.line, b.accent, .35), successText: b.text,
    turnBg: mix(b.panel, b.accent, .09), turnLine: mix(b.line, b.accent, .4),
    warnBg: mix(b.panel, b.warn, .08), warnBadge: mix(b.panel, b.warn, .1),
    warnLine: mix(b.line, b.warn, .35), warnEdge: mix(b.line, b.warn, .48),
    noticeText: b.warn, warnDim: b.warn, cautionLine: b.warn,
    dangerBg: mix(b.panel, b.danger, .08), dangerLine: mix(b.line, b.danger, .5),
    dangerMark: b.danger, invalid: b.danger, idle: b.line, pendingBg: b.card,
    stageLine: b.line, shadowRgb: '0 0 0', highlightRgb: '255 255 255',
    previewText: b.text, brandText: b.onAccent, helperLine: b.line + '55', helperWarn: b.warn,
    helperTermBg: terminal.background, helperTermText: terminal.foreground,
  };
}

function preset<const Id extends string>(id: Id, label: string, scheme: 'light' | 'dark', base: BaseColors,
  terminal: ReturnType<typeof terminalPalette>, overrides: Partial<ReturnType<typeof derived>> = {}) {
  const roles = { ...base, ...derived(base, terminal), ...overrides };
  return { id, label, scheme, terminal, colors: {
    ...roles, xtermBg: terminal.background, xtermFg: terminal.foreground,
    helperControlsBg: scheme === 'light' ? base.panel : roles.helperTermBg,
    helperControlsText: scheme === 'light' ? base.text : roles.helperTermText,
  } };
}

export const THEMES = [
  preset(DEFAULT_THEME, 'AltCLI Classic', 'dark', {
    bg: '#101719', panel: '#172125', card: '#121c20', field: '#101a1d', button: '#223136', popover: '#0e1618', line: '#2c3b40',
    text: '#ecf1ed', muted: '#a0b2b7', faint: '#82979d', accent: '#bde785', onAccent: '#162210',
    warn: '#e7c793', danger: '#f1bbb0', info: '#9fc7d2', stageBg: '#0b1113', termBar: '#111a1d',
    commandBg: '#1a2629', termBg: '#070b0d', termText: '#d5e0dd',
  }, classicTerminal, {
    accentFill: '#202e25', accentBadge: '#23342a', accentTab: '#293b33', selectedBg: '#1a261e',
    secondaryBg: '#283b30', accentLine: '#3a5140', accentStrong: '#6d895d', commandEdge: '#3a5140',
    successText: '#cfe3c4', turnBg: '#283126', turnLine: '#526149',
    warnBg: '#28251d', warnBadge: '#393123', warnLine: '#5a4c31', warnEdge: '#61543e',
    noticeText: '#d8c398', warnDim: '#b6976b', cautionLine: '#8a5a3a', dangerBg: '#332624',
    dangerLine: '#64453e', dangerMark: '#c97b6e', invalid: '#aa5555', idle: '#3d4d53',
    pendingBg: '#1c2327', stageLine: '#33454b', previewText: '#d5e0dd', brandText: '#132013',
    helperLine: '#7a808855', helperWarn: '#ad7f20', helperTermBg: '#10151d', helperTermText: '#e6ecf5',
  }),
  preset('altcli-light', 'AltCLI Light', 'light', {
    bg: '#ffffff', panel: '#f6f8fa', card: '#ffffff', field: '#ffffff', button: '#e9eef3', popover: '#ffffff', line: '#b8c4ce',
    text: '#1f2933', muted: '#485563', faint: '#586673', accent: '#084d96', onAccent: '#ffffff',
    warn: '#795400', danger: '#a12736', info: '#215878', stageBg: '#e5ebf0', termBar: '#ecf0f4',
    commandBg: '#f3f7fa', termBg: '#070b0d', termText: '#d5e0dd',
  }, classicTerminal),
  preset('dracula', 'Dracula', 'dark', {
    bg: '#282a36', panel: '#303240', card: '#2b2d39', field: '#252631', button: '#373949', popover: '#222330', line: '#54566d',
    text: '#f8f8f2', muted: '#b7b9d2', faint: '#aaaec7', accent: '#d2b2ff', onAccent: '#241a33',
    warn: '#f1fa8c', danger: '#ff9aab', info: '#8be9fd', stageBg: '#20212b', termBar: '#2c2d3a',
    commandBg: '#313341', termBg: '#282a36', termText: '#f8f8f2',
  }, terminalPalette('#282a36', '#f8f8f2',
    ['#000000','#ff5555','#50fa7b','#f1fa8c','#bd93f9','#ff79c6','#8be9fd','#bbbbbb'],
    ['#555555','#ff5555','#50fa7b','#f1fa8c','#caa9fa','#ff79c6','#8be9fd','#ffffff'])),
  preset('nord', 'Nord', 'dark', {
    bg: '#2e3440', panel: '#353d4a', card: '#303744', field: '#292f39', button: '#3b4252', popover: '#282e38', line: '#59677a',
    text: '#eceff4', muted: '#c2ccd9', faint: '#b2bdcc', accent: '#a3d9e5', onAccent: '#203440',
    warn: '#ebcb8b', danger: '#f0a9ae', info: '#88c0d0', stageBg: '#252b34', termBar: '#313947',
    commandBg: '#38404f', termBg: '#2e3440', termText: '#d8dee9',
  }, terminalPalette('#2e3440', '#d8dee9',
    ['#3b4252','#bf616a','#a3be8c','#ebcb8b','#81a1c1','#b48ead','#88c0d0','#e5e9f0'],
    ['#4c566a','#bf616a','#a3be8c','#ebcb8b','#81a1c1','#b48ead','#8fbcbb','#eceff4'])),
  preset('one-dark', 'One Dark', 'dark', {
    bg: '#282c34', panel: '#2e333d', card: '#2a2e37', field: '#22262d', button: '#353b46', popover: '#21252c', line: '#50596a',
    text: '#dce1ea', muted: '#abb2bf', faint: '#a0a9b8', accent: '#89c6f7', onAccent: '#1b2c3b',
    warn: '#e5c07b', danger: '#f09ca3', info: '#79c6d0', stageBg: '#1e2127', termBar: '#292e36',
    commandBg: '#303640', termBg: '#282c34', termText: '#abb2bf',
  }, terminalPalette('#282c34', '#abb2bf',
    ['#1e2127','#e06c75','#98c379','#d19a66','#61afef','#c678dd','#56b6c2','#abb2bf'],
    ['#5c6370','#e06c75','#98c379','#d19a66','#61afef','#c678dd','#56b6c2','#ffffff'])),
  preset('tokyo-night', 'Tokyo Night', 'dark', {
    bg: '#1a1b26', panel: '#1f2335', card: '#1c1e2d', field: '#16161e', button: '#292e42', popover: '#16161e', line: '#414868',
    text: '#c0caf5', muted: '#a9b1d6', faint: '#9aa5ce', accent: '#7aa2f7', onAccent: '#16161e',
    warn: '#e0af68', danger: '#f7768e', info: '#7dcfff', stageBg: '#13131a', termBar: '#1d1f2d',
    commandBg: '#24283b', termBg: '#1a1b26', termText: '#a9b1d6',
  }, terminalPalette('#1a1b26', '#a9b1d6',
    ['#32344a','#f7768e','#9ece6a','#e0af68','#7aa2f7','#ad8ee6','#449dab','#787c99'],
    ['#444b6a','#ff7a93','#b9f27c','#ff9e64','#7da6ff','#bb9af7','#0db9d7','#acb0d0'])),
  preset('catppuccin-mocha', 'Catppuccin Mocha', 'dark', {
    bg: '#1e1e2e', panel: '#262638', card: '#222233', field: '#181825', button: '#313244', popover: '#181825', line: '#49495f',
    text: '#cdd6f4', muted: '#bac2de', faint: '#a6adc8', accent: '#cba6f7', onAccent: '#251b33',
    warn: '#f9e2af', danger: '#f38ba8', info: '#89dceb', stageBg: '#11111b', termBar: '#202031',
    commandBg: '#2b2b3d', termBg: '#1e1e2e', termText: '#cdd6f4',
  }, catppuccinMochaTerminal),
  // Latte's mauve, yellow and red are darkened for text contrast on its light surfaces; info uses its blue.
  preset('catppuccin-latte', 'Catppuccin Latte', 'light', {
    bg: '#eff1f5', panel: '#e6e9ef', card: '#f6f7fa', field: '#f8f9fb', button: '#dce0e8', popover: '#f8f9fb', line: '#acb0be',
    text: '#4c4f69', muted: '#5c5f77', faint: '#5c5f77', accent: '#6f28c9', onAccent: '#f8f9fb',
    warn: '#7d5000', danger: '#b20d31', info: '#1e66f5', stageBg: '#dce0e8', termBar: '#e9ecf2',
    commandBg: '#f2f3f7', termBg: '#1e1e2e', termText: '#cdd6f4',
  }, catppuccinMochaTerminal),
  // Gruvbox's bright red is lightened for text contrast on its panels.
  preset('gruvbox-dark', 'Gruvbox Dark', 'dark', {
    bg: '#282828', panel: '#32302f', card: '#2d2c2b', field: '#232323', button: '#3c3836', popover: '#1d2021', line: '#665c54',
    text: '#ebdbb2', muted: '#bdae93', faint: '#a89984', accent: '#8ec07c', onAccent: '#1d2021',
    warn: '#fabd2f', danger: '#fc8d7c', info: '#83a598', stageBg: '#1d2021', termBar: '#2d2c2b',
    commandBg: '#363331', termBg: '#282828', termText: '#ebdbb2',
  }, gruvboxDarkTerminal),
  // Gruvbox Light's faded aqua and yellow are darkened for text contrast.
  preset('gruvbox-light', 'Gruvbox Light', 'light', {
    bg: '#fbf1c7', panel: '#f2e5bc', card: '#f9f5d7', field: '#f9f5d7', button: '#ebdbb2', popover: '#f9f5d7', line: '#bdae93',
    text: '#3c3836', muted: '#504945', faint: '#665c54', accent: '#2a5f3e', onAccent: '#f9f5d7',
    warn: '#7c5100', danger: '#9d0006', info: '#076678', stageBg: '#e5d5ab', termBar: '#efe2b8',
    commandBg: '#f7edc3', termBg: '#282828', termText: '#ebdbb2',
  }, gruvboxDarkTerminal),
  // Use higher-contrast cyan and text for UI labels on both the base and the raised panels.
  preset('solarized-dark', 'Solarized Dark', 'dark', {
    bg: '#002b36', panel: '#073642', card: '#04313b', field: '#002730', button: '#12404b', popover: '#002630', line: '#39616b',
    text: '#eee8d5', muted: '#b0c0bc', faint: '#93a1a1', accent: '#73d2c6', onAccent: '#003039',
    warn: '#e4c170', danger: '#ffa398', info: '#82c7dd', stageBg: '#00222b', termBar: '#042e38',
    commandBg: '#0b3944', termBg: '#002b36', termText: '#839496',
  }, solarizedTerminal),
  preset('solarized-light', 'Solarized Light', 'light', {
    bg: '#fdf6e3', panel: '#f6efdd', card: '#fff9e8', field: '#fffbee', button: '#ebe4d0', popover: '#fff9e8', line: '#bcb6a2',
    text: '#273e42', muted: '#4c6062', faint: '#53686a', accent: '#005b63', onAccent: '#fff9e8',
    warn: '#704c00', danger: '#982f31', info: '#175b76', stageBg: '#ded9c6', termBar: '#eee8d5',
    commandBg: '#f5eedb', termBg: '#002b36', termText: '#839496',
  }, solarizedTerminal),
] as const;

export type ThemeId = typeof THEMES[number]['id'];

export function isThemeId(id: unknown): id is ThemeId {
  return THEMES.some(theme => theme.id === id);
}

export function resolveTheme(id: ThemeId) {
  return THEMES.find(theme => theme.id === id)!;
}

export function themeStylesheet() {
  return THEMES.map(({ id, scheme, colors }) => {
    const selector = (id === DEFAULT_THEME ? ':root, ' : '') + `[data-theme="${id}"]`;
    const values = Object.entries(colors).map(([role, value]) =>
      `--${role.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase())}:${value}`);
    return `${selector}{color-scheme:${scheme};${values.join(';')}}`;
  }).join('\n');
}

// The static head script runs before first paint. Only the shipped IDs and key are interpolated.
export const THEME_BOOT_SCRIPT = `(function(){try{var t=localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)});if(t!==${JSON.stringify(DEFAULT_THEME)}&&${JSON.stringify(THEMES.map(theme => theme.id))}.includes(t))document.documentElement.dataset.theme=t}catch{}})()`;
