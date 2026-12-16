// Logic of the "试下" free-play board, without a DOM: run with `node --test tests/js`.

import test from "node:test";
import assert from "node:assert/strict";
import {
  createTrial, positionOf, sideToMove, tryPlay, passMove, undo, resetTrial,
} from "../../site/assets/trial-core.js";

// SGF point from x (column) and y (row), both 0-based.
const P = (x, y) => String.fromCharCode(97 + x) + String.fromCharCode(97 + y);
const EE = P(4, 4);

function makeGame({ setup = {}, moves = [], handicap = 0 } = {}) {
  return { board: 9, komi: 6.5, rules: "Chinese", handicap, setup, moves };
}

test("starts at the given position with the side that is to move", () => {
  const game = makeGame({ moves: [["B", EE]] });
  const trial = createTrial(game, 1);
  assert.equal(positionOf(trial).stones.get(EE), "B");
  assert.equal(sideToMove(trial), "W");
  assert.deepEqual(trial.moves, []);
});

test("the side to move after the last move of a finished game is the other colour", () => {
  const game = makeGame({ moves: [["B", EE], ["W", P(3, 3)]] });
  assert.equal(sideToMove(createTrial(game, 2)), "B");
});

test("a handicap game with no recorded moves starts with White", () => {
  const game = makeGame({ setup: { B: [P(2, 2), P(6, 6)], W: [] }, handicap: 2 });
  const trial = createTrial(game, 0);
  assert.equal(sideToMove(trial), "W");
  assert.equal(positionOf(trial).stones.get(P(2, 2)), "B");
});

test("colours alternate", () => {
  const trial = createTrial(makeGame(), 0);
  assert.equal(tryPlay(trial, P(4, 4)).ok, true);
  assert.equal(sideToMove(trial), "W");
  assert.equal(tryPlay(trial, P(3, 3)).ok, true);
  assert.equal(sideToMove(trial), "B");
});

test("refuses an occupied point", () => {
  const trial = createTrial(makeGame({ moves: [["B", EE]] }), 1);
  const res = tryPlay(trial, EE);
  assert.deepEqual(res, { ok: false, reason: "occupied" });
});

test("refuses a point outside the board", () => {
  const trial = createTrial(makeGame(), 0);
  assert.equal(tryPlay(trial, P(9, 9)).reason, "offboard");
  assert.equal(tryPlay(trial, "").reason, "offboard");
});

test("captures a stone with no liberties left", () => {
  // White at ee; black at de, fe, ed. Black plays ee below (e f? no: (4,5) = "ef").
  const game = makeGame({ setup: { B: [P(3, 4), P(5, 4), P(4, 3)], W: [EE] } });
  const trial = createTrial(game, 0);
  assert.equal(sideToMove(trial), "B");
  const res = tryPlay(trial, P(4, 5));
  assert.equal(res.ok, true);
  assert.deepEqual(res.captured, [EE]);
  assert.equal(positionOf(trial).stones.has(EE), false);
  assert.equal(positionOf(trial).stones.get(P(4, 5)), "B");
});

test("refuses suicide", () => {
  // (0,0) is surrounded by White at (1,0) and (0,1); playing there captures nothing.
  const game = makeGame({ setup: { W: [P(1, 0), P(0, 1)] } });
  const trial = createTrial(game, 0);
  const res = tryPlay(trial, P(0, 0));
  assert.deepEqual(res, { ok: false, reason: "suicide" });
  assert.equal(positionOf(trial).stones.has(P(0, 0)), false);
});

test("refuses the immediate ko recapture, allows it after a ko threat", () => {
  //   . B W .
  //   B O . O
  //   . B W .
  const game = makeGame({
    setup: {
      B: [P(1, 0), P(0, 1), P(1, 2)],
      W: [P(2, 0), P(1, 1), P(3, 1), P(2, 2)],
    },
  });
  const trial = createTrial(game, 0);
  assert.equal(tryPlay(trial, P(2, 1)).ok, true); // black takes the white stone
  assert.deepEqual(trial.captured, [P(1, 1)]);
  assert.deepEqual(tryPlay(trial, P(1, 1)), { ok: false, reason: "ko" });

  passMove(trial); // white threat
  passMove(trial); // black answer
  assert.equal(tryPlay(trial, P(1, 1)).ok, true); // now the recapture is a new position
  assert.equal(positionOf(trial).stones.get(P(1, 1)), "W");
});

test("undo restores the previous position, colour and last move", () => {
  const trial = createTrial(makeGame(), 0);
  tryPlay(trial, P(4, 4));
  tryPlay(trial, P(3, 3));
  assert.equal(undo(trial), true);
  assert.equal(sideToMove(trial), "W");
  assert.equal(positionOf(trial).stones.has(P(3, 3)), false);
  assert.equal(trial.last, P(4, 4));
  assert.equal(undo(trial), true);
  assert.equal(sideToMove(trial), "B");
  assert.equal(trial.last, null);
  assert.equal(undo(trial), false);
});

test("undo also removes a pass", () => {
  const trial = createTrial(makeGame(), 0);
  tryPlay(trial, P(4, 4));
  passMove(trial);
  assert.equal(trial.last, null);
  assert.equal(undo(trial), true);
  assert.equal(sideToMove(trial), "W");
  assert.equal(trial.last, P(4, 4));
});

test("pass switches the colour and keeps the position", () => {
  const trial = createTrial(makeGame(), 0);
  tryPlay(trial, P(4, 4));
  const before = positionOf(trial);
  passMove(trial);
  assert.equal(sideToMove(trial), "B");
  assert.equal(trial.moves.length, 2);
  assert.deepEqual(trial.moves[1], { color: "W", point: "" });
  assert.equal(trial.last, null);
  assert.equal(positionOf(trial).stones.get(EE), "B");
  assert.notEqual(positionOf(trial), before); // a copy, the old one is kept for undo
});

test("reset returns to the base position and colour", () => {
  const game = makeGame({ moves: [["B", EE]] });
  const trial = createTrial(game, 1);
  tryPlay(trial, P(2, 2));
  tryPlay(trial, P(6, 6));
  resetTrial(trial);
  assert.equal(sideToMove(trial), "W");
  assert.deepEqual(trial.moves, []);
  assert.equal(positionOf(trial).stones.get(EE), "B");
  assert.equal(positionOf(trial).stones.has(P(2, 2)), false);
  assert.equal(trial.last, null);
});

test("the base position is never mutated by trial moves", () => {
  const trial = createTrial(makeGame(), 0);
  tryPlay(trial, P(4, 4));
  tryPlay(trial, P(3, 3));
  assert.equal(trial.base.stones.size, 0);
  assert.equal(trial.positions[0].stones.size, 0);
});

// --- "和棋谱相比" sentence and policy hints (pure logic, no DOM) -------------------------

import { compareTerritories } from "../../site/assets/trial-compare.js";
import { rankPolicy } from "../../site/assets/trial-policy.js";
import { canPlay } from "../../site/assets/trial-core.js";

// A 19x19 territory string from a value function (Black positive, like the page data).
function territory(fn) {
  let s = "";
  for (let y = 0; y < 19; y++) for (let x = 0; x < 19; x++) {
    s += "abcdefghijklmnopqrs"[Math.round(9 * (fn(x, y) || 0)) + 9];
  }
  return s;
}

test("a lost corner is named with a region and a count, never a point", () => {
  const base = territory((x, y) => (x < 4 && y > 14 ? 1 : 0));
  const trial = territory(() => 0);
  const text = compareTerritories(base, trial, 19, "B");
  assert.match(text, /左下/);
  assert.match(text, /16 个点/);
  assert.match(text, /从你的地变成了双方争夺/);
  assert.doesNotMatch(text, /[A-T]\d/);
});

test("a corner taken back is said from the student's side too", () => {
  // White's game: Black's territory is the opponent's, so losing it is a gain for White.
  const base = territory((x, y) => (x < 4 && y > 14 ? 1 : 0));
  const trial = territory(() => 0);
  const text = compareTerritories(base, trial, 19, "W");
  assert.match(text, /从对方的地变成了双方争夺/);
});

test("no real change says so", () => {
  const t = territory((x, y) => (x < 4 && y > 14 ? 0.8 : 0));
  assert.match(compareTerritories(t, t, 19, "B"), /没有明显变化/);
});

test("a few points below the threshold are ignored", () => {
  const base = territory((x, y) => (x < 2 && y > 17 ? 1 : 0)); // 2 points
  assert.match(compareTerritories(base, territory(() => 0), 19, "B"), /没有明显变化/);
});

test("a real swing that does not cross ownership is not sold as lost ground", () => {
  // 0.3 -> 0.6 is a 0.3 move: still the same side of the line, not worth a sentence.
  const base = territory((x, y) => (x < 3 && y > 15 ? 0.3 : 0));
  const trial = territory((x, y) => (x < 3 && y > 15 ? 0.6 : 0));
  assert.match(compareTerritories(base, trial, 19, "B"), /没有明显变化/);
});

test("two regions are both mentioned, the bigger one first", () => {
  const base = territory((x, y) => ((x < 2 && y > 12 ? 1 : 0) || (x > 16 && y < 3 ? 1 : 0)));
  const text = compareTerritories(base, territory(() => 0), 19, "B");
  assert.match(text, /左下大约 12 个点.*右上大约 6 个点/);
  assert.match(text, /；/);
});

test("missing territory data gives no sentence", () => {
  assert.equal(compareTerritories(null, "", 19, "B"), "");
});

test("rankPolicy takes the strongest legal points and skips the rest", () => {
  const policy = new Float32Array(81);
  policy[4 * 9 + 4] = 9; // ee, illegal on purpose
  policy[2 * 9 + 2] = 8; // cc
  policy[6 * 9 + 6] = 7; // gg
  policy[0] = 6; // aa
  const legal = (p) => p !== "ee";
  assert.deepEqual(rankPolicy(policy, 9, legal, 3), ["cc", "gg", "aa"]);
  assert.deepEqual(rankPolicy(policy, 9, () => false, 3), []);
});

test("canPlay answers without touching the trial", () => {
  const game = makeGame({ moves: [["B", EE]] });
  const trial = createTrial(game, 1);
  assert.equal(canPlay(trial, EE), false); // occupied
  assert.equal(canPlay(trial, P(3, 3)), true);
  assert.equal(canPlay(trial, P(9, 9)), false); // off board
  assert.equal(trial.moves.length, 0);
  assert.equal(sideToMove(trial), "W");
});

test("canPlay refuses suicide and the ko recapture like tryPlay", () => {
  const suicide = createTrial(makeGame({ setup: { W: [P(1, 0), P(0, 1)] } }), 0);
  assert.equal(canPlay(suicide, P(0, 0)), false);
  const ko = createTrial(makeGame({
    setup: { B: [P(1, 0), P(0, 1), P(1, 2)], W: [P(2, 0), P(1, 1), P(3, 1), P(2, 2)] },
  }), 0);
  assert.equal(tryPlay(ko, P(2, 1)).ok, true);
  assert.equal(canPlay(ko, P(1, 1)), false);
});
