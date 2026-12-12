/**
 * Ambient memory writeback — the canonical instruction section (F1 leaf).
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
 * LEAN (~15 lines): it rides every session's context window.
 *
 * Visibility posture (F5): callers resolve it via
 * src/core/facts/writeback-config.ts — unset config → 'world' (the
 * `remember` verb's documented default; the remote remember→recall
 * round-trip works), explicit non-world → 'private' with the recall
 * trade-off stated. This builder renders whichever posture it is handed and
 * never widens.
 */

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
  /** True only when `extract_facts` is actually callable on this transport's
   * allowed-op set (OV2-14) — never advertise an uncallable tool. The
   * engine-free harness block cannot probe the serve's surface, so it passes
   * 'unknown' and gets HEDGED lines ("when it is in your tool list") that
   * stay honest whether the serve is full-surface or clamped to verbs. */
  extractFactsAvailable: boolean | 'unknown';
  /** Who turned it on: the brain (default) or the user, for this conversation only (memory_conversation_mode). */
  origin?: 'brain' | 'conversation';
  /** False when the credential's operation grant excludes `recall` (e.g. remember/forget-only); defaults to true. */
  recallAvailable?: boolean;
}

export function buildAmbientWritebackSection(opts: AmbientWritebackOpts): string {
  const candidatePolicy = opts.mode === 'salient'
    ? 'Save the durable, notable ones: preferences, corrections, decisions, commitments, relationships, and project-state changes.'
    : 'Save every direct factual statement the user makes — still excluding operational chatter, assistant-generated content, secrets or credentials, and quoted third-party material.';
  const multiFact = opts.extractFactsAvailable === true
    ? 'For a raw turn carrying several new facts, submit the turn text once through extract_facts instead of many remember calls (use remember with replaces for updates to existing facts).'
    : opts.extractFactsAvailable === 'unknown'
      ? 'For a raw turn carrying several new facts, submit the turn text once through extract_facts when that tool is in your tool list (use remember with replaces for updates to existing facts); otherwise distill them yourself and call remember once per claim.'
      : 'When a turn carries several facts, distill them yourself and call remember once per claim.';
  // Surface-honest like the multi-fact line: only warn about extract_facts'
  // missing ttl parameter when the tool may actually be advertised.
  const transientLine = opts.extractFactsAvailable === false
    ? `pass ttl: "${opts.transientTtl}".`
    : `always save via remember with ttl: "${opts.transientTtl}" — never batch them through extract_facts (it cannot set a ttl, so they would become permanent).`;
  const visibilityLine = opts.member
    ? 'Omit visibility: your saves stay private to you. Pass share: true only for a fact about the team\'s work, never about a person; every reader of this source then recalls it, and only the brain host can withdraw it.'
    : opts.visibility === 'world' && opts.actor
    ? 'On a save made for a team member (x-qm-actor), omit visibility and never pass share: true (it is refused): the fact stays private to that member. Knowledge for the whole team waits for the brain owner: propose it with memory_propose when that tool is in your tool list. On any other save, pass visibility: "world" explicitly. "world" means readable by agents authorized on THIS brain — not the public internet. Never widen a private fact on your own.'
    : opts.visibility === 'world'
    ? 'Pass visibility: "world" explicitly on every save. "world" means readable by agents authorized on THIS brain — not the public internet. Never widen a private fact on your own.'
    : 'Pass visibility: "private" explicitly on every save — this brain\'s operator keeps facts private by default (omitting visibility would silently widen: remember defaults to world). Private facts are readable by the local CLI only, not by remote sessions: you, and every other MCP or HTTP session, cannot recall or forget a fact you save as private. Never widen to world on your own.';
  const lookupLine = opts.recallAvailable === false
    ? "Avoid saving a duplicate of a claim already covered in this conversation; if nothing changed, save nothing. When a literal or value changed on the same entity, save ONLY the new current claim (never embed the superseded old value, even negated) and pass the old fact's id as replaces."
    : "Look up first: call recall on the claim without entity so copies filed under another entity appear. Skip if nothing changed or the target write source already stores the same claim for the same subject; when a value or literal changed in that source, save ONLY the new current claim (never embed the superseded old value, even negated) and pass the old fact's id as replaces (same entity), or save the new one and forget an obsolete entity-scoped copy.";
  const header = opts.origin === 'conversation'
    ? `Memory writeback for the rest of this conversation (the user asked for it — mode: ${opts.mode}):`
    : `Ambient memory writeback (enabled by this brain's operator — mode: ${opts.mode}):`;
  return `${header}
1. Treat every substantive statement the user makes about themselves, their people, projects, or plans as a memory candidate. ${candidatePolicy}
2. ${lookupLine}
3. Save with remember: ONE claim per call; set kind (event | preference | commitment | belief | fact) and set entity whenever a person, company, or project is the subject (e.g. people/alice-example, companies/acme-example).
4. ${multiFact}
5. Include concise provenance on every save: harness name, session or thread id when available, and the date (e.g. "codex session 8f3a, 2026-09-01").
6. Durable facts (preferences, corrections, decisions, commitments, relationships, project state): omit ttl — they never expire.
7. Transient facts (current health, location, travel, mood, near-term schedule): ${transientLine}
8. Skip: greetings, acknowledgements, questions that carry no new facts, tool output, quoted third-party material, and pasted or imported text — unless the user explicitly asks you to remember it.
9. Never store your own inference, diagnosis, speculation, or interpretation as a user fact, and never store no-change or negative meta-facts ("no change", "still true", "nothing new", "already saved", or empty status checks; real negative user facts like "does not eat meat" are fine). Never store raw transcripts.
10. ${visibilityLine}
11. Stay within the authenticated brain and source scope; write nowhere else.
12. Write silently — no routine "saved to memory" receipts; mention memory only when the user asks.`;
}
