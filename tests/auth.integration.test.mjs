import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { createServer } from "node:net"
import { randomBytes, randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { after, before, test } from "node:test"
import path from "node:path"

// Use a disposable database: the suite creates accounts, links, and click records.
const databaseUrl = process.env.SNIP_TEST_DATABASE_URL
assert.ok(databaseUrl, "Set SNIP_TEST_DATABASE_URL to a disposable PostgreSQL database before running this suite.")
const probe = createServer()
probe.listen(0, "127.0.0.1")
await once(probe, "listening")
const port = probe.address().port
await new Promise((resolve) => probe.close(resolve))
const origin = `http://127.0.0.1:${port}`
const secret = randomBytes(32).toString("hex")
let server
let serverStopped

async function startApp(overrides = {}, retried = false) {
  server = spawn(process.execPath, [path.resolve("node_modules/next/dist/bin/next"), "dev", "--webpack", "--hostname", "127.0.0.1", "--port", String(port)], {
    env: { ...process.env, POSTGRES_URL: databaseUrl, POSTGRES_PRISMA_URL: "", DATABASE_URL: databaseUrl, SNIP_SESSION_SECRET: secret, SUPABASE_JWT_SECRET: "", NEXT_TELEMETRY_DISABLED: "1", ...overrides },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let output = ""
  server.stdout.on("data", (chunk) => { output += chunk })
  server.stderr.on("data", (chunk) => { output += chunk })
  serverStopped = once(server, "exit")
  for (let attempt = 0; attempt < 180; attempt++) {
    if (server.exitCode !== null) {
      // Next.js permits the exact same command to be retried after its upgrade notice.
      if (!retried && output.includes("This command stopped to show the upgrade recommendation")) {
        console.warn("Next.js reported a security upgrade recommendation; retrying the same launch once.")
        return startApp(overrides, true)
      }
      throw new Error(`Test app exited before becoming ready: ${output}`)
    }
    try {
      const response = await fetch(`${origin}/login`, { signal: AbortSignal.timeout(20_000) })
      if (response.ok) return
    } catch {}
    await delay(500)
  }
  throw new Error("Test app did not become ready.")
}

async function stopApp() {
  if (!server || server.exitCode !== null) return
  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/pid", String(server.pid), "/T", "/F"], { stdio: "ignore" })
    await once(killer, "exit")
  } else server.kill("SIGTERM")
  await serverStopped
}

async function request(route, { cookie, json, method = "GET" } = {}) {
  const response = await fetch(`${origin}${route}`, {
    method, redirect: "manual",
    headers: { ...(cookie ? { Cookie: cookie } : {}), ...(json ? { "Content-Type": "application/json" } : {}) },
    ...(json ? { body: JSON.stringify(json) } : {}),
  })
  const data = await response.json().catch(() => null)
  return { response, data, cookie: response.headers.get("set-cookie")?.split(";")[0] }
}

before(() => startApp(), { timeout: 180_000 })
after(() => stopApp())

// Sequential by design: later tests verify persisted state created earlier.
const email = `integration-${randomUUID()}@example.com`
const password = "integration-password-123"
let session
let link
let protectedLink
let oneTimeLink

test("visitors cannot bypass login or access private links", async () => {
  const { response } = await request("/api/urls")
  assert.equal(response.status, 401)
  const dashboard = await request("/dashboard")
  assert.equal(dashboard.response.status, 307)
  assert.equal(dashboard.response.headers.get("location"), "/login")
})

test("registration validates input and returns a private session cookie", async () => {
  assert.equal((await request("/api/auth/register", { method: "POST", json: { email: "invalid", password } })).response.status, 400)
  const result = await request("/api/auth/register", { method: "POST", json: { email: ` ${email.toUpperCase()} `, password } })
  assert.equal(result.response.status, 201)
  assert.equal(result.data.email, email)
  assert.ok(result.cookie?.startsWith("snip_session="))
  assert.match(result.response.headers.get("set-cookie"), /HttpOnly/i)
  assert.match(result.response.headers.get("set-cookie"), /SameSite=lax/i)
  assert.equal(result.data.passwordHash, undefined)
  session = result.cookie
  assert.equal((await request("/api/urls", { cookie: session })).response.status, 200)
  assert.equal((await request("/api/auth/register", { method: "POST", json: { email, password } })).response.status, 409)
})

test("wrong credentials and forged sessions are rejected", async () => {
  assert.equal((await request("/api/auth/login", { method: "POST", json: { email, password: "wrong-password" } })).response.status, 401)
  assert.equal((await request("/api/urls", { cookie: "snip_session=forged.9999999999.invalid" })).response.status, 401)
  assert.equal((await request("/api/urls", { cookie: `${session}.extra` })).response.status, 401)
  const expired = await request("/api/urls", { cookie: session.replace(/\.\d+\./, ".1.") })
  assert.equal(expired.response.status, 401)
})

test("login works and logout removes access", async () => {
  const login = await request("/api/auth/login", { method: "POST", json: { email, password } })
  assert.equal(login.response.status, 200)
  session = login.cookie
  const logout = await request("/api/auth/logout", { method: "POST", cookie: session })
  assert.equal(logout.response.status, 200)
  assert.match(logout.response.headers.get("set-cookie"), /(?:Max-Age=0|Expires=Thu, 01 Jan 1970)/i)
  assert.equal((await request("/api/urls")).response.status, 401)
})

test("links, passwords, and click limits are stored for the account", async () => {
  const result = await request("/api/urls", { cookie: session, method: "POST", json: { longUrl: "https://example.com/auth-regression", alias: `test-${randomUUID().slice(0, 12)}` } })
  assert.equal(result.response.status, 201)
  link = result.data
  const guarded = await request("/api/urls", { cookie: session, method: "POST", json: { longUrl: "https://example.com/protected", password: "link-password" } })
  assert.equal(guarded.response.status, 201)
  protectedLink = guarded.data
  const single = await request("/api/urls", { cookie: session, method: "POST", json: { longUrl: "https://example.com/once", oneTime: true } })
  assert.equal(single.response.status, 201)
  oneTimeLink = single.data
  assert.ok((await request("/api/urls", { cookie: session })).data.items.some((item) => item.id === link.id))
})

test("accounts, sessions, and links survive a server restart", { timeout: 180_000 }, async () => {
  await stopApp()
  await startApp()
  const saved = await request("/api/urls", { cookie: session })
  assert.equal(saved.response.status, 200)
  assert.ok(saved.data.items.some((item) => item.id === link.id))
  const login = await request("/api/auth/login", { method: "POST", json: { email, password } })
  assert.equal(login.response.status, 200)
  assert.equal((await request(`/api/urls?alias=${link.code.toUpperCase()}`)).data.available, false)
  const duplicate = await request("/api/urls", { cookie: session, method: "POST", json: { longUrl: "https://example.com", alias: link.code.toUpperCase() } })
  assert.equal(duplicate.response.status, 409)
  const redirect = await request(`/${link.code}`)
  assert.equal(redirect.response.status, 302)
  assert.equal(redirect.response.headers.get("location"), link.longUrl)
  const guarded = await request(`/api/urls/${protectedLink.code}/verify`, { method: "POST", json: { password: "link-password" } })
  assert.equal(guarded.response.status, 200)
  assert.equal(guarded.data.url, protectedLink.longUrl)
  const clicks = await Promise.all(Array.from({ length: 4 }, () => request(`/${oneTimeLink.code}`)))
  assert.equal(clicks.filter((item) => item.response.headers.get("location") === oneTimeLink.longUrl).length, 1)
})

test("updates, analytics, ownership, and deletions persist", { timeout: 180_000 }, async () => {
  const other = await request("/api/auth/register", { method: "POST", json: { email: `other-${randomUUID()}@example.com`, password } })
  assert.equal(other.response.status, 201)
  assert.equal((await request(`/api/urls/${link.id}`, { cookie: other.cookie, method: "PATCH", json: { isActive: false } })).response.status, 404)
  assert.equal((await request(`/api/urls/${link.id}`, { cookie: session, method: "PATCH", json: { longUrl: "https://example.com/updated", isActive: false } })).response.status, 200)
  await stopApp()
  await startApp()
  const saved = (await request("/api/urls", { cookie: session })).data.items.find((item) => item.id === link.id)
  assert.equal(saved.longUrl, "https://example.com/updated")
  assert.equal(saved.isActive, false)
  const analytics = await request(`/api/urls/${link.id}/analytics`, { cookie: session })
  assert.equal(analytics.response.status, 200)
  assert.equal(analytics.data.totalClicks, 1)
  assert.equal(analytics.data.link.clicks, 1)
  assert.equal((await request("/api/urls/bulk", { cookie: session, method: "POST", json: { ids: [link.id], action: "enable" } })).data.affected, 1)
  assert.equal((await request(`/api/urls/${link.id}`, { cookie: session, method: "DELETE" })).response.status, 204)
  await stopApp()
  await startApp()
  assert.ok(!(await request("/api/urls", { cookie: session })).data.items.some((item) => item.id === link.id))
  const missing = await request(`/${link.code}`)
  assert.match(missing.response.headers.get("location"), /unavailable\?reason=not_found/)
})

test("demo login initializes sample links and analytics once", { timeout: 180_000 }, async () => {
  await stopApp()
  await startApp()
  const login = await request("/api/auth/login", { method: "POST", json: { email: "demo@snip.dev", password: "demo1234" } })
  assert.equal(login.response.status, 200)
  const links = await request("/api/urls", { cookie: login.cookie })
  const launch = links.data.items.find((item) => item.code === "launch")
  assert.ok(launch)
  const analytics = await request(`/api/urls/${launch.id}/analytics`, { cookie: login.cookie })
  assert.equal(analytics.response.status, 200)
  assert.ok(analytics.data.totalClicks > 0)
  await stopApp()
  await startApp()
  assert.equal((await request("/api/urls", { cookie: login.cookie })).response.status, 200)
  const repeated = await request("/api/auth/login", { method: "POST", json: { email: "demo@snip.dev", password: "demo1234" } })
  assert.equal(repeated.response.status, 200)
  assert.equal((await request(`/api/urls/${launch.id}/analytics`, { cookie: repeated.cookie })).data.totalClicks, analytics.data.totalClicks)
})

test("missing database configuration returns an actionable error", { timeout: 180_000 }, async () => {
  await stopApp()
  await startApp({ POSTGRES_URL: "", POSTGRES_PRISMA_URL: "", DATABASE_URL: "" })
  const result = await request("/api/auth/login", { method: "POST", json: { email, password } })
  assert.equal(result.response.status, 503)
  assert.match(result.data.error, /database.*(?:configured|DATABASE_URL)/i)
})

test("missing session secret returns an actionable error, not a temporary session", { timeout: 180_000 }, async () => {
  await stopApp()
  await startApp({ SNIP_SESSION_SECRET: "", SUPABASE_JWT_SECRET: "" })
  const result = await request("/api/auth/login", { method: "POST", json: { email, password } })
  assert.equal(result.response.status, 503)
  assert.match(result.data.error, /SNIP_SESSION_SECRET/)
})
