import assert from "node:assert";
import { describe, it } from "node:test";
import { VectorTile } from "@mapbox/vector-tile";
import { PbfReader } from "pbf";

import { PMTiles, TileType } from "../src/index";
import { type QueryPointResult, queryPoint } from "../src/query";
import {
  METERS_PER_DEGREE,
  type TileGeometry,
  distanceToGeometry,
} from "../src/query/geometry";
import { MAX_TILES, normalizeLng, tilesInRadius } from "../src/query/tiles";
import {
  type FixtureFeature,
  type Position,
  encodeTile,
  fakeArchive,
  tileAt,
} from "./mvt";
// Starts the mock server that serves test_fixture_1.pmtiles.
import "./utils";

/** Passes when `actual` is within `tolerance` of `expected`. */
function assertClose(actual: number, expected: number, tolerance: number) {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${actual} is not within ${tolerance} of ${expected}`
  );
}

// Every queryPoint test reads zoom 12 near the equator and the prime meridian.
// There the tile 12/2048/2047 spans longitude 0 to 0.0879 and latitude 0 to
// 0.0879, so a point at HERE is in the middle of it, and the tile edges are
// easy to find.
const ZOOM = 12;
const HERE: Position = [0.044, 0.044];
const APPROX_METERS_PER_DEGREE = 111_195;

type Tiles = Record<string, Uint8Array>;

/** The tile that holds `at`, filled with `layers`, ready for an archive. */
function tileWith(
  at: Position,
  layers: Record<string, FixtureFeature[]>
): Tiles {
  const { x, y } = tileAt(...at, ZOOM);
  return { [`${ZOOM}/${x}/${y}`]: encodeTile(ZOOM, x, y, layers) };
}

function archiveOf(...tiles: Tiles[]) {
  return fakeArchive({
    minZoom: 0,
    maxZoom: ZOOM,
    tiles: Object.assign({}, ...tiles),
  });
}

/** An archive whose only tile is the one at HERE. */
const archiveHere = (layers: Record<string, FixtureFeature[]>) =>
  archiveOf(tileWith(HERE, layers));

const pointAt = (
  lng: number,
  lat: number,
  name = "",
  id?: number
): FixtureFeature => ({
  type: "Point",
  coordinates: [lng, lat],
  properties: { name },
  id,
});

/** A point `degrees` of latitude north of HERE. */
const north = (degrees: number, name: string) =>
  pointAt(HERE[0], HERE[1] + degrees, name);

/** The corners of a square around a point. */
const square = ([lng, lat]: Position, half: number): Position[] => [
  [lng - half, lat - half],
  [lng + half, lat - half],
  [lng + half, lat + half],
  [lng - half, lat + half],
];

const area = (rings: Position[][]): FixtureFeature => ({
  type: "Polygon",
  coordinates: rings,
  properties: { name: "area" },
});

const names = (results: QueryPointResult[]) =>
  results.map((r) => r.properties.name);

/** The "z/x/y" of every tile the archive was asked for, in order. */
const fetched = (archive: { calls: { z: number; x: number; y: number }[] }) =>
  archive.calls.map(({ z, x, y }) => `${z}/${x}/${y}`).sort();

/** Meters are close enough: within 1%, or 3 m (a few tile pixels). */
function assertMeters(actual: number, expected: number) {
  assertClose(actual, expected, Math.max(3, expected * 0.01));
}

describe("queryPoint", () => {
  describe("polygons", () => {
    it("finds a polygon that contains the point, at distance 0", async () => {
      const archive = archiveHere({ areas: [area([square(HERE, 0.01)])] });
      const results = await queryPoint(archive, ...HERE);
      assert.strictEqual(results.length, 1);
      assert.strictEqual(results[0].distance, 0);
      assert.strictEqual(results[0].geometry.type, "Polygon");
    });

    it("finds nothing when the point is outside the polygon", async () => {
      const archive = archiveHere({ areas: [area([square(HERE, 0.01)])] });
      const results = await queryPoint(archive, HERE[0] + 0.02, HERE[1]);
      assert.deepStrictEqual(results, []);
    });

    it("does not count a point inside a hole as a hit", async () => {
      const withHole = area([square(HERE, 0.02), square(HERE, 0.005)]);
      const archive = archiveHere({ areas: [withHole] });
      assert.deepStrictEqual(await queryPoint(archive, ...HERE), []);
      // Between the hole and the outer edge it is a hit again.
      const ring = await queryPoint(archive, HERE[0] + 0.01, HERE[1]);
      assert.strictEqual(ring.length, 1);
    });

    it("measures from outside to the nearest edge when given a radius", async () => {
      const archive = archiveHere({ areas: [area([square(HERE, 0.01)])] });
      const [result] = await queryPoint(archive, HERE[0] + 0.02, HERE[1], {
        radius: 2000,
      });
      assertMeters(result.distance, 0.01 * APPROX_METERS_PER_DEGREE);
    });
  });

  describe("points and lines", () => {
    it("returns the nearest feature first", async () => {
      const archive = archiveHere({
        places: [
          north(0.03, "far"),
          north(0.01, "near"),
          north(0.02, "middle"),
        ],
      });
      const results = await queryPoint(archive, ...HERE, { radius: 4000 });
      assert.deepStrictEqual(names(results), ["near", "middle", "far"]);
    });

    it("measures the distance in meters", async () => {
      const archive = archiveHere({ places: [north(0.01, "near")] });
      const [result] = await queryPoint(archive, ...HERE, { radius: 2000 });
      // 0.01 degrees of latitude is about 1,112 m.
      assertMeters(result.distance, 1112);
    });

    it("counts a degree of longitude as shorter away from the equator", async () => {
      const at: Position = [0.02, 60];
      const archive = archiveOf(tileWith(at, { places: [pointAt(0.03, 60)] }));
      const [result] = await queryPoint(archive, ...at, { radius: 1000 });
      assertMeters(
        result.distance,
        0.01 * APPROX_METERS_PER_DEGREE * Math.cos(Math.PI / 3)
      );
    });

    it("leaves out features beyond the radius", async () => {
      const archive = archiveHere({
        places: [north(0.01, "in"), north(0.02, "in too"), north(0.03, "out")],
      });
      const results = await queryPoint(archive, ...HERE, { radius: 2500 });
      assert.deepStrictEqual(names(results), ["in", "in too"]);
    });

    it("measures to the nearest part of a line, not just its ends", async () => {
      // A line passing 0.01 degrees north, whose ends are 2.5 km away.
      const line: FixtureFeature = {
        type: "LineString",
        coordinates: [
          [HERE[0] - 0.02, HERE[1] + 0.01],
          [HERE[0] + 0.02, HERE[1] + 0.01],
        ],
      };
      const archive = archiveHere({ roads: [line] });
      const [result] = await queryPoint(archive, ...HERE, { radius: 2000 });
      assertMeters(result.distance, 0.01 * APPROX_METERS_PER_DEGREE);
    });
  });

  describe("layers, limit and filter", () => {
    const layers = {
      roads: [north(0.01, "road")],
      places: [north(0.02, "place")],
    };

    it("searches every layer by default, and says which layer each is from", async () => {
      const results = await queryPoint(archiveHere(layers), ...HERE, {
        radius: 3000,
      });
      assert.deepStrictEqual(
        results.map((r) => r.layer),
        ["roads", "places"]
      );
      assert.deepStrictEqual({ ...results[0].properties }, { name: "road" });
    });

    it("only searches the layers it is told to", async () => {
      const results = await queryPoint(archiveHere(layers), ...HERE, {
        radius: 3000,
        layers: ["places"],
      });
      assert.deepStrictEqual(names(results), ["place"]);
    });

    it("keeps only the nearest results when there is a limit", async () => {
      const archive = archiveHere({
        places: [north(0.01, "a"), north(0.02, "b"), north(0.03, "c")],
      });
      const results = await queryPoint(archive, ...HERE, {
        radius: 4000,
        limit: 2,
      });
      assert.deepStrictEqual(names(results), ["a", "b"]);
    });

    it("gives the filter the whole result", async () => {
      const archive = archiveHere({ places: [north(0.01, "a")] });
      const seen: QueryPointResult[] = [];
      await queryPoint(archive, ...HERE, {
        radius: 2000,
        filter: (feature) => !!seen.push(feature),
      });
      assert.strictEqual(seen.length, 1);
      assert.strictEqual(seen[0].layer, "places");
      assert.deepStrictEqual({ ...seen[0].properties }, { name: "a" });
      assert.strictEqual(seen[0].geometry.type, "Point");
      assert.ok(seen[0].distance > 0);
    });

    it("applies the filter before the limit", async () => {
      const archive = archiveHere({
        places: [north(0.01, "nearest"), north(0.02, "second")],
      });
      const results = await queryPoint(archive, ...HERE, {
        radius: 3000,
        limit: 1,
        filter: (feature) => feature.properties.name !== "nearest",
      });
      assert.deepStrictEqual(names(results), ["second"]);
    });
  });

  describe("zoom", () => {
    const zoomsFetched = async (zoom?: number) => {
      const archive = fakeArchive({ minZoom: 2, maxZoom: 10, tiles: {} });
      await queryPoint(archive, ...HERE, { zoom });
      return archive.calls.map((call) => call.z);
    };

    it("reads the most detailed zoom by default", async () => {
      assert.deepStrictEqual(await zoomsFetched(), [10]);
    });

    it("reads the zoom it is given", async () => {
      assert.deepStrictEqual(await zoomsFetched(6), [6]);
    });

    it("stays inside the zoom levels the archive has", async () => {
      assert.deepStrictEqual(await zoomsFetched(14), [10]);
      assert.deepStrictEqual(await zoomsFetched(0), [2]);
    });
  });

  describe("tiles", () => {
    it("reads one tile when the radius is 0", async () => {
      const archive = archiveHere({});
      await queryPoint(archive, ...HERE);
      assert.deepStrictEqual(fetched(archive), ["12/2048/2047"]);
    });

    it("reads one tile when the radius stays inside it", async () => {
      const archive = archiveHere({});
      await queryPoint(archive, ...HERE, { radius: 1000 });
      assert.deepStrictEqual(fetched(archive), ["12/2048/2047"]);
    });

    it("reads the neighbor when the radius crosses a tile edge", async () => {
      const archive = archiveHere({});
      await queryPoint(archive, 0.001, 0.04, { radius: 500 });
      assert.deepStrictEqual(fetched(archive), [
        "12/2047/2047",
        "12/2048/2047",
      ]);
    });

    it("reads four tiles when the radius crosses a corner", async () => {
      const archive = archiveHere({});
      await queryPoint(archive, 0.001, 0.001, { radius: 500 });
      assert.strictEqual(fetched(archive).length, 4);
    });

    it("finds a feature that is only in the neighboring tile", async () => {
      // The point is west of longitude 0, so it is not in the query's own tile.
      const west = tileWith([-0.002, 0.04], {
        places: [pointAt(-0.002, 0.04, "west")],
      });
      const archive = archiveOf(west);
      const results = await queryPoint(archive, 0.001, 0.04, { radius: 500 });
      assert.deepStrictEqual(names(results), ["west"]);
      assertMeters(results[0].distance, 0.003 * APPROX_METERS_PER_DEGREE);
    });

    it("skips tiles the archive does not have", async () => {
      const archive = archiveOf();
      const results = await queryPoint(archive, 0.001, 0.04, { radius: 500 });
      assert.deepStrictEqual(results, []);
      assert.strictEqual(archive.calls.length, 2);
    });
  });

  describe("at the antimeridian", () => {
    const east: Position = [179.99, 0.04];
    const west: Position = [-179.99, 0.04];

    it("finds a feature on the other side of longitude 180", async () => {
      const archive = archiveOf(
        tileWith(west, { places: [pointAt(...west, "west")] })
      );
      const results = await queryPoint(archive, ...east, { radius: 3000 });
      // Longitude 180 wraps to tile column 0, and tile column 4095 comes first.
      assert.deepStrictEqual(fetched(archive), ["12/0/2047", "12/4095/2047"]);
      assert.deepStrictEqual(names(results), ["west"]);
      assertMeters(results[0].distance, 0.02 * APPROX_METERS_PER_DEGREE);
    });

    for (const lng of [190, -530]) {
      it(`treats longitude ${lng} as -170`, async () => {
        const at: Position = [-170, 0.01];
        const archive = archiveOf(
          tileWith(at, { areas: [area([square(at, 0.01)])] })
        );
        const results = await queryPoint(archive, lng, at[1]);
        assert.deepStrictEqual(fetched(archive), [
          `12/${tileAt(...at, ZOOM).x}/2047`,
        ]);
        assert.deepStrictEqual(
          results.map((r) => r.distance),
          [0]
        );
      });
    }
  });

  describe("duplicates", () => {
    // The same feature id in two neighboring tiles, one on each side of
    // longitude 0 (tiles 2047 and 2048). The query point is 222 m from the
    // east copy and 334 m from the west copy.
    const query: Position = [0.001, 0.04];
    const tiles = (eastId?: number, westId?: number) => [
      tileWith([0.003, 0.04], {
        places: [pointAt(0.003, 0.04, "east", eastId)],
      }),
      tileWith([-0.002, 0.04], {
        places: [pointAt(-0.002, 0.04, "west", westId)],
      }),
    ];

    it("returns a feature with the same id once, keeping the nearer copy", async () => {
      const archive = archiveOf(...tiles(7, 7));
      const results = await queryPoint(archive, ...query, { radius: 500 });
      assert.deepStrictEqual(names(results), ["east"]);
      assert.strictEqual(results[0].id, 7);
      assertMeters(results[0].distance, 0.002 * APPROX_METERS_PER_DEGREE);
    });

    it("returns features without an id once per tile", async () => {
      const archive = archiveOf(...tiles());
      const results = await queryPoint(archive, ...query, { radius: 500 });
      assert.deepStrictEqual(names(results), ["east", "west"]);
    });

    it("does not mix up the same id in different layers", async () => {
      const archive = archiveOf(
        tileWith(query, {
          roads: [pointAt(0.003, 0.04, "road", 7)],
          places: [pointAt(0.004, 0.04, "place", 7)],
        })
      );
      const results = await queryPoint(archive, ...query, { radius: 500 });
      assert.deepStrictEqual(names(results), ["road", "place"]);
    });
  });

  describe("errors", () => {
    it("refuses an archive that does not hold vector tiles", async () => {
      const archive = fakeArchive({
        minZoom: 0,
        maxZoom: ZOOM,
        tileType: TileType.Png,
        tiles: {},
      });
      await assert.rejects(queryPoint(archive, ...HERE), /vector tiles/);
      assert.deepStrictEqual(archive.calls, []);
    });

    for (const radius of [-1, Number.NaN]) {
      it(`refuses a radius of ${radius}`, async () => {
        const archive = archiveHere({});
        await assert.rejects(
          queryPoint(archive, ...HERE, { radius }),
          RangeError
        );
        assert.deepStrictEqual(archive.calls, []);
      });
    }

    for (const limit of [-1, Number.NaN]) {
      it(`refuses a limit of ${limit}`, async () => {
        const archive = archiveHere({});
        await assert.rejects(
          queryPoint(archive, ...HERE, { limit }),
          RangeError
        );
        assert.deepStrictEqual(archive.calls, []);
      });
    }

    for (const zoom of [Number.NaN, Number.POSITIVE_INFINITY]) {
      it(`refuses a zoom of ${zoom}`, async () => {
        const archive = archiveHere({});
        await assert.rejects(
          queryPoint(archive, ...HERE, { zoom }),
          RangeError
        );
        assert.deepStrictEqual(archive.calls, []);
      });
    }

    const badLocations = [
      [Number.NaN, 0],
      [0, Number.NaN],
      [Number.POSITIVE_INFINITY, 0],
      [0, Number.NEGATIVE_INFINITY],
    ];
    for (const [lng, lat] of badLocations) {
      it(`refuses the location ${lng}, ${lat}`, async () => {
        const archive = archiveHere({});
        await assert.rejects(queryPoint(archive, lng, lat), RangeError);
        assert.deepStrictEqual(archive.calls, []);
      });
    }

    it("refuses a radius that would need more than 25 tiles", async () => {
      const archive = archiveHere({});
      await assert.rejects(
        queryPoint(archive, ...HERE, { radius: 50_000 }),
        RangeError
      );
      assert.deepStrictEqual(archive.calls, []);
    });

    it("passes on an error from reading a tile", async () => {
      const archive = {
        ...archiveHere({}),
        getZxy: async () => {
          throw new Error("network down");
        },
      };
      await assert.rejects(queryPoint(archive, ...HERE), {
        message: "network down",
      });
    });
  });

  describe("signal", () => {
    it("passes the signal on to every tile request", async () => {
      const { signal } = new AbortController();
      const archive = archiveHere({});
      await queryPoint(archive, 0.001, 0.04, { radius: 500, signal });
      assert.strictEqual(archive.calls.length, 2);
      assert.ok(archive.calls.every((call) => call.signal === signal));
    });
  });

  describe("odd inputs", () => {
    /** Runs a query and returns what was asked of the archive. */
    const requests = async (zoom: number, options: object) => {
      const archive = fakeArchive({ minZoom: 0, maxZoom: zoom, tiles: {} });
      await queryPoint(archive, ...HERE, { zoom, ...options }).catch(() => {});
      return archive.calls;
    };

    it("only asks for whole-number zooms and tiles", async () => {
      const calls = await requests(8.5, {});
      assert.ok(calls.length > 0);
      for (const { z, x, y } of calls) {
        assert.ok([z, x, y].every(Number.isInteger));
      }
    });

    it("never asks for tile column NaN with an infinite radius", async () => {
      const calls = await requests(2, { radius: Number.POSITIVE_INFINITY });
      assert.ok(calls.every(({ x }) => Number.isInteger(x)));
    });
  });
});

describe("geometry", () => {
  /** A closed ring around a square, the way GeoJSON writes it. */
  const closedSquare = (lng: number, lat: number, half: number) => [
    [lng - half, lat - half],
    [lng + half, lat - half],
    [lng + half, lat + half],
    [lng - half, lat + half],
    [lng - half, lat - half],
  ];

  /** Meters, from degrees of latitude. */
  const meters = (degrees: number) => degrees * METERS_PER_DEGREE;

  const distance = (geometry: TileGeometry, lng = 0, lat = 0) =>
    distanceToGeometry(geometry, lng, lat);

  it("measures a MultiPoint to its nearest point", () => {
    const geometry: TileGeometry = {
      type: "MultiPoint",
      coordinates: [
        [0.03, 0],
        [0.01, 0],
        [-0.05, 0],
      ],
    };
    assertClose(distance(geometry), meters(0.01), 0.5);
  });

  it("measures a MultiLineString to its nearest line", () => {
    const geometry: TileGeometry = {
      type: "MultiLineString",
      coordinates: [
        [
          [-0.05, 0.03],
          [0.05, 0.03],
        ],
        [
          [-0.05, -0.01],
          [0.05, -0.01],
        ],
      ],
    };
    assertClose(distance(geometry), meters(0.01), 0.5);
  });

  it("gives 0 for a point inside any polygon of a MultiPolygon", () => {
    const geometry: TileGeometry = {
      type: "MultiPolygon",
      coordinates: [
        [closedSquare(0.1, 0, 0.01)],
        [closedSquare(-0.1, 0, 0.01)],
      ],
    };
    assert.strictEqual(distance(geometry, -0.1, 0), 0);
  });

  it("measures a MultiPolygon to the edge of its nearest polygon", () => {
    const geometry: TileGeometry = {
      type: "MultiPolygon",
      coordinates: [
        [closedSquare(0.1, 0, 0.01)],
        [closedSquare(-0.05, 0, 0.01)],
      ],
    };
    // The second square is nearer: its east edge is 0.04 degrees away.
    assertClose(distance(geometry), meters(0.04), 0.5);
  });

  it("measures from inside a hole to the hole's edge", () => {
    const geometry: TileGeometry = {
      type: "Polygon",
      coordinates: [closedSquare(0, 0, 0.05), closedSquare(0, 0, 0.01)],
    };
    assertClose(distance(geometry), meters(0.01), 0.5);
  });

  it("measures a one-point line like a point", () => {
    const geometry: TileGeometry = {
      type: "LineString",
      coordinates: [[0.01, 0]],
    };
    assertClose(distance(geometry), meters(0.01), 0.5);
  });

  it("copes with a line whose points repeat", () => {
    const geometry: TileGeometry = {
      type: "LineString",
      coordinates: [
        [0.01, 0],
        [0.01, 0],
      ],
    };
    assertClose(distance(geometry), meters(0.01), 0.5);
  });

  it("does not put a line on the far side of the globe through the point", () => {
    // This line crosses the prime meridian. Seen from -180, it is half a
    // world away, not running through the point.
    const geometry: TileGeometry = {
      type: "LineString",
      coordinates: [
        [-1, 0],
        [1, 0],
      ],
    };
    assert.ok(distance(geometry, -180, 0) > meters(170));
  });

  it("does not put a polygon on the far side of the globe through the point", () => {
    const geometry: TileGeometry = {
      type: "Polygon",
      coordinates: [square([0, 0], 1)],
    };
    assert.ok(distance(geometry, -180, 0) > meters(170));
  });

  it("follows a line across the antimeridian", () => {
    // From 179.9 to -179.9 the short way, which passes under the point.
    const geometry: TileGeometry = {
      type: "LineString",
      coordinates: [
        [179.9, 0],
        [-179.9, 0],
      ],
    };
    assertClose(distance(geometry, 179.95, 0.01), meters(0.01), 0.5);
  });

  it("takes the short way round the antimeridian", () => {
    const geometry: TileGeometry = { type: "Point", coordinates: [-179.99, 0] };
    assertClose(distance(geometry, 179.99), meters(0.02), 0.5);
  });
});

describe("tiles", () => {
  // At zoom 12 the tile 2048/2047 spans longitude 0 to 0.0879 and latitude 0 to
  // 0.0879, so [0.044, 0.044] is in its middle.
  const middle = [0.044, 0.044] as const;

  const unique = (values: number[]) =>
    [...new Set(values)].sort((a, b) => a - b);
  const columns = (tiles: { x: number }[]) => unique(tiles.map((t) => t.x));
  const rows = (tiles: { y: number }[]) => unique(tiles.map((t) => t.y));

  describe("normalizeLng", () => {
    const cases = [
      [0, 0],
      [179.5, 179.5],
      [180, -180],
      [-180, -180],
      [190, -170],
      [-190, 170],
      [540, -180],
      [-530, -170],
    ];
    for (const [lng, expected] of cases) {
      it(`turns ${lng} into ${expected}`, () => {
        assert.strictEqual(normalizeLng(lng), expected);
      });
    }
  });

  describe("tilesInRadius", () => {
    it("gives only the tile that holds the point when the radius is 0", () => {
      assert.deepStrictEqual(tilesInRadius(...middle, 12, 0), [
        { x: 2048, y: 2047 },
      ]);
    });

    it("wraps to the other side of the map past longitude 180", () => {
      const east = tilesInRadius(179.999, 0.04, 12, 500);
      assert.deepStrictEqual(columns(east), [0, 4095]);
      const west = tilesInRadius(-179.999, 0.04, 12, 500);
      assert.deepStrictEqual(columns(west), [0, 4095]);
    });

    it("lists each column once when the circle is wider than the world", () => {
      const tiles = tilesInRadius(0, 0, 2, 20_000_000);
      assert.deepStrictEqual(columns(tiles), [0, 1, 2, 3]);
      assert.strictEqual(tiles.length, 16);
    });

    it("never asks for a row above the top or below the bottom", () => {
      // A circle that reaches over the pole still only covers the real rows.
      assert.deepStrictEqual(rows(tilesInRadius(0, 85, 2, 1_000_000)), [0]);
      assert.deepStrictEqual(rows(tilesInRadius(0, -85, 2, 1_000_000)), [3]);
    });

    it("has no tiles for a circle wholly past the top or bottom of the map", () => {
      // The map stops at about 85.05°, so there is nothing at the pole to read.
      assert.deepStrictEqual(tilesInRadius(5, 90, 4, 0), []);
      assert.deepStrictEqual(tilesInRadius(5, -90, 4, 0), []);
      assert.deepStrictEqual(tilesInRadius(0, 88, 8, 55_000), []);
    });

    it("still reads the top row when the circle reaches the map", () => {
      // 86° with a 200 km radius reaches down to about 84.2°.
      assert.ok(rows(tilesInRadius(0, 86, 4, 200_000)).includes(0));
    });

    it(`allows ${MAX_TILES} tiles and no more`, () => {
      // 19 km reaches two tiles each way: 5 columns by 5 rows.
      const tiles = tilesInRadius(...middle, 12, 18_900);
      assert.strictEqual(tiles.length, MAX_TILES);
      // 25 km reaches three tiles each way: 7 by 7.
      assert.throws(() => tilesInRadius(...middle, 12, 25_000), RangeError);
    });
  });
});

describe("mvt fixture", () => {
  // These pin the test helper itself, so a broken encoder shows up here instead
  // of as a confusing failure in the real tests.

  const z = 8;
  const { x, y } = tileAt(10.7, 10, z);

  function roundTrip(feature: FixtureFeature, id = "layer") {
    const bytes = encodeTile(z, x, y, { [id]: [feature] });
    const tile = new VectorTile(new PbfReader(bytes));
    return tile.layers[id].feature(0).toGeoJSON(x, y, z);
  }

  /** Largest gap between two lists of positions, in degrees. */
  function maxError(a: number[][], b: number[][]) {
    assert.strictEqual(a.length, b.length);
    return Math.max(
      ...a.flatMap((p, i) => p.map((v, k) => Math.abs(v - b[i][k])))
    );
  }

  /** A closed ring has every corner (within 1e-3 degrees), in any order. */
  function assertCorners(ring: number[][], corners: number[][]) {
    assert.strictEqual(ring.length, corners.length + 1);
    for (const corner of corners) {
      const gaps = ring.map((point) => maxError([point], [corner]));
      assert.ok(Math.min(...gaps) < 1e-3);
    }
  }

  it("encodes a point that decodes back to the same place", () => {
    const feature = roundTrip({ type: "Point", coordinates: [10.7, 10.1] });
    assert.strictEqual(feature.geometry.type, "Point");
    const { coordinates } = feature.geometry as { coordinates: number[] };
    assert.ok(maxError([coordinates], [[10.7, 10.1]]) < 1e-3);
  });

  it("encodes a line that decodes back to the same places", () => {
    const line: [number, number][] = [
      [10.5, 9.9],
      [10.7, 10.1],
      [10.6, 10.2],
    ];
    const { geometry } = roundTrip({ type: "LineString", coordinates: line });
    assert.strictEqual(geometry.type, "LineString");
    const { coordinates } = geometry as { coordinates: number[][] };
    assert.ok(maxError(coordinates, line) < 1e-3);
  });

  it("encodes a polygon with a hole as one polygon with two rings", () => {
    const outside: [number, number][] = [
      [10.5, 9.9],
      [10.9, 9.9],
      [10.9, 10.3],
      [10.5, 10.3],
    ];
    const hole: [number, number][] = [
      [10.6, 10.0],
      [10.6, 10.2],
      [10.8, 10.2],
      [10.8, 10.0],
    ];
    const { geometry } = roundTrip({
      type: "Polygon",
      coordinates: [outside, hole],
    });
    assert.strictEqual(geometry.type, "Polygon");
    const [outer, inner] = (geometry as { coordinates: number[][][] })
      .coordinates;
    assertCorners(outer, outside);
    assertCorners(inner, hole);
  });

  it("keeps the id and the property values", () => {
    const properties = { name: "Rome", size: 2.5, big: true };
    const feature = roundTrip({
      type: "Point",
      coordinates: [10.7, 10.1],
      properties,
      id: 42,
    });
    assert.strictEqual(feature.id, 42);
    assert.deepStrictEqual({ ...feature.properties }, properties);
  });

  it("serves the tiles it is given, and records each request", async () => {
    const bytes = encodeTile(z, x, y, {});
    const archive = fakeArchive({
      minZoom: 0,
      maxZoom: z,
      tiles: { [`${z}/${x}/${y}`]: bytes },
    });
    const found = await archive.getZxy(z, x, y);
    assert.deepStrictEqual(found && new Uint8Array(found.data), bytes);
    assert.strictEqual(await archive.getZxy(z, x + 1, y), undefined);
    assert.deepStrictEqual(
      archive.calls.map((call) => call.x),
      [x, x + 1]
    );
  });
});

describe("queryPoint on a real archive", () => {
  // test_fixture_1.pmtiles is a tippecanoe archive with one tile at zoom 0 and
  // one polygon covering roughly 0 to 1 degrees east and north.
  const archive = () => new PMTiles("http://localhost:1337/example.pmtiles");

  it("finds the polygon that contains the point", async () => {
    const results = await queryPoint(archive(), 0.5, 0.5);
    assert.strictEqual(results.length, 1);
    assert.strictEqual(results[0].distance, 0);
    assert.strictEqual(results[0].geometry.type, "Polygon");
  });

  it("measures the distance to a polygon that is nearby", async () => {
    const results = await queryPoint(archive(), -1, 0.5, { radius: 200_000 });
    assert.strictEqual(results.length, 1);
    // One degree west of the polygon's edge.
    assertClose(
      results[0].distance,
      METERS_PER_DEGREE,
      METERS_PER_DEGREE * 0.01
    );
  });

  it("finds nothing when the polygon is out of reach", async () => {
    assert.deepStrictEqual(
      await queryPoint(archive(), -1, 0.5, { radius: 1000 }),
      []
    );
  });
});
