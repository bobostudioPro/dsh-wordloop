#!/usr/bin/env python
"""双背景抠图：把「黑底截图」与「白底截图」解成一张带 alpha 的 PNG。

    python video/matte.py card-black.png card-white.png card.png

原理（每个像素、每个通道）：
    A = C·a               （黑底，C 是卡片真实颜色，a 是覆盖率）
    B = C·a + 255·(1-a)   （白底）
    ⇒ a = 1 - (B - A) / 255
    ⇒ C = A / a

为什么值得这么做：box-shadow 是半透明的，用色键（chroma key）抠会在边缘留下色边，
而双背景法能连**柔和投影的真实 alpha** 一起还原出来 —— 卡片叠在深色底上时，
投影才不会变成一圈灰边。

用 numpy 做整幅运算（1600×1472 也就几十毫秒），Pillow 只负责读写。
"""

import sys
import numpy as np
from PIL import Image


def matte(black_path: str, white_path: str, out_path: str) -> None:
    black = np.asarray(Image.open(black_path).convert("RGB"), dtype=np.float32)
    white = np.asarray(Image.open(white_path).convert("RGB"), dtype=np.float32)

    if black.shape != white.shape:
        raise SystemExit(f"两张底图尺寸不一致：{black.shape} vs {white.shape}")

    # 每个通道各自估一个 alpha，再取均值：单通道在有噪点或纯色区域会不稳
    alpha_ch = 1.0 - (white - black) / 255.0
    alpha = alpha_ch.mean(axis=2)
    alpha = np.clip(alpha, 0.0, 1.0)

    # 反预乘还原真实颜色；a 接近 0 的地方颜色无意义，直接置 0
    safe = np.maximum(alpha, 1e-4)[..., None]
    color = np.clip(black / safe, 0.0, 255.0)
    color[alpha < 0.004] = 0.0

    out = np.dstack([color, alpha * 255.0]).astype(np.uint8)
    img = Image.fromarray(out, mode="RGBA")
    img.save(out_path, "PNG", optimize=True)

    h, w = alpha.shape
    covered = float((alpha > 0.5).mean()) * 100.0
    soft = float(((alpha > 0.02) & (alpha < 0.98)).mean()) * 100.0
    print(f"  {w}×{h}  不透明区域 {covered:.1f}%  半透明（投影/边缘）{soft:.1f}%  "
          f"alpha 范围 {alpha.min():.2f}–{alpha.max():.2f}")


if __name__ == "__main__":
    if len(sys.argv) != 4:
        raise SystemExit(__doc__)
    matte(sys.argv[1], sys.argv[2], sys.argv[3])
