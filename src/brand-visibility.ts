// ─── Types ───────────────────────────────────────────────────────────────────

interface SerpOrganicResult {
  position?: number;
  title?: string;
  link?: string;
  snippet?: string;
  sitelinks?: {
    inline?: { title?: string; link?: string }[];
    expanded?: { title?: string; link?: string; snippet?: string }[];
  };
}

interface SerpKnowledgeGraph {
  title?: string;
  description?: string;
  rating?: number;
  reviews?: number;
  review_count?: number;
  address?: string;
  phone?: string;
  website?: string;
  type?: string;
}


interface SerpLocalResult {
  position?: number;
  title?: string;
  rating?: number;
  reviews?: number;
  address?: string;
  phone?: string;
  website?: string;
  links?: { website?: string };
  place_id?: string;
}

interface SerpNewsResult {
  title?: string;
  link?: string;
  source?: string | { name?: string };
  date?: string;
  snippet?: string;
}

interface SerpGoogleResponse {
  organic_results?: SerpOrganicResult[];
  knowledge_graph?: SerpKnowledgeGraph;
  sitelinks?: { inline?: unknown[]; expanded?: unknown[] };
  // SerpAPI returns either a plain array or { places: [...] } depending on layout
  local_results?: SerpLocalResult[] | { places?: SerpLocalResult[] };
  news_results?: SerpNewsResult[];
  top_stories?: SerpNewsResult[];
  search_information?: { total_results?: string };
  error?: string;
}

interface SerpNewsResponse {
  news_results?: SerpNewsResult[];
  error?: string;
}

// ─── Public types (consumed by frontend) ─────────────────────────────────────

export interface BrandedResult {
  position: number;
  title: string;
  url: string;
  snippet: string;
  isBrandDomain: boolean;
}

export interface NewsMention {
  title: string;
  url: string;
  source: string;
  date: string;
  snippet: string;
}

export interface SerpFeature {
  type: string;
  label: string;
  present: boolean;
  detail?: string;
}

export interface LocalPresence {
  name: string;
  rating: number | null;
  reviewCount: number | null;
  position: number | null;
  address: string | null;
  phone: string | null;
  website: string | null;
  /** Google's numeric place id (CID) — opens the profile at maps.google.com/?cid=… */
  placeId?: string | null;
}

export interface BrandVisibilityResult {
  brandName: string;
  domain: string;
  scrapedAt: string;
  totalResultsEstimate: string | null;
  domainFirstPosition: number | null;
  organicResults: BrandedResult[];
  serpFeatures: SerpFeature[];
  newsMentions: NewsMention[];
  localPresence: LocalPresence | null;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function isGoogleUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try { return new URL(url).hostname.includes("google.com"); } catch { return false; }
}

function safeReviewCount(val: unknown): number | null {
  if (typeof val === "number" && isFinite(val)) return Math.round(val);
  if (typeof val === "string") {
    const n = parseInt(val.replace(/,/g, ""), 10);
    return isNaN(n) ? null : n;
  }
  return null;
}

function normalizeDomain(domain: string): string {
  return domain
    .replace(/^https?:\/\//i, "")
    .replace(/^www\./i, "")
    .replace(/\/.*$/, "")
    .toLowerCase()
    .trim();
}

function extractSourceName(source: string | { name?: string } | undefined): string {
  if (!source) return "";
  if (typeof source === "string") return source;
  return source.name ?? "";
}

// ─── SerpAPI: organic search + SERP features ─────────────────────────────────

async function fetchOrganicAndFeatures(
  brandName: string,
  domain: string,
  apiKey: string,
  location?: string
): Promise<{
  organicResults: BrandedResult[];
  serpFeatures: SerpFeature[];
  totalResultsEstimate: string | null;
  localPresence: LocalPresence | null;
  newsFromMain: NewsMention[];
}> {
  const params = new URLSearchParams({
    engine: "google",
    q: brandName,
    hl: "en",
    gl: "us",
    num: "10",
    api_key: apiKey,
  });
  // Search from the client's area — Google only shows the local pack to nearby searchers
  if (location) params.set("location", location);

  const res = await fetch(`https://serpapi.com/search?${params}`);
  const data = (await res.json()) as SerpGoogleResponse;

  if (data.error) throw new Error(`SerpAPI: ${data.error}`);

  const normalizedDomain = normalizeDomain(domain);

  const organicResults: BrandedResult[] = (data.organic_results ?? []).slice(0, 10).map((r, i) => {
    const url = r.link ?? "";
    return {
      position: r.position ?? i + 1,
      title: r.title ?? "",
      url,
      snippet: r.snippet ?? "",
      isBrandDomain: url.toLowerCase().includes(normalizedDomain),
    };
  });

  // Sitelinks only count when they belong to the client's own result
  const brandResult = data.organic_results?.find((r) =>
    (r.link ?? "").toLowerCase().includes(normalizedDomain)
  );
  const hasSitelinks = !!(
    brandResult?.sitelinks?.inline?.length ||
    brandResult?.sitelinks?.expanded?.length ||
    (brandResult === data.organic_results?.[0] &&
      (data.sitelinks?.inline?.length || data.sitelinks?.expanded?.length))
  );
  const localList: SerpLocalResult[] = Array.isArray(data.local_results)
    ? data.local_results
    : data.local_results?.places ?? [];
  const hasLocalPack = localList.length > 0;
  const hasNews = !!(data.news_results?.length || data.top_stories?.length);

  // Find the client in the local pack: website domain first, then business name.
  // Never fall back to the first listing — that may be a competitor.
  const simplify = (t: string) => t.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]/g, "");
  const brandKey = simplify(brandName);
  const localMatch =
    localList.find((r) => (r.website ?? r.links?.website ?? "").toLowerCase().includes(normalizedDomain)) ??
    localList.find((r) => {
      const t = simplify(r.title ?? "");
      return !!t && (t.includes(brandKey) || brandKey.includes(t));
    });

  const kg = data.knowledge_graph;
  const localPresence: LocalPresence | null = localMatch
    ? {
        name: localMatch.title ?? brandName,
        rating: localMatch.rating ?? null,
        reviewCount: safeReviewCount(localMatch.reviews),
        position: localMatch.position ?? null,
        placeId: localMatch.place_id ?? null,
        address: localMatch.address ?? null,
        phone: localMatch.phone ?? null,
        website: (() => {
          const w = localMatch.website ?? localMatch.links?.website ?? null;
          return isGoogleUrl(w) ? null : w;
        })(),
      }
    : (kg?.rating || kg?.reviews || kg?.review_count)
    ? {
        name: kg.title ?? brandName,
        rating: kg.rating ?? null,
        reviewCount: safeReviewCount(kg.reviews ?? kg.review_count),
        position: null,
        address: kg.address ?? null,
        phone: kg.phone ?? null,
        website: isGoogleUrl(kg.website) ? null : (kg.website ?? null),
      }
    : null;

  const serpFeatures: SerpFeature[] = [
    {
      type: "knowledge_panel",
      label: "Knowledge Panel",
      present: !!data.knowledge_graph,
      detail: data.knowledge_graph?.description?.slice(0, 120),
    },
    {
      type: "sitelinks",
      label: "Sitelinks",
      present: hasSitelinks,
    },
    {
      // A search for the exact business name usually shows the business's own
      // profile panel instead of a 3-pack, so "local pack present" alone read as
      // "missing" for strong brands — and a pack of only competitors read as ✓.
      // Count it when the client's own profile appears in either place.
      type: "local_pack",
      label: "Google Business Profile",
      present: !!localPresence,
      detail: localMatch
        ? `#${localMatch.position ?? "?"} in the local pack`
        : localPresence
        ? "Shown as a profile panel"
        : hasLocalPack
        ? `Local pack shows ${localList.length} other businesses`
        : undefined,
    },
    {
      type: "news",
      label: "Top Stories (news box)",
      present: hasNews,
    },
  ];

  const newsSource = data.top_stories ?? data.news_results ?? [];
  const newsFromMain: NewsMention[] = newsSource.slice(0, 3).map((r) => ({
    title: r.title ?? "",
    url: r.link ?? "",
    source: extractSourceName(r.source),
    date: r.date ?? "",
    snippet: r.snippet ?? "",
  }));

  return {
    organicResults,
    serpFeatures,
    totalResultsEstimate: data.search_information?.total_results ?? null,
    localPresence,
    newsFromMain,
  };
}

// ─── SerpAPI: Google News ─────────────────────────────────────────────────────

async function fetchNewsMentions(brandName: string, apiKey: string): Promise<NewsMention[]> {
  const params = new URLSearchParams({
    engine: "google_news",
    q: brandName,
    hl: "en",
    gl: "us",
    api_key: apiKey,
  });

  const res = await fetch(`https://serpapi.com/search?${params}`);
  const data = (await res.json()) as SerpNewsResponse;

  if (data.error) {
    console.warn("[brand-visibility] news search error:", data.error);
    return [];
  }

  return (data.news_results ?? []).slice(0, 10).map((r) => ({
    title: r.title ?? "",
    url: r.link ?? "",
    source: extractSourceName(r.source),
    date: r.date ?? "",
    snippet: r.snippet ?? "",
  }));
}

// ─── Main export ──────────────────────────────────────────────────────────────

export async function getBrandVisibility(
  brandName: string,
  domain: string,
  location?: string
): Promise<BrandVisibilityResult> {
  const apiKey = process.env.SERPAPI_API_KEY;
  if (!apiKey) throw new Error("SERPAPI_API_KEY is not set");

  const [mainResults, newsResults] = await Promise.all([
    fetchOrganicAndFeatures(brandName, domain, apiKey, location),
    fetchNewsMentions(brandName, apiKey),
  ]);

  // Merge news: Google News results first, then any from main SERP, deduplicated by URL
  const seenUrls = new Set<string>();
  const allNews: NewsMention[] = [];
  for (const item of [...newsResults, ...mainResults.newsFromMain]) {
    if (item.url && !seenUrls.has(item.url)) {
      seenUrls.add(item.url);
      allNews.push(item);
    }
  }

  return {
    brandName,
    domain,
    scrapedAt: new Date().toISOString(),
    totalResultsEstimate: mainResults.totalResultsEstimate,
    domainFirstPosition:
      mainResults.organicResults.find((r) => r.isBrandDomain)?.position ?? null,
    organicResults: mainResults.organicResults,
    serpFeatures: mainResults.serpFeatures,
    newsMentions: allNews.slice(0, 10),
    localPresence: mainResults.localPresence,
  };
}

// ─── SerpAPI location lookup ──────────────────────────────────────────────────
// Turns "Cinnaminson", "NJ" into SerpAPI's canonical "Cinnaminson,New Jersey,United States".
// The Locations API is free and doesn't count against the monthly search quota.

const US_STATES: Record<string, string> = {
  AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado",
  CT: "Connecticut", DE: "Delaware", DC: "District of Columbia", FL: "Florida", GA: "Georgia",
  HI: "Hawaii", ID: "Idaho", IL: "Illinois", IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky",
  LA: "Louisiana", ME: "Maine", MD: "Maryland", MA: "Massachusetts", MI: "Michigan", MN: "Minnesota",
  MS: "Mississippi", MO: "Missouri", MT: "Montana", NE: "Nebraska", NV: "Nevada", NH: "New Hampshire",
  NJ: "New Jersey", NM: "New Mexico", NY: "New York", NC: "North Carolina", ND: "North Dakota",
  OH: "Ohio", OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania", RI: "Rhode Island",
  SC: "South Carolina", SD: "South Dakota", TN: "Tennessee", TX: "Texas", UT: "Utah", VT: "Vermont",
  VA: "Virginia", WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming",
};

export async function resolveSerpLocation(city?: string, state?: string): Promise<string | undefined> {
  if (!city) return undefined;
  const exact = await lookupSerpLocation(city, state);
  if (exact) return exact;
  // OpenStreetMap often says "Cinnaminson Township" / "City of X" — SerpAPI uses the bare name
  const bare = city
    .replace(/\b(city|town|village)\s+of\b/gi, "")
    .replace(/\b(charter\s+)?(township|twp|borough|village|town|city)\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  return bare && bare !== city ? lookupSerpLocation(bare, state) : undefined;
}

async function lookupSerpLocation(city: string, state?: string): Promise<string | undefined> {
  const stateName = state ? (US_STATES[state.toUpperCase()] ?? state) : undefined;
  try {
    const res = await fetch(
      `https://serpapi.com/locations.json?q=${encodeURIComponent(city)}&limit=10`,
      { signal: AbortSignal.timeout(8000) }
    );
    if (!res.ok) return undefined;
    const list = (await res.json()) as { canonical_name?: string; target_type?: string; country_code?: string }[];
    const match =
      list.find((l) => l.target_type === "City" && (!stateName || l.canonical_name?.includes(`,${stateName},`))) ??
      list.find((l) => !stateName || l.canonical_name?.includes(`,${stateName},`));
    return match?.canonical_name;
  } catch {
    return undefined;
  }
}
