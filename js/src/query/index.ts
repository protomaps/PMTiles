import { VectorTile } from "@mapbox/vector-tile";
import { PbfReader } from "pbf";
import { type PMTiles, TileType } from "../index";
import { type TileGeometry, distanceToGeometry } from "./geometry";
import { normalizeLng, tilesInRadius } from "./tiles";

/**
 * Anything that can read tiles the way a `PMTiles` instance does. Pass a
 * `PMTiles` instance, or your own object with these two methods, for example
 * one that retries reads or reopens the file.
 */
export type TileArchive = Pick<PMTiles, "getHeader" | "getZxy">;

export interface QueryPointOptions {
  /** Source layers to search. Default: every layer in the tile. */
  layers?: string[];
  /**
   * Zoom of the tiles to read, rounded to a whole number. Default: the
   * archive's max zoom, which has the most detail. Clamped to the archive's
   * zoom range. At high zooms a tile is small, so a big `radius` can cover too
   * many tiles. Pass a lower zoom if you get that error.
   */
  zoom?: number;
  /**
   * How far to look, in meters. Default 0: only features that contain the
   * point (polygons it falls inside, or shapes that pass exactly through it).
   */
  radius?: number;
  /** Most results to return, nearest first. Default: no limit. */
  limit?: number;
  /** Keeps a feature only when this returns true. Runs before `limit`. */
  filter?: (feature: QueryPointResult) => boolean;
  /** Cancels the tile requests. */
  signal?: AbortSignal;
}

export interface QueryPointResult {
  /** Name of the source layer the feature came from. */
  layer: string;
  /** The feature's id, when the tile has one. */
  id?: number | string;
  properties: Record<string, number | string | boolean>;
  /** GeoJSON geometry, in lng/lat. */
  geometry: TileGeometry;
  /** Meters from the query point to the nearest part of the feature. */
  distance: number;
}

/**
 * Finds the features at or near a point, reading only the tiles it needs.
 *
 * Unlike MapLibre's `queryRenderedFeatures`, it does not need the map or the
 * tiles to be loaded, so it can look anywhere in the archive, at any zoom, in
 * any layer, whether or not the layer is drawn.
 *
 * Results are sorted nearest first. A feature that crosses a tile edge is
 * returned once when it has an id. Without one, it can be returned once per
 * tile it touches.
 *
 * @example
 * const archive = new PMTiles('https://example.com/places.pmtiles');
 * const [nearest] = await queryPoint(archive, -77.04, 38.9, {
 *   layers: ['places'],
 *   zoom: 10,
 *   radius: 5000,
 *   limit: 1,
 * });
 *
 * @throws if the archive does not hold vector tiles, or a tile fails to load
 */
export async function queryPoint(
  archive: TileArchive,
  lng: number,
  lat: number,
  options: QueryPointOptions = {}
): Promise<QueryPointResult[]> {
  const { layers, radius = 0, limit = Number.POSITIVE_INFINITY } = options;
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) {
    throw new RangeError(`Not a valid location: ${lng}, ${lat}`);
  }
  if (!(radius >= 0)) {
    throw new RangeError(`The radius must be 0 or more, not ${radius}`);
  }
  if (!(limit >= 0)) {
    throw new RangeError(`The limit must be 0 or more, not ${limit}`);
  }
  if (options.zoom !== undefined && !Number.isFinite(options.zoom)) {
    throw new RangeError(`Not a valid zoom: ${options.zoom}`);
  }
  const pointLng = normalizeLng(lng);

  const header = await archive.getHeader();
  if (header.tileType !== TileType.Mvt) {
    throw new Error("queryPoint only works on archives of MVT vector tiles");
  }
  const zoom = Math.round(
    Math.max(
      header.minZoom,
      Math.min(header.maxZoom, options.zoom ?? header.maxZoom)
    )
  );

  const tiles = tilesInRadius(pointLng, lat, zoom, radius);
  const responses = await Promise.all(
    tiles.map(({ x, y }) => archive.getZxy(zoom, x, y, options.signal))
  );

  // Keyed by layer and id so a feature split across tiles is only listed once.
  const found = new Map<string, QueryPointResult>();
  let anonymous = 0;

  responses.forEach((response, i) => {
    if (!response) return;
    const { x, y } = tiles[i];
    const tile = new VectorTile(new PbfReader(response.data));

    for (const [name, layer] of Object.entries(tile.layers)) {
      if (layers && !layers.includes(name)) continue;
      for (let n = 0; n < layer.length; n++) {
        const feature = layer.feature(n);
        if (feature.type === 0) continue;

        const { geometry, id } = feature.toGeoJSON(x, y, zoom);
        const distance = distanceToGeometry(geometry, pointLng, lat);
        if (distance > radius) continue;

        const result: QueryPointResult = {
          layer: name,
          properties: feature.properties,
          geometry,
          distance,
        };
        if (id !== undefined) result.id = id;
        if (options.filter && !options.filter(result)) continue;

        const key = id === undefined ? `#${anonymous++}` : `${name}:${id}`;
        const seen = found.get(key);
        if (!seen || distance < seen.distance) found.set(key, result);
      }
    }
  });

  return [...found.values()]
    .sort((a, b) => a.distance - b.distance)
    .slice(0, limit);
}
