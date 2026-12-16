'use client';
import { CommandButton } from './CommandActivity';
import { useEffect, useId, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type KeyboardEvent, type ReactNode, type Ref } from 'react';

// The surrounding control supplies the accessible name, state and help.
const paths = {
  up: 'M10 16V4m-6 6 6-6 6 6', down: 'M10 4v12m-6-6 6 6 6-6',
  left: 'M16 10H4m6-6-6 6 6 6', right: 'M4 10h12m-6-6 6 6-6 6',
  swap: 'M3 6h14l-4-4m4 12H3l4 4',
  settings: 'M2 5h4m4 0h8M2 15h9m4 0h3M6 3h4v4H6zM11 13h4v4h-4z',
  screen: 'M2 3h16v11H2zM10 14v3m-4 0h8',
  document: 'M4 2h8l4 4v12H4zM8 10h5m-5 4h5',
  paste: 'M7 4H4v14h12V4h-3M7 2h6v4H7zM7 10h6m-6 4h4',
  keyboard: 'M1 4h18v12H1zM4 8h.2m3.7 0h.2m3.7 0h.2m3.7 0h.2M6 12h8',
  eye: 'M1 10Q10-3 19 10Q10 23 1 10ZM7 10a3 3 0 1 0 6 0 3 3 0 1 0-6 0',
  access: 'M3 6l7 2 7-2M10 8v4l-4 6m4-6 4 6M8.5 3a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0',
  expand: 'M3 9V3h6m2 14h6v-6M3 3l14 14', collapse: 'M9 3v6H3m8 8v-6h6M2 2l7 7m2 2 7 7',
  refresh: 'M17 8a7 7 0 1 0-1 6M17 3v5h-5', play: 'M5 3l11 7-11 7z',
  alert: 'M10 2l9 16H1zM10 8v3m0 3v.3',
  connected: 'M2 10a8 8 0 1 0 16 0 8 8 0 1 0-16 0M6 10l3 3 5-6',
  offline: 'M2 10a8 8 0 1 0 16 0 8 8 0 1 0-16 0M7 7l6 6m0-6-6 6',
  image: 'M2 3h16v14H2zM2 14l5-5 4 4 3-3 4 4M13 6h.2',
  clear: 'M2 13l9-11 7 6-8 10H7zM6 9l8 7m-6 2h10',
};
export function Glyph({ name }: { name: keyof typeof paths }) {
  return <svg className={`glyph ${name}`} aria-hidden="true" width="18" height="18" viewBox="0 0 20 20"
    fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>;
}

/** Help text shown on hover, keyboard focus and tap. A native title alone is invisible on touch screens, so the text also
 * describes the control for assistive technology. `end` anchors the bubble to the right edge for controls near it. */
function Bubble({ id, help, align, scroll, ref }: { id: string; help: ReactNode; align?: 'start' | 'end'; scroll?: boolean; ref?: Ref<HTMLSpanElement> }) {
  // A scrolling bubble takes the wheel and touch. Pressing inside it keeps focus on its control, so it stays open.
  return <span ref={ref} id={id} role="tooltip" className={`hint-bubble${align === 'end' ? ' end' : ''}${scroll ? ' scroll' : ''}`}
    onMouseDown={scroll ? e => e.preventDefault() : undefined}>{help}</span>;
}

/** A compact status indicator with an accessible name. Tapping or focusing it shows what it means and what to do next. */
export function StatusIcon({ icon, label, help, align }: { icon: ReactNode; label: string; help: ReactNode; align?: 'start' | 'end' }) {
  const id = useId(); const [open, setOpen] = useState(false);
  return <span className={`hint${open ? ' open' : ''}`}>
    <span role="img" aria-label={label} aria-describedby={id} tabIndex={0} className="status-icon" onClick={() => setOpen((o) => !o)} onBlur={() => setOpen(false)}
      onKeyDown={(e) => { if (e.key === 'Escape') setOpen(false); else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpen((o) => !o); } }}>{icon}</span>
    <Bubble id={id} help={help} align={align} /></span>;
}

/** An icon-only button that keeps a full accessible name; its help appears on hover and keyboard focus. */
export function IconButton({ icon, label, help, align, className, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { ref?: Ref<HTMLButtonElement>; icon: ReactNode; label: string; help: ReactNode; align?: 'start' | 'end' }) {
  const id = useId();
  return <span className="hint"><CommandButton type="button" {...props} onClick={event => props.onClick?.(event)} className={`icon-button${className ? ` ${className}` : ''}`} aria-label={label} aria-describedby={id}>{icon}</CommandButton>
    <Bubble id={id} help={help} align={align} /></span>;
}

/** Keys that scroll a long help text while its "?" keeps focus. */
const SCROLL_KEYS: Record<string, (bubble: HTMLElement) => number> = {
  ArrowDown: () => 40, ArrowUp: () => -40,
  PageDown: bubble => bubble.clientHeight * 0.9, PageUp: bubble => -bubble.clientHeight * 0.9,
  Home: bubble => -bubble.scrollHeight, End: bubble => bubble.scrollHeight,
};

/** The bubble's top and the nearest bottom edge of the ancestors that clip it, such as a pane. */
function clipEdges(bubble: HTMLElement) {
  let bottom = Infinity;
  for (let el = bubble.parentElement; el && el !== document.body; el = el.parentElement) {
    if (getComputedStyle(el).overflowY === 'visible') continue;
    bottom = Math.min(bottom, el.getBoundingClientRect().top + el.clientTop + el.clientHeight);
  }
  return { top: bubble.getBoundingClientRect().top, bottom };
}

/** Caps a shown scrolling bubble to the room below its top, inside its clipping ancestors and the window, so its last
 * line can scroll into view. `reveal` first scrolls the page, at most up to the bubble's top, to show more of it. */
function fitBubble(bubble: HTMLElement, reveal = false) {
  if (!bubble.getClientRects().length) return;
  const gap = 8;
  let { top, bottom } = clipEdges(bubble);
  const below = top + Math.min(bubble.scrollHeight, bottom - top - gap) + gap - window.innerHeight;
  if (reveal && below > 0) {
    window.scrollBy({ top: Math.min(below, Math.max(0, top - 96)), behavior: 'instant' });
    ({ top, bottom } = clipEdges(bubble));
  }
  const max = `${Math.max(48, Math.floor(Math.min(bottom, window.innerHeight) - top - gap))}px`;
  if (bubble.style.maxHeight !== max) bubble.style.maxHeight = max;
}

/** A small "?" that explains the control beside it; tap, click or focus shows the text and Escape hides it.
 * `scroll` is for text longer than its space: it scrolls by wheel, touch and the arrow, Page, Home and End keys. */
export function HelpTip({ label, help, scroll }: { label: string; help: ReactNode; scroll?: boolean }) {
  const id = useId(); const [open, setOpen] = useState(false); const [dismissed, setDismissed] = useState(false);
  const bubble = useRef<HTMLSpanElement>(null);
  const shown = () => !!bubble.current?.getClientRects().length;
  // Opening shows the whole bubble: on a phone it can start below the screen.
  useLayoutEffect(() => { if (open && scroll && bubble.current) fitBubble(bubble.current, true); }, [open, scroll]);
  // Its room changes with the window, the page's scroll and any clipping pane's size.
  useEffect(() => {
    const element = bubble.current;
    if (!scroll || !element) return;
    let frame = 0;
    // Fitting in the next frame keeps a resize from being reported to its own observer.
    const refit = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(() => fitBubble(element)); };
    const observer = new ResizeObserver(refit);
    observer.observe(element);
    for (let el = element.parentElement; el && el !== document.body; el = el.parentElement)
      if (getComputedStyle(el).overflowY !== 'visible') observer.observe(el);
    window.addEventListener('resize', refit); window.addEventListener('scroll', refit, { passive: true });
    return () => {
      cancelAnimationFrame(frame); observer.disconnect();
      window.removeEventListener('resize', refit); window.removeEventListener('scroll', refit);
    };
  }, [scroll]);
  function keyDown(e: KeyboardEvent<HTMLButtonElement>) {
    if (e.key === 'Escape') {
      // Hide this text first; a second Escape reaches the surrounding menu.
      if (shown()) e.stopPropagation();
      setOpen(false); setDismissed(true); return;
    }
    const element = bubble.current, step = SCROLL_KEYS[e.key];
    if (!scroll || !step || !element || !shown() || element.scrollHeight <= element.clientHeight) return;
    e.preventDefault(); element.scrollTop += step(element);
  }
  // Hover and keyboard focus have already shown it when these fire, so it is fitted before it is painted.
  const fitShown = scroll ? () => { if (bubble.current) fitBubble(bubble.current); } : undefined;
  return <span className={`hint${open ? ' open' : ''}${dismissed ? ' dismissed' : ''}`} onPointerEnter={fitShown}>
    <button type="button" className="help-tip" aria-label={label} aria-describedby={id} aria-expanded={open} onFocus={fitShown}
      onClick={() => { setDismissed(false); setOpen((o) => !o); }} onBlur={() => { setOpen(false); setDismissed(false); }} onKeyDown={keyDown}>?</button>
    <Bubble ref={bubble} id={id} help={help} scroll={scroll} /></span>;
}
