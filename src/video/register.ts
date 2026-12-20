/**
 * 😺NKD Video Viewer — node registration.
 *
 * The backend returns a UI payload under its OWN key (`nkd_video`) rather than
 * `ui.PreviewVideo`. That is deliberate: the core key would make ComfyUI render its own
 * player as well, so the node would carry two.
 */
import { app as comfyApp } from "../comfyRuntime";
import { findW, hideWidget, mountDomWidget, setWidgetVisible } from "../domHost";
import { syncLabelWidgets } from "../labels";
import { sourceName } from "../sourceName";
import { guardWidgetOrder } from "../schemaGuard";
import { onRelay, relayMatches, relaysUpstream } from "../livePreview";
import { ensureStyles } from "../timeline/styles";
import { VideoViewer, type VideoInfo } from "./viewer";

const NODE_NAME = "NKDVideoViewer";
const MIN_W = 500;

/** Widget-order schema version for `guardWidgetOrder` (repair by widgets_values_named,
 *  or toast on an old positional save). v2: 2026-08-17 — the two saves moved to the end,
 *  defaults went production. Bump ONLY on a deliberate breaking reorder. */
const SCHEMA_VERSION = 2;
/** Viewer state lives HERE, never in a widget: an input is part of the cache signature
 *  (`CacheKeySetInputSignature`), so toggling loop would re-encode the whole video. */
const STATE_PROP = "nkdVideoView";
const FIRST_FRAME_SETTING = "NKD.VideoViewer.FirstFrame";
/** Every viewer on the page, so changing the numbering setting renumbers them at once. */
const liveViewers = new Set<VideoViewer>();

/**
 * Naming templates, offered from the CONTEXT MENU rather than a widget.
 *
 * Applying a template is an ACTION, and a combo is a state: pick "Versioned", then hand-edit
 * `filename_prefix`, and the combo keeps claiming "Versioned" when it is no longer true. A
 * menu item fills the field and disappears, which is what actually happened. It also costs
 * no permanent widget row for something used once per node.
 *
 * They live here and not in Python because `%date:...%` is expanded by the core frontend at
 * submit time (`applyTextReplacements`); a template applied in the backend would ship the
 * raw token into the path. Writing the widget also keeps ONE source of truth - what
 * `filename_prefix` shows is exactly what runs.
 *
 * ponytail: three canned strings. The real answer is a token picker (clickable pills that
 * insert %node%, %v###%, %res%…) so the vocabulary is discoverable instead of memorised -
 * deferred by Neko to a later phase, deliberately.
 */
/**
 * `[label, folder, name]`. A template with a `name` fills BOTH widgets, which is the point
 * of the split: the folder stays the project's and the naming scheme changes on its own.
 * `name: ""` means the old shape - one string carrying the whole path.
 */
const NAMING_TEMPLATES: [string, string, string][] = [
  ["Project (versioned)", "%project%/%category%", "%node%_v%v###%"],
  ["Project (flat)", "%project%/%category%", "%node%"],
  ["Project + dated folder", "%project%/%category%/%date:yyyy-MM-dd%", "%node%_v%v###%"],
  ["Simple (dated folder)", "video/%date:yyyy-MM-dd%/%node%", ""],
  ["Versioned (Nuke layout)", "video/%node%/v%v###%", "%node%_v%v###%"],
  ["Flat", "video/%node%", ""],
];

function applyTemplate(node: any, folder: string, name: string): void {
  const prefix = findW(node, "filename_prefix");
  if (!prefix) return;
  prefix.value = folder;
  prefix.callback?.(folder);
  // Always written, including the empty case: a template that left a previous name in place
  // would silently produce a path neither template describes.
  const file = findW(node, "filename");
  if (file) {
    file.value = name;
    file.callback?.(name);
  }
  const tpl = `${folder}/${name}`;
  // A template carrying %v###% is useless with versioning off, and silently writing the
  // literal token into a filename is the failure nobody would attribute to this menu.
  const versioning = findW(node, "versioning");
  if (versioning && tpl.includes("%v#") && versioning.value === "off") {
    versioning.value = "auto (next free)";
    versioning.callback?.(versioning.value);
  }
  node.setDirtyCanvas(true, true);
}

/** Reveal `version` only when it is the one actually in use. A knob that does nothing is
 *  worse than no knob. */
function wireNaming(node: any): void {
  const versioning = findW(node, "versioning");
  const syncVersion = () => {
    const mode = versioning?.value ?? "off";
    setWidgetVisible(node, "version", mode === "manual");
    // Versioning overrides `numbering` in Python, so showing the widget would be showing a
    // control that no longer does anything.
    setWidgetVisible(node, "numbering", mode === "off");
    node.setDirtyCanvas(true, true);
  };
  if (versioning) {
    const orig = versioning.callback;
    versioning.callback = function () {
      const r = orig?.apply(this, arguments as any);
      syncVersion();
      return r;
    };
  }
  syncVersion();
}

export function registerVideoViewer(): void {
  comfyApp.registerExtension({
    name: "NKD.PreviewTools.Video",
    settings: [{
      id: FIRST_FRAME_SETTING,
      name: "First frame number",
      type: "number",
      defaultValue: 1001,
      attrs: { min: 0, step: 1 },
      category: ["NKD", "Video Viewer", "First frame"],
      tooltip: "What the first frame is called in every Video Viewer: 1001 is the VFX "
        + "convention, 0 or 1 an editor's. Only the numbers shown change.",
      onChange: (v: number) => { for (const viewer of liveViewers) viewer.setFirstFrame(v); },
    }],
    getNodeMenuItems(node: any) {
      if (node.comfyClass !== NODE_NAME) return [];
      return NAMING_TEMPLATES.map(([label, folder, name]) => ({
        content: `⎘ Name: ${label}`,
        callback: () => applyTemplate(node, folder, name),
      }));
    },
    async beforeRegisterNodeDef(nodeType: any, nodeData: any) {
      if (nodeData?.name !== NODE_NAME) return;
      // Without this guard, "Refresh node definitions" re-runs the hook on the SAME
      // prototype and the wraps stack up, leaving orphan widgets rendering forever.
      if (nodeType.prototype.__nkdVideoWrapped) return;
      nodeType.prototype.__nkdVideoWrapped = true;

      guardWidgetOrder(nodeType, "NKD Video Viewer", SCHEMA_VERSION);

      const origCreated = nodeType.prototype.onNodeCreated;
      nodeType.prototype.onNodeCreated = function (this: any) {
        const result = origCreated?.apply(this, arguments as any);
        ensureStyles();
        const node = this;

        wireNaming(node);
        // The tracked-widgets list rides in here (src/labels.ts). Data channel, not UI —
        // and `hidden = true`, never `type = "hidden"`, so the value still serialises.
        hideWidget(findW(node, "labels"));
        // A viewer dropped into a graph that already has marks must pick them up.
        requestAnimationFrame(syncLabelWidgets);
        const viewer = new VideoViewer(node.properties?.[STATE_PROP]);
        node.__nkdViewer = viewer;
        liveViewers.add(viewer);
        viewer.setFirstFrame(comfyApp.extensionManager?.setting?.get?.(FIRST_FRAME_SETTING) ?? 1001);
        const configured = node.onConfigure;
        node.onConfigure = function (this: any) {
          const r = configured?.apply(this, arguments as any);
          viewer.applyState(this.properties?.[STATE_PROP]);
          return r;
        };
        // The saved stretch: set on the scrub bar, kept in a hidden widget because it
        // changes what gets written (an input), unlike the rest of the viewer state.
        const trimW = findW(node, "trim");
        hideWidget(trimW);
        if (trimW) {
          viewer.onTrim = (v) => { trimW.value = v; node.setDirtyCanvas(true, true); };
          requestAnimationFrame(() => viewer.setTrim(trimW.value));
          const origConfigure = node.onConfigure;
          node.onConfigure = function (this: any) {
            const r = origConfigure?.apply(this, arguments as any);
            viewer.setTrim(trimW.value);
            return r;
          };
        }
        // The reference wired into the node names itself; the global slot is just "reference".
        viewer.nameOf = (side) => sourceName(node,
          { a: "images", b: "reference", c: "compare_c", d: "compare_d" }[side]);
        viewer.onState = (s) => {
          node.properties = node.properties || {};
          node.properties[STATE_PROP] = s;
        };

        const mounted = mountDomWidget(node, {
          name: "nkd_video",
          type: "NKD_VIDEO",
          root: viewer.root,
          minWidth: MIN_W,
          // Never narrower than the controls on one line.
          minWidthOf: () => viewer.barMinWidth(),
          estimate: () => viewer.estimateHeight(Math.max(node.size?.[0] ?? MIN_W, MIN_W)),
          onResize: () => viewer.draw(),
        });
        viewer.onHeightChange = () => requestAnimationFrame(mounted.resizeToContent);

        // The result of the last run, replayed on reload: ComfyUI re-sends the cached UI
        // for an output node, so a workflow reopened without re-running still shows its
        // video instead of an empty box.
        const adopt = (message: any) => {
          const ref = message?.nkd_video?.[0];
          const meta = message?.nkd_meta?.[0];
          if (!ref || !meta) return;
          // The files travel in lists of their own (`NKDVideoUI` in nkd_video.py).
          const one = (k: string) => message[`nkd_${k}`]?.[0] ?? null;
          viewer.setSource(ref, {
            ...meta, poster: one("poster"), player: one("player"), labeled: one("labeled"),
            reference: one("reference"), compare: [one("compare_c"), one("compare_d")],
          } as VideoInfo);
        };
        const origExecuted = node.onExecuted;
        node.onExecuted = function (this: any, message: any) {
          origExecuted?.apply(this, arguments as any);
          adopt(message);
        };

        // Live sampling steps from any NKD Live Preview upstream of this viewer. The walk
        // runs per event, so rewiring the graph needs no bookkeeping.
        const offRelay = onRelay((feed, st) => {
          if (relayMatches(feed.key, relaysUpstream(node))) viewer.relayUpdate(feed, st);
        });

        const origRemoved = node.onRemoved;
        node.onRemoved = function (this: any) {
          offRelay();
          liveViewers.delete(viewer);
          viewer.destroy();
          mounted.release();
          origRemoved?.apply(this, arguments as any);
        };

        return result;
      };
    },
  });
}
