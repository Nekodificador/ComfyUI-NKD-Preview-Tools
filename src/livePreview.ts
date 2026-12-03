/**
 * 😺NKD Live Preview — the browser half, shared by BOTH viewers.
 *
 * The relay (nkd_live_preview.py) renders each sampling step on the server and pushes a
 * small `nkd-live-preview` event; the bytes stay there and load by URL. Nothing here draws a
 * viewer of its own: the Popup Preview (stills) and the Video Viewer (clips) subscribe,
 * and each takes only the relays UPSTREAM of itself — a graph walk, not a channel name,
 * so two stages land in the final viewer with nothing to type and nothing to mistype.
 *
 * Media goes by server URL, never blob:/data:, because the same element may be living in
 * a Document PiP window, where a blob URL minted by the main page does not resolve.
 */
import { api, app } from "./comfyRuntime";

export interface RelayStep {
  relay: string; run: number; step: number; total: number;
  sigma: number | null; delta: number | null;
  step_ms: number | null; avg_step_ms: number | null; preview_ms: number;
  w: number; h: number; mime: string; mode: string; audio: boolean; fps: number | null;
}

export interface RelayFeed {
  key: string;
  run: number;
  total: number;
  sigmas: number[];
  dbCurve: (number | null)[] | null;
  segmentStarts: number[];
  steps: Map<number, RelayStep>;
  latest: number;          // last step received, 0 = none yet this run
  done: boolean;           // the prompt finished (or failed): no more steps coming
}

type Listener = (feed: RelayFeed, step: RelayStep | null) => void;

const feeds = new Map<string, RelayFeed>();
const listeners = new Set<Listener>();

export function onRelay(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emit(feed: RelayFeed, step: RelayStep | null): void {
  for (const fn of listeners) {
    try { fn(feed, step); } catch (e) { console.error("[NKD Relay]", e); }
  }
}

api.addEventListener("nkd-live-preview", (e: any) => {
  const d = e.detail;
  if (!d?.relay) return;
  if (Array.isArray(d.sigmas)) {
    // A boundary: a fresh run, or one more segment of a RES4LYF chain on the same run.
    let feed = feeds.get(d.relay);
    if (!feed || d.reset || feed.run !== d.run) {
      feed = { key: d.relay, run: d.run, total: d.total, sigmas: d.sigmas, dbCurve: d.db_curve ?? null,
               segmentStarts: [], steps: new Map(), latest: 0, done: false };
      feeds.set(d.relay, feed);
    } else {
      feed.sigmas = d.sigmas;
      feed.total = d.total;
      if (d.db_curve) feed.dbCurve = d.db_curve;
      if (d.segment_start > 0) feed.segmentStarts.push(d.segment_start);
    }
    emit(feed, null);
    return;
  }
  if (typeof d.step !== "number") return;
  const feed = feeds.get(d.relay);
  if (!feed || feed.run !== d.run) return;
  feed.steps.set(d.step, d as RelayStep);
  feed.latest = d.step;
  emit(feed, d as RelayStep);
});

const finish = () => {
  for (const f of feeds.values()) if (!f.done) { f.done = true; emit(f, null); }
};
api.addEventListener("execution_success", finish);
api.addEventListener("execution_error", finish);
api.addEventListener("execution_interrupted", finish);

export function relayMediaUrl(feed: RelayFeed, step: number, kind: "video" | "audio" = "video"): string {
  const q = `relay=${encodeURIComponent(feed.key)}&run=${feed.run}&step=${step}&kind=${kind}`;
  return api.apiURL(`/nkd/live-preview/media?${q}`);
}

const isRelay = (n: any) => n?.comfyClass === "NKDLivePreview" || n?.type === "NKDLivePreview";

/** Relays anywhere inside a subgraph node (nested ones included). */
function relaysInside(n: any, out: string[], depth = 0): void {
  for (const inner of n?.subgraph?.nodes ?? n?.subgraph?._nodes ?? []) {
    if (isRelay(inner)) out.push(String(inner.id));
    else if (depth < 4) relaysInside(inner, out, depth + 1);
  }
}

/**
 * Ids of every NKD Live Preview feeding into `node`, nearest first.
 *
 * Real graphs are not one cable from the relay to the viewer: Neko's video workflows carry
 * the model through KJ Set/Get pairs (no link between them — matched by NAME) and wrap
 * stages in subgraphs. So a Get jumps to its Set, and a subgraph node is searched inside.
 */
export function relaysUpstream(node: any): string[] {
  const graph = node?.graph ?? app.graph;
  const out: string[] = [];
  const seen = new Set<any>();
  const queue = [node];
  while (queue.length && seen.size < 400) {
    const n = queue.shift();
    if (!n || seen.has(n)) continue;
    seen.add(n);
    if (n !== node && isRelay(n)) out.push(String(n.id));
    if (n !== node && n.subgraph) relaysInside(n, out);
    if (n.type === "GetNode") {
      const name = n.widgets?.[0]?.value;
      const set = (graph._nodes ?? graph.nodes ?? []).find(
        (s: any) => s.type === "SetNode" && s.widgets?.[0]?.value === name);
      if (set) queue.push(set);
    }
    for (const input of n.inputs ?? []) {
      if (input?.link == null) continue;
      const link = graph.getLink?.(input.link) ?? graph.links?.[input.link];
      const up = link && graph.getNodeById(link.origin_id);
      if (up && !seen.has(up)) queue.push(up);
    }
  }
  return out;
}

/**
 * Does an event from relay `key` belong to a viewer that found `ids` upstream?
 *
 * Nothing found is not "no relay": a link the walk cannot follow (a reroute pack, a graph
 * boundary it does not cross) would leave the viewer blank — and with the core preview
 * suppressed by the relay, blank means no preview at all. So then it takes any relay.
 * ponytail: inside a subgraph the server reports a composite id ("12:7") while the walk
 * sees the local one ("7"), so a suffix match.
 */
export function relayMatches(key: string, ids: string[]): boolean {
  if (!ids.length) return true;
  return ids.some((id) => key === id || key.endsWith(":" + id));
}

// ── The step graph: σ line, Δ bars, the current and the picked step ─────────────────────

const SIGMA = "#d0d0d0", DB = "rgb(120,200,220)", PICK = "#4ab4ff";

/** Step (1-based) under x, or null when the feed has no steps to point at. */
export function stepAtX(feed: RelayFeed, x: number, w: number): number | null {
  if (feed.total < 1) return null;
  return Math.max(1, Math.min(feed.total, Math.round((x / Math.max(1, w)) * feed.total)));
}

export function drawSteps(ctx: CanvasRenderingContext2D, w: number, h: number, feed: RelayFeed,
                          picked: number | null): void {
  ctx.fillStyle = "#111318";
  ctx.fillRect(0, 0, w, h);
  const n = feed.total;
  if (n < 1) return;
  const X = (s: number) => (s / n) * w;        // boundary s sits at x = s/n
  // Δ: one bar per received step, scaled to the largest so far — leaving out step 1, which
  // is measured against the raw noise and is always an order of magnitude above the rest
  // (it flattened every other bar to a line). Its own bar just clips at the top.
  let dMax = 0;
  for (const st of feed.steps.values()) {
    if (st.delta != null && (st.step > 1 || feed.steps.size === 1)) dMax = Math.max(dMax, st.delta);
  }
  const bw = Math.max(1, w / n - 1);
  ctx.fillStyle = "rgba(230,126,34,0.55)";
  for (const st of feed.steps.values()) {
    if (st.delta == null || dMax <= 0) continue;
    const bh = Math.min(1, st.delta / dMax) * (h - 4);
    ctx.fillRect(X(st.step - 1), h - bh, bw, bh);
  }
  // σ over the boundaries, normalised to the first one.
  const s0 = feed.sigmas.find((s) => s > 0) || 1;
  const line = (vals: (number | null)[], color: string, top: number) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    let pen = false;
    vals.forEach((v, i) => {
      if (v == null || !Number.isFinite(v)) { pen = false; return; }
      const y = h - 2 - (Math.min(v, top) / top) * (h - 4);
      if (pen) ctx.lineTo(X(i), y); else ctx.moveTo(X(i), y);
      pen = true;
    });
    ctx.stroke();
  };
  line(feed.sigmas, SIGMA, s0);
  if (feed.dbCurve) {
    const top = Math.max(1e-6, ...feed.dbCurve.filter((v): v is number => v != null));
    line(feed.dbCurve, DB, top);
  }
  ctx.fillStyle = "rgba(255,255,255,0.25)";
  for (const s of feed.segmentStarts) ctx.fillRect(Math.round(X(s)), 0, 1, h);
  // Progress, then the picked step on top.
  ctx.fillStyle = "rgba(74,180,255,0.12)";
  ctx.fillRect(0, 0, X(feed.latest), h);
  if (picked != null) {
    ctx.fillStyle = PICK;
    ctx.fillRect(Math.round(X(picked - 0.5)) - 1, 0, 2, h);
  }
}

export function stepText(feed: RelayFeed, st: RelayStep | undefined, live: boolean): string {
  if (!st) return live ? "LIVE · waiting for step 1" : "no steps";
  const parts = [`${live ? "LIVE · " : ""}step ${st.step}/${st.total}`];
  if (st.sigma != null) parts.push(`σ ${st.sigma.toFixed(3)}`);
  if (st.avg_step_ms != null) {
    parts.push(`${(st.avg_step_ms / 1000).toFixed(2)} s/step`);
    if (live) parts.push(`ETA ${(Math.max(0, st.total - st.step) * st.avg_step_ms / 1000).toFixed(0)} s`);
  }
  parts.push(`+${Math.round(st.preview_ms)} ms ${st.mode}`);
  return parts.join(" · ");
}
