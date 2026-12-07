#!/usr/bin/env python3
"""
Generate high-resolution, Retina-ready PWA icons for TOEIC Vocab PWA.
Outputs:
  - docs/icons/apple-touch-icon.png (180x180)
  - docs/icons/icon-192.png (192x192)
  - docs/icons/icon-512.png (512x512)
"""

from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

PROJECT_ROOT = Path(__file__).resolve().parent.parent
ICONS_DIR = PROJECT_ROOT / "docs" / "icons"

ICON_SPECS = [
    ("apple-touch-icon.png", 180),
    ("icon-192.png", 192),
    ("icon-512.png", 512),
]

FONT_CANDIDATES = [
    # Windows
    "C:/Windows/Fonts/segoeuib.ttf",
    "C:/Windows/Fonts/arialbd.ttf",
    "C:/Windows/Fonts/calibrib.ttf",
    # macOS
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
    "/System/Library/Fonts/Helvetica.ttc",
    # Linux
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
]


def load_bold_font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    for path in FONT_CANDIDATES:
        if Path(path).exists():
            try:
                return ImageFont.truetype(path, size=size)
            except OSError:
                continue
    return ImageFont.load_default()


def create_gradient_bg(size: int) -> Image.Image:
    """Create a deep navy blue vertical-diagonal gradient background."""
    img = Image.new("RGB", (size, size))
    top_left = (12, 27, 58)      # #0C1B3A deep navy
    bottom_right = (23, 55, 118) # #173776 rich royal navy

    pixels = img.load()
    denom = max(1, (size - 1) * 2)
    for y in range(size):
        for x in range(size):
            t = (x + y) / denom
            r = int(top_left[0] + (bottom_right[0] - top_left[0]) * t)
            g = int(top_left[1] + (bottom_right[1] - top_left[1]) * t)
            b = int(top_left[2] + (bottom_right[2] - top_left[2]) * t)
            pixels[x, y] = (r, g, b)
    return img


def render_icon(target_size: int) -> Image.Image:
    # Supersample at 4x for crisp typography and anti-aliased geometry
    scale = 4
    s = target_size * scale
    img = create_gradient_bg(s).convert("RGBA")
    draw = ImageDraw.Draw(img)

    # Subtle inner border frame
    pad = int(s * 0.085)
    radius = int(s * 0.14)
    draw.rounded_rectangle(
        [pad, pad, s - pad, s - pad],
        radius=radius,
        outline=(147, 197, 253, 55),
        width=max(2, int(s * 0.012)),
    )

    # Subtle top highlight glow band
    draw.rounded_rectangle(
        [int(s * 0.24), int(s * 0.22), int(s * 0.76), int(s * 0.245)],
        radius=int(s * 0.012),
        fill=(96, 165, 250, 210),
    )

    # Main "TOEIC" title
    title = "TOEIC"
    title_font = load_bold_font(int(s * 0.24))
    bbox = draw.textbbox((0, 0), title, font=title_font)
    tw = bbox[2] - bbox[0]
    th = bbox[3] - bbox[1]
    tx = (s - tw) / 2 - bbox[0]
    ty = s * 0.46 - th / 2 - bbox[1]
    draw.text((tx, ty), title, font=title_font, fill=(255, 255, 255, 255))

    # Subtitle "VOCAB"
    subtitle = "VOCAB"
    sub_font = load_bold_font(int(s * 0.095))
    sbbox = draw.textbbox((0, 0), subtitle, font=sub_font)
    sw = sbbox[2] - sbbox[0]
    sh = sbbox[3] - sbbox[1]
    sx = (s - sw) / 2 - sbbox[0]
    sy = s * 0.70 - sh / 2 - sbbox[1]
    draw.text((sx, sy), subtitle, font=sub_font, fill=(191, 219, 254, 235))

    # Downsample with Lanczos for crisp edges, opaque RGB for iOS compliance
    final_img = img.convert("RGB").resize((target_size, target_size), Image.Resampling.LANCZOS)
    return final_img


def main() -> None:
    ICONS_DIR.mkdir(parents=True, exist_ok=True)
    for filename, size in ICON_SPECS:
        out_path = ICONS_DIR / filename
        icon = render_icon(size)
        icon.save(out_path, format="PNG", optimize=True)
        print(f"[OK] Generated {out_path.relative_to(PROJECT_ROOT)} ({size}x{size})")


if __name__ == "__main__":
    main()
