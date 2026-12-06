# 😺NKD Popup Preview

<img src="img/NKDPopupPreviewNode.png" alt="😺NKD Popup Preview" align="left" width="30%">

A floating viewer for an image, on top of your browser: pan and zoom, compare against a reference, step through a batch and file the result in your project without leaving it.

```mermaid
flowchart LR
    IMG(["image"]):::input --> PP["**NKD Popup Preview**"]:::nkd
    REF(["reference"]):::input -. optional .-> PP
    MSK(["mask"]):::input -. optional .-> PP
    PP --> O(["image"]):::output

    classDef nkd fill:#3b3b6b,stroke:#8ab4ff,stroke-width:2px,color:#fff
    classDef input fill:#3a3a3a,stroke:#888,color:#fff
    classDef output fill:#1f4a1f,stroke:#7fd97f,color:#fff
```

The node passes `image` through untouched, so it can sit inline in a chain (say between *VAE Decode* and a *Save Image*) instead of dangling off a branch.

## Opening it

- Double-click the node, press **Q**, or use the button in the node.
- **Full screen**: the button next to Tags puts the whole viewer on the screen, tools included. A Picture-in-Picture window cannot go full screen; use it from the floating panel or its own window.
- Turn on `open_on_run` to have it open by itself when the node produces an image. It is off by default.
- Turn on `auto_save` to file every image in the project folder as soon as the run finishes. It is off by default.
- It opens as a Picture-in-Picture window where the browser supports it, and as a floating panel otherwise. Drag it to any monitor, or pop it out into its own window. Its size and position are remembered.
- With several Popup Preview nodes, **Q** and **Shift+Q** follow the one you have selected or ran last. Star a node to pin it.

## Comparing

- `reference` and `mask` are optional. Wire them to compare against them or to see the mask as a tinted overlay.
- With nothing wired, **Hold** compares against your previous render.
- **Space** shows the reference while held. A quick click on the button pins it until you click again.
- **V** switches between flash, wipe (drag the divider), difference, over (the reference laid on top with a blend mode and an opacity) and side by side.
- In wipe mode **Space** sweeps the divider across: over to the reference on press, back to the render on release.
- **Align** (**A**) lays the reference over the render when an edit model has shifted or zoomed the picture by a few pixels, so a wipe has no seam and Restore leaves no step. It measures once, in about a second, and the tooltip shows the shift and zoom it found. **A** again turns it off; on a new render it measures again.
- **M** shows the mask overlay while held.

## Painting a fix and running it again

Fix a result without leaving the viewer, and feed it straight back into the workflow.

- **Paint** (or **P**) turns on the brush. It is the same brush as 😺NKD Paint in Basic Tools.
- **Restore** is the default: it paints the previous render (or the reference) back in, where the new one got worse. Keep the hands from the last pass and the face from this one.
- **Mask** paints what you want regenerated, for a quick touch-up without leaving the viewer. It is also what you get on the first run, before there is anything to restore. **X** switches between them.
- The tools sit in a strip above the picture, so nothing covers what you paint. **Size** and **Hard** change by dragging the number, with **Shift** for fine steps.
- **B** / **E** brush and eraser, **[** **]** size, **Alt** + right drag size and hardness, **Ctrl+Z** undoes a stroke. The middle button still pans.
- **To Load** (**L**) sends the picture, with Restore applied, to the Load Image node and puts the mask on its `MASK` output, ready for an inpaint. Core's mask editor can keep editing it there.
- **Load & Run** (**Shift+L**) does the same and runs this preview's branch, so the loop is one gesture: paint, run, look, paint again.
- Every send is a new file (`input/nkd_loop/loop_<node>_v001.png`, `_v002`…), so earlier passes stay in the Load Image's list.
- With more than one Load Image in the graph, right-click the one to feed and choose **Set as NKD image target**.

Restore and Align are inspired by the Erase and Align modes of Image Compare A/B in [ComfyUI-AusBoss](https://github.com/ausboss/ComfyUI-AusBoss).

## Batches

- The thumbnail strip and the counter appear when a run produces more than one image.
- **←** and **→** step through them, Copy acts on the one you are looking at, and Save files them all, one after another.

## While it runs

- The sampler's intermediate frames show up live, with the step count in a **LIVE** badge.
- A run you cancel is marked **CANCELLED**, so a blurry frame is not mistaken for a result.
- Your zoom and pan survive new frames and new renders.

## Saving

- **Save** files the image in the active project's folder and switches to **Saved** with the path. `filename_prefix` and `filename` on the node override the project's folder and name.
- **Copy** puts the image on the clipboard.
- The **⋯** menu has Share copy, Download and To Load.

The buttons live in a solid bar under the picture, in three groups: compare (Paint, Hold, Flash, Align, Mask), view (Fit Image, 1:1, Fit Window) and output (Run, Copy, Save, ⋯). The bar never covers the image.

## Shortcuts

Shortcuts only act while the pointer is over the viewer.

- Drag, wheel or pinch: pan and zoom.
- Double-click: 1:1 or fit.
- **0** or **F**: fit to window. **1**: 100%.
- Hover: position, RGB in 0–1, luminance and the mask value, for the side under the pointer (A or B).
- **Ctrl+click**: pin that pixel. **Ctrl+Shift+drag**: pin the average of a box. **Ctrl+right-click**: drop the pin.
- **Shift** with the arrow keys: pan.
- **S**: save. **C**: copy.
- **V**: compare mode. **A**: align the reference.
- **P**: paint. **L**: to Load Image. **Shift+L**: to Load Image and run.
- **Shift+Q**: run this node.
- **Esc**: close.

<br clear="left">

---

[← All 😺NKD Preview Tools nodes](../README.md)
