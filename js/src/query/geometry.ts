/**
 * Distances (in meters) from a lng/lat point to GeoJSON geometries.
 *
 * Shapes are flattened onto a plane centered on the query point, so a distance
 * is only as accurate as that flattening: well under 1% for the tens of
 * kilometers a point query looks at, and worse for very large radii.
 */
import type { VectorTileFeature } from "@mapbox/vector-tile";

/** The GeoJSON geometry types a vector tile can hold. */
export type TileGeometry = ReturnType<
  VectorTileFeature["toGeoJSON"]
>["geometry"];

type Position = number[];
type Ring = Position[];

const EARTH_RADIUS_M = 6_371_008.8;

/** Length of one degree of latitude, in meters. */
export const METERS_PER_DEGREE = (EARTH_RADIUS_M * Math.PI) / 180;

/** Shortest distance to a feature, in meters. 0 when the point is inside a polygon. */
export function distanceToGeometry(
  geometry: TileGeometry,
  lng: number,
  lat: number
): number {
  switch (geometry.type) {
    case "Point":
      return distanceToPoints([geometry.coordinates], lng, lat);
    case "MultiPoint":
      return distanceToPoints(geometry.coordinates, lng, lat);
    case "LineString":
      return distanceToLines([geometry.coordinates], lng, lat);
    case "MultiLineString":
      return distanceToLines(geometry.coordinates, lng, lat);
    case "Polygon":
      return distanceToPolygons([geometry.coordinates], lng, lat);
    case "MultiPolygon":
      return distanceToPolygons(geometry.coordinates, lng, lat);
    default:
      return Number.POSITIVE_INFINITY;
  }
}

/**
 * Turns the lng/lat positions of a line into meters east and north of the
 * query point.
 *
 * Each position is placed relative to the one before it, so a line stays in
 * one piece. Wrapping every position on its own would split a line that
 * passes the far side of the globe from the query point into two pieces on
 * opposite sides of it, and report that the line runs through the point.
 */
function makeProjector(lng: number, lat: number) {
  const metersPerDegreeLng =
    METERS_PER_DEGREE * Math.cos((lat * Math.PI) / 180);
  return (line: Position[]): [number, number][] => {
    let east = 0;
    let previousLng = 0;
    return line.map(([x, y], i) => {
      east =
        i === 0 ? wrapDegrees(x - lng) : east + wrapDegrees(x - previousLng);
      previousLng = x;
      return [east * metersPerDegreeLng, (y - lat) * METERS_PER_DEGREE];
    });
  };
}

/** Keeps a longitude difference in [-180, 180] so the short way round wins. */
function wrapDegrees(delta: number): number {
  if (delta > 180) return delta - 360;
  if (delta < -180) return delta + 360;
  return delta;
}

function distanceToPoints(points: Position[], lng: number, lat: number) {
  const project = makeProjector(lng, lat);
  return Math.min(...points.map((p) => Math.hypot(...project([p])[0])));
}

function distanceToLines(lines: Ring[], lng: number, lat: number) {
  const project = makeProjector(lng, lat);
  let best = Number.POSITIVE_INFINITY;
  for (const line of lines) {
    best = Math.min(best, distanceToPolyline(project(line)));
  }
  return best;
}

function distanceToPolygons(polygons: Ring[][], lng: number, lat: number) {
  const project = makeProjector(lng, lat);
  let best = Number.POSITIVE_INFINITY;
  for (const rings of polygons) {
    // Containment is tested in plain degrees: a tile clips every polygon to
    // itself, so a polygon that holds the point never wraps around the globe.
    if (polygonContains(rings, lng, lat)) return 0;
    for (const ring of rings) {
      best = Math.min(best, distanceToPolyline(project(ring)));
    }
  }
  return best;
}

/** Distance from the origin (the query point) to a polyline. */
function distanceToPolyline(line: [number, number][]): number {
  if (line.length === 1) return Math.hypot(...line[0]);
  let best = Number.POSITIVE_INFINITY;
  for (let i = 1; i < line.length; i++) {
    best = Math.min(best, distanceToSegment(line[i - 1], line[i]));
  }
  return best;
}

/** Distance from the origin to the segment a-b. */
function distanceToSegment(
  [ax, ay]: [number, number],
  [bx, by]: [number, number]
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSquared = dx * dx + dy * dy;
  // How far along a-b the closest spot is, from 0 (at a) to 1 (at b).
  const t =
    lengthSquared === 0
      ? 0
      : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lengthSquared));
  return Math.hypot(ax + t * dx, ay + t * dy);
}

/** True when the point is inside the outer ring and outside every hole. */
function polygonContains(rings: Ring[], lng: number, lat: number): boolean {
  const [outer, ...holes] = rings;
  return (
    ringContains(outer, lng, lat) &&
    !holes.some((hole) => ringContains(hole, lng, lat))
  );
}

/** Ray casting: count how many ring edges a ray from the point crosses. */
function ringContains(ring: Ring, lng: number, lat: number): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    const crosses =
      yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (crosses) inside = !inside;
  }
  return inside;
}
