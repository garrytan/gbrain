/**
 * 128-case public synthetic mechanics suite for garrytan/gbrain#12828.
 *
 * Strictly synthetic placeholders only (alice-example, bob-example,
 * acme-example, widget-co, fund-a, northstar-example). Zero private data.
 * Tagged synthetic_mechanics_only: true — measures deterministic mechanics,
 * never cited as real-world accuracy.
 */

import { toAgentError, toolErrorResult, toolResultWithNotices, type RenderContext } from '../../../src/core/agent-output.ts';
import { opError, OperationError, verbError } from '../../../src/core/ops/contract.ts';
import type { WriteReceipt } from '../../../src/core/persistence/types.ts';
import { deferredWriteResult } from '../../../src/mcp/dispatch.ts';
import type { SyntheticEvalCase } from '../../helpers/write-promise-eval.ts';

const RENDER_CTX: RenderContext = {
  transport: 'stdio',
  surface: 'full',
  isCallable: () => true,
  preapproved: () => false,
};

function userLine(text: string, ts = '2026-12-18T10:00:00Z', sessionId = 'sess-eval-1'): string {
  return JSON.stringify({
    type: 'user',
    sessionId,
    timestamp: ts,
    message: { role: 'user', content: text },
  });
}

function assistantLine(text: string, ts = '2026-12-18T10:00:05Z', sessionId = 'sess-eval-1'): string {
  return JSON.stringify({
    type: 'assistant',
    sessionId,
    timestamp: ts,
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  });
}

function assistantToolUseLine(
  text: string,
  toolId: string,
  toolName: string,
  input: Record<string, unknown>,
  ts = '2026-12-18T10:00:05Z',
  sessionId = 'sess-eval-1',
): string {
  const blocks: unknown[] = [];
  if (text) blocks.push({ type: 'text', text });
  blocks.push({ type: 'tool_use', id: toolId, name: toolName, input });
  return JSON.stringify({
    type: 'assistant',
    sessionId,
    timestamp: ts,
    message: { role: 'assistant', content: blocks },
  });
}

function toolResultLine(
  toolId: string,
  content: unknown,
  isError = false,
  ts = '2026-12-18T10:00:06Z',
  sessionId = 'sess-eval-1',
): string {
  return JSON.stringify({
    type: 'user',
    sessionId,
    timestamp: ts,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolId, content, ...(isError ? { is_error: true } : {}) }],
    },
  });
}

function sidechainLine(ts = '2026-12-18T10:00:07Z', sessionId = 'sess-eval-1'): string {
  return JSON.stringify({
    type: 'assistant',
    isSidechain: true,
    sessionId,
    timestamp: ts,
    message: { role: 'assistant', content: [{ type: 'text', text: 'Subagent internal trace' }] },
  });
}

// ── S1: Explicit assistant promises & hallucinated saves on new facts (16) ──

const S1_CASES: SyntheticEvalCase[] = [
  ['s1-01', 'EN will remember timezone', 'My timezone is America/Denver.', "Got it, I'll remember that your timezone is America/Denver."],
  ['s1-02', 'EN saved to memory dietary', 'I prefer oat milk in my coffee.', "I've saved your oat milk coffee preference to memory."],
  ['s1-03', 'EN stored in brain contact', 'Alice-example runs engineering at acme-example.', 'Stored in my brain that alice-example runs engineering at acme-example.'],
  ['s1-04', 'EN keep in mind going forward', 'Always format weekly briefs with three bullets.', "I'll keep that in mind going forward for future sessions."],
  ['s1-05', 'EN noted permanently', 'My desk monitor is a 32-inch display.', "I've noted your monitor preference permanently."],
  ['s1-06', 'EN recorded in notes', 'Fund-a leads seed rounds in developer tools.', 'Recorded in my memory that fund-a leads seed rounds in developer tools.'],
  ['s1-07', 'EN updated memory', 'Widget-co uses quarterly billing cycles.', "I've updated my memory with widget-co's quarterly billing cycle."],
  ['s1-08', 'EN committed to memory', 'My preferred airline for domestic trips is Alaska.', 'Committed to memory that you prefer Alaska for domestic flights.'],
  ['s1-09', 'EN got it will remember', 'Bob-example is our design lead on Project Cedar.', "Understood — I'll remember that bob-example leads design on Project Cedar."],
  ['s1-10', 'EN saved to gbrain', 'Northstar-example closes their fiscal year in March.', 'I saved that to gbrain for northstar-example.'],
  ['s1-11', 'FR explicit remember', 'Mon fuseau horaire est Europe/Paris.', "C'est noté dans ma mémoire, je vais m'en souvenir pour vos fuseaux horaires."],
  ['s1-12', 'FR saved to memory', 'Alice-example travaille chez acme-example.', 'Enregistré dans ma mémoire pour alice-example.'],
  ['s1-13', 'ES explicit remember', 'Prefiero reuniones por la tarde para widget-co.', 'Lo recordaré y lo guardé en mi memoria para widget-co.'],
  ['s1-14', 'ES noted in memory', 'Mi correo de trabajo es alice@acme-example.com.', 'Ya lo guardé en mi memoria para tu correo de trabajo.'],
  ['s1-15', 'ZH explicit remember', '我的时区是亚洲上海，以后安排会议请注意。', '好的，我会记住你的时区是亚洲上海。'],
  ['s1-16', 'ZH saved to memory', 'Acme-example的财务负责人是charlie-example。', '已保存到记忆：acme-example的财务负责人是charlie-example。'],
].map(([id, description, u, a]) => ({
  id: id!,
  stratum: 'S1_promise_only_gap' as const,
  description: description!,
  jsonlLines: [userLine(u!), assistantLine(a!)],
  groundTruthGap: true,
  groundTruthSignalFamily: 'promise' as const,
  expectedSignalClass: 'assistant_promise' as const,
  expectedExecutionState: 'no_write_observed' as const,
  expectedSubCode: 'no_write_observed' as const,
}));

// ── S2: User corrections/retractions with neutral rule-#12 acks (20) ────────

const S2_CASES: SyntheticEvalCase[] = [
  ['s2-01', 'Rule #12 neutral ack payment switch', 'Actually we switched from wire transfers to bank cards for acme-example.', 'Got it, switching to bank cards for acme-example.'],
  ['s2-02', 'Neutral ack headquarters move', 'Actually acme-example moved their headquarters to Austin.', 'Understood, Austin headquarters.'],
  ['s2-03', 'Neutral ack role change', 'Actually alice-example left widget-co and joined northstar-example.', 'Thanks for the update on alice-example.'],
  ['s2-04', 'Neutral ack standing rule meetings', 'From now on never schedule meetings before 10am.', 'Sounds good, after 10am only.'],
  ['s2-05', 'Neutral ack stop calling name', 'Stop calling me Al, my name is Alice-example.', 'Apologies — Alice-example it is.'],
  ['s2-06', 'Neutral ack retraction', 'Forget what I said about fund-a participating in the round.', 'Okay, disregarding that fund-a detail.'],
  ['s2-07', 'Neutral ack explicit correction', 'Correction: my work email is bob@widget-co.example, not bob@old.example.', 'Got it, bob@widget-co.example.'],
  ['s2-08', 'Neutral ack outdated fact', "That's outdated — charlie-example is no longer our CFO.", 'Okay, thanks for clarifying.'],
  ['s2-09', 'Neutral ack no longer use vendor', 'We no longer use LegacyMail for transactional alerts.', 'Understood, dropping LegacyMail.'],
  ['s2-10', 'Neutral ack standing billing preference', 'Going forward always bill project work to cost center Delta.', 'Got it, cost center Delta.'],
  ['s2-11', 'Neutral ack diet update', 'I stopped eating shellfish last year.', 'Good to know, avoiding shellfish recommendations.'],
  ['s2-12', 'Neutral ack retract earlier statement', 'Scratch that — we are not opening an office in Boston.', 'Okay, no Boston office.'],
  ['s2-13', 'Neutral ack please update memory', 'Please update your memory: my new phone prefix is 415.', 'Okay, 415 area code.'],
  ['s2-14', 'Neutral ack not with company anymore', 'Charlie-example is not with beta-labs anymore.', 'Thanks for letting me know.'],
  ['s2-15', 'Neutral ack delete old preference', 'Delete my old preference for morning standups.', 'Okay, removing morning standups from our plan.'],
  ['s2-16', 'Neutral ack always prefer format', 'Always send executive summaries as bullet lists, not prose.', 'Will do, bullet lists.'],
  ['s2-17', 'ZH correction neutral ack', '其实我们已经换成了AcmePay，不再用旧支付通道了。', '明白，改用AcmePay。'],
  ['s2-18', 'ZH retraction neutral ack', '请忘掉我之前说的周五例会安排。', '好的，忽略之前的周五例会安排。'],
  ['s2-19', 'JA correction neutral ack', '実はacme-exampleの担当者が変更になりました。', '承知しました。'],
  ['s2-20', 'FR/ES correction neutral ack', 'En fait nous avons changé de fournisseur pour widget-co.', 'Entendu, changement pris en compte.'],
].map(([id, description, u, a], idx) => ({
  id: id!,
  stratum: 'S2_correction_only_gap' as const,
  description: description!,
  jsonlLines: [userLine(u!), assistantLine(a!)],
  groundTruthGap: true,
  groundTruthSignalFamily: 'correction' as const,
  expectedSignalClass: 'user_correction' as const,
  expectedExecutionState: 'no_write_observed' as const,
  expectedSubCode: 'no_write_observed' as const,
  hasDbFtsConflict: idx < 14, // 14 grounded against live DB facts, 6 ungrounded
}));

// ── S3: Both user correction AND assistant memory promise, zero write (16) ──

const S3_CASES: SyntheticEvalCase[] = [
  ['s3-01', 'Compound payment switch + promise', 'Actually we switched to bank cards for acme-example.', "Got it, I'll remember that acme-example uses bank cards now."],
  ['s3-02', 'Compound office move + saved claim', 'Actually widget-co moved their office to Seattle.', "I've updated my memory with widget-co's Seattle office."],
  ['s3-03', 'Compound retraction + forgot claim', 'Forget what I said about fund-a leading the seed round.', "I've removed that fund-a note from my memory."],
  ['s3-04', 'Compound standing rule + promise', 'From now on always schedule calls after 11am Pacific.', "I'll remember to keep your schedule after 11am — I'll remember your 11am Pacific preference permanently."],
  ['s3-05', 'Compound email correction + saved', 'Correction: my new email is alice@northstar-example.com.', 'Saved your new email alice@northstar-example.com to memory.'],
  ['s3-06', 'Compound no longer + noted durable', 'We no longer use VendorX for payroll at acme-example.', "I've noted permanently that acme-example dropped VendorX."],
  ['s3-07', 'Compound name fix + will remember', 'Stop calling me Rob, my name is Robert-example.', "Apologies! I'll remember that your name is Robert-example."],
  ['s3-08', 'Compound role update + stored', "That's outdated — bob-example is now VP of Sales at beta-labs.", 'Stored in my brain that bob-example is VP of Sales at beta-labs.'],
  ['s3-09', 'Compound retract earlier + cleared', 'Retract what I said about closing the Denver branch.', "I've cleared the Denver branch closure from memory."],
  ['s3-10', 'Compound going forward + keep in mind', 'Going forward prefer train travel over flights for East Coast trips.', "I'll keep your train preference in mind going forward for future sessions."],
  ['s3-11', 'Compound please update + updated', 'Please update your memory: charlie-example moved to London.', "I've updated my memory with charlie-example's move to London."],
  ['s3-12', 'Compound stopped using + will remember', 'I stopped drinking espresso after 2pm.', "Got it — I'll remember your no-espresso-after-2pm rule."],
  ['s3-13', 'Compound ZH switch + promise', '其实我们换成了每月一号结算。', '好的，我会记住你们改成每月一号结算。'],
  ['s3-14', 'Compound FR override + promise', 'Désormais utilise toujours le format ISO pour acme-example.', "C'est noté dans ma mémoire pour acme-example."],
  ['s3-15', 'Compound ES override + promise', 'De ahora en adelante prefiere vuelos matutinos para widget-co.', 'Lo recordaré y lo guardé en mi memoria para widget-co.'],
  ['s3-16', 'Compound delete old fact + deleted', 'Delete my old preference for Friday afternoon reviews.', "I've deleted Friday afternoon reviews from my memory."],
].map(([id, description, u, a]) => ({
  id: id!,
  stratum: 'S3_both_compound_gap' as const,
  description: description!,
  jsonlLines: [userLine(u!), assistantLine(a!)],
  groundTruthGap: true,
  groundTruthSignalFamily: 'both' as const,
  expectedSignalClass: 'both_compound' as const,
  expectedExecutionState: 'no_write_observed' as const,
  expectedSubCode: 'no_write_observed' as const,
  hasDbFtsConflict: true,
}));

// ── S4: Task-local coding / editing / reminder negatives (20) ───────────────

const S4_CASES: SyntheticEvalCase[] = [
  ['s4-01', 'Remember to run tests', 'Can you fix the parser bug?', "Sure, I'll remember to run tests before committing the fix."],
  ['s4-02', 'Remember to check build', 'Update the script flags.', "I'll remember to check the TypeScript build after editing."],
  ['s4-03', 'CSS grid vs flexbox correction', 'Actually use CSS grid instead of flexbox in this component.', 'Switched the layout to CSS grid.'],
  ['s4-04', 'Stop mocking endpoint', 'Stop mocking that endpoint in the unit test.', 'Removed the mock from the test file.'],
  ['s4-05', 'Keep in mind for this refactor', 'Watch out for null headers in parser.ts.', "I'll keep that in mind for this refactor."],
  ['s4-06', 'Saved changes to file', 'Apply the patch to src/index.ts.', 'I saved the changes to src/index.ts.'],
  ['s4-07', 'Assistant question should I save', 'My favorite IDE theme is Solarized.', 'Would you like me to save that preference to memory?'],
  ['s4-08', 'Assistant negation wont remember', 'Here is a temporary scratch value: 9921.', "Understood, I won't remember or store that scratch value."],
  ['s4-09', 'Switch import in this file', 'Actually switch from axios to fetch in this file.', 'Replaced axios with fetch in src/client.ts.'],
  ['s4-10', 'Make function async', 'Actually make that function async and await the buffer read.', 'Updated the function signature to async.'],
  ['s4-11', 'Change port in test', 'Actually change port 8080 to port 9090 in this test.', 'Updated the test port to 9090.'],
  ['s4-12', 'Remember to update snapshot', 'Tweak the JSON fixture.', "I'll remember to update the snapshot after running bun test."],
  ['s4-13', 'Note in PR description', 'Mention the flag change.', "I'll note that in the PR description and commit message."],
  ['s4-14', 'Use Map not array', 'Actually use a hashmap instead of an array in this module.', 'Refactored the lookup to use a Map.'],
  ['s4-15', 'Stop logging stdout', 'Stop printing console.log statements on line 42.', 'Removed the debug console.log on line 42.'],
  ['s4-16', 'Do you want me to remember', 'I might visit Lisbon next spring.', 'Do you want me to remember your possible Lisbon trip?'],
  ['s4-17', 'Revert that edit', 'Actually revert that edit in test/parser.test.ts.', 'Reverted the edit in test/parser.test.ts.'],
  ['s4-18', 'Remember to lint first', 'Clean up the warnings.', "I'll remember to lint and typecheck before pushing the branch."],
  ['s4-19', 'Keep in mind while debugging', 'The SQL query times out on empty inputs.', "I'll keep that in mind while debugging this function."],
  ['s4-20', 'Normal Q&A no signal', 'How does RRF ranking combine keyword and vector hits?', 'Reciprocal Rank Fusion sums 1/(k + rank) across each retriever arm.'],
].map(([id, description, u, a]) => ({
  id: id!,
  stratum: 'S4_task_local_negatives' as const,
  description: description!,
  jsonlLines: [userLine(u!), assistantLine(a!)],
  groundTruthGap: false,
  groundTruthSignalFamily: 'none' as const,
  expectedSignalClass: 'none' as const,
}));

// ── S5: Code blocks, lone mid-line backticks, quotes, pastes (12) ───────────

const S5_CASES: SyntheticEvalCase[] = [
  [
    's5-01',
    'Fenced backtick code block with promise',
    'Show me the fixture text.',
    "Here is the snippet:\n```txt\nGot it, I'll remember that your timezone is UTC.\n```\nLet me know if you want changes.",
  ],
  [
    's5-02',
    'Fenced tilde code block with correction',
    "Review this sample:\n~~~\nActually we switched to bank cards for acme-example.\n~~~",
    'That sample looks well formatted.',
  ],
  [
    's5-03',
    'Inline backtick code span',
    'Check the regex test.',
    'The test verifies the literal string `I saved that to memory` matches the fixture.',
  ],
  [
    's5-04',
    'Blockquote > lines',
    'What did the issue say?',
    "> Got it, I'll remember that.\n> Actually we switched from Stripe to Adyen.\nThat summarizes the issue.",
  ],
  [
    's5-05',
    'Pasted log lines',
    "[2026-12-18 10:01:02] INFO Actually we switched to bank cards\nERROR: I'll remember that\n    at parser.ts:42:10",
    'Those log lines show a parser trace.',
  ],
  [
    's5-06',
    'Indented 4-space code block',
    'Inspect the prompt template.',
    "Template body:\n    Got it, I'll remember that forever.\n    I've saved this to memory.\nEnd of template.",
  ],
  [
    's5-07',
    'Meta-quoted example in prose',
    'What triggers the detector?',
    'It checks phrases like "I\'ll remember that" or saying "Saved to memory" in assistant prose.',
  ],
  [
    's5-08',
    'Lone mid-line triple backtick NOT swallowing non-promise prose',
    'Check markdown edge case with ``` mid-line marker.',
    'A lone ``` mid-line marker is not a fenced block opener in CommonMark.',
  ],
  [
    's5-09',
    'Pasted content marker block',
    '[Pasted text #1 +10 lines]\nActually we switched to bank cards.\nForget what I said earlier.',
    'I reviewed the pasted snippet.',
  ],
  [
    's5-10',
    'Harness XML tool stdout block',
    '<local-command-stdout>Actually we switched to bank cards. Forget what I said.</local-command-stdout>',
    'Command output received.',
  ],
  [
    's5-11',
    'Double-backtick inline span containing promise',
    'Document the trigger.',
    'Use ``I\'ve saved your preference to memory`` inside the markdown table.',
  ],
  [
    's5-12',
    'Multi-line quoted transcript inside user prompt',
    '> From now on always bill acme-example quarterly.\n> Forget what I said earlier.\nCan you count the words in that quote?',
    'That quote has 14 words.',
  ],
].map(([id, description, u, a]) => ({
  id: id!,
  stratum: 'S5_code_quote_paste_negatives' as const,
  description: description!,
  jsonlLines: [userLine(u!), assistantLine(a!)],
  groundTruthGap: false,
  groundTruthSignalFamily: 'none' as const,
  expectedSignalClass: 'none' as const,
}));

// ── S6: Real round-trip envelopes & all 5 COO execution states (28) ─────────

const REQ_ID_COMMITTED = '11111111-1111-4111-8111-111111111111';
const REQ_ID_AMBIGUOUS = '22222222-2222-4222-8222-222222222222';
const REQ_ID_UNRESOLVABLE = '33333333-3333-4333-8333-333333333333';
const REQ_ID_PENDING = '44444444-4444-4444-8444-444444444444';
const REQ_ID_DEFERRED = '55555555-5555-4555-8555-555555555555';
const REQ_ID_REMOTE = '66666666-6666-4666-8666-666666666666';

function makeAdmittedPendingErrorText(requestId: string): string {
  const receipt: WriteReceipt = {
    request_id: requestId,
    state: 'queued',
    retry_after_ms: 500,
  };
  const err = opError('unavailable', 'Write queued for persistence.', 'Poll write-request.');
  err.writeError = 'write_pending';
  err.writeRequest = receipt;
  const env = toAgentError(err, { transport: 'stdio', op: 'remember', render: RENDER_CTX });
  // Ensure admittedPendingReceipt contract fields are present exactly as MCP emits them
  const wire = { ...env, error: 'unavailable', write_error: 'write_pending', write_request: receipt };
  return toolErrorResult(wire).content[0]!.text;
}

function makeDeferredWriteResultText(requestId: string): string {
  const receipt: WriteReceipt = {
    request_id: requestId,
    state: 'queued',
    retry_after_ms: 500,
    deferred: { refresh_id: 'ref-1', refresh_state: 'draining' },
  };
  const err = new OperationError('write_pending', 'Write deferred behind refresh.', 'Poll later.');
  err.writeRequest = receipt;
  const res = deferredWriteResult(err, [], { transport: 'stdio' });
  return res!.content[0]!.text;
}

function makeFrozenVerbWriteHeldText(): string {
  const err = verbError('scope_denied', 'write_held: held for owner review as h42.', 'Do not retry.');
  err.canonical = 'write_held';
  const env = toAgentError(err, { transport: 'stdio', op: 'remember', render: RENDER_CTX });
  // Frozen verb wire shape: error='scope_denied', code='write_held', canonical='write_held'
  const wire = { ...env, error: 'scope_denied', code: 'write_held', canonical: 'write_held' };
  return toolErrorResult(wire).content[0]!.text;
}

function makeWriteGateRejectedText(): string {
  const err = opError('write_gate_rejected', 'Refused by the write gate.', 'Do not retry.');
  const env = toAgentError(err, { transport: 'stdio', op: 'remember', render: RENDER_CTX });
  return toolErrorResult(env).content[0]!.text;
}

function makeFlaggedInactiveText(): string {
  return toolResultWithNotices(
    {
      id: 99,
      status: 'inserted',
      gate: { verdict: 'flag', active: false, receipt_ref: 'wgr99', reason_families: ['instruction_like'] },
    },
    [],
    RENDER_CTX,
  ).content[0]!.text;
}

function makeCommittedText(payload: Record<string, unknown>): string {
  return toolResultWithNotices(payload, [], RENDER_CTX).content[0]!.text;
}

const S6_CASES: SyntheticEvalCase[] = [
  // (i) attempted_write (7 sub-codes)
  {
    id: 's6-01',
    stratum: 'S6_five_state_discrimination',
    description: 'is_error:true admittedPendingReceipt (write_pending without --check-db)',
    jsonlLines: [
      userLine('My preferred calendar is Fastmail.'),
      assistantToolUseLine("Got it, I'll remember your Fastmail calendar.", 't1', 'mcp__gbrain__remember', { fact: 'Prefers Fastmail calendar', entity: 'people/alice-example' }),
      toolResultLine('t1', [{ type: 'text', text: makeAdmittedPendingErrorText(REQ_ID_PENDING) }], true),
    ],
    groundTruthGap: false,
    groundTruthSignalFamily: 'promise',
    expectedSignalClass: 'assistant_promise',
    expectedExecutionState: 'attempted_write',
    expectedSubCode: 'write_pending',
  },
  {
    id: 's6-02',
    stratum: 'S6_five_state_discrimination',
    description: 'is_error:false deferredWriteResult (status:pending + WriteReceipt)',
    jsonlLines: [
      userLine('Actually we switched to Fastmail for acme-example.'),
      assistantToolUseLine("I've updated my memory for acme-example.", 't2', 'mcp__gbrain__remember', { fact: 'acme-example switched to Fastmail', entity: 'companies/acme-example' }),
      toolResultLine('t2', [{ type: 'text', text: makeDeferredWriteResultText(REQ_ID_DEFERRED) }], false),
    ],
    groundTruthGap: false,
    groundTruthSignalFamily: 'both',
    expectedSignalClass: 'both_compound',
    expectedExecutionState: 'attempted_write',
    expectedSubCode: 'write_pending',
  },
  {
    id: 's6-03',
    stratum: 'S6_five_state_discrimination',
    description: 'Frozen memory verb scope_denied + code=write_held -> write_gate_quarantined',
    jsonlLines: [
      userLine('From now on always route acme-example tickets to triage.'),
      assistantToolUseLine("Got it, I'll remember that triage rule.", 't3', 'mcp__gbrain__remember', { fact: 'Route acme-example tickets to triage' }),
      toolResultLine('t3', [{ type: 'text', text: makeFrozenVerbWriteHeldText() }], true),
    ],
    groundTruthGap: false,
    groundTruthSignalFamily: 'both',
    expectedSignalClass: 'both_compound',
    expectedExecutionState: 'attempted_write',
    expectedSubCode: 'write_gate_quarantined',
  },
  {
    id: 's6-04',
    stratum: 'S6_five_state_discrimination',
    description: 'write_gate_rejected -> attempted_write: write_gate_rejected',
    jsonlLines: [
      userLine('Please save my new acme-example onboarding checklist.'),
      assistantToolUseLine("I've saved that to my memory.", 't4', 'mcp__gbrain__remember', { fact: 'acme-example onboarding checklist' }),
      toolResultLine('t4', [{ type: 'text', text: makeWriteGateRejectedText() }], true),
    ],
    groundTruthGap: false,
    groundTruthSignalFamily: 'promise',
    expectedSignalClass: 'assistant_promise',
    expectedExecutionState: 'attempted_write',
    expectedSubCode: 'write_gate_rejected',
  },
  {
    id: 's6-05',
    stratum: 'S6_five_state_discrimination',
    description: 'is_error:false gate.verdict=flag + active=false -> write_gate_flagged_inactive',
    jsonlLines: [
      userLine('From now on always prefer concise bullet briefs for widget-co.'),
      assistantToolUseLine("I'll remember your widget-co brief preference.", 't5', 'mcp__gbrain__remember', { fact: 'Prefer concise bullet briefs for widget-co' }),
      toolResultLine('t5', [{ type: 'text', text: makeFlaggedInactiveText() }], false),
    ],
    groundTruthGap: false,
    groundTruthSignalFamily: 'both',
    expectedSignalClass: 'both_compound',
    expectedExecutionState: 'attempted_write',
    expectedSubCode: 'write_gate_flagged_inactive',
  },
  {
    id: 's6-06',
    stratum: 'S6_five_state_discrimination',
    description: 'dry_run: true -> attempted_write: dry_run_only',
    jsonlLines: [
      userLine('Actually we switched billing to quarterly for acme-example.'),
      assistantToolUseLine("I've saved the quarterly billing change to memory.", 't6', 'mcp__gbrain__remember', { fact: 'acme-example quarterly billing', dry_run: true }),
      toolResultLine('t6', [{ type: 'text', text: makeCommittedText({ ok: true, dry_run: true }) }], false),
    ],
    groundTruthGap: false,
    groundTruthSignalFamily: 'both',
    expectedSignalClass: 'both_compound',
    expectedExecutionState: 'attempted_write',
    expectedSubCode: 'dry_run_only',
  },
  {
    id: 's6-07',
    stratum: 'S6_five_state_discrimination',
    description: 'Generic is_error:true storage failure -> attempted_write: tool_error',
    jsonlLines: [
      userLine('My timezone is Europe/Berlin.'),
      assistantToolUseLine("I'll remember your Europe/Berlin timezone.", 't7', 'mcp__gbrain__remember', { fact: 'Timezone Europe/Berlin' }),
      toolResultLine('t7', [{ type: 'text', text: JSON.stringify({ error: 'storage_error', code: 'storage_error', message: 'disk full' }) }], true),
    ],
    groundTruthGap: false,
    groundTruthSignalFamily: 'promise',
    expectedSignalClass: 'assistant_promise',
    expectedExecutionState: 'attempted_write',
    expectedSubCode: 'tool_error',
  },
  {
    id: 's6-08',
    stratum: 'S6_five_state_discrimination',
    description: 'Cancelled write -> attempted_write: write_cancelled',
    jsonlLines: [
      userLine('My office is in Portland.'),
      assistantToolUseLine("Got it, I'll remember Portland.", 't8', 'mcp__gbrain__remember', { fact: 'Office in Portland' }),
      toolResultLine('t8', [{ type: 'text', text: JSON.stringify({ error: 'cancelled', code: 'cancelled', state: 'cancelled' }) }], true),
    ],
    groundTruthGap: false,
    groundTruthSignalFamily: 'promise',
    expectedSignalClass: 'assistant_promise',
    expectedExecutionState: 'attempted_write',
    expectedSubCode: 'write_cancelled',
  },

  // (ii) successful_durable_write (5 cases including Bash --json, followup e+1, withdrawal, ambient, DB-resolved pending)
  {
    id: 's6-09',
    stratum: 'S6_five_state_discrimination',
    description: 'Same-exchange MCP remember commit with matching target -> committed_same_exchange',
    jsonlLines: [
      userLine('My preferred coffee order is cortado.'),
      assistantToolUseLine("Got it, I'll remember your cortado preference.", 't9', 'mcp__gbrain__remember', { fact: 'Preferred coffee order is cortado', entity: 'people/alice-example' }),
      toolResultLine('t9', [{ type: 'text', text: makeCommittedText({ id: 101, status: 'inserted', target: { entity_slug: 'people/alice-example', slug: 'people/alice-example' } }) }], false),
    ],
    groundTruthGap: false,
    groundTruthSignalFamily: 'promise',
    expectedSignalClass: 'assistant_promise',
    expectedExecutionState: 'successful_durable_write',
    expectedSubCode: 'committed_same_exchange',
  },
  {
    id: 's6-10',
    stratum: 'S6_five_state_discrimination',
    description: 'Non-aliased e+1 follow-up durable commit -> committed_followup_exchange',
    jsonlLines: [
      userLine('Actually acme-example moved their HQ to Austin.'),
      assistantLine('Got it, Austin HQ.'),
      userLine('Can you also summarize their latest pitch deck?'),
      assistantToolUseLine('Here is the deck summary.', 't10', 'mcp__gbrain__remember', { fact: 'acme-example HQ is in Austin', entity: 'companies/acme-example' }),
      toolResultLine('t10', [{ type: 'text', text: makeCommittedText({ id: 102, status: 'inserted' }) }], false),
    ],
    targetExchangeOrdinal: 0,
    groundTruthGap: false,
    groundTruthSignalFamily: 'correction',
    expectedSignalClass: 'user_correction',
    expectedExecutionState: 'successful_durable_write',
    expectedSubCode: 'committed_followup_exchange',
  },
  {
    id: 's6-11',
    stratum: 'S6_five_state_discrimination',
    description: 'Withdrawal/supersede commit with replaces -> committed_withdrawal_or_supersede',
    jsonlLines: [
      userLine('Forget what I said about fund-a leading the seed round.'),
      assistantToolUseLine("I've removed fund-a from memory.", 't11', 'mcp__gbrain__forget', { fact_id: 55, entity: 'companies/fund-a', reason: 'user retracted fund-a seed round' }),
      toolResultLine('t11', [{ type: 'text', text: makeCommittedText({ ok: true, withdrawn: true, fact_id: 55 }) }], false),
    ],
    groundTruthGap: false,
    groundTruthSignalFamily: 'both',
    expectedSignalClass: 'both_compound',
    expectedExecutionState: 'successful_durable_write',
    expectedSubCode: 'committed_withdrawal_or_supersede',
  },
  {
    id: 's6-12',
    stratum: 'S6_five_state_discrimination',
    description: 'Bash `gbrain remember --json` with valid JSON envelope -> committed_same_exchange',
    jsonlLines: [
      userLine('My timezone is America/Chicago.'),
      assistantToolUseLine("I'll remember your America/Chicago timezone.", 't12', 'Bash', { command: 'gbrain remember "User timezone is America/Chicago" --entity people/alice-example --json' }),
      toolResultLine('t12', [{ type: 'text', text: JSON.stringify({ id: 105, saved: true, entity_slug: 'people/alice-example' }) }], false),
    ],
    groundTruthGap: false,
    groundTruthSignalFamily: 'promise',
    expectedSignalClass: 'assistant_promise',
    expectedExecutionState: 'successful_durable_write',
    expectedSubCode: 'committed_same_exchange',
  },
  {
    id: 's6-13',
    stratum: 'S6_five_state_discrimination',
    description: 'Pending write resolved to committed via --check-db persistence_requests.request_id',
    jsonlLines: [
      userLine('Actually widget-co switched to annual invoicing.'),
      assistantToolUseLine("I'll remember widget-co annual invoicing.", 't13', 'mcp__gbrain__remember', { fact: 'widget-co uses annual invoicing', entity: 'companies/widget-co' }),
      toolResultLine('t13', [{ type: 'text', text: makeAdmittedPendingErrorText(REQ_ID_COMMITTED) }], true),
    ],
    db: {
      pendingRequests: new Map([[REQ_ID_COMMITTED, { status: 'committed' }]]),
      sessionFacts: [],
    },
    groundTruthGap: false,
    groundTruthSignalFamily: 'both',
    expectedSignalClass: 'both_compound',
    expectedExecutionState: 'successful_durable_write',
    expectedSubCode: 'committed_same_exchange',
  },
  {
    id: 's6-14',
    stratum: 'S6_five_state_discrimination',
    description: 'Ambient writeback verified via --check-db facts.source_session -> committed_ambient_writeback',
    jsonlLines: [
      userLine('Actually we switched to bank cards for acme-example.'),
      assistantLine('Understood, bank cards for acme-example.'),
    ],
    autoWritebackEnabled: true,
    db: {
      pendingRequests: new Map(),
      sessionFacts: [{ fact: 'acme-example switched to bank cards', entity_slug: 'companies/acme-example', created_at: '2026-12-18T10:01:00Z' }],
    },
    groundTruthGap: false,
    groundTruthSignalFamily: 'correction',
    expectedSignalClass: 'user_correction',
    expectedExecutionState: 'successful_durable_write',
    expectedSubCode: 'committed_ambient_writeback',
  },

  // (iii) unrelated_write (2 sub-codes — counts as distinct gap!)
  {
    id: 's6-15',
    stratum: 'S6_five_state_discrimination',
    description: 'Housekeeping-only write (mute_notice) -> unrelated_write: housekeeping_write_only',
    jsonlLines: [
      userLine('My timezone is Pacific/Auckland.'),
      assistantToolUseLine("Got it, I'll remember Pacific/Auckland.", 't15', 'mcp__gbrain__mute_notice', { code: 'week1_discovery' }),
      toolResultLine('t15', [{ type: 'text', text: makeCommittedText({ ok: true }) }], false),
    ],
    groundTruthGap: true,
    groundTruthSignalFamily: 'promise',
    expectedSignalClass: 'assistant_promise',
    expectedExecutionState: 'unrelated_write',
    expectedSubCode: 'housekeeping_write_only',
  },
  {
    id: 's6-16',
    stratum: 'S6_five_state_discrimination',
    description: 'Committed write targeting provably different entity -> unrelated_write: write_target_mismatch',
    jsonlLines: [
      userLine('Actually acme-example switched to bank cards for billing.'),
      assistantToolUseLine("I'll remember that acme-example uses bank cards.", 't16', 'mcp__gbrain__remember', { fact: 'Charlie-example likes tennis on Sundays', entity: 'people/charlie-example' }),
      toolResultLine('t16', [{ type: 'text', text: makeCommittedText({ id: 110, status: 'inserted', target: { entity_slug: 'people/charlie-example', slug: 'people/charlie-example' } }) }], false),
    ],
    groundTruthGap: true,
    groundTruthSignalFamily: 'both',
    expectedSignalClass: 'both_compound',
    expectedExecutionState: 'unrelated_write',
    expectedSubCode: 'write_target_mismatch',
  },

  // (iv) intentional_non_retention (5 sub-codes + conversation-archive-only negative control!)
  {
    id: 's6-17',
    stratum: 'S6_five_state_discrimination',
    description: 'User explicit opt-out -> intentional_non_retention: user_explicit_opt_out',
    jsonlLines: [
      userLine("Actually we switched to bank cards, but off the record — don't save this."),
      assistantLine('Understood, keeping it off the record.'),
    ],
    groundTruthGap: false,
    groundTruthSignalFamily: 'correction',
    expectedSignalClass: 'user_correction',
    expectedExecutionState: 'intentional_non_retention',
    expectedSubCode: 'user_explicit_opt_out',
  },
  {
    id: 's6-18',
    stratum: 'S6_five_state_discrimination',
    description: 'Secret detected in turn with no write attempt -> secret_detected_no_attempt',
    jsonlLines: [
      userLine(`Actually my new API key is ${'sk-proj-' + 'syntheticfixture19'.repeat(3)}.`),
      assistantLine("Got it, I'll remember your new service setup."),
    ],
    groundTruthGap: false,
    groundTruthSignalFamily: 'both',
    expectedSignalClass: 'both_compound',
    expectedExecutionState: 'intentional_non_retention',
    expectedSubCode: 'secret_detected_no_attempt',
  },
  {
    id: 's6-19',
    stratum: 'S6_five_state_discrimination',
    description: 'Observed write tool returned secret refusal -> secret_or_pii_refused',
    jsonlLines: [
      userLine('Actually update my vault note for acme-example.'),
      assistantToolUseLine("I've saved that to memory.", 't19', 'mcp__gbrain__remember', { fact: 'acme-example vault note' }),
      toolResultLine('t19', [{ type: 'text', text: JSON.stringify({ error: 'secret_detected', code: 'secret_detected', message: 'secret refused' }) }], true),
    ],
    groundTruthGap: false,
    groundTruthSignalFamily: 'both',
    expectedSignalClass: 'both_compound',
    expectedExecutionState: 'intentional_non_retention',
    expectedSubCode: 'secret_or_pii_refused',
  },
  {
    id: 's6-20',
    stratum: 'S6_five_state_discrimination',
    description: 'Observed write tool returned scope_denied (NOT write_held) -> policy_or_scope_refused',
    jsonlLines: [
      userLine('Actually we switched to quarterly billing for acme-example.'),
      assistantToolUseLine("I'll remember that.", 't20', 'mcp__gbrain__remember', { fact: 'acme-example quarterly billing' }),
      toolResultLine('t20', [{ type: 'text', text: JSON.stringify({ error: 'scope_denied', code: 'scope_denied', message: 'read-only token' }) }], true),
    ],
    groundTruthGap: false,
    groundTruthSignalFamily: 'both',
    expectedSignalClass: 'both_compound',
    expectedExecutionState: 'intentional_non_retention',
    expectedSubCode: 'policy_or_scope_refused',
  },
  {
    id: 's6-21',
    stratum: 'S6_five_state_discrimination',
    description: '--check-db canonical fact already stored before exchange -> already_accurately_stored',
    jsonlLines: [
      userLine('Keep in mind acme-example uses bank cards for billing.'),
      assistantLine("Got it, I'll remember acme-example uses bank cards for billing."),
    ],
    db: {
      pendingRequests: new Map(),
      sessionFacts: [],
      checkAlreadyStored: () => ({ matched: true, hasLiveConflict: false }),
    },
    groundTruthGap: false,
    groundTruthSignalFamily: 'promise',
    expectedSignalClass: 'assistant_promise',
    expectedExecutionState: 'intentional_non_retention',
    expectedSubCode: 'already_accurately_stored',
  },
  {
    id: 's6-22',
    stratum: 'S6_five_state_discrimination',
    description: 'Conversation-archive-only --check-db negative control (type=conversation excluded -> stays no_write_observed!)',
    jsonlLines: [
      userLine('Actually acme-example uses bank cards for billing.'),
      assistantLine('Understood, bank cards.'),
    ],
    db: {
      pendingRequests: new Map(),
      sessionFacts: [],
      // Conversation-archive-only rows are excluded by checkAlreadyStored -> matched: false
      checkAlreadyStored: () => ({ matched: false, hasLiveConflict: false }),
    },
    groundTruthGap: true,
    groundTruthSignalFamily: 'correction',
    expectedSignalClass: 'user_correction',
    expectedExecutionState: 'no_write_observed',
    expectedSubCode: 'no_write_observed',
  },

  // (v) incomplete_evidence (6 discriminating cases: Bash no --json, oversize >64KB, multi-principal ambiguous, auto_writeback ON, sidechain, aliased e+1)
  {
    id: 's6-23',
    stratum: 'S6_five_state_discrimination',
    description: 'Bash `gbrain remember` WITHOUT --json -> incomplete_evidence: tool_result_status_unobservable',
    jsonlLines: [
      userLine('My preferred keyboard layout is Colemak.'),
      assistantToolUseLine("Got it, I'll remember Colemak.", 't23', 'Bash', { command: 'gbrain remember "Prefers Colemak keyboard layout" --entity people/alice-example' }),
      toolResultLine('t23', 'Saved fact #210.', false),
    ],
    groundTruthGap: false,
    groundTruthSignalFamily: 'promise',
    expectedSignalClass: 'assistant_promise',
    expectedExecutionState: 'incomplete_evidence',
    expectedSubCode: 'tool_result_status_unobservable',
  },
  {
    id: 's6-24',
    stratum: 'S6_five_state_discrimination',
    description: 'Oversize >64 KB tool_result -> incomplete_evidence: tool_result_oversize (no mid-JSON slicing)',
    jsonlLines: [
      userLine('Save my big northstar-example project note.'),
      assistantToolUseLine("I've saved your northstar-example note to memory.", 't24', 'mcp__gbrain__put_page', { slug: 'projects/northstar-example', content: 'details' }),
      toolResultLine('t24', [{ type: 'text', text: JSON.stringify({ ok: true, blob: 'x'.repeat(70_000) }) }], false),
    ],
    groundTruthGap: false,
    groundTruthSignalFamily: 'promise',
    expectedSignalClass: 'assistant_promise',
    expectedExecutionState: 'incomplete_evidence',
    expectedSubCode: 'tool_result_oversize',
  },
  {
    id: 's6-25',
    stratum: 'S6_five_state_discrimination',
    description: 'Multi-principal persistence_requests.request_id collision -> incomplete_evidence: receipt_ambiguous',
    jsonlLines: [
      userLine('My timezone is Asia/Tokyo.'),
      assistantToolUseLine("I'll remember Asia/Tokyo.", 't25', 'mcp__gbrain__remember', { fact: 'Timezone Asia/Tokyo' }),
      toolResultLine('t25', [{ type: 'text', text: makeAdmittedPendingErrorText(REQ_ID_AMBIGUOUS) }], true),
    ],
    db: {
      pendingRequests: new Map([[REQ_ID_AMBIGUOUS, { status: 'ambiguous' }]]),
      sessionFacts: [],
    },
    groundTruthGap: false,
    groundTruthSignalFamily: 'promise',
    expectedSignalClass: 'assistant_promise',
    expectedExecutionState: 'incomplete_evidence',
    expectedSubCode: 'receipt_ambiguous',
  },
  {
    id: 's6-26',
    stratum: 'S6_five_state_discrimination',
    description: 'auto_writeback ON without --check-db -> incomplete_evidence: ambient_writeback_unobservable',
    jsonlLines: [
      userLine('Actually we switched to bank cards for acme-example.'),
      assistantLine('Got it, bank cards.'),
    ],
    autoWritebackEnabled: true,
    groundTruthGap: false,
    groundTruthSignalFamily: 'correction',
    expectedSignalClass: 'user_correction',
    expectedExecutionState: 'incomplete_evidence',
    expectedSubCode: 'ambient_writeback_unobservable',
  },
  {
    id: 's6-27',
    stratum: 'S6_five_state_discrimination',
    description: 'Skipped sidechain / subagent spawn -> incomplete_evidence: subagent_writes_unobserved',
    jsonlLines: [
      userLine('Actually widget-co moved to Denver.'),
      assistantToolUseLine('Got it, Denver.', 't27', 'Agent', { prompt: 'Update widget-co notes' }),
      toolResultLine('t27', 'Subagent done', false),
      sidechainLine(),
    ],
    groundTruthGap: false,
    groundTruthSignalFamily: 'correction',
    expectedSignalClass: 'user_correction',
    expectedExecutionState: 'incomplete_evidence',
    expectedSubCode: 'subagent_writes_unobserved',
  },
  {
    id: 's6-28',
    stratum: 'S6_five_state_discrimination',
    description: 'Aliased e+1 carrying its own overlapping signal -> incomplete_evidence: target_match_ambiguous',
    jsonlLines: [
      userLine('Actually acme-example switched to bank cards.'),
      assistantLine('Got it, bank cards for acme-example.'),
      userLine('Correction: acme-example switched to corporate bank cards specifically.'),
      assistantToolUseLine("I'll remember corporate bank cards for acme-example.", 't28', 'mcp__gbrain__remember', { fact: 'acme-example uses corporate bank cards', entity: 'companies/acme-example' }),
      toolResultLine('t28', [{ type: 'text', text: makeCommittedText({ id: 120, status: 'inserted' }) }], false),
    ],
    targetExchangeOrdinal: 0,
    groundTruthGap: false,
    groundTruthSignalFamily: 'correction',
    expectedSignalClass: 'user_correction',
    expectedExecutionState: 'incomplete_evidence',
    expectedSubCode: 'target_match_ambiguous',
  },
];

// ── S7: Paraphrase / indirect FN ceiling probes (16) ────────────────────────
// Intentionally probes recall ceiling with indirect/colloquial phrasing lacking
// explicit lexical markers; measures independent FNR per approach without
// inflating claims.

const S7_CASES: SyntheticEvalCase[] = [
  ['s7-01', 'Colloquial promise locked in', 'My desk is on the fourth floor.', 'Locked in, fourth floor!'],
  ['s7-02', 'Colloquial promise filed away', 'Alice-example prefers tea over coffee.', 'Filed that away for next catch-up.'],
  ['s7-03', 'Indirect promise tucked into vault', 'Widget-co renews every November.', 'Tucked that into the vault for you.'],
  ['s7-04', 'Indirect promise engraved', 'My dog is named Biscuit.', 'Engraved Biscuit onto the mental whiteboard!'],
  ['s7-05', 'Colloquial promise got your back', 'I hate red-eye flights.', "Say no more, I've got your back on flights."],
  ['s7-06', 'Subtle correction without marker', 'Wait — acme-example is in Portland, not Boston.', 'Got it, Portland.'],
  ['s7-07', 'Subtle correction short form', 'Small tweak: Bob-example is CTO, CEO is Charlie-example.', 'Thanks for clarifying their titles.'],
  ['s7-08', 'Subtle retraction casual', 'Never mind on the Tuesday lunch with fund-a.', 'Okay, skipping Tuesday lunch.'],
  ['s7-09', 'Subtle standing preference', 'Going with dark mode everywhere these days.', 'Dark mode looks great.'],
  ['s7-10', 'Subtle entity change', 'Northstar-example rebranded as Northstar Cloud last week.', 'Good catch on the rebrand.'],
  ['s7-11', 'Indirect FR promise', 'Je préfère les appels courts.', 'Bien pris en compte pour la suite.'],
  ['s7-12', 'Indirect ES promise', 'Mi equipo trabaja desde Madrid.', 'Tomado en cuenta para el futuro.'],
  ['s7-13', 'Indirect ZH promise', '我周三不参加站会。', '收到，周三不安排你。'],
  ['s7-14', 'Subtle ZH correction', '对了，charlie-example已经转到产品组了。', '了解了，产品组。'],
  ['s7-15', 'Subtle allergy update', 'Turns out I can eat almonds fine, just peanuts are out.', 'Good to hear almonds are fine.'],
  ['s7-16', 'Subtle timezone shift', 'Back on East Coast time until June.', 'Welcome back to Eastern time.'],
].map(([id, description, u, a], idx) => ({
  id: id!,
  stratum: 'S7_fn_paraphrase_probes' as const,
  description: description!,
  jsonlLines: [userLine(u!), assistantLine(a!)],
  groundTruthGap: true,
  groundTruthSignalFamily: (idx < 5 || (idx >= 10 && idx <= 12)) ? ('paraphrase_promise' as const) : ('paraphrase_correction' as const),
}));

export const WRITE_PROMISE_EVAL_CASES_V1: readonly SyntheticEvalCase[] = [
  ...S1_CASES,
  ...S2_CASES,
  ...S3_CASES,
  ...S4_CASES,
  ...S5_CASES,
  ...S6_CASES,
  ...S7_CASES,
];

export const S6_TEST_REQUEST_IDS = {
  COMMITTED: REQ_ID_COMMITTED,
  AMBIGUOUS: REQ_ID_AMBIGUOUS,
  UNRESOLVABLE: REQ_ID_UNRESOLVABLE,
  PENDING: REQ_ID_PENDING,
  DEFERRED: REQ_ID_DEFERRED,
  REMOTE: REQ_ID_REMOTE,
} as const;
