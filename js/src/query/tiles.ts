/**
 * Which web-mercator tiles a point query needs to read.
 */
import { METERS_PER_DEGREE } from "./geometry";

/** Web mercator stops at this latitude. */
const MAX_LATITUDE = 85.0511287798;

/**
 * A search circle can cover a lot of tiles when the zoom is high and the
 * radius is big. Past this many, it is almost certainly a mistake, so fail
 * loudly instead of firing off hundreds of requests.
 */
export const MAX_TILES = 25;

export interface TileCoord {
  x: number;
  y: number;
}

/** Wraps a longitude into [-180, 180). */
export function normalizeLng(lng: number): number {
  return ((((lng + 180) % 360) + 360) % 360) - 180;
}

/** Horizontal position on the world map at `zoom`, in tiles (fractional). */
function worldX(lng: number, zoom: number): number {
  return ((lng + 180) / 360) * 2 ** zoom;
}

/** Vertical position on the world map at `zoom`, in tiles (fractional). */
function worldY(lat: number, zoom: number): number {
  const clamped = Math.max(-MAX_LATITUDE, Math.min(MAX_LATITUDE, lat));
  const rad = (clamped * Math.PI) / 180;
  const mercator = Math.log(Math.tan(rad) + 1 / Math.cos(rad));
  return ((1 - mercator / Math.PI) / 2) * 2 ** zoom;
}

/** Keeps a tile row inside the map. */
function clampTile(index: number, count: number): number {
  return Math.max(0, Math.min(count - 1, index));
}

/**
 * Every tile that touches a circle of `radius` meters around a point.
 * A radius of 0 gives just the tile that contains the point. A circle that is
 * wholly past the top or bottom of the map has no tiles at all.
 *
 * Tiles past the antimeridian wrap around to the other side of the map.
 *
 * @throws RangeError if the circle covers more than MAX_TILES tiles
 */
export function tilesInRadius(
  lng: number,
  lat: number,
  zoom: number,
  radius: number
): TileCoord[] {
  const count = 2 ** zoom;
  const clampedLat = Math.max(-MAX_LATITUDE, Math.min(MAX_LATITUDE, lat));

  // Degrees of latitude and longitude that fit inside the radius.
  const degreesLat = radius / METERS_PER_DEGREE;
  const degreesLng =
    radius / (METERS_PER_DEGREE * Math.cos((clampedLat * Math.PI) / 180));

  if (lat - degreesLat > MAX_LATITUDE || lat + degreesLat < -MAX_LATITUDE) {
    return [];
  }

  const first = Math.floor(worldX(lng - degreesLng, zoom));
  const last = Math.floor(worldX(lng + degreesLng, zoom));
  const north = clampTile(Math.floor(worldY(lat + degreesLat, zoom)), count);
  const south = clampTile(Math.floor(worldY(lat - degreesLat, zoom)), count);

  const columns = Math.min(count, last - first + 1);
  // When the circle covers the whole width, start at the left edge. (An
  // infinite radius would otherwise start at -Infinity.)
  const start = columns === count ? 0 : first;
  const rows = south - north + 1;
  if (columns * rows > MAX_TILES) {
    throw new RangeError(
      `A ${radius} m radius covers ${columns * rows} tiles at zoom ${zoom} ` +
        `(the limit is ${MAX_TILES}). Lower the radius or the zoom.`
    );
  }

  const tiles: TileCoord[] = [];
  for (let i = 0; i < columns; i++) {
    const x = (((start + i) % count) + count) % count;
    for (let y = north; y <= south; y++) {
      tiles.push({ x, y });
    }
  }
  return tiles;
}
