// Shared by the game page and the habits page: key-point cards, the whole-game board and helpers.

import { draw, pointFromEvent, positionAt, territoryCounts } from "./board.js";
import {
  canPlay, createTrial, passMove, positionOf, resetTrial, sideToMove, tryPlay, undo as undoTrial,
} from "./trial-core.js";
import { compareTerritories } from "./trial-compare.js";

export const KIND = {
  mistake: { label: "错误", icon: "✗" },
  missed_punish: { label: "没惩罚对方", icon: "!" },
  missed_urgent: { label: "漏掉急所", icon: "!" },
  good: { label: "好棋", icon: "★" },
};
export const COLOR_ZH = { B: "黑", W: "白" };

export function h(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === "class") node.className = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c != null) node.append(c);
  return node;
}

// Marks and letters are shown in a pill so they stand out in sentences.
export function richText(text) {
  const out = [];
  const re = /([▲△■□✕]|(?<![A-Za-z])[A-E](?![A-Za-z]))/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const cls = m[0] === "✕" ? "played" : m[0] === "A" ? "recommended" : "ABCDE".includes(m[0]) ? "alt" : "group";
    out.push(h("span", { class: `pill ${cls}` }, m[0]));
    last = m.index + m[0].length;
  }
  out.push(text.slice(last));
  return out;
}

// LizzieYzy-style list of the points the AI would consider, with how much each costs
// against its first choice.  Only that first choice says "最好"; rows less than half a point
// behind it say "差不多".
export function candidateTable(list) {
  const rows = (list || []).filter((c) => c.label && c.diff != null);
  if (rows.length < 2) return null;
  return h("table", { class: "cands" },
    h("thead", {}, h("tr", {}, h("th", {}, "下在"), h("th", {}, "比最好的差"), h("th", {}, "说明"))),
    h("tbody", {}, rows.map((c) => h("tr", { class: c.role === "played" ? "played" : "" },
      h("td", {}, richText(c.label)),
      h("td", {}, c.first ? "最好" : c.diff < 0.5 ? "差不多" : `约 ${Math.round(c.diff)} 目`),
      h("td", {}, c.note || "")))));
}

// The 形势 line under a board: who leads (from the student's side) and each side's points.
export function situation(lead, territory, komi) {
  if (lead == null || !territory) return [h("span", { class: "no-data" }, "这一步没有形势数据。")];
  const n = Math.round(Math.abs(lead));
  const text = n < 1 ? "双方差不多" : lead > 0 ? `你领先约 ${n} 目` : `对方领先约 ${n} 目`;
  const { black, white } = territoryCounts(territory);
  return [
    h("span", { class: `lead ${n < 1 ? "" : lead > 0 ? "up" : "down"}` }, text),
    h("span", { class: "counts" },
      `黑约 ${Math.round(black)}，白约 ${Math.round(white)}` + (komi ? `（白另有贴目 ${komi}）` : "")),
  ];
}

// A "形势" toggle with the line it controls; `onChange(on)` redraws the board.
export function situationBar(onChange) {
  const info = h("span", { class: "situation-info" });
  const btn = h("button", { class: "toggle", type: "button", "aria-pressed": "false" }, "形势");
  let on = false;
  const set = (value) => {
    on = value;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-pressed", String(on));
    info.hidden = !on;
    onChange(on);
  };
  btn.addEventListener("click", () => set(!on));
  info.hidden = true;
  return { node: h("div", { class: "situation" }, btn, info), info, isOn: () => on, set };
}

const TRIAL_REASON = {
  occupied: "这里已经有子了",
  suicide: "这手下去自己没气，不能下这里",
  ko: "打劫，不能马上提回来",
  offboard: "棋盘上没有这个点",
};

// "试下": the child plays both colours from a position. v1 has no engine, so it only draws stones.
function trialBox({ game, baseMove, svg, drawView, onExit, baseTerritory }) {
  const state = createTrial(game, baseMove);
  const hint = h("p", { class: "trial-hint" });
  const from = baseMove > 0 ? `第 ${baseMove} 手` : "开局";
  const note = h("p", { class: "trial-note" }, `从${from}开始试下；着法不会保存，退出后回到棋谱。`);
  const msg = h("p", { class: "trial-msg" });
  msg.hidden = true;
  let timer = null;
  const say = (text) => {
    msg.textContent = text || "";
    msg.hidden = !text;
    clearTimeout(timer);
    if (text) timer = setTimeout(() => { msg.hidden = true; }, 4000);
  };
  const undoBtn = h("button", { type: "button", onclick: () => { if (undoTrial(state)) { say(""); clearTerritory(); render(); } } }, "悔棋");
  const passBtn = h("button", { type: "button", onclick: () => { passMove(state); say("停一手。"); clearTerritory(); render(); } }, "停一手");
  const backBtn = h("button", { type: "button", onclick: () => { resetTrial(state); say("回到棋谱。"); clearTerritory(); render(); } }, "回到棋谱");
  const sitBtn = h("button", { type: "button", onclick: () => showSituation() }, "看形势");
  const guessBtn = h("button", { type: "button", onclick: () => run(hintsTask) }, "猜猜下哪");
  // The model and onnxruntime-web are not in the repository yet; hide the buttons when the model
  // is not served (e.g. the published site before we decide where to host it).
  sitBtn.hidden = true;
  guessBtn.hidden = true;
  fetch(new URL("../models/b6-v1.onnx", import.meta.url), { method: "HEAD" })
    .then((res) => { if (res.ok) { sitBtn.hidden = false; guessBtn.hidden = false; } })
    .catch(() => {});
  const exitBtn = h("button", { type: "button", onclick: () => { say(""); onExit(); } }, "退出试下");
  const cmp = h("p", { class: "trial-compare" });
  const status = h("p", { class: "trial-status" });
  status.hidden = true;
  const retryBtn = h("button", { type: "button", onclick: () => { if (lastTask) run(lastTask); } }, "重试");
  retryBtn.hidden = true;
  const setStatus = (text) => {
    status.textContent = text || "";
    status.hidden = !text;
  };
  let territory = null;
  let hints = [];
  let busy = false;
  let lastTask = null;
  const clearOverlay = () => {
    territory = null;
    hints = [];
    cmp.textContent = "";
    setStatus("");
    retryBtn.hidden = true;
  };

  const mb = (n) => (n / 1048576).toFixed(1);
  function progressText(p) {
    const detail = p.total > 0
      ? ` ${Math.min(100, Math.floor((p.loaded / p.total) * 100))}%（${mb(p.loaded)} / ${mb(p.total)} MB）`
      : p.loaded > 0 ? ` ${mb(p.loaded)} MB` : "";
    const again = p.resumed ? "（接着上次的进度）" : "";
    if (p.stage === "engine") return `正在下载 AI 引擎…${again}${detail}`;
    if (p.stage === "model") return `正在下载 AI 模型…${again}${detail}`;
    if (p.stage === "start") return "正在启动 AI 引擎…";
    if (p.stage === "compute") return "AI 正在思考…";
    return "";
  }

  // Runs one model-backed action with progress, a clear error message and a retry button.
  async function run(task) {
    if (busy) return;
    lastTask = task;
    busy = true;
    retryBtn.hidden = true;
    sitBtn.disabled = true;
    guessBtn.disabled = true;
    say("");
    let off = null;
    try {
      const mod = await import("./trial-onnx.js");
      off = mod.onProgress((p) => setStatus(progressText(p)));
      setStatus("正在准备 AI…");
      await task(mod);
      setStatus("");
    } catch (err) {
      const reason = (err && err.message) || "未知错误";
      setStatus(`现在算不了：${reason}`);
      retryBtn.hidden = false;
    } finally {
      if (off) off();
      busy = false;
      sitBtn.disabled = false;
      guessBtn.disabled = false;
      render();
    }
  }

  function showSituation() {
    if (state.moves.length === 0 && baseTerritory) {
      territory = baseTerritory;
      say("这是棋谱里的形势。");
      cmp.textContent = "";
      render();
      return;
    }
    run(async (mod) => {
      territory = await mod.evaluate({ game, baseMove, moves: state.moves, side: sideToMove(state) });
      say("AI 估计的地盘。");
      cmp.textContent = compareTerritories(baseTerritory, territory, game.board, game.studentColor);
    });
  }

  async function hintsTask(mod) {
    hints = await mod.suggestions({
      game, baseMove, moves: state.moves, side: sideToMove(state),
      isLegal: (p) => canPlay(state, p),
    });
    say(hints.length ? "AI 估计它想下这些地方（虚线圈），仅供参考。" : "这一手没有合适的建议。");
  }

  function render() {
    hint.textContent = `试下中 · 现在轮到${COLOR_ZH[sideToMove(state)]}（你自己下黑白）`;
    undoBtn.disabled = state.moves.length === 0;
    drawView({ position: positionOf(state), last: state.last, territory, hints });
  }
  return {
    node: h("div", { class: "trial" },
      hint,
      note,
      h("div", { class: "trial-controls" }, undoBtn, passBtn, backBtn, sitBtn, guessBtn, exitBtn),
      msg,
      status,
      retryBtn,
      cmp),
    render,
    tap(e) {
      const res = tryPlay(state, pointFromEvent(svg, e, game.board));
      if (!res.ok) { say(TRIAL_REASON[res.reason] || "不能下这里"); return; }
      say(res.captured.length ? `提了 ${res.captured.length} 子。` : "");
      clearOverlay();
      render();
    },
  };
}

// Whole game, move by move, with the 形势 view of each position.
export function replayBoard(data) {
  const game = data.game;
  const total = game.moves.length;
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "board");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "棋盘");
  let move = total;
  const slider = h("input", { type: "range", min: "0", max: String(total), value: String(total), "aria-label": "第几手" });
  const prevBtn = h("button", { class: "nav", type: "button", "aria-label": "上一手" }, "‹");
  const nextBtn = h("button", { class: "nav", type: "button", "aria-label": "下一手" }, "›");
  const LEGEND_NORMAL = "拖动滑块看每一手；点“试下”自己摆摆看；点“形势”看 AI 估计的每块地归谁。";
  const legend = h("p", { class: "legend" }, LEGEND_NORMAL);
  const LEGEND_TRIAL = "点空点落子，自己下黑白；点“看形势”看 AI 估计的地盘，点“猜猜下哪”看 AI 想下的三个点。";
  const label = h("p", { class: "move-no" });
  const scrub = h("div", { class: "scrub" }, prevBtn, slider, nextBtn);
  const bar = situationBar(() => render());

  function render() {
    if (trial) { trial.render(); return; }
    const pos = positionAt(game, move);
    const territory = bar.isOn() ? data.territory?.[move] : null;
    draw(svg, { position: pos, last: game.moves[move - 1]?.[1], territory });
    slider.value = String(move);
    prevBtn.disabled = move === 0;
    nextBtn.disabled = move === total;
    const played = game.moves[move - 1];
    label.textContent = move === 0 ? "开局" : `第 ${move} 手（${COLOR_ZH[played[0]]}${played[1] ? "" : "，停一手"}）`;
    if (bar.isOn()) bar.info.replaceChildren(...situation(data.curve[move]?.scoreLead, data.territory?.[move], game.komi));
  }
  const go = (m) => { move = Math.max(0, Math.min(total, m)); render(); };
  slider.addEventListener("input", () => go(Number(slider.value)));
  prevBtn.addEventListener("click", () => go(move - 1));
  nextBtn.addEventListener("click", () => go(move + 1));
  let trial = null;
  const trialSlot = h("div", { class: "trial-slot" });
  trialSlot.hidden = true;
  const trialBtn = h("button", { class: "toggle", type: "button", "aria-pressed": "false" }, "试下");

  function enterTrial() {
    if (trial) return;
    trial = trialBox({
      game, baseMove: move, svg,
      drawView: (view) => draw(svg, view),
      onExit: exitTrial,
      baseTerritory: data.territory?.[move],
    });
    trialSlot.replaceChildren(trial.node);
    trialSlot.hidden = false;
    section.classList.add("in-trial");
    trialBtn.classList.add("active");
    trialBtn.setAttribute("aria-pressed", "true");
    slider.disabled = prevBtn.disabled = nextBtn.disabled = true;
    scrub.hidden = true;
    label.hidden = true;
    legend.textContent = LEGEND_TRIAL;
    bar.node.hidden = true;
    svg.classList.add("trial-on");
    trial.render();
  }
  function exitTrial() {
    trial = null;
    trialSlot.replaceChildren();
    trialSlot.hidden = true;
    section.classList.remove("in-trial");
    trialBtn.classList.remove("active");
    trialBtn.setAttribute("aria-pressed", "false");
    slider.disabled = false;
    scrub.hidden = false;
    label.hidden = false;
    legend.textContent = LEGEND_NORMAL;
    bar.node.hidden = false;
    svg.classList.remove("trial-on");
    render();
  }
  trialBtn.addEventListener("click", enterTrial);
  svg.addEventListener("click", (e) => { if (trial) trial.tap(e); });
  bar.node.append(trialBtn);

  let touchX = null;
  svg.addEventListener("touchstart", (e) => { if (!trial) touchX = e.touches[0].clientX; }, { passive: true });
  svg.addEventListener("touchend", (e) => {
    if (trial || touchX === null) return;
    const dx = e.changedTouches[0].clientX - touchX;
    touchX = null;
    if (Math.abs(dx) > 40) go(move + (dx < 0 ? 1 : -1));
  });
  render();
  const section = h("section", { class: "replay" },
    h("h2", {}, "整盘棋"),
    legend,
    h("div", { class: "board-wrap" }, svg,
      scrub, label, bar.node, trialSlot));
  section.goTo = go;
  section.showSituation = bar.set;
  section.startTrial = enterTrial;
  return section;
}

// One key point: the position as a question, then the answer with marks, variations and 形势.
// `opts.heading` replaces "第 N 手：" and `opts.id` the element id; `opts.onGuess(result)` is told
// "right" / "close" / "wrong" when the child taps a point (the practice page keeps score with it).
export function keyPointCard(data, k, opts = {}) {
  const game = data.game;
  const base = positionAt(game, k.position.moveIndex);
  const prevMove = game.moves[k.position.moveIndex - 1];
  const state = { mode: "question", line: null, step: 0, guess: null };
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "board");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "棋盘");

  const stepLabel = h("span", { class: "step" });
  const prevBtn = h("button", { class: "nav", type: "button", "aria-label": "上一步" }, "‹");
  const nextBtn = h("button", { class: "nav", type: "button", "aria-label": "下一步" }, "›");
  // Back to the position of the question, with the marks, from any variation step.
  const resetBtn = h("button", { class: "reset", type: "button", onclick: () => reset() }, "↺ 回到原图");
  const lineBtns = k.lines.map((line, i) =>
    h("button", { class: "line", type: "button", onclick: () => selectLine(i) }, line.name));
  const bar = situationBar(() => render());
  const trialBtn = opts.trial ? h("button", { class: "toggle", type: "button" }, "试下") : null;
  const trialSlot = h("div", { class: "trial-slot" });
  trialSlot.hidden = true;
  let trial = null;
  const controls = h("div", { class: "controls", hidden: "" },
    h("div", { class: "lines" }, lineBtns, resetBtn),
    h("div", { class: "stepper" }, prevBtn, stepLabel, nextBtn),
    bar.node,
    trialBtn);
  const feedback = h("p", { class: "feedback", hidden: "" });

  function enterTrial() {
    if (trial) return;
    trial = trialBox({
      game, baseMove: k.position.moveIndex, svg,
      drawView: (view) => draw(svg, view),
      onExit: exitTrial,
      baseTerritory: data.territory?.[k.position.moveIndex],
    });
    trialSlot.replaceChildren(trial.node);
    trialSlot.hidden = false;
    section.classList.add("in-trial");
    controls.hidden = true;
    svg.classList.add("trial-on");
    trial.render();
  }
  function exitTrial() {
    trial = null;
    trialSlot.replaceChildren();
    trialSlot.hidden = true;
    section.classList.remove("in-trial");
    controls.hidden = false;
    svg.classList.remove("trial-on");
    render();
  }
  trialBtn?.addEventListener("click", enterTrial);

  function render() {
    if (trial) { trial.render(); return; }
    let view, lead = null, territory = null;
    if (state.mode === "question") {
      view = { position: base, last: prevMove?.[1], guess: state.guess };
    } else if (state.line === null || state.step === 0) {
      view = { position: base, last: prevMove?.[1], marks: k.marks, guess: state.guess };
      lead = data.curve[k.position.moveIndex]?.scoreLead;
      territory = data.territory?.[k.position.moveIndex];
    } else {
      const pos = base.copy();
      const numbers = new Map();
      const moves = k.lines[state.line].moves;
      // Every line starts with the student's move from the position shown.
      let color = game.moves[k.position.moveIndex][0];
      for (let i = 0; i < state.step; i++) {
        pos.play(color, moves[i]);
        if (moves[i]) numbers.set(moves[i], i + 1);
        color = color === "B" ? "W" : "B";
      }
      view = { position: pos, numbers, last: moves[state.step - 1] };
      const t = k.territory?.[state.line];
      lead = t?.lead[state.step - 1];
      territory = t?.own[state.step - 1];
    }
    if (bar.isOn() && state.mode === "answer") {
      view.territory = territory;
      bar.info.replaceChildren(...situation(lead, territory, game.komi));
    }
    draw(svg, view);
    if (state.line !== null) {
      const total = k.lines[state.line].moves.length;
      stepLabel.textContent = state.step === 0 ? `共 ${total} 步` : `第 ${state.step} / ${total} 步`;
      prevBtn.disabled = state.step === 0;
      nextBtn.disabled = state.step >= total;
    } else {
      stepLabel.textContent = "选一个变化看看";
      prevBtn.disabled = nextBtn.disabled = true;
    }
    lineBtns.forEach((b, i) => b.classList.toggle("active", i === state.line));
    resetBtn.disabled = state.line === null;
  }

  function reset() {
    state.line = null;
    state.step = 0;
    render();
  }
  function selectLine(i) {
    if (state.line !== i) state.step = 1;
    state.line = i;
    render();
  }
  function step(d) {
    if (state.line === null) return;
    const total = k.lines[state.line].moves.length;
    state.step = Math.max(0, Math.min(total, state.step + d));
    render();
  }
  prevBtn.addEventListener("click", () => step(-1));
  nextBtn.addEventListener("click", () => step(1));

  let touchX = null;
  svg.addEventListener("touchstart", (e) => { if (!trial) touchX = e.touches[0].clientX; }, { passive: true });
  svg.addEventListener("touchend", (e) => {
    if (trial || touchX === null || state.mode !== "answer") return;
    const dx = e.changedTouches[0].clientX - touchX;
    touchX = null;
    if (Math.abs(dx) > 40) step(dx < 0 ? 1 : -1);
  });

  const rec = k.recommended?.move;
  const best = k.marks.find((m) => m.role === "ai_best")?.point;
  // Points the pipeline rated about as good as A (fact close_alternatives): also right answers.
  const alikeLabels = (k.facts || []).find((f) => f.type === "close_alternatives")?.marks || [];
  const alike = new Map((k.candidates || []).filter((c) => alikeLabels.includes(c.label)).map((c) => [c.point, c.label]));
  const summary = h("summary", {}, "看答案");
  const details = h("details", { class: "answer" },
    summary,
    h("div", { class: "answer-body" },
      feedback,
      h("h4", {}, "发生了什么"),
      h("ul", { class: "facts" }, k.explain.template.map((s) => h("li", {}, richText(s)))),
      candidateTable(k.candidates),
      k.explain.tip ? h("p", { class: "tip" }, h("b", {}, "下次先看："), k.explain.tip) : null));

  details.addEventListener("toggle", () => {
    if (!details.open && trial) exitTrial();
    state.mode = details.open ? "answer" : "question";
    summary.textContent = details.open ? "收起答案" : "看答案";
    controls.hidden = !details.open;
    if (!details.open) { state.line = null; state.step = 0; }
    render();
  });

  svg.addEventListener("click", (e) => {
    if (trial) { trial.tap(e); return; }
    if (state.mode !== "question") return;
    const p = pointFromEvent(svg, e, game.board);
    if (!p || base.stones.has(p)) return;
    state.guess = p;
    const near = (a, b) => {
      if (!a || !b) return false;
      return Math.max(Math.abs(a.charCodeAt(0) - b.charCodeAt(0)), Math.abs(a.charCodeAt(1) - b.charCodeAt(1))) <= 1;
    };
    let msg, result = "wrong";
    if (k.kind === "good") {
      if (p === k.played) { msg = "对了！就是这一手。"; result = "right"; }
      else msg = "你选了 ◯。看看实战下的 A 好在哪里。";
    } else if (p === rec || p === best) { msg = "答对了！和推荐的下法一样。"; result = "right"; }
    else if (alike.has(p)) { msg = `答对了！${alike.get(p)} 和 A 差不多一样好。`; result = "right"; }
    else if (p === k.played) msg = "你选的和实战一样（✕），看看哪里有问题。";
    else if (near(p, rec)) { msg = "很接近了！推荐的是旁边的 A。"; result = "close"; }
    else msg = "你选了 ◯，对比一下推荐的 A。";
    feedback.replaceChildren(...richText(msg));
    feedback.hidden = false;
    details.open = true;
    opts.onGuess?.(result);
  });

  render();
  const kind = KIND[k.kind] || KIND.mistake;
  const toMove = COLOR_ZH[game.moves[k.position.moveIndex][0]];
  const card = h("article", { class: `card ${k.kind}`, id: opts.id ?? k.id },
    h("header", {},
      h("span", { class: `kind ${k.kind}` }, `${kind.icon} ${kind.label}`),
      h("h3", {}, opts.heading ?? `第 ${k.move} 手：`, richText(k.title))),
    h("div", { class: "card-body" },
      h("div", { class: "board-wrap" }, svg, trialSlot, controls),
      h("div", { class: "text" },
        h("p", { class: "question" },
          k.kind === "good" ? `轮到你下（${toMove}），这里有一手好棋，你能找到吗？` : `轮到你下（${toMove}），你会下哪里？`),
        h("p", { class: "hint" }, "可以直接点棋盘猜一猜，再看答案。"),
        details)));
  // Deep link (game.html?id=..&open=k1&line=0&step=3): opens the answer at a variation step.
  card.showSituation = bar.set;
  card.openAt = (line, stepNo) => {
    details.open = true;
    state.mode = "answer";
    controls.hidden = false;
    if (line != null && k.lines[line]) { state.line = line; state.step = Math.min(stepNo ?? 1, k.lines[line].moves.length); }
    render();
  };
  return card;
}

