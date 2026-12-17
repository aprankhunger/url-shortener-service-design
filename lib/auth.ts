import "server-only"
import { cookies } from "next/headers"
import { nanoid } from "nanoid"
import { findUser, insertUser, ensureDemoUser, DEMO_EMAIL } from "@/lib/db"
import { hashPassword, serverSecret, sign, verifyPassword, verifySignature } from "@/lib/crypto"

const SESSION_COOKIE = "snip_session"
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7

export type SessionUser = { id: string; email: string }

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export function validateCredentials(email: unknown, password: unknown): { email: string; password: string } | string {
  if (typeof email !== "string" || !EMAIL_PATTERN.test(email.trim()) || email.length > 254) return "Enter a valid email address."
  if (typeof password !== "string" || password.length < 8 || password.length > 128) return "Password must be 8–128 characters."
  return { email: email.trim().toLowerCase(), password }
}

export async function registerUser(email: string, password: string): Promise<SessionUser | string> {
  serverSecret()
  // Reserve the public demo identity so it cannot be claimed with another password.
  if (email === DEMO_EMAIL) {
    await ensureDemoUser()
    return "An account with that email already exists."
  }
  const user = { id: nanoid(), email, passwordHash: hashPassword(password), createdAt: Date.now() }
  if (!await insertUser(user)) return "An account with that email already exists."
  return { id: user.id, email: user.email }
}

export async function authenticate(email: string, password: string): Promise<SessionUser | null> {
  serverSecret()
  if (email === DEMO_EMAIL) await ensureDemoUser()
  const user = await findUser(email, "email")
  if (!user || !verifyPassword(password, user.passwordHash)) return null
  return { id: user.id, email: user.email }
}

export async function createSession(userId: string) {
  const expires = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS
  const payload = `${userId}.${expires}`
  const jar = await cookies()
  jar.set(SESSION_COOKIE, `${payload}.${sign(payload)}`, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_TTL_SECONDS,
  })
}

export async function destroySession() {
  const jar = await cookies()
  jar.delete(SESSION_COOKIE)
}

export async function getCurrentUser(): Promise<SessionUser | null> {
  const jar = await cookies()
  const raw = jar.get(SESSION_COOKIE)?.value
  if (!raw) return null
  const parts = raw.split(".")
  if (parts.length !== 3) return null
  const [userId, expires, signature] = parts
  if (!userId || !signature || !/^\d+$/.test(expires)) return null
  const expiration = Number(expires)
  if (!Number.isSafeInteger(expiration) || expiration * 1000 <= Date.now()) return null
  if (!verifySignature(`${userId}.${expires}`, signature)) return null
  const user = await findUser(userId, "id")
  return user ? { id: user.id, email: user.email } : null
}
