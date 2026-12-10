"""Build the project page's media from the FAINT research codebase and its releases.

Every image, video and number the page loads under ``static/`` is written here, so the
page can be regenerated rather than hand-edited. Run from the root of this branch:

    py scripts/build_assets.py --faint-root <research tree> --paper-dir <paper build>  # all
    py scripts/build_assets.py --paper-dir <paper build> --only figures paper
    py scripts/build_assets.py --faint-root <research tree> --only videos --sequences B-0170

``--faint-root`` (or the FAINT_ROOT environment variable) is the tree that holds the
generator (``sirst/``), the figure tools (``tools/figures/``), the releases and samples.
``--paper-dir`` (or FAINT_PAPER_DIR) is the directory of the arXiv build: it holds
``arxiv-preview.pdf`` and the figure PDFs under ``arxiv/figures/v3/``. A relative
``--paper-dir`` is taken inside ``--faint-root``. Nothing machine-specific is written into
the outputs.

Parts
-----
figures   the four main-paper figures, from the arXiv PDFs (needs ``pdftocairo``)
paper     the arXiv build of the paper
videos    FAINT-HD-Sky sample sequences: an H.264 clip, a poster frame, the per-frame
          ground truth as compact JSON, and exact target chips cut from the released PNGs
explorer  FAINT-512 B-0117 frame 0 re-rendered over a contrast x size x noise grid
masks     the released B-0117 target under the four binary mask conventions, plus the
          corpus-level pairwise IoU from ``calibration/e6-convention.json``

Needs numpy, Pillow and imageio-ffmpeg; the explorer and masks parts also import the
research code (``sirst``, ``tools.figures``) and therefore its dependencies.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile

import numpy as np
from PIL import Image

PAGE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STATIC = os.path.join(PAGE, "static")

HD_SKY = os.path.join("samples", "synth-irst-v0.5-tracker-hd")
FAINT_512 = os.path.join("releases", "synth-irst-v0.3-mixed-512")

FIGURES = {                        # output name: (arXiv figure, width in px)
    "teaser": ("teaser_b", 2000),
    "pipeline": ("pipeline", 2000),
    "glance": ("glance", 2000),
    "convention": ("convention", 1100),
}

# One sequence per camera mode, both background sources (samples/README.md).
SEQUENCES = ("B-0170", "B-0135", "B-0297", "B-0226")
VIDEO_CRF = 24                     # with -tune grain: median 0.85 of dim-target contrast kept
CHIP = 16                          # source pixels per chip side

# Explorer: the Fig. 1b scene, with denser levels than the figure.
EXPLORER_SEQUENCE = "B-0117"
EXPLORER_LEVELS = {
    "scr": (1.2, 2.0, 3.0, 4.5, 6.0, 8.0, 11.0),
    "r_src": (0.0, 0.75, 1.5, 2.25, 3.0, 3.75, 4.5),
    "temporal": (0.006, 0.012, 0.024, 0.048),
}
EXPLORER_BASE = {"scr": 3.0, "r_src": 1.5, "temporal": 0.012}
EXPLORER_HALF = 24                 # 48 x 48 px crops, as in Fig. 1b

CONVENTIONS = ("half_peak", "e2", "energy90", "sigma3")
STATE_CODE = {"visible": 0, "occluded": 1, "saturated": 2, "below_threshold": 3,
              "off_frame": 4}
SOURCE_NAME = {"irst640": "IRST640", "irst640-val": "IRST640", "irst640-test": "IRST640",
               "irdst-real": "IRDST-real", "irdst-real-test": "IRDST-real"}


def out(*parts):
    path = os.path.join(STATIC, *parts)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    return path


def write_json(path, data):
    with open(path, "w", encoding="utf-8", newline="\n") as handle:
        json.dump(data, handle, separators=(",", ":"))
    print("  %s  %.0f kB" % (os.path.relpath(path, PAGE), os.path.getsize(path) / 1e3))


def save_png(path, array):
    Image.fromarray(np.asarray(array, np.uint8)).save(path, optimize=True)
    print("  %s  %.0f kB" % (os.path.relpath(path, PAGE), os.path.getsize(path) / 1e3))


def read_jsonl(path):
    with open(path, encoding="utf-8") as handle:
        return [json.loads(line) for line in handle if line.strip()]


def grey(path):
    image = np.asarray(Image.open(path))
    return image[..., 0] if image.ndim == 3 else image


# --------------------------------------------------------------------------- figures

def figures(paper_dir):
    source = os.path.join(paper_dir, "arxiv", "figures", "v3")
    with tempfile.TemporaryDirectory() as tmp:
        for name, (pdf, width) in FIGURES.items():
            stem = os.path.join(tmp, name)
            subprocess.run(["pdftocairo", "-png", "-singlefile", "-scale-to-x", str(width),
                            "-scale-to-y", "-1", os.path.join(source, pdf + ".pdf"), stem],
                           check=True)
            image = Image.open(stem + ".png").convert("RGB")
            path = out("figures", name + ".webp")
            image.save(path, "WEBP", quality=90, method=6)
            print("  %s  %dx%d  %.0f kB" % (os.path.relpath(path, PAGE), image.width,
                                            image.height, os.path.getsize(path) / 1e3))
            if name == "teaser":
                # Link previews: JPEG, since not every site renders WebP cards.
                card = image.resize((1200, round(1200 * image.height / image.width)),
                                    Image.LANCZOS)
                card.save(out("figures", "social.jpg"), "JPEG", quality=88, optimize=True)


def paper(paper_dir):
    path = out("paper", "FAINT.pdf")
    shutil.copyfile(os.path.join(paper_dir, "arxiv-preview.pdf"), path)
    print("  %s  %.1f MB" % (os.path.relpath(path, PAGE), os.path.getsize(path) / 1e6))


# --------------------------------------------------------------------------- videos

def target_box(t):
    box = t.get("bbox_e2") or t.get("bbox_half_peak")
    return [int(v) for v in box] if box else None


def chip(image, x, y):
    """CHIP x CHIP crop around (x, y), min-max stretched; None when the centre is off frame."""
    h, w = image.shape
    cx, cy = int(round(x)), int(round(y))
    if not (0 <= cx < w and 0 <= cy < h):
        return None
    half = CHIP // 2
    padded = np.pad(image, half, mode="edge")
    crop = padded[cy:cy + CHIP, cx:cx + CHIP].astype(np.float32)
    lo, hi = float(crop.min()), float(crop.max())
    if hi - lo < 1:
        return np.zeros((CHIP, CHIP), np.uint8)
    return np.round((crop - lo) * (255.0 / (hi - lo))).astype(np.uint8)


def video(root, seq_id, fps=30):
    import imageio_ffmpeg

    seq_dir = os.path.join(root, HD_SKY, "sequences", seq_id)
    records = read_jsonl(os.path.join(seq_dir, "annotations.jsonl"))
    with open(os.path.join(seq_dir, "sequence.json"), encoding="utf-8") as handle:
        meta = json.load(handle)
    config = meta["config"]
    tracks = sorted({t["track_id"] for r in records for t in r["targets"]})
    slot = {tid: k for k, tid in enumerate(tracks)}
    first = grey(os.path.join(seq_dir, "images", "%06d.png" % records[0]["frame"]))
    height, width = first.shape

    # The clip: released frames, unmodified, encoded once.
    clip = out("videos", seq_id + ".mp4")
    subprocess.run([imageio_ffmpeg.get_ffmpeg_exe(), "-v", "error", "-y",
                    "-framerate", str(fps), "-i", os.path.join(seq_dir, "images", "%06d.png"),
                    "-frames:v", str(len(records)), "-c:v", "libx264", "-preset", "slow",
                    "-tune", "grain", "-crf", str(VIDEO_CRF), "-pix_fmt", "yuv420p",
                    "-movflags", "+faststart", clip], check=True)
    print("  %s  %.1f MB" % (os.path.relpath(clip, PAGE), os.path.getsize(clip) / 1e6))
    poster = out("videos", seq_id + "-poster.webp")
    Image.fromarray(first).convert("RGB").save(poster, "WEBP", quality=85)

    # Ground truth per frame, and chips cut from the released PNGs (not the video).
    chips = np.zeros((len(records) * CHIP, len(tracks) * CHIP), np.uint8)
    frames = []
    for f, record in enumerate(records):
        image = grey(os.path.join(seq_dir, "images", "%06d.png" % record["frame"]))
        rows = []
        for t in sorted(record["targets"], key=lambda t: t["track_id"]):
            k = slot[t["track_id"]]
            pixels = chip(image, t["x"], t["y"])
            if pixels is not None:
                chips[f * CHIP:(f + 1) * CHIP, k * CHIP:(k + 1) * CHIP] = pixels
            scr = t.get("scr_realised")
            rows.append([t["track_id"], round(t["x"], 2), round(t["y"], 2), target_box(t),
                         STATE_CODE.get(t.get("state"), 0), int(bool(t.get("detectable"))),
                         None if scr is None else round(scr, 2), int(pixels is not None)])
        frames.append(rows)
    save_png(out("videos", seq_id + "-chips.png"), chips)

    prov = records[0]["provenance"]
    targets = config.get("targets", [])
    write_json(out("videos", seq_id + ".json"), {
        "id": seq_id, "fps": fps, "width": width, "height": height, "chip": CHIP,
        "n_frames": len(records),
        "background": SOURCE_NAME.get(prov.get("source"), prov.get("source")),
        "plate_scale": round(prov.get("plate_scale") or 1.0, 2),
        "camera": config.get("mode"), "pan": round(config.get("pan", 0.0), 2),
        "jitter_rms": round(config.get("jitter_rms", 0.0), 2),
        "noise_dn": round(255.0 * config.get("temporal", 0.0), 1),
        "tracks": [{"id": tid,
                    "kind": targets[k].get("src_kind") if k < len(targets) else None,
                    "path": targets[k].get("trajectory") if k < len(targets) else None,
                    "scr": round(targets[k]["scr"], 2) if k < len(targets) else None}
                   for k, tid in enumerate(tracks)],
        # [track_id, x, y, [bx, by, bw, bh] | null, state, detectable, realised SCR, chip]
        "frames": frames,
    })


def videos(root, sequences):
    for seq_id in sequences:
        video(root, seq_id)


# --------------------------------------------------------------------------- explorer

def research(root):
    if root not in sys.path:
        sys.path.insert(0, root)


def explorer(root):
    research(root)
    from tools.figures.faintgen import Renderer

    renderer = Renderer(os.path.join(root, FAINT_512))
    _, _, base = renderer.frame(EXPLORER_SEQUENCE, **EXPLORER_BASE)
    tx, ty = base["targets"][0]["x"], base["targets"][0]["y"]
    cx, cy, h = int(round(tx)), int(round(ty)), EXPLORER_HALF
    window = (slice(cy - h, cy + h), slice(cx - h, cx + h))

    levels = EXPLORER_LEVELS
    crops, masks, cells = [], [], []
    for n in levels["temporal"]:
        for r in levels["r_src"]:
            for s in levels["scr"]:
                image, layers, record = renderer.frame(EXPLORER_SEQUENCE, scr=s, r_src=r,
                                                       temporal=n)
                t = record["targets"][0]
                crops.append(image[window].astype(float))
                masks.append(np.asarray(layers["masks"]["half_peak"])[window] > 0)
                cells.append([round(t["scr_realised"], 2), int(t["area_half_peak"]),
                              int(bool(t["saturated"]))])

    # One display stretch for every tile, so equal greys mean equal DN everywhere.
    low, high = np.percentile(np.stack(crops), [1.0, 99.8])
    side, ns, nr = 2 * h, len(levels["scr"]), len(levels["r_src"])
    tiles = np.zeros((len(levels["temporal"]) * nr * side, ns * side), np.uint8)
    # Masks as white with alpha = mask, so the page can outline them by compositing
    # (no canvas pixel reads, which a file:// preview forbids).
    alpha = np.zeros_like(tiles)
    for i, (pixels, mask) in enumerate(zip(crops, masks)):
        row, col = divmod(i, ns)
        y0, x0 = row * side, col * side
        tiles[y0:y0 + side, x0:x0 + side] = np.round(
            np.clip((pixels - low) / (high - low), 0, 1) * 255)
        alpha[y0:y0 + side, x0:x0 + side] = mask * 255
    save_png(out("explorer", "tiles.png"), tiles)
    rgba = np.dstack([np.full_like(alpha, 255)] * 3 + [alpha])
    Image.fromarray(rgba, "RGBA").save(out("explorer", "masks.png"), optimize=True)

    image, _, _ = renderer.frame(EXPLORER_SEQUENCE, **EXPLORER_BASE)
    save_png(out("explorer", "context.png"), image)
    write_json(out("explorer", "explorer.json"), {
        "sequence": EXPLORER_SEQUENCE, "frame": 0, "size": int(image.shape[0]),
        "crop": [cx - h, cy - h, side], "levels": levels, "base": EXPLORER_BASE,
        "stretch": [round(float(low), 2), round(float(high), 2)],
        # cells[noise][r_src][scr] = [realised SCR, half-peak area px, saturated]
        "cells": [[cells[(a * nr + b) * ns:(a * nr + b + 1) * ns] for b in range(nr)]
                  for a in range(len(levels["temporal"]))],
    })


# --------------------------------------------------------------------------- masks

def masks(root, half=8):
    research(root)
    from tools.figures import v3

    release = os.path.join(root, FAINT_512)
    target = v3.records_of(release, EXPLORER_SEQUENCE)[0]["targets"][0]
    x, y = target["x"], target["y"]
    frame = v3.image_of(release, EXPLORER_SEQUENCE, 0)
    pixels, x0, y0 = v3.zcrop(frame, x, y, half, radius=6)
    side = 2 * half + 1
    save_png(out("masks", "crop.png"), np.round(np.clip(pixels, 0, 1) * 255))

    rules = {}
    for rule in CONVENTIONS:
        full = v3.component_at(v3.mask_of(release, EXPLORER_SEQUENCE, rule, 0), x, y)
        window = full[y0:y0 + side, x0:x0 + side]
        assert window.sum() == full.sum(), "mask %s extends beyond the crop" % rule
        rules[rule] = ["".join("1" if v else "0" for v in row) for row in window]

    with open(os.path.join(root, "calibration", "e6-convention.json"),
              encoding="utf-8") as handle:
        study = json.load(handle)["part_a"]
    write_json(out("masks", "conventions.json"), {
        "sequence": EXPLORER_SEQUENCE, "frame": 0, "size": side,
        "centre": [round(x - x0, 3), round(y - y0, 3)],
        "scr_realised": round(target["scr_realised"], 2),
        "masks": rules,
        "corpus": {
            "n_targets": study["n_frames"],
            "median_area": study["median_area"],
            "empty_rate": study["empty_rate"],
            "pairs": {k: {"median": round(v["median"], 3), "p10": round(v["p10"], 3),
                          "p90": round(v["p90"], 3), "below_05": round(v["below"]["0.5"], 4)}
                      for k, v in study["pairs"].items()},
        },
    })


# --------------------------------------------------------------------------- main

def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--faint-root", default=os.environ.get("FAINT_ROOT"),
                        help="the FAINT research tree (or set FAINT_ROOT)")
    parser.add_argument("--paper-dir", default=os.environ.get("FAINT_PAPER_DIR"),
                        help="the arXiv build of the paper (or set FAINT_PAPER_DIR); "
                             "needed for the figures and paper parts")
    parser.add_argument("--only", nargs="+",
                        choices=["figures", "paper", "videos", "explorer", "masks"])
    parser.add_argument("--sequences", nargs="+", default=list(SEQUENCES))
    args = parser.parse_args(argv)
    parts = args.only or ["figures", "paper", "videos", "explorer", "masks"]
    root = os.path.abspath(args.faint_root) if args.faint_root else None
    paper_dir = None
    if set(parts) & {"videos", "explorer", "masks"} and not root:
        parser.error("give --faint-root or set FAINT_ROOT")
    if set(parts) & {"figures", "paper"}:
        if not args.paper_dir:
            parser.error("give --paper-dir or set FAINT_PAPER_DIR")
        paper_dir = args.paper_dir
        if not os.path.isabs(paper_dir) and root:
            paper_dir = os.path.join(root, paper_dir)
        paper_dir = os.path.abspath(paper_dir)
    for part in parts:
        print(part)
        if part == "videos":
            videos(root, args.sequences)
        elif part in ("figures", "paper"):
            globals()[part](paper_dir)
        else:
            globals()[part](root)


if __name__ == "__main__":
    main()
