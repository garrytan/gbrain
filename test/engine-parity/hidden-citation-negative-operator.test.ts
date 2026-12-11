/**
 * A `-word` exclusion in a search must read a saved fact as the caller may read it. The entity arm
 * (search/entity-facts.ts newestFacts) and the word-match arm (search/saved-facts-match.ts matchingSavedFacts) ran the
 * exclusion on the raw fact text before its hidden citation bullets `- **DATE** | <slug> — text` (a bullet citing a page
 * the caller cannot read) were cut, so `-<word>` dropped a mixed fact exactly when its hidden bullet held the word: a
 * yes/no oracle on the hidden text for a remote member and a local `--as <member>` preview. A correction cue held only
 * by a hidden bullet also still ranked a newer fact as correcting an older one. The trusted local caller keeps both.
 */
import { afterEach, expect } from 'bun:test';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine, NewFact } from '../../src/core/engine.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { parityArms } from './harness.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { SF, savedFactSeed } from '../helpers/saved-fact-citations.ts';
import { openAsPreview } from '../../src/cli/as-preview.ts';

const { parityTest } = parityArms(testBackends());

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => resetGateway());

/** A word no fact holds. */
const NO_WORD = 'quoxantelword';
/** An older saved fact, and a newer one whose correction cue only its hidden bullet carries. */
const OLDER = 'Lanternfield orchard yield was 40 crates.';
const NEWER = `Lanternfield orchard yield was 55 crates.\n- **2027-07-02** | ${SF.PRIVATE} — sf H006 correction to the yield`;

async function setup(engine: BrainEngine): Promise<Caller> {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  await addMember(engine, SF.READER);
  await savedFactSeed(engine);
  await addMember(engine, SF.MEMBER);
  for (const [text, at] of [[OLDER, '2027-07-07'], [NEWER, '2027-07-08']] as const) {
    await engine.insertFact({ fact: text, entity_slug: null, visibility: 'world', source: 'fixture', embedding: null, valid_from: new Date(`${at}T00:00:00Z`) } as NewFact, { source_id: 'default' });
  }
  const minted = await mintLegacyToken(engine, { name: `sfn-${SF.MEMBER}`, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: SF.MEMBER });
  return { token: '', clientId: `sfn-${SF.MEMBER}`, principal: { kind: 'legacy_token', id: minted.id }, member: { id: SF.MEMBER, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

type Out = { content: Array<{ text: string }>; _meta?: Record<string, unknown> };
const everything = (out: Out) => `${out.content.map(c => c.text).join('\n')}\n${JSON.stringify(out._meta ?? {})}`;

async function call(engine: BrainEngine, tool: string, params: Record<string, unknown>, auth?: Caller): Promise<string> {
  return everything(await dispatchToolCall(engine, tool, params, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' }) as Out);
}

/** The operator's local `--as <member>` preview of one read op, composed as src/cli/main.ts composes it. */
async function asCall(engine: BrainEngine, tool: string, params: Record<string, unknown>): Promise<string> {
  const preview = await openAsPreview(engine, SF.MEMBER, tool, true);
  return everything(await preview.run(() => dispatchToolCall(engine, tool, { ...params }, preview.context({ remote: false, sourceId: 'default' }) as never)) as Out);
}


const shows = (text: string, line: string) => text.includes(line);

for (const [label, base, hidden, line] of [
  ['entity saved facts', 'Gerda Example', SF.SECRET, 'tracks the marigoldvane budget'],
  ['word-matched saved facts', SF.ORACLE_PUBLIC_QUERY, SF.ORACLE, 'Plain note about the orchard harvest'],
] as const) {
  parityTest(`search ${label}: excluding a word only a hidden citation bullet holds drops nothing for a remote member or a --as preview`, {
    methods: ['putPage', 'insertFact'],
  }, async engine => {
    const bob = await setup(engine);
    const q = (word: string) => ({ query: `${base} -${word}`, limit: 10 });
    const seen = {
      remote: [shows(await call(engine, 'search', q(hidden), bob), line), shows(await call(engine, 'search', q(NO_WORD), bob), line)],
      as: [shows(await asCall(engine, 'search', q(hidden)), line), shows(await asCall(engine, 'search', q(NO_WORD)), line)],
      local: [shows(await call(engine, 'search', q(hidden)), line), shows(await call(engine, 'search', q(NO_WORD)), line)],
    };
    // The hidden word answers as a word no fact holds: the public line shows either way.
    expect({ remote: seen.remote, as: seen.as }).toEqual({ remote: [true, true], as: [true, true] });
    // The trusted local caller reads the whole fact, so its exclusion drops it.
    expect(seen.local).toEqual([false, true]);
  });
}

parityTest('search saved facts: a correction cue only a hidden citation bullet holds corrects nothing for a remote member or a --as preview', {
  methods: ['putPage', 'insertFact'],
}, async engine => {
  const bob = await setup(engine);
  const params = { query: 'Lanternfield orchard yield crates', limit: 10 };
  const corrected = (text: string) => text.includes('corrected_by');
  const seen = { remote: corrected(await call(engine, 'search', params, bob)), as: corrected(await asCall(engine, 'search', params)), local: corrected(await call(engine, 'search', params)) };
  expect(seen).toEqual({ remote: false, as: false, local: true });
});
