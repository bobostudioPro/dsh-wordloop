#!/usr/bin/env python3
# english-learning — 生成扩展工具栏图标（Chrome manifest 需要 PNG）
#
#   python tools/build-icons.py
#
# 设计：品牌渐变圆角方块 + 白色「翻开的书」线性图形。
# 刻意手绘而不是引外部素材：离线可复现、无授权问题、风格与界面一致。

from PIL import Image, ImageDraw
import os

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "extension", "icons")
os.makedirs(OUT, exist_ok=True)

# 品牌渐变：#5d74e0 → #4256c8（对角线方向）
def lerp(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))

C0 = (0x5D, 0x74, 0xE0)
C1 = (0x42, 0x56, 0xC8)

def draw_icon(size):
    # 高分辨率绘制后缩小，边缘更平滑
    ss = size * 4
    img = Image.new("RGBA", (ss, ss), (0, 0, 0, 0))

    # 渐变底（对角线）
    grad = Image.new("RGBA", (ss, ss))
    px = grad.load()
    for y in range(ss):
        for x in range(0, ss, 8):  # 分块填充提速
            t = (x + y) / (2 * ss)
            c = lerp(C0, C1, t)
            for xx in range(x, min(x + 8, ss)):
                px[xx, y] = (*c, 255)

    # 圆角遮罩
    mask = Image.new("L", (ss, ss), 0)
    mdraw = ImageDraw.Draw(mask)
    radius = int(ss * 0.22)
    mdraw.rounded_rectangle([0, 0, ss - 1, ss - 1], radius=radius, fill=255)
    img.paste(grad, (0, 0), mask)

    d = ImageDraw.Draw(img)
    w = max(2, int(ss * 0.055))  # 线宽
    col = (255, 255, 255, 255)

    # 翻开的书：左右两页（两段圆弧 + 书脊线）
    cx = ss / 2
    top = ss * 0.30
    bottom = ss * 0.72
    inner_top = ss * 0.36  # 书页内凹的起点
    edge = ss * 0.20
    # 左页
    d.line([(cx, inner_top), (edge + ss * 0.04, top)], fill=col, width=w)
    d.line([(edge + ss * 0.04, top), (edge + ss * 0.04, bottom - ss * 0.06)], fill=col, width=w)
    d.line([(edge + ss * 0.04, bottom - ss * 0.06), (cx, bottom)], fill=col, width=w)
    # 右页
    d.line([(cx, inner_top), (ss - edge - ss * 0.04, top)], fill=col, width=w)
    d.line([(ss - edge - ss * 0.04, top), (ss - edge - ss * 0.04, bottom - ss * 0.06)], fill=col, width=w)
    d.line([(ss - edge - ss * 0.04, bottom - ss * 0.06), (cx, bottom)], fill=col, width=w)
    # 书脊
    d.line([(cx, inner_top), (cx, bottom)], fill=col, width=w)

    img = img.resize((size, size), Image.LANCZOS)
    return img

for size in (16, 32, 48, 128):
    icon = draw_icon(size)
    path = os.path.join(OUT, f"icon{size}.png")
    icon.save(path, "PNG")
    print(f"  {path}  {size}x{size}")

print("完成")
