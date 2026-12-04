import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import Qt.labs.folderlistmodel
import org.qfield.core 1.0
import "../js/dxf.js" as Dxf
import "../js/geo.js" as Geo

// ---------------------------------------------------------------------------
// DXF Overlay - import dialog
//
// Reads an ASCII DXF from <project>/DXF, converts the supported entities to
// memory layers (one per CAD layer + geometry type) and drops them on the map.
// The layers live for the session only: this is a reference overlay, not data.
// ---------------------------------------------------------------------------

Rectangle {
    id: overlay

    anchors.fill: parent
    color: "#99000000"
    visible: false
    z: 20000

    property var mainWindow: null
    property var mapCanvas: null
    property string homePath: ""

    property string currentPath: ""
    property string baseName: ""
    property var parsed: null
    property var layerNames: []
    property var layerChecks: []
    property bool busy: false
    property string statusText: ""
    property string detailText: ""
    property bool picking: false
    property bool rootFallback: false

    property var resourceSource: null
    property string pendingPath: ""

    // Reading the whole drawing into JS memory is the one thing that can get
    // the app killed on a phone. Real survey plans are 0.2-3 MB; anything past
    // this is a CAD export that should be trimmed first.
    readonly property int maxFileMB: 10
    property double fileSize: 0
    property string warningText: ""
    property string lastRunHint: ""

    // Breadcrumbs. A native crash leaves nothing behind, so each step is
    // appended to a small file in the project folder; on the next launch the
    // dialog shows the last step that was reached.
    function logPath() {
        return homePath + "/dxf-overlay-log.txt";
    }

    function trace(step) {
        try {
            var stamp = new Date().toISOString().substring(11, 23);
            var prev = "";
            try {
                prev = String(FileUtils.readFileContent(logPath()) || "");
            } catch (e) {
                prev = "";
            }
            if (prev.length > 40000) prev = prev.substring(prev.length - 12000);
            FileUtils.writeFileContent(logPath(), prev + stamp + "  " + step + "\n");
        } catch (e2) {
            // logging must never break the import
        }
    }

    function readLastTrace() {
        try {
            var log = String(FileUtils.readFileContent(logPath()) || "");
            if (log === "") return "";
            var lines = log.split("\n");
            for (var i = lines.length - 1; i >= 0; i--) {
                if (lines[i].replace(/^\s+|\s+$/g, "") !== "") return lines[i];
            }
        } catch (e) {
            return "";
        }
        return "";
    }

    // ---------------------------------------------------------------- helpers

    // Runs the parser on an inline drawing and checks that the project folder
    // is writable. Independent of the file picker, so it tells us whether a
    // crash came from the drawing at all.
    function selfTest() {
        var report = [];

        var demo = "0\nSECTION\n2\nENTITIES\n"
                 + "0\nLINE\n8\nT\n10\n0\n20\n0\n11\n100\n21\n100\n"
                 + "0\nCIRCLE\n8\nT\n10\n50\n20\n50\n40\n20\n"
                 + "0\nENDSEC\n0\nEOF\n";
        try {
            var r = Dxf.parse(demo);
            report.push(r.ok ? ("parser ok (" + r.entityCount + " entities)") : ("parser: " + r.error));
        } catch (e) {
            report.push("parser threw: " + e);
        }

        var logOk = false;
        try {
            trace("selftest");
            logOk = String(FileUtils.readFileContent(logPath()) || "").indexOf("selftest") >= 0;
        } catch (e2) {
            logOk = false;
        }
        report.push(logOk ? "log ok" : "log NOT writable");

        try {
            report.push(dxfFolderModel.count + " in DXF folder");
        } catch (e3) {
            report.push("folder list unavailable");
        }

        var msg = "Self-test: " + report.join(" · ");
        setStatus(msg);
        trace(msg);
    }

    function toast(message) {
        try {
            iface.mainWindow().displayToast(String(message));
        } catch (e) {
            console.log("DXF overlay: " + message);
        }
    }

    function setStatus(message) {
        statusText = String(message);
        console.log("DXF overlay: " + statusText);
    }

    function numOr(text, fallback) {
        var v = parseFloat(String(text));
        return isNaN(v) ? fallback : v;
    }

    function num(text) {
        return numOr(text, 0);
    }

    function baseNameOf(path) {
        var s = String(path).replace(/\\/g, "/");
        var i = s.lastIndexOf("/");
        var name = i >= 0 ? s.substring(i + 1) : s;
        var dot = name.lastIndexOf(".");
        return dot > 0 ? name.substring(0, dot) : name;
    }

    // file:///C:/x.dxf -> C:/x.dxf ; file:///storage/x.dxf -> /storage/x.dxf
    function localPath(url) {
        var s = String(url);
        if (s.indexOf("file://") === 0) s = s.substring(7);
        try {
            s = decodeURIComponent(s);
        } catch (e) {
            // a literal % in the name, leave it alone
        }
        if (/^\/[a-zA-Z]:\//.test(s)) s = s.substring(1);
        return s;
    }

    // Windows (C:\...), Unix/Android (/storage/...) and file:// inputs
    function toFolderUrl(plainPath) {
        if (!plainPath) return "";
        var s = String(plainPath);
        if (s.indexOf("file://") === 0) return s.replace(/\/+$/, "");
        var p = s.replace(/\\/g, "/").replace(/\/+$/, "");
        var prefix = /^[a-zA-Z]:/.test(p) ? "file:///" : "file://";
        var encoded = p.split("/").map(function (seg) {
            return seg.replace(/ /g, "%20");
        }).join("/");
        return prefix + encoded;
    }

    function show() {
        var home = "";
        try {
            home = qgisProject.homePath || "";
        } catch (e) {
            home = "";
        }
        homePath = home;
        visible = true;
        rootFallback = false;
        trace("show: home=" + home);
        lastRunHint = readLastTrace();
        if (!home) {
            setStatus("No project folder. Open a project, then try again.");
            return;
        }
        refreshFileList();
        ensureDxfFolder();
        lastRunHint = readLastTrace();
        if (!parsed) setStatus("Pick a DXF from the list, or import one from the device.");
    }

    function hide() {
        visible = false;
        picking = false;
    }

    function refreshFileList() {
        rootFallback = false;
        dxfFolderModel.folder = "";
        dxfFolderModel.folder = toFolderUrl(homePath + "/DXF");
    }

    // The folder list is the only intake that never touches Android's document
    // picker. writeFileContent creates missing parent folders, so this also
    // makes <project>/DXF exist, with a note readable in any file manager.
    function ensureDxfFolder() {
        if (!homePath) return;
        try {
            var note = homePath + "/DXF/README.txt";
            if (!FileUtils.fileExists(note)) {
                FileUtils.writeFileContent(note,
                    "Put your .dxf files in this folder, then press Refresh in the DXF overlay dialog.\n");
                refreshFileList();
            }
        } catch (e) {
            // no permission: the list stays empty
        }
    }

    function useRootFolder() {
        if (rootFallback || !homePath) return;
        rootFallback = true;
        dxfFolderModel.folder = "";
        dxfFolderModel.folder = toFolderUrl(homePath);
    }

    // ------------------------------------------------------------ file intake

    function chooseFile() {
        if (!homePath) {
            setStatus("No project folder available.");
            return;
        }
        trace("chooseFile: start");
        picking = true;
        try {
            platformUtilities.requestStoragePermission();
        } catch (e) {
            // desktop builds have no storage permission concept
        }

        var src = null;
        try {
            src = platformUtilities.getFile(homePath + "/", "DXF/{filename}", "*/*", overlay);
        } catch (e2) {
            src = null;
        }
        trace("chooseFile: getFile returned " + (src ? "source" : "null") + ", picking=" + picking);

        if (!src) {
            picking = false;
            setStatus("File picker unavailable. Copy the DXF into " + homePath + "/DXF/ and press Refresh.");
            return;
        }

        // Desktop builds emit resourceReceived from the resource source
        // constructor, i.e. while getFile() is still running. If that already
        // happened, `picking` is false and the file is being parsed.
        if (!picking) return;

        // If it did not fire, the file has still been copied into the project.
        if (Qt.platform.os !== "android" && Qt.platform.os !== "ios") {
            picking = false;
            refreshFileList();
            setStatus("File copied into DXF/. Tap it in the list above.");
            return;
        }

        resourceSource = src;
        try {
            src.resourceReceived.connect(function (path) {
                overlay.handlePicked(path);
            });
        } catch (e3) {
            // the global Connections below still catches it
        }
        setStatus("Waiting for the file picker…");
    }

    // Some builds emit from the platform singleton before the source object is
    // reachable, so listen globally as well and de-duplicate with `picking`.
    Connections {
        target: platformUtilities
        ignoreUnknownSignals: true
        function onResourceReceived(path) {
            if (overlay.picking) overlay.handlePicked(path);
        }
    }

    function handlePicked(path) {
        if (!picking) return;
        picking = false;
        trace("resourceReceived: " + path);
        if (!path) {
            setStatus("No file selected.");
            return;
        }
        var p = localPath(path);
        var isAbsolute = p.charAt(0) === "/" || /^[a-zA-Z]:[\\/]/.test(p);
        if (!isAbsolute) p = homePath + "/" + p;

        // On Android this runs inside QField's own activity-result callback.
        // Step out of it before touching QGIS or the filesystem.
        pendingPath = p;
        pickupTimer.restart();
    }

    Timer {
        id: pickupTimer
        interval: 0
        repeat: false
        onTriggered: overlay.loadFile(overlay.pendingPath)
    }

    function loadFile(path) {
        var p = localPath(path);
        trace("loadFile: " + p);

        var exists = false;
        try {
            exists = FileUtils.fileExists(p);
        } catch (e) {
            exists = true;
        }
        if (!exists) {
            setStatus("File not found: " + p);
            return;
        }

        var size = 0;
        try {
            size = Number(FileUtils.fileSize(p));
        } catch (e2) {
            size = 0;
        }
        fileSize = size;
        trace("loadFile: size=" + size + " bytes");
        if (size > maxFileMB * 1024 * 1024) {
            parsed = null;
            layerNames = [];
            layerChecks = [];
            detailText = "";
            warningText = "";
            setStatus("This DXF is " + (size / 1048576).toFixed(1) + " MB. On-device parsing is capped at "
                      + maxFileMB + " MB: in CAD, freeze or delete the layers you do not need and re-export, "
                      + "or convert the plan to GeoJSON in QGIS.");
            return;
        }
        if (size === 0) {
            parsed = null;
            setStatus("That file is empty (0 bytes).");
            return;
        }

        currentPath = p;
        baseName = baseNameOf(p);
        parsed = null;
        layerNames = [];
        layerChecks = [];
        detailText = "";
        warningText = "";
        busy = true;
        setStatus("Reading " + baseName + " (" + (size / 1048576).toFixed(1) + " MB)…");
        parseTimer.restart();
    }

    Timer {
        id: parseTimer
        interval: 60
        repeat: false
        onTriggered: overlay.doParse()
    }

    function doParse() {
        try {
            trace("parse: reading " + currentPath);
            var raw = FileUtils.readFileContent(currentPath);
            var text = (raw === null || raw === undefined) ? "" : String(raw);
            raw = null;
            trace("parse: read " + text.length + " chars");
            var result = Dxf.parse(text);
            text = null;
            trace("parse: " + (result.ok ? "ok" : "failed") + " entities=" + result.entityCount);

            if (!result.ok) {
                busy = false;
                parsed = null;
                setStatus(result.error);
                return;
            }

            parsed = result;

            var names = Dxf.layerSummary(result);
            var checks = [];
            for (var i = 0; i < names.length; i++) checks.push(true);
            layerNames = names;
            layerChecks = checks;

            detailText = result.entityCount + " entities · " + names.length + " CAD layers · units: "
                    + Dxf.unitsLabel(result.insUnits) + " · " + (fileSize / 1048576).toFixed(1) + " MB";

            warningText = result.warnings.length > 0 ? result.warnings.join(" ") : "";

            unitsCombo.currentIndex = unitsIndexFor(result.insUnits);
            busy = false;
            setStatus(warningText !== "" ? "Parsed with warnings — see below." : "Ready to place.");
        } catch (e) {
            busy = false;
            parsed = null;
            setStatus("Parse failed: " + e);
        }
    }

    function unitsIndexFor(insUnits) {
        if (insUnits === 4) return 1; // millimetres
        if (insUnits === 5) return 2; // centimetres
        if (insUnits === 2) return 3; // feet
        return 0;                     // metres / unitless
    }

    // ------------------------------------------------------------- CRS setup

    function crsEpsg() {
        var codes = [0, 3121, 3122, 3123, 3124, 3125, 32651, 4326];
        return codes[crsCombo.currentIndex];
    }

    function resolveCrs() {
        if (crsCombo.currentIndex === 0) {
            try {
                var projectCrs = qgisProject.crs;
                if (projectCrs) return projectCrs;
            } catch (e) {
                // fall through to the canvas CRS
            }
            try {
                if (mapCanvas && mapCanvas.mapSettings) {
                    return mapCanvas.mapSettings.destinationCrs;
                }
            } catch (e2) {
                // nothing usable
            }
            return null;
        }
        try {
            return CoordinateReferenceSystemUtils.fromDescription("EPSG:" + crsEpsg());
        } catch (e3) {
            return null;
        }
    }

    function mapCentre() {
        var ms = mapCanvas ? mapCanvas.mapSettings : null;
        if (!ms) return null;
        try {
            var c = ms.center;
            if (c && c.x !== undefined && !isNaN(c.x)) return [Number(c.x), Number(c.y)];
        } catch (e) {
            // fall through to the extent
        }
        try {
            var r = ms.extent;
            if (r) {
                return [
                    (Number(r.xMinimum) + Number(r.xMaximum)) / 2,
                    (Number(r.yMinimum) + Number(r.yMaximum)) / 2
                ];
            }
        } catch (e2) {
            // nothing we can do
        }
        return null;
    }

    function fillFromMapCentre(fieldX, fieldY) {
        var c = mapCentre();
        if (!c) {
            setStatus("Could not read the map centre.");
            return;
        }
        fieldX.text = c[0].toFixed(3);
        fieldY.text = c[1].toFixed(3);
    }

    // --------------------------------------------------------------- transform

    function buildTransform() {
        var axisSwap = swapCheck.checked;
        var unitScale = [1, 0.001, 0.01, 0.3048][unitsCombo.currentIndex];
        var mode = modeCombo.currentIndex;

        if (mode === 0) {
            return { ok: true, t: Geo.identity() };
        }

        if (mode === 1) {
            var a = Geo.normalize([num(anchorDxfX.text), num(anchorDxfY.text)], axisSwap, unitScale);
            var mx = numOr(anchorMapX.text, NaN);
            var my = numOr(anchorMapY.text, NaN);
            if (isNaN(mx) || isNaN(my)) {
                return { ok: false, error: "Enter the map coordinate of the anchor point." };
            }
            return {
                ok: true,
                t: Geo.anchorTransform(a, [mx, my], numOr(rotField.text, 0), numOr(scaleField.text, 1))
            };
        }

        var a1 = Geo.normalize([num(p1dxfX.text), num(p1dxfY.text)], axisSwap, unitScale);
        var a2 = Geo.normalize([num(p2dxfX.text), num(p2dxfY.text)], axisSwap, unitScale);
        var m1 = [numOr(p1mapX.text, NaN), numOr(p1mapY.text, NaN)];
        var m2 = [numOr(p2mapX.text, NaN), numOr(p2mapY.text, NaN)];

        if (isNaN(m1[0]) || isNaN(m1[1]) || isNaN(m2[0]) || isNaN(m2[1])) {
            return { ok: false, error: "Enter both map coordinates." };
        }

        var t = Geo.similarity(a1, m1, a2, m2);
        if (!t) {
            return { ok: false, error: "The two points are too close together." };
        }
        return { ok: true, t: t };
    }

    // ------------------------------------------------------------------ import

    function isLayerEnabled(name) {
        for (var i = 0; i < layerNames.length; i++) {
            if (layerNames[i].name === name) return layerChecks[i] !== false;
        }
        return true;
    }

    function setLayerCheck(index, value) {
        var tmp = layerChecks.slice();
        tmp[index] = value;
        layerChecks = tmp;
    }

    function setAllLayers(value) {
        var tmp = [];
        for (var i = 0; i < layerNames.length; i++) tmp.push(value);
        layerChecks = tmp;
        // Repeater delegates read layerChecks once, at creation: new array
        // reference makes the Repeater rebuild them so the boxes follow.
        layerNames = layerNames.slice();
    }

    function layerNameFor(group) {
        var suffix = group.kind === "point" ? "pts" : (group.kind === "line" ? "lines" : "polys");
        var name = baseName + " · " + group.layer + " · " + suffix;
        return name.length > 60 ? name.substring(0, 60) : name;
    }

    function removeExisting(name) {
        try {
            var old = qgisProject.mapLayersByName(name);
            for (var i = 0; i < old.length; i++) {
                ProjectUtils.removeMapLayer(qgisProject, old[i]);
            }
        } catch (e) {
            // layer registry may not expose the name lookup on old builds
        }
    }

    function countPoints() {
        var total = 0;
        for (var g = 0; g < parsed.groups.length; g++) {
            var group = parsed.groups[g];
            if (!isLayerEnabled(group.layer)) continue;
            for (var f = 0; f < group.features.length; f++) total += group.features[f].pts.length;
        }
        return total;
    }

    function doImport() {
        if (!parsed || busy) return;

        busy = true;
        setStatus("Building layers…");
        trace("import: start");

        try {
            var crs = resolveCrs();
            if (!crs) {
                busy = false;
                setStatus("Choose a coordinate reference system first.");
                return;
            }

            var built = buildTransform();
            if (!built.ok) {
                busy = false;
                setStatus(built.error);
                return;
            }
            var t = built.t;

            // GeoJSON is built as one string per layer, then parsed again by
            // QGIS: keep both copies out of a phone's memory.
            var points = countPoints();
            if (points > 400000) {
                busy = false;
                setStatus("The selected layers hold " + points + " vertices — too many to build in one go. "
                          + "Untick CAD layers below (start with hatching, contours and symbols), or simplify "
                          + "the drawing in CAD.");
                return;
            }

            // 5 decimals on projected metres is 0.01 mm; geographic degrees need 9
            var ext = Geo.extent(parsed, t);
            var magnitude = 0;
            if (ext) {
                magnitude = Math.max(Math.abs(ext[0]), Math.abs(ext[1]), Math.abs(ext[2]), Math.abs(ext[3]));
            }
            var precision = magnitude < 1000 ? 9 : 5;
            var fillPolygons = closedPolyCheck.checked;
            var dim = dimCheck.checked;

            var created = 0;
            var bestLayer = null;
            var bestCount = -1;

            // Bucket by final layer name: a closed polyline drawn as an outline
            // and a real line on the same CAD layer must merge, not overwrite.
            var buckets = {};
            var order = [];

            for (var g = 0; g < parsed.groups.length; g++) {
                var group = parsed.groups[g];
                if (!isLayerEnabled(group.layer)) continue;

                var source = group;
                if (group.kind === "polygon" && !fillPolygons) {
                    source = { layer: group.layer, kind: "line", features: group.features };
                }

                var name = layerNameFor(source);
                if (!buckets[name]) {
                    buckets[name] = { layer: source.layer, kind: source.kind, features: [] };
                    order.push(name);
                }
                for (var f = 0; f < source.features.length; f++) {
                    buckets[name].features.push(source.features[f]);
                }
            }

            for (var o = 0; o < order.length; o++) {
                var bucket = buckets[order[o]];

                var json = Geo.toGeoJson(bucket, t, precision, baseName);
                if (!json) continue;

                removeExisting(order[o]);

                var layer = LayerUtils.memoryLayerFromJsonString(order[o], json, crs);
                trace("import: layer '" + order[o] + "' -> " + (layer ? "created" : "null"));
                if (!layer) continue;

                if (dim) {
                    try {
                        layer.opacity = 0.6;
                    } catch (e) {
                        // opacity is not writable on this build
                    }
                }

                ProjectUtils.addMapLayer(qgisProject, layer);
                created += 1;

                if (bucket.features.length > bestCount) {
                    bestCount = bucket.features.length;
                    bestLayer = layer;
                }
            }

            if (created === 0) {
                busy = false;
                setStatus("Nothing imported: no layers selected, or no valid geometry.");
                return;
            }

            if (bestLayer && mapCanvas) {
                try {
                    mapCanvas.mapSettings.setCenterToLayer(bestLayer, true);
                } catch (e2) {
                    // zoom is a convenience only
                }
            }

            busy = false;
            setStatus("Imported " + created + " layer(s).");
            trace("import: ok, " + created + " layer(s)");
            toast("DXF overlay: " + created + " layer(s) added");
            hide();
        } catch (e3) {
            busy = false;
            setStatus("Import failed: " + e3);
            trace("import: failed " + e3);
        }
    }

    // -------------------------------------------------------------------- list

    FolderListModel {
        id: dxfFolderModel
        nameFilters: ["*.dxf", "*.DXF"]
        showDirs: false
        showHidden: false
        onStatusChanged: {
            // 3 == FolderListModel.Error (the enum is not always exposed to qmllint)
            if (status === 3 && overlay.homePath !== "") {
                overlay.useRootFolder();
            }
        }
    }

    // ---------------------------------------------------------------------- UI

    MouseArea {
        anchors.fill: parent
        onClicked: {
            // swallow taps behind the dialog
        }
    }

    Rectangle {
        id: card

        width: Math.min(Math.max(overlay.width - 20, 280), 520)
        height: Math.min(Math.max(overlay.height - 32, 300), 720)
        anchors.centerIn: parent
        radius: 14
        color: "#FAFAFA"
        border.width: 1
        border.color: "#C8C8C8"

        ColumnLayout {
            anchors.fill: parent
            anchors.margins: 12
            spacing: 8

            RowLayout {
                Layout.fillWidth: true
                spacing: 8

                Label {
                    text: "DXF overlay"
                    font.pixelSize: 18
                    font.bold: true
                    Layout.fillWidth: true
                }

                Button {
                    text: "✕"
                    onClicked: overlay.hide()
                }
            }

            ScrollView {
                id: scroller

                Layout.fillWidth: true
                Layout.fillHeight: true
                clip: true
                contentWidth: availableWidth
                ScrollBar.horizontal.policy: ScrollBar.AlwaysOff

                ColumnLayout {
                    width: scroller.availableWidth
                    spacing: 10

                    // -- source ------------------------------------------------
                    Label {
                        text: "1 · Choose the drawing"
                        font.bold: true
                    }

                    RowLayout {
                        Layout.fillWidth: true
                        spacing: 8

                        Button {
                            text: "Import from device…"
                            onClicked: overlay.chooseFile()
                        }

                        Button {
                            text: "Refresh"
                            onClicked: overlay.refreshFileList()
                        }
                    }

                    // Bisects a crash: proves whether the JS parser and the
                    // project-folder log work on this device, without touching
                    // the file picker at all.
                    Button {
                        Layout.fillWidth: true
                        text: "Self-test (parser + log)"
                        onClicked: overlay.selfTest()
                    }

                    Label {
                        Layout.fillWidth: true
                        text: "DXF folder: " + overlay.homePath + "/DXF"
                        font.pixelSize: 11
                        color: "#666666"
                        elide: Text.ElideMiddle
                    }

                    ListView {
                        Layout.fillWidth: true
                        Layout.preferredHeight: 120
                        clip: true
                        model: dxfFolderModel
                        boundsBehavior: Flickable.StopAtBounds

                        delegate: ItemDelegate {
                            width: ListView.view.width
                            text: fileName
                            onClicked: overlay.loadFile(filePath)
                        }

                        Label {
                            anchors.centerIn: parent
                            visible: dxfFolderModel.count === 0
                            text: "No DXF here yet"
                            color: "#888888"
                        }
                    }

                    // -- file summary ------------------------------------------
                    Label {
                        Layout.fillWidth: true
                        visible: overlay.baseName !== ""
                        text: overlay.baseName
                        font.bold: true
                        elide: Text.ElideMiddle
                    }

                    Label {
                        Layout.fillWidth: true
                        visible: overlay.detailText !== ""
                        text: overlay.detailText
                        font.pixelSize: 11
                        color: "#555555"
                        wrapMode: Text.WordWrap
                    }

                    Label {
                        Layout.fillWidth: true
                        visible: overlay.warningText !== ""
                        text: overlay.warningText
                        font.pixelSize: 11
                        color: "#B26A00"
                        wrapMode: Text.WordWrap
                    }

                    // -- coordinate setup --------------------------------------
                    Label {
                        visible: overlay.parsed !== null
                        text: "2 · Coordinates"
                        font.bold: true
                    }

                    ComboBox {
                        id: crsCombo
                        Layout.fillWidth: true
                        visible: overlay.parsed !== null
                        model: [
                            "Project CRS (already georeferenced)",
                            "PRS92 / PTM Zone 1 (EPSG:3121)",
                            "PRS92 / PTM Zone 2 (EPSG:3122)",
                            "PRS92 / PTM Zone 3 (EPSG:3123)",
                            "PRS92 / PTM Zone 4 (EPSG:3124)",
                            "PRS92 / PTM Zone 5 (EPSG:3125)",
                            "UTM Zone 51N (EPSG:32651)",
                            "WGS 84 (EPSG:4326)"
                        ]
                        currentIndex: 0
                    }

                    ComboBox {
                        id: unitsCombo
                        Layout.fillWidth: true
                        visible: overlay.parsed !== null
                        model: [
                            "Drawing units: metres",
                            "Drawing units: millimetres",
                            "Drawing units: centimetres",
                            "Drawing units: feet"
                        ]
                        currentIndex: 0
                    }

                    CheckBox {
                        id: swapCheck
                        visible: overlay.parsed !== null
                        text: "Swap X/Y (drawing X = north)"
                    }

                    // -- georeferencing ----------------------------------------
                    Label {
                        visible: overlay.parsed !== null
                        text: "3 · Placement"
                        font.bold: true
                    }

                    ComboBox {
                        id: modeCombo
                        Layout.fillWidth: true
                        visible: overlay.parsed !== null
                        model: [
                            "Use drawing coordinates as-is",
                            "Place by one anchor point",
                            "Two known points (fit rotation + scale)"
                        ]
                        currentIndex: 0
                    }

                    GridLayout {
                        columns: 2
                        columnSpacing: 8
                        rowSpacing: 6
                        visible: overlay.parsed !== null && modeCombo.currentIndex === 1
                        Layout.fillWidth: true

                        Label { text: "Drawing X" }
                        TextField {
                            id: anchorDxfX
                            text: "0"
                            Layout.preferredWidth: 150
                            inputMethodHints: Qt.ImhFormattedNumbersOnly
                        }

                        Label { text: "Drawing Y" }
                        TextField {
                            id: anchorDxfY
                            text: "0"
                            Layout.preferredWidth: 150
                            inputMethodHints: Qt.ImhFormattedNumbersOnly
                        }

                        Label { text: "Map easting" }
                        TextField {
                            id: anchorMapX
                            placeholderText: "project CRS"
                            Layout.preferredWidth: 150
                            inputMethodHints: Qt.ImhFormattedNumbersOnly
                        }

                        Label { text: "Map northing" }
                        TextField {
                            id: anchorMapY
                            placeholderText: "project CRS"
                            Layout.preferredWidth: 150
                            inputMethodHints: Qt.ImhFormattedNumbersOnly
                        }

                        Label { text: "Rotation (°)" }
                        TextField {
                            id: rotField
                            text: "0"
                            Layout.preferredWidth: 150
                            inputMethodHints: Qt.ImhFormattedNumbersOnly
                        }

                        Label { text: "Scale" }
                        TextField {
                            id: scaleField
                            text: "1"
                            Layout.preferredWidth: 150
                            inputMethodHints: Qt.ImhFormattedNumbersOnly
                        }
                    }

                    Button {
                        visible: overlay.parsed !== null && modeCombo.currentIndex === 1
                        text: "Use current map centre as the map point"
                        onClicked: overlay.fillFromMapCentre(anchorMapX, anchorMapY)
                    }

                    ColumnLayout {
                        visible: overlay.parsed !== null && modeCombo.currentIndex === 2
                        Layout.fillWidth: true
                        spacing: 6

                        Label {
                            text: "Point A"
                            font.bold: true
                        }

                        GridLayout {
                            columns: 4
                            columnSpacing: 6
                            rowSpacing: 6

                            Label { text: "DXF X" }
                            TextField {
                                id: p1dxfX
                                text: "0"
                                Layout.preferredWidth: 96
                                inputMethodHints: Qt.ImhFormattedNumbersOnly
                            }
                            Label { text: "DXF Y" }
                            TextField {
                                id: p1dxfY
                                text: "0"
                                Layout.preferredWidth: 96
                                inputMethodHints: Qt.ImhFormattedNumbersOnly
                            }

                            Label { text: "Map E" }
                            TextField {
                                id: p1mapX
                                Layout.preferredWidth: 96
                                inputMethodHints: Qt.ImhFormattedNumbersOnly
                            }
                            Label { text: "Map N" }
                            TextField {
                                id: p1mapY
                                Layout.preferredWidth: 96
                                inputMethodHints: Qt.ImhFormattedNumbersOnly
                            }
                        }

                        Button {
                            text: "Use map centre for point A"
                            onClicked: overlay.fillFromMapCentre(p1mapX, p1mapY)
                        }

                        Label {
                            text: "Point B"
                            font.bold: true
                        }

                        GridLayout {
                            columns: 4
                            columnSpacing: 6
                            rowSpacing: 6

                            Label { text: "DXF X" }
                            TextField {
                                id: p2dxfX
                                text: "0"
                                Layout.preferredWidth: 96
                                inputMethodHints: Qt.ImhFormattedNumbersOnly
                            }
                            Label { text: "DXF Y" }
                            TextField {
                                id: p2dxfY
                                text: "0"
                                Layout.preferredWidth: 96
                                inputMethodHints: Qt.ImhFormattedNumbersOnly
                            }

                            Label { text: "Map E" }
                            TextField {
                                id: p2mapX
                                Layout.preferredWidth: 96
                                inputMethodHints: Qt.ImhFormattedNumbersOnly
                            }
                            Label { text: "Map N" }
                            TextField {
                                id: p2mapY
                                Layout.preferredWidth: 96
                                inputMethodHints: Qt.ImhFormattedNumbersOnly
                            }
                        }

                        Button {
                            text: "Use map centre for point B"
                            onClicked: overlay.fillFromMapCentre(p2mapX, p2mapY)
                        }
                    }

                    // -- layers ------------------------------------------------
                    Label {
                        visible: overlay.parsed !== null && overlay.layerNames.length > 1
                        text: "4 · CAD layers"
                        font.bold: true
                    }

                    RowLayout {
                        visible: overlay.parsed !== null && overlay.layerNames.length > 1
                        spacing: 8

                        Button {
                            text: "All"
                            onClicked: overlay.setAllLayers(true)
                        }
                        Button {
                            text: "None"
                            onClicked: overlay.setAllLayers(false)
                        }
                    }

                    Repeater {
                        model: overlay.layerNames

                        delegate: CheckBox {
                            Layout.fillWidth: true
                            text: modelData.name + "  (" + modelData.count + ")"
                            Component.onCompleted: checked = overlay.layerChecks[index] !== false
                            onToggled: overlay.setLayerCheck(index, checked)
                        }
                    }

                    // -- options -----------------------------------------------
                    CheckBox {
                        id: closedPolyCheck
                        visible: overlay.parsed !== null
                        text: "Fill closed polylines (polygons)"
                    }

                    CheckBox {
                        id: dimCheck
                        visible: overlay.parsed !== null
                        text: "Dim overlay (60 % opacity)"
                        checked: true
                    }

                    Label {
                        Layout.fillWidth: true
                        text: "Overlay layers are temporary: they disappear when the project is reopened."
                        font.pixelSize: 11
                        color: "#777777"
                        wrapMode: Text.WordWrap
                    }
                }
            }

            // -- status + actions ---------------------------------------------
            Label {
                Layout.fillWidth: true
                text: overlay.statusText
                font.pixelSize: 12
                color: "#333333"
                wrapMode: Text.WordWrap
                maximumLineCount: 3
                elide: Text.ElideRight
            }

            // Last step reached on the previous attempt. If the app was killed
            // during an import, this line says where it died.
            Label {
                Layout.fillWidth: true
                visible: overlay.lastRunHint !== ""
                text: "Last attempt: " + overlay.lastRunHint
                font.pixelSize: 10
                color: "#8A6D3B"
                wrapMode: Text.WordWrap
                maximumLineCount: 2
                elide: Text.ElideMiddle
            }

            RowLayout {
                Layout.fillWidth: true
                spacing: 8

                BusyIndicator {
                    running: overlay.busy
                    visible: overlay.busy
                    Layout.preferredWidth: 32
                    Layout.preferredHeight: 32
                }

                Item { Layout.fillWidth: true }

                Button {
                    text: "Close"
                    onClicked: overlay.hide()
                }

                Button {
                    text: "Add to map"
                    enabled: overlay.parsed !== null && !overlay.busy
                    onClicked: overlay.doImport()
                }
            }
        }
    }
}
