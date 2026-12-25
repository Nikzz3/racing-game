"""From trailer/ run .venv/bin/python audio/redline.py [new-version-name].

dist/redline/source/ holds Sound's ridge, drums, pit and flyby WAVs plus
snapshots of the original trailer's effects.wav and engines.f32. Outputs
stay in dist/redline/ and each render needs a fresh filename.
"""
from pathlib import Path
import subprocess
import sys

import numpy as np
import soundfile as sf
from scipy import ndimage, signal
from pedalboard import Reverb

DIST = Path(__file__).resolve().parents[1] / "dist"
OUT = DIST / "redline"
SRC = OUT / "source"
RATE = 48000
N = 60 * RATE
TIME = np.arange(N) / RATE
TITLE = "Sunset Ridge Racing — Redline"
NAME = "sunset-ridge-redline"
if len(sys.argv) > 1:
    NAME += "-" + Path(sys.argv[1]).name
if any((OUT / (NAME + suffix)).exists() for suffix in [".wav", ".mp3", "-1080p60.mp4"]):
    sys.exit("This version already exists. Pass a new version name.")


def read(name):
    x, sr = sf.read(SRC / (name + ".wav"), dtype="float32")
    assert sr == RATE and x.shape[1] == 2
    return x


def curve(points, t=TIME):
    return np.interp(t, *zip(*points)).astype("f")[:, None]


def db(d):
    return 10 ** (d / 20)


def band(x, low, high):
    filt = signal.butter(2, (low, high), "bandpass", fs=RATE, output="sos")
    return signal.sosfilt(filt, x, axis=0).astype("f")


def sample(x, seconds):
    # Varispeed on a smooth sample clock keeps transients and stereo phase together.
    at = [seconds * RATE]
    return np.column_stack([ndimage.map_coordinates(c, at, order=3) for c in x.T])


def insert(bus, at, x, level, pan=0, fade_in=.004, fade_out=.018):
    i = round(RATE * at)
    y = x[:N-i] * db(level)
    a, b = round(fade_in * RATE), round(fade_out * RATE)
    y[:a] *= np.linspace(0, 1, a)[:, None]
    y[-b:] *= np.linspace(1, 0, b)[:, None]
    bus[i:i+len(y)] += y * np.sqrt([1-pan, 1+pan])


# Actual kick attacks in the 140 BPM master. Fit 17 beats from GO to each
# overtaking manoeuvre. Shorten the filtered break to meet the car montage.
markers = [(4/7, 0), (16, 36), (23.15, 53), (24, 55), (37.758, 87),
           (44, 102), (51.15, 119), (54, 126), (56.1, 131)]
beat = np.interp(TIME, *zip(*markers), left=-1, right=132)
music = sample(read("ridge"), .158 + beat * 60 / 140)
music *= curve([(0, 0), (.57, 0), (.574, 1), (12, 1), (12.7, .78),
                (15.3, .84), (15.86, 1), (20, 1), (28.8, 1), (29, 1.08),
                (37.5, 1.08), (38, .83), (41.5, .93), (43.8, 1),
                (54, 1), (55.49, 1), (55.67, 0)])

# Breakbeat stem. The first complete kick is at 1.69 s. Keep the final
# snare fill for the grid, the approach to the fog, and the logo cut.
kit = band(read("drums"), 108, 16500)
drums = np.zeros_like(music)
for start, end, offset, gain in [(0, 28, 4, -2.5), (32, 36, 28, -6),
                                  (36, 68, 0, -3.5), (68, 87, 13, -7),
                                  (102, 126, 8, -3.5), (126, 130, 28, -3)]:
    i, j = np.searchsorted(beat, [start, end])
    pos = (beat[i:j] - start + offset) * 60 / 140 - .024
    insert(drums, i/RATE, sample(kit, pos), gain)
music += drums

# Direct camera render from engines.ts. Keep the throttle blips, perspective
# and changes in gear, with space in the low end for the record's bass.
raw = np.fromfile(SRC / "engines.f32", dtype="<f4").reshape(N, 2)
motors = band(raw, 68, 6800)
motors += .50 * band(raw, 140, 1650)
motors *= db(curve([(0,-6), (1.39,-5), (2,-8), (12,-6), (13.6,-5), (15,-6),
                    (15.8,-10), (16,-9), (17.8,-10), (18,-5), (20.8,-4),
                    (21,-10), (22,-4), (24,-5), (26,-9), (26.9,-9), (27,-5),
                    (31.4,-5), (32,-11), (34,-6), (36,-4), (37.8,-7),
                    (38,-8), (40.9,-9), (43,-7), (44,-10), (48,-8),
                    (50,-9), (51.6,-10), (53.7,-12), (54,-24)]))

# Let the slowed-down exhaust reflect briefly over the cut to the empty gate.
slow = slice(38*RATE, 42*RATE)
motors[slow] = band(motors[slow], 46, 1850)
motors[slow] = Reverb(room_size=.54, damping=.62, wet_level=.23, dry_level=.94)(
    motors[slow].T, RATE).T
fx = np.zeros_like(music)
old = read("effects")
# Extract only isolated cues from the existing effects print. The low end
# of that print contains the old trailer impacts, so leave it behind.
def cue(start, end, lo, hi, gain):
    cut = old[round(start*RATE):round(end*RATE)]
    insert(fx, start, band(cut, lo, hi), gain, fade_in=.012, fade_out=.06)


for t in [13, 14, 15]:
    cue(t-.016, t+.35, 540, 640, .5)
cue(15.984, 16.74, 1100, 1250, 2.5)
cue(51.58, 52.73, 1090, 5100, .5)
for t, level in [(20.8,-4), (23.15,-3), (25.425,-6), (26.99,-6), (27.99,-4),
                 (31.34,-4), (37.82,-6), (49.96,-5), (51.15,-3)]:
    cue(t-.31, t+.34, 270, 10000, level)

pit = read("pit")
def spot(at, start, stop, rate, gain, pan=0, tail=.035):
    clip = sample(pit, np.arange(start, stop, rate/RATE))
    insert(fx, at, clip, gain, pan, fade_in=.002, fade_out=tail)


# Switch, short crank, then the starter catches on the first kick.
spot(0, 3.57, 3.75, 1.14, -2)
spot(.052, .012, .40, 1.12, -2)
spot(.362, .795, 1.65, 1.07, -4, tail=.16)

def shift(t, rate=1, pan=0, gain=-4):
    spot(t-.012, 3.57, 3.86, rate, gain, pan)
    spot(t+.092, 3.975, 4.24, rate, gain-1, -pan)


shift(3.143, 1.12, -.32)
shift(6, .92, .25, -4)
spot(8.128, 3.975, 4.24, 1.05, -4, -.28)
shift(12, .87, .1, -1)
shift(15.78, 1.1, -.15, -1)
shift(17.68, .96, .22)
shift(22.727, 1.08, -.2)
shift(26.14, .84, .24)
shift(32.17, 1.15, -.25)
shift(43.79, 1.02, .1, -1)
shift(50.73, .92, -.2)
shift(55.51, .92, .18, -1)

# Rubber chirps answer the bent synth. Vary length and position with the turns.
for t, speed, pan, gain in [(2.273,1.16,-.3,-5), (2.488,1.28,.3,-8),
                             (8.99,.93,.15,-6),
                             (21.04,.89,-.2,-5), (27.22,1.08,.4,-4),
                             (30.45,1.1,-.3,-5), (33.05,.88,.3,-6),
                             (43.06,.82,-.22,-4), (48.19,1.08,.35,-5)]:
    spot(t, 8.44, 8.86, speed, gain, pan)
spot(15.99, 5.67, 6.76, 1.16, -8, -.2, .22)
spot(27.43, 5.67, 6.7, 1.24, -6, .26, .23)
spot(30.79, 5.68, 6.71, .95, -8, -.45, .29)
# Acceleration under the cutaways, with a pitch reset at the upshift.
spot(6.62, 9.44, 10.54, 1.24, -6, -.26, .12)
spot(7.57, 10.57, 11.95, 1.23, -7, .2, .24)
spot(16.01, 9.44, 11.70, 1.36, -6, .12, .10)
spot(17.80, 10.37, 11.98, 1.02, -6, -.21, .15)
spot(41.36, 9.44, 12.04, 1.03, -3, -.15, .13)
for k in range(8):
    t = 44 + k/2
    if k % 2 == 0:
        shift(t, [1, .93, 1.16, .83][k//2], -.32, -4)
    else:
        spot(t, 8.44, 8.8, [1.17, .88, 1.05, 1.31][k//2], -5, .32)

fly = read("flyby")
# Doppler inflection is at 1.70 s. The last pass plays to the end in stereo.
for at, speed, level, reverse in [(1.392,1.31,-2,True), (20.775,1.64,-6,False),
                                  (23.15,.98,-5,False), (37.76,1.24,-4,True),
                                  (51.15,1.17,-5,False), (56.56,.90,2,False)]:
    final = at > 54
    start = 0 if final else .74
    end = 5 if final else 2.96
    clip = sample(fly, np.arange(start, end, speed/RATE))
    if reverse:
        clip = clip[:, ::-1]
    if final:
        clip *= curve([(0,1), (1.98,1), (3.54,2.45), (5.7,2.65)], np.arange(len(clip))/RATE)
    insert(fx, at-(1.7-start)/speed, clip, level, fade_in=.09, fade_out=.44)

insert(fx, 56.56-1.392/.89, sample(motors, np.arange(0, 2, .89/RATE)), -1, fade_out=.28)
# Give each passing car a short opening in the music.
room = np.ones((N,1), 'f')
for at, depth in [(1.392,5), (13,2), (14,2), (15,2), (20.775,3), (23.15,4),
                  (27.99,3), (31.34,2), (37.758,5), (51.15,4), (51.79,4.5)]:
    i, j = round((at-.16)*RATE), round((at+.32)*RATE)
    room[i:j] *= curve([(-.16,1), (-.02,db(-depth)), (.04,db(-depth)), (.32,1)], TIME[i:j]-at)
music *= room
bus = band(music + motors + fx, 27, 20900)


def loudness(x):
    command = ["ffmpeg", "-nostats", "-hide_banner", "-f", "f32le", "-ar", str(RATE),
               "-ac", "2", "-i", "-", "-af", "ebur128", "-f", "null", "-"]
    result = subprocess.run(command, input=x.astype("<f4").tobytes(), capture_output=True, check=True)
    return float(result.stderr.decode().rsplit(" I:", 1)[1].split()[0])


# Linked lookahead limiter. Oversample the peak detector, smooth the gain
# through the whole peak, and leave headroom for lossy playback.
def master(bus):
    oversampled = signal.resample_poly(bus, 4, 1, axis=0)
    peak = np.abs(oversampled).reshape(N, 8).max(axis=1)
    peak = ndimage.maximum_filter1d(peak, size=2400, origin=720)
    gain = db(-14-loudness(bus))
    for _ in range(3):
        ceiling = db(-1.9) / np.maximum(peak, .001)
        g = ndimage.uniform_filter1d(np.minimum(gain, ceiling), size=2200, origin=-720)
        mix = bus*g[:, None]
        measured = loudness(mix)
        print(f"{measured:.1f} LUFS, max gain reduction {20*np.log10(gain/g.min()):.1f} dB")
        if abs(measured+14) < .1:
            break
        gain *= db(-14-measured)
    return mix


mix = master(bus)
for t in range(0, 60, 2):
    print(f"{t:2}s", " ".join(f"{20*np.log10(np.mean(x[t*RATE:(t+2)*RATE]**2)**.5+1e-9):5.1f}"
                              for x in [music, motors, fx, mix]))
sf.write(OUT / (NAME + ".wav"), mix, RATE, subtype="PCM_24")


def export(*args):
    subprocess.run(["ffmpeg", "-v", "error", "-n", *args], check=True)


# Keep the original picture and all existing versions intact.
picture = DIST / "sunset-ridge-racing-trailer-1080p60.mp4"
wav = OUT / (NAME + ".wav")
export("-i", wav, "-c:a", "libmp3lame", "-q:a", "1", "-metadata", "title="+TITLE,
       OUT / (NAME + ".mp3"))
export("-i", picture, "-i", wav, "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy",
       "-c:a", "aac", "-b:a", "384k", "-movflags", "+faststart", "-metadata", "title="+TITLE,
       OUT / (NAME + "-1080p60.mp4"))
