"""Renders the Orkora walk-through videos from captured frames + one narration take.

  python render-walkthrough.py scenes-long.json     3-minute 16:9 cut
  python render-walkthrough.py scenes-short.json    under-a-minute 9:16 cut
  add --placeholders to render missing frames as labelled grey cards (dry run)

Each scenes file names one narration take (audio/long.mp3 or audio/short.mp3)
and, per scene, the [start, end] seconds of that take, the frame to show and
the caption. The take is cut at those points, so the voice keeps its natural
rhythm. The long cut adds a short pause after each scene so screens can
breathe; the short cut runs the voice straight through.
"""
import json
import os
import subprocess
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).parent
WORK = ROOT / "work"
FPS = 30

INK = (15, 18, 34)
VIOLET = (108, 92, 231)
WHITE = (255, 255, 255)
MUTED = (160, 164, 192)


def font_path(kind):
    win = {"regular": "C:/Windows/Fonts/segoeui.ttf", "semi": "C:/Windows/Fonts/seguisb.ttf", "bold": "C:/Windows/Fonts/segoeuib.ttf"}
    lin = {"regular": "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
           "semi": "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
           "bold": "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf"}
    return win[kind] if os.path.exists(win[kind]) else lin[kind]


def F(kind, size):
    return ImageFont.truetype(font_path(kind), size)


MARK = ROOT.parent.parent / "apps/web/public/icons/icon-512.png"


def run(cmd):
    r = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
    if r.returncode != 0:
        raise SystemExit("ffmpeg failed:\n" + r.stderr[-2000:])


def duration_of(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)],
                         capture_output=True, text=True, check=True)
    return float(out.stdout.strip())


def backdrop(W, H, from_img=None):
    """Brand navy with a violet glow; or a dark, blurred version of a frame."""
    if from_img is not None:
        img = from_img.convert("RGB")
        scale = max(W / img.width, H / img.height)
        img = img.resize((int(img.width * scale) + 1, int(img.height * scale) + 1), Image.LANCZOS)
        x, y = (img.width - W) // 2, (img.height - H) // 2
        img = img.crop((x, y, x + W, y + H)).filter(ImageFilter.GaussianBlur(28))
        return Image.blend(img, Image.new("RGB", (W, H), INK), 0.72)
    img = Image.new("RGB", (W, H), INK)
    glow = Image.new("RGB", (W, H), INK)
    d = ImageDraw.Draw(glow)
    d.ellipse([W * 0.1, -H * 0.5, W * 0.9, H * 0.5], fill=(58, 44, 140))
    d.ellipse([W * 0.55, H * 0.55, W * 1.3, H * 1.5], fill=(38, 30, 96))
    return Image.blend(img, glow.filter(ImageFilter.GaussianBlur(int(min(W, H) * 0.2))), 0.85)


def placeholder(label, size=(1600, 900)):
    img = Image.new("RGB", size, (70, 74, 96))
    d = ImageDraw.Draw(img)
    d.text((size[0] // 2, size[1] // 2), "MISSING FRAME\n" + label, font=F("bold", 48), fill=WHITE, anchor="mm", align="center")
    return img


def load_frame(rel, allow_placeholder, phone=False):
    p = (ROOT / rel).resolve()
    if p.exists():
        return Image.open(p).convert("RGB")
    if allow_placeholder:
        return placeholder(Path(rel).name, (860, 1440) if phone else (1600, 900))
    raise SystemExit(f"missing frame: {p}  (run the capture step, or add --placeholders for a dry run)")


def wrap(d, text, font, max_w):
    words, lines, cur = text.split(), [], ""
    for w in words:
        t = (cur + " " + w).strip()
        if d.textlength(t, font=font) <= max_w:
            cur = t
        else:
            lines.append(cur)
            cur = w
    if cur:
        lines.append(cur)
    return lines


def card(scene, W, H, allow_placeholder):
    c = scene["card"]
    bg = None
    if c.get("bg"):
        p = (ROOT / c["bg"]).resolve()
        bg = Image.open(p) if p.exists() else None
    img = backdrop(W, H, bg)
    d = ImageDraw.Draw(img)
    vertical = H > W
    tsize = int(W * (0.085 if vertical else 0.052))
    tfont = F("bold", tsize)
    lines = wrap(d, c["title"], tfont, W * 0.84)
    y = H * (0.40 if vertical else 0.36) - len(lines) * tsize * 0.6
    for ln in lines:
        d.text((W / 2, y), ln, font=tfont, fill=WHITE, anchor="mm")
        y += tsize * 1.2
    if c.get("subtitle"):
        sfont = F("regular", int(tsize * 0.5))
        for ln in wrap(d, c["subtitle"], sfont, W * 0.84):
            d.text((W / 2, y + tsize * 0.2), ln, font=sfont, fill=MUTED, anchor="mm")
            y += tsize * 0.65
    return img


def end_card(scene, W, H):
    c = scene["card"]
    img = backdrop(W, H)
    d = ImageDraw.Draw(img)
    vertical = H > W
    m = int(W * (0.15 if vertical else 0.09))
    tfont = F("bold", int(m * 0.95))
    y = H * (0.36 if vertical else 0.34)
    if MARK.exists():
        mark = Image.open(MARK).convert("RGBA").resize((m, m), Image.LANCZOS)
        mask = Image.new("L", (m, m), 0)
        ImageDraw.Draw(mask).rounded_rectangle([0, 0, m, m], radius=int(m * 0.24), fill=255)
        tw = d.textlength(c["title"], font=tfont)
        x = (W - (m + m * 0.25 + tw)) / 2
        img.paste(mark, (int(x), int(y - m / 2)), mask)
        d.text((x + m * 1.25, y), c["title"], font=tfont, fill=WHITE, anchor="lm")
    else:
        d.text((W / 2, y), c["title"], font=tfont, fill=WHITE, anchor="mm")
    sfont = F("regular", int(m * 0.32))
    yy = y + m * 1.0
    for ln in wrap(d, c["subtitle"], sfont, W * 0.86):
        d.text((W / 2, yy), ln, font=sfont, fill=MUTED, anchor="mm")
        yy += m * 0.42
    d.rounded_rectangle([W / 2 - m * 0.4, yy + m * 0.1, W / 2 + m * 0.4, yy + m * 0.13], radius=3, fill=VIOLET)
    lfont = F("semi", int(m * 0.3))
    for ln in wrap(d, c["line"], lfont, W * 0.86):
        d.text((W / 2, yy + m * 0.55), ln, font=lfont, fill=WHITE, anchor="mm")
        yy += m * 0.42
    return img


def phone(shot, W, H):
    canvas = backdrop(W, H, shot)
    vertical = H > W
    target_h = int(H * (0.80 if vertical else 0.84))
    scale = target_h / shot.height
    if shot.width * scale > W * 0.9:
        scale = W * 0.9 / shot.width
    shot = shot.resize((int(shot.width * scale), int(shot.height * scale)), Image.LANCZOS)
    x = (W - shot.width) // 2
    y = int(H * (0.155 if vertical else 0.035))
    r = int(shot.width * 0.09)
    shadow = Image.new("RGBA", (shot.width + 160, shot.height + 160), (0, 0, 0, 0))
    ImageDraw.Draw(shadow).rounded_rectangle([80, 96, shot.width + 80, shot.height + 96], radius=r + 8, fill=(0, 0, 0, 150))
    shadow = shadow.filter(ImageFilter.GaussianBlur(34))
    canvas.paste(shadow, (x - 80, y - 80), shadow)
    body = Image.new("RGB", (shot.width + 28, shot.height + 28), (40, 44, 72))
    bmask = Image.new("L", body.size, 0)
    ImageDraw.Draw(bmask).rounded_rectangle([0, 0, body.width, body.height], radius=r + 14, fill=255)
    canvas.paste(body, (x - 14, y - 14), bmask)
    mask = Image.new("L", shot.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, shot.width, shot.height], radius=r, fill=255)
    canvas.paste(shot, (x, y), mask)
    return canvas


def desktop(shot, W, H):
    if H <= W:
        return shot.resize((W, H), Image.LANCZOS)
    # Vertical video: the screen sits in the middle, framed like a laptop display.
    canvas = backdrop(W, H, shot)
    w = int(W * 0.94)
    h = int(shot.height * w / shot.width)
    s = shot.resize((w, h), Image.LANCZOS)
    x, y = (W - w) // 2, int(H * 0.36)
    mask = Image.new("L", s.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, w, h], radius=22, fill=255)
    canvas.paste(s, (x, y), mask)
    return canvas


def caption_png(text, W, H, out):
    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    if text:
        d = ImageDraw.Draw(img)
        vertical = H > W
        size = int(W * (0.064 if vertical else 0.022))
        font = F("semi", size)
        lines = wrap(d, text, font, W * 0.82)
        tw = max(d.textlength(l, font=font) for l in lines)
        pad_x, pad_y = int(size * 1.1), int(size * 0.55)
        bh = len(lines) * size * 1.22 + pad_y * 2
        bw = tw + pad_x * 2
        bx = (W - bw) / 2
        by = H * 0.045 if vertical else H - bh - 58
        shadow = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        ImageDraw.Draw(shadow).rounded_rectangle([bx, by + 10, bx + bw, by + bh + 10], radius=22, fill=(0, 0, 0, 150))
        img.alpha_composite(shadow.filter(ImageFilter.GaussianBlur(18)))
        d = ImageDraw.Draw(img)
        d.rounded_rectangle([bx, by, bx + bw, by + bh], radius=22, fill=(18, 20, 42, 238), outline=VIOLET + (255,), width=2)
        y = by + pad_y + size * 0.55
        for ln in lines:
            d.text((W / 2, y), ln, font=font, fill=WHITE + (255,), anchor="mm")
            y += size * 1.22
    img.save(out)


def render_scene(scene, frame_png, audio, start, end, tail, W, H, out_mp4):
    dur = (end - start) + tail
    frames = max(1, int(dur * FPS))
    cap = Path(out_mp4).with_name(f"{scene['id']}-caption.png")
    caption_png(scene.get("caption", ""), W, H, cap)
    z = 0.035
    fade = min(0.35, dur / 6)
    vf = (
        f"[0:v]scale={W * 2}:{H * 2},"
        f"zoompan=z='1+{z}*on/{frames}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s={W}x{H}:fps={FPS},"
        f"format=rgba[base];[base][1:v]overlay=0:0:format=auto,format=yuv420p,"
        f"fade=t=in:st=0:d={fade:.2f},fade=t=out:st={dur - fade:.2f}:d={fade:.2f}[v]"
    )
    af = f"atrim=start={start:.3f}:end={end:.3f},asetpts=PTS-STARTPTS,aresample=48000,apad=pad_dur={tail:.2f}"
    run([
        "ffmpeg", "-y", "-loop", "1", "-framerate", str(FPS), "-i", str(frame_png),
        "-i", str(cap), "-i", str(audio),
        "-filter_complex", vf, "-map", "[v]", "-map", "2:a", "-af", af, "-ac", "2",
        "-t", f"{dur:.3f}", "-c:v", "libx264", "-preset", "medium", "-crf", "19", "-r", str(FPS),
        "-c:a", "aac", "-b:a", "160k", "-ar", "48000", str(out_mp4),
    ])
    return dur


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    allow_placeholder = "--placeholders" in sys.argv
    if not args:
        raise SystemExit("usage: python render-walkthrough.py scenes-long.json|scenes-short.json [--placeholders]")
    spec = json.loads((ROOT / args[0]).read_text(encoding="utf-8"))
    W, H = spec["size"]
    audio = ROOT / spec["audio"]
    vertical = H > W
    tail = 0.0 if vertical else 0.75
    out_dir = WORK / Path(args[0]).stem
    out_dir.mkdir(parents=True, exist_ok=True)
    WORK.mkdir(exist_ok=True)

    # One loudness pass on the whole take, so every scene matches.
    norm = out_dir / "narration.wav"
    run(["ffmpeg", "-y", "-i", str(audio), "-af", "loudnorm=I=-16:TP=-1.5:LRA=11", "-ar", "48000", str(norm)])

    clips, total = [], 0.0
    for scene in spec["scenes"]:
        sid = scene["id"]
        kind = scene["kind"]
        if kind == "card":
            img = card(scene, W, H, allow_placeholder)
        elif kind == "end":
            img = end_card(scene, W, H)
        elif kind == "phone":
            img = phone(load_frame(scene["frame"], allow_placeholder, phone=True), W, H)
        else:
            img = desktop(load_frame(scene["frame"], allow_placeholder), W, H)
        frame = out_dir / f"{sid}-frame.png"
        img.save(frame)
        start, end = scene["audio"]
        clip = out_dir / f"{sid}.mp4"
        d = render_scene(scene, frame, norm, start, end, 1.4 if kind == "end" else tail, W, H, clip)
        clips.append(clip)
        total += d
        print(f"{sid}: {d:5.1f}s  {scene.get('caption', '')}", flush=True)

    concat = out_dir / "concat.txt"
    concat.write_text("".join(f"file '{c.as_posix()}'\n" for c in clips), encoding="utf-8")
    final = ROOT / spec["output"]
    run(["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", str(concat), "-c", "copy", "-movflags", "+faststart", str(final)])
    print(f"\n{final.name}: {duration_of(final):.1f}s")


if __name__ == "__main__":
    main()
