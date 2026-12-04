.pragma library

// ---------------------------------------------------------------------------
// Minimal ASCII DXF reader for QField.
//
// Streaming, single pass: the file text is walked with a cursor and each
// entity is converted to geometry as soon as its group codes end. The old
// version built an array of [code, value] arrays for the whole file, which on
// a real CAD drawing cost several times the file size in RAM and got the app
// killed on Android. Now only the geometry is retained.
//
// Parses the ENTITIES section (plus BLOCKS for INSERT expansion) into simple
// geometry groups. No styling, no CRS: the caller applies units / axis swap /
// similarity transform and builds GeoJSON.
//
// Supported: LINE, LWPOLYLINE, POLYLINE/VERTEX (with bulges), POINT, CIRCLE,
//            ARC, ELLIPSE, SPLINE (control polygon), TEXT, MTEXT, SOLID, TRACE,
//            3DFACE, INSERT (recursive, depth limited).
// Ignored:   HATCH, DIMENSION, LEADER, IMAGE, WIPEOUT, ATTDEF/ATTRIB, XLINE,
//            RAY, VIEWPORT, ACAD_* objects.
// ---------------------------------------------------------------------------

var MAX_BLOCK_DEPTH = 3;
var ARC_STEP = Math.PI / 18; // 10 degrees

// Backstops so a pathological drawing degrades instead of exhausting memory.
var MAX_ENTITIES = 400000;
var MAX_POINTS = 2000000;
var MAX_BLOCK_CODES = 300000;

function _num(v, d) {
    var n = parseFloat(v);
    return isNaN(n) ? d : n;
}

function _upper(v) {
    return String(v === undefined || v === null ? "" : v).replace(/^\s+|\s+$/g, "").toUpperCase();
}

// --- line reader -----------------------------------------------------------
// No split(): every line is a transient substring, so a 20 MB file does not
// also allocate 1.5 million line strings up front.

function reader(text) {
    var pos = 0;
    var len = text.length;
    return {
        next: function () {
            if (pos >= len) return null;
            var nl = text.indexOf("\n", pos);
            var line;
            if (nl === -1) {
                line = text.substring(pos);
                pos = len;
            } else {
                line = text.substring(pos, nl);
                pos = nl + 1;
            }
            if (line.length > 0 && line.charCodeAt(line.length - 1) === 13) {
                line = line.substring(0, line.length - 1);
            }
            return line;
        }
    };
}

// --- entity model ----------------------------------------------------------

function newEntity(type) {
    return { type: type, codes: {} };
}

// One value stays a string; a repeated group code becomes a small array.
// (DXF repeats 10/20/42 for every LWPOLYLINE vertex.)
function setCode(e, code, val) {
    var existing = e.codes[code];
    if (existing === undefined) {
        e.codes[code] = val;
    } else if (typeof existing === "string") {
        e.codes[code] = [existing, val];
    } else {
        existing.push(val);
    }
}

function first(e, code, def) {
    var a = e.codes[code];
    if (a === undefined) return def;
    return typeof a === "string" ? a : a[0];
}

function fnum(e, code, def) {
    return _num(first(e, code, null), def);
}

function arr(e, code) {
    var a = e.codes[code];
    if (a === undefined) return [];
    if (typeof a === "string") return [_num(a, 0)];
    var out = [];
    for (var i = 0; i < a.length; i++) out.push(_num(a[i], 0));
    return out;
}

function layerOf(e) {
    var l = first(e, 8, "0");
    return String(l).replace(/^\s+|\s+$/g, "") || "0";
}

// --- geometry helpers ------------------------------------------------------

function bulgePoints(p1, p2, b) {
    var theta = 4 * Math.atan(b);
    if (Math.abs(theta) < 1e-9) return [p2];

    var dx = p2[0] - p1[0];
    var dy = p2[1] - p1[1];
    var chord = Math.sqrt(dx * dx + dy * dy);
    if (chord < 1e-12) return [p2];

    var r = chord / (2 * Math.sin(theta / 2));
    var mx = (p1[0] + p2[0]) / 2;
    var my = (p1[1] + p2[1]) / 2;
    var d = r * Math.cos(theta / 2);
    var ux = dx / chord;
    var uy = dy / chord;

    var cx = mx - uy * d;
    var cy = my + ux * d;

    var a1 = Math.atan2(p1[1] - cy, p1[0] - cx);
    var rad = Math.abs(r);
    var n = Math.max(4, Math.min(64, Math.ceil(Math.abs(theta) / ARC_STEP)));
    var out = [];
    for (var k = 1; k <= n; k++) {
        var a = a1 + (theta * k) / n;
        out.push([cx + rad * Math.cos(a), cy + rad * Math.sin(a)]);
    }
    return out;
}

function arcPoints(cx, cy, r, startRad, sweepRad) {
    var n = Math.max(4, Math.min(128, Math.ceil(Math.abs(sweepRad) / ARC_STEP)));
    var out = [];
    for (var k = 0; k <= n; k++) {
        var a = startRad + (sweepRad * k) / n;
        out.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
    }
    return out;
}

function polyPoints(xs, ys, bulges, closed) {
    var n = Math.min(xs.length, ys.length);
    var pts = [];
    if (n === 0) return pts;
    if (n === 1) return [[xs[0], ys[0]]];

    var segments = closed ? n : n - 1;
    for (var i = 0; i < segments; i++) {
        var p = [xs[i], ys[i]];
        if (i === 0) pts.push(p);
        var j = (i + 1) % n;
        var q = [xs[j], ys[j]];
        var b = bulges && i < bulges.length ? bulges[i] : 0;
        if (Math.abs(b) > 1e-9) {
            var arc = bulgePoints(p, q, b);
            for (var k = 0; k < arc.length; k++) pts.push(arc[k]);
        } else {
            pts.push(q);
        }
    }

    if (closed) {
        var a0 = pts[0];
        var a1 = pts[pts.length - 1];
        if (Math.abs(a0[0] - a1[0]) > 1e-9 || Math.abs(a0[1] - a1[1]) > 1e-9) {
            pts.push([a0[0], a0[1]]);
        }
    }
    return pts;
}

function cleanText(s) {
    if (!s) return "";
    var t = String(s);
    t = t.replace(/\\P/g, " | ");
    t = t.replace(/\\[A-Za-z][^;]*;/g, "");
    t = t.replace(/[{}]/g, "");
    t = t.replace(/%%[dDcCpP]/g, "");
    return t.replace(/^\s+|\s+$/g, "");
}

// --- one entity -> { kind, pts, text } -------------------------------------

function geometry(e, blockMap, depth) {
    var type = e.type;

    if (type === "LINE") {
        return { kind: "line", pts: [[fnum(e, 10, 0), fnum(e, 20, 0)], [fnum(e, 11, 0), fnum(e, 21, 0)]], text: "" };
    }

    if (type === "LWPOLYLINE") {
        var xs = arr(e, 10);
        var ys = arr(e, 20);
        var bul = arr(e, 42);
        var closed = (Math.floor(fnum(e, 70, 0)) & 1) === 1;
        return { kind: closed ? "polygon" : "line", pts: polyPoints(xs, ys, bul, closed), text: "" };
    }

    if (type === "POLYLINE") {
        var verts = e.verts || [];
        var vx = [];
        var vy = [];
        var vb = [];
        for (var i = 0; i < verts.length; i++) {
            vx.push(fnum(verts[i], 10, 0));
            vy.push(fnum(verts[i], 20, 0));
            vb.push(fnum(verts[i], 42, 0));
        }
        var closedP = (Math.floor(fnum(e, 70, 0)) & 1) === 1;
        return { kind: closedP ? "polygon" : "line", pts: polyPoints(vx, vy, vb, closedP), text: "" };
    }

    if (type === "POINT") {
        return { kind: "point", pts: [[fnum(e, 10, 0), fnum(e, 20, 0)]], text: "" };
    }

    if (type === "CIRCLE") {
        var cr = fnum(e, 40, 0);
        if (cr <= 0) return null;
        return { kind: "polygon", pts: arcPoints(fnum(e, 10, 0), fnum(e, 20, 0), cr, 0, 2 * Math.PI), text: "" };
    }

    if (type === "ARC") {
        var ar = fnum(e, 40, 0);
        if (ar <= 0) return null;
        var s = fnum(e, 50, 0) * Math.PI / 180;
        var en = fnum(e, 51, 360) * Math.PI / 180;
        if (en <= s) en += 2 * Math.PI;
        return { kind: "line", pts: arcPoints(fnum(e, 10, 0), fnum(e, 20, 0), ar, s, en - s), text: "" };
    }

    if (type === "ELLIPSE") {
        var cx = fnum(e, 10, 0);
        var cy = fnum(e, 20, 0);
        var mjx = fnum(e, 11, 0);
        var mjy = fnum(e, 21, 0);
        var ratio = fnum(e, 40, 1);
        var t0 = fnum(e, 41, 0);
        var t1 = fnum(e, 42, 2 * Math.PI);
        if (t1 <= t0) t1 += 2 * Math.PI;
        var mnx = -mjy * ratio;
        var mny = mjx * ratio;
        var n = Math.max(8, Math.min(180, Math.ceil(Math.abs(t1 - t0) / ARC_STEP)));
        var epts = [];
        for (var k = 0; k <= n; k++) {
            var t = t0 + ((t1 - t0) * k) / n;
            epts.push([cx + mjx * Math.cos(t) + mnx * Math.sin(t), cy + mjy * Math.cos(t) + mny * Math.sin(t)]);
        }
        var full = Math.abs((t1 - t0) - 2 * Math.PI) < 1e-6;
        return { kind: full ? "polygon" : "line", pts: epts, text: "" };
    }

    if (type === "SPLINE") {
        var sx = arr(e, 10);
        var sy = arr(e, 20);
        if (sx.length < 2) return null;
        var spts = [];
        for (var si = 0; si < Math.min(sx.length, sy.length); si++) spts.push([sx[si], sy[si]]);
        return { kind: "line", pts: spts, text: "" };
    }

    if (type === "TEXT" || type === "MTEXT") {
        var txt = "";
        if (type === "MTEXT") {
            var chunks = e.codes[3];
            if (typeof chunks === "string") {
                txt += chunks;
            } else if (chunks) {
                for (var c = 0; c < chunks.length; c++) txt += chunks[c];
            }
            txt += first(e, 1, "");
        } else {
            txt = first(e, 1, "");
        }
        return { kind: "point", pts: [[fnum(e, 10, 0), fnum(e, 20, 0)]], text: cleanText(txt) };
    }

    if (type === "SOLID" || type === "TRACE" || type === "3DFACE") {
        var p1 = [fnum(e, 10, 0), fnum(e, 20, 0)];
        var p2 = [fnum(e, 11, 0), fnum(e, 21, 0)];
        var p3 = [fnum(e, 12, 0), fnum(e, 22, 0)];
        var p4 = [fnum(e, 13, 0), fnum(e, 23, 0)];
        var ring;
        if (type === "3DFACE") {
            ring = [p1, p2, p3, p4];
            if (Math.abs(p4[0] - p3[0]) < 1e-12 && Math.abs(p4[1] - p3[1]) < 1e-12) ring = [p1, p2, p3];
        } else {
            ring = [p1, p2, p4, p3];
        }
        ring.push([ring[0][0], ring[0][1]]);
        return { kind: "polygon", pts: ring, text: "" };
    }

    if (type === "INSERT" && depth < MAX_BLOCK_DEPTH) {
        var bname = _upper(first(e, 2, ""));
        var sub = blockMap[bname];
        if (!sub || sub.length === 0) return null;

        var ix = fnum(e, 10, 0);
        var iy = fnum(e, 20, 0);
        var sx2 = fnum(e, 41, 1);
        var sy2 = fnum(e, 42, 1);
        var rot = fnum(e, 50, 0) * Math.PI / 180;
        var cosR = Math.cos(rot);
        var sinR = Math.sin(rot);

        var out = [];
        for (var b = 0; b < sub.length; b++) {
            var g = geometry(sub[b], blockMap, depth + 1);
            if (!g) continue;
            var moved = [];
            for (var p = 0; p < g.pts.length; p++) {
                var px = g.pts[p][0] * sx2;
                var py = g.pts[p][1] * sy2;
                moved.push([ix + (px * cosR - py * sinR), iy + (px * sinR + py * cosR)]);
            }
            out.push({
                kind: g.kind,
                pts: moved,
                text: g.text,
                ent: sub[b].type,
                layer: layerOf(sub[b]) === "0" ? layerOf(e) : layerOf(sub[b])
            });
        }
        return { insert: out };
    }

    return null;
}

// --- flat block body -> entity list ---------------------------------------
// Block bodies are kept as a flat [code, value, code, value, ...] array and
// only materialised into entities when the INSERT needs them.

function entitiesFromFlat(flat) {
    var out = [];
    var cur = null;
    var poly = null;
    var vertex = null;

    function flush() {
        if (cur && cur.type !== "VERTEX" && cur.type !== "SEQEND") out.push(cur);
        cur = null;
    }

    for (var i = 0; i + 1 < flat.length; i += 2) {
        var code = flat[i];
        var val = flat[i + 1];

        if (code === 0) {
            var type = _upper(val);
            if (type === "VERTEX") {
                if (poly) {
                    vertex = newEntity("VERTEX");
                    if (!poly.verts) poly.verts = [];
                    poly.verts.push(vertex);
                } else {
                    vertex = null;
                }
                continue;
            }
            if (type === "SEQEND") {
                flush();
                poly = null;
                vertex = null;
                continue;
            }
            flush();
            vertex = null;
            cur = newEntity(type);
            if (type === "POLYLINE") {
                cur.verts = [];
                poly = cur;
            }
            continue;
        }

        var target = vertex || cur;
        if (target) setCode(target, code, val);
    }
    flush();
    return out;
}

// --- public ----------------------------------------------------------------

function parse(text) {
    var res = {
        ok: false,
        error: "",
        insUnits: 0,
        entityCount: 0,
        groups: [],
        layers: {},
        warnings: [],
        skipped: {},
        extent: null
    };

    if (!text || text.length === 0) {
        res.error = "File is empty.";
        return res;
    }
    if (text.charCodeAt(0) === 0 || /^\s*AutoCAD Binary DXF/.test(text)) {
        res.error = "Binary DXF is not supported. Re-save the file as ASCII DXF in AutoCAD.";
        return res;
    }
    if (text.indexOf("SECTION") === -1) {
        res.error = "This does not look like a DXF file (no SECTION block found).";
        return res;
    }

    var r = reader(text);

    var section = "";
    var wantSection = false;
    var headerVar = "";

    var blockMap = {};
    var blockName = null;
    var blockFlat = null;
    var blockTruncated = false;

    var cur = null;
    var poly = null;
    var vertex = null;

    var groups = {};
    var groupOrder = [];
    var xmin = Infinity, ymin = Infinity, xmax = -Infinity, ymax = -Infinity;
    var totalPoints = 0;
    var stopped = "";
    var sawEntities = false;

    function add(geom, cadLayer) {
        if (stopped) return;
        if (!geom || !geom.pts || geom.pts.length === 0) return;

        totalPoints += geom.pts.length;
        if (totalPoints > MAX_POINTS) {
            stopped = "Drawing is too large: stopped after " + MAX_POINTS + " vertices.";
            return;
        }

        var kind = geom.kind;
        if (kind === "polygon" && geom.pts.length < 4) kind = "line";

        var key = cadLayer + "\u0001" + kind;
        if (!groups[key]) {
            groups[key] = { layer: cadLayer, kind: kind, features: [] };
            groupOrder.push(key);
        }
        groups[key].features.push({ pts: geom.pts, text: geom.text || "", ent: geom.ent || geom.type || "" });

        for (var i = 0; i < geom.pts.length; i++) {
            var px = geom.pts[i][0];
            var py = geom.pts[i][1];
            if (px < xmin) xmin = px;
            if (px > xmax) xmax = px;
            if (py < ymin) ymin = py;
            if (py > ymax) ymax = py;
        }

        if (!res.layers[cadLayer]) res.layers[cadLayer] = { count: 0, kinds: {} };
        res.layers[cadLayer].count += 1;
        res.layers[cadLayer].kinds[kind] = (res.layers[cadLayer].kinds[kind] || 0) + 1;
    }

    function flushEntity() {
        if (!cur) return;
        var e = cur;
        cur = null;
        res.entityCount += 1;

        if (res.entityCount > MAX_ENTITIES) {
            if (!stopped) stopped = "Drawing has more than " + MAX_ENTITIES + " entities: stopped early.";
            return;
        }

        var g = geometry(e, blockMap, 0);
        if (!g) {
            res.skipped[e.type] = (res.skipped[e.type] || 0) + 1;
            return;
        }
        if (g.insert) {
            for (var k = 0; k < g.insert.length; k++) {
                add(g.insert[k], g.insert[k].layer || layerOf(e));
            }
            return;
        }
        g.type = e.type;
        add(g, layerOf(e));
    }

    function finishBlock() {
        if (blockName !== null && blockFlat !== null) {
            var ents = entitiesFromFlat(blockFlat);
            if (ents.length > 0) blockMap[blockName] = ents;
        }
        blockName = null;
        blockFlat = null;
        blockTruncated = false;
    }

    var line = r.next();
    while (line !== null) {
        var code = parseInt(line, 10);
        var val = r.next();
        if (val === null) break;
        if (isNaN(code)) {
            line = r.next();
            continue;
        }

        if (code === 0) {
            var type = _upper(val);

            if (type === "SECTION") {
                flushEntity();
                poly = null;
                vertex = null;
                wantSection = true;
                line = r.next();
                continue;
            }

            if (type === "ENDSEC") {
                flushEntity();
                poly = null;
                vertex = null;
                if (blockFlat !== null) finishBlock();
                section = "";
                line = r.next();
                continue;
            }

            if (type === "EOF") {
                flushEntity();
                break;
            }

            if (section === "BLOCKS") {
                if (type === "BLOCK") {
                    blockName = null;
                    blockFlat = [];
                    blockTruncated = false;
                } else if (type === "ENDBLK") {
                    finishBlock();
                } else if (blockFlat !== null) {
                    if (blockFlat.length < MAX_BLOCK_CODES * 2) {
                        blockFlat.push(0, type);
                    } else if (!blockTruncated) {
                        blockTruncated = true;
                        res.warnings.push("Block '" + (blockName || "?") + "' is very large and was truncated.");
                    }
                }
                line = r.next();
                continue;
            }

            if (section === "ENTITIES") {
                sawEntities = true;

                if (type === "VERTEX") {
                    if (poly) {
                        vertex = newEntity("VERTEX");
                        if (!poly.verts) poly.verts = [];
                        poly.verts.push(vertex);
                    }
                    res.entityCount += 1;
                    line = r.next();
                    continue;
                }

                if (type === "SEQEND") {
                    flushEntity();
                    poly = null;
                    vertex = null;
                    res.entityCount += 1;
                    line = r.next();
                    continue;
                }

                flushEntity();
                vertex = null;
                if (stopped) {
                    line = r.next();
                    continue;
                }
                cur = newEntity(type);
                if (type === "POLYLINE") {
                    cur.verts = [];
                    poly = cur;
                }
                line = r.next();
                continue;
            }

            line = r.next();
            continue;
        }

        if (wantSection && code === 2) {
            section = _upper(val);
            wantSection = false;
            line = r.next();
            continue;
        }

        if (section === "HEADER") {
            if (code === 9) {
                headerVar = _upper(val);
            } else if (headerVar === "$INSUNITS" && (code === 70 || code === 40)) {
                res.insUnits = _num(val, 0);
            }
            line = r.next();
            continue;
        }

        if (section === "BLOCKS") {
            if (blockFlat !== null) {
                if (code === 2 && blockName === null) {
                    blockName = _upper(val);
                } else if (blockFlat.length < MAX_BLOCK_CODES * 2) {
                    blockFlat.push(code, val);
                }
            }
            line = r.next();
            continue;
        }

        if (section === "ENTITIES") {
            var target = vertex || cur;
            if (target) setCode(target, code, val);
            line = r.next();
            continue;
        }

        line = r.next();
    }

    if (stopped) res.warnings.push(stopped);

    for (var o = 0; o < groupOrder.length; o++) res.groups.push(groups[groupOrder[o]]);

    if (isFinite(xmin)) res.extent = [xmin, ymin, xmax, ymax];

    if (!sawEntities) {
        res.error = "DXF has no ENTITIES section.";
        return res;
    }

    if (res.groups.length === 0) {
        res.error = "No supported drawing entities found (" + res.entityCount + " entities scanned).";
        return res;
    }

    var skipKeys = Object.keys(res.skipped);
    if (skipKeys.length > 0) {
        res.warnings.push("Skipped unsupported entities: " + skipKeys.join(", "));
    }

    res.ok = true;
    return res;
}

function layerSummary(parsed) {
    var out = [];
    for (var name in parsed.layers) {
        if (!Object.prototype.hasOwnProperty.call(parsed.layers, name)) continue;
        out.push({ name: name, count: parsed.layers[name].count });
    }
    out.sort(function (a, b) {
        if (b.count !== a.count) return b.count - a.count;
        return a.name < b.name ? -1 : 1;
    });
    return out;
}

function unitsLabel(code) {
    var map = {
        0: "unitless", 1: "inches", 2: "feet", 3: "miles", 4: "millimetres",
        5: "centimetres", 6: "metres", 7: "kilometres", 8: "microinches",
        9: "mils", 10: "yards", 11: "angstroms", 12: "nanometres",
        13: "microns", 14: "decimetres", 15: "decametres", 16: "hectometres",
        17: "gigametres", 18: "astronomical units", 19: "light years",
        20: "parsecs"
    };
    return map[code] !== undefined ? map[code] : "unitless";
}

// 1 drawing unit -> metres, for $INSUNITS codes
function unitScaleFor(code) {
    var map = {
        1: 0.0254, 2: 0.3048, 3: 1609.344, 4: 0.001, 5: 0.01, 6: 1,
        7: 1000, 8: 2.54e-8, 9: 2.54e-5, 10: 0.9144, 11: 1e-10,
        12: 1e-9, 13: 1e-6, 14: 0.1, 15: 10, 16: 100, 17: 1e9
    };
    return map[code] !== undefined ? map[code] : 1;
}
