# TopoPrint 3D — printable 3D map model plugin (.osf plugin)

A pure HTML/JS/CSS OsmAnd web-extension plugin that generates printable
multi-colour **STL / 3MF** models from the current OsmAnd map. It is a
separate plugin from TopoPrint (map sheet printing) and uses only the generic
`osmand.*` runtime APIs.

## Features

- Printer-bed presets sized for common printers: `120×120`, `180×180`,
  `220×220`, `240×240`, `256×256`, `300×300`, `350×350`, `400×400` mm and a
  custom width/height option (30–600 mm).
- Model footprint follows the selected printer bed at the chosen map scale
  (`1:5,000` … `1:100,000`); a live frame preview is drawn over the map.
- DEM terrain relief via the generic `osmand.sampleHeights` API with adjustable
  vertical exaggeration (true scale default).
- OSM 3D buildings via the generic `osmand.getMapPolygons` API: heights,
  `building:levels`, `building:part` and common roof shapes, extruded as closed
  solids on the terrain.
- Direct original map colour mapping: the rendered basemap (with
  labels/roads/shading) is sampled at each triangle centroid (terrain/roofs) or
  averaged over interior footprint samples (walls) using nearest source pixels;
  no palette quantization or dithering is applied.
- Four outer side walls use the original surface map colour for a thin top
  skin and a uniform grey layer below it. The invisible bottom cap uses the
  same uniform grey.
- Closed terrain and building meshes; 3MF contains separate `terrain` and
  `buildings` objects whose colour group entries are the exact sampled RGB
  colours. STL is a binary multi-shell mesh.
- Textured GLB viewing export (`Save GLB` / `Share GLB`): simplified terrain
  grid (minimum 1 mm spacing, capped at 60k cells), flat-roofed building
  extrusions, embedded JPEG basemap texture, and no per-vertex colours. The
  terrain top/skin and building walls/roofs use the embedded map texture; the
  lower side layer and bottom use a uniform grey material, with the bottom cap
  reduced to a two-triangle rectangle.
- Chunked streaming output through generic `beginFile`/`appendFile`/
  `finishFile` APIs, with Save 3MF / Save STL / Share STL / Save GLB /
  Share GLB actions and CJK/Unicode-safe filenames.

## Layout

```
items.json                       OSF import manifest: PLUGIN + FILE + QUICK_ACTIONS
extensions/topoprint3d/          the web extension
  manifest.json                  id/entry/apiVersion/permissions
  index.html / style.css         settings and result UI
  app.js                         bridge flow and save/share actions
  model3d.js                     terrain/building mesh, original colour sampling, STL/3MF writers
test/                            Node unit tests (`node --test test/*.test.js`)
build_osf.sh                     packages topoprint3d.osf
```

## Build & test

```bash
cd plugins/topoprint3d-osf
node --test test/*.test.js
./build_osf.sh                    # -> topoprint3d.osf
```

Import `topoprint3d.osf` in OsmAnd, enable **TopoPrint 3D**, then open it from
the **TopoPrint 3D** map quick-action button. Requires the web-extension runtime
with the generic `sampleHeights`, `getMapPolygons` and chunked-file APIs.

## Generic bridge APIs used

| Call | Permission |
|---|---|
| `getMap`, `on('map')` | `map.read` |
| `setOverlay` (live printer-bed frame) | `map.overlay` |
| `renderMap({terrain})`, `on('render-progress')` | `map.render` |
| `sampleHeights`, `getMapPolygons` | `map.read` |
| `beginFile`/`appendFile`/`finishFile`/`abortFile`, `saveFile`, `share` | `files` |

## Notes

- Coordinates are mapped from the rendered basemap corner georeference and
  actual corner distances, so the physical model footprint matches the selected
  printer bed while terrain/building positions stay aligned with the basemap.
- Complex courtyard holes in building footprints are currently filled using the
  outer ring; common roofs are approximated as flat, pyramidal/apex or
  inset-slope roofs. `roof:angle` is resolved from the actual footprint span and
  the tagged total height is preserved.
- OSM `height` tags are usable when the offline map's creation configuration
  encodes `height` (additional text, minzoom 16); standard/older offline maps
  fall back to `building:levels` or the default building height.
