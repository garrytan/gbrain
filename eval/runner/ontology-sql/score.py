#!/usr/bin/env python3
"""Score ontology-sql predictions with NVIDIA's own execution-match rule.

Every arm (C1, C2, AO, GB, GBPLUS) writes one Prediction per task and model (eval/runner/ontology-sql/types.ts).
This script runs each prediction's SQL and the task's gold SQL against the task's database and compares the two
result sets with the comparison NVIDIA's Auto-Ontology eval uses, vendored unchanged from
github.com/NVIDIA/auto-ontology-eval at 871bb9244ae8efc57a950721e4496dbb4c3adbb5 (vendor/exec_match.py):
BIRD's unordered set equality over row tuples for wwi, bird-minidev, fdabench-lite and ci-slice, and BEAVER's
stringify-and-strip rule for beaver-dw (matcher_for), with NVIDIA's per-dataset query timeout (timeout_for).

What it deliberately does not take from NVIDIA's harness:
  - Gym's in-harness rewards. A transport or harness failure there scores zero, which lets an infrastructure
    failure pass as a wrong answer. Here transport_error, harness_error and budget_refused rows get
    correct=null and are never counted wrong; no_output and model_refusal are misses (correct=false).
  - BIRD's shared prediction-and-gold time limit and BEAVER's failed-gold-scored-as-empty rule. Gold runs once
    per task, before any prediction, with the dataset's full limit. A gold query that fails or times out sets
    gold_failed and correct=null for that task in every arm, so a slow prediction can never knock a question
    out of the analysis set and no arm is scored against a gold that never ran.
  BEAVER's other official rule stays: an answered prediction whose SQL errors or times out on beaver-dw is an
  empty result (ERRORS_AS_EMPTY), so it matches only an empty gold.

Scoring runs offline and serially after the answers are in. Databases open read-only: SQLite through
file:...?mode=ro&immutable=1 with an authorizer that allows only reads, Postgres with default_transaction_read_only
and statement_timeout, MySQL in a read-only session and transaction with MAX_EXECUTION_TIME. Each SQLite file is
hashed before and after scoring and the run refuses if any changed. A database that cannot be reached (a connection
that fails or breaks, a SQLite file that will not open) is never read as a wrong or failed query: the whole pass
refuses with OSQL_SCORE_DATABASE_UNAVAILABLE and writes nothing, so a gold query never drops a question and a
prediction never scores wrong (or, on BEAVER, right against an empty gold) because the server went away. Refusals are
typed (ScoreError: a code, the problem and a fix line) and write nothing.

Python 3 standard library only. psycopg and pymysql are imported lazily, only when a Postgres or MySQL database is
in the run.

Usage:
  python3 eval/runner/ontology-sql/score.py --tasks <tasks.jsonl> --databases <databases.json> \
      --predictions <predictions.jsonl> --out <scored.jsonl> [--default-timeout 30]
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sqlite3
import sys
import tempfile
import threading
from pathlib import Path
from typing import Any, Callable, Optional
from urllib.parse import quote

sys.path.insert(0, str(Path(__file__).resolve().parent / "vendor"))
import exec_match  # noqa: E402

ResultSet = list[tuple[Any, ...]]
# (rows, status): status "" with rows, else "error" (the query failed), "timeout", or "unavailable" (the database
# could not be reached or the connection broke; never the query's fault).
QueryResult = tuple[Optional[ResultSet], str]
UNAVAILABLE = "unavailable"

DEFAULT_TIMEOUT_S = 30.0

# Our dataset ids to the names NVIDIA's exec_match keys its rules by (ontology_sql_eval/gym/tasks.py DATASETS).
# ci-slice is our synthetic CI database; it takes the default BIRD rule like every name NVIDIA does not list.
NVIDIA_DATASET = {
    "wwi": "wideworldimporters",
    "bird-minidev": "bird",
    "fdabench-lite": "fdabench",
    "beaver-dw": "beaverbench",
    "ci-slice": "ci-slice",
}

OUTCOMES = ("answered", "no_output", "model_refusal", "transport_error", "harness_error", "budget_refused")
UNSCORED_OUTCOMES = frozenset({"transport_error", "harness_error", "budget_refused"})
MISS_OUTCOMES = frozenset({"no_output", "model_refusal"})
DIALECTS = ("sqlite", "postgres", "mysql")

_READ_ACTIONS = frozenset({sqlite3.SQLITE_SELECT, sqlite3.SQLITE_READ, sqlite3.SQLITE_FUNCTION, sqlite3.SQLITE_RECURSIVE})


class ScoreError(Exception):
    """A refusal: nothing is written. The code is stable for tests and callers; fix says what to do."""

    def __init__(self, code: str, message: str, fix: str) -> None:
        super().__init__(f"{code}: {message}")
        self.code = code
        self.message = message
        self.fix = fix


def score_rule_for(dataset: str) -> str:
    """'beaver' when NVIDIA's matcher for the dataset is BEAVER's rule, else 'bird'."""
    return "beaver" if exec_match.matcher_for(NVIDIA_DATASET[dataset]) is exec_match.beaver_result_match else "bird"


def _read_only_authorizer(action: int, *_args: Any) -> int:
    return sqlite3.SQLITE_OK if action in _READ_ACTIONS else sqlite3.SQLITE_DENY


def run_sqlite(path: str, sql: str, timeout_s: float) -> QueryResult:
    """One query on a fresh read-only, immutable connection; interrupted at the limit. Mirrors NVIDIA's _run_sqlite."""
    try:
        conn = sqlite3.connect(f"file:{quote(path)}?mode=ro&immutable=1", uri=True)
        conn.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchall()
    except Exception:
        return None, UNAVAILABLE
    fired = threading.Event()

    def interrupt() -> None:
        fired.set()
        conn.interrupt()

    timer = threading.Timer(timeout_s, interrupt)
    try:
        conn.text_factory = lambda b: b.decode(errors="ignore")
        conn.set_authorizer(_read_only_authorizer)
        timer.start()
        return conn.execute(sql).fetchall(), ""
    except Exception:
        return None, "timeout" if fired.is_set() else "error"
    finally:
        timer.cancel()
        conn.close()


def run_postgres(dsn: str, sql: str, timeout_s: float) -> QueryResult:
    import psycopg

    options = f"-c default_transaction_read_only=on -c statement_timeout={int(timeout_s * 1000)}"
    try:
        conn = psycopg.connect(dsn, options=options, connect_timeout=10)
    except Exception:
        return None, UNAVAILABLE
    try:
        with conn.cursor() as cur:
            cur.execute(sql)
            return cur.fetchall(), ""
    except psycopg.errors.QueryCanceled:
        return None, "timeout"
    except Exception:
        return None, UNAVAILABLE if conn.broken or conn.closed else "error"
    finally:
        try:
            conn.rollback()
        except Exception:
            pass
        conn.close()


def run_mysql(dsn: str, sql: str, timeout_s: float) -> QueryResult:
    import pymysql

    try:
        conn = pymysql.connect(**exec_match._mysql_params(dsn), connect_timeout=10, read_timeout=int(timeout_s) + 5)
    except Exception:
        return None, UNAVAILABLE
    try:
        with conn.cursor() as cur:
            cur.execute("SET SESSION TRANSACTION READ ONLY")
            cur.execute(f"SET SESSION MAX_EXECUTION_TIME = {int(timeout_s * 1000)}")
            cur.execute("START TRANSACTION READ ONLY")
            cur.execute(sql)
            return list(cur.fetchall()), ""
    except pymysql.err.MySQLError as e:
        code = e.args[0] if e.args else None
        if code in (3024, 2013):
            return None, "timeout"
        return None, UNAVAILABLE if code in MYSQL_GONE or not conn.open else "error"
    except Exception:
        return None, UNAVAILABLE if not conn.open else "error"
    finally:
        try:
            conn.rollback()
        except Exception:
            pass
        finally:
            conn.close()


# MySQL client errors that mean the server or the connection went away (CR_CONNECTION_ERROR, CR_CONN_HOST_ERROR,
# CR_SERVER_GONE_ERROR, CR_SERVER_LOST_EXTENDED).
MYSQL_GONE = frozenset({2002, 2003, 2006, 2055})


RUNNERS: dict[str, Callable[[str, str, float], QueryResult]] = {
    "sqlite": run_sqlite,
    "postgres": run_postgres,
    "mysql": run_mysql,
}


def _run(dialect: str, dsn: str, sql: str, timeout_s: float, db_id: str = "?") -> QueryResult:
    rows, status = RUNNERS[dialect](dsn, sql, timeout_s)
    _need(status != UNAVAILABLE, "OSQL_SCORE_DATABASE_UNAVAILABLE",
          f"{dialect} database {db_id} could not be reached or its connection broke during scoring",
          "bring the database back (check the container or file), then rescore the same inputs; no output was written")
    return rows, status


def file_sha256(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _need(cond: bool, code: str, message: str, fix: str) -> None:
    if not cond:
        raise ScoreError(code, message, fix)


def _check_inputs(tasks: list[dict], databases: list[dict], predictions: list[dict]):
    task_index: dict[tuple[str, str], dict] = {}
    for t in tasks:
        _need(isinstance(t, dict) and isinstance(t.get("id"), str) and isinstance(t.get("gold_sql"), str),
              "OSQL_SCORE_BAD_TASK", f"task {t!r:.120} needs a string id and gold_sql", "regenerate tasks.jsonl as OsqlTask rows (types.ts)")
        _need(t.get("dataset") in NVIDIA_DATASET, "OSQL_SCORE_UNKNOWN_DATASET",
              f"task {t['id']} has dataset {t.get('dataset')!r}", f"use one of {', '.join(NVIDIA_DATASET)}")
        key = (t["dataset"], t["id"])
        _need(key not in task_index, "OSQL_SCORE_DUPLICATE_TASK", f"task {t['id']} appears twice in {t['dataset']}", "drop the duplicate row from tasks.jsonl")
        task_index[key] = t

    db_by_id: dict[str, dict] = {}
    for d in databases:
        _need(isinstance(d, dict) and isinstance(d.get("db_id"), str) and d.get("dialect") in DIALECTS and isinstance(d.get("dsn"), str),
              "OSQL_SCORE_BAD_DATABASE", f"database entry {str(d.get('db_id') if isinstance(d, dict) else d)[:80]} needs db_id, dialect ({'/'.join(DIALECTS)}) and dsn",
              "write databases.json as a list of OsqlDatabase (types.ts)")
        _need(d["db_id"] not in db_by_id, "OSQL_SCORE_DUPLICATE_DATABASE", f"db_id {d['db_id']} appears twice", "keep one entry per db_id in databases.json")
        db_by_id[d["db_id"]] = d

    seen: set[tuple] = set()
    for p in predictions:
        _need(isinstance(p, dict) and isinstance(p.get("task_id"), str), "OSQL_SCORE_BAD_PREDICTION",
              f"prediction {p!r:.120} has no task_id", "write predictions.jsonl as Prediction rows (types.ts)")
        key = (p.get("dataset"), p["task_id"])
        _need(key in task_index, "OSQL_SCORE_UNKNOWN_TASK", f"prediction for {key[1]} in {key[0]!r} matches no task",
              "pass the tasks.jsonl the predictions were made from")
        _need(p.get("outcome") in OUTCOMES, "OSQL_SCORE_BAD_PREDICTION", f"prediction for {p['task_id']} has outcome {p.get('outcome')!r}",
              f"use one of {', '.join(OUTCOMES)}")
        _need(p.get("sql") is None or isinstance(p.get("sql"), str), "OSQL_SCORE_BAD_PREDICTION",
              f"prediction for {p['task_id']} has a non-string sql", "write sql as a string or null")
        unit = (p.get("dataset"), p["task_id"], p.get("arm"), p.get("model"), p.get("evidence_condition"), p.get("attempt"))
        _need(unit not in seen, "OSQL_SCORE_DUPLICATE_PREDICTION", f"two predictions for {unit}",
              "keep one row per task, arm, model, evidence condition and attempt")
        seen.add(unit)

    used_tasks = sorted({(p["dataset"], p["task_id"]) for p in predictions})
    used_dbs: dict[str, dict] = {}
    for key in used_tasks:
        t = task_index[key]
        d = db_by_id.get(t.get("db_id"))
        _need(d is not None, "OSQL_SCORE_UNKNOWN_DATABASE", f"task {t['id']} names db_id {t.get('db_id')!r}, which databases.json lacks",
              "add the database to databases.json")
        _need(t.get("dialect") in (None, d["dialect"]), "OSQL_SCORE_DIALECT_MISMATCH",
              f"task {t['id']} is {t.get('dialect')} but database {d['db_id']} is {d['dialect']}", "fix the task's dialect or the database entry")
        used_dbs[d["db_id"]] = d

    for d in used_dbs.values():
        if d["dialect"] == "sqlite":
            _need(os.path.isabs(d["dsn"]) and os.path.isfile(d["dsn"]), "OSQL_SCORE_DATABASE_MISSING",
                  f"SQLite database {d['db_id']} is not a file at an absolute path: {d['dsn']}", "build the database and give its absolute path as dsn")
    for dialect, module, package in (("postgres", "psycopg", "psycopg[binary]"), ("mysql", "pymysql", "pymysql")):
        if any(d["dialect"] == dialect for d in used_dbs.values()):
            try:
                __import__(module)
            except ImportError:
                raise ScoreError("OSQL_SCORE_DRIVER_MISSING", f"{dialect} databases need the {module} module",
                                 f"install {package} for this python3, then rerun")
    return task_index, used_dbs, used_tasks


def score(tasks: list[dict], databases: list[dict], predictions: list[dict], default_timeout: float = DEFAULT_TIMEOUT_S) -> list[dict]:
    """Return one ScoredRow per prediction, in input order. Raises ScoreError and returns nothing on refusal."""
    task_index, used_dbs, used_tasks = _check_inputs(tasks, databases, predictions)
    sqlite_files = sorted(d["dsn"] for d in used_dbs.values() if d["dialect"] == "sqlite")
    before = {path: file_sha256(path) for path in sqlite_files}

    gold: dict[tuple[str, str], Optional[ResultSet]] = {}
    for key in used_tasks:
        t = task_index[key]
        d = used_dbs[t["db_id"]]
        rows, _ = _run(d["dialect"], d["dsn"], t["gold_sql"], exec_match.timeout_for(NVIDIA_DATASET[t["dataset"]], default_timeout), d["db_id"])
        gold[key] = rows

    scored: list[dict] = []
    for p in predictions:
        key = (p["dataset"], p["task_id"])
        t = task_index[key]
        d = used_dbs[t["db_id"]]
        name = NVIDIA_DATASET[t["dataset"]]
        gold_rows = gold[key]
        sql = (p.get("sql") or "").strip()
        if p["outcome"] in UNSCORED_OUTCOMES or gold_rows is None:
            correct: Optional[bool] = None
        elif p["outcome"] in MISS_OUTCOMES or not sql:
            correct = False
        else:
            rows, _ = _run(d["dialect"], d["dsn"], sql, exec_match.timeout_for(name, default_timeout), d["db_id"])
            if rows is None:
                correct = bool(exec_match.matcher_for(name)(gold_rows, [])) if name in exec_match.ERRORS_AS_EMPTY else False
            else:
                correct = bool(exec_match.matcher_for(name)(gold_rows, rows))
        scored.append({**p, "correct": correct, "score_rule": score_rule_for(t["dataset"]), "gold_failed": gold_rows is None})

    changed = [path for path in sqlite_files if file_sha256(path) != before[path]]
    _need(not changed, "OSQL_SCORE_DATABASE_CHANGED", f"scoring changed {', '.join(changed)}",
          "rebuild the database from its source, find the query that wrote to it, and rescore; no output was written")
    return scored


def _read_jsonl(path: str, what: str) -> list[dict]:
    rows = []
    try:
        with open(path, encoding="utf-8") as f:
            for n, line in enumerate(f, 1):
                if line.strip():
                    try:
                        rows.append(json.loads(line))
                    except json.JSONDecodeError as e:
                        raise ScoreError("OSQL_SCORE_BAD_JSON", f"{path}:{n} is not JSON ({e.msg})", f"fix line {n} of the {what} file")
    except OSError as e:
        raise ScoreError("OSQL_SCORE_INPUT_MISSING", f"cannot read {what} file {path} ({e.strerror})", f"pass an existing {what} file")
    return rows


def _read_json(path: str, what: str) -> Any:
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except OSError as e:
        raise ScoreError("OSQL_SCORE_INPUT_MISSING", f"cannot read {what} file {path} ({e.strerror})", f"pass an existing {what} file")
    except json.JSONDecodeError as e:
        raise ScoreError("OSQL_SCORE_BAD_JSON", f"{path} is not JSON ({e.msg})", f"fix the {what} file")


def write_jsonl_atomic(path: str, rows: list[dict]) -> None:
    out_dir = os.path.dirname(os.path.abspath(path))
    os.makedirs(out_dir, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=out_dir, prefix=".score-", suffix=".jsonl")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            for row in rows:
                f.write(json.dumps(row, sort_keys=True) + "\n")
        os.replace(tmp, path)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Score ontology-sql predictions with NVIDIA's exec_match rule.")
    parser.add_argument("--tasks", required=True, help="tasks.jsonl of OsqlTask rows")
    parser.add_argument("--databases", required=True, help="databases.json, a list of OsqlDatabase")
    parser.add_argument("--predictions", required=True, help="predictions.jsonl of Prediction rows")
    parser.add_argument("--out", required=True, help="where to write scored.jsonl (ScoredRow rows)")
    parser.add_argument("--default-timeout", type=float, default=DEFAULT_TIMEOUT_S,
                        help="query limit in seconds where NVIDIA's timeout_for sets none (default 30)")
    args = parser.parse_args(argv)
    try:
        databases = _read_json(args.databases, "databases")
        _need(isinstance(databases, list), "OSQL_SCORE_BAD_DATABASE", f"{args.databases} is not a list", "write databases.json as a list of OsqlDatabase")
        rows = score(_read_jsonl(args.tasks, "tasks"), databases, _read_jsonl(args.predictions, "predictions"), args.default_timeout)
    except ScoreError as e:
        print(f"score.py: {e.code}: {e.message}\n  fix: {e.fix}", file=sys.stderr)
        return 2
    write_jsonl_atomic(args.out, rows)
    right = sum(r["correct"] is True for r in rows)
    wrong = sum(r["correct"] is False for r in rows)
    gold_failed = len({(r["dataset"], r["task_id"]) for r in rows if r["gold_failed"]})
    print(f"score.py: {len(rows)} predictions: {right} correct, {wrong} wrong, {len(rows) - right - wrong} unscored; "
          f"gold failed on {gold_failed} tasks; wrote {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
