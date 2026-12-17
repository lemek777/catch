// Read-only probe of the live Supabase DB to decide purge strategy (pg_cron?)
// and confirm the schema is empty. Uses the `pg` wire client. NEVER writes.
import pg from 'pg';
import { readFileSync } from 'node:fs';

const password = readFileSync('/opt/data/secrets/catch-db-pass.txt', 'utf8').trim();
const ref = 'xkethwexhfvwyxwbjlpm';

const candidates = [
  { name: 'direct', host: `db.${ref}.supabase.co`, port: 5432, user: 'postgres', db: 'postgres' },
  { name: 'pooler-session', host: `aws-0-eu-west-1.pooler.supabase.com`, port: 5432, user: `postgres.${ref}`, db: 'postgres' },
];

for (const c of candidates) {
  const client = new pg.Client({
    host: c.host, port: c.port, user: c.user, password, database: c.db,
    ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 15000,
    // read-only safety: wrap every statement in an explicit transaction that we roll back
  });
  try {
    await client.connect();
    console.log(`[OK] connected via ${c.name} (${c.host})`);
    await client.query('BEGIN TRANSACTION READ ONLY');
    const version = await client.query('select version()');
    console.log('version:', version.rows[0].version.split(',')[0]);
    const exts = await client.query(
      "select name, installed_version from pg_available_extensions where name in ('pg_cron','pgcrypto','pgjwt','uuid-ossp') order by name"
    );
    console.log('available extensions:', JSON.stringify(exts.rows));
    const installed = await client.query("select extname from pg_extension order by 1");
    console.log('installed extensions:', installed.rows.map(r => r.extname).join(', '));
    const tables = await client.query(
      "select table_schema, table_name from information_schema.tables where table_schema not in ('information_schema','pg_catalog','realtime','_realtime','extensions','pgsodium') order by 1,2"
    );
    console.log('tables:', JSON.stringify(tables.rows));
    const roles = await client.query("select rolname from pg_roles where rolname in ('anon','authenticated','service_role','postgres','supabase_admin')");
    console.log('roles present:', roles.rows.map(r => r.rolname).join(', '));
    await client.query('ROLLBACK');
    await client.end();
    break; // first success is enough
  } catch (e) {
    console.log(`[FAIL] ${c.name}: ${e.message}`);
    try { await client.end(); } catch {}
  }
}