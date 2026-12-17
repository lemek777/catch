// ============================================================================
// Catch v0 — API client
// ----------------------------------------------------------------------------
// Thin fetch wrapper around the "catch" edge function's public routes.
// No auth headers: bin tokens in the path are the credential (the function
// enforces token scoping via token-scoped SQL RPCs).
// ============================================================================

import { CONFIG } from "./config.js";

async function call(path, init = {}) {
  let res;
  try {
    res = await fetch(`${CONFIG.apiBase}${path}`, init);
  } catch (err) {
    throw new ApiError("network", `Could not reach the Catch API (${err.message}). Check your connection and try again.`);
  }
  let body = null;
  try {
    body = await res.json();
  } catch {
    /* non-JSON response */
  }
  if (!res.ok) {
    const msg = body && body.error ? body.error : `Request failed (${res.status})`;
    const kind = res.status === 404 ? "notfound" : res.status === 410 ? "expired" : "server";
    throw new ApiError(kind, msg, res.status);
  }
  return body;
}

export class ApiError extends Error {
  constructor(kind, message, status = 0) {
    super(message);
    this.kind = kind; // network | notfound | expired | server
    this.status = status;
  }
}

/** Create a bin. `opts`: { label?: string, ttl_hours?: number } */
export function createBin(opts = {}) {
  return call("", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(opts),
  });
}

/** Bin metadata: { token, label, expires_at, created_at } */
export function getBin(token) {
  return call(`/api/bin/${encodeURIComponent(token)}`);
}

/** Hit list (metadata only, newest first): { requests: [...] } */
export function listRequests(token, { limit = 100, beforeId = null } = {}) {
  const qs = new URLSearchParams({ limit: String(limit) });
  if (beforeId != null) qs.set("before_id", String(beforeId));
  return call(`/api/requests/${encodeURIComponent(token)}?${qs.toString()}`);
}

/** One full request incl. headers + body: { request: {...} } */
export function getRequest(token, id) {
  return call(`/api/request/${encodeURIComponent(token)}/${encodeURIComponent(id)}`);
}