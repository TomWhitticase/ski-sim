import math

import numpy as np
from shapely.geometry import LineString, Point

from ski_sim_pipeline import piste_fit
from ski_sim_pipeline.config import Extent
from ski_sim_pipeline.grading import MAX_BENCH, MAX_CROSS, grade
from ski_sim_pipeline.grid import Grid, sample_bilinear
from ski_sim_pipeline.piste_fit import corridors, fit, fit_line, measure, slope_degrees

GRID = Grid(Extent(-200, 800, -300, 300), 4)
BLUE_HALF = 17.5  # pistes.DEFAULT_WIDTH[2] / 2


def terrain(fn) -> np.ndarray:
    east, north = GRID.coords()
    e, n = np.meshgrid(east, north)
    return fn(e, n).astype(np.float32)


def samplers(heights):
    slope = slope_degrees(heights, GRID.cell_size)
    return (
        lambda e, n: sample_bilinear(heights, GRID, e, n),
        lambda e, n: sample_bilinear(slope, GRID, e, n),
    )


def piste(coords, difficulty=2) -> dict:
    line = LineString(coords)
    return {
        "index": 1,
        "name": "Test",
        "type": "downhill",
        "difficulty": difficulty,
        "groomed": True,
        "lines": [line],
        "areas": [],
        "bridges": [],
        "tunnels": [],
        "lit": [line],
    }


def reach(polygon, e: float, n: float, direction: tuple[float, float]) -> float:
    """How far the polygon reaches from (e, n) along `direction` (1 m steps)."""
    d = 0.0
    while polygon.contains(Point(e + direction[0] * (d + 1), n + direction[1] * (d + 1))):
        d += 1
    return d


def test_an_edge_stops_at_a_cliff_beside_the_run():
    # A 12° slope falling east (the run goes straight down it), and 8 m north of the run
    # a 60° cliff rising out of it. South of the run it carries on, skiable.
    def ground(e, n):
        cliff = np.clip(n - 8, 0, None) * math.tan(math.radians(60))
        return 2500 - e * math.tan(math.radians(12)) + cliff

    heights = terrain(ground)
    g, s = samplers(heights)
    line = LineString([(0, 0), (600, 0)])
    fitted, polygon, _ = fit_line(line, 2 * BLUE_HALF, 2, g, s)
    # The line is on skiable snow: at most nudged a step off the cliff's foot, never toward it.
    ys = np.asarray(fitted.coords)[:, 1]
    assert ys.max() <= 0.01 and ys.min() >= -2.01
    for e in (150, 300, 450):
        assert reach(polygon, e, ys.min(), (0, 1)) <= 11  # stops at the foot of the cliff
        assert reach(polygon, e, 0, (0, -1)) >= BLUE_HALF - 1  # full width on the other side


def test_a_line_drawn_up_the_side_of_a_valley_is_snapped_to_its_floor():
    # A valley running east (falling 10%) with a 24 m wide floor and 40° walls; the run is
    # mapped 16 m up its north wall for most of its length (its ends on the floor).
    wall = math.tan(math.radians(40))

    def ground(e, n):
        return 2500 - 0.1 * e + np.clip(np.abs(n) - 12, 0, None) * wall

    heights = terrain(ground)
    g, s = samplers(heights)
    line = LineString([(0, 0), (60, 16), (540, 16), (600, 0)])
    fitted, polygon, stats = fit_line(line, 2 * BLUE_HALF, 2, g, s)
    for e in (150, 300, 450):
        across = LineString([(e, -60), (e, 60)]).intersection(fitted)
        assert abs(across.y) <= 6, across  # on the 24 m floor, not 16 m up the wall
        # Its corridor stays on the floor too: off the walls on both sides.
        assert across.y + reach(polygon, e, across.y, (0, 1)) <= 14
        assert across.y - reach(polygon, e, across.y, (0, -1)) >= -14
    assert stats["shifted"] > 300
    # The ends stay where OSM has them, so the run still meets its neighbours.
    assert fitted.coords[0] == (0, 0) and fitted.coords[-1] == (600, 0)


def test_a_traverse_is_drawn_as_wide_as_its_graded_bench():
    # A blue run traversing a 30° side slope: grading builds a narrow bench, and the
    # corridor (drawn edge) is that bench, not the default 35 m.
    side = math.tan(math.radians(30))
    heights = terrain(lambda e, n: 2000 + side * n - 0.06 * e)
    g, s = samplers(heights)
    p = piste([(0, 0), (600, 0)])
    shapes, stats = fit([p], [(1, p["lines"][0].buffer(BLUE_HALF), False, p["lines"][0])], g, s)
    polygon = shapes[0][1]
    bench = MAX_BENCH / (side - math.tan(math.radians(MAX_CROSS[2])))
    for e in (150, 300, 450):
        up, down = reach(polygon, e, 0, (0, 1)), reach(polygon, e, 0, (0, -1))
        assert abs(up - bench) <= 2.5 and abs(down - bench) <= 2.5
    assert stats["narrowedKm"] > 0.4

    # Grading benches the same corridor: level across inside it, the bank beyond.
    grade([p], heights, GRID, corridors(shapes))
    for e in (200, 400):
        inside = sample_bilinear(heights, GRID, np.array([e, e]), np.array([bench - 1, 1 - bench]))
        assert abs(inside[0] - inside[1]) / (2 * bench - 2) <= math.tan(math.radians(6))


def test_fit_replaces_the_line_in_the_record_and_leaves_bridges_and_areas_alone():
    heights = terrain(lambda e, n: 2500 - 0.2 * e)
    g, s = samplers(heights)
    p = piste([(0, 0), (500, 0)])
    bridge = LineString([(500, 0), (560, 0)])
    p["bridges"] = [bridge]
    area = Point(300, 100).buffer(40)
    p["areas"] = [area]
    shapes = [
        (1, p["lines"][0].buffer(BLUE_HALF), False, p["lines"][0]),
        (1, bridge.buffer(BLUE_HALF), False, bridge),
        (1, area, True, None),
    ]
    out, stats = fit([p], shapes, g, s)
    assert stats["lines"] == 1
    assert out[0][3] is p["lines"][0] and p["lit"][0] is p["lines"][0]
    assert out[1][1] is shapes[1][1] and out[2][1] is area
    # On an open 11° slope the corridor is the old buffer, give or take the end caps.
    assert abs(out[0][1].area - shapes[0][1].area) / shapes[0][1].area < 0.03


def test_measure_counts_coverage_and_edges_on_ground_too_steep_for_the_run():
    # 10° slope, with a 50° band at columns 20+; one blue run covering columns 5-25.
    cell = 4.0
    east = np.arange(40) * cell
    h = np.where(east < 80, -east * math.tan(math.radians(10)), 0.0)
    h = h + np.where(east >= 80, -(80 * math.tan(math.radians(10))) - (east - 80) * 1.19, 0)
    heights = np.tile(h, (30, 1)).astype(np.float32)
    coverage = np.zeros_like(heights)
    coverage[:, 5:26] = 1.0
    coverage[:, 25] = 0.5  # its edge, on the steep band
    coverage[:, 5] = 0.5  # its other edge, on the 10° slope
    run_id = (coverage > 0).astype(np.int32)
    result = measure(heights, cell, coverage, run_id, np.array([-1, 2]))
    assert result["runs"] == 1
    assert 0.2 < result["overLimit"] < 0.35  # columns 20-25 of 5-25
    assert abs(result["edgeSteep"] - 0.5) < 1e-6
    assert result["perRun"][1]["edge"] == 60
    assert piste_fit.summary(result).keys() == {
        "runs",
        "areaKm2",
        "steepShare",
        "overLimit",
        "edgeSteep",
    }
