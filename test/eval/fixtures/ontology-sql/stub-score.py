"""Stand-in for eval/runner/ontology-sql/score.py in the ontology-sql runner tests.

It honours score.py's command line (--tasks, --databases, --predictions, --out) and writes one ScoredRow per
prediction. It does not run SQL: a row is correct when the predicted SQL is the gold SQL, which is all the CI slice's
scripted model ever submits. The real scorer replaces it once it is in the checkout.
"""
import argparse
import json

parser = argparse.ArgumentParser()
for name in ("--tasks", "--databases", "--predictions", "--out"):
    parser.add_argument(name, required=True)
args = parser.parse_args()
gold = {}
with open(args.tasks) as fh:
    for line in fh:
        if line.strip():
            task = json.loads(line)
            gold[task["id"]] = task["gold_sql"]
with open(args.databases) as fh:
    json.load(fh)
with open(args.predictions) as fh, open(args.out, "w") as out:
    for line in fh:
        if not line.strip():
            continue
        p = json.loads(line)
        scored = p["outcome"] in ("answered", "no_output", "model_refusal")
        correct = (p["sql"] or "").strip() == gold[p["task_id"]].strip() if scored else None
        out.write(json.dumps({**p, "correct": correct, "score_rule": "bird", "gold_failed": False}) + "\n")
