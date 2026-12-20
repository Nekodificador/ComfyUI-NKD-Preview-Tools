/**
 * Widget CSS, injected by hand into a <style> with a fixed id.
 *
 * Deliberately NOT `vite-plugin-css-injected-by-js`: with multiple entries the plugin
 * picks which chunk carries all the CSS, and a desynchronised scope-id leaves the widget
 * with no styles at all (documented in the nkd-node skill). A <style> with an id is
 * idempotent and cannot desynchronise.
 *
 * Note there is no `height` on `.nkd-tl-canvas`: it is pinned in px from JS, because the
 * timeline has a fixed intrinsic height while the preview derives its own from
 * `aspect-ratio`.
 */
const STYLE_ID = "nkd-timeline-styles";

const CSS = `
.nkd-tl {
  display: flex; flex-direction: column; gap: 4px;
  width: 100%; box-sizing: border-box;
  font: 12px system-ui, sans-serif; color: #c8d0e0;
  outline: none;
  container-type: inline-size;
  position: relative;   /* anchors the reframe guide */
}
.nkd-tl-guide {
  position: absolute; inset: 0; width: 100%; height: 100%;
  pointer-events: none; display: none;
}
.nkd-tl-preview {
  touch-action: none;   /* dragging on the monitor reframes */
  /* max-width is set from JS (height cap x aspect) and margin auto centres it, so
     widening the node stretches the TIMELINE rather than the monitor. */
  width: 100%; display: block; margin: 0 auto;
  background: #000; border: 1px solid #3a3d46; border-radius: 6px;
  min-height: 60px;
}
.nkd-tl-canvas {
  width: 100%; display: block;
  background: #111318; border: 1px solid #3a3d46; border-radius: 6px;
  touch-action: none;   /* the drag is ours, not the browser's scroll */
}
.nkd-tl-bar {
  display: flex; align-items: center; gap: 4px; flex-wrap: nowrap;
  background: #13171c; border: 1px solid rgba(255,255,255,0.08); border-radius: 6px;
  padding: 5px 6px; gap: 6px;
}
/* Button families, as islands: the same look as the Video Viewer and the Popup Preview. */
.nkd-tl-grp {
  display: flex; align-items: center; gap: 2px; padding: 2px; border-radius: 8px;
  background: rgba(0,0,0,0.22); border: 1px solid rgba(255,255,255,0.08);
}
.nkd-tl-grp .nkd-tl-btn {
  height: 24px; padding: 0 7px; border: 1px solid transparent; border-radius: 6px;
  background: transparent; color: #ccc;
}
.nkd-tl-grp .nkd-tl-btn:hover { background: rgba(255,255,255,0.08); border-color: transparent; color: #fff; }
.nkd-tl-grp .nkd-tl-btn.on {
  background: rgba(30,60,90,0.95); border-color: rgba(74,180,255,0.6); color: #cfe8ff;
}
.nkd-tl-btn {
  background: #252830; border: 1px solid #3a3d46; border-radius: 4px;
  color: #c8d0e0; cursor: pointer;
  padding: 3px 7px; line-height: 1;
  display: inline-flex; align-items: center; justify-content: center;
}
.nkd-tl-btn:hover { border-color: #4ab4ff; color: #4ab4ff; }
.nkd-tl-btn.on { border-color: #4ab4ff; color: #4ab4ff; }
.nkd-tl-btn .pi { font-size: 12px; color: inherit; }
.nkd-tl-svg { width: 18px; height: 14px; display: block; }
/* In/out brackets: monochrome text, sized in the button so the box does not depend on
   the host's base font. Matches the [ ] drawn on the ruler. */
.nkd-tl-brk {
  font: bold 13px ui-monospace, monospace; color: inherit;
  display: block; width: 12px; line-height: 12px;
}
.nkd-tl-status {
  margin-left: auto; color: rgba(255,255,255,0.45);
  font-variant-numeric: tabular-nums; white-space: nowrap;
  min-width: 0; overflow: hidden; text-overflow: ellipsis;
}
.nkd-tl-grp { flex: none; }
/* Right-click menu. Lives on <body>, not inside the node: within the graph canvas it
   would be clipped by the node box and scaled by the canvas zoom transform. */
.nkd-tl-menu {
  position: fixed; z-index: 10000; min-width: 170px;
  background: #1a1c22; border: 1px solid #3a3d46; border-radius: 6px;
  padding: 4px; box-shadow: 0 6px 20px rgba(0,0,0,0.5);
  font: 12px system-ui, sans-serif;
}
.nkd-tl-menu-item {
  display: block; width: 100%; text-align: left;
  background: none; border: 0; border-radius: 4px;
  color: #c8d0e0; padding: 5px 8px; cursor: pointer;
}
.nkd-tl-menu-item:hover { background: #252830; color: #4ab4ff; }
.nkd-tl-menu-item.on { color: #4ab4ff; }
.nkd-tl-menu-item.on::after { content: " ✓"; }
/* Container query, not a media query: the node resizes, the window does not. */
@container (max-width: 330px) { .nkd-tl-status { display: none; } }

/* 😺NKD Video Viewer. Shares .nkd-tl-bar/-btn/-status above rather than restating them. */
.nkd-vid-stage {
  /* aspect-ratio gives the height; max-width is set from JS so widening the node does not
     grow the picture (a portrait clip would otherwise turn the node into a column). */
  width: 100%; margin: 0 auto; position: relative;
  background: #000; border: 1px solid #3a3d46; border-radius: 6px;
  overflow: hidden;
}
/* Transparent clips: a checkerboard shows where the alpha is. */
.nkd-vid-stage.nkd-vid-alpha {
  background: repeating-conic-gradient(#2a2c33 0 25%, #1c1e24 0 50%) 0 0 / 16px 16px;
}
/* Viewer bar: the controls on one line with "show in folder" closing it, the clip's
   readout on a line of its own underneath. The folder button is added late (once the
   server is known to be local), so it is placed by CSS rather than by DOM order. */
.nkd-vid-bar { flex-wrap: wrap; }   /* only for the readout, which takes its own line */
.nkd-vid-bar .nkd-tl-status { order: 1; flex-basis: 100%; margin-left: 0; padding: 0 2px; }
.nkd-vid-bar > .nkd-tl-btn:has(> .pi-folder-open) { margin-left: auto; }
.nkd-vid-el {
  position: absolute; inset: 0;
  width: 100%; height: 100%; object-fit: contain; display: block;
}
.nkd-vid-scrub {
  width: 100%; height: 44px; display: block;
  border: 1px solid #3a3d46; border-radius: 6px;
  cursor: pointer; touch-action: none;   /* the drag is ours, not the browser's scroll */
}
.nkd-vid a.nkd-tl-btn { text-decoration: none; }
.nkd-vid-path {
  font: 11px ui-monospace, monospace; color: rgba(255,255,255,0.40);
  padding: 0 2px; cursor: pointer;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.nkd-vid-path:hover { color: #4ab4ff; }
.nkd-vid-path:empty { display: none; }
/* A/B compare. The reference is a second <video> stacked on top and clipped back, so the
   composite is the browser's, not an approximation. */
.nkd-vid-ref { z-index: 1; pointer-events: none; }
.nkd-vid-region {
  position: absolute; z-index: 3; display: none; pointer-events: none;
  border: 1px dashed #ffd166; background: rgba(255,209,102,0.08);
}
.nkd-vid-counter {
  position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); z-index: 2;
  pointer-events: none; color: rgba(255,255,255,0.9); font: 600 clamp(18px, 9cqw, 64px)/1 monospace;
  text-shadow: 0 0 6px #000, 0 0 2px #000;
}
.nkd-vid-stage { container-type: inline-size; }
.nkd-vid-frame {
  width: 52px; height: 22px; box-sizing: border-box; padding: 0 4px; text-align: right;
  background: #252830; border: 1px solid #3a3d46; border-radius: 4px; color: #c8d0e0;
  font: 11px monospace;
}
.nkd-vid-frame:focus { outline: none; border-color: #4ab4ff; }
.nkd-vid-sheet .nkd-vid-el:not(.nkd-vid-ref) { width: 50%; }
.nkd-vid-sheet .nkd-vid-ref { left: 50%; width: 50%; }
.nkd-vid-grid .nkd-vid-el { width: 50% !important; height: 50%; }
.nkd-vid-grid .nkd-vid-c { top: 50%; left: 0; }
.nkd-vid-grid .nkd-vid-d { top: 50%; left: 50%; }
.nkd-vid-over { display: inline-flex; align-items: center; gap: 4px; }
.nkd-vid-over-sel {
  height: 22px; background: #252830; border: 1px solid #3a3d46; border-radius: 4px;
  color: #c8d0e0; font: 11px system-ui, sans-serif;
}
.nkd-vid-over-op { width: 70px; }
/* Same divider as the Popup Preview: a white line with a white grip in the middle. */
.nkd-vid-divider {
  position: absolute; top: 0; bottom: 0; width: 2px; margin-left: -1px; z-index: 2;
  background: rgba(255,255,255,0.85); box-shadow: 0 0 6px rgba(0,0,0,0.6);
  pointer-events: none;
}
.nkd-vid-divider::after {
  content: ""; position: absolute; left: 50%; top: 50%; width: 16px; height: 16px;
  transform: translate(-50%, -50%); border-radius: 50%;
  background: #fff; box-shadow: 0 0 6px rgba(0,0,0,0.6);
}

/* Full screen: the whole widget goes, so the transport and the compare controls come with
   it. The picture takes whatever is left and letterboxes itself.
   !important is not decoration here - max-width and aspect-ratio are written INLINE from
   JS (the height cap that stops a wide node growing the monitor), and inline wins over a
   plain rule. In full screen that cap is exactly what has to go. */
.nkd-vid:fullscreen {
  display: flex; flex-direction: column; gap: 6px;
  width: 100vw; height: 100vh; box-sizing: border-box;
  padding: 8px; background: #000;
}
.nkd-vid:fullscreen .nkd-vid-stage {
  flex: 1 1 auto; min-height: 0;
  max-width: none !important; aspect-ratio: auto !important;
  border: 0; border-radius: 0;
}
.nkd-vid:fullscreen .nkd-vid-scrub { flex: 0 0 auto; }
.nkd-vid:fullscreen .nkd-tl-bar { flex: 0 0 auto; }

/* Stand-in left in the node while the viewer is off in its own window. Without it the
   widget row collapses and the node just looks broken. */
.nkd-vid-away {
  display: flex; align-items: center; justify-content: center;
  min-height: 90px; border: 1px dashed #3a3d46; border-radius: 6px;
  color: rgba(255,255,255,0.35); font: 12px system-ui, sans-serif;
}

/* Project chip + its picker. Reuses .nkd-tl-btn and .nkd-tl-menu so a chip in the video
   viewer, in the popup node and in a menu all read as the same control. */
/* Controls that need this pack's own server routes, on a server that has none. */
.nkd-no-routes .nkd-local { display: none !important; }
.nkd-proj-chip { gap: 5px; max-width: 190px; font: 11px system-ui, sans-serif; }
.nkd-proj-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nkd-proj-head {
  padding: 6px 8px 3px; color: rgba(255,255,255,0.35);
  font: 10px system-ui, sans-serif; text-transform: uppercase; letter-spacing: 0.06em;
}
.nkd-proj-modal {
  position: fixed; inset: 0; z-index: 10001;
  background: rgba(0,0,0,0.55); display: flex; align-items: center; justify-content: center;
}
.nkd-proj-box {
  display: flex; flex-direction: column; gap: 6px;
  width: min(460px, 92vw); padding: 14px;
  background: #1a1c22; border: 1px solid #3a3d46; border-radius: 8px;
  box-shadow: 0 10px 40px rgba(0,0,0,0.6);
  font: 12px system-ui, sans-serif; color: #c8d0e0;
}
.nkd-proj-title { font-size: 14px; font-weight: 600; margin-bottom: 2px; }
.nkd-proj-lab { color: rgba(255,255,255,0.45); font-size: 11px; margin-top: 4px; }
.nkd-proj-area, .nkd-proj-input {
  background: #111318; border: 1px solid #3a3d46; border-radius: 4px;
  color: #c8d0e0; padding: 6px 8px; font: 12px ui-monospace, monospace;
  resize: vertical;
}
.nkd-proj-area { min-height: 96px; }
.nkd-proj-area-sm { min-height: 56px; }
.nkd-proj-row { display: flex; gap: 6px; justify-content: flex-end; margin-top: 8px; }

/* 😺NKD Popup Preview, in-node panel: same bar, same buttons, same path line as the video
   viewer - two nodes in one pack should not speak two different dialects.
   No thumbnail of its own: ComfyUI already renders the node's preview from nodeOutputs,
   so one was the same pixels twice and a taller node for nothing.
   (No backticks in this file: the CSS lives in a template literal.) */
.nkd-pp-bar {
  flex-wrap: nowrap;       /* the buttons must never drop to a second line */
  width: max-content;      /* content-sized, so offsetWidth is the intrinsic row width */
  max-width: none;
}
/* ── The Popup Preview's look, for the Video Viewer ──────────────────────────────────
   Reference: the Popup at full screen (js/popup_preview.js). Same dock, islands, buttons,
   active state, badges and corner info, so the two viewers read as one tool. */
.nkd-vid .nkd-vid-bar {
  background: #13171c; border: 1px solid rgba(255,255,255,0.08); border-radius: 6px;
  padding: 5px 6px; gap: 6px; justify-content: space-between;
}
.nkd-vid-island {
  display: flex; align-items: center; gap: 2px; padding: 2px; border-radius: 8px;
  background: rgba(0,0,0,0.22); border: 1px solid rgba(255,255,255,0.08);
}
.nkd-vid-island .nkd-tl-btn {
  height: 24px; padding: 0 7px; gap: 6px; border: 1px solid transparent; border-radius: 6px;
  background: transparent; color: #ccc; font: 12px system-ui, sans-serif; white-space: nowrap;
}
.nkd-vid-island .nkd-tl-btn:hover { background: rgba(255,255,255,0.08); border-color: transparent; color: #fff; }
.nkd-vid-island .nkd-tl-btn.on {
  background: rgba(30,60,90,0.95); border-color: rgba(74,180,255,0.6); color: #cfe8ff;
}
.nkd-vid-island .nkd-tl-btn .pi { font-size: 13px; }
.nkd-svg-i::before { content: none; }
.nkd-svg-i svg { width: 15px; height: 15px; display: block; }
.nkd-vid-island .nkd-vid-frame { height: 22px; background: rgba(0,0,0,0.3); border-color: rgba(255,255,255,0.08); }
.nkd-vid-island .nkd-vid-over-sel { background: rgba(0,0,0,0.3); border-color: rgba(255,255,255,0.08); }
.nkd-vid-island-out { margin-left: auto; }
.nkd-vid .nkd-tl-status { color: rgba(255,255,255,0.35); }

/* Names on the buttons when there is room for them: full screen, as the Popup does. */
.nkd-vid-lbl { display: none; }
.nkd-vid:fullscreen .nkd-vid-lbl { display: inline; }
.nkd-vid:fullscreen .nkd-vid-island .nkd-tl-btn { height: 28px; padding: 0 9px; }
.nkd-vid-lbl kbd {
  margin-left: 5px; padding: 0 4px; border-radius: 3px; background: #2c2e36;
  color: rgba(255,255,255,0.55); font: 10px monospace;
}

/* Corner: "?" with every shortcut, then size · pixel readout · pinned sample. */
.nkd-vid-help {
  position: absolute; top: 8px; left: 8px; z-index: 6; width: 22px; height: 22px;
  display: flex; align-items: center; justify-content: center; border-radius: 6px; cursor: help;
  color: rgba(255,255,255,0.55); background: rgba(28,28,28,0.85);
  border: 1px solid rgba(255,255,255,0.12); opacity: 0.5; transition: opacity 0.25s, color 0.14s;
}
.nkd-vid-stage:hover .nkd-vid-help { opacity: 1; }
.nkd-vid-help:hover { color: #fff; }
.nkd-vid-help .pi { font-size: 11px; }
.nkd-vid-help-panel {
  position: absolute; top: 28px; left: 0; display: none; width: 330px; padding: 10px 12px;
  border-radius: 8px; background: rgba(18,18,18,0.97); border: 1px solid rgba(255,255,255,0.12);
  box-shadow: 0 10px 34px rgba(0,0,0,0.55); font: 11px/1.75 system-ui, sans-serif;
  color: rgba(255,255,255,0.72); cursor: default;
}
.nkd-vid-help:hover .nkd-vid-help-panel { display: block; }
.nkd-vid-help-panel > div { display: grid; grid-template-columns: 118px 1fr; column-gap: 8px; }
.nkd-vid-help-panel kbd { color: #9fe09f; font-family: monospace; }
.nkd-vid-info {
  position: absolute; top: 12px; left: 38px; right: 8px; z-index: 5; display: flex; gap: 10px;
  pointer-events: none; font: 11px monospace; color: rgba(255,255,255,0.3);
  white-space: nowrap; overflow: hidden;
}
.nkd-vid-px { color: rgba(255,255,255,0.55); }
.nkd-vid-pin { color: #ffd166; }
.nkd-vid-pin:not(:empty)::before { content: "pin  "; }

/* Badges: the Popup's. B (the reference) red, A (the render) grey; B on the left and A on the
   right except side by side, where each sits on its own half. */
.nkd-vid-tag {
  position: absolute; top: 40px; right: 8px; z-index: 5; pointer-events: none;
  max-width: calc(50% - 16px); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  background: rgba(40,40,40,0.92); color: #fff; font: bold 11px monospace; letter-spacing: 1px;
  padding: 4px 9px; border-radius: 4px;
}
.nkd-vid-tag-b { right: auto; left: 8px; background: rgba(180,32,48,0.92); }
.nkd-vid-sheet .nkd-vid-tag:not(.nkd-vid-tag-b) { right: auto; left: 8px; }
.nkd-vid-sheet .nkd-vid-tag-b { left: calc(50% + 8px); }
.nkd-vid-tag-c { top: calc(50% + 8px); left: 8px; right: auto; }
.nkd-vid-tag-d { top: calc(50% + 8px); left: calc(50% + 8px); right: auto; }
`;

export function ensureStyles(): void {
  if (document.getElementById(STYLE_ID)) return;
  const el = document.createElement("style");
  el.id = STYLE_ID;
  el.textContent = CSS;
  document.head.appendChild(el);
}
