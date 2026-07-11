// Use a CDN ESM build so Deno/Supabase bundler can fetch the module
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

// Service role key bypasses RLS — this client is only ever used
// inside Edge Functions (server-side), never shipped to the browser.
export function getAdminClient() {
  const url = Deno.env.get("SUPABASE_URL")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  return createClient(url, serviceKey);
}

export const REPLICATION_FACTOR = 2;
