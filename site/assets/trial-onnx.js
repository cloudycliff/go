// Browser-side evaluation for the "看形势" button: featurize a trial position and run the small
// KataGo network (b6c96, exported by `katago dumponnx`) with onnxruntime-web in a Worker.

import { Position } from "./board.js";
import { rankPolicy } from "./trial-policy.js";

const SIDE = 19;
const OWN_LETTERS = "abcdefghijklmnopqrs";

// ONNX output is pre-tanh and scaled down by 8 (scale8 compensation folded into the graph).
const OWN_SCALE = 8;

function replayTrial(game, baseMove, moves) {
  const pos = Position.setup(game.board, game.setup);
  let captured = [];
  for (let i = 0; i < baseMove; i++) {
    const [color, point] = game.moves[i];
    captured = pos.play(color, point || null);
  }
  for (const m of moves) captured = pos.play(m.color, m.point || null);
  return { pos, captured };
}

function koPoint(pos, lastPoint, captured) {
  if (!lastPoint || captured.length !== 1) return null;
  const { stones, libs } = pos.group(lastPoint);
  return stones.size > 0 && libs.size === 1 && libs.has(captured[0]) ? captured[0] : null;
}

function komiWave(area, selfKomi) {
  const floor = area % 2 === 0
    ? Math.floor(selfKomi / 2) * 2
    : Math.floor((selfKomi - 1) / 2) * 2 + 1;
  const delta = Math.max(0, Math.min(2, selfKomi - floor));
  if (delta < 0.5) return delta;
  if (delta < 1.5) return 1 - delta;
  return delta - 2;
}

function featurize(game, pos, side, history, ko) {
  const size = game.board;
  const spatial = new Float32Array(22 * SIDE * SIDE);
  const mask = new Float32Array(SIDE * SIDE);
  const global = new Float32Array(19);
  const at = (plane, x, y) => plane * SIDE * SIDE + y * SIDE + x;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      mask[y * SIDE + x] = 1;
      spatial[at(0, x, y)] = 1; // on board
    }
  }

  const seen = new Set();
  for (const [point, color] of pos.stones) {
    if (seen.has(point)) continue;
    const { stones, libs } = pos.group(point);
    const n = Math.min(3, libs.size);
    for (const q of stones) {
      seen.add(q);
      const x = q.charCodeAt(0) - 97;
      const y = q.charCodeAt(1) - 97;
      spatial[at(color === side ? 1 : 2, x, y)] = 1;
      if (n === 1) spatial[at(3, x, y)] = 1;
      else if (n === 2) spatial[at(4, x, y)] = 1;
      else if (n === 3) spatial[at(5, x, y)] = 1;
    }
  }

  if (ko) spatial[at(6, ko.charCodeAt(0) - 97, ko.charCodeAt(1) - 97)] = 1;

  for (let k = 0; k < 5 && k < history.length; k++) {
    const [color, point] = history[history.length - 1 - k];
    if (!point) global[k] = 1;
    else spatial[at(9 + k, point.charCodeAt(0) - 97, point.charCodeAt(1) - 97)] = 1;
  }

  const selfKomi = side === "W" ? game.komi : -game.komi;
  global[5] = selfKomi / 20;
  global[9] = game.rules === "japanese" ? 1 : 0;
  global[18] = komiWave(size * size, selfKomi);
  return { spatial, global, mask };
}

function toTerritory(own) {
  let out = "";
  for (let i = 0; i < own.length; i++) {
    const v = Math.max(-1, Math.min(1, own[i]));
    out += OWN_LETTERS[Math.round(v * 9) + 9];
  }
  return out;
}

let workerPromise = null;
let ready = false;
let seq = 0;
const pending = new Map();
const cache = new Map();
const listeners = new Set();

// A stalled download (no progress for STALL_MS), a load that never finishes (LOAD_MS), or a
// single evaluation that hangs (EVAL_MS) all end in an error the page can show and retry. The
// stall timer is what catches a dead connection; the total limit is deliberately generous for
// slow connections (20 MB over a few hundred KB/s), and a dropped download resumes on 重试.
const STALL_MS = 60000;
const LOAD_MS = 1200000;
const EVAL_MS = 90000;

// The page listens for {stage, loaded, total}: stages are "engine" (runtime wasm download),
// "model" (network download), "start" (session created) and "compute" (one forward pass).
export function onProgress(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emit(event) {
  for (const fn of listeners) {
    try { fn(event); } catch { /* a broken listener must not stop loading */ }
  }
}

function rejectPending(error) {
  for (const job of pending.values()) job.reject(error);
  pending.clear();
}

// Drops the worker and lets the next call start from scratch (used after any error).
function reset() {
  ready = false;
  workerPromise = null;
  if (boot) {
    clearTimeout(boot.stall);
    clearTimeout(boot.total);
    try { boot.worker.terminate(); } catch { /* already gone */ }
    boot = null;
  }
  rejectPending(new Error("AI 引擎已重置，请重试"));
}

let boot = null;

function startWorker() {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./trial-eval-worker.js", import.meta.url));
    const state = { worker, done: false, stall: null, total: null };
    boot = state;
    const fail = (message) => {
      if (state.done) return;
      state.done = true;
      clearTimeout(state.stall);
      clearTimeout(state.total);
      reject(new Error(message));
      reset();
    };
    const bump = () => {
      clearTimeout(state.stall);
      state.stall = setTimeout(() => fail("下载太久没有进展，请检查网络后重试"), STALL_MS);
    };
    bump();
    state.total = setTimeout(() => fail("加载 AI 超时，请检查网络后重试"), LOAD_MS);
    worker.onmessage = (e) => {
      const m = e.data;
      if (m.type === "progress") {
        if (!state.done) bump();
        emit({ stage: m.stage, loaded: m.loaded, total: m.total, resumed: !!m.resumed });
        return;
      }
      if (m.type === "ready") {
        if (state.done) return;
        state.done = true;
        clearTimeout(state.stall);
        clearTimeout(state.total);
        ready = true;
        resolve(worker);
        return;
      }
      if (m.type === "error") {
        const err = new Error(m.message || "AI 引擎出错");
        if (state.done) {
          // Failed after the worker was ready: reject the waiting evaluation, then reset so
          // the next press of the button loads a fresh worker.
          rejectPending(err);
          reset();
        } else {
          fail(err.message);
        }
        return;
      }
      const job = pending.get(m.id);
      if (job) {
        pending.delete(m.id);
        job.resolve({ own: m.own, policy: m.policy });
      }
    };
    worker.onerror = (e) => {
      const message = (e && e.message) || "AI 引擎脚本加载失败";
      if (state.done) {
        rejectPending(new Error(message));
        reset();
      } else {
        fail(message);
      }
    };
    worker.onmessageerror = () => {
      if (state.done) {
        rejectPending(new Error("AI 引擎消息出错"));
        reset();
      } else {
        fail("AI 引擎消息出错");
      }
    };
    worker.postMessage({
      type: "init",
      ortUrl: new URL("../vendor/ort/1.31.1/ort.wasm.min.js", import.meta.url).href,
      wasmBase: new URL("../vendor/ort/1.31.1/", import.meta.url).href,
      modelUrl: new URL("../models/b6-v1.onnx", import.meta.url).href,
    });
  });
}

async function getWorker() {
  if (!workerPromise) {
    workerPromise = startWorker().catch((err) => {
      workerPromise = null;
      ready = false;
      throw err;
    });
  }
  return workerPromise;
}

export function isReady() {
  return ready;
}

// Starts loading the worker, onnxruntime and the model without blocking the page. Called while the
// page is idle, and skipped when the connection asks us to save data or is slow.
export function prefetch() {
  if (typeof navigator === "undefined" || navigator.onLine === false) return;
  const conn = navigator.connection;
  if (conn && (conn.saveData || /(^|-)2g$|^3g$/.test(conn.effectiveType || ""))) return;
  getWorker().catch(() => {});
}

// Returns the 361-letter territory string for the trial position (a..s, j = nobody).
export async function evaluate(options) {
  const raw = await evaluateRaw(options);
  return toTerritory(raw.own);
}

// The points the network likes most here (its policy head, one forward pass). Not a searched
// best move: the page labels it an estimate. `isLegal` filters occupied, suicide and ko points.
export async function suggestions({ game, baseMove, moves, side, isLegal, count = 3 }) {
  const raw = await evaluateRaw({ game, baseMove, moves, side });
  return rankPolicy(raw.policy, SIDE, isLegal, count);
}

async function evaluateRaw({ game, baseMove, moves, side }) {
  const key = `${baseMove}|${side}|${moves.map((m) => m.color + (m.point || "-")).join(",")}`;
  if (cache.has(key)) return cache.get(key);

  const { pos, captured } = replayTrial(game, baseMove, moves);
  const last = moves.length ? moves[moves.length - 1].point : (game.moves[baseMove - 1]?.[1] || "");
  const ko = koPoint(pos, last || null, captured);
  const history = game.moves.slice(0, baseMove)
    .concat(moves.map((m) => [m.color, m.point || ""]));
  const { spatial, global, mask } = featurize(game, pos, side, history, ko);

  const worker = await getWorker();
  emit({ stage: "compute", loaded: 0, total: 0 });
  const id = ++seq;
  const reply = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error("计算超时，请再试一次"));
    }, EVAL_MS);
    pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (err) => { clearTimeout(timer); reject(err); },
    });
    worker.postMessage({ type: "eval", id, spatial, global, mask },
      [spatial.buffer, global.buffer, mask.buffer]);
  });

  const sign = side === "B" ? 1 : -1;
  const own = new Float32Array(reply.own.length);
  for (let i = 0; i < reply.own.length; i++) own[i] = sign * Math.tanh(OWN_SCALE * reply.own[i]);
  const result = { own, policy: reply.policy };
  cache.set(key, result);
  return result;
}
