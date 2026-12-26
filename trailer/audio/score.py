"""The trailer's original score and sound design, written to the cut at 120 BPM in D minor.

.venv/bin/python audio/score.py   (reads dist/audio/engines.f32, writes dist/audio/{music,effects,mix}.wav)
"""
from pathlib import Path

import numpy as np
import soundfile as sf
from pedalboard import (Bitcrush, Chorus, Compressor, Delay, Distortion, HighpassFilter, HighShelfFilter,
                        LadderFilter, Limiter, LowpassFilter, LowShelfFilter, PeakFilter, Pedalboard, Reverb)
from scipy.signal import resample_poly

from passes import passes

SR = 48000
BEAT = SR // 2
BAR = BEAT * 4
LENGTH = 60 * SR
OUT = Path(__file__).parent.parent / "dist/audio"
rng = np.random.default_rng(7)

NOTES = {n: i for i, n in enumerate("C C# D D# E F F# G G# A A# B".split())}


def hz(note):
    """'D3' or 'A#2' to a frequency."""
    return 440 * 2 ** ((NOTES[note[:-1]] + 12 * (int(note[-1]) + 1) - 69) / 12)


def track():
    return np.zeros((2, LENGTH + 8 * SR), dtype=np.float32)


def put(dst, at, sound, gain=1.0, pan=0.0):
    at = int(at)
    if sound.ndim == 1:
        a = (pan + 1) * np.pi / 4
        sound = np.stack([sound * np.cos(a), sound * np.sin(a)]) * 1.2
    elif pan:
        # Equal-power stereo balance. At centre both channels keep unity gain.
        a = (pan + 1) * np.pi / 4
        sound = sound * (np.sqrt(2) * np.array([[np.cos(a)], [np.sin(a)]]))
    n = min(sound.shape[1], dst.shape[1] - at)
    dst[:, at:at + n] += (sound[:, :n] * gain).astype(np.float32)


def fx(x, *plugins):
    return Pedalboard(list(plugins))(x.astype(np.float32), SR)


def env(n, attack, decay, sustain=0.0, release=0.02):
    t = np.arange(n) / SR
    e = np.minimum(1, t / max(attack, 1e-4)) * (sustain + (1 - sustain) * np.exp(-np.maximum(0, t - attack) / decay))
    r = int(release * SR)
    if r:
        e[-r:] *= np.linspace(1, 0, r)
    return e


def saw(freq, n, phase=0.0):
    """Band-limited (polyBLEP) sawtooth; `freq` may be an array."""
    dt = np.broadcast_to(np.asarray(freq, dtype=np.float64) / SR, n)
    p = (phase + np.cumsum(dt)) % 1
    y = 2 * p - 1
    lo, hi = p < dt, p > 1 - dt
    a = p[lo] / dt[lo]
    y[lo] -= 2 * a - a * a - 1
    b = (p[hi] - 1) / dt[hi]
    y[hi] -= b * b + 2 * b + 1
    return y


def supersaw(freq, n, spread=0.011, voices=7):
    out = np.zeros((2, n))
    for i in range(voices):
        d = (i / (voices - 1) - 0.5) * 2
        v = saw(freq * (1 + d * spread), n, rng.random())
        a = (d * 0.85 + 1) * np.pi / 4
        out += np.stack([v * np.cos(a), v * np.sin(a)])
    return out / np.sqrt(voices)


def sweep(x, cutoff, resonance=0.15, mode=LadderFilter.Mode.LPF24):
    """Low-pass whose cutoff follows the array `cutoff` (Hz)."""
    f = LadderFilter(mode, cutoff_hz=float(cutoff[0]), resonance=resonance)
    out = np.empty_like(x, dtype=np.float32)
    x = x.astype(np.float32)
    f.reset()
    for i in range(0, x.shape[-1], 128):
        f.cutoff_hz = float(np.clip(cutoff[min(i, len(cutoff) - 1)], 30, 18000))
        out[..., i:i + 128] = f.process(x[..., i:i + 128], SR, reset=False)
    return out


def noise(n):
    return rng.standard_normal((2, n))


def curve(*points):
    """Piecewise exponential automation over the whole piece from (seconds, value)."""
    t = np.arange(LENGTH + 8 * SR) / SR
    xs, ys = zip(*points)
    return np.exp(np.interp(t, xs, np.log(np.maximum(ys, 1e-4))))


# --- harmony: one chord per bar -------------------------------------------------------------
Dm, Bb, F, C = ("D", "F", "A"), ("A#", "D", "F"), ("F", "A", "C"), ("C", "E", "G")
CHORDS = [Dm] * 3 + [Bb, F, C, Bb, C] + [Dm, Bb, F, C] * 2 + [Bb, C] + [Dm, Bb, F, C] + [Dm, Bb, F, C, C] + [Dm] * 3
ROOTS = {Dm: "D", Bb: "A#", F: "F", C: "C"}
VOICES = {Dm: ("D3", "A3", "D4", "F4", "A4"), Bb: ("D3", "A#3", "D4", "F4", "A#4"),
          F: ("C3", "A3", "C4", "F4", "A4"), C: ("C3", "G3", "C4", "E4", "G4")}
ACT1 = range(3, 8)
DROP = [*range(8, 18), *range(22, 27)]
CALM = range(18, 22)

# --- drums ----------------------------------------------------------------------------------
def kick():
    n = int(0.42 * SR)
    t = np.arange(n) / SR
    f = 46 + 130 * np.exp(-t / 0.028) + 300 * np.exp(-t / 0.004)
    body = np.sin(2 * np.pi * np.cumsum(f) / SR) * np.exp(-t / 0.17)
    click = noise(n)[0] * np.exp(-t / 0.003) * 0.25
    return np.tanh((body + click) * 1.9) * np.minimum(1, (n - np.arange(n)) / 900)


def snare():
    n = int(0.6 * SR)
    t = np.arange(n) / SR
    tone = np.sin(2 * np.pi * (185 * t + 9 * (1 - np.exp(-t / 0.02)))) * np.exp(-t / 0.09)
    hiss = fx(noise(n) * np.exp(-t / 0.13), HighpassFilter(900), PeakFilter(3800, 5, 0.8))
    dry = np.tanh(np.stack([tone, tone]) * 0.9 + hiss * 0.42)
    # The gated room every 80s snare has.
    wet = fx(np.pad(dry, ((0, 0), (0, 4000))), Reverb(room_size=0.85, damping=0.3, wet_level=1, dry_level=0, width=1))[:, :n]
    gate = np.where(t < 0.27, 1.0, np.exp(-(t - 0.27) / 0.018))
    return dry + wet * gate * 0.75


def hat(length):
    n = int(length * 5 * SR)
    t = np.arange(n) / SR
    return fx(noise(n) * np.exp(-t / length), HighpassFilter(7800)) * 0.4


def tom(f0):
    n = int(0.5 * SR)
    t = np.arange(n) / SR
    y = np.sin(2 * np.pi * np.cumsum(f0 * (1 + 0.7 * np.exp(-t / 0.04))) / SR) * np.exp(-t / 0.16)
    return np.tanh(y * 1.6)


def crash():
    n = int(3.2 * SR)
    t = np.arange(n) / SR
    metal = sum(np.sin(2 * np.pi * f * t + k) for k, f in enumerate((3170, 4210, 5390, 6830, 8120, 9740))) * 0.05
    return fx((noise(n) * 0.5 + metal) * np.exp(-t / 0.85), HighpassFilter(3200), HighShelfFilter(9000, 3))


def boom(weight=1.0):
    """The trailer hit: a falling sub, a crack and a very long room."""
    n = int(4.5 * SR)
    t = np.arange(n) / SR
    sub = np.sin(2 * np.pi * np.cumsum(30 + 62 * np.exp(-t / 0.22)) / SR) * np.exp(-t / 0.95)
    crack = fx(noise(n) * np.exp(-t / 0.05), LowpassFilter(2600))
    y = np.tanh(np.stack([sub, sub]) * 1.7 + crack * 0.8)
    room = fx(y, HighpassFilter(90), Reverb(room_size=0.96, damping=0.5, wet_level=1, dry_level=0, width=1))
    return (y + room * 0.55) * weight * np.minimum(1, (n - np.arange(n)) / SR)


def riser(seconds, top=9000):
    n = int(seconds * SR)
    u = np.linspace(0, 1, n)
    hiss = sweep(noise(n) * 0.35, 250 * (top / 250) ** u, 0.35)
    note = supersaw(hz("D3") * 2 ** (u * 1.0), n, 0.02) * 0.32
    note = sweep(note, 300 * (7000 / 300) ** u, 0.2)
    trem = 1 - 0.55 * u * (0.5 + 0.5 * np.sin(2 * np.pi * np.cumsum(4 + 12 * u) / SR))
    return (hiss + note) * u ** 1.8 * trem


K, S, HC, HO, CR = kick(), snare(), hat(0.022), hat(0.12), crash()
drums, kicks_at = track(), []


def hit_kick(at, gain=1.0):
    put(drums, at, K, 0.95 * gain)
    kicks_at.append((int(at), gain))


for bar in DROP:
    b = bar * BAR
    for beat in range(4):
        hit_kick(b + beat * BEAT)
        if beat % 2:
            put(drums, b + beat * BEAT, S, 0.62)
        for s in range(4):
            open_hat = s == 2
            put(drums, b + beat * BEAT + s * BEAT // 4, HO if open_hat else HC,
                0.42 if open_hat else (0.34 if s == 0 else 0.22), 0.25)
    if bar % 2:
        hit_kick(b + 3.75 * BEAT, 0.7)
    if bar in (11, 15, 17, 25, 26):  # fills round the kit into the next section
        for i, f in enumerate((190, 190, 150, 150, 118, 118, 88, 88)):
            put(drums, b + 3 * BEAT + i * BEAT // 8, tom(f), 0.62, -0.6 + i * 0.17)
for bar in (8, 12, 16, 22, 24, 27):
    put(drums, bar * BAR, CR, 0.5)
for bar in (4, 5):  # a heartbeat under the garage and the fog
    for at in (0, 0.5):
        hit_kick(bar * BAR + at * BEAT, 0.5 if at else 0.65)
for i in range(16):  # snare roll into GO, stopping dead for the last half beat
    at = 6 * BAR + 4 * BEAT + i * BEAT // 4
    if at < 7 * BAR + 3.5 * BEAT:
        put(drums, at, S, 0.10 + 0.018 * i)
for i in range(14):
    put(drums, 21 * BAR + 2 * BEAT + i * BEAT // 8 * 1, S, 0.10 + 0.03 * i)
drums = fx(drums, Compressor(-14, 3, 8, 90), HighShelfFilter(8000, 1.5))

# Everything tonal ducks under the kick.
duck = np.ones(LENGTH + 8 * SR, dtype=np.float32)
shape = 1 - 0.72 * np.exp(-np.maximum(0, np.arange(int(0.4 * SR)) / SR - 0.02) / 0.095)
for at, gain in kicks_at:
    n = min(len(shape), len(duck) - at)
    duck[at:at + n] = np.minimum(duck[at:at + n], 1 - (1 - shape[:n]) * gain)

# --- bass -----------------------------------------------------------------------------------
bass = track()
for bar in [*ACT1, *DROP]:
    root = hz(ROOTS[CHORDS[bar]] + ("1" if CHORDS[bar] in (Bb, F) else "2"))
    steps = 16 if bar in DROP else 8
    for s in range(steps):
        n = BAR // steps
        octave = 2 if bar in DROP and s % 4 == 2 else 1
        f = root * octave
        raw = saw(f, n) * 0.6 + saw(f * 1.006, n) * 0.4 + np.sign(np.sin(2 * np.pi * f / 2 * np.arange(n) / SR)) * 0.3
        t = np.arange(n) / SR
        bright = 1500 if bar in DROP else 420
        tone = sweep(raw, 130 + bright * np.exp(-t / 0.055), 0.25)
        put(bass, bar * BAR + s * n, tone * env(n, 0.003, 0.16, 0.35, 0.012), 0.55 if bar in DROP else 0.4)
sub = track()
for bar in [*ACT1, *DROP]:
    f = hz(ROOTS[CHORDS[bar]] + ("1" if CHORDS[bar] in (Bb, F) else "2"))
    put(sub, bar * BAR, np.sin(2 * np.pi * f * np.arange(BAR) / SR) * env(BAR, 0.01, 9, 1, 0.02), 0.3)
bass = fx(bass, Distortion(7), LowpassFilter(5200), Compressor(-16, 4, 4, 80)) * 0.62 + sub

# --- pads and chord stacks ------------------------------------------------------------------
pad = track()
for bar in range(1, 27):
    if bar in DROP:
        continue
    n = BAR + SR // 2
    for v in VOICES[CHORDS[bar]]:
        put(pad, bar * BAR, supersaw(hz(v), n, 0.007, 5) * env(n, 0.35, 9, 1, 0.5), 0.085)
pad = sweep(pad, curve((0, 300), (2, 500), (6, 1100), (12, 2200), (15.7, 7000), (16, 900), (36, 900), (40, 1800), (43.8, 9000), (44, 1200), (68, 1200)), 0.1)
pad = fx(pad, Chorus(0.35, 0.3, 9, 0, 0.4), Reverb(0.9, 0.4, 0.45, 0.75, 1))

stack = track()
for bar in DROP:
    for at, length in ((0, 1.5), (1.5, 1.5), (3, 1)):
        n = int(length * BEAT)
        for v in VOICES[CHORDS[bar]]:
            put(stack, bar * BAR + at * BEAT, supersaw(hz(v), n) * env(n, 0.004, 0.9, 0.55, 0.03), 0.1)
stack = sweep(stack, curve((0, 3000), (16, 3200), (23.9, 7500), (24, 5000), (32, 9000), (36, 9000), (44, 8000), (54, 12000), (68, 12000)), 0.08)
stack = fx(stack, HighpassFilter(170), PeakFilter(4300, -2.0, 0.7), Reverb(0.6, 0.4, 0.2, 0.85, 1))

# --- arpeggio -------------------------------------------------------------------------------
arp = track()
PATTERN = (0, 2, 3, 4, 3, 2, 4, 3, 0, 2, 3, 4, 3, 4, 2, 3)
for bar in range(3, 27):
    notes = VOICES[CHORDS[bar]]
    for s in range(16):
        if bar == 7 and s >= 14:
            continue
        f = hz(notes[PATTERN[s]]) * 2
        n = int(0.22 * SR)
        y = saw(f, n) + 0.5 * saw(f * 1.004, n)
        put(arp, bar * BAR + s * BAR // 16, y * env(n, 0.002, 0.075), 0.16 if s % 4 == 0 else 0.115, 0.45 * (-1) ** s)
arp = sweep(arp, curve((0, 300), (6, 420), (12, 1900), (15.8, 6500), (16, 3600), (24, 5200), (36, 1400), (43.8, 7000), (44, 5600), (54, 8000), (68, 3000)), 0.3)
arp = fx(arp, Delay(0.375, 0.34, 0.27), Reverb(0.55, 0.5, 0.16, 0.9, 1))

# --- lead -----------------------------------------------------------------------------------
# (beat within the phrase, length in beats, note)
THEME = [(0, 1.5, "D5"), (1.5, 0.5, "E5"), (2, 1, "F5"), (3, 1, "A5"),
         (4, 1.5, "G5"), (5.5, 0.5, "F5"), (6, 2, "D5"),
         (8, 1.5, "C5"), (9.5, 0.5, "D5"), (10, 1, "F5"), (11, 1, "A5"),
         (12, 1.5, "G5"), (13.5, 0.5, "A5"), (14, 2, "E5")]
CLIMAX = [(0, 1.5, "A5"), (1.5, 0.5, "G5"), (2, 1, "A5"), (3, 1, "D6"),
          (4, 1.5, "A#5"), (5.5, 0.5, "A5"), (6, 2, "F5"),
          (8, 1.5, "A5"), (9.5, 0.5, "A#5"), (10, 1, "C6"), (11, 1, "A5"),
          (12, 1.5, "G5"), (13.5, 0.5, "A5"), (14, 2, "C6"), (16, 1, "C6"), (17, 1, "D6"), (18, 2, "E6")]
lead = track()


def sing(phrase, bar, gain):
    for i, (at, length, note) in enumerate(phrase):
        n = int((length + 0.06) * BEAT)
        t = np.arange(n) / SR
        f = hz(note)
        before = hz(phrase[i - 1][2]) if i else f
        glide = f * (before / f) ** np.exp(-t / 0.018)
        glide = glide * (1 + 0.005 * np.sin(2 * np.pi * 5.4 * t) * np.clip((t - 0.2) / 0.3, 0, 1))
        y = saw(glide, n) + saw(glide * 1.005, n, 0.3) + 0.5 * saw(glide / 2, n, 0.6)
        put(lead, bar * BAR + at * BEAT, y * env(n, 0.008, 1.2, 0.7, 0.05), gain)


sing(THEME, 12, 0.13)
sing(CLIMAX, 22, 0.14)
lead = fx(sweep(lead, curve((0, 4200), (68, 5200)), 0.12), PeakFilter(3600, -1.5, 0.8), Chorus(0.6, 0.2, 7, 0, 0.35), Delay(0.375, 0.32, 0.24), Reverb(0.75, 0.4, 0.24, 0.85, 1), HighpassFilter(280))

# --- bells: the theme, alone, in the quiet parts ----------------------------------------------
bells = track()


def bell(at, note, gain):
    n = int(2.6 * SR)
    t = np.arange(n) / SR
    f = hz(note)
    y = np.sin(2 * np.pi * f * t + 1.6 * np.exp(-t / 0.25) * np.sin(2 * np.pi * f * 2 * t)) * np.exp(-t / 0.75)
    y += 0.25 * np.sin(2 * np.pi * f * 4 * t) * np.exp(-t / 0.12)
    put(bells, at, y * env(n, 0.003, 9, 1, 0.2), gain, 0.3 * np.sin(at))


for at, _, note in THEME[:7]:
    bell(BAR + at * BEAT, note, 0.15)
for at, _, note in THEME:
    bell(18 * BAR + at * BEAT, note, 0.17)
for at, note in ((0, "D5"), (1, "F5"), (2, "A5"), (3, "D6"), (6, "A5"), (7, "D6")):
    bell(27 * BAR + at * BEAT, note, 0.14)
bells = fx(bells, Delay(0.375, 0.42, 0.3), Reverb(0.94, 0.35, 0.5, 0.7, 1))

# --- the last chord ----------------------------------------------------------------------------
end = track()
n = int(5.6 * SR)
for v in ("D2", "D3", "A3", "D4", "E4", "A4", "D5"):
    put(end, 27 * BAR, supersaw(hz(v), n, 0.009) * env(n, 0.004, 2.2, 0.12, 1.2), 0.13)
end = fx(sweep(end, curve((0, 9000), (54, 9000), (59, 700), (68, 300)), 0.1), Reverb(0.95, 0.4, 0.45, 0.8, 1))

# The quiet parts sit well under the drop, so the drop lands.
swell = curve((0, 0.25), (2, 0.42), (6, 0.46), (12, 0.55), (15.7, 0.85), (16, 1), (36, 1), (36.01, 0.6), (41, 0.6), (43.9, 0.95), (44, 1.06), (68, 1.06))
stems = {
    "drums": drums * 1.0,
    "bass": bass * 0.78 * duck * swell,
    "stack": stack * 1.35 * duck,
    "pad": pad * 1.0 * duck * swell,
    "arp": arp * 1.3 * duck * swell,
    "lead": lead * 1.5 * (0.55 + 0.45 * duck),
    "bells": bells * 0.42,
    "end": end * 0.8,
}
music = sum(stems.values())

# --- sound design --------------------------------------------------------------------------------
effects = track()


def whoosh(at, gain=1.0, width=0.5, pan=1):
    """A pass-by centred on `at`, travelling across the stereo field."""
    n = int(width * 2 * SR)
    u = np.linspace(-1, 1, n)
    body = sweep(noise(n), 350 + 4200 * np.exp(-(u * 3.2) ** 2), 0.2) * np.exp(-np.abs(u) * 4.2)
    a = (np.clip(u * 1.6 * pan, -1, 1) + 1) * np.pi / 4
    put(effects, max(0, at * SR - n // 2), body * np.stack([np.cos(a), np.sin(a)]), gain * 0.5)


for at in (2, 16, 44, 54):
    put(effects, at * SR, boom(), 0.8 if at in (16, 54) else 0.62)
for at in (12, 36):
    put(effects, at * SR, boom(0.5), 0.7)
for at in (18, 20, 21, 24, 26, 27, 30, 32, 33):
    whoosh(at, 0.5, 0.28, -1 if at % 2 else 1)
for i in range(8):
    whoosh(44 + i / 2, 0.45, 0.2, -1 if i % 2 else 1)


def flyby(at, near, side, tone, gain, speed=68.0, bright=1.0, nasal=4.0):
    """A car tearing past: exhaust that drops in pitch as it goes by, torn air, and a thump of displaced air."""
    n = int(1.1 * SR)
    t = np.arange(n) / SR - 0.55
    distance = np.hypot(t * speed, near)
    pitch = 343 / (343 + speed * speed * t / distance)
    loud = (near / distance) ** 0.9 * np.clip((0.55 - np.abs(t)) / 0.12, 0, 1)
    phase = np.cumsum(tone * pitch / SR)
    firing = np.floor(phase).astype(int)
    lumps = (0.6 + 0.8 * rng.random(firing.max() + 2))[firing] * np.array([1, 0.6, 0.9, 0.7])[firing % 4]
    burst = lumps * np.exp(-(phase % 1) * 3.2 * bright)
    roar = np.tanh(3 * burst * (np.sin(2 * np.pi * phase) + 0.6 * np.sin(4 * np.pi * phase + 0.5) + 0.35 * np.sin(6 * np.pi * phase) + 0.5 * rng.standard_normal(n)))
    air = sweep(noise(n)[0], np.clip(700 * bright + 5200 * bright * (near / distance) ** 1.4 * pitch, 200, 9000), 0.15)
    thump = np.sin(2 * np.pi * np.cumsum(62 - 40 * np.clip(t, 0, 0.3)) / SR) * np.exp(-np.maximum(0, t) / 0.09) * np.clip((t + 0.03) / 0.03, 0, 1)
    y = roar * loud * 0.5 + air * loud * 0.55 + thump * 0.5
    a = (np.clip(t * speed / near * 0.8 * side, -0.9, 0.9) + 1) * np.pi / 4
    y = np.stack([y * np.cos(a), y * np.sin(a)])
    put(effects, max(0, (at - 0.55) * SR), fx(y, HighpassFilter(45), PeakFilter(1300, nasal, 0.8), Reverb(0.4, 0.5, 0.12, 0.95, 1)), gain)


FLYBYS = passes()
for k, (at, near, speed, side, shot, car) in enumerate(FLYBYS):
    tone = (165, 205, 148, 230, 128, 185)[car % 6]
    if shot == "22-fog-burst":
        # Five cars go by within a quarter of a second; spread just enough to be counted.
        flyby(at - 0.12 + 0.07 * car, near, side, tone, 0.85)
    elif speed > 50:
        gain = {"01-whoosh": 1.5, "16-hairpin": 1.55}.get(shot, 0.8)
        # The very first sound anyone hears, with less of the nasal harmonic.
        flyby(at, near, side, tone, gain, 58 + 9 * (k % 4), (1, 0.75, 1.3)[k % 3], 1.0 if shot == "01-whoosh" else 3.0)
    elif speed > 12:
        flyby(at, near, side, tone * (0.8, 1.22, 0.93, 1.1)[k % 4], 0.42, 34 + 7 * (k % 4), (0.65, 1.15, 0.85)[k % 3], 2.0)
flyby(23.15, 4.0, 1, 138, 0.85, 40, 0.8, 2.0)  # the two overtakes the driver sees from the chase camera
flyby(51.15, 4.0, 1, 218, 1.0, 46, 1.1, 3.0)

# The launch: six cars dig in at once.
n = int(1.5 * SR)
t = np.arange(n) / SR
for k, tone in enumerate((92, 101, 84, 113)):
    phase = np.cumsum(tone * (1 + 1.5 * (1 - np.exp(-t / 0.5))) / SR)
    lumps = (0.6 + 0.8 * rng.random(int(phase[-1]) + 2))[np.floor(phase).astype(int)]
    y = np.tanh(3 * lumps * np.exp(-(phase % 1) * 2.6) * (np.sin(2 * np.pi * phase) + 0.5 * np.sin(4 * np.pi * phase) + 0.45 * rng.standard_normal(n)))
    put(effects, 16 * SR, fx(y * np.exp(-t / 0.7) * np.minimum(1, t / 0.02), HighpassFilter(70), PeakFilter(1100, 4, 0.8)), 0.24, -0.6 + 0.4 * k)
squeal = sweep(noise(n)[0], np.full(n, 2600.0), 0.6) * np.exp(-t / 0.35) * np.minimum(1, t / 0.03)
put(effects, 16 * SR, fx(squeal, HighpassFilter(1200)), 0.14)

# The Gold Medal: a rising D minor shimmer from the line, then the medal lands.
for k, note in enumerate(("D6", "F6", "A6", "D7", "E7")):
    n = int(1.7 * SR)
    t = np.arange(n) / SR
    f = hz(note)
    y = (np.sin(2 * np.pi * f * t) + 0.4 * np.sin(2 * np.pi * f * 2.76 * t) * np.exp(-t / 0.15)) * np.exp(-t / 0.5) * np.minimum(1, t / 0.002)
    put(effects, (51.6 + 0.0625 * k) * SR, fx(y, Delay(0.125, 0.35, 0.3), Reverb(0.8, 0.3, 0.35, 0.8, 1)), 0.17, -0.5 + 0.25 * k)
put(effects, 12.5 * SR, fx(riser(3.0), PeakFilter(4500, -4, 0.6)), 0.5)
put(effects, 41 * SR, fx(riser(2.95), PeakFilter(4500, -4, 0.6)), 0.58)
put(effects, 52.4 * SR, riser(1.55, 7000), 0.4)
for i, at in enumerate((13, 14, 15)):  # the start lights
    n = int(0.32 * SR)
    t = np.arange(n) / SR
    put(effects, at * SR, (np.sin(2 * np.pi * 587.33 * t) + 0.3 * np.sin(2 * np.pi * 1174.66 * t)) * env(n, 0.002, 0.2), 0.5)
n = int(0.7 * SR)
t = np.arange(n) / SR
put(effects, 16 * SR, (np.sin(2 * np.pi * 1174.66 * t) + 0.3 * np.sin(2 * np.pi * 2349.3 * t)) * env(n, 0.002, 0.38), 0.42)

# Wind over the valley, the forest and the empty circuit.
gusts = 0.6 + 0.4 * np.sin(np.arange(LENGTH + 8 * SR) / SR * 1.9) * np.sin(np.arange(LENGTH + 8 * SR) / SR * 0.7 + 1)
wind = fx(noise(LENGTH + 8 * SR), HighpassFilter(180), LowpassFilter(750), PeakFilter(480, 7, 1.2)) * gusts
open_air = np.interp(np.arange(LENGTH + 8 * SR) / SR, (1.6, 2.2, 5.8, 6, 9.9, 10.1, 13, 15, 35.9, 36, 38, 41, 42.5, 43.5, 54, 55, 60), (0, 1, 1, 0.1, 0.1, 1, 0.5, 0, 0, 0.9, 0.3, 0.8, 0.6, 0, 0, 0.6, 0.4))
effects += wind * open_air * 0.07

engines = np.fromfile(OUT / "engines.f32", dtype=np.float32).reshape(-1, 2).T
engines = np.pad(engines, ((0, 0), (0, 8 * SR)))
# The slow-motion engines ring out over the cut to the empty track instead of stopping dead.
cut, ring = 41 * SR, int(0.4 * SR)
last = engines[:, cut - ring - 300:cut - 300].copy()
engines[:, cut - 300:cut - 300 + ring] += last * np.exp(-np.arange(ring) / (0.1 * SR)) * np.minimum(1, np.arange(ring) / 300)
engines = fx(engines, HighpassFilter(55), LowShelfFilter(140, 3), PeakFilter(900, 1.5, 0.7), PeakFilter(2400, -0.5, 0.7), LowpassFilter(10500), Compressor(-22, 3, 5, 120), Reverb(0.35, 0.6, 0.1, 0.95, 1))
# The engines carry the open, the grid and the quiet; the music carries the drop.
ride = np.interp(np.arange(LENGTH + 8 * SR) / SR, (0, 1.9, 12, 15.9, 16, 18, 18.1, 35.9, 36, 40.9, 43, 44, 53.6, 54), (1.7, 1.7, 1.0, 1.2, 1.6, 1.45, 1.3, 1.3, 1.0, 1.0, 1.5, 1.3, 1.35, 0))
# The music makes room: a little wherever cars race, more for the moments that count.
room = np.interp(np.arange(LENGTH + 8 * SR) / SR, (0, 15.9, 16.4, 35.9, 36, 43.9, 44.4, 53.6, 54), (1, 1, 0.86, 0.86, 1, 1, 0.86, 0.86, 1))
dips = [(at, 0.3) for at, near, speed, side, shot, car in FLYBYS if speed > 50] + [(23.15, 0.25), (51.15, 0.25), (13.08, 0.3), (14.08, 0.3), (15.08, 0.3), (51.75, 0.2)]
for at, depth in dips:
    d = np.arange(LENGTH + 8 * SR) / SR - at
    room = np.minimum(room, 1 - depth * np.exp(-np.where(d < 0, (d / 0.09) ** 2, (d / 0.24) ** 2)))
music = music * room

music, effects, engines = (x[:, :LENGTH] for x in (music, effects, engines * ride))
tail = np.ones(LENGTH)
tail[-int(0.7 * SR):] = np.cos(np.linspace(0, np.pi / 2, int(0.7 * SR))) ** 2
bus = (music * 0.62 + effects * 0.6 + engines * 0.42) * tail
bus = fx(bus, HighpassFilter(26), PeakFilter(300, -1.5, 0.8), HighShelfFilter(9000, 2.0), Compressor(-12, 1.8, 25, 180))


def limit(x, drive):
    """Oversampled so peaks between samples stay under the ceiling too."""
    up = resample_poly(x * drive, 4, 1, axis=1).astype(np.float32)
    up = Pedalboard([Limiter(-2.0, 120)])(up, SR * 4)
    up = np.clip(up, -0.84, 0.84)
    return resample_poly(up, 1, 4, axis=1)


drive = float(__import__("os").environ.get("DRIVE", "0.72"))
mix = limit(bus, drive)
for name, x in (("music", music * 0.6), ("effects", (effects + engines) * 0.5), ("mix", mix)):
    sf.write(OUT / f"{name}.wav", x.T, SR, subtype="PCM_24")
db = lambda x: 20 * np.log10(np.sqrt(np.mean(x ** 2)) + 1e-9)
for name, x in stems.items():
    print(f"{name:6s}", " ".join(f"{a}-{b}s {db(x[:, a * SR:b * SR]):6.1f}" for a, b in ((2, 6), (8, 12), (16, 24), (24, 32), (36, 42), (44, 54), (54, 58))))
for a in range(0, 60, 4):
    seg = {k: 20 * np.log10(np.sqrt(np.mean(v[:, a * SR:(a + 4) * SR] ** 2)) + 1e-9) for k, v in (("music", music * 0.62), ("fx", effects * 0.6), ("eng", engines * 0.42), ("mix", mix))}
    print(f"{a:2d}s", "  ".join(f"{k} {v:6.1f}" for k, v in seg.items()))
