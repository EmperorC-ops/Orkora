"""Renders the Orkora onboarding video from real app frames + Cillian narration.

Per scene: narration clip (already generated, downloaded once) -> duration ->
still frame with a slow push-in + caption band -> scene clip. Then concat.

  python render.py            all scenes
  python render.py 23 24      only scenes whose id starts with these; the rest
                              reuse their existing clips, so the output is
                              always the WHOLE video.
"""
import json
import subprocess
import sys
import urllib.request
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).parent
FRAMES = ROOT / "frames"
WORK = ROOT / "work"
AUDIO = ROOT / "audio"
WORK.mkdir(exist_ok=True)
AUDIO.mkdir(exist_ok=True)

AUDIO_BASE = "https://d8j0ntlcm91z4.cloudfront.net/user_3EtfRGOKwEFzJo5P4MPWQPeXKr5/"
W, H = 1920, 1080
FPS = 30
LEAD_SECONDS = 0.7
TAIL_SECONDS = 1.9          # let each screen breathe after the line ends
ZOOM_TOTAL = 0.04

INK = (15, 18, 34)          # Orkora background
SURFACE = (26, 31, 58)
VIOLET = (108, 92, 231)
VIOLET_DEEP = (76, 29, 149)
WHITE = (255, 255, 255)
MUTED = (160, 164, 192)

FONT = "C:/Windows/Fonts/segoeui.ttf"
FONT_SEMI = "C:/Windows/Fonts/seguisb.ttf"
FONT_BOLD = "C:/Windows/Fonts/segoeuib.ttf"
MARK = Path("C:/dev/orkora/apps/web/public/icons/icon-512.png")


def run(cmd):
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)


def duration_of(path):
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)],
        capture_output=True, text=True, check=True,
    )
    return float(out.stdout.strip())


def backdrop():
    """Deep navy with a soft violet glow, the same mood as the product."""
    img = Image.new("RGB", (W, H), INK)
    glow = Image.new("RGB", (W, H), INK)
    d = ImageDraw.Draw(glow)
    d.ellipse([W * 0.18, -H * 0.55, W * 0.82, H * 0.55], fill=(58, 44, 140))
    d.ellipse([W * 0.62, H * 0.55, W * 1.25, H * 1.5], fill=(38, 30, 96))
    glow = glow.filter(ImageFilter.GaussianBlur(220))
    return Image.blend(img, glow, 0.85)


def title_card(scene, out):
    img = backdrop()
    d = ImageDraw.Draw(img)
    title_font = ImageFont.truetype(FONT_BOLD, 132)
    sub_font = ImageFont.truetype(FONT, 44)
    title = scene["card"]["title"]
    sub = scene["card"]["subtitle"]
    mark = Image.open(MARK).convert("RGBA").resize((150, 150), Image.LANCZOS)
    mask = Image.new("L", mark.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, 150, 150], radius=36, fill=255)
    tw = d.textlength(title, font=title_font)
    total = 150 + 40 + tw
    x = (W - total) / 2
    y = H * 0.36
    img.paste(mark, (int(x), int(y + 14)), mask)
    d.text((x + 190, y - 8), title, font=title_font, fill=WHITE)
    d.rounded_rectangle([W / 2 - 70, y + 205, W / 2 + 70, y + 211], radius=3, fill=VIOLET)
    sw = d.textlength(sub, font=sub_font)
    d.text(((W - sw) / 2, y + 250), sub, font=sub_font, fill=MUTED)
    img.save(out)


def phone_frame(src, out):
    """A narrow capture inside a soft phone body, on the brand backdrop."""
    shot = Image.open(src).convert("RGB")
    target_h = int(H * 0.83)
    scale = target_h / shot.height
    shot = shot.resize((int(shot.width * scale), target_h), Image.LANCZOS)
    canvas = backdrop()
    x = (W - shot.width) // 2
    y = int(H * 0.035)
    shadow = Image.new("RGBA", (shot.width + 160, shot.height + 160), (0, 0, 0, 0))
    ImageDraw.Draw(shadow).rounded_rectangle([80, 96, shot.width + 80, shot.height + 96], radius=52, fill=(0, 0, 0, 150))
    shadow = shadow.filter(ImageFilter.GaussianBlur(34))
    canvas.paste(shadow, (x - 80, y - 80), shadow)
    body = Image.new("RGB", (shot.width + 28, shot.height + 28), (40, 44, 72))
    bmask = Image.new("L", body.size, 0)
    ImageDraw.Draw(bmask).rounded_rectangle([0, 0, body.width, body.height], radius=58, fill=255)
    canvas.paste(body, (x - 14, y - 14), bmask)
    mask = Image.new("L", shot.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, shot.width, shot.height], radius=44, fill=255)
    canvas.paste(shot, (x, y), mask)
    canvas.save(out)


def fit_frame(src, out):
    Image.open(src).convert("RGB").resize((W, H), Image.LANCZOS).save(out)


def caption_png(text, out, top=False):
    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    if not text:
        img.save(out)
        return
    d = ImageDraw.Draw(img)
    font = ImageFont.truetype(FONT_SEMI, 42)
    tw = d.textlength(text, font=font)
    pad_x, pad_y = 46, 22
    bw, bh = tw + pad_x * 2 + 14, 42 + pad_y * 2 + 6
    bx, by = (W - bw) / 2, (70 if top else H - bh - 58)
    shadow = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    ImageDraw.Draw(shadow).rounded_rectangle([bx, by + 10, bx + bw, by + bh + 10], radius=22, fill=(0, 0, 0, 150))
    img.alpha_composite(shadow.filter(ImageFilter.GaussianBlur(18)))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([bx, by, bx + bw, by + bh], radius=22, fill=(18, 20, 42, 238), outline=(108, 92, 231, 255), width=2)
    d.rounded_rectangle([bx + 18, by + 20, bx + 24, by + bh - 20], radius=3, fill=VIOLET + (255,))
    d.text((bx + pad_x + 8, by + pad_y - 6), text, font=font, fill=WHITE + (255,))
    img.save(out)


def fetch_audio(sid, amap):
    dest = AUDIO / f"{sid}.mp3"
    if not dest.exists():
        urllib.request.urlretrieve(AUDIO_BASE + amap[sid] + ".mp3", dest)
    return dest


def render_scene(scene, frame_png, audio_mp3, out_mp4):
    dur = LEAD_SECONDS + duration_of(audio_mp3) + TAIL_SECONDS
    total_frames = int(dur * FPS)
    cap = WORK / f"{scene['id']}-caption.png"
    caption_png(scene.get("caption", ""), cap, top=scene.get("captionTop", False))
    zoom_expr = f"1+{ZOOM_TOTAL}*on/{total_frames}"
    vf = (
        f"[0:v]scale={W * 2}:{H * 2},"
        f"zoompan=z='{zoom_expr}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s={W}x{H}:fps={FPS},"
        f"format=rgba[base];[base][1:v]overlay=0:0:format=auto,format=yuv420p,"
        f"fade=t=in:st=0:d=0.45,fade=t=out:st={dur - 0.45:.2f}:d=0.45[v]"
    )
    af = (
        f"aresample=48000,loudnorm=I=-16:TP=-1.5:LRA=11,"
        f"adelay={int(LEAD_SECONDS * 1000)}|{int(LEAD_SECONDS * 1000)},apad=pad_dur={TAIL_SECONDS}"
    )
    run([
        "ffmpeg", "-y",
        "-loop", "1", "-framerate", str(FPS), "-i", str(frame_png),
        "-i", str(cap),
        "-i", str(audio_mp3),
        "-filter_complex", vf, "-map", "[v]", "-map", "2:a",
        "-af", af, "-ac", "2",
        "-t", f"{dur:.2f}",
        "-c:v", "libx264", "-preset", "medium", "-crf", "19", "-r", str(FPS),
        "-c:a", "aac", "-b:a", "160k", "-ar", "48000",
        str(out_mp4),
    ])
    return dur


def main():
    scenes = json.loads((ROOT / "scenes.json").read_text(encoding="utf-8"))
    amap = json.loads((ROOT / "audio-map.json").read_text(encoding="utf-8"))
    only = sys.argv[1:]
    clips, total = [], 0.0
    for scene in scenes:
        sid = scene["id"]
        clip = WORK / f"{sid}.mp4"
        if only and not any(sid.startswith(p) for p in only):
            if not clip.exists():
                raise SystemExit(f"cannot do a partial render: {clip.name} has never been rendered")
            clips.append(clip)
            total += duration_of(clip)
            continue
        audio = fetch_audio(sid, amap)
        frame = WORK / f"{sid}-frame.png"
        if scene.get("card"):
            title_card(scene, frame)
        elif scene.get("phoneFrame"):
            phone_frame(FRAMES / f"{sid}.png", frame)
        else:
            fit_frame(FRAMES / f"{sid}.png", frame)
        d = render_scene(scene, frame, audio, clip)
        total += d
        clips.append(clip)
        print(f"{sid}: {d:.1f}s", flush=True)

    concat = WORK / "concat.txt"
    concat.write_text("".join(f"file '{c.as_posix()}'\n" for c in clips), encoding="utf-8")
    final = ROOT / "orkora-onboarding.mp4"
    run(["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", str(concat), "-c", "copy", "-movflags", "+faststart", str(final)])
    print(f"\nTotal {total / 60:.2f} min ({total:.0f}s) -> {final}  actual {duration_of(final):.0f}s")


if __name__ == "__main__":
    main()
