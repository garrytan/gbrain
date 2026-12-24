import { useEffect, useRef, useState } from 'react';

const SHOWN_SECONDS = 30;

/** Holds a secret for 30 seconds, only in the state of the component that uses it. It's gone at once when the page is hidden or left. */
export function useBriefly<T>() {
  const [value, setValue] = useState<T>();
  const [left, setLeft] = useState(0);
  const active = useRef(true);
  const hide = () => { setValue(undefined); setLeft(0); };
  useEffect(() => {
    active.current = true;
    // In a hidden tab the timer below can stand still, so leaving the tab hides it at once.
    const onHidden = () => { if (document.hidden) hide(); };
    document.addEventListener('visibilitychange', onHidden);
    window.addEventListener('pagehide', hide);
    return () => { active.current = false; document.removeEventListener('visibilitychange', onHidden); window.removeEventListener('pagehide', hide); };
  }, []);
  useEffect(() => {
    if (value === undefined) return;
    const until = Date.now() + SHOWN_SECONDS * 1000;
    const tick = setInterval(() => { const next = Math.ceil((until - Date.now()) / 1000); if (next <= 0) hide(); else setLeft(next); }, 250);
    return () => clearInterval(tick);
  }, [value]);
  const show = (next: T) => { if (active.current && !document.hidden) { setLeft(SHOWN_SECONDS); setValue(next); } };
  return { value, left, show, hide, active };
}

/** Browsers give no clipboard to a plain http address other than this computer. */
export async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

export function saveToComputer(name: string, content: Uint8Array | string): void {
  const url = URL.createObjectURL(new Blob([content as BlobPart], { type: 'application/octet-stream' }));
  const link = Object.assign(document.createElement('a'), { href: url, download: name });
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
