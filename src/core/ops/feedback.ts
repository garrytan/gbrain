/**
 * Feedback operations: `rate_answer` (CLI `gbrain rate`) moves ranking;
 * `memory_outcome` (CLI `gbrain memory-outcome`) only records what the agent says.
 * Never import from '../operations.ts' here (cycle).
 */
import type { Operation } from './contract.ts';
import { rateAnswer } from '../feedback/rate.ts';
import { MEMORY_OUTCOMES, recordMemoryOutcome } from '../context/memory-outcomes.ts';

const rate_answer: Operation = {
  name: 'rate_answer',
  area: 'search',
  outputRedaction: 'no_stored_text',
  mutating: true,
  writeInference: 'none',
  idempotent: true,
  description:
    'Rate how useful an answer\'s retrieved evidence was, so this brain ranks better next time (zero LLM calls). ' +
    'Pass the answer_id from a query/search/think/synthesize/recall response and rating 1-5, or rate single pages with ' +
    'pages: [{ ref: "source_id:slug", rating }]. Example: { answer_id: "ans_01J…", pages: [{ ref: "default:people/alice-example", rating: 1 }] }. ' +
    'Returns a receipt with each weight before/after; it never edits stored facts.',
  scope: 'write',
  params: {
    answer_id: { type: 'string', required: true, description: 'The ans_… id from the answer you are rating.' },
    rating: { type: 'number', description: 'Whole-answer rating 1-5 (omit when using pages).' },
    pages: {
      type: 'array',
      description: 'Per-page ratings: [{ ref: "source_id:slug", rating: 1-5 }]. Pages only; edges are not touched.',
      items: { type: 'object' },
    },
  },
  handler: async (ctx, p) => rateAnswer(ctx, { answer_id: p.answer_id, rating: p.rating, pages: p.pages }),
  cliHints: { name: 'rate', positional: ['answer_id', 'rating'] },
};

const memory_outcome: Operation = {
  name: 'memory_outcome',
  area: 'search',
  outputRedaction: 'no_stored_text',
  mutating: true,
  writeInference: 'none',
  idempotent: true,
  description:
    'Say whether a memory gbrain pushed to you helped, once the work is done. used: it changed what you did. ' +
    'knew: it was right, but you had it already. no_change: it made no difference. outdated: it is wrong now. ' +
    'Optional, and only a record: it changes no page, fact or ranking.',
  scope: 'write',
  params: {
    id: { type: 'string', required: true, description: 'The mem_… id from the block.' },
    outcome: { type: 'string', required: true, enum: [...MEMORY_OUTCOMES], description: 'What the memory did for you.' },
    ref: { type: 'string', description: 'Slug (or source:slug) of the entry you mean. Needed for used and outdated when the block held several.' },
  },
  handler: async (ctx, p) => recordMemoryOutcome(ctx, { id: p.id, outcome: p.outcome, ref: p.ref }),
  cliHints: { name: 'memory-outcome', positional: ['id', 'outcome', 'ref'] },
};

export const feedbackOperations: Operation[] = [rate_answer, memory_outcome];
