# 😺NKD Live Preview

Live previews of every sampling step, made on the server instead of the sampler's small
built-in preview: a VAE or TAE decode on the steps you choose, a playing clip for video
models (MiniMax H3, LTX, Wan…), and the decoded sound of audio-video models.

It needs your own ComfyUI: the previews are kept by the server you are connected to while it
samples, so on a shared or hosted one nothing shows and the render itself is not affected.

Put it on the model line, before the sampler. There is nothing to open: the viewers
downstream of the sampler pick it up by themselves.

- **😺NKD Video Viewer** plays each step's clip while it samples. The chart button turns
  the scrub bar into a step graph: the noise level (σ) and how much each step changed the
  picture (Δ). Click or drag it to see any step, ← → to walk them, Esc for the render.
  The sound of AV models plays by the viewer's sound button, which cycles: only while
  the pointer is over the viewer (default), always, muted.
- **😺NKD Popup Preview** shows each step's still, with step, σ and ETA on the LIVE badge.

## Inputs

- **vae** — any VAE or TAE from *Load VAE* (`taesd`, `taeh3`, `taeltx_2`,
  `lighttaew2_x`…). Unwired, every step uses the fast latent2rgb preview.
- **vae_steps** — which steps the VAE decodes: `all`, `none`, `last`, `1,5,10-14`
  (negatives count from the end) or a python slice like `1:-1`.
- **audio_vae** — the audio VAE of an AV model, to hear each step in the Video Viewer.
- **preview_fps** — playback rate of the clips; set it to the model's fps.
- Advanced: `max_resolution`, `quality`, `preview_frames` (latent frames for fast clips,
  0 = all, 1 = a still), `smooth_fast_previews`, `suppress_default_preview`, `log_timing`.

**😺NKD Live Preview Frames** returns every step's preview as a list of image batches,
for saving the progression. Wire `after_sample` from after the sampler.

## Credits

A port of [PreviewRelay](https://github.com/drozbay/ComfyUI-PreviewRelay) by drozbay
(Ablejones), itself built on Kijai's ModelPreviewOverrideKJ from
[KJNodes](https://github.com/kijai/ComfyUI-KJNodes).

---

[← All 😺NKD Preview Tools nodes](../README.md)
