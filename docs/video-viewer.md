# 😺NKD Video Viewer / Saver

<img src="img/NKDVideoViewer.png" alt="😺NKD Video Viewer / Saver" align="left" width="30%">

- **A player, not a thumbnail**: drag the scrub bar frame by frame, step with the arrows, shuttle with J/K/L, loop it, and go full screen with the controls still there. There is a filmstrip along the scrub bar so you can find a shot by looking at it.
- **Trim before saving**: drag the yellow brackets at either end of the scrub bar, or press `I` and `O` on the playhead, and only that stretch is written to disk, sound included. The player keeps showing the whole clip with the rest dimmed, so you can always widen it again, and the `video` output stays whole. Double-click a bracket to send it back to its end.
- **Same look as the Popup Preview**: the bar groups its buttons the same way (play, compare, view, save), and in full screen (**F**) every button shows its name and its key. The **?** in the top-left corner lists every shortcut, next to the size and the pixel under the pointer.
- **Float it**: send the whole viewer to its own window and drag it to a second monitor, then keep working on the graph.
- **Six formats**: mp4/h264, webm/vp9, mov/ProRes (proxy through 4444), GIF, animated WebP and a PNG image sequence. Only the settings of the format you picked are shown.
- **Transparent clips play transparent**: RGBA frames show over a checkerboard, whatever format you save. ProRes 4444 and webm/vp9 keep the alpha in the file; mp4 can't, so the player gets a small transparent webm of its own in ComfyUI's temp folder. Only the render you asked for lands in output.
- **Name and version your output**: tokens for the node's own title, the file the media came from (`%source%`), resolution, fps and the date, plus automatic `v001`, `v002` versioning that picks the next free number. Naming templates are in the node's right-click menu.
- **Changing the version does not re-render**: the same render is reused, so it is instant. And if nothing changed upstream, no new version is written at all.
- **VFX numbering**: frames count from 1001 (change it for every viewer in Settings → NKD → Video Viewer). Type a frame in the box by the step buttons and press Enter to jump there. The green line under the filmstrip is what the browser has loaded, and **#** puts a big frame counter over the picture.
- **Read the pixels**: hover for position, RGB in 0–1 and luminance of the side under the pointer. **Ctrl+click** pins a pixel, **Ctrl+Shift+drag** pins the average of a box, **Ctrl+right-click** drops it. **Shift+click** the download button to save the whole clip as you see it, as an mp4: the compare mode with its settings (side by side comes out double width), plus the tags and the frame counter if they are on. Every frame is rebuilt on the server, none is dropped. The **i** button names each side of a compare.
- **Before and after**: wipe between the render and a reference, look at the difference, lay it over with a blend mode and an opacity, put the two side by side, or wire **compare (C)** and **compare (D)** for a 2×2 mosaic of four takes, or hold B to see the reference whole. One button makes what is on screen the reference for the next run.

<br clear="left">

---

[← All 😺NKD Preview Tools nodes](../README.md)
