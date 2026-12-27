"""Fit the drawn runs to the terrain, and measure how well they sit on it.

**Fitting** (`fit`, before grading, on the raw terrain). OSM maps most runs as loosely drawn
centrelines with no width, so a buffer at a default width per difficulty put run edges
off cliffs, down the banks grading cuts, and the line itself sometimes beside the bench
the lidar shows. Each groomed centreline (not bridges, areas or unprepared routes) is:

1. **Snapped** sideways within `REACH` m to skiable ground: a dynamic-programming fit of
   one lateral offset per station (`STEP` m apart) that trades the terrain's excess slope
   over what the run's difficulty allows (in a `BAND`-wide strip) against the distance
   from the mapped line (`PRIOR`) and its bends (`TURN_COST`; at most 2 m sideways per
   station, never past the centre of a bend toward its inside). Its ends stay where OSM
   has them, so junctions still meet. Where the mapped line is skiable it doesn't move.
2. **Given a corridor per side**: from the default half-width, cut back where the ground
   beside the run breaks away steeper than the run allows (`break_slope`: a cliff edge or
   a bank), and on a traverse to the bench grading will build (`MAX_BENCH` off the slope,
   the same rule as `grading.profile`), never under `MIN_HALF`. The corridor polygon is the
   run's shape for the overlay, lookup, markers, tree clearings and grading.

3. **Kept off forest**: WorldCover's tree cover costs too (`TREE_COST`), since a groomed
   run through a forest is its clearing; and it never moves nearer another mapped
   centreline (or a hairpin's next leg) than to where it was (`OWN_SHARE`).

What moved is synthetic, and recorded (`fit` stats in `manifest.validation.pisteFit`):
the mapped geometry stays the basis.

**Measuring** (`measure`).

The sim draws each run's edge as a luminous line at the overlay coverage's 0.5 contour
(`pistes-overlay.png`), on the final (graded) terrain. A groomed run sits on skiable
snow: an edge or a stretch of run on ground steeper than any groomed piste is a run drawn
in the wrong place (a loosely mapped OSM line, or a default width spilling over a cliff
or a bank). These checks measure that on the outputs alone, so before and after builds
compare like for like:

- `steepShare`: the share of groomed run coverage on ground steeper than `STEEP` (40°).
- `edgeSteep`: the share of the drawn edge (coverage 0.3-0.7) on ground steeper than
  `EDGE_STEEP` (35°) and `BREAK` (5°) steeper than the run's `LIMIT`: edges hanging off a
  cliff or down a bank.
- `overLimit`: the share of each run's coverage on ground steeper than its difficulty
  allows (`LIMIT`), coverage-weighted over every groomed run.

Run on a processed build: `uv run python -m ski_sim_pipeline.piste_fit data/processed/<id>`
(add `--worst N` to list the worst runs with a `?at=` pose for each).
"""

from __future__ import annotations

import json
import math
import sys
from pathlib import Path

import numpy as np
from PIL import Image

#: Ground steeper than this under a groomed run is almost certainly not the run (deg).
STEEP = 40.0
#: A drawn edge on ground steeper than this hangs off a cliff or down a bank (deg).
EDGE_STEEP = 35.0
#: Steepest ground a run of each difficulty plausibly covers (deg), by difficulty code
#: (0 none, 1 green .. 5 black). Generous: real blacks have short 35-40° pitches; this is
#: "clearly not the piste".
LIMIT = {0: 30.0, 1: 25.0, 2: 30.0, 3: 35.0, 4: 42.0, 5: 45.0, 6: 90.0}
#: An edge on ground this much steeper than the run's LIMIT is off its side (deg).
BREAK = 5.0


def slope_degrees(heights: np.ndarray, cell: float) -> np.ndarray:
    """Slope (deg) at every sample, central differences."""
    h = heights.astype(np.float64)
    gy, gx = np.gradient(h, cell)
    return np.degrees(np.arctan(np.sqrt(gx * gx + gy * gy))).astype(np.float32)


def measure(
    heights: np.ndarray,
    cell: float,
    coverage: np.ndarray,
    run_id: np.ndarray,
    difficulty: np.ndarray,
) -> dict:
    """Fit metrics for the drawn runs.

    `heights` is the final terrain, `coverage` (0..1) the groomed overlay coverage on the
    same grid, `run_id` the run index per sample (0 none) and `difficulty` the difficulty
    code by run index (-1 for runs not measured)."""
    slope = slope_degrees(heights, cell)
    measured = difficulty[run_id] >= 0
    cov = np.where(measured, coverage, 0.0)
    total = float(cov.sum())
    if total <= 0:
        return {"runs": 0}
    limit = np.array([LIMIT.get(int(d), 90.0) for d in np.maximum(difficulty, 0)], np.float32)
    over = slope > limit[run_id]
    edge = measured & (coverage > 0.3) & (coverage < 0.7)
    edge_n = int(edge.sum())
    per_run = {}
    ids = run_id[cov > 0]
    weights = cov[cov > 0]
    steep_w = (cov * (slope > STEEP))[cov > 0]
    over_w = (cov * over)[cov > 0]
    n = int(run_id.max()) + 1
    area = np.bincount(ids, weights, minlength=n)
    steep = np.bincount(ids, steep_w, minlength=n)
    overl = np.bincount(ids, over_w, minlength=n)
    edge_ids = run_id[edge]
    edge_all = np.bincount(edge_ids, minlength=n)
    edge_limit = np.array(
        [max(LIMIT.get(int(d), 90.0) + BREAK, EDGE_STEEP) for d in np.maximum(difficulty, 0)],
        np.float32,
    )
    edge_over = slope[edge] > edge_limit[run_id[edge]]
    edge_bad = np.bincount(edge_ids, weights=edge_over, minlength=n)
    for i in np.nonzero(area)[0]:
        per_run[int(i)] = {
            "area": float(area[i] * cell * cell),
            "steep": float(steep[i] * cell * cell),
            "over": float(overl[i] * cell * cell),
            "edge": int(edge_all[i]),
            "edgeSteep": int(edge_bad[i]),
        }
    return {
        "runs": len(per_run),
        "areaKm2": round(total * cell * cell / 1e6, 3),
        "steepShare": round(float((cov * (slope > STEEP)).sum()) / total, 4),
        "overLimit": round(float((cov * over).sum()) / total, 4),
        "edgeSteep": round(float(edge_over.sum()) / max(edge_n, 1), 4),
        "perRun": per_run,
    }


def summary(result: dict) -> dict:
    """The manifest's record: the totals, without the per-run breakdown."""
    return {k: v for k, v in result.items() if k != "perRun"}


# --- Fitting -----------------------------------------------------------------------------

STEP = 4.0  # station spacing along a centreline (m)
REACH = 24.0  # furthest a centreline is moved sideways (m)
LATERAL = 2.0  # lateral offset resolution (m); also the most it moves per station
BAND = 16.0  # width of the strip whose slope says whether an offset is skiable (m)
SLACK = 5.0  # slope (deg) over the run's limit that costs 1, as much as 2·PRIOR_SIGMA off
PRIOR_SIGMA = 12.0  # (m)
PRIOR = 0.25
TURN_COST = 0.05  # per LATERAL step between stations
#: Cost of a strip all in forest (WorldCover tree cover), as SLACK over the limit.
TREE_COST = 1.0
#: A line never moves to where another centreline is nearer than this share of the move.
OWN_SHARE = 0.75
MIN_HALF = 4.0  # narrowest half-width of a corridor (m), as grading's MIN_HALF_WIDTH
EDGE_MARGIN = 1.0  # the corridor reaches this far past the graded bench (m)
SIDE_STEP = 1.0  # sampling step walking out to an edge (m)
RISE = 12.0  # an edge is where the ground beside gets this much steeper than the run (deg)
EDGE_MIN = 30.0  # ... but ground gentler than this is never an edge (deg)
FIT_TYPES = ("downhill", "connection", "sled", "snow_park")


def break_slope(difficulty: int, centre: np.ndarray | float = 0.0) -> np.ndarray:
    """Ground steeper than this beside a run of `difficulty` is its edge (deg): RISE
    steeper than the run itself is there (`centre`), but at least EDGE_MIN and at most
    BREAK over what the difficulty allows (or EDGE_STEEP if that's more)."""
    top = max(LIMIT.get(difficulty, LIMIT[2]) + BREAK, EDGE_STEEP)
    return np.clip(np.asarray(centre, dtype=float) + RISE, EDGE_MIN, top)


def _frame(pts: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Smoothed unit tangents and left normals at each station."""
    tangent = np.gradient(pts, axis=0)
    if len(pts) >= 5:
        k = np.ones(5) / 5
        for c in (0, 1):
            padded = np.pad(tangent[:, c], 2, mode="edge")
            tangent[:, c] = np.convolve(padded, k, mode="valid")
    tangent /= np.maximum(np.linalg.norm(tangent, axis=1, keepdims=True), 1e-9)
    return tangent, np.column_stack([-tangent[:, 1], tangent[:, 0]])


def _stations(line) -> np.ndarray:
    n = max(int(math.ceil(line.length / STEP)), 1) + 1
    return np.array([line.interpolate(d).coords[0] for d in np.linspace(0, line.length, n)])


def _curvature(tangent: np.ndarray, step: float) -> np.ndarray:
    """Signed curvature (1/m, + turning left) at each station."""
    heading = np.unwrap(np.arctan2(tangent[:, 1], tangent[:, 0]))
    return np.gradient(heading, step)


def snap_offsets(
    pts: np.ndarray,
    normal: np.ndarray,
    curvature: np.ndarray,
    slope,
    limit: float,
    line=None,
    others=None,
    trees=None,
):
    """Lateral offset (m, + left) per station: the skiable line nearest the mapped one.
    It never moves nearer another mapped centreline (`others`), or another stretch of its
    own `line` (a hairpin's next leg), than to where it was: that's another run's snow."""
    import shapely

    offsets = np.arange(-REACH, REACH + LATERAL / 2, LATERAL)
    k = len(offsets)
    half_band = int(round(BAND / 2 / LATERAL))
    wide = np.arange(-REACH - half_band * LATERAL, REACH + (half_band + 0.5) * LATERAL, LATERAL)
    e = pts[:, 0:1] + normal[:, 0:1] * wide
    n = pts[:, 1:2] + normal[:, 1:2] * wide
    excess = (np.maximum(slope(e.ravel(), n.ravel()).reshape(e.shape) - limit, 0) / SLACK) ** 2
    # Mean excess over the band centred on each offset: any of it too steep counts.
    c = np.cumsum(np.pad(excess, ((0, 0), (1, 0))), axis=1)
    band = (c[:, 2 * half_band + 1 :] - c[:, : -2 * half_band - 1]) / (2 * half_band + 1)
    unary = band + PRIOR * (offsets / PRIOR_SIGMA) ** 2
    if trees is not None:
        # A groomed run through a forest is its clearing: forest cover (WorldCover) costs.
        cover = trees(e.ravel(), n.ravel()).reshape(e.shape)
        c = np.cumsum(np.pad(cover, ((0, 0), (1, 0))), axis=1)
        unary = unary + TREE_COST * (
            (c[:, 2 * half_band + 1 :] - c[:, : -2 * half_band - 1]) / (2 * half_band + 1)
        )
    # Never past the centre of a bend: the offset line would loop.
    inside = offsets[None, :] * curvature[:, None]
    unary = np.where(inside > 0.8, np.inf, unary)
    if line is not None:
        e = pts[:, 0:1] + normal[:, 0:1] * offsets
        n = pts[:, 1:2] + normal[:, 1:2] * offsets
        cand = shapely.points(e.ravel(), n.ravel())
        reach = np.abs(np.broadcast_to(offsets, e.shape)).ravel()
        taken = np.zeros(cand.shape, dtype=bool)
        if others is not None and not others.is_empty:
            taken |= shapely.distance(others, cand) < OWN_SHARE * reach
        # Nearer another stretch of its own line (further along it than it is out).
        along = np.repeat(np.linspace(0, line.length, len(pts)), k)
        elsewhere = np.abs(shapely.line_locate_point(line, cand) - along) > reach + 2 * STEP
        taken |= elsewhere & (shapely.distance(line, cand) < OWN_SHARE * reach)
        unary = np.where(taken.reshape(e.shape), np.inf, unary)
    mid = k // 2
    unary[0, :] = np.inf
    unary[-1, :] = np.inf
    unary[0, mid] = unary[-1, mid] = 0.0
    # Viterbi: one lateral step at most between stations.
    cost = unary[0].copy()
    back = np.zeros((len(pts), k), dtype=np.int8)
    for i in range(1, len(pts)):
        stay = cost
        left = np.concatenate([[np.inf], cost[:-1]]) + TURN_COST  # from k-1
        right = np.concatenate([cost[1:], [np.inf]]) + TURN_COST  # from k+1
        choice = np.argmin(np.stack([stay, left, right]), axis=0)
        best = np.choose(choice, [stay, left, right])
        back[i] = np.array([0, -1, 1], dtype=np.int8)[choice]
        cost = best + unary[i]
    path = np.empty(len(pts), dtype=int)
    path[-1] = mid
    for i in range(len(pts) - 1, 0, -1):
        path[i - 1] = path[i] + back[i, path[i]]
    return offsets[path]


def side_halves(
    pts, normal, full: float, difficulty: int, slope, ground, bench: bool
) -> tuple[np.ndarray, np.ndarray]:
    """Half-width left and right of each station: out to `full`, short of where the ground
    breaks away (`break_slope`), and on a traverse to grading's bench plus EDGE_MARGIN."""
    from .grading import MAX_BENCH, MAX_CROSS

    # The run's own slope along it (a strip of MIN_HALF either side, smoothed).
    across = np.linspace(-MIN_HALF, MIN_HALF, 5)
    e = pts[:, 0:1] + normal[:, 0:1] * across
    n = pts[:, 1:2] + normal[:, 1:2] * across
    centre = _running(slope(e.ravel(), n.ravel()).reshape(e.shape).mean(axis=1), 9, np.median)
    steep = break_slope(difficulty, centre)[:, None]
    d = np.arange(SIDE_STEP, full + SIDE_STEP / 2, SIDE_STEP)
    halves = []
    for sign in (1, -1):
        e = pts[:, 0:1] + sign * normal[:, 0:1] * d
        n = pts[:, 1:2] + sign * normal[:, 1:2] * d
        s = slope(e.ravel(), n.ravel()).reshape(e.shape) > steep
        s[:, : int(MIN_HALF / SIDE_STEP) - 1] = False
        first = np.where(s.any(axis=1), np.argmax(s, axis=1), len(d))
        halves.append(np.where(first < len(d), d[np.minimum(first, len(d) - 1)] - SIDE_STEP, full))
    left, right = (np.clip(h, MIN_HALF, full) for h in halves)
    if bench:
        # The bench grading builds on a traverse (grading.profile's rule): cross-slope over
        # the corridor, its excess over the run's limit, MAX_BENCH off the slope at the edge.
        unit = np.linspace(-1, 1, 9)
        off = np.where(unit[None, :] >= 0, unit * left[:, None], unit * right[:, None])
        e = pts[:, 0:1] + normal[:, 0:1] * off
        n = pts[:, 1:2] + normal[:, 1:2] * off
        h = ground(e.ravel(), n.ravel()).reshape(e.shape)
        rel = off - off.mean(axis=1, keepdims=True)
        cross = ((h - h.mean(axis=1, keepdims=True)) * rel).sum(axis=1) / np.maximum(
            (rel**2).sum(axis=1), 1e-9
        )
        cross = _running(cross, 5, np.mean)
        tan_max = math.tan(math.radians(MAX_CROSS.get(difficulty, MAX_CROSS[2])))
        excess = np.maximum(np.abs(cross) - tan_max, 1e-6)
        limit = MAX_BENCH / excess + EDGE_MARGIN
        left, right = np.minimum(left, limit), np.minimum(right, limit)
    # Smooth: no edge pokes out between two cut-back stations, then ease along the run.
    left = _running(_running(left, 3, np.min), 5, np.mean)
    right = _running(_running(right, 3, np.min), 5, np.mean)
    return np.clip(left, MIN_HALF, full), np.clip(right, MIN_HALF, full)


def _running(x: np.ndarray, k: int, fn) -> np.ndarray:
    if len(x) < k:
        return x.copy()
    pad = k // 2
    padded = np.pad(x, pad, mode="edge")
    windows = np.lib.stride_tricks.sliding_window_view(padded, k)
    return fn(windows, axis=1)


def corridor_polygon(pts: np.ndarray, normal: np.ndarray, left, right):
    """The run's shape: quads between stations, round at the ends like a buffer's cap."""
    from shapely import convex_hull, multipoints, union_all
    from shapely.geometry import Point

    a = pts + normal * left[:, None]
    b = pts - normal * right[:, None]
    quads = np.stack([a[:-1], a[1:], b[1:], b[:-1]], axis=1)
    pieces = list(convex_hull(multipoints(quads)))
    pieces.append(Point(pts[0]).buffer(min(left[0], right[0])))
    pieces.append(Point(pts[-1]).buffer(min(left[-1], right[-1])))
    return union_all(pieces).buffer(0)


def fit_line(
    line,
    width: float,
    difficulty: int,
    ground,
    slope,
    snap=True,
    bench=True,
    others=None,
    trees=None,
):
    """(fitted line, corridor polygon, stats) for one centreline; `others`: the mapped
    centrelines near it (it won't move onto them)."""
    from shapely.geometry import LineString

    pts = _stations(line)
    limit = LIMIT.get(difficulty, LIMIT[2])
    shift = np.zeros(len(pts))
    if snap and len(pts) >= 6:
        tangent, normal = _frame(pts)
        shift = snap_offsets(
            pts,
            normal,
            _curvature(tangent, line.length / (len(pts) - 1)),
            slope,
            limit,
            line,
            others,
            trees,
        )
        shift = _running(shift, 3, np.mean)
        shift[0] = shift[-1] = 0.0
        if np.abs(shift).max() >= LATERAL / 2:
            pts = pts + normal * shift[:, None]
    fitted = LineString(pts).simplify(0.3) if np.abs(shift).max() >= LATERAL / 2 else line
    tangent, normal = _frame(pts)
    left, right = side_halves(pts, normal, width / 2, difficulty, slope, ground, bench)
    polygon = corridor_polygon(pts, normal, left, right)
    return (
        fitted,
        polygon,
        {
            "length": float(line.length),
            "shifted": float(STEP * (np.abs(shift) >= 4).sum()),
            "maxShift": float(np.abs(shift).max()),
            "narrowed": float(STEP * ((left + right) < 0.75 * width).sum()),
        },
    )


def fit(
    pistes: list[dict], shapes: list[tuple], ground, slope, trees=None
) -> tuple[list[tuple], dict]:
    """Fit every groomed centreline (see the module notes): replaces the line in its piste
    record (`lines`, `lit`) and its buffered shape with the corridor. Returns (shapes, stats)."""
    from shapely import STRtree, union_all

    from .pistes import width_of

    lines = [line for _, _, is_area, line in shapes if not is_area and line is not None]
    tree = STRtree(lines)
    out = []
    total = {"lines": 0, "km": 0.0, "shiftedKm": 0.0, "narrowedKm": 0.0, "maxShift": 0.0}
    for idx, geom, is_area, line in shapes:
        piste = pistes[idx - 1]
        if (
            is_area
            or line is None
            or not piste["groomed"]
            or piste.get("type", "downhill") not in FIT_TYPES
            or any(b is line for b in piste.get("bridges", []))
        ):
            out.append((idx, geom, is_area, line))
            continue
        difficulty = piste["difficulty"] or 2
        near = [lines[i] for i in tree.query(line.buffer(REACH + STEP)) if lines[i] is not line]
        others = union_all(near) if near else None
        fitted, polygon, st = fit_line(
            line, width_of(piste), difficulty, ground, slope, others=others, trees=trees
        )
        for key in ("lines", "lit"):
            piste[key] = [fitted if g is line else g for g in piste.get(key, [])]
        out.append((idx, polygon, False, fitted))
        total["lines"] += 1
        total["km"] += st["length"] / 1000
        total["shiftedKm"] += st["shifted"] / 1000
        total["narrowedKm"] += st["narrowed"] / 1000
        total["maxShift"] = max(total["maxShift"], st["maxShift"])
    return out, {k: round(v, 2) if isinstance(v, float) else v for k, v in total.items()}


def corridors(shapes: list[tuple]) -> dict:
    """Piste index -> the union of its centreline shapes (what grading benches)."""
    from shapely import union_all

    parts: dict[int, list] = {}
    for idx, geom, is_area, line in shapes:
        if not is_area and line is not None:
            parts.setdefault(idx, []).append(geom)
    return {idx: union_all(g) for idx, g in parts.items()}


# --- Reading a processed build ------------------------------------------------------------


def _resample_nearest(a: np.ndarray, src_cell: float, dst_cell: float, shape) -> np.ndarray:
    rows = np.minimum(np.round(np.arange(shape[0]) * dst_cell / src_cell).astype(int), len(a) - 1)
    cols = np.minimum(
        np.round(np.arange(shape[1]) * dst_cell / src_cell).astype(int), a.shape[1] - 1
    )
    return a[rows][:, cols]


def _groomed_alpha(overlay: Image.Image, ungroomed: Image.Image | None) -> np.ndarray:
    alpha = np.asarray(overlay.convert("RGBA"))[..., 3].astype(np.float32) / 255
    if ungroomed is not None:
        ung = np.asarray(ungroomed.convert("L")).astype(np.float32) / 255
        alpha = np.clip(alpha - ung, 0, 1)
    return alpha


def _ids(lookup: Image.Image) -> np.ndarray:
    rgb = np.asarray(lookup.convert("RGB"))
    return rgb[..., 0].astype(np.int32) | (rgb[..., 1].astype(np.int32) << 8)


def measure_images(
    heights: np.ndarray,
    cell: float,
    overlay: Image.Image,
    ungroomed: Image.Image | None,
    lookup: Image.Image,
    records: list[dict],
    overlay_cell: float,
    lookup_cell: float,
) -> dict:
    """`measure` for a build's terrain (`cell` m) and piste images and records. It runs
    on the overlay's grid (older builds' may be coarser than the terrain's), with the
    terrain and run ids resampled onto it."""
    alpha = _groomed_alpha(overlay, ungroomed)
    shape = alpha.shape
    if overlay_cell != cell:
        heights = _resample_nearest(heights, cell, overlay_cell, shape)
    ids = _ids(lookup)
    run_id = _resample_nearest(ids, lookup_cell, overlay_cell, shape)
    n = max([r["index"] for r in records] + [int(run_id.max())]) + 1
    difficulty = np.full(n, -1, dtype=np.int32)
    for r in records:
        if r.get("groomed") and r.get("type", "downhill") in ("downhill", "connection"):
            difficulty[r["index"]] = r["difficulty"]
    return measure(heights, overlay_cell, alpha, run_id, difficulty)


def measure_build(resort: Path) -> tuple[dict, dict, list[dict]]:
    """`measure` on a processed build (its manifest, terrain and piste files)."""
    manifest = json.loads((resort / "manifest.json").read_text())
    near = manifest["terrain"]["near"]
    raw = np.fromfile(resort / near["file"], dtype="<u2").reshape(near["height"], near["width"])
    heights = raw.astype(np.float32) * near["heightScale"] + near["heightOffset"]
    p = manifest["pistes"]
    ung = resort / p.get("ungroomed", {}).get("file", "pistes-ungroomed.png")
    records = json.loads((resort / p["file"]).read_text())["pistes"]
    result = measure_images(
        heights,
        near["cellSize"],
        Image.open(resort / p["overlay"]["file"]),
        Image.open(ung) if ung.exists() else None,
        Image.open(resort / p["lookup"]["file"]),
        records,
        p["overlay"]["cellSize"],
        p["lookup"]["cellSize"],
    )
    return manifest, result, records


def _pose(manifest: dict, east: float, north: float, ground: float) -> str:
    from pyproj import Transformer

    t = Transformer.from_crs(manifest["projection"], "EPSG:4326", always_xy=True)
    lon, lat = t.transform(east, north)
    return f"{lat:.5f},{lon:.5f},{ground + 120:.0f}"


def main(argv: list[str]) -> None:
    worst = 0
    if "--worst" in argv:
        i = argv.index("--worst")
        worst = int(argv[i + 1])
        argv = argv[:i] + argv[i + 2 :]
    resort = Path(argv[0])
    manifest, result, records = measure_build(resort)
    print(json.dumps({"resort": resort.name, **summary(result)}))
    if not worst:
        return
    by_index = {r["index"]: r for r in records}
    rows = []
    for i, m in result["perRun"].items():
        if m["area"] < 2000:
            continue
        rows.append((m["over"], i, m))
    rows.sort(reverse=True)
    for over, i, m in rows[:worst]:
        r = by_index.get(i, {})
        label = r.get("label", {})
        print(
            f"{over:8.0f} m2 over  {m['over'] / m['area']:5.1%}  edge {m['edgeSteep']}/{m['edge']}"
            f"  #{i} {r.get('name')} d{r.get('difficulty')}  at="
            + (
                _pose(manifest, label["east"], label["north"], r["top"]["ground"] - 200)
                if label
                else "?"
            )
        )


if __name__ == "__main__":
    main(sys.argv[1:])
