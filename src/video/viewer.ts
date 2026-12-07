/**
 * 😺NKD Video Viewer — the viewer.
 *
 * Built on ONE `<video>`, so the native element does the work it is good at: `loop` is an
 * attribute, shuttle is `playbackRate`, full screen is `requestFullscreen`, saving is a
 * download link. The timeline's `Transport` is deliberately NOT reused - it exists to hold
 * several clips against a shared clock with no single element to follow, which is the
 * opposite of the situation here.
 *
 * The file is served RAW through `/view` (Range supported), and the encoder writes mp4 with
 * `faststart`, so seeking is instant instead of waiting on a full download. That pair is the
 * whole reason this can be scrubbed when Video Helper Suite's preview cannot.
 */
import { api } from "../comfyRuntime";
import { type MediaRef, ensureThumbnails, thumbnailAt, viewUrl } from "../timeline/media";
import { type Popout, openPopout } from "./popout";
import { projectChip, shareCopy } from "../projects";
import { trackedChip } from "../labels";
import { type RelayFeed, type RelayStep, drawSteps, relayMediaUrl, stepAtX, stepText } from "../livePreview";

export type CompareMode = "off" | "wipe" | "difference" | "over" | "sheet";
/** always: sound on. hover: only while the pointer is over the viewer (the default — a
 *  graph with several looping viewers would otherwise talk over itself). muted: never. */
export type SoundMode = "always" | "hover" | "muted";
const SOUND_ORDER: SoundMode[] = ["hover", "always", "muted"];
const SOUND_UI: Record<SoundMode, [string, string]> = {
  hover: ["pi pi-volume-down", "Sound only while the pointer is over the viewer — click: always on"],
  always: ["pi pi-volume-up", "Sound always on — click: muted"],
  muted: ["pi pi-volume-off", "Muted — click: sound only on hover"],
};
const COMPARE_ORDER: CompareMode[] = ["off", "wipe", "difference", "over", "sheet"];
/** Blend modes for "over": the CSS names, which are also what a compositor calls them. */
const OVER_BLENDS = ["normal", "screen", "multiply", "overlay", "soft-light", "difference", "lighten", "darken"];

/**
 * How far the reference may drift from the current clip before it is nudged.
 *
 * Two `<video>` elements never play in lockstep, and correcting every frame is what makes a
 * preview stutter - an h264 seek costs far more than decoding forward. Same threshold and
 * same reasoning as `followPlayback` in the timeline's media layer.
 *
 * Matched by TIME, never by frame: the reference may well have been rendered at another
 * frame rate, and frame 40 of a 30 fps take is not frame 40 of a 24 fps one.
 */
const REF_DRIFT_S = 0.25;

export interface VideoInfo {
  fps: number;
  frame_count: number;
  width: number;
  height: number;
  /** What the browser can do with the file: a seekable <video>, a still <img> that
   *  animates, or nothing at all (h265, ProRes, a PNG sequence) - in which case the
   *  backend wrote a poster frame and `filename` points at that instead. */
  preview: "video" | "image" | "none";
  /** MIME + codec string to ask `canPlayType` about, when `preview` is "video". */
  mime?: string | null;
  /** Fallback still (in temp/), when the browser cannot play the render. */
  poster?: MediaRef | null;
  format: string;
  size: number;
  /** Absolute path on the server, for the copy button. */
  path?: string;
  /** The version `auto`/`manual` actually used, when versioning is on. */
  version?: number | null;
  /** The reference WIRED into the node, already encoded to something seekable. Absent
   *  when nothing is connected, in which case the global slot stands in. */
  reference?: MediaRef | null;
  /** C and D of the side-by-side mosaic, null where not wired. */
  compare?: (MediaRef | null)[];
  /** The `_labeled` review copy (always h264/mp4), when any widgets are tracked. */
  labeled?: MediaRef | null;
  /** What the player plays instead of the render: the whole clip while a trim is set,
   *  or a transparent vp9 copy where the format can't show alpha. */
  player?: MediaRef | null;
  /** The player copy carries alpha: show it over a checkerboard. */
  transparent?: boolean;
  /** Frames written to disk; fewer than `frame_count` while a trim is set. */
  saved_frames?: number;
}

/** Canvas px around a trim bracket that grab it instead of seeking. */
const TRIM_HIT = 7;

const VP9 = 'video/webm; codecs="vp9"';

/** Tallest the picture is allowed to get, in logical px. Widening the node must NOT grow
 *  the monitor - same reasoning, and same number, as the timeline's preview. */
const PREVIEW_MAX_H = 260;
const SCRUB_H = 44;
/** L and J step through these, the way every NLE shuttles. */
const SHUTTLE = [1, 2, 4, 8];

const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K, cls?: string, parent?: HTMLElement,
): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  parent?.appendChild(node);
  return node;
};

/** What each bar button says in full screen, where the bar becomes a labelled panel on top.
 *  Keyed by its icon; the key is the shortcut, when it has one. */
const FS_LABELS: Record<string, [string, string?]> = {
  "pi-play": ["Play", "Space"], "pi-step-backward": ["Prev", "←"], "pi-step-forward": ["Next", "→"],
  "pi-replay": ["Loop"], "pi-volume-down": ["Sound"], "pi-window-maximize": ["Exit", "Esc"],
  "pi-external-link": ["Float"], "pi-arrows-h": ["Compare", "C"], "pi-hashtag": ["Counter"],
  "pi-info-circle": ["Tags"], "pi-bookmark": ["Use as ref"], "pi-tag": ["Labels"],
  "pi-chart-line": ["Steps"], "pi-download": ["Save", "⇧ as seen"], "pi-share-alt": ["Share"],
};

/** Every shortcut of the viewer, for the "?" panel shown in full screen. */
const SHORTCUTS: [string, string][] = [
  ["Space", "play / pause"], ["← →", "one frame (Shift: 10)"], ["J K L", "shuttle back / stop / forward"],
  ["Home End", "first / last frame"], ["I O", "in / out of the saved stretch"],
  ["C", "compare mode: wipe, difference, over, side by side"], ["B (hold)", "the reference whole"],
  ["drag", "move the wipe"], ["F / Esc", "full screen / leave it"],
  ["Ctrl+click", "pin a pixel"], ["Ctrl+Shift+drag", "pin the average of a box"],
  ["Ctrl+right-click", "drop the pin"], ["Shift+click Save", "the clip as you see it (mp4)"],
];

/** Icons PrimeIcons has no good glyph for, drawn in place (same drawings as the Popup).
 *  The <i> keeps its pi- class, which FS_LABELS and byIcon key on. */
const DRAWN: Record<string, string> = {
  "pi-window-maximize": '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 9L4 4M4 4v5M4 4h5M15 9l5-5M20 4v5M20 4h-5M9 15l-5 5M4 20v-5M4 20h5M15 15l5 5M20 20v-5M20 20h-5"/></svg>',
  "pi-external-link": '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 9H3.5A1.5 1.5 0 0 0 2 10.5v8A1.5 1.5 0 0 0 3.5 20h10a1.5 1.5 0 0 0 1.5-1.5V15" opacity=".55"/><rect x="9" y="4" width="13" height="10" rx="1.5"/><path d="M9 7.5h13"/></svg>',
  "pi-arrows-h": '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M5 4h7v16H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z" fill="currentColor" fill-opacity=".55" stroke="none"/><path d="M12 2v20"/></svg>',
  "pi-hashtag": '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1.5" y="6" width="21" height="12" rx="2"/><text x="12" y="15" font-size="7.5" text-anchor="middle" font-weight="700" fill="currentColor" stroke="none" font-family="ui-monospace,monospace">1001</text></svg>',
  "pi-bookmark": '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12h6.5M6 9l3 3-3 3"/><rect x="11" y="4" width="11" height="16" rx="2"/><text x="16.5" y="15.5" font-size="8" text-anchor="middle" font-weight="700" fill="currentColor" stroke="none" font-family="system-ui,sans-serif">B</text></svg>',
};
function drawIcon(i: Element): void {
  const key = Array.from(i.classList).find((c) => c in DRAWN);
  i.classList.toggle("nkd-svg-i", !!key);
  i.innerHTML = key ? DRAWN[key] : "";
}

function button(parent: HTMLElement, icon: string, title: string,
                onClick: () => void): HTMLButtonElement {
  const b = el("button", "nkd-tl-btn", parent);
  b.title = title;
  drawIcon(b.appendChild(el("i", icon)));
  b.addEventListener("click", (e) => { e.stopPropagation(); onClick(); });
  return b;
}

const humanSize = (bytes: number): string =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;

export class VideoViewer {
  readonly root: HTMLElement;
  private readonly stage: HTMLElement;
  private readonly video: HTMLVideoElement;
  private readonly still: HTMLImageElement;   // GIF has no seekable stream; show it as-is
  private readonly scrub: HTMLCanvasElement;
  private readonly status: HTMLElement;
  private readonly bar: HTMLElement;
  private readonly playBtn: HTMLButtonElement;
  private readonly loopBtn: HTMLButtonElement;
  private readonly muteBtn: HTMLButtonElement;
  private sound: SoundMode = "hover";
  private hovering = false;
  private readonly link: HTMLAnchorElement;
  private readonly pathLine: HTMLElement;
  private readonly chip: { el: HTMLElement; destroy: () => void };
  private readonly labelsChip: { el: HTMLElement; destroy: () => void };

  private ref: MediaRef | null = null;
  /** What the stage is actually showing: the render, or the `_labeled` review copy. The
   *  download link and the path line stay on `ref` — the labeled copy is display only. */
  private shown: MediaRef | null = null;
  private info: VideoInfo | null = null;
  private raf = 0;
  private dragging = false;
  /** Coalesced seek target in seconds, -1 when nothing is pending. See `applySeek`. */
  private want = -1;
  private seeking = false;
  private guard = 0;
  /** Pre-rendered filmstrip. Only the playhead moves while scrubbing, so rebuilding the
   *  strip on every pointermove is pure waste - and it is the expensive half of a draw. */
  private strip = document.createElement("canvas");
  private stripKey = "";
  /** The before/after layer: a second `<video>` stacked over the first. */
  private readonly refVideo: HTMLVideoElement;
  private readonly divider: HTMLElement;
  /** Which clip is which: a tag on each side of the compare (name · size · length). */
  private readonly tagA: HTMLElement;
  private readonly tagB: HTMLElement;
  private showTags = false;
  /** Pixel readout under the pointer, and the sample pinned with Ctrl+click /
   *  Ctrl+Shift+drag (Nuke's samplers). */
  private readonly pxLine: HTMLElement;
  private readonly pinLine: HTMLElement;
  private readonly dims: HTMLElement;
  private readonly region: HTMLElement;
  private readonly pxCanvas = document.createElement("canvas");
  /** VFX numbering: the number the FIRST frame shows (1001 in a VFX shot), set for every
   *  viewer in Settings → NKD. Display only — trim, seeks and saves stay 0-based. */
  firstFrame = 0;
  private readonly frameInput: HTMLInputElement;
  /** Big frame counter over the picture, for checking cadence by eye. */
  private showCounter = false;
  private readonly counter: HTMLElement;
  private readonly counterBtn: HTMLButtonElement;
  private readonly tagsBtn: HTMLButtonElement;
  /** Names the render ("a") and the reference ("b") the way the graph does; set by the
   *  node, which is the one that can see its own wiring. */
  nameOf: ((side: "a" | "b" | "c" | "d") => string | null) | null = null;
  /** C and D: two more takes, only on screen in the side-by-side mosaic (2×2). */
  private readonly extras: { video: HTMLVideoElement; tag: HTMLElement; side: "c" | "d" }[];
  private readonly compareBtn: HTMLButtonElement;
  private readonly fsBtn: HTMLButtonElement;
  private compare: CompareMode = "off";
  /** "over": B laid on A with a blend mode and an opacity, the onion skin. */
  private overBlend = "normal";
  private overOpacity = 0.5;
  private readonly overCtl: HTMLElement;
  private readonly overSel: HTMLSelectElement;
  private readonly overRange: HTMLInputElement;
  private wipe = 0.5;                    // 0..1, how much of the reference is showing
  private holding = false;               // hold B: reference full-frame
  private hasRef = false;
  /** The reference wired into the node. It BEATS the global slot: a connection is a
   *  statement about this node, the slot is whatever happened to run last. */
  private wired: MediaRef | null = null;
  /** Bound once so it can be removed again: a viewer deleted from the graph must not keep
   *  answering the api's events. */
  private readonly onPromptDone = () => { if (!this.wired) void this.loadReference(); };
  private popout: Popout | null = null;
  /** Showing the `_labeled` review copy instead of the clean render. Display only: the
   *  download button and the path line keep pointing at the render. */
  private showLabels = false;
  private labelsBtn: HTMLButtonElement;
  /** In/out frames of the stretch that gets SAVED (inclusive); -1 out = the last frame.
   *  Stored in the node's hidden `trim` widget: it changes what is written to disk. */
  private trimIn = 0;
  private trimOut = -1;
  private trimDrag: "in" | "out" | null = null;

  // NKD Live Preview: the steps of the run that is producing (or produced) this render.
  // In "steps view" the scrub bar becomes the σ/Δ graph and the stage shows a step's
  // preview; leaving it puts the render back. Nothing here survives a reload: the relay's
  // bytes live in server memory for the current run only.
  private relay: RelayFeed | null = null;
  private stepsView = false;
  private picked: number | null = null;      // a step chosen on the graph; null = follow live
  /** `run:step` on screen. Compared instead of `.src`, which reads back ABSOLUTE while the
   *  relay URL is relative — so it never matched and every pointermove reloaded the clip. */
  private shownStep = "";
  private readonly stepsBtn: HTMLButtonElement;
  /** The AV models' sound, decoded per step and played beside the clip. */
  private readonly relayAudio: HTMLAudioElement;
  /** Called with the `trim` widget's new value, "" when every frame is kept. */
  onTrim: ((value: string) => void) | null = null;
  /** Persisted on the node, not in a widget: what the viewer is doing does not change what
   *  the graph produces, and an input would re-encode the video on every toggle. */
  onState: ((s: { loop: boolean; sound: SoundMode; compare: CompareMode;
                  wipe: number; labels?: boolean; tags?: boolean;
                  counter?: boolean; overBlend?: string; overOpacity?: number }) => void) | null = null;
  onHeightChange: (() => void) | null = null;

  constructor(state?: { loop?: boolean; muted?: boolean; sound?: SoundMode; compare?: CompareMode;
                        wipe?: number; labels?: boolean; tags?: boolean;
                        counter?: boolean }) {
    this.root = el("div", "nkd-tl nkd-vid");
    this.root.tabIndex = 0;                    // keys only while the viewer has focus

    this.stage = el("div", "nkd-vid-stage", this.root);
    this.video = el("video", "nkd-vid-el", this.stage);
    this.video.playsInline = true;
    this.video.preload = "auto";
    this.video.loop = state?.loop !== false;   // a preview loops by default
    // `muted` is the old boolean state: a viewer saved muted stays muted.
    this.sound = state?.sound && SOUND_ORDER.includes(state.sound) ? state.sound
      : state?.muted ? "muted" : "hover";
    this.still = el("img", "nkd-vid-el", this.stage);
    this.still.style.display = "none";
    this.relayAudio = el("audio", "", this.stage);
    this.relayAudio.loop = true;
    this.relayAudio.style.display = "none";

    // The reference sits ON TOP and is clipped back, so the wipe reads left-to-right as
    // before → after, which is the way every A/B slider in the world works.
    this.refVideo = el("video", "nkd-vid-el nkd-vid-ref", this.stage);
    this.refVideo.playsInline = true;
    this.refVideo.muted = true;          // the mix you judge is the current clip's
    this.refVideo.preload = "auto";
    this.extras = (["c", "d"] as const).map((side) => {
      const video = el("video", `nkd-vid-el nkd-vid-ref nkd-vid-${side}`, this.stage);
      Object.assign(video, { playsInline: true, muted: true, preload: "auto" });
      video.style.display = "none";
      return { video, side, tag: el("div", `nkd-vid-tag nkd-vid-tag-${side}`, this.stage) };
    });
    this.divider = el("div", "nkd-vid-divider", this.stage);
    this.tagA = el("div", "nkd-vid-tag", this.stage);
    this.tagB = el("div", "nkd-vid-tag nkd-vid-tag-b", this.stage);
    this.region = el("div", "nkd-vid-region", this.stage);
    // Top-left, as in the Popup Preview: "?" with the shortcuts, then the picture's size and
    // the pixel under the pointer.
    const help = el("div", "nkd-vid-help", this.stage);
    help.appendChild(el("i", "pi pi-question"));
    const sheet = el("div", "nkd-vid-help-panel", help);
    for (const [k, what] of SHORTCUTS) {
      const row = el("div", "", sheet);
      el("kbd", "", row).textContent = k;
      row.append(what);
    }
    const info = el("div", "nkd-vid-info", this.stage);
    this.dims = el("span", "", info);
    this.pxLine = el("span", "nkd-vid-px", info);
    this.pinLine = el("span", "nkd-vid-pin", info);
    this.counter = el("div", "nkd-vid-counter", this.stage);
    this.showCounter = !!state?.counter;
    this.showTags = !!state?.tags;
    this.compare = state?.compare ?? "off";
    if (typeof state?.wipe === "number") this.wipe = state.wipe;

    this.scrub = el("canvas", "nkd-vid-scrub", this.root);

    const bar = this.bar = el("div", "nkd-tl-bar nkd-vid-bar", this.root);
    this.playBtn = button(bar, "pi pi-play", "Play / pause (Space)", () => this.toggle());
    button(bar, "pi pi-step-backward", "Previous frame (←)", () => this.step(-1));
    button(bar, "pi pi-step-forward", "Next frame (→)", () => this.step(1));
    this.loopBtn = button(bar, "pi pi-replay", "Loop", () => {
      this.video.loop = !this.video.loop;
      this.syncButtons();
      this.pushState();
    });
    this.muteBtn = button(bar, "pi pi-volume-down", "Sound", () => {
      this.sound = SOUND_ORDER[(SOUND_ORDER.indexOf(this.sound) + 1) % SOUND_ORDER.length];
      this.applySound();
      this.syncButtons();
      this.pushState();
    });
    this.fsBtn = button(bar, "pi pi-window-maximize", "Full screen (F)", () => this.toggleFullscreen());
    button(bar, "pi pi-external-link",
      "Float in its own window — drag it to a second monitor",
      () => void this.togglePopout());
    this.compareBtn = button(bar, "pi pi-arrows-h",
      "Compare against the reference: off / wipe / difference / over / side by side (C). "
      + "Hold B to see it whole.",
      () => this.cycleCompare());
    // Over's own controls, only shown in that mode.
    this.overCtl = el("span", "nkd-vid-over", bar);
    this.overSel = el("select", "nkd-vid-over-sel", this.overCtl);
    this.overSel.title = "How the reference is laid over the render";
    for (const b of OVER_BLENDS) this.overSel.add(new Option(b, b));
    this.overRange = el("input", "nkd-vid-over-op", this.overCtl);
    Object.assign(this.overRange, { type: "range", min: "0", max: "100", title: "Reference opacity" });
    this.overSel.addEventListener("change", () => { this.overBlend = this.overSel.value; this.applyCompare(); this.pushState(); });
    this.overRange.addEventListener("input", () => { this.overOpacity = +this.overRange.value / 100; this.applyCompare(); });
    this.overRange.addEventListener("change", () => this.pushState());
    this.counterBtn = button(bar, "pi pi-hashtag",
      "Big frame counter over the picture, to check the cadence by eye", () => {
        this.showCounter = !this.showCounter;
        this.draw();
        this.pushState();
      });
    this.tagsBtn = button(bar, "pi pi-info-circle",
      "Name each side: which clip it is, its size and its length", () => {
        this.showTags = !this.showTags;
        this.syncTags();
        this.pushState();
      });
    button(bar, "pi pi-bookmark", "Use this render as the reference", () => {
      void this.setAsReference();
    });
    this.showLabels = !!state?.labels;
    this.labelsBtn = button(bar, "pi pi-tag",
      "Show the labeled review copy (tracked widget values burned in)", () => {
        this.showLabels = !this.showLabels;
        this.pushState();
        if (this.ref && this.info) this.setSource(this.ref, this.info);
      });
    this.labelsBtn.style.display = "none";   // only drawn once a labeled copy exists
    this.stepsBtn = button(bar, "pi pi-chart-line",
      "Sampling steps (NKD Live Preview): the graph shows σ and how much each step changed " +
      "the image (Δ); click or drag it to see that step. Esc goes back to the render.",
      () => this.setStepsView(!this.stepsView));
    this.stepsBtn.style.display = "none";    // only once a relay upstream has reported
    // A real <a download>: no fetch, no blob, and the browser's own save dialog.
    this.link = el("a", "nkd-tl-btn", bar);
    this.link.title = "Save a copy — Shift+click: save the clip as you see it (compare, tags, counter)";
    this.link.appendChild(el("i", "pi pi-download"));
    this.link.addEventListener("click", (e) => {
      if (!e.shiftKey) return;           // a plain click downloads the render, as always
      e.preventDefault();
      e.stopPropagation();
      void this.saveView();
    });
    button(bar, "pi pi-share-alt", "Save a copy without the workflow inside (_share), to post it",
      () => void this.shareClean());
    this.chip = projectChip(bar);
    // Every mark in the graph, listed here so untracking never means hunting the node.
    this.labelsChip = trackedChip(bar);

    // Type a frame number and press Enter to go there — in the numbering on screen.
    this.frameInput = el("input", "nkd-vid-frame", bar);
    this.frameInput.title = "Current frame — type one and press Enter to jump";
    this.frameInput.addEventListener("keydown", (e) => {
      e.stopPropagation();          // digits are the viewer's, not the graph's
      if (e.key === "Enter") {
        const n = parseInt(this.frameInput.value, 10);
        if (Number.isFinite(n)) { this.video.pause(); this.seekFrame(n - this.firstFrame); }
        this.frameInput.blur();
      } else if (e.key === "Escape") this.frameInput.blur();
    });
    this.frameInput.addEventListener("blur", () => this.draw());
    bar.insertBefore(this.frameInput, this.loopBtn);   // beside the frame-step buttons
    // Full screen turns the bar into a labelled panel on top (CSS): name + key per button,
    // and a "?" with every shortcut. Off full screen the labels stay hidden: the node is small.
    for (const b of Array.from(bar.children) as HTMLElement[]) {
      const icon = b.querySelector("i")?.className.split(" ").find((c) => c in FS_LABELS);
      if (!icon) continue;
      const [name, key] = FS_LABELS[icon];
      const lbl = el("span", "nkd-vid-lbl", b);
      lbl.textContent = name;
      if (key) el("kbd", "", lbl).textContent = key;
    }
    // Islands, as in the Popup Preview: what plays, what is compared, how it is seen, and
    // what is written out. Built from the buttons above, so their order there stays free.
    const island = (cls: string, ...items: (Element | null | undefined)[]) => {
      const box = el("span", `nkd-vid-island ${cls}`, bar);
      for (const it of items) if (it) box.appendChild(it);
      return box;
    };
    const byIcon = (icon: string) => bar.querySelector(`:scope > * > i.${icon}`)?.parentElement;
    island("nkd-vid-island-play", this.playBtn, byIcon("pi-step-backward"), byIcon("pi-step-forward"),
      this.frameInput, this.loopBtn, this.muteBtn);
    island("nkd-vid-island-cmp", this.compareBtn, this.overCtl, this.tagsBtn, byIcon("pi-bookmark"),
      this.labelsBtn, this.stepsBtn);
    island("nkd-vid-island-view", this.counterBtn, byIcon("pi-window-maximize"), byIcon("pi-external-link"));
    island("nkd-vid-island-out", this.link, byIcon("pi-share-alt"), this.chip.el, this.labelsChip.el);
    this.status = el("div", "nkd-tl-status", bar);
    this.status.textContent = "no video yet";

    // Where it actually landed. A token/version scheme you cannot see the result of is just
    // guesswork, and the version is only decided at execute time (by scanning the folder),
    // so this is the only honest moment to show it.
    this.pathLine = el("div", "nkd-vid-path", this.root);
    this.pathLine.title = "Click to copy the full path";
    this.pathLine.addEventListener("click", () => {
      void navigator.clipboard?.writeText(this.pathLine.dataset.full || "");
      const was = this.pathLine.textContent;
      this.pathLine.textContent = "copied";
      window.setTimeout(() => { this.pathLine.textContent = was; }, 900);
    });

    this.applySound();
    this.syncButtons();
    // A compare mode restored from the workflow has to re-fetch the reference: the slot
    // lives on the server and survives nothing but the session.
    if (this.compare !== "off") void this.loadReference();
    else this.applyCompare();
    this.wire();
  }

  // ── Source ──────────────────────────────────────────────────────────────────

  setSource(ref: MediaRef, info: VideoInfo): void {
    // The render arrived (or is being put back): the steps' preview gives way to it.
    this.stepsView = false;
    this.shownStep = "";
    this.picked = null;
    this.stopRelayAudio();
    this.syncStepsBtn();
    this.ref = ref;
    this.info = info;
    this.dims.textContent = `${info.width} × ${info.height} px`;
    this.syncTags();
    this.stripKey = "";                 // a new source invalidates the cached filmstrip
    this.want = -1;
    this.seeking = false;
    window.clearTimeout(this.guard);
    const labeled = info.labeled ?? null;
    this.labelsBtn.style.display = labeled ? "" : "none";
    this.labelsBtn.classList.toggle("on", this.showLabels && !!labeled);
    // The player's own copy when the backend made one (the whole clip under a trim, or a
    // transparent vp9 one), as long as this browser decodes it. The labeled review copy
    // still wins when asked for.
    const player = info.player && (!info.transparent || this.video.canPlayType(VP9) !== "")
      ? info.player : null;
    this.shown = this.showLabels && labeled ? labeled : player ?? ref;
    this.stage.classList.toggle("nkd-vid-alpha", this.shown === player && !!info.transparent);
    const url = viewUrl(this.shown);
    this.link.href = viewUrl(ref);
    this.link.setAttribute("download", ref.filename);

    const aspect = info.width / Math.max(1, info.height);
    // aspect-ratio gives the height; the max-width cap is what stops a wide node from
    // growing the picture (and turning a portrait clip into a column).
    this.stage.style.aspectRatio = `${info.width} / ${info.height}`;
    this.stage.style.maxWidth = `${Math.round(PREVIEW_MAX_H * aspect)}px`;

    if (this.playable) {
      this.still.style.display = "none";
      this.video.style.display = "";
      if (this.video.src !== url) this.video.src = url;
      ensureThumbnails(this.shown, {
        fps: info.fps, frame_count: info.frame_count,
        duration: info.frame_count / Math.max(1e-6, info.fps),
        width: info.width, height: info.height,
      }, () => this.draw());
    } else {
      // Everything else is a still. A GIF or WebP animates on its own but has no seekable
      // stream, so it IS the file; ProRes, a PNG sequence - and h265 where this browser
      // will not decode it - have no viewable file at all, so the backend's poster stands
      // in. Either way the transport has nothing to drive, and saying so beats shipping a
      // scrub bar that silently does nothing.
      this.video.removeAttribute("src");
      this.video.load();
      this.video.style.display = "none";
      this.still.style.display = "";
      this.still.src = info.poster ? viewUrl(info.poster) : url;
    }
    // The path line and the download button always point at the RENDER, never at the
    // poster: the poster is a preview artefact, not the thing that was asked for.
    const shown = ref.filename;
    this.link.setAttribute("download", shown);
    const where = `${ref.type}/${ref.subfolder ? ref.subfolder + "/" : ""}${shown}`;
    this.pathLine.textContent = where;
    this.pathLine.dataset.full = info.path || where;
    this.syncButtons();
    this.draw();
    // A fresh render is the "after"; the reference may have been set since the last run.
    this.extras.forEach((x, i) => {
      const r = info.compare?.[i];
      if (r) { const url = viewUrl(r); if (x.video.src !== url) x.video.src = url; }
      else if (x.video.src) { x.video.removeAttribute("src"); x.video.load(); }
    });
    this.wired = info.reference ?? null;
    if (this.wired) this.showReference(this.wired);
    else if (this.compare !== "off") void this.loadReference();
    this.onHeightChange?.();
  }

  // ── NKD Live Preview ───────────────────────────────────────────────────────

  /** A relay upstream of this viewer reported: a new run/segment (`st` null) or a step. */
  relayUpdate(feed: RelayFeed, st: RelayStep | null): void {
    const fresh = this.relay !== feed;
    this.relay = feed;
    if (!feed.done && (fresh || st)) {
      // A run in flight takes over the viewer — that is the whole point of the relay. A step
      // picked on the previous run means nothing on this one.
      if (!this.stepsView || fresh) { this.stepsView = true; this.picked = null; }
      if (st && this.picked == null) this.showStep(st);
    }
    this.syncStepsBtn();
    this.draw();
  }

  private setStepsView(on: boolean): void {
    if (!this.relay) return;
    if (!on) {
      if (this.ref && this.info) this.setSource(this.ref, this.info);
      else { this.stepsView = false; this.draw(); }
      return;
    }
    this.stepsView = true;
    const st = this.relay.steps.get(this.picked ?? this.relay.latest);
    if (st) this.showStep(st);
    this.syncStepsBtn();
    this.draw();
  }

  private syncStepsBtn(): void {
    this.stepsBtn.style.display = this.relay ? "" : "none";
    this.stepsBtn.classList.toggle("on", this.stepsView);
  }

  private pickStep(step: number | null): void {
    if (!this.relay || step == null) return;
    this.picked = step;
    const st = this.relay.steps.get(step);
    if (st) this.showStep(st);
    this.draw();
  }

  private showStep(st: RelayStep): void {
    const feed = this.relay!;
    const id = `${feed.key}:${feed.run}:${st.step}`;
    if (id === this.shownStep) return;
    this.shownStep = id;
    const url = relayMediaUrl(feed, st.step);
    this.stage.style.aspectRatio = `${st.w} / ${Math.max(1, st.h)}`;
    this.stage.style.maxWidth = `${Math.round(PREVIEW_MAX_H * st.w / Math.max(1, st.h))}px`;
    if (st.mime.startsWith("video/")) {
      this.still.style.display = "none";
      this.video.style.display = "";
      this.video.src = url;
      void this.video.play().catch(() => { /* autoplay refused: the play button works */ });
    } else {
      // JPEG still or animated WebP: an <img> plays the WebP by itself.
      this.video.pause();
      this.video.style.display = "none";
      this.still.style.display = "";
      this.still.src = url;
    }
    // ponytail: the sound loops beside the clip, started together, not frame-locked —
    // close enough to judge a step; a shared clock if anyone needs lip-sync here.
    if (st.audio) {
      this.relayAudio.src = relayMediaUrl(feed, st.step, "audio");
      void this.relayAudio.play().catch(() => {});
    } else this.stopRelayAudio();
    this.onHeightChange?.();
  }

  /** What the sound mode means right now, on both the render and the relay's step audio. */
  private applySound(): void {
    const muted = this.sound === "muted" || (this.sound === "hover" && !this.hovering);
    this.video.muted = muted;
    this.relayAudio.muted = muted;
  }

  private stopRelayAudio(): void {
    if (!this.relayAudio?.src) return;
    this.relayAudio.pause();
    this.relayAudio.removeAttribute("src");
    this.relayAudio.load();
  }

  // ── Compare ─────────────────────────────────────────────────────────────────

  /** Point the "before" layer at a file. */
  private showReference(ref: MediaRef): void {
    const url = viewUrl(ref);
    if (this.refVideo.src !== url) this.refVideo.src = url;
    this.hasRef = true;
    this.applyCompare();
  }

  /** Fetch whatever the global reference slot currently points at. */
  async loadReference(): Promise<void> {
    // A wired reference wins, so this must never quietly replace it - every caller that
    // asks for a reference (restoring a saved compare mode, cycling C, holding B) comes
    // through here.
    if (this.wired) { this.showReference(this.wired); return; }
    try {
      const r = await api.fetchApi("/nkd/ref/get_video");
      if (!r.ok) { this.hasRef = false; this.applyCompare(); return; }
      this.showReference(await r.json());
      return;
    } catch {
      this.hasRef = false;
    }
    this.applyCompare();
  }

  /** Nominate the render on screen as the reference, so the next run can be wiped
   *  against it. Without this you would have to re-queue the graph through a Reference
   *  node just to nominate the thing you are already looking at. */
  async shareClean(): Promise<void> {
    if (!this.ref) return;
    try {
      const saved = await shareCopy(this.ref);
      this.flash(`share copy: ${saved.filename}`);
    } catch {
      this.flash("could not write the share copy");
    }
  }

  async setAsReference(): Promise<void> {
    if (!this.ref) return;
    try {
      await api.fetchApi("/nkd/ref/set_video", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(this.ref),
      });
      await this.loadReference();
      // The button still sets the GLOBAL slot, which other viewers read - but this one is
      // wired, so nothing here will change. Saying so beats a button that reports success
      // and visibly does nothing.
      this.flash(this.wired ? "set for other viewers (this one is wired)"
        : "reference set");
    } catch {
      this.flash("could not set reference");
    }
  }

  private cycleCompare(): void {
    const next = COMPARE_ORDER[(COMPARE_ORDER.indexOf(this.compare) + 1)
      % COMPARE_ORDER.length];
    this.compare = next;
    // A compare mode with nothing to compare against silently shows the render again,
    // which reads as a dead button - and the two ways to supply a reference are not
    // obvious, so name them both. The global slot only fills when an NKD Reference node
    // actually EXECUTES: running this node on its own (its own ▶) targets only this node,
    // so that branch never runs. Wiring `reference` is the answer in that case.
    const done = () => {
      this.applyCompare();
      if (next !== "off" && !this.hasRef) {
        this.flash("no reference — wire `reference`, or run an NKD Reference node");
      }
    };
    if (next !== "off" && !this.hasRef) void this.loadReference().then(done);
    else done();
    this.pushState();
  }

  private applyCompare(): void {
    const on = this.compare !== "off" && this.hasRef;
    const showing = on || (this.holding && this.hasRef);
    this.refVideo.style.display = showing ? "" : "none";
    const mode = this.holding ? "hold" : on ? this.compare : "off";
    this.refVideo.style.mixBlendMode = mode === "difference" ? "difference"
      : mode === "over" ? this.overBlend : "normal";
    this.refVideo.style.opacity = mode === "over" ? `${this.overOpacity}` : "";
    // Holding B shows the reference whole; the wipe clips it from the right.
    this.refVideo.style.clipPath = mode === "wipe" ? `inset(0 ${(1 - this.wipe) * 100}% 0 0)` : "none";
    // Side by side: A in the left half of the same box, B in the right one.
    this.stage.classList.toggle("nkd-vid-sheet", mode === "sheet");
    // With C or D wired, side by side becomes a 2×2 mosaic: A B over C D.
    const grid = mode === "sheet" && this.extras.some((x) => !!x.video.getAttribute("src"));
    this.stage.classList.toggle("nkd-vid-grid", grid);
    for (const x of this.extras) x.video.style.display = grid && x.video.getAttribute("src") ? "" : "none";
    this.overCtl.style.display = mode === "over" ? "" : "none";
    this.overSel.value = this.overBlend;
    this.overRange.value = `${Math.round(this.overOpacity * 100)}`;
    this.divider.style.display = on && this.compare === "wipe" && !this.holding ? "" : "none";
    this.divider.style.left = `${this.wipe * 100}%`;
    this.compareBtn.classList.toggle("on", this.compare !== "off");
    const cmpLbl = this.compareBtn.querySelector(".nkd-vid-lbl");
    if (cmpLbl?.firstChild) cmpLbl.firstChild.textContent =
      this.compare === "off" ? "Compare" : this.compare === "sheet" ? "Side by side"
        : this.compare[0].toUpperCase() + this.compare.slice(1);
    (this.compareBtn.firstElementChild as HTMLElement).className = {
      off: "pi pi-arrows-h", wipe: "pi pi-arrows-h", difference: "pi pi-clone",
      over: "pi pi-images", sheet: "pi pi-th-large",
    }[this.compare];
    drawIcon(this.compareBtn.firstElementChild!);
    if (showing) this.syncReference(true);
    this.syncTags();
  }

  /** Mean of a box of the frame on screen (corners as 0..1 fractions), as the readout line:
   *  position, RGB 0..1 and Rec.709 luminance. Empty when the frame cannot be read. */
  private sampleText(v: HTMLVideoElement, side: string, a: number[], b: number[]): string {
    const W = v.videoWidth, H = v.videoHeight;
    if (!W || !H || v.readyState < 2) return "";
    const clamp = (x: number, m: number) => Math.max(0, Math.min(m - 1, Math.floor(x * m)));
    const x0 = clamp(a[0], W), y0 = clamp(a[1], H), x1 = clamp(b[0], W), y1 = clamp(b[1], H);
    // ponytail: boxes are averaged from a copy at most 256 px across; enough for a mean.
    const w = Math.min(256, x1 - x0 + 1), h = Math.min(256, y1 - y0 + 1);
    const c = this.pxCanvas;
    c.width = w; c.height = h;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    if (!ctx) return "";
    try {
      ctx.drawImage(v, x0, y0, x1 - x0 + 1, y1 - y0 + 1, 0, 0, w, h);
      const d = ctx.getImageData(0, 0, w, h).data, m = [0, 0, 0];
      for (let i = 0; i < d.length; i += 4) { m[0] += d[i]; m[1] += d[i + 1]; m[2] += d[i + 2]; }
      const n = d.length / 4 * 255, [r, g, bl] = m.map((s) => s / n);
      const where = x0 === x1 && y0 === y1 ? `${x0}, ${y0}` : `${x0},${y0}–${x1},${y1} avg`;
      return `${where}   ${side}  ${r.toFixed(3)} ${g.toFixed(3)} ${bl.toFixed(3)}` +
        `  L ${((0.2126 * r + 0.7152 * g + 0.0722 * bl) * 100).toFixed(1)}%`;
    } catch {
      return "";      // a cross-origin frame cannot be read back
    }
  }

  /** A for the render, B for the reference — B only while the reference is on screen. */
  syncTags(): void {
    this.tagsBtn.classList.toggle("on", this.showTags);
    const refShown = this.refVideo.style.display !== "none";
    const i = this.info;
    const a = [`A · ${this.nameOf?.("a") || "render"}`];
    if (i) a.push(`${i.width}×${i.height}`, `${i.frame_count} f`);
    const r = this.refVideo;
    const b = [`B · ${this.nameOf?.("b") || "reference"}`];
    if (r.videoWidth) b.push(`${r.videoWidth}×${r.videoHeight}`);
    if (i && Number.isFinite(r.duration)) b.push(`${Math.round(r.duration * i.fps)} f`);
    this.tagA.textContent = a.join(" · ");
    this.tagB.textContent = b.join(" · ");
    this.tagA.style.display = this.showTags && !(this.holding && refShown) ? "" : "none";
    this.tagB.style.display = this.showTags && refShown ? "" : "none";
    for (const x of this.extras) {
      const v = x.video, parts = [`${x.side.toUpperCase()} · ${this.nameOf?.(x.side) || x.side}`];
      if (v.videoWidth) parts.push(`${v.videoWidth}×${v.videoHeight}`);
      x.tag.textContent = parts.join(" · ");
      x.tag.style.display = this.showTags && v.style.display !== "none" ? "" : "none";
    }
  }

  /**
   * Keep the reference on the same MOMENT as the current clip.
   *
   * Driven from the main element rather than bound to it: matched by time, corrected only
   * past the drift threshold, and told to play or pause alongside. Seeking it every frame
   * is what would turn a smooth comparison into a slideshow.
   */
  private syncReference(force = false): void {
    for (const f of [this.refVideo, ...this.extras.map((x) => x.video)]) {
      if (f.style.display === "none" || f.readyState < 1) continue;
      const t = this.video.currentTime;
      if (force || Math.abs(f.currentTime - t) > REF_DRIFT_S) {
        try { f.currentTime = t; } catch { /* not seekable yet */ }
      }
      if (this.video.paused && !f.paused) f.pause();
      else if (!this.video.paused && f.paused) {
        f.playbackRate = this.video.playbackRate;
        void f.play().catch(() => {});
      }
    }
  }

  /**
   * Full screen takes the WHOLE widget, not just the picture.
   *
   * Sending only the stage is what left the transport, the scrub bar and the compare
   * controls behind on the page - a full-screen player you cannot scrub is a wallpaper. The
   * root also carries the key handler, so it has to be focused once it is up or Space and
   * the arrows would go to the page instead.
   */
  private toggleFullscreen(): void {
    // Only from the node. A floating window cannot go full screen, and carrying the viewer
    // back into the page for it fought the float at every step - so the button is hidden there.
    if (this.root.ownerDocument !== document) return;
    if (document.fullscreenElement === this.root) {
      void document.exitFullscreen?.().catch(() => {});
      return;
    }
    void this.root.requestFullscreen?.()
      .then(() => {
        this.root.focus();
        this.draw();                 // the scrub bar has a whole new width to fill
      })
      .catch(() => { /* denied by the browser */ });
  }

  /**
   * Send the viewer to its own window, or bring it back.
   *
   * The `<video>` survives the move but does not keep playing across it, so the position
   * and the play state are carried over by hand - landing back at frame 0 after popping out
   * would lose the shot you were looking at.
   */
  private async togglePopout(): Promise<void> {
    if (this.popout?.isOpen()) {
      this.popout.close();
      this.popout = null;
      return;
    }
    const at = this.video.currentTime;
    const wasPlaying = !this.video.paused;
    const restore = () => {
      this.stripKey = "";              // the strip was built for the old width
      this.want = at;
      this.seeking = false;
      this.applySeek();
      if (wasPlaying) void this.video.play().catch(() => {});
      this.fsBtn.style.display = this.root.ownerDocument === document ? "" : "none";
      this.draw();
    };
    this.popout = await openPopout(this.root, "😺NKD Video Viewer / Saver", restore);
    if (!this.popout) this.flash("the browser refused a floating window");
  }

  /**
   * The clip as it is on screen, as an mp4: the compare mode with its settings (wipe, blend,
   * opacity, side by side at double width, or B while held), plus the tags and the frame
   * counter when they are on. Composed frame by frame on the server (`/nkd/video/view_export`)
   * so no frame is dropped, then downloaded like the render.
   */
  private async saveView(): Promise<void> {
    if (!this.shown || !this.playable) { this.flash("nothing to save yet"); return; }
    const refShown = this.refVideo.style.display !== "none" && !!this.refVideo.currentSrc;
    const grid = this.stage.classList.contains("nkd-vid-grid") && !this.holding;
    const mode = grid ? "sheet" : !refShown ? "off" : this.holding ? "hold" : this.compare;
    const item = (v: HTMLVideoElement) => {
      if (v.style.display === "none" || !v.currentSrc) return null;
      const q = new URL(v.currentSrc).searchParams;
      return { filename: q.get("filename") || "", subfolder: q.get("subfolder") || "", type: q.get("type") || "temp" };
    };
    const b = item(this.refVideo);
    const extras = grid ? this.extras.map((x) => item(x.video)) : [];
    const tagOn = (t: HTMLElement) => this.showTags && t.style.display !== "none" ? t.textContent || "" : "";
    this.flash("building the clip as you see it…");
    try {
      const res = await api.fetchApi("/nkd/video/view_export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          a: this.shown, b, extras, mode, wipe: this.wipe, blend: this.overBlend, opacity: this.overOpacity,
          tag_a: tagOn(this.tagA), tag_b: tagOn(this.tagB),
          tag_c: grid ? tagOn(this.extras[0].tag) : "", tag_d: grid ? tagOn(this.extras[1].tag) : "",
          counter_from: this.showCounter ? this.firstFrame : null,
        }),
      });
      if (!res.ok) throw new Error(await res.text());
      const item = await res.json();
      const link = document.createElement("a");
      link.href = viewUrl(item);
      link.download = item.filename;
      link.click();
      this.flash(`saved ${item.filename}`);
    } catch (e) {
      this.flash(`could not save the view: ${(e as Error).message}`.slice(0, 120));
    }
  }

  private flash(text: string): void {
    const was = this.pathLine.textContent;
    this.pathLine.textContent = text;
    window.setTimeout(() => { this.pathLine.textContent = was; }, 1200);
  }

  // ── Transport ───────────────────────────────────────────────────────────────

  private get fps(): number { return Math.max(1e-6, this.info?.fps ?? 24); }

  /** Where the playhead IS, or where it is heading while a seek is in flight.
   *
   *  Reading `currentTime` alone made the readout and the playhead lag a drag by however
   *  long the decode took; the pending target is what the user actually asked for. */
  private get frame(): number {
    const t = this.want >= 0 ? this.want : this.video.currentTime;
    return Math.floor(t * this.fps + 1e-4);
  }

  private seekFrame(f: number): void {
    const last = Math.max(0, (this.info?.frame_count ?? 1) - 1);
    const clamped = Math.max(0, Math.min(last, f));
    // Land in the MIDDLE of the frame: exactly on the boundary the decoder can hand back
    // the frame before, which reads as an off-by-one while stepping.
    this.want = (clamped + 0.5) / this.fps;
    this.applySeek();
  }

  /**
   * Ask for the pending time, but only one seek at a time.
   *
   * Assigning `currentTime` on every pointermove is what makes a scrub lag: dozens of
   * requests a second land on an element that can service exactly one, and an h264 seek is
   * expensive. Coalescing means the element always works towards the LATEST position and
   * the intermediate ones are simply dropped - the same trick `media.ts` uses for the
   * timeline, which is why that one scrubs smoothly.
   *
   * Two guards that are not optional:
   * - `readyState < 1`: assigning `currentTime` before metadata is IGNORED silently, so no
   *   `seeked` ever fires. Setting `seeking = true` around that wedges the element for the
   *   rest of the session. `loadedmetadata` retries instead.
   * - the watchdog: one lost `seeked` must not make every later seek short-circuit forever.
   */
  private applySeek(): void {
    if (this.seeking || this.want < 0) return;
    if (this.video.readyState < 1) return;      // loadedmetadata will retry
    this.seeking = true;
    try {
      this.video.currentTime = this.want;
    } catch {
      this.seeking = false;
      return;
    }
    window.clearTimeout(this.guard);
    this.guard = window.setTimeout(() => {
      this.seeking = false;
      this.applySeek();
    }, 2000);
  }

  /** The trim brackets only make sense on the clip they cut: not on the labeled copy,
   *  which is already the trimmed file. */
  private get trimmable(): boolean {
    return this.playable && !!this.info && this.shown !== this.info.labeled;
  }

  /**
   * The width the controls need to sit on ONE line: their own widths plus the gaps, the
   * separators and the bar's padding. Summed from the children rather than read off the bar,
   * whose width is just whatever the node gives it. The readout lives on its own line, so it
   * doesn't count, and neither does the folder button's auto margin.
   */
  barMinWidth(): number {
    const kids = (Array.from(this.bar.children) as HTMLElement[])
      .filter((k) => k !== this.status && k.offsetWidth > 0);
    const css = getComputedStyle(this.bar);
    const px = (v: string) => parseFloat(v) || 0;
    let sum = px(css.paddingLeft) + px(css.paddingRight)
      + px(css.borderLeftWidth) + px(css.borderRightWidth)
      + px(css.columnGap) * Math.max(0, kids.length - 1);
    for (const k of kids) {
      sum += k.offsetWidth;
      // The output island's auto margin reads back as all the free space: counting it made
      // the minimum equal the current width, so the node could never shrink.
      if (!k.classList.contains("nkd-vid-island-out")) sum += px(getComputedStyle(k).marginLeft);
    }
    // Plus whatever sits around the bar inside the widget (padding), or it ends up short.
    const around = this.root.clientWidth - this.bar.offsetWidth;
    return Math.ceil(sum + Math.max(0, around)) + 2;   // +2: offsetWidth rounds sub-pixel widths down
  }

  private get lastFrame(): number { return Math.max(0, (this.info?.frame_count ?? 1) - 1); }

  private get range(): [number, number] {
    const last = this.lastFrame;
    const b = this.trimOut < 0 ? last : Math.min(this.trimOut, last);
    return [Math.min(this.trimIn, b), b];
  }

  /** Restore the brackets from the `trim` widget. */
  setTrim(value: string): void {
    try {
      const d = value ? JSON.parse(value) : null;
      this.trimIn = Math.max(0, Math.round(d?.in ?? 0));
      this.trimOut = d ? Math.round(d.out) : -1;
    } catch {
      this.trimIn = 0;
      this.trimOut = -1;
    }
    this.draw();
  }

  private emitTrim(): void {
    const [a, b] = this.range;
    const whole = a === 0 && b === this.lastFrame;
    if (whole) { this.trimIn = 0; this.trimOut = -1; }
    this.onTrim?.(whole ? "" : JSON.stringify({ in: a, out: b }));
    this.draw();
  }

  /** Put the in (or out) bracket on frame `f`, pushing the other one if it is in the way. */
  private setBracket(which: "in" | "out", f: number): void {
    const [a, b] = this.range;
    f = Math.max(0, Math.min(this.lastFrame, f));
    if (which === "in") { this.trimIn = f; this.trimOut = Math.max(b, f); }
    else { this.trimOut = f; this.trimIn = Math.min(a, f); }
  }

  private step(delta: number): void {
    if (!this.playable) return;
    this.video.pause();
    this.seekFrame(this.frame + delta);
    this.syncButtons();
  }

  private toggle(): void {
    if (!this.playable) return;
    if (this.video.paused) {
      this.video.playbackRate = 1;
      void this.video.play().catch(() => { /* autoplay policy */ });
    } else {
      this.video.pause();
    }
    this.syncButtons();
  }

  /** J and L walk the shuttle speeds. Reverse is not offered: no browser plays a stream
   *  backwards, and faking it with a seek per frame is what makes a preview stutter. */
  private shuttle(dir: 1 | -1): void {
    if (!this.playable) return;
    if (dir < 0) { this.step(-1); return; }
    const i = SHUTTLE.indexOf(this.video.playbackRate);
    this.video.playbackRate = SHUTTLE[Math.min(SHUTTLE.length - 1, i + 1)] ?? 1;
    if (this.video.paused) void this.video.play().catch(() => {});
    this.syncButtons();
  }

  /**
   * Can THIS browser actually play it?
   *
   * Not a property of the file. h265 is patent-encumbered, so browsers ship no software
   * decoder and defer to the GPU: the same mp4 plays here and shows nothing on the next
   * machine. Asking `canPlayType` is the only honest answer, and it costs nothing - so the
   * backend states the codec and this decides.
   */
  private get playable(): boolean {
    // The labeled review copy is always h264/mp4, whatever the main format is — so a
    // ProRes or GIF render still gets a scrubbable viewer while the labels are up.
    if (this.showLabels && this.info?.labeled) {
      return this.video.canPlayType('video/mp4; codecs="avc1.42E01E"') !== "";
    }
    if (this.shown && this.shown === this.info?.player) return true;  // checked in setSource
    if (this.info?.preview !== "video") return false;
    const mime = this.info.mime;
    if (!mime) return true;
    return this.video.canPlayType(mime) !== "";
  }

  // ── Wiring ──────────────────────────────────────────────────────────────────

  private pushState(): void {
    this.onState?.({
      loop: this.video.loop, sound: this.sound,
      compare: this.compare, wipe: this.wipe, labels: this.showLabels, tags: this.showTags,
      counter: this.showCounter,
      overBlend: this.overBlend, overOpacity: this.overOpacity,
    });
  }

  /**
   * The state saved on the node, applied once the node has been CONFIGURED. The constructor
   * runs in onNodeCreated, before a loaded workflow restores `properties`, so on load it only
   * ever saw nothing and fell back to the defaults (compare, tags… came back off).
   */
  applyState(state: { loop?: boolean; sound?: SoundMode; compare?: CompareMode; wipe?: number;
                      labels?: boolean; tags?: boolean; counter?: boolean;
                      overBlend?: string; overOpacity?: number } | undefined): void {
    this.video.loop = state?.loop !== false;
    if (state?.sound && SOUND_ORDER.includes(state.sound)) this.sound = state.sound;
    this.showCounter = !!state?.counter;
    this.showTags = !!state?.tags;
    this.showLabels = !!state?.labels;
    if (typeof state?.wipe === "number") this.wipe = state.wipe;
    if (state?.overBlend && OVER_BLENDS.includes(state.overBlend)) this.overBlend = state.overBlend;
    if (typeof state?.overOpacity === "number") this.overOpacity = state.overOpacity;
    this.compare = state?.compare && COMPARE_ORDER.includes(state.compare) ? state.compare : "off";
    this.applySound();
    this.syncButtons();
    if (this.compare !== "off") void this.loadReference();
    else this.applyCompare();
    this.draw();
  }

  /** The frame numbering, from the NKD setting (0, or a VFX start such as 1001). */
  setFirstFrame(n: number): void {
    this.firstFrame = Math.max(0, Math.round(n) || 0);
    this.draw();
  }

  private wire(): void {
    // Pointer, not focus: hovering is the whole gesture, nothing to click first.
    this.root.addEventListener("pointerenter", () => { this.hovering = true; this.applySound(); });
    this.root.addEventListener("pointerleave", () => { this.hovering = false; this.applySound(); });

    // While a trim is set, playback stays inside it and loops there, so what you watch is
    // what gets saved.
    const keepInRange = () => {
      if (this.stepsView || !this.trimmable || this.video.paused) return;
      const [a, b] = this.range;
      if (a === 0 && b === this.lastFrame) return;
      const f = Math.floor(this.video.currentTime * this.fps + 1e-4);
      if (f > b || f < a) {
        if (f > b && !this.video.loop) { this.video.pause(); this.seekFrame(b); return; }
        this.video.currentTime = (a + 0.5) / this.fps;
      }
    };
    const tick = () => {
      keepInRange();
      this.draw();
      this.syncReference();
      this.raf = this.video.paused ? 0 : requestAnimationFrame(tick);
    };
    this.video.addEventListener("play", () => {
      // Playing is not seeking: drop any pending target so `frame` reads the live time
      // again, or the readout would freeze on wherever the last scrub left it.
      this.want = -1;
      keepInRange();
      this.syncButtons();
      if (!this.raf) this.raf = requestAnimationFrame(tick);
    });
    this.video.addEventListener("pause", () => { this.syncButtons(); this.draw(); });
    this.video.addEventListener("seeked", () => {
      window.clearTimeout(this.guard);
      this.seeking = false;
      // A newer position may have been requested while this one was in flight: serve it now.
      if (this.want >= 0 && Math.abs(this.want - this.video.currentTime) > 1e-3) {
        this.applySeek();
      } else {
        this.want = -1;
      }
      this.draw();
      this.syncReference(true);
    });
    this.video.addEventListener("loadedmetadata", () => { this.applySeek(); this.draw(); });
    this.refVideo.addEventListener("loadedmetadata", () => this.syncTags());
    for (const x of this.extras) x.video.addEventListener("loadedmetadata", () => this.applyCompare());
    this.video.addEventListener("progress", () => { if (this.video.paused) this.draw(); });

    const at = (e: PointerEvent) => {
      const r = this.scrub.getBoundingClientRect();
      const t = Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width)));
      this.seekFrame(Math.round(t * ((this.info?.frame_count ?? 1) - 1)));
      // Repaint straight away rather than waiting for `seeked`: the playhead reads the
      // PENDING position, so it tracks the pointer even while the decode is catching up.
      this.draw();
    };
    /** The bracket under the pointer, if any: the nearer one when both are close. */
    const bracketAt = (e: MouseEvent): "in" | "out" | null => {
      if (!this.trimmable) return null;
      const r = this.scrub.getBoundingClientRect();
      const x = (e.clientX - r.left) * (this.scrub.clientWidth / Math.max(1, r.width));
      const [xa, xb] = this.range.map((f) => this.frameX(f, this.scrub.clientWidth));
      const da = Math.abs(x - xa), db = Math.abs(x - xb);
      if (Math.min(da, db) > TRIM_HIT) return null;
      return da < db || (da === db && x < xa) ? "in" : "out";
    };
    const frameAt = (e: PointerEvent) => {
      const r = this.scrub.getBoundingClientRect();
      const t = Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width)));
      return Math.round(t * this.lastFrame);
    };
    // Dragging a bracket shows the frame it sits on: the first (or last) one saved.
    const moveBracket = (e: PointerEvent) => {
      this.setBracket(this.trimDrag!, frameAt(e));
      this.seekFrame(frameAt(e));
      this.draw();
    };
    // In steps view the bar is the σ/Δ graph: pressing or dragging picks a step.
    const stepAt = (e: PointerEvent) => {
      const r = this.scrub.getBoundingClientRect();
      return stepAtX(this.relay!, e.clientX - r.left, r.width);
    };
    this.scrub.addEventListener("pointerdown", (e) => {
      if (this.stepsView && this.relay) {
        this.dragging = true;
        this.scrub.setPointerCapture(e.pointerId);
        this.pickStep(stepAt(e));
        return;
      }
      if (!this.playable) return;
      this.trimDrag = bracketAt(e);
      this.dragging = !this.trimDrag;
      this.scrub.setPointerCapture(e.pointerId);
      this.video.pause();
      if (this.trimDrag) moveBracket(e); else at(e);
    });
    this.scrub.addEventListener("pointermove", (e) => {
      if (this.stepsView && this.relay) { if (this.dragging) this.pickStep(stepAt(e)); }
      else if (this.trimDrag) moveBracket(e);
      else if (this.dragging) at(e);
      else this.scrub.style.cursor = bracketAt(e) ? "ew-resize" : "";
    });
    this.scrub.addEventListener("pointerup", (e) => {
      if (this.trimDrag) this.emitTrim();
      this.trimDrag = null;
      this.dragging = false;
      this.scrub.releasePointerCapture(e.pointerId);
    });
    // Double-click a bracket to send it back to its end of the clip.
    this.scrub.addEventListener("dblclick", (e) => {
      const which = bracketAt(e);
      if (!which) return;
      if (which === "in") this.trimIn = 0; else this.trimOut = -1;
      this.emitTrim();
    });

    // Pixel readout. The stage has the clip's aspect, so a fraction of it is a fraction of
    // the frame. Read from what is on screen there: B left of the wipe, or while held.
    let live = "", pinned = "", lastPx = 0;
    let box: { x: number; y: number; id: number } | null = null;
    const frac = (e: PointerEvent) => {
      const r = this.stage.getBoundingClientRect();
      return [(e.clientX - r.left) / Math.max(1, r.width), (e.clientY - r.top) / Math.max(1, r.height)];
    };
    const showPx = () => {
      this.pxLine.textContent = live;
      this.pinLine.textContent = pinned;
    };
    const readAt = (a: number[], b: number[]) => {
      const shown = this.refVideo.style.display !== "none";
      if (this.stage.classList.contains("nkd-vid-grid") && !this.holding) {
        const cx = (a[0] + b[0]) / 2 >= 0.5 ? 1 : 0, cy = (a[1] + b[1]) / 2 >= 0.5 ? 1 : 0;
        const cell = [[this.video, "A"], [this.refVideo, "B"], [this.extras[0].video, "C"],
          [this.extras[1].video, "D"]][cy * 2 + cx] as [HTMLVideoElement, string];
        const q = (p: number[]) => [0, 1].map((k) =>
          Math.max(0, Math.min(1, (p[k] - (k ? cy : cx) * 0.5) * 2)));
        return this.sampleText(cell[0], cell[1], q(a), q(b));
      }
      if (shown && !this.holding && this.compare === "sheet") {
        // Each half holds a whole picture: map the half back to 0..1 of its own clip.
        const right = (a[0] + b[0]) / 2 >= 0.5;
        const half = (p: number[]) => [Math.max(0, Math.min(1, (p[0] - (right ? 0.5 : 0)) * 2)), p[1]];
        return this.sampleText(right ? this.refVideo : this.video, right ? "B" : "A", half(a), half(b));
      }
      const onRef = shown &&
        (this.holding || (this.compare === "wipe" && (a[0] + b[0]) / 2 < this.wipe));
      return this.sampleText(onRef ? this.refVideo : this.video, onRef ? "B" : "A", a, b);
    };
    this.stage.addEventListener("pointerdown", (e) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault(); e.stopImmediatePropagation();
      if (e.button === 2) { pinned = ""; this.region.style.display = "none"; showPx(); return; }
      if (e.button !== 0) return;
      if (!e.shiftKey) { pinned = readAt(frac(e), frac(e)); this.region.style.display = "none"; showPx(); return; }
      box = { x: e.clientX, y: e.clientY, id: e.pointerId };
      this.stage.setPointerCapture(e.pointerId);
    }, true);
    this.stage.addEventListener("pointermove", (e) => {
      if (box) {
        const r = this.stage.getBoundingClientRect(), k = this.stage.offsetWidth / Math.max(1, r.width);
        Object.assign(this.region.style, {
          display: "block",
          left: `${(Math.min(e.clientX, box.x) - r.left) * k}px`, top: `${(Math.min(e.clientY, box.y) - r.top) * k}px`,
          width: `${Math.abs(e.clientX - box.x) * k}px`, height: `${Math.abs(e.clientY - box.y) * k}px`,
        });
        const a = frac({ clientX: Math.min(e.clientX, box.x), clientY: Math.min(e.clientY, box.y) } as PointerEvent);
        const b = frac({ clientX: Math.max(e.clientX, box.x), clientY: Math.max(e.clientY, box.y) } as PointerEvent);
        pinned = readAt(a, b);
        showPx();
        e.stopImmediatePropagation();
        return;
      }
      const now = performance.now();
      if (now - lastPx < 40) return;
      lastPx = now;
      live = readAt(frac(e), frac(e));
      showPx();
    }, true);
    this.stage.addEventListener("pointerup", (e) => {
      if (!box) return;
      this.stage.releasePointerCapture(box.id);
      box = null;
      e.stopImmediatePropagation();
    }, true);
    this.stage.addEventListener("pointerleave", () => { live = ""; showPx(); });
    this.stage.addEventListener("contextmenu", (e) => { if (e.ctrlKey || e.metaKey) e.preventDefault(); });

    // Dragging the divider. On the STAGE, not the divider itself: a 2 px line is a
    // miserable drag target, and grabbing anywhere in the picture is what an A/B slider
    // does anyway.
    let wiping = false;
    const setWipe = (e: PointerEvent) => {
      const r = this.stage.getBoundingClientRect();
      this.wipe = Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width)));
      this.applyCompare();
    };
    this.stage.addEventListener("pointerdown", (e) => {
      if (this.compare !== "wipe" || !this.hasRef) return;
      wiping = true;
      this.stage.setPointerCapture(e.pointerId);
      setWipe(e);
    });
    this.stage.addEventListener("pointermove", (e) => { if (wiping) setWipe(e); });
    this.stage.addEventListener("pointerup", (e) => {
      if (!wiping) return;
      wiping = false;
      this.stage.releasePointerCapture(e.pointerId);
      this.pushState();
    });

    // Scoped to the focused viewer, so these never steal ComfyUI's global shortcuts.
    this.root.addEventListener("keyup", (e) => {
      if (e.key.toLowerCase() === "b" && this.holding) {
        this.holding = false;
        this.applyCompare();
      }
    });
    this.root.addEventListener("keydown", (e) => {
      const k = e.key.toLowerCase();
      const handled = () => { e.preventDefault(); e.stopPropagation(); };
      // Hold B for "before": the whole reference, for as long as it is held. A flash is
      // how you spot a small change; a wipe is how you place it.
      if (k === "b") {
        if (!e.repeat) {
          if (!this.hasRef) void this.loadReference();
          this.holding = true;
          this.applyCompare();
        }
        handled();
        return;
      }
      if (this.stepsView && this.relay) {
        if (k === "escape") { this.setStepsView(false); handled(); return; }
        if (k === "arrowleft" || k === "arrowright") {
          const from = this.picked ?? this.relay.latest;
          const to = Math.max(1, Math.min(this.relay.latest, from + (k === "arrowright" ? 1 : -1)));
          this.pickStep(to);
          handled();
          return;
        }
      }
      if (k === "c") { this.cycleCompare(); handled(); return; }
      if (k === "f") { this.toggleFullscreen(); handled(); return; }
      if (k === " ") { this.toggle(); handled(); }
      else if (k === "arrowleft") { this.step(e.shiftKey ? -10 : -1); handled(); }
      else if (k === "arrowright") { this.step(e.shiftKey ? 10 : 1); handled(); }
      else if (k === "l") { this.shuttle(1); handled(); }
      else if (k === "j") { this.shuttle(-1); handled(); }
      else if (k === "k") { this.video.pause(); this.syncButtons(); handled(); }
      else if (k === "home") { this.seekFrame(0); handled(); }
      // I and O, as in any editor: the in or out of the saved stretch, on the playhead.
      else if ((k === "i" || k === "o") && this.trimmable) {
        this.setBracket(k === "i" ? "in" : "out", this.frame);
        this.emitTrim();
        handled();
      }
      else if (k === "end") { this.seekFrame(Number.MAX_SAFE_INTEGER); handled(); }
    });

    // The global reference slot is settled at the END OF THE PROMPT, not when this node
    // runs. NKD Reference and the viewer are both output nodes and nothing orders them, so
    // fetching only from `setSource` regularly read the PREVIOUS run's reference - or none
    // at all on the first run, which reads as "the Reference node never fired".
    api.addEventListener("execution_success", this.onPromptDone);

    new ResizeObserver(() => this.draw()).observe(this.scrub);
    // Leaving full screen by Escape never runs the button's code path, so the repaint has
    // to hang off the event rather than off the toggle.
    document.addEventListener("fullscreenchange", () => {
      this.stripKey = "";            // the strip was built for the other width
      requestAnimationFrame(() => this.draw());
    });
  }

  private syncButtons(): void {
    const icon = this.playBtn.firstElementChild as HTMLElement;
    icon.className = this.video.paused ? "pi pi-play" : "pi pi-pause";
    this.loopBtn.classList.toggle("on", this.video.loop);
    const [icon2, tip] = SOUND_UI[this.sound];
    (this.muteBtn.firstElementChild as HTMLElement).className = icon2;
    this.muteBtn.title = tip;
    this.muteBtn.classList.toggle("on", this.sound !== "always");
  }

  // ── Scrub bar ───────────────────────────────────────────────────────────────

  /** Height the widget needs, so the node can wrap around it before anything is measured. */
  estimateHeight(width: number): number {
    const aspect = this.info ? this.info.width / Math.max(1, this.info.height) : 16 / 9;
    return Math.min(Math.round((width - 24) / aspect), PREVIEW_MAX_H) + SCRUB_H + 40;
  }

  /**
   * The filmstrip, rendered once and reused.
   *
   * Rebuilt only when the width, the source or the number of available stills changes -
   * `thumbnailAt` scans the whole strip for every column, so doing this per pointermove was
   * the other half of the scrub lag. The count is in the key because stills arrive
   * progressively: the strip fills in as they land, then stops changing.
   */
  private buildStrip(w: number, dpr: number): HTMLCanvasElement {
    const info = this.info!;
    const duration = info.frame_count / this.fps;
    // One frame per slot at the clip's own proportions. A fixed slot squeezed every frame
    // into it, so a 16:9 clip came out narrow and stretched tall.
    const step = Math.max(16, Math.round(SCRUB_H * info.width / Math.max(1, info.height)));
    const columns = Math.ceil(w / step);
    // Cheap proxy for "how many stills exist now": sample the columns we are about to draw.
    let have = 0;
    for (let i = 0; i < columns; i++) {
      if (thumbnailAt(this.shown!, ((i + 0.5) / columns) * duration)) have++;
    }
    const key = `${this.shown!.filename}|${Math.round(w)}|${dpr}|${have}`;
    if (key === this.stripKey) return this.strip;
    this.stripKey = key;

    this.strip.width = Math.max(1, Math.round(w * dpr));
    this.strip.height = Math.round(SCRUB_H * dpr);
    const sctx = this.strip.getContext("2d")!;
    sctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    sctx.fillStyle = "#111318";
    sctx.fillRect(0, 0, w, SCRUB_H);
    for (let x = 0; x < w; x += step) {
      const thumb = thumbnailAt(this.shown!, ((x + step / 2) / w) * duration);
      if (!thumb) continue;
      const tw = Math.min(step, w - x);
      sctx.drawImage(thumb, 0, 0, thumb.width * (tw / step), thumb.height,
        x, 0, tw, SCRUB_H);
    }
    sctx.fillStyle = "rgba(0,0,0,0.35)";
    sctx.fillRect(0, 0, w, SCRUB_H);
    return this.strip;
  }

  private frameX(f: number, w: number): number {
    return (f / Math.max(1, this.lastFrame)) * w;
  }

  /** What falls outside the saved stretch is dimmed; the brackets mark its ends. */
  private drawTrim(ctx: CanvasRenderingContext2D, w: number): void {
    const [a, b] = this.range;
    const xa = this.frameX(a, w), xb = this.frameX(b, w);
    const cut = a > 0 || b < this.lastFrame;
    if (cut) {
      ctx.fillStyle = "rgba(0,0,0,0.6)";
      ctx.fillRect(0, 0, xa, SCRUB_H);
      ctx.fillRect(xb, 0, w - xb, SCRUB_H);
    }
    ctx.fillStyle = cut ? "#ffd166" : "rgba(255,209,102,0.55)";
    const bracket = (x: number, dir: 1 | -1) => {
      const x0 = Math.round(x) - (dir > 0 ? 0 : 3);
      ctx.fillRect(x0, 0, 3, SCRUB_H);
      ctx.fillRect(dir > 0 ? x0 : x0 - 4, 0, 7, 3);
      ctx.fillRect(dir > 0 ? x0 : x0 - 4, SCRUB_H - 3, 7, 3);
    };
    bracket(xa, 1);
    bracket(xb, -1);
  }

  draw(): void {
    const dpr = window.devicePixelRatio || 1;
    const w = this.scrub.clientWidth || 1;
    if (this.scrub.width !== Math.round(w * dpr)) {
      this.scrub.width = Math.round(w * dpr);
      this.scrub.height = Math.round(SCRUB_H * dpr);
    }
    // The canvas has no CSS height on purpose elsewhere in this pack; here it does, so the
    // buffer is derived from a CONSTANT rather than from clientHeight. Reading back a height
    // that was itself set from the buffer is the feedback loop that spills the widget.
    const ctx = this.scrub.getContext("2d")!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, SCRUB_H);
    ctx.fillStyle = "#111318";
    ctx.fillRect(0, 0, w, SCRUB_H);

    if (this.stepsView && this.relay) {
      const feed = this.relay;
      const shownStep = this.picked ?? feed.latest;
      drawSteps(ctx, w, SCRUB_H, feed, shownStep || null);
      const live = !feed.done && this.picked == null;
      this.status.textContent = stepText(feed, feed.steps.get(shownStep), live)
        + (this.ref && feed.done ? " · Esc: back to the render" : "");
      return;
    }

    const info = this.info;
    if (!info) { this.status.textContent = "no video yet"; return; }

    if (this.shown && this.playable) {
      ctx.drawImage(this.buildStrip(w, dpr), 0, 0, w, SCRUB_H);

      const px = this.frameX(this.frame, w);
      ctx.fillStyle = "rgba(74,180,255,0.20)";
      ctx.fillRect(0, 0, px, SCRUB_H);
      if (this.trimmable) this.drawTrim(ctx, w);
      // What the browser already holds, as a green line along the bottom (Nuke's cache bar).
      const b = this.video.buffered, dur = this.video.duration;
      if (dur > 0) {
        ctx.fillStyle = "rgba(76,214,120,0.85)";
        for (let i = 0; i < b.length; i++) {
          ctx.fillRect(b.start(i) / dur * w, SCRUB_H - 2, (b.end(i) - b.start(i)) / dur * w, 2);
        }
      }
      ctx.fillStyle = "#4ab4ff";
      ctx.fillRect(Math.round(px) - 1, 0, 2, SCRUB_H);
    } else {
      ctx.fillStyle = "rgba(255,255,255,0.25)";
      ctx.font = "11px system-ui, sans-serif";
      ctx.textAlign = "center";
      // Say WHY there is no scrub bar, per format. "Nothing happens when I drag" is the
      // worst possible answer, and both cases are the format's doing, not a missing feature.
      ctx.fillText(info.preview === "image"
        ? `${info.format} — plays, but has no seekable stream`
        : `${info.format} — no browser preview, showing the first frame`,
        w / 2, SCRUB_H / 2 + 4);
      ctx.textAlign = "left";
    }

    const rate = this.video.playbackRate !== 1 && !this.video.paused
      ? ` · ${this.video.playbackRate}x` : "";
    const [ta, tb] = this.range;
    const trimNote = this.trimmable && (ta > 0 || tb < this.lastFrame)
      ? ` · saves ${ta + this.firstFrame}–${tb + this.firstFrame} (${tb - ta + 1} f)` : "";
    const f0 = this.firstFrame, cur = this.frame + f0;
    this.counter.style.display = this.showCounter && this.playable ? "" : "none";
    this.counter.textContent = `${cur}`;
    this.counterBtn.classList.toggle("on", this.showCounter);
    this.frameInput.style.display = this.playable ? "" : "none";
    if (this.frameInput !== document.activeElement) this.frameInput.value = `${cur}`;
    this.status.textContent = this.playable
      ? `${f0}–${info.frame_count - 1 + f0} · ${info.fps.toFixed(2)} fps · `
        + `${info.width}x${info.height} · ${humanSize(info.size)}${rate}${trimNote}`
      : `${info.frame_count} frames · ${info.width}x${info.height} · ${humanSize(info.size)}`;
  }

  destroy(): void {
    api.removeEventListener("execution_success", this.onPromptDone);
    this.chip.destroy();
    this.labelsChip.destroy();
    if (this.raf) cancelAnimationFrame(this.raf);
    this.stopRelayAudio();
    this.video.removeAttribute("src");
    this.video.load();
  }
}
