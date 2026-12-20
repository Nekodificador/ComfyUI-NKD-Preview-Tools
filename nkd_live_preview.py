"""😺NKD Live Preview — live sampling previews rendered on the BACKEND.

Port of drozbay's (Ablejones) PreviewRelay, itself a rework of Kijai's
ModelPreviewOverrideKJ (KJNodes, GPL-3.0). Credit to both.

The relay wraps the model's OUTER_SAMPLE and, on every step, decodes x0 with whatever is
best available — a wired VAE/TAE on `vae_steps`, latent2rgb otherwise — as a still or as
an animated clip for video latents, plus the audio stream of AV models. It does NOT draw
anything itself: the viewers already in the pack (Popup Preview for stills, Video Viewer
for clips) find the relay UPSTREAM of themselves and show its feed. One display surface,
no third viewer.

Differences from the original, each on purpose:
- No channel widget. A viewer walks its own inputs to the relay; a typo'd channel failed
  silently, and a two-stage graph needs no shared name because both relays are upstream
  of the final viewer.
- Media never rides the websocket and never goes through base64/JSON: every step's bytes
  stay on the server for the current run and the browser loads them by URL
  (`/nkd/live-preview/media`), which also works inside a PiP window (blob: URLs do not).
- No KJNodes lookups. A TAE is loaded with the core `Load VAE` (it already lists video
  TAEs) and decoded like any VAE; LTX latent2rgb factors come from the core latent format.
- Δ is measured on the GPU: only a scalar crosses, not the whole latent every step.
- Per-step PIL frames are kept only once a Live Preview Frames node has been queued.
- State read by the aiohttp routes hangs off PromptServer.instance (hot-reload trap).
"""

import io as pyio
import logging
import math
import queue
import threading
import time
import wave
from fractions import Fraction

import numpy as np
import torch

import comfy.model_management
import comfy.patcher_extension
import comfy.utils
import latent_preview
from comfy_api.latest import io
from PIL import Image, ImageOps

try:
    from server import PromptServer
    from aiohttp import web
except ImportError:          # tests import this file loose
    PromptServer = None

try:
    from .nkd_projects import local_routes_enabled
except ImportError:          # same
    from nkd_projects import local_routes_enabled

try:
    import av
except ImportError:
    av = None

EVENT = "nkd-live-preview"
WRAPPER_KEY = "nkd_live_preview"
LOG = "[NKD Live Preview]"


# ── Shared state ───────────────────────────────────────────────────────────────────────

def _hub():
    """Per-relay run state. On PromptServer.instance so a hot reload's second copy of this
    module and the routes registered by the first one see the same dict."""
    srv = getattr(PromptServer, "instance", None) if PromptServer is not None else None
    holder = srv if srv is not None else _hub
    hub = getattr(holder, "_nkd_live_preview", None)
    if hub is None:
        hub = {"lock": threading.Lock(), "runs": {}, "vae_live": {}}
        setattr(holder, "_nkd_live_preview", hub)
    return hub


def _new_run(key):
    hub = _hub()
    with hub["lock"]:
        prev = hub["runs"].get(key)
        run = {"run": (prev["run"] + 1) if prev else 1, "boundaries": [], "steps": {}, "media": {}}
        hub["runs"][key] = run
        return run


def _vae_live(key):
    hub = _hub()
    with hub["lock"]:
        return bool(hub["vae_live"].get(key, True))


def _on_prompt(json_data):
    """Keep per-step frames once a Live Preview Frames node has been queued.

    Decided at QUEUE time, not in the relay's execute(): the relay is cached, so a Frames
    node added later would find a wrapper built without capture — "nothing captured" for
    good. ponytail: sticky for the session (the frames only live until the next run)."""
    try:
        prompt = json_data.get("prompt") or {}
        if any(isinstance(n, dict) and n.get("class_type") == "NKDLivePreviewFrames"
               for n in prompt.values()):
            _hub()["capture"] = True
    except Exception:
        pass
    return json_data


def _broadcast(payload):
    srv = getattr(PromptServer, "instance", None) if PromptServer is not None else None
    if srv is not None:
        try:
            srv.send_sync(EVENT, payload, None)
        except Exception:
            pass


if PromptServer is not None and getattr(PromptServer, "instance", None) is not None:
    _routes = PromptServer.instance.routes if local_routes_enabled() else web.RouteTableDef()
    if not getattr(PromptServer.instance, "_nkd_live_preview_prompt_hook", False):
        PromptServer.instance._nkd_live_preview_prompt_hook = True      # once, across hot reloads
        PromptServer.instance.add_on_prompt_handler(_on_prompt)

    @_routes.get("/nkd/live-preview/media")
    async def _relay_media(request):
        q = request.query
        hub = _hub()
        with hub["lock"]:
            run = hub["runs"].get(q.get("relay", ""))
            item = None
            if run and str(run["run"]) == q.get("run", ""):
                try:
                    item = run["media"].get(int(q.get("step", "-1")))
                except ValueError:
                    item = None
        if item is None:
            return web.Response(status=404)
        mime, body, audio = item
        if q.get("kind") == "audio":
            if audio is None:
                return web.Response(status=404)
            mime, body = "audio/wav", audio
        # URLs carry run+step, so a body never changes under its URL.
        return web.Response(body=body, content_type=mime,
                            headers={"Cache-Control": "private, max-age=3600"})

    @_routes.get("/nkd/live-preview/state")
    async def _relay_state(request):
        key = request.query.get("relay", "")
        hub = _hub()
        with hub["lock"]:
            run = hub["runs"].get(key)
            live = bool(hub["vae_live"].get(key, True))
            if not run:
                return web.json_response({"run": 0, "boundaries": [], "steps": [], "vae_live": live})
            return web.json_response({
                "run": run["run"], "boundaries": list(run["boundaries"]),
                "steps": [v for _, v in sorted(run["steps"].items())], "vae_live": live,
            })

    @_routes.post("/nkd/live-preview/control")
    async def _relay_control(request):
        # Same policy as the rest of the pack (`_is_cross_site` in nodes.py, inlined to
        # avoid a circular import): a page on another site may not flip server state.
        if request.headers.get("Sec-Fetch-Site") == "cross-site":
            return web.Response(status=403)
        try:
            data = await request.json()
        except Exception:
            data = {}
        key = str(data.get("relay", ""))
        if key and "vae_live" in data:
            val = bool(data["vae_live"])
            hub = _hub()
            with hub["lock"]:
                hub["vae_live"][key] = val
            _broadcast({"relay": key, "vae_live": val})
        return web.json_response({"ok": True})


# ── Encoding ───────────────────────────────────────────────────────────────────────────

class _AsyncEncoder:
    """Off-thread encoder. Bounded queue that drops when full, so the sampler never waits."""
    _STOP = object()

    def __init__(self, max_in_flight=2):
        self.q = queue.Queue(maxsize=max_in_flight)
        self.thread = threading.Thread(target=self._run, name="nkd_relay_encoder", daemon=True)
        self.thread.start()

    def submit(self, fn):
        try:
            self.q.put_nowait(fn)
            return True
        except queue.Full:
            return False

    def _run(self):
        while True:
            item = self.q.get()
            if item is self._STOP:
                return
            try:
                item()
            except Exception:
                logging.exception(f"{LOG} encoder error")

    def shutdown(self, timeout=5.0):
        try:
            self.q.put(self._STOP, timeout=timeout)
        except queue.Full:
            pass
        self.thread.join(timeout=timeout)


def _probe_nvenc():
    if av is None:
        return False
    try:
        av.Codec("h264_nvenc", "w")
        return True
    except Exception:
        return False


_HAS_NVENC = _probe_nvenc()
_NVENC_MIN = (145, 49)       # h264_nvenc refuses anything smaller at avcodec_open2
_nvenc_warned = False


def _fit(pf, max_res):
    pf = pf if pf.mode == "RGB" else pf.convert("RGB")
    if max_res and max_res > 0 and (pf.width > max_res or pf.height > max_res):
        pf = ImageOps.contain(pf, (max_res, max_res), Image.BILINEAR)
    return pf


def _encode_mp4_nvenc(frames, fps, hold):
    """Fragmented mp4, so the browser can start before the end. None on any failure."""
    global _nvenc_warned
    w, h = frames[0].width & ~1, frames[0].height & ~1     # yuv420p wants even sides
    if w < _NVENC_MIN[0] or h < _NVENC_MIN[1]:
        return None
    if (w, h) != frames[0].size:
        frames = [f.resize((w, h), Image.BILINEAR) for f in frames]
    last = None
    # Drivers differ in the option sets they accept; a bare preset always opens.
    for opts in ({"preset": "p1", "rc": "vbr", "cq": "23"}, {"preset": "p1"}):
        buf = pyio.BytesIO()
        try:
            c = av.open(buf, mode="w", format="mp4",
                        options={"movflags": "frag_keyframe+empty_moov+default_base_moof"})
            # hold > 1 slows the stream instead of encoding duplicate frames.
            s = c.add_stream("h264_nvenc", rate=Fraction(max(1, int(fps)), max(1, int(hold))))
            s.width, s.height, s.pix_fmt, s.options = w, h, "yuv420p", opts
            for f in frames:
                for pkt in s.encode(av.VideoFrame.from_image(f)):
                    c.mux(pkt)
            for pkt in s.encode():
                c.mux(pkt)
            c.close()
            return buf.getvalue()
        except Exception as e:
            last = e
    if not _nvenc_warned:
        _nvenc_warned = True
        logging.warning(f"{LOG} NVENC encode failed, using WebP: {last}")
    return None


def encode_frames(pil_frames, fps, quality, max_res, hold=1):
    """(mime, bytes, w, h) for one step's frames, or None."""
    frames = [_fit(f, max_res) for f in pil_frames]
    if not frames:
        return None
    buf = pyio.BytesIO()
    if len(frames) == 1:
        frames[0].save(buf, format="JPEG", quality=quality)
        return "image/jpeg", buf.getvalue(), frames[0].width, frames[0].height
    if _HAS_NVENC:           # ~8x faster and ~5x smaller than PIL WebP (Ablejones' numbers)
        body = _encode_mp4_nvenc(frames, fps, hold)
        if body:
            return "video/mp4", body, frames[0].width & ~1, frames[0].height & ~1
    try:
        frames[0].save(buf, format="WEBP", save_all=True, append_images=frames[1:], loop=0,
                       duration=max(1, round(1000 * max(1, hold) / max(1, fps))),
                       quality=quality, method=4)
    except Exception as e:
        logging.warning(f"{LOG} WebP encode failed: {e}")
        return None
    return "image/webp", buf.getvalue(), frames[0].width, frames[0].height


def encode_wav(waveform, sample_rate):
    """waveform: (C, samples) in [-1, 1] on CPU."""
    if waveform is None or waveform.numel() == 0:
        return None
    pcm = np.clip(waveform.transpose(0, 1).contiguous().numpy() * 32767.0, -32768, 32767).astype("<i2")
    buf = pyio.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(int(waveform.shape[0]))
        wf.setsampwidth(2)
        wf.setframerate(int(sample_rate))
        wf.writeframes(pcm.tobytes())
    return buf.getvalue()


# ── Pure helpers (tested in tests/test_live_preview.py) ───────────────────────────────

def parse_vae_steps(spec, total):
    """None = every step, else a set of 0-based schedule indices. Tokens are 1-based,
    negatives count from the end, 'a-b' is an inclusive range, and anything with ':' is a
    python slice over the 0-based schedule ('1:-1' = all but first and last)."""
    s = (spec or "").strip().lower()
    if s == "all":
        return None
    out = set()
    if s in ("", "none"):
        return out
    for tok in (t.strip() for t in s.split(",")):
        if not tok:
            continue
        if tok == "last":
            out.add(total - 1)
        elif ":" in tok:
            parts = tok.split(":")
            try:
                if len(parts) <= 3:
                    out.update(range(total)[slice(*[int(p) if p.strip() else None for p in parts])])
            except ValueError:
                pass
        elif not tok.startswith("-") and "-" in tok:
            a, _, b = tok.partition("-")
            try:
                out.update(v - 1 for v in range(int(a), int(b) + 1) if 1 <= v <= total)
            except ValueError:
                pass
        else:
            try:
                v = int(tok)
            except ValueError:
                continue
            if v < 0:
                v = total + v + 1
            if 1 <= v <= total:
                out.add(v - 1)
    return out


def _interp(t, xs, ys):
    if t <= xs[0]:
        return ys[0]
    if t >= xs[-1]:
        return ys[-1]
    for i in range(len(xs) - 1):
        if xs[i] <= t <= xs[i + 1]:
            span = xs[i + 1] - xs[i]
            return ys[i] if span <= 0 else ys[i] + (t - xs[i]) / span * (ys[i + 1] - ys[i])
    return 0.0


def _detail_boost_curve(sampler, model_patcher, sigmas_list):
    """The SamplerDetailBoost curve per sigma, None outside its gate (so 'inactive' and
    'active at 0' stay distinguishable). None when the sampler is not wrapped by it."""
    try:
        extra = getattr(sampler, "extra_options", None) or {}
        xs, ys = extra.get("db_curve_xs"), extra.get("db_curve_ys")
        if "db_wrapped_sampler" not in extra or not xs or not ys or len(xs) != len(ys) or len(xs) < 2:
            return None
        ms = model_patcher.get_model_object("model_sampling")
        hi = float(ms.percent_to_sigma(extra.get("db_start_percent", 0.0)))
        lo = float(ms.percent_to_sigma(extra.get("db_end_percent", 1.0)))
        out = []
        for s in sigmas_list:
            s = float(s)
            out.append(None if (s <= 0 or hi <= lo or s >= hi or s <= lo)
                       else _interp((hi - s) / (hi - lo), xs, ys))
        return out
    except Exception as e:
        logging.warning(f"{LOG} detail boost curve: {e}")
        return None


def _strip_zero_pads(s):
    """SharkSampler's resample padding: a leading 0 on a descending schedule, and trailing
    repeated zeros."""
    try:
        if s.shape[-1] >= 3 and float(s[0]) == 0.0 and float(s[1]) > float(s[2]):
            s = s[1:]
        end = s.shape[-1]
        while end >= 2 and float(s[end - 1]) == 0.0 and float(s[end - 2]) == 0.0:
            end -= 1
        return s[:end]
    except Exception:
        return s


def _trim_state_schedule(schedule):
    """RES4LYF state schedules end [..., shifted sigma_min, 0] and the rk loop never steps
    onto the 0: dropping the sigma_min entry leaves num_steps + 1 boundaries."""
    s = _strip_zero_pads(schedule)
    try:
        if s.shape[-1] >= 3 and float(s[-1]) == 0.0:
            return torch.cat([s[:-2], s[-1:]])
    except Exception:
        pass
    return s


def _res4lyf_chain(sampler, sigmas):
    """(schedule, segment_start, is_continuation, prev_denoised, step_scale) for RES4LYF
    chainsampling: the previous segment stashes the full schedule and its end step on
    sampler.extra_options['state_info']. step_scale undoes rk_sampler_beta's remap of
    callback steps onto the zero-padded outer sigmas; None = steps are schedule indices."""
    try:
        extra = getattr(sampler, "extra_options", None) or {}
        info = extra.get("state_info") or {}
        full, end_step = info.get("sigmas"), info.get("end_step", -1)
        if (extra.get("sampler_mode", "standard") == "resample" and isinstance(full, torch.Tensor)
                and info.get("sampler_mode", "standard") in ("standard", "resample")
                and isinstance(end_step, int) and end_step > 0 and not info.get("completed", False)):
            inner = int(full.shape[-1])
            outer = int(extra.get("outer_sigmas_len") or sigmas.shape[-1])
            scale = (inner - 1) / (outer - 1) if (outer > inner and inner >= 2) else None
            prev = info.get("denoised")
            return (_trim_state_schedule(full), end_step, True,
                    prev if isinstance(prev, torch.Tensor) else None, scale)
        if "rk_type" in extra:
            return _strip_zero_pads(sigmas), 0, False, None, None
    except Exception as e:
        logging.warning(f"{LOG} chain discovery failed: {e}")
    return sigmas, 0, False, None, None


def _pick(n_total, n_want):
    """Evenly spaced indices; all of them when n_want is 0 or covers the lot."""
    if not n_want or n_want <= 0 or n_want >= n_total:
        return None
    return np.linspace(0, n_total - 1, n_want).round().astype(int).tolist()


def _normalize_packed_x0(x0, latent_shapes, num_keyframes):
    """Back to a [B, C, T, H, W] video latent from flat packs: LTX token sequences and
    multi-stream AV packs (LTX2, MiniMax H3), whose first entry is always the video;
    LTX may also append keyframe latents at the tail."""
    if latent_shapes and x0.ndim == 3 and len(latent_shapes[0]) >= 3:
        target = latent_shapes[0]
        cut = 1
        for d in target[1:]:
            cut *= int(d)
        x0 = x0[:, :, :cut].reshape([x0.shape[0]] + list(target)[1:])
    if num_keyframes > 0 and x0.ndim == 5:
        x0 = x0[:, :, :-num_keyframes]
    return x0


def _ltx_num_keyframes(guider):
    try:
        pos = guider.conds.get("positive") if hasattr(guider, "conds") else None
        if pos:
            kf = pos[0].get("keyframe_idxs")
            if kf is not None:
                return int(torch.unique(kf[0, 0, :, 0]).numel())
    except Exception:
        pass
    return 0


# ── Decoding ───────────────────────────────────────────────────────────────────────────

def _to_pil(frames_thwc, max_res):
    """[T, H, W, 3] float 0..1 → PIL, downscaled first as ONE batched op on the device."""
    if max_res and max_res > 0 and max(frames_thwc.shape[1:3]) > max_res:
        h, w = frames_thwc.shape[1:3]
        s = max_res / max(h, w)
        x = comfy.utils.common_upscale(frames_thwc.movedim(-1, 1),
                                       max(2, round(w * s)) & ~1, max(2, round(h * s)) & ~1,
                                       "bilinear", "disabled")
        frames_thwc = x.movedim(1, -1)
    u8 = frames_thwc.float().clamp(0, 1).mul(255).to(torch.uint8).cpu().numpy()
    return [Image.fromarray(u8[i]) for i in range(u8.shape[0])]


def _latent2rgb(x0, latent_format, max_frames):
    """Latent-resolution frames from the format's rgb factors (video: every picked latent
    frame; image: one)."""
    factors = getattr(latent_format, "latent_rgb_factors", None)
    if factors is None:
        return []
    reshape = getattr(latent_format, "latent_rgb_factors_reshape", None)
    if reshape is not None:
        x0 = reshape(x0)
    f = torch.tensor(factors, device=x0.device, dtype=x0.dtype).transpose(0, 1)
    bias = getattr(latent_format, "latent_rgb_factors_bias", None)
    b = torch.tensor(bias, device=x0.device, dtype=x0.dtype) if bias is not None else None
    if x0.ndim == 5:
        x = x0[0]
        idx = _pick(x.shape[1], max_frames)
        if idx is not None:
            x = x[:, idx]
        x = x.movedim(0, -1)                     # [T, H, W, C]
    else:
        x = x0[0].movedim(0, -1).unsqueeze(0)    # [1, H, W, C]
    rgb = torch.nn.functional.linear(x, f, bias=b).add(1.0).mul(0.5)
    return _to_pil(rgb, 0)


def _vae_decode(vae, x0, latent_format, max_frames, max_res):
    """Full VAE or a TAE loaded through Load VAE: both expect VAE-space latents."""
    x = latent_format.process_out(x0[:1])
    if x.ndim == 5:
        idx = _pick(x.shape[2], max_frames) if max_frames != 1 else [0]
        if idx is not None:
            x = x[:, :, idx]
    images = vae.decode(x)
    if images.ndim == 5:
        images = images[0]
    if images.ndim != 4:
        return []
    if max_frames == 1:
        images = images[:1]
    return _to_pil(images, max_res)


def _decode_audio(audio_vae, ax):
    if ax is None or ax.numel() == 0:
        return None
    try:
        # first_stage decode has no comfy-ops casting, so the weights must be resident;
        # near-free when they already are, and brings them back after an eviction.
        comfy.model_management.load_models_gpu([audio_vae.patcher], force_full_load=True)
        wave_ = audio_vae.first_stage_model.decode(ax.to(audio_vae.patcher.load_device, torch.float32))
    except Exception as e:
        logging.warning(f"{LOG} audio decode failed: {e}")
        return None
    if wave_.ndim == 2:
        wave_ = wave_.unsqueeze(1)
    if wave_.ndim != 3:
        return None
    # Loudness normalisation of comfy_extras.nodes_audio.vae_decode_audio.
    std = torch.std(wave_, dim=[1, 2], keepdim=True) * 5.0
    std[std < 1.0] = 1.0
    return (wave_ / std)[0].clamp(-1, 1).detach().float().cpu()


def _smooth_upscale(pil_frames, latent_format, max_res):
    """Latent2rgb frames are latent-sized; scale them to pixel size here (bilinear) so the
    browser does not show them as nearest-neighbour blocks."""
    r = getattr(latent_format, "spacial_downscale_ratio", 8) or 8
    out = []
    for f in pil_frames:
        tw, th = f.width * r, f.height * r
        if max_res and max_res > 0 and max(tw, th) > max_res:
            s = max_res / max(tw, th)
            tw, th = max(1, round(tw * s)), max(1, round(th * s))
        out.append(f.resize((tw, th), Image.BILINEAR))
    return out


def _suppressed(self_, preview_format, x0):
    return None


# ── The wrapper ────────────────────────────────────────────────────────────────────────

class _RelayWrapper:
    def __init__(self, key, opts, vae=None, audio_vae=None, capture=False):
        self.key = key
        self.o = opts
        self.vae = vae
        self.audio_vae = audio_vae
        self.capture = capture    # tests force it; at run time the hub decides (_on_prompt)
        self.frames = []          # per step: list of PIL, only when capturing

    def __call__(self, executor, noise, latent_image, sampler, sigmas, denoise_mask, callback,
                 disable_pbar, seed, latent_shapes):
        o = self.o
        key = self.key
        guider = executor.class_obj
        mp = guider.model_patcher
        lf = mp.model.latent_format
        is_ltx = "LTX" in type(lf).__name__
        kf = _ltx_num_keyframes(guider) if is_ltx else 0
        unpack = is_ltx or (latent_shapes is not None and len(latent_shapes) > 1)

        vae = self.vae
        if vae is not None and latent_shapes and len(latent_shapes[0]) >= 2:
            ch, want = getattr(vae, "latent_channels", None), int(latent_shapes[0][1])
            if ch is not None and ch != want:
                logging.warning(f"{LOG} the wired VAE decodes {ch}-channel latents, this model's "
                                f"are {want}-channel; using the fast preview instead.")
                vae = None

        audio_vae, audio_sr, audio_scale = None, 44100, 1.0
        if self.audio_vae is not None and latent_shapes and len(latent_shapes) > 1:
            audio_vae = self.audio_vae
            audio_sr = getattr(audio_vae, "audio_sample_rate_output",
                               getattr(audio_vae, "audio_sample_rate", 44100))
            # ModelSamplingAV scales the audio slice onto the video schedule; undo it like
            # process_latent_out does for the final samples.
            audio_scale = float(getattr(mp.get_model_object("model_sampling"), "audio_scale", 1.0))

        schedule, seg_start, is_cont, prev_denoised, step_scale = _res4lyf_chain(sampler, sigmas)
        extra = getattr(sampler, "extra_options", None) or {}
        is_rk = isinstance(extra, dict) and "rk_type" in extra
        if not is_cont:
            self.frames = []
        sigmas_list = schedule.detach().cpu().tolist() if schedule is not None else []
        total = max(0, len(sigmas_list) - 1)
        vae_steps = parse_vae_steps(o["vae_steps"], total)

        # Seed Δ so step 1 has something to differ from: the previous segment's denoised on
        # a chain continuation, the scaled noise otherwise. Kept on the DEVICE.
        try:
            seed_x = prev_denoised if is_cont else (noise * sigmas[0].to(noise.device) if len(sigmas) else None)
            if seed_x is not None and unpack:
                seed_x = _normalize_packed_x0(seed_x, latent_shapes, kf)
            last_x0 = seed_x.detach().float() if seed_x is not None else None
        except Exception:
            last_x0 = None
        state = {"last": last_x0, "t": None, "win": []}

        run = _hub()["runs"].get(key) if is_cont else None
        if run is None:
            run = _new_run(key)
        boundary = {
            "relay": key, "run": run["run"], "reset": not is_cont,
            "step": seg_start if is_cont else 0, "segment_start": seg_start if is_cont else 0,
            "total": total, "sigmas": sigmas_list,
            "db_curve": _detail_boost_curve(sampler, mp, sigmas_list),
        }
        with _hub()["lock"]:
            run["boundaries"].append(boundary)
        _broadcast(boundary)

        encoder = _AsyncEncoder()
        animate = o["preview_frames"] != 1
        fps = o["preview_fps"]
        max_res, quality = o["max_resolution"], o["quality"]
        orig_cb = callback

        def cb(step, x0, x, total_steps):
            raw = step
            if step_scale is not None:
                step = int(round(step * step_scale))
            try:
                self._step(step, x0, state, run, encoder, latent_shapes, kf, unpack, is_rk, total,
                           sigmas_list, vae_steps, vae, audio_vae, audio_sr, audio_scale, lf,
                           animate, fps, max_res, quality)
            except Exception as e:
                logging.warning(f"{LOG} step preview failed: {e}")
            if orig_cb is not None:
                orig_cb(raw, x0, x, total_steps)

        # Every concrete decode_latent_to_preview_image, since subclasses (VHS's
        # WrappedPreviewer) override it and would still emit their own preview.
        patched = []
        if o["suppress_default"]:
            todo = [latent_preview.LatentPreviewer]
            stack = list(latent_preview.LatentPreviewer.__subclasses__())
            while stack:
                c = stack.pop()
                todo.append(c)
                stack.extend(c.__subclasses__())
            for c in todo:
                if "decode_latent_to_preview_image" in c.__dict__:
                    patched.append((c, c.__dict__["decode_latent_to_preview_image"]))
                    c.decode_latent_to_preview_image = _suppressed
        try:
            state["t"] = time.perf_counter()
            return executor(noise, latent_image, sampler, sigmas, denoise_mask, cb, disable_pbar,
                            seed, latent_shapes=latent_shapes)
        finally:
            encoder.shutdown()
            for c, m in patched:
                c.decode_latent_to_preview_image = m

    def _step(self, step, x0, state, run, encoder, latent_shapes, kf, unpack, is_rk, total,
              sigmas_list, vae_steps, vae, audio_vae, audio_sr, audio_scale, lf,
              animate, fps, max_res, quality):
        if step + 1 > total:
            return
        if x0.device.type == "cuda":
            # Bill the sampler's queued GPU work to the sampler, not to the preview.
            torch.cuda.synchronize(x0.device)
        t0 = time.perf_counter()
        # NEVER rebind x0: the sampler reuses that tensor (unpack_latents reshapes it).
        xv = _normalize_packed_x0(x0, latent_shapes, kf) if unpack else x0
        prev = state["last"]
        if prev is not None and prev.device != xv.device:
            # The seed is built from the noise, which comfy generates on the CPU.
            prev = prev.to(xv.device)
        same_shape = prev is not None and prev.shape == xv.shape
        # RES4LYF re-reports the final state once after its loop: skip the duplicate.
        if is_rk and same_shape and torch.equal(xv.float(), prev):
            return
        delta = None
        if same_shape:
            # On the device: one scalar crosses, not the latent.
            d = xv.float() - prev
            delta = (d.norm() / math.sqrt(max(1, d.numel()))).item()
        state["last"] = xv.detach().float().clone()

        use_vae = vae is not None and (vae_steps is None or step in vae_steps) and _vae_live(self.key)
        video = xv.ndim == 5
        # Fast path samples up to preview_frames latent frames; a VAE decodes every output
        # frame so the clip runs at the full preview_fps.
        n_fast = (0 if not video else o_frames(self.o["preview_frames"], xv.shape[2])) if animate else 1
        pil, mode, latent_res = [], None, False
        if use_vae:
            try:
                pil = _vae_decode(vae, xv, lf, None if (animate and video) else 1, max_res)
                mode = "vae"
            except Exception as e:
                logging.warning(f"{LOG} VAE decode failed, using the fast preview: {e}")
                pil = []
        if not pil:
            pil = _latent2rgb(xv, lf, n_fast)
            mode, latent_res = "latent2rgb", True
        if not pil:
            return
        if self.o["smooth"] and latent_res:
            pil = _smooth_upscale(pil, lf, max_res)
        # Latent-rate frames are held longer, so the clip lasts as long as a full-rate one.
        hold = 1
        if latent_res and animate and video and len(pil) > 1:
            ratio = getattr(lf, "temporal_downscale_ratio", 1) or 1
            if ratio > 1:
                hold = max(1, round(xv.shape[2] * ratio / len(pil)))
        if self.capture or _hub().get("capture"):
            self.frames.append(list(pil))

        now = time.perf_counter()
        step_ms = (now - state["t"]) * 1000.0 if state["t"] is not None else None
        state["t"] = now
        if step_ms is not None:
            state["win"] = (state["win"] + [step_ms])[-8:]
        avg = sum(state["win"]) / len(state["win"]) if state["win"] else None

        wave_ = None
        if audio_vae is not None:
            try:
                parts = comfy.utils.unpack_latents(x0, latent_shapes)
                if len(parts) > 1:
                    ax = parts[1] / audio_scale if audio_scale != 1.0 else parts[1]
                    wave_ = _decode_audio(audio_vae, ax)
            except Exception as e:
                logging.warning(f"{LOG} audio extract failed: {e}")
        preview_ms = (time.perf_counter() - t0) * 1000.0
        sent = step + 1
        sigma = sigmas_list[step] if 0 <= step < len(sigmas_list) else None
        key = self.key
        o = self.o
        if o["log_timing"]:
            logging.info(f"{LOG} [{key}] step {sent}/{total} {mode} {preview_ms:.1f}ms "
                         f"({len(pil)} frames{f' x{hold} hold' if hold > 1 else ''})")

        def send():
            enc = encode_frames(pil, fps, quality, max_res, hold)
            if enc is None:
                return
            mime, body, w, h = enc
            audio = encode_wav(wave_, audio_sr)
            stats = {"relay": key, "run": run["run"], "step": sent, "total": total,
                     "sigma": sigma, "delta": delta, "step_ms": step_ms, "avg_step_ms": avg,
                     "preview_ms": preview_ms, "w": w, "h": h, "mime": mime, "mode": mode,
                     "audio": audio is not None,
                     "fps": (fps / hold) if len(pil) > 1 else None}
            with _hub()["lock"]:
                run["media"][sent] = (mime, body, audio)
                run["steps"][sent] = stats
            _broadcast(stats)

        encoder.submit(send)


def o_frames(preview_frames, t_lat):
    """Latent frames the fast path samples: 0 = all of them."""
    return t_lat if preview_frames <= 0 else min(preview_frames, t_lat)


# ── Nodes ──────────────────────────────────────────────────────────────────────────────

class NKDLivePreview(io.ComfyNode):
    @classmethod
    def define_schema(cls) -> io.Schema:
        return io.Schema(
            node_id="NKDLivePreview",
            display_name="😺NKD Live Preview",
            category="😺NKD Nodes/Preview",
            description=(
                "Live sampling previews rendered on the server: a VAE/TAE decode on the steps you "
                "pick, animated clips for video models and the audio of AV models. Shown by the "
                "Popup Preview (stills) or the Video Viewer (clips) downstream of the sampler. "
                "Port of drozbay's PreviewRelay, itself built on Kijai's ModelPreviewOverrideKJ."
            ),
            inputs=[
                io.Model.Input("model", tooltip="Model to attach the live preview to."),
                io.Int.Input("preview_fps", default=24, min=1, max=60,
                             tooltip="Playback rate of animated previews. Set it to the model's "
                                     "fps so VAE-decoded clips play in real time."),
                io.String.Input("vae_steps", default="all",
                                tooltip="Steps decoded with the wired VAE: 'all', 'none', 'last', "
                                        "a 1-based list like '1,5,10-14' (negatives count from "
                                        "the end), or a python slice like '1:-1'. The others use "
                                        "the fast latent2rgb preview."),
                io.Int.Input("max_resolution", default=512, min=0, max=8192, step=8, advanced=True,
                             tooltip="Longest preview side in pixels. 0 keeps the sampler's size."),
                io.Int.Input("quality", default=80, min=30, max=100, advanced=True,
                             tooltip="JPEG / WebP quality of the previews."),
                io.Int.Input("preview_frames", default=0, min=0, max=1024, advanced=True,
                             tooltip="Latent frames sampled for fast animated previews. "
                                     "0 = every frame, 1 = a single still."),
                io.Boolean.Input("smooth_fast_previews", default=True, advanced=True,
                                 tooltip="Interpolate latent2rgb frames up to pixel size instead "
                                         "of showing blocky latent pixels."),
                io.Boolean.Input("suppress_default_preview", default=True, advanced=True,
                                 tooltip="Hide the sampler's own preview while this one runs."),
                io.Boolean.Input("log_timing", default=False, advanced=True,
                                 tooltip="Print per-step preview timing to the console."),
                io.Vae.Input("vae", optional=True,
                             tooltip="VAE or TAE (Load VAE lists taesd, taeh3, taeltx_2, "
                                     "lighttaew2_x…) that decodes the vae_steps. Unwired: fast "
                                     "latent2rgb previews only."),
                io.Vae.Input("audio_vae", optional=True,
                             tooltip="Audio VAE of an AV model (LTXAV, MiniMax H3): the decoded "
                                     "sound plays with the clip in the Video Viewer."),
            ],
            outputs=[io.Model.Output(tooltip="Model with the live preview attached.")],
            hidden=[io.Hidden.unique_id],
        )

    @classmethod
    def execute(cls, model, preview_fps, vae_steps, max_resolution, quality, preview_frames,
                smooth_fast_previews, suppress_default_preview, log_timing,
                vae=None, audio_vae=None) -> io.NodeOutput:
        hidden = getattr(cls, "hidden", None)
        key = str(getattr(hidden, "unique_id", None) or "relay")
        m = model.clone()
        m.add_wrapper_with_key(
            comfy.patcher_extension.WrappersMP.OUTER_SAMPLE, WRAPPER_KEY,
            _RelayWrapper(key, {
                "preview_fps": preview_fps, "vae_steps": vae_steps,
                "max_resolution": max_resolution, "quality": quality,
                "preview_frames": preview_frames, "smooth": smooth_fast_previews,
                "suppress_default": suppress_default_preview, "log_timing": log_timing,
            }, vae, audio_vae),
        )
        return io.NodeOutput(m)


class NKDLivePreviewFrames(io.ComfyNode):
    @classmethod
    def define_schema(cls) -> io.Schema:
        return io.Schema(
            node_id="NKDLivePreviewFrames",
            display_name="😺NKD Live Preview Frames",
            category="😺NKD Nodes/Preview",
            description=("Every step's preview from the last sampling on this model, as a list "
                         "with one image batch per step. Wire after_sample from after the sampler "
                         "so this runs once sampling is done."),
            inputs=[
                io.Model.Input("model", tooltip="The model output by NKD Live Preview."),
                io.MultiType.Input("after_sample", [io.Latent, io.Image],
                                   tooltip="Any output from after the sampler. Only orders execution."),
            ],
            outputs=[io.Image.Output(display_name="frames", is_output_list=True)],
        )

    @classmethod
    def execute(cls, model, after_sample) -> io.NodeOutput:
        wrappers = model.get_wrappers(comfy.patcher_extension.WrappersMP.OUTER_SAMPLE, WRAPPER_KEY)
        if not wrappers:
            raise RuntimeError("Live Preview Frames: no NKD Live Preview on this model.")
        steps = wrappers[-1].frames
        if not steps:
            raise RuntimeError("Live Preview Frames: nothing captured. Run the sampler with this model.")
        return io.NodeOutput([
            torch.stack([torch.from_numpy(np.asarray(p.convert("RGB"), dtype=np.float32) / 255.0)
                         for p in fr])
            for fr in steps
        ])
