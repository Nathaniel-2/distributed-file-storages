// Repair logic: when a node is marked "down", every chunk that had a
// replica on that node needs a new replica somewhere healthy, copied
// from one of its surviving copies. This is the core "fault tolerance"
// behaviour of the system — it runs automatically, not on demand.

// deno-lint-ignore no-explicit-any
export async function repairChunksForNode(admin: any, downNodeId: string) {
  let repaired = 0;
  let unrecoverable = 0;

  // All locations that pointed at the now-down node and were previously usable
  const { data: staleLocations, error: staleErr } = await admin
    .from("chunk_locations")
    .select("id, chunk_id, storage_path")
    .eq("node_id", downNodeId)
    .in("status", ["healthy", "pending"]);

  if (staleErr) throw staleErr;
  if (!staleLocations || staleLocations.length === 0) {
    return { repaired, unrecoverable };
  }

  // Nodes that are currently healthy and can receive new replicas
  const { data: healthyNodes, error: nodesErr } = await admin
    .from("nodes")
    .select("id, bucket_name")
    .eq("status", "up");
  if (nodesErr) throw nodesErr;

  for (const loc of staleLocations) {
    // Mark the stale location as missing
    await admin.from("chunk_locations").update({ status: "missing" }).eq("id", loc.id);

    // Find a surviving healthy replica of this chunk to copy from
    const { data: survivors } = await admin
      .from("chunk_locations")
      .select("id, node_id, storage_path, nodes(bucket_name, status)")
      .eq("chunk_id", loc.chunk_id)
      .eq("status", "healthy");

    const survivor = (survivors || []).find(
      // deno-lint-ignore no-explicit-any
      (s: any) => s.nodes && s.nodes.status === "up",
    );

    if (!survivor) {
      // No healthy copy left anywhere — this chunk is genuinely at risk.
      // A real system would alert here; for the project, the dashboard
      // will surface this chunk as "unrecoverable".
      unrecoverable++;
      continue;
    }

    // Already-occupied nodes for this chunk, so we don't pick one that has it
    const { data: existingForChunk } = await admin
      .from("chunk_locations")
      .select("node_id")
      .eq("chunk_id", loc.chunk_id)
      .in("status", ["healthy", "pending"]);
    // deno-lint-ignore no-explicit-any
    const occupied = new Set((existingForChunk || []).map((r: any) => r.node_id));

    // deno-lint-ignore no-explicit-any
    const target = (healthyNodes || []).find((n: any) => !occupied.has(n.id));
    if (!target) {
      unrecoverable++;
      continue;
    }

    // Copy the bytes from the survivor's bucket into the target's bucket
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
