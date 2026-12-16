import unittest

from pipeline import board, evaluate, facts, keypoints, narrate_template
from pipeline.coords import sgf_to_gtp, sgf_to_xy


def resp(moves, root_lead, stdev=20.0, human=None, ownership=None, current="B"):
    """A fake KataGo response; moves = [(sgf point, scoreLead (Black), visits, pv)]."""
    return {
        "rootInfo": {"scoreLead": root_lead, "humanScoreStdev": stdev, "currentPlayer": current},
        "moveInfos": [
            {"move": sgf_to_gtp(p, 19), "scoreLead": lead, "visits": visits, "pv": [sgf_to_gtp(q, 19) for q in pv]}
            for p, lead, visits, pv in moves
        ],
        "humanPolicy": human,
        "ownership": ownership,
    }


class BoardTest(unittest.TestCase):
    def test_capture_and_liberties(self):
        b = board.Board(19)
        for color, p in [("B", "ba"), ("W", "aa")]:
            b.play_sgf(color, p)
        captured = b.play_sgf("B", "ab")
        self.assertEqual(captured, {(0, 0)})
        self.assertIsNone(b.get((0, 0)))
        stones, libs = b.group(sgf_to_xy("ba", 19))
        self.assertEqual(len(stones), 1)
        self.assertEqual(len(libs), 3)

    def test_suicide_removes_group(self):
        b = board.Board(19)
        for p in ["ba", "ab"]:
            b.play_sgf("W", p)
        b.play_sgf("B", "aa")
        self.assertIsNone(b.get((0, 0)))

    def test_positions_count(self):
        class G:
            size, setup_black, setup_white = 19, ["dd"], []
            moves = [("W", "pp"), ("B", "")]

        self.assertEqual(len(board.positions(G)), 3)


class EvaluateTest(unittest.TestCase):
    def test_rank_chance(self):
        self.assertAlmostEqual(evaluate.rank_chance(0, 20), 0.5)
        self.assertGreater(evaluate.rank_chance(10, 20), 0.68)
        self.assertAlmostEqual(evaluate.rank_chance(12, None), evaluate.rank_chance(12, 12))

    def test_loss_from_search_and_from_next_position(self):
        before = resp([("pd", 5.0, 200, []), ("dd", -3.0, 50, [])], 5.0)
        e = evaluate.evaluate_move(0, "B", "dd", before, resp([], -2.0), 19)
        self.assertEqual(e.source, "search")
        self.assertAlmostEqual(e.score_loss, 8.0)
        e = evaluate.evaluate_move(0, "B", "qq", before, resp([], -2.0), 19)
        self.assertEqual(e.source, "next")
        self.assertAlmostEqual(e.score_loss, 7.0)

    def test_white_view(self):
        before = resp([("pd", -5.0, 200, [])], -5.0, current="W")
        e = evaluate.evaluate_move(1, "W", "qq", before, resp([], 1.0), 19)
        self.assertAlmostEqual(e.best_lead, 5.0)
        self.assertAlmostEqual(e.score_loss, 6.0)

    def test_decided_game_uses_points(self):
        before = resp([("pd", 60.0, 200, [])], 60.0, stdev=10)
        e = evaluate.evaluate_move(0, "B", "qq", before, resp([], 48.0), 19)
        self.assertTrue(e.decided)
        self.assertEqual(e.severity, "mistake")

    def test_policy_index(self):
        policy = [0.0] * 362
        policy[3 * 19 + 15] = 0.7  # "pd": x 15, y 3
        self.assertAlmostEqual(evaluate.policy_at(policy, "pd", 19), 0.7)
        self.assertEqual(evaluate.policy_top(policy, 19), "pd")


def _eval(index, color, point, best, loss, stdev=20.0, lead=0.0):
    sign = 1 if color == "B" else -1
    before = resp([(best, sign * lead, 300, []), (point, sign * (lead - loss), 100, [])], sign * lead, stdev)
    return evaluate.evaluate_move(index, color, point, before, resp([], sign * (lead - loss)), 19)


class KeypointsTest(unittest.TestCase):
    def _game(self, losses):
        """Alternating B/W moves; losses maps index -> (point, best, points lost)."""
        evals, responses = [], []
        for i in range(60):
            color = "B" if i % 2 == 0 else "W"
            point, best, loss = losses.get(i, (f"a{chr(97 + i % 19)}", f"a{chr(97 + i % 19)}", 0.0))
            evals.append(_eval(i, color, point, best, loss))
            responses.append(resp([(best, 0.0, 300, [])], 0.0))
        responses.append(resp([], 0.0))
        return evals, responses

    def test_slips_in_one_fight_merge(self):
        evals, responses = self._game({10: ("dd", "de", 4.0), 14: ("df", "dg", 4.0), 40: ("pp", "qq", 4.0)})
        cands = keypoints.candidates(evals, "B", responses, 19)
        segs = [s for s in keypoints.segments(cands, evals, responses, "B") if s.kind != "good"]
        spans = sorted(s.span for s in segs)
        self.assertEqual(spans, [(10, 14), (40, 40)])

    def test_missed_punish(self):
        evals, responses = self._game({11: ("pp", "qq", 12.0), 12: ("aa", "qq", 10.0)})
        cands = keypoints.candidates(evals, "B", responses, 19)
        self.assertIn("missed_punish", [c.kind for c in cands])

    def test_missed_urgent(self):
        evals, responses = self._game({i: ("aa", "jj", 4.0) for i in (20, 22, 24)})
        cands = keypoints.candidates(evals, "B", responses, 19)
        urgent = [c for c in cands if c.kind == "missed_urgent"]
        self.assertEqual(len(urgent), 1)
        self.assertEqual(urgent[0].turns, [20, 22, 24])
        self.assertEqual(urgent[0].extra["point"], "jj")

    def test_selection_caps(self):
        losses = {i: ("aa" if i % 4 else "ss", "jj" if i % 4 else "kk", 12.0) for i in range(0, 60, 14)}
        evals, responses = self._game(losses)
        cands = keypoints.candidates(evals, "B", responses, 19)
        sel = keypoints.select(keypoints.segments(cands, evals, responses, "B"), evals, "B")
        self.assertLessEqual(len([s for s in sel.keypoints if s.kind != "good"]), keypoints.MAX_MISTAKES)
        self.assertFalse(sel.small_game)


class FactsTest(unittest.TestCase):
    def test_refute_capture_and_save(self):
        # Two black stones in atari at the edge; Black plays elsewhere and White captures them.
        b = board.Board(19)
        for color, p in [("B", "ab"), ("B", "ac"), ("W", "aa"), ("W", "bb"), ("W", "bc"), ("W", "cs")]:
            b.play_sgf(color, p)
        before_board = b.copy()
        after_board = b.copy()
        after_board.play_sgf("B", "pp")
        before = resp([("ad", 2.0, 400, ["ad"]), ("pp", -3.0, 100, [])], 2.0)
        after = resp([("ad", -3.0, 400, ["ad"])], -3.0, current="W")
        k = facts.mistake_facts(
            kind="mistake", student="B", size=19, number=80, played="pp", move_loss=5.0, severity="mistake",
            segment_moves=1, segment_loss=5.0, before_board=before_board, after_board=after_board,
            before=before, after=after, peer_policy=None,
        )
        types = [f["type"] for f in k.facts]
        self.assertIn("refute_capture", types)
        self.assertIn("atari_ignored", types)
        self.assertIn("best_save", types)
        self.assertEqual(k.recommended, {"move": "ad", "source": "ai"})
        self.assertEqual(k.category, "life_death")
        labels = {m["label"] for m in k.marks}
        self.assertTrue({"✕", "A", "▲"} <= labels)
        text = " ".join(narrate_template.explain("mistake", k.category, k.facts, k.recommended)["template"])
        self.assertIn("▲", text)
        self.assertNotRegex(text, r"[A-T]\d")

    def test_peer_choice_close_to_ai(self):
        b = board.Board(19)
        human = [0.0] * 362
        human[15 * 19 + 15] = 0.6  # "pp"
        before = resp([("dd", 3.0, 400, ["dd"]), ("pp", 2.5, 300, ["pp"])], 3.0)
        after = resp([("qq", -1.0, 400, [])], -1.0, current="W")
        after_board = b.copy()
        after_board.play_sgf("B", "jj")
        k = facts.mistake_facts(
            kind="mistake", student="B", size=19, number=30, played="jj", move_loss=4.0, severity="mistake",
            segment_moves=1, segment_loss=4.0, before_board=b, after_board=after_board,
            before=before, after=after, peer_policy=human,
        )
        self.assertEqual(k.recommended, {"move": "pp", "source": "peer"})
        self.assertEqual({m["label"]: m["point"] for m in k.marks if m["type"] == "point"}, {"✕": "jj", "A": "pp", "B": "dd"})

    def test_peer_level_also_finds_the_move(self):
        level = [0.0] * 362
        peer = [0.0] * 362
        level[3 * 19 + 3] = 0.6  # "dd", found by the student's own level
        peer[10 * 19 + 10] = 0.5  # "kk": the stronger players' usual move elsewhere
        peer[3 * 19 + 3] = 0.3  # but many of them would still find "dd"
        before = resp([("dd", 3.0, 400, ["dd"])], 3.0)
        after = resp([("qq", -1.0, 400, [])], -1.0, current="W")
        after_board = board.Board(19)
        after_board.play_sgf("B", "jj")
        k = facts.mistake_facts(
            kind="mistake", student="B", size=19, number=30, played="jj", move_loss=4.0, severity="mistake",
            segment_moves=1, segment_loss=4.0, before_board=board.Board(19), after_board=after_board,
            before=before, after=after, peer_policy=peer, level_policy=level,
        )
        f = next(f for f in k.facts if f["type"] == "slip")
        self.assertEqual(f["peerShare"], "many")
        text = " ".join(narrate_template.explain("mistake", k.category, k.facts, k.recommended)["template"])
        self.assertIn("比你强一点的人也常下", text)

    def test_peer_rare_on_a_good_move(self):
        level = [0.0] * 362
        peer = [0.0] * 362
        level[15 * 19 + 15] = 0.02  # "pp"
        peer[15 * 19 + 15] = 0.03
        before = resp([("pp", 3.0, 400, ["pp"]), ("dd", 2.0, 300, [])], 3.0)
        probe = resp([("qq", 1.0, 400, [])], 1.0, current="W")
        k = facts.good_facts(
            student="B", size=19, number=40, played="pp", common="dd", common_loss=5.0,
            before_board=board.Board(19), before=before, probe=probe,
            level_policy=level, peer_policy=peer,
        )
        self.assertTrue(k.has("peer_rare"))
        text = " ".join(narrate_template.good(k.facts))
        self.assertIn("比你强一点的人也很少", text)
        # A move the stronger players find often is not "rare".
        peer[15 * 19 + 15] = 0.5
        k = facts.good_facts(
            student="B", size=19, number=40, played="pp", common="dd", common_loss=5.0,
            before_board=board.Board(19), before=before, probe=probe,
            level_policy=level, peer_policy=peer,
        )
        self.assertFalse(k.has("peer_rare"))

    def test_slip_when_own_level_finds_it(self):
        b = board.Board(19)
        level = [0.0] * 362
        level[3 * 19 + 3] = 0.6  # "dd", the recommended move
        before = resp([("dd", 3.0, 400, ["dd"])], 3.0)
        after = resp([("qq", -1.0, 400, [])], -1.0, current="W")
        after_board = b.copy()
        after_board.play_sgf("B", "jj")
        args = dict(
            kind="mistake", student="B", size=19, number=30, played="jj", move_loss=4.0, severity="mistake",
            segment_moves=1, segment_loss=4.0, before_board=b, after_board=after_board,
            before=before, after=after, peer_policy=None,
        )
        k = facts.mistake_facts(**args, level_policy=level)
        slip = next(f for f in k.facts if f["type"] == "slip")
        self.assertEqual(slip["share"], "most")
        explained = narrate_template.explain("mistake", k.category, k.facts, k.recommended)
        self.assertIn("一时疏忽", " ".join(explained["template"]))
        self.assertEqual(explained["tip"], narrate_template.TIPS["slip"])
        level[3 * 19 + 3] = 0.1
        k = facts.mistake_facts(**args, level_policy=level)
        self.assertFalse(k.has("slip"))


def _board(*stones):
    b = board.Board(19)
    for color, p in stones:
        b.play_sgf(color, p)
    return b


def own(points, value, size=19):
    """An ownership array (Black positive) with `value` on the given points and 0 elsewhere."""
    arr = [0.0] * (size * size)
    for p in points:
        x, y = sgf_to_xy(p, size)
        arr[y * size + x] = value
    return arr


class WhyFactsTest(unittest.TestCase):
    def test_connects_two_student_groups(self):
        # Black dd-de and dg-dh: "df" touches both; "ef" touches neither.
        b = _board(("B", "dd"), ("B", "de"), ("B", "dg"), ("B", "dh"))
        k = facts.KeyFacts()
        facts.shape_facts(k, b, "ef", "B")
        self.assertFalse(k.has("rec_connects"))
        facts.shape_facts(k, b, "df", "B")
        f = next(f for f in k.facts if f["type"] == "rec_connects")
        self.assertEqual({f["mark"], f["mark2"]}, {"▲", "■"})

    def test_cuts_two_opponent_groups(self):
        # White bf-cf and ef-ff on one line: "df" sits between them.
        b = _board(("W", "bf"), ("W", "cf"), ("W", "ef"), ("W", "ff"))
        k = facts.KeyFacts()
        facts.shape_facts(k, b, "dg", "B")
        self.assertFalse(k.has("rec_cuts"))
        facts.shape_facts(k, b, "df", "B")
        f = next(f for f in k.facts if f["type"] == "rec_cuts")
        self.assertEqual({f["mark"], f["mark2"]}, {"△", "□"})

    def test_atari_and_press(self):
        # White pair on the edge with three liberties; Black at "ca" leaves it in atari? aa-ba: libs ab, bb, ca.
        b = _board(("W", "aa"), ("W", "ba"), ("B", "ab"))
        k = facts.KeyFacts()
        facts.shape_facts(k, b, "ca", "B")
        f = next(f for f in k.facts if f["type"] in ("rec_atari", "rec_presses"))
        self.assertEqual(f["type"], "rec_atari")
        self.assertEqual(f["liberties"], 1)
        b = _board(("W", "aa"), ("W", "ba"))
        k = facts.KeyFacts()
        facts.shape_facts(k, b, "ca", "B")
        f = next(f for f in k.facts if f["type"] in ("rec_atari", "rec_presses"))
        self.assertEqual((f["type"], f["liberties"]), ("rec_presses", 2))

    def test_refute_squeeze(self):
        before = _board(("B", "aa"), ("B", "ba"), ("W", "ab"))
        after = before.copy()
        after.play_sgf("B", "pp")  # the mistake: elsewhere
        k = facts.KeyFacts()
        facts.refute_squeeze(k, before, after, "bb", "B")  # White's reply leaves aa-ba with 1 liberty
        f = next(f for f in k.facts if f["type"] == "refute_squeeze")
        self.assertEqual(f["liberties"], 1)
        self.assertEqual(f["count"], 2)

    def test_far_away_and_opponent_wants(self):
        k = facts.KeyFacts()
        after = resp([("pq", 0.0, 400, [])], 0.0, current="W")
        facts.where_facts(k, after, "dd", "pp", 19)
        far = next(f for f in k.facts if f["type"] == "far_away")
        self.assertEqual((far["playedRegion"], far["recRegion"]), ("左上", "右下"))
        wants = next(f for f in k.facts if f["type"] == "opponent_wants")
        self.assertFalse(wants["exact"])
        k = facts.KeyFacts()
        facts.where_facts(k, after, "pk", "pp", 19)
        self.assertFalse(k.has("far_away"))

    def test_marks_never_repeat(self):
        k = facts.KeyFacts()
        labels = [k.mark_group({(i, 0), (i, 1)}, True) for i in (0, 3, 6)]
        self.assertEqual(labels, ["▲", "■", None])
        self.assertIsNone(k.group_fact("refute_capture", {(9, 0), (9, 1)}, True, count=2))

    def test_near_group_survives_the_best_reply(self):
        # Black aa-ba has 2 liberties; Black at bb makes 3. White's best answer far away.
        b = _board(("B", "aa"), ("B", "ba"), ("W", "ab"))
        k = facts.KeyFacts()
        facts.near_group(k, b, "bb", "B", reply="pp")
        f = next(f for f in k.facts if f["type"] == "rec_near_group")
        self.assertEqual((f["liberties"], f["libertiesAfter"]), (2, 3))
        self.assertEqual(f["libertiesAfterReply"], 3)
        self.assertTrue(f["replyFar"])
        text = narrate_template.near_group_text(f)
        self.assertIn("紧不了", text)
        self.assertNotRegex(text, r"[A-T]\d")
        # A reply touching the group's liberties: no promise that it is safe.
        k = facts.KeyFacts()
        facts.near_group(k, b, "bb", "B", reply="cb")
        f = next(f for f in k.facts if f["type"] == "rec_near_group")
        self.assertFalse(f.get("replyFar"))
        self.assertNotIn("紧不了", narrate_template.near_group_text(f))

    def test_rec_revives_a_dead_group(self):
        b = _board(("B", "aa"), ("B", "ba"))
        k = facts.KeyFacts()
        facts.rec_revives(k, b, "ca", own(["aa", "ba"], -0.9), own(["aa", "ba"], 0.8), "B", 19)
        f = next(f for f in k.facts if f["type"] == "rec_revives")
        self.assertEqual((f["mark"], f["count"], f["pointMark"]), ("▲", 2, "A"))
        self.assertIn("救回来", narrate_template.why_text(f))
        # A group that is already safe after the move played is not "rescued" by A.
        k = facts.KeyFacts()
        facts.rec_revives(k, b, "ca", own(["aa", "ba"], 0.2), own(["aa", "ba"], 0.8), "B", 19)
        self.assertFalse(k.has("rec_revives"))

    def test_rec_area_holds_a_region(self):
        b = _board(("B", "aa"))
        probe = own(["bb", "cc", "dd", "ee", "ff"], 0.9)
        k = facts.KeyFacts()
        facts.rec_area(k, b, "jj", [0.0] * 361, probe, "B", 19)
        f = next(f for f in k.facts if f["type"] == "rec_area")
        self.assertEqual((f["region"], f["count"], f["mark"]), ("左上", 5, "A"))
        text = narrate_template.why_text(f)
        self.assertIn("你的地", text)
        self.assertNotRegex(text, r"[A-T]\d")
        # The same region already told as lost by the move played is not repeated for A.
        k = facts.KeyFacts()
        facts.rec_area(k, b, "jj", [0.0] * 361, probe, "B", 19, avoid_regions={"左上"})
        self.assertFalse(k.has("rec_area"))

    def test_a_rescues_the_group_that_dies(self):
        b = _board(("B", "aa"), ("B", "ba"))
        before = resp([("ca", 2.0, 400, ["ca"]), ("pp", -3.0, 100, [])], 2.0,
                      ownership=own(["aa", "ba"], -0.6))
        after = resp([("ca", -3.0, 400, ["ca"])], -3.0, current="W",
                     ownership=own(["aa", "ba"], -0.9))
        probe = resp([("pp", -1.0, 400, [])], -1.0, current="W",
                     ownership=own(["aa", "ba"], 0.8))
        after_board = b.copy()
        after_board.play_sgf("B", "pp")
        k = facts.mistake_facts(
            kind="mistake", student="B", size=19, number=80, played="pp", move_loss=5.0, severity="mistake",
            segment_moves=1, segment_loss=5.0, before_board=b, after_board=after_board,
            before=before, after=after, peer_policy=None, probe_a=probe,
        )
        self.assertTrue(k.has("rec_revives"))
        self.assertEqual(k.category, "life_death")
        text = " ".join(narrate_template.explain("mistake", k.category, k.facts, k.recommended)["template"])
        self.assertIn("救回来", text)
        self.assertNotRegex(text, r"[A-T]\d")

    def test_near_group_with_a_pass_reply(self):
        b = _board(("B", "aa"), ("B", "ba"), ("W", "ab"))
        k = facts.KeyFacts()
        facts.near_group(k, b, "bb", "B", reply="tt")  # a pass on a 19x19 board
        f = next(f for f in k.facts if f["type"] == "rec_near_group")
        self.assertNotIn("libertiesAfterReply", f)
        self.assertNotIn("replyFar", f)
        self.assertNotIn("紧不了", narrate_template.near_group_text(f))

    def test_white_view_of_revives_and_area(self):
        b = _board(("W", "aa"), ("W", "ba"))
        k = facts.KeyFacts()
        # Black owns the group after ✕, White owns it once A is played.
        facts.rec_revives(k, b, "ca", own(["aa", "ba"], 0.9), own(["aa", "ba"], -0.8), "W", 19)
        self.assertTrue(k.has("rec_revives"))
        k = facts.KeyFacts()
        facts.rec_area(k, _board(), "jj", [0.0] * 361, own(["bb", "cc", "dd", "ee", "ff"], -0.9), "W", 19)
        f = next(f for f in k.facts if f["type"] == "rec_area")
        self.assertEqual((f["region"], f["count"]), ("左上", 5))

    def test_area_flip_uses_region_words(self):
        f = [
            {"id": "f1", "type": "played", "mark": "✕"},
            {"id": "f2", "type": "loss", "scoreLoss": 8, "severity": None},
            {"id": "f3", "type": "area_flip", "region": "左下", "count": 12},
        ]
        out = " ".join(narrate_template.mistake("mistake", f, {"move": "A", "source": "ai"}, table=True))
        self.assertIn("左下这块地", out)
        self.assertNotRegex(out, r"[A-T]\d")


class SummaryTest(unittest.TestCase):
    def test_summary(self):
        kps = [{"kind": "mistake", "category": "life_death"}, {"kind": "mistake", "category": "life_death"},
               {"kind": "missed_punish", "category": "territory"}, {"kind": "good", "category": "territory"}]
        text = narrate_template.summary(kps, False)
        self.assertIn("2 处死活", text)
        self.assertIn("1 处没惩罚对方", text)
        self.assertIn("好棋", text)


if __name__ == "__main__":
    unittest.main()
