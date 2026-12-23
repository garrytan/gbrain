/**
 * The one text about GBrain's one privacy mark.
 *
 * GBrain never decides what is private: the user or their agent sets and removes `visibility: private`, and this text
 * tells them how to judge. Every place that says it takes it from here: the instruction block a harness install writes
 * (setup/brain-first.ts), the MCP instructions (mcp/instructions.ts), the tools that save, the notice on a private read (private-mark-notice.ts), and, through
 * scripts/build-private-mark.ts, AGENTS.md, INSTALL_FOR_AGENTS.md, the bootstrap template and
 * skills/conventions/page-privacy.md. What it means and why: docs/guides/privacy.md.
 */
const WHAT = 'GBrain has one privacy mark: private. Only the owner can get a private page through GBrain. Anyone the owner has added to this brain can read the rest. GBrain never decides what is private. You do, from what the user has told you.';
/** When to mark: the sentence the tools that save carry too. */
export const PRIVATE_WHEN = 'Mark a page private only when the user would not want anyone else to read it, such as net worth, passwords, or the details of a serious medical, legal or family matter. Leave everything else open.';
/** What to do with something new written from something private: the notice on a read says it too. */
export const PRIVATE_REPEATS = 'If you write something new that repeats private details, mark that private too. If it leaves them out, leave it open.';

/** The prompt as Markdown: a paragraph and its rules. */
export const PRIVATE_MARK_PROMPT = [
  WHAT,
  '',
  `- ${PRIVATE_WHEN} Work, plans, people and opinions are ordinary notes, and so is everyday life: a cold, a sprained ankle, a school evening.`,
  '- To mark: `visibility: private` in the page\'s frontmatter, or `visibility: "private"` on `remember`. `visibility: world` removes the mark; do that only when the user asks.',
  '- When one detail in an ordinary note is private, save that detail on its own private page and keep the note open.',
  `- GBrain tells you when something you read is private. ${PRIVATE_REPEATS}`,
  '- On a brain shared with others, mark a page private only for the brain\'s owner. If someone else wants to keep something to themselves, tell them this brain can\'t do that yet, and don\'t save it here.',
  '- When someone other than the user asks, judge what to share from who they are to the owner.',
].join('\n');

/** What a tool that saves pages says about the mark. */
export const PRIVATE_MARK_TOOL_LINE = `${PRIVATE_WHEN} (\`visibility: private\` in the frontmatter.)`;

/** The prompt on one line, for a numbered clause (mcp/instructions.ts). */
export const PRIVATE_MARK_CLAUSE = PRIVATE_MARK_PROMPT.replace(/\n+(?:- )?/g, ' ');
