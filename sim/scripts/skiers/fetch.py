"""Download the MakeHuman community clothes the skiers wear (sources.json) into the raw cache
(data/raw/makehuman/clothes/<name>/, kept forever like every other source) and install them
into MPFB's user data, where build-skier.py finds them.

    python3 sim/scripts/skiers/fetch.py
"""

import json
import os
import shutil
import sys
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
CACHE = REPO / "data" / "raw" / "makehuman" / "clothes"
MPFB_DATA = Path(
    os.environ.get(
        "MPFB_DATA",
        Path.home()
        / "Library/Application Support/Blender/5.2/extensions/.user/user_default/mpfb/data",
    )
)
UA = {"User-Agent": "ski-sim-skier-build (+https://github.com/TomWhitticase/ski-sim)"}


def main() -> None:
    sources = json.loads((HERE / "sources.json").read_text())
    for asset in sources["assets"]:
        files = asset["files"]
        if "mhclo" not in files:
            continue  # the system assets pack: installed with MPFB
        name = Path(files["mhclo"]).stem
        folder = CACHE / name
        folder.mkdir(parents=True, exist_ok=True)
        for url in files.values():
            out = folder / Path(url).name
            if out.exists() and out.stat().st_size > 0:
                continue
            print("fetch", url, file=sys.stderr)
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=120) as r:
                data = r.read()
            tmp = out.with_suffix(out.suffix + ".part")
            tmp.write_bytes(data)
            tmp.replace(out)
        target = MPFB_DATA / "clothes" / name
        if not target.exists():
            shutil.copytree(folder, target)
            print("installed", target, file=sys.stderr)


if __name__ == "__main__":
    main()
