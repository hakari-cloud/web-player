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

/* education mode: video with chat and polls beside it, below it when narrow */
.hakari-class {
  container-type: inline-size;
  --hakari-accent: #3BFFD4;
  --hakari-accent-text: #07080d;
  --hakari-panel: #14151b;
  --hakari-panel-2: #1f212a;
  --hakari-panel-line: #333644;
  --hakari-panel-text: #eceef4;
  --hakari-panel-dim: #a3a9b8;
  font: 14px/1.45 system-ui, -apple-system, sans-serif;
  color: var(--hakari-panel-text);
}
.hakari-class *, .hakari-class *::before { box-sizing: border-box; }
.hakari-class-layout { display: grid; grid-template-columns: minmax(0, 1fr) 340px; background: var(--hakari-panel); }
.hakari-class-video { background: #000; display: flex; align-items: center; min-width: 0; }
.hakari-class-video .hakari-player:not(.fullscreen) { aspect-ratio: 16 / 9; }
.hakari-class-side { position: relative; display: flex; flex-direction: column; height: 0; min-height: 100%; border-left: 1px solid var(--hakari-panel-line); }
.hakari-class-side button, .hakari-class-side input, .hakari-class-side select, .hakari-class-side textarea, .hakari-class-over button, .hakari-class-over input {
  font: inherit; color: inherit; background: var(--hakari-panel-2); border: 1px solid var(--hakari-panel-line); border-radius: 7px; padding: 7px 10px; min-width: 0;
}
.hakari-class button { cursor: pointer; }
.hakari-class button:disabled { cursor: default; }
.hakari-class .hakari-class-main { background: var(--hakari-accent); border-color: transparent; color: var(--hakari-accent-text); font-weight: 600; }
.hakari-class .hakari-class-main:disabled { opacity: 0.45; }
.hakari-class :focus-visible { outline: 2px solid var(--hakari-accent); outline-offset: 1px; }
.hakari-class-tabs { display: flex; align-items: center; gap: 4px; padding: 8px 12px 0; border-bottom: 1px solid var(--hakari-panel-line); }
.hakari-class .hakari-class-tabs button { background: none; border: 0; border-bottom: 2px solid transparent; border-radius: 0; padding: 8px; color: var(--hakari-panel-dim); font-weight: 600; }
.hakari-class .hakari-class-tabs button[aria-selected=true] { color: var(--hakari-panel-text); border-bottom-color: var(--hakari-accent); }
.hakari-class-dot { display: inline-block; width: 7px; height: 7px; border-radius: 50%; background: var(--hakari-accent); margin-left: 6px; vertical-align: 2px; }
.hakari-class-online { margin-left: auto; color: var(--hakari-panel-dim); font-size: 12px; font-variant-numeric: tabular-nums; }
.hakari-class p { margin: 0; }
.hakari-class-status { padding: 8px 12px; color: var(--hakari-panel-dim); background: var(--hakari-panel-2); font-size: 13px; }
.hakari-class .hakari-class-note { display: flex; align-items: center; gap: 8px; padding: 6px 6px 6px 12px; color: #ffb4a8; font-size: 13px; border-top: 1px solid var(--hakari-panel-line); }
.hakari-class .hakari-class-note button { margin-left: auto; background: none; border: 0; padding: 2px 8px; }
.hakari-class-scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 10px 12px; display: flex; flex-direction: column; gap: 10px; }
.hakari-class-empty { color: var(--hakari-panel-dim); }
.hakari-class-msg { overflow-wrap: anywhere; user-select: text; }
.hakari-class-msg b { margin-right: 6px; font-weight: 600; color: var(--hakari-panel-dim); }
.hakari-class-text { white-space: pre-wrap; }
.hakari-class-tag { font-size: 11px; font-weight: 600; color: var(--hakari-accent); margin-right: 6px; }
.hakari-class-tools { display: flex; gap: 6px; margin-top: 3px; }
.hakari-class .hakari-class-tools button { padding: 1px 7px; font-size: 12px; color: var(--hakari-panel-dim); }
.hakari-class-row { display: flex; gap: 8px; align-items: center; }
.hakari-class-row > input:not([type=radio]):not([type=checkbox]), .hakari-class-row > select { flex: 1; width: 0; }
.hakari-class-side > .hakari-class-row { padding: 10px 12px; border-top: 1px solid var(--hakari-panel-line); }
.hakari-class-side > .hakari-class-modes { padding-bottom: 0; }
.hakari-class-modes + .hakari-class-row { border-top: 0; }
.hakari-class .hakari-class-modes select { font-size: 12px; padding: 5px 6px; }
.hakari-class-poll { display: flex; flex-direction: column; gap: 8px; flex-shrink: 0; padding: 12px; border: 1px solid var(--hakari-panel-line); border-radius: 10px; }
.hakari-class-poll header { display: flex; gap: 10px; align-items: baseline; overflow-wrap: anywhere; }
.hakari-class-time { margin-left: auto; white-space: nowrap; color: var(--hakari-panel-dim); font-size: 13px; font-variant-numeric: tabular-nums; }
.hakari-class-time.low { color: #ffb4a8; font-weight: 600; }
.hakari-class .hakari-class-opt { position: relative; overflow: hidden; display: flex; gap: 8px; text-align: left; padding: 9px 11px; }
.hakari-class-opt i { position: absolute; inset: 0 auto 0 0; background: var(--hakari-accent); opacity: 0.18; transition: width 300ms; }
.hakari-class-opt span { position: relative; flex: 1; overflow-wrap: anywhere; }
.hakari-class-opt em { position: relative; font-style: normal; font-variant-numeric: tabular-nums; }
.hakari-class .hakari-class-opt.picked { border-color: var(--hakari-accent); }
.hakari-class .hakari-class-opt.right { border-color: #4cc38a; box-shadow: inset 0 0 0 1px #4cc38a; }
.hakari-class-good { color: #6fdba6; }
.hakari-class-bad { color: #ffb4a8; }
.hakari-class-poll footer { display: flex; align-items: center; justify-content: space-between; color: var(--hakari-panel-dim); }
.hakari-class-nums label { flex: 1; min-width: 0; font-size: 12px; color: var(--hakari-panel-dim); }
.hakari-class-nums input { width: 100%; }
.hakari-class-check { display: flex; gap: 8px; align-items: center; font-size: 13px; }
.hakari-class input[type=radio], .hakari-class input[type=checkbox] { accent-color: var(--hakari-accent); }
.hakari-class-over { position: absolute; right: 20px; bottom: 72px; width: min(360px, calc(100% - 40px)); max-height: calc(100% - 110px); overflow-y: auto; border-radius: 10px; background: var(--hakari-panel); color: var(--hakari-panel-text); box-shadow: 0 8px 32px rgba(0,0,0,0.5); z-index: 1; }
.hakari-class-over .hakari-class-poll { padding-right: 40px; }
.hakari-class .hakari-class-over .hakari-class-x { position: absolute; top: 6px; right: 6px; background: none; border: 0; font-size: 18px; line-height: 1; padding: 6px 9px; }
@container (max-width: 760px) {
  .hakari-class-layout { grid-template-columns: minmax(0, 1fr); }
  .hakari-class-side { height: 420px; min-height: 0; border-left: 0; }
  .hakari-class-side input, .hakari-class-side select, .hakari-class-side textarea { font-size: 16px !important; }
}
@media (prefers-reduced-motion: reduce) { .hakari-class-opt i { transition: none; } }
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
