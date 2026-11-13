import numpy as np
import pytest

from ski_sim_pipeline.features import (
    LIFT_PROFILES,
    display_name,
    estimate_height,
    place_supports,
)


def flat(height: float):
    return lambda east, north: np.full(np.shape(east), height, dtype=float)


def test_short_lift_on_flat_ground_needs_no_extra_towers():
    # A drag: its rope, 4 m up at the stations, sags 100² / 16000 = 0.6 m, still well
    # over its 2.5 m minimum. (A chair's 5 m station rope sagging at all would leave its
    # skis too low: real ones have towers.)
    points = np.array([[0.0, 0.0], [100.0, 0.0]])
    supports = place_supports(points, flat(2000), LIFT_PROFILES["t-bar"])
    assert [s["kind"] for s in supports] == ["station", "station"]
    assert supports[0]["top"] == 2004  # station cable height


def test_osm_intermediate_nodes_become_towers():
    points = np.array([[0.0, 0.0], [80.0, 0.0], [160.0, 0.0]])
    supports = place_supports(points, flat(2000), LIFT_PROFILES["chair_lift"])
    assert [s["kind"] for s in supports] == ["station", "tower", "station"]
    assert supports[1]["top"] == 2011


def test_long_spans_are_split():
    points = np.array([[0.0, 0.0], [1000.0, 0.0]])
    supports = place_supports(points, flat(2000), LIFT_PROFILES["chair_lift"])
    gaps = np.diff([s["east"] for s in supports])
    assert supports[1]["kind"] == "synthetic-tower"
    assert gaps.max() <= LIFT_PROFILES["chair_lift"].max_span


def test_towers_keep_the_uphill_track_clear_on_a_side_slope():
    # A 25° side slope across the line: the ground under the uphill track (gauge / 2 to
    # the side) is ~1.2 m higher than under the centre, and that's what the chairs clear.
    def side_slope(east, north):
        return 2000 + 30 * np.exp(-(((np.asarray(east) - 150) / 40) ** 2)) + 0.47 * north

    profile = LIFT_PROFILES["chair_lift"]
    supports = place_supports(np.array([[0.0, 0.0], [300.0, 0.0]]), side_slope, profile)
    for a, b in zip(supports, supports[1:], strict=False):
        t = np.linspace(0, 1, 200)
        east = a["east"] + (b["east"] - a["east"]) * t
        cable = a["top"] + (b["top"] - a["top"]) * t
        uphill = side_slope(east, profile.gauge / 2)
        # Measured over the uphill track at the ends too (a station's own height there).
        ends = (cable[0] - uphill[0], cable[-1] - uphill[-1])
        needed = np.minimum(profile.min_clearance, ends[0] + (ends[1] - ends[0]) * t)
        assert (cable - uphill - needed).min() >= -1.0


def test_towers_keep_cable_clear_of_a_ridge():
    # A 30 m bump halfway along a 250 m gondola.
    def ridge(east, north):
        return 2000 + 30 * np.exp(-(((np.asarray(east) - 125) / 20) ** 2))

    profile = LIFT_PROFILES["gondola"]
    supports = place_supports(np.array([[0.0, 0.0], [250.0, 0.0]]), ridge, profile)
    assert any(s["kind"] == "synthetic-tower" for s in supports)
    for a, b in zip(supports, supports[1:], strict=False):
        t = np.linspace(0, 1, 200)
        east = a["east"] + (b["east"] - a["east"]) * t
        cable = a["top"] + (b["top"] - a["top"]) * t
        # Full clearance, tapering to the supports' own heights at the stations.
        ends = (a["top"] - a["ground"], b["top"] - b["ground"])
        needed = np.minimum(profile.min_clearance, ends[0] + (ends[1] - ends[0]) * t)
        assert (cable - ridge(east, 0) - needed).min() >= -1.0


@pytest.mark.parametrize(
    ("tags", "area", "expected"),
    [
        ({"building": "yes", "height": "12 m"}, 100, (12.0, "osm-height")),
        ({"building": "apartments", "building:levels": "6"}, 500, (19.5, "osm-levels")),
        ({"building": "chapel"}, 50, (7.0, "estimate")),
        ({"building": "yes"}, 20, (3.5, "estimate")),
        ({"building": "yes"}, 2000, (20.0, "estimate")),
        ({"aerialway": "station"}, 300, (8.0, "estimate")),
    ],
)
def test_estimate_height(tags, area, expected):
    assert estimate_height(tags, area) == expected


def test_peaks_snap_to_summit_and_filter_far_minor_peaks():
    from ski_sim_pipeline.config import Extent, GeoPoint
    from ski_sim_pipeline.features import extract_peaks
    from ski_sim_pipeline.frame import LocalFrame
    from ski_sim_pipeline.grid import Grid

    frame = LocalFrame(GeoPoint(45.0, 6.0))
    near_grid = Grid(Extent(-500, 500, -500, 500), 10)
    far_grid = Grid(Extent(-20000, 20000, -20000, 20000), 100)
    near = np.full((near_grid.height, near_grid.width), 2000.0)
    near[50, 52] = 2500.0  # true summit 20 m east of the origin
    far = np.full((far_grid.height, far_grid.width), 1000.0)

    def node(i, name, east, north, ele):
        lon, lat = frame.to_lonlat(east, north)
        return {"type": "node", "id": i, "lat": lat, "lon": lon, "tags": {"name": name, "ele": ele}}

    peaks = extract_peaks(
        [
            node(1, "Near", 0, 0, "2501"),
            node(2, "Far big", 10000, 0, "3900"),
            node(3, "Far small", -10000, 0, "2900"),
        ],
        frame,
        near,
        near_grid,
        far,
        far_grid,
    )
    by_name = {p["name"]: p for p in peaks}
    assert set(by_name) == {"Near", "Far big"}
    assert by_name["Near"]["east"] == pytest.approx(20)
    assert by_name["Near"]["ground"] == 2500
    assert by_name["Near"]["ele"] == 2501


def test_closed_and_tiny_aerialway_ways_are_not_lifts():
    from ski_sim_pipeline.config import Extent, GeoPoint
    from ski_sim_pipeline.features import extract_lifts
    from ski_sim_pipeline.frame import LocalFrame

    frame = LocalFrame(GeoPoint(45.0, 6.0))

    def way(i, corners):
        geometry = []
        for east, north in corners:
            lon, lat = frame.to_lonlat(east, north)
            geometry.append({"lat": lat, "lon": lon})
        return {"type": "way", "id": i, "tags": {"aerialway": "chair_lift"}, "geometry": geometry}

    def ground(east, north):
        return 2000.0 + np.asarray(north) * 0.3

    lifts = extract_lifts(
        [
            way(1, [(0, 0), (0, 800)]),
            way(2, [(100, 0), (110, 0), (110, 10), (100, 10), (100, 0)]),  # station outline
            way(3, [(300, 0), (314, 0)]),  # an angle station's turn, mapped as its own way
        ],
        frame,
        Extent(-1000, 1000, -1000, 1000),
        ground,
        [],
    )
    assert [lift["id"] for lift in lifts] == [1]


def test_lifts_of_a_neighbouring_resort_are_left_out():
    from ski_sim_pipeline.config import Extent, GeoPoint
    from ski_sim_pipeline.features import extract_lifts
    from ski_sim_pipeline.frame import LocalFrame

    frame = LocalFrame(GeoPoint(45.0, 6.0))

    def way(i, corners):
        geometry = []
        for east, north in corners:
            lon, lat = frame.to_lonlat(east, north)
            geometry.append({"lat": lat, "lon": lon})
        return {"type": "way", "id": i, "tags": {"aerialway": "chair_lift"}, "geometry": geometry}

    lifts = extract_lifts(
        [
            way(1, [(0, 0), (0, 800)]),  # ours
            way(2, [(400, 0), (700, 300)]),  # top station just past our bounds: still ours
            way(3, [(800, 0), (800, 700)]),  # the resort next door, in the terrain margin
        ],
        frame,
        Extent(-1000, 1000, -1000, 1000),
        lambda east, north: 2000.0 + np.asarray(north) * 0.3,
        [],
        area=Extent(-500, 500, -500, 900),
    )
    assert [lift["id"] for lift in lifts] == [1, 2]


@pytest.mark.parametrize(
    ("value", "seconds"),
    [("04:45", 285), ("3", 180), ("12", 720), ("1:02:00", 3720), ("abc", None), (None, None)],
)
def test_parse_duration(value, seconds):
    from ski_sim_pipeline.features import parse_duration

    assert parse_duration(value) == seconds


def test_lift_specs():
    from ski_sim_pipeline.features import lift_specs

    specs = lift_specs(
        {
            "aerialway:occupancy": "6",
            "aerialway:capacity": "4000",
            "aerialway:duration": "04:45",
            "aerialway:bubble": "no",
        }
    )
    assert specs == {"occupancy": 6, "capacity": 4000.0, "duration": 285.0, "bubble": False}
    assert lift_specs({})["occupancy"] is None


def test_gable_roof_ridge_runs_along_the_long_side():
    from shapely.geometry import Polygon

    from ski_sim_pipeline.features import gable_roof

    roof = gable_roof(Polygon([(0, 0), (20, 0), (20, 8), (0, 8)]), "yes", None)
    (ax, ay), (bx, by) = roof["ridge"]
    assert ay == pytest.approx(4) and by == pytest.approx(4)  # ridge along x, mid-depth
    assert roof["halfWidth"] == pytest.approx(4)
    assert len(roof["faces"]) == 2
    assert roof["rise"] == pytest.approx(4 * np.tan(np.radians(24)), abs=0.01)


def test_l_shaped_footprints_split_into_planar_faces():
    from shapely.geometry import Polygon

    from ski_sim_pipeline.features import gable_roof

    roof = gable_roof(
        Polygon([(0, 0), (30, 0), (30, 10), (10, 10), (10, 25), (0, 25)]), "yes", None
    )
    assert roof is not None
    assert sum(Polygon(f).area for f in roof["faces"]) == pytest.approx(30 * 10 + 10 * 15, rel=1e-3)


def test_large_industrial_buildings_keep_flat_roofs():
    from shapely.geometry import Polygon

    from ski_sim_pipeline.features import gable_roof

    assert gable_roof(Polygon([(0, 0), (40, 0), (40, 30), (0, 30)]), "industrial", None) is None


def test_duplicate_footprints_are_merged():
    from ski_sim_pipeline.features import dedupe_buildings

    square = [[0, 0], [10, 0], [10, 10], [0, 10]]
    nearly = [[0.2, 0], [10, 0], [10, 10], [0.2, 10]]
    apart = [[50, 0], [60, 0], [60, 10], [50, 10]]
    b = lambda fp, t, top: {"footprint": fp, "type": t, "top": top, "base": 0}  # noqa: E731
    out = dedupe_buildings(
        [b(square, "yes", 10), b(nearly, "lift_station", 14), b(apart, "yes", 5)]
    )
    assert len(out) == 2
    merged = next(x for x in out if x["footprint"] == square)
    assert merged["top"] == 14 and merged["type"] == "lift_station"


def test_partial_overlap_clips_the_smaller_footprint():
    from shapely.geometry import Polygon

    from ski_sim_pipeline.features import dedupe_buildings

    # The smaller square overlaps the big one by 30% of its own area (between the clip and
    # merge thresholds), so both survive but the smaller is clipped clear of the larger.
    big = [[0, 0], [20, 0], [20, 20], [0, 20]]
    small = [[17, 5], [27, 5], [27, 15], [17, 15]]
    b = lambda fp, top: {"footprint": fp, "type": "yes", "top": top, "base": 0}  # noqa: E731
    out = dedupe_buildings([b(big, 12), b(small, 8)])
    assert len(out) == 2  # neither dropped
    big_poly = Polygon(big)
    small_out = next(x for x in out if x["footprint"] != big)
    clipped = Polygon(small_out["footprint"])
    # The clipped building barely overlaps the larger one now (a hair, from the 5 cm buffer).
    assert big_poly.intersection(clipped).area < 1.0
    # It kept most of its area (the non-overlapping ~70 m²), so it wasn't mangled or dropped.
    assert clipped.area > 50


def test_display_name_prefers_english_only_for_non_latin_names():
    from ski_sim_pipeline.features import display_name

    everest = {"name": "珠穆朗玛峰 ཇོ་མོ་གླང་མ། सगरमाथा", "name:en": "Mount Everest"}
    assert display_name(everest) == "Mount Everest"
    # Latin-script local names stay local, accents and all.
    assert display_name({"name": "Aiguille de Péclet", "name:en": "Peclet Needle"}) == (
        "Aiguille de Péclet"
    )
    assert display_name({"name": "Mont Blanc / Monte Bianco"}) == "Mont Blanc / Monte Bianco"
    # No English name: keep what there is.
    assert display_name({"name": "नुप्त्से २"}) == "नुप्त्से २"
    assert display_name({}) is None


def test_cyrillic_names_without_an_english_one_are_transliterated():
    assert display_name({"name": "кв.Глазне"}) == "kv. Glazne"
    assert display_name({"name": "Банско"}) == "Bansko"
    assert display_name({"name": "Банско", "name:en": "Bansko town"}) == "Bansko town"
    assert display_name({"name": "Val Thorens"}) == "Val Thorens"


def test_wide_and_irregular_footprints_get_hip_roofs():
    from shapely.geometry import Polygon

    from ski_sim_pipeline.features import HIP_MIN_PITCH, gable_roof
    from ski_sim_pipeline.terminals import _height_at

    # A 60 x 30 m block: hipped, shallow, the ridge shortened by the half-width each end.
    roof = gable_roof(Polygon([(0, 0), (60, 0), (60, 30), (0, 30)]), "apartments", None)
    assert roof["hip"] is True
    (ax, ay), (bx, by) = roof["ridge"]
    assert sorted([ax, bx]) == pytest.approx([15, 45]) and ay == by == pytest.approx(15)
    # The pitch eases from 24° at a 9 m half-width toward HIP_MIN_PITCH at 20 m.
    pitch = 24 + (HIP_MIN_PITCH - 24) * (15 - 9) / (20 - 9)
    assert roof["rise"] == pytest.approx(15 * np.tan(np.radians(pitch)), abs=0.05)
    assert len(roof["faces"]) == 4
    assert sum(Polygon(f).area for f in roof["faces"]) == pytest.approx(1800, rel=1e-3)
    b = {"top": 100, "roof": roof}
    assert _height_at(b, 30, 15) == pytest.approx(100 + roof["rise"])  # on the ridge
    assert _height_at(b, 0, 15) == pytest.approx(100)  # the hip comes down to the end wall
    assert _height_at(b, 7.5, 15) == pytest.approx(100 + roof["rise"] / 2)
    assert _height_at(b, 30, 0) == pytest.approx(100)
    # An L-shape fills little of its box: hipped too; a plain 20 x 8 m house stays gabled.
    l_shape = gable_roof(
        Polygon([(0, 0), (30, 0), (30, 10), (10, 10), (10, 25), (0, 25)]), "yes", None
    )
    assert l_shape["hip"] is True
    assert "hip" not in gable_roof(Polygon([(0, 0), (20, 0), (20, 8), (0, 8)]), "yes", None)


def test_l_shaped_footprints_split_into_wings_with_their_own_roofs():
    from shapely.geometry import Polygon

    from ski_sim_pipeline.features import split_wings

    l_shape = Polygon([(0, 0), (40, 0), (40, 12), (12, 12), (12, 30), (0, 30)])
    wings = split_wings(l_shape)
    assert len(wings) == 2
    assert sum(w.area for w in wings) == pytest.approx(l_shape.area, rel=1e-3)
    assert all(w.area / w.minimum_rotated_rectangle.area > 0.98 for w in wings)
    # A plain block, or a small house, stays whole.
    assert len(split_wings(Polygon([(0, 0), (40, 0), (40, 15), (0, 15)]))) == 1
    assert len(split_wings(Polygon([(0, 0), (12, 0), (12, 4), (4, 4), (4, 12), (0, 12)]))) == 1
    # A 2 m bay window isn't a wing.
    bay = Polygon([(0, 0), (30, 0), (30, 15), (18, 15), (18, 17), (12, 17), (12, 15), (0, 15)])
    assert len(split_wings(bay)) == 1


def test_roof_shape_tags_choose_gable_or_hip():
    from shapely.geometry import Polygon

    from ski_sim_pipeline.features import gable_roof

    wide = Polygon([(0, 0), (60, 0), (60, 30), (0, 30)])
    assert "hip" not in gable_roof(wide, "yes", "gabled")
    narrow = Polygon([(0, 0), (20, 0), (20, 8), (0, 8)])
    assert gable_roof(narrow, "yes", "hipped")["hip"] is True
