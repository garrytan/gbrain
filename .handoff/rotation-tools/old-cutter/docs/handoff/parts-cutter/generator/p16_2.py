#!/usr/bin/env python3
"""p16_2.py: plan revision p16.2 = plan p16.1 + the bounded-reads.ts override texts below
(coordinator ruling EMBER-p16.2-bounded:1625-PST).

Run from the repository root after p16_1.py:
  python3 docs/handoff/parts-cutter/generator/p16_2.py
Each row names a cut and the engine members its own code calls that the merged head's bounded-reads.ts lists in
TYPED_PREPARATION_READS while the cut's copy does not (found by `cut.ts all --bounded-check`, boundedlist.ts). The text
at a cut is the text at the row before it plus one line with that cut's names, inserted before the
'listForcedCutSeqs' line. The 5.1c text starts from blob 83c736c034 (p16.1's text plus readJournalCeiling and
sweepJournalChunk, part 5's fix). No unit or file move: from 6.7 the path's files cut lands the merged head's copy,
which lists every name. Idempotent.
"""
import json, os, subprocess

D = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
PATH = 'src/core/persistence/bounded-reads.ts'
BASE = '83c736c0340ed8595938d9cf479e21bb7ec5147a'  # p16.1's 5.1c text + 'readJournalCeiling', 'sweepJournalChunk'
ANCHOR = "  'listForcedCutSeqs',"
ROWS = [
    # cut, names, the cut's caller files
    ('5.1c', ['readRequestIndexStates'], 'persistence/checkpoint-validation.ts (called from 5.1a; the journal names of 83c736c034: persistence/intent-redaction.ts)'),
    ('5.1e', ['listSourceRecords'], 'source-rows.ts'),
    ('5.1g', ['hasFenceAbsentHold', 'hasPositionedPageFacts', 'listPageTakeRowNums'], 'persistence/canonical-projections.ts'),
    ('5.1h', ['hasLabelledOnlyMemberAmong', 'readAccessTokenAttest', 'readOauthClientAttest', 'readLinkTargetPages', 'readPageHiddenFromWriter',
              'readPagePrivacyHidden', 'readSlugFolderRules'], 'access/labelled-only.ts, access/actor.ts, persistence/authority.ts, persistence/page-visibility.ts'),
    ('5.4', ['hasStaleSegmentChunks', 'listChunkedOccurrences', 'listGlobalPurgeWithdrawals', 'normalizeFenceLines'], 'page-body/projection.ts, page-body/ingest.ts, page-state/snapshot.ts'),
    ('5.8', ['hasGuestSourceRow', 'readPageDatabaseOnlyReason'], 'commands/guests.ts, guests/promote.ts, persistence/unbound-source.ts'),
    ('5.10', ['readLabelGuardTiers'], 'trust/page-write.ts'),
    ('6.5', ['isSharedSkillPackMember', 'readPageFileAliases', 'readPageTombstoneSourcePath'], 'shared-skills/knowledge-guard.ts'),
]

plan_path = os.path.join(D, 'cut-plan.json')
plan = json.load(open(plan_path))
tsv_path = os.path.join(D, 'overrides.tsv')
tsv = open(tsv_path).read().rstrip('\n').split('\n')
# BASE is p16.1's 5.1c text (blob 6b36930443) plus part 5's line; rebuilt here and checked by hash
text = subprocess.run(['git', 'cat-file', 'blob', '6b3693044388979e31912e5df221e07fa603f3b9'], capture_output=True, check=True, text=True).stdout
text = text.replace(ANCHOR, "  'readJournalCeiling', 'sweepJournalChunk',\n" + ANCHOR)
assert subprocess.run(['git', 'hash-object', '--stdin'], input=text, capture_output=True, text=True, check=True).stdout.strip() == BASE
assert plan['prs'].index(plan['files'][PATH]) > plan['prs'].index(ROWS[-1][0])
for cut, names, callers in ROWS:
    assert cut in plan['prs'], cut
    assert text.count(ANCHOR) == 1
    text = text.replace(ANCHOR, '  ' + ' '.join(f"'{n}'," for n in names) + '\n' + ANCHOR)
    dst = os.path.join(D, 'overrides', cut, PATH + '.blob')
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    open(dst, 'w').write(text)
    blob = subprocess.run(['git', 'hash-object', '-w', '--no-filters', dst], capture_output=True, text=True, check=True).stdout.strip()
    old = plan.setdefault('overrides', {}).setdefault(cut, {}).get(PATH)
    if old == blob:
        continue
    why = (f"p16.2: adds {', '.join(names)} to TYPED_PREPARATION_READS, members this cut's src/core/{callers} calls "
           f"(bounded-list check); files cut stays {plan['files'][PATH]} (G text)")
    src = f'blob {BASE[:10]} + rows up to {cut} of generator/p16_2.py'
    tsv = [r for r in tsv if not r.startswith(f'{cut}\t{PATH}\t')] if cut == '5.1c' else tsv
    plan['overrides'][cut][PATH] = blob
    tsv.append(f'{cut}\t{PATH}\t{blob}\t{src}\t{why}')
    print(f'override {cut} {PATH} -> {blob}')
json.dump(plan, open(plan_path, 'w'), indent=0, sort_keys=True)
open(tsv_path, 'w').write('\n'.join(tsv) + '\n')
