// Runs the small KataGo ONNX network (b6c96) for the trial board. Classic worker so it can
// importScripts the UMD onnxruntime-web bundle.

let session = null;

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === "init") {
      importScripts(m.ortUrl);
      self.ort.env.wasm.wasmPaths = m.wasmPath;
      self.ort.env.wasm.numThreads = 1;
      self.ort.env.wasm.simd = true;
      session = await self.ort.InferenceSession.create(m.modelUrl, { executionProviders: ["wasm"] });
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
    self.postMessage({ type: "error", message: String((err && err.message) || err) });
  }
};
