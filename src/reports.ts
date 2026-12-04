import { getPool } from "./db";
import { geocodeLocation, cityLabel, Coords } from "./geocode";
import { scrapeGoogleMaps, ScrapedBusiness } from "./scraper";
import { getBrandVisibility, BrandVisibilityResult, resolveSerpLocation } from "./brand-visibility";
import { runExclusive } from "./queue";

// ─── Types ───────────────────────────────────────────────────────────────────

export interface CreateReportInput {
  clientName: string;
  domain: string;
  keyword: string;
  location?: string;
  lat?: number;
  lng?: number;
  branded: boolean;
}

interface ReportRow {
  id: string;
  client_name: string;
  domain: string;
  keyword: string;
  location: string;
  lat: number | null;
  lng: number | null;
  branded: boolean;
  status: "running" | "complete";
  maps: ScrapedBusiness[] | null;
  search: ScrapedBusiness[] | null;
  brand: BrandVisibilityResult | null;
  maps_error: string | null;
  search_error: string | null;
  brand_error: string | null;
  maps_rank: number | null;
  search_rank: number | null;
  created_at: Date;
  completed_at: Date | null;
}

export interface ReportSummary {
  id: string;
  clientName: string;
  domain: string;
  keyword: string;
  location: string;
  status: "running" | "complete";
  createdAt: string;
  mapsRank: number | null;
  mapsTotal: number | null;
  searchRank: number | null;
  searchTotal: number | null;
  organicPosition: number | null;
  rating: number | null;
  reviewCount: number | null;
  hasErrors: boolean;
}

// ─── Client matching ─────────────────────────────────────────────────────────

export function normalizeDomain(input: string): string {
  return input
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/^www\./i, "")
    .replace(/[/?#].*$/, "")
    .toLowerCase();
}

function normalizeName(s: string): string {
  return s.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]/g, "");
}

function hostOf(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url.startsWith("http") ? url : `https://${url}`).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return null;
  }
}

// Finds the client in a competitor list: website domain first, then business name.
export function findClient(
  list: ScrapedBusiness[] | null,
  domain: string,
  clientName: string
): ScrapedBusiness | null {
  if (!list) return null;
  const byDomain = list.find((c) => {
    const h = hostOf(c.website);
    return !!h && (h === domain || h.endsWith(`.${domain}`));
  });
  if (byDomain) return byDomain;

  const target = normalizeName(clientName);
  if (target.length < 4) return null;
  return (
    list.find((c) => {
      const n = normalizeName(c.name);
      return n === target || n.startsWith(target) || target.startsWith(n);
    }) ?? null
  );
}

// ─── Serialization ───────────────────────────────────────────────────────────

function summarize(r: ReportRow): ReportSummary {
  const mapsMatch = findClient(r.maps, r.domain, r.client_name);
  const searchMatch = findClient(r.search, r.domain, r.client_name);
  const local = r.brand?.localPresence ?? null;
  const ratingSource = mapsMatch ?? searchMatch;
  return {
    id: r.id,
    clientName: r.client_name,
    domain: r.domain,
    keyword: r.keyword,
    location: r.location,
    status: r.status,
    createdAt: r.created_at.toISOString(),
    mapsRank: r.maps_rank,
    mapsTotal: r.maps ? r.maps.length : null,
    searchRank: r.search_rank,
    searchTotal: r.search ? r.search.length : null,
    organicPosition: r.brand?.domainFirstPosition ?? null,
    rating: ratingSource?.rating ?? local?.rating ?? null,
    reviewCount: ratingSource?.reviewCount ?? local?.reviewCount ?? null,
    hasErrors: !!(r.maps_error || r.search_error || r.brand_error),
  };
}

function serialize(r: ReportRow) {
  return {
    id: r.id,
    clientName: r.client_name,
    domain: r.domain,
    keyword: r.keyword,
    location: r.location,
    lat: r.lat,
    lng: r.lng,
    branded: r.branded,
    status: r.status,
    createdAt: r.created_at.toISOString(),
    completedAt: r.completed_at?.toISOString() ?? null,
    maps: r.maps,
    search: r.search,
    brand: r.brand,
    errors: { maps: r.maps_error, search: r.search_error, brand: r.brand_error },
    mapsRank: r.maps_rank,
    searchRank: r.search_rank,
    summary: summarize(r),
  };
}

// ─── Create + background run ─────────────────────────────────────────────────

export async function createReport(input: CreateReportInput): Promise<string> {
  const db = getPool();
  const domain = normalizeDomain(input.domain);
  const hasCoords = input.lat !== undefined && input.lng !== undefined;
  const label = hasCoords
    ? `${input.lat!.toFixed(5)}, ${input.lng!.toFixed(5)}`
    : input.location!.trim();

  const { rows } = await db.query<{ id: string }>(
    `insert into reports (client_name, domain, keyword, location, lat, lng, branded)
     values ($1, $2, $3, $4, $5, $6, $7) returning id`,
    [input.clientName.trim(), domain, input.keyword.trim(), label,
     hasCoords ? input.lat : null, hasCoords ? input.lng : null, input.branded]
  );
  const id = rows[0].id;

  // Fire and forget — the client polls GET /api/reports/:id for progress.
  runReport(id, input, domain).catch((err) => console.error(`[report ${id}] fatal`, err));
  return id;
}

// First line only, capped — Playwright errors include multi-line ASCII banners.
function shortError(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : fallback;
  return raw.split("\n")[0].replace(/[^\x20-\x7E]/g, "").trim().slice(0, 300) || fallback;
}

async function saveError(id: string, name: "maps" | "search" | "brand", err: unknown) {
  const msg = shortError(err, `${name} failed`);
  console.error(`[report ${id}] ${name}:`, msg);
  try {
    await getPool().query(`update reports set ${name}_error = $2 where id = $1`, [id, msg]);
  } catch (dbErr) {
    console.error(`[report ${id}] could not save ${name} error`, dbErr);
  }
}

async function runReport(id: string, input: CreateReportInput, domain: string): Promise<void> {
  const db = getPool();
  const keyword = input.keyword.trim();
  const clientName = input.clientName.trim();

  const coordsPromise: Promise<Coords> =
    input.lat !== undefined && input.lng !== undefined
      ? Promise.resolve({ lat: input.lat, lng: input.lng, displayName: `${input.lat}, ${input.lng}` })
      : geocodeLocation(input.location!.trim());
  coordsPromise.catch(() => undefined); // handled per part below

  async function part(
    name: "maps" | "search",
    run: (c: Coords) => Promise<ScrapedBusiness[]>
  ) {
    try {
      const coords = await coordsPromise;
      const results = await run(coords);
      const rank = findClient(results, domain, clientName)?.rank ?? null;
      await db.query(
        `update reports set ${name} = $2, ${name}_rank = $3 where id = $1`,
        [id, JSON.stringify(results), rank]
      );
    } catch (err) {
      await saveError(id, name, err);
    }
  }

  async function brandPart() {
    try {
      // Search the brand name from the client's city, like a nearby customer would
      const coords = await coordsPromise.catch(() => null);
      const serpLocation = coords ? await resolveSerpLocation(coords.city, coords.state) : undefined;
      const result = await getBrandVisibility(clientName, domain, serpLocation);
      await db.query(`update reports set brand = $2 where id = $1`, [id, JSON.stringify(result)]);
    } catch (err) {
      await saveError(id, "brand", err);
    }
  }

  try {
    await Promise.all([
      // Query by "City, ST" — a full street address in the query confuses Google's local results
      part("search", (c) => scrapeGoogleMaps(keyword, c.lat, c.lng, { mode: "search", location: cityLabel(c) ?? input.location })),
      part("maps", (c) => runExclusive(() => scrapeGoogleMaps(keyword, c.lat, c.lng, { mode: "maps" }))),
      brandPart(),
    ]);
  } finally {
    // Always finish, so a report never stays "running" forever
    await db.query(`update reports set status = 'complete', completed_at = now() where id = $1`, [id]);
    console.log(`[report ${id}] complete`);
  }
}

// ─── Reads ───────────────────────────────────────────────────────────────────

export async function getReport(id: string) {
  const db = getPool();
  const { rows } = await db.query<ReportRow>(`select * from reports where id = $1`, [id]);
  if (!rows[0]) return null;
  const r = rows[0];

  // Most recent earlier completed run for the same client + keyword + location
  const prev = await db.query<ReportRow>(
    `select * from reports
     where domain = $1 and lower(keyword) = lower($2) and lower(location) = lower($3)
       and created_at < $4 and status = 'complete' and id <> $5
     order by created_at desc limit 1`,
    [r.domain, r.keyword, r.location, r.created_at, r.id]
  );

  return { ...serialize(r), previous: prev.rows[0] ? summarize(prev.rows[0]) : null };
}

export async function listReports(domain?: string): Promise<ReportSummary[]> {
  const db = getPool();
  const { rows } = domain
    ? await db.query<ReportRow>(
        `select * from reports where domain = $1 order by created_at desc limit 200`,
        [normalizeDomain(domain)]
      )
    : await db.query<ReportRow>(`select * from reports order by created_at desc limit 100`);
  return rows.map(summarize);
}

export async function listClients() {
  const db = getPool();
  const { rows } = await db.query<{
    domain: string; client_name: string; report_count: string; last_run: Date;
  }>(
    `select domain,
            (array_agg(client_name order by created_at desc))[1] as client_name,
            count(*) as report_count,
            max(created_at) as last_run
     from reports group by domain order by max(created_at) desc`
  );
  return rows.map((r) => ({
    domain: r.domain,
    clientName: r.client_name,
    reportCount: Number(r.report_count),
    lastRun: r.last_run.toISOString(),
  }));
}

export async function setBranded(id: string, branded: boolean): Promise<boolean> {
  const { rowCount } = await getPool().query(`update reports set branded = $2 where id = $1`, [id, branded]);
  return !!rowCount;
}

export async function deleteReport(id: string): Promise<boolean> {
  const { rowCount } = await getPool().query(`delete from reports where id = $1`, [id]);
  return !!rowCount;
}
