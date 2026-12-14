import asyncio
import os
import shutil

import folder_paths
import numpy as np
import torch
from PIL import Image as PILImage
from aiohttp import web
from server import PromptServer

from comfy_api.latest import ComfyExtension, Types, io, ui
from comfy_api.latest._io import _UIOutput
from typing_extensions import override

# Import a nivel de MÓDULO, no dentro de get_node_list: nkd_timeline registra su ruta
# aiohttp al importarse, y get_node_list se ejecuta cuando la tabla de rutas ya está
# cerrada — la ruta se perdía en silencio.
from . import nkd_projects, nkd_video  # noqa: E402
from .nkd_audio_timeline import NKDAudioTimeline  # noqa: E402
from .nkd_timeline import NKDFreezeFrames, NKDTimeline  # noqa: E402
from .nkd_video import NKDVideoViewer  # noqa: E402
from .nkd_live_preview import NKDLivePreview, NKDLivePreviewFrames  # noqa: E402


# The workflow's active reference slots ("wireless" compare sources): one IMAGE, one MASK
# and one VIDEO, independent of each other, each `(abs_path, item_dict)` where item_dict is
# the {filename, subfolder, type} the /view endpoint wants. Empty until something is
# captured; within a slot, the last NKDReferenceImage to execute wins.
#
# **Parked on the server singleton, NOT in module globals, and that is load-bearing.**
# Hot-reloading a custom node (comfyui_lg_hotreload and friends do `del sys.modules[...]`
# then re-import) builds a NEW module object with fresh globals. The node that executes
# then writes into the new module's `_ref_video`, while the aiohttp route - registered at
# the FIRST import and never re-registered, since the route table is closed by then - keeps
# reading the OLD module's, which stays None forever.
#
# Diagnosed live rather than guessed: the reference mp4 was sitting in temp/ with a
# timestamp newer than the render, and `/nkd/ref/get_video` still answered "not set".
# `PromptServer.instance` outlives every reload, so both halves meet on the same dict.
_REF_PREFIX = "NKDReferenceImage/NRI-"
_REF_MASK_PREFIX = "NKDReferenceImage/NRM-"
_REF_VIDEO_PREFIX = "NKDReferenceImage/NRV-"


def _slots() -> dict:
    """The reference slots, on an object that survives a module reload."""
    slots = getattr(PromptServer.instance, "_nkd_ref_slots", None)
    if slots is None:
        slots = {}
        PromptServer.instance._nkd_ref_slots = slots
    return slots



# ── Reference image helpers ───────────────────────────────────────────────────

def _save_reference_png(image_tensor: torch.Tensor) -> tuple[str, dict, int, int]:
    """Write the first frame of an IMAGE tensor as an RGB PNG into temp/.
    Returns (abs_path, item_dict, W, H).
    """
    img_np = np.clip(255.0 * image_tensor[0].cpu().numpy(), 0, 255).astype(np.uint8)
    H, W = img_np.shape[:2]
    full_output_folder, filename, counter, subfolder, _ = folder_paths.get_save_image_path(
        _REF_PREFIX, folder_paths.get_temp_directory(), W, H
    )
    os.makedirs(full_output_folder, exist_ok=True)
    file = f"{filename}_{counter:05}_.png"
    path = os.path.join(full_output_folder, file)
    PILImage.fromarray(img_np, "RGB").save(path, compress_level=4)
    item = {"filename": file, "subfolder": subfolder, "type": "temp"}
    return path, item, W, H


def _save_reference_mask_png(mask_tensor: torch.Tensor) -> tuple[str, dict, int, int]:
    """Write the first frame of a MASK tensor (B,H,W) as a grayscale L PNG into
    temp/. White (255) = masked region; the viewer tints it client-side.
    Returns (abs_path, item_dict, W, H).
    """
    mask_np = np.clip(255.0 * mask_tensor[0].cpu().numpy(), 0, 255).astype(np.uint8)
    H, W = mask_np.shape[:2]
    full_output_folder, filename, counter, subfolder, _ = folder_paths.get_save_image_path(
        _REF_MASK_PREFIX, folder_paths.get_temp_directory(), W, H
    )
    os.makedirs(full_output_folder, exist_ok=True)
    file = f"{filename}_{counter:05}_.png"
    path = os.path.join(full_output_folder, file)
    PILImage.fromarray(mask_np, "L").save(path, compress_level=4)
    item = {"filename": file, "subfolder": subfolder, "type": "temp"}
    return path, item, W, H


def _save_reference_video(video) -> tuple[str, dict]:
    """Write a VIDEO input into temp/ as mp4 and return (abs_path, item_dict).

    Through the core's `save_to`, which REMUXES instead of re-encoding whenever the source
    is already h264/mp4 - the common case, since that is what this pack writes.
    """
    width, height = video.get_dimensions()
    full_output_folder, filename, counter, subfolder, _ = folder_paths.get_save_image_path(
        _REF_VIDEO_PREFIX, folder_paths.get_temp_directory(), width, height
    )
    os.makedirs(full_output_folder, exist_ok=True)
    file = f"{filename}_{counter:05}_.mp4"
    path = os.path.join(full_output_folder, file)
    video.save_to(path, format=Types.VideoContainer.MP4)
    return path, {"filename": file, "subfolder": subfolder, "type": "temp"}


# ── REST endpoints ────────────────────────────────────────────────────────────

routes = PromptServer.instance.routes

def _serve_slot(kind: str, label: str) -> web.Response:
    """One slot's /view item, or 404 saying which half is missing."""
    entry = _slots().get(kind)
    if entry is None:
        return web.Response(status=404, text=f"No reference {label} set")
    path, item = entry
    if not os.path.isfile(path):
        return web.Response(status=404, text=f"Reference {label} file missing")
    return web.json_response(item)


@routes.get("/nkd/ref/get")
async def _nkd_ref_get(request: web.Request) -> web.Response:
    return _serve_slot("image", "image")


@routes.get("/nkd/ref/get_mask")
async def _nkd_ref_get_mask(request: web.Request) -> web.Response:
    return _serve_slot("mask", "mask")


@routes.get("/nkd/ref/get_video")
async def _nkd_ref_get_video(request: web.Request) -> web.Response:
    return _serve_slot("video", "video")


@routes.post("/nkd/ref/set_video")
async def _nkd_ref_set_video(request: web.Request) -> web.Response:
    """Adopt an already-rendered file as the reference, by /view item.

    This is what makes the compare loop usable without wiring anything: run, press "set as
    reference" in the viewer, change a parameter, run again, wipe between them. Going
    through a Reference node instead would mean re-queueing the graph just to nominate the
    thing you are already looking at.

    Resolution is as strict as the core's /view: the file must resolve inside one of
    ComfyUI's own directories, so a crafted request cannot point this at the filesystem.
    """
    if _is_cross_site(request):
        return web.Response(status=403, text="Cross-site requests are refused")
    try:
        body = await request.json()
    except Exception:
        return web.Response(status=400, text="Expected JSON")
    filename = str(body.get("filename") or "")
    subfolder = str(body.get("subfolder") or "")
    kind = str(body.get("type") or "output")
    if not filename or kind not in ("output", "temp", "input"):
        return web.Response(status=400, text="Bad reference")

    root = {"output": folder_paths.get_output_directory,
            "temp": folder_paths.get_temp_directory,
            "input": folder_paths.get_input_directory}[kind]()
    path = os.path.abspath(os.path.join(root, subfolder, filename))
    if not folder_paths.is_within_directory(root, path) or not os.path.isfile(path):
        return web.Response(status=403, text="Outside the allowed directories")

    _slots()["video"] = (path, {"filename": filename, "subfolder": subfolder,
                                "type": kind})
    return web.json_response({"ok": True})


# ── Projects, "open folder", "save here" ──────────────────────────────────────

def _resolve_view(body: dict) -> tuple[str, str, str, str]:
    """`(abs_path, filename, subfolder, kind)` for a /view item, or raise.

    The containment rule is the core's: resolve inside one of ComfyUI's own directories or
    do not resolve at all. Same shape as `_nkd_ref_set_video` above - one helper now that
    three routes need it.
    """
    filename = os.path.basename(str(body.get("filename") or ""))     # a name, as /view does
    subfolder = str(body.get("subfolder") or "")
    kind = str(body.get("type") or "output")
    if not filename or kind not in ("output", "temp", "input"):
        raise ValueError("Bad file reference")
    root = {"output": folder_paths.get_output_directory,
            "temp": folder_paths.get_temp_directory,
            "input": folder_paths.get_input_directory}[kind]()
    path = os.path.abspath(os.path.join(root, subfolder, filename))
    if not folder_paths.is_within_directory(root, path) or not os.path.isfile(path):
        raise PermissionError("Outside the allowed directories")
    return path, filename, subfolder, kind


def _is_cross_site(request: web.Request) -> bool:
    """Did the browser mark this request as coming from another site (a CSRF page)?

    `Sec-Fetch-Site` is set by the browser itself and JS cannot override it. Same policy as
    ComfyUI's own origin check, so a deployment behind a proxy or on a sibling subdomain
    (`same-site`) works here as it does for the rest of the API, and it still holds when
    `--enable-cors-header` swaps that check out.
    """
    return request.headers.get("Sec-Fetch-Site") == "cross-site"


@routes.post("/nkd/video/view_export")
async def _nkd_video_view_export(request: web.Request) -> web.Response:
    """Shift+click on the Video Viewer's download: the clip as it is on screen, as an mp4.

    Written to temp/ (a review copy, not a deliverable) next to nothing else, and handed back
    as a /view item for the browser to download. The work runs off the event loop: a long
    clip takes seconds, and the server must keep answering meanwhile.
    """
    if _is_cross_site(request):
        return web.Response(status=403, text="Cross-site requests are refused")
    try:
        body = await request.json()
        a_path, a_name, _, _ = _resolve_view(body.get("a") or {})
        b_path = _resolve_view(body["b"])[0] if body.get("b") else None
        extra_paths = [_resolve_view(x)[0] if x else None for x in (body.get("extras") or [])[:2]]
        mode = str(body.get("mode") or "off")
        blend = str(body.get("blend") or "normal")
        if mode not in ("off", "wipe", "difference", "over", "sheet", "hold")                 or blend not in nkd_video.VIEW_BLENDS:
            raise ValueError("Unknown mode")
        first = body.get("counter_from")
        kw = dict(wipe=float(body.get("wipe", 0.5)), blend=blend,
                  opacity=float(body.get("opacity", 0.5)),
                  tag_a=str(body.get("tag_a") or ""), tag_b=str(body.get("tag_b") or ""),
                  tag_c=str(body.get("tag_c") or ""), tag_d=str(body.get("tag_d") or ""),
                  extra_paths=extra_paths,
                  counter_from=None if first is None else int(first))
    except PermissionError as exc:
        return web.Response(status=403, text=str(exc))
    except (ValueError, KeyError, TypeError) as exc:
        return web.Response(status=400, text=str(exc))
    folder = os.path.join(folder_paths.get_temp_directory(), "NKDVideoViewer")
    os.makedirs(folder, exist_ok=True)
    stem = os.path.splitext(a_name)[0]
    dst = os.path.join(folder, f"{stem}_view_{mode}.mp4")
    try:
        await asyncio.to_thread(nkd_video.export_view, a_path, b_path, dst, mode, **kw)
    except Exception as exc:  # a file the decoder cannot read: say so instead of a 500
        print(f"[NKD Video] view export failed ({exc!r})")
        return web.Response(status=422, text="Could not build the view")
    return web.json_response(nkd_video._view_item(dst, "temp"))


@routes.get("/nkd/project/config")
async def _nkd_project_config(request: web.Request) -> web.Response:
    return web.json_response(nkd_projects.load())


@routes.post("/nkd/project/active")
async def _nkd_project_active(request: web.Request) -> web.Response:
    if _is_cross_site(request):
        return web.Response(status=403, text="Cross-site requests are refused")
    try:
        body = await request.json()
    except Exception:
        return web.Response(status=400, text="Expected JSON")
    return web.json_response(
        nkd_projects.set_active(body.get("project"), body.get("category")))


# NOT `POST /nkd/project/config`, and this is a trap worth knowing about: hot reloaders
# re-sync routes by REPLACING handlers, and comfyui_lg_hotreload matches them by PATH ONLY,
# never by method (`__init__.py:352`). With a GET and a POST sharing one path, they share one
# aiohttp resource, so re-importing this module copied the POST handler over the GET one -
# after which a GET answered "Expected JSON", because it really was running the saver.
# Survives a restart, breaks again on the next reload. So: one path, one method.
@routes.post("/nkd/project/save")
async def _nkd_project_save(request: web.Request) -> web.Response:
    if _is_cross_site(request):
        return web.Response(status=403, text="Cross-site requests are refused")
    try:
        body = await request.json()
    except Exception:
        return web.Response(status=400, text="Expected JSON")
    if not isinstance(body, dict):
        return web.Response(status=400, text="Expected an object")
    # The counters are NEVER taken from the body: the page posts back its cached copy of
    # the whole config, which is stale by however many runs happened since it was fetched.
    # Writing it would rewind `last` and hand out versions that already exist on disk.
    body["versions"] = nkd_projects.load()["versions"]
    return web.json_response(nkd_projects.save(body))


@routes.post("/nkd/project/version")
async def _nkd_project_version(request: web.Request) -> web.Response:
    """Pin / unpin / set-next on the shared version. Writes one integer to the config."""
    if _is_cross_site(request):
        return web.Response(status=403, text="Cross-site requests are refused")
    try:
        body = await request.json()
        action = str(body.get("action") or "")
    except Exception:
        return web.Response(status=400, text="Expected JSON")
    if action not in ("pin", "unpin", "next"):
        return web.Response(status=400, text="action must be pin, unpin or next")
    return web.json_response(
        nkd_projects.set_version(body.get("project"), action, body.get("value")))


@routes.post("/nkd/save")
async def _nkd_save(request: web.Request) -> web.Response:
    """Copy a preview out of temp/ into the active project's folder.

    The Popup Preview's "save" used to be an `<a download>` - the browser's Downloads
    folder, which is the one place a project system cannot reach. This puts the file where
    the render would have gone.

    Copy, never re-encode: the bytes already exist and are already what the user is looking
    at. `%project%`/`%category%` are resolved here; `%node%` and `%date:...%` arrive already
    expanded, because only the frontend knows the node's title and the core expands its own
    date token at submit time.
    """
    if _is_cross_site(request):
        return web.Response(status=403, text="Cross-site requests are refused")
    try:
        body = await request.json()
    except Exception:
        return web.Response(status=400, text="Expected JSON")
    try:
        src, filename, _, _ = _resolve_view(body)
    except ValueError as exc:
        return web.Response(status=400, text=str(exc))
    except PermissionError as exc:
        return web.Response(status=403, text=str(exc))

    try:
        full_folder, out_name, subfolder = _project_target(
            body, os.path.splitext(filename)[1] or ".png")
    except Exception as exc:  # the core refuses a folder outside output/
        print(f"[NKD Projects] save target refused ({exc!r})")
        return web.Response(status=400, text="Bad save target")
    os.makedirs(full_folder, exist_ok=True)
    shutil.copy2(src, os.path.join(full_folder, out_name))
    return web.json_response({"filename": out_name, "subfolder": subfolder, "type": "output",
                              "path": os.path.join(full_folder, out_name)})


def _project_target(body: dict, ext: str) -> tuple[str, str, str]:
    """Where a preview lands in the active project: (full_folder, out_name, subfolder)."""
    cfg = nkd_projects.load()
    prefix = nkd_video.resolve_tokens(
        str(body.get("prefix") or cfg["image_prefix"]), nkd_projects.tokens())
    # Versioning matches the video viewer (off/auto/manual) so this copy no longer just
    # stamps a bare counter — the frontend chip menu picks the mode.
    return nkd_video.save_target(
        prefix, folder_paths.get_output_directory(), ext,
        str(body.get("versioning") or "off"), int(body.get("version") or 1))


@routes.post("/nkd/share")
async def _nkd_share(request: web.Request) -> web.Response:
    """Write a copy with no workflow inside, named `..._share`, for posting in public.

    A file that is already in output/ gets its copy next to it. A preview still in temp/
    goes where Save would have put it, so the copy survives too.
    """
    if _is_cross_site(request):
        return web.Response(status=403, text="Cross-site requests are refused")
    try:
        body = await request.json()
    except Exception:
        return web.Response(status=400, text="Expected JSON")
    try:
        src, filename, subfolder, kind = _resolve_view(body)
    except ValueError as exc:
        return web.Response(status=400, text=str(exc))
    except PermissionError as exc:
        return web.Response(status=403, text=str(exc))

    stem, ext = os.path.splitext(filename)
    if kind == "output":
        full_folder = os.path.dirname(src)
    else:
        try:
            full_folder, out_name, subfolder = _project_target(body, ext or ".png")
        except Exception as exc:
            print(f"[NKD Projects] share target refused ({exc!r})")
            return web.Response(status=400, text="Bad save target")
        stem = os.path.splitext(out_name)[0]
    if not stem.endswith(nkd_video.SHARE_SUFFIX):       # sharing a share copy: same name
        stem = stem.rstrip("_") + nkd_video.SHARE_SUFFIX
    out_name = stem + ext
    dst = os.path.join(full_folder, out_name)
    os.makedirs(full_folder, exist_ok=True)
    if os.path.abspath(dst) != os.path.abspath(src):
        nkd_video.copy_without_metadata(src, dst)
    return web.json_response({"filename": out_name, "subfolder": subfolder, "type": "output",
                              "path": dst})


class NKDReferenceImage(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="NKDReferenceImage",
            display_name="😺NKD Reference",
            category="😺NKD Nodes/Preview",
            description=(
                "Captures the connected IMAGE, MASK or VIDEO as the workflow's active "
                "reference. Any NKD Popup Preview node can then press-and-hold to "
                "flash a reference image over the current preview, or overlay a "
                "reference mask (tinted, adjustable) on top of it; NKD Video Viewer "
                "wipes between its own render and a reference video. Image, mask and "
                "video are separate slots — wire several Reference nodes to have more "
                "than one. Within each slot the last executed node wins."
            ),
            # MultiType accepts IMAGE, MASK or VIDEO on one wildcard input, disambiguated
            # at runtime — same pattern as KJNodes' "Preview Image Or Mask" and Comfy's
            # official Resize Image/Mask.
            inputs=[io.MultiType.Input("image", [io.Image, io.Mask, io.Video])],
            outputs=[],
            is_output_node=True,
            not_idempotent=True,
        )

    @classmethod
    def fingerprint_inputs(cls, image):
        # not_idempotent alone wasn't reliably forcing re-execution for this
        # output-only node, so we make the cache invalidate every time.
        return float("nan")

    @classmethod
    def execute(cls, image):
        # A VIDEO is not a tensor at all. Detected by DUCK TYPING rather than by class, so
        # any VideoInput implementation works — the same rule `classify` uses in
        # nkd_timeline.py.
        if not isinstance(image, torch.Tensor):
            if not (hasattr(image, "get_components") and hasattr(image, "save_to")):
                raise ValueError(
                    "😺NKD Reference got something that is not an image, mask or video.")
            _slots()["video"] = _save_reference_video(image)
            return io.NodeOutput()
        # MASK tensors are (B,H,W) → ndim 3; IMAGE tensors are (B,H,W,C) → ndim 4.
        if image.ndim == 3:
            path, item, _W, _H = _save_reference_mask_png(image)
            _slots()["mask"] = (path, item)
        else:
            path, item, _W, _H = _save_reference_png(image)
            _slots()["image"] = (path, item)
        return io.NodeOutput()


# ── NKDPopupPreviewNode ───────────────────────────────────────────────────────

class NKDPopupUI(_UIOutput):
    """PreviewImage plus this node's OWN wired reference/mask items.

    The popup viewer already flashes a reference and tints a mask, but only from the
    GLOBAL NKD Reference slot - so two viewers show the same thing. Carrying the items in
    this node's UI payload lets the frontend prefer them for THIS node, the same way the
    video viewer's wired `reference` input wins over the global slot. Nothing wired ->
    neither key is emitted and the viewer falls back to the global slot, unchanged.
    """

    def __init__(self, images_ui, ref=None, mask=None, name=None):
        self._images = images_ui
        self._ref = ref
        self._mask = mask
        self._name = name

    def as_dict(self):
        d = dict(self._images.as_dict())   # {"images": [...]}
        if self._ref:
            d["nkd_ref"] = [self._ref]
        if self._mask:
            d["nkd_mask"] = [self._mask]
        if self._name:
            # The RESOLVED folder/name of this run. A LINKED value does not exist in the
            # browser (it is produced while the graph runs), so the save path has to come
            # back with the UI payload - which survives a cache hit and a reload, unlike a
            # send_sync push (verified: re-queueing a cache hit still saves the wired name).
            # ONE ENTRY PER IMAGE, so the list stays the same length as `images` and the
            # viewer can index it by the still it is showing: the core CONCATENATES these
            # lists across the passes of a swept list, and a single `[0]` would then save
            # every pass under the first one's name.
            d["nkd_name"] = [self._name] * max(1, len(d.get("images") or []))
        return d


class NKDPopupPreviewNode(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="NKDPopupPreviewNode",
            display_name="😺NKD Popup Preview / Saver",
            category="😺NKD Nodes/Preview",
            description=(
                "Preview an image in a floating window on top of the browser. "
                "The window can be moved to a secondary monitor and maximised. "
                "Saves the still into the active project's folder, with an optional "
                "per-node folder/name override and off/auto versioning. Wire the optional "
                "reference/mask inputs to compare against them right here instead of a "
                "far-away NKD Reference node."
            ),
            # `reference`/`mask` are OPTIONAL and appended AFTER `image`, so a saved workflow
            # (which only ever had `image` wired at socket 0) is untouched. A wired reference
            # is flashed (press-and-hold) in the viewer; a wired mask is a tinted overlay.
            inputs=[
                io.Image.Input("image", display_name="image (A)"),
                io.Image.Input(
                    "reference", optional=True, display_name="reference (B)",
                    tooltip="Optional reference image — hold in the viewer to flash it over "
                            "this preview (A/B). Wins over the global NKD Reference slot."),
                io.Mask.Input(
                    "mask", optional=True,
                    tooltip="Optional mask — shown as a tinted overlay in the viewer. "
                            "Wins over the global NKD Reference mask."),
                # Hidden and written by the right-click "Track widget" mark (src/labels.ts),
                # same list the Video Viewer gets. The values are burned into the PREVIEW
                # only, so Save/Copy keep them (a test still says what made it) while the
                # `image` output stays clean.
                io.String.Input("labels", default=""),
                # Real schema inputs so they can be WIRED (a frontend-only widget has no
                # socket). The save still runs in the frontend; the executed value travels
                # back in the UI payload above. NO cache cost: the frontend puts EVERY
                # widget in the prompt whether or not the schema declares it (verified:
                # the frontend-only `open_on_run` is in `graphToPrompt().output[id].inputs`
                # too), so these two were already in the signature.
                io.String.Input(
                    "filename_prefix", default="%project%/%category%/", optional=True,
                    tooltip="Folder for the saved still (tokens: %project% %category% %node% "
                            "%date:yyyy-MM-dd%). Empty uses the active project's prefix."),
                io.String.Input(
                    "filename", default="NKD", optional=True,
                    tooltip="File name for the saved still. Empty keeps the prefix's own name."),
            ],
            # Pass-through so the preview can sit inline in a chain instead of dangling.
            outputs=[io.Image.Output(display_name="image", tooltip="The input image, untouched.")],
            is_output_node=True,
            not_idempotent=True,
            hidden=[io.Hidden.prompt, io.Hidden.extra_pnginfo, io.Hidden.unique_id],
        )

    @classmethod
    def execute(cls, image, reference=None, mask=None, labels="",
                filename_prefix="%project%/%category%/", filename="NKD"):
        ref_item = _save_reference_png(reference)[1] if reference is not None else None
        mask_item = _save_reference_mask_png(mask)[1] if mask is not None else None
        # Our own call count is this pass's position in a swept list (see nkd_video).
        counts = nkd_video._pass_counts()
        key = str(cls.hidden.unique_id)
        pass_index = counts.get(key, 0)
        counts[key] = pass_index + 1
        lines = nkd_video.label_lines(labels, cls.hidden.prompt, pass_index)
        shown = nkd_video.burn_labels(image, lines) if lines else image
        return io.NodeOutput(
            image, ui=NKDPopupUI(ui.PreviewImage(shown, cls=cls), ref_item, mask_item,
                                 {"prefix": str(filename_prefix or ""),
                                  "filename": str(filename or "")}))


# ── Extension ─────────────────────────────────────────────────────────────────

class NKDExtension(ComfyExtension):
    @override
    async def get_node_list(self) -> list[type[io.ComfyNode]]:
        return [NKDPopupPreviewNode, NKDReferenceImage, NKDTimeline,
                NKDAudioTimeline, NKDFreezeFrames, NKDVideoViewer,
                NKDLivePreview, NKDLivePreviewFrames]

async def comfy_entrypoint() -> NKDExtension:
    return NKDExtension()
