// Coordinator Edge Function
// Deploy with: supabase functions deploy coordinator
//
// This is the brain of the system. The frontend never talks to
// storage buckets without first asking this function where to put
// or find a chunk. All actions are POSTed with a JSON body shaped
// like: { action: "...", ...payload }

// Inlined helpers so this file is self-contained for pasting into
// the Edge Function editor.
// Use a CDN ESM build so the bundler can fetch the module.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

function getAdminClient() {
  const url = Deno.env.get("SUPABASE_URL")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  return createClient(url, serviceKey);
}

const REPLICATION_FACTOR = 2;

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
    const body = await req.json();
    const { action } = body;
    const admin = getAdminClient();

    switch (action) {
      case "create-file":
        return await createFile(admin, body);
      case "plan-chunk":
        return await planChunk(admin, body);
      case "confirm-chunk":
        return await confirmChunk(admin, body);
      case "get-manifest":
        return await getManifest(admin, body);
      case "resolve-chunk":
        return await resolveChunk(admin, body);
      case "toggle-node":
        return await toggleNode(admin, body);
      default:
        return json({ error: `Unknown action: ${action}` }, 400);
    }
  } catch (err) {
    console.error(err);
    return json({ error: String(err?.message ?? err) }, 500);
  }
});

// deno-lint-ignore no-explicit-any
async function createFile(admin: any, body: any) {
  const { filename, total_chunks, size_bytes } = body;
  if (!filename || !total_chunks) {
    return json({ error: "filename and total_chunks are required" }, 400);
  }
  const { data, error } = await admin
    .from("files")
    .insert({ filename, total_chunks, size_bytes: size_bytes ?? 0 })
    .select()
    .single();
  if (error) return json({ error: error.message }, 500);
  return json({ file_id: data.id });
}

// deno-lint-ignore no-explicit-any
async function planChunk(admin: any, body: any) {
  const { file_id, chunk_index, checksum, size_bytes } = body;
  if (!file_id || chunk_index === undefined || !checksum) {
    return json({ error: "file_id, chunk_index and checksum are required" }, 400);
  }

  // Upsert so retries of the same chunk don't create duplicates
  const { data: chunk, error: chunkErr } = await admin
    .from("chunks")
    .upsert(
      { file_id, chunk_index, checksum, size_bytes: size_bytes ?? 0 },
      { onConflict: "file_id,chunk_index" },
    )
    .select()
    .single();
  if (chunkErr) return json({ error: chunkErr.message }, 500);

  // Pick healthy nodes to host this chunk (replication factor 2 of 3)
  const { data: healthyNodes, error: nodesErr } = await admin
    .from("nodes")
    .select("id, bucket_name")
    .eq("status", "up")
    .limit(REPLICATION_FACTOR);
  if (nodesErr) return json({ error: nodesErr.message }, 500);
  if (!healthyNodes || healthyNodes.length === 0) {
    return json({ error: "No healthy storage nodes are available right now" }, 503);
  }

  const storagePath = `${file_id}/${chunk_index}`;
  const targets = [];
  // deno-lint-ignore no-explicit-any
  for (const node of healthyNodes as any[]) {
    await admin.from("chunk_locations").upsert(
      { chunk_id: chunk.id, node_id: node.id, storage_path: storagePath, status: "pending" },
      { onConflict: "chunk_id,node_id" },
    );
    targets.push({ node_id: node.id, bucket_name: node.bucket_name, storage_path: storagePath });
  }

  return json({ chunk_id: chunk.id, targets });
}

// deno-lint-ignore no-explicit-any
async function confirmChunk(admin: any, body: any) {
  const { chunk_id, node_id } = body;
  if (!chunk_id || !node_id) return json({ error: "chunk_id and node_id are required" }, 400);

  const { error } = await admin
    .from("chunk_locations")
    .update({ status: "healthy" })
    .eq("chunk_id", chunk_id)
    .eq("node_id", node_id);
  if (error) return json({ error: error.message }, 500);

  // Check whether the whole file is now fully uploaded
  const { data: chunkRow } = await admin.from("chunks").select("file_id").eq("id", chunk_id).single();
  if (chunkRow) {
    const { data: file } = await admin.from("files").select("total_chunks").eq("id", chunkRow.file_id).single();
    const { data: allChunks } = await admin
      .from("chunks")
      .select("id, chunk_locations(status)")
      .eq("file_id", chunkRow.file_id);

    const allHaveHealthyReplica =
      file &&
      allChunks &&
      allChunks.length === file.total_chunks &&
      // deno-lint-ignore no-explicit-any
      allChunks.every((c: any) => (c.chunk_locations || []).some((l: any) => l.status === "healthy"));

    if (allHaveHealthyReplica) {
      await admin.from("files").update({ status: "complete" }).eq("id", chunkRow.file_id);
    }
  }

  return json({ ok: true });
}

// deno-lint-ignore no-explicit-any
async function getManifest(admin: any, body: any) {
  const { file_id } = body;
  if (!file_id) return json({ error: "file_id is required" }, 400);

  const { data: file, error: fileErr } = await admin.from("files").select("*").eq("id", file_id).single();
  if (fileErr) return json({ error: fileErr.message }, 404);

  const { data: chunks, error: chunksErr } = await admin
    .from("chunks")
    .select("id, chunk_index, checksum, size_bytes")
    .eq("file_id", file_id)
    .order("chunk_index", { ascending: true });
  if (chunksErr) return json({ error: chunksErr.message }, 500);

  return json({ file, chunks });
}

// deno-lint-ignore no-explicit-any
async function resolveChunk(admin: any, body: any) {
  const { chunk_id } = body;
  if (!chunk_id) return json({ error: "chunk_id is required" }, 400);

  const { data: locations, error } = await admin
    .from("chunk_locations")
    .select("storage_path, status, nodes(id, bucket_name, status)")
    .eq("chunk_id", chunk_id)
    .eq("status", "healthy");
  if (error) return json({ error: error.message }, 500);

  const targets = (locations || [])
    // deno-lint-ignore no-explicit-any
    .filter((l: any) => l.nodes && l.nodes.status === "up")
    // deno-lint-ignore no-explicit-any
    .map((l: any) => ({ bucket_name: l.nodes.bucket_name, storage_path: l.storage_path }));

  if (targets.length === 0) {
    return json({ error: "No healthy replica available for this chunk" }, 503);
  }
  return json({ targets });
}

// Admin/demo action: simulate a node failure (or recovery) without
// waiting for the health-check cron. Triggers repair immediately so
// you can show fault tolerance live during your defense.
// deno-lint-ignore no-explicit-any
async function toggleNode(admin: any, body: any) {
  const { node_id, down } = body;
  if (!node_id || down === undefined) return json({ error: "node_id and down are required" }, 400);

  const { error } = await admin
    .from("nodes")
    .update({
      simulated_down: down,
      status: down ? "down" : "up",
      last_heartbeat: new Date().toISOString(),
    })
    .eq("id", node_id);
  if (error) return json({ error: error.message }, 500);

  let repairResult = null;
  if (down) {
    repairResult = await repairChunksForNode(admin, node_id);
  }

  return json({ ok: true, repair: repairResult });
}
