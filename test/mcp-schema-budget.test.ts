/**
 * C3 (cost wave): the starter-surface tool list is re-sent to the model on
 * every turn, so its size is a cost every connected agent pays. This file
 * pins:
 *   - the served starter list (Cat 40 configuration: `gbrain serve --surface
 *     starter`, no skill grants) at 25,000 characters or less, with
 *     `mcp.publish_skills` on (fresh-init default) and off, and its cl100k
 *     token count, both measured on what a model receives (name,
 *     description, inputSchema: the Cat 40 harness and the Anthropic/OpenAI
 *     tool APIs drop MCP `annotations`), plus a separate ceiling on the whole
 *     tools/list JSON including the annotations;
 *   - the initialize instructions at their recorded size, so guidance cut
 *     from the schemas cannot move there instead;
 *   - a per-tool budget (the whole tool definition) for every starter op,
 *     under the hard caps of 1,200 characters per description and 200 per
 *     parameter description;
 *   - the minimum guidance each tool must keep (DX-14): purpose, required
 *     input, consequential defaults, the next call, the recovery move.
 * The longer pre-cut guidance lives in docs/mcp/TOOL_REFERENCE.md.
 *
 * Raising a number here needs a reason in the commit message and a check
 * that the served list still fits 25,000 characters. Measured on the cost
 * wave: 24,763 characters, 5,568 cl100k tokens (was 59,969 / 13,077), whole
 * JSON. v0.60.46.0 (agent operator wave merged): 24,100 model-visible
 * characters / 5,414 tokens; 25,735 with annotations, which the wave's
 * contract derives for every op from its required mutating/idempotent tags.
 * Per-tool budgets below cover the whole definition, annotations included;
 * the rows the merge raised are the annotation bytes (+22 to +36) plus the
 * F10 template text that brought sub-60-character descriptions up to
 * purpose + next step + scope, and query's key-dependence sentence.
 * Entity recall: entity +140 (referenced_by, backlink_count scope, the
 * previews-are-not-evidence rule) and get_backlinks +250 (type, group, limit,
 * cursor) are paid by equal budget cuts: query -150 and search -90 (shorter
 * descriptions and parameter text; every pinned phrase kept), recall -50,
 * remember -40, get_page -30, list_pages -30 (slack). Served starter list
 * after: 24,324 model-visible characters, 5,471 tokens, 25,959 JSON characters.
 * #6007 raised put_page (wait_ms param, put_pages and remote mention-link
 * disclosure), get_write_request (poll cadence and final states),
 * add_timeline_entry (when no call is needed) and the instructions (write
 * guidance); the served list still fits 25,000 model-visible characters.
 * Wave 16 (#6040 item 1): query and search both name people/companies/projects
 * by topic as `query` work (+77, the measured routing fix), paid for by
 * redundant words in unowned tool text (`(v1)` on six verb labels, `Optional;`
 * on request_id, examples that repeat the description); the served list is
 * measured at 24,768 and must keep SERVED_STARTER_MIN_HEADROOM free so the
 * next description edit does not land on the ceiling again.
 * GBRA-156 (harnesses re-fetch tools/list every turn): the served list was
 * 26,546 bytes; the starter list now leaves out params MCP callers cannot use
 * (local-only, server-set), legacy and duplicate params, admin, versioned
 * skill-catalog, image and code-search params, and tuning or recovery knobs
 * with safe defaults (a refusal that needs one names it). Dispatch accepts
 * them on every surface and request_tools {tools} returns them; MEMORY VERB
 * prefixes went too. Measured 19,489 bytes (17,737 model-visible characters,
 * 4,037 tokens); every ceiling below came down with it, keeping room for the
 * parallel search/query source_ids param.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operations, type Operation } from '../src/core/operations.ts';
import { CORE_OPS, filterOpsForSurface, STARTER_OPS } from '../src/mcp/surface.ts';
import { buildToolDefs } from '../src/mcp/tool-defs.ts';
import { stdioVisibleTools } from '../src/mcp/server.ts';
import { buildMcpInstructions, GBRAIN_MCP_INSTRUCTIONS } from '../src/mcp/instructions.ts';
import { cl100kAvailable, estimateTokens } from '../src/core/chunkers/token-estimate.ts';

const SERVED_STARTER_MAX_CHARS = 20_150; // GBRA-2403: get_page reads many pages in one call, and `grep` is on the small lists (prev 19_905); GBRA-2098: +until on recall (prev 19,820); GBRA-2134: +content_origin on remember (prev 19,600); GST-5395 (ossgb-1206 A1): exposed get_page section: on starter + compact edit_page section: param (expect_matches hidden via #9669); core stays strictly <= 16,500 / 18,000 (prev 19,200 after GST-4984 B2)
/** Headroom the served starter list must keep under the ceiling (wave 16: 24,998 of 25,000 left 2 characters; 200 is what the wave reaches without touching text other threads own, raised to 300 once the entity card and query/search trims land). */
const SERVED_STARTER_MIN_HEADROOM = 200;
const SERVED_STARTER_MAX_TOKENS = 4_575; // GBRA-2403: the same (prev 4_500); GST-5395 (ossgb-1206 A1): +get_page section & compact edit_page section (prev 4,400 after GST-4984 B2)
/** The whole tools/list JSON, annotations included. */
const SERVED_STARTER_MAX_JSON_CHARS = 22_140; // GBRA-2403: the same (prev 21_900); #13137: +_meta result size on get_page, which clients read and models never see (prev 21,845); GBRA-2098: +until on recall (prev 21,760); GBRA-2134: +content_origin on remember (prev 21,700); GST-5395 (ossgb-1206 A1): +get_page section & compact edit_page section (prev 21,300 after GST-4984 B2)
/** GBRA-156: the UTF-8 bytes of the served starter tools/list result (`{"tools":[...]}`, annotations included) that harnesses re-fetch every turn. */
const SERVED_STARTER_MAX_RESULT_BYTES = 22_195; // GBRA-2403: the same (prev 21_955); #13137: +_meta result size on get_page, which clients read and models never see (prev 21,900); GBRA-2098: +until on recall (prev 21,820); GBRA-2134: +content_origin on remember (prev 21,800); GST-5395 (ossgb-1206 A1): +get_page section & compact edit_page section (prev 21,400 after GST-4984 B2)
/** 4,042 at the cost wave + 586 for the operator contract's error protocol, notice prefix and memory loop (F1); no schema guidance moved here. */
const INSTRUCTIONS_MAX_CHARS = 6_084; // GBRA-2403: +116 for the line on a summary over many pages (prev 5_968); #14184: +499 for the private-mark clause (prev 5_469); GST-6435 (GBEV-267 P0): +142 for Clause 5 simple-lookup stop rule (prev 5_327); GST-4628: +108 for the one-line find_conflicts and entity_timeline clause after the governing rule (5,327 maximal); prev 5_219 — // GBRA-219 (#7795, GBRA-108 decision A): memory_conversation_mode joins starter (the per-conversation save switch, approved in the GBRA-219 plan), its description and the instructions clause trimmed first: +111 for the switch clause at the maximal rendering; #6007: +240 for the issue-required write guidance (put_pages, wait_ms); Cat 40 Hard round 4: +107 for batching lists of names (entity names, keyword OR) and sending independent calls together; d5b: +70 for the brief naming the fields compact `entity names` rows carry (the maximal rendering, record types enrolled; +39 at the default) instead of a `referenced_by` walk batch mode cannot do; F4: +63 for instruction 7's governing rule (the record whose terms are in effect on the date asked about governs; page dates are named as page dates), 74 characters longer than the "prefer the newest governing source" sentence it replaces, 11 paid by cutting "the best-ranked excerpts" to "top excerpts" in the same clause
const DESCRIPTION_HARD_CAP = 1_200;
const PARAM_DESCRIPTION_HARD_CAP = 200;
/** GBRA-2134: the wording measured with real agents, kept whole on every surface; a shorter one saves 29 tokens. */
const PARAM_DESCRIPTION_CAPS: Readonly<Record<string, number>> = { 'remember.content_origin': 306 };

/**
 * Per-tool budget: JSON.stringify of the served tool definition. get_backlinks / traverse_graph carry the temporal status + as_of params (live relationships by default).
 * remember 1330 -> 1370: the additive `items` batch param (save up to 20 facts
 * before compaction), measured at 1,344 after its descriptions were shortened so the
 * served starter list stays under 25,000 next to #6007's put_page growth.
 * search 1670 -> 1800: keyword OR across quoted names and the pointer to entity names (Cat 40 Hard
 * round 4), paid for by trimming query, list_pages, capture, mute_notice and request_tools text.
 * entity 470 -> 550: the additive `names` param (resolve up to 50 names in one
 * call, Cat 40 Hard round 4), measured at 546 with the `name` example and part
 * of the miss sentence trimmed so the served starter list stays under 25,000.
 * add_timeline_entry 680 -> 730 (#5970, wave 15): the description names the
 * correction route (edit its bullet via edit_page with expected_revision),
 * measured at 720 after its own text was tightened; get_ingest_log,
 * list_write_requests, traverse_graph and list_link_sources lost redundant
 * words (no pinned phrase, every description still >= 60 characters) so the
 * served starter list stays at or under 25,000.
 * GBRA-156 lowered the budgets of every tool whose starter params or text it cut
 * to the measured size plus 20-30 (search and query plus about 150, the room
 * their parallel source_ids param needs).
 * search 1800 -> 1830 (wave 16, #6040 item 1): the redirect reads
 * `Concepts/landscape or people/companies/projects by topic: \`query\``, measured
 * at 1,826. Without it Haiku 4.5 routes "all the people that work on X" to
 * search (28/80 at temperature 1; 1/80 with the clause); the batching sentence
 * `Name lists: entity names.` stays, so the growth is paid by other tools.
 * get_page 600 -> 700 (GBRA-217, lane D merge): the starter `as_of` param (the edition in force on a date, and the rule
 * that a reply without valid_time is the current page) on top of GST-927's one-window-selector rule, measured at 700.
 * memory_conversation_mode 420 -> 470 (GBRA-286 train): the agent-contract annotations it now declares (readOnlyHint
 * false, idempotentHint), measured at 470.
 * household_due 800 (agent platform plan H1, approved 2026-11-25): what is overdue or at risk at home, on starter so every
 * harness reaches it without request_tools; about, handled_by, limit and source_id stay on the full surface; measured at 781.
 * get_action 440 (GST-4183 decision F, Garry's "do it" 2026-11-29T20:20Z): read one ledger action back by action_id or the
 *   caller's request_id after a lost response; both params on starter, description trimmed first; measured at 420.
 * policy_check 1000 (GST-4183 PR 3b, decision F): ask the agent policy before an outside action, on starter so every harness
 *   reaches it without request_tools; all five params on starter, description trimmed first; measured at 985.
 * log_action 1880 (GST-4183 PR 3b, decision F): record the outside action after it, on starter beside policy_check; purpose,
 *   harness, at, approval_by, approval_rule, policy_revision, cost_usd, supersedes and owner_only stay on the full surface,
 *   description and param text trimmed first; measured at 1,868.
 * at_risk 610 (three-features PR 1, GST-4183, approved 2026-11-29): what needs the user this week at home and on their
 * teams, on starter beside household_due; team, kinds, include, limit and source_id stay on the full surface; measured at 602.
 * correct 640 (agent platform plan C2): the user's correction saves a standing rule and fixes the fact in one call; rule, fact_id,
 * corrected_fact, entity and receipt_id on starter, the other params on the full surface; measured at 620.
 * correct 640 -> 750 (GST-4058): the description says when to call it (a correction or a standing rule only), that a
 * rule can wait for owner approval, and to call remember for anything else; measured at 743.
 * library_list 280 & library_cite 430 (GBLIB-289767, approved autoplan-jkfcro-20261221013659 D2): read-only reference library
 * discovery and exact cit:v1 verification join starter (37, 35 stdio) while core stays at 25 pure memory tools (<= 16,500 /
 * 18,000); measured at 255 and 408; all existing served core/starter char, token, byte, and instruction ceilings hold unchanged.
 * remember 1080 -> 1495 (GBRA-2134): content_origin joins the small lists. Without it an agent on a default install cannot say
 * that a pasted page is tool_output, so its claim was saved like the agent's own note. +96 cl100k tokens on each list; measured at 1,494.
 * recall 840 -> 925 (GBRA-2098): until joins the small lists, so a question about a period can put that period's pages first; measured at 922.
 * get_page 810 -> 865 (#13137): `_meta` declares the size of the result, so Claude Code shows a long page instead of a file path; measured at 845.
 * get_page 865 -> 1096 (GBRA-2403): `slug` takes a list or a beginning such as chats/*, and `grep` joins the small lists. A summary over 120 chats
 * cost 125 calls, and an agent had to call request_tools to learn that `grep` exists; measured at 1,096.
 */
const TOOL_BUDGETS: Record<string, number> = {
  add_timeline_entry: 730, cancel_job: 270, cancel_write_request: 350, capture: 710, context_pack: 500,
  correct: 750, delta: 580, edit_page: 1500, entity: 550, entity_timeline: 610, find_anomalies: 400, find_conflicts: 490, forget: 530, get_agent_job: 270,
  get_backlinks: 710, get_ingest_log: 280, get_page: 1096, get_recent_salience: 450, get_write_request: 360,
  library_cite: 430, library_list: 280, list_link_sources: 220, list_pages: 850, list_write_requests: 370, put_page: 1090,
  memory_conversation_mode: 470, mute_notice: 420, query: 1700, recall: 925, remember: 1495, request_tools: 530, resolve_slugs: 410, search: 1420,
  submit_agent: 420, synthesize: 510, traverse_graph: 600, whoami: 230,
};

/** DX-14: phrases each tool's description must keep. */
const MINIMUM_GUIDANCE: Record<string, string[]> = {
  search: ['no LLM expansion', 'top 20', 'NOT proof of coverage', '`query`', 'list_pages', 'return_unit', 'fields: "full"'],
  query: ['expansion', 'Still top-K', 'return_unit', 'list_pages', '`search` is cheaper', 'LLM call', 'fields: "full"'],
  // Wave 12: the request_id UUID rule is back (gbrain-evals#92: without it Opus sent a non-UUID first request_id more often).
  put_page: ['REPLACES the whole page', 'get_page include_content:true', 'expected_revision', 'Keep a request_id UUID; retry with identical arguments', 'edit_page'],
  edit_page: ['prefer this over put_page', 'expected_revision', 'exactly once', 'all or none', 'revision_conflict'],
  get_page: ['include_content:true', 'put_page', 'edit_page'],
  list_pages: ['sort=updated_desc', 'Default 50', 'truncated', 'updated_after_slug'],
  capture: ['inbox/', 'idempotent', 'put_page', 'remember'],
  remember: ['provenance', '`entity`', '`status`', 'write_pending', 'get_write_request'],
  recall: ['entity', '`query`', 'world facts only', 'synthesize'],
  entity: ['zero LLM', 'found:false', 'create_safety', 'recall'],
  forget: ['fact_id', 'Idempotent'],
  synthesize: ['[EXPENSIVE', 'recall', 'entity'],
  context_pack: ['session start', 'compaction'],
  delta: ['session_id', 'since'],
  get_write_request: ['request_id', 'write_pending'],
  list_write_requests: ['newest first'],
  cancel_write_request: ['receipt'],
  request_tools: ['{tools', '{surface}'],
  list_skills: ['NOT executable code', 'get_skill', 'usable_tools', 'unavailable_tools'],
  get_skill: ['same-named MCP tool', 'nothing to execute', 'unavailable_tools'],
  get_recent_salience: ['Use this when the user asks', 'Do NOT run a semantic search'],
  find_anomalies: ['grouped by cohort', 'Cohort kinds: tag, type'],
  submit_agent: ['agent scope', 'get_agent_job'],
  get_agent_job: ['submit_agent', 'queue_position'],
  whoami: ['source_id', 'federated_read'],
  traverse_graph: ['depth'],
};

const json = (ops: Operation[]) => JSON.stringify(buildToolDefs(ops)).length - 2 - Math.max(0, ops.length - 1);
/** What a model receives per tool: the harness bridges forward name, description and inputSchema only. */
const modelVisible = (ops: Operation[]) => buildToolDefs(ops).map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
const size = (ops: Operation[]) => JSON.stringify(modelVisible(ops)).length - 2 - Math.max(0, ops.length - 1);

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);
afterAll(async () => { await engine?.disconnect(); });

async function served(publishSkills: boolean): Promise<Operation[]> {
  await engine.setConfig('mcp.publish_skills', String(publishSkills));
  return stdioVisibleTools(engine, filterOpsForSurface(operations, 'starter'));
}

const SERVED_CORE_MAX_MODEL_CHARS = 17_130; // GBRA-2403: get_page reads many pages in one call, and `grep` is on the small lists (prev 16_885); GBRA-2098: +until on recall (prev 16,800); GBRA-2134: +content_origin on remember (prev 16,500)
const SERVED_CORE_MAX_JSON_CHARS = 18_755; // GBRA-2403: the same (prev 18_510); #13137: +_meta result size on get_page, which clients read and models never see (prev 18,455); GBRA-2098: +until on recall (prev 18,370); GBRA-2134: +content_origin on remember (prev 18,000)
const SERVED_CORE_MAX_TOKENS = 5_000;

describe('served core tool list (<5K token profile for non-reloading hosts)', () => {
  test('pure memory ops only, strict subset of starter, and strictly under 5K cl100k tokens', async () => {
    await engine.setConfig('mcp.publish_skills', 'true');
    const ops = await stdioVisibleTools(engine, filterOpsForSurface(operations, 'core'));
    expect(ops.length).toBe(CORE_OPS.size);
    expect(ops.length).toBeGreaterThanOrEqual(18);
    expect(ops.length).toBeLessThanOrEqual(26);
    for (const op of ops) {
      expect(STARTER_OPS.has(op.name)).toBe(true);
      expect(op.publishGateKey).toBeUndefined();
    }
    expect(ops.map(o => o.name)).not.toContain('request_tools');
    expect(size(ops)).toBeLessThanOrEqual(SERVED_CORE_MAX_MODEL_CHARS);
    expect(json(ops)).toBeLessThanOrEqual(SERVED_CORE_MAX_JSON_CHARS);
    if (cl100kAvailable()) {
      expect(estimateTokens(JSON.stringify(modelVisible(ops)))).toBeLessThan(SERVED_CORE_MAX_TOKENS);
      expect(estimateTokens(JSON.stringify(buildToolDefs(ops)))).toBeLessThan(SERVED_CORE_MAX_TOKENS);
    }
  });
});

describe('served starter tool list (Cat 40 configuration)', () => {
  test('publish_skills on (the fresh-init default): 35 stdio-callable pure-memory/core/discovery tools within the character ceiling', async () => {
    const ops = await served(true);
    for (const moved of ['household_due', 'at_risk', 'policy_check', 'log_action', 'get_action', 'list_skills', 'get_skill', 'submit_agent', 'get_agent_job']) {
      expect(ops.map(o => o.name)).not.toContain(moved);
    }
    expect(ops.length).toBe(35); // STARTER_OPS (37) minus the 2 OAuth-only scope='agent' ops hidden on stdio
    expect(size(ops)).toBeLessThanOrEqual(SERVED_STARTER_MAX_CHARS);
    expect(json(ops)).toBeLessThanOrEqual(SERVED_STARTER_MAX_JSON_CHARS);
  });

  test('publish_skills off: identical 35 stdio-callable tools within the character ceiling', async () => {
    const ops = await served(false);
    expect(ops.map(o => o.name)).not.toContain('get_skill');
    expect(ops.map(o => o.name)).not.toContain('submit_agent');
    expect(ops.map(o => o.name)).not.toContain('get_agent_job');
    expect(ops.length).toBe(35);
    expect(size(ops)).toBeLessThanOrEqual(SERVED_STARTER_MAX_CHARS);
  });

  test('the served list keeps headroom under the ceiling, publish_skills on and off (wave 16)', async () => {
    for (const publishSkills of [true, false]) {
      const ops = await served(publishSkills);
      expect(SERVED_STARTER_MAX_CHARS - size(ops), `publish_skills=${publishSkills}`).toBeGreaterThanOrEqual(SERVED_STARTER_MIN_HEADROOM);
    }
  });

  test('the tools/list result stays within its byte budget, publish_skills on and off (GBRA-156)', async () => {
    for (const publishSkills of [true, false]) {
      const bytes = Buffer.byteLength(JSON.stringify({ tools: buildToolDefs(await served(publishSkills)) }));
      expect(bytes, `publish_skills=${publishSkills}`).toBeLessThanOrEqual(SERVED_STARTER_MAX_RESULT_BYTES);
    }
  });

  test('cl100k token ceiling', async () => {
    if (!cl100kAvailable()) return;
    expect(estimateTokens(JSON.stringify(modelVisible(await served(true))))).toBeLessThanOrEqual(SERVED_STARTER_MAX_TOKENS);
  });

  test('initialize instructions stay at or below their recorded size', () => {
    expect(GBRAIN_MCP_INSTRUCTIONS.length).toBeLessThanOrEqual(INSTRUCTIONS_MAX_CHARS);
  });

  // Per-arm renderings: all off (names-row off, no records, `newest`), names-row on / records off, F4 only
  // (`in_effect`, names-row off, no records), and the maximal one (records enrolled, names-row on, `in_effect`) at 5,219.
  test('every per-arm rendering stays at or below the recorded size; the maximal one is the recorded size', () => {
    let max = 0;
    for (const governingRule of ['newest', 'in_effect'] as const) {
      for (const namesRow of [false, true]) {
        for (const records of [false, true]) {
          const size = buildMcpInstructions({ references: { namesRow, records }, governingRule }).length;
          max = Math.max(max, size);
          expect({ governingRule, namesRow, records, fits: size <= INSTRUCTIONS_MAX_CHARS }).toEqual({ governingRule, namesRow, records, fits: true });
        }
      }
    }
    expect(buildMcpInstructions({ references: { namesRow: true, records: true }, governingRule: 'in_effect' }).length).toBe(max);
  });
});

describe('per-tool schema budgets', () => {
  const starter = operations.filter(o => STARTER_OPS.has(o.name));

  test('every starter op has a budget', () => {
    expect(starter.map(o => o.name).sort()).toEqual(Object.keys(TOOL_BUDGETS).sort());
  });

  for (const op of filterOpsForSurface(operations, 'starter')) {
    test(`${op.name} fits its budget and the hard caps`, () => {
      const [def] = buildToolDefs([op]);
      expect(JSON.stringify(def).length).toBeLessThanOrEqual(TOOL_BUDGETS[op.name]);
      expect(op.description.length).toBeLessThanOrEqual(DESCRIPTION_HARD_CAP);
      const walk = (p: { description?: string; items?: unknown; properties?: Record<string, unknown> }, path: string): void => {
        expect((p.description ?? '').length, path).toBeLessThanOrEqual(PARAM_DESCRIPTION_CAPS[path] ?? PARAM_DESCRIPTION_HARD_CAP);
        if (p.items) walk(p.items as never, `${path}[]`);
        for (const [k, v] of Object.entries(p.properties ?? {})) walk(v as never, `${path}.${k}`);
      };
      for (const [k, p] of Object.entries(op.params)) walk(p as never, `${op.name}.${k}`);
    });
  }
});

describe('minimum guidance (DX-14)', () => {
  for (const [name, phrases] of Object.entries(MINIMUM_GUIDANCE)) {
    test(name, () => {
      const op = operations.find(o => o.name === name)!;
      for (const phrase of phrases) expect(op.description, `${name}: ${phrase}`).toContain(phrase);
    });
  }

  test('remember items description names entity and the optional item fields on starter and full (#6363)', () => {
    for (const surface of ['starter', 'full'] as const) {
      const op = filterOpsForSurface(operations, surface).find(o => o.name === 'remember')!;
      const [def] = buildToolDefs([op]);
      const items = (def.inputSchema.properties as Record<string, { description?: string }>).items;
      for (const field of ['fact', 'entity', 'provenance', 'kind', 'ttl', 'visibility', 'content_origin']) {
        expect(items.description, `${surface}: ${field}`).toContain(field);
      }
    }
  });

  test('starter search and query keep the params agents need to scope and page a call (GBRA-156)', () => {
    const listed = (name: string) => Object.keys(buildToolDefs(filterOpsForSurface(operations, 'starter').filter(o => o.name === name))[0].inputSchema.properties);
    expect(listed('search')).toEqual(expect.arrayContaining(['query', 'limit', 'offset', 'match', 'cursor', 'source_id', 'types', 'return_unit']));
    expect(listed('query')).toEqual(expect.arrayContaining(['query', 'limit', 'offset', 'source_id', 'types', 'since', 'until', 'return_unit', 'expand']));
    // where and min_trust were full-surface-only before GBRA-156 too: callable on starter, schema via request_tools {tools}.
    for (const name of ['search', 'query']) {
      expect(listed(name)).not.toContain('where');
      expect(listed(name)).not.toContain('min_trust');
      expect(Object.keys(operations.find(o => o.name === name)!.params)).toEqual(expect.arrayContaining(['where', 'min_trust']));
    }
  });

  test('every required input of a starter tool is declared in its schema', () => {
    for (const def of buildToolDefs(operations.filter(o => STARTER_OPS.has(o.name)))) {
      for (const key of def.inputSchema.required) expect(def.inputSchema.properties, `${def.name}.${key}`).toHaveProperty(key);
    }
  });
});
