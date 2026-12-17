# SNIP / 26

A Next.js URL shortener with email/password accounts, PostgreSQL-backed links, and click analytics.

## Database setup

A real PostgreSQL database and stable session secret are required. No real database is configured in this checkout. The disposable database used to verify the authentication fixes is not permanent application configuration.

1. Create a PostgreSQL database using Neon, Supabase, or your own server. For Supabase, use the PostgreSQL connection string, not its API URL or anon key. Preserve the provider's SSL parameters and choose an endpoint reachable from your machine/host.
2. Copy `.env.example` to `.env.local`. Set `DATABASE_URL` to the connection string privately. Never commit this file or paste credentials into chat.
3. Generate a session secret directly into `.env.local`, without displaying it:

   ```sh
   node -e "require('node:fs').appendFileSync('.env.local', '\nSNIP_SESSION_SECRET=' + require('node:crypto').randomBytes(32).toString('hex') + '\n')"
   ```

   Run this once after creating `.env.local`. Keep the same secret across restarts and all application instances. Rotating it signs everyone out; do not generate it at every start.
4. Install dependencies using the declared package manager (`pnpm install`) if needed. Run `pnpm dev`, then open `http://localhost:3000/login`.
5. Register, create a link, sign out and back in, then restart the app and confirm the account and saved link remain available.

The app creates `snip_users`, `snip_links`, `snip_clicks` and indexes on first database use. The database role needs schema table/index creation privileges and read/write access. Back up an existing database first. Existing short codes that differ only by case must be reconciled before the case-insensitive unique index can be created; no existing records are automatically deleted or renamed.

Connection precedence is `POSTGRES_URL`, `POSTGRES_PRISMA_URL`, then `DATABASE_URL`. Configure one intended connection consistently; older environment variables take precedence. Session signing prefers `SNIP_SESSION_SECRET`; legacy `SUPABASE_JWT_SECRET` support remains. Never use a `NEXT_PUBLIC_` prefix for these secrets.

For hosting, configure the database variable and the same stable secret in server-side environment settings, then redeploy. Production session cookies require HTTPS.

## Demo and previous accounts

The credentials already displayed on the login form open a shared public demo account. Sample links and analytics initialize transactionally on first use. Do not store private data in it; register your own account.

Earlier versions stored accounts in process memory. Accounts lost when that process stopped cannot be recovered from PostgreSQL; register again after connecting persistence. Previously persisted links with old owner IDs are not automatically reassigned.

## Verification

Type check:

```sh
node node_modules/typescript/bin/tsc --noEmit --incremental false
```

Integration tests launch real Next.js servers and create account/link/analytics records. Set `SNIP_TEST_DATABASE_URL` to a dedicated disposable PostgreSQL database, never production, then run:

```sh
node --test tests/auth.integration.test.mjs
```

Do not run alongside another Next.js server in this checkout: both use `.next`. Tests leave records in the disposable database. Coverage includes authentication, invalid sessions, ownership, server restarts, link CRUD, aliases, password protection, concurrent one-time clicks, demo initialization and missing configuration.

Next.js 16.4.3 emitted a known-security-vulnerability upgrade warning during verification. Address that dependency warning before public deployment; this authentication repair does not upgrade dependencies.
