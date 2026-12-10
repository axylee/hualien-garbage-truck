"""產生 PWA 圖示(純標準函式庫,不需要 Pillow)。用法: python tools/make_icons.py icons"""
import struct
import sys
import zlib
from pathlib import Path

BG = (20, 83, 45)
WHITE = (255, 255, 255)
AMBER = (245, 158, 11)


def rrect(x0, y0, x1, y1, r):
    def inside(x, y):
        if not (x0 <= x <= x1 and y0 <= y <= y1):
            return False
        cx = min(max(x, x0 + r), x1 - r)
        cy = min(max(y, y0 + r), y1 - r)
        return (x - cx) ** 2 + (y - cy) ** 2 <= r * r
    return inside


def circle(cx, cy, r):
    return lambda x, y: (x - cx) ** 2 + (y - cy) ** 2 <= r * r


# 由下往上疊;內容都在中央 60% 內,當 maskable 圖示被裁成圓形也不會切到
SHAPES = [
    (rrect(0.24, 0.35, 0.60, 0.62, 0.03), WHITE),   # 車斗
    (rrect(0.29, 0.43, 0.55, 0.51, 0.02), AMBER),   # 車斗色帶
    (rrect(0.62, 0.43, 0.78, 0.62, 0.03), WHITE),   # 車頭
    (rrect(0.66, 0.465, 0.745, 0.53, 0.012), BG),   # 車窗
    (circle(0.36, 0.635, 0.078), BG),
    (circle(0.67, 0.635, 0.078), BG),
    (circle(0.36, 0.635, 0.056), WHITE),            # 車輪
    (circle(0.67, 0.635, 0.056), WHITE),
    (circle(0.36, 0.635, 0.022), BG),
    (circle(0.67, 0.635, 0.022), BG),
]


def render(size, ss):
    rows = []
    n = ss * ss
    for py in range(size):
        row = bytearray([0])
        for px in range(size):
            r = g = b = 0
            for sy in range(ss):
                y = (py + (sy + 0.5) / ss) / size
                for sx in range(ss):
                    x = (px + (sx + 0.5) / ss) / size
                    col = BG
                    for inside, c in SHAPES:
                        if inside(x, y):
                            col = c
                    r += col[0]; g += col[1]; b += col[2]
            row += bytes((r // n, g // n, b // n))
        rows.append(bytes(row))
    return b''.join(rows)


def png(size, raw):
    def chunk(tag, data):
        body = tag + data
        return struct.pack('>I', len(data)) + body + struct.pack('>I', zlib.crc32(body) & 0xFFFFFFFF)
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, 2, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b''))


def main(out_dir):
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    for name, size, ss in (('icon-512.png', 512, 2), ('icon-192.png', 192, 3), ('apple-touch-icon.png', 180, 3)):
        (out / name).write_bytes(png(size, render(size, ss)))
        print('wrote', out / name)


if __name__ == '__main__':
    main(sys.argv[1] if len(sys.argv) > 1 else 'icons')
