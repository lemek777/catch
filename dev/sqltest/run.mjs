// ============================================================================
// Catch v0 — SQL regression suite (runs migrations against PGlite: real
// Postgres compiled to WASM, in-process). Zero external services needed:
//
//   npm install --no-save @electric-sql/pglite   (one-time, dev-only)
//   node dev/sqltest/run.mjs
//
// Covers: migration apply, RLS denial for anon/authenticated, token-scoped
// RPCs (valid/invalid token, pagination, limit clamp), grant lockdown,
// cascade delete, check constraints, purge_expired semantics.
// ============================================================================
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const sql1 = readFileSync(join(root, 'migrations', '0001_init.sql'), 'utf8');
const sql2 = readFileSync(join(root, 'migrations', '0002_purge.sql'), 'utf8');

let passed = 0, failed = 0;
function ok(name, cond, extra = '') {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name} ${extra}`); }
}
async function throws(name, fn) {
  try { await fn(); ok(name, false, '(no error thrown)'); }
  catch { ok(name, true); }
}

const db = await PGlite.create();

// --- roles (mimic Supabase: these roles exist by default) --------------------
await db.exec(`
  do $$ begin
    if not exists (select 1 from pg_roles where rolname='anon') then create role anon nologin; end if;
    if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated nologin; end if;
    if not exists (select 1 from pg_roles where rolname='service_role') then create role service_role nologin; end if;
  end $$;
`);

console.log('== migrations ==');
await db.exec(sql1);
ok('0001_init applies', true);
await db.exec(sql2);
ok('0002_purge applies (pg_cron guarded, PGlite has none)', true);

// --- mimic Supabase default grants: anon/authenticated DO get table-level
//     privileges on public.* — RLS (no policies) is what must deny them.
//     Testing without these grants would prove nothing about RLS. -------------
await db.exec(`
  grant usage on schema public to anon, authenticated;
  grant select, insert, update, delete on all tables in schema public to anon, authenticated;
  grant usage, select on all sequences in schema public to anon, authenticated;
`);

// --- fixtures ---------------------------------------------------------------
// Two bins: one live, one already expired. Three requests, two on the live bin.
const { rows: binRows } = await db.query(`
  insert into public.bins (token, label, expires_at, created_at)
  values ('a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6', 'live bin', now() + interval '1 day', now()),
         ('ffffffffffffffffffffffffffffffff', 'dead bin', now() - interval '1 hour', now() - interval '2 hours')
  returning token
`);
ok('bins inserted', binRows.length === 2);

await db.query(`
  insert into public.requests (bin_id, method, path, headers, body, content_type, size_bytes, truncated)
  select id, 'POST', '/hooks/stripe', '{"x-test":["1"]}'::jsonb, '{"hello":"world"}', 'application/json', 19, false
  from public.bins where token = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6'
`);
await db.query(`
  insert into public.requests (bin_id, method, path, body, size_bytes)
  select id, 'GET', '/', null, 0 from public.bins where token = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6'
`);
await db.query(`
  insert into public.requests (bin_id, method, path, body, size_bytes)
  select id, 'POST', '/x', 'doomed', 6 from public.bins where token = 'ffffffffffffffffffffffffffffffff'
`);

// --- RLS: anon/authenticated are denied direct table access -----------------
console.log('== RLS lockdown ==');
{
  await db.query('set role anon');
  const r = await db.query(`select count(*) as c from public.bins`);
  ok('anon sees 0 bins (RLS, no policy)', Number(r.rows[0].c) === 0, JSON.stringify(r.rows));
  await db.query('reset role');
  await db.query('set role anon');
  const r2 = await db.query(`select count(*) as c from public.requests`);
  ok('anon sees 0 requests (RLS, no policy)', Number(r2.rows[0].c) === 0);
  await db.query('reset role');
  await throws('anon cannot insert into bins', async () => {
    await db.query('set role anon');
    try {
      await db.query(`insert into public.bins (token, expires_at) values ('zzzzzzzz', now() + interval '1 day')`);
    } finally {
      await db.query('reset role');
    }
  });
}

// --- RPC grants: anon/authenticated cannot call the RPCs at all -------------
console.log('== RPC grant lockdown ==');
await throws('anon cannot call catch_list_requests', async () => {
  await db.query('set role anon');
  try {
    await db.query(`select * from public.catch_list_requests('a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6')`);
  } finally {
    await db.query('reset role');
  }
});

// --- Token-scoped reads (as service_role / postgres) ------------------------
console.log('== token-scoped RPCs ==');
{
  const T = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
  const r = await db.query(`select * from public.catch_list_requests($1)`, [T]);
  ok('valid token returns the bin rows', r.rows.length === 2, `got ${r.rows.length}`);
  ok('newest first (id desc)', Number(r.rows[0].id) > Number(r.rows[1].id));
  ok('row fields intact', r.rows[0].method === 'GET' && r.rows[0].path === '/' && Number(r.rows[0].size_bytes) === 0);
  ok('list is metadata-only (no body/headers columns)', !('body' in r.rows[0]) && !('headers' in r.rows[0]), Object.keys(r.rows[0]).join(','));

  const bad = await db.query(`select * from public.catch_list_requests($1)`, ['00000000000000000000000000000000']);
  ok('wrong token returns 0 rows', bad.rows.length === 0);

  const lim = await db.query(`select * from public.catch_list_requests($1, 1)`, [T]);
  ok('p_limit=1 clamps', lim.rows.length === 1);
  const clamp = await db.query(`select * from public.catch_list_requests($1, 99999)`, [T]);
  ok('p_limit clamped to 500 max (no crash)', clamp.rows.length === 2);

  // pagination: before_id = newest id => only the older row
  const before = await db.query(`select * from public.catch_list_requests($1, 10, $2)`, [T, Number(r.rows[0].id)]);
  ok('p_before_id paginates older rows', before.rows.length === 1 && Number(before.rows[0].id) === Number(r.rows[1].id));

  const one = await db.query(`select * from public.catch_get_request($1, $2)`, [T, Number(r.rows[0].id)]);
  ok('catch_get_request returns the row', one.rows.length === 1 && one.rows[0].path === '/');
  const oneBad = await db.query(`select * from public.catch_get_request($1, $2)`, ['00000000000000000000000000000000', Number(r.rows[0].id)]);
  ok('catch_get_request wrong token => 0 rows', oneBad.rows.length === 0);
}

// --- check constraints -------------------------------------------------------
console.log('== constraints ==');
await throws('invalid token rejected by check', async () => {
  await db.query(`insert into public.bins (token, expires_at) values ('BAD TOKEN!', now() + interval '1 day')`);
});
await throws('expiry <= created_at rejected', async () => {
  await db.query(`insert into public.bins (token, expires_at) values ('cccccccccccccccc', now() - interval '1 day')`);
});
await throws('bad body_encoding rejected', async () => {
  await db.query(`
    insert into public.requests (bin_id, method, body_encoding)
    select id, 'POST', 'utf16' from public.bins where token = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6'
  `);
});

// --- cascade ------------------------------------------------------------------
console.log('== cascade delete ==');
{
  const before = await db.query(`select count(*)::int as c from public.requests r join public.bins b on b.id=r.bin_id where b.token='ffffffffffffffffffffffffffffffff'`);
  ok('expired bin has its request', Number(before.rows[0].c) === 1);
  await db.query(`delete from public.bins where token='ffffffffffffffffffffffffffffffff'`);
  const after = await db.query(`select count(*)::int as c from public.requests r join public.bins b on b.id=r.bin_id where b.token='ffffffffffffffffffffffffffffffff'`);
  ok('deleting bin cascades its requests', Number(after.rows[0].c) === 0);
}

// --- purge_expired ---------------------------------------------------------------
console.log('== purge_expired ==');
{
  // add one more expired bin + one far-future bin
  await db.query(`insert into public.bins (token, expires_at, created_at) values ('dddddddddddddddd', now() - interval '2 days', now() - interval '3 days')`);
  await db.query(`insert into public.bins (token, expires_at) values ('eeeeeeeeeeeeeeee', now() + interval '30 days')`);
  const n = await db.query(`select public.purge_expired() as n`);
  ok('purge returns count of bins purged', Number(n.rows[0].n) === 1, `got ${n.rows[0].n}`);
  const left = await db.query(`select token from public.bins order by token`);
  const toks = left.rows.map(r => r.token);
  ok('expired bins gone, live bin survives', toks.includes('a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6') && toks.includes('eeeeeeeeeeeeeeee') && !toks.includes('dddddddddddddddd'));
  const reqs = await db.query(`select count(*)::int as c from public.requests`);
  ok('requests of purged bins cascade-deleted', Number(reqs.rows[0].c) === 2);
}

// --- idempotent re-apply (0002 uses if-not-exists / or-replace) -------------------
console.log('== idempotency ==');
await db.exec(sql1);
await db.exec(sql2);
ok('migrations re-apply cleanly', true);

console.log(`\n${passed} passed, ${failed} failed`);
await db.close();
process.exit(failed ? 1 : 0);