/** Stylesheet for the custom <HakariPlayer> UI. Inlined as a string so
 *  we can inject once per page on first mount — no separate CSS file
 *  for customers to import, no CSS-in-JS runtime, no Tailwind dep.
 *
 *  Theming: every accent-colored element reads `--hakari-accent` from
 *  the player root, set via the `accentColor` prop. Override by passing
 *  a different color or by setting `--hakari-accent` higher up the tree. */

export const HAKARI_PLAYER_CSS = `
.hakari-player {
  position: relative;
  width: 100%;
  background: #000;
  overflow: hidden;
  font-family: system-ui, -apple-system, sans-serif;
  /* Theme variables — override per-instance via the React 'theme' prop
     (which sets these as inline styles), or globally by writing to
     these vars from your own CSS. */
  --hakari-accent: #3BFFD4;
  --hakari-text: #fff;
  --hakari-live: #ff3b3b;
  --hakari-overlay: rgba(0,0,0,0.85);
  --hakari-menu-bg: rgba(20,20,28,0.95);
  --hakari-menu-border: rgba(255,255,255,0.08);
  --hakari-hover: rgba(255,255,255,0.15);
  user-select: none;
}
.hakari-player video {
  width: 100%;
  height: 100%;
  display: block;
  background: #000;
}
.hakari-player.fullscreen, .hakari-player.fullscreen video {
  width: 100vw;
  height: 100vh;
}

/* center play button — visible when paused */
.hakari-center-play {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  background: rgba(0,0,0,0.25);
  transition: opacity 200ms;
  opacity: 0;
}
.hakari-player.paused .hakari-center-play {
  opacity: 1;
}
.hakari-center-play svg {
  width: 80px;
  height: 80px;
  fill: rgba(255,255,255,0.9);
  filter: drop-shadow(0 4px 12px rgba(0,0,0,0.5));
}

/* bottom control bar */
.hakari-controls {
  position: absolute;
  left: 0; right: 0; bottom: 0;
  background: linear-gradient(to top, var(--hakari-overlay), transparent);
  padding: 8px 12px 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  transition: opacity 200ms, transform 200ms;
  opacity: 1;
}
.hakari-player.idle .hakari-controls {
  opacity: 0;
  transform: translateY(8px);
  pointer-events: none;
}
.hakari-player.paused .hakari-controls {
  opacity: 1;
  transform: none;
  pointer-events: auto;
}

/* seekbar */
.hakari-seekbar {
  position: relative;
  height: 16px;
  cursor: pointer;
  display: flex;
  align-items: center;
}
.hakari-seekbar-track {
  position: relative;
  width: 100%;
  height: 4px;
  background: rgba(255,255,255,0.25);
  border-radius: 2px;
  overflow: visible;
  transition: height 100ms;
}
.hakari-seekbar:hover .hakari-seekbar-track {
  height: 6px;
}
.hakari-seekbar-buffered {
  position: absolute;
  left: 0; top: 0;
  height: 100%;
  background: rgba(255,255,255,0.4);
  border-radius: 2px;
}
.hakari-seekbar-played {
  position: absolute;
  left: 0; top: 0;
  height: 100%;
  background: var(--hakari-accent);
  border-radius: 2px;
}
.hakari-seekbar-handle {
  position: absolute;
  width: 12px;
  height: 12px;
  background: var(--hakari-accent);
  border-radius: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  pointer-events: none;
  opacity: 0;
  transition: opacity 100ms;
}
.hakari-seekbar:hover .hakari-seekbar-handle,
.hakari-seekbar.scrubbing .hakari-seekbar-handle {
  opacity: 1;
}
.hakari-scrub-tooltip {
  position: absolute;
  bottom: 24px;
  transform: translateX(-50%);
  background: #000;
  border-radius: 4px;
  padding: 2px;
  pointer-events: none;
  box-shadow: 0 4px 12px rgba(0,0,0,0.6);
}
.hakari-scrub-tooltip-time {
  background: rgba(0,0,0,0.85);
  color: #fff;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  text-align: center;
  padding: 2px 6px;
  border-radius: 3px;
  margin-top: 2px;
}

/* control buttons row */
.hakari-buttons {
  display: flex;
  align-items: center;
  gap: 8px;
}
.hakari-btn {
  background: transparent;
  border: 0;
  color: var(--hakari-text);
  cursor: pointer;
  padding: 6px;
  border-radius: 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  line-height: 0;
  transition: background 100ms;
}
.hakari-btn:hover {
  background: var(--hakari-hover);
}
.hakari-btn svg {
  width: 20px;
  height: 20px;
  fill: currentColor;
}
.hakari-time {
  white-space: nowrap;
  color: var(--hakari-text);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  padding: 0 4px;
}
.hakari-spacer { flex: 1; }

/* live indicator */
.hakari-live {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 8px;
  background: rgba(0,0,0,0.6);
  border-radius: 3px;
  font-size: 11px;
  font-weight: 600;
  color: var(--hakari-text);
  text-transform: uppercase;
  letter-spacing: 0.05em;
}
.hakari-live-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--hakari-live);
}
.hakari-live.is-live .hakari-live-dot {
  animation: hakari-pulse 1.6s ease-in-out infinite;
}
.hakari-live.behind {
  cursor: pointer;
  opacity: 0.7;
}
.hakari-live.behind:hover { opacity: 1; }
.hakari-live.behind .hakari-live-dot { background: #888; animation: none; }
@keyframes hakari-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.7; transform: scale(1.2); }
}

/* live button (in the controls bar) — explicit, discoverable. The top-
   left badge stays for at-a-glance status; this is for action. */
.hakari-live-btn {
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.06em;
  padding: 4px 10px;
  line-height: 1.5;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.hakari-live-dot-inline {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--hakari-live);
  animation: hakari-pulse 1.6s ease-in-out infinite;
}
.hakari-live-btn.behind .hakari-live-dot-inline {
  background: #888;
  animation: none;
}

/* quality button — text-y so the current quality is always visible
   (instead of hidden behind a gear icon) */
.hakari-quality-btn {
  font-size: 12px;
  font-weight: 600;
  /* Override .hakari-btn's line-height: 0 — that's tuned for SVG icons,
     not text. Without it, hover background collapses around glyphs and
     looks pasted-on. 1.5 gives the highlight breathing room top/bottom. */
  line-height: 1.5;
  padding: 4px 10px;
  letter-spacing: 0.02em;
  min-width: 56px;
  font-variant-numeric: tabular-nums;
}
.hakari-quality-btn:disabled {
  opacity: 0.5;
  cursor: default;
}
.hakari-quality-btn:disabled:hover {
  background: transparent;
}

/* quality menu */
.hakari-menu-wrap { position: relative; }
.hakari-menu {
  position: absolute;
  bottom: 36px;
  right: 0;
  background: var(--hakari-menu-bg);
  border: 1px solid var(--hakari-menu-border);
  border-radius: 6px;
  padding: 4px 0;
  min-width: 120px;
  /* A tall list must scroll, not run out of a small player. */
  max-height: 220px;
  overflow-y: auto;
  z-index: 2;
  box-shadow: 0 8px 24px rgba(0,0,0,0.5);
}
.hakari-menu-item {
  display: block;
  width: 100%;
  background: transparent;
  border: 0;
  color: var(--hakari-text);
  text-align: left;
  padding: 8px 14px;
  font-size: 12px;
  cursor: pointer;
}
.hakari-menu-item:hover { background: var(--hakari-hover); }
.hakari-menu-item.active { color: var(--hakari-accent); }
.hakari-menu-item.active::before { content: "✓ "; }

/* narrow player (a phone): everything on one row, fullscreen included */
.hakari-player { container-type: inline-size; }
.hakari-quality-btn { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
@container (max-width: 480px) {
  .hakari-controls { padding: 6px 6px 8px; }
  .hakari-buttons { gap: 2px; }
  .hakari-btn { flex-shrink: 0; }
  .hakari-time { font-size: 11px; padding: 0 2px; }
  .hakari-quality-btn { font-size: 11px; padding: 4px 6px; min-width: 0; max-width: 76px; }
  .hakari-menu { max-height: 150px; }
}
`

let injected = false

/** Inject the stylesheet exactly once per document. Subsequent calls
 *  are no-ops. Safe to call from a useEffect on every player mount. */
export function ensureHakariCss(): void {
  if (injected) return
  if (typeof document === 'undefined') return
  const existing = document.getElementById('hakari-player-css')
  if (existing) { injected = true; return }
  const style = document.createElement('style')
  style.id = 'hakari-player-css'
  style.textContent = HAKARI_PLAYER_CSS
  document.head.appendChild(style)
  injected = true
}
