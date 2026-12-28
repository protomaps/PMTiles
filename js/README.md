# PMTiles for Browsers + NodeJS

See the [JavaScript API docs](https://pmtiles.io/typedoc/)

the [PMTiles](https://www.npmjs.com/package/pmtiles) package can be included via script tag or ES6 module:

```html
 <script src="https://unpkg.com/pmtiles@<VERSION>/dist/pmtiles.js"></script>
```

All the PMTiles exports are available under the global `pmtiles` variable e.g. `pmtiles.PMTiles`.

As an ES6 module: `npm add pmtiles`

```js
import { PMTiles } from "pmtiles";
```

### Leaflet: Raster tileset

Example of a raster PMTiles archive displayed in Leaflet:

```js
import { PMTiles, leafletRasterLayer } from "pmtiles";
const p = new PMTiles('example.pmtiles')
leafletRasterLayer(p,{attribution:'© <a href="https://openstreetmap.org">OpenStreetMap</a>'}).addTo(map)
````

[Live example](https://pmtiles.io/examples/leaflet.html) | [Code](https://github.com/protomaps/PMTiles/blob/main/js/examples/leaflet.html)

### Leaflet: Vector tileset

See [protomaps-leaflet](https://github.com/protomaps/protomaps-leaflet)

## MapLibre GL JS

Example of a PMTiles archive displayed in MapLibre GL JS:

```js
import { Protocol } from "pmtiles";
let protocol = new Protocol();
maplibregl.addProtocol("pmtiles",protocol.tile);
var style = {
"version": 8,
"sources": {
    "example_source": {
        "type": "vector",
        "url": "pmtiles://https://example.com/example.pmtiles",
        "attribution": '© <a href="https://openstreetmap.org">OpenStreetMap</a>'
    ...
```

[Live example](https://pmtiles.io/examples/maplibre.html) | [Code](https://github.com/protomaps/PMTiles/blob/main/js/examples/maplibre.html)

## Query a point

`queryPoint` answers "what is at this point?" for an archive of vector tiles. It reads only the tiles it needs, so it works without a map and can look anywhere in the file, at any zoom, in any layer, whether or not the layer is drawn. (MapLibre's `queryRenderedFeatures` only sees tiles that are loaded and drawn.)

It lives in its own entry point, so the core package stays free of a vector tile decoder. Install the decoder first: `npm add @mapbox/vector-tile pbf`

```js
import { PMTiles } from "pmtiles";
import { queryPoint } from "pmtiles/query";

const archive = new PMTiles("https://example.com/places.pmtiles");

const [nearest] = await queryPoint(archive, -77.04, 38.9, {
  layers: ["places"], // default: every layer
  zoom: 10, // default: the archive's max zoom
  radius: 5000, // in meters. Default 0: only what contains the point
  limit: 1, // default: no limit
  filter: (feature) => feature.properties.population > 1000,
});
// -> [{ layer, id?, properties, geometry (GeoJSON, lng/lat), distance (meters) }]
```

Results are sorted nearest first. A polygon that contains the point is 0 meters away.

- Neighboring tiles are fetched only when the search circle crosses a tile edge, and the search wraps across the antimeridian.
- A radius that would need more than 25 tiles throws, so a typo doesn't fire off hundreds of requests. At high zooms a tile is small, so pass a lower `zoom` along with a big `radius`.
- Distances are measured on a flat map centered on the point. That is well under 1% off for the tens of kilometers a point query covers, and worse for radii of hundreds of kilometers.
- A feature that crosses a tile edge is returned once if it has an id. Without one it can be returned once for each tile it touches.
- The first argument can be a `PMTiles` instance or any object with `getHeader()` and `getZxy()`, such as a small wrapper that retries reads.
- Only MVT archives are supported.

# CORS

See the [Protomaps Docs on Cloud Storage](https://protomaps.com/docs/pmtiles/cloud-storage) for uploading and configuring CORS for Cloudflare R2, Amazon S3, Google Cloud Storage and more.
