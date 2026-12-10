import json
loc = ["rust/crates/gbrain-store/src/facts/embed_backfill.rs:135","src/core/facts/embedding-stale-members.ts:38","src/core/engine-sql/part7-facts.ts:81","src/core/engine-sql/embedding-install.ts:62","src/core/chronicle/backfill.ts:137","src/core/rust-engine/store-members/trust-withdrawals.ts:14","src/core/rust-engine/owner-ipc/confirming-reads.ts:787","test/engine-parity/part7-seeded-embedding-withdrawal.test.ts:112","src/core/embed-facts.ts:200","rust/crates/gbrain-store/src/facts/part7_repair33.rs:112"]
cat = ["auth","correctness","correctness","correctness","correctness","correctness","correctness","testing","correctness","performance"]
summ = [
 "A withdrawn scope-page claim (page_slug memory/scope, entity_slug null) can reach the embedding provider: the stale scan checks only the * withdrawal for that row.",
 "The SQL installer compares xmin; a transaction that scans a fact and edits it again before install could mark an old vector current.",
 "The SQL relink member sends every action other than link to the retire update, so an unknown action retires a live fact.",
 "Disabling embeddings can commit while a Postgres batch installs vectors: FOR SHARE locks no embedding_disabled row when that row is absent.",
 "Rust Chronicle previews recommend --yes, but the apply refuses on its first eligible page.",
 "A cancelled Rust request can still record a fact withdrawal: the adapter does not check the signal after writer admission.",
 "A promotion receipt read can overtake the write it confirms: operator-inspection writes make membersWaitingFor return an empty set.",
 "The end-to-end embedding parity test accepts a Rust raw_sql refusal before it reaches its assertions.",
 "A fact backfill keeps taking row locks after its budget or migration signal expires: the batch installer gets no signal.",
 "Every Rust job deletion decodes the whole migration impact log under the writer lock; one bad row rolls back unrelated deletes."]
disp = {
 1:("noted","owner ruling EMBER-p7-r11-ov1 A: master bug kept at parity (0/2 on every arm, Rust too); the master fix is on branch vorflux/master-scope-embed-withdrawal"),
 2:("noted","owner ruling EMBER-p7-r12-2-4 A: false positive; probe on head and master, PGLite and Postgres: scanned xmin differs from the in-transaction xmin, embedded=0 failures=1, no vector, no hash; no caller reads the batch inside the editing transaction and Rust uses a per-fact write token"),
 3:("fixed","3c17ffc1d2"),
 4:("noted","owner ruling EMBER-p7-r12-2-4 A: master bug kept at parity; row absent: the disable commits in 1-2 ms on master and head, row present: it waits about 500 ms; master embed-facts.ts:205 has the same gap; Rust reads the config inside its write"),
 5:("noted","owner ruling EMBER-p7-r12-5: parity of output; the Rust --yes refusal is a named loss engine_capability_missing/raw_sql"),
 6:("fixed","7e1d2687da"),
 7:("fixed","890cc81bf7"),
 8:("fixed","994a4efe06"),
 9:("fixed","29d9aa8e0b"),
 10:("noted","owner ruling EMBER-p7-capy-0x14: same as p2/outside-voice#8; keep the full 0x12 scan, no storage-format change"),
}
out=[]
for i in range(10):
    p,l = loc[i].rsplit(":",1)
    a,r = disp[i+1]
    f = {"ledger_id":f"p6/outside-voice#{i+1}","path":p,"line":int(l),"category":cat[i],"fingerprint":f"{p}:{l}:{cat[i]}","severity":"CRITICAL","action":a,"summary":summ[i]}
    if a=="noted": f.update(blocking=False, reason=r)
    else: f.update(blocking=True, reason=f"fix commit {r}")
    out.append(f)
spec=[("test/engine-surface-coverage.test.ts",508,"The readChronicleRow smoke depends on the upsertChronicleRow smoke running first."),
      ("test/part7-facts-member-isolation.test.ts",60,"The audit-source test compares a test-local literal with an identical literal and never reads AUDIT_ROW_SOURCES.")]
for j,(p,l,s) in enumerate(spec):
    out.append({"ledger_id":f"p6/specialist-batched#{j+1}","path":p,"line":l,"category":"testing","fingerprint":f"{p}:{l}:testing","severity":"INFORMATIONAL","action":"noted","blocking":False,"summary":s,"reason":"informational test note; recorded in Agent notes, no code change"})
old=[json.loads(x) for x in open("old32.jsonl")]
import datetime
row={"skill":"review","status":"issues_found","issues_found":12,"critical":10,"informational":2,
 "specialists":["specialist-batched","red-team","adversarial-native","outside-voice","targeted"],
 "via":"ship","completed":True,"converged":False,"cycles":0,"pass":6,"review_scope":"frozen","range_base":None,
 "timestamp":datetime.datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ"),
 "findings": out+old}
json.dump(row,open("row.json","w"))
print(len(row["findings"]))
