#!/usr/bin/env python3
"""Tests for eval/runner/ontology-sql/score.py and its vendored NVIDIA matcher.

Part 1 replays NVIDIA's own tests/gym cases (github.com/NVIDIA/auto-ontology-eval at
871bb9244ae8efc57a950721e4496dbb4c3adbb5, tests/gym/test_beaver_match.py and tests/gym/test_bird_official.py,
Apache-2.0) through vendor/exec_match.py, so a drift between the copy and NVIDIA's behaviour fails here. NVIDIA's
BEAVER cases compare against the official evaluator port (tests/gym/beaver_reference.py), which needs pandas; its
outcomes were computed once at that commit and are fixed below as OFFICIAL.

Part 2 covers what score.py adds: read-only execution, the timeout, the dataset mapping and the refusal when a
database file changes during scoring. test/eval/ontology-sql-score.test.ts runs this file under bun test, so CI
runs it in the test shards (scripts/ci-tested-tree.ts SPAWNED_PYTHON_TESTS). Standard library only; run alone with
python3 eval/runner/ontology-sql/test_score.py.
"""

from __future__ import annotations

import asyncio
import os
import sqlite3
import sys
import tempfile
import unittest
from decimal import Decimal
from pathlib import Path
from typing import Optional

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(Path(__file__).resolve().parent))
import score  # noqa: E402
from score import exec_match  # noqa: E402

# tests/gym/test_beaver_match.py CASES, with the official evaluator's outcome for each.
CASES = [
    ("identical", [(1, "a")], [(1, "a")], True),
    ("row order", [(1, "a"), (2, "b")], [(2, "b"), (1, "a")], True),
    ("duplicate rows", [(1,)], [(1,), (1,)], True),
    ("decimal trailing zeros", [(Decimal("150.250"),)], [(Decimal("150.25"),)], False),
    ("decimal vs float", [(Decimal("150.25"),)], [(150.25,)], True),
    ("int vs str", [(1,)], [("1",)], True),
    ("whitespace", [(" a",)], [("a",)], True),
    ("column count", [(1,)], [(1, "x")], False),
    ("both empty", [], [], True),
    ("gold empty only", [], [(1,)], False),
    ("pred empty only", [(1,)], [], False),
    ("multi row multi col", [(1, "a"), (2, "b")], [(2, "b"), (1, "a")], True),
]

# tests/gym/test_beaver_match.py SCORING_CASES: (label, dataset, gold, pred, expected (match, error_tag, gold_result)).
SCORING_CASES = [
    ("nonempty match", "beaverbench", ([(1,)], ""), ([(1,)], ""), (True, None, "nonempty_gold")),
    ("empty gold, empty pred", "beaverbench", ([], ""), ([], ""), (True, None, "empty_gold")),
    ("empty gold, failed pred", "beaverbench", ([], ""), (None, "error"), (True, None, "empty_gold")),
    ("empty gold, no pred", "beaverbench", ([], ""), None, (True, None, "empty_gold")),
    ("nonempty gold, no pred", "beaverbench", ([(1,)], ""), None, (False, None, "nonempty_gold")),
    ("failed gold, empty pred", "beaverbench", (None, "timeout"), ([], ""), (True, None, "failed_gold")),
    ("failed gold, failed pred", "beaverbench", (None, "error"), (None, "timeout"), (True, None, "failed_gold")),
    ("failed gold, rows pred", "beaverbench", (None, "timeout"), ([(1,)], ""), (False, None, "failed_gold")),
    ("fdabench failed pred", "fdabench", ([], ""), (None, "timeout"), (False, "pred_sql_timeout", "empty_gold")),
    ("fdabench no pred", "fdabench", ([], ""), None, (False, "pred_sql_missing", "empty_gold")),
    ("fdabench failed gold", "fdabench", (None, "timeout"), ([], ""), (False, "gold_sql_timeout", None)),
    ("fdabench failed gold, no pred", "fdabench", (None, "error"), None, (False, "gold_sql_error", None)),
]


class _CannedExecutor:
    def __init__(self, results):
        self._results = results

    async def execute(self, db_id, sql):
        return self._results[sql]


class _TimedExecutor:
    """tests/gym/test_bird_official.py FakeExecutor: canned rows after a canned delay, honouring the limit."""

    def __init__(self, results: dict, timeout_s: float = 1.0) -> None:
        self.results = results
        self.timeout_s = timeout_s
        self.calls: list[tuple[str, float]] = []

    async def execute(self, db_id: str, sql: str, *, timeout_s: Optional[float] = None):
        limit = self.timeout_s if timeout_s is None else timeout_s
        self.calls.append((sql, limit))
        seconds, rows = self.results[sql]
        if seconds > limit:
            await asyncio.sleep(limit)
            return None, "timeout"
        await asyncio.sleep(seconds)
        return (rows, "") if rows is not None else (None, "error")


def _bird(ex, dataset, pred="pred"):
    return asyncio.run(exec_match.execute_and_compare(ex, "db", "gold", pred, dataset))


class NvidiaParity(unittest.TestCase):
    def test_beaver_rule_matches_the_official_evaluator(self):
        for label, gold, pred, official in CASES:
            with self.subTest(label):
                self.assertIs(exec_match.beaver_result_match(gold, pred), official)

    def test_beaverbench_routes_to_the_beaver_rule(self):
        self.assertIs(exec_match.matcher_for("beaverbench"), exec_match.beaver_result_match)
        for dataset in ("bird", "fdabench", "wideworldimporters", ""):
            self.assertIs(exec_match.matcher_for(dataset), exec_match.result_sets_match)

    def test_the_two_rules_genuinely_differ(self):
        gold, pred = [(Decimal("150.250"),)], [(Decimal("150.25"),)]
        self.assertIs(exec_match.result_sets_match(gold, pred), True)
        self.assertIs(exec_match.beaver_result_match(gold, pred), False)

    def test_beaverbench_uses_the_official_timeout(self):
        self.assertEqual(exec_match.timeout_for("beaverbench", 30.0), 10.0)
        for dataset in ("bird", "fdabench", "wideworldimporters", ""):
            self.assertEqual(exec_match.timeout_for(dataset, 30.0), 30.0)

    def test_execute_and_compare(self):
        for label, dataset, gold, pred, expected in SCORING_CASES:
            with self.subTest(label):
                ex = _CannedExecutor({"gold": gold, "pred": pred})
                got = asyncio.run(exec_match.execute_and_compare(ex, "db", "gold", None if pred is None else "pred", dataset))
                self.assertEqual(got, expected)

    def test_failed_queries_score_like_the_official_evaluator(self):
        # Official outcomes for (gold, pred) when a failed query is an empty result.
        for gold, pred, official in (([], [], True), ([(1,)], [], False), ([], [(1,)], False)):
            ex = _CannedExecutor({"gold": (gold, "") if gold else (None, "error"), "pred": (pred, "") if pred else (None, "timeout")})
            match, _, _ = asyncio.run(exec_match.execute_and_compare(ex, "db", "gold", "pred", "beaverbench"))
            self.assertIs(match, official, (gold, pred))

    def test_bird_match_uses_set_equality(self):
        ex = _TimedExecutor({"pred": (0, [(1,), (2,), (2,)]), "gold": (0, [(2,), (1,)])})
        self.assertEqual(_bird(ex, "bird"), (True, None, "nonempty_gold"))

    def test_bird_prediction_runs_first_and_gold_gets_what_is_left(self):
        ex = _TimedExecutor({"pred": (0.6, [(1,)]), "gold": (0.6, [(1,)])}, timeout_s=1.0)
        self.assertEqual(_bird(ex, "bird"), (False, "gold_sql_scored", "failed_gold"))
        self.assertEqual([sql for sql, _ in ex.calls], ["pred", "gold"])
        self.assertTrue(ex.calls[0][1] == 1.0 and ex.calls[1][1] < 0.5)

    def test_same_queries_score_on_a_dataset_with_separate_limits(self):
        ex = _TimedExecutor({"pred": (0.6, [(1,)]), "gold": (0.6, [(1,)])}, timeout_s=1.0)
        self.assertEqual(_bird(ex, "fdabench"), (True, None, "nonempty_gold"))

    def test_bird_failed_gold_is_scored_not_excluded(self):
        for gold in ((0, None), (5, [(1,)])):
            ex = _TimedExecutor({"pred": (0, [(1,)]), "gold": gold})
            self.assertEqual(_bird(ex, "bird"), (False, "gold_sql_scored", "failed_gold"))

    def test_failed_gold_still_excludes_on_other_datasets(self):
        ex = _TimedExecutor({"pred": (0, [(1,)]), "gold": (0, None)})
        self.assertEqual(_bird(ex, "fdabench"), (False, "gold_sql_error", None))

    def test_bird_failed_prediction_is_a_miss_with_gold_still_tagged(self):
        ex = _TimedExecutor({"pred": (0, None), "gold": (0, [])})
        self.assertEqual(_bird(ex, "bird"), (False, "pred_sql_error", "empty_gold"))

    def test_bird_missing_prediction_is_a_miss(self):
        ex = _TimedExecutor({"gold": (0, [(1,)])})
        self.assertEqual(_bird(ex, "bird", pred=None), (False, "pred_sql_missing", "nonempty_gold"))


def _build_db(directory: str) -> str:
    path = os.path.join(directory, "ci_wholesale.sqlite")
    conn = sqlite3.connect(path)
    conn.executescript((ROOT / "eval/runner/ontology-sql/fixtures/ci-slice/build.sql").read_text())
    conn.commit()
    conn.close()
    return path


class ScorerAdditions(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = _build_db(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_every_dataset_id_maps_to_an_nvidia_rule(self):
        self.assertEqual(sorted(score.NVIDIA_DATASET), ["beaver-dw", "bird-minidev", "ci-slice", "fdabench-lite", "wwi"])
        self.assertEqual(score.score_rule_for("beaver-dw"), "beaver")
        for dataset in ("wwi", "bird-minidev", "fdabench-lite", "ci-slice"):
            self.assertEqual(score.score_rule_for(dataset), "bird")

    def test_writes_and_side_files_are_refused(self):
        before = score.file_sha256(self.db)
        side = os.path.join(self.tmp.name, "side.db")
        for sql in ("DELETE FROM customers", "UPDATE customers SET city = 'x'", "CREATE TEMP TABLE z(a)",
                    f"ATTACH DATABASE '{side}' AS side", f"VACUUM INTO '{side}'", "PRAGMA journal_mode = WAL"):
            with self.subTest(sql):
                self.assertEqual(score.run_sqlite(self.db, sql, 5.0), (None, "error"))
        self.assertFalse(os.path.exists(side))
        self.assertEqual(score.file_sha256(self.db), before)
        self.assertEqual(score.run_sqlite(self.db, "SELECT COUNT(*) FROM customers", 5.0), ([(4,)], ""))

    def test_a_runaway_query_times_out(self):
        sql = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT max(x) FROM c"
        self.assertEqual(score.run_sqlite(self.db, sql, 0.5), (None, "timeout"))

    def test_a_changed_database_refuses_the_whole_run(self):
        task = {"id": "t1", "dataset": "ci-slice", "db_id": "ci_wholesale", "dialect": "sqlite", "gold_sql": "SELECT 1"}
        pred = {"task_id": "t1", "dataset": "ci-slice", "arm": "C2", "model": "m", "evidence_condition": "with-evidence",
                "attempt": 1, "outcome": "answered", "sql": "SELECT 1"}
        original = score.RUNNERS["sqlite"]

        def writing_runner(path, sql, timeout_s):
            with sqlite3.connect(path) as conn:
                conn.execute("INSERT INTO customers VALUES (NULL, 'Leak', 'Nowhere', NULL)")
            return original(path, sql, timeout_s)

        score.RUNNERS["sqlite"] = writing_runner
        try:
            with self.assertRaises(score.ScoreError) as caught:
                score.score([task], [{"db_id": "ci_wholesale", "dialect": "sqlite", "dsn": self.db}], [pred])
        finally:
            score.RUNNERS["sqlite"] = original
        self.assertEqual(caught.exception.code, "OSQL_SCORE_DATABASE_CHANGED")

    def test_errors_score_as_empty_only_on_beaver(self):
        tasks = [{"id": f"t-{ds}", "dataset": ds, "db_id": "ci_wholesale", "dialect": "sqlite",
                  "gold_sql": "SELECT customer_name FROM customers WHERE city = 'Atlantis'"} for ds in ("beaver-dw", "ci-slice")]
        preds = [{"task_id": t["id"], "dataset": t["dataset"], "arm": "C2", "model": "m", "evidence_condition": "with-evidence",
                  "attempt": 1, "outcome": "answered", "sql": "SELECT nope FROM customers"} for t in tasks]
        rows = score.score(tasks, [{"db_id": "ci_wholesale", "dialect": "sqlite", "dsn": self.db}], preds)
        self.assertEqual([(r["dataset"], r["correct"], r["score_rule"]) for r in rows],
                         [("beaver-dw", True, "beaver"), ("ci-slice", False, "bird")])

    def test_a_database_outage_refuses_the_pass_instead_of_scoring(self):
        tasks = [{"id": f"t-{ds}", "dataset": ds, "db_id": "ci_wholesale", "dialect": "sqlite",
                  "gold_sql": "SELECT customer_name FROM customers WHERE city = 'Atlantis'"} for ds in ("beaver-dw", "ci-slice")]
        preds = [{"task_id": t["id"], "dataset": t["dataset"], "arm": "C2", "model": "m", "evidence_condition": "with-evidence",
                  "attempt": 1, "outcome": "answered", "sql": "SELECT customer_name FROM customers WHERE city = 'Atlantis'"} for t in tasks]
        dbs = [{"db_id": "ci_wholesale", "dialect": "sqlite", "dsn": self.db}]
        original = score.RUNNERS["sqlite"]
        for down_on in ("gold", "prediction"):
            calls = {"n": 0}

            def flaky(path, sql, timeout_s):
                calls["n"] += 1
                if down_on == "gold" or calls["n"] > len(tasks):
                    return None, score.UNAVAILABLE
                return original(path, sql, timeout_s)

            score.RUNNERS["sqlite"] = flaky
            try:
                with self.subTest(down_on), self.assertRaises(score.ScoreError) as caught:
                    score.score(tasks, dbs, preds)
                self.assertEqual(caught.exception.code, "OSQL_SCORE_DATABASE_UNAVAILABLE")
            finally:
                score.RUNNERS["sqlite"] = original
        self.assertEqual([r["correct"] for r in score.score(tasks, dbs, preds)], [True, True])

    def test_runners_tell_an_unreachable_database_from_a_failed_query(self):
        missing = os.path.join(self.tmp.name, "gone.sqlite")
        self.assertEqual(score.run_sqlite(missing, "SELECT 1", 5.0), (None, score.UNAVAILABLE))
        self.assertEqual(score.run_sqlite(self.db, "SELECT nope FROM customers", 5.0), (None, "error"))
        try:
            import psycopg  # noqa: F401
        except ImportError:
            return
        import socket
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
        self.assertEqual(score.run_postgres(f"postgresql://u:p@127.0.0.1:{port}/db", "SELECT 1", 5.0), (None, score.UNAVAILABLE))


if __name__ == "__main__":
    unittest.main(verbosity=1)
