'use client';
import { chooseTheme, useThemeChoice } from '../client/theme-choice';
import { THEMES } from '../client/themes';

export function ThemePicker() {
  const selected = useThemeChoice();
  return <fieldset className="theme-picker">
    <legend><h2>Color theme</h2></legend>
    <p className="fine">Applies to all AltCLI pages in this browser.</p>
    {(['light', 'dark'] as const).map(scheme =>
      <fieldset className="theme-scheme" key={scheme}>
        <legend>{scheme === 'light' ? 'Light themes' : 'Dark themes'}</legend>
        <div className="theme-options">{THEMES.filter(theme => theme.scheme === scheme).map(({ id, label }) =>
          <label key={id} className="theme-option">
            <input type="radio" name="color-theme" aria-label={label} value={id} checked={selected === id} onChange={() => chooseTheme(id)} />
            <span className="theme-name">{label}</span>
            <span className="theme-swatches" data-theme={id} aria-hidden="true"><i/><i/><i/><i/><i/></span>
          </label>)}</div>
      </fieldset>)}
  </fieldset>;
}
