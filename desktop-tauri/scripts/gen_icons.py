"""Zero-dependency analytical SDF icon generator for Orlo (Plan C: Ceramic Minimalist Geometric)."""

from __future__ import annotations

import math
import struct
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ICONS_DIR = ROOT / "desktop-tauri" / "src-tauri" / "icons"


def _clamp(v: float, lo: float = 0.0, hi: float = 1.0) -> float:
    return lo if v < lo else (hi if v > hi else v)


def _smoothstep(edge0: float, edge1: float, x: float) -> float:
    t = _clamp((x - edge0) / (edge1 - edge0))
    return t * t * (3.0 - 2.0 * t)


def _sd_rounded_box(px: float, py: float, bx: float, by: float, r: float) -> float:
    qx = abs(px) - bx + r
    qy = abs(py) - by + r
    return math.hypot(max(qx, 0.0), max(qy, 0.0)) + min(max(qx, qy), 0.0) - r


def _sd_oriented_box(px: float, py: float, ax: float, ay: float, bx: float, by: float, half_th: float) -> float:
    """Signed distance to a flat-ended thick segment (oriented rectangle) from A to B."""
    dx, dy = bx - ax, by - ay
    length = math.hypot(dx, dy)
    if length <= 1e-12:
        return math.hypot(px - ax, py - ay) - half_th
    ux, uy = dx / length, dy / length
    mx, my = (ax + bx) * 0.5, (ay + by) * 0.5
    rx, ry = px - mx, py - my
    # Local coordinates along segment (lx) and perpendicular (ly)
    lx = abs(rx * ux + ry * uy) - length * 0.5
    ly = abs(-rx * uy + ry * ux) - half_th
    return math.hypot(max(lx, 0.0), max(ly, 0.0)) + min(max(lx, ly), 0.0)


def _sd_arc_flat(
    px: float,
    py: float,
    cx: float,
    cy: float,
    radius: float,
    half_th: float,
    start_deg: float,
    end_deg: float,
) -> float:
    """Signed distance to a circular arc with crisp flat radial ends (clockwise from start_deg to end_deg)."""
    rx, ry = px - cx, py - cy
    ang = math.atan2(ry, rx)  # [-pi, pi]
    a0 = math.radians(start_deg)
    a1 = math.radians(end_deg)

    # Normalize angles relative to a0 in [0, 2*pi)
    span = (a1 - a0) % (2.0 * math.pi)
    rel = (ang - a0) % (2.0 * math.pi)
    dist_r = math.hypot(rx, ry)

    if rel <= span:
        return abs(dist_r - radius) - half_th

    # Outside angular span: distance to nearest flat radial end-cap segment
    x0a, y0a = cx + (radius - half_th) * math.cos(a0), cy + (radius - half_th) * math.sin(a0)
    x0b, y0b = cx + (radius + half_th) * math.cos(a0), cy + (radius + half_th) * math.sin(a0)
    x1a, y1a = cx + (radius - half_th) * math.cos(a1), cy + (radius - half_th) * math.sin(a1)
    x1b, y1b = cx + (radius + half_th) * math.cos(a1), cy + (radius + half_th) * math.sin(a1)

    def _pt_seg(x: float, y: float, sax: float, say: float, sbx: float, sby: float) -> float:
        vx, vy = sbx - sax, sby - say
        den = vx * vx + vy * vy
        h = _clamp(((x - sax) * vx + (y - say) * vy) / den) if den > 1e-12 else 0.0
        return math.hypot(x - (sax + vx * h), y - (say + vy * h))

    return min(_pt_seg(px, py, x0a, y0a, x0b, y0b), _pt_seg(px, py, x1a, y1a, x1b, y1b))


def _blend(dst: tuple[float, float, float, float], src: tuple[float, float, float, float]) -> tuple[float, float, float, float]:
    sr, sg, sb, sa = src
    dr, dg, db, da = dst
    out_a = sa + da * (1.0 - sa)
    if out_a <= 1e-6:
        return (0.0, 0.0, 0.0, 0.0)
    r = (sr * sa + dr * da * (1.0 - sa)) / out_a
    g = (sg * sa + dg * da * (1.0 - sa)) / out_a
    b = (sb * sa + db * da * (1.0 - sa)) / out_a
    return (r, g, b, out_a)


def render_rgba(size: int) -> bytes:
    """Render anti-aliased Plan C Ceramic Minimalist Geometric icon in [-1, 1] space."""
    aa = 1.5 / size

    # Geometric parameters (identical to 64x64 SVG in AppSidebar & splash)
    half_th = 0.088
    # Chevron '>' arms with exact mitered tip at (-0.09, 0.0)
    c_top = (-0.46, -0.37)
    c_mid = (-0.09, 0.00)
    c_bot = (-0.46, 0.37)
    # Extend arms slightly inward across tip for a crisp miter join
    ext = half_th * 0.7071
    # Arc centered at (0.08, 0.0), radius 0.38, joining upper chevron arm at -153.43 deg, ending cleanly at +128 deg
    arc_cx, arc_cy, arc_r = 0.08, 0.00, 0.38
    node_x, node_y, node_r = arc_cx + arc_r, 0.00, 0.145

    rows = bytearray()
    for iy in range(size):
        rows.append(0)  # PNG filter type 0
        ny = ((iy + 0.5) / size) * 2.0 - 1.0
        t_grad = _clamp((ny + 0.92) / 1.84)
        # Warm alabaster ceramic matte gradient (#FAF8F4 -> #EFECE5)
        bg_r = 250.0 + (239.0 - 250.0) * t_grad
        bg_g = 248.0 + (236.0 - 248.0) * t_grad
        bg_b = 244.0 + (229.0 - 244.0) * t_grad

        for ix in range(size):
            nx = ((ix + 0.5) / size) * 2.0 - 1.0
            d_box = _sd_rounded_box(nx, ny, 0.91, 0.91, 0.44)
            alpha_box = 1.0 - _smoothstep(-aa, aa, d_box)
            if alpha_box <= 1e-4:
                rows.extend((0, 0, 0, 0))
                continue

            col = (bg_r, bg_g, bg_b, alpha_box)

            # Subtle top ceramic highlight rim
            if ny < 0.0:
                d_hi = abs(d_box + 0.028) - 0.015
                a_hi = (1.0 - _smoothstep(-aa, aa, d_hi)) * 0.55 * _clamp(-ny * 1.4) * alpha_box
                if a_hi > 1e-4:
                    col = _blend(col, (255.0, 255.0, 255.0, a_hi))

            # Crisp delicate outer hairline border (visible on both light and dark taskbars)
            d_rim = abs(d_box + 0.018) - 0.014
            a_rim = (1.0 - _smoothstep(-aa, aa, d_rim)) * 0.15 * alpha_box
            if a_rim > 1e-4:
                col = _blend(col, (15.0, 23.0, 42.0, a_rim))

            # Pure matte obsidian-black emblem (#111317)
            d_arm1 = _sd_oriented_box(nx, ny, c_top[0], c_top[1], c_mid[0] + ext, c_mid[1] + ext, half_th)
            d_arm2 = _sd_oriented_box(nx, ny, c_bot[0], c_bot[1], c_mid[0] + ext, c_mid[1] - ext, half_th)
            # Clip chevron tip cleanly at x <= c_mid[0] + half_th * 1.414
            d_chev = min(d_arm1, d_arm2)
            d_arc = _sd_arc_flat(nx, ny, arc_cx, arc_cy, arc_r, half_th, -153.43, 128.0)
            d_node = math.hypot(nx - node_x, ny - node_y) - node_r

            d_glyph = min(d_chev, d_arc, d_node)
            a_glyph = (1.0 - _smoothstep(-aa, aa, d_glyph)) * alpha_box
            if a_glyph > 1e-4:
                col = _blend(col, (17.0, 19.0, 23.0, a_glyph))

            rows.append(int(_clamp(col[0] / 255.0) * 255))
            rows.append(int(_clamp(col[1] / 255.0) * 255))
            rows.append(int(_clamp(col[2] / 255.0) * 255))
            rows.append(int(_clamp(col[3]) * 255))
    return bytes(rows)


def encode_png(size: int) -> bytes:
    raw = render_rgba(size)

    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    idat = zlib.compress(raw, level=9)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")


def main() -> None:
    targets = {
        ICONS_DIR / "32x32.png": 32,
        ICONS_DIR / "64x64.png": 64,
        ICONS_DIR / "128x128.png": 128,
        ICONS_DIR / "128x128@2x.png": 256,
        ICONS_DIR / "icon.png": 512,
        ICONS_DIR / "StoreLogo.png": 50,
        ICONS_DIR / "Square30x30Logo.png": 30,
        ICONS_DIR / "Square44x44Logo.png": 44,
        ICONS_DIR / "Square71x71Logo.png": 71,
        ICONS_DIR / "Square89x89Logo.png": 89,
        ICONS_DIR / "Square107x107Logo.png": 107,
        ICONS_DIR / "Square142x142Logo.png": 142,
        ICONS_DIR / "Square150x150Logo.png": 150,
        ICONS_DIR / "Square284x284Logo.png": 284,
        ICONS_DIR / "Square310x310Logo.png": 310,
        ROOT / "desktop-tauri" / "app-icon.png": 512,
    }
    cache: dict[int, bytes] = {}
    for path, sz in targets.items():
        if sz not in cache:
            cache[sz] = encode_png(sz)
        path.write_bytes(cache[sz])

    # Multi-resolution Windows ICO (16, 24, 32, 48, 64, 128, 256)
    ico_sizes = [16, 24, 32, 48, 64, 128, 256]
    ico_imgs = [cache.setdefault(sz, encode_png(sz)) for sz in ico_sizes]
    out = bytearray(struct.pack("<HHH", 0, 1, len(ico_sizes)))
    offset = 6 + 16 * len(ico_sizes)
    for sz, data in zip(ico_sizes, ico_imgs):
        w = 0 if sz >= 256 else sz
        out.extend(struct.pack("<BBBBHHII", w, w, 0, 0, 1, 32, len(data), offset))
        offset += len(data)
    for data in ico_imgs:
        out.extend(data)
    (ICONS_DIR / "icon.ico").write_bytes(bytes(out))
    print(f"Generated {len(targets)} Plan-C PNGs + multi-res icon.ico cleanly!")


if __name__ == "__main__":
    main()
