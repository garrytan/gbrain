/**
 * correct (agent platform C2): save a standing rule and fix the fact it corrects in one call, with a receipt.
 * The work lives in src/core/rules/correct.ts; this file is the MCP and CLI contract. On the starter surface with
 * five short params; the rest are full-surface only (dispatch accepts them everywhere).
 */
import type { Operation } from './contract.ts';
import { SEND_CHOICES } from '../rules/scoped-treatment.ts';
import { CONTENT_ORIGIN_PARAM, WRITE_REQUEST_PARAM } from '../persistence/params.ts';

const correct: Operation = {
  name: 'correct',
  mutating: true,
  idempotent: true,
  writeInference: 'none',
  outputRedaction: 'no_stored_text',
  description: 'Only when user states a standing rule (rule, required): saves it and replaces/withdraws fact_id; MCP may await owner approval. Fact fix without rule: remember with replaces. Branch on state/next.',
  params: {
    rule: { type: 'string', description: 'Required; the user\'s words.' },
    fact_id: { type: 'string', description: 'The wrong fact.' },
    corrected_fact: { type: 'string', description: 'The right fact.' },
    entity: { type: 'string', description: 'Subject slug.' },
    receipt_id: { type: 'string', description: 'Alone: that receipt\'s status.' },
    scope: { type: 'string', enum: ['me', 'team'], description: 'me (default) or team.', fullSurfaceOnly: true },
    checks: { type: 'array', items: { type: 'object', properties: { question: { type: 'string' }, expect: { type: 'array', items: { type: 'string' } }, reject: { type: 'array', items: { type: 'string' } } } },
      description: 'Regression checks for gbrain rules check: [{question, expect[], reject[]}].', fullSurfaceOnly: true },
    provenance: { type: 'string', description: 'Where the user said it.', fullSurfaceOnly: true },
    content_origin: { ...CONTENT_ORIGIN_PARAM, description: 'user_said only; tool_output and inferred are refused.' },
    resume: { type: 'boolean', description: 'With receipt_id: run the steps not yet committed.', fullSurfaceOnly: true },
    source_id: { type: 'string', description: 'Write source.', fullSurfaceOnly: true },
    request_id: { ...WRITE_REQUEST_PARAM, fullSurfaceOnly: true },
  },
  callShape: '{"rule":"Never call alice-example the CTO.","fact_id":"42","corrected_fact":"Alice-example is VP Engineering.","entity":"people/alice-example"}',
  scope: 'write',
  cliHints: { hidden: true },
  annotations: { title: 'correct', destructiveHint: false, idempotentHint: true },
  handler: async (ctx, p) => (await import('../rules/correct.ts')).runCorrect(ctx, p),
};

const save_scoped_correction: Operation = {
  name: 'save_scoped_correction',
  mutating: true,
  idempotent: true,
  writeInference: 'none',
  outputRedaction: 'no_stored_text',
  description: 'Propose a correction the user should never have to repeat. Once the owner approves it in their own terminal, later Claude Code and Codex prompts it fits show it. Relay next.user_message.',
  params: {
    correction: { type: 'string', required: true, description: 'The user\'s own words, one sentence.' },
    entity: { type: 'string', description: 'Page slug, when it applies to one subject only.' },
    provenance: { type: 'string', description: 'Where the user said it.' },
    content_origin: { ...CONTENT_ORIGIN_PARAM, description: 'user_said only; tool_output and inferred are refused.' },
    sends: { type: 'string', enum: [...SEND_CHOICES], description: 'Only if the user said so: also hold matching sends. Omit to only show the words.' },
    replaces: { type: 'string', description: 'Fact number of the saved correction this one replaces.' },
    source_id: { type: 'string', description: 'Write source.', fullSurfaceOnly: true },
    request_id: { ...WRITE_REQUEST_PARAM, fullSurfaceOnly: true },
  },
  callShape: '{"correction":"Prepare the weekly update as a draft only, never send it automatically."}',
  scope: 'write',
  cliHints: { hidden: true },
  annotations: { title: 'save_scoped_correction', destructiveHint: false, idempotentHint: true },
  handler: async (ctx, p) => {
    const { correction, entity, provenance, content_origin, sends, replaces, source_id, request_id } = p;
    return (await import('../rules/correct.ts')).runCorrect(ctx, { rule: correction, scope: 'me', entity, provenance, content_origin, source_id, request_id }, { scoped: { sends, replaces } });
  },
};

const correct_explain: Operation = {
  name: 'correct_explain',
  mutating: false,
  idempotent: true,
  outputRedaction: 'retrieval',
  description: 'Local-only diagnostic showing active scoped owner corrections, personal tenancy posture, and recent shadow telemetry counters.',
  scope: 'read',
  localOnly: true,
  cliOnly: { argv: ['gbrain', 'correct', 'explain'] },
  params: {
    source_id: { type: 'string', description: 'Source id (default: bound source).' },
    project_id: { type: 'string', description: 'Optional project filter.' },
    entity_slug: { type: 'string', description: 'Optional entity slug filter.' },
    room_key: { type: 'string', description: 'Optional room key filter.' },
    action_class: { type: 'string', description: 'Optional action class filter.' },
    limit: { type: 'number', description: 'Max recent heartbeat entries to summarize (default 200).' },
  },
  cliHints: { hidden: true },
  annotations: { title: 'correct_explain', readOnlyHint: true, idempotentHint: true },
  handler: async (ctx, p) => (await import('../memory-moment/shadow-observer.ts')).runCorrectExplain(ctx, p),
};

export const correctOperations: Operation[] = [correct, save_scoped_correction, correct_explain];
