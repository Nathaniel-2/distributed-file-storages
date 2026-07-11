import { supabase, callCoordinator, runHealthCheck } from "./supabaseClient.js";
import { sliceFile, sha256Hex, triggerDownload, formatBytes } from "./chunking.js";

const fileInput = document.getElementById("file-input");
const uploadBtn = document.getElementById("upload-btn");
const uploadStatus = document.getElementById("upload-status");
const progressBar = document.getElementById("progress-bar");
const progressWrap = document.getElementById("progress-wrap");
const nodesGrid = document.getElementById("nodes-grid");
const filesBody = document.getElementById("files-body");
const healthCheckBtn = document.getElementById("health-check-btn");
const healthCheckStatus = document.getElementById("health-check-status");

uploadBtn.addEventListener("click", () => handleUpload());
healthCheckBtn.addEventListener("click", () => handleHealthCheck());

async function handleUpload() {
  const file = fileInput.files[0];
  if (!file) {
    setStatus(uploadStatus, "Choose a file first.", "warn");
    return;
  }

  uploadBtn.disabled = true;
  progressWrap.hidden = false;
  setStatus(uploadStatus, `Splitting ${file.name} into chunks...`, "info");

  try {
    const chunks = sliceFile(file);
    const { file_id } = await callCoordinator("create-file", {
      filename: file.name,
      total_chunks: chunks.length,
      size_bytes: file.size,
    });

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const checksum = await sha256Hex(chunk);

      const { chunk_id, targets } = await callCoordinator("plan-chunk", {
        file_id,
        chunk_index: i,
        checksum,
        size_bytes: chunk.size,
      });

      for (const target of targets) {
        const { error } = await supabase.storage
          .from(target.bucket_name)
          .upload(target.storage_path, chunk, { upsert: true, contentType: "application/octet-stream" });
        if (error) throw new Error(`Upload to ${target.bucket_name} failed: ${error.message}`);
        await callCoordinator("confirm-chunk", { chunk_id, node_id: target.node_id });
      }

      const pct = Math.round(((i + 1) / chunks.length) * 100);
      progressBar.style.width = `${pct}%`;
      setStatus(uploadStatus, `Uploaded chunk ${i + 1} of ${chunks.length} (${pct}%)`, "info");
    }

    setStatus(uploadStatus, `${file.name} uploaded and replicated successfully.`, "success");
    fileInput.value = "";
    await loadFiles();
  } catch (err) {
    console.error(err);
    setStatus(uploadStatus, err.message, "error");
  } finally {
    uploadBtn.disabled = false;
    setTimeout(() => {
      progressWrap.hidden = true;
      progressBar.style.width = "0%";
    }, 1200);
  }
}

async function handleDownload(file_id, filename) {
  try {
    const { file, chunks } = await callCoordinator("get-manifest", { file_id });
    const parts = [];

    for (const chunk of chunks) {
      const { targets } = await callCoordinator("resolve-chunk", { chunk_id: chunk.id });

      let recovered = false;
      for (const target of targets) {
        const { data, error } = await supabase.storage.from(target.bucket_name).download(target.storage_path);
        if (error || !data) continue;

        const checksum = await sha256Hex(data);
        if (checksum !== chunk.checksum) continue; // corrupted or wrong copy, try next replica

        parts.push(data);
        recovered = true;
        break;
      }

      if (!recovered) {
        throw new Error(`Chunk ${chunk.chunk_index} could not be recovered from any healthy node.`);
      }
    }

    const blob = new Blob(parts);
    triggerDownload(file.filename || filename, blob);
  } catch (err) {
    console.error(err);
    alert(`Download failed: ${err.message}`);
  }
}

async function handleHealthCheck() {
  healthCheckBtn.disabled = true;
  setStatus(healthCheckStatus, "Pinging all nodes...", "info");
  try {
    const result = await runHealthCheck();
    const summary = result.results
      .map((r) => `${r.node}: ${r.status}${r.repair ? ` (repaired ${r.repair.repaired})` : ""}`)
      .join(", ");
    setStatus(healthCheckStatus, summary, "success");
    await loadNodes();
  } catch (err) {
    setStatus(healthCheckStatus, err.message, "error");
  } finally {
    healthCheckBtn.disabled = false;
  }
}

async function toggleNode(node, down) {
  try {
    await callCoordinator("toggle-node", { node_id: node.id, down });
    await loadNodes();
    await loadFiles();
  } catch (err) {
    alert(`Could not toggle node: ${err.message}`);
  }
}

async function loadNodes() {
  const { data: nodes, error } = await supabase.from("nodes").select("*").order("name");
  if (error) {
    // Only show the error if the grid is empty (first load failed).
    // On subsequent poll failures keep the last good render visible.
    if (!nodesGrid.hasChildNodes()) {
      nodesGrid.innerHTML = `<p class="error-text">nodes: ${error.message}</p>`;
    }
    console.warn("loadNodes poll error:", error.message);
    return;
  }

  nodesGrid.innerHTML = "";
  for (const node of nodes) {
    const card = document.createElement("div");
    card.className = "node-card";
    card.innerHTML = `
      <div class="node-card-top">
        <span class="node-name">${node.name}</span>
        <span class="badge ${node.status === "up" ? "badge-up" : "badge-down"}">${node.status}</span>
      </div>
      <p class="node-bucket">${node.bucket_name}</p>
      <button class="btn btn-small ${node.status === "up" ? "btn-danger" : "btn-primary"}" data-id="${node.id}">
        ${node.status === "up" ? "Simulate failure" : "Restore node"}
      </button>
    `;
    card.querySelector("button").addEventListener("click", () => toggleNode(node, node.status === "up"));
    nodesGrid.appendChild(card);
  }
}

async function loadFiles() {
  const { data: files, error } = await supabase
    .from("files")
    .select("*")
    .order("created_at", { ascending: false });
  if (error) {
    filesBody.innerHTML = `<tr><td colspan="4" class="error-text">${error.message}</td></tr>`;
    return;
  }

  if (!files || files.length === 0) {
    filesBody.innerHTML = `<tr><td colspan="4" class="muted">No files uploaded yet.</td></tr>`;
    return;
  }

  filesBody.innerHTML = "";
  for (const file of files) {
    const row = document.createElement("tr");
    row.innerHTML = `
      <td>${file.filename}</td>
      <td>${formatBytes(file.size_bytes)}</td>
      <td><span class="badge ${file.status === "complete" ? "badge-up" : "badge-pending"}">${file.status}</span></td>
      <td>${file.status === "complete" ? '<button class="btn btn-small btn-primary">Download</button>' : "-"}</td>
    `;
    const btn = row.querySelector("button");
    if (btn) btn.addEventListener("click", () => handleDownload(file.id, file.filename));
    filesBody.appendChild(row);
  }
}

function setStatus(el, message, kind) {
  el.textContent = message;
  el.className = `status-text status-${kind}`;
}

loadNodes();
loadFiles();

// Poll every 8 s but silently swallow errors so stale-but-correct
// data stays visible if a transient permission hiccup occurs.
setInterval(async () => {
  try { await loadNodes(); } catch (_) { /* ignore */ }
}, 8000);
