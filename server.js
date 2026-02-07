import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";

dotenv.config();

const app = express();
app.use(express.json({ limit: "500kb" }));

const port = Number(process.env.PORT || 8787);
const mmUser = process.env.MM_USER;
const mmPass = process.env.MM_PASS;
let mmWmsBase = process.env.MM_WMS_BASE;

if (!mmUser || !mmPass) {
  console.error("Missing MM_USER or MM_PASS in .env");
  process.exit(1);
}
if (!mmWmsBase) {
  console.error("Missing MM_WMS_BASE in .env");
  process.exit(1);
}
mmWmsBase = mmWmsBase.replace(/\/+$/, "");

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const basicAuth = "Basic " + Buffer.from(`${mmUser}:${mmPass}`).toString("base64");

app.get("/", (req, res) => res.sendFile(path.join(__dirname, "index.html")));

/* -------------------------
   Helpers
------------------------- */

const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

function offsetLatLon(lat, lon, dLatDeg, dLonDeg) {
  return { lat: lat + dLatDeg, lon: lon + dLonDeg };
}

function approxDetours(start, end) {
  // Generate candidate midpoints around the straight line.
  // Degrees are approximate. Good enough for routing candidates.
  const mid = { lat: (start.lat + end.lat) / 2, lon: (start.lon + end.lon) / 2 };

  // Detour size scales with distance (roughly).
  const dLat = Math.abs(start.lat - end.lat);
  const dLon = Math.abs(start.lon - end.lon);
  const scale = clamp((dLat + dLon) / 2, 1, 8); // 1..8 degrees
  const step = 0.25 * scale;

  // 8 candidates around midpoint
  return [
    offsetLatLon(mid.lat, mid.lon, +step, 0),
    offsetLatLon(mid.lat, mid.lon, -step, 0),
    offsetLatLon(mid.lat, mid.lon, 0, +step),
    offsetLatLon(mid.lat, mid.lon, 0, -step),
    offsetLatLon(mid.lat, mid.lon, +step, +step),
    offsetLatLon(mid.lat, mid.lon, +step, -step),
    offsetLatLon(mid.lat, mid.lon, -step, +step),
    offsetLatLon(mid.lat, mid.lon, -step, -step),
  ];
}

async function osrmRoute(points) {
  // points: [{lat, lon}, ...] in order
  const coords = points.map(p => `${p.lon},${p.lat}`).join(";");
  const url = `https://router.project-osrm.org/route/v1/driving/${coords}?overview=full&geometries=geojson&alternatives=false&steps=false`;

  const r = await fetch(url, { headers: { Accept: "application/json" } });
  if (!r.ok) throw new Error(`OSRM HTTP ${r.status}`);
  const j = await r.json();
  const route = j?.routes?.[0];
  if (!route?.geometry?.coordinates?.length) throw new Error("OSRM: no route geometry");
  return {
    durationSec: Number(route.duration) || null,
    distanceM: Number(route.distance) || null,
    geojson: route.geometry, // LineString
  };
}

function sampleLineStringCoords(geojsonCoords, n = 24) {
  // geojsonCoords are [lon,lat] points along route
  if (!Array.isArray(geojsonCoords) || geojsonCoords.length < 2) return [];
  if (geojsonCoords.length <= n) {
    return geojsonCoords.map(([lon, lat]) => ({ lat, lon, frac: null }));
  }
  const step = (geojsonCoords.length - 1) / (n - 1);
  const out = [];
  for (let i = 0; i < n; i++) {
    const idx = Math.round(i * step);
    const [lon, lat] = geojsonCoords[idx];
    out.push({ lat, lon, frac: i / (n - 1) });
  }
  return out;
}

function addSecondsToIso(iso, seconds) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return new Date().toISOString();
  return new Date(t + seconds * 1000).toISOString();
}

async function meteoAtPoint(timeIso, lat, lon, model) {
  // Uses forecast fields we already know work in your setup.
  const params = "t_2m:C,precip_1h:mm";
  const url = `https://api.meteomatics.com/${encodeURIComponent(timeIso)}/${encodeURIComponent(params)}/${lat},${lon}/json`;

  const r = await fetch(url, {
    headers: { Authorization: basicAuth, Accept: "application/json" },
  });
  if (!r.ok) return null;

  const j = await r.json();

  const getVal = (paramName) => {
    try {
      const item = Array.isArray(j?.data) ? j.data.find(d => d.parameter === paramName) : null;
      const v = item?.coordinates?.[0]?.dates?.[0]?.value;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    } catch {
      return null;
    }
  };

  return {
    tC: getVal("t_2m:C"),
    pMm: getVal("precip_1h:mm"),
  };
}

async function scoreRoute(route, baseTimeIso, model) {
  const coords = route.geojson.coordinates; // [lon,lat]
  const samples = sampleLineStringCoords(coords, 24);

  // Estimate ETA at each sample using fraction of total duration.
  const dur = Number(route.durationSec) || 0;

  const results = await Promise.all(samples.map(async (s) => {
    const frac = (s.frac == null) ? 0 : s.frac;
    const etaIso = addSecondsToIso(baseTimeIso, dur * frac);
    const v = await meteoAtPoint(etaIso, s.lat, s.lon, model);
    return v;
  }));

  const valid = results.filter(Boolean);
  const temps = valid.map(v => v.tC).filter(Number.isFinite);
  const precs = valid.map(v => v.pMm).filter(Number.isFinite);

  const avgTempC = avg(temps);
  const avgPrecipMm = avg(precs);
  const maxPrecipMm = precs.length ? Math.max(...precs) : null;

  // Cost function: minimize worst rain first, then average rain, then distance.
  const worst = Number.isFinite(maxPrecipMm) ? maxPrecipMm : 9999;
  const mean = Number.isFinite(avgPrecipMm) ? avgPrecipMm : 9999;
  const dist = Number.isFinite(route.distanceM) ? route.distanceM : 9e15;

  const cost = (worst * 1000000) + (mean * 1000) + (dist * 0.001);

  return { avgTempC, avgPrecipMm, maxPrecipMm, cost };
}

/* -------------------------
   Existing route-stats
------------------------- */

app.post("/route-stats", async (req, res) => {
  try {
    const points = Array.isArray(req.body?.points) ? req.body.points : [];
    if (!points.length) return res.status(400).json({ error: "Missing points[]" });

    const time = (typeof req.body?.time === "string" && req.body.time.trim())
      ? req.body.time.trim()
      : new Date().toISOString();

    const model = (typeof req.body?.model === "string" && req.body.model.trim())
      ? req.body.model.trim()
      : "";

    const maxPoints = 25;
    const pts = points.slice(0, maxPoints);

    const results = await Promise.all(pts.map(async ({ lat, lon }) => {
      const latNum = Number(lat);
      const lonNum = Number(lon);
      if (!Number.isFinite(latNum) || !Number.isFinite(lonNum)) return null;
      return meteoAtPoint(time, latNum, lonNum, model);
    }));

    const valid = results.filter(Boolean);
    const temps = valid.map(v => v.tC).filter(Number.isFinite);
    const precs = valid.map(v => v.pMm).filter(Number.isFinite);

    res.json({
      model: model || undefined,
      avgTempC: avg(temps),
      avgPrecipMm: avg(precs),
      maxPrecipMm: precs.length ? Math.max(...precs) : null,
      n: valid.length,
    });
  } catch (err) {
    console.error("/route-stats error", err);
    res.status(500).json({ error: "route-stats failed" });
  }
});

/* -------------------------
   NEW: avoid-route
------------------------- */

app.post("/avoid-route", async (req, res) => {
  try {
    const start = req.body?.start;
    const dest = req.body?.dest;

    const startLat = Number(start?.lat);
    const startLon = Number(start?.lon);
    const destLat = Number(dest?.lat);
    const destLon = Number(dest?.lon);

    if (![startLat, startLon, destLat, destLon].every(Number.isFinite)) {
      return res.status(400).json({ error: "Missing/invalid start or dest lat/lon" });
    }

    const time = (typeof req.body?.time === "string" && req.body.time.trim())
      ? req.body.time.trim()
      : new Date(Date.now() + 60 * 60 * 1000).toISOString(); // +60 min default

    const model = (typeof req.body?.model === "string" && req.body.model.trim())
      ? req.body.model.trim()
      : "";

    const direct = await osrmRoute([{ lat: startLat, lon: startLon }, { lat: destLat, lon: destLon }]);

    const detours = approxDetours({ lat: startLat, lon: startLon }, { lat: destLat, lon: destLon });

    const candidates = [{ name: "direct", route: direct }];

    for (let i = 0; i < detours.length; i++) {
      const m = detours[i];
      try {
        const r = await osrmRoute([
          { lat: startLat, lon: startLon },
          { lat: m.lat, lon: m.lon },
          { lat: destLat, lon: destLon },
        ]);
        candidates.push({ name: `detour_${i}`, route: r, via: m });
      } catch {
        // ignore bad candidate
      }
    }

    const scored = [];
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      const s = await scoreRoute(c.route, time, model);
      scored.push({ idx: i, name: c.name, via: c.via, ...s, route: c.route });
    }

    // Pick best by cost
    scored.sort((a, b) => a.cost - b.cost);
    const best = scored[0];

    res.json({
      model: model || undefined,
      time,
      considered: scored.length,
      best: {
        name: best.name,
        via: best.via || null,
        avgTempC: best.avgTempC,
        avgPrecipMm: best.avgPrecipMm,
        maxPrecipMm: best.maxPrecipMm,
        durationSec: best.route.durationSec,
        distanceM: best.route.distanceM,
        geometry: best.route.geojson, // GeoJSON LineString
      },
      // Optional: send top 3 so UI can show alternatives
      top: scored.slice(0, 3).map(x => ({
        name: x.name,
        via: x.via || null,
        avgPrecipMm: x.avgPrecipMm,
        maxPrecipMm: x.maxPrecipMm,
        durationSec: x.route.durationSec,
        distanceM: x.route.distanceM,
      }))
    });
  } catch (err) {
    console.error("/avoid-route error", err);
    res.status(500).json({ error: "avoid-route failed" });
  }
});

/* -------------------------
   WMS proxy
------------------------- */

app.get("/wms", async (req, res) => {
  try {
    const qs = req.originalUrl.includes("?") ? req.originalUrl.split("?")[1] : "";
    const upstreamUrl = qs ? `${mmWmsBase}?${qs}` : mmWmsBase;

    const upstream = await fetch(upstreamUrl, {
      method: "GET",
      headers: { Authorization: basicAuth, Accept: "*/*" },
    });

    res.status(upstream.status);
    const contentType = upstream.headers.get("content-type");
    if (contentType) res.setHeader("content-type", contentType);
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.send(buf);
  } catch (err) {
    console.error("/wms proxy error", err);
    res.status(502).send("WMS proxy error");
  }
});

app.get(/^\/wms\/.*/, async (req, res) => {
  try {
    const qs = req.originalUrl.includes("?") ? req.originalUrl.split("?")[1] : "";
    const upstreamUrl = qs ? `${mmWmsBase}?${qs}` : mmWmsBase;

    const upstream = await fetch(upstreamUrl, {
      method: "GET",
      headers: { Authorization: basicAuth, Accept: "*/*" },
    });

    res.status(upstream.status);
    const contentType = upstream.headers.get("content-type");
    if (contentType) res.setHeader("content-type", contentType);
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.send(buf);
  } catch (err) {
    console.error("/wms proxy error", err);
    res.status(502).send("WMS proxy error");
  }
});

app.listen(port, () => {
  console.log(`Running: http://localhost:${port}`);
});
