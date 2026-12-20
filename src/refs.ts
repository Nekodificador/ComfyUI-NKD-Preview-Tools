/**
 * The active reference: what an unwired viewer compares against.
 *
 * Filled by whichever 😺NKD Reference node ran last, or by the Video Viewer's "use this render
 * as the reference". Kept by the browser, shared by its tabs, and gone with the file behind it:
 * references live in temp/, which a restart empties.
 */
import { api } from "./comfyRuntime";
import { type MediaRef, measure, viewUrl } from "./timeline/media";

export type RefKind = "image" | "mask" | "video";
const key = (kind: RefKind) => `nkd_ref_${kind}`;

export function setActiveRef(kind: RefKind, ref: MediaRef): void {
  try { localStorage.setItem(key(kind), JSON.stringify(ref)); } catch { /* storage refused */ }
}

/** The /view item, or null when there is none or its file no longer opens. */
export async function activeRef(kind: RefKind): Promise<MediaRef | null> {
  let ref: MediaRef | null = null;
  try { ref = JSON.parse(localStorage.getItem(key(kind)) ?? "null"); } catch { return null; }
  if (!ref?.filename) return null;
  const opens = kind === "video" ? !!(await measure(ref)) : await new Promise<boolean>((done) => {
    const img = new Image();
    img.onload = () => done(true);
    img.onerror = () => done(false);
    img.src = viewUrl(ref!);
  });
  return opens ? ref : null;
}

api.addEventListener("executed", (e: any) => {
  for (const kind of ["image", "mask", "video"] as const) {
    const ref = e.detail?.output?.[`nkd_set_${kind}`]?.[0];
    if (ref) setActiveRef(kind, ref);
  }
});
