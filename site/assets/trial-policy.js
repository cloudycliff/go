// The network's policy head as a hint: the points it likes most in a position.
// This is the prior of one forward pass, not a searched best move, so the page calls it an
// estimate. Points that cannot be played (occupied, suicide, ko) are filtered by the caller.

export function rankPolicy(policy, size, isLegal, count = 3) {
  const cells = size * size;
  const order = [];
  for (let i = 0; i < cells && i < policy.length; i++) order.push(i);
  order.sort((a, b) => policy[b] - policy[a]);
  const out = [];
  for (const i of order) {
    const point = String.fromCharCode(97 + (i % size)) + String.fromCharCode(97 + Math.floor(i / size));
    if (!isLegal(point)) continue;
    out.push(point);
    if (out.length >= count) break;
  }
  return out;
}
