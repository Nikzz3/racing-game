"""When cars go past the camera, read off the motion log: (seconds, metres, closing speed, side)."""
import json
from pathlib import Path

import numpy as np

LOG = Path(__file__).parent.parent / "dist/log"


def passes():
    found, start = [], 0
    for shot in json.loads((LOG / "order.json").read_text()):
        rows = json.loads((LOG / f"{shot['id']}.json").read_text())
        for car in range(len(rows[0]["cars"])):
            at = np.array([[*r["cars"][car][:2]] for r in rows]) - np.array([[r["eye"][0], r["eye"][2]] for r in rows])
            distance = np.hypot(*at.T)
            k = int(distance.argmin())
            # A pass comes near, was further away before it and moves across the lens.
            speed = np.abs(np.diff(distance)).max() * 60
            if 3 < k and distance[k] < 9 and distance[0] - distance[k] > 4 and speed > 6:
                fx, fz = rows[max(0, k - 6)]["forward"]
                side = np.sign(-at[max(0, k - 6)][0] * fz + at[max(0, k - 6)][1] * fx) or 1
                found.append((round(start + (k + 0.5) / 60, 3), round(float(distance[k]), 1), round(float(speed), 1), int(side), shot["id"], car))
        start += shot["frames"] / 60
    return found


if __name__ == "__main__":
    print(*passes(), sep="\n")
