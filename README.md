# CATCH — the request bin that runs on nothing

Point any webhook at a unique URL → payloads get captured → they stream **live**
into a static dashboard → bins auto-expire. No servers to run, no build step,
no login.

```
webhook sender ──POST──▶ Supabase edge function "catch" ──▶ Postgres (RLS-locked)
                                │                                │
                                └── Realtime broadcast ──▶ static dashboard (GitHub Pages)
```

Everything is token-scoped: the 32-hex-char bin token in the URL **is** the
credential. The service-role key never leaves the edge function; browsers never
touch PostgREST.

## File tree

```
index.html                  dashboard shell (GitHub Pages serves repo root)
css/style.css               all styles (dark theme, states, animations)
js/config.js                backend endpoints + anon-key slot   ← fill anonKey!
js/api.js                   fetch wrapper for the edge function
js/realtime.js              raw WebSocket Realtime client (no SDK)
js/app.js                   hash-routed SPA: home + bin dashboard
migrations/0001_init.sql    bins + requests, RLS lockdown, token-scoped RPCs
migrations/0002_purge.sql   purge_expired() + guarded pg_cron schedule
supabase/config.toml        verify_jwt = false for the catch function
supabase/functions/catch/   edge function source (index.ts + handler.ts)
dev/sqltest/run.mjs         PGlite harness: applies migrations, asserts RLS/RPCs
dev/efun-test/handler_test.ts  hermetic Deno suite for the edge handler
tools/dbcheck.mjs           read-only live-DB probe (ops convenience)
```

## Backend setup (ops — one time)

1. **Apply migrations in order** against the `catch-bin` project
   (`xkethwexhfvwyxwbjlpm`), e.g. via the SQL editor or `psql`:
   - `migrations/0001_init.sql`
   - `migrations/0002_purge.sql`
   0002 enables `pg_cron` if the extension is available and schedules
   `purge_expired()` every minute; if pg_cron is absent it degrades to a
   NOTICE and you must call `POST {function}/api/purge` yourself (see below).
2. **Deploy the edge function** from the repo root:
   `supabase functions deploy catch`
   (`supabase/config.toml` sets `verify_jwt = false` — required, webhooks
   cannot present JWTs.)
3. **Set the purge secret** (only needed for the pg_cron-less fallback):
   `supabase secrets set CATCH_PURGE_SECRET=<random-string>`
   Then expiry cleanup can be triggered with:
   `curl -X POST https://xkethwexhfvwyxwbjlpm.supabase.co/functions/v1/catch/api/purge -H 'x-catch-secret: <random-string>'`
4. **Fill the dashboard's realtime key**: edit `js/config.js` →
   `anonKey` = the project's anon/publishable key (Supabase Dashboard →
   Settings → API). This key is public by design. Without it the dashboard
   still works but shows a "use Refresh" banner instead of live streaming.
5. **Push to `main`** — GitHub Pages serves the repo root at
   https://lemek777.github.io/catch/

## Local development & tests

```bash
npm install          # pglite, pg, deno, ws (dev only — nothing ships)
npm test             # = test:sql + test:efun
```

- `npm run test:sql` — boots Postgres-in-WASM (PGlite), applies both
  migrations, then asserts: RLS denies anon/authenticated entirely, RPCs are
  service-role-only and token-scoped, pagination + limit clamping, cascade
  deletes, check constraints, and `purge_expired()` semantics.
- `npm run test:efun` — runs the real edge handler against an in-memory
  PostgREST + Realtime stub (no network, no project): create-bin, capture
  (all methods, nested paths, empty/binary/>10 MB bodies), truncation
  recording, expiry 410s, hit-list pagination, inspector cross-bin denial,
  purge auth, CORS, and broadcast-failure tolerance.

## Expiry purge — what we chose and why

**pg_cron (primary), scheduled RPC as fallback.** pg_cron ships with every
Supabase plan including free, runs inside the database (no extra invocations,
no cold starts, no secret to rotate), and `purge_expired()` is a single
`DELETE ... RETURNING` — trivially correct under cron. `0002_purge.sql`
enables the extension and schedules it every minute *guarded*: if the
extension or `cron` schema is missing it emits a NOTICE instead of failing
the migration. If you see that NOTICE, wire the fallback: any scheduler that
can make an HTTP call (GitHub Action cron, `supabase functions deploy` +
external timer, etc.) should `POST /api/purge` with the `x-catch-secret`
header hourly. Sub-minute schedules need Postgres ≥ 15.1.1.61; one minute is
plenty for a request bin.

## UX state checklist (Luna's list — MANDATORY)

Every view renders explicit **empty / loading / error** states:

| View | Empty | Loading | Error |
|---|---|---|---|
| Home — bin list | "No bins yet" + explanation | n/a (local, instant) | create failure → inline error box |
| Home — create | n/a | button → "Creating…" + disabled | inline error with reason |
| Bin header | n/a | skeleton "Loading bin…" | 404 → retry / 410 → "bin expired" + go home / network → retry |
| Hit list | "No hits yet" + how-to hint | shimmer skeleton rows | "Could not load hits" + Retry |
| Payload inspector | "Nothing selected" hint | "Loading payload…" | "Could not load payload" + Retry |
| Live stream | n/a | "Connecting to live stream…" | lost → amber "reconnecting…" banner; no key → "use Refresh" banner |
| Unknown route | n/a | n/a | "Page not found" + Go home |

Extra polish: new hits animate in (`slide-in`), expiry countdown ticks every
second and flips to an "expired" pill, copy buttons give "Copied!" feedback
with a clipboard fallback for non-secure contexts.

## Security model (v0)

- **RLS enabled on both tables with zero anon/authenticated policies** —
  browsers cannot read or write via PostgREST at all.
- All reads/writes flow through the `catch` edge function using the
  **service role**, which only ever exists server-side.
- Token scoping is enforced **in SQL** (`catch_list_requests`,
  `catch_get_request` are `security definer`, revoked from PUBLIC, granted to
  `service_role` only). A wrong or missing token yields zero rows — verified
  by the SQL suite.
- Bin tokens are 128-bit (`crypto.getRandomValues`), unguessable.
- Payloads capped at **10 MB**; oversized bodies are truncated and the row is
  flagged `truncated = true`.
- `bins.owner_id` is reserved (always NULL in v0) so per-account auth can be
  added later with `USING (owner_id = auth.uid())` policies — no rework.

## What v0 deliberately does NOT do

- No accounts/login (tokens are the auth; `owner_id` is the migration path).
- No manual bin deletion UI (expiry purge is the lifecycle; delete = wait,
  or SQL).
- No body search/filter, no retention settings beyond TTL, no per-request
  replay.
- One Supabase project, one region.
- Live streaming needs the anon key in `js/config.js` (step 4 above); until
  then the dashboard degrades to manual refresh with a visible banner.