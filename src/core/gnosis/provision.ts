import type { BrainEngine } from '../engine.ts';
import { cycleLockIdFor } from '../cycle.ts';
import { withRefreshingLock } from '../db-lock.ts';
import { authorizeWrite } from '../persistence/authority.ts';
import { digest } from '../persistence/digest.ts';
import { getWorktreeBinding } from '../persistence/ownership.ts';
import { bindingPin, checkSource, classicBusy, owner, primaryPage, refuse } from './authority.ts';
import { Hold, recipePin, routePin, type Recipe } from './editor.ts';
import { pins, profile, verifyBundle } from './records.ts';

type Change =
  | { action: 'enable'; capacity: number; budget: number }
  | { action: 'disable' | 'resume_classic' }
  | { action: 'grant'; slug: string; origin: 'primary'; purpose: 'private_ideas'; classification: 'private';
      budget: number; recipe: Recipe; expires: string; newIntent?: boolean }
  | { action: 'revoke'; slug: string };

export async function provision(engine: BrainEngine, source: string, change: Change, expect?: string) {
  const { writer, binding } = await owner(engine, source);
  const actor = writer.principal.id;
  const { action } = change;
  if (action === 'enable' || action === 'grant') {
    await checkSource(engine, source);
    await verifyBundle();
  }
  if (action === 'enable' && (!Number.isSafeInteger(change.capacity) || change.capacity < 1 || change.capacity > 1000 ||
      !Number.isSafeInteger(change.budget) || change.budget < 1 || change.budget > 10000)) {
    throw new Hold('invalid_params');
  }
  if (action === 'grant' && (change.origin !== 'primary' || change.purpose !== 'private_ideas' ||
      change.classification !== 'private' || !Number.isSafeInteger(change.budget) || change.budget < 1 ||
      change.budget > 10000 || !(Date.parse(change.expires) > Date.now()) ||
      typeof change.recipe.rewrite !== 'boolean' || typeof change.recipe.rate !== 'boolean')) throw new Hold('invalid_params');
  const apply = () => engine.transaction(async tx => {
    await authorizeWrite(tx, writer, 'submit_job', 'slug' in change ? change.slug : 'maintenance', true);
    const incarnation = writer.sourceIncarnation;
    const [row] = await tx.executeRaw<{ marker: string | null; busy: boolean }>(
      `SELECT s.config->>'gnosis_profile' AS marker,(${classicBusy}) AS busy FROM sources s
        WHERE s.id=$1 AND s.incarnation=$2 AND NOT s.archived AND s.config->>'kind' IS NULL FOR UPDATE`, [source, incarnation]);
    if (!row || bindingPin(await getWorktreeBinding(tx, source)) !== bindingPin(binding)) refuse();
    const [current] = await tx.executeRaw<{ actor: string; binding_hash: string; enabled: boolean; version: string; capacity: number; budget: number }>(
      'SELECT actor,binding_hash,enabled,version,capacity,budget FROM gnosis_profiles WHERE incarnation=$1 FOR UPDATE', [incarnation]);
    if (current && current.actor !== actor) refuse();
    if (row.marker && row.marker !== profile || !!current !== !!row.marker) throw new Hold('schema_mismatch');
    if (action !== 'enable' && !current) throw new Hold('disabled');
    if (action === 'enable' && current?.enabled || action === 'resume_classic' && current.enabled) throw new Hold('mode_switch_blocked');
    if ((action === 'grant' || action === 'enable' || action === 'resume_classic') && row.busy) throw new Hold('mode_switch_blocked');
    if (action === 'grant' && (!current.enabled || current.binding_hash !== bindingPin(binding))) throw new Hold('grant_revoked');
    const slug = 'slug' in change ? change.slug : null;
    if (slug !== null) await tx.lockPageKeys([{ sourceId: source, slug }]);
    const [page] = slug === null ? [] : await tx.executeRaw<{ id: number; revision: string; eligible: boolean }>(
      `SELECT p.id,p.knowledge_revision AS revision,(${primaryPage}) AS eligible FROM pages p
        WHERE p.source_id=$1 AND p.slug=$2 FOR SHARE`, [source, slug]);
    if (slug !== null && !page) refuse();
    if (action === 'grant' && !page?.eligible) throw new Hold('ineligible');
    const [prior] = !page ? [] : await tx.executeRaw<{ grant_id: string; spent: number; reserved: number; enabled: boolean }>(
      `SELECT g.grant_id,g.spent,g.reserved,g.enabled FROM gnosis_grants g
       JOIN gnosis_generation_heads h ON h.page_id=g.page_id WHERE g.page_id=$1 AND h.incarnation=$2 FOR UPDATE OF g`,
      [page.id, incarnation]);
    if (action === 'grant' && prior) {
      if (change.budget < prior.spent + prior.reserved) throw new Hold('budget');
      if (prior.reserved && (await tx.executeRaw(`SELECT 1 FROM gnosis_attempts a JOIN gnosis_work w ON w.id=a.work_id
        WHERE w.page_id=$1 AND (a.state IN ('reserved','sent') OR (a.state='unknown' AND COALESCE(w.reason,'') NOT IN ('abandoned','duplicate_authorized'))) LIMIT 1`,
        [page!.id])).length) throw new Hold('send_unknown');
      if (prior.enabled && (await tx.executeRaw(`SELECT 1 FROM gnosis_work
        WHERE page_id=$1 AND state IN ('pending','leased','sent','proposed') AND revision=$2 LIMIT 1`,
      [page!.id, page!.revision])).length) throw new Hold('mode_switch_blocked');
    }
    if (action === 'resume_classic' && (await tx.executeRaw(`SELECT 1 FROM gnosis_generation_heads h
      JOIN gnosis_grants g ON g.page_id=h.page_id WHERE h.incarnation=$1 AND (g.enabled OR g.reserved>0
        OR EXISTS (SELECT 1 FROM gnosis_work w WHERE w.page_id=h.page_id AND w.state IN ('leased','sent','pending','proposed'))) LIMIT 1`,
    [incarnation])).length) throw new Hold('mode_switch_blocked');
    const selection = { source, ...change, page: page?.id ?? null, revision: page?.revision ?? null, profile,
      pins, route: routePin, spent: prior?.spent ?? 0, reserved: prior?.reserved ?? 0 };
    const pin = digest([actor, incarnation, bindingPin(binding), current ?? null, prior ?? null, selection]);
    const preview = { selection, expect: pin, id: prior?.grant_id ?? current?.version ?? null };
    if (expect === undefined) return { ...preview, effects: 'none' };
    if (pin !== expect) throw new Hold('stale_review');
    if (action === 'enable') {
      await tx.executeRaw(`INSERT INTO gnosis_profiles(incarnation,actor,binding_hash,enabled,capacity,budget) VALUES($1,$2,$3,true,$4,$5)
        ON CONFLICT(incarnation) DO UPDATE SET enabled=true,binding_hash=EXCLUDED.binding_hash,capacity=EXCLUDED.capacity,
        budget=EXCLUDED.budget,version=gen_random_uuid()`, [incarnation, actor, bindingPin(binding), change.capacity, change.budget]);
      await tx.executeRaw(`UPDATE sources SET config=jsonb_set(config,'{gnosis_profile}',to_jsonb($2::text)) WHERE id=$1`, [source, profile]);
    } else if (action === 'resume_classic') {
      await tx.executeRaw('DELETE FROM gnosis_profiles WHERE incarnation=$1', [incarnation]);
      await tx.executeRaw(`UPDATE sources SET config=config-'gnosis_profile' WHERE id=$1`, [source]);
    } else if (action === 'grant') {
      const [tracked] = await tx.executeRaw(`INSERT INTO gnosis_generation_heads(page_id,incarnation,processing_actor,reviewer,idea_allowed,process_allowed)
        VALUES($1,$2,$3,$3,true,true) ON CONFLICT(page_id) DO UPDATE SET processing_actor=$3,reviewer=$3,idea_allowed=true,process_allowed=true
        WHERE gnosis_generation_heads.incarnation=$2 RETURNING 1`, [page!.id, incarnation, actor]);
      if (!tracked) refuse();
      await tx.executeRaw(`INSERT INTO gnosis_grants(page_id,enabled,purpose,classification,profile,recipe_hash,schema_hash,vectors_hash,
        route_hash,expires_at,budget,profile_version) VALUES($1,true,'private_ideas','private',$2,$3,$4,$5,$6,$7::timestamptz,$8,$9)
        ON CONFLICT(page_id) DO UPDATE SET enabled=true,profile=EXCLUDED.profile,recipe_hash=EXCLUDED.recipe_hash,
        schema_hash=EXCLUDED.schema_hash,vectors_hash=EXCLUDED.vectors_hash,route_hash=EXCLUDED.route_hash,
        expires_at=EXCLUDED.expires_at,budget=EXCLUDED.budget,profile_version=EXCLUDED.profile_version,
        intent_epoch=gnosis_grants.intent_epoch+$10`,
      [page!.id, profile, recipePin(change.recipe), pins.schema, pins.vectors, routePin, change.expires, change.budget, current.version,
        change.newIntent === true ? 1 : 0]);
    } else {
      if (action === 'disable') await tx.executeRaw(`UPDATE gnosis_profiles SET enabled=false,version=gen_random_uuid() WHERE incarnation=$1`, [incarnation]);
      await tx.executeRaw(`UPDATE gnosis_grants g SET enabled=false FROM gnosis_generation_heads h
        WHERE g.page_id=h.page_id AND h.incarnation=$1 AND ($2::bigint IS NULL OR h.page_id=$2)`, [incarnation, page?.id ?? null]);
      await tx.executeRaw(`UPDATE gnosis_generation_heads SET process_allowed=false,annotation_pin=NULL
        WHERE incarnation=$1 AND ($2::bigint IS NULL OR page_id=$2)`, [incarnation, page?.id ?? null]);
      await tx.executeRaw(`WITH closed AS (
        UPDATE gnosis_work w SET state='held',reason='grant_revoked',lease_token=NULL,lease_until=NULL
        FROM gnosis_generation_heads h WHERE w.page_id=h.page_id AND h.incarnation=$1
          AND ($2::bigint IS NULL OR h.page_id=$2) AND w.state IN ('pending','leased','proposed')
          AND NOT EXISTS (SELECT 1 FROM gnosis_attempts a WHERE a.work_id=w.id AND a.state='sent')
        RETURNING w.id,w.page_id
      ), released AS (
        UPDATE gnosis_attempts a SET state='failed' FROM closed c WHERE a.work_id=c.id AND a.state='reserved'
        RETURNING c.page_id
      ) UPDATE gnosis_grants g SET reserved=g.reserved-r.units FROM
        (SELECT page_id,count(*)::int AS units FROM released GROUP BY page_id) r WHERE g.page_id=r.page_id`,
      [incarnation, page?.id ?? null]);
    }
    return { ...preview, effects: action };
  });
  if (expect === undefined || action === 'revoke' || action === 'disable') return apply();
  return withRefreshingLock(engine, cycleLockIdFor(source), apply, { ttlMinutes: 1 });
}
