
import { createSource, parityArms } from './harness.ts';
import type { ParityBackend } from './harness.ts';
import type { OauthClientInsert } from '../../src/core/engine-sql/oauth-clients.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { byteOrder } from '../helpers/byte-order.ts';
import { isValidSourceId } from '../../src/core/source-id.ts';
import { insertUnifiedToken } from '../../src/core/token-mint.ts';
import type { DoctorContext } from '../../src/commands/doctor/context.ts';
import type { Check } from '../../src/commands/doctor.ts';

const { parityTest } = parityArms(testBackends());

/** Source ids (legal) that sort `ab, a-x, a-z` by en_US and `a-x, a-z, ab` by byte. */
const SOURCES = ['ab', 'a-z', 'a-x'];
const BYTE_SOURCES = byteOrder(SOURCES);
for (const id of SOURCES) if (!isValidSourceId(id)) throw new Error(`fixture source id ${id} is not a legal source id`);
/** Lower-case reader ids the readable_by normalizer accepts; en_US puts `ab` before `a-z`, bytes put it last. */
const READER_IDS = ['ab', 'a_b', 'a-z', 'a.b'];

const ctx = (engine: BrainEngine, extra: Record<string, unknown> = {}) => ({ engine, progress: { heartbeat() {} }, ...extra }) as unknown as DoctorContext;
type Result = Check & { details?: any };
const first = async (engine: BrainEngine, entry: { run: (c: DoctorContext) => Promise<unknown> }): Promise<Result> => ((await entry.run(ctx(engine))) as Result[])[0]!;

/** One source row; `config` carries its flags (a guest source). Every arm writes it through the harness fixture. */
const insertSource = (engine: BrainEngine, backend: ParityBackend, id: string, config: Record<string, unknown> = {}): Promise<void> =>
  createSource(engine, backend, id, config);

/** One OAuth client row (client id and name are the keys under test), through the typed `insertOauthClient`. */
async function insertClient(engine: BrainEngine, id: string, name: string, extra: Partial<OauthClientInsert> = {}): Promise<void> {
  await engine.insertOauthClient({ client_id: id, client_name: name, scope: 'read', source_id: 'default', federated_read: ['default'], ...extra });
}

/** The attest and may_act_for columns a legacy token takes after its insert, written by the typed credential binding. */
type TokenBinding = { attest_actor?: string; attest_read?: 'scope' | 'person'; may_act_for?: string[] };

/** One legacy token row, named `name`; `set` binds the attest and may_act_for columns afterwards. */
async function insertToken(engine: BrainEngine, name: string, set: TokenBinding = {}): Promise<void> {
  const [token] = await insertUnifiedToken(engine, { name, tokenHash: `hash-${name}`, grant: { sources: { kind: 'default' }, takesHolders: ['world'], allowedOperations: null } });
  if (Object.keys(set).length === 0) return;
  await engine.transaction(tx => tx.writeCredentialBinding({ kind: 'token', id: token!.id },
    { member: null, mayActFor: set.may_act_for ?? null, attestActor: set.attest_actor ?? null, attestOps: null, attestSources: null, attestRead: set.attest_read ?? null }));
}

async function insertPage(engine: BrainEngine, sourceId: string, slug: string, extra: { type?: string; frontmatter?: Record<string, unknown> } = {}): Promise<void> {
  await engine.putPage(slug, { type: (extra.type ?? 'note') as 'note', title: slug, compiled_truth: 'body', timeline: '', frontmatter: extra.frontmatter ?? {} }, { sourceId });
}
