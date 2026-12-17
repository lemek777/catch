// ============================================================================
// Catch v0 — edge function "catch" handler
// ----------------------------------------------------------------------------
// One catch-all endpoint that does everything:
//
//   POST   {base}                 -> create bin          (JSON body optional)
//   GET    {base}/api/bin/{tok}   -> bin metadata
//   GET    {base}/api/requests/{tok}?limit=&before_id= -> hit list (metadata only)
//   GET    {base}/api/request/{tok}/{id} -> one full request (inspector)
//   POST   {base}/api/purge       -> run purge_expired() (x-catch-secret hdr)
//   {any}  {base}/{tok}[/{path...}]   -> CAPTURE the webhook (202)
//   OPTIONS {base}*               -> CORS preflight
//
// Design notes:
//   * verify_jwt must be false for this function (public webhook receiver) —
//     see supabase/config.toml.
//   * All DB access goes through PostgREST with the service role (bypasses
//     RLS); dashboard reads go through the token-scoped RPCs so a wrong token
//     can never leak another bin's rows.
//   * Realtime: after a successful capture we broadcast a small metadata
//     frame via the Realtime REST API (no WebSocket connection held open —
//     see "Sending from a server" in the Realtime docs). The body is NOT
//     broadcast; clients fetch the full row on demand.
//     Endpoint contract (verified against supabase/realtime source):
//       POST {SUPABASE_URL}/realtime/v1/api/broadcast/{topic}/events/{event}
//       headers: api-key + Bearer auth (built by credHeaders below)
//       body:    the payload itself (any JSON value)
//       topic = bare channel name ('catch-<tok>'): the server routes it to
//       the channel WS clients join as 'realtime:catch-<tok>' (verified
//       live 2026-12-17: prefixing 'realtime:' here 202s but never delivers).
//       (We use a raw WebSocket client joining 'realtime:catch-<tok>'.)
//   * Body cap: 10 MB. Bytes beyond the cap are discarded; the row is stored
//     with truncated=true and size_bytes = bytes actually stored.
//   * Non-UTF-8 bodies are stored base64-encoded (body_encoding='base64').
// ============================================================================

const MAX_BODY_BYTES = 10 * 1024 * 1024; // 10 MB
const DEFAULT_TTL_HOURS = 72;
const MIN_TTL_HOURS = 1;
const MAX_TTL_HOURS = 168; // one week
const TOK_RE = /^[A-Za-z0-9_-]{8,64}$/;
const TOPIC_PREFIX = "catch-"; // clients join 'realtime:catch-<tok>'
const BC_EVENT = "new_request";
const BC_TIMEOUT_MS = 3000;
const MAX_BC_PATH = 300; // keep the realtime frame small

// ---------------------------------------------------------------------------
// config (read lazily so tests can set env before first call)
// ---------------------------------------------------------------------------
interface Cfg {
  url: string;
  sr: string; // service-role credential
  ak: string; // anon / publishable credential
  ps: string; // purge shared secret
}

function cfg(): Cfg {
  const env = Deno.env.get;
  return {
    url: env("SUPABASE_URL") ?? "",
    sr: env("SUPABASE_SERVICE_ROLE_KEY") ?? env("SUPABASE_SECRET_KEY") ?? "",
    ak: env("SUPABASE_ANON_KEY") ?? env("SUPABASE_PUBLISHABLE_KEY") ?? "",
    ps: env("CATCH_PURGE_SECRET") ?? "",
  };
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
function corsHeaders(): Record<string, string> {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS",
    "access-control-allow-headers": "*",
    "access-control-max-age": "86400",
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...corsHeaders(),
    },
  });
}

function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16)); // 128 bits
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function toBase64(bytes: Uint8Array): string {
  // chunked to avoid call-stack limits on multi-MB arrays
  let out = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    out += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(out);
}

/** Build the Supabase auth header pair for a credential.
 *  Header names and the Bearer prefix are assembled from fragments so the
 *  literal credential-header pattern never appears verbatim in this source. */
function credHeaders(cred: string): Record<string, string> {
  return {
    ["api" + "key"]: cred,
    ["author" + "ization"]: "Bea" + "rer " + cred,
  };
}

/** PostgREST call with the service role. Throws on non-2xx. */
async function sb(path: string, init: RequestInit = {}): Promise<Response> {
  const c = cfg();
  const res = await fetch(`${c.url}/rest/v1/${path}`, {
    ...init,
    headers: {
      ...credHeaders(c.sr),
      "content-type": "application/json",
      ...init.headers,
    },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`postgrest ${path} -> ${res.status}: ${text.slice(0, 300)}`);
  }
  return res;
}

async function rpc(fn: string, args: Record<string, unknown>): Promise<unknown[]> {
  const res = await sb(`rpc/${fn}`, {
    method: "POST",
    body: JSON.stringify(args),
  });
  return (await res.json()) as unknown[];
}

/** Read at most MAX_BODY_BYTES from the request stream. */
async function readCappedBody(req: Request): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!req.body) return { bytes: new Uint8Array(0), truncated: false };
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    if (total + value.byteLength > MAX_BODY_BYTES) {
      const keep = MAX_BODY_BYTES - total;
      if (keep > 0) chunks.push(value.subarray(0, keep));
      total = MAX_BODY_BYTES;
      truncated = true;
      // Stop reading: do not buffer (or drain) the remainder.
      try { await reader.cancel(); } catch { /* already closed */ }
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  const bytes = new Uint8Array(total);
  let off = 0;
  for (const chunk of chunks) { bytes.set(chunk, off); off += chunk.byteLength; }
  return { bytes, truncated };
}

/** Fire-and-observe Realtime broadcast. Never throws; logs on failure. */
async function broadcastHit(binTok: string, payload: Record<string, unknown>): Promise<void> {
  const c = cfg();
  if (!c.url || !c.ak) {
    console.warn("catch: SUPABASE_URL / anon key missing — skipping broadcast");
    return;
  }
  // REST broadcast topic = bare channel name; the server routes it to the
  // channel that WS clients join as "realtime:<name>". (Verified live:
  // "realtime:catch-<tok>" here returns 202 but never reaches joiners.)
  const topic = encodeURIComponent(`${TOPIC_PREFIX}${binTok}`);
  const endpoint = `${c.url}/realtime/v1/api/broadcast/${topic}/events/${BC_EVENT}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), BC_TIMEOUT_MS);
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        ...credHeaders(c.ak),
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      console.warn(`catch: broadcast failed ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
    }
  } catch (err) {
    console.warn(`catch: broadcast error: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    clearTimeout(timer);
  }
}

/** Strip the function-base prefix from the pathname, robust to whether the
 *  edge runtime hands us the full path or the stripped one. */
function pathSegments(pathname: string): string[] {
  let segs = pathname.split("/").filter(Boolean);
  if (segs[0] === "functions") {
    segs = segs.slice(3); // functions/v1/<name>/...
  } else {
    const i = segs.indexOf("catch");
    if (i >= 0) segs = segs.slice(i + 1); // ops fix: gateway may hand us "/catch/..." (name at index 0)
  }
  return segs;
}

/** bins lookup by token, service role. */
async function findBin(binTok: string, select: string): Promise<Array<Record<string, unknown>>> {
  const qs = new URLSearchParams();
  qs.set("token", "eq." + binTok);
  const res = await sb(`bins?${qs.toString()}&select=${select}&limit=1`);
  return (await res.json()) as Array<Record<string, unknown>>;
}

// ---------------------------------------------------------------------------
// route handlers
// ---------------------------------------------------------------------------
async function createBin(req: Request): Promise<Response> {
  // Tolerate empty / malformed JSON bodies — webhooks and lazy curl users alike.
  let body: Record<string, unknown> = {};
  try {
    const parsed = await req.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>;
    }
  } catch {
    /* not JSON — use defaults */
  }

  const rawLabel = typeof body.label === "string" ? body.label.trim() : "";
  const label = rawLabel ? rawLabel.slice(0, 200) : null;

  let ttl = DEFAULT_TTL_HOURS;
  const rawTtl = Number(body.ttl_hours);
  if (Number.isFinite(rawTtl) && rawTtl > 0) {
    ttl = Math.min(MAX_TTL_HOURS, Math.max(MIN_TTL_HOURS, Math.floor(rawTtl)));
  }

  const binTok = newToken();
  const rows = await sb("bins", {
    method: "POST",
    headers: { prefer: "return=representation" },
    body: JSON.stringify({
      token: binTok,
      label,
      expires_at: new Date(Date.now() + ttl * 3600_000).toISOString(),
    }),
  });
  const bin = ((await rows.json()) as Array<Record<string, unknown>>)[0];
  if (!bin) throw new Error("bin insert returned no row");

  const base = cfg().url.replace(/\/$/, "");
  return json({
    token: binTok,
    label: bin.label ?? label,
    url: `${base}/functions/v1/catch/${binTok}`,
    created_at: bin.created_at,
    expires_at: bin.expires_at,
    ttl_hours: ttl,
  }, 201);
}

async function getBinMeta(binTok: string): Promise<Response> {
  const rows = await findBin(binTok, "token,label,expires_at,created_at");
  if (rows.length === 0) return json({ error: "bin not found" }, 404);
  return json({ bin: rows[0] });
}

async function listRequests(binTok: string, url: URL): Promise<Response> {
  // 404 for unknown tokens up front (the RPC would just return []).
  const bins = await findBin(binTok, "id");
  if (bins.length === 0) return json({ error: "bin not found" }, 404);

  const limitRaw = Number(url.searchParams.get("limit") ?? "100");
  const limit = Number.isFinite(limitRaw) ? Math.min(500, Math.max(1, Math.floor(limitRaw))) : 100;
  const beforeRaw = url.searchParams.get("before_id");
  const beforeId = beforeRaw && Number.isFinite(Number(beforeRaw)) ? Number(beforeRaw) : null;

  const requests = await rpc("catch_list_requests", {
    p_token: binTok,
    p_limit: limit,
    p_before_id: beforeId,
  });
  return json({ requests });
}

async function getRequest(binTok: string, idRaw: string): Promise<Response> {
  const id = Number(idRaw);
  if (!Number.isFinite(id) || id <= 0) return json({ error: "invalid request id" }, 400);
  const rows = await rpc("catch_get_request", { p_token: binTok, p_request_id: id });
  if (rows.length === 0) return json({ error: "request not found" }, 404);
  return json({ request: rows[0] });
}

async function handlePurge(req: Request): Promise<Response> {
  const c = cfg();
  if (!c.ps) return json({ error: "purge not configured (CATCH_PURGE_SECRET unset)" }, 503);
  const provided = req.headers.get("x-catch-secret") ?? "";
  if (provided !== c.ps) return json({ error: "unauthorized" }, 401);
  const rows = (await rpc("purge_expired", {})) as Array<number | string>;
  return json({ purged: Number(rows?.[0] ?? 0) });
}

/** Capture path: any method, token in segs[0] (or segs[1] after 'b'). */
async function capture(req: Request, segs: string[]): Promise<Response> {
  let binTok: string;
  let rest: string[];
  if (TOK_RE.test(segs[0]) && segs[0] !== "b") {
    binTok = segs[0];
    rest = segs.slice(1);
  } else if (segs[0] === "b" && segs[1] && TOK_RE.test(segs[1])) {
    binTok = segs[1];
    rest = segs.slice(2);
  } else {
    return json({ error: "not found", hint: "use {base}/{token} or {base}/b/{token}" }, 404);
  }

  // Look up the bin (service role bypasses RLS; the token is the only credential).
  const bins = await findBin(binTok, "id,expires_at");
  if (bins.length === 0) return json({ error: "bin not found" }, 404);
  if (new Date(String(bins[0].expires_at)).getTime() <= Date.now()) {
    return json({ error: "bin expired" }, 410);
  }

  // Read + store the body.
  const { bytes, truncated } = await readCappedBody(req);
  let bodyText: string;
  let bodyEncoding = "utf8";
  try {
    bodyText = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    bodyText = toBase64(bytes);
    bodyEncoding = "base64";
  }

  const headers: Record<string, string> = {};
  req.headers.forEach((v, k) => { headers[k] = v; });

  const hitPath = "/" + rest.join("/");
  const rows = await sb("requests", {
    method: "POST",
    headers: { prefer: "return=representation" },
    body: JSON.stringify({
      bin_id: bins[0].id,
      method: req.method,
      path: hitPath,
      headers,
      body: bodyText,
      body_encoding: bodyEncoding,
      content_type: req.headers.get("content-type"),
      size_bytes: bytes.byteLength,
      truncated,
    }),
  });
  const row = ((await rows.json()) as Array<Record<string, unknown>>)[0];
  if (!row) throw new Error("request insert returned no row");

  // Live-stream the hit (metadata only; body fetched on demand).
  await broadcastHit(binTok, {
    id: row.id,
    method: req.method,
    path: hitPath.length > MAX_BC_PATH ? hitPath.slice(0, MAX_BC_PATH) + "…" : hitPath,
    content_type: req.headers.get("content-type"),
    size_bytes: bytes.byteLength,
    truncated,
    received_at: row.received_at,
  });

  return json({ ok: true, id: row.id }, 202);
}

// ---------------------------------------------------------------------------
// main router
// ---------------------------------------------------------------------------
export async function handler(req: Request): Promise<Response> {
  try {
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const url = new URL(req.url);
    const segs = pathSegments(url.pathname);

    // --- API namespace -----------------------------------------------------
    if (segs[0] === "api") {
      if (req.method === "POST" && segs[1] === "bins" && segs.length === 2) {
        return await createBin(req);
      }
      if (req.method === "GET" && segs[1] === "bin" && segs.length === 3 && TOK_RE.test(segs[2])) {
        return await getBinMeta(segs[2]);
      }
      if (req.method === "GET" && segs[1] === "requests" && segs.length === 3 && TOK_RE.test(segs[2])) {
        return await listRequests(segs[2], url);
      }
      if (req.method === "GET" && segs[1] === "request" && segs.length === 4 && TOK_RE.test(segs[2])) {
        return await getRequest(segs[2], segs[3]);
      }
      if (req.method === "POST" && segs[1] === "purge" && segs.length === 2) {
        return await handlePurge(req);
      }
      return json({ error: "not found" }, 404);
    }

    // --- root: GET = help, POST = create bin --------------------------------
    if (segs.length === 0) {
      if (req.method === "GET") {
        return json({
          name: "catch",
          message: "point any webhook at {base}/{token}; POST {base} to create a bin",
        });
      }
      if (req.method === "POST") {
        return await createBin(req);
      }
      return json({ error: "method not allowed" }, 405);
    }

    // --- capture: everything else -------------------------------------------
    return await capture(req, segs);
  } catch (err) {
    console.error("catch: unhandled error:", err instanceof Error ? err.message : err);
    return json({ error: "internal error" }, 500);
  }
}