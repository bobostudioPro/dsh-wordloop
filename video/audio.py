#!/usr/bin/env python
"""dsh-wordloop 宣传片 — 配乐与音效（全部由公式合成，不采样任何现成音频）

    python video/audio.py [--out video/out/audio.wav]

对应流程里的「配上声音」：所有声音都是从正弦/噪声 + 包络 + 滤波算出来的。
时间点读 video/timeline.json 的 cues —— 与画面共用同一份时间线，所以音画不会错位。

结构：
    · 铺底 pad   96 BPM，每 4 拍换和弦 Dm9 → Bbmaj7 → Fmaj7 → Cadd9
    · 低音 bass  每个和弦的根音，慢起音
    · 轻打击     kick / hat，很轻，只做呼吸感，不抢 UI 音效
    · 音效       按 cues 里的 kind 逐个合成（whoosh/pop/click/tick/ding/…）
    · 总线       tanh 软限幅 + 首尾淡入淡出
"""

import argparse
import json
import os
import sys
import wave

import numpy as np

# Windows 控制台默认是 GBK，打印 ✓ / ⚠ 这类字符会直接抛 UnicodeEncodeError
# （真踩过：文件都写好了，脚本却以非零码退出，把构建判成失败）。
sys.stdout.reconfigure(encoding="utf-8", errors="replace")

SR = 48000          # 采样率
HERE = os.path.dirname(os.path.abspath(__file__))


# ── 基础工具 ───────────────────────────────────────────────────────────────
def t_axis(dur):
    return np.arange(int(dur * SR)) / SR


def env_ad(n, attack, decay, curve=3.0):
    """attack/decay 包络（秒）"""
    a = max(1, int(attack * SR))
    d = max(1, int(decay * SR))
    e = np.zeros(n)
    a = min(a, n)
    e[:a] = np.linspace(0, 1, a) ** 0.6
    rest = n - a
    if rest > 0:
        dd = min(d, rest)
        e[a:a + dd] = np.exp(-curve * np.linspace(0, 1, dd))
    return e


def sine(freq, dur, phase=0.0):
    return np.sin(2 * np.pi * freq * t_axis(dur) + phase)


def noise(dur, rng):
    return rng.uniform(-1, 1, int(dur * SR))


def lowpass(x, cutoff):
    """一阶 IIR 低通（够用，且完全确定）"""
    a = np.exp(-2 * np.pi * cutoff / SR)
    y = np.empty_like(x)
    acc = 0.0
    for i in range(len(x)):
        acc = (1 - a) * x[i] + a * acc
        y[i] = acc
    return y


def highpass(x, cutoff):
    return x - lowpass(x, cutoff)


def place(track, sig, at, gain=1.0):
    """把一段声音叠加到总轨的 at 秒处（越界自动裁剪）"""
    start = int(at * SR)
    if start >= len(track):
        return
    end = min(len(track), start + len(sig))
    track[start:end] += sig[:end - start] * gain


# ── 音效合成 ───────────────────────────────────────────────────────────────
def sfx(kind, rng):
    if kind == "whoosh":
        d = 0.55
        n = noise(d, rng)
        x = lowpass(highpass(n, 220), 2600)
        sweep = np.linspace(0.25, 1.0, len(x)) ** 1.6
        return x * sweep * env_ad(len(x), 0.06, d, 2.2) * 0.5

    if kind == "sweep":
        d = 0.38
        x = lowpass(highpass(noise(d, rng), 900), 5200)
        return x * np.linspace(0.2, 1, len(x)) * env_ad(len(x), 0.03, d, 3.0) * 0.42

    if kind == "pop":
        d = 0.16
        f = np.linspace(680, 170, int(d * SR))
        x = np.sin(2 * np.pi * np.cumsum(f) / SR)
        click = highpass(noise(0.012, rng), 1800) * 0.5
        out = x * env_ad(len(x), 0.004, d, 5.0) * 0.7
        out[:len(click)] += click
        return out

    if kind == "tick":
        d = 0.045
        x = sine(2300, d) * 0.5 + lowpass(noise(d, rng), 6000) * 0.5
        return x * env_ad(len(x), 0.001, d, 9.0) * 0.30

    if kind == "type":
        d = 0.20
        out = np.zeros(int(d * SR))
        for i in range(5):
            c = lowpass(noise(0.012, rng), 4200) * env_ad(int(0.012 * SR), 0.001, 0.012, 8)
            place(out, c, i * 0.036, 0.5)
        return out * 0.35

    if kind == "click":
        d = 0.09
        body = sine(1180, d) * env_ad(int(d * SR), 0.002, d, 7.0)
        edge = highpass(noise(0.02, rng), 2500) * 0.4
        body[:len(edge)] += edge
        return body * 0.62

    if kind == "fly":
        d = 0.55
        f = np.linspace(300, 1500, int(d * SR))
        x = np.sin(2 * np.pi * np.cumsum(f) / SR) * 0.35 + lowpass(noise(d, rng), 3000) * 0.4
        return x * env_ad(len(x), 0.02, d, 2.4) * 0.45

    if kind == "ding":
        d = 0.85
        x = sine(1568, d) * 0.6 + sine(2349, d) * 0.3 + sine(3136, d) * 0.12
        return x * env_ad(len(x), 0.002, d, 3.4) * 0.42

    if kind == "chime":
        d = 1.1
        out = np.zeros(int(d * SR))
        for i, f in enumerate([1047, 1319, 1568]):
            place(out, sine(f, d) * env_ad(int(d * SR), 0.003, d, 3.0), i * 0.07, 0.34)
        return out

    if kind == "arp":
        d = 1.4
        out = np.zeros(int(d * SR))
        for i, f in enumerate([523, 659, 784, 1047, 1319]):
            note = (sine(f, 0.5) * 0.7 + sine(f * 2, 0.5) * 0.2) * env_ad(int(0.5 * SR), 0.004, 0.5, 4.0)
            place(out, note, i * 0.115, 0.30)
        return out

    if kind == "pad":
        d = 1.9
        out = np.zeros(int(d * SR))
        for f in [220, 261.6, 329.6, 392]:
            out += sine(f, d) * 0.25
        return out * env_ad(len(out), 0.5, d, 1.6) * 0.30

    if kind == "riser":
        d = 0.95
        f = np.linspace(180, 1900, int(d * SR))
        tone = np.sin(2 * np.pi * np.cumsum(f) / SR) * 0.35
        air = highpass(noise(d, rng), 1200) * 0.45
        gain = np.linspace(0.05, 1.0, len(tone)) ** 1.8
        return (tone + air) * gain * env_ad(len(tone), 0.25, d, 1.4) * 0.5

    if kind == "chord":
        d = 2.6
        out = np.zeros(int(d * SR))
        for f in [293.7, 349.2, 440, 523.3, 587.3]:   # Dm add9
            out += sine(f, d) * 0.22 + sine(f * 2, d) * 0.06
        return out * env_ad(len(out), 0.012, d, 2.0) * 0.55

    if kind == "shimmer":
        d = 1.6
        out = np.zeros(int(d * SR))
        for i, f in enumerate([2093, 2637, 3136, 4186]):
            place(out, sine(f, d) * env_ad(int(d * SR), 0.01, d, 2.6), i * 0.05, 0.16)
        return out

    return np.zeros(int(0.05 * SR))


# ── 配乐 ───────────────────────────────────────────────────────────────────
def chord_notes(root, intervals, octave=0):
    """返回一组频率（A4 = 440）"""
    out = []
    for semi in intervals:
        f = root * (2 ** (semi / 12.0)) * (2 ** octave)
        out.append(f)
    return out


def build_music(total, bpm, rng):
    beat = 60.0 / bpm
    track = np.zeros(int(total * SR))

    # Dm9 → Bbmaj7 → Fmaj7 → Cadd9（根音用 D3/Bb2/F2/C3）
    progression = [
        (146.83, [0, 3, 7, 10, 14]),   # Dm9
        (116.54, [0, 4, 7, 11]),       # Bbmaj7
        (87.31, [0, 4, 7, 11]),        # Fmaj7
        (130.81, [0, 4, 7, 14]),       # Cadd9
    ]

    bar = beat * 4
    at = 0.0
    idx = 0
    while at < total:
        root, intervals = progression[idx % len(progression)]
        dur = min(bar, total - at)
        if dur > 0.2:
            notes = chord_notes(root, intervals)
            # pad：正弦叠加 + 轻微失谐，慢起音
            pad = np.zeros(int(dur * SR))
            for f in notes:
                pad += sine(f, dur) * 0.16
                pad += sine(f * 1.003, dur) * 0.07
            pad *= env_ad(len(pad), 0.55, dur, 1.1)
            place(track, pad, at, 0.55)

            # bass：根音低八度
            bass = sine(root / 2, dur) * 0.5 + sine(root / 2 * 2, dur) * 0.12
            bass *= env_ad(len(bass), 0.09, dur * 0.9, 1.6)
            place(track, bass, at, 0.34)

            # 轻打击：kick 在第 1、3 拍，hat 在反拍。
            # 增益刻意压得很低：新版落地页是"阅读期刊"的调性，原来的科技感太重。
            for b in range(4):
                bt = at + b * beat
                if bt > total:
                    break
                if b % 2 == 0:
                    kd = 0.22
                    f = np.linspace(96, 44, int(kd * SR))
                    kick = np.sin(2 * np.pi * np.cumsum(f) / SR) * env_ad(int(kd * SR), 0.002, kd, 4.2)
                    place(track, kick, bt, 0.20)
                hat = highpass(noise(0.035, rng), 7000) * env_ad(int(0.035 * SR), 0.001, 0.035, 10)
                place(track, hat, bt + beat * 0.5, 0.055)

            # 钟琴层：每个和弦换的时候稀疏地敲两下（五度 + 九度，高两个八度）。
            # 比打击乐更"温暖"，也更贴合纸面阅读的气质。
            for i, semi in enumerate((intervals[2] if len(intervals) > 2 else intervals[0],
                                      intervals[-1])):
                f = root * (2 ** (semi / 12.0)) * 4
                d = 1.5
                bell = (sine(f, d) * 0.7 + sine(f * 2.76, d) * 0.18) * env_ad(int(d * SR), 0.004, d, 3.2)
                place(track, bell, at + i * beat * 1.5, 0.075)
        at += bar
        idx += 1

    return track


# ── 主流程 ─────────────────────────────────────────────────────────────────
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=os.path.join(HERE, "out", "audio.wav"))
    ap.add_argument("--timeline", default=os.path.join(HERE, "timeline.json"))
    args = ap.parse_args()

    with open(args.timeline, encoding="utf-8") as fh:
        tl = json.load(fh)
    total = float(tl["total"])
    n = int(total * SR)
    rng = np.random.default_rng(20261007)   # 固定种子 → 每次生成的噪声完全一致

    music = build_music(total, float(tl["music"]["bpm"]), rng)
    cues = np.zeros(n)

    # 音效按时间点叠加；同类音效只合成一次（省时间，也保证音色一致）
    cache = {}
    for cue in tl["cues"]:
        kind = cue["kind"]
        if kind not in cache:
            cache[kind] = sfx(kind, rng)
        place(cues, cache[kind], float(cue["at"]), float(cue.get("gain", 0.5)))

    mix = music * 0.62 + cues * 0.9

    # 首尾淡入淡出
    fin = int(0.35 * SR)
    fout = int(1.7 * SR)
    mix[:fin] *= np.linspace(0, 1, fin)
    mix[-fout:] *= np.linspace(1, 0, fout)

    # 软限幅（tanh）+ 响度归一化
    # 目标：整片 RMS ≈ -18 dBFS（在线视频常见的铺底响度），同时留足峰值余量。
    # 只听单点峰值是没用的 —— 铺底音乐峰值可能很高而整体听感很轻。
    mix = np.tanh(mix * 1.05)
    rms = float(np.sqrt(np.mean(mix ** 2))) or 1e-6
    target = 10 ** (-18 / 20.0)
    gain = target / rms
    if float(np.max(np.abs(mix))) * gain > 0.95:
        gain = 0.95 / float(np.max(np.abs(mix)))
    mix = mix * gain

    # 轻微立体声展宽：右声道延迟 8ms 的一点点混音
    delay = int(0.008 * SR)
    left = mix
    right = np.copy(mix)
    right[delay:] = mix[:-delay] * 0.16 + mix[delay:] * 0.92
    stereo = np.stack([left, right], axis=1)

    pcm = np.clip(stereo * 32767.0, -32768, 32767).astype(np.int16)

    os.makedirs(os.path.dirname(args.out), exist_ok=True)
    with wave.open(args.out, "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(SR)
        wf.writeframes(pcm.tobytes())

    rms = float(np.sqrt(np.mean((pcm / 32768.0) ** 2)))
    print(f"  {os.path.basename(args.out)}  {total:.1f}s  {SR}Hz 立体声")
    print(f"  峰值 {np.max(np.abs(mix)):.3f}   RMS {20 * np.log10(max(rms, 1e-6)):.1f} dBFS")
    print(f"  配乐 {tl['music']['bpm']} BPM 循环 · 音效 {len(tl['cues'])} 处（{len(cache)} 种）")
    # 分段 RMS：我听不到成品，所以用数据确认全片都有声音、没有意外静音段
    seg = 4.0
    levels = []
    for i in range(int(np.ceil(total / seg))):
        chunk = mix[int(i * seg * SR):int(min(total, (i + 1) * seg) * SR)]
        if len(chunk) == 0:
            continue
        levels.append(20 * np.log10(max(float(np.sqrt(np.mean(chunk ** 2))), 1e-6)))
    print("  分段 RMS(dBFS)：" + " ".join(f"{v:.0f}" for v in levels))
    print(f"  最轻一段 {min(levels):.1f} dBFS" + ("  ⚠ 有段过轻" if min(levels) < -40 else "  ✓ 全片有声"))
    print(f"  大小 {os.path.getsize(args.out) / 1024 / 1024:.1f} MB")


if __name__ == "__main__":
    main()
