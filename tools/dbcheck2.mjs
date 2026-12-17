// Probe connection variants (read-only). Same queries as dbcheck.mjs.
import pg from 'pg';
import { readFileSync } from 'node:fs';

const password = readFileSync('/opt/data/secrets/catch-db-pass.txt', 'utf8').trim();
const ref = 'xkethwexhfvwyxwbjlpm';

const candidates = [
  { name: 'aws-1 pooler session', host: 'aws-1-eu-west-1.pooler.supabase.com', port: 5432, user: `postgres.${ref}` },
  { name: 'aws-0 pooler txn', host: 'aws-0-eu-west-1.pooler.supabase.com', port: 6543, user: `postgres.${ref}` },
  { name: 'aws-1 pooler txn', host: 'aws-1-eu-west-1.pooler.supabase.com', port: 6543, user: `postgres.${ref}` },
  { name: 'direct ipv4', host: `db.${ref}.supabase.co`, port: 5432, user: 'postgres' },
];

for (const c of candidates) {
  const client = new pg.Client({
    host: c.host, port: c.port, user: c.user, password, database: 'postgres',
    ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 12000,
  });
  try {
    await client.connect();
    console.log(`[OK] connected via ${c.name} (${c.host}:${c.port})`);
    await client.query('BEGIN TRANSACTION READ ONLY');
    const version = await client.query('select version()');
    console.log('version:', version.rows[0].version.split(',')[0]);
    const exts = await client.query(
      "select name, installed_version from pg_available_extensions where name in ('pg_cron','pgcrypto','pgjwt') order by name"
    );
    console.log('available:', JSON.stringify(exts.rows));
    const tables = await client.query(
      "select table_schema, table_name from information_schema.tables where table_schema not in ('information_schema','pg_catalog','realtime','_realtime','extensions','pgsodium') order by 1,2"
    );
    console.log('tables:', JSON.stringify(tables.rows));
    await client.query('ROLLBACK');
    await client.end();
    process.exit(0);
  } catch (e) {
    console.log(`[FAIL] ${c.name}: ${String(e.message).slice(0, 120)}`);
    try { await client.end(); } catch {}
  }
}
console.log('all variants failed');