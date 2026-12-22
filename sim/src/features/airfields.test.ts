import { describe, expect, it } from 'vitest';
import { InstancedMesh, type Mesh, Matrix4, Vector3 } from 'three/webgpu';

import {
  airfieldSolids,
  createAirfields,
  LAYER,
  PAINT_LIFT,
  SNOW_PAINT,
  Polyline,
  snowRunwayDye,
  surfaceLift,
  sockPose,
  WINDSOCK,
} from './airfields';
import { ObstacleIndex } from './obstacles';
import type { Airfields } from './types';

const flat = () => 1000;

const DATA: Airfields = {
  aerodromes: [],
  runways: [
    {
      id: 1,
      ref: '09/27',
      designators: ['09', '27'],
      line: [
        [0, 0],
        [400, 0],
      ],
      length: 400,
      width: 30,
      heading: 90,
      surface: 'asphalt',
      winter: 'cleared',
      ends: [1000, 1000],
      source: 'osm',
    },
  ],
  taxiways: [],
  aprons: [],
  helipads: [
    {
      id: 2,
      name: null,
      east: 0,
      north: 100,
      ring: null,
      shape: 'square',
      size: 15,
      heading: 0,
      surface: null,
      winter: 'groomed',
      roof: false,
      building: null,
      top: 1000,
    },
  ],
  windsocks: [{ id: 3, east: 50, north: 40, ground: 1000 }],
  snowbanks: [
    [
      [0, 18],
      [50, 18],
    ],
  ],
  markers: [[0, 108, 1000]],
};

describe('airfields', () => {
  it('walks along a polyline, right of its direction', () => {
    const line = new Polyline([
      [0, 0],
      [0, 10],
      [10, 10],
    ]);
    expect(line.length).toBe(20);
    expect(line.at(5)).toEqual([0, 5]);
    // Heading north, the right is east.
    expect(line.at(5, 2)).toEqual([2, 5]);
    // Round the corner, heading east: the right is south.
    const [e, n] = line.at(15, 2);
    expect(e).toBeCloseTo(5);
    expect(n).toBeCloseTo(8);
  });

  it('hangs a windsock limp in still air and straight out downwind in 15 kt', () => {
    const still = sockPose(0, 0, 0, 0);
    expect(still.droop).toBeGreaterThan(60);
    const windy = sockPose(8, 270, 0, 0); // from the west
    expect(windy.droop).toBeLessThan(5);
    expect(((windy.bearing % 360) + 360) % 360).toBeCloseTo(90, -1); // blows east
  });

  it('makes snowbanks, edge markers and windsock masts solid, and lets a skier over a bank', () => {
    const index = new ObstacleIndex(airfieldSolids(DATA, flat));
    // Into the snowbank from the runway side.
    const p = new Vector3(25, 1000, -17.4);
    const v = new Vector3(0, 0, -5); // heading north
    expect(index.resolve(p, v)).toBe(true);
    expect(v.z).toBeCloseTo(0);
    // Into the mast.
    expect(index.resolve(new Vector3(50.1, 1000, -40), new Vector3(1, 0, 0))).toBe(true);
    // Into a marker cone.
    expect(index.resolve(new Vector3(0.2, 1000, -108), new Vector3(1, 0, 0))).toBe(true);
    // Jumping clear over the bank.
    expect(index.resolve(new Vector3(25, 1001.5, -18), new Vector3(0, 0, -5))).toBe(false);
    // Out on the runway: nothing.
    expect(index.resolve(new Vector3(200, 1000, 0), new Vector3(0, 0, -5))).toBe(false);
  });

  it('builds the surfaces, the paint on the snow and one instanced mesh for the socks', () => {
    const meshes = createAirfields(DATA, flat);
    expect(meshes.root.children.map((c) => c.name)).toEqual([
      'airfield-surfaces',
      'airfield-snow-paint',
      'windsocks',
    ]);
    meshes.update(8, 270, 1);
    const sock = meshes.root.getObjectByName('windsocks') as InstancedMesh;
    const m = new Matrix4();
    sock.getMatrixAt(0, m);
    const pos = new Vector3().setFromMatrixPosition(m);
    expect(pos.y).toBeCloseTo(1000 + WINDSOCK.mast);
    // The sock's +x (its length) points downwind: east, so +x in world.
    const tip = new Vector3(WINDSOCK.length, 0, 0).applyMatrix4(m);
    expect(tip.x - pos.x).toBeGreaterThan(3);
  });
});

describe('paint on the snow', () => {
  it("lies on the snow (you ski over a snow pad's markings, not under them), casting no shadow", () => {
    const paint = createAirfields(DATA, flat).root.getObjectByName('airfield-snow-paint') as Mesh;
    const y = paint.geometry.getAttribute('position');
    for (let i = 0; i < y.count; i++) expect(y.getY(i)).toBeCloseTo(1000 + SNOW_PAINT.lift, 3);
    expect(paint.castShadow).toBe(false);
  });

  it('is stood on at its own small lift, so skis stay on top', () => {
    const lift = surfaceLift(DATA);
    expect(lift(0, 100)).toBe(SNOW_PAINT.lift);
    expect(SNOW_PAINT.lift).toBeLessThan(LAYER.apron); // skied, not walked (main.ts paved)
  });
});

describe('surface layers', () => {
  it('stacks every kind on its own plane, paint under the next layer up', () => {
    // Coincident planes flicker between their colours (a helipad on an apron).
    const order = [LAYER.apron, LAYER.taxiway, LAYER.runway, LAYER.helipad];
    for (let i = 1; i < order.length; i++) {
      expect(order[i]! - order[i - 1]!).toBeGreaterThan(PAINT_LIFT + 0.005);
    }
  });
});

describe('a groomed snow runway', () => {
  it('is marked in dye: both ends across the width, dashed edges and centreline', () => {
    const marks = snowRunwayDye(435, 12.2);
    const ends = marks.filter((m) => m.v1 - m.v0 > 12);
    expect(ends).toHaveLength(2);
    expect(ends[0]!.u0).toBe(0);
    expect(ends[1]!.u1).toBeCloseTo(435);
    const dashes = marks.filter((m) => m.v1 - m.v0 < 1);
    expect(dashes.length).toBeGreaterThan(40); // three rows of ~17
    for (const m of marks) {
      expect(m.u0).toBeGreaterThanOrEqual(0);
      expect(m.u1).toBeLessThanOrEqual(435);
      expect(m.v0).toBeGreaterThanOrEqual(-6.1 - 1e-9);
      expect(m.v1).toBeLessThanOrEqual(6.1 + 1e-9);
    }
  });
});

describe('surfaceLift', () => {
  it('puts feet on the drawn tarmac and leaves the snow alone', () => {
    const lift = surfaceLift(DATA);
    expect(lift(200, 0)).toBe(LAYER.runway);
    expect(lift(200, 14)).toBe(LAYER.runway);
    expect(lift(200, 16)).toBe(0); // off the 30 m wide runway
    expect(lift(-5, 0)).toBe(0); // beyond its end
    expect(lift(5000, 5000)).toBe(0);
  });
});
