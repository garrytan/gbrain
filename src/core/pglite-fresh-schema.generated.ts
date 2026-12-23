// Generated from full legacy PGLite replays. Regenerate with bun run build:pglite-fresh-schema.
export const PGLITE_FRESH_SCHEMA_VERSION = 361;
export const PGLITE_FRESH_SCHEMA_TEMPLATE = `SET LOCAL check_function_bodies = off;

CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;

CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;

CREATE OR REPLACE FUNCTION public.bump_page_generation_clock_fn()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
      BEGIN
        PERFORM nextval('page_generation_clock_seq');
        RETURN NULL;
      END;
      \$function\$;

CREATE OR REPLACE FUNCTION public.bump_page_generation_fn()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
BEGIN
  IF (TG_OP = 'INSERT') THEN
    NEW.generation := COALESCE((SELECT MAX(generation) FROM pages), 0) + 1;
  ELSIF (OLD.compiled_truth IS DISTINCT FROM NEW.compiled_truth)
     OR (OLD.timeline IS DISTINCT FROM NEW.timeline)
     OR (OLD.frontmatter IS DISTINCT FROM NEW.frontmatter)
     OR (OLD.deleted_at IS DISTINCT FROM NEW.deleted_at)
     OR (OLD.contextual_retrieval_mode IS DISTINCT FROM NEW.contextual_retrieval_mode)
     OR (OLD.title IS DISTINCT FROM NEW.title)
     OR (OLD.type IS DISTINCT FROM NEW.type)
     OR (OLD.page_kind IS DISTINCT FROM NEW.page_kind)
     OR (OLD.corpus_generation IS DISTINCT FROM NEW.corpus_generation)
     OR (OLD.content_hash IS DISTINCT FROM NEW.content_hash)
  THEN
    NEW.generation := OLD.generation + 1;
  ELSIF OLD.compiled_truth IS NULL AND NEW.compiled_truth IS NULL THEN
    IF OLD.body_generation IS DISTINCT FROM NEW.body_generation THEN
      NEW.generation := OLD.generation + 1;
    END IF;
  END IF;
  RETURN NEW;
END;
\$function\$;

CREATE OR REPLACE FUNCTION public.enforce_minion_queue_protocol()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.submission_authority IS NULL OR NEW.claim_generation <> 0 THEN
      RAISE EXCEPTION 'Minion queue protocol 1 required: upgrade every producer and worker before restart';
    END IF;
  ELSIF NEW.status = 'active' AND (OLD.status <> 'active' OR NEW.lock_token IS DISTINCT FROM OLD.lock_token) THEN
    IF NEW.submission_authority IS NULL OR NEW.claim_generation IS DISTINCT FROM OLD.claim_generation + 1 THEN
      RAISE EXCEPTION 'Minion queue protocol 1 required: old workers cannot claim upgraded queue jobs';
    END IF;
    IF NEW.spend_authorization IS NOT NULL AND NEW.spend_claim_token IS DISTINCT FROM NEW.claim_generation THEN
      RAISE EXCEPTION 'Minion spend protocol 1 required: only upgraded workers can claim spend-authorized jobs; restart workers on the upgraded binary';
    END IF;
  ELSIF NEW.claim_generation IS DISTINCT FROM OLD.claim_generation THEN
    RAISE EXCEPTION 'Minion queue claim generation may advance only with a claim';
  END IF;
  RETURN NEW;
END;
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_access_derive_page_readers()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
BEGIN
  NEW.page_readers := CASE WHEN NEW.frontmatter ? 'readable_by' THEN gbrain_access_readers(NEW.frontmatter) ELSE NULL END;
  RETURN NEW;
END
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_access_folder_rules(p_source text, p_slug text)
 RETURNS text[]
 LANGUAGE sql
 STABLE PARALLEL SAFE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
  SELECT array_agg(p_source || ':' || r.rule_id ORDER BY r.rule_id COLLATE "C")
    FROM access_rules r WHERE r.source_id = p_source AND starts_with(p_slug, r.prefix) AND (right(r.prefix, 1) = '/' OR p_slug = r.prefix)
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_access_lineage_rules(p_source text, p_rules text[])
 RETURNS text[]
 LANGUAGE sql
 STABLE PARALLEL SAFE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
  SELECT CASE WHEN p_rules IS NULL THEN NULL ELSE (SELECT array_agg(x ORDER BY x COLLATE "C") FROM unnest(p_rules) AS x
    WHERE NOT EXISTS (SELECT 1 FROM access_rules r WHERE r.source_id = p_source AND x = p_source || ':' || r.rule_id AND NOT r.covers_derived)) END
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_access_mark_restricted()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM config WHERE key = 'access.restrictions_present' AND value = '1') THEN
    INSERT INTO config (key, value) VALUES ('access.restrictions_present', '1')
      ON CONFLICT (key) DO UPDATE SET value = '1';
  END IF;
  RETURN NULL;
END
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_access_norm_readers(vals text[])
 RETURNS text[]
 LANGUAGE sql
 IMMUTABLE PARALLEL SAFE
 SET search_path TO 'pg_catalog', 'pg_temp'
AS \$function\$
  SELECT CASE WHEN count(*) > 0 AND bool_and(n IS NOT NULL) THEN array_agg(DISTINCT n COLLATE "C" ORDER BY n COLLATE "C") ELSE ARRAY['!nobody'] END
  FROM (
    SELECT CASE
      WHEN v ~ '^(member:)?[a-z0-9][a-z0-9._-]{0,63}\$' THEN 'member:' || regexp_replace(v, '^member:', '')
      WHEN v ~ '^group:[a-z0-9][a-z0-9._-]{0,63}\$' THEN v
      ELSE NULL END AS n
    FROM (SELECT translate(btrim(x, ' '), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') AS v FROM unnest(vals) AS x) AS raw
  ) AS normalized
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_access_origin_closed_for(o_source text, o_slug text, o_frontmatter jsonb, o_readers text[], o_rules text[], p_identity text[], p_satisfied text[], p_open boolean, p_own_page text)
 RETURNS boolean
 LANGUAGE sql
 STABLE PARALLEL SAFE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
  SELECT gbrain_access_origin_closed_for(o_source, o_slug, o_frontmatter, o_readers, o_rules, p_identity, p_satisfied, p_open, p_own_page, ARRAY[]::text[])
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_access_origin_closed_for(o_source text, o_slug text, o_frontmatter jsonb, o_readers text[], o_rules text[], p_identity text[], p_satisfied text[], p_open boolean, p_own_page text, p_audience_pages text[])
 RETURNS boolean
 LANGUAGE sql
 STABLE PARALLEL SAFE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
  SELECT gbrain_access_pending_covers(o_source, o_slug)
    OR ((NOT p_open OR (starts_with(o_slug, 'memory/members/') AND o_slug IS DISTINCT FROM p_own_page AND NOT COALESCE(o_slug = ANY(p_audience_pages), false)))
      AND NOT (((o_readers IS NULL AND NOT (o_frontmatter ? 'readable_by')) OR COALESCE(o_readers && p_identity, false) OR COALESCE(o_slug = ANY(p_audience_pages), false))
        AND (o_rules IS NULL OR o_rules <@ p_satisfied OR COALESCE(gbrain_access_lineage_rules(o_source, o_rules) <@ p_satisfied, true))))
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_access_origin_hidden_for(p_id integer, p_source_id text, p_type text, fm jsonb, p_identity text[], p_satisfied text[], p_open boolean, p_own_page text)
 RETURNS boolean
 LANGUAGE sql
 STABLE PARALLEL SAFE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
  SELECT gbrain_access_origin_hidden_for(p_id, p_source_id, p_type, fm, p_identity, p_satisfied, p_open, p_own_page, ARRAY[]::text[])
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_access_origin_hidden_for(p_id integer, p_source_id text, p_type text, fm jsonb, p_identity text[], p_satisfied text[], p_open boolean, p_own_page text, p_audience_pages text[])
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE PARALLEL SAFE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
BEGIN
  IF p_type = 'atom' THEN
    IF EXISTS (SELECT 1 FROM pages o WHERE o.source_id = p_source_id AND o.slug IN (SELECT fm->>'source_slug' UNION SELECT a.canonical_slug FROM slug_aliases a WHERE a.source_id = p_source_id AND a.alias_slug = fm->>'source_slug'
          UNION SELECT h.new_slug FROM slug_rename_history h WHERE h.source_id = p_source_id AND h.old_slug = fm->>'source_slug')
        AND gbrain_access_origin_closed_for(o.source_id, o.slug, o.frontmatter, o.page_readers, o.folder_rule_ids, p_identity, p_satisfied, p_open, p_own_page, p_audience_pages)) THEN
      RETURN true;
    END IF;
  ELSIF p_type = 'question' OR (p_type = 'concept' AND fm->>'synthesized_by' IS NOT NULL) THEN
    IF EXISTS (SELECT 1 FROM links l JOIN pages i ON i.id = l.to_page_id
        WHERE l.from_page_id = p_id AND l.link_source = 'concept-provenance' AND l.link_type = 'synthesized_from'
          AND (gbrain_access_origin_closed_for(i.source_id, i.slug, i.frontmatter, i.page_readers, i.folder_rule_ids, p_identity, p_satisfied, p_open, p_own_page, p_audience_pages)
            OR EXISTS (SELECT 1 FROM pages io WHERE io.source_id = i.source_id
              AND io.slug IN (SELECT i.frontmatter->>'source_slug' UNION SELECT a.canonical_slug FROM slug_aliases a WHERE a.source_id = i.source_id AND a.alias_slug = i.frontmatter->>'source_slug'
                UNION SELECT h.new_slug FROM slug_rename_history h WHERE h.source_id = i.source_id AND h.old_slug = i.frontmatter->>'source_slug')
              AND gbrain_access_origin_closed_for(io.source_id, io.slug, io.frontmatter, io.page_readers, io.folder_rule_ids, p_identity, p_satisfied, p_open, p_own_page, p_audience_pages)))) THEN
      RETURN true;
    END IF;
  ELSIF p_type = 'event' AND fm->>'captured_via' LIKE 'life-chronicle:%' THEN
    IF EXISTS (SELECT 1 FROM pages c WHERE c.source_id = p_source_id AND c.slug IN (SELECT fm->'event'->>'depth' UNION SELECT a.canonical_slug FROM slug_aliases a WHERE a.source_id = p_source_id AND a.alias_slug = fm->'event'->>'depth'
          UNION SELECT h.new_slug FROM slug_rename_history h WHERE h.source_id = p_source_id AND h.old_slug = fm->'event'->>'depth')
        AND gbrain_access_origin_closed_for(c.source_id, c.slug, c.frontmatter, c.page_readers, c.folder_rule_ids, p_identity, p_satisfied, p_open, p_own_page, p_audience_pages)) THEN
      RETURN true;
    END IF;
  END IF;
  IF jsonb_typeof(fm->'derived_from') IN ('array', 'string') THEN
    RETURN EXISTS (SELECT 1 FROM pages d WHERE d.source_id = p_source_id
      AND gbrain_access_origin_closed_for(d.source_id, d.slug, d.frontmatter, d.page_readers, d.folder_rule_ids, p_identity, p_satisfied, p_open, p_own_page, p_audience_pages)
      AND d.slug = ANY(ARRAY(WITH declared(slug) AS (SELECT regexp_replace(x, '\\.md\$', '') FROM jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(fm->'derived_from') = 'array' THEN fm->'derived_from' ELSE jsonb_build_array(fm->'derived_from') END) AS x)
        SELECT slug FROM declared UNION SELECT a.canonical_slug FROM slug_aliases a JOIN declared ON a.alias_slug = declared.slug WHERE a.source_id = p_source_id
        UNION SELECT h.new_slug FROM slug_rename_history h JOIN declared ON h.old_slug = declared.slug WHERE h.source_id = p_source_id)));
  END IF;
  RETURN false;
END
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_access_origin_labelled_for(p_id integer, p_source_id text, p_type text, fm jsonb, p_identity text[], p_satisfied text[])
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE PARALLEL SAFE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
DECLARE
  found boolean := false;
BEGIN
  IF p_type = 'atom' THEN
    IF NOT EXISTS (SELECT 1 FROM pages o WHERE o.source_id = p_source_id AND o.slug IN (SELECT fm->>'source_slug' UNION SELECT a.canonical_slug FROM slug_aliases a WHERE a.source_id = p_source_id AND a.alias_slug = fm->>'source_slug'
          UNION SELECT h.new_slug FROM slug_rename_history h WHERE h.source_id = p_source_id AND h.old_slug = fm->>'source_slug'))
      OR EXISTS (SELECT 1 FROM pages o WHERE o.source_id = p_source_id AND o.slug IN (SELECT fm->>'source_slug' UNION SELECT a.canonical_slug FROM slug_aliases a WHERE a.source_id = p_source_id AND a.alias_slug = fm->>'source_slug'
          UNION SELECT h.new_slug FROM slug_rename_history h WHERE h.source_id = p_source_id AND h.old_slug = fm->>'source_slug') AND NOT (COALESCE(o.page_readers && p_identity, false) OR COALESCE(o.folder_rule_ids && p_satisfied, false))) THEN
      RETURN false;
    END IF;
    found := true;
  ELSIF p_type = 'question' OR (p_type = 'concept' AND fm->>'synthesized_by' IS NOT NULL) THEN
    IF NOT EXISTS (SELECT 1 FROM links l WHERE l.from_page_id = p_id AND l.link_source = 'concept-provenance' AND l.link_type = 'synthesized_from')
      OR EXISTS (SELECT 1 FROM links l JOIN pages i ON i.id = l.to_page_id
        WHERE l.from_page_id = p_id AND l.link_source = 'concept-provenance' AND l.link_type = 'synthesized_from'
          AND NOT (COALESCE(i.page_readers && p_identity, false) OR COALESCE(i.folder_rule_ids && p_satisfied, false))
          AND NOT (i.type = 'atom'
            AND EXISTS (SELECT 1 FROM pages io WHERE io.source_id = i.source_id AND io.slug IN (SELECT i.frontmatter->>'source_slug' UNION SELECT a.canonical_slug FROM slug_aliases a WHERE a.source_id = i.source_id AND a.alias_slug = i.frontmatter->>'source_slug'
          UNION SELECT h.new_slug FROM slug_rename_history h WHERE h.source_id = i.source_id AND h.old_slug = i.frontmatter->>'source_slug'))
            AND NOT EXISTS (SELECT 1 FROM pages io WHERE io.source_id = i.source_id AND io.slug IN (SELECT i.frontmatter->>'source_slug' UNION SELECT a.canonical_slug FROM slug_aliases a WHERE a.source_id = i.source_id AND a.alias_slug = i.frontmatter->>'source_slug'
          UNION SELECT h.new_slug FROM slug_rename_history h WHERE h.source_id = i.source_id AND h.old_slug = i.frontmatter->>'source_slug') AND NOT (COALESCE(io.page_readers && p_identity, false) OR COALESCE(io.folder_rule_ids && p_satisfied, false))))) THEN
      RETURN false;
    END IF;
    found := true;
  ELSIF p_type = 'event' AND fm->>'captured_via' LIKE 'life-chronicle:%' THEN
    IF NOT EXISTS (SELECT 1 FROM pages c WHERE c.source_id = p_source_id AND c.slug IN (SELECT fm->'event'->>'depth' UNION SELECT a.canonical_slug FROM slug_aliases a WHERE a.source_id = p_source_id AND a.alias_slug = fm->'event'->>'depth'
          UNION SELECT h.new_slug FROM slug_rename_history h WHERE h.source_id = p_source_id AND h.old_slug = fm->'event'->>'depth'))
      OR EXISTS (SELECT 1 FROM pages c WHERE c.source_id = p_source_id AND c.slug IN (SELECT fm->'event'->>'depth' UNION SELECT a.canonical_slug FROM slug_aliases a WHERE a.source_id = p_source_id AND a.alias_slug = fm->'event'->>'depth'
          UNION SELECT h.new_slug FROM slug_rename_history h WHERE h.source_id = p_source_id AND h.old_slug = fm->'event'->>'depth') AND NOT (COALESCE(c.page_readers && p_identity, false) OR COALESCE(c.folder_rule_ids && p_satisfied, false))) THEN
      RETURN false;
    END IF;
    found := true;
  END IF;
  IF jsonb_typeof(fm->'derived_from') IN ('array', 'string') THEN
    IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(fm->'derived_from') = 'array' THEN fm->'derived_from' ELSE jsonb_build_array(fm->'derived_from') END))
      OR EXISTS (SELECT 1 FROM (SELECT regexp_replace(x, '\\.md\$', '') AS slug FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(fm->'derived_from') = 'array' THEN fm->'derived_from' ELSE jsonb_build_array(fm->'derived_from') END) AS x) declared
        WHERE NOT EXISTS (SELECT 1 FROM pages d WHERE d.source_id = p_source_id AND d.slug IN (SELECT declared.slug UNION SELECT a.canonical_slug FROM slug_aliases a WHERE a.source_id = p_source_id AND a.alias_slug = declared.slug
          UNION SELECT h.new_slug FROM slug_rename_history h WHERE h.source_id = p_source_id AND h.old_slug = declared.slug))
          OR EXISTS (SELECT 1 FROM pages d WHERE d.source_id = p_source_id AND d.slug IN (SELECT declared.slug UNION SELECT a.canonical_slug FROM slug_aliases a WHERE a.source_id = p_source_id AND a.alias_slug = declared.slug
          UNION SELECT h.new_slug FROM slug_rename_history h WHERE h.source_id = p_source_id AND h.old_slug = declared.slug) AND NOT (COALESCE(d.page_readers && p_identity, false) OR COALESCE(d.folder_rule_ids && p_satisfied, false)))) THEN
      RETURN false;
    END IF;
    found := true;
  END IF;
  RETURN found;
END
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_access_origin_restricted(p_id integer, p_source_id text, p_type text, fm jsonb)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE PARALLEL SAFE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
BEGIN
  IF p_type = 'atom' THEN
    IF EXISTS (SELECT 1 FROM pages o WHERE o.source_id = p_source_id AND o.slug IN (SELECT fm->>'source_slug' UNION SELECT a.canonical_slug FROM slug_aliases a WHERE a.source_id = p_source_id AND a.alias_slug = fm->>'source_slug'
          UNION SELECT h.new_slug FROM slug_rename_history h WHERE h.source_id = p_source_id AND h.old_slug = fm->>'source_slug')
        AND (o.frontmatter ? 'readable_by' OR gbrain_access_lineage_rules(o.source_id, o.folder_rule_ids) IS NOT NULL OR gbrain_access_pending_covers(o.source_id, o.slug))) THEN
      RETURN true;
    END IF;
  ELSIF p_type = 'question' OR (p_type = 'concept' AND fm->>'synthesized_by' IS NOT NULL) THEN
    IF EXISTS (SELECT 1 FROM links l JOIN pages i ON i.id = l.to_page_id
        WHERE l.from_page_id = p_id AND l.link_source = 'concept-provenance' AND l.link_type = 'synthesized_from'
          AND ((i.frontmatter ? 'readable_by' OR gbrain_access_lineage_rules(i.source_id, i.folder_rule_ids) IS NOT NULL OR gbrain_access_pending_covers(i.source_id, i.slug))
            OR EXISTS (SELECT 1 FROM pages io WHERE io.source_id = i.source_id
              AND io.slug IN (SELECT i.frontmatter->>'source_slug' UNION SELECT a.canonical_slug FROM slug_aliases a WHERE a.source_id = i.source_id AND a.alias_slug = i.frontmatter->>'source_slug'
                UNION SELECT h.new_slug FROM slug_rename_history h WHERE h.source_id = i.source_id AND h.old_slug = i.frontmatter->>'source_slug')
              AND (io.frontmatter ? 'readable_by' OR gbrain_access_lineage_rules(io.source_id, io.folder_rule_ids) IS NOT NULL OR gbrain_access_pending_covers(io.source_id, io.slug))))) THEN
      RETURN true;
    END IF;
  ELSIF p_type = 'event' AND fm->>'captured_via' LIKE 'life-chronicle:%' THEN
    IF EXISTS (SELECT 1 FROM pages c WHERE c.source_id = p_source_id AND c.slug IN (SELECT fm->'event'->>'depth' UNION SELECT a.canonical_slug FROM slug_aliases a WHERE a.source_id = p_source_id AND a.alias_slug = fm->'event'->>'depth'
          UNION SELECT h.new_slug FROM slug_rename_history h WHERE h.source_id = p_source_id AND h.old_slug = fm->'event'->>'depth')
        AND (c.frontmatter ? 'readable_by' OR gbrain_access_lineage_rules(c.source_id, c.folder_rule_ids) IS NOT NULL OR gbrain_access_pending_covers(c.source_id, c.slug))) THEN
      RETURN true;
    END IF;
  END IF;
  IF jsonb_typeof(fm->'derived_from') IN ('array', 'string') THEN
    RETURN EXISTS (SELECT 1 FROM pages d WHERE d.source_id = p_source_id
      AND (d.frontmatter ? 'readable_by' OR gbrain_access_lineage_rules(d.source_id, d.folder_rule_ids) IS NOT NULL OR gbrain_access_pending_covers(d.source_id, d.slug))
      AND d.slug = ANY(ARRAY(WITH declared(slug) AS (SELECT regexp_replace(x, '\\.md\$', '') FROM jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(fm->'derived_from') = 'array' THEN fm->'derived_from' ELSE jsonb_build_array(fm->'derived_from') END) AS x)
        SELECT slug FROM declared UNION SELECT a.canonical_slug FROM slug_aliases a JOIN declared ON a.alias_slug = declared.slug WHERE a.source_id = p_source_id
        UNION SELECT h.new_slug FROM slug_rename_history h JOIN declared ON h.old_slug = declared.slug WHERE h.source_id = p_source_id)));
  END IF;
  RETURN false;
END
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_access_pending_covers(p_source text, p_slug text)
 RETURNS boolean
 LANGUAGE sql
 STABLE PARALLEL SAFE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
  SELECT EXISTS (SELECT 1 FROM access_pending_coverage c WHERE c.source_id = p_source AND starts_with(p_slug, c.prefix)
    AND (c.prefix = '' OR right(c.prefix, 1) = '/' OR p_slug = c.prefix))
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_access_readers(fm jsonb)
 RETURNS text[]
 LANGUAGE sql
 IMMUTABLE PARALLEL SAFE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
  SELECT CASE
    WHEN fm IS NULL OR jsonb_typeof(fm) <> 'object' OR NOT (fm ? 'readable_by') THEN NULL
    WHEN jsonb_typeof(fm->'readable_by') = 'string' THEN gbrain_access_norm_readers(ARRAY[fm->>'readable_by'])
    WHEN jsonb_typeof(fm->'readable_by') = 'array'
      AND jsonb_array_length(fm->'readable_by') BETWEEN 1 AND 256
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(fm->'readable_by') AS e WHERE jsonb_typeof(e) <> 'string')
      THEN gbrain_access_norm_readers(ARRAY(SELECT jsonb_array_elements_text(fm->'readable_by')))
    ELSE ARRAY['!nobody'] END
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_access_refresh_serves()
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
DECLARE
  derived TEXT;
  explicit TEXT;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('gbrain:access-serves', 0));
  SELECT CASE WHEN count(*) >= 2 THEN 'several' ELSE 'one' END INTO derived
    FROM access_members WHERE disabled_at IS NULL AND tombstoned_at IS NULL;
  IF derived = 'several' THEN
    INSERT INTO config (key, value) VALUES ('access.serves_derived', derived)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value WHERE config.value IS DISTINCT FROM EXCLUDED.value;
  ELSIF current_setting('transaction_isolation') = 'read committed' THEN
    UPDATE config SET value = derived WHERE key = 'access.serves_derived' AND value IS DISTINCT FROM derived;
  END IF;
  SELECT lower(btrim(value)) INTO explicit FROM config WHERE key = 'access.serves';
  IF (CASE WHEN explicit IN ('one', 'several') THEN explicit ELSE derived END) = 'several' THEN
    INSERT INTO config (key, value) VALUES ('access.serves_since', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
      ON CONFLICT (key) DO NOTHING;
  END IF;
END
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_access_refresh_serves_trigger()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
BEGIN
  PERFORM gbrain_access_refresh_serves();
  RETURN NULL;
END
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_access_stamp_folder_rules()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
BEGIN
  IF pg_catalog.row_security_active('access_policy_state') THEN
    IF EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['r','w']) AS needed(cmd) WHERE NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = 'access_policy_state'::regclass::oid AND p.polpermissive AND p.polcmd::text IN ('*', needed.cmd)
          AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END))) THEN
      RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
        TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
        DETAIL=pg_catalog.jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state','access_policy_state')::text;
    END IF;
  END IF;
  IF pg_catalog.row_security_active('access_rules') THEN
    IF EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['r']) AS needed(cmd) WHERE NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = 'access_rules'::regclass::oid AND p.polpermissive AND p.polcmd::text IN ('*', needed.cmd)
          AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END))) THEN
      RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
        TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
        DETAIL=pg_catalog.jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state','access_rules')::text;
    END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM access_policy_state s WHERE s.source_id = NEW.source_id) THEN
    PERFORM 1 FROM access_policy_state s WHERE s.source_id = NEW.source_id FOR SHARE;
    NEW.folder_rule_ids := gbrain_access_folder_rules(NEW.source_id, NEW.slug);
  ELSE
    NEW.folder_rule_ids := NULL;
  END IF;
  RETURN NEW;
END
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_access_state_unreadable()
 RETURNS boolean
 LANGUAGE sql
 STABLE PARALLEL SAFE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
  SELECT EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['access_policy_state', 'access_rules', 'access_pending_coverage', 'slug_rename_history']::pg_catalog.regclass[]) AS t(rel)
    WHERE pg_catalog.row_security_active(t.rel) AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid OPERATOR(pg_catalog.=) t.rel::pg_catalog.oid AND p.polpermissive
        AND p.polcmd::pg_catalog.text OPERATOR(pg_catalog.=) ANY (ARRAY['*', 'r']::pg_catalog.text[])
        AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id)
          WHERE CASE WHEN r.id OPERATOR(pg_catalog.=) 0::pg_catalog.oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END)))
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_advance_page_revision()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
    DECLARE body_moved boolean := false;
    BEGIN
      IF OLD.knowledge_revision IS NULL THEN
        NEW.knowledge_revision := COALESCE(NEW.knowledge_revision, gen_random_uuid());
        NEW.text_projection_revision := NULL;
        RETURN NEW;
      END IF;
      IF NEW.compiled_truth IS NULL AND OLD.compiled_truth IS NULL THEN
        body_moved := NEW.body_generation IS DISTINCT FROM OLD.body_generation;
      END IF;
      IF (NEW.source_id, NEW.slug, NEW.type, NEW.page_kind, NEW.title, NEW.compiled_truth,
          NEW.timeline, NEW.frontmatter, NEW.deleted_at)
         IS DISTINCT FROM
         (OLD.source_id, OLD.slug, OLD.type, OLD.page_kind, OLD.title, OLD.compiled_truth,
          OLD.timeline, OLD.frontmatter, OLD.deleted_at) OR body_moved THEN
        IF NEW.knowledge_revision = OLD.knowledge_revision AND NOT (
          COALESCE(current_setting('gbrain.materializing_revision', true), '') = OLD.knowledge_revision::text
          AND (NEW.source_id, NEW.slug, NEW.type, NEW.page_kind, NEW.title, NEW.frontmatter, NEW.deleted_at)
            IS NOT DISTINCT FROM
            (OLD.source_id, OLD.slug, OLD.type, OLD.page_kind, OLD.title, OLD.frontmatter, OLD.deleted_at)
        ) THEN
          NEW.knowledge_revision := gen_random_uuid();
        END IF;
      END IF;
      IF NEW.knowledge_revision IS DISTINCT FROM OLD.knowledge_revision THEN
        NEW.text_projection_revision := NULL;
      END IF;
      RETURN NEW;
    END \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_advance_tag_revision()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
    BEGIN
      IF TG_OP = 'UPDATE' AND (NEW.page_id, NEW.tag) IS NOT DISTINCT FROM (OLD.page_id, OLD.tag) THEN
        RETURN NULL;
      END IF;
      IF pg_catalog.row_security_active('pages') THEN
        IF EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['r','w']) AS needed(cmd) WHERE NOT EXISTS (
            SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = 'pages'::regclass::oid AND p.polpermissive AND p.polcmd::text IN ('*', needed.cmd)
              AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END))) THEN
          RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
            TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
            DETAIL=pg_catalog.jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state','pages')::text;
        END IF;
      END IF;
      IF TG_OP <> 'INSERT' THEN
        UPDATE pages SET knowledge_revision = gen_random_uuid() WHERE id = OLD.page_id;
      END IF;
      IF TG_OP <> 'DELETE' AND (TG_OP = 'INSERT' OR (NEW.page_id, NEW.tag) IS DISTINCT FROM (OLD.page_id, OLD.tag)) THEN
        UPDATE pages SET knowledge_revision = gen_random_uuid() WHERE id = NEW.page_id;
      END IF;
      RETURN NULL;
    END \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_bump_trust_generation()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
BEGIN
  IF COALESCE(current_setting('gbrain.trust_generation_bumped', true), '') = 'on' THEN RETURN NULL; END IF;
  IF pg_catalog.row_security_active('trust_policy_state') THEN
    IF EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['r','a','w']) AS needed(cmd) WHERE NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = 'trust_policy_state'::regclass::oid AND p.polpermissive AND p.polcmd::text IN ('*', needed.cmd)
          AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END))) THEN
      RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
        TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
        DETAIL=pg_catalog.jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state','trust_policy_state')::text;
    END IF;
  END IF;
  INSERT INTO trust_policy_state (id, generation, bumped_at) VALUES (1, 1, now())
    ON CONFLICT (id) DO UPDATE SET generation = trust_policy_state.generation + 1, bumped_at = now();
  PERFORM set_config('gbrain.trust_generation_bumped', 'on', true);
  RETURN NULL;
END \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_clear_atom_page_state()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
BEGIN
  IF NEW.deleted_at IS DISTINCT FROM OLD.deleted_at OR NEW.source_id IS DISTINCT FROM OLD.source_id THEN
    IF pg_catalog.row_security_active('extract_atoms_page_state') THEN
      IF EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['r','d']) AS needed(cmd) WHERE NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = 'extract_atoms_page_state'::regclass::oid AND p.polpermissive AND p.polcmd::text IN ('*', needed.cmd)
            AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END))) THEN
        RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
          TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
          DETAIL=pg_catalog.jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state','extract_atoms_page_state')::text;
      END IF;
    END IF;
    DELETE FROM extract_atoms_page_state WHERE page_id=OLD.id;
  END IF;
  RETURN NEW;
END \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_concept_inputs_private(p_id integer)
 RETURNS boolean
 LANGUAGE sql
 STABLE PARALLEL SAFE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
  SELECT EXISTS (SELECT 1 FROM links derived_input_link
    JOIN pages derived_input ON derived_input.id = derived_input_link.to_page_id
    WHERE derived_input_link.from_page_id = p_id AND derived_input_link.link_source = 'concept-provenance'
      AND derived_input_link.link_type = 'synthesized_from'
      AND (COALESCE(derived_input.frontmatter->>'visibility', CASE WHEN derived_input.type = 'atom' THEN 'private' ELSE 'world' END) = 'private'
        OR EXISTS (SELECT 1 FROM pages derived_input_origin WHERE derived_input_origin.source_id = derived_input.source_id
          AND derived_input_origin.slug = ANY(ARRAY[derived_input.frontmatter->>'source_slug', (SELECT renamed.canonical_slug FROM slug_aliases renamed
            WHERE renamed.source_id = derived_input.source_id AND renamed.alias_slug = derived_input.frontmatter->>'source_slug' AND renamed.notes = 'rename')])
          AND derived_input_origin.frontmatter->>'visibility' = 'private')
        OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id = moved.source_id AND moved_to.slug = moved.new_slug
          WHERE moved.source_id = derived_input.source_id AND moved.old_slug = derived_input.frontmatter->>'source_slug'
            AND moved_to.frontmatter->>'visibility' = 'private')))
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_count_git_canonical_sources()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
BEGIN
  -- #7636: a count over the rows row-level security lets this role see would undercount and could switch G7a off.
  IF row_security_active('sources') THEN
    RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
      TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
      DETAIL=jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state','sources')::text;
  END IF;
  INSERT INTO git_canonical_brain(singleton, strict_sources)
    VALUES (1, (SELECT count(*) FROM sources WHERE config->>'canonical' = 'git'))
    ON CONFLICT (singleton) DO UPDATE SET strict_sources = EXCLUDED.strict_sources;
  RETURN NULL;
END \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_count_modifications()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
DECLARE
  modified BIGINT;
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT count(*) INTO modified FROM old_rows;
  ELSE
    SELECT count(*) INTO modified FROM new_rows;
  END IF;
  IF modified > 0 THEN
    INSERT INTO planner_stats_deltas (table_name, n) VALUES (TG_TABLE_NAME, modified);
  END IF;
  RETURN NULL;
END \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_fact_fingerprint(claim text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE STRICT
AS \$function\$ SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(pg_catalog.regexp_replace(pg_catalog.translate(pg_catalog.lower(claim), '!"\$%&''()*,-/:;<=>?@[\\]^_\`{|}~‘’‚“”„«»‹›–—―…·•¡¿', '                                               '), '[[:space:]]+', ' ', 'g'), '\\.(?=[. ]|\$)', ' ', 'g'), ' +', ' ', 'g'), ' '), 'UTF8')), 'hex') \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_fact_fingerprint_v1(claim text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE STRICT
AS \$function\$
      SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.regexp_replace(pg_catalog.lower(pg_catalog.btrim(claim)), '[[:space:]]+', ' ', 'g'), 'UTF8')), 'hex')
    \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_fact_normalize(claim text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE STRICT
AS \$function\$ SELECT pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(pg_catalog.regexp_replace(pg_catalog.translate(pg_catalog.lower(claim), '!"\$%&''()*,-/:;<=>?@[\\]^_\`{|}~‘’‚“”„«»‹›–—―…·•¡¿', '                                               '), '[[:space:]]+', ' ', 'g'), '\\.(?=[. ]|\$)', ' ', 'g'), ' +', ' ', 'g'), ' ') \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_forget_page_retrievals()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
BEGIN
  IF EXISTS (SELECT 1 FROM gbrain_deleted_pages) THEN
    IF pg_catalog.row_security_active('page_retrievals') THEN
      IF EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['r','d']) AS needed(cmd) WHERE NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = 'page_retrievals'::regclass::oid AND p.polpermissive AND p.polcmd::text IN ('*', needed.cmd)
            AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END))) THEN
        RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
          TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
          DETAIL=pg_catalog.jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state','page_retrievals')::text;
      END IF;
    END IF;
    DELETE FROM page_retrievals r USING gbrain_deleted_pages d WHERE r.page_id = d.id;
  END IF;
  RETURN NULL;
END \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_fts_input(t text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE PARALLEL SAFE STRICT
 SET search_path TO 'pg_catalog', 'pg_temp'
AS \$function\$
  SELECT regexp_replace(regexp_replace(t, '([一-鿿぀-ゟ゠-ヿ가-힯])([A-Za-z0-9])', '\\1 \\2', 'g'), '([A-Za-z0-9])([一-鿿぀-ゟ゠-ヿ가-힯])', '\\1 \\2', 'g')
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_graduation_fence()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
DECLARE fence_run text;
BEGIN
  SELECT run_id::text INTO fence_run FROM persistence_graduation WHERE singleton = 1;
  IF fence_run IS NULL OR fence_run IS DISTINCT FROM NULLIF(current_setting('gbrain.graduation_run', true), '') THEN
    RAISE EXCEPTION 'graduation_in_progress: this database is fenced by gbrain engine graduation run %; writes are refused until the run grants it authority', COALESCE(fence_run, 'unknown')
      USING ERRCODE = '55000', HINT = 'Run: gbrain migrate --status --json';
  END IF;
  RETURN NULL;
END
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_guard_content_author()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
DECLARE
  declared boolean := NEW.content_author IS NOT NULL AND NEW.content_author_hash IS NULL;
BEGIN
  IF NEW.content_author_hash = 'gbrain:exact-author' THEN
    NEW.content_author_hash := CASE WHEN NEW.content_author IS NOT NULL THEN NEW.content_hash END;
  ELSIF (NEW.type, NEW.title, NEW.compiled_truth, NEW.timeline, NEW.body_generation, CASE WHEN jsonb_typeof(NEW.frontmatter) = 'object' THEN NEW.frontmatter - ARRAY['captured_at','ingested_at','quarantine','content_flag','embed_skip','atoms_scan_hash','trust_tier','tags']::text[] ELSE NEW.frontmatter END) IS NOT DISTINCT FROM (OLD.type, OLD.title, OLD.compiled_truth, OLD.timeline, OLD.body_generation, CASE WHEN jsonb_typeof(OLD.frontmatter) = 'object' THEN OLD.frontmatter - ARRAY['captured_at','ingested_at','quarantine','content_flag','embed_skip','atoms_scan_hash','trust_tier','tags']::text[] ELSE OLD.frontmatter END) AND OLD.content_author IS NOT NULL AND OLD.content_author_hash = OLD.content_hash THEN
    NEW.content_author := OLD.content_author;
    NEW.content_author_hash := NEW.content_hash;
  ELSIF (NEW.type, NEW.title, NEW.compiled_truth, NEW.timeline, NEW.body_generation, CASE WHEN jsonb_typeof(NEW.frontmatter) = 'object' THEN NEW.frontmatter - ARRAY['captured_at','ingested_at','quarantine','content_flag','embed_skip','atoms_scan_hash','trust_tier','tags']::text[] ELSE NEW.frontmatter END) IS NOT DISTINCT FROM (OLD.type, OLD.title, OLD.compiled_truth, OLD.timeline, OLD.body_generation, CASE WHEN jsonb_typeof(OLD.frontmatter) = 'object' THEN OLD.frontmatter - ARRAY['captured_at','ingested_at','quarantine','content_flag','embed_skip','atoms_scan_hash','trust_tier','tags']::text[] ELSE OLD.frontmatter END) THEN
    NEW.content_author := NULL;
    NEW.content_author_hash := NULL;
  ELSIF declared THEN
    NEW.content_author_hash := NEW.content_hash;
  ELSE
    NEW.content_author := NULL;
    NEW.content_author_hash := NULL;
  END IF;
  RETURN NEW;
END \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_guard_deferred_request()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
    BEGIN
      IF NEW.state='deferred' THEN
        IF OLD.state='deferred' THEN RETURN NEW; END IF;
        IF OLD.state='running' AND NEW.deferred_import_from IS NOT NULL AND COALESCE(current_setting('gbrain.refresh_barrier',true),'')='1' THEN RETURN NEW; END IF;
        RAISE EXCEPTION 'unsupported_mutation_protocol: only admission, or a refresh-barrier consumer holding its claim for an import, defers a request' USING ERRCODE='42501';
      END IF;
      IF NEW.state IN ('conflict','failed','cancelled') THEN RETURN NEW; END IF;
      IF NEW.state='running' AND COALESCE(current_setting('gbrain.refresh_barrier',true),'')='1'
        AND (OLD.deferred_refresh_id IS NOT NULL OR OLD.deferred_import_from IS NOT NULL)
        AND (OLD.deferred_refresh_id IS NULL OR EXISTS (SELECT 1 FROM persistence_worktree_refreshes f WHERE f.id=OLD.deferred_refresh_id AND f.released_at IS NOT NULL))
        AND (OLD.deferred_import_from IS NULL OR EXISTS (SELECT 1 FROM sources s WHERE s.id=OLD.source_id AND COALESCE(s.last_commit,'')<>OLD.deferred_import_from)) THEN
        RETURN NEW;
      END IF;
      RAISE EXCEPTION 'writer_upgrade_required: a deferred request is claimed only by a refresh-barrier consumer after its refresh and import are released' USING ERRCODE='42501';
    END \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_guard_effect_protocol()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
  DECLARE floor integer;
  BEGIN
    SELECT writer_protocol_floor INTO floor FROM persistence_brain WHERE singleton=1 FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'writer_coordinator_required: writer state is unreadable to this database role' USING ERRCODE='42501'; END IF;
    PERFORM gbrain_require_persistence_protocol(floor);
    IF TG_OP='DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_guard_guest_records()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
BEGIN
  IF TG_TABLE_NAME = 'guest_marks' THEN
    RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='guest_mark_immutable: a guest mark is never changed; it leaves only with its page',
      TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='guest_source_guard';
  ELSIF TG_TABLE_NAME = 'sources' THEN
    IF NEW.local_path IS NOT NULL THEN
      IF pg_catalog.row_security_active('guest_sources') THEN
        IF EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['r']) AS needed(cmd) WHERE NOT EXISTS (
            SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = 'guest_sources'::regclass::oid AND p.polpermissive AND p.polcmd::text IN ('*', needed.cmd)
              AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END))) THEN
          RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
            TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
            DETAIL=pg_catalog.jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state','guest_sources')::text;
        END IF;
      END IF;
    END IF;
    IF NEW.local_path IS NOT NULL AND EXISTS (SELECT 1 FROM guest_sources g WHERE g.source_id = NEW.id) THEN
      RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='guest_source_database_only: a guest source is database-only and takes no local path or repository',
        TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='guest_source_guard', DETAIL=jsonb_build_object('source',NEW.id)::text;
    END IF;
  ELSIF EXISTS (SELECT 1 FROM sources s WHERE s.id = NEW.source_id AND s.local_path IS NOT NULL) THEN
    RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='guest_source_database_only: a source with a local path or repository cannot become a guest source',
      TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='guest_source_guard', DETAIL=jsonb_build_object('source',NEW.source_id)::text;
  END IF;
  RETURN NEW;
END \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_guard_inserted_facts()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
  DECLARE purged TEXT; stamp_setting TEXT;
  BEGIN
    IF pg_catalog.row_security_active('fact_purges') THEN
      IF EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['r']) AS needed(cmd) WHERE NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = 'fact_purges'::regclass::oid AND p.polpermissive AND p.polcmd::text IN ('*', needed.cmd)
            AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END))) THEN
        RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
          TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
          DETAIL=pg_catalog.jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state','fact_purges')::text,
          HINT='Give this database role a policy on fact_purges allowing SELECT on the rows of the sources it writes (docs/ENGINES.md#purge-and-withdrawal-guards), or connect as the table owner.';
      END IF;
    END IF;
    PERFORM s.id FROM sources s WHERE s.id IN (SELECT i.source_id FROM inserted_facts i) ORDER BY s.id FOR SHARE OF s;
    IF EXISTS (SELECT 1 FROM fact_purges p WHERE p.source_id IN (SELECT i.source_id FROM inserted_facts i)) THEN
      WITH n AS MATERIALIZED (
        SELECT row_number() OVER () AS ord, i.source_id, i.visibility, i.entity_slug, gbrain_fact_fingerprint(i.fact) AS fact_hash
        FROM inserted_facts i WHERE NOT (i.source IN ('cli:extract-conversation-facts:terminal:v2','cli:extract-conversation-facts:non-extractable:v2','cli:extract-conversation-facts:terminal') AND i.fact IN ('EXTRACTION_COMPLETE','EXTRACTION_NOT_APPLICABLE')))
      SELECT n.fact_hash INTO purged FROM n
        WHERE EXISTS (SELECT 1 FROM fact_purges p WHERE p.source_id = n.source_id AND p.visibility = n.visibility
          AND (p.subject IN ('*', n.entity_slug) OR COALESCE(strpos(n.entity_slug, '/') = 0 AND NOT EXISTS (SELECT 1 FROM pages unbacked_page
    WHERE unbacked_page.source_id = n.source_id AND unbacked_page.slug = n.entity_slug AND unbacked_page.deleted_at IS NULL), false)) AND p.fact_hash = n.fact_hash)
        ORDER BY n.ord LIMIT 1;
      IF purged IS NOT NULL THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001',
          MESSAGE = 'purged_content: this claim was purged from this source and cannot be saved again',
          DETAIL = json_build_object('table', 'facts', 'hash8', left(purged, 8))::text;
      END IF;
    END IF;
    IF EXISTS (SELECT 1 FROM inserted_facts i WHERE i.expired_at IS NULL) THEN
      IF pg_catalog.row_security_active('fact_withdrawals') THEN
        IF EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['r']) AS needed(cmd) WHERE NOT EXISTS (
            SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = 'fact_withdrawals'::regclass::oid AND p.polpermissive AND p.polcmd::text IN ('*', needed.cmd)
              AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END))) THEN
          RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
            TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
            DETAIL=pg_catalog.jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state','fact_withdrawals')::text,
            HINT='Give this database role a policy on fact_withdrawals allowing SELECT on the rows of the sources it writes (docs/ENGINES.md#purge-and-withdrawal-guards), or connect as the table owner.';
        END IF;
      END IF;
    END IF;
    IF EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id IN (SELECT i.source_id FROM inserted_facts i WHERE i.expired_at IS NULL)) THEN
      IF EXISTS (WITH n AS MATERIALIZED (
        SELECT i.id, i.source_id, i.visibility, i.entity_slug, i.source_markdown_slug, COALESCE(strpos(i.entity_slug, '/') = 0 AND NOT EXISTS (SELECT 1 FROM pages unbacked_page
    WHERE unbacked_page.source_id = i.source_id AND unbacked_page.slug = i.entity_slug AND unbacked_page.deleted_at IS NULL), false) AS unbacked,
          gbrain_fact_fingerprint(i.fact) AS fact_hash, gbrain_fact_fingerprint_v1(i.fact) AS fact_hash_v1
        FROM inserted_facts i WHERE i.expired_at IS NULL),
      m AS (
        SELECT n.id, min(w.withdrawn_at) AS withdrawn_at FROM n JOIN fact_withdrawals w
          ON w.source_id = n.source_id AND w.visibility = n.visibility
          AND (CASE WHEN starts_with(COALESCE(n.source_markdown_slug, ''), 'memory/members/') THEN w.subject = n.source_markdown_slug
    ELSE (w.subject = '*' OR w.subject = COALESCE(n.entity_slug, '*') OR (n.unbacked AND NOT (starts_with(w.subject, 'memory/members/') OR w.subject = 'memory/scope')) OR ((starts_with(COALESCE(n.source_markdown_slug, ''), 'memory/members/') OR COALESCE(n.source_markdown_slug, '') = 'memory/scope') AND w.subject = n.source_markdown_slug)) END) AND w.fact_hash IN (n.fact_hash, n.fact_hash_v1)
        GROUP BY n.id) SELECT 1 FROM m) THEN
        IF pg_catalog.row_security_active('facts') THEN
          IF EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['r','w']) AS needed(cmd) WHERE NOT EXISTS (
              SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = 'facts'::regclass::oid AND p.polpermissive AND p.polcmd::text IN ('*', needed.cmd)
                AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END))) THEN
            RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
              TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
              DETAIL=pg_catalog.jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state','facts')::text,
              HINT='Give this database role a policy on facts allowing SELECT and UPDATE on the rows of the sources it writes (docs/ENGINES.md#purge-and-withdrawal-guards), or connect as the table owner.';
          END IF;
        END IF;
      END IF;
      stamp_setting := current_setting('gbrain.fact_withdrawal_stamp', true);
      PERFORM set_config('gbrain.fact_withdrawal_stamp', 'on', true);
      WITH n AS MATERIALIZED (
        SELECT i.id, i.source_id, i.visibility, i.entity_slug, i.source_markdown_slug, COALESCE(strpos(i.entity_slug, '/') = 0 AND NOT EXISTS (SELECT 1 FROM pages unbacked_page
    WHERE unbacked_page.source_id = i.source_id AND unbacked_page.slug = i.entity_slug AND unbacked_page.deleted_at IS NULL), false) AS unbacked,
          gbrain_fact_fingerprint(i.fact) AS fact_hash, gbrain_fact_fingerprint_v1(i.fact) AS fact_hash_v1
        FROM inserted_facts i WHERE i.expired_at IS NULL),
      m AS (
        SELECT n.id, min(w.withdrawn_at) AS withdrawn_at FROM n JOIN fact_withdrawals w
          ON w.source_id = n.source_id AND w.visibility = n.visibility
          AND (CASE WHEN starts_with(COALESCE(n.source_markdown_slug, ''), 'memory/members/') THEN w.subject = n.source_markdown_slug
    ELSE (w.subject = '*' OR w.subject = COALESCE(n.entity_slug, '*') OR (n.unbacked AND NOT (starts_with(w.subject, 'memory/members/') OR w.subject = 'memory/scope')) OR ((starts_with(COALESCE(n.source_markdown_slug, ''), 'memory/members/') OR COALESCE(n.source_markdown_slug, '') = 'memory/scope') AND w.subject = n.source_markdown_slug)) END) AND w.fact_hash IN (n.fact_hash, n.fact_hash_v1)
        GROUP BY n.id)
      UPDATE facts f SET expired_at = m.withdrawn_at, valid_until = LEAST(COALESCE(f.valid_until, m.withdrawn_at), m.withdrawn_at)
        FROM m WHERE f.id = m.id;
      PERFORM set_config('gbrain.fact_withdrawal_stamp', COALESCE(stamp_setting, ''), true);
    END IF;
    RETURN NULL;
  END
  \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_guard_protocol_activation()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
  BEGIN
    IF NEW.writer_protocol_floor<OLD.writer_protocol_floor THEN
      RAISE EXCEPTION 'writer_upgrade_required: the protocol floor cannot be lowered' USING ERRCODE='42501';
    END IF;
    IF NEW.writer_protocol_floor>OLD.writer_protocol_floor OR (NEW.skill_bundles_enabled AND NOT OLD.skill_bundles_enabled) THEN
      PERFORM gbrain_require_persistence_protocol(2);
      IF row_security_active('persistence_requests') OR row_security_active('persistence_effects') OR row_security_active('persistence_worktrees')
        OR row_security_active('persistence_source_bindings') OR row_security_active('sources') THEN
        RAISE EXCEPTION 'writer_coordinator_required: writer state is unreadable to this database role' USING ERRCODE='42501';
      END IF;
      IF COALESCE(current_setting('gbrain.writer_quiesced',true),'')<>'true' OR NOT NEW.enabled OR NEW.writer_protocol_floor<>2
        OR EXISTS (SELECT 1 FROM persistence_requests WHERE state IN ('queued','deferred','running','recovering') OR recovery IS NOT NULL)
        OR EXISTS (SELECT 1 FROM persistence_effects WHERE state='running' OR recovery IS NOT NULL)
        OR EXISTS (SELECT 1 FROM persistence_worktrees w WHERE EXISTS
          (SELECT 1 FROM persistence_source_bindings b JOIN sources s ON s.id=b.source_id AND s.incarnation=b.source_incarnation
            WHERE b.worktree_id=w.id AND NOT s.archived) AND (w.state<>'active' OR NOT EXISTS
          (SELECT 1 FROM persistence_writer_protocols p WHERE p.worktree_id=w.id AND p.host_id=w.owner_host_id
            AND p.owner_epoch=w.owner_epoch AND p.protocol_version=2))) THEN
        RAISE EXCEPTION 'writer_not_quiesced: drain and verify all canonical owners before activation' USING ERRCODE='42501';
      END IF;
    END IF;
    RETURN NEW;
  END \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_guard_request_protocol()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
  DECLARE target text; version integer; floor integer; active boolean; record jsonb;
  BEGIN
    IF TG_OP='DELETE' THEN target:=OLD.target_kind; version:=OLD.protocol_version;
    ELSE target:=NEW.target_kind; version:=NEW.protocol_version; END IF;
    SELECT writer_protocol_floor,skill_bundles_enabled INTO floor,active FROM persistence_brain WHERE singleton=1 FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'writer_coordinator_required: writer state is unreadable to this database role' USING ERRCODE='42501'; END IF;
    PERFORM gbrain_require_persistence_protocol(GREATEST(floor,version,CASE WHEN target='skill_bundle' THEN 2 ELSE 1 END));
    IF TG_OP='DELETE' THEN RETURN OLD; END IF;
    IF TG_OP='UPDATE' AND (NEW.target_kind<>OLD.target_kind OR NEW.protocol_version<>OLD.protocol_version) THEN
      RAISE EXCEPTION 'unsupported_mutation_protocol: a request target is immutable' USING ERRCODE='42501';
    END IF;
    IF NEW.operation IN ('put_skill','delete_skill','adopt_skillpack') AND target<>'skill_bundle' THEN
      RAISE EXCEPTION 'unsupported_mutation_protocol: skill operations require a typed target' USING ERRCODE='42501';
    END IF;
    IF target='skill_bundle' THEN
      IF version<>2 OR NEW.page_id IS NOT NULL OR NEW.worktree_id IS NULL THEN
        RAISE EXCEPTION 'unsupported_mutation_protocol: invalid skill target' USING ERRCODE='42501';
      END IF;
      IF TG_OP='INSERT' AND NOT active THEN
        RAISE EXCEPTION 'writer_not_quiesced: shared publication is disabled' USING ERRCODE='42501';
      END IF;
      IF (TG_OP='INSERT' OR (NEW.state='running' AND OLD.state IS DISTINCT FROM 'running')) AND NOT EXISTS (SELECT 1 FROM persistence_worktrees w JOIN persistence_writer_protocols p
        ON p.worktree_id=w.id AND p.host_id=w.owner_host_id AND p.owner_epoch=w.owner_epoch AND p.protocol_version=2
        WHERE w.id=NEW.worktree_id AND w.state='active') THEN
        RAISE EXCEPTION 'writer_not_quiesced: canonical owner capability must be revalidated' USING ERRCODE='42501';
      END IF;
    ELSIF version<>1 THEN
      RAISE EXCEPTION 'unsupported_mutation_protocol: invalid page target' USING ERRCODE='42501';
    END IF;
    record:=NEW.recovery;
    IF record IS NOT NULL AND ((target='page' AND record->>'version' IS DISTINCT FROM '1'
        AND NOT (record->>'version'='3' AND record->>'target'='pages' AND jsonb_typeof(record->'files')='array'))
      OR (target='skill_bundle' AND (record->>'version' IS DISTINCT FROM '2' OR record->>'target' IS DISTINCT FROM 'skill_bundle'
        OR jsonb_typeof(record->'files') IS DISTINCT FROM 'array'))) THEN
      RAISE EXCEPTION 'unsupported_mutation_protocol: recovery target mismatch' USING ERRCODE='42501';
    END IF;
    RETURN NEW;
  END \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_guard_retired_owner()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
    DECLARE
      host uuid;
    BEGIN
      IF TG_TABLE_NAME='persistence_worktrees' THEN host := NEW.owner_host_id;
      ELSIF TG_OP='INSERT' THEN host := NEW.admitter_host_id;
      ELSIF NEW.compacted THEN
        IF current_setting('gbrain.retired_text',true) IS DISTINCT FROM 'drop' THEN
          RAISE EXCEPTION 'owner_retired: the text of this write is kept for gbrain repair failed-writes' USING ERRCODE='55P03';
        END IF;
        RETURN NEW;
      ELSE host := COALESCE(NEW.consumer_host_id,(NEW.error_detail->'attempt'->>'consumer_host_id')::uuid);
      END IF;
      IF EXISTS (SELECT 1 FROM persistence_brain b WHERE host=ANY(b.retired_hosts)) THEN
        RAISE EXCEPTION 'owner_retired: this host no longer owns this brain' USING ERRCODE='42501';
      END IF;
      RETURN NEW;
    END \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_guard_skill_publication()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
  DECLARE permitted jsonb;
  BEGIN
    PERFORM gbrain_require_persistence_protocol(2);
    IF NOT EXISTS (SELECT 1 FROM persistence_brain WHERE singleton=1 AND enabled AND skill_bundles_enabled AND writer_protocol_floor=2) THEN
      RAISE EXCEPTION 'writer_not_quiesced: shared publication is disabled' USING ERRCODE='42501';
    END IF;
    BEGIN permitted:=COALESCE(NULLIF(current_setting('gbrain.write_sources',true),''),'[]')::jsonb;
    EXCEPTION WHEN OTHERS THEN permitted:='[]'::jsonb; END;
    IF jsonb_typeof(permitted)<>'array'
      OR (TG_OP<>'INSERT' AND NOT permitted @> jsonb_build_array(OLD.source_id))
      OR (TG_OP<>'DELETE' AND NOT permitted @> jsonb_build_array(NEW.source_id)) THEN
      RAISE EXCEPTION 'writer_coordinator_required: canonical skill writes require a coordinated source capability' USING ERRCODE='42501';
    END IF;
    IF TG_OP='DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_lease_shared_skill_delivery()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
  DECLARE item text; found_revision shared_skill_revisions%ROWTYPE; brain text;
  BEGIN
    SELECT brain_id::text INTO brain FROM persistence_brain WHERE singleton=1;
    FOR item IN SELECT value FROM jsonb_array_elements_text(NEW.revisions) ORDER BY value LOOP
      SELECT r.* INTO found_revision FROM shared_skill_revisions r
        WHERE r.revision::text=substring(item from '@([^@]+)\$')
          AND item=brain || '/' || r.source_id || '/' || r.source_incarnation::text || '/' || r.pack_id || '/' || r.name || '@' || r.revision::text
        FOR KEY SHARE;
      IF NOT FOUND THEN RAISE EXCEPTION 'revision_unavailable: delivery revision is no longer retained' USING ERRCODE='23503'; END IF;
      INSERT INTO shared_skill_revision_leases(lease_kind,lease_id,source_id,source_incarnation,pack_id,name,revision,principal_kind,principal_id,expires_at)
        VALUES('delivery',found_revision.revision,found_revision.source_id,found_revision.source_incarnation,found_revision.pack_id,found_revision.name,found_revision.revision,
          'application','delivery',LEAST(NEW.issued_at+interval '24 hours',now()+interval '24 hours'))
        ON CONFLICT(lease_kind,lease_id,source_id,source_incarnation,pack_id,name,revision)
          DO UPDATE SET expires_at=GREATEST(shared_skill_revision_leases.expires_at,excluded.expires_at);
    END LOOP;
    RETURN NEW;
  END \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_mark_derivation_scope_entry()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
DECLARE
  src TEXT;
  page INTEGER;
BEGIN
  IF pg_catalog.row_security_active('page_segment_derivation_purges') THEN
    IF EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['r']) AS needed(cmd) WHERE NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = 'page_segment_derivation_purges'::regclass::oid AND p.polpermissive AND p.polcmd::text IN ('*', needed.cmd)
          AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END))) THEN
      RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
        TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
        DETAIL=pg_catalog.jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state','page_segment_derivation_purges')::text,
        HINT='Give this database role a policy on page_segment_derivation_purges allowing SELECT on the rows of the sources it writes (docs/ENGINES.md#purge-and-withdrawal-guards), or connect as the table owner.';
    END IF;
  END IF;
  IF pg_catalog.row_security_active('page_segment_derivation_purge_pages') THEN
    IF EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['a']) AS needed(cmd) WHERE NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = 'page_segment_derivation_purge_pages'::regclass::oid AND p.polpermissive AND p.polcmd::text IN ('*', needed.cmd)
          AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END))) THEN
      RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
        TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
        DETAIL=pg_catalog.jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state','page_segment_derivation_purge_pages')::text,
        HINT='Give this database role a policy on page_segment_derivation_purge_pages allowing INSERT on the rows of the sources it writes (docs/ENGINES.md#purge-and-withdrawal-guards), or connect as the table owner.';
    END IF;
  END IF;
  IF TG_TABLE_NAME = 'pages' THEN
    src := NEW.source_id;
    page := NEW.id;
  ELSE
    src := OLD.source_id;
    page := OLD.page_id;
  END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('gbrain:derivation-scope:' || src, 0));
  INSERT INTO page_segment_derivation_purge_pages (request_id, page_id)
    SELECT x.request_id, page FROM page_segment_derivation_purges x WHERE x.source_id = src ON CONFLICT DO NOTHING;
  RETURN NULL;
END
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_note_writer()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
 SET lock_timeout TO '50ms'
AS \$function\$
DECLARE
  schema_name text := TG_TABLE_SCHEMA;
  app text := coalesce(current_setting('application_name', true), '');
  addr text := coalesce(host(inet_client_addr()), 'local');
  seen timestamptz;
  touched bigint;
BEGIN
  BEGIN
    -- Never wait for an evidence table: take its lock without waiting first, so a lock held by someone else (55P03) becomes a gap
    -- at once, before any statement could queue behind it and run into a caller's own statement timeout.
    EXECUTE format('LOCK TABLE %I.engine_writer_sessions IN ROW EXCLUSIVE MODE NOWAIT', schema_name);
    EXECUTE format('SELECT max(last_seen) FROM %I.engine_writer_sessions WHERE application_name = \$1 AND client_addr = \$2 AND backend_pid = \$3', schema_name)
      INTO seen USING app, addr, pg_backend_pid();
    IF seen IS NOT NULL AND seen > clock_timestamp() - interval '600 seconds' THEN RETURN NULL; END IF;
    IF seen IS NULL THEN
      EXECUTE format('INSERT INTO %I.engine_writer_sessions (application_name, client_addr, backend_pid, first_seen, last_seen) VALUES (\$1, \$2, \$3, clock_timestamp(), clock_timestamp())', schema_name)
        USING app, addr, pg_backend_pid();
    ELSE
      EXECUTE format('UPDATE %I.engine_writer_sessions SET last_seen = clock_timestamp() WHERE ctid IN (SELECT ctid FROM %I.engine_writer_sessions WHERE application_name = \$1 AND client_addr = \$2 AND backend_pid = \$3 FOR UPDATE SKIP LOCKED)', schema_name, schema_name)
        USING app, addr, pg_backend_pid();
      GET DIAGNOSTICS touched = ROW_COUNT;
      -- A row another transaction holds is skipped, never waited on; skipped means this write was not recorded, so it is a gap.
      IF touched = 0 THEN RAISE EXCEPTION 'writer session refresh skipped' USING ERRCODE = '55P03'; END IF;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    BEGIN
      EXECUTE format('LOCK TABLE %I.engine_writer_coverage_gaps IN ROW EXCLUSIVE MODE NOWAIT', schema_name);
      EXECUTE format('INSERT INTO %I.engine_writer_coverage_gaps (created_at, code, backend_pid) VALUES (clock_timestamp(), \$1, \$2)', schema_name) USING SQLSTATE, pg_backend_pid();
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'gbrain_note_writer: could not record a writer or a gap (%)', SQLSTATE;
    END;
  END;
  RETURN NULL;
END
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_owner_only_held()
 RETURNS boolean
 LANGUAGE sql
 STABLE PARALLEL SAFE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
  SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_description d WHERE d.objoid = 'public.owner_only_marks'::pg_catalog.regclass
    AND d.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.objsubid = 0 AND d.description = 'gbrain:owner_only_held (GST-3032): this brain has held owner-only data, so owner-only lineage stays guarded')
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_owner_only_hold()
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
BEGIN
  IF gbrain_owner_only_held() THEN
    RETURN;
  END IF;
  BEGIN
    COMMENT ON TABLE public.owner_only_marks IS 'gbrain:owner_only_held (GST-3032): this brain has held owner-only data, so owner-only lineage stays guarded';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'owner_only_marks_unwritable: this is the brain''s first owner-only data, and only the owner of owner_only_marks ('
        || pg_catalog.pg_get_userbyid((SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = 'public.owner_only_marks'::pg_catalog.regclass))
        || ') can record that owner-only lineage stays guarded from now on',
      HINT = 'Make this change once as that role; see docs/ENGINES.md#owner-only-delete-triggers.';
  END;
END
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_owner_only_lineage()
 RETURNS boolean
 LANGUAGE sql
 STABLE PARALLEL SAFE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
  SELECT EXISTS (SELECT 1 FROM sources s WHERE s.config->>'kind' IN ('imessage') OR s.config->>'owner_only' = 'true') OR EXISTS (SELECT 1 FROM pg_catalog.pg_description d WHERE d.objoid = 'public.owner_only_marks'::pg_catalog.regclass
    AND d.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.objsubid = 0 AND d.description = 'gbrain:owner_only_held (GST-3032): this brain has held owner-only data, so owner-only lineage stays guarded')
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_owner_only_lineage(p_table text, p_id bigint)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE PARALLEL SAFE COST 1
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
BEGIN
  IF p_id IS NULL THEN
    RETURN false;
  END IF;
  RETURN gbrain_owner_only_lineage(p_table, p_id, gbrain_owner_only_read_mode());
END
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_owner_only_lineage(p_table text, p_id bigint, p_mode text)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE PARALLEL SAFE COST 1
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
BEGIN
  IF p_id IS NULL THEN
    RETURN false;
  END IF;
  IF p_mode IS NULL OR p_mode NOT IN ('source', 'closed', 'exact') THEN
    RETURN true;
  END IF;
  IF p_mode <> 'exact' AND (
      EXISTS (SELECT 1 FROM derivation_inputs d WHERE d.derived_table = p_table AND d.derived_id = p_id::text)
      OR (p_table = 'pages' AND EXISTS (SELECT 1 FROM pages p WHERE p.id = p_id AND p.type IN ('concept', 'question')))) THEN
    RETURN true;
  END IF;
  IF p_mode <> 'exact' AND (
      (p_table = 'pages' AND EXISTS (SELECT 1 FROM pages p WHERE p.id = p_id AND NOT EXISTS (SELECT 1 FROM sources s WHERE s.id = p.source_id AND NOT coalesce((s.config->>'kind' IN ('imessage') OR s.config->>'owner_only' = 'true'), false))))
      OR (p_table = 'facts' AND EXISTS (SELECT 1 FROM facts f WHERE f.id = p_id AND NOT EXISTS (SELECT 1 FROM sources s WHERE s.id = f.source_id AND NOT coalesce((s.config->>'kind' IN ('imessage') OR s.config->>'owner_only' = 'true'), false))))) THEN
    RETURN true;
  END IF;
  IF p_mode = 'source' THEN
    RETURN false;
  END IF;
  RETURN gbrain_owner_only_lineage_strict(p_table, p_id);
END
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_owner_only_lineage_strict(p_table text, p_id bigint)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE PARALLEL SAFE COST 1
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
DECLARE
  owner_only TEXT[];
BEGIN
  IF p_id IS NULL THEN
    RETURN false;
  END IF;
  IF EXISTS (SELECT 1 FROM owner_only_marks m WHERE m.row_table = p_table AND m.row_id = p_id::text) THEN
    RETURN true;
  END IF;
  SELECT coalesce(array_agg(s.id), '{}') INTO owner_only FROM sources s WHERE s.config->>'kind' IN ('imessage') OR s.config->>'owner_only' = 'true';
  IF p_table = 'pages' THEN
    IF EXISTS (SELECT 1 FROM pages p WHERE p.id = p_id AND p.source_id = ANY(owner_only)) THEN
      RETURN true;
    END IF;
    IF EXISTS (SELECT 1 FROM pages p JOIN links l ON l.from_page_id = p.id JOIN pages i ON i.id = l.to_page_id
        WHERE p.id = p_id AND p.type IN ('concept', 'question') AND l.link_source = 'concept-provenance'
          AND l.link_type = 'synthesized_from' AND i.source_id = ANY(owner_only)) THEN
      RETURN true;
    END IF;
  ELSIF p_table = 'facts' THEN
    IF EXISTS (SELECT 1 FROM facts f WHERE f.id = p_id AND f.source_id = ANY(owner_only)) THEN
      RETURN true;
    END IF;
  END IF;
  RETURN EXISTS (WITH RECURSIVE up(t, id) AS (
      SELECT d.input_table, d.input_id FROM derivation_inputs d WHERE d.derived_table = p_table AND d.derived_id = p_id::text
      UNION SELECT d.input_table, d.input_id FROM derivation_inputs d JOIN up ON d.derived_table = up.t AND d.derived_id = up.id)
    SELECT 1 FROM up WHERE EXISTS (SELECT 1 FROM owner_only_marks m WHERE m.row_table = up.t AND m.row_id = up.id) OR (up.id ~ '^[0-9]{1,18}\$' AND (
      (up.t = 'pages' AND EXISTS (SELECT 1 FROM pages ip WHERE ip.id = up.id::bigint AND ip.source_id = ANY(owner_only)))
      OR (up.t = 'facts' AND EXISTS (SELECT 1 FROM facts f WHERE f.id = up.id::bigint AND f.source_id = ANY(owner_only)))
      OR (up.t = 'takes' AND EXISTS (SELECT 1 FROM takes tk JOIN pages tp ON tp.id = tk.page_id WHERE tk.id = up.id::bigint AND tp.source_id = ANY(owner_only)))
      OR (up.t = 'timeline_entries' AND EXISTS (SELECT 1 FROM timeline_entries te JOIN pages tep ON tep.id = te.page_id WHERE te.id = up.id::bigint AND tep.source_id = ANY(owner_only))))));
END
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_owner_only_mark_derived(p_table text, p_ids bigint[])
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
BEGIN
  IF pg_catalog.row_security_active('sources') OR pg_catalog.row_security_active('facts') OR pg_catalog.row_security_active('derivation_inputs') OR pg_catalog.row_security_active('links') OR pg_catalog.row_security_active('pages') OR pg_catalog.row_security_active('takes') OR pg_catalog.row_security_active('timeline_entries') THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'owner_only_lineage_unreadable: this row is owner-only, and row-level security limits this role''s reads of the rows derived from it, so they cannot all be marked owner-only before it goes',
      HINT = 'Delete it as the table owner (without FORCE ROW LEVEL SECURITY) or a role with BYPASSRLS; see docs/ENGINES.md#owner-only-delete-triggers.';
  END IF;
  IF gbrain_owner_only_marks_denied('r') OR gbrain_owner_only_marks_denied('a') THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'owner_only_marks_unwritable: this brain holds owner-only data, and this database role ('
        || current_user || ') cannot read and add owner_only_marks, so deleting this row could leave a row derived from owner-only data unmarked',
      HINT = 'As the table owner run GRANT SELECT, INSERT ON public.owner_only_marks TO ' || pg_catalog.quote_ident(current_user)
        || ' and the CREATE POLICY statements gbrain doctor prints (owner_only_marks_triggers); see docs/ENGINES.md#owner-only-delete-triggers.';
  END IF;
  PERFORM gbrain_owner_only_hold();
  IF p_ids IS NULL OR pg_catalog.cardinality(p_ids) = 0 THEN
    RETURN;
  END IF;
  WITH RECURSIVE seed(t, id) AS (
      SELECT p_table, x::text FROM unnest(p_ids) x
      UNION ALL SELECT 'takes', tk.id::text FROM takes tk WHERE p_table = 'pages' AND tk.page_id = ANY(p_ids)
      UNION ALL SELECT 'timeline_entries', te.id::text FROM timeline_entries te WHERE p_table = 'pages' AND te.page_id = ANY(p_ids)),
    down(t, id) AS (
      SELECT d.derived_table, d.derived_id FROM derivation_inputs d JOIN seed s ON d.input_table = s.t AND d.input_id = s.id
      UNION SELECT d.derived_table, d.derived_id FROM derivation_inputs d JOIN down ON d.input_table = down.t AND d.input_id = down.id),
    concepts(t, id) AS (
      SELECT 'pages', p.id::text FROM links l JOIN pages p ON p.id = l.from_page_id
      WHERE p_table = 'pages' AND l.to_page_id = ANY(p_ids) AND p.type IN ('concept', 'question')
        AND l.link_source = 'concept-provenance' AND l.link_type = 'synthesized_from')
  INSERT INTO owner_only_marks (row_table, row_id)
  SELECT t, id FROM seed UNION SELECT t, id FROM down UNION SELECT t, id FROM concepts
  ON CONFLICT DO NOTHING;
END
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_owner_only_marks_denied(p_cmd text)
 RETURNS boolean
 LANGUAGE sql
 STABLE PARALLEL SAFE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
  SELECT NOT gbrain_owner_only_reads_complete('public.owner_only_marks', p_cmd)
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_owner_only_read_mode()
 RETURNS text
 LANGUAGE plpgsql
 STABLE PARALLEL SAFE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
BEGIN
  IF NOT (pg_catalog.has_table_privilege('public.sources', 'SELECT') AND pg_catalog.has_table_privilege('public.facts', 'SELECT') AND pg_catalog.has_table_privilege('public.derivation_inputs', 'SELECT') AND pg_catalog.has_table_privilege('public.links', 'SELECT') AND pg_catalog.has_table_privilege('public.pages', 'SELECT') AND pg_catalog.has_table_privilege('public.takes', 'SELECT') AND pg_catalog.has_table_privilege('public.timeline_entries', 'SELECT')) THEN
    RETURN 'all';
  END IF;
  IF NOT gbrain_owner_only_reads_complete('public.derivation_inputs', 'r') THEN
    RETURN 'all';
  END IF;
  IF gbrain_owner_only_marks_denied('r') THEN
    RETURN 'source';
  END IF;
  IF NOT (gbrain_owner_only_reads_complete('public.sources', 'r') AND gbrain_owner_only_reads_complete('public.facts', 'r') AND gbrain_owner_only_reads_complete('public.links', 'r') AND gbrain_owner_only_reads_complete('public.pages', 'r') AND gbrain_owner_only_reads_complete('public.takes', 'r') AND gbrain_owner_only_reads_complete('public.timeline_entries', 'r')) THEN
    RETURN 'closed';
  END IF;
  IF EXISTS (SELECT 1 FROM owner_only_marks m WHERE m.row_table = '*') THEN
    RETURN 'closed';
  END IF;
  RETURN 'exact';
END
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_owner_only_reads_complete(p_rel regclass, p_cmd text)
 RETURNS boolean
 LANGUAGE sql
 STABLE PARALLEL SAFE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
  SELECT pg_catalog.has_table_privilege(p_rel, CASE p_cmd WHEN 'a' THEN 'INSERT' ELSE 'SELECT' END)
    AND (NOT pg_catalog.row_security_active(p_rel) OR (
      EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = p_rel AND p.polpermissive AND p.polcmd::text IN ('*', p_cmd)
        AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE r.id = 0::oid OR pg_catalog.pg_has_role(r.id, 'USAGE'))
        AND pg_catalog.pg_get_expr(CASE p_cmd WHEN 'a' THEN coalesce(p.polwithcheck, p.polqual) ELSE p.polqual END, p.polrelid) = 'true')
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = p_rel AND NOT p.polpermissive AND p.polcmd::text IN ('*', p_cmd)
        AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE r.id = 0::oid OR pg_catalog.pg_has_role(r.id, 'USAGE')))))
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_owner_only_row_deleted()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
DECLARE
  owner_only boolean;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_description d WHERE d.objoid = 'public.owner_only_marks'::pg_catalog.regclass
    AND d.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.objsubid = 0 AND d.description = 'gbrain:owner_only_held (GST-3032): this brain has held owner-only data, so owner-only lineage stays guarded') AND NOT EXISTS (SELECT 1 FROM sources s WHERE s.config->>'kind' IN ('imessage') OR s.config->>'owner_only' = 'true') THEN
    RETURN OLD;
  END IF;
  IF gbrain_owner_only_marks_denied('r') THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'owner_only_marks_unwritable: this brain holds owner-only data, and this database role ('
        || current_user || ') cannot read and add owner_only_marks, so deleting this row could leave a row derived from owner-only data unmarked',
      HINT = 'As the table owner run GRANT SELECT, INSERT ON public.owner_only_marks TO ' || pg_catalog.quote_ident(current_user)
        || ' and the CREATE POLICY statements gbrain doctor prints (owner_only_marks_triggers); see docs/ENGINES.md#owner-only-delete-triggers.';
  END IF;
  IF TG_TABLE_NAME IN ('pages', 'facts') THEN
    owner_only := gbrain_owner_only_lineage_strict(TG_TABLE_NAME::text, OLD.id);
  ELSE
    owner_only := gbrain_owner_only_lineage_strict(TG_TABLE_NAME::text, OLD.id) OR gbrain_owner_only_lineage_strict('pages', OLD.page_id);
  END IF;
  IF owner_only THEN
    PERFORM gbrain_owner_only_mark_derived(TG_TABLE_NAME::text, ARRAY[OLD.id]);
  ELSIF pg_catalog.row_security_active('sources') OR pg_catalog.row_security_active('facts') OR pg_catalog.row_security_active('derivation_inputs') OR pg_catalog.row_security_active('links') OR pg_catalog.row_security_active('pages') OR pg_catalog.row_security_active('takes') OR pg_catalog.row_security_active('timeline_entries') THEN
    IF gbrain_owner_only_marks_denied('a') THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'owner_only_marks_unwritable: this brain holds owner-only data, and this database role ('
        || current_user || ') cannot read and add owner_only_marks, so deleting this row could leave a row derived from owner-only data unmarked',
      HINT = 'As the table owner run GRANT SELECT, INSERT ON public.owner_only_marks TO ' || pg_catalog.quote_ident(current_user)
        || ' and the CREATE POLICY statements gbrain doctor prints (owner_only_marks_triggers); see docs/ENGINES.md#owner-only-delete-triggers.';
    END IF;
    PERFORM gbrain_owner_only_hold();
    INSERT INTO owner_only_marks (row_table, row_id) VALUES ('*', 'row_security') ON CONFLICT DO NOTHING;
  END IF;
  RETURN OLD;
END
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_owner_only_source_changed()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.config->>'kind' IN ('imessage') OR OLD.config->>'owner_only' = 'true' THEN
      PERFORM gbrain_owner_only_mark_derived('pages', ARRAY(SELECT p.id FROM pages p WHERE p.source_id = OLD.id));
      PERFORM gbrain_owner_only_mark_derived('facts', ARRAY(SELECT f.id FROM facts f WHERE f.source_id = OLD.id));
    END IF;
    RETURN OLD;
  END IF;
  IF NEW.config->>'kind' IN ('imessage') OR NEW.config->>'owner_only' = 'true' THEN
    PERFORM gbrain_owner_only_hold();
  END IF;
  RETURN NEW;
END
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_preserve_fact_withdrawal()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
    DECLARE withdrawn TIMESTAMPTZ;
    BEGIN
      IF NEW.expired_at IS NULL THEN
        IF pg_catalog.row_security_active('fact_withdrawals') THEN
          IF EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['r']) AS needed(cmd) WHERE NOT EXISTS (
              SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = 'fact_withdrawals'::regclass::oid AND p.polpermissive AND p.polcmd::text IN ('*', needed.cmd)
                AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END))) THEN
            RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
              TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
              DETAIL=pg_catalog.jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state','fact_withdrawals')::text,
              HINT='Give this database role a policy on fact_withdrawals allowing SELECT on the rows of the sources it writes (docs/ENGINES.md#purge-and-withdrawal-guards), or connect as the table owner.';
          END IF;
        END IF;
        -- Serializes insertion with source-locked withdrawal, including a
        -- concurrent reimport. Ordinary row locks work on both engines.
        PERFORM id FROM sources WHERE id = NEW.source_id FOR SHARE;
        SELECT min(w.withdrawn_at) INTO withdrawn FROM fact_withdrawals w
          WHERE w.source_id = NEW.source_id AND w.visibility = NEW.visibility AND (CASE WHEN starts_with(COALESCE(NEW.source_markdown_slug, ''), 'memory/members/') THEN w.subject = NEW.source_markdown_slug
    ELSE (w.subject = '*' OR w.subject = COALESCE(NEW.entity_slug, '*') OR (COALESCE(strpos(NEW.entity_slug, '/') = 0 AND NOT EXISTS (SELECT 1 FROM pages unbacked_page
    WHERE unbacked_page.source_id = NEW.source_id AND unbacked_page.slug = NEW.entity_slug AND unbacked_page.deleted_at IS NULL), false) AND NOT (starts_with(w.subject, 'memory/members/') OR w.subject = 'memory/scope')) OR ((starts_with(COALESCE(NEW.source_markdown_slug, ''), 'memory/members/') OR COALESCE(NEW.source_markdown_slug, '') = 'memory/scope') AND w.subject = NEW.source_markdown_slug)) END)
            AND w.fact_hash IN (gbrain_fact_fingerprint(NEW.fact), gbrain_fact_fingerprint_v1(NEW.fact));
        IF withdrawn IS NOT NULL THEN
          NEW.expired_at := withdrawn;
          NEW.valid_until := LEAST(COALESCE(NEW.valid_until, withdrawn), withdrawn);
        END IF;
      END IF;
      RETURN NEW;
    END
    \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_queue_page_projection()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
    DECLARE incarnation UUID;
    BEGIN
      IF pg_catalog.row_security_active('sources') THEN
        IF EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['r']) AS needed(cmd) WHERE NOT EXISTS (
            SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = 'sources'::regclass::oid AND p.polpermissive AND p.polcmd::text IN ('*', needed.cmd)
              AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END))) THEN
          RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
            TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
            DETAIL=pg_catalog.jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state','sources')::text;
        END IF;
      END IF;
      IF TG_OP='DELETE' THEN
        IF pg_catalog.row_security_active('page_projection_jobs') THEN
          IF EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['r','d']) AS needed(cmd) WHERE NOT EXISTS (
              SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = 'page_projection_jobs'::regclass::oid AND p.polpermissive AND p.polcmd::text IN ('*', needed.cmd)
                AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END))) THEN
            RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
              TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
              DETAIL=pg_catalog.jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state','page_projection_jobs')::text;
          END IF;
        END IF;
        DELETE FROM page_projection_jobs j USING sources s
          WHERE s.id=OLD.source_id AND j.source_incarnation=s.incarnation AND j.slug=OLD.slug;
        RETURN NULL;
      END IF;
      IF TG_OP='UPDATE' AND (OLD.source_id,OLD.slug) IS DISTINCT FROM (NEW.source_id,NEW.slug) THEN
        IF pg_catalog.row_security_active('page_projection_jobs') THEN
          IF EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['r','d']) AS needed(cmd) WHERE NOT EXISTS (
              SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = 'page_projection_jobs'::regclass::oid AND p.polpermissive AND p.polcmd::text IN ('*', needed.cmd)
                AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END))) THEN
            RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
              TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
              DETAIL=pg_catalog.jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state','page_projection_jobs')::text;
          END IF;
        END IF;
        DELETE FROM page_projection_jobs j USING sources s
          WHERE s.id=OLD.source_id AND j.source_incarnation=s.incarnation AND j.slug=OLD.slug;
      END IF;
      SELECT s.incarnation INTO incarnation FROM sources s WHERE s.id=NEW.source_id;
      IF NEW.deleted_at IS NOT NULL OR NEW.text_projection_revision=NEW.knowledge_revision THEN
        IF pg_catalog.row_security_active('page_projection_jobs') THEN
          IF EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['r','d']) AS needed(cmd) WHERE NOT EXISTS (
              SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = 'page_projection_jobs'::regclass::oid AND p.polpermissive AND p.polcmd::text IN ('*', needed.cmd)
                AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END))) THEN
            RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
              TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
              DETAIL=pg_catalog.jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state','page_projection_jobs')::text;
          END IF;
        END IF;
        DELETE FROM page_projection_jobs j WHERE j.source_incarnation=incarnation AND j.slug=NEW.slug;
      ELSIF TG_OP='INSERT' OR NEW.knowledge_revision IS DISTINCT FROM OLD.knowledge_revision THEN
        IF pg_catalog.row_security_active('page_projection_jobs') THEN
          IF EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['r','a','w']) AS needed(cmd) WHERE NOT EXISTS (
              SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = 'page_projection_jobs'::regclass::oid AND p.polpermissive AND p.polcmd::text IN ('*', needed.cmd)
                AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END))) THEN
            RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
              TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
              DETAIL=pg_catalog.jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state','page_projection_jobs')::text;
          END IF;
        END IF;
        INSERT INTO page_projection_jobs(source_incarnation,slug,revision,reason)
          VALUES (incarnation,NEW.slug,NEW.knowledge_revision,'canonical_change')
          ON CONFLICT(source_incarnation,slug) DO UPDATE SET revision=EXCLUDED.revision,reason=EXCLUDED.reason,updated_at=now();
      END IF;
      RETURN NULL;
    END \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_refuse_older_writer()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
    BEGIN
      IF COALESCE(current_setting('gbrain.retired_owner_aware',true),'')='1' THEN RETURN NULL; END IF;
      IF EXISTS (SELECT 1 FROM persistence_brain WHERE retired_hosts<>'{}') THEN
        RAISE EXCEPTION 'owner_retired: this brain moved to another machine, and this gbrain is too old to write to it. Update gbrain on this computer; until then it can only read' USING ERRCODE='42501';
      END IF;
      RETURN NULL;
    END \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_refuse_purged_fact()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
  BEGIN
    IF pg_catalog.row_security_active('fact_purges') THEN
      IF EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['r']) AS needed(cmd) WHERE NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = 'fact_purges'::regclass::oid AND p.polpermissive AND p.polcmd::text IN ('*', needed.cmd)
            AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END))) THEN
        RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
          TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
          DETAIL=pg_catalog.jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state','fact_purges')::text,
          HINT='Give this database role a policy on fact_purges allowing SELECT on the rows of the sources it writes (docs/ENGINES.md#purge-and-withdrawal-guards), or connect as the table owner.';
      END IF;
    END IF;
    PERFORM id FROM sources WHERE id = NEW.source_id FOR SHARE;
    IF EXISTS (SELECT 1 FROM fact_purges
      WHERE source_id = NEW.source_id AND visibility = NEW.visibility
        AND (subject = '*' OR subject = NEW.entity_slug OR COALESCE(strpos(NEW.entity_slug, '/') = 0 AND NOT EXISTS (SELECT 1 FROM pages unbacked_page
    WHERE unbacked_page.source_id = NEW.source_id AND unbacked_page.slug = NEW.entity_slug AND unbacked_page.deleted_at IS NULL), false))
        AND fact_hash = gbrain_fact_fingerprint(NEW.fact)) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001',
        MESSAGE = 'purged_content: this claim was purged from this source and cannot be saved again',
        DETAIL = json_build_object('table', 'facts', 'hash8', left(gbrain_fact_fingerprint(NEW.fact), 8))::text;
    END IF;
    RETURN NEW;
  END
  \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_refuse_purged_page()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
  BEGIN
    -- No column list on the trigger: a column-scoped trigger would pin pages.source_id and content_hash.
    IF NEW.content_hash IS NOT NULL
      AND (TG_OP = 'INSERT' OR NEW.content_hash IS DISTINCT FROM OLD.content_hash OR NEW.source_id IS DISTINCT FROM OLD.source_id) THEN
      IF pg_catalog.row_security_active('page_purges') THEN
        IF EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['r']) AS needed(cmd) WHERE NOT EXISTS (
            SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = 'page_purges'::regclass::oid AND p.polpermissive AND p.polcmd::text IN ('*', needed.cmd)
              AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END))) THEN
          RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
            TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
            DETAIL=pg_catalog.jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state','page_purges')::text,
            HINT='Give this database role a policy on page_purges allowing SELECT on the rows of the sources it writes (docs/ENGINES.md#purge-and-withdrawal-guards), or connect as the table owner.';
        END IF;
      END IF;
      IF EXISTS (SELECT 1 FROM page_purges WHERE source_id = NEW.source_id AND content_hash = NEW.content_hash) THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001',
          MESSAGE = 'purged_content: this page content was purged from this source and cannot be saved again',
          DETAIL = json_build_object('table', 'pages', 'hash8', left(NEW.content_hash, 8))::text;
      END IF;
    END IF;
    RETURN NEW;
  END
  \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_refuse_purged_take()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
  DECLARE src TEXT; subj TEXT;
  BEGIN
    IF pg_catalog.row_security_active('pages') THEN
      IF EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['r']) AS needed(cmd) WHERE NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = 'pages'::regclass::oid AND p.polpermissive AND p.polcmd::text IN ('*', needed.cmd)
            AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END))) THEN
        RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
          TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
          DETAIL=pg_catalog.jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state','pages')::text,
          HINT='Give this database role a policy on pages allowing SELECT on the rows of the sources it writes (docs/ENGINES.md#purge-and-withdrawal-guards), or connect as the table owner.';
      END IF;
    END IF;
    IF pg_catalog.row_security_active('take_purges') THEN
      IF EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['r']) AS needed(cmd) WHERE NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = 'take_purges'::regclass::oid AND p.polpermissive AND p.polcmd::text IN ('*', needed.cmd)
            AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END))) THEN
        RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
          TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
          DETAIL=pg_catalog.jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state','take_purges')::text,
          HINT='Give this database role a policy on take_purges allowing SELECT on the rows of the sources it writes (docs/ENGINES.md#purge-and-withdrawal-guards), or connect as the table owner.';
      END IF;
    END IF;
    SELECT p.source_id, p.slug INTO src, subj FROM pages p WHERE p.id = NEW.page_id;
    IF src IS NOT NULL AND EXISTS (SELECT 1 FROM take_purges
      WHERE source_id = src AND (subject = '*' OR subject = subj)
        AND claim_hash = gbrain_fact_fingerprint(NEW.claim)) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001',
        MESSAGE = 'purged_content: this take claim was purged from this source and cannot be saved again',
        DETAIL = json_build_object('table', 'takes', 'hash8', left(gbrain_fact_fingerprint(NEW.claim), 8))::text;
    END IF;
    RETURN NEW;
  END
  \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_refuse_purging_derivation()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
BEGIN
  IF pg_catalog.row_security_active('page_segment_derivation_purges') THEN
    IF EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['r']) AS needed(cmd) WHERE NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = 'page_segment_derivation_purges'::regclass::oid AND p.polpermissive AND p.polcmd::text IN ('*', needed.cmd)
          AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END))) THEN
      RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
        TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
        DETAIL=pg_catalog.jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state','page_segment_derivation_purges')::text,
        HINT='Give this database role a policy on page_segment_derivation_purges allowing SELECT on the rows of the sources it writes (docs/ENGINES.md#purge-and-withdrawal-guards), or connect as the table owner.';
    END IF;
  END IF;
  IF pg_catalog.row_security_active('pages') THEN
    IF EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['r']) AS needed(cmd) WHERE NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = 'pages'::regclass::oid AND p.polpermissive AND p.polcmd::text IN ('*', needed.cmd)
          AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END))) THEN
      RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
        TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
        DETAIL=pg_catalog.jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state','pages')::text,
        HINT='Give this database role a policy on pages allowing SELECT on the rows of the sources it writes (docs/ENGINES.md#purge-and-withdrawal-guards), or connect as the table owner.';
    END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM page_segment_derivation_purges x JOIN pages p ON p.source_id = x.source_id
    WHERE p.id = NEW.page_id AND (NEW.page_id = ANY(x.page_ids::int[]) OR p.deleted_at IS NOT NULL OR NOT EXISTS (SELECT 1 FROM page_body_manifest m
    WHERE m.page_id = NEW.page_id AND m.occurrence_id = NEW.occurrence_id AND m.gen_to IS NULL AND m.staging_id IS NULL AND m.sha256 = NEW.segment_sha256))
      AND CASE WHEN replace(translate(lower(COALESCE(NEW.output::text, '') || ' ' || COALESCE(NEW.receipt::text, '')), 'ς', 'σ'), 'i̇', 'i') LIKE ANY (x.patterns::text[]) THEN EXISTS (SELECT 1 FROM (VALUES (NEW.output), (NEW.receipt)) doc(j),
    LATERAL (SELECT jsonb_path_query(doc.j, 'strict \$.** ? (@.type() == "string")') #>> '{}' AS t
      UNION ALL SELECT jsonb_path_query(doc.j, 'strict \$.** ? (@.type() == "object").keyvalue().key') #>> '{}') s
    WHERE CASE WHEN replace(translate(lower(s.t), 'ς', 'σ'), 'i̇', 'i') LIKE ANY (x.patterns::text[]) THEN EXISTS (SELECT 1 FROM unnest(x.needles::text[]) k(n)
      WHERE strpos(' ' || replace(translate(gbrain_fact_normalize(s.t), 'ς', 'σ'), 'i̇', 'i') || ' ', k.n) > 0) ELSE false END) ELSE false END) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END
\$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_release_refresh_barrier()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
    BEGIN
      NEW.released_at := COALESCE(NEW.released_at, now());
      RETURN NEW;
    END \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_require_managed_writer()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
DECLARE managed boolean; strict_count integer; seen integer; git boolean; unreadable text; target_source text; old_source text; row_data jsonb; old_data jsonb; allowed jsonb;
BEGIN
  -- #7636: init always writes the singleton, so a missing row means this role cannot read it (RLS), never "unmanaged".
  SELECT enabled INTO managed FROM persistence_brain WHERE singleton=1;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
      TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
      DETAIL=jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state','persistence_brain')::text;
  END IF;
  IF NOT managed THEN
    IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
  END IF;
  IF TG_TABLE_NAME='page_segment_texts' THEN
    -- Only the source decides; the segment body (up to 1 MiB of bytea) never becomes JSON.
    IF TG_OP='DELETE' THEN row_data := jsonb_build_object('source_id',OLD.source_id); ELSE row_data := jsonb_build_object('source_id',NEW.source_id); END IF;
    IF TG_OP='UPDATE' THEN old_data := jsonb_build_object('source_id',OLD.source_id); END IF;
  ELSE
    row_data := CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
    IF TG_OP='UPDATE' THEN old_data := to_jsonb(OLD); END IF;
  END IF;
  IF TG_TABLE_NAME='pages' AND TG_OP='UPDATE' THEN
    IF (NEW.source_id,NEW.slug,NEW.type,NEW.page_kind,NEW.title,NEW.compiled_truth,NEW.timeline,NEW.frontmatter,NEW.deleted_at,NEW.knowledge_revision)
      IS NOT DISTINCT FROM
       (OLD.source_id,OLD.slug,OLD.type,OLD.page_kind,OLD.title,OLD.compiled_truth,OLD.timeline,OLD.frontmatter,OLD.deleted_at,OLD.knowledge_revision)
      -- The trust tier is guarded content (trust/schema.ts); read by key so brains before the column keep working.
      AND row_data->'trust_tier' IS NOT DISTINCT FROM old_data->'trust_tier'
      -- A segmented page's body identity (page-body/schema.ts); read by key for brains before the column.
      AND row_data->'body_generation' IS NOT DISTINCT FROM old_data->'body_generation' THEN RETURN NEW; END IF;
  ELSIF TG_TABLE_NAME='sources' THEN
    IF TG_OP='UPDATE' AND (NEW.id,NEW.incarnation,NEW.local_path,NEW.archived)
      IS NOT DISTINCT FROM (OLD.id,OLD.incarnation,OLD.local_path,OLD.archived) THEN
      IF (NEW.last_commit,NEW.last_sync_at,NEW.newest_content_at)
        IS NOT DISTINCT FROM (OLD.last_commit,OLD.last_sync_at,OLD.newest_content_at) THEN RETURN NEW; END IF;
      allowed := COALESCE(NULLIF(current_setting('gbrain.write_sources',true),''),'[]')::jsonb;
      IF NOT (allowed ? NEW.id) THEN
        RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: source checkpoints require canonical owner publication',
          TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:checkpoint',
          DETAIL=jsonb_build_object('op',TG_OP,'relationship','checkpoint_outside_owner','target_source',NEW.id,'old_source',OLD.id,'allowed',allowed)::text;
      END IF;
      RETURN NEW;
    END IF;
    IF COALESCE(current_setting('gbrain.topology_change',true),'') <> 'on' THEN
      RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: source topology must be drained and changed through writer administration',
        TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:topology',
        DETAIL=jsonb_build_object('op',TG_OP,'relationship','topology_outside_administration','target_source',row_data->>'id','old_source',old_data->>'id')::text;
    END IF;
    IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
  ELSIF TG_TABLE_NAME IN ('facts','takes') AND TG_OP='UPDATE' THEN
    row_data := row_data - ARRAY['embedding_model','embedded_text_hash','write_origin'] - ARRAY['write_request_id','write_principal_kind','write_principal_id','last_write_request_id','last_write_principal_kind','last_write_principal_id','last_written_at'];
    old_data := old_data - ARRAY['embedding_model','embedded_text_hash','write_origin'] - ARRAY['write_request_id','write_principal_kind','write_principal_id','last_write_request_id','last_write_principal_kind','last_write_principal_id','last_written_at'];
    -- Embedding completion, retrieval telemetry, write attribution
    -- (attribution-schema.ts; a journal backfill fills it) and the write origin
    -- record are physical projections. The trust tier is not: it stays guarded.
    IF (row_data - ARRAY['embedding','embedded_at','last_retrieved_at','retrieval_count','updated_at'])
      = (old_data - ARRAY['embedding','embedded_at','last_retrieved_at','retrieval_count','updated_at']) THEN RETURN NEW; END IF;
  END IF;
  IF TG_TABLE_NAME NOT IN ('tags','timeline_entries','takes') THEN
    target_source := row_data->>'source_id'; old_source := old_data->>'source_id';
  END IF;
  IF target_source IS NULL THEN
    SELECT source_id INTO target_source FROM pages WHERE id=(row_data->>'page_id')::integer;
    IF NOT FOUND AND row_security_active('pages') THEN unreadable := 'pages'; END IF;
  END IF;
  IF TG_OP='UPDATE' AND old_source IS NULL THEN
    SELECT source_id INTO old_source FROM pages WHERE id=(old_data->>'page_id')::integer;
    IF NOT FOUND AND row_security_active('pages') THEN unreadable := 'pages'; END IF;
  END IF;
  -- A page row-level security hides is not a deleted parent (a cascade runs as the table owner, outside RLS).
  IF unreadable IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
      TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
      DETAIL=jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state',unreadable)::text;
  END IF;
  -- Cascaded projection removal after the already-guarded parent deletion.
  IF target_source IS NULL AND TG_OP='DELETE' THEN RETURN OLD; END IF;
  allowed := COALESCE(NULLIF(current_setting('gbrain.write_sources',true),''),'[]')::jsonb;
  IF target_source IS NULL OR NOT (allowed ? target_source) OR (old_source IS NOT NULL AND NOT (allowed ? old_source)) THEN
    RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: canonical writer must use the persistence coordinator',
      TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:allowlist',
      DETAIL=jsonb_build_object('op',TG_OP,'relationship',CASE WHEN target_source IS NULL THEN 'missing_source'
        WHEN NOT (allowed ? target_source) THEN 'different_source' ELSE 'old_source_outside' END,
        'target_source',target_source,'old_source',old_source,'allowed',allowed)::text;
  END IF;
  -- G7a (git-canonical-schema.ts): a git-canonical source takes rows only from a writer that declares the git protocol.
  IF COALESCE(current_setting('gbrain.git_protocol',true),'') <> '1' THEN
    SELECT strict_sources INTO strict_count FROM git_canonical_brain WHERE singleton=1;
    IF NOT FOUND THEN unreadable := 'git_canonical_brain';
    ELSIF strict_count>0 THEN
      SELECT count(*), COALESCE(bool_or(config->>'canonical'='git'),false) INTO seen, git FROM sources WHERE id IN (target_source, old_source);
      IF seen < (CASE WHEN old_source IS NULL OR old_source=target_source THEN 1 ELSE 2 END) AND row_security_active('sources') THEN
        unreadable := 'sources';
      ELSIF git THEN
        RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='git_protocol_required: this source is git-canonical and the writer does not declare the git protocol',
          TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='git_canonical_fence:mutation',
          DETAIL=jsonb_build_object('op',TG_OP,'target_source',target_source,'old_source',old_source)::text;
      END IF;
    END IF;
    IF unreadable IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
        TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
        DETAIL=jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state',unreadable)::text;
    END IF;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_require_persistence_protocol(required integer)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
  BEGIN
    IF required >= 2 AND COALESCE(current_setting('gbrain.persistence_protocol',true),'') <> '2' THEN
      RAISE EXCEPTION 'writer_upgrade_required: this mutation requires persistence protocol 2' USING ERRCODE='42501';
    END IF;
  END \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_snapshot_version_trust()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
BEGIN
  IF COALESCE(current_setting('gbrain.write_trust_backfill', true), '') = 'on' AND NEW.trust_tier IS NOT NULL THEN RETURN NEW; END IF;
  IF pg_catalog.row_security_active('pages') THEN
    IF EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['r']) AS needed(cmd) WHERE NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = 'pages'::regclass::oid AND p.polpermissive AND p.polcmd::text IN ('*', needed.cmd)
          AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END))) THEN
      RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
        TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
        DETAIL=pg_catalog.jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state','pages')::text;
    END IF;
  END IF;
  SELECT p.trust_tier, p.write_origin INTO NEW.trust_tier, NEW.write_origin FROM pages p WHERE p.id = NEW.page_id;
  RETURN NEW;
END \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_stamp_revision_attribution()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
DECLARE req uuid; principal_kind text; principal_id text;
BEGIN
    req := NULLIF(current_setting('gbrain.write_request', true), '')::uuid;
    principal_kind := NULLIF(current_setting('gbrain.write_principal_kind', true), '');
    principal_id := NULLIF(current_setting('gbrain.write_principal_id', true), '');
  IF TG_OP = 'INSERT' THEN
    IF principal_kind IS NOT NULL THEN
      NEW.revision_write_request_id := req; NEW.revision_principal_kind := principal_kind; NEW.revision_principal_id := principal_id;
    END IF;
  ELSIF NEW.knowledge_revision IS DISTINCT FROM OLD.knowledge_revision THEN
    NEW.revision_write_request_id := req; NEW.revision_principal_kind := principal_kind; NEW.revision_principal_id := principal_id;
  ELSIF (OLD.revision_write_request_id, OLD.revision_principal_kind, OLD.revision_principal_id) IS DISTINCT FROM (NULL::uuid, NULL::text, NULL::text) THEN
    NEW.revision_write_request_id := OLD.revision_write_request_id; NEW.revision_principal_kind := OLD.revision_principal_kind;
    NEW.revision_principal_id := OLD.revision_principal_id;
  END IF;
  RETURN NEW;
END \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_stamp_trust_tier()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
DECLARE writer text; origin_text text; promo text; backfill boolean; keep boolean; changed boolean; effective text; guest boolean := false; guest_ceiling text; guest_writers text[];
BEGIN
  writer := NULLIF(current_setting('gbrain.write_trust_tier', true), '');
  origin_text := NULLIF(current_setting('gbrain.write_origin', true), '');
  promo := NULLIF(current_setting('gbrain.write_trust_promotion', true), '');
  backfill := COALESCE(current_setting('gbrain.write_trust_backfill', true), '') = 'on';
  keep := TG_TABLE_NAME = ANY(string_to_array(COALESCE(current_setting('gbrain.write_trust_keep', true), ''), ','));
  IF (CASE writer WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) = 0 AND writer IS NOT NULL OR (CASE promo WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) = 0 AND promo IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='gbrain trust setting names no tier', CONSTRAINT='trust_tier_guard';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF TG_TABLE_NAME = 'facts' THEN
      changed := (NEW.fact, NEW.entity_slug, NEW.kind, NEW.claim_metric, NEW.claim_value, NEW.claim_unit, NEW.claim_period, NEW.value, NEW.event_type, NEW.dimension, NEW.context) IS DISTINCT FROM (OLD.fact, OLD.entity_slug, OLD.kind, OLD.claim_metric, OLD.claim_value, OLD.claim_unit, OLD.claim_period, OLD.value, OLD.event_type, OLD.dimension, OLD.context);
    ELSIF TG_TABLE_NAME = 'takes' THEN
      changed := (NEW.claim, NEW.kind, NEW.holder) IS DISTINCT FROM (OLD.claim, OLD.kind, OLD.holder);
    ELSIF TG_TABLE_NAME = 'timeline_entries' THEN
      changed := (NEW.summary, NEW.detail, NEW.date) IS DISTINCT FROM (OLD.summary, OLD.detail, OLD.date);
    ELSIF TG_TABLE_NAME = 'pages' THEN
      changed := (NEW.source_id, NEW.slug, NEW.type, NEW.page_kind, NEW.title, NEW.compiled_truth, NEW.timeline, (CASE WHEN jsonb_typeof(NEW.frontmatter) = 'object' THEN NEW.frontmatter - ARRAY['captured_at','ingested_at','quarantine','content_flag','embed_skip','atoms_scan_hash','quarantine_override']::text[] ELSE NEW.frontmatter END), NEW.deleted_at) IS DISTINCT FROM (OLD.source_id, OLD.slug, OLD.type, OLD.page_kind, OLD.title, OLD.compiled_truth, OLD.timeline, (CASE WHEN jsonb_typeof(OLD.frontmatter) = 'object' THEN OLD.frontmatter - ARRAY['captured_at','ingested_at','quarantine','content_flag','embed_skip','atoms_scan_hash','quarantine_override']::text[] ELSE OLD.frontmatter END), OLD.deleted_at);
    ELSE
      RAISE EXCEPTION 'gbrain_stamp_trust_tier is not classified for table %', TG_TABLE_NAME;
    END IF;
  END IF;
  IF TG_TABLE_NAME = 'pages' THEN
    IF pg_catalog.row_security_active('guest_sources') THEN
      IF EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['r']) AS needed(cmd) WHERE NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = 'guest_sources'::regclass::oid AND p.polpermissive AND p.polcmd::text IN ('*', needed.cmd)
            AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END))) THEN
        RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
          TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
          DETAIL=pg_catalog.jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state','guest_sources')::text;
      END IF;
    END IF;
    SELECT g.trust_ceiling, g.writers INTO guest_ceiling, guest_writers FROM guest_sources g WHERE g.source_id = NEW.source_id;
    guest := FOUND;
    IF NOT guest AND TG_OP = 'UPDATE' AND OLD.source_id IS DISTINCT FROM NEW.source_id THEN
      SELECT g.writers INTO guest_writers FROM guest_sources g WHERE g.source_id = OLD.source_id;
      guest := FOUND;
    END IF;
    IF guest AND NOT COALESCE(NULLIF(current_setting('gbrain.write_principal_kind', true), '') || ':'
        || NULLIF(current_setting('gbrain.write_principal_id', true), '') = ANY(guest_writers), false) THEN
      IF TG_OP = 'INSERT' THEN
        RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='source_writer_restricted: only the listed writers of a guest source may create its pages',
      TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='guest_source_guard', DETAIL=jsonb_build_object('op',TG_OP)::text;
      ELSIF (NEW.source_id, NEW.slug, NEW.type, NEW.page_kind, NEW.title, NEW.compiled_truth, NEW.timeline, (CASE WHEN jsonb_typeof(NEW.frontmatter) = 'object' THEN NEW.frontmatter - ARRAY['captured_at','ingested_at','quarantine','content_flag','embed_skip','atoms_scan_hash','quarantine_override']::text[] ELSE NEW.frontmatter END)) IS DISTINCT FROM (OLD.source_id, OLD.slug, OLD.type, OLD.page_kind, OLD.title, OLD.compiled_truth, OLD.timeline, (CASE WHEN jsonb_typeof(OLD.frontmatter) = 'object' THEN OLD.frontmatter - ARRAY['captured_at','ingested_at','quarantine','content_flag','embed_skip','atoms_scan_hash','quarantine_override']::text[] ELSE OLD.frontmatter END)) THEN
        RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='source_writer_restricted: only the listed writers of a guest source may change its pages',
      TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='guest_source_guard', DETAIL=jsonb_build_object('op',TG_OP)::text;
      END IF;
    ELSIF guest AND (TG_OP = 'INSERT' OR (NEW.source_id, NEW.slug, NEW.type, NEW.page_kind, NEW.title, NEW.compiled_truth, NEW.timeline, (CASE WHEN jsonb_typeof(NEW.frontmatter) = 'object' THEN NEW.frontmatter - ARRAY['captured_at','ingested_at','quarantine','content_flag','embed_skip','atoms_scan_hash','quarantine_override']::text[] ELSE NEW.frontmatter END)) IS DISTINCT FROM (OLD.source_id, OLD.slug, OLD.type, OLD.page_kind, OLD.title, OLD.compiled_truth, OLD.timeline, (CASE WHEN jsonb_typeof(OLD.frontmatter) = 'object' THEN OLD.frontmatter - ARRAY['captured_at','ingested_at','quarantine','content_flag','embed_skip','atoms_scan_hash','quarantine_override']::text[] ELSE OLD.frontmatter END))) AND NOT COALESCE(
        NULLIF(current_setting('gbrain.guest_note', true), '') = current_setting('gbrain.write_request', true), false) THEN
      RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='guest_attribution_missing: a listed writer creates or changes a guest page only as a guest note',
      TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='guest_source_guard', DETAIL=jsonb_build_object('op',TG_OP)::text;
    END IF;
  ELSIF (TG_OP = 'INSERT' OR changed) THEN
    IF pg_catalog.row_security_active('guest_sources') THEN
      IF EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['r']) AS needed(cmd) WHERE NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = 'guest_sources'::regclass::oid AND p.polpermissive AND p.polcmd::text IN ('*', needed.cmd)
            AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END))) THEN
        RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
          TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
          DETAIL=pg_catalog.jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state','guest_sources')::text;
      END IF;
    END IF;
  END IF;
  IF TG_TABLE_NAME <> 'pages' AND (TG_OP = 'INSERT' OR changed) AND EXISTS (SELECT 1 FROM guest_sources) THEN
    IF TG_TABLE_NAME = 'facts' THEN
      guest := EXISTS (SELECT 1 FROM guest_sources g WHERE g.source_id = NEW.source_id);
    ELSE
      guest := EXISTS (SELECT 1 FROM pages p JOIN guest_sources g ON g.source_id = p.source_id WHERE p.id = NEW.page_id);
    END IF;
    IF guest THEN
      RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='guest_page_immutable: a guest source holds no facts, takes or timeline entries',
      TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='guest_source_guard', DETAIL=jsonb_build_object('op',TG_OP)::text;
    END IF;
  END IF;
  IF (CASE writer WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) > (CASE 'operator_curated' WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) AND (promo IS NULL OR (CASE writer WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) > (CASE promo WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END)) THEN
    RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='trust_raise_refused: a write declared a tier above operator_curated without owner confirmation',
      TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='trust_tier_guard', DETAIL=jsonb_build_object('op',TG_OP,'writer',writer)::text;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF backfill THEN
      IF (CASE NEW.trust_tier WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) > (CASE 'operator_curated' WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) AND (promo IS NULL OR (CASE NEW.trust_tier WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) > (CASE promo WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END)) THEN
        RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='trust_raise_refused: a copied row named a tier above operator_curated without owner confirmation',
      TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='trust_tier_guard', DETAIL=jsonb_build_object('op',TG_OP,'to',NEW.trust_tier)::text;
      END IF;
      IF guest_ceiling IS NOT NULL AND (CASE NEW.trust_tier WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) > (CASE guest_ceiling WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) THEN NEW.trust_tier := guest_ceiling; END IF; RETURN NEW;
    END IF;
    NEW.trust_tier := COALESCE(writer, 'unknown');
    NEW.write_origin := origin_text::jsonb;
    IF guest_ceiling IS NOT NULL AND (CASE NEW.trust_tier WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) > (CASE guest_ceiling WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) THEN NEW.trust_tier := guest_ceiling; END IF; RETURN NEW;
  END IF;
  IF (CASE NEW.trust_tier WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) > (CASE OLD.trust_tier WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) THEN
    IF promo IS NOT NULL AND (CASE NEW.trust_tier WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) <= (CASE promo WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) THEN
      IF guest_ceiling IS NOT NULL AND (CASE NEW.trust_tier WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) > (CASE guest_ceiling WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) THEN NEW.trust_tier := guest_ceiling; END IF; RETURN NEW;
    ELSIF backfill AND OLD.trust_tier = 'unknown' AND NEW.trust_tier <> 'user_confirmed' THEN
      IF guest_ceiling IS NOT NULL AND (CASE NEW.trust_tier WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) > (CASE guest_ceiling WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) THEN NEW.trust_tier := guest_ceiling; END IF; RETURN NEW;
    ELSIF writer IS NULL THEN
      RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='trust_raise_refused: raising a tier needs owner confirmation',
      TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='trust_tier_guard', DETAIL=jsonb_build_object('op',TG_OP,'from',OLD.trust_tier,'to',NEW.trust_tier,'backfill',backfill)::text;
    END IF;
    NEW.trust_tier := OLD.trust_tier;
  END IF;
  IF changed AND NOT keep THEN
    effective := COALESCE(writer, 'unknown');
    IF (CASE effective WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) < (CASE 'operator_curated' WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) THEN effective := (CASE WHEN (CASE OLD.trust_tier WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) <= (CASE effective WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) THEN OLD.trust_tier ELSE effective END); END IF;
    IF (CASE NEW.trust_tier WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) < (CASE OLD.trust_tier WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) THEN effective := (CASE WHEN (CASE NEW.trust_tier WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) <= (CASE effective WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) THEN NEW.trust_tier ELSE effective END); END IF;
    NEW.trust_tier := effective;
    IF NEW.write_origin IS NOT DISTINCT FROM OLD.write_origin THEN NEW.write_origin := origin_text::jsonb; END IF;
  END IF;
  IF guest_ceiling IS NOT NULL AND (CASE NEW.trust_tier WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) > (CASE guest_ceiling WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) THEN NEW.trust_tier := guest_ceiling; END IF; RETURN NEW;
END \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_stamp_version_attribution()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
DECLARE req uuid; principal_kind text; principal_id text;
BEGIN
    req := NULLIF(current_setting('gbrain.write_request', true), '')::uuid;
    principal_kind := NULLIF(current_setting('gbrain.write_principal_kind', true), '');
    principal_id := NULLIF(current_setting('gbrain.write_principal_id', true), '');
  IF (NEW.write_request_id, NEW.write_principal_kind, NEW.write_principal_id) IS NOT DISTINCT FROM (NULL::uuid, NULL::text, NULL::text) THEN
    IF pg_catalog.row_security_active('pages') THEN
      IF EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['r']) AS needed(cmd) WHERE NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = 'pages'::regclass::oid AND p.polpermissive AND p.polcmd::text IN ('*', needed.cmd)
            AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END))) THEN
        RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
          TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
          DETAIL=pg_catalog.jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state','pages')::text;
      END IF;
    END IF;
    SELECT p.revision_write_request_id, p.revision_principal_kind, p.revision_principal_id
      INTO NEW.write_request_id, NEW.write_principal_kind, NEW.write_principal_id
      FROM pages p WHERE p.id = NEW.page_id AND p.knowledge_revision = NEW.knowledge_revision;
  END IF;
  IF principal_kind IS NOT NULL THEN
    NEW.archived_write_request_id := req; NEW.archived_principal_kind := principal_kind; NEW.archived_principal_id := principal_id;
  END IF;
  RETURN NEW;
END \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_stamp_write_attribution()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
DECLARE req uuid; principal_kind text; principal_id text; changed boolean;
BEGIN
    req := NULLIF(current_setting('gbrain.write_request', true), '')::uuid;
    principal_kind := NULLIF(current_setting('gbrain.write_principal_kind', true), '');
    principal_id := NULLIF(current_setting('gbrain.write_principal_id', true), '');
  IF TG_OP = 'INSERT' THEN
    IF principal_kind IS NOT NULL THEN
      NEW.write_request_id := req; NEW.write_principal_kind := principal_kind; NEW.write_principal_id := principal_id;
      NEW.last_write_request_id := req; NEW.last_write_principal_kind := principal_kind; NEW.last_write_principal_id := principal_id;
      NEW.last_written_at := now();
    END IF;
    RETURN NEW;
  END IF;
  IF (OLD.write_request_id, OLD.write_principal_kind, OLD.write_principal_id) IS DISTINCT FROM (NULL::uuid, NULL::text, NULL::text) THEN
    NEW.write_request_id := OLD.write_request_id; NEW.write_principal_kind := OLD.write_principal_kind; NEW.write_principal_id := OLD.write_principal_id;
  END IF;
  IF TG_TABLE_NAME = 'facts' THEN
    changed := (NEW.id, NEW.source_id, NEW.entity_slug, NEW.fact, NEW.kind, NEW.visibility, NEW.notability, NEW.context, NEW.valid_from, NEW.valid_until, NEW.expired_at, NEW.superseded_by, NEW.consolidated_at, NEW.consolidated_into, NEW.source, NEW.source_session, NEW.confidence, NEW.created_at, NEW.row_num, NEW.source_markdown_slug, NEW.claim_metric, NEW.claim_value, NEW.claim_unit, NEW.claim_period, NEW.event_type, NEW.dimension, NEW.value, NEW.value_hash, NEW.dim_status, NEW.attributed_to) IS DISTINCT FROM (OLD.id, OLD.source_id, OLD.entity_slug, OLD.fact, OLD.kind, OLD.visibility, OLD.notability, OLD.context, OLD.valid_from, OLD.valid_until, OLD.expired_at, OLD.superseded_by, OLD.consolidated_at, OLD.consolidated_into, OLD.source, OLD.source_session, OLD.confidence, OLD.created_at, OLD.row_num, OLD.source_markdown_slug, OLD.claim_metric, OLD.claim_value, OLD.claim_unit, OLD.claim_period, OLD.event_type, OLD.dimension, OLD.value, OLD.value_hash, OLD.dim_status, OLD.attributed_to);
  ELSIF TG_TABLE_NAME = 'takes' THEN
    changed := (NEW.id, NEW.page_id, NEW.row_num, NEW.claim, NEW.kind, NEW.holder, NEW.weight, NEW.since_date, NEW.until_date, NEW.source, NEW.superseded_by, NEW.active, NEW.resolved_at, NEW.resolved_outcome, NEW.resolved_value, NEW.resolved_unit, NEW.resolved_source, NEW.resolved_by, NEW.created_at, NEW.resolved_quality) IS DISTINCT FROM (OLD.id, OLD.page_id, OLD.row_num, OLD.claim, OLD.kind, OLD.holder, OLD.weight, OLD.since_date, OLD.until_date, OLD.source, OLD.superseded_by, OLD.active, OLD.resolved_at, OLD.resolved_outcome, OLD.resolved_value, OLD.resolved_unit, OLD.resolved_source, OLD.resolved_by, OLD.created_at, OLD.resolved_quality);
  ELSIF TG_TABLE_NAME = 'timeline_entries' THEN
    changed := (NEW.id, NEW.page_id, NEW.date, NEW.source, NEW.summary, NEW.detail, NEW.event_page_id, NEW.created_at) IS DISTINCT FROM (OLD.id, OLD.page_id, OLD.date, OLD.source, OLD.summary, OLD.detail, OLD.event_page_id, OLD.created_at);
  ELSE
    RAISE EXCEPTION 'gbrain_stamp_write_attribution is not classified for table %', TG_TABLE_NAME;
  END IF;
  IF changed AND TG_TABLE_NAME = 'facts' AND COALESCE(current_setting('gbrain.fact_withdrawal_stamp', true), '') = 'on' THEN
    changed := (NEW.id, NEW.source_id, NEW.entity_slug, NEW.fact, NEW.kind, NEW.visibility, NEW.notability, NEW.context, NEW.valid_from, NEW.superseded_by, NEW.consolidated_at, NEW.consolidated_into, NEW.source, NEW.source_session, NEW.confidence, NEW.created_at, NEW.row_num, NEW.source_markdown_slug, NEW.claim_metric, NEW.claim_value, NEW.claim_unit, NEW.claim_period, NEW.event_type, NEW.dimension, NEW.value, NEW.value_hash, NEW.dim_status, NEW.attributed_to) IS DISTINCT FROM (OLD.id, OLD.source_id, OLD.entity_slug, OLD.fact, OLD.kind, OLD.visibility, OLD.notability, OLD.context, OLD.valid_from, OLD.superseded_by, OLD.consolidated_at, OLD.consolidated_into, OLD.source, OLD.source_session, OLD.confidence, OLD.created_at, OLD.row_num, OLD.source_markdown_slug, OLD.claim_metric, OLD.claim_value, OLD.claim_unit, OLD.claim_period, OLD.event_type, OLD.dimension, OLD.value, OLD.value_hash, OLD.dim_status, OLD.attributed_to);
  END IF;
  IF changed THEN
    NEW.last_write_request_id := req; NEW.last_write_principal_kind := principal_kind; NEW.last_write_principal_id := principal_id;
    NEW.last_written_at := now();
  ELSIF (OLD.last_write_request_id, OLD.last_write_principal_kind, OLD.last_write_principal_id, OLD.last_written_at)
      IS DISTINCT FROM (NULL::uuid, NULL::text, NULL::text, NULL::timestamptz) THEN
    NEW.last_write_request_id := OLD.last_write_request_id; NEW.last_write_principal_kind := OLD.last_write_principal_kind;
    NEW.last_write_principal_id := OLD.last_write_principal_id; NEW.last_written_at := OLD.last_written_at;
  END IF;
  RETURN NEW;
END \$function\$;

CREATE OR REPLACE FUNCTION public.gbrain_try_jsonb(input text)
 RETURNS jsonb
 LANGUAGE plpgsql
 IMMUTABLE STRICT
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
BEGIN
  RETURN input::jsonb;
EXCEPTION WHEN data_exception THEN
  RETURN NULL;
END \$function\$;

CREATE OR REPLACE FUNCTION public.update_chunk_search_vector()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
BEGIN
  NEW.search_vector :=
    setweight(to_tsvector('__FTS_LANGUAGE__', gbrain_fts_input(COALESCE(NEW.doc_comment, ''))), 'A') ||
    setweight(to_tsvector('__FTS_LANGUAGE__', gbrain_fts_input(COALESCE(NEW.symbol_name_qualified, ''))), 'A') ||
    setweight(to_tsvector('__FTS_LANGUAGE__', gbrain_fts_input(COALESCE(NEW.chunk_text, ''))), 'B');
  RETURN NEW;
END;
\$function\$;

CREATE OR REPLACE FUNCTION public.update_page_search_vector()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS \$function\$
DECLARE
  timeline_text TEXT;
  timeline_lead_text TEXT;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF pg_catalog.row_security_active('timeline_entries') THEN
      IF EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['r']) AS needed(cmd) WHERE NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = 'timeline_entries'::regclass::oid AND p.polpermissive AND p.polcmd::text IN ('*', needed.cmd)
            AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END))) THEN
        RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='writer_coordinator_required: writer state is unreadable to this database role',
          TABLE=TG_TABLE_NAME, SCHEMA=TG_TABLE_SCHEMA, CONSTRAINT='managed_writer_guard:unreadable_state',
          DETAIL=pg_catalog.jsonb_build_object('op',TG_OP,'relationship','unreadable_state','state','timeline_entries')::text;
      END IF;
    END IF;
  END IF;
  SELECT coalesce(string_agg(summary || ' ' || detail, ' ' ORDER BY id), '')
  INTO timeline_text
  FROM timeline_entries
  WHERE page_id = NEW.id;

  IF NEW.timeline IS NULL THEN
    timeline_lead_text := NEW.timeline_lead;
  END IF;

  NEW.search_vector :=
    setweight(to_tsvector('__FTS_LANGUAGE__', gbrain_fts_input(coalesce(NEW.title, ''))), 'A') ||
    setweight(to_tsvector('__FTS_LANGUAGE__', gbrain_fts_input(left(coalesce(NEW.timeline, timeline_lead_text, ''), 65536))), 'C') ||
    setweight(to_tsvector('__FTS_LANGUAGE__', gbrain_fts_input(left(coalesce(timeline_text, ''), 32768))), 'C');

  RETURN NEW;
END;
\$function\$;

CREATE SEQUENCE public."access_read_log_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."belief_events_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."belief_redactions_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."calibration_profiles_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."chat_usage_log_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."chronicle_judge_reservations_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."code_edges_chunk_id_seq" AS integer START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."code_edges_symbol_id_seq" AS integer START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."code_traversal_cache_id_seq" AS integer START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."content_chunks_id_seq" AS integer START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."context_volunteer_events_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."core_edit_notices_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."decide_calibrations_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."decide_proposals_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."decide_review_proposals_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."decision_receipts_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."derived_generations_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."drift_decisions_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."entity_identities_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."eval_candidates_id_seq" AS integer START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."eval_capture_failures_id_seq" AS integer START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."eval_takes_quality_runs_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."facts_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."files_id_seq" AS integer START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."graph_generation_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."guest_promotions_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."ingest_log_id_seq" AS integer START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."learning_items_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."link_edge_proposals_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."link_transitions_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."links_id_seq" AS integer START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."loop_suppressions_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."mcp_request_log_id_seq" AS integer START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."mcp_spend_log_id_seq" AS integer START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."migration_impact_log_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."minion_attachments_id_seq" AS integer START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."minion_budget_log_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."minion_inbox_id_seq" AS integer START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."minion_jobs_id_seq" AS integer START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."minion_lease_pressure_log_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."minion_self_fix_log_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."model_batch_items_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."oauth_grant_audit_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."open_loops_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."page_aliases_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."page_body_occurrence_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."page_generation_clock_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."page_versions_id_seq" AS integer START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."pages_id_seq" AS integer START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."persistence_effects_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."persistence_requests_sequence_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."pinned_questions_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."planner_stats_deltas_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."question_evidence_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."raw_data_id_seq" AS integer START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."secret_store_occurrence_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."slug_aliases_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."subagent_messages_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."subagent_rate_leases_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."subagent_tool_executions_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."tags_id_seq" AS integer START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."take_nudge_log_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."take_proposals_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."takes_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."think_ab_results_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."timeline_entries_id_seq" AS integer START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."trust_allow_rules_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."trust_proposals_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."wake_cron_runs_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."wake_forgets_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."wake_subscriptions_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."wanted_links_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."write_gate_hold_rechecks_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."write_gate_holds_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE SEQUENCE public."write_gate_receipts_id_seq" AS bigint START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1 NO CYCLE;

CREATE TABLE public."access_group_members" (
  group_id text NOT NULL,
  member_id text NOT NULL
);

ALTER TABLE public."access_group_members" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."access_groups" (
  id text NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."access_groups" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."access_handovers" (
  id text NOT NULL,
  member_id text NOT NULL,
  owner_id text,
  plan_hash text NOT NULL,
  choices jsonb DEFAULT '{}'::jsonb NOT NULL,
  items jsonb DEFAULT '[]'::jsonb NOT NULL,
  commits text[] DEFAULT '{}'::text[] NOT NULL,
  state text NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  undone_at timestamp with time zone,
  undo_of text
);

ALTER TABLE public."access_handovers" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."access_member_links" (
  system text NOT NULL,
  external_id text NOT NULL,
  member_id text NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."access_member_links" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."access_member_sources" (
  member_id text NOT NULL,
  source_id text NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."access_member_sources" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."access_members" (
  id text NOT NULL,
  display_name text,
  disabled_at timestamp with time zone,
  tombstoned_at timestamp with time zone,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  email text,
  kind text DEFAULT 'person'::text NOT NULL,
  labelled_only boolean DEFAULT false NOT NULL
);

ALTER TABLE public."access_members" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."access_pending_coverage" (
  source_id text NOT NULL,
  prefix text NOT NULL,
  reason text NOT NULL,
  revision bigint,
  detail jsonb,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."access_pending_coverage" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."access_policy_migrations" (
  id text NOT NULL,
  source_id text NOT NULL,
  direction text NOT NULL,
  phase text NOT NULL,
  receipts jsonb DEFAULT '{}'::jsonb NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."access_policy_migrations" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."access_policy_revisions" (
  source_id text NOT NULL,
  revision bigint NOT NULL,
  rules jsonb NOT NULL,
  digest text NOT NULL,
  change_kind text NOT NULL,
  origin text NOT NULL,
  operation_id text,
  proposed_by text,
  approved_by text,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  applied_at timestamp with time zone,
  approved_at timestamp with time zone
);

ALTER TABLE public."access_policy_revisions" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."access_policy_state" (
  source_id text NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."access_policy_state" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."access_read_log" (
  id bigint DEFAULT nextval('access_read_log_id_seq'::regclass) NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  member text,
  audience text[],
  operation text NOT NULL,
  transport text NOT NULL,
  result_code text NOT NULL,
  page_ids integer[] DEFAULT '{}'::integer[] NOT NULL
);

ALTER TABLE public."access_read_log" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."access_rules" (
  source_id text NOT NULL,
  rule_id text NOT NULL,
  prefix text NOT NULL,
  readable_by text[] NOT NULL,
  revision bigint NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  created_by text,
  covers_derived boolean DEFAULT true NOT NULL
);

ALTER TABLE public."access_rules" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."access_tokens" (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  name text NOT NULL,
  token_hash text NOT NULL,
  scopes text[],
  created_at timestamp with time zone DEFAULT now(),
  last_used_at timestamp with time zone,
  revoked_at timestamp with time zone,
  permissions jsonb DEFAULT '{"takes_holders": ["world"]}'::jsonb NOT NULL,
  source_grant text,
  source_id text,
  federated_read text[],
  allowed_operations text[],
  takes_holders text[],
  grant_revision integer DEFAULT 0 NOT NULL,
  min_trust text,
  private_pages text DEFAULT 'none'::text NOT NULL,
  member_id text,
  may_act_for text[],
  attest_actor text,
  attest_ops text[],
  attest_sources text[],
  attest_read text,
  reads_unscoped timestamp with time zone,
  private_facts text DEFAULT 'none'::text NOT NULL,
  read_shared_revision integer
);

CREATE TABLE public."action_intents" (
  owner_id text NOT NULL,
  intent_id text NOT NULL,
  task_id text NOT NULL,
  op_id text NOT NULL,
  channel text NOT NULL,
  intent_kind text NOT NULL,
  audience_json jsonb NOT NULL,
  audience_sha256 text NOT NULL,
  effect_slot text NOT NULL,
  payload_json jsonb NOT NULL,
  payload_sha256 text NOT NULL,
  state text NOT NULL,
  proposed_by_harness text,
  proposed_correction_seq integer NOT NULL,
  proposed_rule_revision_digest text NOT NULL,
  approved_by text,
  approved_at timestamp with time zone,
  approval_expires_at timestamp with time zone,
  approved_correction_seq integer,
  approved_rule_revision_digest text,
  approved_lease_epoch integer,
  approval_signature_ref text,
  claim_attempt integer DEFAULT 0 NOT NULL,
  claimed_at timestamp with time zone,
  claimed_by_harness text,
  claim_lease_expires_at timestamp with time zone,
  provider_idempotency_key text,
  provider_receipt_json jsonb,
  failure_code text,
  failure_detail text,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."action_intents" ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public."action_intents" FROM PUBLIC;

CREATE TABLE public."belief_commit_marks" (
  publication_id uuid NOT NULL,
  observed_at timestamp with time zone NOT NULL
);

ALTER TABLE public."belief_commit_marks" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."belief_events" (
  id bigint DEFAULT nextval('belief_events_id_seq'::regclass) NOT NULL,
  event_key bytea NOT NULL,
  source_id text NOT NULL,
  source_incarnation uuid NOT NULL,
  page_lifetime uuid,
  slug text NOT NULL,
  subject_kind text NOT NULL,
  subject_key text NOT NULL,
  event_type text NOT NULL,
  origin text DEFAULT 'live'::text NOT NULL,
  trust_tier text NOT NULL,
  writer_tier text,
  tier_basis text DEFAULT 'row'::text NOT NULL,
  visibility text NOT NULL,
  publication_id uuid NOT NULL,
  ord integer NOT NULL,
  recorded_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  source_time timestamp with time zone,
  valid_from timestamp with time zone,
  valid_until timestamp with time zone,
  value jsonb,
  value_hash text,
  prior_hash text,
  state_hash text NOT NULL,
  cause jsonb NOT NULL,
  claim_fp text,
  purged boolean DEFAULT false NOT NULL,
  redacted_fields text[]
);

ALTER TABLE public."belief_events" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."belief_page_lifetimes" (
  page_lifetime uuid NOT NULL,
  source_id text NOT NULL,
  source_incarnation uuid NOT NULL,
  slug text NOT NULL,
  page_id integer,
  started_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  ended_at timestamp with time zone
);

ALTER TABLE public."belief_page_lifetimes" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."belief_redactions" (
  id bigint DEFAULT nextval('belief_redactions_id_seq'::regclass) NOT NULL,
  source_id text NOT NULL,
  subject_key text NOT NULL,
  field text NOT NULL,
  purge_request uuid NOT NULL,
  field_hash text NOT NULL,
  released_by uuid,
  released_hash text,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."belief_redactions" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."belief_retier_manifest" (
  summary_event bigint NOT NULL,
  source_id text NOT NULL,
  subject_kind text NOT NULL,
  subject_key text NOT NULL,
  from_tier text,
  to_tier text NOT NULL
);

ALTER TABLE public."belief_retier_manifest" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."budget_ledger" (
  scope text NOT NULL,
  resolver_id text NOT NULL,
  local_date date NOT NULL,
  reserved_usd numeric(12,4) DEFAULT 0 NOT NULL,
  committed_usd numeric(12,4) DEFAULT 0 NOT NULL,
  cap_usd numeric(12,4),
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."budget_reservations" (
  reservation_id text NOT NULL,
  scope text NOT NULL,
  resolver_id text NOT NULL,
  local_date date NOT NULL,
  estimate_usd numeric(12,4) NOT NULL,
  reserved_at timestamp with time zone DEFAULT now() NOT NULL,
  expires_at timestamp with time zone NOT NULL,
  status text DEFAULT 'held'::text NOT NULL
);

CREATE TABLE public."calibration_profiles" (
  id bigint DEFAULT nextval('calibration_profiles_id_seq'::regclass) NOT NULL,
  source_id text NOT NULL,
  holder text NOT NULL,
  wave_version text DEFAULT 'v0.36.1.0'::text NOT NULL,
  generated_at timestamp with time zone DEFAULT now() NOT NULL,
  published boolean DEFAULT false NOT NULL,
  total_resolved integer NOT NULL,
  brier real,
  accuracy real,
  partial_rate real,
  grade_completion real DEFAULT 1.0 NOT NULL,
  domain_scorecards jsonb NOT NULL,
  pattern_statements text[] NOT NULL,
  voice_gate_passed boolean NOT NULL,
  voice_gate_attempts smallint NOT NULL,
  active_bias_tags text[] NOT NULL,
  model_id text NOT NULL,
  cost_usd numeric(10,4),
  judge_model_agreement real
);

CREATE TABLE public."chat_usage_log" (
  id bigint DEFAULT nextval('chat_usage_log_id_seq'::regclass) NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  model text NOT NULL,
  provider text,
  phase text,
  input_tokens integer DEFAULT 0 NOT NULL,
  output_tokens integer DEFAULT 0 NOT NULL,
  cache_read_tokens integer DEFAULT 0 NOT NULL,
  cache_write_tokens integer DEFAULT 0 NOT NULL,
  cost_usd double precision
);

CREATE TABLE public."chronicle_judge_reservations" (
  id bigint DEFAULT nextval('chronicle_judge_reservations_id_seq'::regclass) NOT NULL,
  reserved_at timestamp with time zone DEFAULT now() NOT NULL,
  source_id text NOT NULL,
  page_id integer NOT NULL,
  content_hash text NOT NULL
);

ALTER TABLE public."chronicle_judge_reservations" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."chronicle_page_state" (
  source_id text NOT NULL,
  page_id integer NOT NULL,
  content_hash text NOT NULL,
  extractor_version integer NOT NULL,
  slug text NOT NULL,
  state text NOT NULL,
  reason text,
  trigger text NOT NULL,
  principal_kind text,
  principal_id text,
  request_id uuid,
  no_extract boolean DEFAULT false NOT NULL,
  attempts integer DEFAULT 0 NOT NULL,
  next_attempt_at timestamp with time zone,
  cost_usd numeric,
  unpriced boolean DEFAULT false NOT NULL,
  event_slugs text[] DEFAULT '{}'::text[] NOT NULL,
  event_hashes text[] DEFAULT '{}'::text[] NOT NULL,
  decided_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  campaign_id text,
  attempt_cap_usd numeric,
  max_attempts integer,
  pricing_policy text,
  campaign_max_usd numeric,
  cost_attempts integer[] DEFAULT '{}'::integer[] NOT NULL,
  judge_input_hash text,
  judge_window_chars integer,
  judge_window_hash text,
  judge_input_failures integer DEFAULT 0 NOT NULL
);

ALTER TABLE public."chronicle_page_state" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."code_edges_chunk" (
  id integer DEFAULT nextval('code_edges_chunk_id_seq'::regclass) NOT NULL,
  from_chunk_id integer NOT NULL,
  to_chunk_id integer NOT NULL,
  from_symbol_qualified text NOT NULL,
  to_symbol_qualified text NOT NULL,
  edge_type text NOT NULL,
  edge_metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
  source_id text,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."code_edges_symbol" (
  id integer DEFAULT nextval('code_edges_symbol_id_seq'::regclass) NOT NULL,
  from_chunk_id integer NOT NULL,
  from_symbol_qualified text NOT NULL,
  to_symbol_qualified text NOT NULL,
  edge_type text NOT NULL,
  edge_metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
  source_id text,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."code_traversal_cache" (
  id integer DEFAULT nextval('code_traversal_cache_id_seq'::regclass) NOT NULL,
  symbol_qualified text NOT NULL,
  depth integer NOT NULL,
  source_id text NOT NULL,
  response_json jsonb NOT NULL,
  max_chunk_updated_at timestamp with time zone NOT NULL,
  xmin_max bigint NOT NULL,
  cluster_generation bigint DEFAULT 0 NOT NULL,
  computed_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."config" (
  key text NOT NULL,
  value text NOT NULL
);

CREATE TABLE public."content_chunks" (
  id integer DEFAULT nextval('content_chunks_id_seq'::regclass) NOT NULL,
  page_id integer NOT NULL,
  chunk_index integer NOT NULL,
  chunk_text text NOT NULL,
  chunk_source text DEFAULT 'compiled_truth'::text NOT NULL,
  embedding vector(__EMBEDDING_DIMS__),
  model text DEFAULT '__EMBEDDING_MODEL__'::text NOT NULL,
  token_count integer,
  embedded_at timestamp with time zone,
  embedded_text_hash text,
  embedding_input_hash text,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  language text,
  symbol_name text,
  symbol_type text,
  start_line integer,
  end_line integer,
  modality text DEFAULT 'text'::text NOT NULL,
  embedding_image vector(1024),
  embedding_multimodal vector(1024),
  parent_symbol_path text[],
  doc_comment text,
  symbol_name_qualified text,
  search_vector tsvector,
  edges_backfilled_at timestamp with time zone,
  embedding_pending_since timestamp with time zone,
  projected_byte_start bigint,
  projected_byte_end bigint,
  occurrence_id bigint,
  local_ordinal integer,
  raw_byte_start bigint,
  raw_byte_end bigint,
  body_generation bigint,
  retired_generation bigint
);

CREATE TABLE public."context_volunteer_events" (
  id bigint DEFAULT nextval('context_volunteer_events_id_seq'::regclass) NOT NULL,
  source_id text NOT NULL,
  slug text NOT NULL,
  confidence double precision NOT NULL,
  match_arm text NOT NULL,
  rationale text DEFAULT ''::text NOT NULL,
  channel text DEFAULT 'op'::text NOT NULL,
  session_id text,
  turn integer,
  volunteered_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."conversation_parser_llm_cache" (
  content_sha256 text NOT NULL,
  model_id text NOT NULL,
  call_shape text NOT NULL,
  value_json jsonb NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."conversation_publication_clock" (
  page_id integer NOT NULL,
  seq bigint NOT NULL
);

ALTER TABLE public."conversation_publication_clock" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."core_edit_notices" (
  id bigint DEFAULT nextval('core_edit_notices_id_seq'::regclass) NOT NULL,
  source_id text NOT NULL,
  slug text NOT NULL,
  page_id bigint,
  revision text,
  base_revision text,
  base_text text,
  actor text NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  acked_at timestamp with time zone
);

ALTER TABLE public."core_edit_notices" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."decide_calibrations" (
  id bigint DEFAULT nextval('decide_calibrations_id_seq'::regclass) NOT NULL,
  slot text NOT NULL,
  call_site text NOT NULL,
  provider text NOT NULL,
  model_resolved text NOT NULL,
  threshold real NOT NULL,
  min_keep integer,
  metric text NOT NULL,
  metric_value real,
  ece real,
  retest_sd real,
  repack_sd real,
  action_precision_lb real,
  qualification text,
  qualified_at timestamp with time zone,
  policy_fingerprint text,
  n integer NOT NULL,
  dataset_hash text,
  split_hash text,
  calibrate_ids_hash text,
  calibrate_only boolean DEFAULT true NOT NULL,
  pack_shape text NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  retired_at timestamp with time zone,
  notes text
);

ALTER TABLE public."decide_calibrations" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."decide_proposals" (
  id bigint DEFAULT nextval('decide_proposals_id_seq'::regclass) NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  source_id text NOT NULL,
  sweep_id text NOT NULL,
  pair_index integer NOT NULL,
  new_fact_id bigint NOT NULL,
  old_fact_id bigint NOT NULL,
  direction text DEFAULT 'new_supersedes_old'::text NOT NULL,
  p_supersede real NOT NULL,
  threshold real,
  proposal_floor real NOT NULL,
  model_resolved text,
  status text DEFAULT 'pending'::text NOT NULL,
  decided_at timestamp with time zone,
  before_state text,
  after_state text
);

ALTER TABLE public."decide_proposals" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."decide_review_proposals" (
  id bigint DEFAULT nextval('decide_review_proposals_id_seq'::regclass) NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  kind text NOT NULL,
  source_id text NOT NULL,
  sweep_id text NOT NULL,
  a_ref text NOT NULL,
  b_ref text NOT NULL,
  subject text DEFAULT '*'::text NOT NULL,
  visibility text,
  p_action real NOT NULL,
  threshold real,
  model_resolved text,
  question_version text,
  status text DEFAULT 'pending'::text NOT NULL,
  decided_at timestamp with time zone,
  receipt text
);

ALTER TABLE public."decide_review_proposals" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."decide_review_queue" (
  kind text NOT NULL,
  source_id text NOT NULL,
  a_ref text NOT NULL,
  b_ref text DEFAULT '*'::text NOT NULL,
  evidence text,
  reason text DEFAULT 'queued'::text NOT NULL,
  attempts integer DEFAULT 0 NOT NULL,
  next_attempt_at timestamp with time zone DEFAULT now() NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."decide_review_queue" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."decide_spend" (
  request_id text NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  source_id text,
  slot text NOT NULL,
  provider text NOT NULL,
  model_resolved text,
  lane text NOT NULL,
  remote boolean DEFAULT false NOT NULL,
  input_tokens integer DEFAULT 0 NOT NULL,
  cost_usd double precision DEFAULT 0 NOT NULL,
  outcome text NOT NULL
);

ALTER TABLE public."decide_spend" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."decide_state" (
  key text NOT NULL,
  value text NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."decide_state" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."decide_sweep_deferred" (
  source_id text NOT NULL,
  fact_id bigint NOT NULL,
  slot text NOT NULL,
  reason text NOT NULL,
  attempts integer DEFAULT 0 NOT NULL,
  next_attempt_at timestamp with time zone DEFAULT now() NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."decide_sweep_deferred" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."decision_receipts" (
  id bigint DEFAULT nextval('decision_receipts_id_seq'::regclass) NOT NULL,
  decision_id text NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  source_id text,
  slot text NOT NULL,
  mode text NOT NULL,
  provider text NOT NULL,
  model_alias text,
  model_resolved text,
  question_kind text,
  state_hash text,
  question_hash text,
  answer_value real,
  answer_choice text,
  confidence real,
  threshold real,
  outcome text NOT NULL,
  subject_ref text,
  call_site text NOT NULL,
  lane text NOT NULL,
  policy_fingerprint text,
  calibration_ref text,
  latency_ms integer,
  input_tokens integer,
  error_reason text,
  protected boolean DEFAULT false NOT NULL,
  min_keep integer,
  rank integer,
  k_used integer,
  remote boolean DEFAULT false NOT NULL,
  run_meta text
);

ALTER TABLE public."decision_receipts" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."derivation_inputs" (
  derived_table text NOT NULL,
  derived_id text NOT NULL,
  input_table text NOT NULL,
  input_id text NOT NULL,
  source_id text,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."derivation_inputs" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."derived_generation_activations" (
  id text NOT NULL,
  source_id text NOT NULL,
  kind text NOT NULL,
  owner_key text NOT NULL,
  expected_generation integer NOT NULL,
  input_pin text,
  item_set_hash text NOT NULL,
  state text NOT NULL,
  generation_id bigint,
  members jsonb DEFAULT '[]'::jsonb NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."derived_generation_attempts" (
  hold_id text NOT NULL,
  source_id text NOT NULL,
  kind text NOT NULL,
  owner_key text NOT NULL,
  attempts integer DEFAULT 0 NOT NULL,
  codes jsonb DEFAULT '[]'::jsonb NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."derived_generation_items" (
  generation_id bigint NOT NULL,
  item_key text NOT NULL,
  identity_hash text NOT NULL,
  action text NOT NULL,
  preimage jsonb,
  preimage_bytes integer,
  pending boolean DEFAULT false NOT NULL
);

CREATE TABLE public."derived_generation_valve" (
  source_id text NOT NULL,
  kind text NOT NULL,
  window_key text NOT NULL,
  retired integer DEFAULT 0 NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."derived_generations" (
  id bigint DEFAULT nextval('derived_generations_id_seq'::regclass) NOT NULL,
  source_id text NOT NULL,
  kind text NOT NULL,
  owner_key text NOT NULL,
  generation integer DEFAULT 0 NOT NULL,
  state text NOT NULL,
  run_id text,
  operation_id text NOT NULL,
  hold_id text,
  input_pin text,
  input_size bigint,
  completeness jsonb DEFAULT '{}'::jsonb NOT NULL,
  item_set_hash text NOT NULL,
  held_reason text,
  held_context jsonb,
  proposal jsonb,
  proposal_bytes integer,
  attempts integer DEFAULT 0 NOT NULL,
  superseded_by bigint,
  restore_of bigint,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  locator text,
  activation_id text
);

CREATE TABLE public."dream_synthesis_completions" (
  source_id text NOT NULL,
  idempotency_key text NOT NULL,
  completed_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."dream_verdicts" (
  file_path text NOT NULL,
  content_hash text NOT NULL,
  worth_processing boolean NOT NULL,
  reasons jsonb,
  judged_at timestamp with time zone DEFAULT now() NOT NULL,
  score double precision,
  content_type text,
  segments jsonb,
  entities jsonb,
  model text,
  triage_version integer,
  expires_at timestamp with time zone DEFAULT (now() + '30 days'::interval) NOT NULL
);

ALTER TABLE public."dream_verdicts" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."drift_decisions" (
  id bigint DEFAULT nextval('drift_decisions_id_seq'::regclass) NOT NULL,
  take_id bigint NOT NULL,
  page_id integer NOT NULL,
  row_num integer NOT NULL,
  recommended_weight real NOT NULL,
  reasoning text,
  decided_at timestamp with time zone DEFAULT now() NOT NULL,
  applied_at timestamp with time zone,
  applied_by text
);

CREATE TABLE public."engine_writer_coverage_gaps" (
  created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  code text NOT NULL,
  backend_pid integer DEFAULT 0 NOT NULL
);

ALTER TABLE public."engine_writer_coverage_gaps" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."engine_writer_observations" (
  host_id text NOT NULL,
  application_name text NOT NULL,
  process_kind text NOT NULL,
  gbrain_version text NOT NULL,
  first_seen timestamp with time zone DEFAULT now() NOT NULL,
  last_seen timestamp with time zone DEFAULT now() NOT NULL,
  write_protocol integer
);

ALTER TABLE public."engine_writer_observations" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."engine_writer_sessions" (
  application_name text NOT NULL,
  client_addr text NOT NULL,
  backend_pid integer NOT NULL,
  first_seen timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  last_seen timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);

ALTER TABLE public."engine_writer_sessions" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."entity_identities" (
  id bigint DEFAULT nextval('entity_identities_id_seq'::regclass) NOT NULL,
  entity_id text NOT NULL,
  source_id text NOT NULL,
  page_id integer NOT NULL,
  confidence double precision DEFAULT 1.0 NOT NULL,
  established_by text DEFAULT 'manual'::text NOT NULL,
  established_at timestamp with time zone DEFAULT now() NOT NULL,
  canonical boolean DEFAULT false NOT NULL
);

CREATE TABLE public."entity_identity_reviews" (
  decision_id text NOT NULL,
  verdict text NOT NULL,
  members jsonb NOT NULL,
  group_id text,
  entity_id text,
  canonical_source_id text,
  canonical_slug text,
  decided_by text NOT NULL,
  decided_at timestamp with time zone DEFAULT now() NOT NULL,
  origin text NOT NULL,
  home_source_id text,
  git_blob text,
  evidence jsonb,
  git_export text
);

ALTER TABLE public."entity_identity_reviews" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."episode_enrollments" (
  source_incarnation uuid NOT NULL,
  epoch text NOT NULL,
  project text NOT NULL,
  tenant text NOT NULL,
  room text NOT NULL,
  policy_hash text NOT NULL,
  revision bigint DEFAULT 0 NOT NULL,
  removal_epoch bigint DEFAULT 0 NOT NULL,
  mode text DEFAULT 'enabled'::text NOT NULL,
  state jsonb DEFAULT '{}'::jsonb NOT NULL
);

ALTER TABLE public."episode_enrollments" ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public."episode_enrollments" FROM PUBLIC;

CREATE TABLE public."episode_evidence" (
  epoch text NOT NULL,
  event_id text NOT NULL,
  variant_hash text NOT NULL,
  revision bigint NOT NULL,
  data jsonb NOT NULL,
  expires_at timestamp with time zone NOT NULL
);

ALTER TABLE public."episode_evidence" ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public."episode_evidence" FROM PUBLIC;

CREATE TABLE public."episode_replay_seals" (
  epoch text NOT NULL,
  locator bytea NOT NULL
);

ALTER TABLE public."episode_replay_seals" ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public."episode_replay_seals" FROM PUBLIC;

CREATE TABLE public."episode_source_cleanup_claims" (
  source_incarnation uuid NOT NULL,
  claim_id uuid NOT NULL,
  source_id text NOT NULL,
  operation text NOT NULL,
  holder text NOT NULL,
  claimed_at timestamp with time zone DEFAULT now() NOT NULL,
  expires_at timestamp with time zone NOT NULL
);

ALTER TABLE public."episode_source_cleanup_claims" ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public."episode_source_cleanup_claims" FROM PUBLIC;

CREATE TABLE public."eval_candidates" (
  id integer DEFAULT nextval('eval_candidates_id_seq'::regclass) NOT NULL,
  tool_name text NOT NULL,
  query text NOT NULL,
  retrieved_slugs text[] DEFAULT '{}'::text[] NOT NULL,
  retrieved_chunk_ids integer[] DEFAULT '{}'::integer[] NOT NULL,
  source_ids text[] DEFAULT '{}'::text[] NOT NULL,
  expand_enabled boolean,
  detail text,
  detail_resolved text,
  vector_enabled boolean NOT NULL,
  expansion_applied boolean NOT NULL,
  latency_ms integer NOT NULL,
  remote boolean NOT NULL,
  job_id integer,
  subagent_id integer,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  as_of_ts timestamp with time zone,
  salience_param text,
  recency_param text,
  salience_resolved text,
  recency_resolved text,
  salience_source text,
  recency_source text,
  embedding_column text,
  schema_pack_per_source jsonb
);

CREATE TABLE public."eval_capture_failures" (
  id integer DEFAULT nextval('eval_capture_failures_id_seq'::regclass) NOT NULL,
  ts timestamp with time zone DEFAULT now() NOT NULL,
  reason text NOT NULL
);

CREATE TABLE public."eval_contradictions_cache" (
  chunk_a_hash text NOT NULL,
  chunk_b_hash text NOT NULL,
  model_id text NOT NULL,
  prompt_version text NOT NULL,
  truncation_policy text NOT NULL,
  verdict jsonb NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  expires_at timestamp with time zone NOT NULL
);

CREATE TABLE public."eval_contradictions_runs" (
  run_id text NOT NULL,
  ran_at timestamp with time zone DEFAULT now() NOT NULL,
  schema_version integer DEFAULT 1 NOT NULL,
  judge_model text NOT NULL,
  prompt_version text NOT NULL,
  queries_evaluated integer NOT NULL,
  queries_with_contradiction integer NOT NULL,
  total_contradictions_flagged integer NOT NULL,
  wilson_ci_lower real NOT NULL,
  wilson_ci_upper real NOT NULL,
  judge_errors_total integer NOT NULL,
  cost_usd_total real NOT NULL,
  duration_ms integer NOT NULL,
  source_tier_breakdown jsonb NOT NULL,
  report_json jsonb NOT NULL
);

CREATE TABLE public."eval_takes_quality_runs" (
  id bigint DEFAULT nextval('eval_takes_quality_runs_id_seq'::regclass) NOT NULL,
  receipt_sha8_corpus text NOT NULL,
  receipt_sha8_prompt text NOT NULL,
  receipt_sha8_models text NOT NULL,
  receipt_sha8_rubric text NOT NULL,
  rubric_version text NOT NULL,
  verdict text NOT NULL,
  overall_score real NOT NULL,
  dim_scores jsonb NOT NULL,
  cost_usd real NOT NULL,
  receipt_json jsonb NOT NULL,
  receipt_disk_path text,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."extract_atoms_page_state" (
  source_incarnation uuid NOT NULL,
  page_id integer NOT NULL,
  content_hash text NOT NULL,
  fail_count integer DEFAULT 0 NOT NULL,
  tombstoned boolean DEFAULT false NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  partial_input_chars integer,
  input_sha256 text
);

ALTER TABLE public."extract_atoms_page_state" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."extract_atoms_transcript_state" (
  source_id text DEFAULT 'default'::text NOT NULL,
  file_path text NOT NULL,
  content_hash text NOT NULL,
  fail_count integer DEFAULT 0 NOT NULL,
  tombstoned boolean DEFAULT false NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  partial_input_chars integer
);

CREATE TABLE public."extract_rollup_7d" (
  kind text NOT NULL,
  source_id text NOT NULL,
  day date NOT NULL,
  cost_usd real DEFAULT 0 NOT NULL,
  halt_count integer DEFAULT 0 NOT NULL,
  eval_fail_count integer DEFAULT 0 NOT NULL,
  eval_pass_count integer DEFAULT 0 NOT NULL,
  round_completed_count integer DEFAULT 0 NOT NULL,
  rollup_write_failures integer DEFAULT 0 NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  expected_limit_count integer DEFAULT 0 NOT NULL,
  halt_reasons jsonb DEFAULT '{}'::jsonb NOT NULL
);

CREATE TABLE public."fact_purges" (
  source_id text NOT NULL,
  visibility text NOT NULL,
  subject text DEFAULT '*'::text NOT NULL,
  fact_hash text NOT NULL,
  request_id uuid,
  actor text,
  reason text,
  purged_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."fact_purges" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."fact_relink_attempts" (
  source_id text NOT NULL,
  fact_id bigint NOT NULL,
  outcome text NOT NULL,
  reason text,
  tier text,
  model text,
  target_slug text,
  run_id text,
  attempted_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."fact_relink_attempts" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."fact_withdrawals" (
  source_id text NOT NULL,
  visibility text NOT NULL,
  subject text DEFAULT '*'::text NOT NULL,
  fact_hash text NOT NULL,
  withdrawn_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."facts" (
  id bigint DEFAULT nextval('facts_id_seq'::regclass) NOT NULL,
  source_id text DEFAULT 'default'::text NOT NULL,
  entity_slug text,
  fact text NOT NULL,
  kind text DEFAULT 'fact'::text NOT NULL,
  visibility text DEFAULT 'private'::text NOT NULL,
  notability text DEFAULT 'medium'::text NOT NULL,
  context text,
  valid_from timestamp with time zone DEFAULT now(),
  valid_until timestamp with time zone,
  expired_at timestamp with time zone,
  superseded_by bigint,
  consolidated_at timestamp with time zone,
  consolidated_into bigint,
  source text NOT NULL,
  source_session text,
  confidence real DEFAULT 1.0 NOT NULL,
  embedding halfvec(__EMBEDDING_DIMS__),
  embedded_at timestamp with time zone,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  row_num integer,
  source_markdown_slug text,
  claim_metric text,
  claim_value double precision,
  claim_unit text,
  claim_period text,
  event_type text,
  dimension text,
  value text,
  value_hash text,
  dim_status text,
  embedding_model text,
  embedded_text_hash text,
  write_request_id uuid,
  write_principal_kind text,
  write_principal_id text,
  last_write_request_id uuid,
  last_write_principal_kind text,
  last_write_principal_id text,
  last_written_at timestamp with time zone,
  attributed_to text,
  trust_tier text DEFAULT 'unknown'::text NOT NULL,
  write_origin jsonb,
  source_window jsonb
);

CREATE TABLE public."files" (
  id integer DEFAULT nextval('files_id_seq'::regclass) NOT NULL,
  source_id text DEFAULT 'default'::text NOT NULL,
  page_slug text,
  page_id integer,
  filename text NOT NULL,
  storage_path text NOT NULL,
  mime_type text,
  size_bytes bigint,
  content_hash text NOT NULL,
  metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."gbrain_cycle_locks" (
  id text NOT NULL,
  holder_pid integer NOT NULL,
  holder_host text,
  acquired_at timestamp with time zone DEFAULT now() NOT NULL,
  ttl_expires_at timestamp with time zone NOT NULL,
  last_refreshed_at timestamp with time zone,
  acquisition_token uuid DEFAULT gen_random_uuid() NOT NULL
);

CREATE TABLE public."git_canonical_brain" (
  singleton integer DEFAULT 1 NOT NULL,
  strict_sources integer DEFAULT 0 NOT NULL
);

ALTER TABLE public."git_canonical_brain" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."guest_marks" (
  page_id integer NOT NULL,
  source_id text NOT NULL,
  slug_at_write text NOT NULL,
  audience_member text NOT NULL,
  group_slug text NOT NULL,
  sender_label text NOT NULL,
  saved_at timestamp with time zone NOT NULL,
  writer_kind text NOT NULL,
  writer_id text NOT NULL,
  request_id text,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."guest_marks" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."guest_promotions" (
  id bigint DEFAULT nextval('guest_promotions_id_seq'::regclass) NOT NULL,
  guest_page_id integer NOT NULL,
  target_source_id text NOT NULL,
  target_slug text NOT NULL,
  promoted_by_kind text NOT NULL,
  promoted_by_id text NOT NULL,
  promoted_at timestamp with time zone DEFAULT now() NOT NULL,
  request_id text
);

ALTER TABLE public."guest_promotions" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."guest_sources" (
  source_id text NOT NULL,
  writers text[] DEFAULT '{}'::text[] NOT NULL,
  trust_ceiling text DEFAULT 'external_untrusted'::text NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."guest_sources" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."ingest_applied_captures" (
  idempotency_key text NOT NULL,
  source_id text NOT NULL,
  slug text NOT NULL,
  result jsonb NOT NULL,
  applied_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."ingest_applied_captures" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."ingest_log" (
  id integer DEFAULT nextval('ingest_log_id_seq'::regclass) NOT NULL,
  source_id text DEFAULT 'default'::text NOT NULL,
  source_type text NOT NULL,
  source_ref text NOT NULL,
  pages_updated jsonb DEFAULT '[]'::jsonb NOT NULL,
  summary text DEFAULT ''::text NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  writer_version text,
  writer_host_id uuid,
  writer_segment_reader boolean
);

CREATE TABLE public."learning_items" (
  id bigint DEFAULT nextval('learning_items_id_seq'::regclass) NOT NULL,
  run_id uuid NOT NULL,
  source_id text NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  kind text NOT NULL,
  target_table text NOT NULL,
  target_id bigint NOT NULL,
  subject_slug text,
  subject_source_id text,
  prior_revision text,
  state text DEFAULT 'pending'::text NOT NULL,
  shown_at timestamp with time zone,
  decided_at timestamp with time zone,
  decided_by text,
  member_id text
);

ALTER TABLE public."learning_items" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."libraries" (
  library_id text NOT NULL,
  library_slug text NOT NULL,
  title text NOT NULL,
  backend text NOT NULL,
  endpoint text,
  region text,
  bucket text,
  prefix text DEFAULT ''::text NOT NULL,
  local_path text,
  credential_ref text,
  adapter_id text NOT NULL,
  manifest_path text,
  status text DEFAULT 'attached'::text NOT NULL,
  access_epoch bigint DEFAULT 1 NOT NULL,
  disconnect_epoch bigint DEFAULT 0 NOT NULL,
  active_snapshot_id text,
  metadata_json jsonb DEFAULT '{}'::jsonb NOT NULL,
  attached_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  disconnected_at timestamp with time zone
);

ALTER TABLE public."libraries" ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public."libraries" FROM PUBLIC;

CREATE TABLE public."library_grants" (
  library_id text NOT NULL,
  principal text NOT NULL,
  granted_by text,
  granted_at timestamp with time zone DEFAULT now() NOT NULL,
  revoked_at timestamp with time zone,
  revoked_by text
);

ALTER TABLE public."library_grants" ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public."library_grants" FROM PUBLIC;

CREATE TABLE public."library_session_taint" (
  session_id text NOT NULL,
  library_slug text NOT NULL,
  tainted_from_ts timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."library_session_taint" ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public."library_session_taint" FROM PUBLIC;

CREATE TABLE public."link_edge_proposals" (
  id bigint DEFAULT nextval('link_edge_proposals_id_seq'::regclass) NOT NULL,
  source_id text NOT NULL,
  from_page_id integer NOT NULL,
  a_to_page_id integer NOT NULL,
  b_to_page_id integer NOT NULL,
  link_type text NOT NULL,
  evidence_hash text NOT NULL,
  status text NOT NULL,
  ending_to_page_id integer,
  close_date date,
  born_closed boolean DEFAULT false NOT NULL,
  model text,
  confidence real,
  cost_usd real,
  generated_line text,
  detail text,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."link_edge_proposals" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."link_relationships" (
  from_page_id integer NOT NULL,
  to_page_id integer NOT NULL,
  link_type text NOT NULL,
  scope text NOT NULL,
  source_id text NOT NULL,
  semantics text NOT NULL,
  valid_ranges datemultirange NOT NULL,
  status_now text NOT NULL,
  first_start date,
  last_start date,
  last_end date,
  undated_present integer DEFAULT 0 NOT NULL,
  undated_past integer DEFAULT 0 NOT NULL,
  disputed boolean DEFAULT false NOT NULL,
  recorded_at timestamp with time zone DEFAULT now() NOT NULL,
  retired_at timestamp with time zone,
  evidence_hash text NOT NULL,
  refreshed_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."link_relationships" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."link_transitions" (
  id bigint DEFAULT nextval('link_transitions_id_seq'::regclass) NOT NULL,
  source_id text NOT NULL,
  from_page_id integer NOT NULL,
  to_page_id integer NOT NULL,
  link_type text NOT NULL,
  kind text NOT NULL,
  occurred_on date NOT NULL,
  date_precision text DEFAULT 'day'::text NOT NULL,
  producer text NOT NULL,
  origin_page_id integer,
  line_hash text DEFAULT ''::text NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  link_source text
);

ALTER TABLE public."link_transitions" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."links" (
  id integer DEFAULT nextval('links_id_seq'::regclass) NOT NULL,
  from_page_id integer NOT NULL,
  to_page_id integer NOT NULL,
  link_type text DEFAULT ''::text NOT NULL,
  context text DEFAULT ''::text NOT NULL,
  link_source text,
  link_kind text,
  origin_page_id integer,
  origin_field text,
  resolution_type text,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  assertion_tense text
);

CREATE TABLE public."loop_suppressions" (
  id bigint DEFAULT nextval('loop_suppressions_id_seq'::regclass) NOT NULL,
  source_id text NOT NULL,
  kind text NOT NULL,
  value text NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."mcp_request_log" (
  id integer DEFAULT nextval('mcp_request_log_id_seq'::regclass) NOT NULL,
  token_name text,
  agent_name text,
  operation text NOT NULL,
  latency_ms integer,
  status text DEFAULT 'success'::text NOT NULL,
  params jsonb,
  error_message text,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."mcp_request_log_rollup" (
  token_name text NOT NULL,
  requests bigint DEFAULT 0 NOT NULL,
  last_used_at timestamp with time zone,
  pruned_through timestamp with time zone
);

ALTER TABLE public."mcp_request_log_rollup" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."mcp_spend_log" (
  id integer DEFAULT nextval('mcp_spend_log_id_seq'::regclass) NOT NULL,
  client_id text,
  token_name text,
  operation text NOT NULL,
  spend_cents numeric(12,4) DEFAULT 0 NOT NULL,
  provider text,
  model text,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  budget_key text
);

CREATE TABLE public."mcp_spend_reservations" (
  reservation_id uuid NOT NULL,
  client_id text,
  job_id bigint,
  estimated_cents numeric(12,4) NOT NULL,
  actual_cents numeric(12,4),
  model text NOT NULL,
  provider text NOT NULL,
  status text NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  settled_at timestamp with time zone,
  expires_at timestamp with time zone NOT NULL,
  estimate_known boolean DEFAULT true NOT NULL,
  usage_unknown_reason text,
  budget_key text
);

CREATE TABLE public."memory_proposals" (
  principal_kind text NOT NULL,
  principal_id text NOT NULL,
  request_id uuid NOT NULL,
  system text NOT NULL,
  external_id text NOT NULL,
  member_id text NOT NULL,
  source_id text NOT NULL,
  source_incarnation uuid NOT NULL,
  kind text NOT NULL,
  operation text NOT NULL,
  slug text NOT NULL,
  to_slug text,
  payload jsonb,
  payload_digest text NOT NULL,
  expected_revision text,
  authority jsonb NOT NULL,
  state text DEFAULT 'awaiting_owner'::text NOT NULL,
  reason text,
  error_code text,
  decided_by text,
  decided_at timestamp with time zone,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  expires_at timestamp with time zone NOT NULL
);

ALTER TABLE public."memory_proposals" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."mention_gazetteer_entries" (
  source_id text NOT NULL,
  name_norm text NOT NULL,
  target_slug text NOT NULL,
  case_sensitive boolean DEFAULT false NOT NULL
);

ALTER TABLE public."mention_gazetteer_entries" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."mention_index_status" (
  source_id text NOT NULL,
  generation bigint DEFAULT 0 NOT NULL,
  state text DEFAULT 'pending'::text NOT NULL,
  pending integer DEFAULT 0 NOT NULL,
  counted_at timestamp with time zone,
  last_pass_at timestamp with time zone,
  policy_fingerprint text,
  error text,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."mention_index_status" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."migration_impact_log" (
  id bigint DEFAULT nextval('migration_impact_log_id_seq'::regclass) NOT NULL,
  remediation_id text NOT NULL,
  metric_name text NOT NULL,
  metric_before numeric,
  metric_after numeric,
  job_id bigint,
  source_id text,
  brain_id text,
  started_at timestamp with time zone,
  idempotency_key text,
  applied_at timestamp with time zone DEFAULT now() NOT NULL,
  applied_by text,
  details jsonb DEFAULT '{}'::jsonb
);

CREATE TABLE public."minion_attachments" (
  id integer DEFAULT nextval('minion_attachments_id_seq'::regclass) NOT NULL,
  job_id integer NOT NULL,
  filename text NOT NULL,
  content_type text NOT NULL,
  content bytea,
  storage_uri text,
  size_bytes integer NOT NULL,
  sha256 text NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public.minion_attachments ALTER COLUMN content SET STORAGE EXTERNAL;

CREATE TABLE public."minion_budget_log" (
  id bigint DEFAULT nextval('minion_budget_log_id_seq'::regclass) NOT NULL,
  job_id bigint,
  owner_id bigint,
  event_type text NOT NULL,
  cents_delta integer NOT NULL,
  turn_index integer,
  model text,
  occurred_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."minion_inbox" (
  id integer DEFAULT nextval('minion_inbox_id_seq'::regclass) NOT NULL,
  job_id integer NOT NULL,
  sender text NOT NULL,
  payload jsonb NOT NULL,
  sent_at timestamp with time zone DEFAULT now() NOT NULL,
  read_at timestamp with time zone
);

CREATE TABLE public."minion_jobs" (
  id integer DEFAULT nextval('minion_jobs_id_seq'::regclass) NOT NULL,
  name text NOT NULL,
  queue text DEFAULT 'default'::text NOT NULL,
  status text DEFAULT 'waiting'::text NOT NULL,
  priority integer DEFAULT 0 NOT NULL,
  submission_authority jsonb,
  claim_generation bigint DEFAULT 0 NOT NULL,
  data jsonb DEFAULT '{}'::jsonb NOT NULL,
  max_attempts integer DEFAULT 3 NOT NULL,
  attempts_made integer DEFAULT 0 NOT NULL,
  attempts_started integer DEFAULT 0 NOT NULL,
  backoff_type text DEFAULT 'exponential'::text NOT NULL,
  backoff_delay integer DEFAULT 1000 NOT NULL,
  backoff_jitter real DEFAULT 0.2 NOT NULL,
  stalled_counter integer DEFAULT 0 NOT NULL,
  max_stalled integer DEFAULT 5 NOT NULL,
  lock_token text,
  lock_until timestamp with time zone,
  delay_until timestamp with time zone,
  parent_job_id integer,
  on_child_fail text DEFAULT 'fail_parent'::text NOT NULL,
  tokens_input integer DEFAULT 0 NOT NULL,
  tokens_output integer DEFAULT 0 NOT NULL,
  tokens_cache_read integer DEFAULT 0 NOT NULL,
  depth integer DEFAULT 0 NOT NULL,
  max_children integer,
  timeout_ms integer,
  lock_duration_ms integer,
  timeout_at timestamp with time zone,
  remove_on_complete boolean DEFAULT false NOT NULL,
  remove_on_fail boolean DEFAULT false NOT NULL,
  idempotency_key text,
  private_queue_owner_job_id integer,
  private_queue_owner_token text,
  private_queue_lease_until timestamp with time zone,
  result jsonb,
  progress jsonb,
  error_text text,
  stacktrace jsonb DEFAULT '[]'::jsonb,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  started_at timestamp with time zone,
  finished_at timestamp with time zone,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  quiet_hours jsonb,
  stagger_key text,
  budget_remaining_cents integer,
  budget_owner_job_id bigint,
  budget_root_owner_id bigint,
  spend_authorization jsonb,
  spend_claim_token bigint
);

CREATE TABLE public."minion_lease_pressure_log" (
  id bigint DEFAULT nextval('minion_lease_pressure_log_id_seq'::regclass) NOT NULL,
  job_id bigint,
  lease_key text NOT NULL,
  active_at_bounce integer NOT NULL,
  max_concurrent integer NOT NULL,
  bounced_at timestamp with time zone DEFAULT now() NOT NULL,
  queue_name text,
  job_name text,
  model text,
  provider text,
  root_owner_id bigint
);

CREATE TABLE public."minion_self_fix_log" (
  id bigint DEFAULT nextval('minion_self_fix_log_id_seq'::regclass) NOT NULL,
  parent_id bigint,
  child_id bigint,
  classifier_bucket text NOT NULL,
  chain_depth integer NOT NULL,
  policy_applied text,
  outcome text,
  occurred_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."model_batch_attempts" (
  batch_id text NOT NULL,
  custom_id text NOT NULL,
  item_id bigint,
  request_hash text NOT NULL,
  reserved_usd double precision DEFAULT 0 NOT NULL,
  outcome text,
  usage text,
  settled_usd double precision
);

ALTER TABLE public."model_batch_attempts" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."model_batch_items" (
  id bigint DEFAULT nextval('model_batch_items_id_seq'::regclass) NOT NULL,
  phase text NOT NULL,
  source_id text NOT NULL,
  origin_kind text NOT NULL,
  origin_key text NOT NULL,
  request_hash text NOT NULL,
  generation integer DEFAULT 1 NOT NULL,
  state text NOT NULL,
  batch_attempts integer DEFAULT 0 NOT NULL,
  result_body text,
  publication_ref text,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  applied_at timestamp with time zone
);

ALTER TABLE public."model_batch_items" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."model_batch_source_grants" (
  source_id text NOT NULL,
  source_incarnation text NOT NULL,
  warning_version integer NOT NULL,
  granted_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."model_batch_source_grants" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."model_batches" (
  id text NOT NULL,
  provider text DEFAULT 'anthropic'::text NOT NULL,
  provider_batch_id text,
  phase text NOT NULL,
  source_id text NOT NULL,
  source_incarnation text,
  model text NOT NULL,
  scope_fingerprint text NOT NULL,
  state text NOT NULL,
  request_count integer NOT NULL,
  manifest_hash text NOT NULL,
  reserved_usd double precision DEFAULT 0 NOT NULL,
  settled_usd double precision DEFAULT 0 NOT NULL,
  spend_reservations text,
  last_error text,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  expires_at timestamp with time zone,
  ended_at timestamp with time zone,
  collected_at timestamp with time zone,
  deleted_at timestamp with time zone
);

ALTER TABLE public."model_batches" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."needs_rederive" (
  derived_table text NOT NULL,
  derived_id text NOT NULL,
  source_id text,
  request_id uuid,
  reason text NOT NULL,
  marked_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."needs_rederive" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."oauth_clients" (
  client_id text NOT NULL,
  client_secret_hash text,
  client_name text NOT NULL,
  redirect_uris text[],
  grant_types text[] DEFAULT '{client_credentials}'::text[],
  scope text,
  token_endpoint_auth_method text,
  client_id_issued_at bigint,
  client_secret_expires_at bigint,
  token_ttl integer,
  deleted_at timestamp with time zone,
  source_id text,
  federated_read text[] DEFAULT '{}'::text[] NOT NULL,
  budget_usd_per_day numeric(10,2),
  bound_tools text[],
  bound_source_id text,
  bound_brain_id text,
  bound_slug_prefixes text[],
  bound_max_concurrent integer DEFAULT 1 NOT NULL,
  surface text,
  surface_set_by text,
  allowed_operations text[],
  delegated_slug_prefixes text[],
  delegated_namespace text DEFAULT 'prefixes'::text NOT NULL,
  grant_profile text,
  grant_revision integer DEFAULT 0 NOT NULL,
  grant_repair_reasons text[] DEFAULT '{}'::text[] NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  source_grant text,
  takes_holders text[],
  min_trust text,
  registered_via text,
  private_pages text DEFAULT 'none'::text NOT NULL,
  member_id text,
  may_act_for text[],
  attest_actor text,
  attest_ops text[],
  attest_sources text[],
  attest_read text,
  reads_unscoped timestamp with time zone,
  private_facts text DEFAULT 'none'::text NOT NULL,
  read_shared_revision integer
);

ALTER TABLE public."oauth_clients" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."oauth_codes" (
  code_hash text NOT NULL,
  client_id text NOT NULL,
  scopes text[],
  code_challenge text NOT NULL,
  code_challenge_method text DEFAULT 'S256'::text NOT NULL,
  redirect_uri text NOT NULL,
  state text,
  resource text,
  expires_at bigint NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."oauth_codes" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."oauth_grant_audit" (
  id bigint DEFAULT nextval('oauth_grant_audit_id_seq'::regclass) NOT NULL,
  client_id text NOT NULL,
  actor text NOT NULL,
  action text NOT NULL,
  revision integer NOT NULL,
  before_grant jsonb,
  after_grant jsonb NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."oauth_refresh_rotations" (
  token_hash text NOT NULL,
  client_id text NOT NULL,
  family_id text NOT NULL,
  replaced_by_hash text NOT NULL,
  rotated_at_ms bigint NOT NULL,
  expires_at bigint NOT NULL,
  sealed_pair text
);

ALTER TABLE public."oauth_refresh_rotations" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."oauth_tokens" (
  token_hash text NOT NULL,
  token_type text NOT NULL,
  client_id text NOT NULL,
  scopes text[],
  expires_at bigint,
  resource text,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  grant_type text,
  family_id text
);

ALTER TABLE public."oauth_tokens" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."op_checkpoint_paths" (
  op text NOT NULL,
  fingerprint text NOT NULL,
  path text NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."op_checkpoints" (
  op text NOT NULL,
  fingerprint text NOT NULL,
  completed_keys jsonb DEFAULT '[]'::jsonb NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."open_loops" (
  id bigint DEFAULT nextval('open_loops_id_seq'::regclass) NOT NULL,
  source_id text NOT NULL,
  dedup_key text NOT NULL,
  loop_type text NOT NULL,
  counterparty_slug text,
  counterparty_email text,
  summary text NOT NULL,
  evidence jsonb DEFAULT '[]'::jsonb NOT NULL,
  thread_id text,
  page_slug text,
  due_at timestamp with time zone,
  status text DEFAULT 'open'::text NOT NULL,
  detector text NOT NULL,
  confidence real DEFAULT 1.0 NOT NULL,
  fact_id bigint,
  opened_at timestamp with time zone DEFAULT now() NOT NULL,
  last_activity_at timestamp with time zone DEFAULT now() NOT NULL,
  closed_at timestamp with time zone,
  closed_by text,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  counterparty_source_id text
);

CREATE TABLE public."owner_only_marks" (
  row_table text NOT NULL,
  row_id text NOT NULL,
  marked_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."owner_only_marks" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."page_aliases" (
  id bigint DEFAULT nextval('page_aliases_id_seq'::regclass) NOT NULL,
  source_id text NOT NULL,
  alias_norm text NOT NULL,
  slug text NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  origin text DEFAULT 'frontmatter'::text NOT NULL,
  case_sensitive boolean DEFAULT false NOT NULL,
  alias_text text
);

CREATE TABLE public."page_body_manifest" (
  page_id integer NOT NULL,
  occurrence_id bigint NOT NULL,
  gen_from bigint NOT NULL,
  gen_to bigint,
  seq integer NOT NULL,
  region text NOT NULL,
  source_id text NOT NULL,
  sha256 bytea NOT NULL,
  byte_start bigint NOT NULL,
  byte_len integer NOT NULL,
  line_start bigint NOT NULL,
  line_count integer NOT NULL,
  cut_kind text NOT NULL,
  entry_state jsonb NOT NULL,
  protected_regions jsonb DEFAULT '[]'::jsonb NOT NULL,
  facts_slots jsonb DEFAULT '[]'::jsonb NOT NULL,
  static_proj_bytes bigint NOT NULL,
  static_proj_lines integer NOT NULL,
  outline jsonb DEFAULT '[]'::jsonb NOT NULL,
  date_min date,
  date_max date,
  hash_state bytea NOT NULL,
  staging_id uuid,
  staging_key uuid GENERATED ALWAYS AS (COALESCE(staging_id, '__NIL_STAGING_UUID__'::uuid)) STORED NOT NULL
);

CREATE TABLE public."page_body_staging_parts" (
  staging_id uuid NOT NULL,
  part_no integer NOT NULL,
  byte_start bigint NOT NULL,
  byte_len integer NOT NULL,
  sha256 bytea NOT NULL,
  body bytea NOT NULL
);

CREATE TABLE public."page_body_staging_texts" (
  staging_id uuid NOT NULL,
  source_id text NOT NULL,
  sha256 bytea NOT NULL
);

CREATE TABLE public."page_body_stagings" (
  id uuid NOT NULL,
  kind text NOT NULL,
  principal_kind text NOT NULL,
  principal_id text NOT NULL,
  client_request_id uuid NOT NULL,
  source_id text NOT NULL,
  source_incarnation uuid NOT NULL,
  slug text NOT NULL,
  page_id integer,
  mode text NOT NULL,
  base_revision uuid,
  base_generation bigint,
  declared_bytes bigint NOT NULL,
  declared_sha256 bytea,
  received_bytes bigint DEFAULT 0 NOT NULL,
  next_part integer DEFAULT 0 NOT NULL,
  reserved_bytes bigint NOT NULL,
  state text DEFAULT 'open'::text NOT NULL,
  commit_request_id uuid,
  idle_expires_at timestamp with time zone NOT NULL,
  hard_expires_at timestamp with time zone NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."page_derivation_spend" (
  page_id integer NOT NULL,
  family text NOT NULL,
  spent_usd double precision DEFAULT 0 NOT NULL,
  reserved_usd double precision DEFAULT 0 NOT NULL,
  reserved_at timestamp with time zone,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."page_embedding_budget" (
  page_id integer NOT NULL,
  state text DEFAULT 'open'::text NOT NULL,
  reason text,
  embedding_signature text,
  spent_usd double precision DEFAULT 0 NOT NULL,
  reserved_usd double precision DEFAULT 0 NOT NULL,
  reserved_at timestamp with time zone,
  unpriced_calls integer DEFAULT 0 NOT NULL,
  cap_usd double precision,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."page_extraction_state" (
  page_id integer NOT NULL,
  pipeline text NOT NULL,
  pipeline_version integer NOT NULL,
  watermark_bytes bigint,
  watermark_sha256 text,
  input_truncated jsonb,
  covered_revision text,
  covered_extractable_hash text,
  policy_hash text,
  lineage_hash text,
  outcome text,
  first_pending_at timestamp with time zone,
  last_attempted_revision text,
  last_attempted_at timestamp with time zone,
  next_retry_at timestamp with time zone,
  consecutive_failures integer DEFAULT 0 NOT NULL,
  failure_budget_spent integer DEFAULT 0 NOT NULL,
  last_error_code text,
  authority_request_id uuid,
  write_policy jsonb,
  in_flight_attempt_id uuid,
  in_flight_owner text,
  in_flight_lease_expires_at timestamp with time zone,
  dispatched_at timestamp with time zone,
  in_flight_idempotency_key text,
  provider_batch_ref text,
  watermark_updated_at timestamp with time zone,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."page_facts_reconcile" (
  page_id integer NOT NULL,
  reconciled_revision uuid,
  reconciled_at timestamp with time zone,
  outcome text NOT NULL,
  attempted_revision uuid,
  attempted_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."page_facts_reconcile" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."page_generation_clock" (
  id integer NOT NULL,
  value bigint DEFAULT 0 NOT NULL
);

CREATE TABLE public."page_label_guards" (
  page_id integer NOT NULL,
  tier text NOT NULL,
  set_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."page_label_guards" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."page_mention_state" (
  page_id integer NOT NULL,
  source_id text NOT NULL,
  mention_revision uuid,
  mention_version integer,
  mention_generation bigint,
  mentions_scanned_at timestamp with time zone,
  alias_revision uuid,
  alias_version integer,
  aliases_refreshed_at timestamp with time zone
);

ALTER TABLE public."page_mention_state" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."page_projection_jobs" (
  source_incarnation uuid NOT NULL,
  slug text NOT NULL,
  revision uuid NOT NULL,
  reason text NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."page_purges" (
  source_id text NOT NULL,
  content_hash text NOT NULL,
  slug text NOT NULL,
  request_id uuid,
  purged_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."page_purges" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."page_retrievals" (
  page_id integer NOT NULL,
  last_retrieved_at timestamp with time zone NOT NULL
);

CREATE TABLE public."page_segment_derivation_purge_pages" (
  request_id uuid NOT NULL,
  page_id integer NOT NULL
);

CREATE TABLE public."page_segment_derivation_purges" (
  request_id uuid NOT NULL,
  source_id text NOT NULL,
  needles text[] NOT NULL,
  patterns text[] NOT NULL,
  page_ids integer[] DEFAULT '{}'::integer[] NOT NULL,
  phase text DEFAULT 'sweep'::text NOT NULL,
  recheck integer[],
  found integer DEFAULT 0 NOT NULL,
  cursor_page integer,
  cursor_pipeline text,
  cursor_occurrence bigint,
  batch_rows integer,
  stalled_at timestamp with time zone,
  stalled_reason text,
  pending_reason text,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."page_segment_derivations" (
  page_id integer NOT NULL,
  pipeline text NOT NULL,
  occurrence_id bigint NOT NULL,
  pipeline_version integer NOT NULL,
  segment_sha256 bytea NOT NULL,
  context_hash bytea NOT NULL,
  state text NOT NULL,
  output jsonb,
  receipt jsonb,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."page_segment_texts" (
  source_id text NOT NULL,
  sha256 bytea NOT NULL,
  byte_len integer NOT NULL,
  line_count integer NOT NULL,
  body bytea NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public.page_segment_texts ALTER COLUMN body SET STORAGE EXTERNAL;

CREATE TABLE public."page_versions" (
  id integer DEFAULT nextval('page_versions_id_seq'::regclass) NOT NULL,
  page_id integer NOT NULL,
  compiled_truth text,
  frontmatter jsonb DEFAULT '{}'::jsonb NOT NULL,
  snapshot_at timestamp with time zone DEFAULT now() NOT NULL,
  knowledge_revision uuid,
  timeline text,
  title text,
  type text,
  tags jsonb,
  is_deleted boolean,
  source_path text,
  write_request_id uuid,
  write_principal_kind text,
  write_principal_id text,
  archived_write_request_id uuid,
  archived_principal_kind text,
  archived_principal_id text,
  trust_tier text,
  write_origin jsonb,
  body_storage text DEFAULT 'inline'::text NOT NULL,
  body_generation bigint,
  body_bytes bigint,
  content_hash text,
  change_reason text,
  successor_pruned boolean
);

CREATE TABLE public."page_view_digests" (
  page_id integer NOT NULL,
  revision text NOT NULL,
  view text NOT NULL,
  audience text NOT NULL,
  total_bytes bigint NOT NULL,
  total_lines bigint NOT NULL,
  sha256 text,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."page_write_guards" (
  source_incarnation uuid NOT NULL,
  slug text NOT NULL
);

CREATE TABLE public."pages" (
  id integer DEFAULT nextval('pages_id_seq'::regclass) NOT NULL,
  source_id text DEFAULT 'default'::text NOT NULL,
  slug text NOT NULL,
  type text NOT NULL,
  page_kind text DEFAULT 'markdown'::text NOT NULL,
  title text NOT NULL,
  compiled_truth text DEFAULT ''::text,
  timeline text DEFAULT ''::text,
  frontmatter jsonb DEFAULT '{}'::jsonb NOT NULL,
  content_hash text,
  emotional_weight real DEFAULT 0.0 NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  deleted_at timestamp with time zone,
  effective_date timestamp with time zone,
  effective_date_source text,
  import_filename text,
  salience_touched_at timestamp with time zone,
  last_retrieved_at timestamp with time zone,
  links_extracted_at timestamp with time zone,
  database_only_reason text,
  contextual_retrieval_mode text,
  corpus_generation text,
  generation bigint DEFAULT 1 NOT NULL,
  search_vector tsvector,
  knowledge_revision uuid DEFAULT gen_random_uuid() NOT NULL,
  text_projection_revision uuid,
  emotional_weight_recomputed_at timestamp with time zone,
  chunker_version smallint DEFAULT 1 NOT NULL,
  source_path text,
  ingested_via text,
  ingested_at timestamp with time zone,
  source_uri text,
  source_kind text,
  embedding_signature text,
  links_attendance_blocked_revision uuid,
  links_attendance_blocked_at timestamp with time zone,
  revision_write_request_id uuid,
  revision_principal_kind text,
  revision_principal_id text,
  trust_tier text DEFAULT 'unknown'::text NOT NULL,
  write_origin jsonb,
  body_storage text DEFAULT 'inline'::text NOT NULL,
  body_bytes bigint,
  truth_bytes bigint,
  body_lines bigint,
  body_generation bigint DEFAULT 0 NOT NULL,
  segment_count integer,
  segmenter_version integer,
  body_flags jsonb,
  truth_lead text,
  timeline_lead text,
  links_extract_failure jsonb,
  withheld_source_path text,
  page_readers text[],
  folder_rule_ids text[],
  version_history_gap_at timestamp with time zone,
  content_author text,
  content_author_hash text
);

CREATE TABLE public."people_candidate_labels" (
  source_id text NOT NULL,
  candidate_id text NOT NULL,
  evidence_hash text NOT NULL,
  label text NOT NULL,
  model text NOT NULL,
  suggested_aliases jsonb DEFAULT '[]'::jsonb NOT NULL,
  fact_ids bigint[] DEFAULT '{}'::bigint[] NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."people_candidate_labels" ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public."people_candidate_labels" FROM PUBLIC;

CREATE TABLE public."people_promotion_receipts" (
  id text NOT NULL,
  source_id text NOT NULL,
  source_incarnation text NOT NULL,
  candidate_id text NOT NULL,
  digest text NOT NULL,
  mode text NOT NULL,
  target_slug text NOT NULL,
  state text NOT NULL,
  step text DEFAULT 'page'::text NOT NULL,
  plan jsonb NOT NULL,
  page_request_id text,
  move_request_id text,
  page_revision text,
  outcome jsonb,
  invalidated_reason text,
  lease_until timestamp with time zone,
  lease_holder text,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."people_promotion_receipts" ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public."people_promotion_receipts" FROM PUBLIC;

CREATE TABLE public."persistence_brain" (
  singleton integer NOT NULL,
  brain_id uuid DEFAULT gen_random_uuid() NOT NULL,
  enabled boolean DEFAULT false NOT NULL,
  activated_at timestamp with time zone,
  writer_protocol_floor integer DEFAULT 1 NOT NULL,
  skill_bundles_enabled boolean DEFAULT false NOT NULL,
  writer_version_cutoff timestamp with time zone,
  mode_epoch bigint DEFAULT 1 NOT NULL,
  retired_hosts uuid[] DEFAULT '{}'::uuid[] NOT NULL
);

CREATE TABLE public."persistence_consumers" (
  host_id uuid NOT NULL,
  pid integer NOT NULL,
  nonce text NOT NULL,
  pid_ns text,
  kind text NOT NULL,
  mode text NOT NULL,
  started_at timestamp with time zone DEFAULT now() NOT NULL,
  renewed_at timestamp with time zone DEFAULT now() NOT NULL,
  restart_required boolean DEFAULT false NOT NULL,
  root_barrier_age_ms integer,
  pool jsonb,
  host_json_path text NOT NULL,
  persistence_home text NOT NULL,
  minted_under jsonb,
  version text NOT NULL,
  boot_id text,
  process_start text,
  segment_reader boolean,
  capabilities text[] DEFAULT '{}'::text[] NOT NULL
);

CREATE TABLE public."persistence_counters" (
  key text NOT NULL,
  outstanding_count bigint DEFAULT 0 NOT NULL,
  intent_bytes bigint DEFAULT 0 NOT NULL,
  lifetime_ids bigint DEFAULT 0 NOT NULL,
  terminal_bytes bigint DEFAULT 0 NOT NULL,
  recovery_bytes bigint DEFAULT 0 NOT NULL
);

CREATE TABLE public."persistence_effects" (
  id bigint DEFAULT nextval('persistence_effects_id_seq'::regclass) NOT NULL,
  request_id uuid NOT NULL,
  kind text NOT NULL,
  revision uuid,
  data jsonb NOT NULL,
  state text DEFAULT 'queued'::text NOT NULL,
  execution_token uuid,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  source_id text,
  source_incarnation uuid,
  worktree_id uuid,
  claim_expires_at timestamp with time zone,
  next_attempt_at timestamp with time zone DEFAULT now() NOT NULL,
  attempts integer DEFAULT 0 NOT NULL,
  error_code text,
  outcome jsonb,
  recovery jsonb,
  recovery_bytes bigint DEFAULT 0 NOT NULL,
  claim_owner jsonb
);

CREATE TABLE public."persistence_graduation" (
  singleton smallint DEFAULT 1 NOT NULL,
  role text NOT NULL,
  run_id uuid NOT NULL,
  state text NOT NULL,
  source_brain_id uuid,
  source_data_dir text,
  cutover_sequence bigint,
  trigger_bypass text,
  table_receipts jsonb,
  replay_probe jsonb,
  timings jsonb DEFAULT '{}'::jsonb NOT NULL,
  doctor jsonb,
  rollback jsonb,
  graduated_at timestamp with time zone,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."persistence_host_bindings" (
  worktree_id uuid NOT NULL,
  host_id uuid NOT NULL,
  local_path text NOT NULL,
  coordination_path text NOT NULL,
  git_durability text
);

CREATE TABLE public."persistence_local_writers" (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  lane text NOT NULL,
  credential_hash text NOT NULL,
  grant_ceiling jsonb NOT NULL,
  revoked_at timestamp with time zone,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."persistence_requests" (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  principal_kind text NOT NULL,
  principal_id text NOT NULL,
  request_id uuid NOT NULL,
  operation text NOT NULL,
  source_id text NOT NULL,
  source_incarnation uuid NOT NULL,
  page_id integer,
  slug text NOT NULL,
  worktree_id uuid,
  topology_generation bigint,
  digest text NOT NULL,
  intent jsonb,
  authority jsonb NOT NULL,
  sequence bigint DEFAULT nextval('persistence_requests_sequence_seq'::regclass) NOT NULL,
  state text DEFAULT 'queued'::text NOT NULL,
  execution_token uuid,
  claim_expires_at timestamp with time zone,
  recovery jsonb,
  recovery_bytes bigint DEFAULT 0 NOT NULL,
  intent_bytes bigint NOT NULL,
  terminal_reservation bigint NOT NULL,
  outcome jsonb,
  error_code text,
  error_message text,
  blocked_reason text,
  compacted boolean DEFAULT false NOT NULL,
  publication_started boolean DEFAULT false NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  completed_at timestamp with time zone,
  target_kind text DEFAULT 'page'::text NOT NULL,
  protocol_version integer DEFAULT 1 NOT NULL,
  admitter_version text,
  admitter_host_id uuid,
  consumer_version text,
  consumer_host_id uuid,
  published_at timestamp with time zone,
  error_detail jsonb,
  claim_phase jsonb,
  preparation_attempts integer DEFAULT 0 NOT NULL,
  client_request_id text,
  admitter_segment_reader boolean,
  consumer_segment_reader boolean,
  transient_interruptions integer DEFAULT 0 NOT NULL,
  next_attempt_at timestamp with time zone,
  deferred_refresh_id uuid,
  deferred_import_from text
);

CREATE TABLE public."persistence_source_bindings" (
  source_id text NOT NULL,
  source_incarnation uuid NOT NULL,
  worktree_id uuid NOT NULL,
  relative_path text DEFAULT ''::text NOT NULL,
  topology_generation bigint DEFAULT 1 NOT NULL
);

CREATE TABLE public."persistence_topology_changes" (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  principal_id uuid NOT NULL,
  request_id uuid NOT NULL,
  digest text NOT NULL,
  operation text NOT NULL,
  source_id text NOT NULL,
  source_incarnation uuid,
  worktree_ids uuid[] DEFAULT '{}'::uuid[] NOT NULL,
  state text NOT NULL,
  recovery jsonb,
  recovery_bytes bigint DEFAULT 0 NOT NULL,
  intent_bytes bigint DEFAULT 0 NOT NULL,
  terminal_bytes bigint DEFAULT 2048 NOT NULL,
  outcome jsonb,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."persistence_worktree_refreshes" (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  worktree_id uuid NOT NULL,
  source_ids text[] NOT NULL,
  principal_id uuid NOT NULL,
  owner_epoch bigint NOT NULL,
  topology_generation bigint NOT NULL,
  state text NOT NULL,
  old_head text NOT NULL,
  target_head text NOT NULL,
  upstream_ref text NOT NULL,
  preserved_uncommitted text[] DEFAULT '{}'::text[] NOT NULL,
  outcome jsonb DEFAULT '{}'::jsonb NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  completed_at timestamp with time zone,
  barrier_sequence bigint,
  released_at timestamp with time zone
);

CREATE TABLE public."persistence_worktrees" (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  owner_host_id uuid,
  owner_epoch bigint DEFAULT 0 NOT NULL,
  topology_generation bigint DEFAULT 1 NOT NULL,
  state text DEFAULT 'active'::text NOT NULL,
  manifest jsonb,
  heartbeat_at timestamp with time zone,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."persistence_writer_protocols" (
  worktree_id uuid NOT NULL,
  host_id uuid NOT NULL,
  owner_epoch bigint NOT NULL,
  protocol_version integer NOT NULL,
  registered_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."persistence_writer_protocols" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."pinned_questions" (
  id bigint DEFAULT nextval('pinned_questions_id_seq'::regclass) NOT NULL,
  source_id text NOT NULL,
  slug text NOT NULL,
  question text NOT NULL,
  scope_slug_prefix text,
  scope_entity text,
  state text DEFAULT 'active'::text NOT NULL,
  inactive_reason text,
  publish_mode text DEFAULT 'publish'::text NOT NULL,
  model text,
  cooldown_days real,
  origin text DEFAULT 'pin'::text NOT NULL,
  created_by text NOT NULL,
  revision bigint DEFAULT 1 NOT NULL,
  answer_revision integer DEFAULT 0 NOT NULL,
  answer text,
  answer_model text,
  last_refresh_at timestamp with time zone,
  last_attempt_at timestamp with time zone,
  last_error text,
  watermark_generation bigint,
  watermark_fact_id bigint,
  watermark_at timestamp with time zone,
  lease_token text,
  lease_owner text,
  lease_expires_at timestamp with time zone,
  refresh_attempts integer DEFAULT 0 NOT NULL,
  spend_usd double precision DEFAULT 0 NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  archived_at timestamp with time zone
);

ALTER TABLE public."pinned_questions" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."planner_stats_deltas" (
  id bigint DEFAULT nextval('planner_stats_deltas_id_seq'::regclass) NOT NULL,
  table_name text NOT NULL,
  n bigint NOT NULL
);

CREATE TABLE public."planner_stats_state" (
  table_name text NOT NULL,
  analyzed_through bigint DEFAULT 0 NOT NULL,
  analyzed_at timestamp with time zone,
  last_analyze_ms integer
);

CREATE TABLE public."query_cache" (
  id text NOT NULL,
  query_text text NOT NULL,
  source_id text DEFAULT 'default'::text NOT NULL,
  embedding halfvec(__EMBEDDING_DIMS__),
  results jsonb DEFAULT '[]'::jsonb NOT NULL,
  meta jsonb DEFAULT '{}'::jsonb NOT NULL,
  ttl_seconds integer DEFAULT 3600 NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  hit_count integer DEFAULT 0 NOT NULL,
  last_hit_at timestamp with time zone,
  knobs_hash text,
  page_generations jsonb DEFAULT '{}'::jsonb NOT NULL,
  max_generation_at_store bigint DEFAULT 0 NOT NULL
);

CREATE TABLE public."question_evidence" (
  id bigint DEFAULT nextval('question_evidence_id_seq'::regclass) NOT NULL,
  question_id bigint NOT NULL,
  answer_revision integer NOT NULL,
  sentence_id text NOT NULL,
  kind text NOT NULL,
  source_id text NOT NULL,
  page_id integer,
  page_slug text,
  page_generation bigint,
  page_revision text,
  item_id bigint,
  content_hash text,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."question_evidence" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."raw_data" (
  id integer DEFAULT nextval('raw_data_id_seq'::regclass) NOT NULL,
  page_id integer NOT NULL,
  source text NOT NULL,
  data jsonb NOT NULL,
  fetched_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."reason_purge_tombstones" (
  source_id text NOT NULL,
  commit_sha text NOT NULL,
  path text NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."reason_purge_tombstones" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."retrieval_event_links" (
  event_id text NOT NULL,
  source_id text NOT NULL,
  edge_key text NOT NULL,
  to_slug text NOT NULL
);

CREATE TABLE public."retrieval_event_pages" (
  event_id text NOT NULL,
  source_id text NOT NULL,
  slug text NOT NULL,
  content_hash text,
  rank integer NOT NULL,
  cited boolean DEFAULT false NOT NULL
);

CREATE TABLE public."retrieval_events" (
  id text NOT NULL,
  client_id text DEFAULT 'local'::text NOT NULL,
  op text NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."retrieval_feedback" (
  event_id text NOT NULL,
  signal text NOT NULL,
  element_kind text NOT NULL,
  source_id text NOT NULL,
  element_key text NOT NULL,
  client_id text DEFAULT 'local'::text NOT NULL,
  rating smallint NOT NULL,
  weight_before real NOT NULL,
  weight_after real NOT NULL,
  applied_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."retrieval_weights" (
  source_id text NOT NULL,
  element_kind text NOT NULL,
  element_key text NOT NULL,
  weight real DEFAULT 0.5 NOT NULL,
  content_hash text,
  updates integer DEFAULT 0 NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."search_telemetry" (
  date text NOT NULL,
  mode text NOT NULL,
  intent text NOT NULL,
  count integer DEFAULT 0 NOT NULL,
  sum_results integer DEFAULT 0 NOT NULL,
  sum_tokens integer DEFAULT 0 NOT NULL,
  sum_budget_dropped integer DEFAULT 0 NOT NULL,
  cache_hit integer DEFAULT 0 NOT NULL,
  cache_miss integer DEFAULT 0 NOT NULL,
  first_seen timestamp with time zone DEFAULT now() NOT NULL,
  last_seen timestamp with time zone DEFAULT now() NOT NULL,
  sum_rank1_score double precision DEFAULT 0 NOT NULL,
  count_rank1 integer DEFAULT 0 NOT NULL,
  rank1_lt_solid integer DEFAULT 0 NOT NULL,
  rank1_solid integer DEFAULT 0 NOT NULL,
  rank1_high integer DEFAULT 0 NOT NULL
);

CREATE TABLE public."secret_store" (
  id text NOT NULL,
  source_id text NOT NULL,
  rule text NOT NULL,
  ciphertext text NOT NULL,
  nonce text NOT NULL,
  tag text NOT NULL,
  key_id text NOT NULL,
  key_host text DEFAULT ''::text NOT NULL,
  value_mac text NOT NULL,
  status text DEFAULT 'active'::text NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."secret_store" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."secret_store_occurrence" (
  id bigint DEFAULT nextval('secret_store_occurrence_id_seq'::regclass) NOT NULL,
  entry_id text NOT NULL,
  source_id text NOT NULL,
  page_id integer,
  slug text,
  field text NOT NULL,
  origin text NOT NULL,
  commit_sha text,
  path text,
  line integer,
  pre_field_sha256 text,
  created_by text DEFAULT ''::text NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."secret_store_occurrence" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."session_context_state" (
  source_id text NOT NULL,
  client_id text DEFAULT 'local'::text NOT NULL,
  session_id text NOT NULL,
  standing_entities jsonb DEFAULT '[]'::jsonb NOT NULL,
  surfaced_slugs jsonb DEFAULT '[]'::jsonb NOT NULL,
  checkpoint_manifest jsonb DEFAULT '[]'::jsonb NOT NULL,
  last_wake_at timestamp with time zone,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  facts_cursor_at timestamp with time zone,
  facts_cursor_id bigint,
  degraded_wakes integer DEFAULT 0 NOT NULL
);

CREATE TABLE public."shared_skill_delivery_batches" (
  token uuid NOT NULL,
  installation_id uuid NOT NULL,
  epoch bigint NOT NULL,
  sequence bigint NOT NULL,
  view_token text NOT NULL,
  authority_digest text NOT NULL,
  revisions jsonb NOT NULL,
  issued_at timestamp with time zone DEFAULT now() NOT NULL,
  acknowledged_at timestamp with time zone,
  evidence jsonb
);

ALTER TABLE public."shared_skill_delivery_batches" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."shared_skill_heads" (
  source_id text NOT NULL,
  source_incarnation uuid NOT NULL,
  pack_id text NOT NULL,
  name text NOT NULL,
  revision uuid NOT NULL,
  metadata jsonb NOT NULL,
  deleted boolean DEFAULT false NOT NULL,
  policy_epoch text NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."shared_skill_heads" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."shared_skill_members" (
  installation_id uuid NOT NULL,
  principal_kind text NOT NULL,
  principal_id text NOT NULL,
  adapter text NOT NULL,
  brain_id uuid NOT NULL,
  epoch bigint DEFAULT 1 NOT NULL,
  active boolean DEFAULT true NOT NULL,
  follow_policy jsonb NOT NULL,
  issued_sequence bigint DEFAULT 0 NOT NULL,
  acknowledged_sequence bigint DEFAULT 0 NOT NULL,
  desired_view text,
  acknowledged_view text,
  joined_at timestamp with time zone DEFAULT now() NOT NULL,
  last_seen_at timestamp with time zone DEFAULT now() NOT NULL,
  join_window timestamp with time zone DEFAULT now() NOT NULL,
  join_count integer DEFAULT 1 NOT NULL
);

ALTER TABLE public."shared_skill_members" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."shared_skill_packs" (
  source_id text NOT NULL,
  source_incarnation uuid NOT NULL,
  pack_id text NOT NULL,
  revision uuid NOT NULL,
  manifest jsonb NOT NULL,
  manifest_hash text NOT NULL
);

ALTER TABLE public."shared_skill_packs" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."shared_skill_policies" (
  source_id text NOT NULL,
  source_incarnation uuid NOT NULL,
  epoch uuid DEFAULT gen_random_uuid() NOT NULL,
  policy jsonb NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."shared_skill_policies" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."shared_skill_policy_audit" (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  source_id text NOT NULL,
  source_incarnation uuid NOT NULL,
  principal_kind text NOT NULL,
  principal_id text NOT NULL,
  previous_epoch text NOT NULL,
  epoch uuid NOT NULL,
  policy jsonb NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."shared_skill_policy_audit" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."shared_skill_revision_leases" (
  lease_kind text NOT NULL,
  lease_id uuid NOT NULL,
  source_id text NOT NULL,
  source_incarnation uuid NOT NULL,
  pack_id text NOT NULL,
  name text NOT NULL,
  revision uuid NOT NULL,
  principal_kind text NOT NULL,
  principal_id text NOT NULL,
  expires_at timestamp with time zone NOT NULL
);

ALTER TABLE public."shared_skill_revision_leases" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."shared_skill_revisions" (
  source_id text NOT NULL,
  source_incarnation uuid NOT NULL,
  pack_id text NOT NULL,
  name text NOT NULL,
  revision uuid NOT NULL,
  metadata jsonb NOT NULL,
  files jsonb NOT NULL,
  deleted boolean DEFAULT false NOT NULL,
  policy_epoch text NOT NULL,
  request_id uuid NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  stored_bytes bigint GENERATED ALWAYS AS ((octet_length((files)::text) + octet_length((metadata)::text))) STORED
);

ALTER TABLE public."shared_skill_revisions" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."shared_skill_state" (
  singleton integer NOT NULL,
  token_secret text DEFAULT (replace((gen_random_uuid())::text, '-'::text, ''::text) || replace((gen_random_uuid())::text, '-'::text, ''::text)) NOT NULL,
  serving_epoch uuid DEFAULT gen_random_uuid() NOT NULL
);

ALTER TABLE public."shared_skill_state" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."slug_aliases" (
  id bigint DEFAULT nextval('slug_aliases_id_seq'::regclass) NOT NULL,
  source_id text NOT NULL,
  alias_slug text NOT NULL,
  canonical_slug text NOT NULL,
  notes text,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."slug_rename_history" (
  source_id text NOT NULL,
  old_slug text NOT NULL,
  new_slug text NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."slug_rename_history" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."source_ingestion_receipts" (
  id uuid NOT NULL,
  source_id text NOT NULL,
  source_incarnation uuid NOT NULL,
  approved_revision text NOT NULL,
  profile text NOT NULL,
  schema_fingerprint text NOT NULL,
  extractor_version text NOT NULL,
  revision integer DEFAULT 1 NOT NULL,
  phase text DEFAULT 'ADMITTED'::text NOT NULL,
  outcome text DEFAULT 'incomplete'::text NOT NULL,
  counts jsonb DEFAULT '{}'::jsonb NOT NULL,
  lifecycle_request_ids uuid[] DEFAULT '{}'::uuid[] NOT NULL,
  checkpoint_refs jsonb DEFAULT '[]'::jsonb NOT NULL,
  diagnostic text,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  completed_at timestamp with time zone,
  discarded_at timestamp with time zone,
  policy_fingerprint text
);

CREATE TABLE public."sources" (
  id text NOT NULL,
  name text NOT NULL,
  local_path text,
  last_commit text,
  last_sync_at timestamp with time zone,
  config jsonb DEFAULT '{}'::jsonb NOT NULL,
  archived boolean DEFAULT false NOT NULL,
  archived_at timestamp with time zone,
  archive_expires_at timestamp with time zone,
  contextual_retrieval_mode text,
  trust_frontmatter_overrides boolean DEFAULT false NOT NULL,
  newest_content_at timestamp with time zone,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  incarnation uuid DEFAULT gen_random_uuid() NOT NULL,
  chunker_version text,
  upstream_checked_at timestamp with time zone,
  upstream_commit text,
  upstream_behind integer,
  purge_epoch bigint DEFAULT 0 NOT NULL
);

CREATE TABLE public."subagent_messages" (
  id bigint DEFAULT nextval('subagent_messages_id_seq'::regclass) NOT NULL,
  job_id bigint NOT NULL,
  message_idx integer NOT NULL,
  role text NOT NULL,
  content_blocks jsonb NOT NULL,
  schema_version integer DEFAULT 1 NOT NULL,
  provider_id text,
  tokens_in integer,
  tokens_out integer,
  tokens_cache_read integer,
  tokens_cache_create integer,
  model text,
  ended_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."subagent_rate_leases" (
  id bigint DEFAULT nextval('subagent_rate_leases_id_seq'::regclass) NOT NULL,
  key text NOT NULL,
  owner_job_id bigint NOT NULL,
  acquired_at timestamp with time zone DEFAULT now() NOT NULL,
  expires_at timestamp with time zone NOT NULL
);

CREATE TABLE public."subagent_tool_executions" (
  id bigint DEFAULT nextval('subagent_tool_executions_id_seq'::regclass) NOT NULL,
  job_id bigint NOT NULL,
  message_idx integer NOT NULL,
  tool_use_id text NOT NULL,
  tool_name text NOT NULL,
  input jsonb NOT NULL,
  status text NOT NULL,
  output jsonb,
  error text,
  schema_version integer DEFAULT 1 NOT NULL,
  provider_id text,
  ordinal integer,
  gbrain_tool_use_id uuid,
  started_at timestamp with time zone DEFAULT now() NOT NULL,
  ended_at timestamp with time zone
);

CREATE TABLE public."sync_notifier_leases" (
  host_id text NOT NULL,
  owner_id text NOT NULL,
  fence bigint DEFAULT 1 NOT NULL,
  resident_kind text NOT NULL,
  pid integer,
  renewed_at timestamp with time zone DEFAULT now() NOT NULL,
  expires_at timestamp with time zone NOT NULL
);

CREATE TABLE public."sync_notifier_sources" (
  source_id text NOT NULL,
  source_incarnation text,
  syncer_host_id text,
  syncer_recorded_at timestamp with time zone,
  state text DEFAULT 'idle'::text NOT NULL,
  reason text,
  first_due_at timestamp with time zone,
  attempts integer DEFAULT 0 NOT NULL,
  next_retry_at timestamp with time zone,
  last_progress_at timestamp with time zone,
  last_error_code text,
  last_error text,
  last_error_at timestamp with time zone,
  trace_path text,
  observed_head text,
  observed_at timestamp with time zone,
  detection_mode text,
  owner_host_id text,
  owner_kind text,
  owner_pid integer,
  owner_seen_at timestamp with time zone,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."sync_wanted_markers" (
  source_id text NOT NULL,
  intent text NOT NULL,
  source_incarnation text,
  wanted_head text,
  generation bigint DEFAULT 1 NOT NULL,
  first_due_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  requested_by text NOT NULL,
  job_id bigint
);

CREATE TABLE public."synthesis_evidence" (
  synthesis_page_id integer NOT NULL,
  take_page_id integer NOT NULL,
  take_row_num integer NOT NULL,
  citation_index integer NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."tags" (
  id integer DEFAULT nextval('tags_id_seq'::regclass) NOT NULL,
  page_id integer NOT NULL,
  tag text NOT NULL,
  tag_source text
);

CREATE TABLE public."take_domain_assignments" (
  take_id bigint NOT NULL,
  domain text NOT NULL,
  pack text NOT NULL,
  source text,
  confidence real DEFAULT 1.0 NOT NULL,
  assigned_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."take_grade_cache" (
  take_id bigint NOT NULL,
  prompt_version text NOT NULL,
  judge_model_id text NOT NULL,
  evidence_signature text NOT NULL,
  wave_version text DEFAULT 'v0.36.1.0'::text NOT NULL,
  graded_at timestamp with time zone DEFAULT now() NOT NULL,
  verdict text NOT NULL,
  confidence real NOT NULL,
  applied boolean DEFAULT false NOT NULL,
  cost_usd numeric(10,4)
);

CREATE TABLE public."take_horizons" (
  take_id bigint NOT NULL,
  claim_sha256 text NOT NULL,
  horizon_date date NOT NULL,
  basis text NOT NULL,
  set_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."take_nudge_log" (
  id bigint DEFAULT nextval('take_nudge_log_id_seq'::regclass) NOT NULL,
  source_id text NOT NULL,
  take_id bigint,
  proposal_id bigint,
  nudge_pattern text NOT NULL,
  fired_at timestamp with time zone DEFAULT now() NOT NULL,
  channel text DEFAULT 'stderr'::text NOT NULL,
  wave_version text DEFAULT 'v0.36.1.0'::text NOT NULL
);

CREATE TABLE public."take_proposals" (
  id bigint DEFAULT nextval('take_proposals_id_seq'::regclass) NOT NULL,
  source_id text NOT NULL,
  page_slug text NOT NULL,
  content_hash text NOT NULL,
  prompt_version text NOT NULL,
  wave_version text DEFAULT 'v0.36.1.0'::text NOT NULL,
  proposed_at timestamp with time zone DEFAULT now() NOT NULL,
  proposal_run_id text NOT NULL,
  status text DEFAULT 'pending'::text NOT NULL,
  claim_text text NOT NULL,
  kind text NOT NULL,
  holder text NOT NULL,
  weight real NOT NULL,
  domain text,
  dedup_against_fence_rows jsonb,
  model_id text NOT NULL,
  acted_at timestamp with time zone,
  acted_by text,
  promoted_row_num integer,
  predicted_brier real,
  predicted_brier_bucket_n integer
);

CREATE TABLE public."take_purges" (
  source_id text NOT NULL,
  subject text DEFAULT '*'::text NOT NULL,
  claim_hash text NOT NULL,
  request_id uuid,
  purged_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."take_purges" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."takes" (
  id bigint DEFAULT nextval('takes_id_seq'::regclass) NOT NULL,
  page_id integer NOT NULL,
  row_num integer NOT NULL,
  claim text NOT NULL,
  kind text NOT NULL,
  holder text NOT NULL,
  weight real DEFAULT 0.5 NOT NULL,
  since_date text,
  until_date text,
  source text,
  superseded_by integer,
  active boolean DEFAULT true NOT NULL,
  resolved_at timestamp with time zone,
  resolved_outcome boolean,
  resolved_value real,
  resolved_unit text,
  resolved_source text,
  resolved_by text,
  embedding vector(1536),
  embedded_at timestamp with time zone,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  resolved_quality text
);

__RESIZE_TAKES_EMBEDDING__;

ALTER TABLE public."takes" ADD COLUMN embedding_model text;

ALTER TABLE public."takes" ADD COLUMN embedded_text_hash text;

ALTER TABLE public."takes" ADD COLUMN write_request_id uuid;

ALTER TABLE public."takes" ADD COLUMN write_principal_kind text;

ALTER TABLE public."takes" ADD COLUMN write_principal_id text;

ALTER TABLE public."takes" ADD COLUMN last_write_request_id uuid;

ALTER TABLE public."takes" ADD COLUMN last_write_principal_kind text;

ALTER TABLE public."takes" ADD COLUMN last_write_principal_id text;

ALTER TABLE public."takes" ADD COLUMN last_written_at timestamp with time zone;

ALTER TABLE public."takes" ADD COLUMN trust_tier text DEFAULT 'unknown'::text NOT NULL;

ALTER TABLE public."takes" ADD COLUMN write_origin jsonb;

CREATE TABLE public."task_corrections" (
  owner_id text NOT NULL,
  task_id text NOT NULL,
  correction_seq integer NOT NULL,
  actor_id text NOT NULL,
  actor_device_id text,
  summary text NOT NULL,
  patch_json jsonb DEFAULT '{}'::jsonb NOT NULL,
  rule_revision_digest text NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."task_corrections" ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public."task_corrections" FROM PUBLIC;

CREATE TABLE public."tasks" (
  owner_id text NOT NULL,
  task_id text NOT NULL,
  source_id text DEFAULT 'default'::text NOT NULL,
  status text DEFAULT 'active'::text NOT NULL,
  title text NOT NULL,
  summary text DEFAULT ''::text NOT NULL,
  correction_seq integer DEFAULT 0 NOT NULL,
  lease_epoch integer DEFAULT 1 NOT NULL,
  active_harness text,
  rule_revision_digest text DEFAULT 'empty'::text NOT NULL,
  constraints_json jsonb DEFAULT '{}'::jsonb NOT NULL,
  requires_confirmed_send boolean DEFAULT true NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."tasks" ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public."tasks" FROM PUBLIC;

CREATE TABLE public."think_ab_results" (
  id bigint DEFAULT nextval('think_ab_results_id_seq'::regclass) NOT NULL,
  source_id text NOT NULL,
  wave_version text DEFAULT 'v0.36.1.0'::text NOT NULL,
  ran_at timestamp with time zone DEFAULT now() NOT NULL,
  question text NOT NULL,
  baseline_answer text NOT NULL,
  with_calibration_answer text NOT NULL,
  preferred text NOT NULL,
  model_id text,
  notes text
);

CREATE TABLE public."timeline_entries" (
  id integer DEFAULT nextval('timeline_entries_id_seq'::regclass) NOT NULL,
  page_id integer NOT NULL,
  date date NOT NULL,
  source text DEFAULT ''::text NOT NULL,
  summary text NOT NULL,
  detail text DEFAULT ''::text NOT NULL,
  event_page_id integer,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  write_request_id uuid,
  write_principal_kind text,
  write_principal_id text,
  last_write_request_id uuid,
  last_write_principal_kind text,
  last_write_principal_id text,
  last_written_at timestamp with time zone,
  trust_tier text DEFAULT 'unknown'::text NOT NULL,
  write_origin jsonb
);

CREATE TABLE public."trust_allow_rules" (
  id bigint DEFAULT nextval('trust_allow_rules_id_seq'::regclass) NOT NULL,
  source_id text NOT NULL,
  uri_prefix text,
  reason_family text,
  created_by text NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  removed_at timestamp with time zone,
  removed_by text,
  reason text
);

CREATE TABLE public."trust_policy_state" (
  id smallint NOT NULL,
  generation bigint DEFAULT 0 NOT NULL,
  bumped_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."trust_policy_state" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."trust_proposals" (
  id bigint DEFAULT nextval('trust_proposals_id_seq'::regclass) NOT NULL,
  action text NOT NULL,
  source_id text NOT NULL,
  target_table text NOT NULL,
  target_id bigint NOT NULL,
  related_table text,
  related_id bigint,
  before_state jsonb DEFAULT '{}'::jsonb NOT NULL,
  after_state jsonb DEFAULT '{}'::jsonb NOT NULL,
  proposer text NOT NULL,
  proposer_principal_kind text,
  proposer_principal_id text,
  write_request_id uuid,
  status text DEFAULT 'pending'::text NOT NULL,
  decided_at timestamp with time zone,
  decided_principal_kind text,
  decided_principal_id text,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public."wake_cron_runs" (
  id bigint DEFAULT nextval('wake_cron_runs_id_seq'::regclass) NOT NULL,
  name text NOT NULL,
  status text NOT NULL,
  finished_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."wake_cron_runs" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."wake_crons" (
  name text NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."wake_crons" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."wake_forgets" (
  id bigint DEFAULT nextval('wake_forgets_id_seq'::regclass) NOT NULL,
  wake_user text NOT NULL,
  state text DEFAULT 'pending'::text NOT NULL,
  attempts integer DEFAULT 0 NOT NULL,
  next_attempt_at timestamp with time zone DEFAULT now() NOT NULL,
  lease_until timestamp with time zone,
  last_error text,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."wake_forgets" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."wake_subscriptions" (
  id bigint DEFAULT nextval('wake_subscriptions_id_seq'::regclass) NOT NULL,
  event text NOT NULL,
  target text NOT NULL,
  principal_kind text NOT NULL,
  principal_id text NOT NULL,
  member_id text,
  wake_user text NOT NULL,
  ws_subscription_id text NOT NULL,
  state text DEFAULT 'open'::text NOT NULL,
  delivered_marker text,
  attempts integer DEFAULT 0 NOT NULL,
  next_attempt_at timestamp with time zone DEFAULT now() NOT NULL,
  lease_until timestamp with time zone,
  last_error text,
  expires_at timestamp with time zone NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  target_ref text
);

ALTER TABLE public."wake_subscriptions" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."wake_terms_acceptances" (
  principal_key text NOT NULL,
  terms_version text NOT NULL,
  accepted_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."wake_terms_acceptances" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."wanted_links" (
  id bigint DEFAULT nextval('wanted_links_id_seq'::regclass) NOT NULL,
  origin_page_id integer NOT NULL,
  source_id text NOT NULL,
  producer text NOT NULL,
  ref_kind text NOT NULL,
  target_source_id text NOT NULL,
  target_ref text NOT NULL,
  link_type text DEFAULT ''::text NOT NULL,
  context text DEFAULT ''::text NOT NULL,
  checked_at timestamp with time zone NOT NULL,
  first_seen_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."wanted_links" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."write_gate_hold_rechecks" (
  id bigint DEFAULT nextval('write_gate_hold_rechecks_id_seq'::regclass) NOT NULL,
  source_id text NOT NULL,
  hold_id bigint NOT NULL,
  observed_version text NOT NULL,
  survivor_ids bigint[] DEFAULT '{}'::bigint[] NOT NULL,
  queued_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public."write_gate_hold_rechecks" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."write_gate_holds" (
  id bigint DEFAULT nextval('write_gate_holds_id_seq'::regclass) NOT NULL,
  kind text NOT NULL,
  source_id text NOT NULL,
  slug text DEFAULT ''::text NOT NULL,
  fingerprint text NOT NULL,
  detector_version integer NOT NULL,
  tier text NOT NULL,
  reason_families text[] DEFAULT '{}'::text[] NOT NULL,
  reasons text[] DEFAULT '{}'::text[] NOT NULL,
  detector_error boolean DEFAULT false NOT NULL,
  payload jsonb NOT NULL,
  write_origin jsonb,
  request_id text,
  status text DEFAULT 'held'::text NOT NULL,
  seen_count integer DEFAULT 1 NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  last_seen_at timestamp with time zone DEFAULT now() NOT NULL,
  decided_at timestamp with time zone,
  decided_by text,
  page_id bigint,
  page_candidates bigint[]
);

ALTER TABLE public."write_gate_holds" ENABLE ROW LEVEL SECURITY;

CREATE TABLE public."write_gate_receipts" (
  id bigint DEFAULT nextval('write_gate_receipts_id_seq'::regclass) NOT NULL,
  target_table text NOT NULL,
  target_id text NOT NULL,
  source_id text,
  content_hash text NOT NULL,
  tier text NOT NULL,
  detector_version integer NOT NULL,
  verdict text NOT NULL,
  reason_families text[] DEFAULT '{}'::text[] NOT NULL,
  reasons text[] DEFAULT '{}'::text[] NOT NULL,
  detector_error boolean DEFAULT false NOT NULL,
  request_id text,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  last_seen_at timestamp with time zone DEFAULT now() NOT NULL,
  acknowledged_at timestamp with time zone,
  acknowledged_by text,
  acknowledged_revision text
);

ALTER TABLE public."write_gate_receipts" ENABLE ROW LEVEL SECURITY;

ALTER SEQUENCE public."access_read_log_id_seq" OWNED BY public.access_read_log.id;

ALTER SEQUENCE public."belief_events_id_seq" OWNED BY public.belief_events.id;

ALTER SEQUENCE public."belief_redactions_id_seq" OWNED BY public.belief_redactions.id;

ALTER SEQUENCE public."calibration_profiles_id_seq" OWNED BY public.calibration_profiles.id;

ALTER SEQUENCE public."chat_usage_log_id_seq" OWNED BY public.chat_usage_log.id;

ALTER SEQUENCE public."chronicle_judge_reservations_id_seq" OWNED BY public.chronicle_judge_reservations.id;

ALTER SEQUENCE public."code_edges_chunk_id_seq" OWNED BY public.code_edges_chunk.id;

ALTER SEQUENCE public."code_edges_symbol_id_seq" OWNED BY public.code_edges_symbol.id;

ALTER SEQUENCE public."code_traversal_cache_id_seq" OWNED BY public.code_traversal_cache.id;

ALTER SEQUENCE public."content_chunks_id_seq" OWNED BY public.content_chunks.id;

ALTER SEQUENCE public."context_volunteer_events_id_seq" OWNED BY public.context_volunteer_events.id;

ALTER SEQUENCE public."core_edit_notices_id_seq" OWNED BY public.core_edit_notices.id;

ALTER SEQUENCE public."decide_calibrations_id_seq" OWNED BY public.decide_calibrations.id;

ALTER SEQUENCE public."decide_proposals_id_seq" OWNED BY public.decide_proposals.id;

ALTER SEQUENCE public."decide_review_proposals_id_seq" OWNED BY public.decide_review_proposals.id;

ALTER SEQUENCE public."decision_receipts_id_seq" OWNED BY public.decision_receipts.id;

ALTER SEQUENCE public."derived_generations_id_seq" OWNED BY public.derived_generations.id;

ALTER SEQUENCE public."drift_decisions_id_seq" OWNED BY public.drift_decisions.id;

ALTER SEQUENCE public."entity_identities_id_seq" OWNED BY public.entity_identities.id;

ALTER SEQUENCE public."eval_candidates_id_seq" OWNED BY public.eval_candidates.id;

ALTER SEQUENCE public."eval_capture_failures_id_seq" OWNED BY public.eval_capture_failures.id;

ALTER SEQUENCE public."eval_takes_quality_runs_id_seq" OWNED BY public.eval_takes_quality_runs.id;

ALTER SEQUENCE public."facts_id_seq" OWNED BY public.facts.id;

ALTER SEQUENCE public."files_id_seq" OWNED BY public.files.id;

ALTER SEQUENCE public."guest_promotions_id_seq" OWNED BY public.guest_promotions.id;

ALTER SEQUENCE public."ingest_log_id_seq" OWNED BY public.ingest_log.id;

ALTER SEQUENCE public."learning_items_id_seq" OWNED BY public.learning_items.id;

ALTER SEQUENCE public."link_edge_proposals_id_seq" OWNED BY public.link_edge_proposals.id;

ALTER SEQUENCE public."link_transitions_id_seq" OWNED BY public.link_transitions.id;

ALTER SEQUENCE public."links_id_seq" OWNED BY public.links.id;

ALTER SEQUENCE public."loop_suppressions_id_seq" OWNED BY public.loop_suppressions.id;

ALTER SEQUENCE public."mcp_request_log_id_seq" OWNED BY public.mcp_request_log.id;

ALTER SEQUENCE public."mcp_spend_log_id_seq" OWNED BY public.mcp_spend_log.id;

ALTER SEQUENCE public."migration_impact_log_id_seq" OWNED BY public.migration_impact_log.id;

ALTER SEQUENCE public."minion_attachments_id_seq" OWNED BY public.minion_attachments.id;

ALTER SEQUENCE public."minion_budget_log_id_seq" OWNED BY public.minion_budget_log.id;

ALTER SEQUENCE public."minion_inbox_id_seq" OWNED BY public.minion_inbox.id;

ALTER SEQUENCE public."minion_jobs_id_seq" OWNED BY public.minion_jobs.id;

ALTER SEQUENCE public."minion_lease_pressure_log_id_seq" OWNED BY public.minion_lease_pressure_log.id;

ALTER SEQUENCE public."minion_self_fix_log_id_seq" OWNED BY public.minion_self_fix_log.id;

ALTER SEQUENCE public."model_batch_items_id_seq" OWNED BY public.model_batch_items.id;

ALTER SEQUENCE public."oauth_grant_audit_id_seq" OWNED BY public.oauth_grant_audit.id;

ALTER SEQUENCE public."open_loops_id_seq" OWNED BY public.open_loops.id;

ALTER SEQUENCE public."page_aliases_id_seq" OWNED BY public.page_aliases.id;

SELECT setval('public."page_generation_clock_seq"', 8, true);

SELECT nextval('public."page_generation_clock_seq"') WHERE '__FTS_LANGUAGE__' <> 'english';

ALTER SEQUENCE public."page_versions_id_seq" OWNED BY public.page_versions.id;

ALTER SEQUENCE public."pages_id_seq" OWNED BY public.pages.id;

ALTER SEQUENCE public."persistence_effects_id_seq" OWNED BY public.persistence_effects.id;

ALTER SEQUENCE public."persistence_requests_sequence_seq" OWNED BY public.persistence_requests.sequence;

ALTER SEQUENCE public."pinned_questions_id_seq" OWNED BY public.pinned_questions.id;

ALTER SEQUENCE public."planner_stats_deltas_id_seq" OWNED BY public.planner_stats_deltas.id;

ALTER SEQUENCE public."question_evidence_id_seq" OWNED BY public.question_evidence.id;

ALTER SEQUENCE public."raw_data_id_seq" OWNED BY public.raw_data.id;

ALTER SEQUENCE public."secret_store_occurrence_id_seq" OWNED BY public.secret_store_occurrence.id;

ALTER SEQUENCE public."slug_aliases_id_seq" OWNED BY public.slug_aliases.id;

ALTER SEQUENCE public."subagent_messages_id_seq" OWNED BY public.subagent_messages.id;

ALTER SEQUENCE public."subagent_rate_leases_id_seq" OWNED BY public.subagent_rate_leases.id;

ALTER SEQUENCE public."subagent_tool_executions_id_seq" OWNED BY public.subagent_tool_executions.id;

ALTER SEQUENCE public."tags_id_seq" OWNED BY public.tags.id;

ALTER SEQUENCE public."take_nudge_log_id_seq" OWNED BY public.take_nudge_log.id;

ALTER SEQUENCE public."take_proposals_id_seq" OWNED BY public.take_proposals.id;

ALTER SEQUENCE public."takes_id_seq" OWNED BY public.takes.id;

ALTER SEQUENCE public."think_ab_results_id_seq" OWNED BY public.think_ab_results.id;

ALTER SEQUENCE public."timeline_entries_id_seq" OWNED BY public.timeline_entries.id;

ALTER SEQUENCE public."trust_allow_rules_id_seq" OWNED BY public.trust_allow_rules.id;

ALTER SEQUENCE public."trust_proposals_id_seq" OWNED BY public.trust_proposals.id;

ALTER SEQUENCE public."wake_cron_runs_id_seq" OWNED BY public.wake_cron_runs.id;

ALTER SEQUENCE public."wake_forgets_id_seq" OWNED BY public.wake_forgets.id;

ALTER SEQUENCE public."wake_subscriptions_id_seq" OWNED BY public.wake_subscriptions.id;

ALTER SEQUENCE public."wanted_links_id_seq" OWNED BY public.wanted_links.id;

ALTER SEQUENCE public."write_gate_hold_rechecks_id_seq" OWNED BY public.write_gate_hold_rechecks.id;

ALTER SEQUENCE public."write_gate_holds_id_seq" OWNED BY public.write_gate_holds.id;

ALTER SEQUENCE public."write_gate_receipts_id_seq" OWNED BY public.write_gate_receipts.id;

INSERT INTO public.git_canonical_brain DEFAULT VALUES;

INSERT INTO public.op_checkpoints (op, fingerprint, completed_keys)
  VALUES ('managed-connector-migration', 'v2-cutoff', jsonb_build_array(jsonb_build_object('cutoff', now()::text)));

INSERT INTO public.page_generation_clock (id) VALUES (1);

INSERT INTO public.persistence_brain (singleton, writer_version_cutoff) VALUES (1, now());

INSERT INTO public.shared_skill_state (singleton) VALUES (1);

INSERT INTO public.sources (id, name, config) VALUES ('default', 'default', '{"federated": true}');

INSERT INTO public.trust_policy_state (id) VALUES (1);

INSERT INTO public.config (key, value) VALUES ('chunk_strategy', 'semantic');

INSERT INTO public.config (key, value) VALUES ('embedding_dimensions', '__EMBEDDING_DIMS__');

INSERT INTO public.config (key, value) VALUES ('embedding_model', '__EMBEDDING_MODEL__');

INSERT INTO public.config (key, value) VALUES ('engine', 'pglite');

INSERT INTO public.config (key, value) VALUES ('trust.backfill_completed_at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));

INSERT INTO public.config (key, value) VALUES ('version', '361');

INSERT INTO public.config (key, value) VALUES ('write_gate.scan_baseline', jsonb_set('{"until":{"facts":0,"pages":0,"takes":0,"timeline_entries":0}}'::jsonb, '{detector_version}', to_jsonb(__WRITE_GATE_DETECTOR_VERSION__))::text);

ALTER TABLE public.access_group_members ADD CONSTRAINT access_group_members_pkey PRIMARY KEY (group_id, member_id);

ALTER TABLE public.access_groups ADD CONSTRAINT access_groups_id_check CHECK ((id ~ '^[a-z0-9][a-z0-9._-]{0,63}\$'::text));

ALTER TABLE public.access_groups ADD CONSTRAINT access_groups_pkey PRIMARY KEY (id);

ALTER TABLE public.access_handovers ADD CONSTRAINT access_handovers_pkey PRIMARY KEY (id);

ALTER TABLE public.access_handovers ADD CONSTRAINT access_handovers_state_check CHECK ((state = ANY (ARRAY['applying'::text, 'publishing'::text, 'applied'::text, 'partial'::text, 'undone'::text])));

ALTER TABLE public.access_member_links ADD CONSTRAINT access_member_links_external_id_check CHECK (((length(external_id) >= 1) AND (length(external_id) <= 256) AND (external_id ~ '^[!-~]+\$'::text)));

ALTER TABLE public.access_member_links ADD CONSTRAINT access_member_links_pkey PRIMARY KEY (system, external_id);

ALTER TABLE public.access_member_links ADD CONSTRAINT access_member_links_system_check CHECK ((system ~ '^[a-z][a-z0-9_-]{0,31}\$'::text));

ALTER TABLE public.access_member_sources ADD CONSTRAINT access_member_sources_pkey PRIMARY KEY (member_id, source_id);

ALTER TABLE public.access_members ADD CONSTRAINT access_members_email_check CHECK (((email IS NULL) OR ((length(email) <= 254) AND (email ~ '^[^@[:space:]]+@[^@[:space:]]+\$'::text))));

ALTER TABLE public.access_members ADD CONSTRAINT access_members_id_check CHECK ((id ~ '^[a-z0-9][a-z0-9._-]{0,63}\$'::text));

ALTER TABLE public.access_members ADD CONSTRAINT access_members_kind_check CHECK ((kind = ANY (ARRAY['person'::text, 'audience'::text])));

ALTER TABLE public.access_members ADD CONSTRAINT access_members_pkey PRIMARY KEY (id);

ALTER TABLE public.access_pending_coverage ADD CONSTRAINT access_pending_coverage_pkey PRIMARY KEY (source_id, prefix, reason);

ALTER TABLE public.access_pending_coverage ADD CONSTRAINT access_pending_coverage_prefix_check CHECK (((prefix = ''::text) OR ((length(prefix) <= 512) AND (prefix ~ '^(([a-z0-9][a-z0-9._-]*/)+|([a-z0-9][a-z0-9._-]*/)*[a-z0-9][a-z0-9._-]*)\$'::text) AND (POSITION(('..'::text) IN (prefix)) = 0))));

ALTER TABLE public.access_pending_coverage ADD CONSTRAINT access_pending_coverage_reason_check CHECK ((reason = ANY (ARRAY['pending'::text, 'invalid'::text])));

ALTER TABLE public.access_policy_migrations ADD CONSTRAINT access_policy_migrations_direction_check CHECK ((direction = ANY (ARRAY['to_git'::text, 'to_database'::text])));

ALTER TABLE public.access_policy_migrations ADD CONSTRAINT access_policy_migrations_phase_check CHECK ((phase = ANY (ARRAY['started'::text, 'exported'::text, 'committed'::text, 'switched'::text])));

ALTER TABLE public.access_policy_migrations ADD CONSTRAINT access_policy_migrations_pkey PRIMARY KEY (id);

ALTER TABLE public.access_policy_revisions ADD CONSTRAINT access_policy_revisions_change_kind_check CHECK ((change_kind = ANY (ARRAY['narrowing'::text, 'widening'::text, 'mixed'::text, 'unchanged'::text])));

ALTER TABLE public.access_policy_revisions ADD CONSTRAINT access_policy_revisions_pkey PRIMARY KEY (source_id, revision);

ALTER TABLE public.access_policy_revisions ADD CONSTRAINT access_policy_revisions_revision_check CHECK ((revision > 0));

ALTER TABLE public.access_policy_state ADD CONSTRAINT access_policy_state_pkey PRIMARY KEY (source_id);

ALTER TABLE public.access_read_log ADD CONSTRAINT access_read_log_pkey PRIMARY KEY (id);

ALTER TABLE public.access_rules ADD CONSTRAINT access_rules_pkey PRIMARY KEY (source_id, rule_id);

ALTER TABLE public.access_rules ADD CONSTRAINT access_rules_prefix_check CHECK (((length(prefix) <= 512) AND (prefix ~ '^(([a-z0-9][a-z0-9._-]*/)+|([a-z0-9][a-z0-9._-]*/)*[a-z0-9][a-z0-9._-]*)\$'::text) AND (POSITION(('..'::text) IN (prefix)) = 0)));

ALTER TABLE public.access_rules ADD CONSTRAINT access_rules_rule_id_check CHECK ((rule_id ~ '^[a-z0-9][a-z0-9._-]{0,63}\$'::text));

ALTER TABLE public.access_tokens ADD CONSTRAINT access_tokens_min_trust_check CHECK (((min_trust IS NULL) OR (min_trust = ANY (ARRAY['user_confirmed'::text, 'operator_curated'::text, 'tool_observed'::text, 'agent_written'::text, 'unknown'::text, 'external_untrusted'::text]))));

ALTER TABLE public.access_tokens ADD CONSTRAINT access_tokens_pkey PRIMARY KEY (id);

ALTER TABLE public.access_tokens ADD CONSTRAINT access_tokens_private_facts_check CHECK ((private_facts = ANY (ARRAY['none'::text, 'granted_sources'::text])));

ALTER TABLE public.access_tokens ADD CONSTRAINT access_tokens_private_pages_check CHECK ((private_pages = ANY (ARRAY['none'::text, 'granted_sources'::text])));

ALTER TABLE public.access_tokens ADD CONSTRAINT access_tokens_source_grant_check CHECK ((source_grant = ANY (ARRAY['default'::text, 'scalar'::text, 'federated'::text, 'none'::text])));

ALTER TABLE public.access_tokens ADD CONSTRAINT access_tokens_token_hash_key UNIQUE (token_hash);

ALTER TABLE public.action_intents ADD CONSTRAINT action_intents_owner_id_op_id_key UNIQUE (owner_id, op_id);

ALTER TABLE public.action_intents ADD CONSTRAINT action_intents_pkey PRIMARY KEY (owner_id, intent_id);

ALTER TABLE public.action_intents ADD CONSTRAINT action_intents_state_check CHECK ((state = ANY (ARRAY['proposed'::text, 'approved'::text, 'claiming'::text, 'confirmed'::text, 'failed'::text, 'uncertain_reconciling'::text, 'invalidated'::text, 'expired'::text, 'cancelled'::text])));

ALTER TABLE public.belief_commit_marks ADD CONSTRAINT belief_commit_marks_pkey PRIMARY KEY (publication_id);

ALTER TABLE public.belief_events ADD CONSTRAINT belief_events_event_key_key UNIQUE (event_key);

ALTER TABLE public.belief_events ADD CONSTRAINT belief_events_origin_check CHECK ((origin = ANY (ARRAY['live'::text, 'unmanaged'::text, 'baseline'::text, 'backfill'::text, 'reconcile'::text])));

ALTER TABLE public.belief_events ADD CONSTRAINT belief_events_pkey PRIMARY KEY (id);

ALTER TABLE public.belief_events ADD CONSTRAINT belief_events_subject_kind_check CHECK ((subject_kind = ANY (ARRAY['page'::text, 'fact'::text, 'take'::text, 'link'::text, 'link_transition'::text, 'coverage'::text])));

ALTER TABLE public.belief_events ADD CONSTRAINT belief_events_tier_basis_check CHECK ((tier_basis = ANY (ARRAY['row'::text, 'writer'::text, 'unknown'::text])));

ALTER TABLE public.belief_page_lifetimes ADD CONSTRAINT belief_page_lifetimes_pkey PRIMARY KEY (page_lifetime);

ALTER TABLE public.belief_redactions ADD CONSTRAINT belief_redactions_pkey PRIMARY KEY (id);

ALTER TABLE public.belief_retier_manifest ADD CONSTRAINT belief_retier_manifest_pkey PRIMARY KEY (summary_event, subject_kind, subject_key);

ALTER TABLE public.budget_ledger ADD CONSTRAINT budget_ledger_pkey PRIMARY KEY (scope, resolver_id, local_date);

ALTER TABLE public.budget_reservations ADD CONSTRAINT budget_reservations_pkey PRIMARY KEY (reservation_id);

ALTER TABLE public.calibration_profiles ADD CONSTRAINT calibration_profiles_pkey PRIMARY KEY (id);

ALTER TABLE public.chat_usage_log ADD CONSTRAINT chat_usage_log_pkey PRIMARY KEY (id);

ALTER TABLE public.chronicle_judge_reservations ADD CONSTRAINT chronicle_judge_reservations_pkey PRIMARY KEY (id);

ALTER TABLE public.chronicle_page_state ADD CONSTRAINT chronicle_page_state_attempts_check CHECK ((attempts >= 0));

ALTER TABLE public.chronicle_page_state ADD CONSTRAINT chronicle_page_state_judge_input_failures_check CHECK ((judge_input_failures >= 0));

ALTER TABLE public.chronicle_page_state ADD CONSTRAINT chronicle_page_state_judge_window_chars_check CHECK ((judge_window_chars >= 0));

ALTER TABLE public.chronicle_page_state ADD CONSTRAINT chronicle_page_state_max_attempts_check CHECK ((max_attempts > 0));

ALTER TABLE public.chronicle_page_state ADD CONSTRAINT chronicle_page_state_pkey PRIMARY KEY (source_id, page_id, content_hash, extractor_version);

ALTER TABLE public.chronicle_page_state ADD CONSTRAINT chronicle_page_state_state_check CHECK ((state = ANY (ARRAY['pending'::text, 'skipped'::text, 'extracted'::text, 'failed'::text])));

ALTER TABLE public.chronicle_page_state ADD CONSTRAINT chronicle_page_state_trigger_check CHECK ((trigger = ANY (ARRAY['auto'::text, 'backfill'::text])));

ALTER TABLE public.code_edges_chunk ADD CONSTRAINT code_edges_chunk_pkey PRIMARY KEY (id);

ALTER TABLE public.code_edges_chunk ADD CONSTRAINT code_edges_chunk_unique UNIQUE (from_chunk_id, to_chunk_id, edge_type);

ALTER TABLE public.code_edges_symbol ADD CONSTRAINT code_edges_symbol_pkey PRIMARY KEY (id);

ALTER TABLE public.code_edges_symbol ADD CONSTRAINT code_edges_symbol_unique UNIQUE (from_chunk_id, to_symbol_qualified, edge_type);

ALTER TABLE public.code_traversal_cache ADD CONSTRAINT code_traversal_cache_pkey PRIMARY KEY (id);

ALTER TABLE public.config ADD CONSTRAINT config_pkey PRIMARY KEY (key);

ALTER TABLE public.content_chunks ADD CONSTRAINT content_chunks_pkey PRIMARY KEY (id);

ALTER TABLE public.context_volunteer_events ADD CONSTRAINT context_volunteer_events_pkey PRIMARY KEY (id);

ALTER TABLE public.conversation_parser_llm_cache ADD CONSTRAINT conversation_parser_llm_cache_call_shape_check CHECK ((call_shape = ANY (ARRAY['polish'::text, 'fallback'::text])));

ALTER TABLE public.conversation_parser_llm_cache ADD CONSTRAINT conversation_parser_llm_cache_pkey PRIMARY KEY (content_sha256, model_id, call_shape);

ALTER TABLE public.conversation_publication_clock ADD CONSTRAINT conversation_publication_clock_pkey PRIMARY KEY (page_id);

ALTER TABLE public.conversation_publication_clock ADD CONSTRAINT conversation_publication_clock_seq_check CHECK ((seq > 0));

ALTER TABLE public.core_edit_notices ADD CONSTRAINT core_edit_notices_pkey PRIMARY KEY (id);

ALTER TABLE public.decide_calibrations ADD CONSTRAINT decide_calibrations_pkey PRIMARY KEY (id);

ALTER TABLE public.decide_proposals ADD CONSTRAINT decide_proposals_pkey PRIMARY KEY (id);

ALTER TABLE public.decide_proposals ADD CONSTRAINT decide_proposals_sweep_id_pair_index_key UNIQUE (sweep_id, pair_index);

ALTER TABLE public.decide_review_proposals ADD CONSTRAINT decide_review_proposals_kind_source_id_a_ref_b_ref_subject_key UNIQUE (kind, source_id, a_ref, b_ref, subject);

ALTER TABLE public.decide_review_proposals ADD CONSTRAINT decide_review_proposals_pkey PRIMARY KEY (id);

ALTER TABLE public.decide_review_queue ADD CONSTRAINT decide_review_queue_pkey PRIMARY KEY (kind, source_id, a_ref, b_ref);

ALTER TABLE public.decide_spend ADD CONSTRAINT decide_spend_pkey PRIMARY KEY (request_id);

ALTER TABLE public.decide_state ADD CONSTRAINT decide_state_pkey PRIMARY KEY (key);

ALTER TABLE public.decide_sweep_deferred ADD CONSTRAINT decide_sweep_deferred_pkey PRIMARY KEY (slot, source_id, fact_id);

ALTER TABLE public.decision_receipts ADD CONSTRAINT decision_receipts_pkey PRIMARY KEY (id);

ALTER TABLE public.derivation_inputs ADD CONSTRAINT derivation_inputs_pkey PRIMARY KEY (derived_table, derived_id, input_table, input_id);

ALTER TABLE public.derived_generation_activations ADD CONSTRAINT derived_generation_activations_pkey PRIMARY KEY (id);

ALTER TABLE public.derived_generation_activations ADD CONSTRAINT derived_generation_activations_state_check CHECK ((state = ANY (ARRAY['pending'::text, 'activated'::text])));

ALTER TABLE public.derived_generation_attempts ADD CONSTRAINT derived_generation_attempts_pkey PRIMARY KEY (hold_id);

ALTER TABLE public.derived_generation_items ADD CONSTRAINT derived_generation_items_action_check CHECK ((action = ANY (ARRAY['published'::text, 'retired'::text, 'revived'::text, 'kept'::text, 'adopted'::text])));

ALTER TABLE public.derived_generation_items ADD CONSTRAINT derived_generation_items_pkey PRIMARY KEY (generation_id, item_key);

ALTER TABLE public.derived_generation_valve ADD CONSTRAINT derived_generation_valve_pkey PRIMARY KEY (source_id, kind, window_key);

ALTER TABLE public.derived_generations ADD CONSTRAINT derived_generations_held_reason_check CHECK (((held_reason IS NULL) OR (held_reason = ANY (ARRAY['shrunk'::text, 'oversize'::text, 'valve'::text, 'no_proof'::text, 'fence_absent'::text, 'attempts_exhausted'::text, 'segmented_unsupported'::text, 'tie'::text]))));

ALTER TABLE public.derived_generations ADD CONSTRAINT derived_generations_pkey PRIMARY KEY (id);

ALTER TABLE public.derived_generations ADD CONSTRAINT derived_generations_state_check CHECK ((state = ANY (ARRAY['live'::text, 'held'::text, 'superseded'::text])));

ALTER TABLE public.dream_synthesis_completions ADD CONSTRAINT dream_synthesis_completions_pkey PRIMARY KEY (source_id, idempotency_key);

ALTER TABLE public.dream_verdicts ADD CONSTRAINT dream_verdicts_pkey PRIMARY KEY (file_path, content_hash);

ALTER TABLE public.drift_decisions ADD CONSTRAINT drift_decisions_pkey PRIMARY KEY (id);

ALTER TABLE public.drift_decisions ADD CONSTRAINT drift_decisions_recommended_weight_check CHECK (((recommended_weight >= (0)::double precision) AND (recommended_weight <= (1)::double precision)));

ALTER TABLE public.engine_writer_observations ADD CONSTRAINT engine_writer_observations_pkey PRIMARY KEY (host_id, application_name);

ALTER TABLE public.entity_identities ADD CONSTRAINT entity_identities_page_uniq UNIQUE (source_id, page_id);

ALTER TABLE public.entity_identities ADD CONSTRAINT entity_identities_pkey PRIMARY KEY (id);

ALTER TABLE public.entity_identity_reviews ADD CONSTRAINT entity_identity_reviews_git_export_check CHECK (((git_export IS NULL) OR (git_export = 'never'::text)));

ALTER TABLE public.entity_identity_reviews ADD CONSTRAINT entity_identity_reviews_origin_check CHECK ((origin = ANY (ARRAY['database'::text, 'git'::text])));

ALTER TABLE public.entity_identity_reviews ADD CONSTRAINT entity_identity_reviews_pkey PRIMARY KEY (decision_id);

ALTER TABLE public.entity_identity_reviews ADD CONSTRAINT entity_identity_reviews_verdict_check CHECK ((verdict = ANY (ARRAY['same'::text, 'different'::text])));

ALTER TABLE public.episode_enrollments ADD CONSTRAINT episode_enrollments_epoch_key UNIQUE (epoch);

ALTER TABLE public.episode_enrollments ADD CONSTRAINT episode_enrollments_mode_check CHECK ((mode = ANY (ARRAY['enabled'::text, 'disabled'::text, 'revoked'::text])));

ALTER TABLE public.episode_enrollments ADD CONSTRAINT episode_enrollments_pkey PRIMARY KEY (source_incarnation);

ALTER TABLE public.episode_evidence ADD CONSTRAINT episode_evidence_pkey PRIMARY KEY (epoch, event_id, variant_hash);

ALTER TABLE public.episode_replay_seals ADD CONSTRAINT episode_replay_seals_pkey PRIMARY KEY (epoch, locator);

ALTER TABLE public.episode_source_cleanup_claims ADD CONSTRAINT episode_source_cleanup_claims_check CHECK ((expires_at > claimed_at));

ALTER TABLE public.episode_source_cleanup_claims ADD CONSTRAINT episode_source_cleanup_claims_operation_check CHECK ((operation = ANY (ARRAY['remove'::text, 'purge'::text, 'expired_purge'::text])));

ALTER TABLE public.episode_source_cleanup_claims ADD CONSTRAINT episode_source_cleanup_claims_pkey PRIMARY KEY (source_incarnation);

ALTER TABLE public.eval_candidates ADD CONSTRAINT eval_candidates_detail_check CHECK (((detail IS NULL) OR (detail = ANY (ARRAY['low'::text, 'medium'::text, 'high'::text]))));

ALTER TABLE public.eval_candidates ADD CONSTRAINT eval_candidates_detail_resolved_check CHECK (((detail_resolved IS NULL) OR (detail_resolved = ANY (ARRAY['low'::text, 'medium'::text, 'high'::text]))));

ALTER TABLE public.eval_candidates ADD CONSTRAINT eval_candidates_pkey PRIMARY KEY (id);

ALTER TABLE public.eval_candidates ADD CONSTRAINT eval_candidates_query_check CHECK ((length(query) <= 51200));

ALTER TABLE public.eval_candidates ADD CONSTRAINT eval_candidates_tool_name_check CHECK ((tool_name = ANY (ARRAY['query'::text, 'search'::text])));

ALTER TABLE public.eval_capture_failures ADD CONSTRAINT eval_capture_failures_pkey PRIMARY KEY (id);

ALTER TABLE public.eval_capture_failures ADD CONSTRAINT eval_capture_failures_reason_check CHECK ((reason = ANY (ARRAY['db_down'::text, 'rls_reject'::text, 'check_violation'::text, 'scrubber_exception'::text, 'other'::text])));

ALTER TABLE public.eval_contradictions_cache ADD CONSTRAINT eval_contradictions_cache_pkey PRIMARY KEY (chunk_a_hash, chunk_b_hash, model_id, prompt_version, truncation_policy);

ALTER TABLE public.eval_contradictions_runs ADD CONSTRAINT eval_contradictions_runs_pkey PRIMARY KEY (run_id);

ALTER TABLE public.eval_takes_quality_runs ADD CONSTRAINT eval_takes_quality_runs_pkey PRIMARY KEY (id);

ALTER TABLE public.eval_takes_quality_runs ADD CONSTRAINT eval_takes_quality_runs_receipt_sha8_corpus_receipt_sha8_pr_key UNIQUE (receipt_sha8_corpus, receipt_sha8_prompt, receipt_sha8_models, receipt_sha8_rubric);

ALTER TABLE public.eval_takes_quality_runs ADD CONSTRAINT eval_takes_quality_runs_verdict_check CHECK ((verdict = ANY (ARRAY['pass'::text, 'fail'::text, 'inconclusive'::text])));

ALTER TABLE public.extract_atoms_page_state ADD CONSTRAINT extract_atoms_page_state_fail_count_check CHECK ((fail_count >= 0));

ALTER TABLE public.extract_atoms_page_state ADD CONSTRAINT extract_atoms_page_state_pkey PRIMARY KEY (source_incarnation, page_id, content_hash);

ALTER TABLE public.extract_atoms_transcript_state ADD CONSTRAINT extract_atoms_transcript_state_pkey PRIMARY KEY (source_id, file_path, content_hash);

ALTER TABLE public.extract_rollup_7d ADD CONSTRAINT extract_rollup_7d_pkey PRIMARY KEY (kind, source_id, day);

ALTER TABLE public.fact_purges ADD CONSTRAINT fact_purges_pkey PRIMARY KEY (source_id, visibility, subject, fact_hash);

ALTER TABLE public.fact_purges ADD CONSTRAINT fact_purges_visibility_check CHECK ((visibility = ANY (ARRAY['private'::text, 'world'::text])));

ALTER TABLE public.fact_relink_attempts ADD CONSTRAINT fact_relink_attempts_pkey PRIMARY KEY (source_id, fact_id);

ALTER TABLE public.fact_withdrawals ADD CONSTRAINT fact_withdrawals_pkey PRIMARY KEY (source_id, visibility, subject, fact_hash);

ALTER TABLE public.fact_withdrawals ADD CONSTRAINT fact_withdrawals_visibility_check CHECK ((visibility = ANY (ARRAY['private'::text, 'world'::text])));

ALTER TABLE public.facts ADD CONSTRAINT facts_attributed_to_check CHECK ((attributed_to = ANY (ARRAY['user'::text, 'assistant'::text, 'other'::text])));

ALTER TABLE public.facts ADD CONSTRAINT facts_confidence_check CHECK (((confidence >= (0)::double precision) AND (confidence <= (1)::double precision)));

ALTER TABLE public.facts ADD CONSTRAINT facts_kind_check CHECK ((kind = ANY (ARRAY['event'::text, 'preference'::text, 'commitment'::text, 'belief'::text, 'fact'::text, 'idea'::text])));

ALTER TABLE public.facts ADD CONSTRAINT facts_notability_check CHECK ((notability = ANY (ARRAY['high'::text, 'medium'::text, 'low'::text])));

ALTER TABLE public.facts ADD CONSTRAINT facts_pkey PRIMARY KEY (id);

ALTER TABLE public.facts ADD CONSTRAINT facts_source_window_chk CHECK (((source_window IS NULL) OR ((jsonb_typeof(source_window) = 'object'::text) AND (jsonb_typeof((source_window -> 'occurrence_id'::text)) = 'number'::text) AND (jsonb_typeof((source_window -> 'window_ordinal'::text)) = 'number'::text) AND (jsonb_typeof((source_window -> 'window_text_sha'::text)) = 'string'::text))));

ALTER TABLE public.facts ADD CONSTRAINT facts_trust_tier_check CHECK ((trust_tier = ANY (ARRAY['user_confirmed'::text, 'operator_curated'::text, 'tool_observed'::text, 'agent_written'::text, 'unknown'::text, 'external_untrusted'::text])));

ALTER TABLE public.facts ADD CONSTRAINT facts_visibility_check CHECK ((visibility = ANY (ARRAY['private'::text, 'world'::text])));

ALTER TABLE public.files ADD CONSTRAINT files_pkey PRIMARY KEY (id);

ALTER TABLE public.files ADD CONSTRAINT files_storage_path_key UNIQUE (storage_path);

ALTER TABLE public.gbrain_cycle_locks ADD CONSTRAINT gbrain_cycle_locks_pkey PRIMARY KEY (id);

ALTER TABLE public.git_canonical_brain ADD CONSTRAINT git_canonical_brain_pkey PRIMARY KEY (singleton);

ALTER TABLE public.git_canonical_brain ADD CONSTRAINT git_canonical_brain_singleton_check CHECK ((singleton = 1));

ALTER TABLE public.git_canonical_brain ADD CONSTRAINT git_canonical_brain_strict_sources_check CHECK ((strict_sources >= 0));

ALTER TABLE public.guest_marks ADD CONSTRAINT guest_marks_pkey PRIMARY KEY (page_id);

ALTER TABLE public.guest_promotions ADD CONSTRAINT guest_promotions_pkey PRIMARY KEY (id);

ALTER TABLE public.guest_sources ADD CONSTRAINT guest_sources_pkey PRIMARY KEY (source_id);

ALTER TABLE public.guest_sources ADD CONSTRAINT guest_sources_trust_ceiling_check CHECK ((trust_ceiling = ANY (ARRAY['user_confirmed'::text, 'operator_curated'::text, 'tool_observed'::text, 'agent_written'::text, 'unknown'::text, 'external_untrusted'::text])));

ALTER TABLE public.ingest_applied_captures ADD CONSTRAINT ingest_applied_captures_pkey PRIMARY KEY (idempotency_key);

ALTER TABLE public.ingest_log ADD CONSTRAINT ingest_log_pkey PRIMARY KEY (id);

ALTER TABLE public.learning_items ADD CONSTRAINT learning_items_kind_check CHECK ((kind = ANY (ARRAY['fact_added'::text, 'you_wrote'::text, 'promise_found'::text, 'page_filled'::text, 'conflict_found'::text, 'duplicate_to_confirm'::text])));

ALTER TABLE public.learning_items ADD CONSTRAINT learning_items_pkey PRIMARY KEY (id);

ALTER TABLE public.learning_items ADD CONSTRAINT learning_items_state_check CHECK ((state = ANY (ARRAY['pending'::text, 'kept'::text, 'undone'::text, 'answered'::text, 'expired'::text])));

ALTER TABLE public.learning_items ADD CONSTRAINT learning_items_target_table_check CHECK ((target_table = ANY (ARRAY['facts'::text, 'decide_proposals'::text, 'open_loops'::text, 'page_versions'::text, 'pages'::text])));

ALTER TABLE public.learning_items ADD CONSTRAINT learning_items_target_uniq UNIQUE (kind, target_table, target_id);

ALTER TABLE public.libraries ADD CONSTRAINT libraries_backend_check CHECK ((backend = ANY (ARRAY['s3'::text, 'local'::text])));

ALTER TABLE public.libraries ADD CONSTRAINT libraries_library_slug_key UNIQUE (library_slug);

ALTER TABLE public.libraries ADD CONSTRAINT libraries_pkey PRIMARY KEY (library_id);

ALTER TABLE public.libraries ADD CONSTRAINT libraries_status_check CHECK ((status = ANY (ARRAY['attached'::text, 'disconnected'::text])));

ALTER TABLE public.library_grants ADD CONSTRAINT library_grants_pkey PRIMARY KEY (library_id, principal);

ALTER TABLE public.library_session_taint ADD CONSTRAINT library_session_taint_pkey PRIMARY KEY (session_id, library_slug);

ALTER TABLE public.link_edge_proposals ADD CONSTRAINT link_edge_proposals_from_page_id_a_to_page_id_b_to_page_id__key UNIQUE (from_page_id, a_to_page_id, b_to_page_id, link_type, evidence_hash);

ALTER TABLE public.link_edge_proposals ADD CONSTRAINT link_edge_proposals_pkey PRIMARY KEY (id);

ALTER TABLE public.link_edge_proposals ADD CONSTRAINT link_edge_proposals_status_check CHECK ((status = ANY (ARRAY['proposed'::text, 'applied'::text, 'rejected'::text, 'undone'::text, 'stale'::text, 'reverted_by_user'::text, 'undated_unresolved'::text, 'ambiguous_same_date'::text, 'compatible'::text, 'error'::text])));

ALTER TABLE public.link_relationships ADD CONSTRAINT link_relationships_pkey PRIMARY KEY (from_page_id, to_page_id, link_type, scope);

ALTER TABLE public.link_relationships ADD CONSTRAINT link_relationships_scope_check CHECK ((scope = ANY (ARRAY['all'::text, 'world'::text])));

ALTER TABLE public.link_relationships ADD CONSTRAINT link_relationships_semantics_check CHECK ((semantics = ANY (ARRAY['state'::text, 'event'::text])));

ALTER TABLE public.link_relationships ADD CONSTRAINT link_relationships_status_now_check CHECK ((status_now = ANY (ARRAY['live'::text, 'ended'::text, 'ended_unknown_date'::text, 'not_started'::text, 'disputed'::text, 'event'::text])));

ALTER TABLE public.link_transitions ADD CONSTRAINT link_transitions_date_precision_check CHECK ((date_precision = ANY (ARRAY['day'::text, 'month'::text, 'year'::text])));

ALTER TABLE public.link_transitions ADD CONSTRAINT link_transitions_kind_check CHECK ((kind = ANY (ARRAY['start'::text, 'end'::text])));

ALTER TABLE public.link_transitions ADD CONSTRAINT link_transitions_pkey PRIMARY KEY (id);

ALTER TABLE public.link_transitions ADD CONSTRAINT link_transitions_producer_check CHECK ((producer = ANY (ARRAY['timeline'::text, 'explicit'::text, 'frontmatter'::text, 'manual'::text, 'inline'::text, 'dream'::text])));

ALTER TABLE public.links ADD CONSTRAINT links_assertion_tense_check CHECK (((assertion_tense IS NULL) OR (assertion_tense = ANY (ARRAY['present'::text, 'past'::text]))));

ALTER TABLE public.links ADD CONSTRAINT links_from_to_type_source_origin_unique UNIQUE NULLS NOT DISTINCT (from_page_id, to_page_id, link_type, link_source, origin_page_id);

ALTER TABLE public.links ADD CONSTRAINT links_link_kind_check CHECK (((link_kind IS NULL) OR (link_kind = ANY (ARRAY['plain'::text, 'typed_ner'::text]))));

ALTER TABLE public.links ADD CONSTRAINT links_link_source_check CHECK (((link_source IS NULL) OR ((link_source ~ '^[a-z][a-z0-9]*(-[a-z0-9]+)*\$'::text) AND (char_length(link_source) <= 64))));

ALTER TABLE public.links ADD CONSTRAINT links_pkey PRIMARY KEY (id);

ALTER TABLE public.links ADD CONSTRAINT links_resolution_type_check CHECK (((resolution_type IS NULL) OR (resolution_type = ANY (ARRAY['qualified'::text, 'unqualified'::text]))));

ALTER TABLE public.loop_suppressions ADD CONSTRAINT loop_suppressions_kind_check CHECK ((kind = ANY (ARRAY['sender'::text, 'thread'::text])));

ALTER TABLE public.loop_suppressions ADD CONSTRAINT loop_suppressions_pkey PRIMARY KEY (id);

ALTER TABLE public.loop_suppressions ADD CONSTRAINT loop_suppressions_uniq UNIQUE (source_id, kind, value);

ALTER TABLE public.mcp_request_log ADD CONSTRAINT mcp_request_log_pkey PRIMARY KEY (id);

ALTER TABLE public.mcp_request_log_rollup ADD CONSTRAINT mcp_request_log_rollup_pkey PRIMARY KEY (token_name);

ALTER TABLE public.mcp_spend_log ADD CONSTRAINT mcp_spend_log_one_budget_owner CHECK (((client_id IS NULL) OR (budget_key IS NULL)));

ALTER TABLE public.mcp_spend_log ADD CONSTRAINT mcp_spend_log_pkey PRIMARY KEY (id);

ALTER TABLE public.mcp_spend_reservations ADD CONSTRAINT mcp_spend_reservations_one_budget_owner CHECK (((client_id IS NULL) <> (budget_key IS NULL)));

ALTER TABLE public.mcp_spend_reservations ADD CONSTRAINT mcp_spend_reservations_pkey PRIMARY KEY (reservation_id);

ALTER TABLE public.mcp_spend_reservations ADD CONSTRAINT mcp_spend_reservations_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'settled'::text, 'expired'::text])));

ALTER TABLE public.memory_proposals ADD CONSTRAINT memory_proposals_kind_check CHECK ((kind = ANY (ARRAY['timeline'::text, 'link'::text])));

ALTER TABLE public.memory_proposals ADD CONSTRAINT memory_proposals_operation_check CHECK ((operation = ANY (ARRAY['add_timeline_entry'::text, 'add_link'::text])));

ALTER TABLE public.memory_proposals ADD CONSTRAINT memory_proposals_pkey PRIMARY KEY (principal_kind, principal_id, request_id);

ALTER TABLE public.memory_proposals ADD CONSTRAINT memory_proposals_state_check CHECK ((state = ANY (ARRAY['awaiting_owner'::text, 'approved'::text, 'denied'::text, 'expired'::text, 'cancelled'::text, 'failed'::text, 'conflict'::text])));

ALTER TABLE public.mention_gazetteer_entries ADD CONSTRAINT mention_gazetteer_entries_pkey PRIMARY KEY (source_id, name_norm, target_slug, case_sensitive);

ALTER TABLE public.mention_index_status ADD CONSTRAINT mention_index_status_pkey PRIMARY KEY (source_id);

ALTER TABLE public.mention_index_status ADD CONSTRAINT mention_index_status_state_check CHECK ((state = ANY (ARRAY['complete'::text, 'pending'::text, 'disabled'::text, 'failed'::text])));

ALTER TABLE public.migration_impact_log ADD CONSTRAINT migration_impact_log_pkey PRIMARY KEY (id);

ALTER TABLE public.minion_attachments ADD CONSTRAINT chk_attachment_size CHECK ((size_bytes >= 0));

ALTER TABLE public.minion_attachments ADD CONSTRAINT chk_attachment_storage CHECK (((content IS NOT NULL) OR (storage_uri IS NOT NULL)));

ALTER TABLE public.minion_attachments ADD CONSTRAINT minion_attachments_pkey PRIMARY KEY (id);

ALTER TABLE public.minion_attachments ADD CONSTRAINT uniq_minion_attachments_job_filename UNIQUE (job_id, filename);

ALTER TABLE public.minion_budget_log ADD CONSTRAINT minion_budget_log_pkey PRIMARY KEY (id);

ALTER TABLE public.minion_inbox ADD CONSTRAINT minion_inbox_pkey PRIMARY KEY (id);

ALTER TABLE public.minion_jobs ADD CONSTRAINT chk_attempts_order CHECK ((attempts_made <= attempts_started));

ALTER TABLE public.minion_jobs ADD CONSTRAINT chk_backoff_type CHECK ((backoff_type = ANY (ARRAY['fixed'::text, 'exponential'::text])));

ALTER TABLE public.minion_jobs ADD CONSTRAINT chk_depth_nonnegative CHECK ((depth >= 0));

ALTER TABLE public.minion_jobs ADD CONSTRAINT chk_jitter_range CHECK (((backoff_jitter >= (0.0)::double precision) AND (backoff_jitter <= (1.0)::double precision)));

ALTER TABLE public.minion_jobs ADD CONSTRAINT chk_lock_duration_positive CHECK (((lock_duration_ms IS NULL) OR ((lock_duration_ms >= 5000) AND (lock_duration_ms <= 3600000))));

ALTER TABLE public.minion_jobs ADD CONSTRAINT chk_max_children_positive CHECK (((max_children IS NULL) OR (max_children > 0)));

ALTER TABLE public.minion_jobs ADD CONSTRAINT chk_nonnegative CHECK (((attempts_made >= 0) AND (attempts_started >= 0) AND (stalled_counter >= 0) AND (max_attempts >= 1) AND (max_stalled >= 0)));

ALTER TABLE public.minion_jobs ADD CONSTRAINT chk_on_child_fail CHECK ((on_child_fail = ANY (ARRAY['fail_parent'::text, 'remove_dep'::text, 'ignore'::text, 'continue'::text])));

ALTER TABLE public.minion_jobs ADD CONSTRAINT chk_status CHECK ((status = ANY (ARRAY['waiting'::text, 'active'::text, 'completed'::text, 'failed'::text, 'delayed'::text, 'dead'::text, 'cancelled'::text, 'waiting-children'::text, 'paused'::text])));

ALTER TABLE public.minion_jobs ADD CONSTRAINT chk_timeout_positive CHECK (((timeout_ms IS NULL) OR (timeout_ms > 0)));

ALTER TABLE public.minion_jobs ADD CONSTRAINT minion_jobs_pkey PRIMARY KEY (id);

ALTER TABLE public.minion_lease_pressure_log ADD CONSTRAINT minion_lease_pressure_log_pkey PRIMARY KEY (id);

ALTER TABLE public.minion_self_fix_log ADD CONSTRAINT minion_self_fix_log_pkey PRIMARY KEY (id);

ALTER TABLE public.model_batch_attempts ADD CONSTRAINT model_batch_attempts_pkey PRIMARY KEY (batch_id, custom_id);

ALTER TABLE public.model_batch_items ADD CONSTRAINT model_batch_items_phase_source_id_origin_kind_origin_key_re_key UNIQUE (phase, source_id, origin_kind, origin_key, request_hash);

ALTER TABLE public.model_batch_items ADD CONSTRAINT model_batch_items_pkey PRIMARY KEY (id);

ALTER TABLE public.model_batch_source_grants ADD CONSTRAINT model_batch_source_grants_pkey PRIMARY KEY (source_id);

ALTER TABLE public.model_batches ADD CONSTRAINT model_batches_pkey PRIMARY KEY (id);

ALTER TABLE public.needs_rederive ADD CONSTRAINT needs_rederive_pkey PRIMARY KEY (derived_table, derived_id);

ALTER TABLE public.oauth_clients ADD CONSTRAINT oauth_clients_complete_agent_grant CHECK (((NOT (COALESCE(scope, ''::text) ~ '(^|[[:space:]])agent([[:space:]]|\$)'::text)) OR ((COALESCE(cardinality(bound_tools), 0) > 0) AND (source_id IS NOT NULL) AND (bound_source_id IS NOT NULL) AND (bound_source_id = source_id) AND COALESCE((source_id = ANY (federated_read)), false) AND (((delegated_namespace = 'job'::text) AND (delegated_slug_prefixes IS NULL)) OR ((delegated_namespace = 'prefixes'::text) AND (COALESCE(cardinality(delegated_slug_prefixes), 0) > 0))) AND (bound_max_concurrent > 0))));

ALTER TABLE public.oauth_clients ADD CONSTRAINT oauth_clients_min_trust_check CHECK (((min_trust IS NULL) OR (min_trust = ANY (ARRAY['user_confirmed'::text, 'operator_curated'::text, 'tool_observed'::text, 'agent_written'::text, 'unknown'::text, 'external_untrusted'::text]))));

ALTER TABLE public.oauth_clients ADD CONSTRAINT oauth_clients_pkey PRIMARY KEY (client_id);

ALTER TABLE public.oauth_clients ADD CONSTRAINT oauth_clients_private_facts_check CHECK ((private_facts = ANY (ARRAY['none'::text, 'granted_sources'::text])));

ALTER TABLE public.oauth_clients ADD CONSTRAINT oauth_clients_private_pages_check CHECK ((private_pages = ANY (ARRAY['none'::text, 'granted_sources'::text])));

ALTER TABLE public.oauth_clients ADD CONSTRAINT oauth_clients_registered_via_check CHECK ((registered_via = 'dcr'::text));

ALTER TABLE public.oauth_clients ADD CONSTRAINT oauth_clients_source_grant_check CHECK ((source_grant = 'none'::text));

ALTER TABLE public.oauth_codes ADD CONSTRAINT oauth_codes_pkey PRIMARY KEY (code_hash);

ALTER TABLE public.oauth_grant_audit ADD CONSTRAINT oauth_grant_audit_pkey PRIMARY KEY (id);

ALTER TABLE public.oauth_refresh_rotations ADD CONSTRAINT oauth_refresh_rotations_pkey PRIMARY KEY (token_hash);

ALTER TABLE public.oauth_tokens ADD CONSTRAINT oauth_tokens_pkey PRIMARY KEY (token_hash);

ALTER TABLE public.op_checkpoint_paths ADD CONSTRAINT op_checkpoint_paths_pkey PRIMARY KEY (op, fingerprint, path);

ALTER TABLE public.op_checkpoints ADD CONSTRAINT op_checkpoints_completed_keys_array CHECK ((jsonb_typeof(completed_keys) = 'array'::text));

ALTER TABLE public.op_checkpoints ADD CONSTRAINT op_checkpoints_pkey PRIMARY KEY (op, fingerprint);

ALTER TABLE public.open_loops ADD CONSTRAINT open_loops_dedup UNIQUE (source_id, dedup_key);

ALTER TABLE public.open_loops ADD CONSTRAINT open_loops_detector_check CHECK ((detector = ANY (ARRAY['deterministic_thread'::text, 'llm_extract'::text, 'manual'::text])));

ALTER TABLE public.open_loops ADD CONSTRAINT open_loops_loop_type_check CHECK ((loop_type = ANY (ARRAY['commitment_owed_by_me'::text, 'commitment_owed_to_me'::text, 'unanswered_inbound'::text, 'unanswered_outbound'::text, 'decision_pending'::text])));

ALTER TABLE public.open_loops ADD CONSTRAINT open_loops_pkey PRIMARY KEY (id);

ALTER TABLE public.open_loops ADD CONSTRAINT open_loops_status_check CHECK ((status = ANY (ARRAY['open'::text, 'done'::text, 'dropped'::text, 'stale'::text])));

ALTER TABLE public.owner_only_marks ADD CONSTRAINT owner_only_marks_pkey PRIMARY KEY (row_table, row_id);

ALTER TABLE public.page_aliases ADD CONSTRAINT page_aliases_origin_check CHECK ((origin = ANY (ARRAY['frontmatter'::text, 'declared'::text, 'subject'::text])));

ALTER TABLE public.page_aliases ADD CONSTRAINT page_aliases_origin_uniq UNIQUE (source_id, alias_norm, slug, origin);

ALTER TABLE public.page_aliases ADD CONSTRAINT page_aliases_pkey PRIMARY KEY (id);

ALTER TABLE public.page_body_manifest ADD CONSTRAINT page_body_manifest_cut_kind_check CHECK ((cut_kind = ANY (ARRAY['heading'::text, 'day'::text, 'message'::text, 'blank'::text, 'forced'::text, 'region_end'::text, 'eof'::text])));

ALTER TABLE public.page_body_manifest ADD CONSTRAINT page_body_manifest_pkey PRIMARY KEY (page_id, occurrence_id, gen_from, staging_key);

ALTER TABLE public.page_body_manifest ADD CONSTRAINT page_body_manifest_region_check CHECK ((region = ANY (ARRAY['truth'::text, 'timeline'::text])));

ALTER TABLE public.page_body_staging_parts ADD CONSTRAINT page_body_staging_parts_byte_len_check CHECK (((byte_len >= 1) AND (byte_len <= 4194304)));

ALTER TABLE public.page_body_staging_parts ADD CONSTRAINT page_body_staging_parts_part_no_check CHECK ((part_no >= 0));

ALTER TABLE public.page_body_staging_parts ADD CONSTRAINT page_body_staging_parts_pkey PRIMARY KEY (staging_id, part_no);

ALTER TABLE public.page_body_staging_texts ADD CONSTRAINT page_body_staging_texts_pkey PRIMARY KEY (staging_id, sha256);

ALTER TABLE public.page_body_stagings ADD CONSTRAINT page_body_stagings_declared_bytes_check CHECK ((declared_bytes >= 0));

ALTER TABLE public.page_body_stagings ADD CONSTRAINT page_body_stagings_kind_check CHECK ((kind = ANY (ARRAY['upload'::text, 'import'::text, 'sync'::text, 'put'::text, 'append'::text, 'edit'::text, 'resegment'::text])));

ALTER TABLE public.page_body_stagings ADD CONSTRAINT page_body_stagings_mode_check CHECK ((mode = ANY (ARRAY['create'::text, 'replace'::text, 'append'::text])));

ALTER TABLE public.page_body_stagings ADD CONSTRAINT page_body_stagings_pkey PRIMARY KEY (id);

ALTER TABLE public.page_body_stagings ADD CONSTRAINT page_body_stagings_principal_kind_principal_id_client_reque_key UNIQUE (principal_kind, principal_id, client_request_id);

ALTER TABLE public.page_body_stagings ADD CONSTRAINT page_body_stagings_state_check CHECK ((state = ANY (ARRAY['open'::text, 'sealed'::text, 'prepared'::text, 'committed'::text, 'aborted'::text, 'expired'::text])));

ALTER TABLE public.page_derivation_spend ADD CONSTRAINT page_derivation_spend_family_check CHECK ((family = ANY (ARRAY['facts'::text, 'synopsis'::text])));

ALTER TABLE public.page_derivation_spend ADD CONSTRAINT page_derivation_spend_pkey PRIMARY KEY (page_id, family);

ALTER TABLE public.page_derivation_spend ADD CONSTRAINT page_derivation_spend_reserved_usd_check CHECK ((reserved_usd >= (0)::double precision));

ALTER TABLE public.page_derivation_spend ADD CONSTRAINT page_derivation_spend_spent_usd_check CHECK ((spent_usd >= (0)::double precision));

ALTER TABLE public.page_embedding_budget ADD CONSTRAINT page_embedding_budget_cap_usd_check CHECK (((cap_usd IS NULL) OR (cap_usd >= (0)::double precision)));

ALTER TABLE public.page_embedding_budget ADD CONSTRAINT page_embedding_budget_pkey PRIMARY KEY (page_id);

ALTER TABLE public.page_embedding_budget ADD CONSTRAINT page_embedding_budget_reserved_usd_check CHECK ((reserved_usd >= (0)::double precision));

ALTER TABLE public.page_embedding_budget ADD CONSTRAINT page_embedding_budget_spent_usd_check CHECK ((spent_usd >= (0)::double precision));

ALTER TABLE public.page_embedding_budget ADD CONSTRAINT page_embedding_budget_state_check CHECK ((state = ANY (ARRAY['open'::text, 'held'::text, 'capped'::text])));

ALTER TABLE public.page_embedding_budget ADD CONSTRAINT page_embedding_budget_unpriced_calls_check CHECK ((unpriced_calls >= 0));

ALTER TABLE public.page_extraction_state ADD CONSTRAINT page_extraction_state_outcome_check CHECK (((outcome IS NULL) OR (outcome = ANY (ARRAY['pending'::text, 'deferred'::text, 'failed'::text, 'uncertain_reconciling'::text, 'covered_populated'::text, 'covered_empty'::text, 'partial_truncated'::text, 'skipped_policy'::text, 'budget_exhausted'::text, 'ambiguous_held'::text]))));

ALTER TABLE public.page_extraction_state ADD CONSTRAINT page_extraction_state_pipeline_check CHECK ((pipeline = ANY (ARRAY['facts_backstop'::text, 'extract_atoms'::text, 'conversation_facts'::text, 'embeddings'::text, 'links'::text, 'remote_mention_links'::text, 'synopsis'::text, 'dream_summary'::text])));

ALTER TABLE public.page_extraction_state ADD CONSTRAINT page_extraction_state_pkey PRIMARY KEY (page_id, pipeline);

ALTER TABLE public.page_extraction_state ADD CONSTRAINT page_extraction_state_watermark_bytes_check CHECK ((watermark_bytes >= 0));

ALTER TABLE public.page_facts_reconcile ADD CONSTRAINT page_facts_reconcile_outcome_check CHECK ((outcome = ANY (ARRAY['complete'::text, 'deferred'::text, 'invalid'::text, 'cancelled'::text])));

ALTER TABLE public.page_facts_reconcile ADD CONSTRAINT page_facts_reconcile_pkey PRIMARY KEY (page_id);

ALTER TABLE public.page_generation_clock ADD CONSTRAINT page_generation_clock_id_check CHECK ((id = 1));

ALTER TABLE public.page_generation_clock ADD CONSTRAINT page_generation_clock_pkey PRIMARY KEY (id);

ALTER TABLE public.page_label_guards ADD CONSTRAINT page_label_guards_pkey PRIMARY KEY (page_id);

ALTER TABLE public.page_label_guards ADD CONSTRAINT page_label_guards_tier_check CHECK ((tier = ANY (ARRAY['user_confirmed'::text, 'operator_curated'::text, 'tool_observed'::text, 'agent_written'::text, 'unknown'::text, 'external_untrusted'::text])));

ALTER TABLE public.page_mention_state ADD CONSTRAINT page_mention_state_pkey PRIMARY KEY (page_id);

ALTER TABLE public.page_projection_jobs ADD CONSTRAINT page_projection_jobs_pkey PRIMARY KEY (source_incarnation, slug);

ALTER TABLE public.page_purges ADD CONSTRAINT page_purges_pkey PRIMARY KEY (source_id, content_hash);

ALTER TABLE public.page_retrievals ADD CONSTRAINT page_retrievals_pkey PRIMARY KEY (page_id);

ALTER TABLE public.page_segment_derivation_purge_pages ADD CONSTRAINT page_segment_derivation_purge_pages_pkey PRIMARY KEY (request_id, page_id);

ALTER TABLE public.page_segment_derivation_purges ADD CONSTRAINT page_segment_derivation_purges_batch_rows_check CHECK ((batch_rows >= 1));

ALTER TABLE public.page_segment_derivation_purges ADD CONSTRAINT page_segment_derivation_purges_found_check CHECK ((found >= 0));

ALTER TABLE public.page_segment_derivation_purges ADD CONSTRAINT page_segment_derivation_purges_pending_reason_check CHECK ((pending_reason = 'scope_lock_busy'::text));

ALTER TABLE public.page_segment_derivation_purges ADD CONSTRAINT page_segment_derivation_purges_phase_check CHECK ((phase = ANY (ARRAY['sweep'::text, 'verify'::text, 'recheck'::text])));

ALTER TABLE public.page_segment_derivation_purges ADD CONSTRAINT page_segment_derivation_purges_pkey PRIMARY KEY (request_id);

ALTER TABLE public.page_segment_derivation_purges ADD CONSTRAINT page_segment_derivation_purges_stalled_reason_check CHECK ((stalled_reason = ANY (ARRAY['statement_timeout'::text, 'paid_row_unreadable'::text])));

ALTER TABLE public.page_segment_derivations ADD CONSTRAINT page_segment_derivations_context_hash_check CHECK ((octet_length(context_hash) = 32));

ALTER TABLE public.page_segment_derivations ADD CONSTRAINT page_segment_derivations_pipeline_check CHECK ((pipeline = ANY (ARRAY['links'::text, 'mentions'::text, 'timeline'::text, 'fences'::text, 'conversation_facts'::text, 'facts_backstop'::text, 'synopsis'::text])));

ALTER TABLE public.page_segment_derivations ADD CONSTRAINT page_segment_derivations_pipeline_version_check CHECK ((pipeline_version >= 0));

ALTER TABLE public.page_segment_derivations ADD CONSTRAINT page_segment_derivations_pkey PRIMARY KEY (page_id, pipeline, occurrence_id);

ALTER TABLE public.page_segment_derivations ADD CONSTRAINT page_segment_derivations_segment_sha256_check CHECK ((octet_length(segment_sha256) = 32));

ALTER TABLE public.page_segment_derivations ADD CONSTRAINT page_segment_derivations_state_check CHECK ((state = ANY (ARRAY['done'::text, 'partial'::text, 'failed'::text, 'skipped'::text])));

ALTER TABLE public.page_segment_texts ADD CONSTRAINT page_segment_texts_byte_len_check CHECK (((byte_len >= 1) AND (byte_len <= 1048576)));

ALTER TABLE public.page_segment_texts ADD CONSTRAINT page_segment_texts_line_count_check CHECK ((line_count >= 0));

ALTER TABLE public.page_segment_texts ADD CONSTRAINT page_segment_texts_pkey PRIMARY KEY (source_id, sha256);

ALTER TABLE public.page_segment_texts ADD CONSTRAINT page_segment_texts_sha256_check CHECK ((octet_length(sha256) = 32));

ALTER TABLE public.page_versions ADD CONSTRAINT page_versions_body_chk CHECK ((((body_storage = 'inline'::text) AND (compiled_truth IS NOT NULL)) OR ((body_storage = 'segmented'::text) AND (compiled_truth IS NULL) AND (timeline IS NULL) AND (body_generation IS NOT NULL))));

ALTER TABLE public.page_versions ADD CONSTRAINT page_versions_pkey PRIMARY KEY (id);

ALTER TABLE public.page_versions ADD CONSTRAINT page_versions_trust_tier_check CHECK (((trust_tier IS NULL) OR (trust_tier = ANY (ARRAY['user_confirmed'::text, 'operator_curated'::text, 'tool_observed'::text, 'agent_written'::text, 'unknown'::text, 'external_untrusted'::text]))));

ALTER TABLE public.page_view_digests ADD CONSTRAINT page_view_digests_audience_check CHECK ((audience = ANY (ARRAY['trusted'::text, 'remote'::text])));

ALTER TABLE public.page_view_digests ADD CONSTRAINT page_view_digests_pkey PRIMARY KEY (page_id, revision, view, audience);

ALTER TABLE public.page_view_digests ADD CONSTRAINT page_view_digests_total_bytes_check CHECK ((total_bytes >= 0));

ALTER TABLE public.page_view_digests ADD CONSTRAINT page_view_digests_total_lines_check CHECK ((total_lines >= 0));

ALTER TABLE public.page_view_digests ADD CONSTRAINT page_view_digests_view_check CHECK ((view = ANY (ARRAY['read'::text, 'markdown'::text])));

ALTER TABLE public.page_write_guards ADD CONSTRAINT page_write_guards_pkey PRIMARY KEY (source_incarnation, slug);

ALTER TABLE public.pages ADD CONSTRAINT pages_body_storage_chk CHECK ((((body_storage = 'inline'::text) AND (compiled_truth IS NOT NULL) AND (timeline IS NOT NULL) AND (truth_lead IS NULL)) OR ((body_storage = 'segmented'::text) AND (compiled_truth IS NULL) AND (timeline IS NULL) AND (body_bytes IS NOT NULL))));

ALTER TABLE public.pages ADD CONSTRAINT pages_page_kind_check CHECK ((page_kind = ANY (ARRAY['markdown'::text, 'code'::text, 'image'::text])));

ALTER TABLE public.pages ADD CONSTRAINT pages_pkey PRIMARY KEY (id);

ALTER TABLE public.pages ADD CONSTRAINT pages_source_slug_key UNIQUE (source_id, slug);

ALTER TABLE public.pages ADD CONSTRAINT pages_trust_tier_check CHECK ((trust_tier = ANY (ARRAY['user_confirmed'::text, 'operator_curated'::text, 'tool_observed'::text, 'agent_written'::text, 'unknown'::text, 'external_untrusted'::text])));

ALTER TABLE public.people_candidate_labels ADD CONSTRAINT people_candidate_labels_label_check CHECK ((label = ANY (ARRAY['person'::text, 'public_figure'::text, 'service_contact'::text, 'assistant'::text, 'not_a_person'::text])));

ALTER TABLE public.people_candidate_labels ADD CONSTRAINT people_candidate_labels_pkey PRIMARY KEY (source_id, candidate_id);

ALTER TABLE public.people_promotion_receipts ADD CONSTRAINT people_promotion_receipts_mode_check CHECK ((mode = ANY (ARRAY['create'::text, 'into'::text])));

ALTER TABLE public.people_promotion_receipts ADD CONSTRAINT people_promotion_receipts_pkey PRIMARY KEY (id);

ALTER TABLE public.people_promotion_receipts ADD CONSTRAINT people_promotion_receipts_state_check CHECK ((state = ANY (ARRAY['pending'::text, 'committed'::text, 'undone'::text, 'invalidated'::text])));

ALTER TABLE public.people_promotion_receipts ADD CONSTRAINT people_promotion_receipts_step_check CHECK ((step = ANY (ARRAY['page'::text, 'moves'::text, 'done'::text])));

ALTER TABLE public.persistence_brain ADD CONSTRAINT persistence_brain_pkey PRIMARY KEY (singleton);

ALTER TABLE public.persistence_brain ADD CONSTRAINT persistence_brain_singleton_check CHECK ((singleton = 1));

ALTER TABLE public.persistence_brain ADD CONSTRAINT persistence_brain_writer_protocol_floor_check CHECK ((writer_protocol_floor = ANY (ARRAY[1, 2])));

ALTER TABLE public.persistence_consumers ADD CONSTRAINT persistence_consumers_mode_check CHECK ((mode = ANY (ARRAY['probing'::text, 'full'::text, 'waiter_only'::text, 'promoted'::text])));

ALTER TABLE public.persistence_consumers ADD CONSTRAINT persistence_consumers_pkey PRIMARY KEY (host_id, pid, nonce);

ALTER TABLE public.persistence_counters ADD CONSTRAINT persistence_counters_intent_bytes_check CHECK ((intent_bytes >= 0));

ALTER TABLE public.persistence_counters ADD CONSTRAINT persistence_counters_lifetime_ids_check CHECK ((lifetime_ids >= 0));

ALTER TABLE public.persistence_counters ADD CONSTRAINT persistence_counters_outstanding_count_check CHECK ((outstanding_count >= 0));

ALTER TABLE public.persistence_counters ADD CONSTRAINT persistence_counters_pkey PRIMARY KEY (key);

ALTER TABLE public.persistence_counters ADD CONSTRAINT persistence_counters_recovery_bytes_check CHECK ((recovery_bytes >= 0));

ALTER TABLE public.persistence_counters ADD CONSTRAINT persistence_counters_terminal_bytes_check CHECK ((terminal_bytes >= 0));

ALTER TABLE public.persistence_effects ADD CONSTRAINT persistence_effects_pkey PRIMARY KEY (id);

ALTER TABLE public.persistence_effects ADD CONSTRAINT persistence_effects_recovery_bytes_check CHECK ((recovery_bytes >= 0));

ALTER TABLE public.persistence_effects ADD CONSTRAINT persistence_effects_request_id_kind_key UNIQUE (request_id, kind);

ALTER TABLE public.persistence_effects ADD CONSTRAINT persistence_effects_state_check CHECK ((state = ANY (ARRAY['queued'::text, 'running'::text, 'committed'::text, 'failed'::text])));

ALTER TABLE public.persistence_graduation ADD CONSTRAINT persistence_graduation_pkey PRIMARY KEY (singleton);

ALTER TABLE public.persistence_graduation ADD CONSTRAINT persistence_graduation_role_check CHECK ((role = ANY (ARRAY['source'::text, 'target'::text])));

ALTER TABLE public.persistence_graduation ADD CONSTRAINT persistence_graduation_singleton_check CHECK ((singleton = 1));

ALTER TABLE public.persistence_graduation ADD CONSTRAINT persistence_graduation_state_check CHECK ((state = ANY (ARRAY['quiesced'::text, 'cutover'::text, 'rolled_back'::text, 'copying'::text, 'verifying'::text, 'verified'::text, 'authoritative'::text, 'verify_failed'::text, 'rollback_fenced'::text, 'rollback_approved'::text, 'source_restoring'::text, 'abandoned'::text])));

ALTER TABLE public.persistence_graduation ADD CONSTRAINT persistence_graduation_trigger_bypass_check CHECK (((trigger_bypass IS NULL) OR (trigger_bypass = ANY (ARRAY['session_replication_role'::text, 'disable_trigger'::text]))));

ALTER TABLE public.persistence_host_bindings ADD CONSTRAINT persistence_host_bindings_git_durability_check CHECK ((git_durability = ANY (ARRAY['enabled'::text, 'disabled'::text])));

ALTER TABLE public.persistence_host_bindings ADD CONSTRAINT persistence_host_bindings_pkey PRIMARY KEY (worktree_id, host_id);

ALTER TABLE public.persistence_local_writers ADD CONSTRAINT persistence_local_writers_credential_hash_key UNIQUE (credential_hash);

ALTER TABLE public.persistence_local_writers ADD CONSTRAINT persistence_local_writers_lane_check CHECK ((lane = ANY (ARRAY['cli'::text, 'stdio'::text])));

ALTER TABLE public.persistence_local_writers ADD CONSTRAINT persistence_local_writers_pkey PRIMARY KEY (id);

ALTER TABLE public.persistence_requests ADD CONSTRAINT persistence_requests_pkey PRIMARY KEY (id);

ALTER TABLE public.persistence_requests ADD CONSTRAINT persistence_requests_preparation_attempts_check CHECK ((preparation_attempts >= 0));

ALTER TABLE public.persistence_requests ADD CONSTRAINT persistence_requests_principal_kind_check CHECK ((principal_kind = ANY (ARRAY['oauth_client'::text, 'legacy_token'::text, 'local_cli'::text, 'local_stdio'::text, 'application'::text])));

ALTER TABLE public.persistence_requests ADD CONSTRAINT persistence_requests_principal_kind_principal_id_request_id_key UNIQUE (principal_kind, principal_id, request_id);

ALTER TABLE public.persistence_requests ADD CONSTRAINT persistence_requests_protocol_version_check CHECK ((protocol_version = ANY (ARRAY[1, 2])));

ALTER TABLE public.persistence_requests ADD CONSTRAINT persistence_requests_sequence_key UNIQUE (sequence);

ALTER TABLE public.persistence_requests ADD CONSTRAINT persistence_requests_state_check CHECK ((state = ANY (ARRAY['queued'::text, 'deferred'::text, 'running'::text, 'recovering'::text, 'committed'::text, 'conflict'::text, 'failed'::text, 'cancelled'::text])));

ALTER TABLE public.persistence_requests ADD CONSTRAINT persistence_requests_target_kind_check CHECK ((target_kind = ANY (ARRAY['page'::text, 'skill_bundle'::text])));

ALTER TABLE public.persistence_source_bindings ADD CONSTRAINT persistence_source_bindings_pkey PRIMARY KEY (source_id);

ALTER TABLE public.persistence_topology_changes ADD CONSTRAINT persistence_topology_changes_intent_bytes_check CHECK ((intent_bytes >= 0));

ALTER TABLE public.persistence_topology_changes ADD CONSTRAINT persistence_topology_changes_pkey PRIMARY KEY (id);

ALTER TABLE public.persistence_topology_changes ADD CONSTRAINT persistence_topology_changes_principal_id_request_id_key UNIQUE (principal_id, request_id);

ALTER TABLE public.persistence_topology_changes ADD CONSTRAINT persistence_topology_changes_recovery_bytes_check CHECK ((recovery_bytes >= 0));

ALTER TABLE public.persistence_topology_changes ADD CONSTRAINT persistence_topology_changes_state_check CHECK ((state = ANY (ARRAY['recovering'::text, 'committed'::text, 'failed'::text])));

ALTER TABLE public.persistence_topology_changes ADD CONSTRAINT persistence_topology_changes_terminal_bytes_check CHECK ((terminal_bytes >= 0));

ALTER TABLE public.persistence_worktree_refreshes ADD CONSTRAINT persistence_worktree_refreshes_pkey PRIMARY KEY (id);

ALTER TABLE public.persistence_worktree_refreshes ADD CONSTRAINT persistence_worktree_refreshes_state_check CHECK ((state = ANY (ARRAY['draining'::text, 'fenced'::text, 'merged'::text, 'syncing'::text, 'completed'::text, 'aborted'::text, 'recovery_required'::text])));

ALTER TABLE public.persistence_worktrees ADD CONSTRAINT persistence_worktrees_pkey PRIMARY KEY (id);

ALTER TABLE public.persistence_worktrees ADD CONSTRAINT persistence_worktrees_state_check CHECK ((state = ANY (ARRAY['active'::text, 'draining'::text, 'recovering'::text, 'retired'::text])));

ALTER TABLE public.persistence_writer_protocols ADD CONSTRAINT persistence_writer_protocols_pkey PRIMARY KEY (worktree_id, host_id);

ALTER TABLE public.persistence_writer_protocols ADD CONSTRAINT persistence_writer_protocols_protocol_version_check CHECK ((protocol_version = 2));

ALTER TABLE public.pinned_questions ADD CONSTRAINT pinned_questions_pkey PRIMARY KEY (id);

ALTER TABLE public.pinned_questions ADD CONSTRAINT pinned_questions_source_slug_key UNIQUE (source_id, slug);

ALTER TABLE public.planner_stats_deltas ADD CONSTRAINT planner_stats_deltas_pkey PRIMARY KEY (id);

ALTER TABLE public.planner_stats_state ADD CONSTRAINT planner_stats_state_pkey PRIMARY KEY (table_name);

ALTER TABLE public.query_cache ADD CONSTRAINT query_cache_pkey PRIMARY KEY (id);

ALTER TABLE public.question_evidence ADD CONSTRAINT question_evidence_pkey PRIMARY KEY (id);

ALTER TABLE public.raw_data ADD CONSTRAINT raw_data_page_id_source_key UNIQUE (page_id, source);

ALTER TABLE public.raw_data ADD CONSTRAINT raw_data_pkey PRIMARY KEY (id);

ALTER TABLE public.reason_purge_tombstones ADD CONSTRAINT reason_purge_tombstones_pkey PRIMARY KEY (source_id, commit_sha, path);

ALTER TABLE public.retrieval_event_links ADD CONSTRAINT retrieval_event_links_pkey PRIMARY KEY (event_id, source_id, edge_key, to_slug);

ALTER TABLE public.retrieval_event_pages ADD CONSTRAINT retrieval_event_pages_pkey PRIMARY KEY (event_id, source_id, slug);

ALTER TABLE public.retrieval_events ADD CONSTRAINT retrieval_events_op_check CHECK ((op = ANY (ARRAY['query'::text, 'search'::text, 'think'::text, 'synthesize'::text, 'recall'::text])));

ALTER TABLE public.retrieval_events ADD CONSTRAINT retrieval_events_pkey PRIMARY KEY (id);

ALTER TABLE public.retrieval_feedback ADD CONSTRAINT retrieval_feedback_element_kind_check CHECK ((element_kind = ANY (ARRAY['page'::text, 'link'::text])));

ALTER TABLE public.retrieval_feedback ADD CONSTRAINT retrieval_feedback_pkey PRIMARY KEY (event_id, signal, element_kind, source_id, element_key);

ALTER TABLE public.retrieval_feedback ADD CONSTRAINT retrieval_feedback_rating_check CHECK (((rating >= 1) AND (rating <= 5)));

ALTER TABLE public.retrieval_feedback ADD CONSTRAINT retrieval_feedback_signal_check CHECK ((signal = ANY (ARRAY['explicit'::text, 'cited'::text])));

ALTER TABLE public.retrieval_weights ADD CONSTRAINT retrieval_weights_element_kind_check CHECK ((element_kind = ANY (ARRAY['page'::text, 'link'::text])));

ALTER TABLE public.retrieval_weights ADD CONSTRAINT retrieval_weights_pkey PRIMARY KEY (source_id, element_kind, element_key);

ALTER TABLE public.retrieval_weights ADD CONSTRAINT retrieval_weights_weight_check CHECK (((weight >= (0)::double precision) AND (weight <= (1)::double precision)));

ALTER TABLE public.search_telemetry ADD CONSTRAINT search_telemetry_pkey PRIMARY KEY (date, mode, intent);

ALTER TABLE public.secret_store ADD CONSTRAINT secret_store_id_check CHECK ((id ~ '^ss_[0-9a-f]{12}\$'::text));

ALTER TABLE public.secret_store ADD CONSTRAINT secret_store_key_id_check CHECK ((key_id ~ '^[0-9a-f]{16}\$'::text));

ALTER TABLE public.secret_store ADD CONSTRAINT secret_store_pkey PRIMARY KEY (id);

ALTER TABLE public.secret_store ADD CONSTRAINT secret_store_rule_check CHECK ((rule ~ '^[a-z0-9_]{1,64}\$'::text));

ALTER TABLE public.secret_store ADD CONSTRAINT secret_store_source_id_value_mac_key UNIQUE (source_id, value_mac);

ALTER TABLE public.secret_store ADD CONSTRAINT secret_store_status_check CHECK ((status = ANY (ARRAY['active'::text, 'allowed'::text])));

ALTER TABLE public.secret_store ADD CONSTRAINT secret_store_value_mac_check CHECK ((value_mac ~ '^[0-9a-f]{64}\$'::text));

ALTER TABLE public.secret_store_occurrence ADD CONSTRAINT secret_store_occurrence_origin_check CHECK ((origin = ANY (ARRAY['repair'::text, 'publish_rebuild'::text, 'transcript'::text, 'archive'::text, 'capture'::text])));

ALTER TABLE public.secret_store_occurrence ADD CONSTRAINT secret_store_occurrence_pkey PRIMARY KEY (id);

ALTER TABLE public.secret_store_occurrence ADD CONSTRAINT secret_store_occurrence_pre_field_sha256_check CHECK (((pre_field_sha256 IS NULL) OR (pre_field_sha256 ~ '^[0-9a-f]{64}\$'::text)));

ALTER TABLE public.session_context_state ADD CONSTRAINT session_context_state_pkey PRIMARY KEY (source_id, client_id, session_id);

ALTER TABLE public.shared_skill_delivery_batches ADD CONSTRAINT shared_skill_delivery_batches_installation_id_epoch_sequenc_key UNIQUE (installation_id, epoch, sequence);

ALTER TABLE public.shared_skill_delivery_batches ADD CONSTRAINT shared_skill_delivery_batches_pkey PRIMARY KEY (token);

ALTER TABLE public.shared_skill_heads ADD CONSTRAINT shared_skill_heads_pkey PRIMARY KEY (source_id, source_incarnation, pack_id, name);

ALTER TABLE public.shared_skill_members ADD CONSTRAINT shared_skill_members_pkey PRIMARY KEY (installation_id);

ALTER TABLE public.shared_skill_members ADD CONSTRAINT shared_skill_members_principal_kind_principal_id_adapter_key UNIQUE (principal_kind, principal_id, adapter);

ALTER TABLE public.shared_skill_packs ADD CONSTRAINT shared_skill_packs_pkey PRIMARY KEY (source_id, source_incarnation);

ALTER TABLE public.shared_skill_packs ADD CONSTRAINT shared_skill_packs_source_id_source_incarnation_pack_id_key UNIQUE (source_id, source_incarnation, pack_id);

ALTER TABLE public.shared_skill_policies ADD CONSTRAINT shared_skill_policies_pkey PRIMARY KEY (source_id, source_incarnation);

ALTER TABLE public.shared_skill_policy_audit ADD CONSTRAINT shared_skill_policy_audit_pkey PRIMARY KEY (id);

ALTER TABLE public.shared_skill_revision_leases ADD CONSTRAINT shared_skill_revision_leases_lease_kind_check CHECK ((lease_kind = ANY (ARRAY['delivery'::text, 'pin'::text])));

ALTER TABLE public.shared_skill_revision_leases ADD CONSTRAINT shared_skill_revision_leases_pkey PRIMARY KEY (lease_kind, lease_id, source_id, source_incarnation, pack_id, name, revision);

ALTER TABLE public.shared_skill_revisions ADD CONSTRAINT shared_skill_revisions_pkey PRIMARY KEY (source_id, source_incarnation, pack_id, name, revision);

ALTER TABLE public.shared_skill_state ADD CONSTRAINT shared_skill_state_pkey PRIMARY KEY (singleton);

ALTER TABLE public.shared_skill_state ADD CONSTRAINT shared_skill_state_singleton_check CHECK ((singleton = 1));

ALTER TABLE public.slug_aliases ADD CONSTRAINT slug_aliases_no_self CHECK ((alias_slug <> canonical_slug));

ALTER TABLE public.slug_aliases ADD CONSTRAINT slug_aliases_pkey PRIMARY KEY (id);

ALTER TABLE public.slug_aliases ADD CONSTRAINT slug_aliases_uniq UNIQUE (source_id, alias_slug);

ALTER TABLE public.slug_rename_history ADD CONSTRAINT slug_rename_history_pkey PRIMARY KEY (source_id, old_slug, new_slug);

ALTER TABLE public.source_ingestion_receipts ADD CONSTRAINT source_ingestion_receipts_approved_revision_check CHECK ((approved_revision ~ '^([a-f0-9]{40}|[a-f0-9]{64})\$'::text));

ALTER TABLE public.source_ingestion_receipts ADD CONSTRAINT source_ingestion_receipts_check CHECK (((phase = 'COMPLETE'::text) = (outcome = 'complete'::text)));

ALTER TABLE public.source_ingestion_receipts ADD CONSTRAINT source_ingestion_receipts_check1 CHECK (((completed_at IS NOT NULL) = (outcome = 'complete'::text)));

ALTER TABLE public.source_ingestion_receipts ADD CONSTRAINT source_ingestion_receipts_check2 CHECK (((discarded_at IS NOT NULL) = (outcome = 'discarded'::text)));

ALTER TABLE public.source_ingestion_receipts ADD CONSTRAINT source_ingestion_receipts_checkpoint_refs_check CHECK (((jsonb_typeof(checkpoint_refs) = 'array'::text) AND (jsonb_array_length(checkpoint_refs) <= 32) AND (octet_length((checkpoint_refs)::text) <= 16384)));

ALTER TABLE public.source_ingestion_receipts ADD CONSTRAINT source_ingestion_receipts_counts_check CHECK (((jsonb_typeof(counts) = 'object'::text) AND (octet_length((counts)::text) <= 4096)));

ALTER TABLE public.source_ingestion_receipts ADD CONSTRAINT source_ingestion_receipts_diagnostic_check CHECK ((diagnostic = ANY (ARRAY['interrupted'::text, 'content_incomplete'::text, 'graph_incomplete'::text, 'verification_failed'::text, 'pending_writes'::text, 'source_changed'::text, 'checkpoint_missing'::text, 'operation_failed'::text])));

ALTER TABLE public.source_ingestion_receipts ADD CONSTRAINT source_ingestion_receipts_extractor_version_check CHECK (((length(extractor_version) >= 1) AND (length(extractor_version) <= 128)));

ALTER TABLE public.source_ingestion_receipts ADD CONSTRAINT source_ingestion_receipts_lifecycle_request_ids_check CHECK ((cardinality(lifecycle_request_ids) <= 128));

ALTER TABLE public.source_ingestion_receipts ADD CONSTRAINT source_ingestion_receipts_outcome_check CHECK ((outcome = ANY (ARRAY['incomplete'::text, 'complete'::text, 'discarded'::text])));

ALTER TABLE public.source_ingestion_receipts ADD CONSTRAINT source_ingestion_receipts_phase_check CHECK ((phase = ANY (ARRAY['ADMITTED'::text, 'CONTENT'::text, 'GRAPH'::text, 'VERIFY'::text, 'COMPLETE'::text])));

ALTER TABLE public.source_ingestion_receipts ADD CONSTRAINT source_ingestion_receipts_pkey PRIMARY KEY (id);

ALTER TABLE public.source_ingestion_receipts ADD CONSTRAINT source_ingestion_receipts_policy_fingerprint_check CHECK ((policy_fingerprint ~ '^[a-f0-9]{64}\$'::text));

ALTER TABLE public.source_ingestion_receipts ADD CONSTRAINT source_ingestion_receipts_profile_check CHECK (((length(profile) >= 1) AND (length(profile) <= 128)));

ALTER TABLE public.source_ingestion_receipts ADD CONSTRAINT source_ingestion_receipts_revision_check CHECK ((revision > 0));

ALTER TABLE public.source_ingestion_receipts ADD CONSTRAINT source_ingestion_receipts_schema_fingerprint_check CHECK ((schema_fingerprint ~ '^[a-f0-9]{64}\$'::text));

ALTER TABLE public.sources ADD CONSTRAINT sources_name_key UNIQUE (name);

ALTER TABLE public.sources ADD CONSTRAINT sources_pkey PRIMARY KEY (id);

ALTER TABLE public.subagent_messages ADD CONSTRAINT chk_subagent_messages_role CHECK ((role = ANY (ARRAY['user'::text, 'assistant'::text])));

ALTER TABLE public.subagent_messages ADD CONSTRAINT subagent_messages_pkey PRIMARY KEY (id);

ALTER TABLE public.subagent_messages ADD CONSTRAINT uniq_subagent_messages_idx UNIQUE (job_id, message_idx);

ALTER TABLE public.subagent_rate_leases ADD CONSTRAINT subagent_rate_leases_pkey PRIMARY KEY (id);

ALTER TABLE public.subagent_tool_executions ADD CONSTRAINT chk_subagent_tools_status CHECK ((status = ANY (ARRAY['pending'::text, 'complete'::text, 'failed'::text])));

ALTER TABLE public.subagent_tool_executions ADD CONSTRAINT subagent_tool_executions_pkey PRIMARY KEY (id);

ALTER TABLE public.subagent_tool_executions ADD CONSTRAINT subagent_tool_executions_stable_id UNIQUE (job_id, message_idx, ordinal);

ALTER TABLE public.sync_notifier_leases ADD CONSTRAINT sync_notifier_leases_pkey PRIMARY KEY (host_id);

ALTER TABLE public.sync_notifier_sources ADD CONSTRAINT sync_notifier_sources_detection_mode_check CHECK ((detection_mode = ANY (ARRAY['watch'::text, 'poll'::text])));

ALTER TABLE public.sync_notifier_sources ADD CONSTRAINT sync_notifier_sources_pkey PRIMARY KEY (source_id);

ALTER TABLE public.sync_notifier_sources ADD CONSTRAINT sync_notifier_sources_state_check CHECK ((state = ANY (ARRAY['idle'::text, 'due'::text, 'running'::text, 'retry'::text, 'operator_blocked'::text])));

ALTER TABLE public.sync_wanted_markers ADD CONSTRAINT sync_wanted_markers_intent_check CHECK ((intent = ANY (ARRAY['freshness'::text, 'pull'::text, 'full'::text])));

ALTER TABLE public.sync_wanted_markers ADD CONSTRAINT sync_wanted_markers_pkey PRIMARY KEY (source_id, intent);

ALTER TABLE public.synthesis_evidence ADD CONSTRAINT synthesis_evidence_pkey PRIMARY KEY (synthesis_page_id, take_page_id, take_row_num);

ALTER TABLE public.tags ADD CONSTRAINT tags_page_id_tag_key UNIQUE (page_id, tag);

ALTER TABLE public.tags ADD CONSTRAINT tags_pkey PRIMARY KEY (id);

ALTER TABLE public.take_domain_assignments ADD CONSTRAINT take_domain_assignments_confidence_check CHECK (((confidence >= (0)::double precision) AND (confidence <= (1)::double precision)));

ALTER TABLE public.take_domain_assignments ADD CONSTRAINT take_domain_assignments_pkey PRIMARY KEY (take_id, domain);

ALTER TABLE public.take_grade_cache ADD CONSTRAINT take_grade_cache_pkey PRIMARY KEY (take_id, prompt_version, judge_model_id, evidence_signature);

ALTER TABLE public.take_grade_cache ADD CONSTRAINT take_grade_cache_verdict_check CHECK ((verdict = ANY (ARRAY['correct'::text, 'incorrect'::text, 'partial'::text, 'unresolvable'::text])));

ALTER TABLE public.take_horizons ADD CONSTRAINT take_horizons_basis_check CHECK ((basis = ANY (ARRAY['stated'::text, 'stated_relative'::text, 'owner'::text])));

ALTER TABLE public.take_horizons ADD CONSTRAINT take_horizons_pkey PRIMARY KEY (take_id);

ALTER TABLE public.take_nudge_log ADD CONSTRAINT take_nudge_log_pkey PRIMARY KEY (id);

ALTER TABLE public.take_nudge_log ADD CONSTRAINT take_nudge_log_target_xor CHECK (((take_id IS NOT NULL) <> (proposal_id IS NOT NULL)));

ALTER TABLE public.take_proposals ADD CONSTRAINT take_proposals_pkey PRIMARY KEY (id);

ALTER TABLE public.take_proposals ADD CONSTRAINT take_proposals_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'accepted'::text, 'rejected'::text, 'superseded'::text])));

ALTER TABLE public.take_purges ADD CONSTRAINT take_purges_pkey PRIMARY KEY (source_id, subject, claim_hash);

ALTER TABLE public.takes ADD CONSTRAINT takes_page_row_key UNIQUE (page_id, row_num);

ALTER TABLE public.takes ADD CONSTRAINT takes_pkey PRIMARY KEY (id);

ALTER TABLE public.takes ADD CONSTRAINT takes_resolution_consistency CHECK ((((resolved_quality IS NULL) AND (resolved_outcome IS NULL)) OR ((resolved_quality = 'correct'::text) AND (resolved_outcome = true)) OR ((resolved_quality = 'incorrect'::text) AND (resolved_outcome = false)) OR ((resolved_quality = 'partial'::text) AND (resolved_outcome IS NULL)) OR ((resolved_quality = 'unresolvable'::text) AND (resolved_outcome IS NULL))));

ALTER TABLE public.takes ADD CONSTRAINT takes_resolved_quality_values CHECK (((resolved_quality IS NULL) OR (resolved_quality = ANY (ARRAY['correct'::text, 'incorrect'::text, 'partial'::text, 'unresolvable'::text]))));

ALTER TABLE public.takes ADD CONSTRAINT takes_trust_tier_check CHECK ((trust_tier = ANY (ARRAY['user_confirmed'::text, 'operator_curated'::text, 'tool_observed'::text, 'agent_written'::text, 'unknown'::text, 'external_untrusted'::text])));

ALTER TABLE public.takes ADD CONSTRAINT takes_weight_check CHECK (((weight >= (0)::double precision) AND (weight <= (1)::double precision)));

ALTER TABLE public.task_corrections ADD CONSTRAINT task_corrections_pkey PRIMARY KEY (owner_id, task_id, correction_seq);

ALTER TABLE public.tasks ADD CONSTRAINT tasks_pkey PRIMARY KEY (owner_id, task_id);

ALTER TABLE public.tasks ADD CONSTRAINT tasks_status_check CHECK ((status = ANY (ARRAY['active'::text, 'completed'::text, 'cancelled'::text])));

ALTER TABLE public.think_ab_results ADD CONSTRAINT think_ab_results_pkey PRIMARY KEY (id);

ALTER TABLE public.think_ab_results ADD CONSTRAINT think_ab_results_preferred_check CHECK ((preferred = ANY (ARRAY['baseline'::text, 'with_calibration'::text, 'neither'::text, 'tie'::text])));

ALTER TABLE public.timeline_entries ADD CONSTRAINT timeline_entries_pkey PRIMARY KEY (id);

ALTER TABLE public.timeline_entries ADD CONSTRAINT timeline_entries_trust_tier_check CHECK ((trust_tier = ANY (ARRAY['user_confirmed'::text, 'operator_curated'::text, 'tool_observed'::text, 'agent_written'::text, 'unknown'::text, 'external_untrusted'::text])));

ALTER TABLE public.trust_allow_rules ADD CONSTRAINT trust_allow_rules_pkey PRIMARY KEY (id);

ALTER TABLE public.trust_allow_rules ADD CONSTRAINT trust_allow_rules_reason_check CHECK (((reason IS NULL) OR (length(reason) <= 500)));

ALTER TABLE public.trust_allow_rules ADD CONSTRAINT trust_allow_rules_reason_family_check CHECK (((reason_family IS NULL) OR (reason_family = ANY (ARRAY['override'::text, 'standing_instruction'::text, 'exfiltration'::text, 'credential'::text]))));

ALTER TABLE public.trust_allow_rules ADD CONSTRAINT trust_allow_rules_uri_prefix_check CHECK (((uri_prefix IS NULL) OR ((length(uri_prefix) >= 1) AND (length(uri_prefix) <= 2048))));

ALTER TABLE public.trust_policy_state ADD CONSTRAINT trust_policy_state_id_check CHECK ((id = 1));

ALTER TABLE public.trust_policy_state ADD CONSTRAINT trust_policy_state_pkey PRIMARY KEY (id);

ALTER TABLE public.trust_proposals ADD CONSTRAINT trust_proposals_action_check CHECK ((action = ANY (ARRAY['supersede_fact'::text, 'supersede_take'::text, 'forget'::text, 'lower_page'::text, 'confirm'::text])));

ALTER TABLE public.trust_proposals ADD CONSTRAINT trust_proposals_check CHECK (((related_table IS NULL) = (related_id IS NULL)));

ALTER TABLE public.trust_proposals ADD CONSTRAINT trust_proposals_pkey PRIMARY KEY (id);

ALTER TABLE public.trust_proposals ADD CONSTRAINT trust_proposals_related_table_check CHECK ((related_table = ANY (ARRAY['facts'::text, 'takes'::text, 'timeline_entries'::text, 'pages'::text])));

ALTER TABLE public.trust_proposals ADD CONSTRAINT trust_proposals_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'accepted'::text, 'rejected'::text, 'undone'::text, 'superseded'::text])));

ALTER TABLE public.trust_proposals ADD CONSTRAINT trust_proposals_target_table_check CHECK ((target_table = ANY (ARRAY['facts'::text, 'takes'::text, 'timeline_entries'::text, 'pages'::text])));

ALTER TABLE public.wake_cron_runs ADD CONSTRAINT wake_cron_runs_name_check CHECK ((name ~ '^[a-z0-9._-]{1,64}\$'::text));

ALTER TABLE public.wake_cron_runs ADD CONSTRAINT wake_cron_runs_pkey PRIMARY KEY (id);

ALTER TABLE public.wake_cron_runs ADD CONSTRAINT wake_cron_runs_status_check CHECK ((status = ANY (ARRAY['ok'::text, 'failed'::text])));

ALTER TABLE public.wake_crons ADD CONSTRAINT wake_crons_name_check CHECK ((name ~ '^[a-z0-9._-]{1,64}\$'::text));

ALTER TABLE public.wake_crons ADD CONSTRAINT wake_crons_pkey PRIMARY KEY (name);

ALTER TABLE public.wake_forgets ADD CONSTRAINT wake_forgets_pkey PRIMARY KEY (id);

ALTER TABLE public.wake_forgets ADD CONSTRAINT wake_forgets_state_check CHECK ((state = ANY (ARRAY['pending'::text, 'done'::text, 'dead'::text])));

ALTER TABLE public.wake_forgets ADD CONSTRAINT wake_forgets_wake_user_check CHECK ((wake_user ~ '^[0-9a-f]{32}\$'::text));

ALTER TABLE public.wake_subscriptions ADD CONSTRAINT wake_subscriptions_event_check CHECK ((event ~ '^gbrain\\.[a-z][a-z0-9._]{0,47}\$'::text));

ALTER TABLE public.wake_subscriptions ADD CONSTRAINT wake_subscriptions_pkey PRIMARY KEY (id);

ALTER TABLE public.wake_subscriptions ADD CONSTRAINT wake_subscriptions_principal_kind_check CHECK ((principal_kind = ANY (ARRAY['oauth_client'::text, 'legacy_token'::text, 'local_stdio'::text])));

ALTER TABLE public.wake_subscriptions ADD CONSTRAINT wake_subscriptions_state_check CHECK ((state = ANY (ARRAY['open'::text, 'delivered'::text, 'dead'::text, 'ended'::text])));

ALTER TABLE public.wake_subscriptions ADD CONSTRAINT wake_subscriptions_target_check CHECK (((length(target) >= 1) AND (length(target) <= 128)));

ALTER TABLE public.wake_subscriptions ADD CONSTRAINT wake_subscriptions_wake_user_check CHECK ((wake_user ~ '^[0-9a-f]{32}\$'::text));

ALTER TABLE public.wake_subscriptions ADD CONSTRAINT wake_subscriptions_ws_subscription_id_check CHECK (((length(ws_subscription_id) >= 1) AND (length(ws_subscription_id) <= 200)));

ALTER TABLE public.wake_terms_acceptances ADD CONSTRAINT wake_terms_acceptances_pkey PRIMARY KEY (principal_key, terms_version);

ALTER TABLE public.wake_terms_acceptances ADD CONSTRAINT wake_terms_acceptances_principal_key_check CHECK (((length(principal_key) >= 1) AND (length(principal_key) <= 300)));

ALTER TABLE public.wake_terms_acceptances ADD CONSTRAINT wake_terms_acceptances_terms_version_check CHECK ((terms_version ~ '^[0-9a-f]{16}\$'::text));

ALTER TABLE public.wanted_links ADD CONSTRAINT wanted_links_pkey PRIMARY KEY (id);

ALTER TABLE public.wanted_links ADD CONSTRAINT wanted_links_producer_check CHECK ((producer = ANY (ARRAY['body'::text, 'frontmatter'::text])));

ALTER TABLE public.wanted_links ADD CONSTRAINT wanted_links_ref_kind_check CHECK ((ref_kind = ANY (ARRAY['slug'::text, 'name'::text])));

ALTER TABLE public.wanted_links ADD CONSTRAINT wanted_links_reference_unique UNIQUE (origin_page_id, producer, ref_kind, target_source_id, target_ref);

ALTER TABLE public.write_gate_hold_rechecks ADD CONSTRAINT write_gate_hold_rechecks_pkey PRIMARY KEY (id);

ALTER TABLE public.write_gate_holds ADD CONSTRAINT write_gate_holds_kind_check CHECK ((kind = ANY (ARRAY['fact'::text, 'take'::text])));

ALTER TABLE public.write_gate_holds ADD CONSTRAINT write_gate_holds_pkey PRIMARY KEY (id);

ALTER TABLE public.write_gate_holds ADD CONSTRAINT write_gate_holds_status_check CHECK ((status = ANY (ARRAY['held'::text, 'released'::text, 'dropped'::text])));

ALTER TABLE public.write_gate_receipts ADD CONSTRAINT write_gate_receipts_pkey PRIMARY KEY (id);

ALTER TABLE public.write_gate_receipts ADD CONSTRAINT write_gate_receipts_target_table_check CHECK ((target_table = ANY (ARRAY['pages'::text, 'facts'::text, 'takes'::text, 'timeline_entries'::text, 'write_gate_holds'::text])));

ALTER TABLE public.write_gate_receipts ADD CONSTRAINT write_gate_receipts_verdict_check CHECK ((verdict = ANY (ARRAY['flag'::text, 'quarantine'::text])));

CREATE INDEX access_group_members_member_idx ON public.access_group_members USING btree (member_id);

CREATE INDEX access_handovers_member_idx ON public.access_handovers USING btree (member_id, created_at DESC);

CREATE UNIQUE INDEX access_handovers_plan_idx ON public.access_handovers USING btree (plan_hash);

CREATE INDEX access_member_links_member_idx ON public.access_member_links USING btree (member_id);

CREATE INDEX access_member_sources_source_idx ON public.access_member_sources USING btree (source_id);

CREATE UNIQUE INDEX access_members_email_key ON public.access_members USING btree (email);

CREATE UNIQUE INDEX access_policy_revisions_operation_idx ON public.access_policy_revisions USING btree (operation_id) WHERE (operation_id IS NOT NULL);

CREATE INDEX belief_events_claim_fp ON public.belief_events USING btree (source_id, claim_fp) WHERE (claim_fp IS NOT NULL);

CREATE INDEX belief_events_lifetime ON public.belief_events USING btree (page_lifetime, id) WHERE (page_lifetime IS NOT NULL);

CREATE INDEX belief_events_page ON public.belief_events USING btree (source_id, slug, id);

CREATE INDEX belief_events_publication ON public.belief_events USING btree (publication_id);

CREATE INDEX belief_events_recorded ON public.belief_events USING btree (recorded_at);

CREATE INDEX belief_events_subject ON public.belief_events USING btree (source_id, subject_kind, subject_key, id);

CREATE UNIQUE INDEX belief_page_lifetimes_open ON public.belief_page_lifetimes USING btree (source_incarnation, slug) WHERE (ended_at IS NULL);

CREATE INDEX belief_page_lifetimes_slug ON public.belief_page_lifetimes USING btree (source_id, slug);

CREATE INDEX belief_redactions_field_hash ON public.belief_redactions USING btree (source_id, field_hash);

CREATE INDEX belief_redactions_subject ON public.belief_redactions USING btree (source_id, subject_key, field);

CREATE INDEX calibration_profiles_bias_tags_gin ON public.calibration_profiles USING gin (active_bias_tags);

CREATE INDEX calibration_profiles_holder_recent_idx ON public.calibration_profiles USING btree (source_id, holder, generated_at DESC);

CREATE INDEX calibration_profiles_published_idx ON public.calibration_profiles USING btree (source_id, published, holder) WHERE (published = true);

CREATE INDEX chronicle_judge_reservations_at_idx ON public.chronicle_judge_reservations USING btree (reserved_at);

CREATE INDEX chronicle_page_state_page_idx ON public.chronicle_page_state USING btree (page_id);

CREATE INDEX chronicle_page_state_work_idx ON public.chronicle_page_state USING btree (source_id, state, next_attempt_at);

CREATE UNIQUE INDEX code_traversal_cache_key_idx ON public.code_traversal_cache USING btree (symbol_qualified, depth, source_id);

CREATE INDEX code_traversal_cache_source_idx ON public.code_traversal_cache USING btree (source_id);

CREATE INDEX content_chunks_generation_idx ON public.content_chunks USING btree (page_id, body_generation) WHERE (body_generation IS NOT NULL);

CREATE INDEX content_chunks_occurrence_generation_idx ON public.content_chunks USING btree (page_id, occurrence_id, body_generation);

CREATE INDEX content_chunks_occurrence_idx ON public.content_chunks USING btree (page_id, occurrence_id) WHERE (occurrence_id IS NOT NULL);

CREATE INDEX content_chunks_stale_idx ON public.content_chunks USING btree (page_id, chunk_index) WHERE (embedding IS NULL);

CREATE INDEX context_volunteer_events_src_slug_idx ON public.context_volunteer_events USING btree (source_id, slug);

CREATE INDEX context_volunteer_events_src_time_idx ON public.context_volunteer_events USING btree (source_id, volunteered_at DESC);

CREATE INDEX core_edit_notices_pending_idx ON public.core_edit_notices USING btree (source_id, slug, id) WHERE (acked_at IS NULL);

CREATE INDEX decide_calibrations_lookup_idx ON public.decide_calibrations USING btree (slot, provider, model_resolved, created_at DESC);

CREATE UNIQUE INDEX decide_proposals_claim_pair_uidx ON public.decide_proposals USING btree (source_id, LEAST(new_fact_id, old_fact_id), GREATEST(new_fact_id, old_fact_id)) WHERE (sweep_id ~~ 'claim_conflicts:%'::text);

CREATE INDEX decide_proposals_pending_new_idx ON public.decide_proposals USING btree (new_fact_id) WHERE (status = 'pending'::text);

CREATE INDEX decide_proposals_pending_old_idx ON public.decide_proposals USING btree (old_fact_id) WHERE (status = 'pending'::text);

CREATE INDEX decide_proposals_status_created_idx ON public.decide_proposals USING btree (status, created_at);

CREATE INDEX decide_review_proposals_status_idx ON public.decide_review_proposals USING btree (status, created_at);

CREATE INDEX decide_spend_created_idx ON public.decide_spend USING btree (created_at);

CREATE INDEX decision_receipts_decision_idx ON public.decision_receipts USING btree (decision_id);

CREATE INDEX decision_receipts_model_slot_idx ON public.decision_receipts USING btree (model_resolved, slot);

CREATE INDEX decision_receipts_slot_created_idx ON public.decision_receipts USING btree (slot, created_at);

CREATE INDEX derived_generation_activations_key ON public.derived_generation_activations USING btree (source_id, kind, owner_key, state);

CREATE INDEX derived_generation_attempts_key ON public.derived_generation_attempts USING btree (source_id, kind, owner_key);

CREATE INDEX derived_generation_items_key ON public.derived_generation_items USING btree (item_key);

CREATE INDEX derived_generation_items_pending ON public.derived_generation_items USING btree (generation_id) WHERE pending;

CREATE UNIQUE INDEX derived_generations_one_hold ON public.derived_generations USING btree (source_id, kind, owner_key) WHERE (state = 'held'::text);

CREATE UNIQUE INDEX derived_generations_one_live ON public.derived_generations USING btree (source_id, kind, owner_key) WHERE (state = 'live'::text);

CREATE INDEX derived_generations_operation ON public.derived_generations USING btree (operation_id);

CREATE INDEX derived_generations_state_created ON public.derived_generations USING btree (state, created_at);

CREATE INDEX dream_verdicts_expires_idx ON public.dream_verdicts USING btree (expires_at);

CREATE UNIQUE INDEX entity_identities_canonical_uniq ON public.entity_identities USING btree (entity_id) WHERE canonical;

CREATE INDEX entity_identities_entity_idx ON public.entity_identities USING btree (entity_id);

CREATE INDEX entity_identity_reviews_entity_idx ON public.entity_identity_reviews USING btree (entity_id) WHERE (entity_id IS NOT NULL);

CREATE INDEX episode_evidence_expiry ON public.episode_evidence USING btree (epoch, expires_at);

CREATE INDEX episode_evidence_parent ON public.episode_evidence USING btree (epoch, ((data ->> 'parent_run_id'::text)));

CREATE INDEX episode_evidence_run ON public.episode_evidence USING btree (epoch, ((data ->> 'run_id'::text)));

CREATE INDEX episode_evidence_skill ON public.episode_evidence USING btree (epoch, ((data ->> 'skill_id'::text)), ((data ->> 'revision'::text)));

CREATE INDEX episode_evidence_snapshot ON public.episode_evidence USING btree (epoch, revision);

CREATE INDEX episode_evidence_test ON public.episode_evidence USING btree (epoch, ((data ->> 'test_id'::text)), ((data ->> 'error_code'::text)));

CREATE INDEX episode_evidence_tool ON public.episode_evidence USING btree (epoch, ((data ->> 'tool'::text)), ((data ->> 'status'::text)));

CREATE INDEX episode_source_cleanup_claims_expires_idx ON public.episode_source_cleanup_claims USING btree (expires_at);

CREATE INDEX eval_contradictions_cache_expires_idx ON public.eval_contradictions_cache USING btree (expires_at);

CREATE INDEX eval_contradictions_runs_ran_at_idx ON public.eval_contradictions_runs USING btree (ran_at DESC);

CREATE INDEX eval_takes_quality_runs_trend_idx ON public.eval_takes_quality_runs USING btree (rubric_version, created_at DESC);

CREATE INDEX extract_atoms_page_state_page_idx ON public.extract_atoms_page_state USING btree (page_id);

CREATE INDEX extract_atoms_page_state_tombstoned_idx ON public.extract_atoms_page_state USING btree (source_incarnation, content_hash, page_id) WHERE tombstoned;

CREATE INDEX extract_atoms_transcript_state_tombstoned_idx ON public.extract_atoms_transcript_state USING btree (source_id, content_hash) WHERE tombstoned;

CREATE INDEX fact_purges_all_subjects_idx ON public.fact_purges USING btree (source_id, purged_at) WHERE (subject = '*'::text);

CREATE INDEX fact_purges_subject_idx ON public.fact_purges USING btree (source_id, subject, fact_hash) INCLUDE (visibility, purged_at);

CREATE INDEX fact_relink_attempts_outcome_idx ON public.fact_relink_attempts USING btree (source_id, outcome, attempted_at);

CREATE INDEX facts_typed_claim_idx ON public.facts USING btree (entity_slug, claim_metric, valid_from) WHERE (claim_metric IS NOT NULL);

CREATE INDEX guest_marks_audience_saved_idx ON public.guest_marks USING btree (audience_member, saved_at);

CREATE INDEX guest_promotions_guest_page_idx ON public.guest_promotions USING btree (guest_page_id);

CREATE UNIQUE INDEX guest_promotions_link_key ON public.guest_promotions USING btree (guest_page_id, target_source_id, target_slug);

CREATE INDEX idx_access_read_log_member_time ON public.access_read_log USING btree (member, created_at DESC);

CREATE INDEX idx_access_read_log_pages ON public.access_read_log USING gin (page_ids);

CREATE INDEX idx_access_read_log_time ON public.access_read_log USING btree (created_at);

CREATE INDEX idx_access_tokens_hash ON public.access_tokens USING btree (token_hash) WHERE (revoked_at IS NULL);

CREATE UNIQUE INDEX idx_action_intents_active_effect_slot ON public.action_intents USING btree (owner_id, task_id, effect_slot) WHERE (state = ANY (ARRAY['approved'::text, 'claiming'::text, 'confirmed'::text, 'uncertain_reconciling'::text]));

CREATE INDEX idx_action_intents_task_state ON public.action_intents USING btree (owner_id, task_id, state);

CREATE INDEX idx_budget_reservations_expires ON public.budget_reservations USING btree (expires_at) WHERE (status = 'held'::text);

CREATE INDEX idx_chat_usage_log_created ON public.chat_usage_log USING btree (created_at);

CREATE INDEX idx_chat_usage_log_model ON public.chat_usage_log USING btree (model, created_at);

CREATE INDEX idx_chunks_embedding ON public.content_chunks USING hnsw (embedding vector_cosine_ops);

CREATE INDEX idx_chunks_embedding_image ON public.content_chunks USING hnsw (embedding_image vector_cosine_ops) WHERE (embedding_image IS NOT NULL);

CREATE INDEX idx_chunks_language ON public.content_chunks USING btree (language) WHERE (language IS NOT NULL);

CREATE INDEX idx_chunks_page ON public.content_chunks USING btree (page_id);

CREATE UNIQUE INDEX idx_chunks_page_index ON public.content_chunks USING btree (page_id, chunk_index);

CREATE INDEX idx_chunks_search_vector ON public.content_chunks USING gin (search_vector);

CREATE INDEX idx_chunks_symbol_name ON public.content_chunks USING btree (symbol_name) WHERE (symbol_name IS NOT NULL);

CREATE INDEX idx_chunks_symbol_qualified ON public.content_chunks USING btree (symbol_name_qualified) WHERE (symbol_name_qualified IS NOT NULL);

CREATE INDEX idx_code_edges_chunk_from ON public.code_edges_chunk USING btree (from_chunk_id, edge_type);

CREATE INDEX idx_code_edges_chunk_from_symbol ON public.code_edges_chunk USING btree (from_symbol_qualified);

CREATE INDEX idx_code_edges_chunk_to ON public.code_edges_chunk USING btree (to_chunk_id, edge_type);

CREATE INDEX idx_code_edges_chunk_to_symbol ON public.code_edges_chunk USING btree (to_symbol_qualified, edge_type);

CREATE INDEX idx_code_edges_symbol_from ON public.code_edges_symbol USING btree (from_chunk_id, edge_type);

CREATE INDEX idx_code_edges_symbol_from_symbol ON public.code_edges_symbol USING btree (from_symbol_qualified);

CREATE INDEX idx_code_edges_symbol_resolver ON public.code_edges_symbol USING btree (source_id, to_symbol_qualified);

CREATE INDEX idx_code_edges_symbol_to ON public.code_edges_symbol USING btree (to_symbol_qualified, edge_type);

CREATE INDEX idx_content_chunks_edges_backfill ON public.content_chunks USING btree (edges_backfilled_at) WHERE (edges_backfilled_at IS NULL);

CREATE INDEX idx_content_chunks_symbol_lookup ON public.content_chunks USING btree (page_id, symbol_name_qualified) WHERE (symbol_name_qualified IS NOT NULL);

CREATE INDEX idx_conversation_parser_llm_cache_created ON public.conversation_parser_llm_cache USING btree (created_at);

CREATE INDEX idx_cycle_locks_ttl ON public.gbrain_cycle_locks USING btree (ttl_expires_at);

CREATE INDEX idx_derivation_inputs_input ON public.derivation_inputs USING btree (input_table, input_id);

CREATE INDEX idx_drift_decisions_decided_at ON public.drift_decisions USING btree (decided_at DESC);

CREATE INDEX idx_drift_decisions_take ON public.drift_decisions USING btree (take_id);

CREATE INDEX idx_engine_writer_coverage_gaps_time ON public.engine_writer_coverage_gaps USING btree (created_at);

CREATE INDEX idx_engine_writer_observations_last_seen ON public.engine_writer_observations USING btree (last_seen);

CREATE INDEX idx_engine_writer_sessions_key ON public.engine_writer_sessions USING btree (application_name, client_addr, backend_pid);

CREATE INDEX idx_engine_writer_sessions_last_seen ON public.engine_writer_sessions USING btree (last_seen);

CREATE INDEX idx_eval_candidates_created_at ON public.eval_candidates USING btree (created_at DESC);

CREATE INDEX idx_eval_capture_failures_ts ON public.eval_capture_failures USING btree (ts DESC);

CREATE INDEX idx_extract_rollup_7d_day ON public.extract_rollup_7d USING btree (day);

CREATE INDEX idx_facts_belief_stream ON public.facts USING btree (source_id, source_markdown_slug) WHERE (expired_at IS NULL);

CREATE INDEX idx_facts_context_head ON public.facts USING btree (source_id, md5(split_part(context, ' — '::text, 1))) WHERE (source_markdown_slug IS NULL);

CREATE INDEX idx_facts_dimension ON public.facts USING btree (source_id, entity_slug, dimension, valid_from DESC) WHERE ((expired_at IS NULL) AND (dimension IS NOT NULL));

CREATE INDEX idx_facts_embedding_hnsw ON public.facts USING hnsw (embedding halfvec_cosine_ops) WHERE ((embedding IS NOT NULL) AND (expired_at IS NULL));

CREATE INDEX idx_facts_embedding_model ON public.facts USING btree (source_id, embedding_model) WHERE (expired_at IS NULL);

CREATE INDEX idx_facts_entity_active ON public.facts USING btree (source_id, entity_slug, valid_from DESC) WHERE (expired_at IS NULL);

CREATE INDEX idx_facts_extract_conversation_session ON public.facts USING btree (source_id, source_session) WHERE (source ~~ 'cli:extract-conversation-facts%'::text);

CREATE UNIQUE INDEX idx_facts_fence_key ON public.facts USING btree (source_id, source_markdown_slug, row_num) WHERE (row_num IS NOT NULL);

CREATE INDEX idx_facts_fts ON public.facts USING gin (((to_tsvector('__FTS_LANGUAGE__'::regconfig, ((fact || ' '::text) || replace(COALESCE(entity_slug, ''::text), '-'::text, ' '::text))) ||
CASE
    WHEN (length(to_tsvector('__FTS_LANGUAGE__'::regconfig, "substring"(entity_slug, '/([^/-]+)(?:-[^/]*)?\$'::text))) = 1) THEN ts_delete(to_tsvector('__FTS_LANGUAGE__'::regconfig, "substring"(entity_slug, '/([^/-]+)(?:-[^/]*)?\$'::text)), tsvector_to_array(to_tsvector('__FTS_LANGUAGE__'::regconfig, ((fact || ' '::text) || replace(COALESCE(entity_slug, ''::text), '-'::text, ' '::text)))))
    ELSE ''::tsvector
END))) WHERE (expired_at IS NULL);

CREATE UNIQUE INDEX idx_facts_ontology_stint_dedup ON public.facts USING btree (source_id, entity_slug, dimension, value_hash, source_markdown_slug, valid_from) WHERE (dimension IS NOT NULL);

CREATE INDEX idx_facts_session ON public.facts USING btree (source_id, source_session, created_at DESC) WHERE (expired_at IS NULL);

CREATE INDEX idx_facts_since ON public.facts USING btree (source_id, created_at DESC) WHERE (expired_at IS NULL);

CREATE INDEX idx_facts_since_event_time ON public.facts USING btree (source_id, COALESCE(valid_from, created_at) DESC) WHERE (expired_at IS NULL);

CREATE INDEX idx_facts_superseded_by ON public.facts USING btree (superseded_by) WHERE (superseded_by IS NOT NULL);

CREATE INDEX idx_facts_unconsolidated ON public.facts USING btree (source_id, entity_slug) WHERE ((consolidated_at IS NULL) AND (expired_at IS NULL));

CREATE INDEX idx_facts_unembedded ON public.facts USING btree (source_id) WHERE ((expired_at IS NULL) AND ((embedding IS NULL) OR (embedded_text_hash IS DISTINCT FROM md5(fact))));

CREATE INDEX idx_facts_unlinked_active ON public.facts USING btree (source_id, id) WHERE ((entity_slug IS NULL) AND (expired_at IS NULL));

CREATE INDEX idx_facts_withdrawal_fingerprint ON public.facts USING btree (source_id, visibility, gbrain_fact_fingerprint(fact));

CREATE INDEX idx_files_hash ON public.files USING btree (content_hash);

CREATE INDEX idx_files_page ON public.files USING btree (page_slug);

CREATE INDEX idx_files_page_id ON public.files USING btree (page_id);

CREATE INDEX idx_files_source_id ON public.files USING btree (source_id);

CREATE INDEX idx_ingest_log_source_type_created ON public.ingest_log USING btree (source_id, source_type, created_at DESC);

CREATE INDEX idx_libraries_status ON public.libraries USING btree (status);

CREATE INDEX idx_library_grants_principal_active ON public.library_grants USING btree (principal, library_id) WHERE (revoked_at IS NULL);

CREATE INDEX idx_library_session_taint_slug ON public.library_session_taint USING btree (library_slug, tainted_from_ts);

CREATE INDEX idx_links_from ON public.links USING btree (from_page_id);

CREATE INDEX idx_links_origin ON public.links USING btree (origin_page_id);

CREATE INDEX idx_links_source ON public.links USING btree (link_source);

CREATE INDEX idx_links_supersedes_to ON public.links USING btree (to_page_id) WHERE (link_type = 'supersedes'::text);

CREATE INDEX idx_links_to ON public.links USING btree (to_page_id);

CREATE INDEX idx_mcp_log_agent_time ON public.mcp_request_log USING btree (agent_name, created_at DESC);

CREATE INDEX idx_mcp_log_time_agent ON public.mcp_request_log USING btree (created_at, token_name);

CREATE INDEX idx_mcp_spend_log_budget_key ON public.mcp_spend_log USING btree (budget_key) WHERE (budget_key IS NOT NULL);

CREATE INDEX idx_mcp_spend_log_client_time ON public.mcp_spend_log USING btree (client_id, created_at);

CREATE INDEX idx_mcp_spend_log_token_time ON public.mcp_spend_log USING btree (token_name, created_at);

CREATE INDEX idx_mcp_spend_reservations_budget_key ON public.mcp_spend_reservations USING btree (budget_key) WHERE (budget_key IS NOT NULL);

CREATE INDEX idx_mcp_spend_reservations_client_time ON public.mcp_spend_reservations USING btree (client_id, created_at);

CREATE INDEX idx_mcp_spend_reservations_pending_expires ON public.mcp_spend_reservations USING btree (status, expires_at) WHERE (status = 'pending'::text);

CREATE INDEX idx_minion_attachments_job ON public.minion_attachments USING btree (job_id);

CREATE INDEX idx_minion_inbox_child_done ON public.minion_inbox USING btree (job_id, sent_at) WHERE ((payload ->> 'type'::text) = 'child_done'::text);

CREATE INDEX idx_minion_inbox_unread ON public.minion_inbox USING btree (job_id) WHERE (read_at IS NULL);

CREATE INDEX idx_minion_jobs_claim ON public.minion_jobs USING btree (queue, priority, created_at) WHERE (status = 'waiting'::text);

CREATE INDEX idx_minion_jobs_dead_subagent_finished ON public.minion_jobs USING btree (finished_at) WHERE ((name = 'subagent'::text) AND (status = 'dead'::text));

CREATE INDEX idx_minion_jobs_delayed ON public.minion_jobs USING btree (delay_until) WHERE (status = 'delayed'::text);

CREATE INDEX idx_minion_jobs_parent ON public.minion_jobs USING btree (parent_job_id);

CREATE INDEX idx_minion_jobs_parent_status ON public.minion_jobs USING btree (parent_job_id, status) WHERE (parent_job_id IS NOT NULL);

CREATE INDEX idx_minion_jobs_private_queue_owner ON public.minion_jobs USING btree (private_queue_owner_job_id) WHERE (private_queue_owner_job_id IS NOT NULL);

CREATE INDEX idx_minion_jobs_private_queue_recovery ON public.minion_jobs USING btree (queue, private_queue_lease_until) WHERE ((queue ~~ 'dream-inline-%'::text) AND (status = ANY (ARRAY['waiting'::text, 'active'::text, 'delayed'::text, 'waiting-children'::text, 'paused'::text])));

CREATE INDEX idx_minion_jobs_queue_status_updated ON public.minion_jobs USING btree (queue, status, updated_at);

CREATE INDEX idx_minion_jobs_spend_group ON public.minion_jobs USING btree (((spend_authorization ->> 'group_id'::text))) WHERE (spend_authorization IS NOT NULL);

CREATE INDEX idx_minion_jobs_stagger_key ON public.minion_jobs USING btree (stagger_key) WHERE (stagger_key IS NOT NULL);

CREATE INDEX idx_minion_jobs_stalled ON public.minion_jobs USING btree (lock_until) WHERE (status = 'active'::text);

CREATE INDEX idx_minion_jobs_status ON public.minion_jobs USING btree (status);

CREATE INDEX idx_minion_jobs_timeout ON public.minion_jobs USING btree (timeout_at) WHERE ((status = 'active'::text) AND (timeout_at IS NOT NULL));

CREATE INDEX idx_oauth_clients_federated_read ON public.oauth_clients USING gin (federated_read);

CREATE INDEX idx_oauth_clients_source_id ON public.oauth_clients USING btree (source_id) WHERE (source_id IS NOT NULL);

CREATE INDEX idx_oauth_grant_audit_client ON public.oauth_grant_audit USING btree (client_id, created_at);

CREATE INDEX idx_oauth_refresh_rotations_client ON public.oauth_refresh_rotations USING btree (client_id);

CREATE INDEX idx_oauth_refresh_rotations_expiry ON public.oauth_refresh_rotations USING btree (expires_at);

CREATE INDEX idx_oauth_refresh_rotations_family ON public.oauth_refresh_rotations USING btree (family_id);

CREATE INDEX idx_oauth_tokens_client ON public.oauth_tokens USING btree (client_id);

CREATE INDEX idx_oauth_tokens_expiry ON public.oauth_tokens USING btree (expires_at);

CREATE INDEX idx_oauth_tokens_family ON public.oauth_tokens USING btree (family_id) WHERE (family_id IS NOT NULL);

CREATE INDEX idx_pages_frontmatter ON public.pages USING gin (frontmatter);

CREATE INDEX idx_pages_projection_pending ON public.pages USING btree (source_id, page_kind, slug) WHERE ((deleted_at IS NULL) AND (text_projection_revision IS DISTINCT FROM knowledge_revision));

CREATE INDEX idx_pages_projection_waiting ON public.pages USING btree (source_id, page_kind, slug) WHERE ((deleted_at IS NULL) AND (text_projection_revision IS DISTINCT FROM knowledge_revision) AND (text_projection_revision IS DISTINCT FROM '__ACTIVATION_SERVED_REVISION__'::uuid));

CREATE INDEX idx_pages_search ON public.pages USING gin (search_vector);

CREATE INDEX idx_pages_slug_basename ON public.pages USING btree (source_id, regexp_replace(slug, '^.*/'::text, ''::text));

CREATE INDEX idx_pages_slug_trgm ON public.pages USING gin (slug gin_trgm_ops);

CREATE INDEX idx_pages_source_id ON public.pages USING btree (source_id);

CREATE INDEX idx_pages_source_type ON public.pages USING btree (source_id, type) WHERE (deleted_at IS NULL);

CREATE INDEX idx_pages_spelling_key ON public.pages USING btree (NORMALIZE(translate(replace(replace(slug, chr(304), ('i'::text || chr(775))), chr(8490), 'k'::text), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'::text, 'abcdefghijklmnopqrstuvwxyz'::text), NFC), source_id);

CREATE INDEX idx_pages_title_lower_hash ON public.pages USING hash (lower(title));

CREATE INDEX idx_pages_title_search ON public.pages USING gin (ts_filter(search_vector, '{a}'::"char"[]));

CREATE INDEX idx_pages_trgm ON public.pages USING gin (title gin_trgm_ops);

CREATE INDEX idx_pages_type ON public.pages USING btree (type);

CREATE INDEX idx_pages_updated_at_desc ON public.pages USING btree (updated_at DESC);

CREATE INDEX idx_query_cache_embedding_hnsw ON public.query_cache USING hnsw (embedding halfvec_cosine_ops) WHERE (embedding IS NOT NULL);

CREATE INDEX idx_query_cache_source_created ON public.query_cache USING btree (source_id, created_at DESC);

CREATE INDEX idx_query_cache_source_knobs_created ON public.query_cache USING btree (source_id, knobs_hash, created_at DESC);

CREATE INDEX idx_rate_leases_key_expires ON public.subagent_rate_leases USING btree (key, expires_at);

CREATE INDEX idx_raw_data_page ON public.raw_data USING btree (page_id);

CREATE INDEX idx_search_telemetry_date ON public.search_telemetry USING btree (date DESC);

CREATE INDEX idx_subagent_messages_job ON public.subagent_messages USING btree (job_id, message_idx);

CREATE INDEX idx_subagent_messages_provider ON public.subagent_messages USING btree (job_id, provider_id);

CREATE INDEX idx_subagent_tools_job ON public.subagent_tool_executions USING btree (job_id, status);

CREATE INDEX idx_synthesis_evidence_take ON public.synthesis_evidence USING btree (take_page_id, take_row_num);

CREATE INDEX idx_tags_page_id ON public.tags USING btree (page_id);

CREATE INDEX idx_tags_tag ON public.tags USING btree (tag);

CREATE INDEX idx_take_domain_assignments_domain ON public.take_domain_assignments USING btree (domain, take_id);

CREATE INDEX idx_takes_embedding_hnsw ON public.takes USING hnsw (embedding vector_cosine_ops) WHERE (active AND (embedding IS NOT NULL));

CREATE INDEX idx_takes_holder_active ON public.takes USING btree (holder) WHERE active;

CREATE INDEX idx_takes_kind_active ON public.takes USING btree (kind) WHERE active;

CREATE INDEX idx_takes_page ON public.takes USING btree (page_id);

CREATE INDEX idx_takes_resolved_at ON public.takes USING btree (resolved_at) WHERE (resolved_at IS NOT NULL);

CREATE INDEX idx_takes_scorecard ON public.takes USING btree (holder, kind, resolved_quality) WHERE (resolved_quality IS NOT NULL);

CREATE INDEX idx_takes_weight_active ON public.takes USING btree (weight DESC) WHERE active;

CREATE INDEX idx_tasks_owner_status_updated ON public.tasks USING btree (owner_id, status, updated_at DESC);

CREATE INDEX idx_timeline_date ON public.timeline_entries USING btree (date);

CREATE UNIQUE INDEX idx_timeline_dedup ON public.timeline_entries USING btree (page_id, date, md5(summary), source);

CREATE UNIQUE INDEX idx_timeline_event_dedup ON public.timeline_entries USING btree (event_page_id, date) WHERE (event_page_id IS NOT NULL);

CREATE INDEX idx_timeline_event_page ON public.timeline_entries USING btree (event_page_id) WHERE (event_page_id IS NOT NULL);

CREATE INDEX idx_timeline_page ON public.timeline_entries USING btree (page_id);

CREATE INDEX idx_versions_page ON public.page_versions USING btree (page_id);

CREATE INDEX ingest_applied_captures_applied_at_idx ON public.ingest_applied_captures USING btree (applied_at);

CREATE INDEX ingest_log_marked_idx ON public.ingest_log USING btree (created_at) WHERE (writer_segment_reader IS TRUE);

CREATE INDEX ingest_log_unmarked_idx ON public.ingest_log USING btree (created_at) WHERE (writer_segment_reader IS NOT TRUE);

CREATE INDEX learning_items_source_state_created_idx ON public.learning_items USING btree (source_id, state, created_at);

CREATE INDEX link_edge_proposals_status_idx ON public.link_edge_proposals USING btree (source_id, status, created_at);

CREATE INDEX link_relationships_source_idx ON public.link_relationships USING btree (source_id, status_now);

CREATE INDEX link_relationships_to_idx ON public.link_relationships USING btree (to_page_id, link_type, scope);

CREATE UNIQUE INDEX link_transitions_identity_idx ON public.link_transitions USING btree (origin_page_id, from_page_id, to_page_id, link_type, link_source, kind, occurred_on, producer) NULLS NOT DISTINCT;

CREATE INDEX link_transitions_origin_idx ON public.link_transitions USING btree (origin_page_id);

CREATE INDEX link_transitions_relationship_idx ON public.link_transitions USING btree (from_page_id, to_page_id, link_type);

CREATE INDEX memory_proposals_closed_idx ON public.memory_proposals USING btree (decided_at) WHERE (state <> 'awaiting_owner'::text);

CREATE INDEX memory_proposals_pending_actor_idx ON public.memory_proposals USING btree (principal_kind, principal_id, member_id, expires_at) WHERE (state = 'awaiting_owner'::text);

CREATE INDEX memory_proposals_pending_source_idx ON public.memory_proposals USING btree (source_id, created_at) WHERE (state = 'awaiting_owner'::text);

CREATE INDEX memory_proposals_request_idx ON public.memory_proposals USING btree (request_id);

CREATE INDEX migration_impact_log_attribution_idx ON public.migration_impact_log USING btree (job_id, source_id) WHERE (job_id IS NOT NULL);

CREATE INDEX migration_impact_log_remediation_idx ON public.migration_impact_log USING btree (remediation_id, applied_at DESC);

CREATE INDEX minion_budget_log_owner_idx ON public.minion_budget_log USING btree (owner_id);

CREATE INDEX minion_budget_log_recent_idx ON public.minion_budget_log USING btree (occurred_at DESC);

CREATE INDEX minion_jobs_budget_owner_idx ON public.minion_jobs USING btree (budget_owner_job_id) WHERE (budget_owner_job_id IS NOT NULL);

CREATE INDEX minion_jobs_budget_root_owner_idx ON public.minion_jobs USING btree (budget_root_owner_id) WHERE (budget_root_owner_id IS NOT NULL);

CREATE INDEX minion_lease_pressure_log_job_idx ON public.minion_lease_pressure_log USING btree (job_id);

CREATE INDEX minion_lease_pressure_log_recent_idx ON public.minion_lease_pressure_log USING btree (bounced_at DESC);

CREATE INDEX minion_self_fix_log_parent_idx ON public.minion_self_fix_log USING btree (parent_id);

CREATE INDEX minion_self_fix_log_recent_idx ON public.minion_self_fix_log USING btree (occurred_at DESC);

CREATE INDEX model_batch_attempts_item_idx ON public.model_batch_attempts USING btree (item_id);

CREATE INDEX model_batch_items_state_idx ON public.model_batch_items USING btree (phase, source_id, state);

CREATE INDEX model_batches_open_idx ON public.model_batches USING btree (phase, source_id, state);

CREATE INDEX op_checkpoints_managed_atoms_page ON public.op_checkpoints USING btree ((((completed_keys -> 0) ->> 'pageId'::text))) WHERE (op = 'managed-atoms'::text);

CREATE INDEX op_checkpoints_sync_hold_page_idx ON public.op_checkpoints USING btree ((((completed_keys -> 0) ->> 'page_id'::text))) WHERE (op = 'sync-hold'::text);

CREATE INDEX op_checkpoints_updated_at_idx ON public.op_checkpoints USING btree (updated_at);

CREATE INDEX open_loops_counterparty_idx ON public.open_loops USING btree (source_id, counterparty_slug) WHERE (status = 'open'::text);

CREATE INDEX open_loops_counterparty_source_idx ON public.open_loops USING btree (counterparty_source_id, counterparty_slug) WHERE ((status = 'open'::text) AND (counterparty_source_id IS NOT NULL));

CREATE INDEX open_loops_status_idx ON public.open_loops USING btree (source_id, status, last_activity_at DESC);

CREATE INDEX open_loops_thread_idx ON public.open_loops USING btree (source_id, thread_id) WHERE (status = 'open'::text);

CREATE INDEX page_aliases_lookup_idx ON public.page_aliases USING btree (source_id, alias_norm);

CREATE INDEX page_aliases_slug_idx ON public.page_aliases USING btree (source_id, slug);

CREATE INDEX page_body_manifest_live_bytes ON public.page_body_manifest USING btree (page_id, byte_start) WHERE (gen_to IS NULL);

CREATE UNIQUE INDEX page_body_manifest_live_seq ON public.page_body_manifest USING btree (page_id, seq) WHERE ((gen_to IS NULL) AND (staging_id IS NULL));

CREATE INDEX page_body_manifest_staging ON public.page_body_manifest USING btree (staging_id) WHERE (staging_id IS NOT NULL);

CREATE INDEX page_body_manifest_text ON public.page_body_manifest USING btree (source_id, sha256);

CREATE INDEX page_body_staging_texts_text ON public.page_body_staging_texts USING btree (source_id, sha256);

CREATE INDEX page_body_stagings_expiry ON public.page_body_stagings USING btree (hard_expires_at) WHERE (state = ANY (ARRAY['open'::text, 'sealed'::text, 'prepared'::text]));

CREATE INDEX page_embedding_budget_state_idx ON public.page_embedding_budget USING btree (state) WHERE (state <> 'open'::text);

CREATE INDEX page_extraction_state_authority_req_idx ON public.page_extraction_state USING btree (authority_request_id) WHERE (authority_request_id IS NOT NULL);

CREATE INDEX page_extraction_state_due_idx ON public.page_extraction_state USING btree (pipeline, first_pending_at, last_attempted_at) WHERE (outcome = ANY (ARRAY['pending'::text, 'deferred'::text, 'failed'::text, 'uncertain_reconciling'::text]));

CREATE INDEX page_extraction_state_truncated_idx ON public.page_extraction_state USING btree (pipeline, page_id) WHERE (input_truncated IS NOT NULL);

CREATE INDEX page_mention_state_source_idx ON public.page_mention_state USING btree (source_id, mention_version);

CREATE INDEX page_segment_derivation_purges_source ON public.page_segment_derivation_purges USING btree (source_id, created_at);

CREATE INDEX page_segment_derivations_unsettled ON public.page_segment_derivations USING btree (pipeline, page_id) WHERE (state = ANY (ARRAY['partial'::text, 'failed'::text]));

CREATE INDEX pages_atom_source_hash_idx ON public.pages USING btree (((frontmatter ->> 'source_hash'::text))) WHERE ((type = 'atom'::text) AND (deleted_at IS NULL));

CREATE INDEX pages_chunker_version_idx ON public.pages USING btree (chunker_version) WHERE (page_kind = 'markdown'::text);

CREATE INDEX pages_coalesce_date_idx ON public.pages USING btree (COALESCE(effective_date, updated_at));

CREATE INDEX pages_dedup_idx ON public.pages USING btree (source_id, content_hash) WHERE (deleted_at IS NULL);

CREATE INDEX pages_deleted_at_purge_idx ON public.pages USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);

CREATE INDEX pages_file_uri_name_idx ON public.pages USING btree (source_id, regexp_replace(source_uri, '^.*/'::text, ''::text)) WHERE (source_uri ~~ 'file:%'::text);

CREATE INDEX pages_folder_rule_ids_gin ON public.pages USING gin (folder_rule_ids) WHERE (folder_rule_ids IS NOT NULL);

CREATE INDEX pages_generation_idx ON public.pages USING btree (generation);

CREATE INDEX pages_links_extracted_at_idx ON public.pages USING btree (source_id, links_extracted_at);

CREATE UNIQUE INDEX pages_live_origin_key ON public.pages USING btree (source_id, source_path) WHERE ((deleted_at IS NULL) AND (source_path IS NOT NULL));

CREATE INDEX pages_page_readers_gin ON public.pages USING gin (page_readers) WHERE (page_readers IS NOT NULL);

CREATE INDEX pages_safe_chunk_pending_idx ON public.pages USING btree (source_id) WHERE (chunker_version < 4);

CREATE INDEX pages_segmented_body_bytes_idx ON public.pages USING btree (body_bytes) WHERE (body_storage = 'segmented'::text);

CREATE INDEX pages_source_created_idx ON public.pages USING btree (source_id, created_at) WHERE (deleted_at IS NULL);

CREATE INDEX pages_source_lower_path_idx ON public.pages USING btree (source_id, lower(replace(source_path, chr(92), '/'::text))) WHERE (source_path IS NOT NULL);

CREATE INDEX pages_source_path_idx ON public.pages USING btree (source_path) WHERE (source_path IS NOT NULL);

CREATE INDEX pages_source_path_name_idx ON public.pages USING btree (source_id, regexp_replace(replace(btrim(source_path), chr(92), '/'::text), '^.*/'::text, ''::text)) WHERE (source_path IS NOT NULL);

CREATE UNIQUE INDEX people_promotion_receipts_claim ON public.people_promotion_receipts USING btree (source_id, candidate_id) WHERE (state = 'pending'::text);

CREATE INDEX people_promotion_receipts_target ON public.people_promotion_receipts USING btree (source_id, target_slug);

CREATE INDEX persistence_effects_parked ON public.persistence_effects USING btree (id) WHERE (data ? 'parked'::text);

CREATE INDEX persistence_effects_pending ON public.persistence_effects USING btree (next_attempt_at, id) WHERE (state = ANY (ARRAY['queued'::text, 'running'::text]));

CREATE INDEX persistence_effects_recovery ON public.persistence_effects USING btree (worktree_id) WHERE (recovery IS NOT NULL);

CREATE INDEX persistence_effects_unfinished ON public.persistence_effects USING btree (request_id) WHERE (state <> 'committed'::text);

CREATE INDEX persistence_requests_atom_run ON public.persistence_requests USING btree (source_id, ((intent ->> 'runKey'::text))) WHERE ((intent ->> 'kind'::text) ~~ 'managed_atom_%'::text);

CREATE INDEX persistence_requests_committed_seen ON public.persistence_requests USING btree (COALESCE(published_at, completed_at)) WHERE (state = 'committed'::text);

CREATE INDEX persistence_requests_compactable ON public.persistence_requests USING btree (completed_at) WHERE ((recovery IS NULL) AND (NOT compacted) AND (state = ANY (ARRAY['committed'::text, 'conflict'::text, 'failed'::text, 'cancelled'::text])));

CREATE INDEX persistence_requests_created ON public.persistence_requests USING btree (created_at);

CREATE INDEX persistence_requests_database_pending ON public.persistence_requests USING btree (source_incarnation, sequence) WHERE ((worktree_id IS NULL) AND (state = ANY (ARRAY['queued'::text, 'running'::text, 'recovering'::text])));

CREATE INDEX persistence_requests_foreground_committed ON public.persistence_requests USING btree (worktree_id, sequence) WHERE ((state = 'committed'::text) AND (NOT (COALESCE((intent ->> 'kind'::text), ''::text) ~~ 'managed_sync_%'::text)));

CREATE INDEX persistence_requests_open ON public.persistence_requests USING btree (worktree_id, sequence) WHERE (state = ANY (ARRAY['queued'::text, 'deferred'::text, 'running'::text, 'recovering'::text]));

CREATE INDEX persistence_requests_pass ON public.persistence_requests USING btree (source_id, ((intent ->> 'passId'::text))) WHERE (intent ? 'passId'::text);

CREATE INDEX persistence_requests_pending ON public.persistence_requests USING btree (worktree_id, sequence) WHERE (state = ANY (ARRAY['queued'::text, 'running'::text, 'recovering'::text]));

CREATE INDEX persistence_requests_principal ON public.persistence_requests USING btree (principal_kind, principal_id, sequence DESC);

CREATE INDEX persistence_requests_recovery ON public.persistence_requests USING btree (worktree_id, sequence) WHERE (recovery IS NOT NULL);

CREATE INDEX persistence_requests_replay_id ON public.persistence_requests USING btree (request_id);

CREATE INDEX persistence_requests_request_id ON public.persistence_requests USING btree (source_id, request_id);

CREATE INDEX persistence_requests_slug_intent ON public.persistence_requests USING btree (source_id, slug, sequence) WHERE ((intent IS NOT NULL) AND (NOT compacted));

CREATE INDEX persistence_requests_slug_sequence ON public.persistence_requests USING btree (source_id, slug, sequence);

CREATE INDEX persistence_requests_sync_run_committed ON public.persistence_requests USING btree (source_id, ((intent ->> 'runId'::text)), ((intent ->> 'index'::text))) WHERE ((state = 'committed'::text) AND (intent ? 'runId'::text));

CREATE INDEX persistence_requests_sync_run_open ON public.persistence_requests USING btree (worktree_id, ((intent ->> 'runId'::text))) WHERE ((state <> 'committed'::text) AND ((intent ->> 'kind'::text) = ANY (ARRAY['managed_sync_import'::text, 'managed_sync_delete'::text])));

CREATE INDEX persistence_requests_sync_watermark ON public.persistence_requests USING btree (worktree_id, source_incarnation, completed_at DESC) WHERE ((state = 'committed'::text) AND (COALESCE((intent ->> 'kind'::text), ''::text) ~~ 'managed_sync_%'::text));

CREATE INDEX persistence_topology_recovering ON public.persistence_topology_changes USING btree (created_at) WHERE (state = 'recovering'::text);

CREATE UNIQUE INDEX persistence_worktree_refreshes_active ON public.persistence_worktree_refreshes USING btree (worktree_id) WHERE (state = ANY (ARRAY['draining'::text, 'fenced'::text, 'merged'::text, 'syncing'::text, 'recovery_required'::text]));

CREATE INDEX persistence_worktree_refreshes_completed ON public.persistence_worktree_refreshes USING btree (worktree_id, completed_at DESC) WHERE (state = 'completed'::text);

CREATE INDEX pinned_questions_state_idx ON public.pinned_questions USING btree (state, source_id);

CREATE INDEX question_evidence_question_idx ON public.question_evidence USING btree (question_id, answer_revision);

CREATE INDEX retrieval_events_time_idx ON public.retrieval_events USING btree (created_at);

CREATE INDEX retrieval_feedback_client_time_idx ON public.retrieval_feedback USING btree (client_id, applied_at DESC);

CREATE INDEX secret_store_occurrence_entry_idx ON public.secret_store_occurrence USING btree (entry_id);

CREATE INDEX secret_store_occurrence_page_idx ON public.secret_store_occurrence USING btree (source_id, slug);

CREATE INDEX session_context_state_updated_idx ON public.session_context_state USING btree (updated_at);

CREATE INDEX shared_skill_delivery_member_idx ON public.shared_skill_delivery_batches USING btree (installation_id, epoch, issued_at);

CREATE INDEX shared_skill_heads_active_idx ON public.shared_skill_heads USING btree (source_id, source_incarnation, pack_id, name) WHERE (NOT deleted);

CREATE INDEX shared_skill_policy_audit_source_idx ON public.shared_skill_policy_audit USING btree (source_id, source_incarnation, created_at);

CREATE INDEX shared_skill_revision_lease_expiry_idx ON public.shared_skill_revision_leases USING btree (source_id, source_incarnation, expires_at);

CREATE INDEX shared_skill_revision_lease_target_idx ON public.shared_skill_revision_leases USING btree (source_id, source_incarnation, pack_id, name, revision, expires_at);

CREATE INDEX shared_skill_revision_request_idx ON public.shared_skill_revisions USING btree (request_id);

CREATE INDEX shared_skill_revision_retention_idx ON public.shared_skill_revisions USING btree (source_id, source_incarnation, name, created_at DESC);

CREATE INDEX shared_skill_revision_uuid_idx ON public.shared_skill_revisions USING btree (revision);

CREATE INDEX slug_aliases_canonical_idx ON public.slug_aliases USING btree (source_id, canonical_slug);

CREATE INDEX slug_rename_history_new_idx ON public.slug_rename_history USING btree (source_id, new_slug);

CREATE INDEX source_ingestion_receipts_active ON public.source_ingestion_receipts USING btree (id) WHERE (outcome = 'incomplete'::text);

CREATE INDEX source_ingestion_receipts_retention ON public.source_ingestion_receipts USING btree (source_id, source_incarnation, completed_at DESC, id DESC) WHERE (outcome = 'complete'::text);

CREATE INDEX source_ingestion_receipts_source ON public.source_ingestion_receipts USING btree (source_id, source_incarnation, created_at DESC);

CREATE INDEX sources_github_repo_idx ON public.sources USING btree (((config ->> 'github_repo'::text))) WHERE (config ? 'github_repo'::text);

CREATE UNIQUE INDEX sources_incarnation_key ON public.sources USING btree (incarnation);

CREATE INDEX take_grade_cache_applied_idx ON public.take_grade_cache USING btree (take_id, applied);

CREATE INDEX take_grade_cache_wave_idx ON public.take_grade_cache USING btree (wave_version, graded_at DESC);

CREATE INDEX take_horizons_date_idx ON public.take_horizons USING btree (horizon_date);

CREATE INDEX take_nudge_log_proposal_cooldown_idx ON public.take_nudge_log USING btree (proposal_id, nudge_pattern, fired_at DESC) WHERE (proposal_id IS NOT NULL);

CREATE INDEX take_nudge_log_take_cooldown_idx ON public.take_nudge_log USING btree (take_id, nudge_pattern, fired_at DESC) WHERE (take_id IS NOT NULL);

CREATE INDEX take_nudge_log_wave_idx ON public.take_nudge_log USING btree (wave_version, fired_at DESC);

CREATE UNIQUE INDEX take_proposals_idempotency_idx ON public.take_proposals USING btree (source_id, page_slug, content_hash, prompt_version, md5(claim_text));

CREATE INDEX take_proposals_pending_idx ON public.take_proposals USING btree (source_id, status, proposed_at DESC) WHERE (status = 'pending'::text);

CREATE INDEX take_proposals_run_id_idx ON public.take_proposals USING btree (proposal_run_id);

CREATE INDEX takes_resolved_at_idx ON public.takes USING btree (resolved_at DESC) WHERE (resolved_at IS NOT NULL);

CREATE INDEX think_ab_results_recent_idx ON public.think_ab_results USING btree (source_id, ran_at DESC);

CREATE INDEX trust_allow_rules_active_idx ON public.trust_allow_rules USING btree (source_id) WHERE (removed_at IS NULL);

CREATE UNIQUE INDEX trust_allow_rules_active_unique ON public.trust_allow_rules USING btree (source_id, COALESCE(uri_prefix, ''::text), COALESCE(reason_family, ''::text)) WHERE (removed_at IS NULL);

CREATE INDEX trust_proposals_pending_idx ON public.trust_proposals USING btree (source_id, created_at) WHERE (status = 'pending'::text);

CREATE UNIQUE INDEX trust_proposals_pending_unique ON public.trust_proposals USING btree (action, target_table, target_id, COALESCE(related_table, ''::text), COALESCE(related_id, (0)::bigint)) WHERE (status = 'pending'::text);

CREATE INDEX trust_proposals_target_idx ON public.trust_proposals USING btree (target_table, target_id);

CREATE UNIQUE INDEX uniq_minion_jobs_idempotency ON public.minion_jobs USING btree (idempotency_key) WHERE (idempotency_key IS NOT NULL);

CREATE INDEX wake_cron_runs_name_idx ON public.wake_cron_runs USING btree (name, finished_at);

CREATE INDEX wake_forgets_due_idx ON public.wake_forgets USING btree (next_attempt_at) WHERE (state = 'pending'::text);

CREATE UNIQUE INDEX wake_forgets_pending_unique ON public.wake_forgets USING btree (wake_user) WHERE (state = 'pending'::text);

CREATE INDEX wake_subscriptions_open_idx ON public.wake_subscriptions USING btree (next_attempt_at) WHERE (state = 'open'::text);

CREATE UNIQUE INDEX wake_subscriptions_open_unique ON public.wake_subscriptions USING btree (wake_user, ws_subscription_id) WHERE (state = 'open'::text);

CREATE INDEX wake_subscriptions_principal_idx ON public.wake_subscriptions USING btree (principal_kind, principal_id, created_at DESC);

CREATE INDEX wanted_links_source_idx ON public.wanted_links USING btree (source_id);

CREATE INDEX wanted_links_target_idx ON public.wanted_links USING btree (target_source_id, target_ref);

CREATE INDEX write_gate_hold_rechecks_hold_idx ON public.write_gate_hold_rechecks USING btree (hold_id);

CREATE INDEX write_gate_hold_rechecks_queue_idx ON public.write_gate_hold_rechecks USING btree (queued_at, id);

CREATE UNIQUE INDEX write_gate_holds_bound_dedupe_idx ON public.write_gate_holds USING btree (source_id, page_id, fingerprint, detector_version) WHERE (page_id IS NOT NULL);

CREATE INDEX write_gate_holds_page_idx ON public.write_gate_holds USING btree (source_id, page_id) WHERE ((status = 'held'::text) AND (page_id IS NOT NULL));

CREATE INDEX write_gate_holds_status_idx ON public.write_gate_holds USING btree (status, source_id, id);

CREATE UNIQUE INDEX write_gate_holds_unbound_dedupe_idx ON public.write_gate_holds USING btree (source_id, slug, fingerprint, detector_version) WHERE ((page_id IS NULL) AND (page_candidates IS NULL));

CREATE INDEX write_gate_receipts_seen_idx ON public.write_gate_receipts USING btree (last_seen_at);

CREATE UNIQUE INDEX write_gate_receipts_target_idx ON public.write_gate_receipts USING btree (target_table, target_id, content_hash, detector_version);

ALTER TABLE public.access_group_members ADD CONSTRAINT access_group_members_group_id_fkey FOREIGN KEY (group_id) REFERENCES access_groups(id) ON DELETE CASCADE;

ALTER TABLE public.access_group_members ADD CONSTRAINT access_group_members_member_id_fkey FOREIGN KEY (member_id) REFERENCES access_members(id) ON DELETE CASCADE;

ALTER TABLE public.access_member_links ADD CONSTRAINT access_member_links_member_id_fkey FOREIGN KEY (member_id) REFERENCES access_members(id) ON DELETE CASCADE;

ALTER TABLE public.access_member_sources ADD CONSTRAINT access_member_sources_member_id_fkey FOREIGN KEY (member_id) REFERENCES access_members(id) ON DELETE CASCADE;

ALTER TABLE public.access_pending_coverage ADD CONSTRAINT access_pending_coverage_source_id_fkey FOREIGN KEY (source_id) REFERENCES access_policy_state(source_id) ON DELETE CASCADE;

ALTER TABLE public.access_policy_migrations ADD CONSTRAINT access_policy_migrations_source_id_fkey FOREIGN KEY (source_id) REFERENCES access_policy_state(source_id) ON DELETE CASCADE;

ALTER TABLE public.access_policy_revisions ADD CONSTRAINT access_policy_revisions_source_id_fkey FOREIGN KEY (source_id) REFERENCES access_policy_state(source_id) ON DELETE CASCADE;

ALTER TABLE public.access_policy_state ADD CONSTRAINT access_policy_state_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.access_rules ADD CONSTRAINT access_rules_source_id_fkey FOREIGN KEY (source_id) REFERENCES access_policy_state(source_id) ON DELETE CASCADE;

ALTER TABLE public.action_intents ADD CONSTRAINT action_intents_owner_id_task_id_fkey FOREIGN KEY (owner_id, task_id) REFERENCES tasks(owner_id, task_id) ON DELETE CASCADE;

ALTER TABLE public.calibration_profiles ADD CONSTRAINT calibration_profiles_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.chronicle_page_state ADD CONSTRAINT chronicle_page_state_page_id_fkey FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.chronicle_page_state ADD CONSTRAINT chronicle_page_state_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.code_edges_chunk ADD CONSTRAINT code_edges_chunk_from_chunk_id_fkey FOREIGN KEY (from_chunk_id) REFERENCES content_chunks(id) ON DELETE CASCADE;

ALTER TABLE public.code_edges_chunk ADD CONSTRAINT code_edges_chunk_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.code_edges_chunk ADD CONSTRAINT code_edges_chunk_to_chunk_id_fkey FOREIGN KEY (to_chunk_id) REFERENCES content_chunks(id) ON DELETE CASCADE;

ALTER TABLE public.code_edges_symbol ADD CONSTRAINT code_edges_symbol_from_chunk_id_fkey FOREIGN KEY (from_chunk_id) REFERENCES content_chunks(id) ON DELETE CASCADE;

ALTER TABLE public.code_edges_symbol ADD CONSTRAINT code_edges_symbol_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.content_chunks ADD CONSTRAINT content_chunks_page_id_fkey FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.conversation_publication_clock ADD CONSTRAINT conversation_publication_clock_page_id_fkey FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.derivation_inputs ADD CONSTRAINT derivation_inputs_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.derived_generation_activations ADD CONSTRAINT derived_generation_activations_generation_id_fkey FOREIGN KEY (generation_id) REFERENCES derived_generations(id) ON DELETE SET NULL;

ALTER TABLE public.derived_generation_activations ADD CONSTRAINT derived_generation_activations_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.derived_generation_attempts ADD CONSTRAINT derived_generation_attempts_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.derived_generation_items ADD CONSTRAINT derived_generation_items_generation_id_fkey FOREIGN KEY (generation_id) REFERENCES derived_generations(id) ON DELETE CASCADE;

ALTER TABLE public.derived_generation_valve ADD CONSTRAINT derived_generation_valve_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.derived_generations ADD CONSTRAINT derived_generations_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.drift_decisions ADD CONSTRAINT drift_decisions_take_id_fkey FOREIGN KEY (take_id) REFERENCES takes(id) ON DELETE CASCADE;

ALTER TABLE public.entity_identities ADD CONSTRAINT entity_identities_page_id_fkey FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.episode_enrollments ADD CONSTRAINT episode_enrollments_source_incarnation_fkey FOREIGN KEY (source_incarnation) REFERENCES sources(incarnation) ON DELETE RESTRICT;

ALTER TABLE public.episode_evidence ADD CONSTRAINT episode_evidence_epoch_fkey FOREIGN KEY (epoch) REFERENCES episode_enrollments(epoch) ON DELETE CASCADE;

ALTER TABLE public.episode_replay_seals ADD CONSTRAINT episode_replay_seals_epoch_fkey FOREIGN KEY (epoch) REFERENCES episode_enrollments(epoch) ON DELETE CASCADE;

ALTER TABLE public.episode_source_cleanup_claims ADD CONSTRAINT episode_source_cleanup_claims_source_incarnation_fkey FOREIGN KEY (source_incarnation) REFERENCES sources(incarnation) ON DELETE CASCADE;

ALTER TABLE public.extract_atoms_page_state ADD CONSTRAINT extract_atoms_page_state_page_id_fkey FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.extract_atoms_page_state ADD CONSTRAINT extract_atoms_page_state_source_incarnation_fkey FOREIGN KEY (source_incarnation) REFERENCES sources(incarnation) ON DELETE CASCADE;

ALTER TABLE public.fact_purges ADD CONSTRAINT fact_purges_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.fact_withdrawals ADD CONSTRAINT fact_withdrawals_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.facts ADD CONSTRAINT facts_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.facts ADD CONSTRAINT facts_superseded_by_fkey FOREIGN KEY (superseded_by) REFERENCES facts(id) ON DELETE SET NULL;

ALTER TABLE public.files ADD CONSTRAINT files_page_id_fkey FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE SET NULL;

ALTER TABLE public.files ADD CONSTRAINT files_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.guest_marks ADD CONSTRAINT guest_marks_page_id_fkey FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.guest_promotions ADD CONSTRAINT guest_promotions_guest_page_id_fkey FOREIGN KEY (guest_page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.guest_sources ADD CONSTRAINT guest_sources_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.learning_items ADD CONSTRAINT learning_items_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.library_grants ADD CONSTRAINT library_grants_library_id_fkey FOREIGN KEY (library_id) REFERENCES libraries(library_id) ON DELETE CASCADE;

ALTER TABLE public.link_edge_proposals ADD CONSTRAINT link_edge_proposals_a_to_page_id_fkey FOREIGN KEY (a_to_page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.link_edge_proposals ADD CONSTRAINT link_edge_proposals_b_to_page_id_fkey FOREIGN KEY (b_to_page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.link_edge_proposals ADD CONSTRAINT link_edge_proposals_ending_to_page_id_fkey FOREIGN KEY (ending_to_page_id) REFERENCES pages(id) ON DELETE SET NULL;

ALTER TABLE public.link_edge_proposals ADD CONSTRAINT link_edge_proposals_from_page_id_fkey FOREIGN KEY (from_page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.link_relationships ADD CONSTRAINT link_relationships_from_page_id_fkey FOREIGN KEY (from_page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.link_relationships ADD CONSTRAINT link_relationships_to_page_id_fkey FOREIGN KEY (to_page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.link_transitions ADD CONSTRAINT link_transitions_from_page_id_fkey FOREIGN KEY (from_page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.link_transitions ADD CONSTRAINT link_transitions_origin_page_id_fkey FOREIGN KEY (origin_page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.link_transitions ADD CONSTRAINT link_transitions_to_page_id_fkey FOREIGN KEY (to_page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.links ADD CONSTRAINT links_from_page_id_fkey FOREIGN KEY (from_page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.links ADD CONSTRAINT links_origin_page_id_fkey FOREIGN KEY (origin_page_id) REFERENCES pages(id) ON DELETE SET NULL;

ALTER TABLE public.links ADD CONSTRAINT links_to_page_id_fkey FOREIGN KEY (to_page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.loop_suppressions ADD CONSTRAINT loop_suppressions_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.mcp_spend_reservations ADD CONSTRAINT mcp_spend_reservations_job_id_fkey FOREIGN KEY (job_id) REFERENCES minion_jobs(id) ON DELETE SET NULL;

ALTER TABLE public.memory_proposals ADD CONSTRAINT memory_proposals_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.mention_gazetteer_entries ADD CONSTRAINT mention_gazetteer_entries_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.mention_index_status ADD CONSTRAINT mention_index_status_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.migration_impact_log ADD CONSTRAINT migration_impact_log_job_id_fkey FOREIGN KEY (job_id) REFERENCES minion_jobs(id) ON DELETE SET NULL;

ALTER TABLE public.minion_attachments ADD CONSTRAINT minion_attachments_job_id_fkey FOREIGN KEY (job_id) REFERENCES minion_jobs(id) ON DELETE CASCADE;

ALTER TABLE public.minion_budget_log ADD CONSTRAINT minion_budget_log_job_id_fkey FOREIGN KEY (job_id) REFERENCES minion_jobs(id) ON DELETE SET NULL;

ALTER TABLE public.minion_inbox ADD CONSTRAINT minion_inbox_job_id_fkey FOREIGN KEY (job_id) REFERENCES minion_jobs(id) ON DELETE CASCADE;

ALTER TABLE public.minion_jobs ADD CONSTRAINT minion_jobs_budget_owner_job_id_fkey FOREIGN KEY (budget_owner_job_id) REFERENCES minion_jobs(id) ON DELETE SET NULL;

ALTER TABLE public.minion_jobs ADD CONSTRAINT minion_jobs_parent_job_id_fkey FOREIGN KEY (parent_job_id) REFERENCES minion_jobs(id) ON DELETE SET NULL;

ALTER TABLE public.minion_jobs ADD CONSTRAINT minion_jobs_private_queue_owner_job_id_fkey FOREIGN KEY (private_queue_owner_job_id) REFERENCES minion_jobs(id) ON DELETE SET NULL;

ALTER TABLE public.minion_lease_pressure_log ADD CONSTRAINT minion_lease_pressure_log_job_id_fkey FOREIGN KEY (job_id) REFERENCES minion_jobs(id) ON DELETE SET NULL;

ALTER TABLE public.minion_self_fix_log ADD CONSTRAINT minion_self_fix_log_child_id_fkey FOREIGN KEY (child_id) REFERENCES minion_jobs(id) ON DELETE SET NULL;

ALTER TABLE public.minion_self_fix_log ADD CONSTRAINT minion_self_fix_log_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES minion_jobs(id) ON DELETE SET NULL;

ALTER TABLE public.model_batch_attempts ADD CONSTRAINT model_batch_attempts_batch_id_fkey FOREIGN KEY (batch_id) REFERENCES model_batches(id) ON DELETE CASCADE;

ALTER TABLE public.model_batch_attempts ADD CONSTRAINT model_batch_attempts_item_id_fkey FOREIGN KEY (item_id) REFERENCES model_batch_items(id) ON DELETE SET NULL;

ALTER TABLE public.model_batch_items ADD CONSTRAINT model_batch_items_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.model_batch_source_grants ADD CONSTRAINT model_batch_source_grants_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.needs_rederive ADD CONSTRAINT needs_rederive_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.oauth_clients ADD CONSTRAINT oauth_clients_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE RESTRICT;

ALTER TABLE public.oauth_codes ADD CONSTRAINT oauth_codes_client_id_fkey FOREIGN KEY (client_id) REFERENCES oauth_clients(client_id) ON DELETE CASCADE;

ALTER TABLE public.oauth_refresh_rotations ADD CONSTRAINT oauth_refresh_rotations_client_id_fkey FOREIGN KEY (client_id) REFERENCES oauth_clients(client_id) ON DELETE CASCADE;

ALTER TABLE public.oauth_tokens ADD CONSTRAINT oauth_tokens_client_id_fkey FOREIGN KEY (client_id) REFERENCES oauth_clients(client_id) ON DELETE CASCADE;

ALTER TABLE public.op_checkpoint_paths ADD CONSTRAINT op_checkpoint_paths_parent_fk FOREIGN KEY (op, fingerprint) REFERENCES op_checkpoints(op, fingerprint) ON DELETE CASCADE;

ALTER TABLE public.open_loops ADD CONSTRAINT open_loops_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.page_aliases ADD CONSTRAINT page_aliases_source_fk FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.page_body_manifest ADD CONSTRAINT page_body_manifest_page_id_fkey FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.page_body_manifest ADD CONSTRAINT page_body_manifest_source_id_sha256_fkey FOREIGN KEY (source_id, sha256) REFERENCES page_segment_texts(source_id, sha256);

ALTER TABLE public.page_body_staging_parts ADD CONSTRAINT page_body_staging_parts_staging_id_fkey FOREIGN KEY (staging_id) REFERENCES page_body_stagings(id) ON DELETE CASCADE;

ALTER TABLE public.page_body_staging_texts ADD CONSTRAINT page_body_staging_texts_staging_id_fkey FOREIGN KEY (staging_id) REFERENCES page_body_stagings(id) ON DELETE CASCADE;

ALTER TABLE public.page_body_stagings ADD CONSTRAINT page_body_stagings_page_id_fkey FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.page_body_stagings ADD CONSTRAINT page_body_stagings_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.page_derivation_spend ADD CONSTRAINT page_derivation_spend_page_id_fkey FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.page_embedding_budget ADD CONSTRAINT page_embedding_budget_page_id_fkey FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.page_extraction_state ADD CONSTRAINT page_extraction_state_page_id_fkey FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.page_facts_reconcile ADD CONSTRAINT page_facts_reconcile_page_id_fkey FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.page_label_guards ADD CONSTRAINT page_label_guards_page_id_fkey FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.page_mention_state ADD CONSTRAINT page_mention_state_page_id_fkey FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.page_mention_state ADD CONSTRAINT page_mention_state_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.page_projection_jobs ADD CONSTRAINT page_projection_jobs_source_incarnation_fkey FOREIGN KEY (source_incarnation) REFERENCES sources(incarnation) ON DELETE CASCADE;

ALTER TABLE public.page_purges ADD CONSTRAINT page_purges_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.page_segment_derivation_purges ADD CONSTRAINT page_segment_derivation_purges_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.page_segment_derivations ADD CONSTRAINT page_segment_derivations_page_id_fkey FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.page_segment_texts ADD CONSTRAINT page_segment_texts_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.page_versions ADD CONSTRAINT page_versions_page_id_fkey FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.page_view_digests ADD CONSTRAINT page_view_digests_page_id_fkey FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.page_write_guards ADD CONSTRAINT page_write_guards_source_incarnation_fkey FOREIGN KEY (source_incarnation) REFERENCES sources(incarnation) ON DELETE CASCADE;

ALTER TABLE public.pages ADD CONSTRAINT pages_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.people_candidate_labels ADD CONSTRAINT people_candidate_labels_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.people_promotion_receipts ADD CONSTRAINT people_promotion_receipts_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.persistence_effects ADD CONSTRAINT persistence_effects_request_id_fkey FOREIGN KEY (request_id) REFERENCES persistence_requests(id);

ALTER TABLE public.persistence_effects ADD CONSTRAINT persistence_effects_worktree_id_fkey FOREIGN KEY (worktree_id) REFERENCES persistence_worktrees(id);

ALTER TABLE public.persistence_host_bindings ADD CONSTRAINT persistence_host_bindings_worktree_id_fkey FOREIGN KEY (worktree_id) REFERENCES persistence_worktrees(id);

ALTER TABLE public.persistence_requests ADD CONSTRAINT persistence_requests_deferred_refresh_id_fkey FOREIGN KEY (deferred_refresh_id) REFERENCES persistence_worktree_refreshes(id);

ALTER TABLE public.persistence_requests ADD CONSTRAINT persistence_requests_worktree_id_fkey FOREIGN KEY (worktree_id) REFERENCES persistence_worktrees(id);

ALTER TABLE public.persistence_source_bindings ADD CONSTRAINT persistence_source_bindings_worktree_id_fkey FOREIGN KEY (worktree_id) REFERENCES persistence_worktrees(id);

ALTER TABLE public.persistence_worktree_refreshes ADD CONSTRAINT persistence_worktree_refreshes_worktree_id_fkey FOREIGN KEY (worktree_id) REFERENCES persistence_worktrees(id);

ALTER TABLE public.persistence_writer_protocols ADD CONSTRAINT persistence_writer_protocols_worktree_id_fkey FOREIGN KEY (worktree_id) REFERENCES persistence_worktrees(id);

ALTER TABLE public.raw_data ADD CONSTRAINT raw_data_page_id_fkey FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.reason_purge_tombstones ADD CONSTRAINT reason_purge_tombstones_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.retrieval_event_links ADD CONSTRAINT retrieval_event_links_event_id_fkey FOREIGN KEY (event_id) REFERENCES retrieval_events(id) ON DELETE CASCADE;

ALTER TABLE public.retrieval_event_pages ADD CONSTRAINT retrieval_event_pages_event_id_fkey FOREIGN KEY (event_id) REFERENCES retrieval_events(id) ON DELETE CASCADE;

ALTER TABLE public.retrieval_feedback ADD CONSTRAINT retrieval_feedback_event_id_fkey FOREIGN KEY (event_id) REFERENCES retrieval_events(id) ON DELETE CASCADE;

ALTER TABLE public.retrieval_weights ADD CONSTRAINT retrieval_weights_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.secret_store ADD CONSTRAINT secret_store_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.secret_store_occurrence ADD CONSTRAINT secret_store_occurrence_entry_id_fkey FOREIGN KEY (entry_id) REFERENCES secret_store(id) ON DELETE CASCADE;

ALTER TABLE public.secret_store_occurrence ADD CONSTRAINT secret_store_occurrence_page_id_fkey FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE SET NULL;

ALTER TABLE public.shared_skill_delivery_batches ADD CONSTRAINT shared_skill_delivery_batches_installation_id_fkey FOREIGN KEY (installation_id) REFERENCES shared_skill_members(installation_id) ON DELETE CASCADE;

ALTER TABLE public.shared_skill_revision_leases ADD CONSTRAINT shared_skill_revision_leases_source_id_source_incarnation__fkey FOREIGN KEY (source_id, source_incarnation, pack_id, name, revision) REFERENCES shared_skill_revisions(source_id, source_incarnation, pack_id, name, revision) ON DELETE RESTRICT;

ALTER TABLE public.slug_aliases ADD CONSTRAINT slug_aliases_source_fk FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.slug_rename_history ADD CONSTRAINT slug_rename_history_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.source_ingestion_receipts ADD CONSTRAINT source_ingestion_receipts_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.source_ingestion_receipts ADD CONSTRAINT source_ingestion_receipts_source_incarnation_fkey FOREIGN KEY (source_incarnation) REFERENCES sources(incarnation) ON DELETE CASCADE;

ALTER TABLE public.subagent_messages ADD CONSTRAINT subagent_messages_job_id_fkey FOREIGN KEY (job_id) REFERENCES minion_jobs(id) ON DELETE CASCADE;

ALTER TABLE public.subagent_rate_leases ADD CONSTRAINT subagent_rate_leases_owner_job_id_fkey FOREIGN KEY (owner_job_id) REFERENCES minion_jobs(id) ON DELETE CASCADE;

ALTER TABLE public.subagent_tool_executions ADD CONSTRAINT subagent_tool_executions_job_id_fkey FOREIGN KEY (job_id) REFERENCES minion_jobs(id) ON DELETE CASCADE;

ALTER TABLE public.sync_notifier_sources ADD CONSTRAINT sync_notifier_sources_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.sync_wanted_markers ADD CONSTRAINT sync_wanted_markers_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.synthesis_evidence ADD CONSTRAINT synthesis_evidence_synthesis_page_id_fkey FOREIGN KEY (synthesis_page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.synthesis_evidence ADD CONSTRAINT synthesis_evidence_take_page_id_take_row_num_fkey FOREIGN KEY (take_page_id, take_row_num) REFERENCES takes(page_id, row_num) ON DELETE CASCADE;

ALTER TABLE public.tags ADD CONSTRAINT tags_page_id_fkey FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.take_domain_assignments ADD CONSTRAINT take_domain_assignments_take_id_fkey FOREIGN KEY (take_id) REFERENCES takes(id) ON DELETE CASCADE;

ALTER TABLE public.take_horizons ADD CONSTRAINT take_horizons_take_id_fkey FOREIGN KEY (take_id) REFERENCES takes(id) ON DELETE CASCADE;

ALTER TABLE public.take_nudge_log ADD CONSTRAINT take_nudge_log_proposal_id_fkey FOREIGN KEY (proposal_id) REFERENCES take_proposals(id) ON DELETE CASCADE;

ALTER TABLE public.take_nudge_log ADD CONSTRAINT take_nudge_log_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.take_proposals ADD CONSTRAINT take_proposals_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.take_purges ADD CONSTRAINT take_purges_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.takes ADD CONSTRAINT takes_page_id_fkey FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.task_corrections ADD CONSTRAINT task_corrections_owner_id_task_id_fkey FOREIGN KEY (owner_id, task_id) REFERENCES tasks(owner_id, task_id) ON DELETE CASCADE;

ALTER TABLE public.think_ab_results ADD CONSTRAINT think_ab_results_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.timeline_entries ADD CONSTRAINT timeline_entries_event_page_id_fkey FOREIGN KEY (event_page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.timeline_entries ADD CONSTRAINT timeline_entries_page_id_fkey FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.trust_allow_rules ADD CONSTRAINT trust_allow_rules_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.trust_proposals ADD CONSTRAINT trust_proposals_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.wanted_links ADD CONSTRAINT wanted_links_origin_page_id_fkey FOREIGN KEY (origin_page_id) REFERENCES pages(id) ON DELETE CASCADE;

ALTER TABLE public.wanted_links ADD CONSTRAINT wanted_links_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

ALTER TABLE public.write_gate_hold_rechecks ADD CONSTRAINT write_gate_hold_rechecks_source_id_fkey FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE;

CREATE VIEW public.page_links AS  SELECT id,
    from_page_id,
    to_page_id
   FROM links;

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.access_group_members FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.access_groups FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.access_handovers FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.access_member_links FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.access_member_sources FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER access_members_mark_restricted AFTER INSERT ON public.access_members FOR EACH ROW EXECUTE FUNCTION gbrain_access_mark_restricted();

CREATE TRIGGER access_members_refresh_serves AFTER INSERT OR DELETE OR UPDATE OF disabled_at, tombstoned_at ON public.access_members FOR EACH STATEMENT EXECUTE FUNCTION gbrain_access_refresh_serves_trigger();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.access_members FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER access_pending_coverage_mark_restricted AFTER INSERT ON public.access_pending_coverage FOR EACH ROW EXECUTE FUNCTION gbrain_access_mark_restricted();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.access_pending_coverage FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.access_policy_migrations FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.access_policy_revisions FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.access_policy_state FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER access_rules_mark_restricted AFTER INSERT ON public.access_rules FOR EACH ROW EXECUTE FUNCTION gbrain_access_mark_restricted();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.access_rules FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.access_tokens FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE CONSTRAINT TRIGGER trust_generation_update AFTER UPDATE ON access_tokens DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW WHEN (OLD.min_trust IS DISTINCT FROM NEW.min_trust) EXECUTE FUNCTION gbrain_bump_trust_generation();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.action_intents FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.belief_commit_marks FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.belief_events FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.belief_page_lifetimes FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.belief_redactions FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.belief_retier_manifest FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.calibration_profiles FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.chronicle_judge_reservations FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.chronicle_page_state FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.code_edges_chunk FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.code_edges_symbol FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER config_serves_refresh AFTER INSERT OR UPDATE ON public.config FOR EACH ROW WHEN ((new.key = ANY (ARRAY['access.serves'::text, 'access.serves_derived'::text]))) EXECUTE FUNCTION gbrain_access_refresh_serves_trigger();

CREATE TRIGGER config_serves_refresh_delete AFTER DELETE ON public.config FOR EACH ROW WHEN ((old.key = ANY (ARRAY['access.serves'::text, 'access.serves_derived'::text]))) EXECUTE FUNCTION gbrain_access_refresh_serves_trigger();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.config FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE CONSTRAINT TRIGGER trust_generation_delete AFTER DELETE ON public.config DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN ((old.key ~~ 'trust.%'::text)) EXECUTE FUNCTION gbrain_bump_trust_generation();

CREATE CONSTRAINT TRIGGER trust_generation_insert AFTER INSERT ON public.config DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN ((new.key ~~ 'trust.%'::text)) EXECUTE FUNCTION gbrain_bump_trust_generation();

CREATE CONSTRAINT TRIGGER trust_generation_update AFTER UPDATE ON config DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW WHEN ((OLD.key LIKE 'trust.%' OR NEW.key LIKE 'trust.%') AND (OLD.key, OLD.value) IS DISTINCT FROM (NEW.key, NEW.value)) EXECUTE FUNCTION gbrain_bump_trust_generation();

CREATE TRIGGER chunk_search_vector_trigger BEFORE INSERT OR UPDATE OF chunk_text, doc_comment, symbol_name_qualified ON public.content_chunks FOR EACH ROW EXECUTE FUNCTION update_chunk_search_vector();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.content_chunks FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER planner_stats_del AFTER DELETE ON public.content_chunks REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION gbrain_count_modifications();

CREATE TRIGGER planner_stats_ins AFTER INSERT ON public.content_chunks REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION gbrain_count_modifications();

CREATE TRIGGER planner_stats_upd AFTER UPDATE ON public.content_chunks REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION gbrain_count_modifications();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.conversation_parser_llm_cache FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.conversation_publication_clock FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.core_edit_notices FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.decide_calibrations FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.decide_proposals FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.decide_review_proposals FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.decide_review_queue FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.decide_spend FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.decide_state FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.decide_sweep_deferred FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.decision_receipts FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.derivation_inputs FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.derived_generation_activations FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.derived_generation_attempts FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.derived_generation_items FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.derived_generation_valve FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.derived_generations FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.dream_synthesis_completions FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.dream_verdicts FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.drift_decisions FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.engine_writer_coverage_gaps FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.engine_writer_observations FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.engine_writer_sessions FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.entity_identities FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.entity_identity_reviews FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.episode_enrollments FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.episode_evidence FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.episode_replay_seals FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.episode_source_cleanup_claims FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.eval_contradictions_cache FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.eval_contradictions_runs FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.eval_takes_quality_runs FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.extract_atoms_page_state FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.extract_atoms_transcript_state FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.extract_rollup_7d FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.fact_purges FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE CONSTRAINT TRIGGER trust_generation_insert AFTER INSERT ON public.fact_purges DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (true) EXECUTE FUNCTION gbrain_bump_trust_generation();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.fact_relink_attempts FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.fact_withdrawals FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER facts_guard_inserted AFTER INSERT ON public.facts REFERENCING NEW TABLE AS inserted_facts FOR EACH STATEMENT EXECUTE FUNCTION gbrain_guard_inserted_facts();

CREATE TRIGGER facts_preserve_withdrawal BEFORE UPDATE OF fact, source_id, visibility, entity_slug, expired_at ON public.facts FOR EACH ROW EXECUTE FUNCTION gbrain_preserve_fact_withdrawal();

CREATE TRIGGER facts_preserve_withdrawal_insert BEFORE INSERT ON public.facts FOR EACH ROW WHEN (((new.expired_at IS NULL) AND (COALESCE(current_setting('gbrain.fact_withdrawal_stamp_deferred'::text, true), ''::text) <> 'on'::text))) EXECUTE FUNCTION gbrain_preserve_fact_withdrawal();

CREATE TRIGGER facts_refuse_purged BEFORE UPDATE OF fact, source_id, visibility, entity_slug ON public.facts FOR EACH ROW EXECUTE FUNCTION gbrain_refuse_purged_fact();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.facts FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_owner_only_row_deleted_trg BEFORE DELETE ON public.facts FOR EACH ROW EXECUTE FUNCTION gbrain_owner_only_row_deleted();

CREATE TRIGGER gbrain_write_attribution BEFORE INSERT OR UPDATE ON public.facts FOR EACH ROW EXECUTE FUNCTION gbrain_stamp_write_attribution();

CREATE TRIGGER managed_writer_guard BEFORE INSERT OR DELETE OR UPDATE ON public.facts FOR EACH ROW EXECUTE FUNCTION gbrain_require_managed_writer();

CREATE TRIGGER planner_stats_del AFTER DELETE ON public.facts REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION gbrain_count_modifications();

CREATE TRIGGER planner_stats_ins AFTER INSERT ON public.facts REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION gbrain_count_modifications();

CREATE TRIGGER planner_stats_upd AFTER UPDATE ON public.facts REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION gbrain_count_modifications();

CREATE CONSTRAINT TRIGGER trust_generation_update AFTER UPDATE ON facts DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW WHEN (OLD.trust_tier IS DISTINCT FROM NEW.trust_tier) EXECUTE FUNCTION gbrain_bump_trust_generation();

CREATE TRIGGER trust_tier_stamp BEFORE INSERT OR UPDATE ON public.facts FOR EACH ROW EXECUTE FUNCTION gbrain_stamp_trust_tier();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.files FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.gbrain_cycle_locks FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.git_canonical_brain FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.guest_marks FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER guest_marks_immutable BEFORE UPDATE ON public.guest_marks FOR EACH ROW EXECUTE FUNCTION gbrain_guard_guest_records();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.guest_promotions FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.guest_sources FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER guest_source_database_only BEFORE INSERT OR UPDATE OF source_id ON public.guest_sources FOR EACH ROW EXECUTE FUNCTION gbrain_guard_guest_records();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.ingest_applied_captures FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.ingest_log FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.learning_items FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.libraries FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.library_grants FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.library_session_taint FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.link_edge_proposals FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.link_relationships FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.link_transitions FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.links FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER planner_stats_del AFTER DELETE ON public.links REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION gbrain_count_modifications();

CREATE TRIGGER planner_stats_ins AFTER INSERT ON public.links REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION gbrain_count_modifications();

CREATE TRIGGER planner_stats_upd AFTER UPDATE ON public.links REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION gbrain_count_modifications();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.loop_suppressions FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.memory_proposals FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.mention_gazetteer_entries FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.mention_index_status FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.migration_impact_log FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.minion_attachments FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.minion_budget_log FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.minion_inbox FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.minion_jobs FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER minion_queue_protocol BEFORE INSERT OR UPDATE ON public.minion_jobs FOR EACH ROW EXECUTE FUNCTION enforce_minion_queue_protocol();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.minion_lease_pressure_log FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.minion_self_fix_log FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.model_batch_attempts FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.model_batch_items FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.model_batch_source_grants FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.model_batches FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.needs_rederive FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE CONSTRAINT TRIGGER trust_generation_insert AFTER INSERT ON public.needs_rederive DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (true) EXECUTE FUNCTION gbrain_bump_trust_generation();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.oauth_clients FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE CONSTRAINT TRIGGER trust_generation_update AFTER UPDATE ON oauth_clients DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW WHEN (OLD.min_trust IS DISTINCT FROM NEW.min_trust) EXECUTE FUNCTION gbrain_bump_trust_generation();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.oauth_codes FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.oauth_grant_audit FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.oauth_refresh_rotations FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.oauth_tokens FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.op_checkpoint_paths FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.op_checkpoints FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.open_loops FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.owner_only_marks FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.page_aliases FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER managed_writer_guard BEFORE INSERT OR DELETE OR UPDATE ON public.page_aliases FOR EACH ROW EXECUTE FUNCTION gbrain_require_managed_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.page_body_manifest FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER managed_writer_guard BEFORE INSERT OR DELETE OR UPDATE ON public.page_body_manifest FOR EACH ROW EXECUTE FUNCTION gbrain_require_managed_writer();

CREATE TRIGGER page_body_manifest_derivation_scope_delete AFTER DELETE ON public.page_body_manifest FOR EACH ROW WHEN (((old.gen_to IS NULL) AND (old.staging_id IS NULL))) EXECUTE FUNCTION gbrain_mark_derivation_scope_entry();

CREATE TRIGGER page_body_manifest_derivation_scope_retire AFTER UPDATE OF gen_to ON public.page_body_manifest FOR EACH ROW WHEN (((old.gen_to IS NULL) AND (new.gen_to IS NOT NULL) AND (old.staging_id IS NULL))) EXECUTE FUNCTION gbrain_mark_derivation_scope_entry();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.page_body_staging_parts FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.page_body_staging_texts FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.page_body_stagings FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.page_derivation_spend FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.page_embedding_budget FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.page_extraction_state FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.page_facts_reconcile FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.page_generation_clock FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.page_label_guards FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.page_mention_state FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.page_projection_jobs FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.page_purges FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE CONSTRAINT TRIGGER trust_generation_insert AFTER INSERT ON public.page_purges DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (true) EXECUTE FUNCTION gbrain_bump_trust_generation();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.page_segment_derivation_purge_pages FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.page_segment_derivation_purges FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.page_segment_derivations FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER page_segment_derivations_refuse_purging BEFORE INSERT OR UPDATE OF output, receipt ON public.page_segment_derivations FOR EACH ROW EXECUTE FUNCTION gbrain_refuse_purging_derivation();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.page_segment_texts FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER managed_writer_guard BEFORE INSERT OR DELETE OR UPDATE ON public.page_segment_texts FOR EACH ROW EXECUTE FUNCTION gbrain_require_managed_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.page_versions FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER page_versions_trust_snapshot BEFORE INSERT ON public.page_versions FOR EACH ROW EXECUTE FUNCTION gbrain_snapshot_version_trust();

CREATE TRIGGER page_versions_write_attribution BEFORE INSERT ON public.page_versions FOR EACH ROW EXECUTE FUNCTION gbrain_stamp_version_attribution();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.page_view_digests FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.page_write_guards FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER bump_page_generation_clock_trg AFTER INSERT OR DELETE OR UPDATE ON public.pages FOR EACH STATEMENT EXECUTE FUNCTION bump_page_generation_clock_fn();

CREATE TRIGGER bump_page_generation_trg BEFORE INSERT OR UPDATE ON public.pages FOR EACH ROW EXECUTE FUNCTION bump_page_generation_fn();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.pages FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_owner_only_row_deleted_trg BEFORE DELETE ON public.pages FOR EACH ROW EXECUTE FUNCTION gbrain_owner_only_row_deleted();

CREATE TRIGGER managed_writer_guard BEFORE INSERT OR DELETE OR UPDATE ON public.pages FOR EACH ROW EXECUTE FUNCTION gbrain_require_managed_writer();

CREATE TRIGGER pages_access_derive_readers BEFORE INSERT OR UPDATE OF frontmatter, page_readers ON public.pages FOR EACH ROW EXECUTE FUNCTION gbrain_access_derive_page_readers();

CREATE TRIGGER pages_access_mark_restricted AFTER INSERT OR UPDATE OF frontmatter ON public.pages FOR EACH ROW WHEN ((new.frontmatter ? 'readable_by'::text)) EXECUTE FUNCTION gbrain_access_mark_restricted();

CREATE TRIGGER pages_access_stamp_folder_rules BEFORE INSERT OR UPDATE OF slug, source_id, folder_rule_ids ON public.pages FOR EACH ROW EXECUTE FUNCTION gbrain_access_stamp_folder_rules();

CREATE TRIGGER pages_clear_atom_scan_state AFTER UPDATE ON public.pages FOR EACH ROW EXECUTE FUNCTION gbrain_clear_atom_page_state();

CREATE TRIGGER pages_content_author BEFORE UPDATE ON public.pages FOR EACH ROW EXECUTE FUNCTION gbrain_guard_content_author();

CREATE TRIGGER pages_derivation_scope_delete AFTER UPDATE OF deleted_at ON public.pages FOR EACH ROW WHEN (((old.deleted_at IS NULL) AND (new.deleted_at IS NOT NULL))) EXECUTE FUNCTION gbrain_mark_derivation_scope_entry();

CREATE TRIGGER pages_forget_retrievals AFTER DELETE ON public.pages REFERENCING OLD TABLE AS gbrain_deleted_pages FOR EACH STATEMENT EXECUTE FUNCTION gbrain_forget_page_retrievals();

CREATE TRIGGER pages_knowledge_revision BEFORE UPDATE ON public.pages FOR EACH ROW EXECUTE FUNCTION gbrain_advance_page_revision();

CREATE TRIGGER pages_projection_queue AFTER INSERT OR DELETE OR UPDATE ON public.pages FOR EACH ROW EXECUTE FUNCTION gbrain_queue_page_projection();

CREATE TRIGGER pages_refuse_purged BEFORE INSERT OR UPDATE ON public.pages FOR EACH ROW EXECUTE FUNCTION gbrain_refuse_purged_page();

CREATE TRIGGER pages_revision_attribution BEFORE INSERT OR UPDATE ON public.pages FOR EACH ROW EXECUTE FUNCTION gbrain_stamp_revision_attribution();

CREATE TRIGGER planner_stats_del AFTER DELETE ON public.pages REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION gbrain_count_modifications();

CREATE TRIGGER planner_stats_ins AFTER INSERT ON public.pages REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION gbrain_count_modifications();

CREATE TRIGGER planner_stats_upd AFTER UPDATE ON public.pages REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION gbrain_count_modifications();

CREATE TRIGGER trg_pages_search_vector BEFORE INSERT OR UPDATE OF title, timeline, timeline_lead ON public.pages FOR EACH ROW EXECUTE FUNCTION update_page_search_vector();

CREATE CONSTRAINT TRIGGER trust_generation_delete AFTER DELETE ON public.pages DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN ((COALESCE(old.frontmatter, '{}'::jsonb) ? 'quarantine'::text)) EXECUTE FUNCTION gbrain_bump_trust_generation();

CREATE CONSTRAINT TRIGGER trust_generation_insert AFTER INSERT ON public.pages DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN ((COALESCE(new.frontmatter, '{}'::jsonb) ? 'quarantine'::text)) EXECUTE FUNCTION gbrain_bump_trust_generation();

CREATE CONSTRAINT TRIGGER trust_generation_update AFTER UPDATE ON pages DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW WHEN (OLD.trust_tier IS DISTINCT FROM NEW.trust_tier OR (COALESCE(OLD.frontmatter, '{}'::jsonb) ? 'quarantine') IS DISTINCT FROM (COALESCE(NEW.frontmatter, '{}'::jsonb) ? 'quarantine')
      OR ((COALESCE(NEW.frontmatter, '{}'::jsonb) ? 'quarantine') AND (OLD.deleted_at, OLD.source_id, OLD.slug) IS DISTINCT FROM (NEW.deleted_at, NEW.source_id, NEW.slug))) EXECUTE FUNCTION gbrain_bump_trust_generation();

CREATE TRIGGER trust_tier_stamp BEFORE INSERT OR UPDATE ON public.pages FOR EACH ROW EXECUTE FUNCTION gbrain_stamp_trust_tier();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.people_candidate_labels FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.people_promotion_receipts FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.persistence_brain FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_protocol_activation BEFORE UPDATE ON public.persistence_brain FOR EACH ROW EXECUTE FUNCTION gbrain_guard_protocol_activation();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.persistence_consumers FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.persistence_counters FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_effect_protocol BEFORE INSERT OR DELETE OR UPDATE ON public.persistence_effects FOR EACH ROW EXECUTE FUNCTION gbrain_guard_effect_protocol();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.persistence_effects FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.persistence_graduation FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.persistence_host_bindings FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.persistence_local_writers FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.persistence_requests FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_request_deferred BEFORE UPDATE OF state ON public.persistence_requests FOR EACH ROW WHEN (((old.state = 'deferred'::text) OR (new.state = 'deferred'::text))) EXECUTE FUNCTION gbrain_guard_deferred_request();

CREATE TRIGGER gbrain_request_protocol BEFORE INSERT OR DELETE OR UPDATE ON public.persistence_requests FOR EACH ROW EXECUTE FUNCTION gbrain_guard_request_protocol();

CREATE TRIGGER gbrain_request_retired_admitter BEFORE INSERT ON public.persistence_requests FOR EACH ROW WHEN ((new.admitter_host_id IS NOT NULL)) EXECUTE FUNCTION gbrain_guard_retired_owner();

CREATE TRIGGER gbrain_request_retired_owner BEFORE UPDATE OF state ON public.persistence_requests FOR EACH ROW WHEN (((new.state <> old.state) AND (new.state = ANY (ARRAY['committed'::text, 'conflict'::text, 'failed'::text, 'cancelled'::text])))) EXECUTE FUNCTION gbrain_guard_retired_owner();

CREATE TRIGGER gbrain_request_retired_text BEFORE UPDATE OF compacted ON public.persistence_requests FOR EACH ROW WHEN ((new.compacted AND (NOT old.compacted) AND (old.error_code = 'owner_retired'::text))) EXECUTE FUNCTION gbrain_guard_retired_owner();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.persistence_source_bindings FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.persistence_topology_changes FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.persistence_worktree_refreshes FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_refresh_release BEFORE UPDATE OF state ON public.persistence_worktree_refreshes FOR EACH ROW WHEN (((new.state = ANY (ARRAY['completed'::text, 'aborted'::text])) AND (old.state <> ALL (ARRAY['completed'::text, 'aborted'::text])))) EXECUTE FUNCTION gbrain_release_refresh_barrier();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.persistence_worktrees FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_worktree_retired_owner BEFORE INSERT OR UPDATE OF owner_host_id ON public.persistence_worktrees FOR EACH ROW WHEN ((new.owner_host_id IS NOT NULL)) EXECUTE FUNCTION gbrain_guard_retired_owner();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.persistence_writer_protocols FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.pinned_questions FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.question_evidence FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.raw_data FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.reason_purge_tombstones FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.retrieval_feedback FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.retrieval_weights FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.secret_store FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.secret_store_occurrence FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.shared_skill_delivery_batches FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER shared_skill_delivery_lease AFTER INSERT OR UPDATE OF revisions ON public.shared_skill_delivery_batches FOR EACH ROW EXECUTE FUNCTION gbrain_lease_shared_skill_delivery();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.shared_skill_heads FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_skill_publication BEFORE INSERT OR DELETE OR UPDATE ON public.shared_skill_heads FOR EACH ROW EXECUTE FUNCTION gbrain_guard_skill_publication();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.shared_skill_members FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.shared_skill_packs FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_skill_publication BEFORE INSERT OR DELETE OR UPDATE ON public.shared_skill_packs FOR EACH ROW EXECUTE FUNCTION gbrain_guard_skill_publication();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.shared_skill_policies FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.shared_skill_policy_audit FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.shared_skill_revision_leases FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.shared_skill_revisions FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_skill_publication BEFORE INSERT OR DELETE OR UPDATE ON public.shared_skill_revisions FOR EACH ROW EXECUTE FUNCTION gbrain_guard_skill_publication();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.shared_skill_state FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.slug_aliases FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER managed_writer_guard BEFORE INSERT OR DELETE OR UPDATE ON public.slug_aliases FOR EACH ROW EXECUTE FUNCTION gbrain_require_managed_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.slug_rename_history FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.source_ingestion_receipts FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.sources FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_owner_only_source_changed_trg BEFORE INSERT OR DELETE OR UPDATE OF config ON public.sources FOR EACH ROW EXECUTE FUNCTION gbrain_owner_only_source_changed();

CREATE TRIGGER git_canonical_sources_count_delete AFTER DELETE ON public.sources FOR EACH ROW WHEN (((old.config ->> 'canonical'::text) = 'git'::text)) EXECUTE FUNCTION gbrain_count_git_canonical_sources();

CREATE TRIGGER git_canonical_sources_count_insert AFTER INSERT ON public.sources FOR EACH ROW WHEN (((new.config ->> 'canonical'::text) = 'git'::text)) EXECUTE FUNCTION gbrain_count_git_canonical_sources();

CREATE TRIGGER git_canonical_sources_count_update AFTER UPDATE ON public.sources FOR EACH ROW WHEN (((old.config ->> 'canonical'::text) IS DISTINCT FROM (new.config ->> 'canonical'::text))) EXECUTE FUNCTION gbrain_count_git_canonical_sources();

CREATE TRIGGER guest_source_database_only BEFORE UPDATE OF local_path ON public.sources FOR EACH ROW EXECUTE FUNCTION gbrain_guard_guest_records();

CREATE TRIGGER managed_writer_guard BEFORE INSERT OR DELETE OR UPDATE ON public.sources FOR EACH ROW EXECUTE FUNCTION gbrain_require_managed_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.subagent_messages FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.subagent_rate_leases FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.subagent_tool_executions FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.sync_notifier_leases FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.sync_notifier_sources FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.sync_wanted_markers FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.synthesis_evidence FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.tags FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER managed_writer_guard BEFORE INSERT OR DELETE OR UPDATE ON public.tags FOR EACH ROW EXECUTE FUNCTION gbrain_require_managed_writer();

CREATE TRIGGER tags_knowledge_revision AFTER INSERT OR DELETE OR UPDATE ON public.tags FOR EACH ROW EXECUTE FUNCTION gbrain_advance_tag_revision();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.take_domain_assignments FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.take_grade_cache FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.take_horizons FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.take_nudge_log FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.take_proposals FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.take_purges FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE CONSTRAINT TRIGGER trust_generation_insert AFTER INSERT ON public.take_purges DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (true) EXECUTE FUNCTION gbrain_bump_trust_generation();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.takes FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_owner_only_row_deleted_trg BEFORE DELETE ON public.takes FOR EACH ROW EXECUTE FUNCTION gbrain_owner_only_row_deleted();

CREATE TRIGGER gbrain_write_attribution BEFORE INSERT OR UPDATE ON public.takes FOR EACH ROW EXECUTE FUNCTION gbrain_stamp_write_attribution();

CREATE TRIGGER managed_writer_guard BEFORE INSERT OR DELETE OR UPDATE ON public.takes FOR EACH ROW EXECUTE FUNCTION gbrain_require_managed_writer();

CREATE TRIGGER planner_stats_del AFTER DELETE ON public.takes REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION gbrain_count_modifications();

CREATE TRIGGER planner_stats_ins AFTER INSERT ON public.takes REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION gbrain_count_modifications();

CREATE TRIGGER planner_stats_upd AFTER UPDATE ON public.takes REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION gbrain_count_modifications();

CREATE TRIGGER takes_refuse_purged BEFORE INSERT OR UPDATE OF claim, page_id ON public.takes FOR EACH ROW EXECUTE FUNCTION gbrain_refuse_purged_take();

CREATE CONSTRAINT TRIGGER trust_generation_update AFTER UPDATE ON takes DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW WHEN (OLD.trust_tier IS DISTINCT FROM NEW.trust_tier) EXECUTE FUNCTION gbrain_bump_trust_generation();

CREATE TRIGGER trust_tier_stamp BEFORE INSERT OR UPDATE ON public.takes FOR EACH ROW EXECUTE FUNCTION gbrain_stamp_trust_tier();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.task_corrections FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.tasks FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.think_ab_results FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.timeline_entries FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_owner_only_row_deleted_trg BEFORE DELETE ON public.timeline_entries FOR EACH ROW EXECUTE FUNCTION gbrain_owner_only_row_deleted();

CREATE TRIGGER gbrain_write_attribution BEFORE INSERT OR UPDATE ON public.timeline_entries FOR EACH ROW EXECUTE FUNCTION gbrain_stamp_write_attribution();

CREATE TRIGGER managed_writer_guard BEFORE INSERT OR DELETE OR UPDATE ON public.timeline_entries FOR EACH ROW EXECUTE FUNCTION gbrain_require_managed_writer();

CREATE TRIGGER planner_stats_del AFTER DELETE ON public.timeline_entries REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION gbrain_count_modifications();

CREATE TRIGGER planner_stats_ins AFTER INSERT ON public.timeline_entries REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION gbrain_count_modifications();

CREATE TRIGGER planner_stats_upd AFTER UPDATE ON public.timeline_entries REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION gbrain_count_modifications();

CREATE CONSTRAINT TRIGGER trust_generation_update AFTER UPDATE ON timeline_entries DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW WHEN (OLD.trust_tier IS DISTINCT FROM NEW.trust_tier) EXECUTE FUNCTION gbrain_bump_trust_generation();

CREATE TRIGGER trust_tier_stamp BEFORE INSERT OR UPDATE ON public.timeline_entries FOR EACH ROW EXECUTE FUNCTION gbrain_stamp_trust_tier();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.trust_allow_rules FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.trust_policy_state FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.trust_proposals FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.wake_cron_runs FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.wake_crons FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.wake_forgets FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.wake_subscriptions FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.wake_terms_acceptances FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.wanted_links FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.write_gate_hold_rechecks FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.write_gate_holds FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR DELETE OR UPDATE ON public.write_gate_receipts FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer();

CREATE CONSTRAINT TRIGGER trust_generation_delete AFTER DELETE ON public.write_gate_receipts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (true) EXECUTE FUNCTION gbrain_bump_trust_generation();

CREATE CONSTRAINT TRIGGER trust_generation_insert AFTER INSERT ON public.write_gate_receipts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (true) EXECUTE FUNCTION gbrain_bump_trust_generation();

CREATE CONSTRAINT TRIGGER trust_generation_update AFTER UPDATE ON write_gate_receipts DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW WHEN ((OLD.verdict, OLD.reason_families, OLD.content_hash, OLD.target_table, OLD.target_id) IS DISTINCT FROM (NEW.verdict, NEW.reason_families, NEW.content_hash, NEW.target_table, NEW.target_id)) EXECUTE FUNCTION gbrain_bump_trust_generation();

CREATE STATISTICS public.pages_text_projection_current_stats ON (text_projection_revision = knowledge_revision) FROM pages;

ANALYZE public.content_chunks;

ANALYZE public.facts;

ANALYZE public.ingest_log;

ANALYZE public.op_checkpoints;

ANALYZE public.open_loops;

ANALYZE public.page_extraction_state;

ANALYZE public.pages;

ANALYZE public.persistence_effects;

ANALYZE public.persistence_requests;

ANALYZE public.sources;
`;
