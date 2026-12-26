"""Run with python -m unittest discover -s trailer. No media tools are run."""
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import assemble


class Production(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.root = root
        for folder in ("cut", "shots", "hud/test"):
            (root / folder).mkdir(parents=True)
        (root / "shots/test.mkv").touch()
        self.shot = {"id": "test", "frames": 60, "hud": True}
        self.pngs = [root / f"hud/test/{i:04d}.png" for i in range(60)]
        self.enterContext(patch.object(assemble, "dist", root))
        self.encode = self.enterContext(patch.object(assemble, "ffmpeg", side_effect=lambda *a: a[-1].touch()))
        self.count = self.enterContext(patch.object(assemble, "frame_count", return_value=60))

    def test_short_and_gapped_hud(self):
        for png in self.pngs[:12]:
            png.touch()
        with self.assertRaises(FileNotFoundError):
            assemble.cut(self.shot)
        for png in self.pngs[13:]:
            png.touch()
        with self.assertRaises(FileNotFoundError):
            assemble.cut(self.shot)
        self.encode.assert_not_called()

    def test_short_source_or_output_preserves_prior_cut(self):
        target = self.root / "cut/test.mp4"
        target.write_bytes(b"previous")
        for counts in [[59], [60, 12]]:
            self.count.side_effect = counts
            with self.assertRaises(ValueError):
                assemble.cut(dict(self.shot, hud=False))
            self.assertEqual(target.read_bytes(), b"previous")

    def test_cache_requires_matching_manifest_and_files(self):
        for png in self.pngs:
            png.touch()
        assemble.cut(self.shot)
        assemble.cut(self.shot)
        self.assertEqual(self.encode.call_count, 1)
        for hud in (False, True):
            assemble.cut(dict(self.shot, hud=hud))
        self.count.side_effect = [60, 55]
        assemble.cut(dict(self.shot, frames=55))
        self.assertEqual(self.encode.call_count, 4)
        self.pngs[1].rename(self.root / "moved")
        with self.assertRaises(FileNotFoundError):
            assemble.cut(dict(self.shot, frames=55))

    def test_queue(self):
        shutil.copy(Path(__file__).with_name("produce.sh"), self.root)
        for name, body in {
            "flock": "exit 0", "sleep": "exit 0",
            "nice": 'echo "$6" >>calls; if [ "$6" = hud ]; then exit "$HUD"; fi; test "$(wc -l <calls)" -ge "$PASS"',
        }.items():
            script = self.root / name
            script.write_text("#!/bin/sh\n" + body)
            script.chmod(0o755)
        for success, hud, expected in [(7, 0, 1), (6, 0, 0), (1, 9, 9)]:
            calls = self.root / "calls"
            calls.write_text("")
            env = dict(os.environ, PATH=f"{self.root}:{os.environ['PATH']}", PASS=str(success), HUD=str(hud))
            run = subprocess.run(["bash", "produce.sh"], env=env, cwd=self.root, capture_output=True)
            self.assertEqual(run.returncode, expected)
            self.assertEqual(calls.read_text().splitlines(), ["video"] * min(success, 6) + ["hud"] * (success <= 6))
