"""😺NKD Video Viewer — encoder checks.

Every format has to produce a file PyAV (or PIL) can read back with the frame count, rate
and size that were asked for. An encoder that silently writes a truncated or half-rate file
is the failure mode that only shows up in someone else's edit.

Run: python tests/test_video.py   (with ComfyUI's interpreter)
"""
import os
import sys
import tempfile
from fractions import Fraction

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(
    os.path.dirname(os.path.abspath(__file__))))))

import av  # noqa: E402
import torch  # noqa: E402
from PIL import Image as PILImage  # noqa: E402

from nkd_video import (  # noqa: E402
    FORMATS, PRORES_PROFILES, _gif_palette, apply_version, encode_gif,
    encode_png_sequence, encode_video, encode_webp, has_version, next_version,
    resolve_tokens, version_pad,
)


def ramp(n=12, h=32, w=48, channels=3):
    """Frames that differ from each other AND have spatial detail.

    Flat colour frames are a useless fixture: a GIF writer collapses identical frames, so a
    dropped-frame bug would hide behind that. The horizontal gradient also means the clip
    has real colours to build a palette from.
    """
    out = torch.zeros((n, h, w, channels))
    grad = torch.linspace(0, 1, w).view(1, w)
    for i in range(n):
        shift = i / max(1, n - 1)
        out[i, :, :, 0] = (grad + shift) % 1.0
        out[i, :, :, 1] = grad.flip(-1)
        out[i, :, :, 2] = shift
        if channels == 4:
            out[i, :, :, 3] = 1.0
    return out


def whole(ui):
    """The payload the way the viewer reads it: the numbers of `nkd_meta`, plus every file
    from its own top-level list. Same as `adopt` in src/video/register.ts."""
    one = lambda k: (ui.get(f"nkd_{k}") or [None])[0]  # noqa: E731
    return {**ui["nkd_meta"][0], "poster": one("poster"), "player": one("player"),
            "labeled": one("labeled"), "reference": one("reference"),
            "compare": [one("compare_c"), one("compare_d")]}


def tone(seconds=1.0, rate=44100):
    t = torch.linspace(0, seconds, int(rate * seconds))
    wave = torch.sin(2 * torch.pi * 440 * t).unsqueeze(0).unsqueeze(0)
    return {"waveform": wave, "sample_rate": rate}


def probe(path):
    with av.open(path) as c:
        v = c.streams.video[0]
        frames = sum(1 for _ in c.decode(video=0))
        return {
            "frames": frames,
            "fps": float(v.average_rate),
            "width": v.codec_context.width,
            "height": v.codec_context.height,
            "audio": len(c.streams.audio),
        }


def test_each_format_round_trips():
    """Every format in the table must come back with the frame count, rate and size asked
    for. Driven off FORMATS itself, so adding a format without a way to read it back fails
    here rather than shipping."""
    images = ramp(12)
    for key, spec in FORMATS.items():
        with tempfile.TemporaryDirectory() as d:
            if spec["ext"] == "png":
                folder = os.path.join(d, "seq")
                encode_png_sequence(images, folder, "shot", 4, None)
                names = sorted(os.listdir(folder))
                assert len(names) == 12, (key, names)
                # Dot before the number: the convention every compositor reads as a sequence.
                assert names[0] == "shot.0000.png", names[0]
                with PILImage.open(os.path.join(folder, names[0])) as im:
                    assert im.size == (48, 32), im.size
                continue
            path = os.path.join(d, f"t.{spec['ext']}")
            if spec["vcodec"]:
                encode_video(images, path, spec, 24.0, 23.0, None, None, None, None,
                             profile="hq")
                got = probe(path)
                assert got["frames"] == 12, (key, got)
                assert abs(got["fps"] - 24.0) < 0.01, (key, got)
                assert (got["width"], got["height"]) == (48, 32), (key, got)
            elif spec["ext"] == "webp":
                encode_webp(images, path, 24.0, 85, False, None)
                with PILImage.open(path) as im:
                    assert im.n_frames == 12, (key, im.n_frames)
                    assert im.size == (48, 32), im.size
            else:
                encode_gif(images, path, 24.0, 256, True, None)
                with PILImage.open(path) as im:
                    assert im.n_frames == 12, (key, im.n_frames)
                    assert im.size == (48, 32), im.size
            assert os.path.getsize(path) > 0, key
    print("  ok  test_each_format_round_trips")


def test_odd_dimensions_are_cropped_to_even_for_yuv420p():
    """h264/vp9 (yuv420p) reject an odd width/height outright — libx264 errors with
    'width not divisible by 2' instead of rounding it itself. Any odd-sized IMAGE batch can
    hit this (a free-drag crop node is the easy way), so `encode_video` has to defend itself
    rather than trust the caller."""
    images = ramp(4, h=33, w=47)
    for key in ("mp4 / h264", "webm / vp9"):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, f"t.{FORMATS[key]['ext']}")
            encode_video(images, path, FORMATS[key], 24.0, 23.0, None, None, None, None)
            got = probe(path)
            assert got["width"] % 2 == 0 and got["height"] % 2 == 0, (key, got)
            assert (got["width"], got["height"]) == (46, 32), (key, got)
    print("  ok  test_odd_dimensions_are_cropped_to_even_for_yuv420p")


def test_prores_profiles_pick_the_right_pixel_format():
    """The profile IS the quality setting for ProRes, and only 4444 carries alpha.

    Also settles, by measurement, that alpha survives here; guessing either way would be
    exactly the mistake that test pins down.
    """
    rgba = ramp(4, channels=4)
    rgba[:, :, :24, 3] = 0.0                          # left half transparent
    with tempfile.TemporaryDirectory() as d:
        for profile, (_number, _requested) in PRORES_PROFILES.items():
            path = os.path.join(d, f"{profile}.mov")
            encode_video(rgba, path, FORMATS["mov / prores"], 24.0, 0, None, None, None,
                         None, profile=profile)
            with av.open(path) as c:
                stored = c.streams.video[0].codec_context.pix_fmt
                # Asserted on whether the format HAS an alpha plane, not on its exact name:
                # prores_ks promotes the requested 10-bit to 12-bit on the way out, so the
                # stored name is an encoder detail and pinning it tests the wrong thing.
                assert stored.startswith("yuva") == (profile == "4444"), (profile, stored)
                frame = next(c.decode(video=0)).to_ndarray(format="rgba")
            left, right = int(frame[0, 0, 3]), int(frame[0, 40, 3])
            if profile == "4444":
                assert left < 16 and right > 240, (profile, left, right)
            else:
                assert left > 240, (profile, "alpha where the profile has no plane")
    print("  ok  test_prores_profiles_pick_the_right_pixel_format")


def test_trim_cuts_only_the_saved_file():
    """A trim writes just those frames (and that stretch of audio); the VIDEO output and
    the player keep the whole clip, so the brackets can be dragged back out."""
    import json as J

    import folder_paths
    import nkd_video
    from nkd_video import parse_trim, trim_audio

    assert parse_trim("", 10) is None
    assert parse_trim(J.dumps({"in": 0, "out": 9}), 10) is None      # the whole clip
    assert parse_trim(J.dumps({"in": 7, "out": 2}), 10) == (2, 7)    # dragged past
    assert parse_trim(J.dumps({"in": -3, "out": 99}), 10) is None
    wave = {"waveform": torch.arange(48000.0).view(1, 1, -1), "sample_rate": 48000}
    cut = trim_audio(wave, 12, 23, 24.0)["waveform"]          # the second half-second
    assert cut.shape[-1] == 24000 and cut[0, 0, 0] == 24000

    class FakeHidden:
        unique_id = "12"
        extra_pnginfo = None
        prompt = None

    node = nkd_video.NKDVideoViewer
    with tempfile.TemporaryDirectory() as out, tempfile.TemporaryDirectory() as tmp:
        orig, orig_tmp = folder_paths.get_output_directory, folder_paths.get_temp_directory
        folder_paths.get_output_directory = lambda: out
        folder_paths.get_temp_directory = lambda: tmp
        node.hidden = FakeHidden()
        try:
            r = node.execute(images=ramp(6), fps=24.0,
                             format={"format": "mp4 / h264", "crf": 30.0},
                             filename_prefix="t/clip", save_output=True,
                             versioning="off", numbering="none",
                             trim=J.dumps({"in": 1, "out": 3}))
            meta = whole(r.ui.as_dict())
            assert probe(r.result[1])["frames"] == 3
            assert meta["frame_count"] == 6 and meta["saved_frames"] == 3
            player = os.path.join(tmp, "t", meta["player"]["filename"])
            assert meta["player"]["type"] == "temp" and probe(player)["frames"] == 6
            assert r.result[0].get_components().images.shape[0] == 6
            assert sorted(os.listdir(os.path.join(out, "t"))) == ["clip.mp4"]
        finally:
            node.hidden = None
            folder_paths.get_output_directory, folder_paths.get_temp_directory = orig, orig_tmp
            nkd_video._ENCODED.clear()
    print("  ok  test_trim_cuts_only_the_saved_file")


def test_prores_keeps_more_than_8_bits():
    """ProRes gets 16-bit input, so a ramp finer than 8-bit steps survives in the file."""
    ramp16 = torch.linspace(0.40, 0.41, 64).view(1, 1, 64, 1).expand(2, 32, 64, 3).contiguous()
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, "deep.mov")
        encode_video(ramp16, path, FORMATS["mov / prores"], 24.0, 0, None, None, None, None,
                     profile="hq")
        with av.open(path) as c:
            row = next(c.decode(video=0)).to_ndarray(format="rgb48le")[16, :, 1]
    # 0.40..0.41 spans ~2.5 8-bit codes; a 10-bit path keeps several times more levels.
    assert len(set(row.tolist())) > 6, sorted(set(row.tolist()))
    print("  ok  test_prores_keeps_more_than_8_bits")


def test_pingpong_doubles_the_clip_minus_the_shared_ends():
    """N frames out and back is 2N-2, not 2N: repeating the first and last would stutter at
    the turn."""
    import folder_paths
    import nkd_video

    with tempfile.TemporaryDirectory() as out:
        orig = folder_paths.get_output_directory
        folder_paths.get_output_directory = lambda: out
        try:
            def go(pingpong):
                r = nkd_video.NKDVideoViewer.execute(
                    images=ramp(10), fps=24.0,
                    format={"format": "mp4 / h264", "crf": 30.0, "preset": "veryfast"},
                    filename_prefix=f"pp/{pingpong}", save_output=True, pingpong=pingpong,
                    versioning="off", version=1, numbering="none")
                return r.ui.as_dict()["nkd_meta"][0]["frame_count"], probe(r.result[1])
            assert go(False) [0] == 10
            frames, got = go(True)
            assert frames == 18, frames                 # 10 out + 8 back
            assert got["frames"] == 18, got             # and it reached the FILE
        finally:
            folder_paths.get_output_directory = orig
            nkd_video._ENCODED.clear()
    print("  ok  test_pingpong_doubles_the_clip_minus_the_shared_ends")


def test_poster_is_written_for_formats_no_browser_opens():
    """h265, ProRes and a sequence have no browser preview, so the node would show an empty
    box. One PNG of the first frame answers "did it render what I meant?"."""
    import nkd_video
    images = ramp(5)
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, "p.png")
        nkd_video.write_poster(images, path)
        with PILImage.open(path) as im:
            assert im.size == (48, 32), im.size
    # And the table has to agree about which formats need one.
    assert {k for k, v in FORMATS.items() if v["preview"] == "none"} == {
        "mov / prores", "png sequence"}
    # h265 is not in the table at all: libx265 crashes the process in this build. See
    # FORMATS - if it ever comes back, this line is the reminder to re-measure first.
    assert "mp4 / h265" not in FORMATS
    # Everything with no preview must have a poster, or the node shows an empty box.
    assert all(v["poster"] for v in FORMATS.values() if v["preview"] == "none")
    assert {k for k, v in FORMATS.items() if v["preview"] == "video"} == {
        "mp4 / h264", "webm / vp9"}
    print("  ok  test_poster_is_written_for_formats_no_browser_opens")


def test_audio_is_muxed_only_where_the_container_takes_it():
    """Every container that declares an audio codec must actually carry the track.

    Driven off the table, so a format added without an audio path shows up here. GIF, WebP
    and a PNG sequence have nowhere to put sound at all - they just must not blow up.
    """
    images = ramp(24)
    for key, spec in FORMATS.items():
        if not spec["vcodec"]:
            continue                       # still formats: covered by the round-trip test
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, f"t.{spec['ext']}")
            encode_video(images, path, spec, 24.0, 23.0, None, tone(1.0), None, None,
                         profile="hq")
            assert probe(path)["audio"] == 1, key
    print("  ok  test_audio_is_muxed_only_where_the_container_takes_it")


def test_opus_resamples_rather_than_refusing():
    """Opus only accepts 48 kHz. A 44.1 kHz track has to be resampled, not rejected."""
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, "t.webm")
        encode_video(ramp(24), path, FORMATS["webm / vp9"], 24.0, 32.0, None,
                     tone(1.0, 44100), None, None)
        with av.open(path) as c:
            assert len(c.streams.audio) == 1
            assert c.streams.audio[0].codec_context.sample_rate == 48000
    print("  ok  test_opus_resamples_rather_than_refusing")


def read_rgba(path):
    """First frame as RGBA. vp9 goes through libvpx: FFmpeg's built-in vp9 decoder drops
    the alpha plane, which once made it look like the encoder did."""
    with av.open(path) as c:
        stream = c.streams.video[0]
        if stream.codec_context.name == "vp9":
            dec = av.CodecContext.create("libvpx-vp9", "r")
            frame = next(f for p in c.demux(stream) for f in dec.decode(p))
        else:
            frame = next(c.decode(stream))
        return frame.to_ndarray(format="rgba")


def test_rgba_keeps_alpha_on_vp9_and_flattens_on_h264():
    """vp9 writes `yuva420p` and the alpha comes back; h264 has no plane and drops it."""
    rgba = ramp(6, channels=4)
    rgba[:, :, :24, 3] = 0.0                          # left half fully transparent
    with tempfile.TemporaryDirectory() as d:
        for key in ("webm / vp9", "mp4 / h264"):
            path = os.path.join(d, "a." + FORMATS[key]["ext"])
            encode_video(rgba, path, FORMATS[key], 24.0, 30.0, "veryfast", None, None, None)
            assert probe(path)["frames"] == 6, key
            frame = read_rgba(path)
            if key == "webm / vp9":
                assert frame[0, 0, 3] < 16 and frame[0, 40, 3] > 240, (key, frame[0, :, 3])
            else:
                assert frame[0, 0, 3] == 255, key
    print("  ok  test_rgba_keeps_alpha_on_vp9_and_flattens_on_h264")


def test_execute_gives_rgba_clips_a_transparent_preview():
    """An RGBA clip in a format the browser can't show transparent gets `<stem>.alpha.webm`
    beside it; a vp9 render points at itself; plain RGB gets nothing."""
    import folder_paths
    import nkd_video

    class FakeHidden:
        unique_id = "11"
        extra_pnginfo = None
        prompt = None

    rgba = ramp(4, channels=4)
    rgba[:, :, :24, 3] = 0.0
    node = nkd_video.NKDVideoViewer
    with tempfile.TemporaryDirectory() as out, tempfile.TemporaryDirectory() as tmp:
        orig = folder_paths.get_output_directory
        orig_tmp = folder_paths.get_temp_directory
        folder_paths.get_output_directory = lambda: out
        folder_paths.get_temp_directory = lambda: tmp
        node.hidden = FakeHidden()
        try:
            def go(images, fmt, name):
                r = node.execute(images=images, fps=24.0, format=fmt,
                                 filename_prefix=f"a/{name}", save_output=True,
                                 versioning="off", numbering="none")
                return r, whole(r.ui.as_dict())

            for fmt, name in (({"format": "mp4 / h264", "crf": 30.0}, "h"),
                              ({"format": "mov / prores", "profile": "hq"}, "p")):
                r, meta = go(rgba, fmt, name)
                item = meta["player"]
                assert item == {"filename": f"{name}.preview.webm", "subfolder": "a",
                                "type": "temp"}, item
                assert meta["transparent"] is True
                frame = read_rgba(os.path.join(tmp, "a", item["filename"]))
                assert frame[0, 0, 3] < 16 and frame[0, 40, 3] > 240
                # The twin plays instead, so no poster - not even for ProRes.
                assert meta["poster"] is None, meta["poster"]
                video = r.result[0].get_components()
                assert video.images.shape[-1] == 3 and video.alpha.shape[-1] == 1

            _, meta = go(rgba, {"format": "webm / vp9", "crf": 30.0}, "v")
            assert meta["player"]["filename"] == "v.webm", meta["player"]

            _, meta = go(ramp(4), {"format": "mp4 / h264", "crf": 30.0}, "rgb")
            assert meta["player"] is None
            # output/ holds the renders and nothing else.
            assert sorted(os.listdir(os.path.join(out, "a"))) ==                 ["h.mp4", "p.mov", "rgb.mp4", "v.webm"], os.listdir(os.path.join(out, "a"))
        finally:
            node.hidden = None
            folder_paths.get_output_directory = orig
            folder_paths.get_temp_directory = orig_tmp
            nkd_video._ENCODED.clear()
    print("  ok  test_execute_gives_rgba_clips_a_transparent_preview")


def test_gif_shares_one_palette_across_the_whole_clip():
    """Per-frame palettes are what make a GIF shimmer.

    Checked by behaviour rather than by comparing palette bytes (PIL trims unused entries
    per frame): decode every frame back to RGB and count the distinct colours in the whole
    animation. Per-frame adaptive palettes would blow past the limit; one shared table
    cannot.
    """
    limit = 32
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, "t.gif")
        encode_gif(ramp(8), path, 12.0, limit, False, None)
        seen = set()
        with PILImage.open(path) as im:
            assert im.n_frames == 8, im.n_frames
            for i in range(im.n_frames):
                im.seek(i)
                seen.update(im.convert("RGB").getdata())
        assert len(seen) <= limit, len(seen)
        assert len(seen) > 1, "a single colour means the palette collapsed"
    print("  ok  test_gif_shares_one_palette_across_the_whole_clip")


def test_gif_palette_survives_an_unrepresentative_first_frame():
    """A clip that opens on black must not end up with a palette of near-blacks.

    Building the table from frame 0 alone did exactly that, and every later frame then
    collapsed onto a couple of entries. Asserted on `_gif_palette` directly, which is where
    the logic lives: the written frames only carry their changed region, so counting
    colours there measures PIL's diffing rather than our palette.
    """
    images = ramp(12)
    images[0] = 0.0                                   # fade-in: frame 0 carries no colour
    shared = len(set(_gif_palette(images, 64).convert("RGB").getdata()))
    first_only = len(set(
        PILImage.fromarray((images[0] * 255).byte().numpy(), "RGB")
        .quantize(colors=64).convert("RGB").getdata()))
    assert first_only == 1, first_only          # what the naive approach would have had
    assert shared > 16, shared                  # what sampling across the clip gives
    print("  ok  test_gif_palette_survives_an_unrepresentative_first_frame")


def test_gif_only_stores_what_changed_and_can_be_scaled_down():
    """The two size levers, asserted by file size, which is the whole point.

    A noisy still background with a small moving square: what the delta path saves here
    is everything that did NOT move. `disposal=2` made PIL store every frame whole, so
    this used to be ~20x bigger. Second half: `max_size` has to actually come back
    smaller, not just be accepted. Frame count is NOT asserted after scaling — PIL merges
    frames that quantise to identical pixels, which is correct and also a saving.
    """
    torch.manual_seed(0)
    n, h, w = 24, 160, 160
    clip = torch.rand(1, h, w, 3).repeat(n, 1, 1, 1)
    for i in range(n):
        clip[i, 10 + i * 3:30 + i * 3, 20:40, :] = 0.0        # a square moves across

    def whole_frames(path):                 # what disposal=2 used to force
        master = _gif_palette(clip, 64)
        fr = [PILImage.fromarray((f.clamp(0, 1) * 255).round().byte().numpy(), "RGB")
              .quantize(palette=master, dither=PILImage.Dither.NONE) for f in clip]
        fr[0].save(path, save_all=True, append_images=fr[1:], loop=0, duration=41,
                   disposal=2)

    with tempfile.TemporaryDirectory() as d:
        delta, whole, small = (os.path.join(d, x) for x in
                               ("delta.gif", "whole.gif", "small.gif"))
        encode_gif(clip, delta, 24.0, 64, False, None)
        whole_frames(whole)
        assert os.path.getsize(delta) * 5 < os.path.getsize(whole), (
            os.path.getsize(delta), os.path.getsize(whole))
        encode_gif(clip, small, 24.0, 64, False, None, max_size=64)
        with PILImage.open(small) as im:
            assert im.size == (64, 64), im.size
        assert os.path.getsize(small) < os.path.getsize(delta)
    print("  ok  test_gif_only_stores_what_changed_and_can_be_scaled_down")


def test_metadata_survives_the_container():
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, "t.mp4")
        encode_video(ramp(4), path, FORMATS["mp4 / h264"], 24.0, 23.0, None, None,
                     {"prompt": {"1": {"class_type": "X"}}}, None)
        with av.open(path) as c:
            assert "prompt" in c.metadata
            assert "class_type" in c.metadata["prompt"]
    print("  ok  test_metadata_survives_the_container")


def test_fractional_rate_is_not_rounded_to_an_integer():
    """29.97 has to come back as 29.97, not 30: a whole-number rate would drift a long
    clip against its own audio."""
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, "t.mp4")
        encode_video(ramp(10), path, FORMATS["mp4 / h264"], 29.97, 23.0, None, None,
                     None, None)
        assert abs(probe(path)["fps"] - 29.97) < 0.01
        assert Fraction(round(29.97 * 1000), 1000) != 30
    print("  ok  test_fractional_rate_is_not_rounded_to_an_integer")


def test_version_padding_follows_the_hash_count():
    """Nuke's convention: the number of hashes IS the padding, per token."""
    assert apply_version("shot_v%v###%", 7) == "shot_v007"
    assert apply_version("shot_v%v##%", 7) == "shot_v07"
    # Studio layout repeats the version in the folder AND the file; both get stamped.
    assert apply_version("sh/v%v###%/sh_v%v###%", 12) == "sh/v012/sh_v012"
    assert version_pad("a_v%v####%") == 4
    assert version_pad("no token here") == 3          # the v001 convention
    assert has_version("a_v%v#%") and not has_version("plain")
    print("  ok  test_version_padding_follows_the_hash_count")


def test_next_version_takes_the_highest_not_the_first_gap():
    """v001 and v003 present must give v004.

    Filling the v002 hole would overwrite nothing today but breaks the ordering everyone
    reads a version folder by - and the point of `auto` is that you never land on an
    existing render.
    """
    with tempfile.TemporaryDirectory() as root:
        # Version in the FOLDER segment.
        for v in ("v001", "v003"):
            os.makedirs(os.path.join(root, "sh010", v))
        assert next_version(root, "sh010/v%v###%/sh010_v%v###%", 3) == 4
        # Version in the FILE NAME, extension ignored.
        os.makedirs(os.path.join(root, "flat"))
        for name in ("take_v002.mp4", "take_v005.mp4", "unrelated.mp4"):
            open(os.path.join(root, "flat", name), "w").close()
        assert next_version(root, "flat/take_v%v###%", 3) == 6
        # Nothing there yet - including a folder that does not exist - starts at 1.
        assert next_version(root, "brand/new_v%v###%", 3) == 1
        # A prefix that climbs out of the root is never scanned (its v007 must not count).
        out = os.path.join(root, "out_root")
        os.makedirs(out)
        open(os.path.join(root, "take_v007.mp4"), "w").close()
        assert next_version(out, "../take_v%v###%", 3) == 1
    print("  ok  test_next_version_takes_the_highest_not_the_first_gap")


def test_next_version_does_not_confuse_neighbouring_names():
    """`shotA_v003` must not raise the version of `shotB`."""
    with tempfile.TemporaryDirectory() as root:
        os.makedirs(root, exist_ok=True)
        for name in ("shotA_v009.mp4", "shotB_v002.mp4"):
            open(os.path.join(root, name), "w").close()
        assert next_version(root, "shotB_v%v###%", 3) == 3
    print("  ok  test_next_version_does_not_confuse_neighbouring_names")


def test_render_tokens_resolve():
    got = resolve_tokens("%node%/%res%_%fps%fps_%frames%f_%codec%", {
        "node": "SH010_comp", "res": "1920x1080", "fps": "24",
        "frames": 97, "codec": "h264"})
    assert got == "SH010_comp/1920x1080_24fps_97f_h264", got
    # An unknown token is left alone rather than blanked: a silently emptied path segment
    # would collapse two folders into one.
    assert resolve_tokens("a/%nope%/b", {}) == "a/%nope%/b"
    print("  ok  test_render_tokens_resolve")


def test_filename_splits_the_name_off_the_folder_and_is_opt_in():
    """Empty `filename` MUST behave exactly as before it existed.

    Every workflow saved until now has the whole path in `filename_prefix`. If the prefix
    became folder-only unconditionally, `video/SH010` would quietly start writing
    `video/SH010/<something>` - a different path, with nothing raising to notice it by.
    """
    from nkd_video import FORMATS, NKDVideoViewer

    args = dict(folder=tempfile.gettempdir(), versioning="off", version=1,
                key="mp4 / h264", spec=FORMATS["mp4 / h264"], fps=24.0,
                images=ramp(n=4, h=8, w=8))

    same, _ = NKDVideoViewer._resolve_prefix(filename_prefix="video/SH010", **args)
    assert same == "video/SH010", same
    blank, _ = NKDVideoViewer._resolve_prefix(filename_prefix="video/SH010", filename="   ",
                                              **args)
    assert blank == "video/SH010", "whitespace is not a filename"

    split, _ = NKDVideoViewer._resolve_prefix(
        filename_prefix="%project%/%category%", filename="%node%_take", **args)
    assert split.endswith("/NKD_take"), split
    assert split.count("/") == 2, split

    # A stray slash on either side must not double up into an empty path segment.
    joined, _ = NKDVideoViewer._resolve_prefix(
        filename_prefix="shot/", filename="/name", **args)
    assert joined == "shot/name", joined
    print("  ok  test_filename_splits_the_name_off_the_folder_and_is_opt_in")


def test_fingerprint_only_speaks_up_for_prefixes_that_use_the_project():
    """The guard against the silent failure of a global selector.

    The active project is not an input, so ComfyUI's signature cannot see it: switching
    project and re-running would return the cached UI and write nothing in the new folder.
    `fingerprint_inputs` adds it back - but only when the prefix actually uses the tokens,
    or every graph with a hardcoded path would re-render whenever the chip was touched.

    Called with **kwargs on purpose: the core hands it EVERY input by name, tensors and all.
    """
    from nkd_video import NKDVideoViewer

    assert NKDVideoViewer.fingerprint_inputs(
        filename_prefix="video/NKD", fps=24.0, images=None) is None
    stamped = NKDVideoViewer.fingerprint_inputs(
        filename_prefix="%project%/%category%/%node%", fps=24.0, images=None)
    assert isinstance(stamped, str) and stamped, stamped
    print("  ok  test_fingerprint_only_speaks_up_for_prefixes_that_use_the_project")


def test_execute_names_the_file_the_way_the_widgets_say():
    """The whole naming path, through the real `execute`.

    Covers the wiring the unit tests above cannot: that `_resolve_prefix` runs before the
    core's `get_save_image_path`, that `numbering="none"` really drops the _00001_ suffix,
    and that `auto` climbs on the SECOND run rather than overwriting the first.
    """
    import folder_paths
    import nkd_video

    with tempfile.TemporaryDirectory() as out:
        orig = folder_paths.get_output_directory
        folder_paths.get_output_directory = lambda: out
        try:
            def go(**kw):
                params = dict(
                    images=ramp(4), fps=24.0,
                    format={"format": "mp4 / h264", "crf": 30.0, "preset": "veryfast"},
                    filename_prefix="sh010/v%v###%/sh010_v%v###%",
                    save_output=True, pingpong=False, versioning="auto (next free)",
                    version=1, numbering="none")
                params.update(kw)
                r = nkd_video.NKDVideoViewer.execute(**params)
                return r.ui.as_dict()["nkd_video"][0], whole(r.ui.as_dict())

            first, meta = go()
            assert meta["version"] == 1, meta
            assert first["filename"] == "sh010_v001.mp4", first
            assert first["subfolder"].replace("\\", "/") == "sh010/v001", first

            second, meta2 = go()
            assert meta2["version"] == 2, meta2      # climbs, never overwrites
            assert second["subfolder"].replace("\\", "/") == "sh010/v002", second

            manual, meta3 = go(versioning="manual", version=47)
            assert meta3["version"] == 47
            assert manual["filename"] == "sh010_v047.mp4", manual

            # Versioning ON with NO token in the prefix: `_v001` is implied, appended to the
            # FILE NAME, and the _00001_ counter is dropped - turning versioning on is the
            # whole statement, typing the token as well is saying it twice.
            bare, metaB = go(filename_prefix="plain/take", numbering="counter")
            assert bare["filename"] == "take_v001.mp4", bare
            assert metaB["version"] == 1
            again, metaC = go(filename_prefix="plain/take", numbering="counter")
            assert again["filename"] == "take_v002.mp4", again
            assert metaC["version"] == 2

            # versioning off: the token must not survive into the name, and the counter
            # comes back when numbering asks for it.
            off, meta4 = go(versioning="off", numbering="counter")
            assert meta4["version"] is None
            assert "%" not in off["filename"] and "#" not in off["filename"], off
            assert off["filename"].endswith("_0001_.mp4"), off
        finally:
            folder_paths.get_output_directory = orig
    print("  ok  test_execute_names_the_file_the_way_the_widgets_say")


def test_bumping_the_version_copies_instead_of_re_encoding():
    """Changing only the destination must not re-render.

    `version` is an input, so ComfyUI's signature changes and the node re-runs - but the
    frames are the same object, so the previous file is copied. Also pins the other
    direction: different frames DO re-encode, or a stale render would be silently shipped
    under a new version number.
    """
    import folder_paths
    import nkd_video

    calls = []
    real = nkd_video.encode_video
    with tempfile.TemporaryDirectory() as out:
        orig_dir = folder_paths.get_output_directory
        folder_paths.get_output_directory = lambda: out
        nkd_video.encode_video = lambda *a, **k: (calls.append(1), real(*a, **k))[1]
        try:
            frames = ramp(6)

            def go(images, version):
                return nkd_video.NKDVideoViewer.execute(
                    images=images, fps=24.0,
                    format={"format": "mp4 / h264", "crf": 30.0, "preset": "veryfast"},
                    filename_prefix="reuse/take", save_output=True, pingpong=False,
                    versioning="manual", version=version, numbering="none",
                ).ui.as_dict()["nkd_video"][0]

            a = go(frames, 1)
            assert len(calls) == 1, calls
            b = go(frames, 2)                       # SAME tensor object, new version
            assert len(calls) == 1, "re-encoded when only the version changed"
            assert b["filename"] == "take_v002.mp4", b
            assert a["filename"] == "take_v001.mp4", a
            # Both files exist and are byte-identical.
            pa = os.path.join(out, "reuse", a["filename"])
            pb = os.path.join(out, "reuse", b["filename"])
            assert open(pa, "rb").read() == open(pb, "rb").read()

            go(ramp(6, h=16), 3)                    # different frames -> must re-encode
            assert len(calls) == 2, "reused a render for different frames"
        finally:
            nkd_video.encode_video = real
            folder_paths.get_output_directory = orig_dir
            nkd_video._ENCODED.clear()
    print("  ok  test_bumping_the_version_copies_instead_of_re_encoding")


def test_execute_wires_up_every_format():
    """Through the real `execute`, once per format.

    The encoders are covered above; what this pins is the WIRING - that a sequence lands in
    a folder of its own, that formats with no browser preview get a poster written and the
    UI payload points at it while `filepath` still points at the render, and that nothing
    in the table reaches `execute` without a branch to handle it.
    """
    import folder_paths
    import nkd_video

    opts = {
        "mp4 / h264": {"crf": 30.0, "preset": "veryfast"},
        "webm / vp9": {"crf": 40.0},
        "mov / prores": {"profile": "proxy"},
        "gif": {"colors": 64, "dither": False},
        "webp": {"quality": 60, "lossless": False},
        "png sequence": {"padding": 4},
    }
    assert set(opts) == set(FORMATS), "a format was added without a case here"

    with tempfile.TemporaryDirectory() as out, tempfile.TemporaryDirectory() as tmp:
        orig = folder_paths.get_output_directory
        orig_tmp = folder_paths.get_temp_directory
        folder_paths.get_output_directory = lambda: out
        folder_paths.get_temp_directory = lambda: tmp
        try:
            for key, extra in opts.items():
                r = nkd_video.NKDVideoViewer.execute(
                    images=ramp(4), fps=24.0, format={"format": key, **extra},
                    filename_prefix=f"f/{key.split('/')[0].strip()}", save_output=True,
                    pingpong=False, versioning="off", version=1, numbering="none")
                ui = r.ui.as_dict()
                shown, meta = ui["nkd_video"][0], whole(ui)
                assert meta["preview"] == FORMATS[key]["preview"], key
                assert meta["size"] > 0, key
                assert "path" not in meta, "the server's own folders are not the page's business"
                # `filepath`, the second output, is always the RENDER - never the poster.
                rendered = r.result[1]
                assert os.path.exists(rendered), (key, rendered)
                if key == "png sequence":
                    assert os.path.isdir(rendered), key
                    frames = [f for f in os.listdir(rendered) if not f.endswith("poster.png")]
                    assert len(frames) == 4, (key, frames)
                    # A folder cannot be opened or downloaded: its files are what is named.
                    assert [x["filename"] for x in ui["nkd_frames"]] == sorted(frames)
                    assert shown == ui["nkd_frames"][0]
                    assert os.path.isfile(os.path.join(out, shown["subfolder"], shown["filename"]))
                else:
                    assert os.path.isfile(rendered), key
                    assert rendered.endswith("." + FORMATS[key]["ext"]), key
                # The UI ref always names the RENDER; the poster rides alongside in the
                # metadata, because whether it is needed is the browser's call (h265) and
                # the download button must never hand over a still instead of the video.
                assert not shown["filename"].endswith("poster.png"), (key, shown)
                needs_poster = FORMATS[key]["poster"]
                assert bool(meta["poster"]) == needs_poster, (key, meta["poster"])
                if needs_poster:
                    # A preview artefact: temp/, never next to the render in output/.
                    poster = meta["poster"]
                    assert poster["type"] == "temp", (key, poster)
                    on_disk = os.path.join(tmp, poster["subfolder"], poster["filename"])
                    assert os.path.isfile(on_disk), (key, on_disk)
            leftovers = [f for _, _, fs in os.walk(out) for f in fs if "poster" in f]
            assert not leftovers, leftovers
        finally:
            folder_paths.get_output_directory = orig
            folder_paths.get_temp_directory = orig_tmp
            nkd_video._ENCODED.clear()
    print("  ok  test_execute_wires_up_every_format")


def test_node_token_falls_back_to_a_clean_name():
    """An un-renamed node has NO title in the workflow (LiteGraph omits a default one), so
    %node% must not fall through to the numeric node id - `video/73/73_v001.mp4` is not a
    name anyone wants."""
    import nkd_video

    class FakeHidden:
        unique_id = "73"
        extra_pnginfo = {"workflow": {"nodes": [{"id": 73}]}}       # no "title" key

    class Renamed(FakeHidden):
        extra_pnginfo = {"workflow": {"nodes": [{"id": 73, "title": "SH010/comp"}]}}

    node = nkd_video.NKDVideoViewer
    try:
        node.hidden = FakeHidden()
        assert node._node_title() == "NKD", node._node_title()
        node.hidden = Renamed()
        # Sanitised: a title with a slash must not become two folders.
        assert node._node_title() == "SH010_comp", node._node_title()
        node.hidden = None
        assert node._node_title() == "NKD"
    finally:
        node.hidden = None
    print("  ok  test_node_token_falls_back_to_a_clean_name")


def test_source_token_names_the_nearest_upstream_file():
    """%source% follows the media socket up to the closest loader and takes its file stem;
    a generated clip with no loader upstream falls back to NKD."""
    import nkd_video

    class FakeHidden:
        unique_id = "9"
        prompt = {
            "9": {"inputs": {"images": ["5", 0], "fps": 24}},
            "5": {"inputs": {"image": ["3", 0], "mask": ["4", 0]}},
            "3": {"inputs": {"file": "plates/SH010_plate.mov [input]"}},
            "4": {"inputs": {"image": "far_away.png"}},
        }

    class Generated(FakeHidden):
        prompt = {"9": {"inputs": {"images": ["2", 0]}}, "2": {"inputs": {"seed": 1}}}

    node = nkd_video.NKDVideoViewer
    try:
        node.hidden = FakeHidden()
        assert node._source_name() == "SH010_plate", node._source_name()
        class Bracketed(FakeHidden):
            prompt = {"9": {"inputs": {"images": ["3", 0]}},
                      "3": {"inputs": {"file": "Clips [Jy0Y0vMgiDM] 438.14-440.01.mp4 [input]"}}}
        node.hidden = Bracketed()
        # Only a TRAILING [input] is a loader suffix; brackets inside the name are the name.
        assert node._source_name() == "Clips [Jy0Y0vMgiDM] 438.14-440.01", node._source_name()
        node.hidden = Generated()
        assert node._source_name() == "NKD", node._source_name()
        node.hidden = None
        assert node._source_name() == "NKD"
    finally:
        node.hidden = None
    print("  ok  test_source_token_names_the_nearest_upstream_file")


def test_a_mask_encodes_as_grey_frames():
    """A MASK is (B,H,W) with no channel axis - it has to become greyscale, not crash.

    Pinned both ways: the file comes back with the right frame count AND the picture is
    actually grey, because widening the input would be pointless if the mask arrived as a
    colour cast.
    """
    import nkd_video

    mask = torch.linspace(0, 1, 5).view(5, 1, 1).expand(5, 16, 24).clone()
    frames, audio, rate = nkd_video._decompose(mask)
    assert frames.shape == (5, 16, 24, 3), frames.shape
    assert audio is None and rate is None
    assert torch.equal(frames[..., 0], frames[..., 2]), "a mask must stay grey"

    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, "mask.mp4")
        encode_video(frames, path, FORMATS["mp4 / h264"], 24.0, 30.0, "veryfast",
                     None, None, None)
        assert probe(path)["frames"] == 5
    print("  ok  test_a_mask_encodes_as_grey_frames")


def test_one_media_input_takes_all_three_and_the_old_socket_still_lands():
    """`images`, `video` and a MASK all arrive at the same slot now.

    The `video` socket is gone from the schema but a workflow saved while it was wired
    still sends it, so `execute` has to keep accepting it - and a VIDEO is the only one of
    the three that overrides the fps widget, since it is the only one with a cadence.
    """
    import folder_paths
    import nkd_video

    class FakeVideo:                       # duck typed, like every VideoInput
        def get_frame_rate(self):
            return 30.0

        def get_components(self):
            class C:
                images = ramp(6)
                audio = tone(0.2)
                frame_rate = Fraction(30, 1)
            return C()

    with tempfile.TemporaryDirectory() as out:
        orig = folder_paths.get_output_directory
        folder_paths.get_output_directory = lambda: out
        try:
            def go(**kw):
                params = dict(
                    fps=24.0, format={"format": "mp4 / h264", "crf": 30.0,
                                      "preset": "veryfast"},
                    filename_prefix="media/take", save_output=True, pingpong=False,
                    versioning="off", version=1, numbering="none")
                params.update(kw)
                return nkd_video.NKDVideoViewer.execute(**params).ui.as_dict()

            mask = torch.linspace(0, 1, 5).view(5, 1, 1).expand(5, 16, 24).clone()
            assert go(images=mask)["nkd_meta"][0]["frame_count"] == 5

            # A VIDEO on the SAME input: its rate wins over the widget.
            meta = go(images=FakeVideo())["nkd_meta"][0]
            assert meta["fps"] == 30.0, meta
            assert meta["frame_count"] == 6, meta

            # The removed socket, as an old workflow still sends it.
            legacy = go(video=FakeVideo())["nkd_meta"][0]
            assert legacy["fps"] == 30.0 and legacy["frame_count"] == 6, legacy

            try:
                go()
                raise AssertionError("nothing wired must be an error, not an empty render")
            except ValueError:
                pass
        finally:
            folder_paths.get_output_directory = orig
            nkd_video._ENCODED.clear()
    print("  ok  test_one_media_input_takes_all_three_and_the_old_socket_still_lands")


def test_a_wired_reference_is_encoded_once_and_pointed_at():
    """The reference has to arrive as a file the browser can seek, and only encode once.

    It is typically the same clip run after run, so re-encoding it on every version bump
    would cost more than the render it is being compared against.
    """
    import folder_paths
    import nkd_video

    calls = []
    real = nkd_video.encode_video
    with tempfile.TemporaryDirectory() as out, tempfile.TemporaryDirectory() as tmp:
        orig_out = folder_paths.get_output_directory
        orig_tmp = folder_paths.get_temp_directory
        folder_paths.get_output_directory = lambda: out
        folder_paths.get_temp_directory = lambda: tmp
        nkd_video.encode_video = lambda *a, **k: (calls.append(1), real(*a, **k))[1]
        try:
            frames, reference = ramp(4), ramp(4, h=16)

            def go(version, ref=reference):
                return nkd_video.NKDVideoViewer.execute(
                    images=frames, fps=24.0,
                    format={"format": "mp4 / h264", "crf": 30.0, "preset": "veryfast"},
                    filename_prefix="ref/take", save_output=True, pingpong=False,
                    versioning="manual", version=version, numbering="none",
                    reference=ref,
                ).ui.as_dict()

            meta = whole(go(1))
            assert len(calls) == 2, "render + reference"           # both encoded once
            item = meta["reference"]
            assert item and item["type"] == "temp", item
            path = os.path.join(tmp, item["subfolder"], item["filename"])
            assert os.path.isfile(path), path
            assert probe(path)["frames"] == 4

            same = whole(go(2))
            assert len(calls) == 2, "re-encoded the reference for a new version"
            assert same["reference"] == item

            # Nothing wired: the viewer falls back to the global slot, so this must be None
            # rather than a stale item from the run before.
            assert whole(go(3, ref=None))["reference"] is None
        finally:
            nkd_video.encode_video = real
            folder_paths.get_output_directory = orig_out
            folder_paths.get_temp_directory = orig_tmp
            nkd_video._ENCODED.clear()
    print("  ok  test_a_wired_reference_is_encoded_once_and_pointed_at")


def test_label_lines_read_the_prompt_and_skip_what_is_gone():
    """The tracked list carries only (node_id, widget); the VALUES come from the prompt of
    the run being executed, so they can never go stale. A deleted node's leftover mark is
    skipped, and a linked value resolves one hop when the source is a primitive."""
    import json as J

    from nkd_video import label_lines

    prompt = {
        "5": {"class_type": "KSampler", "_meta": {"title": "Hero sampler"},
              "inputs": {"steps": 30, "cfg": 6.5, "model": ["4", 0]}},
        "7": {"class_type": "PrimitiveNode", "inputs": {"value": 42}},
        "8": {"class_type": "CLIPTextEncode",
              "inputs": {"seed": ["7", 0], "text": ["5", 0]}},
    }
    lines = label_lines(J.dumps(
        [["5", "steps"], ["5", "cfg"], ["8", "seed"], ["8", "text"],
         ["9", "gone"], ["5", "never_a_widget"]]), prompt)
    assert lines == [
        "Hero sampler · steps: 30",
        "Hero sampler · cfg: 6.5",
        "CLIPTextEncode · seed: 42",          # one hop into the primitive
        # Several literals at the source: no guessing, but say WHO drives it.
        "CLIPTextEncode · text: (linked → KSampler)",
    ], lines
    assert label_lines("not json", prompt) == []
    assert label_lines(J.dumps([["5", "steps"]]), None) == []

    # A SUBGRAPH surface id: the prompt only carries the expanded interior under
    # composite ids. An unambiguous interior match resolves; an ambiguous one (two
    # interior nodes with the widget) is skipped rather than guessed.
    sub = {
        "9:3": {"class_type": "LoraLoaderModelOnly", "inputs": {"strength_model": 0.8}},
        "9:4": {"class_type": "UNETLoader", "inputs": {"unet_name": "x.sft"}},
        "12:1": {"class_type": "A", "inputs": {"seed": 1}},
        "12:2": {"class_type": "B", "inputs": {"seed": 2}},
    }
    lines = label_lines(J.dumps(
        [["9", "strength_model"], ["12", "seed"]]), sub)
    assert lines == ["LoraLoaderModelOnly · strength_model: 0.8"], lines

    # A linked source that CANNOT be evaluated (not registered here) and has several
    # literals: name who drives it, never guess.
    sweep = {
        "204": {"class_type": "NumberOutputList",
                "inputs": {"start": 0.4, "stop": 1.0, "num": 6}},
        "192:199": {"class_type": "LoraLoaderModelOnly",
                    "inputs": {"strength_model": ["204", 1]}},
    }
    marks = J.dumps([["192:199", "strength_model"]])
    assert label_lines(marks, sweep) == \
        ["LoraLoaderModelOnly · strength_model: (linked → NumberOutputList)"]
    print("  ok  test_label_lines_read_the_prompt_and_skip_what_is_gone")


def test_labeled_only_runs_continue_the_output_folders_versioning():
    """save_output off + labels on: the clean render goes to temp (which empties every
    session) but the labeled copy persists in output/. The version must be claimed
    against OUTPUT — scanning temp restarted at v001 and named the labeled copy over
    versions that already existed — and a `_labeled` file must OCCUPY its version even
    when no clean sibling exists (a labeled-only test session is exactly that case)."""
    import json as J

    import folder_paths
    import nkd_video

    # Unit half: the suffixed file claims its version.
    with tempfile.TemporaryDirectory() as out:
        os.makedirs(os.path.join(out, "lab"))
        open(os.path.join(out, "lab", "NKD_v021_labeled.mp4"), "wb").close()
        assert next_version(out, "lab/NKD_v%v###%", 3) == 22

    class FakeHidden:
        unique_id = "9"
        extra_pnginfo = None
        prompt = {"5": {"class_type": "KSampler", "inputs": {"steps": 30}}}

    node = nkd_video.NKDVideoViewer
    with tempfile.TemporaryDirectory() as out, tempfile.TemporaryDirectory() as tmp:
        orig_out = folder_paths.get_output_directory
        orig_tmp = folder_paths.get_temp_directory
        folder_paths.get_output_directory = lambda: out
        folder_paths.get_temp_directory = lambda: tmp
        node.hidden = FakeHidden()
        try:
            os.makedirs(os.path.join(out, "lab"))
            open(os.path.join(out, "lab", "NKD_v021_labeled.mp4"), "wb").close()
            r = node.execute(
                images=ramp(4), fps=24.0,
                format={"format": "mp4 / h264", "crf": 30.0, "preset": "veryfast"},
                filename_prefix="lab/NKD", save_output=False, pingpong=False,
                versioning="auto (next free)", version=1, numbering="none",
                labels=J.dumps([["5", "steps"]]))
            meta = whole(r.ui.as_dict())
            assert meta["version"] == 22, meta["version"]
            assert meta["labeled"]["filename"] == "NKD_v022_labeled.mp4", meta["labeled"]
            assert os.path.isfile(os.path.join(out, "lab", "NKD_v022_labeled.mp4"))
            # The clean temp preview carries the SAME version: the pair stays a pair.
            assert os.path.isfile(os.path.join(tmp, "lab", "NKD_v022.mp4"))
        finally:
            node.hidden = None
            folder_paths.get_output_directory = orig_out
            folder_paths.get_temp_directory = orig_tmp
            nkd_video._ENCODED.clear()
    print("  ok  test_labeled_only_runs_continue_the_output_folders_versioning")


def test_swept_values_burn_per_pass_numbers_without_a_cable():
    """A pure generator driving a tracked widget: the per-pass value is recovered by
    executing the generator out of band and indexing it with this run's position in the
    list execution. No cable — the system's hard rule. Out-of-range or a non-primitive
    source must NEVER burn a neighbouring value: honesty degrades to (linked → X)."""
    import json as J

    import nodes as comfy_nodes
    import nkd_video
    from nkd_video import label_lines

    class FakeSweep:
        RETURN_TYPES = ("INT", "FLOAT")
        FUNCTION = "go"

        def go(self, start, stop, num):
            step = (stop - start) / (num - 1)
            vals = [start + step * i for i in range(num)]
            return ([int(v) for v in vals], vals)

    class FakeModelSource:
        RETURN_TYPES = ("MODEL",)
        FUNCTION = "go"

        def go(self):
            raise AssertionError("a non-primitive source must never be executed")

    comfy_nodes.NODE_CLASS_MAPPINGS["_NKDTestSweep"] = FakeSweep
    comfy_nodes.NODE_CLASS_MAPPINGS["_NKDTestModel"] = FakeModelSource
    nkd_video.VALUE_GENERATORS.add("_NKDTestSweep")
    try:
        prompt = {
            "204": {"class_type": "_NKDTestSweep",
                    "inputs": {"start": 0.4, "stop": 1.0, "num": 4}},
            "9": {"class_type": "LoraLoaderModelOnly",
                  "inputs": {"strength_model": ["204", 1], "model": ["7", 0]}},
            "7": {"class_type": "_NKDTestModel", "inputs": {}},
        }
        marks = J.dumps([["9", "strength_model"]])
        assert label_lines(marks, prompt, 0) == \
            ["LoraLoaderModelOnly · strength_model: 0.4"]
        assert label_lines(marks, prompt, 2) == \
            ["LoraLoaderModelOnly · strength_model: 0.8"]
        assert label_lines(marks, prompt, 9) == \
            ["LoraLoaderModelOnly · strength_model: (linked → _NKDTestSweep)"]
        # Tracking the model input itself: source has non-primitive outputs → linked.
        assert label_lines(J.dumps([["9", "model"]]), prompt, 0) == \
            ["LoraLoaderModelOnly · model: (linked → _NKDTestModel)"]
    finally:
        nkd_video.VALUE_GENERATORS.discard("_NKDTestSweep")
        del comfy_nodes.NODE_CLASS_MAPPINGS["_NKDTestSweep"]
        del comfy_nodes.NODE_CLASS_MAPPINGS["_NKDTestModel"]
    print("  ok  test_swept_values_burn_per_pass_numbers_without_a_cable")


def test_a_label_never_runs_a_node_it_does_not_know():
    """Literals in, text out is also the shape of a file reader or a paid text model: those
    are named, not run. A plain value node still shows its value, which needs no running."""
    import json as J

    import nodes as comfy_nodes
    from nkd_video import label_lines

    class Reader:
        RETURN_TYPES = ("STRING",)
        FUNCTION = "go"

        def go(self, **kw):
            raise AssertionError("an unknown node was run to make a label")

    names = ["_NKDTestReader", "_NKDTestIntConstant", "_NKDTestValue"]
    for n in names:
        comfy_nodes.NODE_CLASS_MAPPINGS[n] = Reader
    try:
        def label(kind, **inputs):
            prompt = {"1": {"class_type": kind, "inputs": inputs},
                      "2": {"class_type": "KSampler", "inputs": {"steps": ["1", 0]}}}
            return label_lines(J.dumps([["2", "steps"]]), prompt)[0].split(": ", 1)[1]

        assert label("_NKDTestReader", path="notes.txt") == "(linked → _NKDTestReader)"
        assert label("_NKDTestReader", path="notes.txt", lines=3) == "(linked → _NKDTestReader)"
        assert label("_NKDTestIntConstant", number=20) == "20"
        assert label("_NKDTestValue", value=20) == "20"
        assert label("_NKDTestValue", value=20, control_after_generate="fixed") == "20"
        # Not registered here at all: its one literal stands in, as it always has.
        assert label("SomebodyElsesPrimitive", anything=7) == "7"
    finally:
        for n in names:
            del comfy_nodes.NODE_CLASS_MAPPINGS[n]
    print("  ok  test_a_label_never_runs_a_node_it_does_not_know")


def test_burn_labels_touches_only_the_bar_and_never_the_source():
    from nkd_video import burn_labels

    frames = ramp(4)
    burned = burn_labels(frames, ["KSampler · steps: 30"])
    assert burned.shape == frames.shape
    assert not torch.equal(burned, frames), "nothing was burned"
    assert torch.equal(burned[:, -8:], frames[:, -8:]), "the bar leaked past its region"
    assert torch.equal(frames, ramp(4)), "the source frames were written in place"
    # The bar is TRANSLUCENT, so the source still shows through: two frames that differ
    # under the bar must still differ after the burn (a solid bar would hide a wrong take).
    assert not torch.equal(burned[0, :4], burned[3, :4])
    # An absurd list never eats more than half the picture.
    tall = burn_labels(frames, [f"line {i}" for i in range(50)])
    h = frames.shape[1]
    assert torch.equal(tall[:, h // 2 + 1:], frames[:, h // 2 + 1:])
    print("  ok  test_burn_labels_touches_only_the_bar_and_never_the_source")


def test_execute_writes_a_labeled_review_copy_alongside():
    """Tracked widgets produce `<stem>_labeled.mp4` NEXT TO the clean render — always
    h264/mp4 whatever the main format — and the clean render itself is untouched."""
    import json as J

    import folder_paths
    import nkd_video

    class FakeHidden:
        unique_id = "9"
        extra_pnginfo = None
        prompt = {"5": {"class_type": "KSampler", "inputs": {"steps": 30}}}

    node = nkd_video.NKDVideoViewer
    with tempfile.TemporaryDirectory() as out:
        orig = folder_paths.get_output_directory
        folder_paths.get_output_directory = lambda: out
        node.hidden = FakeHidden()
        try:
            def go(**kw):
                params = dict(
                    images=ramp(4), fps=24.0,
                    format={"format": "webm / vp9", "crf": 40.0},
                    filename_prefix="lab/take", save_output=True, pingpong=False,
                    versioning="off", version=1, numbering="none",
                    labels=J.dumps([["5", "steps"]]))
                params.update(kw)
                r = node.execute(**params)
                return r.ui.as_dict()["nkd_video"][0], whole(r.ui.as_dict())

            clean, meta = go()
            assert clean["filename"] == "take.webm", clean
            item = meta["labeled"]
            assert item and item["filename"] == "take_labeled.mp4", item
            labeled = os.path.join(out, "lab", item["filename"])
            assert os.path.isfile(labeled)
            assert probe(labeled)["frames"] == 4
            # The clean render has no bar: it differs from the labeled copy.
            assert os.path.getsize(os.path.join(out, "lab", clean["filename"])) \
                != os.path.getsize(labeled)

            # No tracked widgets -> no labeled copy, and nothing in the payload.
            _, bare = go(labels="", filename_prefix="lab/bare")
            assert bare["labeled"] is None
            assert not os.path.exists(os.path.join(out, "lab", "bare_labeled.mp4"))

            # labeled_copy off: marks stay in the graph but no file is written.
            _, off = go(labeled_copy=False, filename_prefix="lab/off")
            assert off["labeled"] is None
            assert not os.path.exists(os.path.join(out, "lab", "off_labeled.mp4"))

            # save_output OFF with marks on: the clean render is a discardable temp
            # preview, but the labeled copy is the point of a test run — it must land in
            # output/ anyway, and say so in the payload.
            with tempfile.TemporaryDirectory() as tmp:
                orig_tmp = folder_paths.get_temp_directory
                folder_paths.get_temp_directory = lambda: tmp
                try:
                    clean_t, meta_t = go(save_output=False, filename_prefix="lab/tst")
                finally:
                    folder_paths.get_temp_directory = orig_tmp
                assert clean_t["type"] == "temp"
                assert os.path.isfile(os.path.join(tmp, "lab", clean_t["filename"]))
                item_t = meta_t["labeled"]
                assert item_t and item_t["type"] == "output", item_t
                assert os.path.isfile(os.path.join(out, "lab", item_t["filename"]))
        finally:
            node.hidden = None
            folder_paths.get_output_directory = orig
            nkd_video._ENCODED.clear()
    print("  ok  test_execute_writes_a_labeled_review_copy_alongside")


def test_project_versioning_shares_one_version_per_run():
    """A render and its mask, two savers, one run -> NKD_v001 and NKD_v001_mask, whatever
    order they run in. Next run -> v002 for both. And the provenance travels inside the
    file - including when the render is a COPY of the previous run's bytes, which would
    otherwise claim to be the old version."""
    import json as J

    import folder_paths
    import nkd_projects
    import nkd_video

    class FakeHidden:
        extra_pnginfo = {"workflow": {"nodes": [], "extra": {"ds": 1}}}
        prompt = {}

        def __init__(self, uid):
            self.unique_id = uid

    def embedded(path):
        with av.open(path) as c:
            return J.loads(c.metadata["workflow"])["extra"]

    node = nkd_video.NKDVideoViewer
    with tempfile.TemporaryDirectory() as out:
        orig = folder_paths.get_output_directory
        orig_cfg, orig_prompt = nkd_projects.config_path, nkd_projects._current_prompt
        folder_paths.get_output_directory = lambda: out
        nkd_projects.config_path = lambda: os.path.join(out, "cfg.json")
        nkd_projects._cache = None
        try:
            frames, matte = ramp(4), ramp(4, channels=3) * 0.5

            def go(pid, uid, images, product):
                nkd_projects._current_prompt = lambda: pid
                node.hidden = FakeHidden(uid)
                r = node.execute(
                    images=images, fps=24.0,
                    format={"format": "mp4 / h264", "crf": 30.0, "preset": "veryfast"},
                    filename_prefix="shot", filename="NKD", save_output=True,
                    pingpong=False, versioning=nkd_video.PROJECT_VERSIONING, version=1,
                    numbering="none", product=product)
                return r.ui.as_dict()["nkd_video"][0]

            # The mask saver runs FIRST on purpose: with per-folder scans that order is
            # what used to split the version.
            nkd_video._LOCAL_COUNTS.clear()
            m1 = go("p1", "72", matte, "mask")
            r1 = go("p1", "71", frames, "")
            assert m1["filename"] == "NKD_v001_mask.mp4", m1
            assert r1["filename"] == "NKD_v001.mp4", r1

            nkd_video._LOCAL_COUNTS.clear()
            r2 = go("p2", "71", frames, "")      # same frames -> a copy, not an encode
            m2 = go("p2", "72", matte, "mask")
            assert (r2["filename"], m2["filename"]) == ("NKD_v002.mp4", "NKD_v002_mask.mp4")

            prov = embedded(os.path.join(out, "shot", r2["filename"]))["nkd_render"]
            assert prov["version"] == 2 and prov["product"] == "", prov
            assert prov["mode"] == nkd_video.PROJECT_VERSIONING
            assert embedded(os.path.join(out, "shot", m2["filename"]))["nkd_render"][
                "product"] == "mask"
            assert embedded(os.path.join(out, "shot", r2["filename"]))["ds"] == 1, \
                "the rest of the workflow's extra must survive"
            assert probe(os.path.join(out, "shot", r2["filename"]))["frames"] == 4, \
                "the restamping remux lost frames"
        finally:
            node.hidden = None
            folder_paths.get_output_directory = orig
            nkd_projects.config_path, nkd_projects._current_prompt = orig_cfg, orig_prompt
            nkd_projects._cache = None
            nkd_video._ENCODED.clear()
    print("  ok  test_project_versioning_shares_one_version_per_run")



def test_view_export_composes_like_the_viewer():
    """Shift+click "save what you see": each compare mode, B fitted like object-fit:contain
    and followed by time, side by side at double width, and a real mp4 at the end."""
    import tempfile
    import numpy as np
    import nkd_video

    a = np.zeros((4, 40, 80, 3), np.uint8); a[..., 0] = 200          # red, 80x40
    b = np.zeros((1, 40, 40, 3), np.uint8); b[..., 2] = 100          # blue still, square
    cv = nkd_video.compose_view
    # B is 40x40 contained in 80x40: it covers x 20..59; outside it A shows (as on screen).
    w = cv(a, 24, b, 24, "wipe", wipe=0.5)
    assert w.shape == (4, 40, 80, 3)
    assert tuple(w[0, 20, 30]) == (0, 0, 100) and tuple(w[0, 20, 50]) == (200, 0, 0)
    assert tuple(w[0, 20, 5]) == (200, 0, 0), "letterbox around B shows A"
    s = cv(a, 24, b, 24, "sheet")
    assert s.shape == (4, 40, 160, 3) and tuple(s[0, 20, 120]) == (0, 0, 100)
    d = cv(a, 24, b, 24, "difference")
    assert tuple(d[0, 20, 40]) == (200, 0, 100)
    o = cv(a, 24, b, 24, "over", blend="normal", opacity=0.5)
    assert tuple(o[0, 20, 40]) == (100, 0, 50), tuple(o[0, 20, 40])
    c = np.zeros((2, 40, 80, 3), np.uint8); c[..., 1] = 150          # green, 2 frames
    g = cv(a, 24, b, 24, "sheet", extras=[(c, 12), None])
    assert g.shape == (4, 80, 160, 3), g.shape
    assert tuple(g[0, 60, 40]) == (0, 150, 0), "C bottom-left"
    assert tuple(g[0, 60, 120]) == (0, 0, 0), "no D: an empty cell"
    assert tuple(g[3, 60, 40]) == (0, 150, 0), "C followed by time, held on its last frame"
    tagged = cv(a, 24, b, 24, "off", tag_a="A · plate", counter_from=1001)
    assert not np.array_equal(tagged[0], a[0]) and not np.array_equal(tagged[0], tagged[1]),         "tags drawn, and the counter differs per frame"

    with tempfile.TemporaryDirectory() as tmp:
        src = os.path.join(tmp, "a.mp4")
        frames = torch.from_numpy(np.repeat(a, 3, axis=0)).float() / 255
        nkd_video.encode_video(frames, src, nkd_video.FORMATS["mp4 / h264"], 24.0, 18.0,
                               "veryfast", None, None, None)
        dst = os.path.join(tmp, "view.mp4")
        nkd_video.export_view(src, None, dst, "off", counter_from=1)
        got, fps = nkd_video.decode_rgb(dst)
        assert got.shape[0] == 12 and abs(fps - 24) < 0.01, (got.shape, fps)
    print("  ok  test_view_export_composes_like_the_viewer")

if __name__ == "__main__":
    for name, fn in sorted(list(globals().items())):
        if name.startswith("test_"):
            fn()
    print("\nNKD Video - all good.")
