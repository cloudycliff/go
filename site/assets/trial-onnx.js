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

function startWorker() {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./trial-eval-worker.js", import.meta.url));
    worker.onmessage = (e) => {
      const m = e.data;
      if (m.type === "ready") { resolve(worker); return; }
      if (m.type === "error") { reject(new Error(m.message)); return; }
      const job = pending.get(m.id);
      if (job) { pending.delete(m.id); job.resolve({ own: m.own, policy: m.policy }); }
    };
    worker.onerror = (e) => reject(new Error(e.message || "worker error"));
    worker.postMessage({
      type: "init",
      ortUrl: new URL("../vendor/ort/1.31.1/ort.wasm.min.js", import.meta.url).href,
      wasmPath: new URL("../vendor/ort/1.31.1/", import.meta.url).href,
      modelUrl: new URL("../models/b6-v1.onnx", import.meta.url).href,
    });
  });
}

async function getWorker() {
  if (!workerPromise) {
    workerPromise = startWorker().catch((err) => { workerPromise = null; throw err; });
  }
  const worker = await workerPromise;
  ready = true;
  return worker;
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
  const id = ++seq;
  const reply = await new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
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
