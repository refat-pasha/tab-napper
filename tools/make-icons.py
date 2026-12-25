"""Generates Tab Napper's PNG icons (indigo tile + crescent moon).

Pure standard library: no Pillow needed. Every pixel is supersampled so the
moon stays smooth at 16px instead of turning into a jagged blob.

Usage:  python tools/make-icons.py
"""

import struct
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "icons"
SIZES = (16, 32, 48, 128)

# Indigo gradient, top-left -> bottom-right.
COLOR_A = (79, 70, 229)
COLOR_B = (55, 48, 163)
WHITE = (255, 255, 255)


def png_chunk(tag: bytes, data: bytes) -> bytes:
    return (
        struct.pack(">I", len(data))
        + tag
        + data
        + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
    )


def write_png(path: Path, size: int, pixels: bytearray) -> None:
    stride = size * 4
    raw = bytearray()
    for y in range(size):
        raw.append(0)  # filter type: none
        raw += pixels[y * stride : (y + 1) * stride]

    png = b"\x89PNG\r\n\x1a\n"
    png += png_chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
    png += png_chunk(b"IDAT", zlib.compress(bytes(raw), 9))
    png += png_chunk(b"IEND", b"")
    path.write_bytes(png)


def inside_rounded_square(x: float, y: float, size: float, radius: float) -> bool:
    cx = min(max(x, radius), size - radius)
    cy = min(max(y, radius), size - radius)
    dx = x - cx
    dy = y - cy
    return dx * dx + dy * dy <= radius * radius


def inside_circle(x: float, y: float, cx: float, cy: float, r: float) -> bool:
    dx = x - cx
    dy = y - cy
    return dx * dx + dy * dy <= r * r


def render(size: int) -> bytearray:
    samples = 8 if size <= 32 else 4
    total = samples * samples

    radius = 0.235 * size
    moon = (0.435 * size, 0.545 * size, 0.280 * size)
    cut = (0.605 * size, 0.395 * size, 0.250 * size)

    stars = []
    if size >= 32:
        stars = [
            (0.735 * size, 0.235 * size, 0.040 * size),
            (0.815 * size, 0.445 * size, 0.026 * size),
        ]

    pixels = bytearray(size * size * 4)

    for y in range(size):
        for x in range(size):
            acc_r = acc_g = acc_b = 0.0
            covered = 0
            for sy in range(samples):
                for sx in range(samples):
                    px = x + (sx + 0.5) / samples
                    py = y + (sy + 0.5) / samples
                    if not inside_rounded_square(px, py, size, radius):
                        continue

                    t = (px + py) / (2.0 * size)
                    r = COLOR_A[0] + (COLOR_B[0] - COLOR_A[0]) * t
                    g = COLOR_A[1] + (COLOR_B[1] - COLOR_A[1]) * t
                    b = COLOR_A[2] + (COLOR_B[2] - COLOR_A[2]) * t

                    is_moon = inside_circle(px, py, moon[0], moon[1], moon[2]) and not inside_circle(
                        px, py, cut[0], cut[1], cut[2]
                    )
                    is_star = any(
                        inside_circle(px, py, sx0, sy0, sr) for sx0, sy0, sr in stars
                    )
                    if is_moon or is_star:
                        r, g, b = WHITE

                    acc_r += r
                    acc_g += g
                    acc_b += b
                    covered += 1

            index = (y * size + x) * 4
            if covered:
                pixels[index] = round(acc_r / covered)
                pixels[index + 1] = round(acc_g / covered)
                pixels[index + 2] = round(acc_b / covered)
                pixels[index + 3] = round(255 * covered / total)

    return pixels


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    for size in SIZES:
        path = OUT_DIR / f"icon{size}.png"
        write_png(path, size, render(size))
        print(f"wrote {path.relative_to(ROOT)} ({path.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
