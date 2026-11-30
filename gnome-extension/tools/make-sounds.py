#!/usr/bin/env python3
"""Synthesize the extension's alert sounds (no third-party audio, no licenses).

Usage: python3 tools/make-sounds.py kairos@cyborgcode.github.io/sounds
"""
import math
import struct
import sys
import wave
from pathlib import Path

RATE = 22050


def bell(freq, start, decay, gain, ratios=(1, 2.76, 5.4, 8.93), amps=(1, .45, .22, .1)):
    def f(t):
        t -= start
        if t < 0:
            return 0.0
        attack = min(1.0, t / 0.005)
        return sum(gain * a * attack * math.exp(-t * 5 * (1 + i * .6) / decay) * math.sin(2 * math.pi * freq * r * t)
                   for i, (r, a) in enumerate(zip(ratios, amps)))
    return f


def render(name, voices, seconds, out):
    frames = bytearray()
    peak = 0.0
    samples = []
    for n in range(int(RATE * seconds)):
        t = n / RATE
        v = sum(voice(t) for voice in voices)
        samples.append(v)
        peak = max(peak, abs(v))
    scale = 0.85 / peak if peak else 1
    fade = int(RATE * 0.05)
    for i, v in enumerate(samples):
        if i > len(samples) - fade:
            v *= (len(samples) - i) / fade
        frames += struct.pack('<h', int(max(-1, min(1, v * scale)) * 32767))
    with wave.open(str(out / f'{name}.wav'), 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(bytes(frames))


def main():
    out = Path(sys.argv[1] if len(sys.argv) > 1 else 'sounds')
    out.mkdir(parents=True, exist_ok=True)
    render('bell', [bell(880, 0, 2.8, .8)], 2.6, out)
    render('chime', [bell(f, i * .18, 1.6, .5) for i, f in enumerate((659.25, 783.99, 1046.5))]
           + [bell(f, .8 + i * .18, 1.6, .5) for i, f in enumerate((1046.5, 783.99, 1318.5))], 2.9, out)
    render('gong', [bell(196, 0, 4.5, .9, (1, 2.0, 2.98, 4.1), (1, .5, .3, .15))], 3.5, out)


if __name__ == '__main__':
    main()
