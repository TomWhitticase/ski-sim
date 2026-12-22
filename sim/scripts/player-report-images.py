"""Turn player-report captures into report images (issue #23).

    uv run --with pillow python sim/scripts/player-report-images.py <raw dir> <img dir>

<raw dir> holds one folder per variant (base, proto, ...) as written by
e2e/player-report.spec.ts. Stills become <variant>__<shot>.jpg (1600 px wide, q85).
Filmstrip frames (strip-<name>-NN.png) become one <variant>__strip-<name>.jpg: frames in rows
of at most six, 1600 px wide, each labelled with its time. The frame spacing (fixed 1/60 s
steps) is read from STEPS below and must match the spec.
"""

import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

# Steps of 1/60 s between frames, per filmstrip (keep in step with player-report.spec.ts).
STEPS = {
    "carve-front": 9,
    "carve-game": 9,
    "carve-behind": 9,
    "hockey": 7,
    "skate": 5,
    "pole": 8,
    "climb": 7,
    "jump": 8,
    "landing": 3,
    "crash": 12,
    "straight": 6,
}
WIDTH = 1600
PER_ROW = 6


def font(size: int) -> ImageFont.ImageFont:
    for name in (
        "/System/Library/Fonts/SFNSMono.ttf",
        "/System/Library/Fonts/Menlo.ttc",
    ):
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            continue
    return ImageFont.load_default()


def still(src: Path, dst: Path) -> None:
    im = Image.open(src).convert("RGB")
    if im.width != WIDTH:
        im = im.resize((WIDTH, round(im.height * WIDTH / im.width)), Image.LANCZOS)
    im.save(dst, quality=85)


def strip(frames: list[Path], dst: Path, step: int) -> None:
    ims = [Image.open(f).convert("RGB") for f in frames]
    per_row = min(PER_ROW, len(ims))
    rows = -(-len(ims) // per_row)
    gap = 4
    w = (WIDTH - gap * (per_row - 1)) // per_row
    h = round(ims[0].height * w / ims[0].width)
    sheet = Image.new("RGB", (WIDTH, rows * h + gap * (rows - 1)), (14, 17, 22))
    draw = ImageDraw.Draw(sheet)
    label = font(18)
    for i, im in enumerate(ims):
        x = (i % per_row) * (w + gap)
        y = (i // per_row) * (h + gap)
        sheet.paste(im.resize((w, h), Image.LANCZOS), (x, y))
        t = f"{i * step / 60:.2f} s"
        draw.rectangle((x + 6, y + 6, x + 12 + 11 * len(t), y + 32), fill=(0, 0, 0))
        draw.text((x + 10, y + 8), t, fill=(255, 255, 255), font=label)
    sheet.save(dst, quality=85)


def main() -> None:
    raw, out = Path(sys.argv[1]), Path(sys.argv[2])
    out.mkdir(parents=True, exist_ok=True)
    for variant in sorted(p for p in raw.iterdir() if p.is_dir()):
        strips: dict[str, list[Path]] = {}
        for png in sorted(variant.glob("*.png")):
            if png.name.startswith("strip-"):
                name = png.stem[len("strip-") :].rsplit("-", 1)[0]
                strips.setdefault(name, []).append(png)
            else:
                still(png, out / f"{variant.name}__{png.stem}.jpg")
        for name, frames in strips.items():
            strip(frames, out / f"{variant.name}__strip-{name}.jpg", STEPS.get(name, 6))
        print(variant.name, len(strips), "strips")


if __name__ == "__main__":
    main()
