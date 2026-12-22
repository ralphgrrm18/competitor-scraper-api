export interface Coords {
  lat: number;
  lng: number;
  displayName: string;
  /** City and state when known, e.g. "Cinnaminson, NJ" — used for search queries. */
  city?: string;
  state?: string;
}

// Nominatim asks for an identifying User-Agent. Set GEOCODER_CONTACT on the
// server (e.g. an email or site URL) to include contact details.
const UA = process.env.GEOCODER_CONTACT
  ? `CompetitorAnalysisTool/1.0 (${process.env.GEOCODER_CONTACT})`
  : "CompetitorAnalysisTool/1.0";

// ─── US Census geocoder — free, no key, best for exact US street addresses ───

async function geocodeCensus(address: string): Promise<Coords | null> {
  const url =
    "https://geocoding.geo.census.gov/geocoder/locations/onelineaddress" +
    `?address=${encodeURIComponent(address)}&benchmark=Public_AR_Current&format=json`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      result?: {
        addressMatches?: {
          matchedAddress: string;
          coordinates: { x: number; y: number };
          addressComponents?: { city?: string; state?: string };
        }[];
      };
    };
    const m = data.result?.addressMatches?.[0];
    if (!m) return null;
    const titleCase = (s?: string) => s?.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
    return {
      lat: m.coordinates.y,
      lng: m.coordinates.x,
      displayName: m.matchedAddress,
      city: titleCase(m.addressComponents?.city),
      state: m.addressComponents?.state,
    };
  } catch {
    return null;
  }
}

// ─── OpenStreetMap Nominatim — worldwide, good for cities/landmarks ──────────

async function geocodeNominatim(params: Record<string, string>): Promise<Coords | null> {
  const qs = new URLSearchParams({ ...params, format: "json", limit: "1", addressdetails: "1" });
  const res = await fetch(`https://nominatim.openstreetmap.org/search?${qs}`, {
    headers: { "User-Agent": UA, "Accept-Language": "en" },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`Geocoding service error (${res.status}) — please try again.`);

  let data: Array<{
    lat: string; lon: string; display_name: string;
    address?: { city?: string; town?: string; village?: string; township?: string; hamlet?: string; state?: string; "ISO3166-2-lvl4"?: string };
  }>;
  try {
    data = JSON.parse(await res.text());
  } catch {
    throw new Error("Geocoding service temporarily unavailable — please try again in a moment.");
  }
  const d = data[0];
  if (!d) return null;
  const a = d.address ?? {};
  const iso = a["ISO3166-2-lvl4"]; // e.g. "US-NJ"
  return {
    lat: parseFloat(d.lat),
    lng: parseFloat(d.lon),
    displayName: d.display_name,
    city: a.city ?? a.town ?? a.village ?? a.township ?? a.hamlet,
    state: iso?.startsWith("US-") ? iso.slice(3) : a.state,
  };
}

// ─── Photon (komoot) — OSM-based, no key; fallback when Nominatim blocks us ──
// Nominatim often rate-limits/blocks shared cloud IPs (e.g. Render), returning
// non-standard statuses like 629. Photon is served from different infrastructure.

const US_STATES: Record<string, string> = {
  Alabama: "AL", Alaska: "AK", Arizona: "AZ", Arkansas: "AR", California: "CA", Colorado: "CO",
  Connecticut: "CT", Delaware: "DE", "District of Columbia": "DC", Florida: "FL", Georgia: "GA",
  Hawaii: "HI", Idaho: "ID", Illinois: "IL", Indiana: "IN", Iowa: "IA", Kansas: "KS", Kentucky: "KY",
  Louisiana: "LA", Maine: "ME", Maryland: "MD", Massachusetts: "MA", Michigan: "MI", Minnesota: "MN",
  Mississippi: "MS", Missouri: "MO", Montana: "MT", Nebraska: "NE", Nevada: "NV", "New Hampshire": "NH",
  "New Jersey": "NJ", "New Mexico": "NM", "New York": "NY", "North Carolina": "NC", "North Dakota": "ND",
  Ohio: "OH", Oklahoma: "OK", Oregon: "OR", Pennsylvania: "PA", "Rhode Island": "RI",
  "South Carolina": "SC", "South Dakota": "SD", Tennessee: "TN", Texas: "TX", Utah: "UT", Vermont: "VT",
  Virginia: "VA", Washington: "WA", "West Virginia": "WV", Wisconsin: "WI", Wyoming: "WY",
};

async function geocodePhoton(q: string): Promise<Coords | null> {
  const qs = new URLSearchParams({ q, limit: "1", lang: "en" });
  const res = await fetch(`https://photon.komoot.io/api/?${qs}`, {
    headers: { "User-Agent": UA },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`Geocoding service error (${res.status}) — please try again.`);
  const data = (await res.json()) as {
    features?: {
      geometry: { coordinates: [number, number] };
      properties: { name?: string; city?: string; state?: string; country?: string; countrycode?: string; type?: string };
    }[];
  };
  const f = data.features?.[0];
  if (!f) return null;
  const p = f.properties;
  const city = p.type === "city" ? p.name : p.city ?? p.name;
  const state = p.countrycode === "US" && p.state ? US_STATES[p.state] ?? p.state : p.state;
  return {
    lat: f.geometry.coordinates[1],
    lng: f.geometry.coordinates[0],
    displayName: [p.name, p.city !== p.name ? p.city : undefined, p.state, p.country].filter(Boolean).join(", "),
    city,
    state,
  };
}

/** Nominatim first; if it errors (blocked / rate-limited), try Photon with the same text. */
async function lookup(q: string, nominatimExtra: Record<string, string> = {}): Promise<Coords | null> {
  let firstErr: unknown;
  try {
    const params = nominatimExtra.postalcode ? nominatimExtra : { q, ...nominatimExtra };
    return await geocodeNominatim(params);
  } catch (err) {
    firstErr = err;
    console.warn("[geocode] Nominatim failed, falling back to Photon:", err instanceof Error ? err.message : err);
  }
  try {
    // Photon has no country filter; a bare ZIP like "08057" can match abroad.
    return await geocodePhoton(/^\d{5}(-\d{4})?$/.test(q) ? `${q}, USA` : q);
  } catch (err) {
    console.warn("[geocode] Photon failed:", err instanceof Error ? err.message : err);
    throw firstErr;
  }
}

// ─── Public entry: try progressively looser lookups ──────────────────────────

export async function geocodeLocation(location: string): Promise<Coords> {
  const q = location.trim();
  const looksLikeStreet = /^\d+\s+\S/.test(q);

  if (looksLikeStreet) {
    const census = await geocodeCensus(q);
    if (census) return census;
  }

  const full = await lookup(q);
  if (full) return full;

  // Fall back to ZIP code, then "City, ST" taken from the end of the address
  const zip = q.match(/\b(\d{5})(?:-\d{4})?\s*$/)?.[1];
  if (zip) {
    const byZip = await lookup(`${zip}, USA`, { postalcode: zip, countrycodes: "us" });
    if (byZip) return byZip;
  }
  const cityState = q.match(/([A-Za-z .'-]+),\s*([A-Z]{2})\b/);
  if (cityState) {
    const city = cityState[1].trim().split(/\s+/).filter((w) => !/^\d/.test(w)).slice(-3).join(" ");
    const byCity = await lookup(`${city}, ${cityState[2]}`, { countrycodes: "us" });
    if (byCity) return byCity;
  }

  throw new Error(`Could not find location: "${location}". Try a city and state, e.g. "Cinnaminson, NJ".`);
}

/** "Cinnaminson, NJ" when known — a cleaner search location than a full street address. */
export function cityLabel(c: Coords): string | undefined {
  return c.city && c.state ? `${c.city}, ${c.state}` : undefined;
}
