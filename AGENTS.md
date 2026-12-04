# DXF Overlay — QField plugin

App-wide QField plugin (QML + JS only, no Python). Shows a DXF drawing as a
temporary reference overlay on the QField map. Nothing is written to project
data.

## Stack

- QField 4.x plugin framework: `iface`, `qgisProject`, `LayerUtils`,
  `ProjectUtils`, `FileUtils`, `CoordinateReferenceSystemUtils` from
  `import org.qfield.core 1.0`
- Qt Quick Controls (plain `Button`/`ComboBox`/`TextField`, no QField styling
  types — they change between releases)
- Pure-JS DXF parser, unit-tested with Node

## Commands

```powershell
node test/parser.test.js                                  # 52 assertions, no deps
.\build.ps1 -Version 1.0.2                                # -> dist/dxf-overlay-v1.0.2.zip
& "$env:LOCALAPPDATA\Programs\Python\Python313\Lib\site-packages\PySide6\qmllint.exe" main.qml qml\DxfImportDialog.qml
```

`qmllint` lives in PySide6 on this machine (`C:\OSGeo4W\apps\Qt6\bin\qmllint.exe`
is missing DLLs). Expect "Failed to import org.qfield.core" and "Unqualified
access" warnings — they are inherent to QField plugins and are not errors.

## Layout

| Path | Purpose |
|---|---|
| `main.qml` | toolbar button, dialog loader, registration retry |
| `qml/DxfImportDialog.qml` | full-screen overlay UI + import pipeline |
| `js/dxf.js` | DXF group-code parser → `{groups, layers, extent}` |
| `js/geo.js` | units/axis normalisation, 4-param similarity, GeoJSON writer |
| `test/parser.test.js` | Node harness; `test/fixtures/sample.dxf` |
| `build.ps1` | zip builder, `main.qml` at archive root |

## Conventions

- `js/*.js` start with `.pragma library` and contain only function
  declarations — the Node test harness strips line 1 and evaluates the file.
  Keep them free of QML types so they stay testable.
- Layer naming: `<file> · <cad layer> · <pts|lines|polys>`, truncated to 60
  chars. Re-importing the same file removes layers with the same name first.
- The overlay is session-only by design. Do not add persistence without asking.
- Coordinates: everything is normalised (axis swap → unit scale → similarity)
  before GeoJSON is written; the CRS is passed explicitly to
  `LayerUtils.memoryLayerFromJsonString`.
- `js/dxf.js` parses with a cursor over the raw text: no `split()` of the whole
  file, no `[code, value]` array for the whole file, scalar group codes until a
  code repeats. Peak memory used to run ~60× the file size and got the app
  killed on Android; that is why the parser is written this way.

## Don'ts

- Don't use `QfToolButton`, `Theme`, or `org.qfield.gui` — those imports break
  between QField releases; the toolbar button is a plain `Rectangle`.
- Don't call `layer.setCrs()` (not exposed) — always create layers with the
  right CRS via `memoryLayerFromJsonString(name, json, crs)`.
- Don't read files outside the project folder: `FileUtils.readFileContent`
  refuses them. `platformUtilities.getFile()` copies into the project first.
- Don't trust `$INSUNITS`; it is often 0 (unitless).
- Don't go back to a full-file `pairs` array or `text.split()` in
  `js/dxf.js`. A 2.3 MB drawing peaked at 144 MB that way and Android
  force-closed QField with no error. Caps (`MAX_ENTITIES`, `MAX_POINTS`,
  `MAX_BLOCK_CODES`) and the 10 MB size gate in the dialog exist for the same
  reason — keep them.
