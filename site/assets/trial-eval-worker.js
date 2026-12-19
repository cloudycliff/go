// Runs the small KataGo ONNX network (b6c96) for the trial board. Classic worker so it can
// importScripts the UMD onnxruntime-web bundle. Downloads the runtime wasm and the model itself
// (with progress, percentage and resume) so a slow tablet connection can get through.

let session = null;

// Decoded sizes of the two immutable assets (the server sends them brotli-compressed, so the
// Content-Length header is the compressed size and cannot be used for a percentage). Update
// these when the model or onnxruntime is replaced; without a match the page falls back to MB.
const KNOWN_SIZE = {
  "ort-wasm-simd-threaded.wasm": 14848852,
  "b6-v1.onnx": 4133554,
};

// Partial downloads live here, keyed by URL, so a retry (or a reload) continues where it stopped.
const DB_NAME = "go-review-downloads";
const STORE = "files";
const SAVE_EVERY = 1024 * 1024; // persist a partial every 1 MB received

function idbOpen() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("no indexedDB"));
      return;
    }
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(key) {
  try {
    const db = await idbOpen();
    return await new Promise((resolve, reject) => {
      const req = db.transaction(STORE, "readonly").objectStore(STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

async function idbPut(key, bytes) {
  try {
    const db = await idbOpen();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).put(bytes, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } catch {
    /* resume is a convenience; without storage the download still starts over cleanly */
  }
}

async function idbDelete(key) {
  try {
    const db = await idbOpen();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    /* nothing to clean */
  }
}

function join(chunks, length) {
  const out = new Uint8Array(length);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

// Downloads a URL with progress and resume. Returns a Uint8Array of the decoded file.
// progress messages: {type:"progress", stage, loaded, total, resumed}.
async function fetchWithProgress(url, stage) {
  const name = url.split("/").pop();
  const known = KNOWN_SIZE[name] || 0;
  const saved = await idbGet(url);
  let partial = saved ? new Uint8Array(saved) : null;
  if (partial && partial.length === 0) partial = null;
  if (partial && known && partial.length >= known) {
    await idbDelete(url);
    return partial;
  }
  const have = partial ? partial.length : 0;

  const send = (loaded, total, resumed) =>
    self.postMessage({ type: "progress", stage, loaded, total, resumed: !!resumed });
  if (have > 0) send(have, known, true);

  let res;
  try {
    res = await fetch(url, have > 0 ? { headers: { Range: `bytes=${have}-` } } : undefined);
  } catch {
    throw new Error("网络连接失败，请检查网络后重试");
  }
  if (res.status === 416) {
    // The saved partial no longer fits the file: start over.
    await idbDelete(url);
    partial = null;
    return fetchWithProgress(url, stage);
  }
  if (!res.ok) throw new Error(`下载失败（${res.status}）`);

  const encoded = res.headers.get("content-encoding");
  const headerLen = Number(res.headers.get("content-length")) || 0;
  let total = known || (!encoded && headerLen) || 0;
  let chunks = [];
  let base = 0;
  let resumed = false;
  if (res.status === 206 && !encoded) {
    // Continue from the saved bytes; Content-Range says the full length: "bytes a-b/N".
    const m = /\/(\d+)\s*$/.exec(res.headers.get("content-range") || "");
    if (m) total = Number(m[1]);
    base = have;
    if (partial) chunks.push(partial);
    resumed = have > 0;
  } else if (partial) {
    // The server ignored the Range header (or sent an encoded body): start over.
    await idbDelete(url);
    partial = null;
  }
  let loaded = base;
  send(loaded, total, resumed);

  if (!res.body || !res.body.getReader) {
    const buf = new Uint8Array(await res.arrayBuffer());
    await idbDelete(url);
    send(buf.length, buf.length, false);
    return buf;
  }
  const reader = res.body.getReader();
  let sinceSave = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.length;
      sinceSave += value.length;
      // Total known: the buffer is exactly total bytes, so a partial is one cheap slice.
      if (sinceSave >= SAVE_EVERY) {
        sinceSave = 0;
        if (!total || loaded <= total) await idbPut(url, join(chunks, loaded));
      }
      send(loaded, total, resumed);
    }
  } catch {
    // The connection dropped mid-file: keep what arrived so 重试 continues from here.
    if (loaded > 0 && (!total || loaded <= total)) await idbPut(url, join(chunks, loaded));
    throw new Error("下载中断，已保存进度，点重试继续");
  }
  if (total && loaded !== total) {
    // The body ended early without an error: keep it for resume and report it.
    await idbPut(url, join(chunks, loaded));
    throw new Error("下载中断，已保存进度，点重试继续");
  }
  const out = join(chunks, loaded);
  await idbDelete(url);
  send(loaded, loaded, false);
  return out;
}

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === "init") {
      self.postMessage({ type: "progress", stage: "engine", loaded: 0, total: KNOWN_SIZE["ort-wasm-simd-threaded.wasm"] });
      importScripts(m.ortUrl);
      self.ort.env.wasm.wasmPaths = m.wasmBase;
      self.ort.env.wasm.numThreads = 1;
      self.ort.env.wasm.simd = true;
      const wasm = await fetchWithProgress(m.wasmBase + "ort-wasm-simd-threaded.wasm", "engine");
      self.ort.env.wasm.wasmBinary = wasm;
      const model = await fetchWithProgress(m.modelUrl, "model");
      self.postMessage({ type: "progress", stage: "start", loaded: 0, total: 0 });
      session = await self.ort.InferenceSession.create(model, { executionProviders: ["wasm"] });
      self.postMessage({ type: "ready" });
      return;
    }
    if (m.type === "eval") {
      const feeds = {
        InputSpatial: new self.ort.Tensor("float32", m.spatial, [1, 22, 19, 19]),
        InputGlobal: new self.ort.Tensor("float32", m.global, [1, 19, 1, 1]),
        InputMask: new self.ort.Tensor("float32", m.mask, [1, 1, 19, 19]),
      };
      const out = await session.run(feeds);
      const own = out.OutputOwnership.data;
      const policy = out.OutputPolicy.data;
      const pass = out.OutputPolicyPass.data[0];
      self.postMessage({ type: "result", id: m.id, own, policy, pass },
        [own.buffer, policy.buffer]);
    }
  } catch (err) {
    self.postMessage({ type: "error", id: m.id, message: String((err && err.message) || err) });
  }
};
