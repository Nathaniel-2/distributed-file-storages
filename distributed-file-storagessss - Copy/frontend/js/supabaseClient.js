
const isLocalhost = window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1";

export const SUPABASE_URL = isLocalhost ? "http://localhost:54321" : "https://hlxajzorwswezchdpwxw.supabase.co";
export const SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImhseGFqem9yd3N3ZXpjaGRwd3h3Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODIzMzQxMTksImV4cCI6MjA5NzkxMDExOX0.dMTv3WmRxvF5p3PC1RZFUUVO6N6c6qFbU_MlKJrE-b0";

// Base URL for the Edge Functions deployed from /backend/functions
export const FUNCTIONS_BASE = (function() {
  // Allow overriding via a global set by a local dev server or an env-injected value
  try {
    const fromEnv = (window.__ENV && window.__ENV.FUNCTIONS_BASE) || null;
    if (fromEnv) return fromEnv;
  } catch (e) {}
  return isLocalhost ? "http://localhost:54321/functions/v1" : `${SUPABASE_URL}/functions/v1`;
})();

// Loaded globally from the supabase-js UMD script tag in index.html
export const supabase = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

export async function callCoordinator(action, payload = {}) {
  const res = await fetch(`${FUNCTIONS_BASE}/coordinator`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
    },
    body: JSON.stringify({ action, ...payload }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Coordinator request failed");
  return data;
}

export async function runHealthCheck() {
  const res = await fetch(`${FUNCTIONS_BASE}/health-check`, {
    method: "POST",
    headers: { Authorization: `Bearer ${SUPABASE_ANON_KEY}` },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Health check failed");
  return data;
}
