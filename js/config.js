// ============================================================================
// Catch v0 — frontend configuration
// ----------------------------------------------------------------------------
// Single source of truth for backend endpoints. The dashboard is fully
// static (GitHub Pages, no build step): the edge function base URL is public
// (bin tokens are the only credential for reads), and the only value that
// must be filled in by an operator is the anon/publishable key used for the
// Realtime WebSocket. Without it the dashboard still works — it degrades to
// manual refresh and shows a banner (see app.js).
// ============================================================================

export const CONFIG = {
  // Edge function "catch" — public routes, no auth headers needed.
  apiBase: "https://xkethwexhfvwyxwbjlpm.supabase.co/functions/v1/catch",

  // Supabase Realtime WebSocket (protocol v1.0.0, JSON frames).
  wsBase: "wss://xkethwexhfvwyxwbjlpm.supabase.co/realtime/v1/websocket",

  // Anon / publishable key — Supabase Dashboard -> Settings -> API.
  // This key is PUBLIC by design (it is shipped to every browser). Leave the
  // placeholder to run without live streaming; the UI will say so.
  anonKey: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InhrZXRod2V4aGZ2d3l4d2JqbHBtIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTc1MDY2MzksImV4cCI6MjExMzA4MjYzOX0.z6lHcUUJ2zgYseKhU-y6HsWfYEcCYEgTs62_tsvnxyE",

  // Realtime topic prefix — must match the edge function's TOPIC_PREFIX.
  topicPrefix: "catch-",
  bcEvent: "new_request",
};

export function hasRealtimeKey() {
  return CONFIG.anonKey && !CONFIG.anonKey.startsWith("PUT_");
}