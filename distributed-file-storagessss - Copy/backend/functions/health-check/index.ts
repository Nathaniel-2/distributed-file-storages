// Health-check Edge Function
// Deploy with: supabase functions deploy health-check
//
// Run this on a schedule (pg_cron, see schema.sql) or trigger it
// manually from the dashboard. For each node it tries a cheap
// storage call to see if the bucket is reachable. If a node that
// was "up" is now unreachable, or was manually marked down via
// toggle-node, it gets repaired: chunks get re-replicated to a
// healthy node.

// Inlined helpers so this file is self-contained for pasting into
// the Edge Function editor.
// Use a CDN ESM build so the bundler can fetch the module.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

function getAdminClient() {
  const url = Deno.env.get("SUPABASE_URL")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  return createClient(url, serviceKey);
}

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};

function handleOptions(req: Request): Response | null {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  return null;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

// Repair logic inlined
async function repairChunksForNode(admin: any, downNodeId: string) {
  let repaired = 0;
  let unrecoverable = 0;

  const { data: staleLocations, error: staleErr } = await admin
    .from("chunk_locations")
    .select("id, chunk_id, storage_path")
    .eq("node_id", downNodeId)
    .in("status", ["healthy", "pending"]);

  if (staleErr) throw staleErr;
  if (!staleLocations || staleLocations.length === 0) {
    return { repaired, unrecoverable };
  }

  const { data: healthyNodes, error: nodesErr } = await admin
    .from("nodes")
    .select("id, bucket_name")
    .eq("status", "up");
  if (nodesErr) throw nodesErr;

  for (const loc of staleLocations) {
    await admin.from("chunk_locations").update({ status: "missing" }).eq("id", loc.id);

    const { data: survivors } = await admin
      .from("chunk_locations")
      .select("id, node_id, storage_path, nodes(bucket_name, status)")
      .eq("chunk_id", loc.chunk_id)
      .eq("status", "healthy");

    const survivor = (survivors || []).find((s: any) => s.nodes && s.nodes.status === "up");

    if (!survivor) {
      unrecoverable++;
      continue;
    }

    const { data: existingForChunk } = await admin
      .from("chunk_locations")
      .select("node_id")
      .eq("chunk_id", loc.chunk_id)
      .in("status", ["healthy", "pending"]);
    const occupied = new Set((existingForChunk || []).map((r: any) => r.node_id));

    const target = (healthyNodes || []).find((n: any) => !occupied.has(n.id));
    if (!target) {
      unrecoverable++;
      continue;
    }

    const { data: bytes, error: downloadErr } = await admin.storage
      .from(survivor.nodes.bucket_name)
      .download(survivor.storage_path);

    if (downloadErr || !bytes) {
      unrecoverable++;
      continue;
    }

    const { error: uploadErr } = await admin.storage
      .from(target.bucket_name)
      .upload(loc.storage_path, bytes, { upsert: true });

    if (uploadErr) {
      unrecoverable++;
      continue;
    }

    await admin.from("chunk_locations").insert({
      chunk_id: loc.chunk_id,
      node_id: target.id,
      storage_path: loc.storage_path,
      status: "healthy",
    });

    repaired++;
  }

  return { repaired, unrecoverable };
}

Deno.serve(async (req: Request) => {
  const preflight = handleOptions(req);
  if (preflight) return preflight;

  try {
    const admin = getAdminClient();
    const { data: nodes, error } = await admin.from("nodes").select("*");
    if (error) return json({ error: error.message }, 500);

    const results = [];

    // deno-lint-ignore no-explicit-any
    for (const node of nodes as any[]) {
      // A manually "killed" node stays down regardless of real reachability —
      // this is what lets you demo a failure on purpose.
      if (node.simulated_down) {
        results.push({ node: node.name, status: "down", reason: "simulated" });
        continue;
      }

      let reachable = true;
      try {
        const { error: listErr } = await admin.storage.from(node.bucket_name).list("", { limit: 1 });
        if (listErr) reachable = false;
      } catch {
        reachable = false;
      }

      const wasUp = node.status === "up";
      const newStatus = reachable ? "up" : "down";

      await admin
        .from("nodes")
        .update({ status: newStatus, last_heartbeat: new Date().toISOString() })
        .eq("id", node.id);

      // Node just went down for real (not simulated) -> repair now
      if (wasUp && !reachable) {
        const repair = await repairChunksForNode(admin, node.id);
        results.push({ node: node.name, status: newStatus, repair });
      } else {
        results.push({ node: node.name, status: newStatus });
      }
    }

    return json({ checked_at: new Date().toISOString(), results });
  } catch (err) {
    console.error(err);
    return json({ error: String(err?.message ?? err) }, 500);
  }
});
