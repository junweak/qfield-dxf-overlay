# Progress

## Done

- 2026-12-04 — v1.0.1, fixes the on-device force-close
  - **Symptom**: QField force-closed (no dialog) right after choosing a DXF.
  - **Cause**: `js/dxf.js` materialised the whole file as an array of
    `[code, value]` arrays before doing anything. Measured peak heap:
    46 MB for a 0.74 MB drawing, 144 MB for a 2.27 MB one — roughly 60× the
    file size. A real CAD export with hatching/contours (5–15 MB) asks for
    300–900 MB and Android kills the process; there is no JS exception to
    report, which is exactly a "force close".
  - **Fix**: single-pass streaming parser. A cursor walks the raw text, each
    entity is converted to geometry as soon as its codes end, group codes stay
    scalars until a code repeats. Same drawings now peak at 21 MB / 60 MB
    (2.2–2.4× less) and parse 2–2.8× faster. Block bodies stay as a flat
    `[code, value, …]` array and are only materialised for INSERT.
  - **Guards**: 10 MB file gate before reading (`FileUtils.fileSize`), 400 000
    entity cap, 2 000 000 vertex cap, 300 000 group-code cap per block, 400 000
    vertex cap on import (counted over the *enabled* layers, so unticking
    helps). Each one produces a message instead of a kill.
  - File size is shown while loading and in the summary line; parser warnings
    (skipped entity types, truncation) now surface in the dialog in amber.
  - Tests: 52 assertions (was 46). New scale test parses a 20 000-entity /
    0.74 MB drawing and asserts time and retained memory stay proportional.

- 2026-12-04 — review pass on the dialog (no on-device run yet)
  - `localPath()` helper: `file:///C:/x.dxf` → `C:/x.dxf` (the old code left a
    leading slash and `FileUtils.fileExists` failed on Windows), plus
    `decodeURIComponent` so `%20` from `FolderListModel.filePath` resolves.
  - `chooseFile()`: desktop emits `resourceReceived` from the resource-source
    constructor, i.e. inside `getFile()`; the code now checks `picking` after
    the call instead of unconditionally resetting and overwriting the status.
  - Import buckets geometry by final layer name before creating layers. A
    closed polyline rendered as an outline and a real line on the same CAD
    layer used to collide on `<file> · <layer> · lines`, and the second pass
    deleted the first layer. Now the features merge.
  - GeoJSON precision is derived from the transformed extent (9 dp under 1000,
    5 dp above) instead of assuming EPSG:4326 from the combo index — the
    project-CRS option used to fall back to 4 dp, ~11 m of quantisation for
    geographic projects.
  - `resolveCrs()` falls back to `mapSettings.destinationCrs` when
    `qgisProject.crs` is unavailable.
  - "All"/"None" now rebuild the Repeater (new `layerNames` reference) so the
    checkboxes actually follow `layerChecks`.
  - Verified against QField master source: `iface.addItemToPluginsToolbar`,
    `iface.mainWindow()`, `iface.mapCanvas()`, `LayerUtils.memoryLayerFromJsonString`,
    `ProjectUtils.addMapLayer/removeMapLayer`, `FileUtils.fileExists/readFileContent`,
    `mapSettings.setCenterToLayer`, `QgsProject.crs`, `QgsMapLayer.opacity`.
    `org.qfield.core` registers both `FileUtils` and `QfFileUtils` (same for
    Layer/Project/CoordinateReferenceSystemUtils), so the short names are safe.

- 2026-12-04 — v1.0.0 plugin built end to end
  - `js/dxf.js`: ASCII DXF group-code parser. LINE, LWPOLYLINE (bulge arcs),
    POLYLINE/VERTEX, POINT, CIRCLE, ARC, ELLIPSE, SPLINE, TEXT, MTEXT, SOLID,
    TRACE, 3DFACE, INSERT (recursive, depth 3, layer "0" inheritance).
    HEADER `$INSUNITS`, bbox, per-layer/type grouping, unsupported-entity
    reporting. Binary DXF rejected with a readable message.
  - `js/geo.js`: axis swap, unit scale, similarity transform (anchor and
    two-point), inverse, GeoJSON writer with duplicate-point removal and
    precision control (4 dp projected / 8 dp for EPSG:4326).
  - `qml/DxfImportDialog.qml`: file list from `<project>/DXF` (FolderListModel,
    falls back to project root), device import via
    `platformUtilities.getFile(..., "DXF/{filename}", ...)`, CRS picker
    (project + PRS92 PTM 1–5 + UTM 51N + WGS84), units, X/Y swap, three
    placement modes, per-CAD-layer filter, polygon/line toggle, opacity dim,
    zoom-to-layer on import.
  - `main.qml`: toolbar button with registration retry, lazily created dialog
    parented to `iface.mainWindow().contentItem`.
  - `test/parser.test.js`: 46 assertions, all passing (bulge geometry verified
    against ezdxf's closed-form centre).
  - `build.ps1`, README, metadata, icon.

## In progress

- Nothing.

## Next

- Re-test on the phone with the same DXF that crashed 1.0.0. Two outcomes:
  - it loads → memory was the cause, done;
  - it refuses with "This DXF is N MB" → the drawing is simply too big for
    on-device parsing, trim it in CAD or convert to GeoJSON.
- If it still force-closes on a file **under** 10 MB, capture the trace:
  `adb logcat -b crash -d > crash.txt` with the phone connected, or QField's
  own log from the About screen. That would mean the cause is not memory.
- On-device test with a real PRS92 survey DXF and a local-coordinate one.
  Install from
  `https://github.com/junweak/qfield-dxf-overlay/releases/latest/download/dxf-overlay-v1.0.1.zip`
  (repo: `junweak/qfield-dxf-overlay`, release `v1.0.1`).
- Optional: `FileUtils.saveVectorLayerAs(layer, path, "GPKG")` "commit overlay
  to project" button (QField 4.1.3+).
- Optional: turn TEXT entities into labels via `LayerUtils.defaultLabeling`
  (returns the labeling object, but `layer.setLabeling` is not exposed to QML —
  needs verification).
- Optional: render a scale/rotation readout before import in two-point mode.
- Optional: split parsing into a worker to keep the UI responsive on huge DXFs.

## Known bugs

- Untested on hardware beyond the 1.0.0 force-close. The Android path
  (`getFile` → async `resourceReceived`) and the desktop path (sync emit inside
  `getFile`) are both handled, but only the desktop path has been reasoned
  through, not run.
- 1.0.0 crashed on a real drawing (out of memory, see above). 1.0.1 bounds it;
  whether the same file now loads or hits the 10 MB gate is unconfirmed.
- `layer.opacity` is assigned inside try/catch; if the property is not exposed
  on the installed build the overlay simply stays fully opaque.
- TEXT/MTEXT become points with a `dxf_text` attribute; labels are not enabled
  automatically.

## Gotchas

- `LayerUtils.loadVectorLayer(path, "", "ogr")` would open a DXF through GDAL,
  but the resulting layer has no CRS and there is no `setCrs` in QML — that is
  why the plugin parses the file itself.
- Positive DXF bulge = counter-clockwise arc; for a left→right chord the arc
  dips **below**. Verified against ezdxf `bulge_to_arc` / `bulge_3_points`.
- QField emits a **relative** path from `ResourceSource.resourceReceived` on
  Android and an **absolute** one on desktop — `handlePicked()` normalises both.
- `FolderListModel.Error` is not resolvable by qmllint; the code compares
  `status === 3` with a comment.
- Re-importing the same file replaces layers by name, so the overlay does not
  stack duplicates.
