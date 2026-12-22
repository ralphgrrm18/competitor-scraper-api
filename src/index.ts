import express from "express";
import cors from "cors";
import { geocodeLocation, cityLabel } from "./geocode";
import { scrapeGoogleMaps, ScrapeMode } from "./scraper";
import { scrapeGBPDetail } from "./gbp-scraper";
import { getBrandVisibility, resolveSerpLocation } from "./brand-visibility";
import { initDb, hasDatabase, getPool } from "./db";
import { runExclusive } from "./queue";
import {
  createReport, getReport, listReports, listClients, setBranded, deleteReport,
} from "./reports";

const app = express();
const PORT = process.env.PORT ?? 3001;

app.use(express.json());
app.use(cors({ origin: "*", methods: ["POST", "GET", "PATCH", "DELETE"] }));

// UptimeRobot pings this every 5 min. The SELECT 1 counts as database activity,
// which keeps the free Supabase project from auto-pausing after 7 idle days.
// Always answers 200 so a database problem doesn't make Render restart the API.
app.get("/health", async (_req, res) => {
  let db: string = "disabled";
  if (hasDatabase()) {
    try {
      await Promise.race([
        getPool().query("select 1"),
        new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 5000)),
      ]);
      db = "ok";
    } catch (err) {
      db = `error: ${err instanceof Error ? err.message : "unknown"}`;
    }
  }
  res.json({ ok: true, db, ts: new Date().toISOString() });
});

app.post("/api/scrape", async (req, res) => {
  const { keyword, location, lat, lng, mode } = req.body as {
    keyword?: string;
    location?: string;
    lat?: number | string;
    lng?: number | string;
    mode?: ScrapeMode;
  };

  if (!keyword?.trim()) {
    res.status(400).json({ error: "keyword is required" });
    return;
  }

  const hasManualCoords =
    lat !== undefined && lng !== undefined && lat !== "" && lng !== "";

  if (!hasManualCoords && !location?.trim()) {
    res.status(400).json({ error: "provide either location or lat/lng coordinates" });
    return;
  }

  try {
    let coords: Awaited<ReturnType<typeof geocodeLocation>>;

    if (hasManualCoords) {
      const parsedLat = parseFloat(String(lat));
      const parsedLng = parseFloat(String(lng));
      if (isNaN(parsedLat) || isNaN(parsedLng)) {
        res.status(400).json({ error: "lat and lng must be valid numbers" });
        return;
      }
      coords = { lat: parsedLat, lng: parsedLng, displayName: `${parsedLat}, ${parsedLng}` };
    } else {
      coords = await geocodeLocation(location!.trim());
    }

    const scrapeMode: ScrapeMode = mode === "search" ? "search" : "maps";
    const run = () =>
      scrapeGoogleMaps(keyword.trim(), coords.lat, coords.lng, {
        mode: scrapeMode,
        location: cityLabel(coords) ?? location?.trim(),
      });
    const results = scrapeMode === "maps" ? await runExclusive(run) : await run();
    res.json({ results, coords, mode: scrapeMode });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Scrape failed";
    console.error("[scrape]", message);
    res.status(500).json({ error: message });
  }
});

app.post("/api/scrape-gbp", async (req, res) => {
  const { url } = req.body as { url?: string };
  if (!url?.trim()) {
    res.status(400).json({ error: "url is required" });
    return;
  }
  try {
    const result = await scrapeGBPDetail(url.trim());
    res.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Scrape failed";
    console.error("[scrape-gbp]", message);
    res.status(500).json({ error: message });
  }
});

app.post("/api/brand-visibility", async (req, res) => {
  const { brandName, domain, location } = req.body as {
    brandName?: string;
    domain?: string;
    location?: string; // optional — search from this area so the local pack shows
  };

  if (!brandName?.trim()) {
    res.status(400).json({ error: "brandName is required" });
    return;
  }
  if (!domain?.trim()) {
    res.status(400).json({ error: "domain is required" });
    return;
  }

  try {
    let serpLocation: string | undefined;
    if (location?.trim()) {
      const c = await geocodeLocation(location.trim()).catch(() => null);
      serpLocation = c ? await resolveSerpLocation(c.city, c.state) : undefined;
    }
    const result = await getBrandVisibility(brandName.trim(), domain.trim(), serpLocation);
    res.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Brand visibility check failed";
    console.error("[brand-visibility]", message);
    res.status(500).json({ error: message });
  }
});

// ─── Saved client reports ────────────────────────────────────────────────────

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireDb(res: express.Response): boolean {
  if (hasDatabase()) return true;
  res.status(503).json({ error: "Saved reports are not configured (DATABASE_URL missing on the server)." });
  return false;
}

function fail(res: express.Response, tag: string, err: unknown) {
  const message = err instanceof Error ? err.message : "Request failed";
  console.error(`[${tag}]`, message);
  res.status(500).json({ error: message });
}

app.post("/api/reports", async (req, res) => {
  if (!requireDb(res)) return;
  const { clientName, domain, keyword, location, lat, lng, branded } = req.body as {
    clientName?: string; domain?: string; keyword?: string; location?: string;
    lat?: number | string; lng?: number | string; branded?: boolean;
  };
  if (!clientName?.trim()) { res.status(400).json({ error: "clientName is required" }); return; }
  if (!domain?.trim()) { res.status(400).json({ error: "domain is required" }); return; }
  if (!keyword?.trim()) { res.status(400).json({ error: "keyword is required" }); return; }
  if (/^(https?:\/\/|www\.)|\.(com|net|org|co|us|biz)(\/|$)/i.test(keyword.trim())) {
    res.status(400).json({ error: "The keyword looks like a website. Enter a search term instead, e.g. \"home care\"." }); return;
  }

  const hasCoords = lat !== undefined && lng !== undefined && lat !== "" && lng !== "";
  const parsedLat = hasCoords ? parseFloat(String(lat)) : undefined;
  const parsedLng = hasCoords ? parseFloat(String(lng)) : undefined;
  if (hasCoords && (isNaN(parsedLat!) || isNaN(parsedLng!))) {
    res.status(400).json({ error: "lat and lng must be valid numbers" }); return;
  }
  if (!hasCoords && !location?.trim()) {
    res.status(400).json({ error: "provide either location or lat/lng coordinates" }); return;
  }

  try {
    const id = await createReport({
      clientName, domain, keyword,
      location: hasCoords ? undefined : location,
      lat: parsedLat, lng: parsedLng,
      branded: branded !== false,
    });
    res.status(201).json({ id });
  } catch (err) { fail(res, "reports:create", err); }
});

app.get("/api/reports", async (req, res) => {
  if (!requireDb(res)) return;
  try {
    const domain = typeof req.query.domain === "string" ? req.query.domain : undefined;
    res.json({ reports: await listReports(domain) });
  } catch (err) { fail(res, "reports:list", err); }
});

app.get("/api/reports/:id", async (req, res) => {
  if (!requireDb(res)) return;
  if (!UUID_RE.test(req.params.id)) { res.status(404).json({ error: "Report not found" }); return; }
  try {
    const report = await getReport(req.params.id);
    if (!report) { res.status(404).json({ error: "Report not found" }); return; }
    res.json(report);
  } catch (err) { fail(res, "reports:get", err); }
});

app.patch("/api/reports/:id", async (req, res) => {
  if (!requireDb(res)) return;
  const { branded } = req.body as { branded?: unknown };
  if (!UUID_RE.test(req.params.id) || typeof branded !== "boolean") {
    res.status(400).json({ error: "branded (boolean) is required" }); return;
  }
  try {
    const ok = await setBranded(req.params.id, branded);
    if (!ok) { res.status(404).json({ error: "Report not found" }); return; }
    res.json({ ok: true });
  } catch (err) { fail(res, "reports:patch", err); }
});

app.delete("/api/reports/:id", async (req, res) => {
  if (!requireDb(res)) return;
  if (!UUID_RE.test(req.params.id)) { res.status(404).json({ error: "Report not found" }); return; }
  try {
    const ok = await deleteReport(req.params.id);
    if (!ok) { res.status(404).json({ error: "Report not found" }); return; }
    res.json({ ok: true });
  } catch (err) { fail(res, "reports:delete", err); }
});

app.get("/api/clients", async (_req, res) => {
  if (!requireDb(res)) return;
  try {
    res.json({ clients: await listClients() });
  } catch (err) { fail(res, "clients:list", err); }
});

app.listen(PORT, () => {
  console.log(`Scraper API listening on port ${PORT}`);
  initDb().catch((err) => console.error("[db] init failed:", err instanceof Error ? err.message : err));
});
