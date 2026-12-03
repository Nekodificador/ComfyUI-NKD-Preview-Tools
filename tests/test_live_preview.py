"""Checks for NKD Live Preview: the vae_steps grammar, the encoders, latent2rgb on image and
video latents, and one whole sampling pass through the wrapper with a fake executor —
every step must land its bytes and stats in the hub, with Δ measured and no sampler crash.

    python tests/test_live_preview.py
"""

import os
import sys

_PACK = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, _PACK)
sys.path.insert(0, os.path.dirname(os.path.dirname(_PACK)))

import torch  # noqa: E402
from PIL import Image  # noqa: E402

import comfy.latent_formats as lf  # noqa: E402
import nkd_live_preview as relay  # noqa: E402
from nkd_live_preview import (  # noqa: E402
    _RelayWrapper, _hub, _latent2rgb, _normalize_packed_x0, encode_frames, encode_wav,
    parse_vae_steps,
)


def test_vae_steps_grammar():
    assert parse_vae_steps("all", 10) is None
    assert parse_vae_steps("none", 10) == set()
    assert parse_vae_steps("", 10) == set()
    assert parse_vae_steps("last", 10) == {9}
    assert parse_vae_steps("1,5,8-10", 10) == {0, 4, 7, 8, 9}
    assert parse_vae_steps("-1,-2", 10) == {9, 8}
    assert parse_vae_steps("1:-1", 5) == {1, 2, 3}
    assert parse_vae_steps("::2", 5) == {0, 2, 4}
    assert parse_vae_steps("0,11,x,1-x", 10) == set()     # out of range / junk: ignored


def test_encoders():
    still = encode_frames([Image.new("RGB", (64, 48), "red")], 24, 80, 0)
    assert still[0] == "image/jpeg" and still[1][:3] == b"\xff\xd8\xff"
    # Two tiny frames: under NVENC's minimum size, so WebP either way.
    anim = encode_frames([Image.new("RGB", (32, 32), c) for c in ("red", "blue")], 24, 80, 0, hold=2)
    assert anim[0] == "image/webp" and anim[1][8:12] == b"WEBP"
    big = encode_frames([Image.new("RGB", (2000, 1000))], 24, 80, 512)
    assert (big[2], big[3]) == (512, 256)
    wav = encode_wav(torch.zeros(2, 100), 44100)
    assert wav[:4] == b"RIFF"
    assert encode_wav(None, 44100) is None


def test_latent2rgb_image_and_video():
    img = _latent2rgb(torch.randn(1, 4, 8, 12), lf.SDXL(), 0)
    assert len(img) == 1 and img[0].size == (12, 8)
    vid = _latent2rgb(torch.randn(1, 16, 5, 8, 12), lf.Wan21(), 0)
    assert len(vid) == 5 and vid[0].size == (12, 8)
    assert len(_latent2rgb(torch.randn(1, 16, 5, 8, 12), lf.Wan21(), 2)) == 2
    # LTX comes from the CORE format now, no KJNodes.
    assert len(_latent2rgb(torch.randn(1, 128, 3, 4, 6), lf.LTXV(), 0)) == 3


def test_packed_x0_back_to_video():
    shapes = [(1, 4, 3, 5, 6), (1, 8, 10)]
    flat = torch.randn(1, 1, 4 * 3 * 5 * 6 + 8 * 10)
    v = _normalize_packed_x0(flat, shapes, 0)
    assert v.shape == (1, 4, 3, 5, 6)
    assert torch.equal(v.reshape(-1), flat[0, 0, :360])
    assert _normalize_packed_x0(torch.randn(1, 4, 5, 2, 2), None, 2).shape == (1, 4, 3, 2, 2)


class _MP:
    def __init__(self, fmt):
        self.model = type("M", (), {"latent_format": fmt})()
        self.load_device = torch.device("cpu")

    def get_model_object(self, name):
        return None


def test_wrapper_runs_a_whole_pass():
    sent = []
    relay._broadcast = sent.append                     # no server in a test
    mp = _MP(lf.SDXL())
    guider = type("G", (), {"model_patcher": mp, "conds": {}})()
    sigmas = torch.tensor([10.0, 5.0, 2.0, 0.0])
    sampler = type("S", (), {"extra_options": {}})()

    def executor(noise, latent, sampler_, sigmas_, mask, callback, pbar, seed, latent_shapes=None):
        x0 = torch.zeros(1, 4, 8, 8)
        for i in range(3):
            x0 = x0 + 0.1 * (i + 1)
            callback(i, x0, x0, 3)
        return x0
    executor.class_obj = guider

    w = _RelayWrapper("t1", {"preview_fps": 24, "vae_steps": "all", "max_resolution": 0,
                             "quality": 80, "preview_frames": 0, "smooth": True,
                             "suppress_default": True, "log_timing": False}, capture=True)
    w(executor, torch.randn(1, 4, 8, 8), None, sampler, sigmas, None, None, True, 0, [(1, 4, 8, 8)])

    run = _hub()["runs"]["t1"]
    assert sorted(run["media"]) == [1, 2, 3]
    assert run["media"][1][0] == "image/jpeg"
    steps = [p for p in sent if "step" in p and "sigmas" not in p]
    assert [p["step"] for p in steps] == [1, 2, 3]
    # Δ is measured from step 1 on (seeded with the scaled noise) and matches the change.
    assert all(p["delta"] is not None for p in steps)
    assert abs(steps[2]["delta"] - 0.3) < 1e-5
    assert steps[0]["mode"] == "latent2rgb" and steps[0]["w"] == 64     # smoothed up 8x
    assert len(w.frames) == 3
    # The default previewer was put back after sampling.
    import latent_preview
    assert latent_preview.LatentPreviewer.decode_latent_to_preview_image is not relay._suppressed
    # A second pass is a new run: old URLs stop resolving instead of showing stale steps.
    w(executor, torch.randn(1, 4, 8, 8), None, sampler, sigmas, None, None, True, 0, [(1, 4, 8, 8)])
    assert _hub()["runs"]["t1"]["run"] == run["run"] + 1


def test_capture_is_decided_at_queue_time():
    # The relay node is cached, so a Frames node queued later must still turn capture on.
    hub = _hub()
    hub.pop("capture", None)
    relay._on_prompt({"prompt": {"1": {"class_type": "KSampler"}}})
    assert not hub.get("capture")
    relay._on_prompt({"prompt": {"1": {"class_type": "NKDLivePreviewFrames"}}})
    assert hub.get("capture") is True


if __name__ == "__main__":
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
            print(f"  ok  {name}")
    print("\nNKD Live Preview - all good.")
