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

// ─── Public entry: try progressively looser lookups ──────────────────────────

export async function geocodeLocation(location: string): Promise<Coords> {
  const q = location.trim();
  const looksLikeStreet = /^\d+\s+\S/.test(q);

  if (looksLikeStreet) {
    const census = await geocodeCensus(q);
    if (census) return census;
  }

  const full = await geocodeNominatim({ q });
  if (full) return full;

  // Fall back to ZIP code, then "City, ST" taken from the end of the address
  const zip = q.match(/\b(\d{5})(?:-\d{4})?\s*$/)?.[1];
  if (zip) {
    const byZip = await geocodeNominatim({ postalcode: zip, countrycodes: "us" });
    if (byZip) return byZip;
  }
  const cityState = q.match(/([A-Za-z .'-]+),\s*([A-Z]{2})\b/);
  if (cityState) {
    const city = cityState[1].trim().split(/\s+/).filter((w) => !/^\d/.test(w)).slice(-3).join(" ");
    const byCity = await geocodeNominatim({ q: `${city}, ${cityState[2]}`, countrycodes: "us" });
    if (byCity) return byCity;
  }

  throw new Error(`Could not find location: "${location}". Try a city and state, e.g. "Cinnaminson, NJ".`);
}

/** "Cinnaminson, NJ" when known — a cleaner search location than a full street address. */
export function cityLabel(c: Coords): string | undefined {
  return c.city && c.state ? `${c.city}, ${c.state}` : undefined;
}
