'use client';
import { useSyncExternalStore } from 'react';
import { DEFAULT_THEME, THEME_STORAGE_KEY, isThemeId, resolveTheme, type ThemeId } from './themes';

const themeChanged = 'altcli-theme-changed';

export function currentTheme(): ThemeId {
  const id = document.documentElement.dataset.theme;
  return isThemeId(id) ? id : DEFAULT_THEME;
}

function applyTheme(id: ThemeId) {
  const root = document.documentElement;
  const previous = currentTheme();
  if (id === DEFAULT_THEME) delete root.dataset.theme;
  else root.dataset.theme = id;
  document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.setAttribute('content', resolveTheme(id).colors.bg);
  if (previous !== id) window.dispatchEvent(new Event(themeChanged));
}

export function chooseTheme(id: ThemeId) {
  if (!isThemeId(id)) return;
  applyTheme(id);
  try { localStorage.setItem(THEME_STORAGE_KEY, id); } catch { /* The DOM keeps this page's choice. */ }
}

/** Install once for the document, including while the Console is locked. */
export function syncBrowserTheme() {
  function restore() {
    try {
      const saved = localStorage.getItem(THEME_STORAGE_KEY);
      applyTheme(isThemeId(saved) ? saved : DEFAULT_THEME);
    } catch { applyTheme(currentTheme()); }
  }
  function onStorage(event: StorageEvent) {
    if (event.key !== null && event.key !== THEME_STORAGE_KEY) return;
    try { if (event.storageArea === localStorage) restore(); } catch { /* Storage is unavailable. */ }
  }
  window.addEventListener('storage', onStorage);
  restore();
  return () => window.removeEventListener('storage', onStorage);
}

function subscribe(notify: () => void) {
  window.addEventListener(themeChanged, notify);
  return () => window.removeEventListener(themeChanged, notify);
}

export function useThemeChoice() {
  return useSyncExternalStore<ThemeId>(subscribe, currentTheme, () => DEFAULT_THEME);
}
