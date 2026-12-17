import "server-only"
import { nanoid } from "nanoid"
import { hashIp, hashPassword } from "@/lib/crypto"
import { ServiceError } from "@/lib/service-error"
import type { ClickRecord, UrlRecord, User } from "@/lib/types"
import postgres from "postgres"

let sql: ReturnType<typeof postgres> | undefined
let schemaPromise: Promise<void> | null = null

function connection() {
  const url = process.env.POSTGRES_URL || process.env.POSTGRES_PRISMA_URL || process.env.DATABASE_URL
  if (!url) throw new ServiceError("Database is not configured. Set DATABASE_URL in .env.local and restart the app.")
  return sql ??= postgres(url, { prepare: false, max: 1, connect_timeout: 10, idle_timeout: 20, onnotice: () => {} })
}

export function ensurePersistentSchema() {
  const client = connection()
  if (!schemaPromise) {
    schemaPromise = (async () => {
      await client`CREATE TABLE IF NOT EXISTS snip_users (
        id text PRIMARY KEY, email text UNIQUE NOT NULL, password_hash text NOT NULL, created_at bigint NOT NULL
      )`
      await client`CREATE TABLE IF NOT EXISTS snip_links (
        id text PRIMARY KEY, code text UNIQUE NOT NULL, long_url text NOT NULL, user_id text,
        custom_alias boolean NOT NULL DEFAULT false, expires_at bigint, password_hash text,
        click_limit integer, clicks integer NOT NULL DEFAULT 0, is_active boolean NOT NULL DEFAULT true,
        created_at bigint NOT NULL
      )`
      await client`CREATE UNIQUE INDEX IF NOT EXISTS snip_links_code_unique_idx ON snip_links (lower(code))`
      await client`CREATE INDEX IF NOT EXISTS snip_links_user_created_idx ON snip_links (user_id, created_at)`
      await client`CREATE TABLE IF NOT EXISTS snip_clicks (
        id text PRIMARY KEY, url_id text NOT NULL REFERENCES snip_links(id) ON DELETE CASCADE,
        timestamp bigint NOT NULL, referrer text NOT NULL, user_agent text NOT NULL,
        device text NOT NULL, browser text NOT NULL, os text NOT NULL, country text, city text,
        latitude double precision, longitude double precision, ip_hash text NOT NULL
      )`
      await client`CREATE INDEX IF NOT EXISTS snip_clicks_url_timestamp_idx ON snip_clicks (url_id, timestamp)`
    })().catch((error) => { schemaPromise = null; throw error })
  }
  return schemaPromise
}

export async function queryDatabase<T>(query: (client: ReturnType<typeof postgres>) => Promise<T>): Promise<T> {
  try {
    await ensurePersistentSchema()
    return await query(connection())
  } catch (error) {
    if (error instanceof ServiceError) throw error
    if (error instanceof postgres.PostgresError && error.code === "23505") throw error
    // Never include connection strings or raw database errors in the response/logs.
    throw new ServiceError("Cannot connect to the database or initialize its tables. Check DATABASE_URL, database availability, and schema permissions.")
  }
}

export async function findUser(value: string, by: "id" | "email"): Promise<User | null> {
  return queryDatabase(async (client) => {
    const rows = by === "id"
      ? await client`SELECT * FROM snip_users WHERE id = ${value} LIMIT 1`
      : await client`SELECT * FROM snip_users WHERE email = ${value} LIMIT 1`
    const row = rows[0]
    return row ? { id: row.id, email: row.email, passwordHash: row.password_hash, createdAt: Number(row.created_at) } : null
  })
}

export async function insertUser(user: User): Promise<boolean> {
  return queryDatabase(async (client) => {
    const rows = await client`INSERT INTO snip_users (id, email, password_hash, created_at)
      VALUES (${user.id}, ${user.email}, ${user.passwordHash}, ${user.createdAt})
      ON CONFLICT (email) DO NOTHING RETURNING id`
    return rows.length > 0
  })
}

export async function ensureDemoUser() {
  if (await findUser(DEMO_EMAIL, "email")) return
  const store = demoStore()
  const user = store.users.get(store.emailIndex.get(DEMO_EMAIL)!)!
  await queryDatabase(async (client) => {
    await client.begin(async (tx) => {
      const inserted = await tx`INSERT INTO snip_users (id, email, password_hash, created_at)
        VALUES (${user.id}, ${user.email}, ${user.passwordHash}, ${user.createdAt})
        ON CONFLICT (email) DO NOTHING RETURNING id`
      if (!inserted.length) return
      for (const url of store.urls.values()) {
        const links = await tx`INSERT INTO snip_links ${tx(urlToRow(url))} ON CONFLICT DO NOTHING RETURNING id`
        if (!links.length) continue
        const clicks = store.clicksByUrl.get(url.id) ?? []
        if (clicks.length) await tx`INSERT INTO snip_clicks ${tx(clicks.map(clickToRow))}`
      }
    })
  })
}

export async function persistUrl(url: UrlRecord): Promise<boolean> {
  return queryDatabase(async (client) => {
    const rows = await client`INSERT INTO snip_links ${client(urlToRow(url))}
      ON CONFLICT DO NOTHING RETURNING id`
    return rows.length > 0
  })
}

export async function updateUrl(url: UrlRecord, userId: string) {
  return queryDatabase(async (client) => {
    const rows = await client`UPDATE snip_links SET long_url = ${url.longUrl},
      password_hash = ${url.passwordHash}, expires_at = ${url.expiresAt}, click_limit = ${url.clickLimit},
      is_active = ${url.isActive} WHERE id = ${url.id} AND user_id = ${userId} RETURNING *`
    return rows[0] ? rowToUrl(rows[0]) : null
  })
}

export async function loadUrl(code: string): Promise<UrlRecord | null> {
  return queryDatabase(async (client) => {
    const rows = await client`SELECT * FROM snip_links WHERE lower(code) = lower(${code}) LIMIT 1`
    return rows[0] ? rowToUrl(rows[0]) : null
  })
}

export async function loadUrlById(id: string): Promise<UrlRecord | null> {
  return queryDatabase(async (client) => {
    const rows = await client`SELECT * FROM snip_links WHERE id = ${id} LIMIT 1`
    return rows[0] ? rowToUrl(rows[0]) : null
  })
}

export async function loadUserUrls(userId: string): Promise<UrlRecord[]> {
  return queryDatabase(async (client) => {
    const rows = await client`SELECT * FROM snip_links WHERE user_id = ${userId} ORDER BY created_at DESC`
    return rows.map(rowToUrl)
  })
}

export async function deleteUrls(userId: string, ids: string[]): Promise<number> {
  return queryDatabase(async (client) => {
    const rows = await client`DELETE FROM snip_links WHERE user_id = ${userId} AND id IN ${client(ids)} RETURNING id`
    return rows.length
  })
}

export async function setUrlsActive(userId: string, ids: string[], active: boolean): Promise<number> {
  return queryDatabase(async (client) => {
    const rows = await client`UPDATE snip_links SET is_active = ${active}
      WHERE user_id = ${userId} AND id IN ${client(ids)} RETURNING id`
    return rows.length
  })
}

export async function reserveUrlClick(id: string): Promise<boolean> {
  return queryDatabase(async (client) => {
    const rows = await client`UPDATE snip_links SET clicks = clicks + 1 WHERE id = ${id}
      AND is_active = true AND (expires_at IS NULL OR expires_at > ${Date.now()})
      AND (click_limit IS NULL OR clicks < click_limit) RETURNING id`
    return rows.length > 0
  })
}

export async function persistClick(click: ClickRecord) {
  await queryDatabase(async (client) => {
    // A deleted link must not be recreated by delayed analytics work.
    await client`INSERT INTO snip_clicks ${client(clickToRow(click))} ON CONFLICT (id) DO NOTHING`
  })
}

export async function loadClicks(id: string): Promise<ClickRecord[]> {
  return queryDatabase(async (client) => {
    const rows = await client`SELECT * FROM snip_clicks WHERE url_id = ${id} ORDER BY timestamp`
    return rows.map((row) => ({ id: row.id, urlId: row.url_id, timestamp: Number(row.timestamp),
      referrer: row.referrer, userAgent: row.user_agent, device: row.device, browser: row.browser,
      os: row.os, country: row.country, city: row.city, latitude: row.latitude, longitude: row.longitude, ipHash: row.ip_hash }))
  })
}

function urlToRow(url: UrlRecord) { return { id: url.id, code: url.code, long_url: url.longUrl, user_id: url.userId, custom_alias: url.customAlias, expires_at: url.expiresAt, password_hash: url.passwordHash, click_limit: url.clickLimit, clicks: url.clicks, is_active: url.isActive, created_at: url.createdAt } }
function rowToUrl(row: postgres.Row): UrlRecord { return { id: row.id, code: row.code, longUrl: row.long_url, userId: row.user_id, customAlias: row.custom_alias, expiresAt: row.expires_at == null ? null : Number(row.expires_at), passwordHash: row.password_hash, clickLimit: row.click_limit == null ? null : Number(row.click_limit), clicks: Number(row.clicks), isActive: row.is_active, createdAt: Number(row.created_at) } }
function clickToRow(click: ClickRecord) { return { id: click.id, url_id: click.urlId, timestamp: click.timestamp, referrer: click.referrer, user_agent: click.userAgent, device: click.device, browser: click.browser, os: click.os, country: click.country, city: click.city, latitude: click.latitude, longitude: click.longitude, ip_hash: click.ipHash } }

/**
 * Sample data used only when initializing the public demo account.
 * Real accounts, links, and analytics are always read from PostgreSQL.
 */
type Store = {
  users: Map<string, User>
  emailIndex: Map<string, string>
  urls: Map<string, UrlRecord>
  codeIndex: Map<string, string>
  clicksByUrl: Map<string, ClickRecord[]>
}

const STORE_VERSION = 2
const globalForStore = globalThis as unknown as { __snipStore?: Store; __snipStoreVersion?: number }

function demoStore(): Store {
  if (!globalForStore.__snipStore || globalForStore.__snipStoreVersion !== STORE_VERSION) {
    globalForStore.__snipStoreVersion = STORE_VERSION
    const store: Store = {
      users: new Map(),
      emailIndex: new Map(),
      urls: new Map(),
      codeIndex: new Map(),
      clicksByUrl: new Map(),
    }
    globalForStore.__snipStore = store
    seed(store)
  }
  return globalForStore.__snipStore
}

export function insertUrl(store: Store, url: UrlRecord) {
  store.urls.set(url.id, url)
  store.codeIndex.set(url.code.toLowerCase(), url.id)
  store.clicksByUrl.set(url.id, [])
}

export function removeUrl(store: Store, url: UrlRecord) {
  store.urls.delete(url.id)
  store.codeIndex.delete(url.code.toLowerCase())
  store.clicksByUrl.delete(url.id)
}

export const DEMO_EMAIL = "demo@snip.dev"
export const DEMO_PASSWORD = "demo1234"

const REFERRERS = ["Direct", "twitter.com", "news.ycombinator.com", "linkedin.com", "google.com", "reddit.com", "github.com"]
const REFERRER_WEIGHTS = [30, 18, 12, 10, 14, 9, 7]
const DEVICES = ["desktop", "mobile", "tablet"]
const DEVICE_WEIGHTS = [52, 41, 7]
const BROWSERS = ["Chrome", "Safari", "Firefox", "Edge", "Samsung Internet"]
const BROWSER_WEIGHTS = [55, 26, 9, 7, 3]
const OSES = ["Windows", "macOS", "iOS", "Android", "Linux"]
const OS_WEIGHTS = [28, 24, 22, 20, 6]
const LOCATIONS: [string, string, number, number][] = [
  ["US", "San Francisco", 37.77, -122.42], ["US", "New York", 40.71, -74.0], ["US", "Austin", 30.27, -97.74],
  ["GB", "London", 51.51, -0.13], ["DE", "Berlin", 52.52, 13.4], ["IN", "Bengaluru", 12.97, 77.59],
  ["BR", "São Paulo", -23.55, -46.63], ["CA", "Toronto", 43.65, -79.38], ["FR", "Paris", 48.86, 2.35],
  ["JP", "Tokyo", 35.68, 139.69], ["AU", "Sydney", -33.87, 151.21], ["NL", "Amsterdam", 52.37, 4.9],
  ["NG", "Lagos", 6.52, 3.38], ["MX", "Mexico City", 19.43, -99.13], ["SG", "Singapore", 1.35, 103.82],
]
const LOCATION_WEIGHTS = [14, 10, 6, 10, 8, 9, 6, 6, 5, 5, 4, 4, 3, 3, 3]

function mulberry32(seedValue: number) {
  let a = seedValue
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function seed(store: Store) {
  const now = Date.now()
  const day = 86_400_000
  const user: User = {
    id: "snip-demo-user",
    email: DEMO_EMAIL,
    passwordHash: hashPassword(DEMO_PASSWORD),
    createdAt: now - 45 * day,
  }
  store.users.set(user.id, user)
  store.emailIndex.set(user.email, user.id)

  const rand = mulberry32(42)
  const pick = <T,>(items: T[], weights: number[]) => {
    const total = weights.reduce((a, b) => a + b, 0)
    let r = rand() * total
    for (let i = 0; i < items.length; i++) {
      r -= weights[i]
      if (r <= 0) return items[i]
    }
    return items[items.length - 1]
  }

  const demoLinks: { code: string; longUrl: string; custom: boolean; clicks: number; extra?: Partial<UrlRecord> }[] = [
    { code: "launch", longUrl: "https://vercel.com/blog/introducing-fluid-compute", custom: true, clicks: 640 },
    { code: "k7Qp2xA", longUrl: "https://nextjs.org/docs/app/building-your-application/caching", custom: false, clicks: 212 },
    { code: "deck", longUrl: "https://example.com/investor-deck-2026.pdf", custom: true, clicks: 38, extra: { passwordHash: hashPassword("secret") } },
    { code: "Zr4mWn9", longUrl: "https://github.com/vercel/next.js/discussions", custom: false, clicks: 0, extra: { isActive: false } },
  ]

  for (const [index, entry] of demoLinks.entries()) {
    const url: UrlRecord = {
      id: `snip-demo-${entry.code}`,
      code: entry.code,
      longUrl: entry.longUrl,
      userId: user.id,
      customAlias: entry.custom,
      expiresAt: null,
      passwordHash: null,
      clickLimit: null,
      clicks: 0,
      isActive: true,
      createdAt: now - (40 - index * 6) * day,
      ...entry.extra,
    }
    insertUrl(store, url)
    const clicks = store.clicksByUrl.get(url.id)!
    for (let i = 0; i < entry.clicks; i++) {
      const ageDays = Math.pow(rand(), 1.6) * 30
      const [country, city, latitude, longitude] = pick(LOCATIONS, LOCATION_WEIGHTS)
      const device = pick(DEVICES, DEVICE_WEIGHTS)
      clicks.push({
        id: nanoid(),
        urlId: url.id,
        timestamp: Math.floor(now - ageDays * day),
        referrer: pick(REFERRERS, REFERRER_WEIGHTS),
        userAgent: "seed",
        device,
        browser: pick(BROWSERS, BROWSER_WEIGHTS),
        os: device === "desktop" ? pick(["Windows", "macOS", "Linux"], [50, 40, 10]) : pick(OSES.slice(2, 4), OS_WEIGHTS.slice(2, 4)),
        country,
        city,
        latitude,
        longitude,
        ipHash: hashIp(`seed-${Math.floor(rand() * entry.clicks * 0.7)}`),
      })
    }
    clicks.sort((a, b) => a.timestamp - b.timestamp)
    url.clicks = clicks.length
  }
}
