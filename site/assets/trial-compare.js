// One sentence comparing a trial position's territory with the recorded one:
// "AI 估计：和棋谱相比，左下大约 16 个点从你的地变成了双方争夺。"
//
// Territory strings come from build.py (a..s, "j" = nobody's, "s" = surely Black's), so the
// comparison is done in the student's frame first: positive means the student's.

const J = 106;
const MINE = 0.4; // this surely the student's / the opponent's (b6 values are compressed by tanh)
const CHANGE = 0.5; // ownership swing before a point counts as changed (measured: a small local
// fight moves 5-6 points by 0.5-0.9; b6 noise against the deep pass is 0.1-0.4)

const NAMES = {
  "0,0": "左上", "1,0": "上边", "2,0": "右上",
  "0,1": "左边", "1,1": "中腹", "2,1": "右边",
  "0,2": "左下", "1,2": "下边", "2,2": "右下",
};

const LABEL = { mine: "你的地", theirs: "对方的地", neutral: "双方争夺" };

const third = (i, size) => Math.min(2, Math.floor((i * 3) / size));
const value = (territory, i) => (territory.charCodeAt(i) - J) / 9;
const fromStudent = (v, student) => (student === "B" ? v : -v);
const kind = (v) => (v >= MINE ? "mine" : v <= -MINE ? "theirs" : "neutral");

// Two entries at most, biggest first; smaller changes are left to the board's shading.
export function compareTerritories(base, trial, size, student) {
  const cells = size * size;
  if (!base || !trial || base.length !== cells || trial.length !== cells) return "";
  const min = Math.max(3, Math.round(cells / 120));
  const regions = new Map();
  for (let i = 0; i < cells; i++) {
    const before = fromStudent(value(base, i), student);
    const after = fromStudent(value(trial, i), student);
    const was = kind(before);
    const now = kind(after);
    if (was === now || Math.abs(after - before) < CHANGE) continue;
    const name = NAMES[`${third(i % size, size)},${third(Math.floor(i / size), size)}`];
    const dir = after > before ? "gain" : "loss";
    const key = `${name}|${dir}`;
    const cell = regions.get(key) || { name, dir, count: 0, was, now };
    cell.count += 1;
    regions.set(key, cell);
  }
  const best = [...regions.values()].sort((a, b) => b.count - a.count).slice(0, 2)
    .filter((c) => c.count >= min);
  if (!best.length) return "AI 估计：和棋谱相比，地盘没有明显变化。";
  const parts = best.map((c) => `${c.name}大约 ${c.count} 个点从${LABEL[c.was]}变成了${LABEL[c.now]}`);
  return `AI 估计：和棋谱相比，${parts.join("；")}。`;
}
