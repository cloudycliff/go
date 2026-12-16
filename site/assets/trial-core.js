// "试下" free play: the child plays both colours from a position, with the usual rules checked.
// No engine and no DOM here, so it runs under `node --test`.

import { positionAt } from "./board.js";

// Reason codes; the page turns them into Chinese.
export const REASON = {
  offboard: "offboard",
  occupied: "occupied",
  suicide: "suicide",
  ko: "ko",
};

// The colour that is to move at `baseMove`, taken from the record like the rest of the page does.
function firstColor(game, baseMove) {
  if (baseMove < game.moves.length) return game.moves[baseMove][0];
  if (game.moves.length) return game.moves[game.moves.length - 1][0] === "B" ? "W" : "B";
  // A handicap game with the setup stones but no recorded moves has White to move.
  return game.handicap > 0 ? "W" : "B";
}

// Points of every stone, sorted; two equal strings mean the same board.
function signature(position) {
  const parts = [];
  for (const [point, color] of position.stones) parts.push(point + color);
  return parts.sort().join("");
}

export function createTrial(game, baseMove) {
  const base = positionAt(game, baseMove);
  const color = firstColor(game, baseMove);
  return {
    size: game.board,
    baseMove,
    base,
    firstColor: color,
    positions: [base],
    moves: [],
    color,
    last: null,
    captured: [],
  };
}

export function positionOf(trial) {
  return trial.positions[trial.positions.length - 1];
}

export function sideToMove(trial) {
  return trial.color;
}

// Checks a move without changing the trial; returns {reason} or {next, captured}.
function simulate(trial, point) {
  if (!point || point.length !== 2) return { reason: REASON.offboard };
  const x = point.charCodeAt(0) - 97;
  const y = point.charCodeAt(1) - 97;
  if (x < 0 || y < 0 || x >= trial.size || y >= trial.size) return { reason: REASON.offboard };

  const current = positionOf(trial);
  if (current.stones.has(point)) return { reason: REASON.occupied };

  const next = current.copy();
  const captured = next.play(trial.color, point);
  // Position.play removes a suicidal group, so the played stone being gone means no liberties.
  if (!next.stones.has(point)) return { reason: REASON.suicide };

  // Simple ko: the result may not be the position of two plies ago.
  const played = trial.moves.length;
  if (played >= 1 && signature(next) === signature(trial.positions[played - 1])) {
    return { reason: REASON.ko };
  }
  return { next, captured };
}

// Whether `point` can be played right now, without touching the trial (for hints from the model).
export function canPlay(trial, point) {
  return !simulate(trial, point).reason;
}

// Returns {ok: true, captured} or {ok: false, reason} without touching the trial on a refusal.
export function tryPlay(trial, point) {
  const sim = simulate(trial, point);
  if (sim.reason) return { ok: false, reason: sim.reason };

  trial.moves.push({ color: trial.color, point });
  trial.positions.push(sim.next);
  trial.last = point;
  trial.captured = sim.captured;
  trial.color = trial.color === "B" ? "W" : "B";
  return { ok: true, captured: sim.captured };
}

export function passMove(trial) {
  const current = positionOf(trial);
  trial.moves.push({ color: trial.color, point: "" });
  trial.positions.push(current.copy());
  trial.last = null;
  trial.captured = [];
  trial.color = trial.color === "B" ? "W" : "B";
}

// Removes the last trial move (or pass). Returns false when there is nothing to undo.
export function undo(trial) {
  if (!trial.moves.length) return false;
  trial.moves.pop();
  trial.positions.pop();
  trial.color = trial.color === "B" ? "W" : "B";
  const last = trial.moves[trial.moves.length - 1];
  trial.last = last && last.point ? last.point : null;
  trial.captured = [];
  return true;
}

export function resetTrial(trial) {
  trial.moves = [];
  trial.positions = [trial.base];
  trial.color = trial.firstColor;
  trial.last = null;
  trial.captured = [];
}
