.pragma library

// ---------------------------------------------------------------------------
// Coordinate plumbing for the DXF overlay: unit/axis normalisation, 4-parameter
// similarity transform (translation + rotation + scale), and GeoJSON output.
//
// Pipeline for every DXF vertex p = [x, y]:
//   1. axis swap      (optional)  p -> [y, x]
//   2. unit scale     p -> p * unitScale        (drawing units -> metres)
//   3. similarity     p -> s * R(theta) * p + t (metres -> project CRS)
// ---------------------------------------------------------------------------

function identity() {
    return { s: 1, cos: 1, sin: 0, tx: 0, ty: 0, rotationDeg: 0, scale: 1 };
}

function normalize(p, axisSwap, unitScale) {
    var x = axisSwap ? p[1] : p[0];
    var y = axisSwap ? p[0] : p[1];
    return [x * unitScale, y * unitScale];
}

function apply(p, t) {
    return [
        t.s * (t.cos * p[0] - t.sin * p[1]) + t.tx,
        t.s * (t.sin * p[0] + t.cos * p[1]) + t.ty
    ];
}

// One anchor: translation + rotation + scale about that anchor.
// a = anchor in drawing metres, m = same point in map (project) CRS metres.
function anchorTransform(a, m, rotationDeg, scale) {
    var th = (rotationDeg || 0) * Math.PI / 180;
    var s = scale === undefined || scale === null || scale === 0 ? 1 : scale;
    var cos = Math.cos(th);
    var sin = Math.sin(th);
    return {
        s: s,
        cos: cos,
        sin: sin,
        tx: m[0] - s * (cos * a[0] - sin * a[1]),
        ty: m[1] - s * (sin * a[0] + cos * a[1]),
        rotationDeg: rotationDeg || 0,
        scale: s
    };
}

// Two known points: exact similarity (Helmert 4-parameter) solution.
function similarity(a1, m1, a2, m2) {
    var vx = a2[0] - a1[0];
    var vy = a2[1] - a1[1];
    var Vx = m2[0] - m1[0];
    var Vy = m2[1] - m1[1];

    var lv = Math.sqrt(vx * vx + vy * vy);
    var lV = Math.sqrt(Vx * Vx + Vy * Vy);
    if (lv < 1e-9 || lV < 1e-9) return null;

    var s = lV / lv;
    var th = Math.atan2(Vy, Vx) - Math.atan2(vy, vx);
    var cos = Math.cos(th);
    var sin = Math.sin(th);

    return {
        s: s,
        cos: cos,
        sin: sin,
        tx: m1[0] - s * (cos * a1[0] - sin * a1[1]),
        ty: m1[1] - s * (sin * a1[0] + cos * a1[1]),
        rotationDeg: th * 180 / Math.PI,
        scale: s
    };
}

// Inverse of a similarity, for turning map clicks back into drawing space.
function inverse(t) {
    var cos = t.cos;
    var sin = -t.sin;
    return {
        s: 1 / t.s,
        cos: cos,
        sin: sin,
        tx: -(cos * t.tx + t.sin * t.ty) / t.s,
        ty: -(-t.sin * t.tx + cos * t.ty) / t.s,
        rotationDeg: -t.rotationDeg,
        scale: 1 / t.s
    };
}

// --- GeoJSON ---------------------------------------------------------------

function rnd(v, precision) {
    var f = Math.pow(10, precision);
    return Math.round(v * f) / f;
}

function dedupe(pts) {
    var out = [];
    for (var i = 0; i < pts.length; i++) {
        var p = pts[i];
        if (out.length === 0) {
            out.push(p);
            continue;
        }
        var q = out[out.length - 1];
        if (Math.abs(p[0] - q[0]) > 1e-9 || Math.abs(p[1] - q[1]) > 1e-9) out.push(p);
    }
    return out;
}

function toGeoJson(group, t, precision, sourceName) {
    var features = [];
    var p = precision === undefined || precision === null ? 4 : precision;

    for (var i = 0; i < group.features.length; i++) {
        var f = group.features[i];
        var pts = f.pts;
        if (!pts || pts.length === 0) continue;

        var ring = [];
        for (var k = 0; k < pts.length; k++) {
            var q = apply(pts[k], t);
            ring.push([rnd(q[0], p), rnd(q[1], p)]);
        }

        var geom = null;
        if (group.kind === "point") {
            geom = { type: "Point", coordinates: ring[0] };
        } else if (group.kind === "line") {
            var line = dedupe(ring);
            if (line.length < 2) continue;
            geom = { type: "LineString", coordinates: line };
        } else {
            var poly = dedupe(ring);
            if (poly.length < 4) continue;
            var a = poly[0];
            var b = poly[poly.length - 1];
            if (a[0] !== b[0] || a[1] !== b[1]) poly.push([a[0], a[1]]);
            geom = { type: "Polygon", coordinates: [poly] };
        }

        features.push({
            type: "Feature",
            geometry: geom,
            properties: {
                dxf_layer: group.layer,
                dxf_entity: f.ent || "",
                dxf_text: f.text || "",
                dxf_source: sourceName || ""
            }
        });
    }

    if (features.length === 0) return "";

    return JSON.stringify({ type: "FeatureCollection", features: features });
}

// Bounding box of a whole parse result after transform: [xmin, ymin, xmax, ymax]
function extent(parsed, t) {
    var xmin = Infinity, ymin = Infinity, xmax = -Infinity, ymax = -Infinity;
    for (var g = 0; g < parsed.groups.length; g++) {
        var feats = parsed.groups[g].features;
        for (var f = 0; f < feats.length; f++) {
            var pts = feats[f].pts;
            for (var i = 0; i < pts.length; i++) {
                var q = apply(pts[i], t);
                if (q[0] < xmin) xmin = q[0];
                if (q[0] > xmax) xmax = q[0];
                if (q[1] < ymin) ymin = q[1];
                if (q[1] > ymax) ymax = q[1];
            }
        }
    }
    if (!isFinite(xmin)) return null;
    return [xmin, ymin, xmax, ymax];
}

function formatDistance(v) {
    if (v === null || v === undefined || isNaN(v)) return "-";
    var a = Math.abs(v);
    if (a >= 1000) return (v / 1000).toFixed(3) + " km";
    if (a >= 1) return v.toFixed(2) + " m";
    return (v * 100).toFixed(1) + " cm";
}
