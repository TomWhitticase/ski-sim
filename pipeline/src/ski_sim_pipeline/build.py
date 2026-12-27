"""Builds a resort's processed assets: terrain heightmaps, minimap and manifest."""

from __future__ import annotations

import json
import logging
import math
from datetime import UTC, datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import numpy as np
from rasterio.warp import Resampling
from shapely.geometry import Point

from . import (
    airfields,
    approach,
    borders,
    carrier_clearance,
    crossings,
    features,
    grading,
    landcover,
    minimap,
    parks,
    piste_fit,
    pistes,
    restaurants,
    roads,
    signposts,
    terminals,
    territory,
)
from . import bases as base_finder
from . import heights as building_heights
from .config import MAX_GRID_SIZE, Area, Extent, ResortConfig, load_resort
from .export import write_heightmap
from .fingerprint import fingerprint
from .frame import LocalFrame
from .grid import (
    Grid,
    despike,
    fill_holes,
    reproject_array,
    reproject_into,
    sample_bilinear,
    stitch_far_to_near,
)
from .sources import copernicus, ign, osm, ourairports, worldcover

log = logging.getLogger(__name__)

MANIFEST_VERSION = 9  # with the sim's SUPPORTED_VERSION; see CLAUDE.md "Changing the pipeline"
LANDMARK_SEARCH_RADIUS = 30.0  # OSM summit nodes are often a few metres off the true top
LANDMARK_TOLERANCE = 15.0
# The near terrain holds every lift and run of the resort with this much to spare, found
# by surveying OSM this far beyond the configured box.
EDGE_MARGIN = 1000.0  # m
SURVEY_PAD = 10_000.0  # m
SIM_DAY = datetime(2026, 2, 15, 12, tzinfo=UTC)  # the sim's day (SIM_DAY in sim/src/config.ts)


def build_far(cfg: ResortConfig, frame: LocalFrame, raw_dir: Path) -> tuple[np.ndarray, Grid]:
    if cfg.far.sources != ("copernicus-glo30",):
        raise ValueError(f"Unsupported far terrain sources {cfg.far.sources!r}")
    grid = Grid(cfg.far.extent, cfg.far.cell_size)
    bounds = frame.bounds_in("EPSG:4326", grid.extent, margin=cfg.far.cell_size * 2)
    heights = grid.empty()
    for path in copernicus.fetch(bounds, raw_dir / "copernicus-glo30"):
        reproject_into(heights, grid, frame, path, Resampling.bilinear)
    missing = np.isnan(heights)
    if missing.any():
        log.warning("Far terrain: %d cells without data, filling with 0 m", missing.sum())
        heights[missing] = 0.0
    return heights, grid


def build_near(
    cfg: ResortConfig, frame: LocalFrame, raw_dir: Path, far: np.ndarray, far_grid: Grid
) -> tuple[np.ndarray, Grid, dict[str, float]]:
    """Fill the near grid from each source in priority order; returns per-source coverage."""
    grid = Grid(cfg.near.extent, cfg.near.cell_size)
    fetch_cell = cfg.near.fetch_cell_size or cfg.near.cell_size
    bounds = frame.bounds_in(ign.CRS, grid.extent, margin=cfg.near.cell_size * 4)
    heights = grid.empty()
    coverage: dict[str, float] = {}

    for source in cfg.near.sources:
        layer_heights = grid.empty()
        if source == "copernicus-glo30":
            # Global fallback: coarse, but lets any resort on Earth build.
            lonlat = frame.bounds_in("EPSG:4326", grid.extent, margin=100)
            for path in copernicus.fetch(lonlat, raw_dir / "copernicus-glo30"):
                reproject_into(layer_heights, grid, frame, path, Resampling.cubic)
        elif (layer := ign.LAYERS.get(source)) is not None:
            for path in ign.fetch(layer, bounds, fetch_cell, raw_dir):
                reproject_into(
                    layer_heights,
                    grid,
                    frame,
                    path,
                    Resampling.average,
                    src_crs=ign.CRS,
                )
            foreign = grid.empty()
            for path in ign.fetch_source_mask(layer, bounds, raw_dir):
                values, transform = ign.foreign_mask(path)
                reproject_array(foreign, grid, frame, values, transform, ign.CRS, Resampling.max)
            if (foreign > 0).any():
                log.info(
                    "Near terrain: %s is foreign fill over %.2f%% of cells, not used",
                    source,
                    100 * float((foreign > 0).mean()),
                )
                layer_heights[foreign > 0] = np.nan
        else:
            raise ValueError(f"Unsupported near terrain source {source!r}")
        fill = fill_holes(heights, layer_heights)
        coverage[source] = round(float(fill.mean()), 6)
        log.info("Near terrain: %.2f%% of cells from %s", 100 * fill.mean(), source)
        if not np.isnan(heights).any():
            break

    if np.isnan(heights).any():
        east, north = np.broadcast_arrays(*grid.coords())
        fill = fill_holes(heights, sample_bilinear(far, far_grid, east, north).astype(np.float32))
        log.warning("Near terrain: %d cells filled from far terrain", fill.sum())
        coverage["far"] = round(float(fill.mean()), 6)
    spikes = despike(heights)
    if spikes:
        log.info("Near terrain: %d pit/spike cells (lidar artefacts) smoothed", spikes)
    return heights, grid, coverage


def build_features(
    cfg: ResortConfig,
    frame: LocalFrame,
    raw_dir: Path,
    near: np.ndarray,
    near_grid: Grid,
    far: np.ndarray,
    far_grid: Grid,
    area: Area | None = None,
    runs: list | None = None,
) -> dict:
    """Lifts, buildings and peaks from OSM, placed on the terrain. `runs` are the pistes'
    shapes, which station retaining walls keep clear of."""
    bounds = frame.bounds_in("EPSG:4326", near_grid.extent)
    elements = osm.fetch_features(bounds, raw_dir)

    def ground(east: np.ndarray, north: np.ndarray) -> np.ndarray:
        return sample_bilinear(near, near_grid, east, north)

    # Lift terminals first: they flatten pads into the terrain (in place), and everything
    # else is then placed on the flattened ground.
    first_pass = features.extract_lifts(elements, frame, near_grid.extent, ground, [], area)
    terms = terminals.plan(first_pass)
    terminals.flatten(terms, near, near_grid, ground)
    log.info("Flattened %d lift terminal pads", len(terms))

    buildings, stations = features.extract_buildings(elements, frame, near_grid.extent, ground)
    # Measured heights where the IGN lidar's height-above-ground model covers (France).
    lidar_heights = {"lidar": 0}
    if "ign-lidar-hd" in cfg.near.sources:
        lidar_heights = building_heights.apply(buildings, frame, raw_dir, ground)
        log.info(
            "Building heights: %d from lidar (%d now flat-roofed), %d kept estimates; %d MNH tiles",
            lidar_heights["lidar"],
            lidar_heights["flat"],
            lidar_heights["kept"],
            lidar_heights["tiles"],
        )
    # Stations fit their own buildings: station height, gondola halls grown to the
    # footprint (pads with them), chair stations keeping the building as their shell.
    adopted = terminals.adopt_station_buildings(terms, buildings, near, near_grid, ground)
    log.info(
        "Station buildings: %d at station height, %d halls grown to their building, "
        "%d chair stations keep their building as a shell",
        adopted["stationHeight"],
        adopted["grown"],
        adopted["shells"],
    )
    lifts = features.extract_lifts(elements, frame, near_grid.extent, ground, stations, area)
    by_lift: dict[int, list[dict]] = {}
    for t in terms:
        by_lift.setdefault(t["lift"], []).append(t)

    # Smooth the line where it leaves each terminal (towers inside/crowding stations,
    # steep exits), then report what's left.
    smooth = {"dropped": 0, "adjusted": 0, "inserted": 0, "unresolved": 0, "steepExits": 0}
    steep = []
    for lift in lifts:
        ends = by_lift.get(lift["id"], [])
        if len(ends) != 2:
            continue
        # Match terminals to the line's ends by position: on a short lift both pads can
        # share one height, so "bottom" by elevation may not be supports[0]'s end.
        s0 = lift["supports"][0]
        if math.hypot(ends[0]["east"] - s0["east"], ends[0]["north"] - s0["north"]) > math.hypot(
            ends[1]["east"] - s0["east"], ends[1]["north"] - s0["north"]
        ):
            ends.reverse()
        stats = approach.smooth_lift(lift, ends, ground)
        smooth = {k: smooth[k] + stats[k] for k in smooth}
        kind = terminals.KIND[lift["type"]]
        for t, seq in ((ends[0], lift["supports"]), (ends[1], lift["supports"][::-1])):
            angle = approach.exit_angle(seq, t, kind)
            limit = max(
                approach.MAX_EXIT_ANGLE[kind],
                approach.feasible_exit_angle(seq, t, kind, lift, ground),
            )
            if seq[1].get("steepExit"):
                limit = approach.CLIFF_EXIT_ANGLE[kind]
            if angle > limit + 0.5:
                steep.append(f"{lift['name'] or lift['id']} {t['end']} {angle:.0f}°")
    log.info(
        "Lift approaches: %d towers dropped, %d adjusted, %d added; %d steep station exits"
        " (%d cable car exits allowed steeper for the cabin's clearance)",
        smooth["dropped"],
        smooth["adjusted"],
        smooth["inserted"],
        len(steep),
        smooth["steepExits"],
    )
    if steep:
        log.warning("Steep station exits: %s", ", ".join(steep[:12]))

    # Lifts that cross pass cleanly over each other (after the approaches, which set the
    # towers by the stations; crossings there are left alone).
    cross = crossings.separate(lifts, ground)
    log.info(
        "Lift crossings: %d, %d lifted apart, %d unresolved",
        cross["crossings"],
        cross["lifted"],
        cross["unresolved"],
    )

    # What no tower could fix right outside a hall (no tower stands that close): cut the
    # terrain under the carriers there, then stand the towers on what's left. First, out
    # on the line, raise the towers either side of anything the walk and crossings left
    # too low.
    raised = carrier_clearance.raise_towers(lifts, by_lift, ground)
    notches = carrier_clearance.notch(lifts, by_lift, near, near_grid, ground)
    reseated = carrier_clearance.reseat_towers(lifts, ground)
    log.info(
        "Carrier clearance: %d towers raised; terrain notched under the carriers at %d "
        "station ends (%.0f m³, deepest %.1f m); %d towers re-seated",
        raised,
        len(notches),
        sum(n["volume"] for n in notches),
        max((n["maxDepth"] for n in notches), default=0.0),
        reseated,
    )

    # Entrances, then cut buildings only as much as lifts need (3D volumes).
    terminals.choose_entrances(terms, buildings)
    walls = terminals.retaining_walls(terms, near, near_grid, ground, buildings, runs or [])
    log.info(
        "Retaining walls: %d cut into the slope, %d holding up fill, %d m in all",
        walls["cut"],
        walls["fill"],
        walls["metres"],
    )
    cuts = terminals.cut_volumes(lifts, terms)
    buildings, cut_stats = terminals.cut_buildings(buildings, cuts, terminals.station_halls(terms))
    log.info(
        "Lift clearance: %d station buildings replaced, %d buildings cut (%d raised pieces)",
        cut_stats["removedAsStation"],
        cut_stats["cut"],
        cut_stats["raisedPieces"],
    )
    roofed = terminals.mark_roofed(terms, buildings)
    log.info("%d station halls roofed by the building above them", roofed)
    problems = terminals.conflicts(buildings, cuts)
    for problem in problems:
        log.error("Lift clearance check failed: %s", problem)
    entrances = {}
    for t in terms:
        entrances[t["entrance"]] = entrances.get(t["entrance"], 0) + 1
    log.info("Terminal entrances: %s", entrances)
    for t in terms:
        t.pop("lift")
    for lift in lifts:
        lift["terminals"] = by_lift.get(lift["id"], [])
        lift["detachable"] = bool(lift["terminals"] and lift["terminals"][0]["detachable"])
    cut_stats = {**cut_stats, "steepExits": len(steep), **smooth, **adopted}

    for lift in sorted(lifts, key=lambda lift: lift["name"] or ""):
        kinds = [s["kind"] for s in lift["supports"]]
        log.info(
            "Lift %-28s %-11s %5.0f m long %+5.0f m  towers: %2d osm, %2d synthetic",
            lift["name"] or f"<way {lift['id']}>",
            lift["type"],
            lift["length"],
            lift["vertical"],
            kinds.count("tower"),
            kinds.count("synthetic-tower"),
        )
    peak_elements = osm.fetch_peaks(frame.bounds_in("EPSG:4326", far_grid.extent), raw_dir)
    peaks = features.extract_peaks(peak_elements, frame, near, near_grid, far, far_grid)
    log.info("%d named peaks", len(peaks))

    estimated = sum(b["heightSource"] == "estimate" for b in buildings)
    log.info(
        "%d lifts, %d buildings (%d with estimated height)", len(lifts), len(buildings), estimated
    )
    return {
        "lifts": lifts,
        "buildings": buildings,
        "peaks": peaks,
        "_clearance": {**cut_stats, "problems": problems},
        "_heights": lidar_heights,
        "_notches": notches,
    }


def overlay_factor(near_grid: Grid) -> int:
    """Fine raster cells per overlay cell: at least as coarse as the terrain, and within
    the GPU texture limit (`round` took 5 m / 2 m down to 2, a 4 m overlay 8251 px tall for
    Les 3 Vallées)."""
    fine_grid = Grid(near_grid.extent, pistes.RASTER_CELL)
    return max(
        math.ceil(near_grid.cell_size / pistes.RASTER_CELL - 1e-9),
        math.ceil(max(fine_grid.width, fine_grid.height) / MAX_GRID_SIZE),
    )


def piste_images(runs: list[dict], shapes: list[tuple], near_grid: Grid):
    """(fine raster, overlay, ungroomed, lookup images) for these runs' shapes."""
    fine_grid = Grid(near_grid.extent, pistes.RASTER_CELL)
    fine = pistes.rasterise(shapes, fine_grid, runs)
    factor = overlay_factor(near_grid)
    lookup_factor = round(pistes.LOOKUP_CELL / pistes.RASTER_CELL)
    gaps = pistes.dash_gaps(shapes, runs, fine_grid)
    return (
        fine,
        pistes.overlay_image(fine, runs, factor, gaps),
        pistes.ungroomed_image(fine, runs, factor, gaps),
        pistes.lookup_image(fine, runs, lookup_factor),
    )


def piste_fit_check(
    near: np.ndarray, near_grid: Grid, runs: list[dict], images, records: list[dict]
) -> dict:
    """`piste_fit.measure` on the final ground for one set of overlay images."""
    _, overlay, ungroomed, lookup = images
    cell = pistes.RASTER_CELL * overlay_factor(near_grid)
    return piste_fit.summary(
        piste_fit.measure_images(
            near, near_grid.cell_size, overlay, ungroomed, lookup, records, cell, pistes.LOOKUP_CELL
        )
    )


def build_pistes(
    near: np.ndarray,
    near_grid: Grid,
    out_dir: Path,
    runs: list[dict],
    shapes: list[tuple],
    feature_data: dict | None = None,
    mapped: tuple[list[dict], list[tuple]] | None = None,
    fit_stats: dict | None = None,
) -> dict:
    """Piste overlay texture, lookup grid, edge markers, run records, snow park layouts
    (kept clear of buildings and lift lines) and floodlights, from the fitted `runs` and
    `shapes` (`piste_fit.fit`). With the `mapped` (unfitted) runs and shapes, the fit
    check (`fit`) also measures them on the same ground."""
    extent = near_grid.extent

    def ground(east: np.ndarray, north: np.ndarray) -> np.ndarray:
        return sample_bilinear(near, near_grid, east, north)

    fine_grid = Grid(extent, pistes.RASTER_CELL)
    images = piste_images(runs, shapes, near_grid)
    fine, overlay, ungroomed, lookup = images
    overlay.save(out_dir / "pistes-overlay.png", optimize=True)
    ungroomed.save(out_dir / "pistes-ungroomed.png", optimize=True)
    lookup.save(out_dir / "pistes-lookup.png", optimize=True)
    overlay_cell = pistes.RASTER_CELL * overlay_factor(near_grid)
    markers = pistes.edge_markers(shapes, runs, fine, fine_grid, ground)
    records = pistes.summarise(runs, ground)
    del fine
    fit_check = {"drawn": piste_fit_check(near, near_grid, runs, (None, *images[1:]), records)}
    del images
    if mapped is not None:
        mapped_images = piste_images(*mapped, near_grid)
        fit_check["mapped"] = piste_fit_check(
            near, near_grid, mapped[0], mapped_images, pistes.summarise(mapped[0], ground)
        )
        del mapped_images
    fit_check["fit"] = {
        **(fit_stats or {}),
        # Moved and narrowed runs aren't surveyed: OSM's line and the terrain set them.
        "synthetic": True,
        "basis": "OSM centrelines snapped within "
        f"{piste_fit.REACH:.0f} m to skiable terrain out of ESA WorldCover forest; "
        "edges cut back where the ground breaks away and to the graded bench",
    }
    log.info(
        "Piste fit: drawn %s; as mapped %s",
        fit_check["drawn"],
        fit_check.get("mapped"),
    )
    park_layouts = parks.build(runs, ground, parks.blocked(feature_data or {}))
    lights = pistes.floodlights(runs, ground)
    lit = pistes.lit_mask(runs, lights)
    if lit:
        lit[0].save(out_dir / "pistes-lit.png", optimize=True)

    named = [r for r in records if r["name"]]
    groomed_km = sum(r["length"] for r in records if r["groomed"]) / 1000
    log.info(
        "%d pistes (%d named), %.0f km of mapped centreline, %d edge markers",
        len(records),
        len(named),
        groomed_km,
        len(markers),
    )
    types: dict[str, int] = {}
    for r in records:
        types[r["type"]] = types.get(r["type"], 0) + 1
    log.info("Run types: %s", types)
    log.info(
        "%d snow parks laid out (%d features); %d floodlights on %d lit runs",
        len(park_layouts),
        sum(len(p["features"]) for p in park_layouts),
        len(lights),
        sum(r["lit"] for r in records),
    )
    (out_dir / "pistes.json").write_text(
        json.dumps(
            {"pistes": records, "markers": markers, "parks": park_layouts, "lights": lights},
            separators=(",", ":"),
            ensure_ascii=False,
        )
    )
    return {
        "file": "pistes.json",
        "overlay": {"file": "pistes-overlay.png", "cellSize": overlay_cell},
        # How much of the overlay's coverage is unprepared snow (same grid).
        "ungroomed": {"file": "pistes-ungroomed.png"},
        "lookup": {"file": "pistes-lookup.png", "cellSize": pistes.LOOKUP_CELL},
        "lit": {"file": "pistes-lit.png", "cellSize": pistes.LIT_CELL, "extent": lit[1].to_json()}
        if lit
        else None,
        "extent": extent.to_json(),
        "count": len(records),
        "markers": len(markers),
        "types": types,
        "parks": {
            "count": len(park_layouts),
            "features": sum(len(p["features"]) for p in park_layouts),
            # OSM maps where parks are, not what's in them: the features are designed.
            "synthetic": True,
            "basis": "OSM piste:type=snow_park geometry, name and difficulty; terrain",
        },
        "lights": len(lights),
        "_fit": fit_check,
    }


def fit_pistes(
    runs: list[dict],
    shapes: list[tuple],
    near: np.ndarray,
    near_grid: Grid,
    frame: LocalFrame | None = None,
    raw_root: Path | None = None,
):
    """`piste_fit.fit` on the raw terrain (before grading) and, given the frame and the
    source cache, WorldCover's tree cover (a run through forest is its clearing)."""
    slope = piste_fit.slope_degrees(near, near_grid.cell_size)
    trees = None
    if frame is not None and raw_root is not None:
        grid = Grid(near_grid.extent, landcover.NEAR_CELL)
        lonlat = frame.bounds_in("EPSG:4326", grid.extent, margin=100)
        paths = worldcover.fetch(lonlat, raw_root / "worldcover")
        cover = landcover.fractions(paths, grid, frame)["tree"]

        def trees(e, n):
            return sample_bilinear(cover, grid, e, n)

    return piste_fit.fit(
        runs,
        shapes,
        lambda e, n: sample_bilinear(near, near_grid, e, n),
        lambda e, n: sample_bilinear(slope, near_grid, e, n),
        trees,
    )


def collect_airfields(frame: LocalFrame, raw_root: Path, near_grid: Grid) -> dict:
    """Runways, taxiways, aprons, helipads and windsocks from OSM, filled in from
    OurAirports. OSM building footprints find the helipads on roofs."""
    lonlat = frame.bounds_in("EPSG:4326", near_grid.extent)
    airports, our_runways = ourairports.load(raw_root, lonlat)
    rings = [
        features._project(frame, el["geometry"][:-1])
        for el in osm.fetch_features(lonlat, raw_root)
        if "building" in el.get("tags", {})
        and len(el.get("geometry") or []) >= 4
        and el["geometry"][0] == el["geometry"][-1]
    ]
    return airfields.collect(
        osm.fetch_airfields(lonlat, raw_root),
        frame,
        near_grid.extent,
        airports,
        our_runways,
        rings,
    )


def validate_peaks(peaks: list[dict], extent) -> list[dict]:
    """Check DEM summit heights against every OSM peak in the resort area that has a
    published elevation (no hand-picked list needed). Logs a summary and the outliers."""
    results = [
        {
            "name": p["name"],
            "published": p["ele"],
            "dem": p["ground"],
            "error": round(p["ground"] - p["ele"], 1),
        }
        for p in peaks
        if p["ele"] is not None and extent.contains(p["east"], p["north"])
    ]
    if not results:
        log.warning("No OSM peaks with elevations to validate the terrain against")
        return results
    errors = np.abs([r["error"] for r in results])
    within = int((errors <= LANDMARK_TOLERANCE).sum())
    log.info(
        "Summit check: %d/%d OSM peaks within %.0f m (median error %.1f m)",
        within,
        len(results),
        LANDMARK_TOLERANCE,
        float(np.median(errors)),
    )
    for r in sorted(results, key=lambda r: -abs(r["error"]))[:5]:
        if abs(r["error"]) > LANDMARK_TOLERANCE:
            log.warning(
                "  outlier %-28s published %6.0f m  DEM %7.1f m  (OSM tag may be off)",
                r["name"],
                r["published"],
                r["dem"],
            )
    return results


def validate_landmarks(
    cfg: ResortConfig, frame: LocalFrame, heights: np.ndarray, grid: Grid
) -> list[dict]:
    """Compare DEM summit heights against published elevations."""
    results = []
    r = int(np.ceil(LANDMARK_SEARCH_RADIUS / grid.cell_size))
    for lm in cfg.landmarks:
        east, north = frame.to_local(lm.lon, lm.lat)
        if not grid.extent.contains(east, north):
            continue
        col = round((east - grid.extent.west) / grid.cell_size)
        row = round((grid.extent.north - north) / grid.cell_size)
        window = heights[max(row - r, 0) : row + r + 1, max(col - r, 0) : col + r + 1]
        dem = float(window.max())
        error = dem - lm.ele
        ok = abs(error) <= LANDMARK_TOLERANCE
        (log.info if ok else log.warning)(
            "Landmark %-28s published %6.0f m  DEM %7.1f m  error %+6.1f m%s",
            lm.name,
            lm.ele,
            dem,
            error,
            "" if ok else "  <-- OUT OF TOLERANCE",
        )
        results.append(
            {"name": lm.name, "published": lm.ele, "dem": round(dem, 1), "error": round(error, 1)}
        )
    return results


def utc_offset_hours(timezone: str) -> float:
    """The zone's offset from UTC on the sim's day (winter time in the north)."""
    offset = SIM_DAY.astimezone(ZoneInfo(timezone)).utcoffset()
    assert offset is not None
    return offset.total_seconds() / 3600


#: How prominent each kind of place is on the map (bigger first).
PLACE_RANK = {"town": 0, "village": 1, "suburb": 2, "hamlet": 3, "neighbourhood": 4}


def map_places(places: list[dict], frame: LocalFrame, extent) -> list[dict]:
    """Named towns, villages, hamlets and neighbourhoods on the near terrain, for labels on
    the world map (resort villages like "Méribel-Mottaret" or "Courchevel 1850" are mostly
    places too). Biggest first, then by name; duplicates (same name within 300 m) once."""
    out: list[dict] = []
    for p in places:
        tags = p.get("tags", {})
        name = features.display_name(tags)
        kind = tags.get("place")
        if not name or kind not in PLACE_RANK or p.get("type") != "node":
            continue
        e, n = frame.to_local(p["lon"], p["lat"])
        if not (extent.west <= e <= extent.east and extent.south <= n <= extent.north):
            continue
        if any(q["name"] == name and math.hypot(q["east"] - e, q["north"] - n) < 300 for q in out):
            continue
        out.append({"name": name, "kind": kind, "east": round(e, 1), "north": round(n, 1)})
    out.sort(key=lambda q: (PLACE_RANK[q["kind"]], q["name"]))
    return out


def write_resort_index(out_root: Path) -> Path:
    """`resorts.json`: every built resort, for the sim's ski-area menu."""
    resorts = []
    for manifest_path in sorted(out_root.glob("*/manifest.json")):
        m = json.loads(manifest_path.read_text())
        resort = dict(m["resort"])
        # Countries come from the committed config when there is one, so changing a
        # resort's countries needs no rebuild (older manifests have only `country`).
        config = out_root.parent / "resorts" / resort["id"] / "resort.json"
        if config.exists():
            from .config import countries_of

            resort["countries"] = list(countries_of(json.loads(config.read_text())["country"]))
            resort["country"] = resort["countries"][0]
        resort.setdefault("countries", [resort["country"]])
        resorts.append(
            {
                **resort,
                "bases": [b["name"] for b in m.get("bases", [])],
                "lifts": m.get("features", {}).get("lifts"),
                "pistes": m.get("pistes", {}).get("count"),
            }
        )
    path = out_root / "resorts.json"
    path.write_text(json.dumps({"resorts": resorts}, indent=2, ensure_ascii=False) + "\n")
    return path


def cover_own_features(
    cfg: ResortConfig, frame: LocalFrame, path: Path, raw_root: Path
) -> ResortConfig:
    """The config with its near terrain grown, if needed, to hold every lift and run of
    ours whole plus `EDGE_MARGIN`: `bounds` is only a starting box, and anything crossing
    the terrain's edge would lose its lift or be cut off."""
    e = cfg.near.extent
    survey = Extent(
        west=e.west - SURVEY_PAD,
        east=e.east + SURVEY_PAD,
        south=e.south - SURVEY_PAD,
        north=e.north + SURVEY_PAD,
    )
    lonlat = frame.bounds_in("EPSG:4326", survey)
    area = territory.from_osm(osm.fetch_ski_areas(lonlat, raw_root), frame, cfg.area or e)
    own = territory.own_extent(
        osm.fetch_lifts(lonlat, raw_root), osm.fetch_pistes(lonlat, raw_root), frame, area
    )
    if own is None:
        return cfg
    need = Extent(
        west=own.west - EDGE_MARGIN,
        east=own.east + EDGE_MARGIN,
        south=own.south - EDGE_MARGIN,
        north=own.north + EDGE_MARGIN,
    )
    if (
        need.west >= e.west
        and need.east <= e.east
        and need.south >= e.south
        and need.north <= e.north
    ):
        return cfg
    grown = load_resort(path, cover=need)
    g = grown.near.extent
    log.info(
        "Near terrain grown to hold the resort's lifts and runs (+%.0f m): "
        "west %.0f, east %.0f, south %.0f, north %.0f m",
        EDGE_MARGIN,
        e.west - g.west,
        g.east - e.east,
        e.south - g.south,
        g.north - e.north,
    )
    return grown


def build(resort_dir: Path, raw_root: Path, out_root: Path) -> Path:
    """Source caches under `raw_root` are shared across resorts."""
    cfg = load_resort(resort_dir / "resort.json")
    frame = LocalFrame(cfg.origin)
    cfg = cover_own_features(cfg, frame, resort_dir / "resort.json", raw_root)
    out_dir = out_root / cfg.id
    out_dir.mkdir(parents=True, exist_ok=True)

    log.info("Building far terrain (%s)", ", ".join(cfg.far.sources))
    far, far_grid = build_far(cfg, frame, raw_root)
    log.info("Building near terrain (%s)", ", ".join(cfg.near.sources))
    near, near_grid, coverage = build_near(cfg, frame, raw_root, far, far_grid)
    ours = territory.from_osm(
        osm.fetch_ski_areas(frame.bounds_in("EPSG:4326", near_grid.extent), raw_root),
        frame,
        cfg.area or near_grid.extent,
    )
    log.info("Grading pistes into the terrain")
    piste_elements = osm.fetch_pistes(frame.bounds_in("EPSG:4326", near_grid.extent), raw_root)
    piste_runs, piste_shapes = pistes.collect(piste_elements, frame, near_grid.extent, ours)
    # The runs as mapped, for the fit check, then fitted to the raw terrain (piste_fit).
    mapped_runs, mapped_shapes = pistes.collect(piste_elements, frame, near_grid.extent, ours)
    piste_shapes, fit_stats = fit_pistes(piste_runs, piste_shapes, near, near_grid, frame, raw_root)
    log.info("Piste fit: %s", fit_stats)
    graded = grading.grade(piste_runs, near, near_grid, piste_fit.corridors(piste_shapes))
    log.info(
        "Graded %d runs (%.0f km): climbing along them %.0f m -> %.0f m, max fill %.1f m",
        graded["runs"],
        graded["km"],
        graded["climbBefore"],
        graded["climbAfter"],
        graded["maxFill"],
    )
    # Roads after the pistes (nowhere on a run: the piste's grading stays) and before
    # the airfields (a runway wins where a road meets it).
    log.info("Building roads into the terrain (OpenStreetMap)")
    groomed_shapes = [geom for idx, geom, _, _ in piste_shapes if piste_runs[idx - 1]["groomed"]]
    road_list = roads.collect(
        osm.fetch_roads(frame.bounds_in("EPSG:4326", near_grid.extent), raw_root),
        frame,
        near_grid.extent,
    )
    road_grading = roads.grade(road_list, near, near_grid, groomed_shapes)
    log.info("Roads graded: %s", road_grading)
    # Airfields after the pistes (a runway is level across even where a run crosses it)
    # and before terminals and buildings, which are placed on the result.
    log.info("Building airfields (OpenStreetMap, OurAirports)")
    fields = collect_airfields(frame, raw_root, near_grid)
    airfield_grading = airfields.grade(fields, near, near_grid)
    log.info("Built into the terrain: %s", airfield_grading)
    stitch_far_to_near(far, far_grid, near, near_grid)

    log.info("Building lifts and buildings (OpenStreetMap)")
    feature_data = build_features(
        cfg, frame, raw_root, near, near_grid, far, far_grid, ours, [s[1] for s in piste_shapes]
    )
    clearance = feature_data.pop("_clearance")
    lidar_heights = feature_data.pop("_heights")
    notches = feature_data.pop("_notches")
    places = osm.fetch_places(frame.bounds_in("EPSG:4326", near_grid.extent), raw_root)
    places += [
        {"type": "node", "lat": p.lat, "lon": p.lon, "tags": {"name": n, "place": "village"}}
        for p, n in zip(cfg.places, cfg.place_names, strict=True)
    ]
    feature_data["places"] = map_places(places, frame, near_grid.extent)
    start_bases = base_finder.find_bases(
        places,
        feature_data["lifts"],
        feature_data["buildings"],
        frame,
        ours,  # not the villages of a neighbouring resort
        lambda e, n: sample_bilinear(near, near_grid, e, n),
    )
    log.info("Start locations: %s", ", ".join(b["name"] for b in start_bases) or "none")
    if cfg.landmarks:
        validation = validate_landmarks(cfg, frame, near, near_grid)
    else:
        validation = validate_peaks(feature_data["peaks"], near_grid.extent)

    # Restaurants level their sites into the terrain, so they go before anything that's
    # placed at a stored height on it (piste markers, floodlights, snow park features).
    feature_data["restaurants"] = restaurants.extract(
        osm.fetch_restaurants(frame.bounds_in("EPSG:4326", near_grid.extent), raw_root),
        frame,
        ours,
        near,
        near_grid,
        feature_data["buildings"],
        feature_data["lifts"],
        pistes.summarise(piste_runs, lambda e, n: sample_bilinear(near, near_grid, e, n)),
        start_bases,
    )

    # Airfield records on the final ground (after terminals and hut sites), with rooftop
    # helipads on their buildings.
    def ground_now(e, n):
        return sample_bilinear(near, near_grid, e, n)

    terminal_pads = [
        Point(t["east"], t["north"]).buffer((t["length"] + t["back"] + t["width"]) / 2)
        for lift in feature_data["lifts"]
        for t in lift["terminals"]
    ]
    feature_data["airfields"] = airfields.finish(
        fields, ground_now, feature_data["buildings"], terminal_pads
    )
    runway_checks = airfields.validate(fields, ground_now, cfg.runways)
    feature_data["roads"] = roads.finish(
        road_list,
        feature_data["buildings"],
        groomed_shapes,
        airfields.surface_shapes(fields),
        terminal_pads,
    )
    log.info("Building pistes (OpenStreetMap)")
    pistes_meta = build_pistes(
        near,
        near_grid,
        out_dir,
        piste_runs,
        piste_shapes,
        feature_data,
        (mapped_runs, mapped_shapes),
        fit_stats,
    )
    piste_fit_meta = pistes_meta.pop("_fit")
    piste_records = json.loads((out_dir / "pistes.json").read_text())["pistes"]
    road_factor = round(pistes_meta["overlay"]["cellSize"] / pistes.RASTER_CELL)
    roads.raster(road_list, near_grid.extent, road_factor).save(
        out_dir / "roads.png", optimize=True
    )

    # On-mountain signposts from the piste graph, lifts and places (the post avoids runs,
    # buildings and terminal pads). Before land cover, so a clearing is cut round each post.
    log.info("Placing signposts (piste graph, lifts, places)")
    signpost_data = signposts.place(
        piste_records,
        feature_data["lifts"],
        feature_data["places"],
        ground_now,
        [*signposts.building_obstacles(feature_data["buildings"]), *terminal_pads],
    )
    (out_dir / "signposts.json").write_text(
        json.dumps(signpost_data, ensure_ascii=False, separators=(",", ":"))
    )
    log.info("Signposts: %s", signpost_data["stats"])

    feature_data["borders"] = borders.build(
        osm.fetch_borders(frame.bounds_in("EPSG:4326", near_grid.extent), raw_root),
        frame,
        near_grid.extent,
        lambda q: osm.query(q, raw_root, "countries either side of the borders"),
    )

    log.info("Building land cover (ESA WorldCover)")
    land_cover, land_stats, tree_cover = landcover.build(
        frame,
        raw_root,
        out_dir,
        near,
        near_grid,
        far_grid,
        piste_shapes,
        {r["index"] for r in piste_runs if r["groomed"]},
        feature_data,
        # Skiable off-piste routes (not walking ones) get a glade through any forest.
        {r["index"] for r in piste_runs if not r["groomed"] and r["type"] != "hike"},
        [
            *airfields.clearing_shapes(fields),
            *roads.clearing_shapes(road_list),
            *signposts.clearing_shapes(signpost_data),
        ],
    )

    # Every carrier clears the final ground (after hut sites and everything else): a hut
    # levelled beside a station can fill a notch back in, so notch again where needed.
    def final_ground(e, n):
        return sample_bilinear(near, near_grid, e, n)

    by_id = {lift["id"]: lift["terminals"] for lift in feature_data["lifts"]}
    again = carrier_clearance.notch(feature_data["lifts"], by_id, near, near_grid, final_ground)
    if again:
        carrier_clearance.reseat_towers(feature_data["lifts"], final_ground)
        log.info("Carrier clearance: %d station ends notched again on the final ground", len(again))
    carriers = carrier_clearance.validate(feature_data["lifts"], final_ground)
    carriers["notches"] = carrier_clearance.merge_notches(notches + again)
    for c in carriers["conflicts"][:20]:
        log.warning(
            "Carrier touches the ground: %s (%s) %.0f-%.0f m along, %.1f m under%s",
            c["name"] or c["lift"],
            c["type"],
            c["from"],
            c["to"],
            c["shortfall"],
            f" ({c['outside']:.0f} m outside the {c['station']} station)" if c["station"] else "",
        )
    log.info(
        "Carrier clearance: %d lifts checked, %d stretches still touch the ground",
        carriers["checked"],
        len(carriers["conflicts"]),
    )

    log.info("Writing outputs to %s", out_dir)
    (out_dir / "features.json").write_text(json.dumps(feature_data, separators=(",", ":")))
    near_meta = write_heightmap(out_dir / "terrain-near.bin", near, near_grid)
    far_meta = write_heightmap(out_dir / "terrain-far.bin", far, far_grid)

    factor = max(1, round(cfg.minimap.cell_size / near_grid.cell_size))
    mm_heights = minimap.downsample(near, factor)
    mm_cell = near_grid.cell_size * factor
    ext = near_grid.extent
    # Each minimap pixel covers a block of grid samples; its edges are half a sample out.
    half = near_grid.cell_size / 2
    image = minimap.render(mm_heights, mm_cell, cfg.minimap.contour_interval)
    minimap.shade_forest(image, tree_cover, ext.west - half, ext.north + half, mm_cell)
    # The bare relief, for the world map zoomed in past the image's resolution: it draws
    # runs, buildings and lifts as shapes on top, so they stay sharp.
    image.save(out_dir / "minimap-base.png", optimize=True)
    minimap.draw_roads(image, feature_data["roads"], ext.west - half, ext.north + half, mm_cell)
    minimap.draw_pistes(image, piste_records, ext.west - half, ext.north + half, mm_cell)
    minimap.draw_features(image, feature_data, ext.west - half, ext.north + half, mm_cell)
    image.save(out_dir / "minimap.png", optimize=True)
    minimap.preview(image).save(out_dir / "preview.jpg", quality=82, optimize=True)
    minimap_meta = {
        "file": "minimap.png",
        "base": "minimap-base.png",
        "extent": {
            "west": ext.west - half,
            "north": ext.north + half,
            "east": ext.west - half + mm_heights.shape[1] * mm_cell,
            "south": ext.north + half - mm_heights.shape[0] * mm_cell,
        },
    }

    spawn_east, spawn_north = frame.to_local(cfg.spawn.lon, cfg.spawn.lat)
    now = datetime.now(UTC).replace(microsecond=0).isoformat()
    # Copernicus fills the near grid outside other sources, directly or via the far grid.
    copernicus_near = round(coverage.get("copernicus-glo30", 0) + coverage.get("far", 0), 6)
    manifest = {
        "version": MANIFEST_VERSION,
        "generatedAt": now,
        "build": fingerprint(resort_dir),
        "resort": {
            "id": cfg.id,
            "name": cfg.name,
            "country": cfg.country,
            "countries": list(cfg.countries),
        },
        "origin": {"lat": cfg.origin.lat, "lon": cfg.origin.lon},
        "projection": frame.proj4,
        "timezone": {"name": cfg.timezone, "utcOffsetHours": utc_offset_hours(cfg.timezone)},
        "spawn": {
            "east": round(spawn_east, 2),
            "north": round(spawn_north, 2),
            "altitude": cfg.spawn.altitude
            if cfg.spawn.altitude is not None
            else round(float(sample_bilinear(near, near_grid, spawn_east, spawn_north)) + 150),
            "heading": cfg.spawn.heading,
        },
        "terrain": {"near": near_meta, "far": far_meta},
        "bases": start_bases,
        "minimap": minimap_meta,
        "pistes": pistes_meta,
        "features": {
            "file": "features.json",
            "lifts": len(feature_data["lifts"]),
            "buildings": len(feature_data["buildings"]),
            "peaks": len(feature_data["peaks"]),
            "restaurants": len(feature_data["restaurants"]),
            "airfields": {
                "aerodromes": len(feature_data["airfields"]["aerodromes"]),
                "runways": len(feature_data["airfields"]["runways"]),
                "helipads": len(feature_data["airfields"]["helipads"]),
                "graded": airfield_grading,
                # The paint isn't data: the sim draws it to the standard.
                "markings": {
                    "synthetic": True,
                    "basis": "ICAO Annex 14 Vol. I/II (threshold, designator, centreline, "
                    "aiming point and edge markings; helipad H and TLOF), from each "
                    "runway's OSM ref, width and length",
                },
                "winter": "paved surfaces cleared with ploughed snowbanks (gaps every "
                f"{airfields.BANK_RUN:.0f} m); others groomed snow with edge markers",
            },
        },
        "roads": roads.manifest_entry(feature_data["roads"], road_grading, pistes_meta),
        # Optional (like roads): the sim shows no signs when it's absent. No version bump.
        "signposts": signposts.manifest_entry(signpost_data),
        "landCover": land_cover,
        "validation": {
            "landmarks": validation,
            "pisteGrading": graded,
            "pisteFit": piste_fit_meta,
            "nearCoverage": coverage,
            "liftClearance": clearance,
            "carrierClearance": carriers,
            "landCover": land_stats,
            "runways": runway_checks,
        },
        "provenance": [
            *(
                {
                    "layer": "terrain.near",
                    **ign.LAYERS[source].provenance,
                    "processedResolution": near_grid.cell_size,
                    "coverage": fraction,
                }
                for source, fraction in coverage.items()
                if source in ign.LAYERS and fraction > 0
            ),
            *(
                [
                    {
                        "layer": "terrain.near",
                        **copernicus.PROVENANCE,
                        "processedResolution": near_grid.cell_size,
                        "coverage": copernicus_near,
                    }
                ]
                if copernicus_near > 0
                else []
            ),
            {
                "layer": "terrain.far",
                **copernicus.PROVENANCE,
                "processedResolution": far_grid.cell_size,
            },
            {"layer": "features", **osm.PROVENANCE},
            {"layer": "features.airfields", **ourairports.PROVENANCE},
            *(
                [
                    {
                        "layer": "buildings.height",
                        **ign.MNH.provenance,
                        "buildings": lidar_heights["lidar"],
                    }
                ]
                if lidar_heights["lidar"]
                else []
            ),
            {
                "layer": "landCover",
                **worldcover.PROVENANCE,
                "processedResolution": land_cover["near"]["cellSize"],
            },
        ],
    }
    path = out_dir / "manifest.json"
    path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")
    write_resort_index(out_root)
    log.info("Done: %s", path)
    return path
