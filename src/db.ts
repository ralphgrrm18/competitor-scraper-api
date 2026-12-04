import { Pool } from "pg";

// Supabase Postgres. Use the pooler connection string (Session or Transaction mode)
// from Supabase → Project Settings → Database → Connection string.
let pool: Pool | null = null;

export function getPool(): Pool {
  if (!pool) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error("DATABASE_URL is not set. Add your Supabase connection string to Render → Environment.");
    }
    const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(connectionString);
    pool = new Pool({
      connectionString,
      ssl: isLocal ? false : { rejectUnauthorized: false },
      max: 3,
    });
  }
  return pool;
}

export function hasDatabase(): boolean {
  return !!process.env.DATABASE_URL;
}

// Creates tables on startup — idempotent, no separate migration step needed.
export async function initDb(): Promise<void> {
  if (!hasDatabase()) {
    console.warn("[db] DATABASE_URL not set — saved reports are disabled");
    return;
  }
  const db = getPool();
  await db.query(`
    create table if not exists reports (
      id            uuid primary key default gen_random_uuid(),
      client_name   text not null,
      domain        text not null,
      keyword       text not null,
      location      text,
      lat           double precision,
      lng           double precision,
      branded       boolean not null default true,
      status        text not null default 'running',
      maps          jsonb,
      search        jsonb,
      brand         jsonb,
      maps_error    text,
      search_error  text,
      brand_error   text,
      maps_rank     int,
      search_rank   int,
      created_at    timestamptz not null default now(),
      completed_at  timestamptz
    );
    create index if not exists reports_domain_idx on reports (domain, created_at desc);
    alter table reports add column if not exists client_gbp jsonb;
  `);

  // Any report still "running" when the server restarted will never finish.
  const { rowCount } = await db.query(`
    update reports set
      status = 'complete',
      completed_at = now(),
      maps_error   = case when maps   is null and maps_error   is null then 'Server restarted before this finished' else maps_error end,
      search_error = case when search is null and search_error is null then 'Server restarted before this finished' else search_error end,
      brand_error  = case when brand  is null and brand_error  is null then 'Server restarted before this finished' else brand_error end
    where status = 'running'
  `);
  if (rowCount) console.warn(`[db] marked ${rowCount} interrupted report(s) as complete`);
  console.log("[db] ready");
}
