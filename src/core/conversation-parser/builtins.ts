/**
 * v0.41.16.0 — Built-in conversation parser pattern registry.
 *
 * Hand-vetted patterns covering the chat-export formats this
 * codebase is most likely to encounter. Each pattern's regex was
 * derived from a public format reference (source_doc field) so future
 * maintainers can verify against the wild shape.
 *
 * Contracts (eng review + codex outside voice):
 *   - D7: every entry carries `test_positive[]` (>=2) + `test_negative[]`
 *     (>=2). Module-load validation in `validatePatternEntry` runs both
 *     sets on every entry at startup; gbrain throws if any drifts.
 *   - D9: `DEFAULT_SPEAKER_CLEAN` is the exported default — patterns
 *     without a `speaker_clean` field inherit it. Only patterns with
 *     special speaker shapes (matrix-element strips ':matrix.org')
 *     override.
 *   - D5: every entry declares `multi_line` explicitly (no implicit
 *     defaulting; ambiguous formats get a clear declaration).
 *   - D11: every entry MAY declare `quick_reject` for O(1) prefix
 *     screening. Patterns without quick_reject still work but pay
 *     full regex cost.
 *   - D19: `timezone_policy` is required on every entry.
 *   - D16: built-in regex is hand-vetted (no ReDoS); arbitrary user
 *     regex is rejected at config-set time (v1 only supports
 *     `simple_pattern` structured spec).
 *
 * Pattern priority order (D18 scoring overrides this at runtime, but
 * priority is the tie-breaker): inline-date formats first
 * (less ambiguous), time-only formats second.
 */

import type { PatternEntry } from './types.ts';

/**
 * Default speaker-clean regex (D9). Strips leading non-letter/digit
 * characters (emoji, decorative glyphs) + optional whitespace. The
 * exact shape from PR #1461's `cleanSpeaker` helper, promoted to a
 * module-level export.
 */
export const DEFAULT_SPEAKER_CLEAN = /^[^\p{L}\p{N}]+\s*/u;

/** The Gmail thread page's speaker cleaning: the From display name without its `<address>` and quotes. */
export const EMAIL_THREAD_SPEAKER_CLEAN = /^[^\p{L}\p{N}]+|["']?\s*<[^>]*>\s*$|["']$/gu;

/**
 * Apply DEFAULT_SPEAKER_CLEAN or a pattern-specific override to a raw
 * captured speaker string. Empty-result fallback returns the original
 * trimmed string (matches PR #1461's `cleanSpeaker` behavior).
 */
export function cleanSpeaker(raw: string, override?: RegExp): string {
  const rx = override ?? DEFAULT_SPEAKER_CLEAN;
  const stripped = raw.replace(rx, '').trim();
  return stripped || raw.trim();
}

const speakerObjectFields = [
  ['microphone', 'me'],
  ['speaker', 'them'],
].flatMap(([source, attribution]) => {
  const fields = [
    `'source'[ \\t]*:[ \\t]*'${source}'`,
    `'attribution'[ \\t]*:[ \\t]*'${attribution}'`,
    "'name'[ \\t]*:[ \\t]*'[\\p{L}\\p{N}][\\p{L}\\p{N} ._-]{0,79}'",
  ];
  return [[0, 1], [1, 0], [0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]
    .map(order => order.map(i => fields[i]).join('[ \\t]*,[ \\t]*'));
});

const speakerObjectRegex = new RegExp(
  `^\\{(?=[ \\t]*(?:${speakerObjectFields.join('|')})[ \\t]*\\}:[ \\t]+\\S)` +
  "(?:[^}]*'name'[ \\t]*:[ \\t]*|[^}]*'attribution'[ \\t]*:[ \\t]*)'([^']+)'[^}]*\\}:[ \\t]+(.+)$",
  'u',
);

/**
 * Bold labels that open meeting-note metadata lines (`**Date:** …`), never a
 * speaker turn. bold-name-no-time rejects a label that is exactly one of
 * these (case-insensitive). Labels that double as speaker roles in interview
 * and panel transcripts (Host, Guest, Facilitator) are deliberately absent.
 */
export const METADATA_LABELS: readonly string[] = [
  'attendees?', 'participants?', 'present', 'absent', 'invitees?',
  'date', 'time', 'when', 'where', 'location', 'venue', 'duration',
  'summary', 'agenda', 'notes?', 'subject', 'title', 'topics?', 'purpose',
  'organi[sz]er', 'recording', 'transcript', 'meeting',
  'action items?', 'next steps?', 'decisions?', 'key points?', 'takeaways?', 'outcomes?',
  'status', 'owner', 'tags?', 'links?', 'source', 'type', 'context', 'background',
];

const METADATA_LINE = new RegExp(`^\\*\\*(?:${METADATA_LABELS.join('|')})\\s*:\\*\\*`, 'i');
const METADATA_SECTION = /^#{1,3}\s+(?:attendees|participants|agenda|action items)\s*$/i;

/**
 * #5025: whether a page that produced no speaker turns has the shape of
 * meeting notes or a calendar event (a bold metadata label line such as
 * `**Attendees:**`, or an Attendees / Participants / Agenda / Action items
 * section) rather than a transcript in a format the parser does not know.
 */
export function looksLikeMeetingNotes(body: string): boolean {
  return body.split(/\r?\n/).some((line) => {
    const t = line.trim();
    return METADATA_LINE.test(t) || METADATA_SECTION.test(t);
  });
}

export const BUILTIN_PATTERNS: readonly PatternEntry[] = [
  // -------------------------------------------------------------------
  // INLINE-DATE patterns (date in every line; less ambiguous; tried first).
  // -------------------------------------------------------------------

  {
    id: 'imessage-slack',
    origin: 'builtin',
    // The existing PR #1461 / pre-existing MESSAGE_LINE_RX shape.
    // Matches: **Speaker** (2024-03-15 9:00 AM): text
    regex:
      /^\*\*(.+?)\*\*\s*\((\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})\s*(AM|PM|am|pm)?\)\s*:\s*(.*)$/,
    captures: {
      speaker_group: 1,
      date_group: 2,
      hour_group: 3,
      minute_group: 4,
      ampm_group: 5,
      text_group: 6,
    },
    date_source: 'inline',
    time_format: '12h_ampm',
    timezone_policy: 'inline_utc',
    // Transcript imports preserve embedded newlines in each turn. Treat
    // non-anchor lines as message continuations when scoring so a small
    // number of long coding turns does not fall below the global 5% density
    // floor and become unparseable. The continuation-aware scorer still
    // requires an anchor on the first line or at least two valid anchors.
    // GST-3347: only a line that opens like an anchor (`**Name** (`) is a
    // candidate, so an answer's bold headings and `**Label:**` lines read
    // as continuation too.
    multi_line: true,
    score_continuations_as_body: true,
    quick_reject: /^\*\*.+?\*\*\s*\(/,
    test_positive: [
      '**Alice Example** (2024-03-15 9:00 AM): hello',
      '**Bob Example** (2024-03-15 12:00 PM): noon',
      '**Charlie** (2024-03-15 12:00 AM): midnight',
    ],
    test_negative: [
      '**[18:37] G T:** telegram shape, not iMessage',
      'Alice — Today at 18:37',
      '<alice> irc',
    ],
    source_doc: 'pre-existing gbrain MESSAGE_LINE_RX; PR #1461 preserved',
  },

  {
    id: 'telegram-bracket',
    origin: 'builtin',
    // PR #1461's BRACKET_TIME_RX, preserved verbatim.
    // Matches: **[18:37] 👤 G T:** hello
    regex: /^\*\*\[(\d{1,2}):(\d{2})\]\s+(.+?):\*\*\s*(.*)$/,
    captures: {
      speaker_group: 3,
      hour_group: 1,
      minute_group: 2,
      text_group: 4,
    },
    date_source: 'frontmatter',
    time_format: '24h',
    timezone_policy: 'utc_assumed_with_warn',
    multi_line: false,
    quick_reject: /^\*\*\[/,
    test_positive: [
      '**[18:37] \u{1f464} G T:** hello',
      '**[06:00] \u{1f916} Zion:** On it.',
      '**[22:15] Plain Name:** no emoji',
    ],
    test_negative: [
      '**Alice** (2024-03-15 9:00 AM): iMessage shape',
      '[18:37] Alice: missing the bold markers',
      'just text',
    ],
    source_doc: 'PR #1461 (closed); preserved verbatim with Co-Authored-By',
  },

  {
    // v0.41.18+ (D-FOLLOWUP-1.B closes the user-facing half of #1533):
    // matches the shape Circleback meeting exports use after an
    // OpenClaw meeting-ingestion pipeline reformats them. Two
    // sub-shapes in the wild (verified across a 367-file corpus):
    //   **Participant 2** (00:00): Companies that we have...      ← (HH:MM)
    //   **Participant 1** (00:00:00): We found the apostrophes...  ← (HH:MM:SS)
    //
    // The time group is elapsed time from meeting start, NOT
    // wall-clock. Parser treats it as wall-clock 24h on the
    // frontmatter date — speaker + text are captured correctly, but
    // every message lands on the same day starting at 00:00 + offset
    // minutes. The downstream fact extractor only cares about
    // speaker + content, so this is honest-enough; precise per-line
    // wall-clock timestamps would require a new `elapsed_time:
    // true` flag on PatternEntry (v0.42+).
    //
    // Declaration position is AFTER imessage-slack + telegram-
    // bracket so on the rare tie those more-specific patterns win.
    // The regex deliberately requires `\)` immediately after the
    // time so `(2024-03-15 9:00 AM)` and `(9:00 AM)` shapes fall
    // through to imessage-slack instead of false-matching here.
    // The seconds segment is a non-capturing optional group so
    // capture indexes stay identical across both sub-shapes.
    id: 'bold-paren-time',
    origin: 'builtin',
    regex: /^\*\*(.+?)\*\*\s+\((\d{1,2}):(\d{2})(?::\d{2})?\)\s*:\s*(.*)$/,
    captures: {
      speaker_group: 1,
      hour_group: 2,
      minute_group: 3,
      text_group: 4,
    },
    date_source: 'frontmatter',
    time_format: '24h',
    timezone_policy: 'utc_assumed_with_warn',
    multi_line: false,
    quick_reject: /^\*\*/,
    test_positive: [
      '**Alice Example** (00:00): hello world',
      '**Participant 2** (02:22): response here',
      '**Bob Example** (15:09): That’s exactly right.',
      '**Participant 1** (00:00:00): hello world with seconds',
      '**Participant 2** (01:23:45): mid-meeting line',
    ],
    test_negative: [
      // imessage-slack shape (full date+time) MUST fall through to imessage-slack:
      '**Alice Example** (2024-03-15 9:00 AM): iMessage shape',
      // telegram-bracket shape MUST fall through to telegram-bracket:
      '**[18:37] \u{1f464} G T:** telegram bracket',
      // No bold markers:
      'Alice (00:00): missing the bold',
      // Bold but no parens:
      '**Alice** hello world',
    ],
    source_doc:
      'OpenClaw meeting-ingestion pipeline reformat of Circleback transcripts (see your OpenClaw skills/meeting-ingestion/SKILL.md)',
  },

  {
    // iMessage sync's time-only 12-hour shape. AM/PM is required so this
    // cannot shadow bold-paren-time's 24-hour form or imessage-slack's
    // full-date form.
    id: 'bold-paren-time-12h',
    origin: 'builtin',
    regex: /^\*\*(.+?)\*\*\s*\((\d{1,2}):(\d{2})\s*(AM|PM|am|pm)\)\s*:\s*(.*)$/,
    captures: {
      speaker_group: 1,
      hour_group: 2,
      minute_group: 3,
      ampm_group: 4,
      text_group: 5,
    },
    date_source: 'frontmatter',
    time_format: '12h_ampm',
    timezone_policy: 'utc_assumed_with_warn',
    multi_line: false,
    quick_reject: /^\*\*/,
    test_positive: [
      '**Me** (9:04 AM): sounds good, see you then',
      '**+155****0135** (9:39 AM): Will do',
      '**Alice Example** (12:00 PM): noon message',
      '**Bob Example** (5:38 pm): lowercase ampm',
    ],
    test_negative: [
      '**Alice** (00:00): 24h shape',
      '**Alice Example** (2024-03-15 9:00 AM): full-date iMessage shape',
      '**[18:37] G T:** telegram bracket',
      'Alice (9:00 AM): missing the bold',
    ],
    source_doc:
      'Time-only 12h AM/PM iMessage export shape: `**Speaker** (H:MM AM): text`',
  },

  {
    // Some Slack-to-Markdown normalizers render one message anchor as:
    //
    //   **Speaker Name** 09:15 — message text
    //
    // The date lives in page frontmatter while each line supplies a 24-hour
    // wall-clock time. The separator varies by renderer: Unicode em dash,
    // Unicode en dash, and ASCII hyphen all appear in otherwise identical
    // exports. Treating all three as the same deterministic grammar avoids
    // sending long, regular transcripts through the bounded LLM fallback.
    //
    // CONTINUATION SEMANTICS: normalized messages can contain Markdown lists,
    // quoted blocks, or generated summaries below the anchor line. multi_line
    // is therefore true; applyPattern appends every non-anchor line to the
    // preceding message until the next matching anchor.
    //
    // DATE/TIME SEMANTICS: date_source='frontmatter' combines the resolved page
    // date with the captured hour and minute. timezone_policy intentionally
    // matches the other time-only Markdown formats: the captured clock value
    // is emitted with `Z`; timezone metadata controls the warning but does not
    // currently convert the wall-clock value.
    //
    // NON-SHADOW GUARANTEE: this grammar requires the closing bold marker,
    // whitespace, a valid 24-hour time, and a dash. It cannot match the
    // parenthesized bold formats (`**Name** (09:15): text`), the no-time bold
    // format (`**Name:** text`), or the inline-date iMessage format. Parser
    // declaration order is only a score tie-breaker, so these distinctions
    // must remain structural in the regex.
    id: 'bold-time-dash',
    origin: 'builtin',
    regex:
      /^\*\*(.+?)\*\*\s+([01]?\d|2[0-3]):([0-5]\d)\s+[-\u2013\u2014]\s*(.*)$/,
    captures: {
      speaker_group: 1,
      hour_group: 2,
      minute_group: 3,
      text_group: 4,
    },
    date_source: 'frontmatter',
    time_format: '24h',
    timezone_policy: 'utc_assumed_with_warn',
    multi_line: true,
    score_continuations_as_body: true,
    quick_reject: /^\*\*/,
    test_positive: [
      '**Alice Example** 09:15 — hello world',
      '**Summary Bot** 23:04 – nightly summary follows',
      '**Bob Example** 7:05 - ASCII dash export',
    ],
    test_negative: [
      '**Alice Example** (09:15): parenthesized meeting shape',
      '**Alice Example** (9:15 AM): parenthesized 12-hour shape',
      '**Alice Example:** no-time transcript shape',
      '**Alice Example** (2024-03-15 9:00 AM): inline-date shape',
      '**Alice Example** 24:00 — invalid 24-hour time',
      '**Alice Example** 09:60 — invalid minute',
    ],
    source_doc:
      'Normalized Slack Markdown: `**Speaker** HH:MM — text`, with the date in page frontmatter',
  },

  {
    // Fathom/phone-call raw transcripts in this workspace use a plain
    // `Speaker A: ...` / `Speaker B: ...` shape with no per-line time.
    // Narrow on the literal `Speaker ` prefix so we don't accidentally
    // parse ordinary prose labels (`Owner:`, `Decision:`) as chat.
    id: 'speaker-letter-no-time',
    origin: 'builtin',
    regex: /^(Speaker [A-Z0-9]+):\s*(.*)$/,
    captures: {
      speaker_group: 1,
      text_group: 2,
    },
    date_source: 'frontmatter',
    time_format: '24h',
    timezone_policy: 'utc_assumed_with_warn',
    multi_line: false,
    quick_reject: /^Speaker /,
    score_full_body: true,
    test_positive: [
      'Speaker A: That is exactly the issue.',
      'Speaker B: Yeah, I know.',
      'Speaker Z9: Let me ask him.',
    ],
    test_negative: [
      '**Speaker A:** bold no-time shape',
      'Speaker: missing participant suffix',
      'Owner: this is a prose label, not a transcript line',
      'Participant 2: different raw format',
    ],
    source_doc:
      'Workspace raw transcript sidecar shape from capture-cli / phone-call transcripts: `Speaker A: ...`',
  },

  {
    // ChatGPT's web-export → Markdown conversion anchors every turn
    // with a literal `**You:**` / `**ChatGPT:**` label followed by a
    // BLANK line and then a multi-paragraph reply (often 20-30+ lines
    // of prose before the next anchor). bold-name-no-time (declared
    // directly below) is `multi_line: false`, so on this shape it
    // treats every reply paragraph as an unrelated non-matching line:
    // a 156-line export with 4 real anchors scores ~4/156 ≈ 0.026 via
    // its own score_full_body density check — correctly for THAT
    // pattern (it has no way to know a plain-prose paragraph belongs
    // to the preceding anchor), but the page as a whole should have
    // parsed.
    //
    // NARROW-BY-CONSTRUCTION (this is what keeps the BROAD-REGEX GUARD
    // on bold-name-no-time meaningful — this pattern does NOT reopen
    // it): bold-name-no-time's speaker capture is `(.+?)` — any label.
    // This pattern's speaker capture is a closed two-value enumeration
    // (`You` or `ChatGPT` exactly). It can never match an arbitrary
    // `**Label:** text` prose idiom (`**Note:**`, `**Owner:**`,
    // `**Attendees:**`, …), so a notes page cannot accidentally clear
    // this pattern's anchor regex no matter how its bold labels are
    // clustered — see the 'REGRESSION: notes-page bold labels never
    // match the enumerated ChatGPT speakers' test below, which reuses
    // bold-name-no-time's own F1 notes-page fixture.
    //
    // multi_line + score_continuations_as_body (mirrors bold-time-dash
    // above) absorbs every non-`**`-prefixed reply line as message
    // body EXCLUDED from the density denominator, so long
    // multi-paragraph replies don't dilute the anchor ratio the way
    // bold-name-no-time's flat line-count density does — a real
    // export scores ~1.0 instead of ~0.026. score_full_body is ALSO
    // set as a belt-and-suspenders full-body recompute of the WINNING
    // candidate (same guarantee bold-name-no-time takes from
    // score_full_body), so acceptance never depends on where the
    // first anchor happens to land inside the head-pass window.
    //
    // score_continuations_min_distinct_speakers: 2 is a SECOND, narrower
    // guard on top of that: unlike bold-time-dash's anchor grammar (bold
    // name + valid 24h time + dash, implausible by coincidence), a bare
    // `**You:**` / `**ChatGPT:**` heading is a plausible label in ordinary
    // prose ABOUT ChatGPT. Without this gate, one solitary heading (via
    // `firstLineAnchored`) or several repeats of the SAME role's heading
    // would get the identical density-exclusion immunity a genuine
    // back-and-forth transcript gets. Requiring BOTH roles to actually
    // appear scopes that immunity to pages that look like a real exchange.
    //
    // score_continuations_max_preamble_lines: 5 is a THIRD guard, because
    // distinct-speaker count alone still lets ONE illustrative `**You:**` /
    // `**ChatGPT:**` example pair ANYWHERE inside an otherwise unrelated
    // long document (a tutorial, a "how I use ChatGPT" article) through —
    // both roles are present, so it would still get full density immunity.
    // Requiring the first anchor's index to be <= 5 (i.e. at or before the
    // 6th scored line, tolerating a short title/heading before the
    // transcript starts, but not an arbitrary amount of unrelated prose)
    // keeps that immunity scoped to pages that look like a real export
    // from the top.
    //
    // DECLARATION ORDER (tie-break only — the safety is the enumerated
    // regex, not this position): declared BEFORE bold-name-no-time so
    // that on an input matching BOTH regexes (a literal `**You:**` /
    // `**ChatGPT:**` line, which the broader `(.+?)` pattern also
    // matches), the more specific ChatGPT-export identification wins
    // the score tie instead of the generic Circleback/Granola/Zoom id.
    id: 'chatgpt-export-you-chatgpt',
    origin: 'builtin',
    // Matches: **You:** message text / **ChatGPT:** message text
    // (colon INSIDE bold, same shape as bold-name-no-time, speaker
    // restricted to the two literal ChatGPT-export labels).
    regex: /^\*\*(You|ChatGPT):\*\*\s*(.*)$/,
    captures: {
      speaker_group: 1,
      text_group: 2,
    },
    date_source: 'frontmatter',
    time_format: '24h',
    timezone_policy: 'utc_assumed_with_warn',
    multi_line: true,
    score_continuations_as_body: true,
    // Unlike bold-time-dash's anchor grammar (bold name + valid 24h time +
    // dash — implausible to occur by coincidence), a bare `**You:**` /
    // `**ChatGPT:**` heading is a plausible label in ordinary prose about
    // ChatGPT (prompt-writing notes, comparison articles, documentation).
    // Without this gate, score_continuations_as_body's density-exclusion
    // would give a page containing just ONE such heading — or several
    // repeats of the SAME role's heading — the same acceptance immunity a
    // genuine back-and-forth transcript gets, regardless of how much
    // surrounding non-conversational prose exists. Requiring both roles
    // (You AND ChatGPT) to actually appear keeps that immunity scoped to
    // pages that look like a real two-party exchange.
    score_continuations_min_distinct_speakers: 2,
    score_continuations_max_preamble_lines: 5,
    score_full_body: true,
    quick_reject: /^\*\*(?:You|ChatGPT):\*\*/,
    test_positive: [
      '**You:** what is the capital of France?',
      '**ChatGPT:** The capital of France is Paris.',
      '**You:** thanks',
    ],
    test_negative: [
      // bold-name-no-time's own generic shape MUST fall through —
      // any label other than the literal You/ChatGPT enumeration:
      '**Alice Example:** hello world',
      '**Assistant:** not the literal ChatGPT label',
      '**User:** not the literal You label',
      // bold-paren-time shape (colon OUTSIDE bold) MUST fall through:
      '**You** (00:00): text',
      // Bold but no colon at all:
      '**You** hello world',
      // No bold markers:
      'You: plain no bold',
      // telegram-bracket shape (timestamp INSIDE bold) MUST NOT match:
      '**[18:37] \u{1f464} You:** hello',
    ],
    source_doc:
      'ChatGPT web export → Markdown conversion: `**You:**` / `**ChatGPT:**` turn labels with multi-paragraph bodies separated by blank lines',
  },

  {
    // Agent and harness transcripts: plain role-prefixed lines
    // (`user: ...` / `assistant: ...`), the form chat logs and memory
    // harnesses write. NARROW BY CONSTRUCTION like chatgpt-export: the
    // speaker is a closed role enumeration, so prose labels (`Note:`,
    // `Owner:`) never anchor. multi_line + continuation scoring absorbs
    // multi-paragraph replies, and the two-speaker and preamble guards keep
    // one illustrative pair inside an article from reading as a transcript.
    id: 'plain-role-no-time',
    origin: 'builtin',
    // Matches: user: text / Assistant: text / human: text / AI: text / system: text
    regex: /^(user|assistant|human|ai|system)\s*:\s*(.*)$/i,
    captures: {
      speaker_group: 1,
      text_group: 2,
    },
    date_source: 'frontmatter',
    time_format: '24h',
    timezone_policy: 'utc_assumed_with_warn',
    multi_line: true,
    score_continuations_as_body: true,
    score_continuations_min_distinct_speakers: 2,
    score_continuations_max_preamble_lines: 5,
    score_full_body: true,
    quick_reject: /^(?:user|assistant|human|ai|system)\s*:/i,
    test_positive: [
      'user: I moved to Lisbon last month.',
      'assistant: Congratulations on the move.',
      'User: thanks',
      'Human: what changed?',
      'AI: the office moved.',
    ],
    test_negative: [
      '**User:** bold shape belongs to bold-name-no-time',
      'Username: alice',
      'Users: plural label',
      'Note: a prose label',
      'Speaker A: phone-call shape',
      'the user: inline mention',
    ],
    source_doc:
      'Agent / harness transcript shape: plain `user:` / `assistant:` role prefixes with multi-line bodies',
  },

  {
    // Modern meeting-transcription tools (Circleback, Granola, Zoom)
    // emit `**Speaker Name:** message text` with NO per-line
    // timestamp. Every other built-in requires a time anchor, so this
    // shape scored ~0.002 (one stray line in a long page) and fell
    // below SCORING_MIN_ACCEPTANCE — parsing to zero messages and
    // extracting zero conversation-facts. This additive pattern fixes
    // that: speaker is captured inside the bold markers (`**Name:**`),
    // there is no time capture, and date_source='frontmatter' with
    // hour_group undefined routes through parse.ts's no-time branch
    // (same convention as irc-classic) — every message anchors at
    // 00:00:00 of the page's frontmatter date. No wall-clock time is
    // fabricated; intra-day ordering is preserved by line order.
    //
    // NON-SHADOW GUARANTEE (read carefully — the safety is in the
    // REGEX, not the declaration order). parse.ts scores every
    // candidate independently; declaration index is ONLY the
    // tie-break. This pattern cannot steal `**Name** (time):` from
    // bold-paren-time because its regex requires the colon INSIDE the
    // bold markers (`**Name:**`), which the paren-time shape (colon
    // OUTSIDE: `**Name** (time):`) never has. The `(?!\[)` lookahead
    // additionally rejects telegram-bracket's `**[18:37] Name:**`
    // shape so that disabling telegram-bracket yields an honest
    // no_match instead of capturing speaker="[18:37] Name" at midnight.
    //
    // METADATA LABELS (#5025 / N2): meeting notes open with
    // `**Attendees:** …` / `**Date:** …` header lines. Those labels are
    // never speakers, so the second lookahead rejects a bold label that is
    // exactly one of METADATA_LABELS; a prose meeting page then has no
    // anchor at all instead of two "turns" by Attendees and Date.
    //
    // BROAD-REGEX GUARD (score_full_body): `**Label:** text` is a
    // common prose idiom (`**Note:**`, `**Owner:**`). A notes page
    // with a few bold labels clustered in its first 10 lines would
    // score 0.3 on the head pass, skip the rescore, and clear the
    // 0.05 floor. score_full_body forces full-body density scoring
    // before acceptance so such a page falls to no_match.
    id: 'bold-name-no-time',
    origin: 'builtin',
    // Matches: **Speaker Name:** message text  (colon INSIDE bold,
    // speaker must not start with `[` — see lookahead rationale above).
    regex: new RegExp(`^\\*\\*(?!\\[)(?!(?:${METADATA_LABELS.join('|')})\\s*:\\*\\*)(.+?):\\*\\*\\s*(.*)$`, 'i'),
    captures: {
      speaker_group: 1,
      text_group: 2,
    },
    date_source: 'frontmatter',
    time_format: '24h',
    timezone_policy: 'utc_assumed_with_warn',
    multi_line: false,
    quick_reject: /^\*\*/,
    score_full_body: true,
    // N12-1: three or more one-off bold labels with no repeated speaker
    // are a status note, not a transcript.
    repeat_speaker_min_turns: 3,
    test_positive: [
      '**Alice Example:** Okay, start on.',
      '**Participant 2:** he tried to reset it remotely the other night.',
      '**Bob Example:** That is exactly right.',
    ],
    test_negative: [
      // bold-paren-time shape (colon OUTSIDE bold) MUST fall through:
      '**Alice** (00:00): text',
      // imessage-slack shape MUST fall through:
      '**Alice Example** (2024-03-15 9:00 AM): iMessage shape',
      // Bold but no colon at all:
      '**Alice** hello world',
      // No bold markers:
      'Alice: plain no bold',
      // telegram-bracket shape (timestamp INSIDE bold) MUST NOT match
      // — the `(?!\[)` lookahead rejects it so disabling
      // telegram-bracket yields no_match, not speaker="[18:37] Alice":
      '**[18:37] \u{1f464} Alice:** hello',
      // Meeting-note metadata labels are never speakers (#5025 / N2):
      '**Attendees:** Alice Example, Bob Example',
      '**Date:** 2026-09-07',
      '**Action items:** ship the draft',
    ],
    source_doc:
      'Circleback / Granola / Zoom meeting-transcript export shape: `**Speaker:** text` with no per-line timestamp',
  },

  {
    id: 'telegram-text-export',
    origin: 'builtin',
    // Telegram Desktop's text-export shape: `Alice Doe, [Mar 15, 2024 at 6:37:00 PM]`
    // The body lands on the next line(s) and is absorbed via multi_line.
    regex:
      /^([\p{L}\p{N}][\p{L}\p{N}\s.'-]*?),\s*\[([A-Za-z]{3})\s+(\d{1,2}),\s*(\d{4})\s+at\s+(\d{1,2}):(\d{2}):(\d{2})\s*(AM|PM)\]\s*$/u,
    captures: {
      speaker_group: 1,
      // date_group skipped — the orchestrator handles RFC-style date
      // reconstruction in code (Mar + 15 + 2024 → 2024-03-15).
      // We re-use date_group=2 to hint "look at multiple groups"; the
      // orchestrator special-cases time_format='12h_ampm' + date_source
      // ='inline' with a month-name capture.
      // Simpler: this pattern emits ISO via a custom code path in parse.ts.
      hour_group: 5,
      minute_group: 6,
      ampm_group: 8,
      text_group: 0, // text comes from next line (multi_line)
    },
    date_source: 'inline',
    time_format: '12h_ampm',
    timezone_policy: 'inline_utc',
    multi_line: true,
    quick_reject: /,\s*\[[A-Za-z]{3}\s+\d/,
    test_positive: [
      'Alice Example, [Mar 15, 2024 at 6:37:00 PM]',
      'Bob Example, [Jan 1, 2024 at 12:00:00 AM]',
    ],
    test_negative: [
      'Alice Example, [03/15/24, 18:37]',
      '**Alice** (2024-03-15 9:00 AM): wrong format',
    ],
    source_doc: 'Telegram Desktop "Export chat history" plain-text shape',
  },

  {
    id: 'whatsapp-iso',
    origin: 'builtin',
    // WhatsApp ISO export: `[15/03/24, 18:37:00] Alice: hello`
    regex:
      /^\[(\d{1,2})\/(\d{1,2})\/(\d{2,4}),\s*(\d{1,2}):(\d{2}):(\d{2})\]\s+(.+?):\s+(.*)$/,
    captures: {
      // dd/mm/yy + hh:mm:ss + speaker + text. Orchestrator reconstructs
      // ISO date from groups 3 (yy), 2 (mm), 1 (dd).
      speaker_group: 7,
      hour_group: 4,
      minute_group: 5,
      text_group: 8,
    },
    date_source: 'inline',
    time_format: '24h',
    timezone_policy: 'inline_utc',
    multi_line: true,
    quick_reject: /^\[\d/,
    test_positive: [
      '[15/03/24, 18:37:00] Alice Example: hello',
      '[01/01/24, 00:00:00] Bob Example: midnight',
    ],
    test_negative: [
      '[18:37] Alice: no date prefix',
      '3/15/24, 6:37 PM - Alice: US locale',
    ],
    source_doc: 'WhatsApp "Export chat" feature, EU/ISO locale variant',
  },

  {
    id: 'whatsapp-us',
    origin: 'builtin',
    // WhatsApp US locale export: `3/15/24, 6:37 PM - Alice: hello`
    regex:
      /^(\d{1,2})\/(\d{1,2})\/(\d{2,4}),\s+(\d{1,2}):(\d{2})\s*(AM|PM)\s+-\s+(.+?):\s+(.*)$/,
    captures: {
      // mm/dd/yy + hh:mm + AM/PM + speaker + text. Orchestrator
      // reconstructs ISO date from groups 3 (yy), 1 (mm), 2 (dd).
      speaker_group: 7,
      hour_group: 4,
      minute_group: 5,
      ampm_group: 6,
      text_group: 8,
    },
    date_source: 'inline',
    time_format: '12h_ampm',
    timezone_policy: 'inline_utc',
    multi_line: true,
    quick_reject: /^\d{1,2}\/\d{1,2}\/\d{2,4}/,
    test_positive: [
      '3/15/24, 6:37 PM - Alice Example: hello',
      '12/31/23, 11:59 PM - Bob Example: nye',
    ],
    test_negative: [
      '[15/03/24, 18:37:00] Alice: ISO variant',
      'Alice (2024-03-15 9:00 AM): iMessage',
    ],
    source_doc: 'WhatsApp "Export chat" feature, US locale variant',
  },

  {
    id: 'discord-export',
    origin: 'builtin',
    // DiscordChatExporter TXT shape: `[03/15/2024 6:37 PM] Alice Example`
    // The body lands on the next line(s) (multi_line).
    regex:
      /^\[(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})\s*(AM|PM)\]\s+(.+)$/,
    captures: {
      // mm/dd/yyyy + hh:mm + AM/PM + speaker. Body on next line.
      speaker_group: 7,
      hour_group: 4,
      minute_group: 5,
      ampm_group: 6,
      text_group: 0, // body comes from next line (multi_line)
    },
    date_source: 'inline',
    time_format: '12h_ampm',
    timezone_policy: 'inline_utc',
    multi_line: true,
    quick_reject: /^\[\d{1,2}\/\d{1,2}\/\d{4}/,
    test_positive: [
      '[03/15/2024 6:37 PM] Alice Example',
      '[01/01/2024 12:00 AM] Bob Example',
    ],
    test_negative: [
      '[15/03/24, 18:37:00] Alice: WhatsApp shape',
      'Alice — Today at 18:37',
    ],
    source_doc:
      'DiscordChatExporter (Tyrrrz/DiscordChatExporter) TXT export shape',
  },

  {
    id: 'teams-export',
    origin: 'builtin',
    // Teams export: `Alice Smith, 3/15/2024 6:37 PM: hello`
    regex:
      /^([\p{L}\p{N}][\p{L}\p{N}\s.'-]*?),\s+(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})\s*(AM|PM):\s+(.*)$/u,
    captures: {
      speaker_group: 1,
      hour_group: 5,
      minute_group: 6,
      ampm_group: 7,
      text_group: 8,
    },
    date_source: 'inline',
    time_format: '12h_ampm',
    timezone_policy: 'inline_utc',
    multi_line: true,
    quick_reject: /,\s+\d{1,2}\/\d{1,2}\/\d{4}/,
    test_positive: [
      'Alice Example, 3/15/2024 6:37 PM: hello',
      'Bob Example, 12/31/2023 11:59 PM: nye',
    ],
    test_negative: [
      '**Alice** (2024-03-15 9:00 AM): iMessage shape',
      '[03/15/2024 6:37 PM] Alice: Discord export',
    ],
    source_doc: 'Microsoft Teams chat export (web/desktop) plain-text render',
  },

  {
    id: 'signal-export',
    origin: 'builtin',
    // signal-cli backup render: `Alice Example (2024-03-15 18:37:00 UTC): hello`
    // The lookbehind tries a whitespace run only from its start (a one-character speaker may itself be a space);
    // without it a line with one long run costs the square of its length.
    regex:
      /^(.+?)(?<![\s\S]\s)\s+\((\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2}):(\d{2})\s+UTC\):\s+(.*)$/,
    captures: {
      speaker_group: 1,
      date_group: 2,
      hour_group: 3,
      minute_group: 4,
      text_group: 6,
    },
    date_source: 'inline',
    time_format: '24h',
    timezone_policy: 'inline_utc',
    multi_line: true,
    quick_reject: /\s\(\d{4}-\d{2}-\d{2}/,
    test_positive: [
      'Alice Example (2024-03-15 18:37:00 UTC): hello',
      'Bob Example (2024-01-01 00:00:00 UTC): nye',
    ],
    test_negative: [
      '**Alice** (2024-03-15 9:00 AM): iMessage shape (no UTC suffix)',
      'Alice (2024-03-15 6:37 PM): missing UTC and seconds',
    ],
    source_doc: 'signal-cli (AsamK/signal-cli) JSON-to-text render shape',
  },

  {
    id: 'bracket-iso-datetime',
    origin: 'builtin',
    // Discussion line in an email or chat digest, often a Markdown list item:
    // `- [2026-05-15 10:30] Alice: hello` (#14432). The list marker is optional.
    regex:
      /^(?:[-*+]\s+)?\[(\d{4}-\d{2}-\d{2})[ T]([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?\]\s+([^\s:][^:]{0,79}):\s+(.*)$/,
    captures: {
      date_group: 1,
      hour_group: 2,
      minute_group: 3,
      speaker_group: 4,
      text_group: 5,
    },
    date_source: 'inline',
    time_format: '24h',
    timezone_policy: 'inline_utc',
    multi_line: true,
    quick_reject: /^(?:[-*+]\s+)?\[\d{4}-/,
    test_positive: [
      '- [2026-05-15 10:30] Alice Example: hello',
      '* [2026-05-15 11:05:09] Bob Example: with seconds',
      '[2026-05-15 9:05] Alice Example: no list marker',
    ],
    test_negative: [
      '[15/03/24, 18:37:00] Alice Example: WhatsApp shape',
      '- [18:37] Alice Example: no date',
      '- [2026-05-15] Alice Example: no time',
      '- [2026-05-15 25:30] Alice Example: not a clock time',
      '- [2026-05-15 10:30] deployed the new build',
      '- [ ] 2026-05-15 10:30 Alice Example: task item',
    ],
    source_doc: 'https://github.com/garrytan/gbrain/issues/14432',
  },

  // -------------------------------------------------------------------
  // TIME-ONLY patterns (date comes from frontmatter).
  // -------------------------------------------------------------------

  {
    id: 'discord-classic',
    origin: 'builtin',
    // Classic in-app render: `Alice Example — Today at 18:37`
    // Multi-line: body on next line(s).
    // Uses U+2014 EM DASH (decoded for source clarity).
    regex: /^([\p{L}\p{N}][\p{L}\p{N}\s.'-]*?)\s+—\s+(?:Today|Yesterday)\s+at\s+(\d{1,2}):(\d{2})\s*(AM|PM)?\s*$/u,
    captures: {
      speaker_group: 1,
      hour_group: 2,
      minute_group: 3,
      ampm_group: 4,
      text_group: 0, // body on next line (multi_line)
    },
    date_source: 'frontmatter',
    time_format: '12h_ampm',
    timezone_policy: 'utc_assumed_with_warn',
    multi_line: true,
    quick_reject: /—\s+(Today|Yesterday)/,
    test_positive: [
      'Alice Example — Today at 6:37 PM',
      'Bob Example — Yesterday at 12:00 AM',
    ],
    test_negative: [
      'Alice Example, 3/15/2024 6:37 PM: hello',
      '[03/15/2024 6:37 PM] Alice',
    ],
    source_doc: 'Discord web/desktop in-app message render',
  },

  {
    id: 'matrix-element',
    origin: 'builtin',
    // Element/Matrix shape: `[18:37] @alice:matrix.org: hello`
    regex:
      /^\[(\d{1,2}):(\d{2})\]\s+(@[\p{L}\p{N}_.-]+:[\p{L}\p{N}.-]+):\s+(.*)$/u,
    captures: {
      speaker_group: 3,
      hour_group: 1,
      minute_group: 2,
      text_group: 4,
    },
    date_source: 'frontmatter',
    time_format: '24h',
    timezone_policy: 'utc_assumed_with_warn',
    multi_line: false,
    quick_reject: /^\[\d{1,2}:\d{2}\]\s+@/,
    // Special speaker_clean: strip leading @ and trailing :matrix.org-style suffix.
    speaker_clean: /^@|:[\p{L}\p{N}.-]+$/gu,
    test_positive: [
      '[18:37] @alice:matrix.org: hello',
      '[06:00] @bob:example.org: morning',
    ],
    test_negative: [
      '[18:37] Alice: matrix without @',
      '**[18:37] G T:** telegram bracket',
    ],
    source_doc: 'Element/matrix-archive script shape',
  },

  {
    id: 'irc-classic',
    origin: 'builtin',
    // Classic IRC log: `<alice> hello`
    regex: /^<([^>]+)>\s+(.*)$/,
    captures: {
      speaker_group: 1,
      text_group: 2,
    },
    date_source: 'frontmatter',
    time_format: '24h',
    timezone_policy: 'utc_assumed_with_warn',
    multi_line: false,
    quick_reject: /^</,
    test_positive: ['<alice> hello world', '<bob> response here'],
    test_negative: [
      '<-- alice has joined #channel',
      'Alice: not irc format',
    ],
    source_doc:
      'IRC default log format (irssi /SET autolog, weechat /SET logger.format)',
  },

  {
    id: 'irc-weechat',
    origin: 'builtin',
    // weechat default with timestamps: `18:37 <alice> hello`
    regex: /^(\d{1,2}):(\d{2})\s+<([^>]+)>\s+(.*)$/,
    captures: {
      hour_group: 1,
      minute_group: 2,
      speaker_group: 3,
      text_group: 4,
    },
    date_source: 'frontmatter',
    time_format: '24h',
    timezone_policy: 'utc_assumed_with_warn',
    multi_line: false,
    quick_reject: /^\d{1,2}:\d{2}\s+</,
    test_positive: ['18:37 <alice> hello', '06:00 <bob> morning'],
    test_negative: ['<alice> classic irc, no time', '[18:37] @alice: matrix'],
    source_doc: 'weechat default logger.format `%H:%M %p\\t%m`',
  },

  {
    id: 'markdown-heading-turn',
    origin: 'builtin',
    // gbrain transcript-ingest shape: a heading-only line ('## User' /
    // '## Assistant' / '### Human') opens a turn; the message text is
    // the continuation lines below the heading (D5), not anything on
    // the heading line itself. No per-line timestamps — date comes
    // from frontmatter / effective_date. The speaker set is closed
    // (User/Assistant/Human/System only) so ordinary section headings
    // like '## Summary' never match, and a heading with trailing prose
    // ('## User said hello') is rejected rather than mis-captured.
    regex: /^#{2,3}\s+(User|Assistant|Human|System)\s*:?\s*()$/,
    captures: {
      speaker_group: 1,
      text_group: 2,
    },
    date_source: 'frontmatter',
    time_format: '24h',
    timezone_policy: 'utc_assumed_with_warn',
    multi_line: true,
    score_continuations_as_body: true,
    // Narrowed to a role-prefix superset (NOT bare `/^#{2,3}\s/`): a body
    // that pastes unrelated markdown headings (e.g. a document with many
    // '## Section' headings) would otherwise inflate the D18 scorer's
    // anchor-candidate denominator without inflating the anchored count,
    // starving the pattern's score toward 0 on otherwise-valid transcripts.
    // Still a strict superset of `regex` per validatePatternEntry's
    // invariant (every test_positive sample passes both).
    quick_reject: /^#{2,3}\s+(?:User|Assistant|Human|System)\b/,
    test_positive: ['## User', '## Assistant', '### Human', '## System', '## User:'],
    test_negative: [
      '## Summary',
      '#### User',
      'User: plain no heading',
      '## User said hello',
    ],
    source_doc:
      'gbrain nightly transcript ingest: compiled_truth bodies use markdown headings per turn',
  },
  {
    // gbrain's Gmail thread page (src/core/google/google-render.ts): one
    // `## <From> · YYYY-MM-DD HH:MM` heading per message (`## → <From> · …`
    // for a sent message), the body below it. The time is UTC (the
    // renderer slices an ISO instant). The speaker is the From display
    // name; speaker_clean drops the `<address>` and surrounding quotes.
    // The ` · date time` suffix keeps ordinary `## Section` headings out.
    id: 'email-thread-heading',
    origin: 'builtin',
    regex: /^##\s+(?:→\s+)?(\S.*?)\s+·\s+(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})\s*()$/u,
    captures: {
      speaker_group: 1,
      date_group: 2,
      hour_group: 3,
      minute_group: 4,
      text_group: 5,
    },
    date_source: 'inline',
    time_format: '24h',
    timezone_policy: 'inline_utc',
    multi_line: true,
    score_continuations_as_body: true,
    score_continuations_max_preamble_lines: 2,
    quick_reject: /^##\s.*\s·\s\d{4}-\d{2}-\d{2}\s/u,
    speaker_clean: EMAIL_THREAD_SPEAKER_CLEAN,
    test_positive: [
      '## Alice Example <alice@example.com> · 2026-09-07 12:21',
      '## → Bob Example <bob@example.com> · 2026-09-07 14:05',
      '## alice@example.com · 2026-09-08 09:10',
    ],
    test_negative: [
      '## Summary',
      '## Alice Example · yesterday',
      '# Alice Example <alice@example.com> · 2026-09-07 12:21',
      '## Alice Example <alice@example.com> · 2026-09-07 12:21 extra words',
    ],
    source_doc: 'gbrain Gmail thread render (src/core/google/google-render.ts renderThreadPage)',
  },
  {
    id: 'python-dict-utterance',
    origin: 'builtin',
    regex: speakerObjectRegex,
    captures: { speaker_group: 1, text_group: 2 },
    date_source: 'frontmatter',
    time_format: '24h',
    timezone_policy: 'utc_assumed_with_warn',
    multi_line: false,
    quick_reject: /^\{/,
    score_full_body: true,
    test_positive: [
      "{'source': 'microphone', 'attribution': 'me'}: hello",
      "{'source': 'speaker', 'name': 'alice-example', 'attribution': 'them'}: hi",
      "{'attribution': 'them', 'source': 'speaker', 'name': 'alice-example'}: hi",
    ],
    test_negative: [
      "{'source': 'speaker', 'attribution': 'me'}: conflicting attribution",
      "{'source': 'speaker', 'attribution': 'them', 'name': 'alice-example', 'name': 'bob-example'}: duplicate",
      "{'source': 'speaker', 'attribution': 'them', 'extra': {}}: nested",
      '{"source": "speaker", "attribution": "them"}: unsupported JSON',
    ],
    source_doc: 'https://github.com/garrytan/gbrain/issues/5364',
  },
];

/**
 * Validate a PatternEntry's regex against its declared positive +
 * negative sample sets. Throws with a descriptive message if any
 * positive sample fails to match OR any negative sample matches.
 *
 * Called once per built-in at module load. User-declared patterns
 * call this at config-set time with their sample lines.
 */
export function validatePatternEntry(entry: PatternEntry): void {
  for (const sample of entry.test_positive) {
    if (!entry.regex.test(sample)) {
      throw new Error(
        `[conversation-parser] PatternEntry '${entry.id}' regex does not match its test_positive sample: ${JSON.stringify(sample)}`,
      );
    }
    // quick_reject MUST also match every test_positive (else the
    // orchestrator's fast-path would skip the pattern incorrectly).
    if (entry.quick_reject && !entry.quick_reject.test(sample)) {
      throw new Error(
        `[conversation-parser] PatternEntry '${entry.id}' quick_reject FAILS to match its test_positive sample: ${JSON.stringify(sample)}. quick_reject must be a strict superset of regex.`,
      );
    }
  }
  for (const sample of entry.test_negative) {
    if (entry.regex.test(sample)) {
      throw new Error(
        `[conversation-parser] PatternEntry '${entry.id}' regex incorrectly matches its test_negative sample: ${JSON.stringify(sample)}`,
      );
    }
  }
  // Defensive: capture-group indices must be valid wrt regex's
  // group count. JS regex doesn't expose group count directly; we
  // re-run against the first positive sample and check.
  if (entry.test_positive.length > 0) {
    const m = entry.regex.exec(entry.test_positive[0]);
    if (m === null) return; // already thrown above
    const captureGroups: Array<[
      name: string,
      group: number | undefined,
      minimum: number,
    ]> = [
      ['speaker_group', entry.captures.speaker_group, 1],
      ['text_group', entry.captures.text_group, 0],
      ['date_group', entry.captures.date_group, 1],
      ['hour_group', entry.captures.hour_group, 1],
      ['minute_group', entry.captures.minute_group, 1],
      ['ampm_group', entry.captures.ampm_group, 1],
    ];
    for (const [name, group, minimum] of captureGroups) {
      if (group === undefined) continue;
      if (!Number.isInteger(group) || group < minimum) {
        throw new Error(
          `[conversation-parser] PatternEntry '${entry.id}' ${name} must be an integer >= ${minimum}; got ${group}`,
        );
      }
      if (group > 0 && group >= m.length) {
        throw new Error(
          `[conversation-parser] PatternEntry '${entry.id}' captures group ${group} but regex only emits ${m.length - 1} groups`,
        );
      }
    }
  }
}

/**
 * Validate every built-in at module load. Throws if any pattern
 * drifts. Called at the bottom of this file.
 */
function validateAllBuiltins(): void {
  for (const entry of BUILTIN_PATTERNS) {
    validatePatternEntry(entry);
  }
  // Defensive: assert ids are unique.
  const ids = new Set<string>();
  for (const entry of BUILTIN_PATTERNS) {
    if (ids.has(entry.id)) {
      throw new Error(
        `[conversation-parser] duplicate built-in PatternEntry id: ${entry.id}`,
      );
    }
    ids.add(entry.id);
  }
}

// D7: run at module load. Any drift = gbrain refuses to start.
validateAllBuiltins();
