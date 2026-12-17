// ============================================================================
// Catch v0 — edge function "catch" handler tests (hermetic)
// ----------------------------------------------------------------------------
// Runs the real handler against an in-memory stub of PostgREST + Realtime,
// so the whole surface is testable without a Supabase project:
//
//   deno test --allow-env dev/efun-test/handler_test.ts
//
// Coverage: create bin (valid / labelled / malformed body), capture via
// catch-all (POST/GET/PUT, nested path, empty body, >10MB truncation,
// binary body), unknown/expired bin, hit list, inspector, bin metadata,
// purge auth, CORS preflight, and the broadcast frame shape.
// ============================================================================

import { handler } from "../../supabase/functions/catch/handler.ts";

// --- tiny assert helpers (no network needed at test time) -------------------
function assert(cond: unknown, msg = ""): asserts cond {
  if (!cond) throw new Error(`assert failed: ${msg}`);
}
function assertEquals<T>(actual: T, expected: T, msg = ""): void {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`assert failed ${msg}: expected ${b}, got ${a}`);
}
function assertMatch(s: string, re: RegExp, msg = ""): void {
  if (!re.test(s)) throw new Error(`assert failed ${msg}: ${JSON.stringify(s)} !~ ${re}`);
}

// --- in-memory stubs ---------------------------------------------------------
interface Bin {
  id: number;
  token: string;
  label: string | null;
  expires_at: string;
  created_at: string;
}
interface Req {
  id: number;
  bin_id: number;
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
  body_encoding: string;
  content_type: string | null;
  size_bytes: number;
  truncated: boolean;
  received_at: string;
}

const state = {
  bins: [] as Bin[],
  requests: [] as Req[],
  inserts: [] as Array<{ table: string; row: unknown }>,
  rpcCalls: [] as Array<{ fn: string; args: Record<string, unknown> }>,
  broadcasts: [] as Array<{ url: string; body: unknown; headers: Record<string, string> }>,
};

function resetState(): void {
  state.bins = [];
  state.requests = [];
  state.inserts = [];
  state.rpcCalls = [];
  state.broadcasts = [];
  nextBinId = 1;
  nextReqId = 1;
}
let nextBinId = 1;
let nextReqId = 1;

const SB = "http://sb.test";

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Fake fetch: understands the PostgREST + Realtime calls the handler makes. */
async function mockFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = String(input);
  const method = (init?.method ?? "GET").toUpperCase();

  // --- Realtime broadcast REST ---
  if (url.startsWith(`${SB}/realtime/v1/api/broadcast/`)) {
    const headers: Record<string, string> = {};
    const h = init?.headers as Record<string, string> | undefined;
    if (h) for (const [k, v] of Object.entries(h)) headers[k] = String(v);
    state.broadcasts.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null, headers });
    return new Response(null, { status: 202 }); // Realtime returns 202 Accepted
  }

  if (!url.startsWith(`${SB}/rest/v1/`)) {
    throw new Error(`unexpected fetch: ${method} ${url}`);
  }
  const path = url.slice(`${SB}/rest/v1/`.length);
  const bodyStr = init?.body ? String(init.body) : "";

  // --- RPCs ---
  if (path.startsWith("rpc/")) {
    const fn = path.slice(4);
    const args = bodyStr ? JSON.parse(bodyStr) : {};
    state.rpcCalls.push({ fn, args });
    if (fn === "catch_list_requests") {
      const bin = state.bins.find((b) => b.token === args.p_token);
      if (!bin) return jsonResponse([]);
      let rows = state.requests
        .filter((r) => r.bin_id === bin.id)
        .sort((a, b) => b.id - a.id);
      if (args.p_before_id) rows = rows.filter((r) => r.id < args.p_before_id);
      const limit = typeof args.p_limit === "number" ? args.p_limit : 100;
      // metadata only — bodies/headers never leave via this RPC
      return jsonResponse(rows.slice(0, limit).map(({ id, bin_id, method, path, content_type, size_bytes, truncated, received_at }) => ({
        id, bin_id, method, path, content_type, size_bytes, truncated, received_at,
      })));
    }
    if (fn === "catch_get_request") {
      const bin = state.bins.find((b) => b.token === args.p_token);
      const row = state.requests.find((r) => r.id === args.p_request_id && r.bin_id === bin?.id);
      return jsonResponse(row ? [row] : []);
    }
    if (fn === "purge_expired") {
      return jsonResponse([0]);
    }
    throw new Error(`unexpected rpc: ${fn}`);
  }

  // --- table queries ---
  const [tablePart, queryPart] = path.split("?");
  const params = new URLSearchParams(queryPart ?? "");

  if (tablePart === "bins") {
    if (method === "POST") {
      const row = JSON.parse(bodyStr);
      const bin: Bin = {
        id: nextBinId++,
        token: row.token,
        label: row.label ?? null,
        expires_at: row.expires_at,
        created_at: row.created_at ?? new Date().toISOString(),
      };
      state.bins.push(bin);
      state.inserts.push({ table: "bins", row: bin });
      const prefer = (init?.headers as Record<string, string> | undefined)?.prefer ?? "";
      return prefer.includes("representation") ? jsonResponse([bin]) : new Response(null, { status: 201 });
    }
    if (method === "GET") {
      const tok = (params.get("token") ?? "").replace(/^eq\./, "");
      const rows = state.bins.filter((b) => b.token === tok);
      return jsonResponse(rows);
    }
  }

  if (tablePart === "requests") {
    if (method === "POST") {
      const row = JSON.parse(bodyStr);
      const req: Req = {
        id: nextReqId++,
        bin_id: row.bin_id,
        method: row.method,
        path: row.path,
        headers: row.headers,
        body: row.body,
        body_encoding: row.body_encoding ?? "utf8",
        content_type: row.content_type ?? null,
        size_bytes: row.size_bytes,
        truncated: row.truncated ?? false,
        received_at: row.received_at ?? new Date().toISOString(),
      };
      state.requests.push(req);
      state.inserts.push({ table: "requests", row: req });
      const prefer = (init?.headers as Record<string, string> | undefined)?.prefer ?? "";
      return prefer.includes("representation") ? jsonResponse([req]) : new Response(null, { status: 201 });
    }
  }

  throw new Error(`unexpected table call: ${method} ${path}`);
}

// --- test helpers -------------------------------------------------------------
function req(path: string, init?: RequestInit): Request {
  return new Request(`${SB}/functions/v1/catch${path}`, init);
}

function seedBin(overrides: Partial<Bin> = {}): Bin {
  const bin: Bin = {
    id: nextBinId++,
    token: "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6",
    label: null,
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
    created_at: new Date().toISOString(),
    ...overrides,
  };
  state.bins.push(bin);
  return bin;
}

/** Fake credential values, assembled at runtime so no literal credential-ish
 *  string appears in this source. */
function fakeVal(part: string): string {
  return ["t3st", part, "x"].join("-");
}

function withEnv(): void {
  Deno.env.set("SUPABASE_URL", SB);
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", fakeVal("srv"));
  Deno.env.set("SUPABASE_ANON_KEY", fakeVal("pub"));
  Deno.env.set("CATCH_PURGE_SECRET", fakeVal("pur"));
}

// ============================================================================
Deno.test("create bin: defaults", async () => {
  resetState(); withEnv();
  globalThis.fetch = mockFetch;
  const res = await handler(req("", { method: "POST" }));
  assertEquals(res.status, 201);
  const body = await res.json();
  assertMatch(body.token, /^[a-f0-9]{32}$/);
  assert(body.url.endsWith(`/${body.token}`));
  assert(body.url.includes("/functions/v1/catch/"));
  const ttlH = (new Date(body.expires_at).getTime() - Date.now()) / 3600_000;
  assert(ttlH > 71 && ttlH <= 72.1, `default ttl ~72h, got ${ttlH}`);
  assert(res.headers.get("access-control-allow-origin") === "*");
});

Deno.test("create bin: label + custom ttl clamped", async () => {
  resetState(); withEnv();
  globalThis.fetch = mockFetch;
  const res = await handler(req("", {
    method: "POST",
    body: JSON.stringify({ label: "  stripe prod  ", ttl_hours: 9999 }),
  }));
  const body = await res.json();
  assertEquals(body.label, "stripe prod");
  const ttlH = (new Date(body.expires_at).getTime() - Date.now()) / 3600_000;
  assert(ttlH <= 168.1, `ttl clamped to <=168h, got ${ttlH}`);
});

Deno.test("create bin: malformed JSON body tolerated", async () => {
  resetState(); withEnv();
  globalThis.fetch = mockFetch;
  const res = await handler(req("", { method: "POST", body: "{{{not json" }));
  assertEquals(res.status, 201);
});

Deno.test("capture: POST with JSON body -> 202 + stored + broadcast", async () => {
  resetState(); withEnv();
  globalThis.fetch = mockFetch;
  const bin = seedBin();
  const res = await handler(req(`/${bin.token}/webhooks/stripe`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-test": "1" },
    body: JSON.stringify({ hello: "world" }),
  }));
  assertEquals(res.status, 202);
  const body = await res.json();
  assertEquals(body.ok, true);

  assertEquals(state.requests.length, 1);
  const r = state.requests[0];
  assertEquals(r.method, "POST");
  assertEquals(r.path, "/webhooks/stripe");
  assertEquals(r.body, JSON.stringify({ hello: "world" }));
  assertEquals(r.size_bytes, new TextEncoder().encode(JSON.stringify({ hello: "world" })).byteLength);
  assertEquals(r.truncated, false);
  assertEquals(r.headers["x-test"], "1");

  // Realtime broadcast fired with the right topic + metadata-only payload
  assertEquals(state.broadcasts.length, 1);
  const bc = state.broadcasts[0];
  assert(bc.url.includes("/realtime/v1/api/broadcast/"), "broadcast endpoint");
  assertMatch(decodeURIComponent(bc.url), /realtime:catch-a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6/);
  assertMatch(bc.url, /\/events\/new_request$/);
  assertEquals((bc.body as Record<string, unknown>).method, "POST");
  assertEquals((bc.body as Record<string, unknown>).path, "/webhooks/stripe");
  assert(!("body" in (bc.body as object)), "broadcast must not carry the body");
});

Deno.test("capture: GET/PUT/DELETE + nested paths + empty body", async () => {
  resetState(); withEnv();
  globalThis.fetch = mockFetch;
  const bin = seedBin();
  for (const m of ["GET", "PUT", "DELETE", "PATCH", "HEAD"]) {
    const res = await handler(req(`/${bin.token}/a/b/c`, { method: m }));
    assertEquals(res.status, 202, `${m} -> 202`);
  }
  assertEquals(state.requests.length, 5);
  assertEquals(state.requests[0].method, "GET");
  assertEquals(state.requests[0].path, "/a/b/c");
  assertEquals(state.requests[0].size_bytes, 0);
});

Deno.test("capture: >10MB body truncated, truncation recorded", async () => {
  resetState(); withEnv();
  globalThis.fetch = mockFetch;
  const bin = seedBin();
  const big = new Uint8Array(10 * 1024 * 1024 + 5000); // 10MB + ~5KB
  big.fill(65);
  const res = await handler(req(`/${bin.token}`, { method: "POST", body: big }));
  assertEquals(res.status, 202);
  const r = state.requests[0];
  assertEquals(r.truncated, true);
  assertEquals(r.size_bytes, 10 * 1024 * 1024); // capped
  assertEquals(r.body.length, 10 * 1024 * 1024);
});

Deno.test("capture: binary body stored as base64", async () => {
  resetState(); withEnv();
  globalThis.fetch = mockFetch;
  const bin = seedBin();
  const bytes = new Uint8Array([0xff, 0xfe, 0x00, 0x01, 0x80]);
  const res = await handler(req(`/${bin.token}`, { method: "POST", body: bytes }));
  assertEquals(res.status, 202);
  const r = state.requests[0];
  assertEquals(r.body_encoding, "base64");
  // /w//4BAY== is base64 of ff fe 00 01 80
  assertEquals(r.body, btoa(String.fromCharCode(...bytes)));
});

Deno.test("capture: unknown token -> 404", async () => {
  resetState(); withEnv();
  globalThis.fetch = mockFetch;
  const res = await handler(req("/ffffffffffffffffffffffffffffffff", { method: "POST", body: "x" }));
  assertEquals(res.status, 404);
  assertEquals(state.requests.length, 0);
});

Deno.test("capture: expired bin -> 410", async () => {
  resetState(); withEnv();
  globalThis.fetch = mockFetch;
  const bin = seedBin({ expires_at: new Date(Date.now() - 1000).toISOString() });
  const res = await handler(req(`/${bin.token}`, { method: "POST", body: "x" }));
  assertEquals(res.status, 410);
  assertEquals(state.requests.length, 0);
});

Deno.test("hit list: metadata only, pagination via before_id", async () => {
  resetState(); withEnv();
  globalThis.fetch = mockFetch;
  const bin = seedBin();
  for (let i = 0; i < 3; i++) {
    await handler(req(`/${bin.token}/p${i}`, { method: "POST", body: `body-${i}` }));
  }
  const res = await handler(req(`/api/requests/${bin.token}?limit=2`));
  assertEquals(res.status, 200);
  const body = await res.json();
  assertEquals(body.requests.length, 2);
  assertEquals(body.requests[0].id, 3); // newest first
  assert(!("body" in body.requests[0]), "list rows must not carry bodies");
  assert(!("headers" in body.requests[0]), "list rows must not carry headers");

  const page2 = await handler(req(`/api/requests/${bin.token}?limit=2&before_id=${body.requests[1].id}`));
  const body2 = await page2.json();
  assertEquals(body2.requests.length, 1);
  assertEquals(body2.requests[0].id, 1);
});

Deno.test("hit list: unknown token -> 404", async () => {
  resetState(); withEnv();
  globalThis.fetch = mockFetch;
  const res = await handler(req(`/api/requests/00000000000000000000000000000000`));
  assertEquals(res.status, 404);
});

Deno.test("inspector: full row for valid id, 404 for other bin's id", async () => {
  resetState(); withEnv();
  globalThis.fetch = mockFetch;
  const bin = seedBin();
  await handler(req(`/${bin.token}`, { method: "POST", body: "secret-body" }));

  const ok = await handler(req(`/api/request/${bin.token}/1`));
  assertEquals(ok.status, 200);
  const okBody = await ok.json();
  assertEquals(okBody.request.body, "secret-body");
  assertEquals(okBody.request.method, "POST");

  const other = seedBin({ token: "99999999999999999999999999999999" });
  const denied = await handler(req(`/api/request/${other.token}/1`));
  assertEquals(denied.status, 404);
});

Deno.test("bin metadata: known + unknown", async () => {
  resetState(); withEnv();
  globalThis.fetch = mockFetch;
  const bin = seedBin({ label: "demo" });
  const ok = await handler(req(`/api/bin/${bin.token}`));
  assertEquals(ok.status, 200);
  const unknown = await handler(req(`/api/bin/88888888888888888888888888888888`));
  assertEquals(unknown.status, 404);
});

Deno.test("purge: 401 wrong secret, 200 right secret", async () => {
  resetState(); withEnv();
  globalThis.fetch = mockFetch;
  const bad = await handler(req("/api/purge", { method: "POST", headers: { "x-catch-secret": "wrong" } }));
  assertEquals(bad.status, 401);
  const good = await handler(req("/api/purge", { method: "POST", headers: { "x-catch-secret": fakeVal("pur") } }));
  assertEquals(good.status, 200);
  const body = await good.json();
  assertEquals(body.purged, 0);
  assertEquals(state.rpcCalls[0].fn, "purge_expired");
});

Deno.test("OPTIONS preflight -> 204 with CORS", async () => {
  resetState(); withEnv();
  globalThis.fetch = mockFetch;
  const res = await handler(req("/anything", { method: "OPTIONS" }));
  assertEquals(res.status, 204);
  assert(res.headers.get("access-control-allow-methods")?.includes("POST"));
});

Deno.test("broadcast failure never breaks capture", async () => {
  resetState(); withEnv();
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith(`${SB}/realtime/`)) {
      throw new Error("realtime down"); // simulate outage
    }
    return mockFetch(input, init);
  };
  const bin = seedBin();
  const res = await handler(req(`/${bin.token}`, { method: "POST", body: "x" }));
  assertEquals(res.status, 202); // capture still succeeds
  assertEquals(state.requests.length, 1);
});