"""Cuts the rendered shots, HUD overlays and score into the finished trailer: python assemble.py [out.mp4]"""
import json
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

dist = Path(__file__).parent.resolve() / "dist"


def ffmpeg(*args):
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", *map(str, args)], check=True)


def frame_count(path):
    return int(subprocess.check_output([
        "ffprobe", "-v", "error", "-select_streams", "v:0", "-count_frames",
        "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", str(path),
    ], text=True))


def identity(path):
    stat = path.stat()
    return [path.name, stat.st_size, stat.st_mtime_ns, stat.st_ino]


def cut(shot):
    """Encodes one shot, HUD included, reusing only a verified cut with unchanged inputs."""
    source, hud, target = dist / f"shots/{shot['id']}.mkv", dist / f"hud/{shot['id']}", dist / f"cut/{shot['id']}.mp4"
    frames = shot["frames"]
    overlays = [hud / f"{i:04d}.png" for i in range(frames)] if shot["hud"] else []
    key = [frames, shot["hud"], identity(source), [identity(p) for p in overlays]]
    metadata = target.with_suffix(".json")
    if target.is_file() and metadata.is_file():
        if metadata.read_text() == json.dumps([key, identity(target)]):
            return target
    if frame_count(source) < frames:
        raise ValueError(f"{source}: expected at least {frames} frames")
    inputs, graph = ["-i", source], "[0:v]format=yuv420p[v]"
    if shot["hud"]:
        inputs += ["-framerate", 60, "-i", hud / "%04d.png"]
        graph = ("[1:v]scale=out_color_matrix=bt709:out_range=tv,format=yuva444p[h];"
                 "[0:v][h]overlay=format=yuv444:shortest=1,format=yuv420p[v]")
    partial = target.with_name(f"partial-{target.name}")
    ffmpeg(*inputs, "-filter_complex", graph, "-map", "[v]", "-frames:v", shot["frames"], "-c:v", "libx264", "-preset", "medium",
           "-crf", 15, "-profile:v", "high", "-level", "4.2", "-bf", 2, "-g", 30, "-threads", 3, "-video_track_timescale", 60000,
           "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv", partial)
    if frame_count(partial) != frames:
        raise ValueError(f"{partial}: expected {frames} frames")
    partial.replace(target)
    metadata.write_text(json.dumps([key, identity(target)]))
    return target


def main():
    order = json.loads((dist / "log/order.json").read_text())
    out = Path(sys.argv[1]) if len(sys.argv) > 1 else dist / "sunset-ridge-racing-trailer-1080p60.mp4"
    mix = dist / "audio/mix.wav"
    (dist / "cut").mkdir(exist_ok=True)
    with ThreadPoolExecutor(3) as pool:
        cuts = list(pool.map(cut, order))
    (dist / "cut/list.txt").write_text("".join(f"file '{c}'\n" for c in cuts))

    # Static gain to YouTube's -14 LUFS, so the score keeps its dynamics.
    meter = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", mix, "-af", "ebur128=framelog=quiet", "-f", "null", "-"],
                           capture_output=True, text=True).stderr
    gain = -14 - float(meter.rsplit(" I:", 1)[1].split()[0])
    ffmpeg("-f", "concat", "-safe", 0, "-i", dist / "cut/list.txt", "-i", mix, "-map", "0:v", "-map", "1:a", "-c:v", "copy",
           "-af", f"volume={gain:.2f}dB", "-c:a", "aac", "-b:a", "384k", "-ar", 48000, "-movflags", "+faststart",
           "-metadata", "title=Sunset Ridge Racing", out)
    print(out)


if __name__ == "__main__":
    main()
