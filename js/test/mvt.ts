/**
 * Test helpers: build Mapbox Vector Tile bytes from lng/lat shapes, and an
 * in-memory archive that serves them. Not a test file.
 */
import { PbfWriter } from "pbf";
import { type Header, TileType } from "../src/index";

const EXTENT = 4096;

export type Position = [lng: number, lat: number];
type Pixel = [x: number, y: number];
type Properties = Record<string, number | string | boolean>;

/** Polygon rings are listed without the repeated first point. */
type Shape =
  | { type: "Point"; coordinates: Position }
  | { type: "LineString"; coordinates: Position[] }
  | { type: "Polygon"; coordinates: Position[][] };

/** A polygon's first ring is its outside, any others are holes. */
export type FixtureFeature = Shape & { properties?: Properties; id?: number };

/** The tile at `zoom` that holds a lng/lat. */
export function tileAt(lng: number, lat: number, zoom: number) {
  const n = 2 ** zoom;
  const rad = (lat * Math.PI) / 180;
  const mercator = Math.log(Math.tan(rad) + 1 / Math.cos(rad));
  return {
    x: Math.floor(((lng + 180) / 360) * n),
    y: Math.floor(((1 - mercator / Math.PI) / 2) * n),
  };
}

/** Where a lng/lat lands inside tile z/x/y, in whole tile pixels. */
function toPixel(z: number, x: number, y: number, [lng, lat]: Position): Pixel {
  const size = EXTENT * 2 ** z;
  const mercator = Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
  return [
    Math.round(((lng + 180) / 360) * size - EXTENT * x),
    Math.round(((1 - mercator / Math.PI) * size) / 2 - EXTENT * y),
  ];
}

const zigzag = (n: number) => (n << 1) ^ (n >> 31);

/** Positive for an outside ring in tile space (y points down), negative for a hole. */
function area(ring: Pixel[]) {
  return ring.reduce((sum, [x, y], i) => {
    const [nextX, nextY] = ring[(i + 1) % ring.length];
    return sum + (x * nextY - nextX * y);
  }, 0);
}

const MOVE_TO = 1;
const LINE_TO = 2;
const CLOSE_PATH = 7;

/** The MoveTo/LineTo/ClosePath command list that draws a shape. */
function geometryCommands(shape: Shape, toTile: (p: Position) => Pixel) {
  const out: number[] = [];
  let [cursorX, cursorY] = [0, 0];
  const draw = (command: number, pixels: Pixel[]) => {
    out.push(command | (pixels.length << 3));
    for (const [x, y] of pixels) {
      out.push(zigzag(x - cursorX), zigzag(y - cursorY));
      [cursorX, cursorY] = [x, y];
    }
  };
  const trace = (pixels: Pixel[]) => {
    draw(MOVE_TO, pixels.slice(0, 1));
    if (pixels.length > 1) draw(LINE_TO, pixels.slice(1));
  };

  if (shape.type === "Point") {
    draw(MOVE_TO, [toTile(shape.coordinates)]);
  } else if (shape.type === "LineString") {
    trace(shape.coordinates.map(toTile));
  } else {
    shape.coordinates.forEach((points, i) => {
      const ring = points.map(toTile);
      const isOutside = i === 0;
      // Holes must be wound the opposite way to the outside.
      trace(area(ring) > 0 === isOutside ? ring : ring.reverse());
      out.push(CLOSE_PATH | (1 << 3));
    });
  }
  return out;
}

/** Writes `write`'s fields as a length-prefixed message under `tag`. */
function message(pbf: PbfWriter, tag: number, write: (p: PbfWriter) => void) {
  pbf.writeMessage(tag, (_, p) => write(p), null);
}

/** The MVT geometry type number of a shape. */
function geometryType({ type }: Shape) {
  if (type === "Point") return 1;
  return type === "LineString" ? 2 : 3;
}

function writeLayer(
  pbf: PbfWriter,
  name: string,
  features: FixtureFeature[],
  toTile: (p: Position) => Pixel
) {
  // Feature properties point into these two shared tables.
  const keys = new Map<string, number>();
  const values = new Map<number | string | boolean, number>();
  const indexOf = <T>(table: Map<T, number>, item: T) => {
    if (!table.has(item)) table.set(item, table.size);
    return table.get(item) as number;
  };

  pbf.writeVarintField(15, 2);
  pbf.writeStringField(1, name);
  for (const feature of features) {
    const tags = Object.entries(feature.properties ?? {}).flatMap(
      ([key, value]) => [indexOf(keys, key), indexOf(values, value)]
    );
    message(pbf, 2, (p) => {
      if (feature.id !== undefined) p.writeVarintField(1, feature.id);
      p.writePackedVarint(2, tags);
      p.writeVarintField(3, geometryType(feature));
      p.writePackedVarint(4, geometryCommands(feature, toTile));
    });
  }
  for (const key of keys.keys()) pbf.writeStringField(3, key);
  for (const value of values.keys()) {
    message(pbf, 4, (p) => {
      if (typeof value === "string") p.writeStringField(1, value);
      else if (typeof value === "number") p.writeDoubleField(3, value);
      else p.writeBooleanField(7, value);
    });
  }
  pbf.writeVarintField(5, EXTENT);
}

/**
 * Encodes tile z/x/y. Shapes are given in lng/lat. They are not clipped to the
 * tile, so a shape may reach past its edges, like the buffer real tiles have.
 */
export function encodeTile(
  z: number,
  x: number,
  y: number,
  layers: Record<string, FixtureFeature[]>
): Uint8Array {
  const pbf = new PbfWriter();
  for (const [name, features] of Object.entries(layers)) {
    message(pbf, 3, (p) =>
      writeLayer(p, name, features, (pos) => toPixel(z, x, y, pos))
    );
  }
  return pbf.finish();
}

interface FakeArchiveOptions {
  minZoom: number;
  maxZoom: number;
  tileType?: TileType;
  /** Tile bytes by "z/x/y". Any other tile is missing. */
  tiles: Record<string, Uint8Array>;
}

export interface TileRequest {
  z: number;
  x: number;
  y: number;
  signal?: AbortSignal;
}

/** An archive that serves `tiles` and records every tile it is asked for. */
export function fakeArchive({
  minZoom,
  maxZoom,
  tileType = TileType.Mvt,
  tiles,
}: FakeArchiveOptions) {
  const calls: TileRequest[] = [];
  return {
    calls,
    getHeader: async () => ({ minZoom, maxZoom, tileType }) as Header,
    getZxy: async (z: number, x: number, y: number, signal?: AbortSignal) => {
      calls.push({ z, x, y, signal });
      const bytes = tiles[`${z}/${x}/${y}`];
      return bytes && { data: bytes.slice().buffer };
    },
  };
}
