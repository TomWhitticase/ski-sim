"""Lifts and buildings from OSM, placed on the terrain in the local frame.

Lift geometry: OSM gives the lift line with stations at the ends and (usually) towers as
intermediate nodes. Where the straight cable between supports would come too close to
the ground, or a span is implausibly long, we insert synthetic towers and flag them as
such so they can be told apart from surveyed ones.

Building heights: OSM rarely tags them here, so most come from a footprint-size estimate
(flagged via `heightSource`).
"""

from __future__ import annotations

import logging
import math
import re
from collections.abc import Callable
from dataclasses import dataclass

import numpy as np
from shapely.geometry import LineString, Point, Polygon
from shapely.ops import split

from . import rope
from .config import Area, Extent
from .frame import LocalFrame
from .territory import lift_is_ours

log = logging.getLogger(__name__)

# (east, north) arrays -> ground height arrays
GroundSampler = Callable[[np.ndarray, np.ndarray], np.ndarray]


@dataclass(frozen=True)
class LiftProfile:
    tower_height: float  # cable height above ground at a tower
    station_height: float  # cable height above ground at a station
    min_clearance: float  # minimum cable height above the ground under either track
    max_span: float  # longest plausible distance between supports
    gauge: float  # distance between the up and down cables
    #: Rope tension over weight per metre, H / w (m): a span of plan length L sags
    #: L² / (8 · catenary) mid-span (`rope.py`). Cable car track ropes are tensioned
    #: hardest, but their spans are so long they sag most in metres.
    catenary: float
    #: The largest carrier of the type, as the sim draws it (`carrier_clearance.carrier`
    #: has the exact one per lift): underside below the rope, half its length along the
    #: line, half its width across, and its clearance over the ground out on the line
    #: (m). None for drags: their riders are on the snow.
    carrier: tuple[float, float, float, float] | None = None


_DRAG = LiftProfile(6, 4, 2.5, 120, 2.5, 2000)
_GONDOLA_CARRIER = (4.43, 1.1, 1.0, 1.0)
LIFT_PROFILES = {
    # ~31 m over a 1 km span (3.1%), ~125 m over 2 km.
    "cable_car": LiftProfile(25, 8, 15, 3000, 8, 4000, (7.53, 3.6, 2.0, 1.0)),
    # Rope to ground: a chair's skis hang ~3.4 m below the rope and a gondola cabin's
    # floor ~5.7 m, so these leave ~3.5 m under them (real lines run higher over pistes).
    # Sag: gondolas ~1.8% over 200 m, ~3.6% over 400 m; chairs ~1.1% over 100 m, ~3.4%
    # over 300 m.
    "gondola": LiftProfile(14, 6, 9, 400, 6, 1400, _GONDOLA_CARRIER),
    "mixed_lift": LiftProfile(13, 6, 9, 350, 6, 1400, _GONDOLA_CARRIER),
    "chair_lift": LiftProfile(11, 5, 7, 300, 5, 1100, (2.85, 1.0, 1.6, 0.5)),
    "drag_lift": _DRAG,
    "t-bar": _DRAG,
    "j-bar": _DRAG,
    "platter": _DRAG,
    "rope_tow": LiftProfile(1.5, 1.5, 0.5, 60, 1, 2000),
}

SKIPPED_BUILDING_TYPES = {"ruins", "roof", "construction"}
BUILDING_TYPE_HEIGHTS = {
    "church": 14.0,
    "chapel": 7.0,
    "garage": 3.0,
    "service": 4.0,
    "hangar": 8.0,
}
STATION_BUILDING_HEIGHT = 8.0
STATION_MATCH_DISTANCE = 15.0
# Shorter ways are mapped station pieces (e.g. a turn at an angle station), not lifts.
MIN_LIFT_LENGTH = 40.0
CABLE_SAMPLE_STEP = 4.0
#: Closest two towers may stand (m).
MIN_TOWER_SPACING = 10.0
#: Tallest buildable tower, as a multiple of the type's standard height (`approach.py`).
MAX_TOWER_FACTOR = 2.6


def _project(frame: LocalFrame, geometry: list[dict]) -> np.ndarray:
    lons = np.array([p["lon"] for p in geometry])
    lats = np.array([p["lat"] for p in geometry])
    return np.column_stack(frame.to_local(lons, lats))


def _inside(extent: Extent, points: np.ndarray) -> bool:
    e, n = points[:, 0], points[:, 1]
    return bool(
        (e >= extent.west).all()
        and (e <= extent.east).all()
        and (n >= extent.south).all()
        and (n <= extent.north).all()
    )


# --- Lifts -------------------------------------------------------------------------------


def _support(east: float, north: float, ground: float, height: float, kind: str) -> dict:
    return {"east": east, "north": north, "ground": ground, "top": ground + height, "kind": kind}


def _fill_span(
    a: dict,
    b: dict,
    ground: GroundSampler,
    profile: LiftProfile,
    depth: int = 0,
    station_gap: float = 0.0,
    carrier_from: float = 0.0,
):
    """Synthetic towers needed between supports a and b (recursively). None go within
    `station_gap` of a station's exit (the approach's MIN_GAP), and the carriers' own
    clearance only counts from `carrier_from` m out: closer in, a tower would kink the
    rope out of the station, and `carrier_clearance.notch` cuts the ground instead."""
    from .carrier_clearance import PLATFORM_RUN

    span = math.hypot(b["east"] - a["east"], b["north"] - a["north"])
    if depth > 12 or span < 2 * CABLE_SAMPLE_STEP:
        return []
    t = np.linspace(0, 1, max(int(span / CABLE_SAMPLE_STEP), 2) + 1)[1:-1]
    east = a["east"] + (b["east"] - a["east"]) * t
    north = a["north"] + (b["north"] - a["north"]) * t
    # The rope sags between supports (`rope.py`): its low point mid-span sets the need.
    cable = np.array([rope.at(a, b, float(x), profile.catenary) for x in t])
    # The carriers ride gauge/2 either side of the line: on a side slope the ground under
    # the uphill track is higher than under the centre, so take the highest of the three.
    ax, ay = -(b["north"] - a["north"]) / span, (b["east"] - a["east"]) / span
    half = profile.gauge / 2
    under = np.maximum.reduce([ground(east + ax * o, north + ay * o) for o in (-half, 0.0, half)])
    # The rope comes down to a station's platform, so near one the clearance needed
    # tapers to the supports' own heights; elsewhere it's the profile's minimum. The
    # taper follows the rope's sag (down to the lower support's own clearance), or a low
    # support would sprout a tower right beside it.
    ends = np.array([a["top"] - a["ground"], b["top"] - b["ground"]])
    taper = ends[0] + (ends[1] - ends[0]) * t
    sagged = a["top"] + (b["top"] - a["top"]) * t - cable
    needed = np.minimum(profile.min_clearance, np.maximum(taper - sagged, ends.min()))
    # Inside a hall the rope runs level over the station's own pad: not a span to check.
    start, end, _ = rope.free_span(a, b)
    d = t * span
    if profile.carrier:
        # Whatever the taper, the carrier itself clears the ground (`carrier_clearance`):
        # its underside by its margin out on the line, tapering to the platform at a hall's
        # exit, over the highest ground under its whole length and width.
        drop, length, width, margin = profile.carrier
        ux, uy = ay, -ax
        footprint = np.maximum.reduce(
            [
                ground(east + ax * o + ux * f, north + ay * o + uy * f)
                for o in (-half - width, -half, 0.0, half, half + width)
                for f in (-length, 0.0, length)
            ]
        )
        exit_d = np.full(t.shape, np.inf)
        if a.get("exit"):
            exit_d = np.minimum(exit_d, d - start)
        if b.get("exit"):
            exit_d = np.minimum(exit_d, end - d)
        floor = drop + margin * np.clip(exit_d / PLATFORM_RUN, 0, 1) + footprint - under
        needed = np.where(exit_d >= carrier_from, np.maximum(needed, floor), needed)
    shortfall = needed - (cable - under)
    shortfall[(d < start) | (d > end)] = -1.0
    # Never two towers closer than MIN_TOWER_SPACING: what's short right beside one is
    # that tower's height to fix, not a stub next to it.
    if a.get("kind") != "station":
        shortfall[d < MIN_TOWER_SPACING] = -1.0
    if b.get("kind") != "station":
        shortfall[d > span - MIN_TOWER_SPACING] = -1.0
    if station_gap > 0:
        if a.get("kind") == "station":
            shortfall[d < start + station_gap] = -1.0
        if b.get("kind") == "station":
            shortfall[d > end - station_gap] = -1.0

    worst = int(np.argmax(shortfall))
    e, n = float(east[worst]), float(north[worst])
    g = float(ground(np.array([e]), np.array([n]))[0])
    if shortfall[worst] <= 1e-6:
        if span <= profile.max_span:
            return []
        worst = len(t) // 2  # too long a span: split in the middle
        e, n = float(east[worst]), float(north[worst])
        g = float(ground(np.array([e]), np.array([n]))[0])
        height = profile.tower_height
    else:
        # Tall enough for the worst point it's there for (the uphill track on a side
        # slope stands higher than the centre), within buildable towers.
        height = min(
            max(profile.tower_height, float(under[worst] + needed[worst]) - g + 0.5),
            profile.tower_height * MAX_TOWER_FACTOR,
        )
    tower = _support(e, n, g, height, "synthetic-tower")
    return (
        _fill_span(a, tower, ground, profile, depth + 1, station_gap, carrier_from)
        + [tower]
        + _fill_span(tower, b, ground, profile, depth + 1, station_gap, carrier_from)
    )


def place_supports(points: np.ndarray, ground: GroundSampler, profile: LiftProfile) -> list[dict]:
    """Stations at the ends, OSM nodes as towers, plus synthetic towers for clearance."""
    heights = ground(points[:, 0], points[:, 1])
    last = len(points) - 1
    surveyed = [
        _support(
            float(e),
            float(n),
            float(g),
            profile.station_height if i in (0, last) else profile.tower_height,
            "station" if i in (0, last) else "tower",
        )
        for i, ((e, n), g) in enumerate(zip(points, heights, strict=True))
    ]
    supports = [surveyed[0]]
    for a, b in zip(surveyed, surveyed[1:], strict=False):
        supports += _fill_span(a, b, ground, profile)
        supports.append(b)
    return supports


def extract_lifts(
    elements: list[dict],
    frame: LocalFrame,
    extent: Extent,
    ground: GroundSampler,
    station_footprints: list[Polygon],
    area: Area | None = None,
) -> list[dict]:
    """Lifts inside the terrain `extent`; with an `area` (the resort's own bounds), only
    those with a station in it, so a neighbouring resort's lifts at the edge are left out.
    A `Territory` area also drops lifts with a station on a neighbour's ground."""
    lifts = []
    for el in elements:
        tags = el.get("tags", {})
        kind = tags.get("aerialway")
        profile = LIFT_PROFILES.get(kind or "")
        if el["type"] != "way" or profile is None or len(el.get("geometry", [])) < 2:
            continue
        # A closed ring is a station outline mistagged as the lift, not a cable line.
        if el["geometry"][0] == el["geometry"][-1]:
            log.info("Skipping lift %s (%s): closed way", tags.get("name"), el["id"])
            continue
        points = _project(frame, el["geometry"])
        if not _inside(extent, points):
            log.info("Skipping lift %s (%s): outside terrain extent", tags.get("name"), el["id"])
            continue
        ends = [tuple(p) for p in points[[0, -1]]]
        if area is not None and not lift_is_ours(ends, area):
            log.info("Skipping lift %s (%s): not the resort's", tags.get("name"), el["id"])
            continue
        length = float(np.sum(np.hypot(*np.diff(points, axis=0).T)))
        if length < MIN_LIFT_LENGTH:
            log.info("Skipping lift %s (%s): %.0f m long", tags.get("name"), el["id"], length)
            continue
        # Orient bottom -> top so the first support is always the lower station.
        ends = ground(points[[0, -1], 0], points[[0, -1], 1])
        if ends[0] > ends[1]:
            points = points[::-1]

        supports = place_supports(points, ground, profile)
        for s in (supports[0], supports[-1]):
            p = Point(s["east"], s["north"])
            s["stationBuilding"] = any(
                fp.distance(p) <= STATION_MATCH_DISTANCE for fp in station_footprints
            )

        lifts.append(
            {
                "id": el["id"],
                "name": display_name(tags),
                "type": kind,
                "gauge": profile.gauge,
                "catenary": profile.catenary,
                "length": round(length, 1),
                "vertical": round(supports[-1]["ground"] - supports[0]["ground"], 1),
                "supports": [_round(s) for s in supports],
                **lift_specs(tags),
            }
        )
    return lifts


def parse_duration(value: str | None) -> float | None:
    """OSM aerialway:duration in seconds. Bare numbers are minutes; "mm:ss" or
    "hh:mm:ss" are clock style."""
    if not value:
        return None
    value = value.strip()
    try:
        if ":" in value:
            parts = [float(p) for p in value.split(":")]
            seconds = 0.0
            for part in parts:
                seconds = seconds * 60 + part
            return seconds
        return float(value.replace(",", ".")) * 60
    except ValueError:
        return None


def lift_specs(tags: dict) -> dict:
    """Published operating specs from OSM, where tagged (None otherwise)."""

    def number(key: str) -> float | None:
        try:
            return float(tags[key].replace(",", "."))
        except (KeyError, ValueError):
            return None

    occupancy = number("aerialway:occupancy")
    return {
        "occupancy": int(occupancy) if occupancy else None,
        "capacity": number("aerialway:capacity"),
        "duration": parse_duration(tags.get("aerialway:duration")),
        "bubble": tags.get("aerialway:bubble") == "yes",
    }


# --- Buildings ---------------------------------------------------------------------------


def _parse_metres(value: str | None) -> float | None:
    if not value:
        return None
    match = re.match(r"^\s*([0-9]+(?:[.,][0-9]+)?)\s*(m)?\s*$", value)
    return float(match.group(1).replace(",", ".")) if match else None


def estimate_height(tags: dict, area: float) -> tuple[float, str]:
    """Building height in metres and where it came from."""
    if (h := _parse_metres(tags.get("height"))) is not None:
        return h, "osm-height"
    if (levels := _parse_metres(tags.get("building:levels"))) is not None:
        return levels * 3.0 + 1.5, "osm-levels"
    # A station building is low whatever its footprint: Caron's 1,800 m² station would
    # otherwise come out five storeys tall. Most are `building=yes` as well.
    if tags.get("aerialway") == "station" or ("aerialway" in tags and "building" not in tags):
        return STATION_BUILDING_HEIGHT, "estimate"
    kind = "hangar" if tags.get("aeroway") == "hangar" else tags.get("building", "")
    if (h := BUILDING_TYPE_HEIGHTS.get(kind)) is not None:
        return h, "estimate"
    for limit, height in ((25, 3.5), (100, 6.0), (400, 10.0), (1500, 15.0)):
        if area < limit:
            return height, "estimate"
    return 20.0, "estimate"


def extract_buildings(
    elements: list[dict], frame: LocalFrame, extent: Extent, ground: GroundSampler
) -> tuple[list[dict], list[Polygon]]:
    """Returns building records and the footprints of lift stations."""
    buildings = []
    station_footprints = []
    for el in elements:
        tags = el.get("tags", {})
        is_station = tags.get("aerialway") == "station"
        if el["type"] != "way" or not ("building" in tags or is_station):
            continue
        if tags.get("building") in SKIPPED_BUILDING_TYPES:
            continue
        geometry = el.get("geometry", [])
        if len(geometry) < 4 or geometry[0] != geometry[-1]:
            continue  # not a closed footprint
        ring = _project(frame, geometry[:-1])
        if not _inside(extent, ring):
            continue
        polygon = Polygon(ring)
        if not polygon.is_valid or polygon.area < 4:
            continue
        if is_station:
            station_footprints.append(polygon)

        height, source = estimate_height(tags, polygon.area)
        kind = "lift_station" if is_station else tags.get("building")
        if tags.get("aeroway") == "hangar" or kind == "hangar":
            kind = "hangar"
        shape = tags.get("roof:shape")
        roof_levels = _parse_metres(tags.get("roof:levels"))
        # Big L, T and U shapes are wings, each under its own roof: the largest keeps the
        # OSM id, the others get negative ids (cut pieces multiply ids by 100).
        wings = split_wings(polygon) if shape in (None, "gabled", "hipped") else [polygon]
        wings.sort(key=lambda w: -w.area)
        for k, wing in enumerate(wings):
            wring = np.asarray(wing.exterior.coords)[:-1]
            g = ground(wring[:, 0], wring[:, 1])
            top = max(float(g.mean()) + height, float(g.max()) + 2.0)
            roof = gable_roof(wing, kind, shape)
            if roof and roof_levels and roof_levels > 0:
                roof["rise"] = round(min(roof_levels * ROOF_LEVEL_HEIGHT, MAX_RIDGE_RISE), 2)
            record = {
                "id": el["id"] if k == 0 else -(el["id"] * 100 + k),
                "type": kind,
                "footprint": np.round(wring, 2).tolist(),
                "base": round(float(g.min()) - 1.0, 2),
                "top": round(top, 2),
                "heightSource": source,
                "roof": roof,
            }
            if material := tags.get("building:material"):
                record["material"] = material
            if colour := tags.get("building:colour"):
                record["colour"] = colour
            buildings.append(record)
    return dedupe_buildings(buildings), station_footprints


#: Footprints under this area, or filling this much of their bounding box, stay whole.
WING_MIN_AREA = 250.0
WING_FILL = 0.85
#: Wing edges closer than this (m) are one edge; wings narrower than WING_MIN_WIDTH join
#: their neighbour (a bay window, not a wing); more than MAX_WINGS and it stays whole.
WING_SNAP = 1.5
WING_MIN_WIDTH = 4.0
MAX_WINGS = 6
#: Height of a roof storey (OSM `roof:levels`), m.
ROOF_LEVEL_HEIGHT = 2.6


def split_wings(polygon: Polygon) -> list[Polygon]:
    """Split an L, T, U or stepped footprint into rectangular wings along its main wall
    directions, so each gets its own roof (cross gables), the way such buildings are
    built. Footprints that are nearly their bounding box, or too ragged to split into a
    few wings, come back whole."""
    from shapely import affinity
    from shapely.ops import unary_union

    box = polygon.minimum_rotated_rectangle
    if polygon.area < WING_MIN_AREA or polygon.area / max(box.area, 1e-6) >= WING_FILL:
        return [polygon]
    corners = np.asarray(box.exterior.coords)[:4]
    edge = corners[1] - corners[0]
    angle = math.degrees(math.atan2(edge[1], edge[0]))
    centre = polygon.centroid
    flat = affinity.rotate(polygon, -angle, origin=centre)

    def snapped(values):
        out: list[float] = []
        for v in sorted(values):
            if not out or v - out[-1] > WING_SNAP:
                out.append(v)
        return out

    pts = np.asarray(flat.exterior.coords)
    xs, ys = snapped(pts[:, 0]), snapped(pts[:, 1])
    if len(xs) < 2 or len(ys) < 2:
        return [polygon]
    xs[0], xs[-1] = min(xs[0], pts[:, 0].min()), max(xs[-1], pts[:, 0].max())
    ys[0], ys[-1] = min(ys[0], pts[:, 1].min()), max(ys[-1], pts[:, 1].max())
    nx, ny = len(xs) - 1, len(ys) - 1
    inside = np.zeros((ny, nx), dtype=bool)
    for j in range(ny):
        for i in range(nx):
            cell = Polygon(
                [(xs[i], ys[j]), (xs[i + 1], ys[j]), (xs[i + 1], ys[j + 1]), (xs[i], ys[j + 1])]
            )
            inside[j, i] = flat.intersection(cell).area > 0.5 * cell.area

    def rectangles(grid: np.ndarray, transpose: bool) -> list[tuple[int, int, int, int]]:
        g = grid.T if transpose else grid
        used = np.zeros_like(g)
        rects = []
        for j in range(g.shape[0]):
            i = 0
            while i < g.shape[1]:
                if not g[j, i] or used[j, i]:
                    i += 1
                    continue
                i1 = i
                while i1 + 1 < g.shape[1] and g[j, i1 + 1] and not used[j, i1 + 1]:
                    i1 += 1
                j1 = j
                while (
                    j1 + 1 < g.shape[0]
                    and g[j1 + 1, i : i1 + 1].all()
                    and not used[j1 + 1, i : i1 + 1].any()
                ):
                    j1 += 1
                used[j : j1 + 1, i : i1 + 1] = True
                rects.append((j, j1, i, i1) if not transpose else (i, i1, j, j1))
                i = i1 + 1
        return rects

    best = min((rectangles(inside, t) for t in (False, True)), key=len)
    if len(best) < 2 or len(best) > MAX_WINGS:
        return [polygon]
    pieces = []
    for j0, j1, i0, i1 in best:
        rect = Polygon(
            [(xs[i0], ys[j0]), (xs[i1 + 1], ys[j0]), (xs[i1 + 1], ys[j1 + 1]), (xs[i0], ys[j1 + 1])]
        )
        part = flat.intersection(rect)
        if part.area > 1.0:
            pieces.append(part)

    # Narrow pieces (bays, porches) join the neighbour they share the longest edge with.
    def narrow(p):
        minx, miny, maxx, maxy = p.bounds
        return min(maxx - minx, maxy - miny) < WING_MIN_WIDTH

    changed = True
    while changed and len(pieces) > 1:
        changed = False
        for a in sorted(pieces, key=lambda p: p.area):
            if not narrow(a):
                continue
            others = [b for b in pieces if b is not a]
            shared = [(a.buffer(0.05).intersection(b).area, b) for b in others]
            area, b = max(shared, key=lambda t: t[0])
            if area <= 0:
                continue
            pieces = [p for p in others if p is not b] + [unary_union([a, b]).buffer(0)]
            changed = True
            break
    out = []
    for p in pieces:
        p = affinity.rotate(p, angle, origin=centre).simplify(0.05)
        if isinstance(p, Polygon) and p.is_valid and p.area > 1.0:
            out.append(p)
    return out if len(out) > 1 else [polygon]


DUPLICATE_OVERLAP = 0.5
# Partial overlaps below the merge threshold still read as intersecting blocks (OSM maps
# separate buildings whose footprints clip into each other, as at Arlberg). Above this share
# of the smaller footprint the smaller building yields the shared ground: its footprint is
# clipped to the larger one so their walls no longer z-fight. Kept only if the result stays a
# single polygon retaining most of its area; otherwise the pair is left as-is (never worse).
CLIP_OVERLAP = 0.12
MIN_CLIP_RETAIN = 0.5
MIN_CLIP_AREA = 12.0


def _clip_footprint(small: Polygon, big: Polygon) -> Polygon | None:
    """`small` with `big` subtracted (a hair of buffer so coincident edges clear). Returns
    the clipped polygon if it stays a single polygon keeping enough of its area, else None."""
    from shapely import make_valid

    clipped = make_valid(small.difference(big.buffer(0.05, join_style="mitre")))
    if clipped.geom_type == "MultiPolygon":
        clipped = max(clipped.geoms, key=lambda g: g.area)
    if clipped.geom_type != "Polygon" or clipped.is_empty:
        return None
    if clipped.area < MIN_CLIP_AREA or clipped.area < MIN_CLIP_RETAIN * small.area:
        return None
    return clipped


def dedupe_buildings(buildings: list[dict]) -> list[dict]:
    """Drop footprints mapped twice in OSM (e.g. a station area and a building with the
    same outline). Coincident walls and roofs would z-fight. Of each duplicate pair the
    larger footprint is kept, taking the taller top and the lift-station type if either
    had it. Partial overlaps below the merge threshold are instead resolved by clipping the
    smaller building's footprint to the larger one (so intersecting blocks stop z-fighting)."""
    from shapely import make_valid
    from shapely.strtree import STRtree

    # Rounded footprints can self-touch; repair them so the overlap test can't throw.
    polygons = [make_valid(Polygon(b["footprint"])) for b in buildings]
    order = sorted(range(len(buildings)), key=lambda i: -polygons[i].area)
    tree = STRtree(polygons)
    dropped: set[int] = set()
    clipped_count = 0
    for i in order:
        if i in dropped:
            continue
        for j in tree.query(polygons[i]):
            j = int(j)
            if j == i or j in dropped:
                continue
            # `i` is processed largest-first, but a query hit `j` may be the larger of the
            # pair; clip whichever footprint is smaller.
            big, sml = (i, j) if polygons[i].area >= polygons[j].area else (j, i)
            small = polygons[sml].area
            overlap = polygons[i].intersection(polygons[j]).area
            if overlap > DUPLICATE_OVERLAP * small:
                keep, other = buildings[big], buildings[sml]
                keep["top"] = max(keep["top"], other["top"])
                keep["base"] = min(keep["base"], other["base"])
                if other["type"] == "lift_station":
                    keep["type"] = "lift_station"
                dropped.add(sml)
            elif overlap > CLIP_OVERLAP * small:
                clip = _clip_footprint(polygons[sml], polygons[big])
                if clip is not None:
                    polygons[sml] = clip
                    buildings[sml]["footprint"] = np.round(
                        np.asarray(clip.exterior.coords)[:-1], 2
                    ).tolist()
                    clipped_count += 1
    if dropped:
        log.info("Merged %d duplicate building footprints", len(dropped))
    if clipped_count:
        log.info("Clipped %d overlapping building footprints", clipped_count)
    return [b for k, b in enumerate(buildings) if k not in dropped]


FLAT_ROOF_TYPES = {"industrial", "warehouse", "garage", "garages", "service", "commercial"}
ROOF_PITCH = {"church": 40.0, "chapel": 40.0, "lift_station": 14.0, "hangar": 8.0}
DEFAULT_PITCH = 24.0
MAX_RIDGE_RISE = 7.0
#: Roofs over half-widths beyond this are hipped: a gable end 20 m wide and 7 m high is a
#: cliff of wall, and real blocks that wide have hipped or complex roofs. So are
#: footprints filling less than HIP_FILL of their bounding box (L, T and U shapes), where
#: a gable along the long axis leaves a wall peaking in the middle of a wing.
HIP_HALF_WIDTH = 9.0
HIP_FILL = 0.8
#: The pitch eases from the default at HIP_HALF_WIDTH to this at HIP_WIDE (the big
#: residences are shallow-roofed, not tents).
HIP_MIN_PITCH = 14.0
HIP_WIDE = 20.0


def gable_roof(
    polygon: Polygon,
    kind: str | None,
    shape: str | None,
    pitch: float | None = None,
    eaves: float = 0.0,
) -> dict | None:
    """A gable roof over the footprint: ridge along the long axis of its oriented
    bounding box, one planar face each side. Returns None for flat roofs.

    The footprint is split along the ridge so each piece is a single plane, which keeps
    irregular (e.g. L-shaped) footprints watertight. Height above the wall tops at a point
    is rise * (1 - |distance to ridge| / halfWidth). With `eaves`, the faces are the
    footprint grown by that much, so the roof overhangs the walls (and dips below their
    tops beyond them, continuing the same planes).

    Wide or irregular footprints (HIP_HALF_WIDTH, HIP_FILL) get a hip roof instead
    (`hip`): the ridge is shortened by the half-width at each end and the roof also falls
    away along the ridge beyond its ends, so height = rise * (1 - max(|across|,
    max(0, |along| - ridge half-length)) / halfWidth): four planar faces (two trapezoids,
    two triangular hips), split by the ridge and the diagonals from its ends.
    """
    if shape == "flat" or (kind in FLAT_ROOF_TYPES and polygon.area > 600):
        return None
    if polygon.area > 5000:
        return None
    box = polygon.minimum_rotated_rectangle
    corners = np.asarray(box.exterior.coords)[:4]
    e1 = corners[1] - corners[0]
    e2 = corners[2] - corners[1]
    long_axis, short_axis = (e1, e2) if np.hypot(*e1) >= np.hypot(*e2) else (e2, e1)
    half_width = float(np.hypot(*short_axis)) / 2
    half_length = float(np.hypot(*long_axis)) / 2
    if half_width < 1.5 or half_width > 25:
        return None
    centre = corners.mean(axis=0)
    direction = long_axis / np.hypot(*long_axis)
    across = np.array([-direction[1], direction[0]])
    fill = polygon.area / max(box.area, 1e-6)
    hip = eaves == 0 and (half_width > HIP_HALF_WIDTH or fill < HIP_FILL)
    if shape in ("gabled", "hipped"):  # OSM says which
        hip = shape == "hipped" and eaves == 0
    if pitch is None:
        pitch = ROOF_PITCH.get(kind or "", DEFAULT_PITCH)
        if half_width > HIP_HALF_WIDTH:
            wide = min(1.0, (half_width - HIP_HALF_WIDTH) / (HIP_WIDE - HIP_HALF_WIDTH))
            pitch = min(pitch, pitch + (HIP_MIN_PITCH - pitch) * wide)
    rise = min(half_width * math.tan(math.radians(pitch)), MAX_RIDGE_RISE)

    cover = polygon.buffer(eaves, join_style="mitre") if eaves > 0 else polygon
    if hip:
        ridge_half = max(half_length - half_width, 0.1)
        a = centre - direction * ridge_half
        b = centre + direction * ridge_half
        # The hips first: a V through each ridge end to past the corners cuts the end
        # triangle off; then the ridge line splits what's between them.
        reach = half_width * 1.5 + 2
        pieces = [cover]
        for end, sign in ((a, -1), (b, 1)):
            v_line = LineString(
                [
                    end + (direction * sign - across) * reach,
                    end,
                    end + (direction * sign + across) * reach,
                ]
            )
            pieces = [q for g in pieces for q in split(g, v_line).geoms]
        ridge_line = LineString(
            [a - direction * (half_length + 10), b + direction * (half_length + 10)]
        )
        middle = []
        for g in pieces:
            c = np.asarray(g.centroid.coords[0]) - centre
            if abs(float(c @ direction)) < ridge_half:
                middle += list(split(g, ridge_line).geoms)
            else:
                middle.append(g)
        pieces = [g for g in middle if g.area > 0.05]
    else:
        reach = half_length * 2 + 10
        a = centre - direction * reach
        b = centre + direction * reach
        pieces = [g for g in split(cover, LineString([a, b])).geoms if g.area > 0.05]
    faces = [np.round(np.asarray(g.exterior.coords)[:-1], 2).tolist() for g in pieces]
    roof = {
        "ridge": [np.round(a, 2).tolist(), np.round(b, 2).tolist()],
        "halfWidth": round(half_width, 2),
        "rise": round(rise, 2),
        "faces": faces,
    }
    if hip:
        roof["hip"] = True
    if eaves > 0:
        roof["eaves"] = eaves
    return roof


def _round(support: dict) -> dict:
    return {k: round(v, 2) if isinstance(v, float) else v for k, v in support.items()}


# --- Peaks -------------------------------------------------------------------------------

PEAK_SNAP_RADIUS = 30.0  # OSM summit nodes are often a few metres off the true top
FAR_PEAK_MIN_ELE = 3500.0  # outside the near extent, only label major summits


_NON_LATIN = re.compile(r"[^\W\d_A-Za-z\u00C0-\u024F\u1E00-\u1EFF]")


# Cyrillic to Latin, by the Bulgarian official system (close enough for Russian and
# Ukrainian names too), for names OSM has no `name:en` for.
_CYRILLIC = dict(
    zip(
        "абвгдежзийклмнопрстуфхцчшщъьюяыэёєіїґ",
        [
            "a",
            "b",
            "v",
            "g",
            "d",
            "e",
            "zh",
            "z",
            "i",
            "y",
            "k",
            "l",
            "m",
            "n",
            "o",
            "p",
            "r",
            "s",
            "t",
            "u",
            "f",
            "h",
            "ts",
            "ch",
            "sh",
            "sht",
            "a",
            "y",
            "yu",
            "ya",
            "y",
            "e",
            "yo",
            "ye",
            "i",
            "yi",
            "g",
        ],
        strict=True,
    )
)


def transliterate(name: str) -> str:
    """Latin spelling of a Cyrillic name ("кв.Глазне" -> "kv. Glazne")."""
    out = []
    for ch in name:
        low = ch.lower()
        latin = _CYRILLIC.get(low)
        if latin is None:
            out.append(ch)
        else:
            out.append(latin.capitalize() if ch != low else latin)
    # An abbreviation's full stop runs into the next word ("кв.Глазне").
    return re.sub(r"\.(?=\w)", ". ", "".join(out))


def display_name(tags: dict) -> str | None:
    """The name to show: OSM `name`, or `name:en` when `name` isn't in Latin script
    (Everest's `name` is Chinese, Tibetan and Nepali in one string), or for Cyrillic
    without one, the name transliterated."""
    name = tags.get("name")
    if name and _NON_LATIN.search(name):
        if tags.get("name:en"):
            return tags["name:en"]
        if any(ch.lower() in _CYRILLIC for ch in name):
            return transliterate(name)
    return name


def extract_peaks(
    elements: list[dict],
    frame: LocalFrame,
    near: np.ndarray,
    near_grid,
    far: np.ndarray,
    far_grid,
) -> list[dict]:
    """Named peaks, snapped to the DEM summit. Near-extent peaks are all kept; beyond it only
    those of at least FAR_PEAK_MIN_ELE, so the horizon shows the big names."""
    peaks = []
    for el in elements:
        tags = el.get("tags", {})
        name = display_name(tags)
        if el["type"] != "node" or not name:
            continue
        ele = _parse_metres(tags.get("ele"))
        east, north = frame.to_local(el["lon"], el["lat"])
        if near_grid.extent.contains(east, north):
            east, north, ground = _snap_to_summit(near, near_grid, east, north)
        elif far_grid.extent.contains(east, north) and ele is not None and ele >= FAR_PEAK_MIN_ELE:
            east, north, ground = _snap_to_summit(far, far_grid, east, north)
        else:
            continue
        peaks.append(
            {
                "id": el["id"],
                "name": name,
                "ele": ele,
                "east": round(east, 2),
                "north": round(north, 2),
                "ground": round(ground, 2),
            }
        )
    return peaks


def _snap_to_summit(heights: np.ndarray, grid, east: float, north: float):
    """Highest grid sample within PEAK_SNAP_RADIUS of a point."""
    r = max(1, int(np.ceil(PEAK_SNAP_RADIUS / grid.cell_size)))
    col = round((east - grid.extent.west) / grid.cell_size)
    row = round((grid.extent.north - north) / grid.cell_size)
    r0, c0 = max(row - r, 0), max(col - r, 0)
    window = heights[r0 : row + r + 1, c0 : col + r + 1]
    i, j = np.unravel_index(int(np.argmax(window)), window.shape)
    return (
        grid.extent.west + (c0 + j) * grid.cell_size,
        grid.extent.north - (r0 + i) * grid.cell_size,
        float(window[i, j]),
    )
