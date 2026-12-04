// Node test harness for the pure-JS parts of the plugin.
// Run: node test/parser.test.js
const fs = require("fs");
const path = require("path");

function load(rel) {
  const src = fs
    .readFileSync(path.join(__dirname, "..", rel), "utf8")
    .replace(/^\s*\.pragma\s+library\s*/, "");
  const names = [];
  const re = /^function\s+([A-Za-z0-9_]+)\s*\(/gm;
  let m;
  while ((m = re.exec(src)) !== null) names.push(m[1]);
  const factory = new Function(src + "\nreturn {" + names.map((n) => n + ": " + n).join(",") + "};");
  return factory();
}

const Dxf = load("js/dxf.js");
const Geo = load("js/geo.js");

let pass = 0;
let fail = 0;

function ok(cond, label, extra) {
  if (cond) {
    pass++;
    console.log("  ok   " + label);
  } else {
    fail++;
    console.log("  FAIL " + label + (extra !== undefined ? "  -> " + JSON.stringify(extra) : ""));
  }
}

function near(a, b, eps) {
  return Math.abs(a - b) <= (eps === undefined ? 1e-6 : eps);
}

const text = fs.readFileSync(path.join(__dirname, "fixtures", "sample.dxf"), "utf8");
const parsed = Dxf.parse(text);

console.log("\n[parse]");
ok(parsed.ok, "parse succeeds", parsed.error);
ok(parsed.insUnits === 6, "reads $INSUNITS = 6 (metres)", parsed.insUnits);
ok(parsed.entityCount >= 12, "counts entities", parsed.entityCount);
ok(parsed.groups.length > 0, "produces groups", parsed.groups.length);

function group(layer, kind) {
  return parsed.groups.filter((g) => g.layer === layer && g.kind === kind)[0];
}

const lotLine = group("LOT 1", "line");
ok(!!lotLine, "LOT 1 line group exists");
ok(lotLine && lotLine.features.length === 2, "LOT 1 has LINE + bulge polyline", lotLine && lotLine.features.length);

const lotPoly = group("LOT 1", "polygon");
ok(!!lotPoly, "closed LWPOLYLINE became a polygon");
ok(lotPoly && lotPoly.features[0].pts.length === 5, "closed ring is 5 points", lotPoly && lotPoly.features[0].pts.length);

const bulge = lotLine && lotLine.features.filter((f) => f.ent === "LWPOLYLINE")[0];
ok(!!bulge, "bulge polyline present");
ok(bulge && bulge.pts.length > 3, "bulge is tessellated into an arc", bulge && bulge.pts.length);
if (bulge) {
  const mid = bulge.pts[Math.floor(bulge.pts.length / 2)];
  // DXF: positive bulge = counter-clockwise from start to end; for a left->right
  // chord that puts the arc below the chord (matches ezdxf bulge_to_arc).
  ok(mid[1] < -0.5, "positive bulge arcs below the chord", mid);
  const last = bulge.pts[bulge.pts.length - 1];
  ok(near(last[0], 10, 1e-6) && near(last[1], 0, 1e-6), "bulge arc ends exactly on the next vertex", last);
  // ezdxf reference: center = p1 + polar(angle, signedRadius)
  const b = 0.5;
  const c = 10;
  const R = (c * (1 + b * b)) / (4 * b);
  const ang = 0 + Math.PI / 2 - 2 * Math.atan(b);
  const cx = 0 + R * Math.cos(ang);
  const cy = 0 + R * Math.sin(ang);
  const far = bulge.pts.reduce((best, p) => {
    const d = Math.hypot(p[0] - cx, p[1] - cy);
    return d > best.d ? { d, p } : best;
  }, { d: 0, p: null });
  ok(near(far.d, R, 1e-6), "arc points lie on the ezdxf reference circle", far.d);
}

const pts = group("PTS", "point");
ok(pts && pts.features.length === 1, "POINT + TEXT/MTEXT land in point groups", pts && pts.features.length);

const circles = group("PTS", "polygon");
ok(!!circles, "CIRCLE became a polygon");
ok(circles && circles.features[0].pts.length > 20, "circle tessellated", circles && circles.features[0].pts.length);

const arc = group("PTS", "line");
ok(arc && arc.features[0].pts.length > 3, "ARC became a tessellated line", arc && arc.features[0].pts.length);
if (arc) {
  const first = arc.features[0].pts[0];
  const last = arc.features[0].pts[arc.features[0].pts.length - 1];
  ok(near(first[0], 5) && near(first[1], 0), "arc starts at (5,0)", first);
  ok(near(last[0], 0, 1e-6) && near(last[1], 5, 1e-6), "arc ends at (0,5)", last);
}

const labels = group("LABELS", "point");
ok(labels && labels.features.length === 2, "TEXT + MTEXT are points", labels && labels.features.length);
if (labels) {
  const t = labels.features.map((f) => f.text).join("|");
  ok(t.indexOf("LOT 1") >= 0, "TEXT string kept", t);
  ok(t.indexOf("SEE TITLE") >= 0, "MTEXT formatting stripped", t);
}

const ins = group("SYMBOL", "line");
ok(!!ins, "INSERT expanded from BLOCKS (inner layer wins)");
if (ins) {
  const a = ins.features[0].pts[0];
  const b = ins.features[0].pts[ins.features[0].pts.length - 1];
  ok(near(a[0], 20) && near(a[1], 20), "insertion point applied", a);
  ok(near(b[0], 18) && near(b[1], 20), "block scale + rotation applied", b);
}

const lot2 = group("LOT 2", "polygon");
ok(lot2 && lot2.features[0].pts.length === 4, "POLYLINE/VERTEX closed ring", lot2 && lot2.features[0].pts.length);

const fill = group("FILL", "polygon");
ok(fill && fill.features.length === 1, "SOLID imported, HATCH skipped", fill && fill.features.length);
if (fill) {
  const r = fill.features[0].pts;
  ok(near(r[1][0], 1) && near(r[1][1], 0), "SOLID vertex order 1,2,4,3", r);
}

console.log("\n[geo]");
const t0 = Geo.identity();
ok(near(Geo.apply([3, 4], t0)[0], 3), "identity transform");

const norm = Geo.normalize([1000, 2000], true, 0.001);
ok(near(norm[0], 2) && near(norm[1], 1), "axis swap + mm->m", norm);

const t1 = Geo.anchorTransform([0, 0], [500000, 1500000], 0, 1);
ok(near(Geo.apply([10, 20], t1)[0], 500010), "anchor translation x", Geo.apply([10, 20], t1));
ok(near(Geo.apply([10, 20], t1)[1], 1500020), "anchor translation y", Geo.apply([10, 20], t1));

const t2 = Geo.similarity([0, 0], [0, 0], [100, 0], [0, 200]);
ok(near(t2.s, 2), "similarity scale", t2.s);
ok(near(t2.rotationDeg, 90, 1e-9), "similarity rotation 90deg", t2.rotationDeg);
const rotated = Geo.apply([100, 0], t2);
ok(near(rotated[0], 0, 1e-6) && near(rotated[1], 200, 1e-6), "similarity maps second point", rotated);

const t3 = Geo.anchorTransform([0, 0], [1000, 2000], 30, 2);
const back = Geo.apply(Geo.apply([123, 456], t3), Geo.inverse(t3));
ok(near(back[0], 123, 1e-6) && near(back[1], 456, 1e-6), "inverse round-trip", back);

const json = Geo.toGeoJson(lotPoly, t1, 4, "sample");
ok(json.length > 0, "GeoJSON produced");
const obj = JSON.parse(json);
ok(obj.type === "FeatureCollection", "FeatureCollection");
ok(obj.features[0].geometry.type === "Polygon", "polygon geometry");
ok(obj.features[0].properties.dxf_layer === "LOT 1", "layer property carried");
ok(obj.features[0].geometry.coordinates[0].length === 5, "ring closed");

const pointJson = JSON.parse(Geo.toGeoJson(labels, t1, 4, "sample"));
ok(pointJson.features[0].geometry.type === "Point", "point geometry");
ok(pointJson.features[0].properties.dxf_text === "LOT 1", "text property carried");

console.log("\n[scale]");
(function () {
  const n = 20000;
  const parts = ["0\nSECTION\n2\nENTITIES\n"];
  for (let i = 0; i < n; i++) {
    parts.push(
      "0\nLINE\n8\nL" + (i % 4) + "\n10\n" + i + "\n20\n0\n11\n" + (i + 1) + "\n21\n1\n"
    );
  }
  parts.push("0\nENDSEC\n0\nEOF\n");
  const big = parts.join("");

  const before = process.memoryUsage().heapUsed;
  const t0 = Date.now();
  const r = Dxf.parse(big);
  const ms = Date.now() - t0;
  const mb = (process.memoryUsage().heapUsed - before) / 1048576;

  ok(r.ok, "large drawing parses", r.error);
  ok(r.entityCount === n, "entity count on large drawing", r.entityCount);
  ok(r.groups.length === 4, "large drawing grouped by CAD layer", r.groups.length);
  ok(r.groups[0].features.length === n / 4, "features distributed per layer", r.groups[0].features.length);
  ok(ms < 5000, "large drawing parses in under 5 s", ms + " ms");
  ok(mb < (big.length / 1048576) * 20, "retained memory stays proportional", mb.toFixed(1) + " MB");
  console.log(
    "       (" + (big.length / 1048576).toFixed(2) + " MB input, " + ms + " ms, +" + mb.toFixed(1) + " MB heap)"
  );
})();

console.log("\n[edge cases]");
ok(!Dxf.parse("").ok, "empty file rejected");
ok(!Dxf.parse("hello world").ok, "non-DXF rejected");
ok(Dxf.parse("  0\nSECTION\n2\nENTITIES\n0\nENDSEC\n0\nEOF\n").ok === false, "empty ENTITIES rejected");

console.log("\n" + pass + " passed, " + fail + " failed\n");
process.exit(fail === 0 ? 0 : 1);
