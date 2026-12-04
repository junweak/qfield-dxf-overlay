# DXF Overlay — QField plugin

Drop a CAD drawing onto the QField map as a **temporary reference overlay**.
No desktop round-trip, no internet, nothing written into your survey layers.

Built for field survey work: a plan arrives as `.dxf`, you want to see it
under your GPS position *now*, not after converting it in QGIS.

---

## What it does

1. Lists every `.dxf` in `<project>/DXF/` (tap one), or imports one from the
   device with the system file picker (it is copied into `<project>/DXF/`).
2. Parses the drawing in QML/JS — LINE, LWPOLYLINE (with arcs), POLYLINE,
   POINT, CIRCLE, ARC, ELLIPSE, SPLINE, TEXT, MTEXT, SOLID, TRACE, 3DFACE and
   INSERT blocks.
3. Places it on the map with one of three modes:
   - **as-is** — the drawing already uses real coordinates (PRS92 / PTM, UTM)
   - **one anchor** — pin one drawing point to a map coordinate, optional
     rotation and scale
   - **two known points** — fit translation + rotation + scale (Helmert
     4-parameter) from two point pairs
4. Creates one memory layer per CAD layer + geometry type, dims it, and zooms
   the map to it.

Layers are session-only. Reopen the project and the overlay is gone — which is
the point: it is a reference, not data.

## Requirements

| | |
|---|---|
| QField | **4.x** (needs `org.qfield.core`, `FileUtils.readFileContent`, `LayerUtils.memoryLayerFromJsonString`) |
| Install | app-wide plugin, zip |
| Files | ASCII DXF (binary DXF is rejected with a clear message) |

## Install

**From a URL (recommended)**

1. QField → side dashboard → gear → **Plugins**
2. **Install plugin from URL** → paste
   `https://github.com/junweak/qfield-dxf-overlay/releases/latest/download/dxf-overlay-v1.0.1.zip`
3. Enable the plugin, accept the permission prompt

**From a file**

Copy `dist/dxf-overlay-v1.0.1.zip` to the phone, then use the same Plugins
screen (or the community repository entry if it is published there).

**Manual (development)**

Unzip into the `plugins/` folder inside the QField app directory — the exact
path is shown in **About QField** (tap the app-location label). `main.qml` must
sit at the top of the plugin folder.

## Use

1. Open your project (the one with the survey layers).
2. Tap the green **DXF** button in the plugin toolbar.
3. Tap a file in the list, or **Import from device…** to bring a new one in.
4. Check the summary line (`entities · CAD layers · units`) — if `$INSUNITS`
   says millimetres and you know it is metres, override it in the units combo.
5. Pick the CRS:
   - plan drawn in PRS92 PTM → pick the zone (EPSG:3121–3125)
   - plan drawn in UTM 51N → EPSG:32651
   - plan drawn in local CAD coordinates near 0,0 → pick the CRS the map uses
     (usually *Project CRS*), then use an anchor or two-point placement
6. Untick CAD layers you do not want (dimensions, hatching, junk).
7. **Add to map**.

### Getting a local drawing onto the map

| Mode | When | What to fill in |
|---|---|---|
| As-is | drawing is already georeferenced | nothing |
| One anchor | drawing is in local coordinates but not rotated | drawing X/Y of a known point, its map E/N, rotation, scale |
| Two points | drawing is rotated / scaled | two drawing points and their map E/N |

**Use current map centre** fills the map coordinate from wherever the map is
looking — pan to the corner of the lot, tap it, done. For precision work, type
the PRS92 coordinates instead.

## Known limits

- **View-only.** Overlay geometry cannot be snapped to, edited, or exported.
  It is not saved with the project.
- **No CAD symbology.** Line colours, linetypes, lineweights, hatches and
  dimension arrows are dropped; QGIS draws everything with a default symbol.
  Explode/`EXPLODE` complex objects in CAD if they matter.
- **DWG not supported.** Proprietary format — export to DXF first.
- **Text is data, not labels.** TEXT/MTEXT becomes a point with a `dxf_text`
  attribute. Labels are not switched on automatically.
- **Big drawings are slow.** Parsing happens on the UI thread: a few thousand
  entities is instant, 100 000 will hang for a while. Filter layers.
- **10 MB cap.** The whole file is read into memory and parsed in JS, so
  anything above 10 MB is refused with a message instead of risking an Android
  kill. In CAD, freeze the layers you do not need (hatching, contours, images)
  before exporting, or convert the plan to GeoJSON in QGIS.
- **Curves are tessellated** (10° steps), so a large-radius arc is a polyline
  with a few centimetres of chord error at most.
- `$INSUNITS` is often "unitless" — always check the units combo.

## Development

```powershell
node test/parser.test.js        # parser + transform unit tests (52 assertions)
.\build.ps1 -Version 1.0.1      # -> dist/dxf-overlay-v1.0.1.zip
```

Lint the QML with any Qt 6 install:

```powershell
qmllint main.qml qml\DxfImportDialog.qml
```

`org.qfield.core` is only resolvable inside QField, so the linter reports the
import and the `iface` / `qgisProject` / `LayerUtils` context objects as
unqualified — that is expected.

### Layout

```
main.qml                  toolbar button, dialog loader
metadata.txt              plugin manifest (name, icon, version)
icon.svg
qml/DxfImportDialog.qml   full-screen import UI
js/dxf.js                 DXF group-code parser (pure JS, node-testable)
js/geo.js                 units, axis swap, similarity transform, GeoJSON
test/parser.test.js       node harness + fixture DXF
build.ps1                 zip builder
```

### Testing on a phone without reinstalling

Install the [PluginReloader](https://github.com/gacarrillor/qfield-plugin-reloader)
plugin, push `main.qml`, `qml/` and `js/` into the installed plugin folder, then
reload. Much faster than re-zipping.

## Credits

Parsing rules cross-checked against the DXF reference and
[ezdxf](https://github.com/mozman/ezdxf)'s bulge math.
Plugin architecture follows QField's official template and the community
[GPX Appender](https://github.com/TyHol/GPX_appender_QField) file-handling
pattern.
