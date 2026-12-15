import type { BrainEngine } from '../engine.ts';
import { classicBusy, isSupportedGnosisEngine } from './authority.ts';
import { atomDrainOwnerRefusal } from '../persistence/atom-maintenance.ts';
import { digest, sha256 } from '../persistence/digest.ts';
import { sanitizeRemoteBody } from '../remote-body.ts';
import { latest, withPrivateOrigin, type Origin } from './decision.ts';
import { Hold, recipePin, routePin, type Recipe } from './editor.ts';
import { maxBytes, pins, profile, validateIdea, type Idea, type Stage } from './records.ts';

export interface Candidate { id: number; source_id: string; slug: string }
export interface Lease { candidate: Candidate; id: string; token: string }
type Discard = Lease & { discard: { input_ref: string; input_hash: string; stage: Stage; target: string } | undefined };
export interface Slot extends Lease {
  pin: string; revision: string;
  epoch: string; head: number; bodyHash: string; recipe: Recipe;
  rerate?: Idea;
}
export interface Unit { tx: BrainEngine; origin: Origin; text: string; pin: string; revision: string; intent: string }

export async function nextCandidate(engine: BrainEngine, limit: number, source?: string) {
  return engine.transaction(async tx => {
    const [scoped] = source === undefined ? [] : await tx.executeRaw<{ incarnation: string }>(
      `SELECT s.incarnation FROM sources s JOIN gnosis_profiles f ON f.incarnation=s.incarnation
       WHERE s.id=$1 AND NOT s.archived AND f.enabled`, [source]);
    if (source !== undefined && !scoped) return null;
    const cursorKey = scoped ? `${profile}:${scoped.incarnation}` : profile;
    await tx.executeRaw(`INSERT INTO gnosis_scans(profile,incarnation) VALUES($1,$2) ON CONFLICT DO NOTHING`,
      [cursorKey, scoped?.incarnation ?? null]);
    const [scan] = await tx.executeRaw<{ cursor_id: number; high_water: number }>(
      `SELECT cursor_id,high_water FROM gnosis_scans WHERE profile=$1 FOR UPDATE`, [cursorKey]);
    const cursor = Number(scan.cursor_id);
    const high = Number(scan.high_water) || Number((await tx.executeRaw('SELECT COALESCE(MAX(id),0) AS hi FROM pages'))[0].hi);
    const rows = await tx.executeRaw<Candidate & { eligible: boolean }>(
      `SELECT p.id,p.slug,p.source_id,
         (g.enabled AND f.enabled AND NOT s.archived AND p.deleted_at IS NULL AND h.incarnation=s.incarnation
          AND COALESCE(p.frontmatter->>'dream_generated','') <> 'true' AND p.type IN ('meeting','article','note','book')) AS eligible
       FROM (SELECT id,slug,source_id,deleted_at,type,frontmatter FROM pages WHERE id>$1 AND id<=$2
         AND ($4::text IS NULL OR source_id=$4) ORDER BY id LIMIT $3) p
       JOIN sources s ON s.id=p.source_id LEFT JOIN gnosis_generation_heads h ON h.page_id=p.id
       LEFT JOIN gnosis_profiles f ON f.incarnation=s.incarnation
       LEFT JOIN gnosis_grants g ON g.page_id=p.id ORDER BY p.id`, [cursor, high, Math.min(Math.max(1, limit), 50), source ?? null]);
    const eligible = rows.filter(row => row.eligible);
    const pick = eligible[0];
    const last = Number((eligible.length > 1 ? pick : rows.at(-1))?.id ?? high);
    const wrap = last >= high || (eligible.length <= 1 && rows.length < limit);
    await tx.executeRaw(`UPDATE gnosis_scans SET cursor_id=$2, high_water=$3 WHERE profile=$1`,
      [cursorKey, wrap ? 0 : last, wrap ? 0 : high]);
    return pick ? { id: Number(pick.id), source_id: pick.source_id, slug: pick.slug } : null;
  });
}

export async function enabled(engine: BrainEngine) {
  return isSupportedGnosisEngine(engine.kind) &&
    await engine.getConfig('cycle.gnosis.enabled') === 'true' &&
    await engine.getConfig('autopilot.auto_drain.enabled') !== 'false' &&
    await engine.getConfig('cycle.extract_atoms.enabled') !== 'false' &&
    Number((await engine.getConfig('cycle.extract_atoms.budget_usd')) ?? '0.3') > 0 &&
    Number((await engine.getConfig('autopilot.auto_drain.max_usd_per_day')) ?? '2') > 0;
}

export async function dailyBudget(tx: BrainEngine) {
  const limit = Number(await tx.getConfig('cycle.gnosis.daily_attempts') ?? '100');
  const [daily] = await tx.executeRaw<{ used: number; reset_at: Date }>(`SELECT count(*)::int AS used,
    (date_trunc('day', now() AT TIME ZONE 'UTC')+interval '1 day') AT TIME ZONE 'UTC' AS reset_at FROM gnosis_attempts
    WHERE state<>'skipped' AND updated_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`);
  return { limit: Number.isSafeInteger(limit) && limit > 0 ? limit : 0, used: daily.used,
    reset_at: new Date(daily.reset_at).toISOString(), exhausted: !Number.isSafeInteger(limit) || daily.used >= limit };
}

export async function sourceBudget(tx: BrainEngine, incarnation: string) {
  const [row] = await tx.executeRaw<{ ceiling: number; spent: number; reserved: number }>(`SELECT f.budget AS ceiling,
    COALESCE(sum(g.spent),0)::int AS spent,COALESCE(sum(g.reserved),0)::int AS reserved FROM gnosis_profiles f
    LEFT JOIN gnosis_generation_heads h ON h.incarnation=f.incarnation LEFT JOIN gnosis_grants g ON g.page_id=h.page_id
    WHERE f.incarnation=$1 GROUP BY f.budget`, [incarnation]);
  if (!row) throw new Hold('grant_missing');
  return { ...row, remaining: Math.max(0, row.ceiling - row.spent - row.reserved) };
}

export async function phaseBudget(tx: BrainEngine, workId?: string) {
  const limit = Number(await tx.getConfig('cycle.gnosis.phase_attempts') ?? '33');
  const [row] = await tx.executeRaw<{ used: number }>(
    `SELECT count(*)::int AS used FROM gnosis_attempts WHERE work_id=$1 AND state<>'skipped'`, [workId ?? null]);
  const ceiling = Number.isSafeInteger(limit) && limit >= 0 ? Math.min(33, limit) : 0;
  return { ceiling, used: row.used, remaining: Math.max(0, ceiling - row.used) };
}

export async function underGrant<T>(engine: BrainEngine, candidate: Candidate, recipe: Recipe,
  run: (unit: Unit) => Promise<T>, slot?: Slot): Promise<T> {
  const { source_id: source, slug } = candidate;
  if (await atomDrainOwnerRefusal(engine, source)) throw new Hold('ineligible');
  let pin = '', intent = '';
  return withPrivateOrigin(engine, source, slug, async (tx, snapshot, origin) => {
    const text = snapshot.page.compiled_truth;
    if ((origin.head.reviewer && !origin.head.annotation_current) || text.length < 500 || Buffer.byteLength(text) > maxBytes || sanitizeRemoteBody(text) !== text ||
        origin.head.attestation?.revision !== sha256(text)) throw new Hold('incomplete_input');
    if (slot && (snapshot.revision !== slot.revision || slot.bodyHash !== sha256(text))) throw new Hold('stale_input');
    return run({ tx, text, origin, pin, intent, revision: snapshot.revision });
  }, async (tx, origin) => {
    if (Number(origin.head.page_id) !== candidate.id || !await enabled(tx)) throw new Hold('disabled');
    const [grant] = await tx.executeRaw<{ grant_id: string; intent_epoch: string }>(
      `SELECT g.grant_id,g.intent_epoch FROM gnosis_grants g JOIN pages p ON p.id=g.page_id JOIN sources s ON s.id=p.source_id
        WHERE g.page_id=$1 AND g.enabled AND g.purpose='private_ideas' AND g.classification='private'
          AND g.profile=$2 AND g.recipe_hash=$3 AND g.schema_hash=$4 AND g.vectors_hash=$5 AND g.route_hash=$6
          AND g.expires_at>clock_timestamp() AND octet_length(p.compiled_truth)<=$7
          AND p.type IN ('meeting','article','note','book') AND COALESCE(p.frontmatter->>'dream_generated','') <> 'true'
          AND g.profile_version=$8 AND NOT (${classicBusy})
        FOR UPDATE OF g`, [candidate.id, profile, recipePin(recipe), pins.schema, pins.vectors, routePin, maxBytes, origin.head.profile_version]);
    if (!grant) throw new Hold('grant_missing');
    intent = String(grant.intent_epoch);
    pin = digest([grant.grant_id, origin.reviewer, origin.incarnation, origin.worktree,
      origin.binding?.owner_epoch, origin.binding?.topology_generation, origin.head.policy_version]);
    if (slot && (slot.pin !== pin || slot.head !== origin.head.generation || slot.epoch !== String(origin.head.epoch))) {
      throw new Hold('stale_grant');
    }
  });
}

export async function requireRoom(tx: BrainEngine, origin: Origin) {
  await tx.executeRaw('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [`gnosis:capacity:${origin.incarnation}`]);
  const [queue] = await tx.executeRaw<{ total: number }>(`SELECT count(*)::int AS total FROM gnosis_work w
    JOIN gnosis_generation_heads h ON h.page_id=w.page_id JOIN pages p ON p.id=h.page_id
    WHERE h.incarnation=$1 AND w.state IN ('pending','leased','sent','proposed')
      AND w.epoch=p.body_change_epoch AND w.revision=p.knowledge_revision AND p.deleted_at IS NULL`, [origin.incarnation]);
  if (queue.total >= origin.head.capacity) throw new Hold('capacity');
}

export async function claim(engine: BrainEngine, candidate: Candidate, recipe: Recipe, now: number): Promise<string | Slot | Discard> {
  return underGrant(engine, candidate, recipe, async ({ tx, text, origin, pin, intent, revision }) => {
    const bodyHash = sha256(text);
    const epoch = String(origin.head.epoch);
    const head = origin.head.generation;
    const key = digest([origin.incarnation, candidate.id, profile, epoch, bodyHash, recipePin(recipe), intent]);
    const token = crypto.randomUUID();
    const [upgrade] = await tx.executeRaw<{ id: string; target: string; base_digest: string; busy: boolean }>(
      `SELECT w.id,w.target,w.base_digest,w.lease_until>$5::timestamptz AS busy FROM gnosis_work w
       JOIN gnosis_idea_policies i ON (i.page_id,i.idea_id)=(w.page_id,w.target) AND i.permitted
       WHERE w.page_id=$1 AND w.epoch=$2 AND w.revision=$3 AND w.grant_pin=$4
         AND w.state IN ('pending','sent','leased') ORDER BY w.created_at,w.id LIMIT 1 FOR UPDATE OF w`,
      [candidate.id, epoch, revision, pin, new Date(now).toISOString()]);
    if (upgrade) {
      if (upgrade.busy) return 'busy';
      const target = (await latest(tx, origin.head))?.find(idea => idea.idea_id === upgrade.target);
      if (!target || digest(target) !== upgrade.base_digest) {
        await tx.executeRaw(`UPDATE gnosis_work SET state='held',reason='stale_target' WHERE id=$1`, [upgrade.id]);
        return 'stale_target';
      }
      validateIdea(target, origin.head, text);
      await tx.executeRaw(`UPDATE gnosis_work SET state='leased',lease_token=$2,lease_until=$3::timestamptz WHERE id=$1`,
        [upgrade.id, token, new Date(now + 30_000).toISOString()]);
      return { candidate, id: upgrade.id, token, pin, revision, epoch, head, bodyHash, recipe, rerate: target };
    }
    if (!(await tx.executeRaw('SELECT 1 FROM gnosis_work WHERE work_key=$1', [key])).length) await requireRoom(tx, origin);
    await tx.executeRaw(`INSERT INTO gnosis_work(page_id,work_key,epoch,revision,input_hash,grant_pin,expected_head,state)
      VALUES($1,$2,$3,$4,$5,$6,$7,'pending') ON CONFLICT(work_key) DO NOTHING`, [candidate.id, key, epoch, revision, bodyHash, pin, head]);
    const [work] = await tx.executeRaw<{ id: string; state: string; grant_pin: string; revision: string;
      expected_head: number; busy: boolean; reason: string | null }>(
      `SELECT id,state,grant_pin,revision,expected_head,reason,lease_until>$2::timestamptz AS busy
        FROM gnosis_work WHERE work_key=$1 FOR UPDATE`, [key, new Date(now).toISOString()]);
    if (work.state === 'accepted' || work.state === 'rejected') return 'replay';
    const stale = work.grant_pin !== pin || work.expected_head !== head;
    if (stale && (work.busy || !['leased','sent'].includes(work.state))) return 'stale_grant';
    if (work.state === 'held') return work.reason ?? 'held';
    if (['proposed','complete_zero'].includes(work.state)) return 'replay';
    if (work.busy) return 'busy';
    if (!stale && work.revision !== revision) return 'stale_input';
    await tx.executeRaw(`UPDATE gnosis_work SET state='leased',lease_token=$2,lease_until=$3::timestamptz WHERE id=$1`,
      [work.id, token, new Date(now + 30_000).toISOString()]);
    if (stale) {
      const [discard] = await tx.executeRaw<NonNullable<Discard['discard']>>(
        `SELECT input_ref,input_hash,stage,target FROM gnosis_attempts WHERE work_id=$1 AND state='sent'`, [work.id]);
      return { candidate, id: work.id, token, discard };
    }
    return { candidate, id: work.id, token, pin, revision, epoch, head, bodyHash, recipe };
  });
}

export async function withLease<T>(engine: BrainEngine, slot: Slot, now: number, run: (unit: Unit) => Promise<T>) {
  return underGrant(engine, slot.candidate, slot.recipe, async unit => {
    const [work] = await unit.tx.executeRaw(`SELECT 1 FROM gnosis_work WHERE id=$1 AND lease_token=$2
      AND lease_until>$3::timestamptz AND state IN ('leased','sent') FOR UPDATE`, [slot.id, slot.token, new Date(now).toISOString()]);
    if (!work) throw new Hold('lease_lost');
    if (slot.rerate && !(await unit.tx.executeRaw(
      `SELECT 1 FROM gnosis_idea_policies WHERE page_id=$1 AND idea_id=$2 AND policy_ref=$3 AND permitted FOR SHARE`,
      [slot.candidate.id, slot.rerate.idea_id, slot.rerate.idea_policy_ref])).length) throw new Hold('stale_target');
    return run(unit);
  }, slot);
}
