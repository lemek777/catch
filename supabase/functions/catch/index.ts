// Catch v0 — Supabase Edge Function entrypoint.
// Logic lives in handler.ts so it can be unit-tested with Deno.test.
import { handler } from "./handler.ts";

Deno.serve(handler);