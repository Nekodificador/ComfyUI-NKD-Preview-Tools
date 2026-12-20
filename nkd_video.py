"""
😺NKD Video Viewer — encode once, watch it properly.

Why this exists at all: the core only writes mp4/h264 (`SaveVideo`) and vp9/av1
(`SaveWEBM`), and both hand the browser a bare `<video>`. Video Helper Suite has the
formats but transcodes every preview into a streaming WebM WITHOUT Range support, which is
precisely why its preview cannot be scrubbed. Here the encoded file is served RAW through
`/view`, which aiohttp delivers with `FileResponse` — Range included — so the `<video>`
seeks natively. Same reasoning as `src/timeline/media.ts`.

Encoding goes through **PyAV**, already a hard dependency of the core
(`comfy_extras/nodes_video.py` imports it at module level), so this adds nothing new. It
cannot go through `VideoFromComponents.save_to`, which is wired to h264/mp4/aac
(`comfy_api/latest/_input_impl/video_types.py:833`).
"""

import json
from collections.abc import Mapping
import os
import re
import shutil
import time
import weakref
from fractions import Fraction

import av
import folder_paths
import numpy as np
import torch
from PIL import Image as PILImage, ImageDraw, ImageFont
from typing_extensions import override

import comfy.utils
from comfy.cli_args import args
from comfy_api.latest import InputImpl, Types, io
from comfy_api.latest._io import _UIOutput

# Both spellings on purpose: ComfyUI imports this as part of the package, the tests import
# it flat (`from nkd_video import ...`), and a bare relative import breaks the second.
try:
    from . import nkd_projects
except ImportError:  # pragma: no cover - flat import, tests only
    import nkd_projects


# ── Output naming, the way a Write node does it ───────────────────────────────
# Nuke puts the version between the name and the frame padding
# (`final_comp_v01.####.exr`), and studio convention repeats it in the FOLDER too
# (`sh001_comp_v001/sh001_comp_v001.####.exr`) so a stray file still says which version it
# is. ComfyUI has tokens (Save Image Extended, SaveImageWithMetaData) but nothing has
# versioning, which is the gap this fills.
#
# `%date:...%` and `%NodeTitle.widget%` are already resolved by the FRONTEND before the
# prompt is sent (`applyTextReplacements`, exported on `comfyAPI.utils`), which also
# sanitises the substituted value so a widget cannot inject a path separator. What is left
# here are the tokens only the backend can know, because they describe the render that just
# happened.
#
# Kept in this file rather than a module of its own: `nkd_timeline.py` is self-contained for
# the same reason, so the tests can import it flat.

VERSION_RE = re.compile(r"%v(#+)%")
# A widget value that names a media file (`%source%`). The ` [input]` suffix some loaders add
# is cut before the stem is taken.
MEDIA_FILE_RE = re.compile(
    r"\.(mp4|mov|webm|mkv|avi|m4v|gif|webp|png|jpe?g|exr|tiff?|dpx)(\s*\[\w+\])?$", re.IGNORECASE)
# The combo label of the shared, per-run version (see `nkd_projects.claim_version`).
PROJECT_VERSIONING = "project (shared)"


def resolve_tokens(prefix: str, ctx: dict) -> str:
    """Replace the render-time tokens. `%v###%` is handled separately, by `apply_version`."""
    out = prefix
    out = re.sub(r"%time:([^%]*)%",
                 lambda m: time.strftime(m.group(1) or "%H-%M-%S"), out)
    for key, value in ctx.items():
        out = out.replace(f"%{key}%", str(value))
    return out


def _version_pattern(part: str, pad: int) -> re.Pattern | None:
    """Turn one path segment containing `%v###%` into a regex with the number captured.

    The tail accepts `.` OR `_` after the number: anything that STARTS with the
    versioned stem occupies that version — `NKD_v001_labeled.mp4` claims v001 just as
    much as `NKD_v001.mp4` does. Extension-only matching let a run that wrote ONLY the
    labeled copy hand out v001 again next to it (reported by Neko, 2026-08-18).
    """
    if not VERSION_RE.search(part):
        return None
    escaped = VERSION_RE.sub("\x00", part)
    escaped = re.escape(escaped).replace("\x00", rf"(\d{{{pad},}})")
    return re.compile(rf"^{escaped}(?:[._].*)?$", re.IGNORECASE)


def next_version(root: str, prefix: str, pad: int) -> int:
    """The lowest unused version, found by scanning where the token actually sits.

    The token can be in a FOLDER (`shot/v%v###%/name`) or in the FILE NAME
    (`shot/name_v%v###%`), and studios use both at once. So: walk down the fixed part of the
    path, stop at the first segment carrying the token, and scan THAT directory for
    neighbours matching the same pattern.

    Returns 1 when nothing matches - including when the directory does not exist yet, which
    is the common first-run case.
    """
    parts = prefix.replace("\\", "/").split("/")
    fixed: list[str] = []
    for part in parts:
        pattern = _version_pattern(part, pad)
        if pattern is None:
            fixed.append(part)
            continue
        folder = os.path.join(root, *fixed) if fixed else root
        # The prefix comes from a request: never list a folder outside the root.
        if not folder_paths.is_within_directory(root, folder):
            return 1
        try:
            entries = os.listdir(folder)
        except OSError:
            return 1
        best = 0
        for entry in entries:
            m = pattern.match(entry)
            if m:
                best = max(best, int(m.group(1)))
        return best + 1
    return 1


def apply_version(prefix: str, version: int) -> str:
    """Stamp the version into every `%v###%`, each padded by its own hash count."""
    return VERSION_RE.sub(lambda m: str(version).zfill(len(m.group(1))), prefix)


# `v001`: three digits is the convention everywhere, and it is what gets appended when
# versioning is on but the prefix carries no token of its own.
DEFAULT_VERSION_PAD = 3


def version_pad(prefix: str) -> int:
    """Hash count of the first version token, or the default if there is none."""
    m = VERSION_RE.search(prefix)
    return len(m.group(1)) if m else DEFAULT_VERSION_PAD


def has_version(prefix: str) -> bool:
    return bool(VERSION_RE.search(prefix))


def save_target(prefix: str, root: str, ext: str,
                versioning: str = "off", version: int = 1) -> tuple[str, str, str]:
    """Where a copied still lands: (full_folder, out_name, subfolder).

    Same naming machinery the video viewer uses (`_resolve_prefix`), pulled out so the
    Popup Preview's `/nkd/save` copy gets versioning too instead of only a raw counter:
      off    -> a `_00001_` counter, the core's SaveImage convention (never overwrites).
      auto   -> `_vNNN` at the next free version.
      manual -> `_vNNN` at exactly `version` (re-saving overwrites, like a Write node).
    The version token is appended to the NAME when the prefix carries none, exactly as
    `_resolve_prefix` does.
    """
    if versioning != "off":
        if not has_version(prefix):
            prefix = f"{prefix}_v%v{'#' * DEFAULT_VERSION_PAD}%"
        used = version if versioning == "manual" else next_version(root, prefix, version_pad(prefix))
        prefix = apply_version(prefix, used)
        full_folder, name, _, subfolder, _ = folder_paths.get_save_image_path(prefix, root)
        return full_folder, f"{name}{ext}", subfolder
    full_folder, name, counter, subfolder, _ = folder_paths.get_save_image_path(prefix, root)
    return full_folder, f"{name}_{counter:05}_{ext}", subfolder


# ── Formats ───────────────────────────────────────────────────────────────────
# The key IS the combo label, so it reads as "container / codec" the way an export dialog
# does. Everything downstream keys off this table rather than off scattered ifs.
# `preview` says what the BROWSER can do with the result, which is not the same question as
# what the format is good for:
#   video - a seekable <video>: the full scrubbing viewer.
#   image - an <img>: it animates, but the format has no seekable stream, so no scrub.
#   none  - nothing the browser will open. A poster frame is written alongside so the node
#           still shows what was rendered instead of a broken box.
#
# `mime` is what the VIEWER asks `canPlayType` about, rather than the backend deciding: what
# a browser will play is a property of the MACHINE, not of the file. Costs nothing and keeps
# the judgement where the answer actually lives.
FORMATS = {
    "mp4 / h264": {"ext": "mp4", "vcodec": "libx264", "acodec": "aac", "preview": "video",
                   "mime": 'video/mp4; codecs="avc1.42E01E"', "poster": False},
    # h265 is DELIBERATELY ABSENT and this is not an oversight. Do not add it back without
    # testing it to destruction first: what ruled it out is not a quality question.
    "webm / vp9": {"ext": "webm", "vcodec": "libvpx-vp9", "acodec": "libopus",
                   "preview": "video", "mime": 'video/webm; codecs="vp9"', "poster": False},
    # ProRes is the one case with no argument: no browser implements it and none will. It is
    # an editing intermediate, not a delivery format.
    "mov / prores": {"ext": "mov", "vcodec": "prores_ks", "acodec": "pcm_s16le",
                     "preview": "none", "mime": None, "poster": True},
    "gif": {"ext": "gif", "vcodec": None, "acodec": None, "preview": "image",
            "mime": None, "poster": False},
    "webp": {"ext": "webp", "vcodec": None, "acodec": None, "preview": "image",
             "mime": None, "poster": False},
    "png sequence": {"ext": "png", "vcodec": None, "acodec": None, "preview": "none",
                     "mime": None, "poster": True},
}

# prores_ks profile numbers, straight from ffmpeg.
#
# **4444 is the only profile with an alpha plane** (vp9 is the pack's other alpha path).
#
# The pixel format here is what the encoder is ASKED for, which is not what ends up in the
# file, and asking for the stored one directly fails to open. So this is the value that has
# to be here - a test pinning the stored format instead would be pinning the wrong one.
PRORES_PROFILES = {
    "proxy": (0, "yuv422p10le"),
    "lt": (1, "yuv422p10le"),
    "standard": (2, "yuv422p10le"),
    "hq": (3, "yuv422p10le"),
    "4444": (4, "yuva444p10le"),
}


# ── Re-encode avoidance ───────────────────────────────────────────────────────
# Bumping the version bumps an INPUT, so ComfyUI's signature changes and the node re-runs -
# correct, but the only thing that actually changed is where the file goes. Re-encoding a
# long clip to rename it is absurd, so an identical render is COPIED instead.
#
# "Identical" is decided by tensor IDENTITY, not by hashing:
#
# - Hashing the frames costs about a second per gigabyte, on every run, forever.
# - Reconstructing ComfyUI's own signature from `hidden.prompt` looks tempting and is WRONG:
#   it would miss `IS_CHANGED`. A Load Video pointing at a file whose CONTENTS were replaced
#   keeps the exact same prompt entry, so that signature would match and we would happily
#   copy the previous, stale render.
# - Object identity has neither problem. When an upstream node is served from ComfyUI's
#   cache it hands back the SAME tensor object; when it re-executes - for any reason,
#   including IS_CHANGED - it builds a new one. So `is` answers exactly the question.
#
# Held as WEAK references: a strong one would pin whole frame batches (gigabytes) alive for
# the rest of the session. If the tensor is collected the ref dies and we simply re-encode,
# which is the safe direction to fail in.
_ENCODED: dict[str, dict] = {}


def _weak(tensor):
    """A weakref to a tensor, or None. Never raises - not everything is weak-referenceable."""
    try:
        return weakref.ref(tensor) if tensor is not None else None
    except TypeError:
        return None


def _same_object(ref, obj) -> bool:
    """True when `ref` still points at exactly `obj`. A dead ref is never a match."""
    if ref is None and obj is None:
        return True
    if ref is None or obj is None:
        return False
    return ref() is obj


def reusable_render(node_key: str, images, audio_wave, settings: tuple,
                    ext: str) -> str | None:
    """Path of a previous render that is byte-for-byte what we are about to make."""
    prev = _ENCODED.get(node_key)
    if not prev or prev["settings"] != settings or prev["ext"] != ext:
        return None
    if not (_same_object(prev["images"], images) and _same_object(prev["audio"], audio_wave)):
        return None
    # The user may have moved or deleted it since; a missing source is not reusable.
    return prev["path"] if os.path.isfile(prev["path"]) else None


def remember_render(node_key: str, images, audio_wave, settings: tuple, ext: str,
                    path: str) -> None:
    _ENCODED[node_key] = {
        "images": _weak(images), "audio": _weak(audio_wave),
        "settings": settings, "ext": ext, "path": path,
    }


def parse_trim(text: str, frames: int) -> tuple[int, int] | None:
    """The `trim` widget's `{"in": a, "out": b}` (inclusive frames) clamped to the clip,
    or None when it keeps every frame."""
    try:
        data = json.loads(text) if text else None
        a, b = int(data["in"]), int(data["out"])
    except (ValueError, TypeError, KeyError):
        return None
    a, b = sorted((max(0, min(frames - 1, a)), max(0, min(frames - 1, b))))
    return None if (a, b) == (0, frames - 1) else (a, b)


def trim_audio(audio: dict | None, a: int, b: int, fps: float) -> dict | None:
    """The stretch of `audio` under frames a..b."""
    if not isinstance(audio, Mapping) or audio.get("waveform") is None:
        return audio
    rate = audio["sample_rate"]
    s0, s1 = round(a * rate / fps), round((b + 1) * rate / fps)
    return {**audio, "waveform": audio["waveform"][..., s0:s1]}


def _decompose(media):
    """(images, audio, fps or None) out of an IMAGE, a MASK or a VIDEO.

    A MASK **is** a sequence of greyscale frames and an IMAGE **is** a sequence, so all
    three arrive at the encoder by the same road - the same reasoning as `classify` in
    `nkd_timeline.py`, and the same duck typing for VIDEO so any `VideoInput`
    implementation works rather than one concrete class.
    """
    if isinstance(media, torch.Tensor):
        # MASK is (B,H,W) → ndim 3; IMAGE is (B,H,W,C) → ndim 4.
        if media.ndim == 3:
            media = media.unsqueeze(-1).repeat(1, 1, 1, 3)
        return media, None, None
    if not (hasattr(media, "get_components") and hasattr(media, "get_frame_rate")):
        raise ValueError("😺NKD Video Viewer got something that is not an image, "
                         "mask or video.")
    components = media.get_components()
    return components.images, components.audio, float(components.frame_rate)


def _view_item(path: str, kind: str = "temp") -> dict:
    """The `/view` item (filename + subfolder) for a file already written under a root."""
    root = (folder_paths.get_temp_directory() if kind == "temp"
            else folder_paths.get_output_directory())
    rel = os.path.relpath(path, root)
    return {"filename": os.path.basename(rel),
            "subfolder": os.path.dirname(rel).replace("\\", "/"),
            "type": kind}


# The reference is a PREVIEW artefact, never a deliverable: it goes to temp/ (which ComfyUI
# empties) as h264, because that is the one thing every browser can play and seek.
REFERENCE_PREFIX = "NKDVideoViewer/ref"
REFERENCE_CRF = 23.0


class NKDVideoUI(_UIOutput):
    """A UI payload the CORE frontend does not recognise.

    Deliberate: returning `ui.PreviewVideo` would make ComfyUI render its own player on top
    of ours, so the node would carry two. Our own key means only our widget reacts.
    """

    def __init__(self, result: dict, meta: dict):
        self.result = result
        self.meta = meta

    def as_dict(self):
        # Every file in a list of its own at the top level: named inside `nkd_meta` it may
        # never reach a page that is not served by this machine. Put back together by
        # `adopt` in src/video/register.ts.
        meta = dict(self.meta)
        c, d = meta.pop("compare")
        files = {"nkd_reference": [meta.pop("reference")], "nkd_compare_c": [c],
                 "nkd_compare_d": [d], "nkd_player": [meta.pop("player")],
                 "nkd_poster": [meta.pop("poster")], "nkd_labeled": [meta.pop("labeled")],
                 "nkd_frames": meta.pop("frames")}
        return {"nkd_video": [self.result], "nkd_meta": [meta],
                **{k: v for k, v in files.items() if v and v[0]}}


# ── Encoding ──────────────────────────────────────────────────────────────────

def _to_u8(frame: torch.Tensor, channels: int) -> np.ndarray:
    """One frame of an IMAGE tensor as HxWxC uint8."""
    return (frame[..., :channels] * 255).clamp(0, 255).byte().cpu().numpy()


def _to_u16(frame: torch.Tensor, channels: int) -> np.ndarray:
    """One frame as HxWxC uint16, for ProRes: its 10/12-bit planes are wasted on 8-bit input."""
    return ((frame[..., :channels].float() * 65535).round().clamp(0, 65535)
            .to(torch.int32).cpu().numpy().astype(np.uint16))


def _add_audio_stream(container, audio: dict | None, codec: str | None,
                      max_seconds: float):
    """Declare the audio stream and prepare its source frame.

    **Must run before the first video packet is muxed.** The container writes its header on
    that first packet; a stream added afterwards is missing from the header, gets no
    time base, and every packet on it dies with "Cannot rebase to zero time".
    """
    if not audio or not codec:
        return None
    rate = int(audio["sample_rate"])
    wave = audio["waveform"][0]                       # (channels, samples)
    wave = wave[:, : max(1, int(rate * max_seconds))]  # never outrun the picture
    layout = {1: "mono", 2: "stereo", 6: "5.1"}.get(wave.shape[0], "stereo")

    # Opus only accepts 48 kHz, so a 44.1 kHz track has to be resampled. Going through
    # AudioResampler covers every codec rather than special-casing that one.
    stream = container.add_stream(codec, rate=48000 if codec == "libopus" else rate)
    stream.layout = layout
    src = av.AudioFrame.from_ndarray(
        wave.float().cpu().contiguous().numpy(), format="fltp", layout=layout)
    src.sample_rate = rate
    # Without a pts AND a time base the resampler emits frames with no timestamp, and the
    # muxer rejects them rather than assuming a start.
    src.pts = 0
    src.time_base = Fraction(1, rate)
    return stream, src


def _write_audio(container, prepared) -> None:
    if prepared is None:
        return
    stream, src = prepared
    resampler = av.audio.resampler.AudioResampler(
        format=stream.format, layout=stream.layout, rate=stream.rate)
    for frame in resampler.resample(src):
        for packet in stream.encode(frame):
            container.mux(packet)
    for packet in stream.encode(None):
        container.mux(packet)


def encode_video(images: torch.Tensor, path: str, spec: dict, fps: float,
                 crf: float, preset: str | None, audio: dict | None,
                 metadata: dict | None, pbar: comfy.utils.ProgressBar | None,
                 profile: str | None = None) -> None:
    """h264 / vp9 / ProRes through PyAV.

    **Alpha survives on ProRes 4444 and vp9.** Both checked by encoding a half-transparent
    clip and reading it back:

    - **ProRes 4444: yes.** Comes back with alpha 0 on one side and 255 on the other.
    - **vp9: yes, as `yuva420p`.** The alpha plane lives in WebM's `BlockAdditional`, and
      only libvpx decodes it: FFmpeg's built-in `vp9` decoder (what `container.decode`
      picks) silently drops it, which is what made this look impossible once. Browsers use
      libvpx, so the file plays transparent in Chrome.
    - h264 has no alpha path at all.

    Everywhere else the alpha is flattened.
    """
    # mp4 drops any tag it does not recognise unless `use_metadata_tags` is on, so without
    # this the embedded prompt silently vanishes. `faststart` earns its place separately:
    # it moves the moov atom to the front, which is what lets a <video> start playing and
    # seeking without pulling the whole file first - the point of this node's viewer.
    open_kwargs = {"mode": "w"}
    if spec["ext"] == "mp4":
        open_kwargs["options"] = {"movflags": "use_metadata_tags+faststart"}
    # yuv420p (every codec here except ProRes) subsamples chroma 2x2, so libx264/libvpx
    # reject an odd width or height outright ("width not divisible by 2") instead of
    # rounding it themselves. Any odd-dimensioned IMAGE batch hits this — a free-drag crop
    # is the easiest way to get one, but it is not the only one — so the guard belongs here,
    # the one place every h264/vp9 render already routes through, not in each upstream node.
    # A 1px edge crop is imperceptible; padding would have to fabricate a column instead.
    if spec["vcodec"] != "prores_ks":
        h, w = images.shape[1], images.shape[2]
        if h % 2 or w % 2:
            images = images[:, :h - h % 2, :w - w % 2, :]

    container = av.open(path, **open_kwargs)
    try:
        if metadata:
            for key, value in metadata.items():
                container.metadata[key] = json.dumps(value)
        stream = container.add_stream(
            spec["vcodec"], rate=Fraction(round(fps * 1000), 1000))
        stream.width = images.shape[2]
        stream.height = images.shape[1]
        stream.bit_rate = 0
        if spec["vcodec"] == "prores_ks":
            # ProRes is quality-by-PROFILE, not by crf: the profile picks the bitrate class
            # and the pixel format together, and 4444 is the only one with an alpha plane.
            number, pix_fmt = PRORES_PROFILES.get(profile or "hq", PRORES_PROFILES["hq"])
            stream.pix_fmt = pix_fmt
            stream.options = {"profile": str(number)}
            alpha = number == 4 and images.shape[-1] == 4
        else:
            alpha = spec["vcodec"] == "libvpx-vp9" and images.shape[-1] == 4
            stream.pix_fmt = "yuva420p" if alpha else "yuv420p"
            stream.options = {"crf": str(int(crf))}
            if preset and spec["vcodec"] == "libx264":
                stream.options["preset"] = preset
        # Before the first mux, or the stream misses the header. See _add_audio_stream.
        prepared = _add_audio_stream(
            container, audio, spec["acodec"], len(images) / max(fps, 1e-6))

        channels = 4 if alpha else 3
        if spec["vcodec"] == "prores_ks":
            fmt, convert = ("rgba64le" if alpha else "rgb48le"), _to_u16
        else:
            fmt, convert = ("rgba" if alpha else "rgb24"), _to_u8
        for frame in images:
            packet = stream.encode(av.VideoFrame.from_ndarray(convert(frame, channels), format=fmt))
            container.mux(packet)
            if pbar:
                pbar.update(1)
        container.mux(stream.encode(None))
        _write_audio(container, prepared)
    finally:
        container.close()


def copy_with_metadata(src: str, dst: str, metadata: dict | None, ext: str) -> None:
    """Copy a reused render, rewriting its embedded metadata on the way.

    A plain copy carries the PREVIOUS run's prompt, workflow and `nkd_render` block, so a
    v006 made by copying would claim to be v005 when dragged back into ComfyUI. A remux
    (packets only, no re-encode) is the cheap way to restamp it.

    mp4/mov only: a WebM's alpha lives in BlockAdditional, which a remux does not carry,
    and gif/webp/png never had the metadata to begin with. Those keep a plain copy, as
    does any file PyAV cannot remux (an old PyAV without `add_stream_from_template`).
    """
    if not metadata or ext not in ("mp4", "mov") or not _remux(src, dst, ext, metadata):
        shutil.copy2(src, dst)


def _remux(src: str, dst: str, ext: str, metadata: dict | None) -> bool:
    """Packets only, no re-encode; the new file carries `metadata` and nothing else."""
    opts = {"movflags": "use_metadata_tags+faststart"} if ext == "mp4" else {}
    try:
        with av.open(src) as inp, av.open(dst, mode="w", options=opts) as out:
            for k, v in (metadata or {}).items():
                out.metadata[k] = json.dumps(v)
            pairs = {s.index: out.add_stream_from_template(s)
                     for s in inp.streams if s.type in ("video", "audio")}
            for packet in inp.demux(*[inp.streams[i] for i in pairs]):
                if packet.dts is None:      # the demuxer's end-of-stream flush packets
                    continue
                packet.stream = pairs[packet.stream.index]
                out.mux(packet)
        return True
    except Exception as exc:
        print(f"[NKD Video] remux failed ({exc!r})")
        return False


def _strip_jpeg(src: str, dst: str) -> None:
    """The same JPEG minus its APP1 (EXIF / XMP) and comment segments: no re-encode."""
    data = open(src, "rb").read()
    out, i = bytearray(data[:2]), 2
    while i + 4 <= len(data) and data[i] == 0xFF and data[i + 1] != 0xDA:   # up to start-of-scan
        size = 2 + int.from_bytes(data[i + 2:i + 4], "big")
        if data[i + 1] not in (0xE1, 0xFE):
            out += data[i:i + size]
        i += size
    with open(dst, "wb") as f:
        f.write(out + data[i:])


SHARE_SUFFIX = "_share"


def copy_without_metadata(src: str, dst: str) -> None:
    """A copy with nothing embedded - no prompt, no workflow - for posting a render in public.

    Stills keep their exact pixels (PNG and WebP rewritten losslessly, a JPEG with its comment and
    EXIF segments dropped and the image data untouched), videos are remuxed without re-encoding. Animated
    stills and anything else are a plain copy: those never carried the graph to begin with.
    A WebM's alpha does not survive the remux, same as in `copy_with_metadata`.
    """
    ext = os.path.splitext(src)[1].lower().lstrip(".")
    if ext in ("jpg", "jpeg"):
        return _strip_jpeg(src, dst)
    if ext in ("png", "webp"):
        with PILImage.open(src) as im:
            if getattr(im, "n_frames", 1) == 1:
                im.save(dst, exif=b"", **({"lossless": True} if ext == "webp" else {}))
                return                           # PNG text chunks are only written when asked for
    elif ext in ("mp4", "mov", "webm", "mkv") and _remux(src, dst, ext, None):
        return
    shutil.copy2(src, dst)


PALETTE_SAMPLES = 16


def _gif_palette(images: torch.Tensor, colors: int) -> PILImage.Image:
    """One palette for the whole clip, sampled ACROSS it.

    Quantising each frame on its own is what makes a GIF shimmer: the table drifts frame to
    frame and flat areas crawl. But building it from the FIRST frame alone is just as wrong
    — a clip that opens on a fade gets a palette of near-blacks and everything after it
    collapses onto those few entries. Sampling evenly over the clip costs nothing here and
    is what ffmpeg's palettegen does for the same reason.
    """
    n = len(images)
    picks = {round(i * (n - 1) / max(1, PALETTE_SAMPLES - 1)) for i in range(PALETTE_SAMPLES)}
    sample = torch.cat([images[i] for i in sorted(picks)], dim=0)   # stack vertically
    return PILImage.fromarray(_to_u8(sample, 3), "RGB").quantize(
        colors=max(2, min(256, colors)), method=PILImage.Quantize.MEDIANCUT)


def encode_gif(images: torch.Tensor, path: str, fps: float, colors: int, dither: bool,
               pbar: comfy.utils.ProgressBar | None, max_size: int = 0) -> None:
    """Animated GIF, written as DELTA frames.

    The three levers on a GIF's size, biggest first: pixels (`max_size`), palette
    (`colors`), and how much of each frame has to be re-encoded at all.

    That third one was being thrown away. `disposal=2` makes PIL skip its delta path
    entirely (`GifImagePlugin._write_multiple_frames`: a previous frame disposed to
    background cannot be drawn on top of), so every frame was stored WHOLE even when only
    a mouth moved. Restore-to-background buys nothing here anyway — these frames are
    opaque RGB, each one covers the last. With `optimize=True` and the default disposal,
    PIL crops each frame to what changed and, when the palette has a spare index (i.e.
    `colors < 256`), fills the untouched area with transparency, which LZW then eats for
    almost nothing. Measured on a talking-head clip: 5.6 MB -> 1.4 MB, same pixels.

    `dither=False` compresses much better for the same reason: Floyd-Steinberg puts noise
    in every flat area, and noise is the one thing LZW cannot pack.
    """
    d = PILImage.Dither.FLOYDSTEINBERG if dither else PILImage.Dither.NONE
    master = _gif_palette(images, colors)
    frames = []
    for frame in images:
        im = PILImage.fromarray(_to_u8(frame, 3), "RGB")
        if max_size > 0 and max(im.size) > max_size:
            w, h = im.size
            r = max_size / max(w, h)
            im = im.resize((max(1, round(w * r)), max(1, round(h * r))),
                           PILImage.LANCZOS)
        frames.append(im.quantize(palette=master, dither=d))
        if pbar:
            pbar.update(1)
    frames[0].save(path, save_all=True, append_images=frames[1:], loop=0,
                   duration=max(1, round(1000 / max(fps, 1e-6))), optimize=True)


def encode_webp(images: torch.Tensor, path: str, fps: float, quality: int, lossless: bool,
                pbar: comfy.utils.ProgressBar | None) -> None:
    """Animated WebP. No palette to worry about - it is a true-colour format, unlike GIF."""
    frames = []
    for frame in images:
        frames.append(PILImage.fromarray(_to_u8(frame, 3), "RGB"))
        if pbar:
            pbar.update(1)
    frames[0].save(path, save_all=True, append_images=frames[1:], loop=0,
                   duration=max(1, round(1000 / max(fps, 1e-6))),
                   quality=max(0, min(100, quality)), lossless=bool(lossless), method=4)


def encode_png_sequence(images: torch.Tensor, folder: str, stem: str, pad: int,
                        pbar: comfy.utils.ProgressBar | None) -> str:
    """One PNG per frame, `stem.0001.png`, in a folder of their own.

    Numbered with a DOT before the frame number, which is the convention every compositor
    reads as an image sequence (`shot_v001.0001.png`); an underscore makes it look like part
    of the name. Returns the folder, because here the folder IS the output.
    """
    os.makedirs(folder, exist_ok=True)
    for i, frame in enumerate(images):
        PILImage.fromarray(_to_u8(frame, 3), "RGB").save(
            os.path.join(folder, f"{stem}.{i:0{pad}d}.png"), compress_level=4)
        if pbar:
            pbar.update(1)
    return folder


def _tree_size(path: str) -> int:
    """Bytes on disk, whether the output is one file or a folder of frames."""
    if os.path.isdir(path):
        return sum(os.path.getsize(os.path.join(path, f)) for f in os.listdir(path)
                   if os.path.isfile(os.path.join(path, f)))
    return os.path.getsize(path) if os.path.isfile(path) else 0


def write_poster(images: torch.Tensor, path: str) -> None:
    """A single PNG of the first frame, for formats no browser will open.

    ProRes and a PNG sequence cannot go in a `<video>` or an `<img>`, and a node that
    renders for thirty seconds and then shows an empty box reads as broken. One frame is
    cheap and answers the only question the preview needs to: did it render what I meant?
    """
    PILImage.fromarray(_to_u8(images[0], 3), "RGB").save(path, compress_level=4)


# ── Tracked-widget labels ─────────────────────────────────────────────────────
# The right-click "Track widget" mark (frontend, `src/labels.ts`) writes ONLY the list of
# `[node_id, widget]` pairs into the `labels` input. The VALUES never travel:
# `hidden.prompt` already carries every widget of every node for THIS run, so they are
# looked up at execute time and cannot go stale. Same principle as the core's
# `%NodeTitle.widget%` tokens, but resolved by id — titles are not unique.

LABEL_VALUE_MAX = 58

# ── Per-pass index, for swept values ──────────────────────────────────────────
# A Number OutputList driving a tracked widget turns the whole chain into a LIST: the
# executor runs this node once per item, SEQUENTIALLY AND IN ORDER (`execution.py:316`,
# `for i in range(max_len_input)`), so counting our own executions within a prompt IS the
# list index. The count lives on `PromptServer.instance` — the hot-reload rule: two module
# copies must share one dict — next to the run it belongs to, so neither an interrupted run
# nor one queued meanwhile can bleed a stale index into another.

_LOCAL_COUNTS: dict[str, int] = {}    # tests / no server


def _pass_counts() -> dict:
    try:
        from server import PromptServer
        srv = PromptServer.instance
        if srv is None:
            return _LOCAL_COUNTS
        run = getattr(srv, "last_prompt_id", None)
        held = getattr(srv, "_nkd_run_passes", None)
        if held is None or held[0] != run:
            held = (run, {})
            srv._nkd_run_passes = held
        return held[1]
    except Exception:
        return _LOCAL_COUNTS


# Nodes `_source_list` may run to read a value: each only turns its own widgets into a
# number, a text or a list of them. A list and not a rule, because "literals in, text out"
# is also what a file reader, a paid text model and a trainer look like.
VALUE_GENERATORS = {
    "NumberOutputList", "StringOutputList", "JSONOutputList",
    "Basic data handling: DataListRange",
    "CreateCFGScheduleFloatList", "CreateScheduleFloatList",
    "ResolutionSelector", "NKDResolutionSelector", "NKDStringSplit",
    "NKDBridgeNumber", "NKDBridgeText", "NKDBridgeSeed", "StringConstantMultiline",
}
# ...and the plain value nodes, whose one widget IS the value: nothing to run.
_PLAIN_VALUE_RE = re.compile(r"primitive|constant|literal|text ?box|multiline", re.IGNORECASE)
_NO_VALUE = object()


def _source_list(prompt, node_id, slot):
    """The output at `slot` of a PURE generator node, executed out of band.

    This is what lets a swept value be labelled WITHOUT a cable: the per-pass number
    never exists in the prompt, but the node that generates the sweep is right there
    with all its literals, so run it and read the list. Only a node this simple
    qualifies — every input literal, every output a primitive, and its class on the
    short list above. None when the node is not of that shape (or on any error), and
    `_NO_VALUE` when it is but nothing vouches for it: a wrong label is worse than a
    `(linked)` one.
    """
    node = prompt.get(str(node_id))
    if not isinstance(node, dict):
        return None
    inputs = node.get("inputs", {})
    if any(_is_link(v) for v in inputs.values()):
        return None
    try:
        import nodes as comfy_nodes
        cls = comfy_nodes.NODE_CLASS_MAPPINGS.get(node.get("class_type"))
    except Exception:
        return None
    if cls is None:
        return None
    prim = {"INT", "FLOAT", "STRING", "BOOLEAN"}
    returns = getattr(cls, "RETURN_TYPES", None)
    if returns is None and hasattr(cls, "define_schema"):     # V3 without V1 shim
        try:
            returns = tuple(o.io_type for o in cls.define_schema().outputs)
        except Exception:
            return None
    if not returns or int(slot) >= len(returns) or any(t not in prim for t in returns):
        return None
    kind = str(node.get("class_type"))
    if kind not in VALUE_GENERATORS:
        (key, value), *more = [(k, v) for k, v in inputs.items()
                               if k != "control_after_generate"] or [("", None)]
        plain = key in ("value", "seed") or _PLAIN_VALUE_RE.search(kind)
        return value if plain and not more else _NO_VALUE
    try:
        if isinstance(cls.__dict__.get("execute"), classmethod):   # V3
            out = cls.execute(**inputs).result
        else:                                                      # V1
            out = getattr(cls(), cls.FUNCTION)(**inputs)
        return out[int(slot)]
    except Exception:
        return None


def _is_link(v) -> bool:
    """A linked input in a prompt is `[node_id, output_slot]`."""
    return isinstance(v, list) and len(v) == 2


def _fmt_label_value(v) -> str:
    if isinstance(v, float):
        v = f"{v:g}"
    s = " ".join(str(v).split())     # a multiline prompt text would break the bar
    return s if len(s) <= LABEL_VALUE_MAX else s[: LABEL_VALUE_MAX - 1] + "…"


def label_lines(labels: str, prompt, pass_index: int = 0) -> list[str]:
    """One `Title · widget: value` line per tracked entry, skipping what no longer exists.

    A deleted node leaves its mark behind in a saved list, and skipping beats failing a
    render over a label. A linked value arrives as `[node_id, slot]`, resolved cable-less
    (the system's hard rule — a `value_N` socket was built and vetoed by Neko), in order:

    1. The source is a PURE generator (a Number OutputList): execute it out of band and
       take item `pass_index` — this run's own position in the list execution. That is
       the real per-pass value of a sweep.
    2. The source has exactly ONE literal input (a primitive): that value stands in.
    3. `(linked → Source)` — name who drives it rather than guess.
    """
    try:
        entries = json.loads(labels) if labels else []
    except (ValueError, TypeError):
        return []
    if not isinstance(entries, list) or not isinstance(prompt, dict):
        return []
    out = []
    for entry in entries:
        try:
            node_id, widget = str(entry[0]), str(entry[1])
        except (TypeError, IndexError, KeyError):
            continue
        node = prompt.get(node_id)
        if not isinstance(node, dict):
            # A SUBGRAPH's surface id: the prompt only contains its expanded interior,
            # under composite ids ("192:199"). The frontend resolves marks to those ids
            # before sending (resolveMark in src/labels.ts); this is the net for a
            # labels list written by an older bundle. Only an UNAMBIGUOUS match counts:
            # with two interior nodes carrying the widget, guessing would label the
            # wrong one in silence.
            matches = [n for nid, n in prompt.items()
                       if nid.startswith(node_id + ":") and isinstance(n, dict)
                       and widget in n.get("inputs", {})
                       and not _is_link(n["inputs"][widget])]
            node = matches[0] if len(matches) == 1 else None
        if not isinstance(node, dict) or widget not in node.get("inputs", {}):
            continue
        value = node["inputs"][widget]
        if _is_link(value):
            lst = _source_list(prompt, value[0], value[1])
            src = prompt.get(str(value[0]), {})
            literals = [v for v in src.get("inputs", {}).values() if not _is_link(v)]
            if isinstance(lst, (list, tuple, range)):
                # Out of range would mean our pass count and the list disagree — say
                # linked rather than burn a neighbouring item's value.
                value = (lst[pass_index] if pass_index < len(lst)
                         else f"(linked → {src.get('class_type', '?')})")
            elif lst is not None and lst is not _NO_VALUE:
                value = lst                       # a scalar output (a `count`)
            elif lst is None and len(literals) == 1:
                value = literals[0]
            else:
                # Naming the source is the most that can be said here.
                value = f"(linked → {src.get('class_type', '?')})"
        title = str((node.get("_meta") or {}).get("title")
                    or node.get("class_type") or node_id)
        out.append(f"{title} · {widget}: {_fmt_label_value(value)}")
    return out


LABEL_BAR_ALPHA = 0.72


def burn_labels(images: torch.Tensor, lines: list[str]) -> torch.Tensor:
    """A COPY of the frames with a semi-transparent parameter bar burned in.

    The bar is identical on every frame, so it is rendered ONCE with PIL and composited
    over the batch as a tensor op — a per-frame PIL round-trip is the thing
    `comfy.utils.lanczos` already taught us to avoid. Overlaid, never concatenated: the
    review copy stays geometrically identical to the clean render, so it drops into the
    same comparisons. Same idiom (and the same green) as `_badge_previews` in the timeline.
    """
    from PIL import ImageDraw, ImageFont

    h, w = int(images.shape[1]), int(images.shape[2])
    size = max(11, h // 36)
    try:
        font = ImageFont.load_default(size=size)
    except TypeError:                       # Pillow < 10.1: no sized default font
        font = ImageFont.load_default()
    pad = max(3, size // 3)
    line_h = size + pad
    # Never eat more than half the picture: drop the tail and say so.
    fit = max(1, (h // 2 - pad) // line_h)
    if len(lines) > fit:
        lines = lines[: fit - 1] + [f"… {len(lines) - fit + 1} more"]
    bar_h = min(h, pad + line_h * len(lines))

    img = PILImage.new("RGBA", (w, bar_h), (10, 12, 16, int(255 * LABEL_BAR_ALPHA)))
    draw = ImageDraw.Draw(img)
    for i, line in enumerate(lines):
        draw.text((pad + 2, pad // 2 + i * line_h), line, font=font,
                  fill=(123, 216, 143, 255))          # the marker green
    overlay = torch.from_numpy(
        np.asarray(img).astype("float32") / 255.0).to(images.device)
    rgb, a = overlay[..., :3], overlay[..., 3:]

    out = images.clone()
    # Only the first 3 channels: an RGBA clip keeps its alpha plane untouched.
    top = out[:, :bar_h, :, :3]
    out[:, :bar_h, :, :3] = top * (1 - a) + rgb * a
    return out


# ── Node ──────────────────────────────────────────────────────────────────────

# ── "Save what you see" ───────────────────────────────────────────────────────
# Shift+click on the viewer's download button: the clip as it is on screen - the compare mode
# with its settings, plus the tags and the frame counter - re-encoded frame by frame. Done here
# rather than by recording the page: a browser recording runs at playback speed and drops
# frames, and a QC copy that skips frames defeats the point.

VIEW_BLENDS = ("normal", "screen", "multiply", "overlay", "soft-light", "difference",
               "lighten", "darken")


def decode_rgb(path: str) -> tuple[np.ndarray, float]:
    """Every frame of a video (or a still) as uint8 RGB `(N, H, W, 3)`, and its frame rate."""
    with av.open(path) as c:
        stream = c.streams.video[0]
        fps = float(stream.average_rate or stream.guessed_rate or 24)
        frames = [f.to_ndarray(format="rgb24") for f in c.decode(stream)]
    if not frames:
        raise ValueError(f"No frames in {os.path.basename(path)}")
    return np.stack(frames), fps


def _blend(a: np.ndarray, b: np.ndarray, mode: str) -> np.ndarray:
    """The CSS blend modes (what the viewer shows), on float 0..1 pixels."""
    if mode == "screen":
        return 1 - (1 - a) * (1 - b)
    if mode == "multiply":
        return a * b
    if mode == "overlay":
        return np.where(a < 0.5, 2 * a * b, 1 - 2 * (1 - a) * (1 - b))
    if mode == "soft-light":
        d = np.where(a <= 0.25, ((16 * a - 12) * a + 4) * a, np.sqrt(a))
        return np.where(b <= 0.5, a - (1 - 2 * b) * a * (1 - a), a + (2 * b - 1) * (d - a))
    if mode in ("difference", "lighten", "darken"):
        return {"difference": np.abs(a - b), "lighten": np.maximum(a, b),
                "darken": np.minimum(a, b)}[mode]
    return b


def _contain(frame: np.ndarray, w: int, h: int) -> tuple[np.ndarray, np.ndarray]:
    """`frame` fitted inside a w×h box like `object-fit: contain`: (rgb, coverage mask)."""
    fh, fw = frame.shape[:2]
    s = min(w / fw, h / fh)
    nw, nh = max(1, round(fw * s)), max(1, round(fh * s))
    small = np.asarray(PILImage.fromarray(frame).resize((nw, nh), PILImage.BILINEAR))
    out = np.zeros((h, w, 3), np.uint8)
    cover = np.zeros((h, w, 1), bool)
    x, y = (w - nw) // 2, (h - nh) // 2
    out[y:y + nh, x:x + nw] = small
    cover[y:y + nh, x:x + nw] = True
    return out, cover


def _font(size: int):
    try:
        return ImageFont.load_default(size=size)
    except TypeError:          # Pillow < 10.1 has no sized default font
        return ImageFont.load_default()


def _draw_overlays(img: PILImage.Image, tags: list[tuple[str, int | None, tuple]], counter: str,
                   k: float) -> None:
    """The on-screen tags (text, left x or None = against the right edge, accent) and the big
    frame counter. `k` scales the viewer's pixel sizes to the render's."""
    w, h = img.size
    d = ImageDraw.Draw(img)
    f = _font(round(11 * k))
    for text, x, accent in tags:
        if not text:
            continue
        text = text.replace("×", "x")     # the built-in font has no multiplication sign
        box = d.textbbox((0, 0), text, font=f)
        bw, bh, top = box[2] - box[0] + round(14 * k), round(16 * k), round(6 * k)
        x = w - bw - round(6 * k) if x is None else x
        d.rectangle([x, top, x + bw, top + bh], fill=(17, 19, 24))
        d.rectangle([x, top, x + round(2 * k), top + bh], fill=accent)
        d.text((x + round(7 * k), top + bh / 2), text, fill=(200, 208, 224), font=f, anchor="lm")
    if counter:
        f = _font(round(min(64 * k, h * 0.15)))
        d.text((w / 2, h / 2), counter, fill=(255, 255, 255), font=f, anchor="mm",
               stroke_width=max(1, round(2 * k)), stroke_fill=(0, 0, 0))


def _draw_divider(frame: np.ndarray, x: int) -> np.ndarray:
    """The wipe divider as the viewers draw it: a white line with a white grip in the middle,
    both sized from the viewer's (2 px line, 16 px grip on a ~480 px picture)."""
    h, w = frame.shape[:2]
    k = max(1.0, w / 480)
    img = PILImage.fromarray(frame)
    d = ImageDraw.Draw(img)
    half = max(1, round(k))
    d.rectangle([x - half, 0, x + half - 1, h], fill=(235, 235, 235))
    r = round(8 * k)
    d.ellipse([x - r, h // 2 - r, x + r, h // 2 + r], fill=(255, 255, 255))
    return np.asarray(img)


def compose_view(a: np.ndarray, a_fps: float, b: np.ndarray | None, b_fps: float, mode: str,
                 wipe: float = 0.5, blend: str = "normal", opacity: float = 0.5,
                 tag_a: str = "", tag_b: str = "", counter_from: int | None = None,
                 extras: list | None = None, tag_c: str = "", tag_d: str = "") -> np.ndarray:
    """The viewer's picture for every frame of A, as uint8 RGB.

    B follows A by TIME, like the viewer (a still is held). `mode` is the viewer's: "off",
    "wipe", "difference", "over", "sheet" (B to the right, double width) or "hold" (B whole).
    `extras` are C and D as (frames, fps) or None: with either one, "sheet" is a 2×2 mosaic.
    """
    n, h, w = a.shape[:3]
    extras = [x for x in (extras or [])] + [None, None]
    grid = mode == "sheet" and any(extras[:2])
    sheet = mode == "sheet" and (b is not None or grid)
    out = np.zeros((n, h * 2 if grid else h, w * 2 if sheet else w, 3), np.uint8)
    at = lambda frames, fps, i: frames[min(len(frames) - 1, int(i / max(a_fps, 1e-6) * fps + 1e-6))]
    for i in range(n):
        fa = a[i]
        frame = fa
        if grid:
            cells = [fa] + [_contain(at(f, r, i), w, h)[0] if f is not None else np.zeros_like(fa)
                            for f, r in ((b, b_fps), *(x or (None, 0) for x in extras[:2]))]
            frame = np.concatenate([np.concatenate(cells[:2], axis=1),
                                    np.concatenate(cells[2:], axis=1)], axis=0)
        elif b is not None and mode != "off":
            fb, cover = _contain(at(b, b_fps, i), w, h)
            if mode == "sheet":
                frame = np.concatenate([fa, fb], axis=1)
            elif mode == "hold":
                frame = np.where(cover, fb, fa)
            elif mode == "wipe":
                left = np.zeros((1, w, 1), bool)
                left[:, :round(w * wipe)] = True
                frame = np.where(cover & left, fb, fa)
                frame = _draw_divider(frame, round(w * wipe))
            else:
                af, bf = fa / 255.0, fb / 255.0
                if mode == "difference":
                    mixed = np.abs(af - bf)
                else:
                    mixed = af + (_blend(af, bf, blend) - af) * opacity
                frame = np.where(cover, np.clip(mixed * 255 + 0.5, 0, 255), fa).astype(np.uint8)
        if tag_a or tag_b or counter_from is not None:
            img = PILImage.fromarray(frame)
            k = max(1.0, w / 480)     # a tag is ~1/40 of the picture tall, as in the node
            tags = [(tag_a, round(6 * k), (74, 180, 255))]
            if tag_b:
                tags.append((tag_b, w + round(6 * k) if sheet else None, (255, 209, 102)))
            _draw_overlays(img, tags, "" if counter_from is None else str(counter_from + i), k)
            if grid:     # C and D tag the lower row: draw them on that half alone
                low = img.crop((0, h, img.width, img.height))
                _draw_overlays(low, [(tag_c, round(6 * k), (74, 180, 255)),
                                     (tag_d, w + round(6 * k), (255, 209, 102))], "", k)
                img.paste(low, (0, h))
            frame = np.asarray(img)
        out[i] = frame
    return out


def export_view(a_path: str, b_path: str | None, dst: str, mode: str,
                extra_paths: list | None = None, **kw) -> None:
    """Decode A (B, C, D), compose them as the viewer shows them, write an h264 mp4."""
    a, a_fps = decode_rgb(a_path)
    b, b_fps = decode_rgb(b_path) if b_path else (None, a_fps)
    extras = [decode_rgb(x) if x else None for x in (extra_paths or [])]
    frames = compose_view(a, a_fps, b, b_fps, mode, extras=extras, **kw)
    images = torch.from_numpy(frames).float().div_(255)
    encode_video(images, dst, FORMATS["mp4 / h264"], a_fps, 18.0, "medium", None, None, None)


class NKDVideoViewer(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="NKDVideoViewer",
            display_name="😺NKD Video Viewer / Saver",
            category="😺NKD Nodes/Preview",
            search_aliases=["video combine", "save video", "export video", "video viewer"],
            description=(
                "Encodes frames (or a video) and previews the result in a scrubbable, "
                "looping viewer with frame-accurate stepping. The file is served raw, so "
                "seeking is native rather than a re-streamed approximation."
            ),
            # Ordered the way it is CONFIGURED, not the way it was written: what the clip is
            # (fps, pingpong), how it is encoded (format + its quality knobs), then where it
            # lands (save_output, prefix, versioning, numbering).
            #
            # Sockets are wired BY INDEX and `widgets_values` is a POSITIONAL array, so this
            # order is load-bearing: from here on, anything new goes at the END or every
            # saved workflow gets silently re-wired. It could be arranged freely today only
            # because the node has not left this machine yet.
            inputs=[
                # ONE input for all three. A MASK is a sequence of greyscale frames and a
                # VIDEO is a sequence with a cadence of its own, so they all encode down the
                # same road - two sockets for the same slot only made you look at the node
                # to remember which one this material goes in.
                #
                # The id stays `images` while the LABEL says `media`: renaming the id would
                # unwire the one input everybody has connected, and the label is what is
                # actually read. The old `video` socket is gone from the schema but still
                # accepted by `execute`, so a workflow saved with it wired keeps working.
                io.MultiType.Input("images", [io.Image, io.Mask, io.Video],
                                   display_name="media (A)", optional=True,
                                   tooltip="What to encode: an IMAGE batch, a MASK, or a "
                                           "VIDEO to re-encode."),
                io.Audio.Input("audio", optional=True,
                               tooltip="Overrides the audio carried by `video`."),
                io.Float.Input("fps", default=24.0, min=0.01, max=1000.0, step=0.01),
                io.Boolean.Input("pingpong", default=False,
                                 tooltip="Play forward then backward, for a seamless loop."),
                # One DynamicCombo instead of the dozen loose widgets VHS carries: the
                # quality knobs of a format you did not pick are noise. Same pattern the
                # core's SaveVideo uses for its codec.
                io.DynamicCombo.Input(
                    "format",
                    options=[
                        io.DynamicCombo.Option("mp4 / h264", [
                            io.Float.Input("crf", default=19.0, min=0.0, max=51.0, step=1.0,
                                           tooltip="Lower is better quality and bigger."),
                            io.Combo.Input("preset", options=[
                                "medium", "veryfast", "fast", "slow", "veryslow"]),
                        ]),
                        io.DynamicCombo.Option("webm / vp9", [
                            io.Float.Input("crf", default=32.0, min=0.0, max=63.0, step=1.0),
                        ]),
                        io.DynamicCombo.Option("mov / prores", [
                            io.Combo.Input(
                                "profile", options=list(PRORES_PROFILES), default="hq",
                                tooltip="Editing codec: big files, no generation loss. "
                                        "4444 is the one that keeps an alpha channel."),
                        ]),
                        io.DynamicCombo.Option("gif", [
                            io.Int.Input("colors", default=128, min=2, max=256,
                                         tooltip="Palette size. Below 256 also unlocks "
                                                 "transparent delta frames, which is "
                                                 "where most of the file size goes."),
                            io.Boolean.Input("dither", default=True,
                                             tooltip="Off compresses a lot better: "
                                                     "dithering is noise, and noise does "
                                                     "not pack."),
                            io.Int.Input("max_size", default=0, min=0, max=4096, step=16,
                                         tooltip="Scale the longest side down to this "
                                                 "many pixels. 0 keeps the original. "
                                                 "The biggest lever on GIF size; 512 is "
                                                 "a common sticker."),
                        ]),
                        io.DynamicCombo.Option("webp", [
                            io.Int.Input("quality", default=85, min=0, max=100),
                            io.Boolean.Input("lossless", default=False),
                        ]),
                        io.DynamicCombo.Option("png sequence", [
                            io.Int.Input("padding", default=4, min=1, max=8,
                                         tooltip="Digits in the frame number: "
                                                 "shot.0001.png"),
                        ]),
                    ],
                ),
                # REORDENADO ROMPEDOR 2026-08-17 (decisión de Neko, junto con la release de
                # tracked widgets): `save_output` se movió de aquí AL FINAL, junto a
                # `labeled_copy`, para que los dos "saves" cierren la lista. Un workflow
                # guardado antes de esto carga sus `widgets_values` desplazados una
                # posición: hay que volver a añadir el nodo. A partir de aquí rige otra
                # vez la regla de siempre: lo nuevo va AL FINAL.
                io.String.Input(
                    # Project-aware out of the box: a node you just dropped should already
                    # land where the chip says. Only affects NEW nodes - a saved workflow
                    # carries its own value in `widgets_values`.
                    "filename_prefix", default="%project%/%category%/",
                    tooltip=(
                        "Relative to output/. Tokens: %project% and %category% (the active "
                        "ones, picked in the chip on this node — one click moves every NKD "
                        "node in the graph), %node% (this node's TITLE — rename the node to "
                        "SH010_comp and it lands there), %source% (the name of the video or "
                        "image file the media came from), %v###% (version, one digit per "
                        "hash), %res%, %fps%, %frames%, %duration%, %format%, %codec%, "
                        "%time:HH-mm-ss%, plus ComfyUI's own %date:yyyy-MM-dd% and "
                        "%Node title.widget%. Tokens work in the folder part too."
                    ),
                ),
                io.Combo.Input(
                    # `project (shared)` LAST so saved combos keep their meaning.
                    "versioning", options=["off", "auto (next free)", "manual",
                                           PROJECT_VERSIONING],
                    default="auto (next free)",
                    tooltip=(
                        "Adds _v001 to the name — no need to type %v###% yourself; spell "
                        "the token out only to place it elsewhere (a folder) or pad it "
                        "differently. `auto` takes the next unused version in the target "
                        "folder. Turning this on also drops ComfyUI's _0001_ counter, "
                        "which would number the same thing twice. Note that a cached graph "
                        "does not re-run, so it makes no new version — the render would be "
                        "identical; use `manual` to force one (and it overwrites, like "
                        "re-rendering a version in Nuke). `project (shared)`: one version "
                        "per RUN for every saver in the graph — a render and its mask land "
                        "as v014 together. The number lives in the project chip, where it "
                        "can also be pinned to re-render a version."
                    ),
                ),
                io.Int.Input("version", default=1, min=1, max=99999,
                             tooltip="Used when versioning is `manual`."),
                io.Combo.Input(
                    "numbering", options=["counter", "none"], default="counter",
                    tooltip=(
                        "`counter` is ComfyUI's _0001_ suffix. `none` gives a clean name - "
                        "what you want once the version is carrying the uniqueness."
                    ),
                ),
                # NOT an Autogrow list like the timeline's `media_N`, deliberately. Autogrow
                # grows without limit and this viewer has exactly two roles - the render and
                # the thing you wipe against - so slots three and up would be dead sockets
                # the node quietly ignores. Two named inputs say which is which; a numbered
                # list would only say it in the docs.
                io.MultiType.Input(
                    "reference", [io.Image, io.Mask, io.Video], optional=True, display_name="reference (B)",
                    tooltip=(
                        "The 'before' for the A/B compare - a video, a batch of frames or a "
                        "mask. Wiring it beats the global NKD Reference slot: a connection "
                        "is a statement, the slot is whatever ran last."
                    ),
                ),
                io.String.Input(
                    # "NKD" and not "" since the 2026-08-17 reorder: the old "must stay
                    # empty" rule protected pre-split workflows whose widgets_values was
                    # shorter than the widget list — the reorder already obsoleted those,
                    # so the default can finally be the split pair Neko wanted. Empty
                    # still works: the prefix carries both halves again.
                    "filename", default="NKD",
                    tooltip=(
                        "Split the name from the folder: leave this EMPTY and "
                        "filename_prefix keeps carrying both, exactly as before. Fill it in "
                        "and filename_prefix becomes the folder only — so you can keep "
                        "%project%/%category% up there and change how files are named down "
                        "here without ever touching the project's directory. Same tokens "
                        "work in both."
                    ),
                ),
                # Hidden in the UI (src/video/register.ts) and written by the right-click
                # "Track widget" mark: the JSON list of [node_id, widget] pairs whose
                # values get burned into the `_labeled` review copy. An INPUT on purpose —
                # changing what is tracked must re-run the node to re-burn.
                io.String.Input("labels", default=""),
                # The two saves CLOSE the list (petición de Neko, reorden 2026-08-17):
                # se lee como "qué, cómo se llama, y al final si se guarda".
                io.Boolean.Input("save_output", default=True,
                                 display_name="save output",
                                 tooltip="Off writes the render to temp/ — a preview you "
                                         "can discard."),
                # Only VISIBLE while something is tracked (src/labels.ts): with no marks
                # there is nothing to burn and a dead knob would just raise the question.
                # An INPUT, not viewer state: it decides which files get written.
                io.Boolean.Input(
                    "labeled_copy", default=True,
                    display_name="save with labels",
                    tooltip="Also write <name>_labeled.mp4 with the tracked widget "
                            "values burned in. Off keeps the marks but skips the file. "
                            "With save output off, the labeled copy still goes to "
                            "output/ — in a test run it is the file worth keeping."),
                # Set by dragging the in/out brackets on the scrub bar (src/video). Last in
                # the list so saved workflows keep their positional widget values.
                io.String.Input("trim", default="", multiline=False, socketless=True,
                                tooltip="Frames to save, set on the scrub bar. Only the "
                                        "saved file is trimmed: the video output and the "
                                        "player keep the whole clip."),
                # What this file IS within the version (AYON's "product"): main, mask,
                # alpha... Appended after the version (`NKD_v014_mask`) unless the name
                # places %product% itself. Last: widgets_values is positional.
                io.String.Input("product", default="", multiline=False,
                                tooltip="Suffix naming what this file is - mask, alpha, "
                                        "ref. Goes after the version (NKD_v014_mask); "
                                        "use %product% to put it elsewhere. Empty: no "
                                        "suffix."),
                # Third and fourth takes for the side-by-side mosaic (A render, B reference,
                # C, D). Appended LAST: sockets and widgets_values are positional.
                io.MultiType.Input("compare_c", [io.Image, io.Mask, io.Video],
                                   display_name="compare (C)", optional=True,
                                   tooltip="A third take for the side-by-side view (2×2 "
                                           "with the render, the reference and D)."),
                io.MultiType.Input("compare_d", [io.Image, io.Mask, io.Video],
                                   display_name="compare (D)", optional=True,
                                   tooltip="A fourth take for the side-by-side view."),
            ],
            outputs=[io.Video.Output("video"), io.String.Output("filepath")],
            hidden=[io.Hidden.prompt, io.Hidden.extra_pnginfo, io.Hidden.unique_id],
            is_output_node=True,
        )

    @classmethod
    def fingerprint_inputs(cls, filename_prefix="", **kwargs):
        """Make the active project/category visible to the cache.

        `CacheKeySetInputSignature` hashes the literal of every non-link input, and the
        active project is NOT an input - it lives on the server. So without this, picking a
        different project and hitting run would leave the signature untouched: ComfyUI
        would short-circuit (`execution.py:443`) and hand back the cached UI, having
        written nothing in the new folder. Silent, and it looks like the chip is broken.

        What this returns is ADDED to the signature, never replaces it, which is exactly
        what is wanted here. Returns None when the prefix uses neither token, so a graph
        that pins its own path never re-renders because of a chip nobody touched.
        """
        if kwargs.get("versioning") == PROJECT_VERSIONING:
            # Also covers the tokens: the version signature includes the selection.
            return nkd_projects.version_signature()
        if not nkd_projects.uses_tokens(str(filename_prefix or "")):
            return None
        return nkd_projects.signature()

    @classmethod
    def _node_title(cls) -> str:
        """The node's TITLE, which is the naming field.

        Rename the node to `SH010_comp` and `%node%` picks it up - a rename instead of a
        taxonomy of shot/task/project widgets that nobody would fill in.

        The title only exists in the frontend, so it arrives inside `extra_pnginfo.workflow`
        rather than as a hidden of its own. Two things to know about that:

        - LiteGraph OMITS `title` when it still equals the node's default, so an un-renamed
          node has no title in the workflow at all. Verified live: a renamed node serialises
          `"title": "SH010_comp"`, an untouched one serialises nothing.
        - The fallback is therefore a constant, NOT the node id: `video/73/v073_...` is not
          a name anyone wants, and the default title itself is no better - it carries an
          emoji and spaces. Two un-renamed viewers do share a folder, which is the correct
          nudge: renaming is the whole mechanism.

        `cls.hidden` is None when `execute` is called directly, as the tests do.
        """
        fallback = "NKD"
        hidden = cls.hidden
        if hidden is None or hidden.unique_id is None:
            return fallback
        node_id = str(hidden.unique_id)
        try:
            for node in (hidden.extra_pnginfo or {})["workflow"]["nodes"]:
                if str(node.get("id")) == node_id:
                    title = str(node.get("title") or "").strip()
                    # Sanitised the same way the core sanitises a substituted widget value,
                    # so a renamed node can never inject a path separator.
                    return re.sub(r'[/?<>\\:*|"\x00-\x1f\x7f]', "_", title) or fallback
        except (KeyError, TypeError, AttributeError):
            pass
        return fallback

    @classmethod
    def _source_name(cls) -> str:
        """`%source%`: the file the media came from, so a render inherits the plate's name.

        Walked in `hidden.prompt` from this node's `media` socket, breadth first, to the
        NEAREST node holding a media file name in a widget (Load Video, Load Image, VHS…).
        Breadth first so a comp with two plates names the one wired most directly. Nothing
        found - a generated clip - falls back to the same constant as `%node%`.
        """
        fallback = "NKD"
        hidden = cls.hidden
        prompt = getattr(hidden, "prompt", None) if hidden is not None else None
        if not prompt or hidden.unique_id is None:
            return fallback
        seen = {str(hidden.unique_id)}
        link = (prompt.get(str(hidden.unique_id)) or {}).get("inputs", {}).get("images")
        queue = [link] if isinstance(link, list) else []
        while queue:
            node_id = str(queue.pop(0)[0])
            if node_id in seen:
                continue
            seen.add(node_id)
            inputs = (prompt.get(node_id) or {}).get("inputs", {})
            for value in inputs.values():
                if isinstance(value, str) and MEDIA_FILE_RE.search(value):
                    path = re.sub(r"\s*\[\w+\]$", "", value).replace("\\", "/")
                    stem = os.path.splitext(os.path.basename(path))[0]
                    return re.sub(r'[/?<>\\:*|"\x00-\x1f\x7f]', "_", stem).strip() or fallback
            queue += [v for v in inputs.values() if isinstance(v, list) and len(v) == 2]
        return fallback

    @classmethod
    def _resolve_prefix(cls, filename_prefix, folder, versioning, version,
                        key, spec, fps, images, filename="", product="",
                        pass_index=0, persist=True) -> tuple[str, int | None]:
        """Render-time tokens, then the version. Returns (prefix, version used).

        `naming` is deliberately absent: the preset was already written into
        `filename_prefix` by the frontend's context-menu templates, which is also where
        `%date:...%` gets expanded.

        `filename` splits the name off the folder, and is OPT-IN: empty means
        `filename_prefix` still carries both, which is what every workflow saved before this
        existed says. Treating the prefix as folder-only unconditionally would quietly start
        writing `video/SH010/<name>` for anyone whose prefix was `video/SH010` - a changed
        path with no error to notice it by.
        """
        joined = filename_prefix
        if str(filename).strip():
            joined = f"{filename_prefix.rstrip('/')}/{str(filename).strip().lstrip('/')}"
        prefix = resolve_tokens(joined, {
            "fps": f"{fps:g}",
            "frames": len(images),
            "duration": f"{len(images) / max(fps, 1e-6):.2f}",
            "res": f"{int(images.shape[2])}x{int(images.shape[1])}",
            "width": int(images.shape[2]),
            "height": int(images.shape[1]),
            "format": spec["ext"],
            "codec": key.split("/")[-1].strip(),
            "node": cls._node_title(),
            "source": cls._source_name(),
            "product": product,
            **nkd_projects.tokens(),
        })
        if versioning != "off" and not has_version(prefix):
            # Turning versioning ON is the whole statement; having to also type `_v%v###%`
            # is asking for the same thing twice. Appended to the FILE NAME, which is where
            # Nuke puts it (`final_comp_v01.####.exr`) - putting it on a folder would be a
            # layout decision the user did not make. Spell out the token yourself when you
            # want it somewhere else, or padded differently.
            prefix = f"{prefix}_v%v{'#' * DEFAULT_VERSION_PAD}%"
        # The product goes AFTER the version, where the token just landed: NKD_v014_mask.
        if product and "%product%" not in joined:
            prefix = f"{prefix}_{product}"
        if versioning == "off":
            # A template carrying %v###% with versioning off would otherwise write the token
            # into the filename verbatim, which is never what anyone meant.
            return apply_version(prefix, version), None
        if versioning == "manual":
            used = version
        elif versioning == PROJECT_VERSIONING:
            used = nkd_projects.claim_version(
                pass_index, next_version(folder, prefix, version_pad(prefix)), persist)
        else:
            used = next_version(folder, prefix, version_pad(prefix))
        return apply_version(prefix, used), used

    @classmethod
    def _reference_view(cls, reference, node_key: str, fps: float,
                        slot: str = "ref") -> dict | None:
        """Turn the wired reference into a file the browser can seek, and say where it is.

        Cached on tensor IDENTITY exactly like the main render (`reusable_render`): the
        reference is typically the same clip run after run, and bumping a version must not
        cost a second encode any more than it costs a first one.

        A VIDEO is already a file, so it goes through `save_to`, which REMUXES rather than
        re-encodes whenever the source is already h264/mp4 - the common case.
        """
        if reference is None:
            return None
        key = f"{node_key}:{slot}"
        settings = (round(float(fps), 6),)
        reuse = reusable_render(key, reference, None, settings, "mp4")
        if reuse:
            return _view_item(reuse)

        is_video = not isinstance(reference, torch.Tensor)
        if is_video:
            width, height = reference.get_dimensions()
        else:
            frames, _, _ = _decompose(reference)
            width, height = int(frames.shape[2]), int(frames.shape[1])
        full_folder, filename, counter, subfolder, _ = folder_paths.get_save_image_path(
            REFERENCE_PREFIX, folder_paths.get_temp_directory(), width, height)
        os.makedirs(full_folder, exist_ok=True)
        path = os.path.join(full_folder, f"{filename}_{counter:05}_.mp4")

        if is_video:
            reference.save_to(path, format=Types.VideoContainer.MP4)
        else:
            # No audio: the reference is muted in the viewer either way - the mix you judge
            # is the current render's.
            encode_video(frames, path, FORMATS["mp4 / h264"], fps, REFERENCE_CRF,
                         "veryfast", None, None, None)
        remember_render(key, reference, None, settings, "mp4", path)
        return _view_item(path)

    @classmethod
    def execute(cls, images=None, video=None, audio=None, fps=24.0, format=None,
                filename_prefix="video/NKD", save_output=True, pingpong=False,
                versioning="off", version=1, numbering="counter", reference=None,
                filename="", labels="", labeled_copy=True, trim="", product="",
                compare_c=None, compare_d=None):
        key = (format or {}).get("format", "mp4 / h264")
        product = nkd_projects.sanitize_name(product) if str(product).strip() else ""
        spec = FORMATS[key]

        # `video` is the socket this node used to have. It is no longer in the schema, but a
        # workflow saved while it was wired still sends it, and dropping the argument would
        # turn that into a hard error on load.
        media = images if images is not None else video
        if media is None:
            raise ValueError("😺NKD Video Viewer needs something wired into `media`.")
        # Captured BEFORE anything derives from it: the identity that answers "same render
        # as last time?" is the object the upstream node handed us, and both a MASK and a
        # VIDEO are about to be rebuilt into frames - a fresh tensor every run, which would
        # never match itself.
        src_images = media

        # A VIDEO has to be decomposed anyway to be re-encoded, and that is exactly what the
        # core's GetVideoComponents does. It is also the only one of the three with a
        # cadence of its own, so it is the only one that overrides the `fps` widget; its
        # audio only stands in when nothing was wired into `audio`.
        images, media_audio, media_fps = _decompose(media)
        if media_fps is not None:
            fps = media_fps
            if audio is None:
                audio = media_audio

        src_audio = audio.get("waveform") if isinstance(audio, Mapping) else None
        # Everything that changes the BYTES. Destination settings (filename_prefix,
        # versioning, version, numbering, save_output) are deliberately absent - that is the
        # whole point: they move the file, they do not re-render it.
        settings = (round(float(fps), 6), bool(pingpong), json.dumps(format, sort_keys=True,
                                                                    default=str))

        if pingpong and len(images) > 2:
            # Drop the shared end frames, or the loop stutters on a doubled first and last.
            images = torch.cat([images, torch.flip(images[1:-1], dims=[0])])

        # Trim cuts what is WRITTEN, nothing else (Neko's call): the VIDEO output and the
        # player keep the whole clip, so the brackets can always be dragged back out. The
        # frames are the player's, i.e. after pingpong.
        cut = parse_trim(trim, len(images))
        saved, saved_audio = images, audio
        if cut:
            saved = images[cut[0]:cut[1] + 1]
            saved_audio = trim_audio(audio, cut[0], cut[1], fps)
        render_settings = settings + (cut,)

        folder = (folder_paths.get_output_directory() if save_output
                  else folder_paths.get_temp_directory())

        # Labels resolved EARLY because they steer the versioning below. The pass index
        # is counted even when labels are off, so a mid-queue toggle cannot desync it —
        # the executor maps list items sequentially and in order, so our own call count
        # IS this run's position in the list.
        node_key = str(cls.hidden.unique_id) if cls.hidden is not None else "-"
        counts = _pass_counts()
        pass_index = counts.get(node_key, 0)
        counts[node_key] = pass_index + 1
        lines = (label_lines(labels, cls.hidden.prompt if cls.hidden else None,
                             pass_index)
                 if labeled_copy else [])

        # Where the VERSION is claimed. With save_output off the clean render goes to
        # temp — which ComfyUI empties — but the labeled copy still lands in output/,
        # next to the history. Scanning temp there restarts at v001 every session and
        # names the labeled copy over versions that already exist (reported by Neko,
        # 2026-08-18): the version must be claimed where a file of this run actually
        # PERSISTS.
        version_root = folder
        if not save_output and lines:
            version_root = folder_paths.get_output_directory()
        prefix, used_version = cls._resolve_prefix(
            filename_prefix, version_root, versioning, version, key, spec, fps, images,
            filename, product, pass_index,
            persist=version_root == folder_paths.get_output_directory())

        # Still through the core helper: it is the authority on containment (it refuses any
        # path escaping the output folder, folder_paths.py:552) and it creates the subfolder.
        # `base`, not `filename`: that is now an INPUT, and shadowing it here would make
        # the split silently do nothing.
        full_folder, base, counter, subfolder, _ = folder_paths.get_save_image_path(
            prefix, folder, images.shape[2], images.shape[1])
        # The preview copies reuse the subfolder under temp/, so keep it in normal form.
        subfolder = os.path.relpath(full_folder, folder)
        subfolder = "" if subfolder == "." else subfolder
        preview_dir = os.path.join(folder_paths.get_temp_directory(), subfolder)
        if not folder_paths.is_within_directory(folder_paths.get_temp_directory(), preview_dir):
            raise ValueError("filename_prefix points outside the allowed folders")
        os.makedirs(full_folder, exist_ok=True)
        # `none` drops ComfyUI's _0001_ (4 digits since 2026-08-17, Neko's ask): once a version carries the uniqueness the counter
        # is just noise on a name you are about to drag into an edit.
        #
        # Versioning forces it, because the two together number the same thing twice
        # (`NKD_v001_0001_.mp4`). With `auto` the counter would never even leave 0001,
        # since every run lands in a fresh version. The consequence to know: re-running a
        # `manual` version OVERWRITES it - which is exactly what re-rendering v003 does in
        # Nuke, and is the point of pinning a version by hand.
        versioned = used_version is not None
        stem = base if (numbering == "none" or versioned) else f"{base}_{counter:04}_"
        # A PNG sequence is a FOLDER of files, so it gets one of its own rather than
        # scattering a few hundred frames next to whatever else lives there.
        seq_dir = os.path.join(full_folder, stem) if spec["ext"] == "png" else None
        file = f"{stem}.{spec['ext']}"
        path = seq_dir if seq_dir else os.path.join(full_folder, file)
        if not folder_paths.is_within_directory(folder, path):
            raise ValueError("filename_prefix points outside the allowed folders")

        metadata = None
        if not args.disable_metadata:
            meta = dict(cls.hidden.extra_pnginfo or {}) if cls.hidden else {}
            if cls.hidden and cls.hidden.prompt is not None:
                meta["prompt"] = cls.hidden.prompt
            # Provenance, INSIDE the file: dragging it back into ComfyUI restores the graph,
            # and this block says which project/version it was - the workflow alone cannot
            # (`auto` and `project` are not numbers). A copy, never the shared dict: every
            # output node of the run gets the same `extra_pnginfo`.
            if used_version is not None and isinstance(meta.get("workflow"), dict):
                wf = dict(meta["workflow"])
                wf["extra"] = {**(wf.get("extra") or {}), "nkd_render": {
                    "project": nkd_projects.load()["active"]["project"],
                    "version": used_version,
                    "mode": versioning,
                    "product": product,
                    "file": file,
                }}
                meta["workflow"] = wf
            metadata = meta or None

        # Same bytes as last time? Copy them. Bumping a version must not cost a re-encode.
        # A sequence is a directory, so `copy2` cannot stand in for the encode; copytree can,
        # but only onto a path that does not exist yet.
        reuse = reusable_render(node_key, src_images, src_audio, render_settings, spec["ext"])
        same_place = reuse and os.path.abspath(reuse) == os.path.abspath(path)
        opts = format or {}
        if reuse and not same_place:
            if seq_dir:
                shutil.copytree(reuse, path, dirs_exist_ok=True)
            else:
                copy_with_metadata(reuse, path, metadata, spec["ext"])
        elif not reuse:
            pbar = comfy.utils.ProgressBar(len(saved))
            if seq_dir:
                encode_png_sequence(saved, seq_dir, stem,
                                    int(opts.get("padding", 4)), pbar)
            elif spec["vcodec"]:
                encode_video(saved, path, spec, fps, opts.get("crf", 19.0),
                             opts.get("preset"), saved_audio, metadata, pbar,
                             profile=opts.get("profile"))
            elif spec["ext"] == "webp":
                encode_webp(saved, path, fps, int(opts.get("quality", 85)),
                            bool(opts.get("lossless", False)), pbar)
            else:
                encode_gif(saved, path, fps, int(opts.get("colors", 128)),
                           bool(opts.get("dither", True)), pbar,
                           max_size=int(opts.get("max_size", 0)))
        remember_render(node_key, src_images, src_audio, render_settings, spec["ext"], path)

        # The `_labeled` review copy: the same frames with the tracked widget values
        # burned in, written NEXT TO the clean render so a folder of takes says what each
        # one was. Always h264/mp4 whatever the main format is — its one job is being
        # skimmable in a file browser and playable in the viewer, and a ProRes review copy
        # would double gigabytes to say a number. The clean render, `filepath` and the
        # download button never change.
        labeled_file = None
        if lines:
            l_folder, l_sub, l_stem = full_folder, subfolder, stem
            if not save_output:
                # Tests mode (Neko's ask): save_output off makes the clean render a
                # discardable temp preview, but a labeled copy you asked for IS the thing
                # worth keeping — so it goes to output/ anyway. Its own
                # get_save_image_path call: the temp folder's counter would collide with
                # whatever already accumulated in output/ across sessions.
                out_root = folder_paths.get_output_directory()
                f2, base2, counter2, sub2, _ = folder_paths.get_save_image_path(
                    prefix, out_root, images.shape[2], images.shape[1])
                os.makedirs(f2, exist_ok=True)
                l_folder, l_sub = f2, sub2
                l_stem = (base2 if (numbering == "none" or versioned)
                          else f"{base2}_{counter2:04}_")
            labeled_file = f"{l_stem}_labeled.mp4"
            labeled_path = os.path.join(l_folder, labeled_file)
            lkey = f"{node_key}:labeled"
            # The label TEXT is part of the identity: same frames with different values
            # tracked is a different burn.
            lsettings = render_settings + ("\n".join(lines),)
            reuse_l = reusable_render(lkey, src_images, src_audio, lsettings, "mp4")
            if reuse_l and os.path.abspath(reuse_l) != os.path.abspath(labeled_path):
                copy_with_metadata(reuse_l, labeled_path, metadata, "mp4")
            elif not reuse_l:
                encode_video(burn_labels(saved, lines), labeled_path,
                             FORMATS["mp4 / h264"], fps, 19.0, "veryfast", saved_audio,
                             metadata, comfy.utils.ProgressBar(len(saved)))
            remember_render(lkey, src_images, src_audio, lsettings, "mp4", labeled_path)

        # Preview artefacts (the player's own copy, the poster) are for the node's player,
        # not part of the render, so they go to temp/ - which ComfyUI empties - under the
        # same subfolder (`preview_dir`, checked above), and output/ holds only what was
        # asked for.

        # What the player plays when the render itself won't do: the whole clip while a
        # trim is set, or a transparent one where the format can't show alpha (h264 has
        # none, no browser plays ProRes or a PNG sequence). vp9 when the frames carry alpha,
        # so it plays over a checkerboard; h264 otherwise. An untrimmed vp9 render already
        # is that copy.
        transparent = images.shape[-1] == 4
        player_ref = None
        if transparent and spec["ext"] == "webm" and not cut:
            player_ref = {"filename": file, "subfolder": subfolder,
                          "type": "output" if save_output else "temp"}
        elif cut or (transparent and spec["ext"] in ("mp4", "mov", "png")):
            twin = FORMATS["webm / vp9" if transparent else "mp4 / h264"]
            player_ref = {"filename": f"{stem}.preview.{twin['ext']}", "subfolder": subfolder,
                          "type": "temp"}
            player_path = os.path.join(preview_dir, player_ref["filename"])
            os.makedirs(preview_dir, exist_ok=True)
            pkey = f"{node_key}:player"
            reuse_p = reusable_render(pkey, src_images, src_audio, settings, twin["ext"])
            if reuse_p and os.path.abspath(reuse_p) != os.path.abspath(player_path):
                shutil.copy2(reuse_p, player_path)
            elif not reuse_p:
                encode_video(images, player_path, twin, fps, 30.0, "veryfast", audio, None,
                             comfy.utils.ProgressBar(len(images)))
            remember_render(pkey, src_images, src_audio, settings, twin["ext"], player_path)

        # A fallback still, for anything the browser cannot open. Not needed when the
        # player has its own copy to play.
        # ponytail: a browser without vp9 then gets no still; every current one has vp9.
        preview = spec["preview"]
        poster_ref = None
        if spec["poster"] and player_ref is None:
            poster_ref = {"filename": f"{stem}.poster.png", "subfolder": subfolder,
                          "type": "temp"}
            os.makedirs(preview_dir, exist_ok=True)
            write_poster(images, os.path.join(preview_dir, poster_ref["filename"]))

        result = {
            "filename": file,
            "subfolder": subfolder,
            "type": "output" if save_output else "temp",
        }
        frames = []
        if seq_dir:
            # The folder is the render, but only its files can be opened or downloaded:
            # name them all, and stand the first one in for it.
            frames = [{**result, "filename": f, "subfolder": os.path.join(subfolder, stem)}
                      for f in sorted(os.listdir(seq_dir)) if f.endswith(".png")][:len(saved)]
            result = frames[0] if frames else result
        info = {
            "fps": fps,
            "frame_count": len(images),
            "width": int(images.shape[2]),
            "height": int(images.shape[1]),
            "preview": preview,
            # The viewer asks canPlayType about this and falls back to the poster if the
            # answer is no. Only the browser can settle it — see FORMATS.
            "mime": spec["mime"],
            "poster": poster_ref,
            "format": key,
            "size": _tree_size(path),
            "version": used_version,
            # None when nothing is wired, and the viewer falls back to the global slot.
            "reference": cls._reference_view(reference, node_key, fps),
            # C and D of the mosaic, encoded like the reference.
            "compare": [cls._reference_view(x, node_key, fps, s)
                        for x, s in ((compare_c, "c"), (compare_d, "d"))],
            # The review copy with the tracked values burned in, when any are tracked.
            # ALWAYS type "output": with save_output off it is deliberately redirected
            # there — the labeled copy is the artefact a test run exists to keep.
            "labeled": ({"filename": labeled_file, "subfolder": l_sub,
                         "type": "output"}
                        if labeled_file else None),
            # The copy the player plays instead of the render (see above), and whether it
            # carries alpha.
            "player": player_ref,
            "transparent": bool(transparent and player_ref),
            # Frames written to disk: fewer than `frame_count` while a trim is set.
            "saved_frames": len(saved),
            "frames": frames,
        }
        # VIDEO keeps colour and alpha apart (the core encoders choke on 4 channels).
        out = InputImpl.VideoFromComponents(
            Types.VideoComponents(images=images[..., :3], audio=audio, frame_rate=Fraction(fps),
                                  alpha=images[..., 3:] if images.shape[-1] == 4 else None))
        return io.NodeOutput(out, path, ui=NKDVideoUI(result, info))
