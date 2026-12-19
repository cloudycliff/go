// Runs the small KataGo ONNX network (b6c96) for the trial board. Classic worker so it can
// importScripts the UMD onnxruntime-web bundle. Downloads the runtime wasm and the model itself
// (with progress) so the page can show what is happening on a slow tablet connection.

let session = null;

// Fetches a URL and posts {type:"progress", stage, loaded, total} while the bytes arrive.
// `total` comes from content-length, which may be the compressed size when the server sends
// brotli/gzip; `loaded` counts decoded bytes, so the page shows MB rather than a percentage.
async function fetchWithProgress(url, stage) {
  let res;
  try {
    res = await fetch(url);
  } catch {
    throw new Error("网络连接失败，请检查网络后重试");
  }
  if (!res.ok) throw new Error(`下载失败（${res.status}）`);
  const total = Number(res.headers.get("content-length")) || 0;
  const progress = (loaded) => self.postMessage({ type: "progress", stage, loaded, total });
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    progress(buf.length);
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    progress(loaded);
  }
  const out = new Uint8Array(loaded);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === "init") {
      self.postMessage({ type: "progress", stage: "engine", loaded: 0, total: 0 });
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
