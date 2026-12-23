/**
 * The saving-facts section for one connection: the shared rules (saving-facts.ts) plus
 * what only this connection knows (ttl, visibility, member).
 *
 * ONE builder feeds every activation surface: the MCP initialize
 * `instructions` field on all three transports (src/mcp/instructions.ts
 * composes it under the base operating contract) and the managed bootstrap
 * instruction blocks (src/core/bootstrap/instructions-block.ts). Single
 * source ⇒ the surfaces structurally cannot drift.
 *
 * Discipline inherited from src/mcp/instructions.ts: pure source text, no
 * filesystem or dynamic loading — compiled binaries and remote-only installs
 * must not depend on a repository checkout being present. Keep the section
 * LEAN (≤ 15 lines): it rides every session's context window.
 *
 * Visibility posture (F5): callers resolve it via
 * src/core/facts/writeback-config.ts — unset config → 'world' (the
 * `remember` verb's documented default; the remote remember→recall
 * round-trip works), explicit non-world → 'private' with the recall
 * trade-off stated. This builder renders whichever posture it is handed and
 * never widens.
 */

import { SAVING_WHY, savingRules } from '../saving-facts.ts';

export interface AmbientWritebackOpts {
  mode: 'salient' | 'all';
  /** Literal duration shorthand the agent passes on transient facts, e.g. '3d'. */
  transientTtl: string;
  /** Resolved write posture — see module header. */
  visibility: 'world' | 'private';
  /** GST-2243: the caller is one team member, whose remember is private unless it passes share: true. */
  member?: boolean;
  /** GST-2243: the credential may name the team member a call serves (x-qm-actor); those calls write as that member. */
  actor?: boolean;
  /** Who turned it on: the brain (default) or the user, for this conversation only (memory_conversation_mode). */
  origin?: 'brain' | 'conversation';
  /** False when the credential's operation grant excludes `recall` (e.g. remember/forget-only); defaults to true. */
  recallAvailable?: boolean;
}

export function buildAmbientWritebackSection(opts: AmbientWritebackOpts): string {
  const visibilityLine = opts.member
    ? 'Omit visibility: your saves stay private to you. Pass share: true only for a fact about the team\'s work, never about a person; every reader of this source then recalls it, and only the brain host can withdraw it.'
    : opts.visibility === 'world' && opts.actor
    ? 'On a save made for a team member (x-qm-actor), omit visibility and never pass share: true (it is refused): the fact stays private to that member. Knowledge for the whole team waits for the brain owner: propose it with memory_propose when that tool is in your tool list. On any other save, pass visibility: "world" explicitly. "world" means readable by agents authorized on THIS brain — not the public internet. Never widen a private fact on your own.'
    : opts.visibility === 'world'
    ? 'Pass visibility: "world" explicitly on every save. "world" means readable by agents authorized on THIS brain — not the public internet. Never widen a private fact on your own.'
    : 'Pass visibility: "private" explicitly on every save — this brain\'s operator keeps facts private by default (omitting visibility would silently widen: remember defaults to world). Private facts are readable by the local CLI only, not by remote sessions: you, and every other MCP or HTTP session, cannot recall or forget a fact you save as private. Never widen to world on your own.';
  const header = opts.origin === 'conversation'
    ? `Saving facts for the rest of this conversation (the user asked for it; mode: ${opts.mode}). ${SAVING_WHY}`
    : `Saving facts (mode: ${opts.mode}). ${SAVING_WHY}`;
  return [header, ...[
    ...savingRules({ everything: opts.mode === 'all', recall: opts.recallAvailable !== false }),
    `Something that holds only for a few days, such as where the user is right now: pass ttl: "${opts.transientTtl}". Everything else has no ttl.`,
    visibilityLine,
    'Stay within the authenticated brain and source scope; write nowhere else. Never store raw transcripts.',
    'Write silently, without "saved to memory" receipts; mention memory only when the user asks.',
  ].map((rule, i) => `${i + 1}. ${rule}`)].join('\n');
}
