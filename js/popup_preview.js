import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
// Shared with the timeline / video viewer. This file is hand-written and does NOT go
// through Vite, so it cannot import from src/ - it imports the built bundle instead. Both
// are served flat from js/, and ESM caches the module, so the bundle's own
// registerExtension calls still run exactly once.
import {
    config as nkdConfig, ensureStyles, loadConfig, mountDomWidget, projectChip,
    saveToProject, shareCopy, BrushLayer, adjustBrush, radiusFor, stepSize, findAlign, alignBox,
    guardWidgetOrder, onRelay, relayMatches, relaysUpstream, relayMediaUrl, stepText, sourceName,
} from "./nkd_timeline.js";

const NODE_TYPE = "NKDPopupPreviewNode";

// ── Helpers ──────────────────────────────────────────────────────────────────

function buildViewUrl(imgData) {
    const p = new URLSearchParams({
        filename: imgData.filename,
        type: imgData.type,
        subfolder: imgData.subfolder ?? "",
        t: Date.now(),
    });
    const raw = api.apiURL(`/view?${p}`);
    // api.apiURL may return a relative path (e.g. "/api/view?...") in Comfy Desktop.
    // Resolve against the api base URL to get an absolute http:// URL.
    try {
        const base = api.api_base ? new URL(api.api_base).origin : null;
        if (base) return new URL(raw, base).href;
    } catch { /* ignore */ }
    // Fallback: try resolving against the ComfyUI server origin from api.
    try {
        const serverUrl = api.api_base || `${location.protocol}//${location.host}`;
        return new URL(raw, serverUrl).href;
    } catch { /* ignore */ }
    return raw;
}

/** Resolves to the natural pixel dimensions of a URL (loads it in a temp Image). */
function loadImageDimensions(url) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload  = () => resolve({ w: img.naturalWidth, h: img.naturalHeight });
        img.onerror = reject;
        img.src = url;
    });
}

async function getReferenceUrl() {
    try {
        const r = await fetch(api.apiURL("/nkd/ref/get"));
        if (!r.ok) return null;
        const item = await r.json();
        return buildViewUrl(item);
    } catch {
        return null;
    }
}

async function getReferenceMaskUrl() {
    try {
        const r = await fetch(api.apiURL("/nkd/ref/get_mask"));
        if (!r.ok) return null;
        const item = await r.json();
        return buildViewUrl(item);
    } catch {
        return null;
    }
}

// ── Primary node tracking ─────────────────────────────────────────────────────

// nodeId string of the current primary node, or null. The mark itself lives in
// node.properties.nkdPrimary so it travels with the WORKFLOW: a localStorage id would
// leak onto whichever other workflow happens to have a node with the same number.
let primaryNodeId = null;

const PRIMARY_OUTLINE_COLOR = "#4cc9f0";
const PRIMARY_BG_COLOR      = "#1a2a33";
const PRIMARY_OUTLINE_WIDTH = 2.5;
const PRIMARY_DASH          = [8, 4];

function applyPrimaryStyle(node, on) {
    if (!node) return;
    // Set node.color/bgcolor for V2 (Vue) frontend, which doesn't call onDrawForeground.
    // In classic LiteGraph these may be overridden by other extensions (e.g. Jovi
    // Colorizer), but the dashed overlay drawn in onDrawForeground compensates.
    if (on) {
        node.color   = PRIMARY_OUTLINE_COLOR;
        node.bgcolor = PRIMARY_BG_COLOR;
    } else {
        delete node.color;
        delete node.bgcolor;
    }
}

function setPrimary(nodeId) {
    const prev = primaryNodeId;
    primaryNodeId = nodeId ? String(nodeId) : null;

    // Redraw both affected nodes so their button labels and outline refresh.
    for (const id of new Set([prev, primaryNodeId])) {
        if (!id) continue;
        const node = app.graph?.getNodeById(Number(id));
        if (!node) continue;
        applyPrimaryStyle(node, isPrimary(id));
        setMark(node, "nkdPrimary", isPrimary(id));
        node.setDirtyCanvas(true, true);
    }
}

function setMark(node, key, on) {
    if (on) { node.properties ??= {}; node.properties[key] = true; }
    else if (node.properties) delete node.properties[key];
}

/** Adopt the mark a loaded workflow carries; the first marked node wins, copies are cleared. */
function adoptMark(cls, key) {
    let found = null;
    for (const n of app.graph?._nodes ?? []) {
        if (n.comfyClass !== cls || !n.properties?.[key]) continue;
        if (found) setMark(n, key, false); else found = n;
    }
    return found;
}

function isPrimary(nodeId) {
    return String(nodeId) === primaryNodeId;
}

// The popup node the shortcuts act on. Explicit beats implicit: the starred primary, then
// the ONE popup node currently selected, then the one that ran last, then the sole popup
// node. So with several popups the star is optional - the shortcut follows what you are
// working on. Emits a toast and returns null when nothing can be inferred.
let lastActiveId = null;

function resolvePrimaryNode() {
    const nodes = (app.graph?._nodes ?? []).filter(n => n.comfyClass === NODE_TYPE);
    if (primaryNodeId) {
        const n = nodes.find(x => String(x.id) === primaryNodeId);
        if (n) return n;
        setPrimary(null); // marked node is gone
    }
    const sel = Object.values(app.canvas?.selected_nodes ?? {}).filter(n => n.comfyClass === NODE_TYPE);
    if (sel.length === 1) return sel[0];
    const last = nodes.find(x => String(x.id) === lastActiveId);
    if (last) return last;
    if (nodes.length === 1) return nodes[0];
    app.extensionManager?.toast?.add?.({
        severity: "warn",
        summary: nodes.length === 0 ? "No Popup Preview Node" : "Multiple Popup Nodes",
        detail: nodes.length === 0
            ? "Add a Popup Preview node to the graph."
            : "Several Popup Preview nodes exist — select one, or right-click → Set as primary preview.",
        life: 5000,
    });
    return null;
}

// ── Send-to-LoadImage target ──────────────────────────────────────────────────

const LOAD_TARGET_COLOR = "#7a4a1e"; // warm amber outline
const LOAD_TARGET_BG    = "#2a1c10";
let loadTargetId = null;   // mark lives in node.properties.nkdLoadTarget (see primaryNodeId)

function isLoadTarget(nodeId) { return String(nodeId) === loadTargetId; }

function applyLoadTargetStyle(node, on) {
    if (!node) return;
    if (on) { node.color = LOAD_TARGET_COLOR; node.bgcolor = LOAD_TARGET_BG; }
    else    { delete node.color; delete node.bgcolor; }
}

function setLoadTarget(nodeId) {
    const prev = loadTargetId;
    loadTargetId = nodeId ? String(nodeId) : null;
    for (const id of new Set([prev, loadTargetId])) {
        if (!id) continue;
        const node = app.graph?.getNodeById(Number(id));
        if (!node) continue;
        applyLoadTargetStyle(node, isLoadTarget(id));
        setMark(node, "nkdLoadTarget", isLoadTarget(id));
        node.setDirtyCanvas(true, true);
    }
}

// The marked LoadImage node, or the sole one if none is marked, else null.
function resolveLoadImageNode() {
    const loads = (app.graph?._nodes ?? []).filter(n => n.comfyClass === "LoadImage");
    if (loadTargetId) {
        const n = loads.find(x => String(x.id) === loadTargetId);
        if (n) return n;
        setLoadTarget(null); // marked node is gone
    }
    return loads.length === 1 ? loads[0] : null;
}

const LOOP_SUBFOLDER = "nkd_loop";

async function uploadToInput(blob, name, extra = {}) {
    const fd = new FormData();
    fd.append("image", blob, name);
    fd.append("type", "input");
    fd.append("subfolder", LOOP_SUBFOLDER);
    for (const [k, v] of Object.entries(extra)) fd.append(k, v);
    const resp = await api.fetchApi(extra.original_ref ? "/upload/mask" : "/upload/image", { method: "POST", body: fd });
    if (!resp.ok) throw new Error(`upload ${resp.status}`);
    return resp.json();   // { name, subfolder, type }
}

/**
 * The inpainting loop's return trip: the viewer's picture (Restore already baked in) goes to
 * input/nkd_loop/ as a new VERSION for the target Load Image, and the painted Mask becomes
 * that file's alpha through core's own /upload/mask - the same route the core mask editor
 * takes, so LoadImage hands it out as its MASK and the mask editor can keep editing it.
 * One file per send, numbered per Load Image (`loop_<id>_v003.png`): every iteration stays
 * pickable in the node's list, which is the undo across runs. Resolves true when sent.
 */
async function sendToLoadImage({ image, mask }) {
    const node = resolveLoadImageNode();
    if (!node) {
        const count = (app.graph?._nodes ?? []).filter(n => n.comfyClass === "LoadImage").length;
        app.extensionManager?.toast?.add?.({
            severity: "warn",
            summary: count === 0 ? "No Load Image Node" : "No Target Selected",
            detail: count === 0 ? "Add a Load Image node to the graph." : "Right-click a Load Image node → Set as NKD image target.",
            life: 6000,
        });
        return false;
    }
    try {
        // A new name per send also changes the widget value, so the thumbnail and the
        // execution cache both refresh. Taken names are renamed by the server, not overwritten.
        const v = (Number(node.properties?.nkdLoopV) || 0) + 1;
        const data = await uploadToInput(image, `loop_${node.id}_v${String(v).padStart(3, "0")}.png`);
        if (mask) {
            await uploadToInput(mask, data.name, {
                overwrite: "true",
                original_ref: JSON.stringify({ filename: data.name, subfolder: data.subfolder, type: "input" }),
            });
        }
        node.properties = node.properties || {};
        node.properties.nkdLoopV = v;
        const val  = data.subfolder ? `${data.subfolder}/${data.name}` : data.name;
        const w = node.widgets?.find(x => x.name === "image");
        if (w) {
            if (w.options?.values && !w.options.values.includes(val)) w.options.values.push(val);
            w.value = val;
            w.callback?.(val);
        }
        node.setDirtyCanvas?.(true, true);
        app.extensionManager?.toast?.add?.({ severity: "success", summary: mask ? "Sent with mask" : "Sent to Load Image",
            detail: `→ ${node.title || "Load Image"} #${node.id} · ${data.name}`, life: 3000 });
        return true;
    } catch (err) {
        console.error("NKD send to LoadImage error:", err);
        app.extensionManager?.toast?.add?.({ severity: "error", summary: "Send Failed", detail: String(err), life: 6000 });
        return false;
    }
}

// ── Upstream sampler detection ────────────────────────────────────────────────

const SAMPLER_TYPES = new Set([
    "KSampler", "KSamplerAdvanced", "KSamplerSelect",
    "SamplerCustom", "SamplerCustomAdvanced",
    "KSamplerEfficient", "KSampler (Efficient)",
]);

function findUpstreamSampler(nkdNode) {
    const visited = new Set();
    const queue = [nkdNode];
    while (queue.length) {
        const node = queue.shift();
        if (visited.has(node.id)) continue;
        visited.add(node.id);
        if (visited.size > 20) break;
        if (node !== nkdNode && SAMPLER_TYPES.has(node.type)) return node;
        for (const input of (node.inputs ?? [])) {
            if (!input?.link) continue;
            const link = app.graph.getLink(input.link);
            if (!link) continue;
            const upstream = app.graph.getNodeById(link.origin_id);
            if (upstream && !visited.has(upstream.id)) queue.push(upstream);
        }
    }
    return null;
}

// Every node feeding into `startNode` (the subgraph a partial queue executes).
function collectUpstreamNodes(startNode) {
    const visited = new Set();
    const out = [];
    const queue = [startNode];
    while (queue.length) {
        const node = queue.shift();
        if (visited.has(node.id)) continue;
        visited.add(node.id);
        if (visited.size > 200) break;
        out.push(node);
        for (const input of (node.inputs ?? [])) {
            if (!input?.link) continue;
            const link = app.graph.getLink(input.link);
            if (!link) continue;
            const upstream = app.graph.getNodeById(link.origin_id);
            if (upstream && !visited.has(upstream.id)) queue.push(upstream);
        }
    }
    return out;
}

// ── PopupWin ──────────────────────────────────────────────────────────────────

// ── Viewer DOM factory ────────────────────────────────────────────────────────
// Builds the viewer UI as a DOM element in the host document (shared by the panel, PiP and OS-window modes).
// Based on bEpic Viewer's "move live DOM" pattern: the element is appended to the
// blank window's body — no fetch, no script re-injection needed.

const VIEWER_CSS = `
.nkd-pv-viewer-root *,.nkd-pv-viewer-root *::before,.nkd-pv-viewer-root *::after{box-sizing:border-box;margin:0;padding:0}
.nkd-pv-viewer-root{width:100%;height:100%;background:#080808;overflow:hidden;cursor:grab;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;position:relative;container-type:inline-size;}
.nkd-pv-viewer-root.panning{cursor:grabbing}
.nkd-pv-help{position:absolute;top:14px;left:14px;z-index:8;width:26px;height:26px;display:flex;align-items:center;justify-content:center;border-radius:6px;cursor:help;color:rgba(255,255,255,0.55);background:rgba(28,28,28,0.85);border:1px solid rgba(255,255,255,0.12);backdrop-filter:blur(6px);opacity:0.5;transition:opacity 0.25s,color 0.14s;}
.nkd-pv-viewer-root:hover .nkd-pv-help{opacity:1}
.nkd-pv-help:hover{color:#fff}
.nkd-pv-help svg{width:15px;height:15px;}
.nkd-pv-help-panel{position:absolute;top:32px;left:0;display:none;width:250px;padding:11px 13px;border-radius:8px;background:rgba(18,18,18,0.97);border:1px solid rgba(255,255,255,0.12);backdrop-filter:blur(8px);box-shadow:0 10px 34px rgba(0,0,0,0.55);font:11px/1.75 -apple-system,BlinkMacSystemFont,system-ui,sans-serif;color:rgba(255,255,255,0.72);}
.nkd-pv-help:hover .nkd-pv-help-panel{display:block}
.nkd-pv-help-panel .k{display:inline-block;min-width:80px;color:#9fe09f;font-family:monospace;}
.nkd-pv-help-panel hr{border:none;border-top:1px solid rgba(255,255,255,0.1);margin:7px 0;}
.nkd-pv-vwrap{width:100%;height:100%;position:relative;overflow:hidden;background-color:#050505;background-image:linear-gradient(45deg,#101010 25%,transparent 25%),linear-gradient(-45deg,#101010 25%,transparent 25%),linear-gradient(45deg,transparent 75%,#101010 75%),linear-gradient(-45deg,transparent 75%,#101010 75%);background-size:20px 20px;background-position:0 0,0 10px,10px -10px,-10px 0;}
.nkd-pv-vimg,.nkd-pv-refimg{position:absolute;top:0;left:0;display:block;transform-origin:0 0;transition:opacity 0.15s;user-select:none;-webkit-user-drag:none;}
.nkd-pv-refclip{position:absolute;inset:0;display:none;z-index:1;pointer-events:none;overflow:hidden}
.nkd-pv-viewer-root.holding-ref .nkd-pv-vimg{visibility:hidden}
.nkd-pv-viewer-root.holding-ref .nkd-pv-refclip,.nkd-pv-viewer-root.cmp-wipe .nkd-pv-refclip,.nkd-pv-viewer-root.cmp-diff .nkd-pv-refclip{display:block}
.nkd-pv-viewer-root.cmp-diff .nkd-pv-refclip{mix-blend-mode:difference}
.nkd-pv-viewer-root:is(.cmp-over,.cmp-sheet) .nkd-pv-refclip{display:block}
.nkd-pv-viewer-root.cmp-sheet .nkd-pv-refclip{clip-path:inset(0 0 0 50%) !important;background:#050505}
.nkd-pv-viewer-root.cmp-sheet:not(.holding-ref) :is(.nkd-pv-ref-badge,.nkd-pv-cur-badge){display:block}
.nkd-pv-viewer-root.cmp-sheet .nkd-pv-cur-badge{left:14px;right:auto}
.nkd-pv-viewer-root.cmp-sheet:not(.holding-ref) .nkd-pv-ref-badge{left:calc(50% + 14px)}
.nkd-pv-over-ctl{display:none;align-items:center;gap:4px}
.nkd-pv-viewer-root:fullscreen{width:100vw;height:100vh;background:#050505}
.nkd-pv-viewer-root.cmp-over .nkd-pv-over-ctl{display:inline-flex}
.nkd-pv-over-sel{height:24px;background:#252830;border:1px solid #3a3d46;border-radius:4px;color:#c8d0e0;font:11px system-ui,sans-serif}
.nkd-pv-over-op{width:70px}
.nkd-pv-viewer-root.holding-ref .nkd-pv-refclip{clip-path:none !important;mix-blend-mode:normal !important}
.nkd-pv-wipe{position:absolute;top:0;bottom:var(--pv-dock);width:28px;margin-left:-14px;z-index:4;display:none;cursor:ew-resize;touch-action:none}
.nkd-pv-wipe::before{content:"";position:absolute;left:13px;top:0;bottom:0;width:2px;background:rgba(255,255,255,0.85);box-shadow:0 0 6px rgba(0,0,0,0.6)}
.nkd-pv-wipe::after{content:"";position:absolute;left:6px;top:50%;margin-top:-8px;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 0 6px rgba(0,0,0,0.6)}
.nkd-pv-viewer-root.cmp-wipe .nkd-pv-wipe{display:block}
.nkd-pv-viewer-root.holding-ref .nkd-pv-wipe{display:none}
.nkd-pv-viewer-root:focus{outline:none}
.nkd-pv-live-badge{position:absolute;top:14px;left:50%;transform:translateX(-50%);z-index:7;display:none;padding:3px 10px;border-radius:10px;font:bold 11px monospace;letter-spacing:1px;color:#fff;background:rgba(180,32,48,0.92);pointer-events:none;}
.nkd-pv-live-badge.on{display:block}.nkd-pv-live-badge.cancelled{background:rgba(120,120,120,0.92)}
.nkd-pv-strip{position:absolute;left:50%;bottom:calc(var(--pv-dock) + 10px);transform:translateX(-50%);z-index:6;display:none;gap:6px;max-width:80%;overflow-x:auto;padding:5px;border-radius:8px;background:rgba(18,18,18,0.85);border:1px solid rgba(255,255,255,0.1);backdrop-filter:blur(6px);opacity:0;transition:opacity 0.25s;}
.nkd-pv-viewer-root:hover .nkd-pv-strip{opacity:1}
.nkd-pv-strip.on{display:flex}
.nkd-pv-strip img{height:46px;width:auto;border-radius:4px;border:2px solid transparent;cursor:pointer;flex:none;opacity:0.7}
.nkd-pv-strip img.cur{border-color:#7dc97d;opacity:1}
.nkd-pv-count{position:absolute;top:18px;left:50%;margin-left:70px;font:11px monospace;color:rgba(255,255,255,0.5);pointer-events:none;z-index:5;display:none}
.nkd-pv-count.on{display:block}
.nkd-pv-ref-badge,.nkd-pv-cur-badge{position:absolute;top:52px;left:14px;background:rgba(180,32,48,0.92);color:#fff;font:bold 11px monospace;padding:4px 9px;border-radius:4px;pointer-events:none;display:none;z-index:5;letter-spacing:1px;backdrop-filter:blur(4px);}
.nkd-pv-cur-badge{left:auto;right:14px;background:rgba(40,40,40,0.92)}
.nkd-pv-viewer-root.holding-ref .nkd-pv-ref-badge,.nkd-pv-viewer-root.cmp-wipe .nkd-pv-ref-badge,.nkd-pv-viewer-root.cmp-wipe .nkd-pv-cur-badge{display:block}
.nkd-pv-viewer-root.holding-ref .nkd-pv-cur-badge{display:none}
.nkd-pv-viewer-root.tags-on .nkd-pv-cur-badge{display:block}
.nkd-pv-viewer-root.tags-on.holding-ref .nkd-pv-cur-badge{display:none}
.nkd-pv-viewer-root.tags-on :is(.nkd-pv-ref-badge,.nkd-pv-cur-badge){font-weight:normal;letter-spacing:0;max-width:calc(50% - 28px);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.nkd-pv-mask-ov{position:absolute;top:0;left:0;transform-origin:0 0;pointer-events:none;display:none;z-index:2;-webkit-mask-size:100% 100%;mask-size:100% 100%;-webkit-mask-repeat:no-repeat;mask-repeat:no-repeat;-webkit-mask-mode:luminance;mask-mode:luminance;}
.nkd-pv-viewer-root.holding-mask .nkd-pv-mask-ov,.nkd-pv-viewer-root.mask-on .nkd-pv-mask-ov{display:block}
.nkd-pv-mask-ctl{display:flex;gap:6px;align-items:center;}
.nkd-pv-btn-mask{user-select:none;background:rgba(40,28,32,0.92);border-color:rgba(255,180,180,0.18);}
.nkd-pv-btn-mask:hover{background:rgba(72,40,48,0.96);color:#fff}
.nkd-pv-btn-mask.active{background:rgba(180,32,48,0.95);color:#fff}
.nkd-pv-mask-color{width:30px;height:30px;padding:0;border:1px solid rgba(255,255,255,0.15);border-radius:6px;background:none;cursor:pointer;flex:none;}
.nkd-pv-mask-color::-webkit-color-swatch-wrapper{padding:0;}
.nkd-pv-mask-color::-webkit-color-swatch{border:none;border-radius:5px;}
.nkd-pv-mask-op{width:80px;height:30px;cursor:pointer;accent-color:#7dc97d;}
.nkd-pv-btn-close{opacity:0;transition:opacity 0.25s;}
.nkd-pv-viewer-root:hover .nkd-pv-btn-close{opacity:1}
/* No hover on touch / PiP-without-pointer: hidden controls would be invisible controls. */
@media (hover:none){.nkd-pv-btn-close,.nkd-pv-strip{opacity:1}}
/* Bottom DOCK: solid, always visible, and it RESERVES its height (--pv-dock, measured)
   so no button ever sits over the picture -- the twin of the paint strip on top.
   Three islands by family: compare / view / output. Each island is its own flex box,
   so a narrow viewer wraps by island instead of splitting a family. */
.nkd-pv-dock{position:absolute;left:0;right:0;bottom:0;z-index:8;display:flex;flex-wrap:nowrap;overflow:hidden;justify-content:space-between;align-items:center;gap:6px;padding:6px 10px;background:#13171c;border-top:1px solid rgba(255,255,255,0.08);}
.nkd-pv-island{flex:none;display:flex;flex-wrap:nowrap;align-items:center;gap:2px;padding:2px;border-radius:8px;background:rgba(0,0,0,0.22);border:1px solid rgba(255,255,255,0.08);}
.nkd-pv-island .nkd-pv-vbtn{height:28px;padding:0 9px;font-size:12px;background:transparent;border-color:transparent;backdrop-filter:none}
.nkd-pv-island .nkd-pv-vbtn:hover{background:rgba(255,255,255,0.08)}
.nkd-pv-island-view .nkd-pv-lbl{display:none}
.nkd-pv-island .nkd-pv-btn-run{color:#9fe09f}
.nkd-pv-btn-close{position:absolute;top:14px;right:14px;z-index:6;}
.nkd-pv-btn-hold{user-select:none;background:rgba(40,28,32,0.92);border-color:rgba(255,180,180,0.18);}
.nkd-pv-btn-hold:hover{background:rgba(72,40,48,0.96);color:#fff}
.nkd-pv-btn-hold.active{background:rgba(180,32,48,0.95);color:#fff}
.nkd-pv-vbtn{display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 12px;line-height:1;white-space:nowrap;background:rgba(28,28,28,0.92);border:1px solid rgba(255,255,255,0.12);color:#ccc;border-radius:6px;cursor:pointer;font-size:13px;backdrop-filter:blur(6px);transition:background 0.14s,color 0.14s;}
.nkd-pv-vbtn svg{width:15px;height:15px;flex:none;display:block;}
/* .compact is set by MEASURING (syncStrip): labels go when the dock or the paint strip
   would not fit on one line. Never wraps -- the viewer's minimum width is the icon row. */
.nkd-pv-viewer-root.compact .nkd-pv-vbtn .nkd-pv-lbl,.nkd-pv-viewer-root.compact :is(.nkd-pv-mask-color,.nkd-pv-mask-op),.nkd-pv-viewer-root.compact .nkd-pv-scrub i{display:none}
.nkd-pv-viewer-root.compact :is(.nkd-pv-island,.nkd-pv-paint-row) .nkd-pv-vbtn{padding:0 7px}
.nkd-pv-viewer-root.compact .nkd-pv-scrub{padding:0 5px}
.nkd-pv-scrub i{font-style:normal}
.nkd-pv-viewer-root.compact .nkd-pv-btn-heal .nkd-pv-lbl{display:inline}   /* no icon: the word IS the button */
.nkd-pv-vbtn:hover{background:rgba(72,72,72,0.96);color:#fff}
.nkd-pv-vbtn:active{transform:scale(0.97)}
.nkd-pv-btn-run,.nkd-pv-btn-looprun{background:rgba(46,58,46,0.92);border-color:rgba(125,201,125,0.35);color:#9fe09f}
.nkd-pv-btn-run:hover,.nkd-pv-btn-looprun:hover{background:rgba(60,84,60,0.96);color:#fff}
.nkd-pv-info{position:absolute;top:18px;left:48px;display:flex;gap:10px;align-items:center;font:11px monospace;color:rgba(255,255,255,0.3);pointer-events:none;z-index:5;}
.nkd-pv-zoom{pointer-events:auto;cursor:pointer;font:inherit;color:rgba(255,255,255,0.55);background:rgba(28,28,28,0.7);border:1px solid rgba(255,255,255,0.1);border-radius:4px;padding:1px 6px}
.nkd-pv-zoom:hover{color:#fff}
.nkd-pv-px{color:rgba(255,255,255,0.55)}
.nkd-pv-pin{color:#ffd166}
.nkd-pv-pin:not(:empty)::before{content:"pin  "}
.nkd-pv-region{position:absolute;display:none;border:1px dashed #ffd166;background:rgba(255,209,102,0.08);pointer-events:none;z-index:4}
.nkd-pv-more{position:relative;display:inline-flex}
.nkd-pv-more-menu{position:absolute;bottom:36px;right:0;display:none;flex-direction:column;align-items:stretch;gap:6px;padding:6px;border-radius:8px;background:rgba(18,18,18,0.97);border:1px solid rgba(255,255,255,0.12);box-shadow:0 10px 34px rgba(0,0,0,0.55);z-index:9}
.nkd-pv-more.open .nkd-pv-more-menu{display:flex}
.nkd-pv-more-menu .nkd-pv-vbtn{justify-content:flex-start}
.nkd-pv-more-menu .nkd-pv-lbl{display:inline !important}
.nkd-pv-btn-save.saved{background:rgba(46,58,46,0.92);border-color:rgba(125,201,125,0.35);color:#9fe09f}
.nkd-pv-btn-cmp{background:rgba(28,34,44,0.92)}
.nkd-pv-empty{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;color:rgba(255,255,255,0.18);pointer-events:none;}
.nkd-pv-empty svg{width:64px;height:64px;}
.nkd-pv-empty p{font:14px/1.4 monospace;margin:0;letter-spacing:0.02em;}
.nkd-pv-empty.hidden{display:none;}
.nkd-pv-viewer-root[contenteditable]{caret-color:transparent;outline:none}
.nkd-pv-paint{position:absolute;top:0;left:0;transform-origin:0 0;pointer-events:none;z-index:3;}
.nkd-pv-viewer-root.holding-ref .nkd-pv-paint{display:none}
.nkd-pv-viewer-root.painting .nkd-pv-vwrap{cursor:none}
.nkd-pv-brush{position:absolute;z-index:7;display:none;pointer-events:none;border-radius:50%;background-repeat:no-repeat;border:1px solid rgba(255,255,255,0.9);box-shadow:0 0 0 1px rgba(0,0,0,0.7);transform:translate(-50%,-50%);}
.nkd-pv-brush.on{display:block}
.nkd-pv-brush-core{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);border-radius:50%;border:1px dashed rgba(255,255,255,0.7);}
.nkd-pv-brush.nkd-pv-src{border-style:dashed;opacity:0.85}
/* Paint mode: a SOLID strip on top, so no tool ever sits over the pixels being painted.
   The image area shrinks by its height and refits; the top overlays move down with it. */
.nkd-pv-viewer-root{--pv-strip:0px;--pv-dock:42px}
.nkd-pv-viewer-root.painting{--pv-strip:40px}
.nkd-pv-vwrap{margin-top:var(--pv-strip);height:calc(100% - var(--pv-strip) - var(--pv-dock))}
.nkd-pv-viewer-root.painting :is(.nkd-pv-help,.nkd-pv-info,.nkd-pv-live-badge,.nkd-pv-count,.nkd-pv-ref-badge,.nkd-pv-cur-badge,.nkd-pv-btn-close){margin-top:var(--pv-strip)}
.nkd-pv-viewer-root.painting .nkd-pv-wipe{top:var(--pv-strip)}
.nkd-pv-paint-row{position:absolute;top:0;left:0;right:0;min-height:40px;z-index:8;display:none;flex-wrap:nowrap;overflow:hidden;align-items:center;gap:6px;padding:6px 10px;background:#13171c;border-bottom:1px solid rgba(255,255,255,0.08);}
.nkd-pv-viewer-root.painting .nkd-pv-paint-row{display:flex}
.nkd-pv-paint-row .nkd-pv-vbtn{height:28px;padding:0 9px;font-size:12px;flex:none}
.nkd-pv-paint-row .nkd-pv-sep{width:1px;height:20px;background:rgba(255,255,255,0.1);flex:none;margin:0 2px}
.nkd-pv-paint-row .nkd-pv-send{margin-left:auto;display:flex;gap:6px;flex:none}
.nkd-pv-seg{display:inline-flex;flex:none}
.nkd-pv-seg .nkd-pv-vbtn{border-radius:0}
.nkd-pv-seg .nkd-pv-vbtn:first-child{border-radius:6px 0 0 6px}
.nkd-pv-seg .nkd-pv-vbtn:last-child{border-radius:0 6px 6px 0;margin-left:-1px}
.nkd-pv-vbtn.on,.nkd-pv-btn-paint.active,.nkd-pv-btn-align.active{background:rgba(30,60,90,0.95);border-color:rgba(74,180,255,0.6);color:#cfe8ff}
.nkd-pv-vbtn:disabled{opacity:0.35;cursor:default}
.nkd-pv-scrub{flex:none;height:28px;display:inline-flex;align-items:center;gap:5px;padding:0 8px;border-radius:6px;font:12px -apple-system,BlinkMacSystemFont,system-ui,sans-serif;color:rgba(255,255,255,0.5);cursor:ew-resize;user-select:none;touch-action:none}
.nkd-pv-scrub:hover{background:rgba(255,255,255,0.06);color:rgba(255,255,255,0.75)}
.nkd-pv-scrub b{font-weight:600;color:#cfe8ff;min-width:2.2em;font-variant-numeric:tabular-nums}
`;

// Inline SVG icons (consistent stroke, currentColor) — replaces emoji/box glyphs
// that rendered at inconsistent sizes and baselines across platforms.
const ICON = {
    full:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 9L4 4M4 4v5M4 4h5M15 9l5-5M20 4v5M20 4h-5M9 15l-5 5M4 20v-5M4 20h5M15 15l5 5M20 20v-5M20 20h-5"/></svg>',
    tags:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg>',
    stamp: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 3h6v5l-1 3h6v5H4v-5h6L9 8zM5 20h14"/></svg>',
    run:   '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>',
    fit:   '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="8.5" y="8.5" width="7" height="7" rx="1"/><path d="M3 3l3.5 3.5M7 3.5V7H3.5M21 3l-3.5 3.5M17 3.5V7h3.5M3 21l3.5-3.5M7 20.5V17H3.5M21 21l-3.5-3.5M17 20.5V17h3.5"/></svg>',
    win:   '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>',
    save:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12M7 10l5 5 5-5M5 21h14"/></svg>',
    copy:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>',
    load:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><path d="M10 17l5-5-5-5"/><path d="M15 12H3"/></svg>',
    close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6L6 18M6 6l12 12"/></svg>',
    swap:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 4l4 4-4 4M21 8H8M7 20l-4-4 4-4M3 16h13"/></svg>',
    mask:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor" stroke="none"/></svg>',
    pixel: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="1"/><path d="M9 9h1v6M14 9h1v6"/></svg>',
    more:  '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>',
    cmp:   '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M5 4h7v16H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z" fill="currentColor" fill-opacity=".55" stroke="none"/><path d="M12 2v20"/></svg>',
    folder:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
    align: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="7"/><path d="M12 2v5M12 17v5M2 12h5M17 12h5"/></svg>',
    brush: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18.4 2.6a2 2 0 0 1 2.9 2.9L11 15.8l-2.9-2.9z"/><path d="M8.1 12.9c-2.2 0-4 1.8-4 4 0 1.3-.7 2.3-2.1 3 4.4.6 8-1 8.9-4.1"/></svg>',
    eraser:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 21h10M5.6 15.6l8.5-8.5a2 2 0 0 1 2.8 0l2 2a2 2 0 0 1 0 2.8L11 19.8a2 2 0 0 1-1.4.6H8.4a2 2 0 0 1-1.4-.6l-1.4-1.4a2 2 0 0 1 0-2.8z"/><path d="M9 12l5 5"/></svg>',
    undo:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 14L4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/></svg>',
    hold:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="3" width="16" height="18" rx="2"/><text x="12" y="16.5" font-size="10" text-anchor="middle" font-weight="700" fill="currentColor" stroke="none" font-family="system-ui,sans-serif">B</text></svg>',
    trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg>',
};

function createViewerDOM(opts = {}) {
    const { refUrl = null, labels = () => ({}), maskUrl = null, apiBase = null, onQueue = null, onSendToLoad = null,
            onSave = null, onShare = null } = opts;
    let fitWindowOnLoad = !!opts.fitWindowOnLoad;   // one-shot Fit Window on the first image
    // imgMeta is mutable — caller can update via root._nkdSetMeta(meta)
    let imgMeta = opts.imgMeta || null;
    // Reference/mask availability is dynamic — refreshed via root._nkdSetRefs()
    // whenever the workflow runs, so Hold/Mask appear as soon as a ref exists.
    let curRef  = refUrl  || null;
    let curMask = maskUrl || null;

    // Inject CSS once into the host document.
    const styleId = "nkd-viewer-style";
    if (!document.getElementById(styleId)) {
        const st = document.createElement("style");
        st.id = styleId;
        st.textContent = VIEWER_CSS;
        document.head.appendChild(st);
    }

    const root = document.createElement("div");
    root.className = "nkd-pv-viewer-root";
    // Focusable so the shortcuts live on the root (not on `document`): they act only while
    // the pointer is over this viewer, work in any window it is moved to, and leak nothing.
    root.tabIndex = -1;
    root.style.cssText = "width:100%;height:100%;";

    root.innerHTML = `
        <div class="nkd-pv-vwrap">
            <div class="nkd-pv-region"></div>
            <img class="nkd-pv-vimg" alt="" draggable="false">
            <div class="nkd-pv-refclip"><img class="nkd-pv-refimg" alt="" draggable="false"></div>
            <div class="nkd-pv-mask-ov"></div>
            <canvas class="nkd-pv-paint"></canvas>
            <div class="nkd-pv-empty">
                <svg viewBox="0 0 64 64" fill="none" xmlns="http://www.w3.org/2000/svg">
                    <rect x="8" y="12" width="48" height="40" rx="4" stroke="currentColor" stroke-width="2.5"/>
                    <circle cx="22" cy="26" r="4" stroke="currentColor" stroke-width="2.5"/>
                    <path d="M8 42 L20 30 L30 40 L40 28 L56 44" stroke="currentColor" stroke-width="2.5" stroke-linejoin="round"/>
                </svg>
                <p>Run the node to preview an image</p>
            </div>
        </div>
        <div class="nkd-pv-ref-badge">REF</div>
        <div class="nkd-pv-cur-badge"></div>
        <div class="nkd-pv-live-badge"></div>
        <div class="nkd-pv-count"></div>
        <div class="nkd-pv-wipe"></div>
        <div class="nkd-pv-brush"><div class="nkd-pv-brush-core"></div></div>
        <div class="nkd-pv-brush nkd-pv-src"></div>
        <div class="nkd-pv-strip"></div>
        <div class="nkd-pv-help" title="Gestures & shortcuts">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M9.1 9.2a3 3 0 0 1 5.8 1c0 2-3 2.3-3 4"/><path d="M12 17h.01"/></svg>
            <div class="nkd-pv-help-panel">
                <div><span class="k">Drag</span> pan image</div>
                <div><span class="k">Wheel</span> zoom</div>
                <div><span class="k">Double-click</span> 1:1 / fit</div>
                <hr>
                <div><span class="k">Shift+Q</span> run / queue</div>
                <div><span class="k">Space</span> hold reference</div>
                <div><span class="k">M</span> mask overlay (peek)</div>
                <div><span class="k">V</span> compare: flash / wipe / diff</div>
                <div><span class="k">A</span> align reference (shift + zoom)</div>
                <div><span class="k">S</span> save &middot; <span class="k">C</span> copy image</div>
                <hr>
                <div><span class="k">P</span> paint: restore / mask</div>
                <div><span class="k">B / E</span> brush / erase &middot; <span class="k">X</span> restore &harr; mask</div>
                <div><span class="k">K / J</span> clone / heal &middot; <span class="k">Alt+click</span> clone source</div>
                <div><span class="k">[ ]</span> size &middot; <span class="k">Alt+right drag</span> size / hardness</div>
                <div><span class="k">Ctrl+Z</span> undo stroke &middot; <span class="k">Middle drag</span> pan</div>
                <div><span class="k">L</span> to Load Image &middot; <span class="k">Shift+L</span> load &amp; run</div>
                <hr>
                <div><span class="k">&larr; / &rarr;</span> previous / next in batch</div>
                <div><span class="k">Shift+arrows</span> pan &middot; <span class="k">pinch</span> zoom</div>
                <div><span class="k">0 / F</span> fit &middot; <span class="k">1</span> 1:1 &middot; <span class="k">Esc</span> close</div>
            </div>
        </div>
        <button class="nkd-pv-btn-close nkd-pv-vbtn" title="Close">${ICON.close}<span class="nkd-pv-lbl">Close</span></button>
        <div class="nkd-pv-info"><span class="nkd-pv-dims"></span><button class="nkd-pv-zoom" title="Zoom - click for 100%"></button><span class="nkd-pv-px"></span><span class="nkd-pv-pin"></span></div>
        <div class="nkd-pv-paint-row">
            <span class="nkd-pv-seg">
                <button class="nkd-pv-btn-lrestore nkd-pv-vbtn" title="Paint where the reference / previous render comes back (X swaps)">${ICON.swap}<span class="nkd-pv-lbl">Restore</span></button>
                <button class="nkd-pv-btn-lmask nkd-pv-vbtn" title="Paint what to regenerate - sent as the Load Image's mask (X swaps)">${ICON.mask}<span class="nkd-pv-lbl">Mask</span></button>
                <button class="nkd-pv-btn-lclone nkd-pv-vbtn" title="Copy pixels from another part of the picture (K): Alt+click the source, then paint. The offset holds until the next Alt+click. Baked into the picture sent">${ICON.stamp}<span class="nkd-pv-lbl">Clone</span></button>
            </span>
            <button class="nkd-pv-btn-heal nkd-pv-vbtn" title="Heal (J): on release the clone keeps its texture and takes the light and colour around it" style="display:none"><span class="nkd-pv-lbl">Heal</span></button>
            <span class="nkd-pv-seg">
                <button class="nkd-pv-btn-tbrush nkd-pv-vbtn" title="Brush (B)">${ICON.brush}</button>
                <button class="nkd-pv-btn-terase nkd-pv-vbtn" title="Eraser (E)">${ICON.eraser}</button>
            </span>
            <span class="nkd-pv-sep"></span>
            <span class="nkd-pv-scrub nkd-pv-sc-size" title="Brush size in image pixels - drag, Shift for fine ([ ])">S<i>ize</i> <b></b></span>
            <span class="nkd-pv-scrub nkd-pv-sc-hard" title="Hardness - drag, Shift for fine (Alt + right drag on the picture)">H<i>ard</i> <b></b></span>
            <span class="nkd-pv-sep"></span>
            <button class="nkd-pv-btn-pundo nkd-pv-vbtn" title="Undo stroke (Ctrl+Z)">${ICON.undo}</button>
            <button class="nkd-pv-btn-pclear nkd-pv-vbtn" title="Clear the active layer">${ICON.trash}</button>
            <span class="nkd-pv-send">
                <button class="nkd-pv-btn-loop nkd-pv-vbtn" title="Send picture + mask to the target Load Image (L)" style="display:${onSendToLoad ? '' : 'none'}">${ICON.load}<span class="nkd-pv-lbl">To Load</span></button>
                <button class="nkd-pv-btn-looprun nkd-pv-vbtn" title="Send to the Load Image and run this preview's branch (Shift+L)" style="display:${onSendToLoad && onQueue ? '' : 'none'}">${ICON.run}<span class="nkd-pv-lbl">Load &amp; Run</span></button>
            </span>
        </div>
        <div class="nkd-pv-dock">
            <div class="nkd-pv-island nkd-pv-island-cmp">
                <button class="nkd-pv-btn-paint nkd-pv-vbtn" title="Paint the previous render back in, or a mask to regenerate (P)">${ICON.brush}<span class="nkd-pv-lbl">Paint</span></button>
                <button class="nkd-pv-btn-hold nkd-pv-vbtn" title="Hold to show reference image (Space)" style="display:${refUrl ? '' : 'none'}">${ICON.hold}<span class="nkd-pv-lbl">Hold for Ref</span></button>
                <button class="nkd-pv-btn-cmp nkd-pv-vbtn" title="Compare mode (V): Flash / Wipe / Diff / Over / Side by side" style="display:none">${ICON.cmp}<span class="nkd-pv-lbl">Flash</span></button>
                <span class="nkd-pv-over-ctl"><select class="nkd-pv-over-sel" title="How the reference is laid over the render">${["normal", "screen", "multiply", "overlay", "soft-light", "difference", "lighten", "darken"].map(b => `<option>${b}</option>`).join("")}</select><input type="range" class="nkd-pv-over-op" min="0" max="100" title="Reference opacity"></span>
                <button class="nkd-pv-btn-align nkd-pv-vbtn" title="Align the reference onto this render: shift + zoom (A)" style="display:none">${ICON.align}<span class="nkd-pv-lbl">Align</span></button>
                <span class="nkd-pv-mask-ctl" style="display:${maskUrl ? '' : 'none'}">
                    <button class="nkd-pv-btn-mask nkd-pv-vbtn" title="Toggle the reference mask overlay — hold M to peek">${ICON.mask}<span class="nkd-pv-lbl">Mask</span></button>
                    <input type="color" class="nkd-pv-mask-color" title="Overlay colour">
                    <input type="range" class="nkd-pv-mask-op" min="5" max="100" title="Overlay opacity">
                </span>
            </div>
            <div class="nkd-pv-island nkd-pv-island-view">
                <button class="nkd-pv-btn-fit nkd-pv-vbtn" title="Fit image to window (0)">${ICON.fit}<span class="nkd-pv-lbl">Fit Image</span></button>
                <button class="nkd-pv-btn-100 nkd-pv-vbtn" title="Actual size (1)">${ICON.pixel}<span class="nkd-pv-lbl">1:1 Pixel</span></button>
                <button class="nkd-pv-btn-adj nkd-pv-vbtn" title="Fit window to image">${ICON.win}<span class="nkd-pv-lbl">Fit Window</span></button>
                <button class="nkd-pv-btn-tags nkd-pv-vbtn" title="Name each side: which image it is and its size">${ICON.tags}<span class="nkd-pv-lbl">Tags</span></button>
                <button class="nkd-pv-btn-full nkd-pv-vbtn" title="Full screen (Esc leaves it)">${ICON.full}<span class="nkd-pv-lbl">Full screen</span></button>
            </div>
            <div class="nkd-pv-island nkd-pv-island-out">
                <button class="nkd-pv-btn-run nkd-pv-vbtn" title="Queue this node (Shift+Q)" style="display:${onQueue ? '' : 'none'}">${ICON.run}<span class="nkd-pv-lbl">Run</span></button>
                <button class="nkd-pv-btn-copy nkd-pv-vbtn" title="Copy image to clipboard (C)">${ICON.copy}<span class="nkd-pv-lbl">Copy</span></button>
                <button class="nkd-pv-btn-save nkd-pv-vbtn" title="Save into the active project's folder (S)">${ICON.folder}<span class="nkd-pv-lbl">Save</span></button>
                <span class="nkd-pv-more"><button class="nkd-pv-btn-more nkd-pv-vbtn" title="More">${ICON.more}</button><div class="nkd-pv-more-menu"><button class="nkd-pv-btn-share nkd-pv-vbtn" title="Save a copy without the workflow inside (_share), to post it" style="display:${onShare ? '' : 'none'}">${ICON.save}<span class="nkd-pv-lbl">Share copy</span></button><button class="nkd-pv-btn-dl nkd-pv-vbtn" title="Download a copy through the browser">${ICON.save}<span class="nkd-pv-lbl">Download</span></button><button class="nkd-pv-btn-load nkd-pv-vbtn" title="Send image to the target Load Image node" style="display:${onSendToLoad ? '' : 'none'}">${ICON.load}<span class="nkd-pv-lbl">To Load</span></button></div></span>
            </div>
        </div>`;

    const wrap    = root.querySelector(".nkd-pv-vwrap");
    const img     = root.querySelector(".nkd-pv-vimg");
    const refImg  = root.querySelector(".nkd-pv-refimg");
    // Tags: name and size on each side of the compare. Declared up here because the compare
    // code below already calls setRefLabel() while it sets itself up.
    let tagsOn = localStorage.getItem("nkd_pv_tags") === "1";
    const btnTags = root.querySelector(".nkd-pv-btn-tags");
    const empty   = root.querySelector(".nkd-pv-empty");
    const dims    = root.querySelector(".nkd-pv-dims");
    const btnHold = root.querySelector(".nkd-pv-btn-hold");
    const maskOv  = root.querySelector(".nkd-pv-mask-ov");
    const paintCv = root.querySelector(".nkd-pv-paint");
    const zoomBtn = root.querySelector(".nkd-pv-zoom");
    const pxEl    = root.querySelector(".nkd-pv-px");
    let pxLast = 0;
    // Cached 2D copies for the pixel readout, one per picture (render, reference, mask),
    // rebuilt when that picture's src changes.
    const pxCache = new Map();
    let maskImg = null;
    const pxCtxOf = (im) => {
        if (!im?.naturalWidth) return null;
        const c = pxCache.get(im);
        if (c && c.src === im.src) return c;
        const cv = root.ownerDocument.createElement("canvas");
        cv.width = im.naturalWidth; cv.height = im.naturalHeight;
        const ctx = cv.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(im, 0, 0);
        const fresh = { src: im.src, ctx, w: cv.width, h: cv.height };
        pxCache.set(im, fresh);
        return fresh;
    };
    /** Mean RGBA (0..1) of a box in `im`, the box given in RENDER pixels: the reference and the
     *  mask are shown stretched over the render, so they are read at the same proportion. */
    const sampleBox = (im, x0, y0, x1, y1, nw, nh) => {
        const c = pxCtxOf(im);
        if (!c) return null;
        const sx = c.w / nw, sy = c.h / nh;
        const ax = Math.max(0, Math.floor(x0 * sx)), ay = Math.max(0, Math.floor(y0 * sy));
        const bw = Math.max(1, Math.min(c.w - ax, Math.ceil((x1 - x0 + 1) * sx)));
        const bh = Math.max(1, Math.min(c.h - ay, Math.ceil((y1 - y0 + 1) * sy)));
        const d = c.ctx.getImageData(ax, ay, bw, bh).data, n = d.length / 4, m = [0, 0, 0, 0];
        for (let i = 0; i < d.length; i += 4) for (let k = 0; k < 4; k++) m[k] += d[i + k];
        return m.map(v => v / n / 255);
    };
    const fmtPx = (side, v) => `${side}  ${v.slice(0, 3).map(x => x.toFixed(3)).join(" ")}` +
        `  L ${((0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]) * 100).toFixed(1)}%`;

    let scale = 1, tx = 0, ty = 0, fitScale = 1;
    let panning = false, sx = 0, sy = 0, stx = 0, sty = 0;
    // userView: the user has zoomed/panned, so a new image (live frame, re-render) keeps the
    // framing instead of snapping back to fit. lastNW: natural width the view was set for.
    let userView = false, lastNW = 0;

    function apply() {
        const rendering = scale > 1.0 ? "pixelated" : "auto";
        img.style.transform = `translate(${tx}px,${ty}px) scale(${scale})`;
        img.style.imageRendering = rendering;
        if (curRef) applyRefTransform(rendering);
        if (curMask) applyMaskTransform();
        // The paint layers are stretched over the image box, whatever their own resolution.
        if (img.naturalWidth) {
            paintCv.style.width  = img.naturalWidth + "px";
            paintCv.style.height = img.naturalHeight + "px";
            paintCv.style.transform = img.style.transform;
            paintCv.style.imageRendering = rendering;
        }
        zoomBtn.textContent = Math.round(scale * 100) + "%";
    }

    // Overlay the mask 1:1 over the current image's box (it's expected to match
    // the image resolution; mask-size:100% stretches to fit if it doesn't).
    function applyMaskTransform() {
        const nw = img.naturalWidth, nh = img.naturalHeight;
        if (!nw || !nh) return;
        maskOv.style.width  = nw + "px";
        maskOv.style.height = nh + "px";
        maskOv.style.transform = img.style.transform;
    }

    // Align: shift + zoom that lays the reference over the render (edit models move the
    // picture a few px). `alignKey` is the image pair it was measured on.
    let align = null, alignKey = "";
    /** Where the reference sits over the image, in image px: contained, centred, then
     *  aligned. Shared by the on-screen layer and the Restore bake, so what is sent is what
     *  was seen. */
    function refBox(aligned = true) {
        const cw = img.naturalWidth, ch = img.naturalHeight;
        const rw = refImg.naturalWidth, rh = refImg.naturalHeight;
        if (!cw || !ch || !rw || !rh) return null;
        const cAR = cw / ch, rAR = rw / rh;
        let b;
        if (Math.abs(cAR - rAR) < 1e-3) b = { x: 0, y: 0, w: cw, h: ch };
        else if (rAR > cAR) b = { x: 0, y: (ch - cw / rAR) / 2, w: cw, h: cw / rAR };
        else b = { x: (cw - ch * rAR) / 2, y: 0, w: ch * rAR, h: ch };
        return aligned && align ? alignBox(b, align, cw, ch) : b;
    }

    function applyRefTransform(rendering) {
        const b = refBox();
        if (!b) {
            refImg.style.transform = img.style.transform;
            refImg.style.imageRendering = rendering;
            return;
        }
        refImg.style.width  = b.w + "px";
        refImg.style.height = b.h + "px";
        // Side by side: the same view of the reference, one half-width to the right.
        const half = root.classList.contains("cmp-sheet") && !root.classList.contains("holding-ref") ? wrap.clientWidth / 2 : 0;
        refImg.style.transform = `translate(${tx + half + b.x * scale}px,${ty + b.y * scale}px) scale(${scale})`;
        refImg.style.imageRendering = rendering;
    }

    // 1:1 HOLDS through the resizes it triggers: a window resizes a frame or more later, and
    // every refit in between (the resize hook, the observer) re-centres at 100 % instead of
    // fitting. Any pan / zoom / Fit releases it.
    let hold11 = false;
    function oneToOne() {
        const nw = img.naturalWidth, nh = img.naturalHeight;
        if (!nw || !nh) return;
        hold11 = true; userView = true; scale = 1.0;
        fitScale = Math.min(wrap.clientWidth / nw, wrap.clientHeight / nh);
        tx = (wrap.clientWidth - nw) / 2; ty = (wrap.clientHeight - nh) / 2; apply();
    }
    function fit() {
        // Side by side fits each picture in its own half.
        const ww = wrap.clientWidth / (root.classList.contains("cmp-sheet") ? 2 : 1), wh = wrap.clientHeight;
        const nw = img.naturalWidth, nh = img.naturalHeight;
        if (!nw || !nh) return;
        if (hold11) return oneToOne();
        userView = false; lastNW = nw;
        fitScale = Math.min(ww / nw, wh / nh);
        scale = fitScale;
        tx = (ww - nw * fitScale) / 2;
        ty = (wh - nh * fitScale) / 2;
        apply();
        dims.textContent = `${nw} × ${nh} px`;
    }

    root._nkdFit = fit;
    root._nkdSetMeta = (meta) => { imgMeta = meta; setSaved(null); };
    // Batch navigator: thumbnails + counter, driven by the host (which owns the items).
    const strip = root.querySelector(".nkd-pv-strip"), counter = root.querySelector(".nkd-pv-count");
    let batch = { n: 0, i: 0, go: null };
    root._nkdSetBatch = (urls, index, go) => {
        batch = { n: urls.length, i: index, go };
        const multi = urls.length > 1;
        strip.classList.toggle("on", multi); counter.classList.toggle("on", multi);
        counter.textContent = `${index + 1} / ${urls.length}`;
        if (!multi) { strip.textContent = ""; return; }
        if (strip.children.length !== urls.length) {
            strip.textContent = "";
            urls.forEach((u, k) => {
                const t = document.createElement("img");
                t.src = u; t.draggable = false;
                t.addEventListener("click", () => batch.go?.(k));
                strip.appendChild(t);
            });
        }
        [...strip.children].forEach((t, k) => t.classList.toggle("cur", k === index));
    };
    const stepBatch = (d) => { if (batch.n > 1) batch.go?.((batch.i + d + batch.n) % batch.n); };
    // state: "live" | "cancelled" | null. Sampling frames are low-res; without this a cancelled
    // run leaves a blurry frame that reads as the final image.
    const liveBadge = root.querySelector(".nkd-pv-live-badge");
    root._nkdLive = (state, text) => {
        liveBadge.classList.toggle("on", !!state);
        liveBadge.classList.toggle("cancelled", state === "cancelled");
        liveBadge.textContent = text || (state === "cancelled" ? "CANCELLED" : "LIVE");
    };

    img.addEventListener("load", () => {
        const nw = img.naturalWidth, nh = img.naturalHeight;
        if (userView && lastNW && nw && nh) {
            // Same on-screen size whatever the new resolution (TAESD frames are small).
            scale *= lastNW / nw; lastNW = nw;
            fitScale = Math.min(wrap.clientWidth / nw, wrap.clientHeight / nh);
            dims.textContent = `${nw} × ${nh} px`;
            apply();
        } else fit();
        fitLayers();
        if (fitWindowOnLoad) { fitWindowOnLoad = false; fitWindow(); }
        img.style.opacity = "1";
        empty.classList.add("hidden");
    });

    // ── Reference compare (Hold) — always wired, gated on curRef at runtime ──
    refImg.addEventListener("load", () => { apply(); schedulePaint(); });
    let holding = false;
    // Latch: a quick click on the button pins the reference (trackpads / touch cannot hold);
    // click again to release. Holding still works as before.
    let latched = false, pressT = 0;
    const showRef = () => { if (!curRef || holding) return; setRefLabel(); holding = true; root.classList.add("holding-ref"); btnHold.classList.add("active"); if (curRef) apply(); };
    const showCur = (force) => { if (!holding || (latched && force !== true)) return; holding = false; latched = false; root.classList.remove("holding-ref"); btnHold.classList.remove("active"); if (curRef) apply(); };
    btnHold.addEventListener("mousedown", e => {
        e.preventDefault();
        if (latched) { showCur(true); return; }
        pressT = Date.now(); showRef();
    });
    btnHold.addEventListener("mouseup", () => { if (holding && Date.now() - pressT < 250) latched = true; });
    root.addEventListener("mouseup", showCur);
    root.addEventListener("blur", showCur);
    root.addEventListener("mouseleave", () => {
        showCur();
        // Give the keyboard back to ComfyUI the moment the pointer leaves.
        if (root.ownerDocument.activeElement === root) root.blur();
    });
    root.addEventListener("mouseenter", () => {
        const a = root.ownerDocument.activeElement;
        if (a && a !== root.ownerDocument.body && (/^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) || a.isContentEditable)) return;
        root.focus({ preventScroll: true });
    });
    const typing = (e) => /^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName || "");
    // In wipe mode Space sweeps the divider across instead of flashing: over to the
    // reference on press, back to the render on release.
    let wipeHeld = false;
    const releaseSpace = () => { if (wipeHeld) { wipeHeld = false; sweepTo(0); } };
    root.addEventListener("keydown", e => {
        if (e.code !== "Space" || e.repeat || !curRef || typing(e)) return;
        e.preventDefault();
        if (cmpMode === "wipe") { wipeHeld = true; sweepTo(1); } else showRef();
    });
    root.addEventListener("keyup", e => { if (e.code === "Space") { e.preventDefault(); releaseSpace(); showCur(); } });
    root.addEventListener("blur", releaseSpace);

    // ── Compare modes: flash (hold) / wipe (divider) / diff ─────────────────────
    const cmpBtn = root.querySelector(".nkd-pv-btn-cmp"), wipeEl = root.querySelector(".nkd-pv-wipe"),
          refClip = root.querySelector(".nkd-pv-refclip");
    const MODES = ["flash", "wipe", "diff", "over", "sheet"];
    const overSel = root.querySelector(".nkd-pv-over-sel"), overOp = root.querySelector(".nkd-pv-over-op");
    let overBlend = localStorage.getItem("nkd_cmp_over_blend") || "normal";
    let overOpacity = +(localStorage.getItem("nkd_cmp_over_op") ?? 50);
    let cmpMode = localStorage.getItem("nkd_cmp_mode");
    if (!MODES.includes(cmpMode)) cmpMode = "flash";
    let wipeX = 0.5;
    const syncCmp = () => {
        setRefLabel();
        root.classList.toggle("cmp-wipe", !!curRef && cmpMode === "wipe");
        root.classList.toggle("cmp-diff", !!curRef && cmpMode === "diff");
        const wasSheet = root.classList.contains("cmp-sheet");
        root.classList.toggle("cmp-over", !!curRef && cmpMode === "over");
        root.classList.toggle("cmp-sheet", !!curRef && cmpMode === "sheet");
        refClip.style.mixBlendMode = curRef && cmpMode === "over" ? overBlend : "";
        refClip.style.opacity = curRef && cmpMode === "over" ? `${overOpacity / 100}` : "";
        overSel.value = overBlend; overOp.value = `${overOpacity}`;
        // Entering or leaving side by side changes the room each picture has: refit.
        if (wasSheet !== root.classList.contains("cmp-sheet") && img.naturalWidth) fit();
        cmpBtn.style.display = curRef ? "" : "none";
        cmpBtn.querySelector(".nkd-pv-lbl").textContent = cmpMode === "sheet" ? "Side by side" : cmpMode[0].toUpperCase() + cmpMode.slice(1);
        // Clamped so a divider parked at an edge by the Space sweep keeps its whole grip in view.
        wipeEl.style.left = `clamp(14px, ${wipeX * 100}%, calc(100% - 14px))`;
        // Reference layer sits on top and reads left = before, right = after.
        refClip.style.clipPath = curRef && cmpMode === "wipe" ? `inset(0 ${(1 - wipeX) * 100}% 0 0)` : "";
    };
    const cycleCmp = () => {
        cmpMode = MODES[(MODES.indexOf(cmpMode) + 1) % MODES.length];
        try { localStorage.setItem("nkd_cmp_mode", cmpMode); } catch { /* ignore */ }
        syncCmp();
    };
    cmpBtn.addEventListener("click", cycleCmp);
    overSel.addEventListener("change", () => { overBlend = overSel.value; localStorage.setItem("nkd_cmp_over_blend", overBlend); syncCmp(); });
    overOp.addEventListener("input", () => { overOpacity = +overOp.value; localStorage.setItem("nkd_cmp_over_op", `${overOpacity}`); syncCmp(); });
    for (const c of [overSel, overOp]) c.addEventListener("keydown", e => e.stopPropagation());

    // ── Align (A): measure the reference against THIS render, then click again to drop it.
    // A new render keeps the alignment (same model, same drift) until A measures again.
    const alignBtn = root.querySelector(".nkd-pv-btn-align"), alignLbl = alignBtn.querySelector(".nkd-pv-lbl");
    let aligning = false;
    function syncAlign() {
        alignBtn.style.display = curRef ? "" : "none";
        alignBtn.classList.toggle("active", !!align);
        alignLbl.textContent = aligning ? "Aligning…" : align ? "Aligned" : "Align";
        alignBtn.title = align
            ? `Aligned: x ${Math.round(align.dx * img.naturalWidth)} px, y ${Math.round(align.dy * img.naturalHeight)} px, zoom ${(align.s * 100).toFixed(1)}% - A again to turn off, or to re-measure a new render`
            : "Align the reference onto this render: shift + zoom (A)";
    }
    /** Both pictures as luminance at one pyramid level, in the render's frame. */
    function lumLevel(long, base) {
        const nw = img.naturalWidth, nh = img.naturalHeight, k = long / Math.max(nw, nh);
        const w = Math.max(8, Math.round(nw * k)), h = Math.max(8, Math.round(nh * k));
        const c = root.ownerDocument.createElement("canvas"); c.width = w; c.height = h;
        const x = c.getContext("2d", { willReadFrequently: true });
        x.imageSmoothingQuality = "high";
        const read = () => {
            const d = x.getImageData(0, 0, w, h).data, o = new Float32Array(w * h);
            for (let i = 0, j = 0; i < o.length; i++, j += 4) o[i] = 0.2126 * d[j] + 0.7152 * d[j + 1] + 0.0722 * d[j + 2];
            return o;
        };
        x.drawImage(img, 0, 0, w, h);
        const a = read();
        const box = { x: base.x * w / nw, y: base.y * h / nh, w: base.w * w / nw, h: base.h * h / nh };
        x.clearRect(0, 0, w, h);
        x.drawImage(refImg, box.x, box.y, box.w, box.h);
        return { a, b: read(), w, h, box };
    }
    function toggleAlign() {
        if (!curRef || aligning || !img.naturalWidth || !refImg.naturalWidth) return;
        const key = img.src + "|" + refImg.src;
        if (align && key === alignKey) { align = null; syncAlign(); apply(); schedulePaint(); return; }
        // Half a second of search: show it first, or the click looks dead.
        aligning = true; syncAlign();
        (root.ownerDocument.defaultView || window).setTimeout(() => {
            try {
                const base = refBox(false);
                align = findAlign(lumLevel(256, base), lumLevel(1024, base));
                alignKey = key;
            } catch (e) { console.warn("[NKD Popup Preview] align failed", e); }
            aligning = false; syncAlign(); apply(); schedulePaint();
        }, 30);
    }
    alignBtn.addEventListener("click", toggleAlign);
    // The viewer can live in a PiP or OS window, so tick on the window that owns it now.
    let sweepRaf = 0;
    const sweepTo = (to) => {
        const win = root.ownerDocument.defaultView;
        win.cancelAnimationFrame(sweepRaf);
        const from = wipeX, t0 = win.performance.now(), dur = 400 * Math.abs(to - from);
        const step = (now) => {
            const k = dur ? Math.min(1, (now - t0) / dur) : 1;
            wipeX = from + (to - from) * (1 - (1 - k) ** 3);
            syncCmp();
            if (k < 1) sweepRaf = win.requestAnimationFrame(step);
        };
        sweepRaf = win.requestAnimationFrame(step);
    };
    let wipeDrag = false;
    wipeEl.addEventListener("pointerdown", e => {
        e.preventDefault(); e.stopPropagation(); wipeEl.setPointerCapture(e.pointerId); wipeDrag = true;
        root.ownerDocument.defaultView.cancelAnimationFrame(sweepRaf);
    });
    wipeEl.addEventListener("pointermove", e => {
        if (!wipeDrag) return;
        const r = root.getBoundingClientRect();
        wipeX = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
        syncCmp();
    });
    const endWipe = () => { wipeDrag = false; };
    wipeEl.addEventListener("pointerup", endWipe); wipeEl.addEventListener("pointercancel", endWipe);

    // ── Mask overlay (toggle button + M peek) — always wired, gated on curMask ──
    const btnMask = root.querySelector(".nkd-pv-btn-mask");
    const colorIn = root.querySelector(".nkd-pv-mask-color");
    const opIn    = root.querySelector(".nkd-pv-mask-op");
    colorIn.value = localStorage.getItem("nkd_mask_color") || "#ff2f38";
    opIn.value    = localStorage.getItem("nkd_mask_op")    || "50";
    const styleMask = () => { maskOv.style.backgroundColor = colorIn.value; maskOv.style.opacity = String(opIn.value / 100); };
    styleMask();
    colorIn.addEventListener("input", () => { styleMask(); localStorage.setItem("nkd_mask_color", colorIn.value); });
    opIn.addEventListener("input",    () => { styleMask(); localStorage.setItem("nkd_mask_op",    opIn.value); });

    let maskOn = false;
    const setToggle = (on) => { maskOn = on && !!curMask; root.classList.toggle("mask-on", maskOn); btnMask.classList.toggle("active", maskOn); if (maskOn) applyMaskTransform(); };
    btnMask.addEventListener("click", () => setToggle(!maskOn));
    let peeking = false;
    const peekOn  = () => { if (peeking || !curMask) return; peeking = true; applyMaskTransform(); root.classList.add("holding-mask"); };
    const peekOff = () => { if (!peeking) return; peeking = false; root.classList.remove("holding-mask"); };
    root.addEventListener("blur", peekOff);
    root.addEventListener("keydown", e => {
        if ((e.key !== "m" && e.key !== "M") || e.repeat || !curMask || typing(e)) return;
        e.preventDefault(); peekOn();
    });
    root.addEventListener("keyup", e => { if (e.key === "m" || e.key === "M") { e.preventDefault(); peekOff(); } });

    // Update reference/mask availability live (called on every workflow run).
    const refBadge = root.querySelector(".nkd-pv-ref-badge"), curBadge = root.querySelector(".nkd-pv-cur-badge");
    const holdLbl  = btnHold.querySelector(".nkd-pv-lbl");
    function setRefLabel() {
        // Read on every show: renaming a socket must not need a re-run to reach the badge.
        const { ref, cur, refName, curName } = labels();
        const size = (im) => im?.naturalWidth ? ` · ${im.naturalWidth}×${im.naturalHeight}` : "";
        refBadge.textContent = tagsOn ? `B · ${refName || ref || "REF"}${size(refImg)}` : ref || "REF";
        curBadge.textContent = tagsOn ? `A · ${curName || cur || "IMAGE"}${size(img)}` : cur || "IMAGE";
        holdLbl.textContent  = ref === "PREV" ? "Hold for Prev" : "Hold for Ref";
        root.classList.toggle("tags-on", tagsOn);
        btnTags.classList.toggle("active", tagsOn);
    }
    // Full screen, like the Video Viewer: the whole viewer, tool bar included. The picture is
    // refitted once the size has changed (and again on the way out).
    const btnFull = root.querySelector(".nkd-pv-btn-full");
    btnFull.addEventListener("click", async () => {
        const doc = root.ownerDocument;
        try {
            if (doc.fullscreenElement === root) await doc.exitFullscreen();
            else await root.requestFullscreen();
        } catch { /* a Picture-in-Picture window cannot go full screen */ }
    });
    root.ownerDocument.addEventListener("fullscreenchange", () => {
        btnFull.classList.toggle("active", root.ownerDocument.fullscreenElement === root);
        requestAnimationFrame(() => root._nkdFit?.());
    });
    btnTags.addEventListener("click", () => {
        tagsOn = !tagsOn;
        localStorage.setItem("nkd_pv_tags", tagsOn ? "1" : "0");
        setRefLabel();
    });
    // The size in the tag is the picture's own: refresh it once each one has loaded.
    img.addEventListener("load", setRefLabel);
    refImg.addEventListener("load", setRefLabel);
    root._nkdSetRefs = (rUrl, mUrl) => {
        curRef  = rUrl  || null;
        curMask = mUrl  || null;
        btnHold.style.display = curRef ? "" : "none";
        // A different reference has its own drift: the old alignment would be a guess.
        if (curRef) { if (refImg.src !== curRef) { refImg.src = curRef; align = null; } }
        else {
            align = null; holding = false; latched = false; root.classList.remove("holding-ref"); btnHold.classList.remove("active"); }
        root.querySelector(".nkd-pv-mask-ctl").style.display = curMask ? "" : "none";
        if (curMask) { maskOv.style.webkitMaskImage = `url("${curMask}")`; maskOv.style.maskImage = `url("${curMask}")`; }
        else { maskOn = peeking = false; root.classList.remove("holding-mask", "mask-on"); btnMask.classList.remove("active"); }
        syncCmp(); syncAlign();
        apply();
        schedulePaint();   // Restore draws the reference, and needs one to exist
    };
    if (curRef) refImg.src = curRef;
    syncCmp(); syncAlign();
    if (curMask) { maskOv.style.webkitMaskImage = `url("${curMask}")`; maskOv.style.maskImage = `url("${curMask}")`; }

    // ── Paint: the inpainting loop, with the NKD Paint brush (brush.ts) ─────────────────────
    // Two layers stretched over the image: MASK (what to regenerate; sent as the Load Image's
    // alpha, which core LoadImage turns into its MASK output) and RESTORE (where the reference /
    // previous render comes back; baked into the picture sent). The layers keep image-relative
    // geometry, so a small live preview frame does not wipe them - only a change of shape does.
    const PAINT_MAX_SIDE = 2048;   // same cap as NKD Paint; the mask is scaled up on send
    const num = (k, d) => { const v = parseFloat(localStorage.getItem(k)); return Number.isFinite(v) ? v : d; };
    const P = { size: num("nkd_pv_brush_size", 60), hardness: num("nkd_pv_brush_hard", 0.6),
                // Restore leads: masks are easy to paint anywhere in the workflow, bringing
                // the previous render back is what only this viewer can do. `want` is the
                // choice; `layer` is what is usable (no reference yet = Mask).
                tool: "brush", want: "restore", layer: "mask", heal: false };
    // Clone: Alt+click sets the source (image px); the first stroke after it fixes the offset.
    let cloneSrc = null, cloneOff = null, cloneNow = null, snapCv = null, cloneW = 0;
    const brushParams = () => ({ size: P.size, opacity: 1, hardness: P.hardness, color: "#ffffff", clone: cloneNow,
                                 tool: P.tool === "eraser" || P.layer !== "clone" ? P.tool : P.heal ? "heal" : "clone" });
    // Mask and Restore are white masks; Clone holds pixels, at the picture's own size since
    // they are baked into the picture sent (sized on first use, see fitClone).
    const layers = { mask: new BrushLayer(1, 1, brushParams, () => schedulePaint()),
                     restore: new BrushLayer(1, 1, brushParams, () => schedulePaint()),
                     clone: new BrushLayer(1, 1, brushParams, () => schedulePaint()) };
    const active = () => layers[P.layer];
    // One undo order across both layers: Ctrl+Z takes back the last stroke, wherever it went.
    const undoOrder = [], redoOrder = [];
    let paintOn = false, paintAR = 0, adjust = null, tintCv = null, praf = 0;
    const pctx = paintCv.getContext("2d");
    const ring = root.querySelector(".nkd-pv-brush"), srcRing = root.querySelector(".nkd-pv-src");
    const btnPaint = root.querySelector(".nkd-pv-btn-paint");
    const scSize = root.querySelector(".nkd-pv-sc-size b"), scHard = root.querySelector(".nkd-pv-sc-hard b");
    const pb = (c) => root.querySelector(c);

    function fitLayers() {
        const nw = img.naturalWidth, nh = img.naturalHeight;
        if (!nw || !nh) return;
        const k = Math.min(1, PAINT_MAX_SIDE / Math.max(nw, nh));
        const w = Math.max(1, Math.round(nw * k)), h = Math.max(1, Math.round(nh * k));
        const sameShape = paintAR && Math.abs(nw / nh - paintAR) < 0.01;
        for (const L of [layers.mask, layers.restore]) {
            if (!sameShape) L.resize(w, h, false);
            else if (w > L.width) L.resize(w, h, true);   // a small live frame came first
        }
        // Clone pixels were copied from the picture that was here: a new one starts clean.
        layers.clone.resize(1, 1, false);
        for (const a of [undoOrder, redoOrder]) for (let i = a.length; i--;) if (a[i] === "clone") a.splice(i, 1);
        if (!sameShape) { undoOrder.length = 0; redoOrder.length = 0; cloneSrc = cloneOff = null; }
        // Same shape, other size (a live frame, then the render): the source point follows.
        else if (cloneW && cloneW !== nw) {
            const k = nw / cloneW;
            if (cloneSrc) cloneSrc = [cloneSrc[0] * k, cloneSrc[1] * k];
            if (cloneOff) cloneOff = [cloneOff[0] * k, cloneOff[1] * k];
        }
        cloneW = nw;
        paintAR = nw / nh;
        paintCv.width = layers.mask.width; paintCv.height = layers.mask.height;
        apply(); drawPaint(); syncPaint();
    }

    function schedulePaint() {
        if (praf) return;
        const w = root.ownerDocument.defaultView || window;   // a hidden main tab throttles its own rAF
        praf = w.requestAnimationFrame(() => { praf = 0; drawPaint(); syncPaint(); });
    }

    function drawPaint() {
        const W = paintCv.width, H = paintCv.height;
        pctx.globalCompositeOperation = "source-over"; pctx.globalAlpha = 1;
        pctx.clearRect(0, 0, W, H);
        const rv = layers.restore, mk = layers.mask, b = curRef ? refBox() : null;
        if ((rv.hasStrokes || rv.stroking) && b) {
            const k = W / img.naturalWidth;
            pctx.drawImage(refImg, b.x * k, b.y * k, b.w * k, b.h * k);
            pctx.globalCompositeOperation = "destination-in";
            pctx.drawImage(rv.current(), 0, 0);
            pctx.globalCompositeOperation = "source-over";
        }
        const cl = layers.clone;
        if (cl.hasStrokes || cl.stroking) pctx.drawImage(cl.current(), 0, 0, W, H);
        if (mk.hasStrokes || mk.stroking) {
            if (!tintCv || tintCv.width !== W || tintCv.height !== H) {
                tintCv = root.ownerDocument.createElement("canvas"); tintCv.width = W; tintCv.height = H;
            }
            const t = tintCv.getContext("2d");
            t.globalCompositeOperation = "source-over"; t.clearRect(0, 0, W, H);
            t.drawImage(mk.current(), 0, 0);
            t.globalCompositeOperation = "source-in";
            t.fillStyle = colorIn.value; t.fillRect(0, 0, W, H);   // the mask overlay's colour
            pctx.globalAlpha = 0.5; pctx.drawImage(tintCv, 0, 0); pctx.globalAlpha = 1;
        }
    }

    function syncPaint() {
        root.classList.toggle("painting", paintOn);
        btnPaint.classList.toggle("active", paintOn);
        // Never switch under a stroke in progress: its end must land on the layer it began on.
        if (!layers[P.layer].stroking) P.layer = P.want === "restore" && !curRef ? "mask" : P.want;   // nothing to restore yet
        pb(".nkd-pv-btn-lmask").classList.toggle("on", P.layer === "mask");
        pb(".nkd-pv-btn-lclone").classList.toggle("on", P.layer === "clone");
        pb(".nkd-pv-btn-heal").style.display = P.layer === "clone" ? "" : "none";
        pb(".nkd-pv-btn-heal").classList.toggle("on", P.heal);
        pb(".nkd-pv-btn-lrestore").classList.toggle("on", P.layer === "restore");
        pb(".nkd-pv-btn-lrestore").disabled = !curRef;
        pb(".nkd-pv-btn-tbrush").classList.toggle("on", P.tool === "brush");
        pb(".nkd-pv-btn-terase").classList.toggle("on", P.tool === "eraser");
        pb(".nkd-pv-btn-pundo").disabled = !undoOrder.length;
        pb(".nkd-pv-btn-pclear").disabled = !active().hasStrokes;
        scSize.textContent = String(P.size); scHard.textContent = P.hardness.toFixed(2);
        if (!paintOn || P.layer !== "clone") srcRing.classList.remove("on");
        if (!paintOn) ring.classList.remove("on");
    }

    const savePrefs = () => {
        try { localStorage.setItem("nkd_pv_brush_size", String(P.size)); localStorage.setItem("nkd_pv_brush_hard", String(P.hardness)); } catch { /* ignore */ }
    };
    // On a narrow viewer the strip wraps to two rows: the image starts below its REAL height.
    const paintRow = root.querySelector(".nkd-pv-paint-row");
    const dock = root.querySelector(".nkd-pv-dock");
    // Width a no-wrap flex row needs: its visible children + gaps + padding/border.
    const rowNeed = (el) => {
        const cs = getComputedStyle(el), kids = [...el.children].filter(k => k.offsetWidth);
        const w = kids.reduce((a, k) => { const m = getComputedStyle(k); return a + k.getBoundingClientRect().width + (parseFloat(m.marginLeft) || 0) + (parseFloat(m.marginRight) || 0); }, 0);
        return Math.ceil(w + (parseFloat(cs.columnGap) || 0) * Math.max(0, kids.length - 1)
            + parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight) + parseFloat(cs.borderLeftWidth) + parseFloat(cs.borderRightWidth));
    };
    const barsNeed = () => Math.max(rowNeed(dock), paintOn ? rowNeed(paintRow) : 0);
    function syncStrip() {
        dock.style.zoom = paintRow.style.zoom = "";   // measure at real size
        // Minimum = everything as icons on ONE line. Labels only while they fit too.
        root.classList.add("compact");
        const minW = barsNeed();
        root.classList.remove("compact");
        if (barsNeed() > root.clientWidth) root.classList.add("compact");
        root._nkdMinW = minW;
        // Too narrow (a PiP / OS window dragged small, or the paint strip just appeared): grow.
        const short = minW - root.clientWidth;
        if (short > 0 && root.clientWidth) {   // 0 = not laid out yet, nothing to grow from
            const win = root.ownerDocument.defaultView;
            if (root._nkdGrow) root._nkdGrow(short);
            else if (win && win !== window) try { win.resizeBy(short, 0); } catch { /* PiP refuses without a gesture */ }
        }
        // Still short (a Document PiP can't be resized from script; a popup grows a frame later):
        // shrink the bars instead of hiding buttons off the edge. The next resize re-measures.
        const z = root.clientWidth && minW > root.clientWidth ? root.clientWidth / minW : 1;
        if (z < 1) dock.style.zoom = paintRow.style.zoom = String(z);
        root.style.setProperty("--pv-strip", paintOn ? paintRow.getBoundingClientRect().height + "px" : "0px");
        root.style.setProperty("--pv-dock", dock.getBoundingClientRect().height + "px");
    }
    const setPaint = (on) => { paintOn = on; syncPaint(); syncStrip(); };
    const undoPaint = () => { const n = undoOrder.pop(); if (n) { layers[n].undo(); redoOrder.push(n); } syncPaint(); };
    const redoPaint = () => { const n = redoOrder.pop(); if (n) { layers[n].redo(); undoOrder.push(n); } syncPaint(); };
    const swapLayer = () => { if (curRef) { P.want = P.want === "mask" ? "restore" : "mask"; syncPaint(); } };

    btnPaint.addEventListener("click", () => setPaint(!paintOn));
    pb(".nkd-pv-btn-lmask").addEventListener("click", () => { P.want = "mask"; syncPaint(); });
    pb(".nkd-pv-btn-lrestore").addEventListener("click", () => { P.want = "restore"; syncPaint(); });
    pb(".nkd-pv-btn-lclone").addEventListener("click", () => { P.want = "clone"; syncPaint(); });
    pb(".nkd-pv-btn-heal").addEventListener("click", () => { P.heal = !P.heal; syncPaint(); });
    pb(".nkd-pv-btn-tbrush").addEventListener("click", () => { P.tool = "brush"; syncPaint(); });
    pb(".nkd-pv-btn-terase").addEventListener("click", () => { P.tool = "eraser"; syncPaint(); });
    pb(".nkd-pv-btn-pundo").addEventListener("click", undoPaint);
    pb(".nkd-pv-btn-pclear").addEventListener("click", () => {
        if (active().clear()) { undoOrder.push(P.layer); redoOrder.length = 0; schedulePaint(); }
    });
    // Drag-to-scrub numbers, the pack's idiom (Shift = fine). A third of a slider's width, and
    // no <input> to steal the keyboard from B/E/[ ] after a drag.
    function scrub(el, get, set, perPx) {
        el.addEventListener("pointerdown", e => {
            if (e.button !== 0) return;
            e.preventDefault(); e.stopPropagation();
            el.setPointerCapture(e.pointerId);
            let x = e.clientX, v = get();
            const move = (ev) => { v += (ev.clientX - x) * perPx * (ev.shiftKey ? 0.1 : 1); x = ev.clientX; set(v); syncPaint(); };
            const up = () => {
                el.removeEventListener("pointermove", move); el.removeEventListener("pointerup", up);
                el.removeEventListener("pointercancel", up); savePrefs();
            };
            el.addEventListener("pointermove", move); el.addEventListener("pointerup", up); el.addEventListener("pointercancel", up);
        });
    }
    scrub(pb(".nkd-pv-sc-size"), () => P.size, v => { P.size = Math.max(1, Math.min(400, Math.round(v))); }, 1);
    scrub(pb(".nkd-pv-sc-hard"), () => P.hardness, v => { P.hardness = Math.max(0, Math.min(1, v)); }, 0.005);

    /** Image px under the pointer -> active layer px. */
    const toLayer = (e) => {
        const rc = wrap.getBoundingClientRect(), k = active().width / img.naturalWidth;
        return [((e.clientX - rc.left) - tx) / scale * k, ((e.clientY - rc.top) - ty) / scale * k];
    };
    const layerRadius = (e) => radiusFor(P.size, e) * active().width / img.naturalWidth;
    function moveRing(e) {
        if (!paintOn || !img.naturalWidth) return;
        const rc = root.getBoundingClientRect(), d = Math.max(3, P.size * scale);
        ring.style.left = (e.clientX - rc.left) + "px"; ring.style.top = (e.clientY - rc.top) + "px";
        ring.style.width = ring.style.height = d + "px";
        ring.style.borderStyle = P.tool === "eraser" ? "dashed" : "solid";
        // Inner ring = where the dab stops being solid, as on NKD Paint's canvas.
        const core = ring.firstElementChild;
        core.style.display = P.hardness < 0.99 ? "" : "none";
        core.style.width = core.style.height = Math.max(1, d * P.hardness) + "px";
        ring.classList.add("on");
        // Clone: what the brush will copy, inside the ring, before the click (Affinity's preview).
        const cl = layers.clone, peek = P.layer === "clone" && P.tool !== "eraser" && !cl.stroking && !liveFrame() && (cloneOff || cloneSrc);
        if (peek) {
            const [px, py] = toLayer(e), sx = cloneOff ? px + Math.round(cloneOff[0]) : cloneSrc[0], sy = cloneOff ? py + Math.round(cloneOff[1]) : cloneSrc[1];
            ring.style.backgroundImage = `url("${img.src}")`;
            ring.style.imageRendering = img.style.imageRendering;   // as the picture around it
            ring.style.backgroundSize = `${img.naturalWidth * scale}px ${img.naturalHeight * scale}px`;
            ring.style.backgroundPosition = `${d / 2 - sx * scale}px ${d / 2 - sy * scale}px`;
        } else ring.style.backgroundImage = "";
        moveSrc(e, d);
    }
    /** The dashed ring where Clone copies from: follows the pointer once the offset is set. */
    function moveSrc(e, d) {
        const on = P.layer === "clone" && (cloneOff || cloneSrc);
        srcRing.classList.toggle("on", !!on);
        if (!on) return;
        const rr = root.getBoundingClientRect(), wr = wrap.getBoundingClientRect();
        const [x, y] = cloneOff
            ? [e.clientX - rr.left + cloneOff[0] * scale, e.clientY - rr.top + cloneOff[1] * scale]
            : [wr.left - rr.left + tx + cloneSrc[0] * scale, wr.top - rr.top + ty + cloneSrc[1] * scale];
        srcRing.style.left = x + "px"; srcRing.style.top = y + "px";
        srcRing.style.width = srcRing.style.height = d + "px";
    }
    // Live TAESD frames are small data: URLs (and relay frames come from /nkd/live-preview/media);
    // cloning from one would bake in a blurry thumbnail.
    const liveFrame = () => img.src.startsWith("data:") || img.src.includes("/nkd/live-preview/media");
    function fitClone() {
        const L = layers.clone, nw = img.naturalWidth, nh = img.naturalHeight;
        if (L.width !== nw || L.height !== nh) L.resize(nw, nh, false);
    }
    /** The picture as it will be sent: the render, Restore's reference, then the Clone layer. */
    function composeView(out) {
        const nw = img.naturalWidth, nh = img.naturalHeight, doc = root.ownerDocument;
        if (!out || out.width !== nw || out.height !== nh) { out = doc.createElement("canvas"); out.width = nw; out.height = nh; }
        const oc = out.getContext("2d");
        oc.clearRect(0, 0, nw, nh);
        oc.drawImage(img, 0, 0);
        const rv = layers.restore, b = curRef ? refBox() : null;
        if (rv.hasStrokes && b) {
            const t = doc.createElement("canvas"); t.width = nw; t.height = nh;
            const tc = t.getContext("2d");
            tc.drawImage(refImg, b.x, b.y, b.w, b.h);
            tc.globalCompositeOperation = "destination-in";
            tc.drawImage(rv.layer, 0, 0, nw, nh);
            oc.drawImage(t, 0, 0);
        }
        if (layers.clone.hasStrokes) oc.drawImage(layers.clone.layer, 0, 0, nw, nh);
        return out;
    }
    function startClone(pt) {
        if (liveFrame() || !cloneSrc) {
            app.extensionManager?.toast?.add?.({ severity: "info", summary: "Clone",
                detail: cloneSrc ? "Wait for the render: live frames are too small to copy from." : "Alt+click where to copy from first.", life: 3000 });
            return false;
        }
        if (!cloneOff) cloneOff = [cloneSrc[0] - pt[0], cloneSrc[1] - pt[1]];
        snapCv = composeView(snapCv);
        cloneNow = { src: snapCv, dx: cloneOff[0], dy: cloneOff[1] };
        return true;
    }
    /** pointerdown in paint mode. True when the brush took the event (else it pans). */
    function paintDown(e) {
        if (!img.naturalWidth) return false;
        if (e.button === 2 && e.altKey) {
            adjust = { x: e.clientX, y: e.clientY, size0: P.size, hard0: P.hardness };
        } else if (e.button === 0 && e.altKey && P.layer === "clone") {
            fitClone(); cloneSrc = toLayer(e); cloneOff = null; moveRing(e);
        } else if (e.button === 0 && !e.altKey) {
            if (P.layer === "restore" && !curRef) return true;
            if (P.layer === "clone") { fitClone(); if (P.tool !== "eraser" && !startClone(toLayer(e))) return true; }
            const [x, y] = toLayer(e);
            active().begin(x, y, layerRadius(e));
            schedulePaint();
        } else return false;
        e.preventDefault();
        wrap.setPointerCapture(e.pointerId);
        return true;
    }
    function paintMove(e) {
        if (adjust) {
            const a = adjustBrush(adjust.size0, adjust.hard0, e.clientX - adjust.x, e.clientY - adjust.y, scale);
            P.size = a.size; P.hardness = a.hardness; syncPaint();
        }
        moveRing(e);   // after the adjust, so the rings show the size and hardness being set
        if (!adjust && active().stroking) {
            const [x, y] = toLayer(e);
            active().to(x, y, layerRadius(e));
            schedulePaint();
        }
    }
    function paintUp() {
        if (adjust) { adjust = null; savePrefs(); }
        const L = active();
        if (L.stroking) { L.end(); undoOrder.push(P.layer); redoOrder.length = 0; }
        cloneNow = null;
    }
    wrap.addEventListener("contextmenu", e => { if (paintOn) e.preventDefault(); });
    wrap.addEventListener("pointerleave", () => { ring.classList.remove("on"); srcRing.classList.remove("on"); });

    const blobOf = (cv) => new Promise((res) => cv.toBlob(res, "image/png"));
    /** What you see, at full resolution: the picture with Restore baked in, and the Mask as a
     *  separate PNG whose alpha is 0 where painted (the convention core LoadImage reads). */
    // A send is seconds on a big picture (encode + upload): say so, and refuse a second one.
    let sending = false;
    const loopBtns = [pb(".nkd-pv-btn-loop"), pb(".nkd-pv-btn-looprun")];
    const loopLbls = loopBtns.map(b => b.querySelector(".nkd-pv-lbl").textContent);
    const setSending = (on) => {
        sending = on;
        loopBtns.forEach((b, i) => { b.disabled = on; b.querySelector(".nkd-pv-lbl").textContent = on ? "Sending…" : loopLbls[i]; });
    };
    async function sendLoop(run) {
        if (!onSendToLoad || !img.naturalWidth || sending) return;
        setSending(true);
        let sent = false;
        try { sent = await buildAndSend(run); } finally { setSending(false); }
        // The paint went with the picture: the Load Image holds it now (and core's mask
        // editor can keep editing it there). The next result starts clean.
        if (sent) {
            for (const L of Object.values(layers)) L.resize(1, 1, false);
            paintAR = 0; undoOrder.length = 0; redoOrder.length = 0;
            fitLayers();
        }
    }
    async function buildAndSend(run) {
        const nw = img.naturalWidth, nh = img.naturalHeight, doc = root.ownerDocument;
        const canvas = () => { const c = doc.createElement("canvas"); c.width = nw; c.height = nh; return c; };
        const rv = layers.restore, mk = layers.mask, b = curRef ? refBox() : null;
        let image;
        if ((rv.hasStrokes && b) || layers.clone.hasStrokes) {
            image = await blobOf(composeView());
        } else {
            // Nothing baked in: the render's own bytes, no re-encode (the slow half of a send).
            image = await fetch(img.src).then(r => r.blob());
        }
        let mask = null;
        if (mk.hasStrokes) {
            const m = canvas(), mc = m.getContext("2d");
            mc.fillStyle = "#000"; mc.fillRect(0, 0, nw, nh);
            mc.globalCompositeOperation = "destination-out";
            mc.drawImage(mk.layer, 0, 0, nw, nh);
            mask = await blobOf(m);
        }
        if (!image) return false;
        return onSendToLoad({ image, mask, run });
    }
    pb(".nkd-pv-btn-loop").addEventListener("click", () => sendLoop(false));
    pb(".nkd-pv-btn-looprun").addEventListener("click", () => sendLoop(true));

    // ComfyUI's graph undo listens on window in CAPTURE (it sees Ctrl+Z before this root) and
    // only stands aside while focus is in an editable element. So while Ctrl is held in paint
    // mode the root IS editable: Ctrl+Z undoes the stroke, not the graph (which also tore this
    // viewer down). beforeinput is cancelled, so nothing can ever be typed into it.
    const editable = (on) => on ? root.setAttribute("contenteditable", "true") : root.removeAttribute("contenteditable");
    root.addEventListener("keydown", e => { if (paintOn && (e.key === "Control" || e.key === "Meta")) editable(true); });
    root.addEventListener("keyup", e => { if (e.key === "Control" || e.key === "Meta") editable(false); });
    root.addEventListener("blur", () => editable(false));
    root.addEventListener("beforeinput", e => e.preventDefault());

    root.addEventListener("keydown", e => {
        if (typing(e)) return;
        const k = e.key, mod = e.ctrlKey || e.metaKey;
        if (!mod && !e.altKey && (k === "p" || k === "P")) { e.preventDefault(); setPaint(!paintOn); return; }
        if (!mod && !e.altKey && (k === "l" || k === "L")) { e.preventDefault(); sendLoop(e.shiftKey); return; }
        if (!paintOn) return;
        if (mod && (k === "z" || k === "Z")) { e.shiftKey ? redoPaint() : undoPaint(); }
        else if (mod && (k === "y" || k === "Y")) redoPaint();
        else if (mod || e.altKey) return;
        else if (k === "b" || k === "B") P.tool = "brush";
        else if (k === "e" || k === "E") P.tool = "eraser";
        else if (k === "x" || k === "X") swapLayer();
        else if (k === "k" || k === "K") { P.want = "clone"; P.heal = false; }
        else if (k === "j" || k === "J") { P.want = "clone"; P.heal = true; }
        else if (k === "[") { P.size = stepSize(P.size, -1); savePrefs(); }
        else if (k === "]") { P.size = stepSize(P.size, 1); savePrefs(); }
        else return;
        e.preventDefault(); e.stopPropagation();
        syncPaint();
    });
    syncPaint();

    // Fit Window button — resizes the panel (floating mode) or the OS window (popup mode)
    function fitWindow() {
        const nw = img.naturalWidth, nh = img.naturalHeight;
        if (!nw || !nh) return;
        hold11 = false;
        const maxW = Math.round(screen.availWidth  * 0.9);
        const maxH = Math.round(screen.availHeight * 0.9);
        // Window = the image at the current zoom, scaled down AS A WHOLE if the screen caps it:
        // capping each side on its own changes the aspect and leaves bands at the sides.
        const chrome = root.clientHeight - wrap.clientHeight;   // paint strip + dock
        const s = Math.min(scale, maxW / nw, (maxH - chrome) / nh);
        const w = Math.max(320, root._nkdMinW || 0, Math.round(nw * s));
        const h = Math.max(240, Math.round(nh * s) + chrome);
        if (typeof root._nkdResizeTo === "function") {
            root._nkdResizeTo(w, h, { center: false });
        } else {
            const dx = window.outerWidth  - window.innerWidth  || 16;
            const dy = window.outerHeight - window.innerHeight || 39;
            const left = Math.round((screen.availWidth  - w - dx) / 2) + (screen.availLeft ?? 0);
            const top  = Math.round((screen.availHeight - h - dy) / 2) + (screen.availTop  ?? 0);
            window.resizeTo(w + dx, h + dy);
            window.moveTo(left, top);
        }
    }
    root.querySelector(".nkd-pv-btn-adj").addEventListener("click", fitWindow);

    if (onQueue) root.querySelector(".nkd-pv-btn-run").addEventListener("click", () => onQueue());

    root.querySelector(".nkd-pv-btn-copy").addEventListener("click", () => copyImageToClipboard(img.src, root.ownerDocument.defaultView || window));
    if (onSendToLoad) root.querySelector(".nkd-pv-btn-load").addEventListener("click", () => sendLoop(false));

    root.querySelector(".nkd-pv-btn-fit").addEventListener("click", () => { hold11 = false; fit(); });
    root.querySelector(".nkd-pv-btn-100").addEventListener("click", () => {
        // 1:1 = actual pixels. The window takes the image size (capped by the screen) and
        // the image is shown at 100 %, centred: a capped big image fills the window instead
        // of being FIT inside a window of another aspect (the old side bands).
        const nw = img.naturalWidth, nh = img.naturalHeight;
        if (typeof root._nkdResizeTo === "function" && nw && nh) {
            const scr = (root.ownerDocument.defaultView || window).screen;
            const inPage = root.ownerDocument === document;   // floating panel: capped by the page
            const maxW = Math.round((inPage ? window.innerWidth  : scr.availWidth)  * 0.9);
            const maxH = Math.round((inPage ? window.innerHeight : scr.availHeight) * 0.9);
            const w = Math.max(root._nkdMinW || 0, Math.min(nw, maxW));
            const h = Math.min(nh + root.clientHeight - wrap.clientHeight, maxH);
            hold11 = true;   // the resize hook's refit lands on 1:1, now and when the window settles
            root._nkdResizeTo(w, h, { center: true });
        }
        oneToOne();
    });

    // Download — a browser download of the file that already exists. Uses api.apiURL,
    // which resolves correctly in every context (Desktop returns a relative /api/... path).
    const download = () => {
        if (!imgMeta) return;
        const p = new URLSearchParams({
            filename:  imgMeta.filename,
            type:      imgMeta.type,
            subfolder: imgMeta.subfolder ?? "",
        });
        const a = document.createElement("a");
        a.href     = api.apiURL(`/view?${p}`);
        a.download = imgMeta.filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
    };
    root.querySelector(".nkd-pv-btn-dl").addEventListener("click", download);
    root.querySelector(".nkd-pv-btn-share").addEventListener("click", () => void onShare?.());

    // Save — into the active project's folder. Falls back to the download when the host
    // could not hand us a saver, so the button is never a no-op.
    const saveBtn = root.querySelector(".nkd-pv-btn-save"), saveLbl = saveBtn.querySelector(".nkd-pv-lbl");
    const saveTitle = saveBtn.title;
    function setSaved(saved) {
        saveBtn.classList.toggle("saved", !!saved);
        saveLbl.textContent = saved ? "Saved \u2713" : "Save";
        saveBtn.title = saved ? `Saved: ${saved.path || saved.filename}` : saveTitle;
    }
    saveBtn.addEventListener("click", async () => {
        if (!onSave) { download(); return; }
        const saved = await onSave();
        if (saved) setSaved(saved);
    });

    // "..." menu: the rarely-used actions, so the bar keeps to what is used every run.
    const more = root.querySelector(".nkd-pv-more");
    root.querySelector(".nkd-pv-btn-more").addEventListener("click", e => { e.stopPropagation(); more.classList.toggle("open"); });
    root.querySelector(".nkd-pv-more-menu").addEventListener("click", () => more.classList.remove("open"));
    root.addEventListener("pointerdown", e => { if (!more.contains(e.target)) more.classList.remove("open"); });
    root.addEventListener("mouseleave", () => more.classList.remove("open"));

    // Pan & zoom
    wrap.addEventListener("wheel", e => {
        e.preventDefault();
        const rect = wrap.getBoundingClientRect();
        const cx = e.clientX - rect.left, cy = e.clientY - rect.top;
        // Proportional to the delta: a mouse notch (~100) is ~10%, a trackpad trickle is smooth,
        // and a pinch (ctrl+wheel, tiny deltas) gets a stronger gain.
        const dy = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
        const factor = Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.001));
        const ns = Math.max(fitScale * 0.1, Math.min(scale * factor, fitScale * 32));
        const r = ns / scale;
        tx = cx - (cx - tx) * r; ty = cy - (cy - ty) * r; scale = ns; hold11 = false; userView = true; apply();
    }, { passive: false });

    // Left or middle drag pans the image (consistent with the PiP viewer).
    // Pointer capture instead of document listeners: nothing to remove, and it keeps working
    // when the viewer is moved into another window.
    wrap.addEventListener("pointerdown", e => {
        if (paintOn && paintDown(e)) return;
        if (e.button !== 0 && e.button !== 1) return;
        e.preventDefault();
        panning = true; sx = e.clientX; sy = e.clientY; stx = tx; sty = ty;
        wrap.setPointerCapture(e.pointerId);
        root.classList.add("panning");
    });
    const toImg = (mx, my) => [Math.floor((mx - tx) / scale), Math.floor((my - ty) / scale)];
    /** The readout of a box in render pixels (a single pixel is a 1×1 box). Reads the side
     *  that is actually on screen there: B left of the wipe or while the reference is held. */
    const describe = (x0, y0, x1, y1, mx, forceRef = null) => {
        const nw = img.naturalWidth, nh = img.naturalHeight;
        x0 = Math.max(0, x0); y0 = Math.max(0, y0); x1 = Math.min(nw - 1, x1); y1 = Math.min(nh - 1, y1);
        if (!nw || x1 < x0 || y1 < y0) return "";
        const onRef = forceRef ?? (!!curRef && (root.classList.contains("holding-ref") ||
            (root.classList.contains("cmp-wipe") && mx / wrap.clientWidth < wipeX)));
        const where = x0 === x1 && y0 === y1 ? `${x0}, ${y0}` : `${x0},${y0}–${x1},${y1} avg`;
        try {
            const v = sampleBox(onRef ? refImg : img, x0, y0, x1, y1, nw, nh);
            if (!v) return where;
            let s = `${where}   ${fmtPx(onRef ? "B" : "A", v)}`;
            // The 8-bit hex the readout always had, for a single pixel: what a colour picker wants.
            if (x0 === x1 && y0 === y1) s += `  #${v.slice(0, 3).map(c => Math.round(c * 255).toString(16).padStart(2, "0")).join("")}`;
            if (curMask) {
                if (!maskImg || maskImg.dataset.src !== curMask) {
                    maskImg = new Image(); maskImg.crossOrigin = "anonymous";
                    maskImg.dataset.src = curMask; maskImg.src = curMask;
                }
                const m = sampleBox(maskImg, x0, y0, x1, y1, nw, nh);
                if (m) s += `  M ${m[0].toFixed(3)}`;
            }
            return s;
        } catch { return where; /* tainted canvas: coordinates only */ }
    };
    /** Side by side: the right half is the reference, drawn one half-width over. */
    const sheetSide = (mx) => root.classList.contains("cmp-sheet") && !root.classList.contains("holding-ref") && !!curRef
        ? mx >= wrap.clientWidth / 2 : null;
    const readPixel = (mx, my) => {
        const right = sheetSide(mx);
        const [ix, iy] = toImg(right ? mx - wrap.clientWidth / 2 : mx, my);
        pxEl.textContent = describe(ix, iy, ix, iy, mx, right);
    };
    // Nuke's samplers: Ctrl+click pins one pixel, Ctrl+Shift+drag pins the mean of a box,
    // Ctrl+right-click drops the pin. The pin stays put while the live readout follows.
    const pinEl = root.querySelector(".nkd-pv-pin"), regionEl = root.querySelector(".nkd-pv-region");
    let region = null;
    const localXY = (e) => { const rc = wrap.getBoundingClientRect(); return [e.clientX - rc.left, e.clientY - rc.top]; };
    wrap.addEventListener("pointerdown", e => {
        if (paintOn || !(e.ctrlKey || e.metaKey)) return;
        e.preventDefault(); e.stopImmediatePropagation();
        if (e.button === 2) { pinEl.textContent = ""; regionEl.style.display = "none"; return; }
        if (e.button !== 0) return;
        const [mx, my] = localXY(e);
        if (!e.shiftKey) {
            const right = sheetSide(mx);
            const [ix, iy] = toImg(right ? mx - wrap.clientWidth / 2 : mx, my);
            pinEl.textContent = describe(ix, iy, ix, iy, mx, right);
            regionEl.style.display = "none";
            return;
        }
        region = { x: mx, y: my, id: e.pointerId };
        wrap.setPointerCapture(e.pointerId);
    }, true);
    wrap.addEventListener("pointermove", e => {
        if (!region) return;
        const [mx, my] = localXY(e);
        Object.assign(regionEl.style, { display: "block", left: Math.min(mx, region.x) + "px", top: Math.min(my, region.y) + "px",
            width: Math.abs(mx - region.x) + "px", height: Math.abs(my - region.y) + "px" });
        const right = sheetSide((mx + region.x) / 2), off = right ? wrap.clientWidth / 2 : 0;
        const [ax, ay] = toImg(Math.min(mx, region.x) - off, Math.min(my, region.y));
        const [bx, by] = toImg(Math.max(mx, region.x) - off, Math.max(my, region.y));
        pinEl.textContent = describe(ax, ay, bx, by, (mx + region.x) / 2, right);
        e.stopImmediatePropagation();
    }, true);
    wrap.addEventListener("pointerup", e => {
        if (!region) return;
        wrap.releasePointerCapture(region.id); region = null;
        e.stopImmediatePropagation();
    }, true);
    wrap.addEventListener("contextmenu", e => { if (e.ctrlKey || e.metaKey) e.preventDefault(); });
    wrap.addEventListener("pointermove", e => {
        const now = performance.now();
        if (now - pxLast > 40) {
            pxLast = now;
            const rc = wrap.getBoundingClientRect();
            readPixel(e.clientX - rc.left, e.clientY - rc.top);
        }
        if (paintOn && !panning) { paintMove(e); return; }
        if (!panning) return;
        tx = stx + (e.clientX - sx); ty = sty + (e.clientY - sy); hold11 = false; userView = true; apply();
    });
    wrap.addEventListener("pointerleave", () => { pxEl.textContent = ""; });
    zoomBtn.addEventListener("click", () => {
        const rc = wrap.getBoundingClientRect(), cx = rc.width / 2, cy = rc.height / 2, r = 1 / scale;
        tx = cx - (cx - tx) * r; ty = cy - (cy - ty) * r; scale = 1; hold11 = false; userView = true; apply();
    });
    const endPan = () => { paintUp(); panning = false; root.classList.remove("panning"); };
    wrap.addEventListener("pointerup", endPan);
    wrap.addEventListener("pointercancel", endPan);
    wrap.addEventListener("dblclick", e => {
        if (paintOn) return;   // two dabs, not a zoom
        const rect = wrap.getBoundingClientRect();
        if (Math.abs(scale - 1.0) < 0.001) fit();
        else {
            const ns = 1.0, r = ns / scale;
            tx = (e.clientX - rect.left) - (e.clientX - rect.left - tx) * r;
            ty = (e.clientY - rect.top)  - (e.clientY - rect.top  - ty) * r;
            scale = ns; hold11 = false; userView = true; apply();
        }
    });

    // Follows the element, not the window: right for the panel, PiP and OS window alike.
    const onSize = () => {
        syncStrip();
        if (!img.naturalWidth) return;
        if (hold11) return oneToOne();
        if (!userView) fit();
        else { fitScale = Math.min(wrap.clientWidth / img.naturalWidth, wrap.clientHeight / img.naturalHeight); apply(); }
    };
    const watched = () => [wrap, ...dock.children, ...paintRow.children];
    let ro = new ResizeObserver(onSize);
    watched().forEach(el => ro.observe(el));
    // An observer belongs to the window that made it; once the viewer moves into a PiP / OS
    // window it must be re-created from THAT window or its rendering loop never notifies us.
    root._nkdRebind = (w) => {
        ro.disconnect();
        ro = new (w.ResizeObserver || ResizeObserver)(onSize);
        watched().forEach(el => ro.observe(el));
    };
    root._nkdDispose = () => ro.disconnect();

    // Keyboard
    root.addEventListener("keydown", e => {
        if (typing(e) || e.ctrlKey || e.metaKey || e.altKey) return;
        if (e.key === "Escape") root.querySelector(".nkd-pv-btn-close").click();
        if ((e.key === "v" || e.key === "V") && curRef) cycleCmp();
        if ((e.key === "a" || e.key === "A") && !e.shiftKey && curRef) toggleAlign();
        if (e.shiftKey && e.key.startsWith("Arrow")) {
            e.preventDefault();
            const step = 60;
            if (e.key === "ArrowRight") tx -= step;
            if (e.key === "ArrowLeft")  tx += step;
            if (e.key === "ArrowDown")  ty -= step;
            if (e.key === "ArrowUp")    ty += step;
            hold11 = false; userView = true; apply();
        } else if (e.key === "ArrowRight") { e.preventDefault(); stepBatch(1); }
        else if (e.key === "ArrowLeft")    { e.preventDefault(); stepBatch(-1); }
        // F, not R: plain R is ComfyUI's "refresh node definitions".
        if (e.key === "0" || e.key === "f" || e.key === "F") { hold11 = false; fit(); }
        if (e.key === "1") root.querySelector(".nkd-pv-btn-100").click();
        if (e.key === "s" || e.key === "S") root.querySelector(".nkd-pv-btn-save").click();
        if (e.key === "c" || e.key === "C") root.querySelector(".nkd-pv-btn-copy").click();
    });

    return root;
}

// ── PopupWin ──────────────────────────────────────────────────────────────────

class PopupWin {
    constructor(nodeId) {
        this.nodeId             = String(nodeId);
        this.win                = null;
        this.currentUrl         = null;
        this.currentMeta        = null; // { filename, type, subfolder }
        this._title             = "Preview Window";
        this._opening           = false;
        this._pipMode           = false; // true when the window is a Document PiP
        this._refUrl            = null;  // when set, viewer opens in compare mode
        this._maskUrl           = null;  // when set, viewer offers mask overlay
        this.wiredRef           = null;  // /view item from this node's wired `reference` input
        this.wiredMask          = null;  // /view item from this node's wired `mask` input
        this._container         = null;  // live DOM element (bEpic pattern)
        this._livePreviewHandler = null; // b_preview_with_metadata listener
        this.savedRef           = null;  // where "save to project" last put it
        this.items              = [];    // every image of the latest run (a batch)
        this.index              = 0;     // which of them the viewer shows
        this.prevItems          = [];    // the run before: the implicit A/B reference
        this._refLabel          = null;
        this._imageListeners    = new Set();
    }

    /** Repaint hooks for the in-node panel. A Set, not one callback: the node panel and a
     *  future second consumer must not silently evict each other. */
    onImage(fn) {
        this._imageListeners.add(fn);
        return () => this._imageListeners.delete(fn);
    }

    _notifyImage() {
        for (const fn of this._imageListeners) {
            try { fn(); } catch { /* one bad listener must not stop the rest */ }
        }
    }

    setTitle(title) {
        this._title = title || "Preview Window";
        if (this.win && !this.win.closed) {
            try { this.win.document.title = this._title; } catch { /* cross-origin */ }
        }
    }

    /** Queue this window's own node from the viewer (Run button / Shift+Q). */
    _queueOwnNode() {
        const node = app.graph?.getNodeById(Number(this.nodeId));
        if (node) {
            _queueNode(node);
        } else {
            app.extensionManager?.toast?.add?.({
                severity: "warn",
                summary: "Node Not Found",
                detail: "This preview's node no longer exists in the graph.",
                life: 5000,
            });
        }
    }

    /** The viewer's picture (+ painted mask) to the target Load Image; `run` closes the loop
     *  by queueing this preview's branch, which now starts from that Load Image. */
    async _sendOwnToLoad({ image, mask, run }) {
        const sent = await sendToLoadImage({ image, mask });
        if (sent && run) this._queueOwnNode();
        return sent;
    }

    /** Save into the active project. Bridged into the separate realms the same way the
     *  Run button is: those documents cannot reach `app`/`api` on their own. */

    _saveOwn(share = false) {
        return saveImage(this, app.graph?.getNodeById(Number(this.nodeId)), share);
    }

    /** A whole run's images. The previous run becomes the implicit A/B reference. */
    showBatch(images) {
        const same = this.items.length === images.length
            && this.items.every((it, i) => it.filename === images[i].filename);
        if (!same && this.items.length) this.prevItems = this.items;
        this.items = images;
        this.index = 0;
        this.showImage(images[0]);
        this._syncBatch();
    }

    _selectIndex(i) {
        if (i < 0 || i >= this.items.length) return;
        this.index = i;
        const it = this.items[i];
        this.currentUrl  = buildViewUrl(it);
        this.currentMeta = { filename: it.filename, type: it.type, subfolder: it.subfolder ?? "" };
        this.savedRef = null;
        this._notifyImage();
        this._container?._nkdSetMeta?.(this.currentMeta);
        this._updateImage(this.currentUrl);
        this.refreshRefs();
        this._syncBatch();
    }

    _syncBatch() {
        this._container?._nkdSetBatch?.(this.items.map(buildViewUrl), this.index, (i) => this._selectIndex(i));
    }

    /** Called on node execution: update existing window or open a new one. */
    showImage(imgData) {
        this.currentUrl  = buildViewUrl(imgData);
        this.currentMeta = {
            filename:  imgData.filename,
            type:      imgData.type,
            subfolder: imgData.subfolder ?? "",
        };
        this.savedRef = null;      // a new render is not the one that was filed away
        this._notifyImage();
        // Only update if already open; never auto-open on execution.
        if (this.win && !this.win.closed) {
            if (this._container?._nkdSetMeta) this._container._nkdSetMeta(this.currentMeta);
            this._updateImage(this.currentUrl);
            this.refreshRefs();  // a run may have (re)set the reference/mask
        }
    }

    /** Reference image/mask URLs for THIS node: the wired inputs win over the global NKD
     *  Reference slot, mirroring the video viewer's wired `reference`. Nothing wired falls
     *  back to the global slot, so an unwired popup behaves exactly as before. */
    async _resolveRefUrls() {
        const [ref, mask] = await Promise.all([
            this.wiredRef  ? buildViewUrl(this.wiredRef)  : getReferenceUrl(),
            this.wiredMask ? buildViewUrl(this.wiredMask) : getReferenceMaskUrl(),
        ]);
        if (ref) { this._refLabel = null; return [ref, mask]; }
        // No explicit reference anywhere: A/B against the render before this one, so
        // "Hold" answers "did that change help?" with nothing to wire up.
        const prev = this.prevItems[Math.min(this.index, this.prevItems.length - 1)];
        this._refLabel = prev ? "PREV" : null;
        return [prev ? buildViewUrl(prev) : null, mask];
    }

    /** Re-fetch the active reference image/mask and push to the open viewer so
     * Hold/Mask appear as soon as a reference exists — no need to reopen. */
    async refreshRefs() {
        if (!this.win || this.win.closed) return;
        const [refUrl, maskUrl] = await this._resolveRefUrls();
        this._refUrl = refUrl; this._maskUrl = maskUrl;
        this._container?._nkdSetRefs?.(refUrl, maskUrl);
    }

    /** Badge text for each side of the compare: a socket the user renamed (`qwen`, `klein`)
     *  says which input it is. PREV / the global slot keep their own names. */
    _badgeLabels() {
        const inputs = app.graph?.getNodeById?.(Number(this.nodeId))?.inputs || [];
        const named = (n) => { const i = inputs.find(x => x.name === n); return i?.label && i.label !== n && !/ \([A-D]\)$/.test(i.label) ? i.label : null; };
        const ref = this._refLabel || (this.wiredRef ? named("reference") || "REF" : "REF");
        const node = app.graph?.getNodeById?.(Number(this.nodeId));
        // Tags name the pictures, not the sockets: the plate / the node each side came from.
        const refName = this._refLabel === "PREV" ? "previous render"
            : named("reference") || (this.wiredRef ? sourceName(node, "reference") : null);
        return { ref, cur: named("image") || (this._refLabel === "PREV" ? "CURRENT" : "IMAGE"),
                 refName, curName: named("image") || sourceName(node, "image") };
    }

    /** `executed` does not fire for a cached node, nor after a reload, but the node still shows
     *  its picture from `app.nodeOutputs`. Adopt that so the viewer, Copy and Download work
     *  exactly when the node visibly has an image. No-op once a real run has filled it. */
    ensureCurrent() {
        if (this.currentUrl) return;
        const out = app.nodeOutputs?.[this.nodeId];
        const item = out?.images?.[0];
        if (!item) return;
        this.currentUrl  = buildViewUrl(item);
        this.currentMeta = { filename: item.filename, type: item.type, subfolder: item.subfolder ?? "" };
        if (!this.items.length) { this.items = out.images; this.index = 0; }
        this.wiredRef  = out.nkd_ref?.[0]  || this.wiredRef;
        this.wiredMask = out.nkd_mask?.[0] || this.wiredMask;
    }

    /** Called from node button / context menu. Picks up any active reference
     * image automatically so press-and-hold compare is available in the viewer. */
    async open() {
        this.ensureCurrent();
        if (this.win && !this.win.closed) {
            // PiP windows are always on top; regular windows need a focus call.
            if (!this._pipMode) this.win.focus();
            return;
        }
        [this._refUrl, this._maskUrl] = await this._resolveRefUrls();
        this._openViewer();
    }

    async _openViewer() {
        // Re-checked AFTER open()'s await: two quick calls both passed its early check and
        // opened a panel AND a PiP.
        if (this._opening || this._isOpen()) return;
        this._opening = true;
        try {
            // One viewer at a time. A window (PiP / OS popup) is handed over in place, so it
            // stays on its screen at its position; the in-page panel reopens at its saved bounds.
            const other = [...popups.values()].find(o => o !== this && o._isOpen());
            if (other?._handOver(this)) return;
            const pan = other?._panel;   // the next panel lands exactly where this one is now
            if (pan) try {
                localStorage.setItem("nkd_panel_bounds", JSON.stringify({
                    w: pan.offsetWidth, h: pan.offsetHeight - 32, x: pan.offsetLeft, y: pan.offsetTop }));
            } catch { /* storage off: it reopens at the last saved place */ }
            other?.win?.close();
            const isElectron = navigator.userAgent.includes("Electron");
            if (!isElectron && window.documentPictureInPicture) {
                try {
                    await this._openDirectPiP();
                } catch {
                    await this._openFloatingPanel();
                }
            } else if (!isElectron) {
                await this._openWindow();
            } else {
                await this._openFloatingPanel();
            }
        } finally {
            this._opening = false;
        }
    }

    async _openFloatingPanel() {
        // If already open, just bring it to front.
        if (this._panel && document.body.contains(this._panel)) {
            this._panel.style.zIndex = "9999";
            return;
        }

        const { winW, winH, x, y } = await this._calcWindowSize("nkd_panel_bounds");

        // ── Panel shell ────────────────────────────────────────────────────────
        const panel = document.createElement("div");
        this._panel = panel;
        const TITLEBAR_H = 32;

        Object.assign(panel.style, {
            position: "fixed",
            width: winW + "px",
            height: (winH + TITLEBAR_H) + "px",
            left: (Number.isFinite(x) ? Math.max(0, Math.min(x, window.innerWidth - 80)) : Math.round((window.innerWidth  - winW) / 2)) + "px",
            top:  (Number.isFinite(y) ? Math.max(0, Math.min(y, window.innerHeight - 40)) : Math.round((window.innerHeight - winH - TITLEBAR_H) / 2)) + "px",
            zIndex: "9999",
            display: "flex",
            flexDirection: "column",
            borderRadius: "8px",
            overflow: "hidden",
            boxShadow: "0 8px 40px rgba(0,0,0,0.7)",
            border: "1px solid rgba(255,255,255,0.10)",
            background: "#111",
            fontFamily: "-apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif",
            minWidth: "320px",
            minHeight: "200px",
        });

        // ── Title bar (drag handle) ────────────────────────────────────────────
        const titlebar = document.createElement("div");
        Object.assign(titlebar.style, {
            height: TITLEBAR_H + "px",
            minHeight: TITLEBAR_H + "px",
            background: "rgba(30,30,30,0.98)",
            borderBottom: "1px solid rgba(255,255,255,0.08)",
            display: "flex",
            alignItems: "center",
            padding: "0 10px",
            cursor: "grab",
            userSelect: "none",
            gap: "8px",
        });

        const titleText = document.createElement("span");
        titleText.textContent = this._title;
        Object.assign(titleText.style, { color: "rgba(255,255,255,0.6)", fontSize: "12px", flex: "1", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" });

        const btnStyle = (el) => {
            Object.assign(el.style, { background: "none", border: "none", color: "rgba(255,255,255,0.5)", cursor: "pointer", fontSize: "13px", padding: "2px 6px", borderRadius: "4px", lineHeight: "1" });
            el.onmouseenter = () => { el.style.background = "rgba(255,255,255,0.1)"; el.style.color = "#fff"; };
            el.onmouseleave = () => { el.style.background = "none"; el.style.color = "rgba(255,255,255,0.5)"; };
        };

        const undockBtn = document.createElement("button");
        undockBtn.title = "Open in separate window";
        undockBtn.innerHTML = "&#x2197;";  // ↗
        btnStyle(undockBtn);
        // Electron blocks window.open — undock only works in a real browser.
        if (navigator.userAgent.includes("Electron")) undockBtn.style.display = "none";

        const closeBtn = document.createElement("button");
        closeBtn.textContent = "✕";
        Object.assign(closeBtn.style, { background: "none", border: "none", color: "rgba(255,255,255,0.5)", cursor: "pointer", fontSize: "14px", padding: "2px 6px", borderRadius: "4px", lineHeight: "1" });
        closeBtn.onmouseenter = () => { closeBtn.style.background = "rgba(180,32,48,0.8)"; closeBtn.style.color = "#fff"; };
        closeBtn.onmouseleave = () => { closeBtn.style.background = "none"; closeBtn.style.color = "rgba(255,255,255,0.5)"; };

        titlebar.appendChild(titleText);
        titlebar.appendChild(undockBtn);
        titlebar.appendChild(closeBtn);

        // ── Viewer content ─────────────────────────────────────────────────────
        const content = document.createElement("div");
        Object.assign(content.style, { flex: "1", position: "relative", overflow: "hidden", minHeight: "0" });

        panel.appendChild(titlebar);
        panel.appendChild(content);
        document.body.appendChild(panel);
        const saveBounds = () => {
            try {
                localStorage.setItem("nkd_panel_bounds", JSON.stringify({
                    w: panel.offsetWidth, h: panel.offsetHeight - TITLEBAR_H, x: panel.offsetLeft, y: panel.offsetTop }));
            } catch { /* ignore */ }
        };

        // ── Resize handles ─────────────────────────────────────────────────────
        const EDGE = 5, CORNER = 14;
        const resizeDefs = [
            { cursor: "ew-resize",   style: { top: EDGE+"px", right: "0",    width: EDGE+"px", height: `calc(100% - ${EDGE*2}px)`, bottom: "auto", left: "auto" }, dirs: { right: 1 } },
            { cursor: "ew-resize",   style: { top: EDGE+"px", left:  "0",    width: EDGE+"px", height: `calc(100% - ${EDGE*2}px)`, bottom: "auto", right: "auto" }, dirs: { left:  1 } },
            { cursor: "ns-resize",   style: { bottom: "0",    left:  CORNER+"px", height: EDGE+"px", width: `calc(100% - ${CORNER*2}px)`, top: "auto" }, dirs: { bottom: 1 } },
            { cursor: "nwse-resize", style: { bottom: "0",    right: "0",    width: CORNER+"px", height: CORNER+"px", top: "auto", left: "auto" }, dirs: { right: 1, bottom: 1 } },
            { cursor: "nesw-resize", style: { bottom: "0",    left:  "0",    width: CORNER+"px", height: CORNER+"px", top: "auto", right: "auto" }, dirs: { left:  1, bottom: 1 } },
        ];

        for (const def of resizeDefs) {
            const r = document.createElement("div");
            Object.assign(r.style, { position: "absolute", zIndex: "10", ...def.style });
            r.style.cursor = def.cursor;
            panel.appendChild(r);

            r.addEventListener("pointerdown", e => {
                e.preventDefault();
                e.stopPropagation();
                r.setPointerCapture(e.pointerId);
                const start = {
                    x: e.clientX, y: e.clientY,
                    w: panel.offsetWidth, h: panel.offsetHeight,
                    l: panel.offsetLeft,  t: panel.offsetTop,
                };
                const minW = Math.max(320, (container._nkdMinW || 0) + 2), minH = 200 + TITLEBAR_H;

                const onMove = ev => {
                    const dx = ev.clientX - start.x;
                    const dy = ev.clientY - start.y;
                    if (def.dirs.right)  { panel.style.width  = Math.max(minW, start.w + dx) + "px"; }
                    if (def.dirs.bottom) { panel.style.height = Math.max(minH, start.h + dy) + "px"; }
                    if (def.dirs.left)   {
                        const nw = Math.max(minW, start.w - dx);
                        panel.style.width = nw + "px";
                        panel.style.left  = (start.l + start.w - nw) + "px";
                    }
                    container._nkdFit?.();
                };
                const onUp = () => {
                    r.removeEventListener("pointermove", onMove);
                    r.removeEventListener("pointerup",   onUp);
                    saveBounds();
                    container._nkdFit?.();
                };
                r.addEventListener("pointermove", onMove);
                r.addEventListener("pointerup",   onUp);
            });
        }

        // ── Viewer DOM (pan/zoom/save/etc.) ───────────────────────────────────
        const container = createViewerDOM({
            refUrl:  this._refUrl,
            labels: () => this._badgeLabels(),
            maskUrl: this._maskUrl,
            imgMeta: this.currentMeta,
            apiBase: location.origin,
            onQueue: () => this._queueOwnNode(),
            onSendToLoad: (p) => this._sendOwnToLoad(p),
            onSave: () => this._saveOwn(),
            onShare: () => this._saveOwn(true),
            fitWindowOnLoad: this._fitOnOpen,
        });
        container.style.cssText = "width:100%;height:100%;";
        // Hide the viewer's own close button — the panel titlebar has one.
        const viewerClose = container.querySelector(".nkd-pv-btn-close");
        if (viewerClose) viewerClose.style.display = "none";

        // Fit Window resizes the panel keeping its current position.
        // center=true forces re-centering (used by 1:1 Pixel).
        container._nkdGrow = (d) => { panel.style.width = (panel.offsetWidth + d) + "px"; };
        container._nkdResizeTo = (w, h, { center = false } = {}) => {
            w = Math.max(w, container._nkdMinW || 0);
            if (center) {
                panel.style.left = Math.round((window.innerWidth  - w) / 2) + "px";
                panel.style.top  = Math.round((window.innerHeight - h - TITLEBAR_H) / 2) + "px";
            } else {
                // Grow/shrink from the panel's current center, not its top-left corner.
                const cx = panel.offsetLeft + panel.offsetWidth  / 2;
                const cy = panel.offsetTop  + panel.offsetHeight / 2;
                panel.style.left = Math.round(cx - w / 2) + "px";
                panel.style.top  = Math.round(cy - (h + TITLEBAR_H) / 2) + "px";
            }
            panel.style.width  = w + "px";
            panel.style.height = (h + TITLEBAR_H) + "px";
            // Wait for reflow before calling fit() so wrap.clientWidth reflects the new size.
            requestAnimationFrame(() => container._nkdFit?.());
        };

        content.appendChild(container);

        // Update img
        const imgEl = container.querySelector(".nkd-pv-vimg");
        if (imgEl && this.currentUrl) { imgEl.style.opacity = "0.4"; imgEl.src = this.currentUrl; }

        this._container = container;
        this._syncBatch();
        this._startLivePreview();

        // ── Close ──────────────────────────────────────────────────────────────
        const closePanel = () => {
            this._stopLivePreview();
            container._nkdDispose?.();
            panel.remove();
            this._panel     = null;
            this._container = null;
            if (this.win) { this.win.closed = true; this.win = null; }
        };
        closeBtn.addEventListener("click", closePanel);
        container.querySelector(".nkd-pv-btn-close").addEventListener("click", closePanel);

        // ── Drag ───────────────────────────────────────────────────────────────
        // Pointer capture on the titlebar: no window listeners to pile up per open.
        let dragging = false, dragX = 0, dragY = 0;
        titlebar.addEventListener("pointerdown", e => {
            if (e.target.closest("button")) return;
            dragging = true;
            dragX = e.clientX - panel.offsetLeft;
            dragY = e.clientY - panel.offsetTop;
            titlebar.style.cursor = "grabbing";
            titlebar.setPointerCapture(e.pointerId);
            e.preventDefault();
        });
        titlebar.addEventListener("pointermove", e => {
            if (!dragging) return;
            panel.style.left = (e.clientX - dragX) + "px";
            panel.style.top  = (e.clientY - dragY) + "px";
        });
        const endDrag = () => { if (dragging) saveBounds(); dragging = false; titlebar.style.cursor = "grab"; };
        titlebar.addEventListener("pointerup", endDrag);
        titlebar.addEventListener("pointercancel", endDrag);

        // ── Undock: move container to a real OS window ─────────────────────────
        let popoutWin = null;
        undockBtn.addEventListener("click", () => {
            if (popoutWin && !popoutWin.closed) {
                // Re-dock: move container back into panel
                content.appendChild(container);
                container.style.cssText = "width:100%;height:100%;";
                popoutWin.onbeforeunload = null;
                popoutWin.close();
                popoutWin = null;
                panel.style.display = "flex";
                undockBtn.innerHTML = "&#x2197;";
                undockBtn.title = "Open in separate window";
                container._nkdResizeTo = (w, h, opts = {}) => {
                    if (opts.center) {
                        panel.style.left = Math.round((window.innerWidth  - w) / 2) + "px";
                        panel.style.top  = Math.round((window.innerHeight - h - TITLEBAR_H) / 2) + "px";
                    }
                    panel.style.width  = w + "px";
                    panel.style.height = (h + TITLEBAR_H) + "px";
                    container._nkdFit?.();
                };
                return;
            }

            const pw = panel.offsetWidth, ph = panel.offsetHeight - TITLEBAR_H;
            const left = Math.round((screen.availWidth  - pw) / 2);
            const top  = Math.round((screen.availHeight - ph) / 2);

            const win = window.open("", `nkd_popout_${this.nodeId}`,
                `width=${pw},height=${ph},left=${left},top=${top},toolbar=no,menubar=no,location=no,status=no`);
            if (!win) return;

            win.resizeTo(pw, ph);
            win.moveTo(left, top);

            // Copy styles
            const st = win.document.createElement("style");
            st.textContent = VIEWER_CSS + `body{margin:0;overflow:hidden;background:#080808;}`;
            win.document.head.appendChild(st);
            Object.assign(win.document.body.style, { margin: "0", overflow: "hidden", background: "#080808" });
            win.document.title = this._title;

            // Move live container into the OS window
            container.style.cssText = "width:100vw;height:100vh;";
            win.document.body.appendChild(container);

            // Fit Window now resizes the OS window
            container._nkdResizeTo = (w, h, opts = {}) => {
                // resizeTo is the OUTER size: add the frame, or the viewer ends up short
                w += win.outerWidth - win.innerWidth; h += win.outerHeight - win.innerHeight;
                win.resizeTo(w, h);
                if (opts.center) win.moveTo(Math.round((screen.availWidth - w) / 2), Math.round((screen.availHeight - h) / 2));
                container._nkdFit?.();
            };
            panel.style.display = "none";
            popoutWin = win;
            undockBtn.innerHTML = "&#x2199;";
            undockBtn.title = "Dock back to panel";

            win.onbeforeunload = () => {
                // Re-dock automatically when OS window is closed
                content.appendChild(container);
                container.style.cssText = "width:100%;height:100%;";
                panel.style.display = "flex";
                popoutWin = null;
                undockBtn.innerHTML = "&#x2197;";
                undockBtn.title = "Open in separate window";
                container._nkdResizeTo = (w, h, o = {}) => {
                    if (o.center) {
                        panel.style.left = Math.round((window.innerWidth  - w) / 2) + "px";
                        panel.style.top  = Math.round((window.innerHeight - h - TITLEBAR_H) / 2) + "px";
                    }
                    panel.style.width  = w + "px";
                    panel.style.height = (h + TITLEBAR_H) + "px";
                    container._nkdFit?.();
                };
            };
        });

        // ── Expose fake win interface for _updateImage compatibility ───────────
        this.win = {
            closed: false,
            close: closePanel,
            focus: () => { if (popoutWin && !popoutWin.closed) popoutWin.focus(); else panel.style.zIndex = "9999"; },
        };
    }

    async _calcWindowSize(boundsKey) {
        // A size the user set by hand beats the image-derived default.
        try {
            const b = JSON.parse(localStorage.getItem(boundsKey || ""));
            if (b && b.w >= 200 && b.h >= 150) return { winW: Math.max(320, b.w), winH: Math.max(200, b.h), x: b.x, y: b.y };
        } catch { /* nothing saved */ }
        let winW = 800, winH = 680;
        if (this.currentUrl) {
            try {
                const { w, h } = await loadImageDimensions(this.currentUrl);
                const maxW = Math.round(screen.availWidth  * 0.9);
                const maxH = Math.round(screen.availHeight * 0.9);
                const s = Math.min(1, maxW / w, maxH / h);
                winW = Math.max(320, Math.round(w * s));
                winH = Math.max(240, Math.round(h * s));
            } catch { /* keep defaults */ }
        }
        return { winW, winH };
    }

    /** One viewer for THIS node. The panel, the PiP window and the OS popup all mount the same
     *  thing; PiP and popup used to run a second hand-written copy (viewer.html) that drifted
     *  from this one feature by feature, and needed `window.__nkd_*` bridges to reach the app. */
    _makeViewer() {
        return createViewerDOM({
            refUrl:  this._refUrl,
            labels: () => this._badgeLabels(),
            maskUrl: this._maskUrl,
            imgMeta: this.currentMeta,
            apiBase: location.origin,
            onQueue: () => this._queueOwnNode(),
            onSendToLoad: (p) => this._sendOwnToLoad(p),
            onSave: () => this._saveOwn(),
            onShare: () => this._saveOwn(true),
            fitWindowOnLoad: this._fitOnOpen,
        });
    }

    /** Mount the viewer into an already-open browser window (PiP or OS popup). */
    _mountInWindow(win) {
        const doc = win.document;
        doc.head.textContent = "";
        doc.body.textContent = "";   // a same-named popup may still hold a stale viewer
        const st = doc.createElement("style");
        st.textContent = VIEWER_CSS + "html,body{margin:0;height:100%;overflow:hidden;background:#080808}";
        doc.head.appendChild(st);
        doc.title = this._title;

        const container = this._makeViewer();
        container.style.cssText = "width:100vw;height:100vh;";
        doc.body.appendChild(container);
        container._nkdRebind?.(win);
        container.querySelector(".nkd-pv-btn-close")?.addEventListener("click", () => win.close());
        // Fit Window / 1:1 resize THIS window, not the main one.
        container._nkdResizeTo = (w, h, { center = false } = {}) => {
            try {
                const dx = win.outerWidth - win.innerWidth, dy = win.outerHeight - win.innerHeight;
                win.resizeTo(w + dx, h + dy);
                if (center) win.moveTo(Math.round((screen.availWidth - w) / 2), Math.round((screen.availHeight - h) / 2));
            } catch { /* PiP cannot be moved */ }
            requestAnimationFrame(() => container._nkdFit?.());
        };
        this._container = container;

        const img = container.querySelector(".nkd-pv-vimg");
        if (img && this.currentUrl) { img.style.opacity = "0.4"; img.src = this.currentUrl; }
        this._syncBatch();

        win.addEventListener("pagehide", () => {
            container._nkdDispose?.();
            if (this._container === container) this._container = null;
            this.win      = null;
            this._pipMode = false;
        });
    }

    /** Primary path (Chrome 116+): a Document PiP window. */
    async _openDirectPiP() {
        const { winW, winH } = await this._calcWindowSize("nkd_pip_size");
        const pipWin = await window.documentPictureInPicture.requestWindow({ width: winW, height: winH });
        this.win      = pipWin;
        this._pipMode = true;
        let pipSaveT = 0;
        pipWin.addEventListener("resize", () => {
            clearTimeout(pipSaveT);
            pipSaveT = setTimeout(() => {
                try { localStorage.setItem("nkd_pip_size", JSON.stringify({ w: pipWin.innerWidth, h: pipWin.innerHeight })); } catch { /* ignore */ }
            }, 300);
        });
        try {
            this._mountInWindow(pipWin);
            this._startLivePreview();
        } catch (err) {
            console.error("NKD PiP viewer load error:", err);
            pipWin.close();
        }
    }

    /** Fallback (no PiP support): a regular popup window. */
    async _openWindow() {
        let winW, winH, left, top;
        try {
            const saved = JSON.parse(localStorage.getItem("nkd_preview_bounds"));
            if (saved && saved.w && saved.h) {
                winW = Math.max(320, saved.w);
                winH = Math.max(240, saved.h);
                left = saved.x || 0;
                top  = saved.y || 0;
            }
        } catch { /* ignore parsing errors */ }

        if (!winW) {
            const dims = await this._calcWindowSize();
            winW = dims.winW;
            winH = dims.winH;
            left = Math.round((screen.availWidth  - winW) / 2) + (screen.availLeft ?? 0);
            top  = Math.round((screen.availHeight - winH) / 2) + (screen.availTop  ?? 0);
        }

        const opts = `width=${winW},height=${winH},left=${left},top=${top},toolbar=no,menubar=no,location=no,status=no,scrollbars=no`;
        const win = window.open("", `nkd_preview_${this.nodeId}`, opts);
        if (!win) {
            app.extensionManager?.toast?.add?.({
                severity: "warn",
                summary: "Popup Blocked",
                detail: "Please allow popups for this site and click 'Open Viewer' on the node.",
                life: 7000,
            });
            return;
        }
        this.win      = win;
        this._pipMode = false;
        this._mountInWindow(win);

        const saveState = () => {
            if (this.win && !this.win.closed) {
                localStorage.setItem("nkd_preview_bounds", JSON.stringify({
                    w: this.win.outerWidth || this.win.innerWidth,
                    h: this.win.outerHeight || this.win.innerHeight,
                    x: this.win.screenX,
                    y: this.win.screenY
                }));
            }
        };
        const saveInterval = setInterval(() => {
            if (!this.win || this.win.closed) clearInterval(saveInterval);
            else saveState();
        }, 500);
        win.addEventListener("beforeunload", () => { saveState(); clearInterval(saveInterval); });
    }

    /** Give this viewer's PiP / OS window to another node: same window, its content swapped.
     *  The in-page panel is not handed over (false): its closures belong to this instance.
     *  ponytail: a handed-over OS popup stops saving its bounds; it still stays where it is. */
    _handOver(to) {
        if (this._panel || !this.win || this.win.closed) return false;
        const win = this.win, pip = this._pipMode;
        this._container?._nkdDispose?.();
        this._container = null;
        this.win = null;
        this._pipMode = false;
        to.win = win;
        to._pipMode = pip;
        to._fitOnOpen = false;   // keep the size the user gave the window, not just its place
        to._mountInWindow(win);
        return true;
    }

    _updateImage(url) {
        const img = this._container?.querySelector(".nkd-pv-vimg");
        if (img) img.src = url;
    }

    // ── Live preview (TAESD frames) ───────────────────────────────────────────

    _isOpen() {
        return (this._panel && document.body.contains(this._panel))
            || (this.win && !this.win.closed);
    }

    _setLiveFrame(dataUrl) {
        // A self-contained data: URL, or a same-origin server URL (relay): both work in any
        // window, unlike blob: URLs, which are partitioned per realm.
        const img = this._container?.querySelector(".nkd-pv-vimg");
        if (!img) return;
        img.src = dataUrl;
        img.style.opacity = "1";
        if (this._liveState !== "live") this._live("live", "LIVE");
    }

    /** Badge state on the in-DOM viewer: "live" | "cancelled" | null. */
    _live(state, text) {
        this._liveState = state;
        try { this._container?._nkdLive?.(state, text); } catch { /* ignore */ }
    }

    _startLivePreview() { /* handled globally in setup() via WebSocket intercept */ }
    _stopLivePreview()  { /* no-op — global listener in setup() manages all popups */ }

    destroy() {
        this._stopLivePreview();
        if (this.win && !this.win.closed) this.win.close();
        try { this._container?._nkdDispose?.(); this._container?.remove(); } catch { /* ignore */ }
        this._container = null;
    }
}

// ── SaveImage ─────────────────────────────────────────────────────────────────

function _noImageToast() {
    app.extensionManager?.toast?.add?.({
        severity: "warn",
        summary: "No Image",
        detail: "Run the node first to generate an image.",
        life: 4000,
    });
}

/** Download a copy through the browser. The Downloads folder is the one place a project
 *  system cannot reach, so this stays available but is no longer what "Save" means. */
function downloadImage(popup) {
    popup?.ensureCurrent();
    if (!popup?.currentMeta) return _noImageToast();
    const { filename, type, subfolder } = popup.currentMeta;
    const p = new URLSearchParams({ filename, type, subfolder: subfolder ?? "" });
    const a = document.createElement("a");
    a.href     = api.apiURL(`/view?${p}`);
    a.download = filename;
    a.click();
}

/**
 * Copy the preview out of temp/ and into the active project's folder.
 *
 * The node's preview is written by the core into temp/, which ComfyUI empties - so
 * "saving" it has to mean putting it somewhere that survives. Where that is comes from the
 * project chip, and `%node%` is filled in here because only the frontend knows the node's
 * title. `applyTextReplacements` expands the core's own `%date:...%` for the same reason it
 * does at prompt-submit time.
 */
async function saveImage(popup, node, share = false) {
    popup?.ensureCurrent?.();
    const items = popup?.items ?? [];
    // A batch / list saves EVERY image, one after the other: awaited in turn so each save
    // sees the file the previous one wrote and takes the next counter / version.
    if (items.length > 1) {
        let shown = null, n = 0;
        try {
            for (let i = 0; i < items.length; i++) {
                const saved = await _saveOne(popup, node, share, items[i], i);
                if (i === (popup.index ?? 0)) shown = saved;
                n++;
            }
        } catch (err) {
            app.extensionManager?.toast?.add?.({
                severity: "error", summary: `Could not save (${n} of ${items.length} saved)`,
                detail: String(err), life: 6000,
            });
        }
        if (n === items.length) app.extensionManager?.toast?.add?.({
            severity: "success", life: 4000,
            summary: share ? `${n} share copies saved (no workflow inside)` : `${n} images saved`,
            detail: shown ? `${shown.subfolder ? shown.subfolder + "/" : ""}` : "",
        });
        if (!share && shown) { popup.savedRef = shown; popup._notifyImage(); }
        return shown;
    }
    // share: a copy with no workflow inside, next to the saved file if there is one
    const ref = (share && popup?.savedRef) || (node ? currentRef(node, popup) : popup?.currentMeta);
    if (!ref) return _noImageToast();
    try {
        const saved = await _saveOne(popup, node, share, ref, popup?.index ?? 0);
        app.extensionManager?.toast?.add?.({
            severity: "success", summary: share ? "Share copy saved (no workflow inside)" : "Saved",
            detail: `${saved.subfolder ? saved.subfolder + "/" : ""}${saved.filename}`,
            life: 4000,
        });
        if (share) return saved;
        popup.savedRef = saved;
        popup._notifyImage();
        return saved;
    } catch (err) {
        app.extensionManager?.toast?.add?.({
            severity: "error", summary: "Could not save", detail: String(err), life: 6000,
        });
        return null;
    }
}

/** Copy one /view item into the project. `i` is its place in the batch, which picks its
 *  own executed name. Throws; the caller toasts. */
async function _saveOne(popup, node, share, ref, i) {
    let prefix = undefined;
    const cfg = nkdConfig();
    // A WIRED field has no value in the browser, so the executed one (carried back in the
    // UI payload) wins there; unwired, the widget wins, so editing the name and pressing
    // Save still works without re-running.
    // One entry per image (nodes.py), so each still picks its own name - a swept list
    // concatenates both lists in step.
    const names = popup?.runNames || app.nodeOutputs?.[node?.id]?.nkd_name;
    const run  = names?.[i] || names?.[0];
    const wv   = (n) => node?.widgets?.find((w) => w.name === n)?.value;
    const fv   = (n, k) => (node?.inputs?.find((i) => i.name === n)?.link != null && run)
        ? run[k] : wv(n);
    const pfx  = String(fv("filename_prefix", "prefix") || "").trim();
    const name = String(fv("filename", "filename") || "").trim();
    // Node fields win over the global project prefix; empty falls back to it. Same
    // folder/name join as the video viewer's `_resolve_prefix`.
    let base = pfx || (cfg ? cfg.image_prefix : undefined);
    if (base !== undefined) {
        if (name) base = `${base.replace(/\/+$/, "")}/${name}`;
        prefix = base.replaceAll("%node%", _cleanTitle(node));
        // The core expands its own %date:...% at prompt-submit time; nothing submits a
        // prompt here, so it has to be done by hand or the token reaches the path literal.
        try {
            prefix = window.comfyAPI?.utils?.applyTextReplacements?.(app, prefix) ?? prefix;
        } catch { /* older frontends: the token just stays literal */ }
    }
    return (share ? shareCopy : saveToProject)(ref, prefix);
}

/** The node's TITLE is the naming field, same rule as the video viewer's `%node%`. The
 *  default title carries an emoji and spaces, so it is not usable as a folder name. */
function _cleanTitle(node) {
    const raw = node?.title;
    const bad = !raw || raw === node?.constructor?.title || /[^\w .-]/.test(raw);
    return bad ? "NKD" : raw.trim().replace(/\s+/g, "_");
}

// ── The in-node panel ────────────────────────────────────────────────────────
// Deliberately the SAME dialect as the video viewer: `.nkd-tl-bar` + `.nkd-tl-btn` +
// `.nkd-vid-path`, mounted through the shared `mountDomWidget`. Four emoji-labelled
// LiteGraph buttons and a viewer built out of DOM were two different-looking controls for
// the same job, in the same pack.
//
// The old widgets carried `{ serialize: false }`, so dropping them touches nothing in
// `widgets_values` and no saved workflow is disturbed.

const MIN_PANEL_W = 260;

/**
 * The image this node is currently showing, as a /view item.
 *
 * `popup.currentMeta` is filled from the `executed` websocket event, which does NOT fire
 * for a node served from cache, nor on a page reload, nor when a saved workflow is opened -
 * so on its own it goes null exactly when the node is still visibly showing a picture, and
 * every button that needs a file becomes a silent no-op. `app.nodeOutputs` is where the
 * core keeps what it is actually rendering, so it is the honest source and the fallback.
 */
function currentRef(node, popup) {
    return popup?.currentMeta || app.nodeOutputs?.[node.id]?.images?.[0] || null;
}

function _refUrl(ref) {
    return ref ? buildViewUrl(ref) : null;
}

function _el(tag, cls, parent) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    parent?.appendChild(node);
    return node;
}

function _btn(bar, icon, title, on) {
    const b = _el("button", "nkd-tl-btn", bar);
    b.title = title;
    _el("i", `pi ${icon}`, b);
    b.addEventListener("click", (ev) => { ev.stopPropagation(); on(); });
    b.addEventListener("pointerdown", (ev) => ev.stopPropagation());
    return b;
}

function buildNodePanel(node) {
    ensureStyles();
    void loadConfig();
    // Resolved on every use, NOT captured here: the node is built before it is added to the
    // graph, so its id is still -1 now and a captured popup is one no run ever fills (Save
    // then only ever found images[0] through the nodeOutputs fallback).
    const pop = () => getPopup(String(node.id));

    // NO thumbnail of our own: ComfyUI already renders the node's preview from
    // `app.nodeOutputs`, so a second copy is the same pixels decoded twice and a taller
    // node for nothing. Just the bar and the destination line.
    const root  = _el("div", "nkd-tl nkd-vid");

    // nkd-pp-bar: nowrap + max-content width, so the button row never wraps to a second line
    // and its intrinsic width can be measured (offsetWidth) to set the node's minimum.
    const bar = _el("div", "nkd-tl-bar nkd-pp-bar", root);
    _btn(bar, "pi-external-link", "Open the viewer window", () => openViewer(node));
    _btn(bar, "pi-copy", "Copy the image to the clipboard",
         () => copyImageToClipboard(pop().currentUrl || _refUrl(currentRef(node, pop()))));
    _btn(bar, "pi-save", "Save into the active project's folder",
         () => void saveImage(pop(), node));
    _btn(bar, "pi-share-alt", "Save a copy without the workflow inside (_share), to post it",
         () => void saveImage(pop(), node, true));
    const star = _btn(bar, "pi-star", "Set as the primary preview",
                      () => { setPrimary(isPrimary(node.id) ? null : node.id);
                              node.graph?.setDirtyCanvas(true, true); });
    const chip = projectChip(bar);

    // Where the image is now, or where "save" would put it. A destination you cannot see
    // before you press the button is the thing this whole feature exists to fix.
    const path = _el("div", "nkd-vid-path", root);
    path.title = "Click to copy";
    path.addEventListener("click", () => {
        void navigator.clipboard?.writeText(path.dataset.full || "");
        const was = path.textContent;
        path.textContent = "copied";
        setTimeout(() => { path.textContent = was; }, 900);
    });

    const mounted = mountDomWidget(node, {
        name: "nkd_popup", type: "NKD_POPUP", root, minWidth: MIN_PANEL_W,
        // The node never gets narrower than the (nowrap) button row, so the buttons never
        // wrap. bar.offsetWidth is intrinsic because .nkd-pp-bar is width:max-content.
        minWidthOf: () => bar.offsetWidth + 1,
        estimate: () => 56,   // one button row plus the path line
    });

    const paint = () => {
        const ref = pop().savedRef || currentRef(node, pop());
        const where = ref
            ? `${pop().savedRef ? "" : (ref.type || "temp") + "/"}${ref.subfolder ? ref.subfolder + "/" : ""}${ref.filename}`
            : "no image yet";
        path.textContent = where;
        path.dataset.full = pop().savedRef?.path || where;
    };
    paint();
    // The `executed` event does not fire for a cached node, nor on reload, so the panel
    // would sit on a stale line until the next real run. Cheap enough to re-read.
    const tick = setInterval(paint, 1000);

    const syncPrimary = () => star.classList.toggle("on", isPrimary(node.id));
    syncPrimary();

    node._nkdPanel = {
        destroy: () => { clearInterval(tick); chip.destroy(); mounted.release(); },
    };
    requestAnimationFrame(() => mounted.resizeToContent());
    return { syncPrimary, refresh: paint };
}

function openViewer(node, { auto = false } = {}) {
    lastActiveId = String(node.id);
    const p = getPopup(String(node.id));
    p.setTitle(node.title || "Preview Window");
    p._fitOnOpen = auto;   // open_on_run lands with Fit Window applied
    p.open().finally(() => { p._fitOnOpen = false; });
}

// ── CopyImage ────────────────────────────────────────────────────────────────

// The clipboard only accepts image/png, and a PiP / OS window must use ITS OWN navigator:
// the main window's clipboard rejects writes while another document has focus.
async function pngBlob(url) {
    const blob = await fetch(url).then(r => r.blob());
    // Always re-encoded: the file from /view carries the workflow, and a copied image
    // should be only the picture.
    const bmp = await createImageBitmap(blob);
    const c = Object.assign(document.createElement("canvas"), { width: bmp.width, height: bmp.height });
    c.getContext("2d").drawImage(bmp, 0, 0);
    return new Promise((res, rej) => c.toBlob(b => (b ? res(b) : rej(new Error("png encode failed"))), "image/png"));
}

async function copyImageToClipboard(url, win = window) {
    if (!url) {
        app.extensionManager?.toast?.add?.({
            severity: "warn",
            summary: "No Image",
            detail: "Run the node first to generate an image.",
            life: 4000,
        });
        return;
    }
    try {
        // Promise inside ClipboardItem keeps the click's user gesture alive during the fetch.
        await win.navigator.clipboard.write([new win.ClipboardItem({ "image/png": pngBlob(url) })]);
        app.extensionManager?.toast?.add?.({
            severity: "success",
            summary: "Image Copied",
            detail: "Image copied to clipboard.",
            life: 3000,
        });
    } catch (err) {
        console.error("NKD copy image error:", err?.name, err?.message, err);
        app.extensionManager?.toast?.add?.({
            severity: "error",
            summary: "Copy Failed",
            detail: "Could not copy image. Make sure the page has clipboard permissions.",
            life: 6000,
        });
    }
}

// ── Extension ────────────────────────────────────────────────────────────────

const popups = new Map();

function getPopup(nodeId) {
    const key = String(nodeId);
    if (!popups.has(key)) popups.set(key, new PopupWin(key));
    return popups.get(key);
}

// ── Queue single node ─────────────────────────────────────────────────────────

// Uses the frontend's native partial-execution path (added in 1.19.6) so the
// backend resolves the upstream subgraph itself. This preserves extra_data
// (including preview_method), which the previous monkey-patch approach dropped
// — that was why KSampler latent previews stopped firing under Shift+Q.
async function _queueNode(node) {
    try {
        // Partial execution (3rd arg) skips control_after_generate in ComfyUI, so a
        // randomize/increment seed never advances and the backend keeps returning the
        // cached image. Mirror a normal queue by firing the control callbacks on the
        // upstream subgraph ourselves: beforeQueued covers the "before" WidgetControlMode,
        // afterQueued the default "after" mode. ComfyUI's own partial-execution callbacks
        // (isPartialExecution:true) stay no-ops, so each widget advances exactly once.
        const upstream = collectUpstreamNodes(node);
        const fireControl = (hook) => {
            for (const n of upstream)
                for (const w of (n.widgets ?? []))
                    w[hook]?.({ isPartialExecution: false });
        };
        fireControl("beforeQueued");
        await app.queuePrompt(0, 1, [String(node.id)]);
        fireControl("afterQueued");
    } catch (err) {
        console.error("NKD queue node error:", err);
        app.extensionManager?.toast?.add?.({
            severity: "error",
            summary: "Queue Failed",
            detail: String(err),
            life: 6000,
        });
    }
}

app.registerExtension({
    name: "NKD.PopupPreview",

    commands: [
        {
            id: "NKD.PopupPreview.QueuePrimary",
            label: "NKD: Queue Primary Popup Node",
            icon: "pi pi-play",
            async function() {
                const node = resolvePrimaryNode();
                if (!node) return;
                await _queueNode(node);
            },
        },
        {
            id: "NKD.PopupPreview.OpenPrimary",
            label: "NKD: Open Primary Popup Viewer",
            icon: "pi pi-external-link",
            function() {
                const node = resolvePrimaryNode();
                if (!node) return;
                const p = getPopup(node.id);
                if (p.win && !p.win.closed) {
                    p.destroy();
                } else {
                    openViewer(node);
                }
            },
        },
    ],

    keybindings: [
        {
            commandId: "NKD.PopupPreview.OpenPrimary",
            combo: { key: "q", ctrl: false, alt: false, shift: false },
        },
        {
            commandId: "NKD.PopupPreview.QueuePrimary",
            combo: { key: "q", ctrl: false, alt: false, shift: true },
        },
    ],

    async setup() {
        // Q / Shift+Q come ONLY from the `keybindings` above. A second global keydown
        // listener here fired the same command twice, and since open() is async the
        // second call saw no window yet and opened a second panel.

        api.addEventListener("executed", ({ detail }) => {
            if (!detail?.output?.images?.length) return;
            const node = app.graph?.getNodeById(detail.node);
            if (!node || node.comfyClass !== NODE_TYPE) return;
            const popup = getPopup(node.id);
            // This node's own wired reference/mask (if any) win over the global slot.
            // Absent keys clear it, so unwiring the input reverts to the global reference.
            popup.wiredRef  = detail.output.nkd_ref?.[0]  || null;
            popup.wiredMask = detail.output.nkd_mask?.[0] || null;
            popup.setTitle(node.title || "Preview Window");
            popup._live(null);
            popup._runDone = true;   // later sampler frames of THIS run must not overwrite the result
            // The run's own names, so a save fired from here does not depend on whether the
            // core has written app.nodeOutputs before or after this listener.
            popup.runNames = detail.output.nkd_name || null;
            popup.showBatch(detail.output.images);
            lastActiveId = String(node.id);
            // auto_save: file the whole batch as soon as it lands. Keyed on the temp
            // filenames, which are new on every real execution, so a re-sent cached result
            // is not filed twice.
            if (node.widgets?.find(w => w.name === "auto_save")?.value) {
                const key = detail.output.images.map(it => it.filename).join("|");
                if (key !== popup._autoSaved) {
                    popup._autoSaved = key;
                    void saveImage(popup, node);
                }
            }
        });

        // open_on_run opens when the run is QUEUED, not when it finishes: the Run click (or its
        // shortcut) is still a user gesture here, so the viewer can be a PiP you take to another
        // screen. By the time results arrive that gesture is long gone and only an in-page panel
        // could open. Opening early also shows the live sampling frames.
        // ponytail: a run queued from elsewhere (API, another tab) does not auto-open.
        api.addEventListener("promptQueueing", () => {
            const open = [...popups.values()].find(p => p._isOpen());
            const nodes = (app.graph?._nodes ?? []).filter(n => n.comfyClass === NODE_TYPE
                && n.widgets?.find(w => w.name === "open_on_run")?.value);
            // The open viewer already shows one of them: leave it. Otherwise it is retargeted
            // (same window, same place) or, with none open, opened.
            if (!nodes.length || nodes.some(n => String(n.id) === open?.nodeId)) return;
            const node = nodes.find(n => String(n.id) === primaryNodeId)
                ?? nodes.find(n => String(n.id) === lastActiveId) ?? nodes[0];
            openViewer(node, { auto: true });
        });

        // Sampling progress feeds the LIVE badge; an interrupted/failed run flags the low-res
        // frame it left behind so it is not mistaken for a result.
        api.addEventListener("progress", ({ detail }) => {
            if (!detail?.max) return;
            for (const p of popups.values())
                if (p._liveState === "live" && !p._relayLive) p._live("live", `LIVE · ${detail.value}/${detail.max}`);
        });
        const flagCancelled = () => {
            for (const p of popups.values()) if (p._liveState === "live") p._live("cancelled");
        };
        api.addEventListener("execution_interrupted", flagCancelled);
        api.addEventListener("execution_error", flagCancelled);

        // A reference node may finish after the preview node in the same run, so
        // also refresh references once the whole prompt completes.
        api.addEventListener("execution_start", () => {
            for (const p of popups.values()) { p._runDone = false; p._relayLive = false; }
        });

        // NKD Live Preview upstream: its server-rendered steps replace the core preview
        // (which the relay suppresses by default). Stills and animated WebP only — an mp4
        // clip is the Video Viewer's job, an <img> cannot play it.
        onRelay((feed, st) => {
            if (!st || feed.done || !st.mime.startsWith("image/")) return;
            for (const popup of popups.values()) {
                if (!popup._isOpen() || popup._runDone) continue;
                const node = app.graph?.getNodeById(Number(popup.nodeId));
                if (!node || !relayMatches(feed.key, relaysUpstream(node))) continue;
                popup._relayLive = true;
                popup._setLiveFrame(relayMediaUrl(feed, st.step));
                popup._live("live", stepText(feed, st, true));
            }
        });
        api.addEventListener("execution_success", () => {
            for (const p of popups.values()) {
                // Run over but still showing a sampling frame (this node was cached, or its
                // result never arrived): put the last real image back instead of staying stuck.
                if (p._liveState === "live") {
                    p._live(null);
                    if (p.currentUrl) p._updateImage(p.currentUrl);
                }
            }
            for (const p of popups.values()) p.refreshRefs();
        });

        // b_preview_with_metadata is dispatched on the bundle's internal ComfyApi
        // instance, not the one exported by /scripts/api.js. Intercept via WebSocket.
        // The socket is created after setup(), so we wait for it.
        let attachedSocket = null;
        const attachWsPreview = () => {
            if (!api.socket || api.socket.readyState !== WebSocket.OPEN) return false;
            // Bind once per socket instance. ComfyUI swaps api.socket for a fresh
            // object on every reconnect, so the guard lets us re-bind to the new one.
            if (api.socket === attachedSocket) return true;
            attachedSocket = api.socket;
            api.socket.addEventListener("message", (e) => {
                if (!(e.data instanceof ArrayBuffer)) return;
                const view = new DataView(e.data);
                const msgType = view.getUint32(0);
                // Only preview-image events carry pixel data (1 = plain, 4 = metadata).
                if (msgType !== 1 && msgType !== 4) return;

                const bytes = new Uint8Array(e.data);

                // Locate the embedded image by its magic signature rather than
                // trusting a fixed header offset: this backend prepends preview
                // metadata (a length-prefixed node id) before the image, which a
                // fixed slice(8) would include and corrupt. Scanning for the magic
                // is robust across ComfyUI preview-format revisions.
                const findImageStart = (buf) => {
                    const limit = Math.min(buf.length - 4, 512);
                    for (let i = 0; i < limit; i++) {
                        // JPEG SOI: FF D8 FF
                        if (buf[i] === 0xff && buf[i + 1] === 0xd8 && buf[i + 2] === 0xff) {
                            return { offset: i, mime: "image/jpeg" };
                        }
                        // PNG: 89 50 4E 47
                        if (buf[i] === 0x89 && buf[i + 1] === 0x50 && buf[i + 2] === 0x4e && buf[i + 3] === 0x47) {
                            return { offset: i, mime: "image/png" };
                        }
                    }
                    return null;
                };

                const found = findImageStart(bytes);
                if (!found) return;

                // The node id (if present) lives in the header that precedes the
                // image. Decode it as latin1 so we can match it against an
                // upstream sampler id for per-node filtering.
                const headerStr = found.offset > 8
                    ? String.fromCharCode.apply(null, bytes.subarray(8, found.offset))
                    : "";

                // Build a self-contained data: URL — works in any browsing context
                // (PiP/popup), unaffected by per-realm blob partitioning or CSP.
                const imgBytes = bytes.subarray(found.offset);
                let binary = "";
                const chunk = 0x8000;
                for (let i = 0; i < imgBytes.length; i += chunk) {
                    binary += String.fromCharCode.apply(null, imgBytes.subarray(i, i + chunk));
                }
                const dataUrl = `data:${found.mime};base64,${btoa(binary)}`;

                const openCount = [...popups.values()].filter(p => p._isOpen()).length;
                for (const popup of popups.values()) {
                    if (!popup._isOpen()) continue;
                    // Filter by upstream sampler when we can identify one and the
                    // header carries a node id; otherwise show the frame anyway
                    // (single generation at a time — no ambiguity in practice).
                    const nkdNode = app.graph?.getNodeById(Number(popup.nodeId));
                    if (nkdNode && headerStr) {
                        const sampler = findUpstreamSampler(nkdNode);
                        if (sampler && !headerStr.includes(String(sampler.id))) continue;
                        // No sampler to match against: with several popups open we cannot tell
                        // whose frame this is, so show it nowhere rather than everywhere.
                        if (!sampler && openCount > 1) continue;
                    }
                    if (popup._runDone || popup._relayLive) continue;
                    popup._setLiveFrame(dataUrl);
                }
            });
            return true;
        };

        if (!attachWsPreview()) {
            const poll = setInterval(() => { if (attachWsPreview()) clearInterval(poll); }, 300);
        }
        // On reconnect api.socket is replaced and our message listener dies with
        // the old socket — re-bind so live preview survives dropped connections.
        api.addEventListener("reconnected", () => attachWsPreview());
    },

    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== NODE_TYPE) return;

        const origCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            origCreated?.apply(this, arguments);
            this.size = [MIN_PANEL_W, 120];

            // Legacy no-op: on the old frontend this suppressed the node's own thumbnail.
            // Current frontends render the preview from `app.nodeOutputs` instead, so it no
            // longer suppresses anything - and that preview is now the ONE we want, which is
            // why the panel below has no picture of its own.
            this.onExecuted = function () {};

            // filename_prefix / filename are SCHEMA inputs (nodes.py), so they come with a
            // socket and can be wired like the Video Viewer's. The save still runs in the
            // frontend; a wired value arrives back through the UI payload (`nkd_name`).
            // They are created before open_on_run, and `labels` is moved last below, so the
            // serialised order stays [prefix, filename, open_on_run, labels] — unchanged.

            this.addWidget("toggle", "open_on_run", false, () => {},
                { tooltip: "Open the viewer by itself when you press Run, with the live preview. " +
                           "Off by default: a window that appears on every run gets in the way." });
            // Right under open_on_run, where it reads. guardWidgetOrder (below) restores
            // older saves by name, so the shifted position costs nothing.
            this.addWidget("toggle", "auto_save", false, () => {},
                { tooltip: "Save every image into the project folder as soon as the run " +
                           "finishes - the whole batch, not only the one on screen. Off: " +
                           "nothing is kept until you press Save." });

            const panel = buildNodePanel(this);

            // `labels` (hidden, written by the Track widget marks in src/labels.ts) is a schema
            // input, so it is created FIRST - but saved workflows hold the widgets above
            // positionally. Move it LAST, before configure() applies widgets_values.
            const lw = this.widgets.find(w => w.name === "labels");
            if (lw) {
                this.widgets.splice(this.widgets.indexOf(lw), 1);
                this.widgets.push(lw);
                lw.hidden = true;
                if (lw.options) lw.options.hidden = true;
                lw.computeSize = () => [0, -4];
            }


            // Let the node be dragged TALLER than the panel, so ComfyUI's own preview (drawn
            // above the panel from nodeOutputs) grows like a normal Preview Image. The DOM
            // host pins height to its content on every resize — right for the timeline's
            // canvas widget, wrong here — so re-wrap onResize to treat that content height as
            // a FLOOR and keep any larger height the user dragged to.
            const hostResize = this.onResize;
            this.onResize = function (size) {
                const wanted = size[1];              // the height the drag asked for
                hostResize?.apply(this, arguments);  // clamps width + pins height to content
                if (wanted > size[1]) size[1] = wanted;
            };

            // Keep the primary outline painted on each redraw (canvas / classic LiteGraph
            // only; V2 Vue uses node.color instead).
            const origDraw = this.onDrawForeground;
            this.onDrawForeground = function (ctx) {
                panel.syncPrimary();
                origDraw?.call(this, ctx);
                if (!isPrimary(this.id)) return;
                const w = this.size[0];
                const h = this.size[1];
                const titleH = (window.LiteGraph?.NODE_TITLE_HEIGHT) ?? 30;
                ctx.save();
                ctx.strokeStyle = PRIMARY_OUTLINE_COLOR;
                ctx.lineWidth   = PRIMARY_OUTLINE_WIDTH;
                ctx.setLineDash(PRIMARY_DASH);
                ctx.beginPath();
                ctx.roundRect(0, -titleH, w, h + titleH, 8);
                ctx.stroke();
                ctx.restore();
            };

            // Restore highlight if this node is the saved primary.
            if (isPrimary(this.id)) applyPrimaryStyle(this, true);
        };

        // Double-click the node body (not the title, not a widget row) to open the viewer.
        const origDbl = nodeType.prototype.onDblClick;
        nodeType.prototype.onDblClick = function (e, pos) {
            const r = origDbl?.apply(this, arguments);
            const onWidget = (this.widgets ?? []).some(w =>
                w.last_y != null && pos && pos[1] >= w.last_y && pos[1] <= w.last_y + (w.computedHeight ?? 24));
            if (pos && pos[1] > 0 && !onWidget) openViewer(this);
            return r;
        };

        // Saved values are restored BY NAME (widgets_values_named), so moving auto_save
        // under open_on_run does not shift older saves. v2 = that reorder: a frontend too old
        // to write the map gets the shared re-add-the-node warning instead.
        guardWidgetOrder(nodeType, "NKD Popup Preview", 2);

        const origTitleChanged = nodeType.prototype.onTitleChanged;
        nodeType.prototype.onTitleChanged = function (title) {
            origTitleChanged?.apply(this, arguments);
            popups.get(String(this.id))?.setTitle(title);
        };

        const origRemoved = nodeType.prototype.onRemoved;
        nodeType.prototype.onRemoved = function () {
            origRemoved?.apply(this, arguments);
            const key = String(this.id);
            // Clear primary if this node was the primary one.
            if (isPrimary(key)) setPrimary(null);
            this._nkdPanel?.destroy();
            popups.get(key)?.destroy();
            popups.delete(key);
        };
    },

    // Restore primary + load-target styles after graph load (IDs are stable now).
    afterConfigureGraph() {
        const p = adoptMark(NODE_TYPE, "nkdPrimary");
        primaryNodeId = p ? String(p.id) : null;
        if (p) { applyPrimaryStyle(p, true); p.setDirtyCanvas(true, true); }
        const t = adoptMark("LoadImage", "nkdLoadTarget");
        loadTargetId = t ? String(t.id) : null;
        if (t) { applyLoadTargetStyle(t, true); t.setDirtyCanvas(true, true); }
    },

    getNodeMenuItems(node) {
        if (node.comfyClass === "LoadImage") {
            return [{
                content: isLoadTarget(node.id) ? "◎ Unset NKD image target" : "◎ Set as NKD image target",
                callback: () => setLoadTarget(isLoadTarget(node.id) ? null : node.id),
            }];
        }
        if (node.comfyClass !== NODE_TYPE) return [];
        return [
            {
                content: "↗ Open Viewer",
                callback: () => openViewer(node),
            },
            {
                content: "⧉ Copy Image",
                callback: () => {
                    const p = getPopup(String(node.id));
                    p.ensureCurrent();
                    copyImageToClipboard(p.currentUrl);
                },
            },
            {
                content: "💾 Save to project",
                callback: () => void saveImage(getPopup(String(node.id)), node),
            },
            {
                content: "⤓ Download a copy",
                callback: () => downloadImage(getPopup(String(node.id))),
            },
            {
                content: isPrimary(node.id) ? "★ Unset Primary" : "☆ Set as Primary",
                callback: () => {
                    setPrimary(isPrimary(node.id) ? null : node.id);
                },
            },
        ];
    },
});


// ── NKDReferenceImage tint ──────────────────────────────────────────────────────
// Colour the Reference node by what's wired into its MultiType input, mirroring
// the Mask Painter's green-when-masked cue: IMAGE → blue, MASK → green. The type
// is read from the connected link and cached in _nkdRefKind so onDrawBackground
// can re-assert it cheaply (themes/other extensions overwrite node.color).
const _REF_TYPE      = "NKDReferenceImage";
const _REF_IMG_COLOR = "#1e3a5a", _REF_IMG_BG = "#0f1f30"; // blue  = image
const _REF_MSK_COLOR = "#1e3a1e", _REF_MSK_BG = "#0f1f0f"; // green = mask

function _refConnectedType(node) {
    const inp = node.inputs?.[0];
    if (!inp || inp.link == null) return null;
    const t = node.graph?.getLink(inp.link)?.type;
    return typeof t === "string" ? t.toUpperCase() : null;
}

function _applyRefColor(node) {
    const t = _refConnectedType(node);
    if (t === "MASK")       { node.color = _REF_MSK_COLOR; node.bgcolor = _REF_MSK_BG; node._nkdRefKind = "MASK"; }
    else if (t === "IMAGE") { node.color = _REF_IMG_COLOR; node.bgcolor = _REF_IMG_BG; node._nkdRefKind = "IMAGE"; }
    else                    { delete node.color; delete node.bgcolor; node._nkdRefKind = null; }
    node.setDirtyCanvas?.(true, false);
}

app.registerExtension({
    name: "NKD.ReferenceColor",

    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== _REF_TYPE) return;

        const origCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            origCreated?.apply(this, arguments);
            _applyRefColor(this);
        };

        const origConn = nodeType.prototype.onConnectionsChange;
        nodeType.prototype.onConnectionsChange = function () {
            origConn?.apply(this, arguments);
            _applyRefColor(this);
        };

        // Re-assert the cached tint on draw WITHOUT recomputing or dirtying the
        // canvas (that would loop) — same pattern as the Mask Painter.
        const origDrawBg = nodeType.prototype.onDrawBackground;
        nodeType.prototype.onDrawBackground = function (ctx, canvas) {
            origDrawBg?.call(this, ctx, canvas);
            if (this._nkdRefKind === "MASK") {
                if (this.color   !== _REF_MSK_COLOR) this.color   = _REF_MSK_COLOR;
                if (this.bgcolor !== _REF_MSK_BG)    this.bgcolor = _REF_MSK_BG;
            } else if (this._nkdRefKind === "IMAGE") {
                if (this.color   !== _REF_IMG_COLOR) this.color   = _REF_IMG_COLOR;
                if (this.bgcolor !== _REF_IMG_BG)    this.bgcolor = _REF_IMG_BG;
            }
        };
    },

    // Colour nodes restored from a saved workflow (links are resolved by now).
    afterConfigureGraph() {
        for (const node of app.graph?._nodes ?? []) {
            if (node.comfyClass === _REF_TYPE) _applyRefColor(node);
        }
    },
});
