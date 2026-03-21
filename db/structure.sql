SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: pgbouncer; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA pgbouncer;


--
-- Name: pg_trgm; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;


--
-- Name: EXTENSION pg_trgm; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON EXTENSION pg_trgm IS 'text similarity measurement and index searching based on trigrams';


--
-- Name: postgis; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA public;


--
-- Name: EXTENSION postgis; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON EXTENSION postgis IS 'PostGIS geometry and geography spatial types and functions';


--
-- Name: vector; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;


--
-- Name: EXTENSION vector; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON EXTENSION vector IS 'vector data type and ivfflat and hnsw access methods';


--
-- Name: get_auth(text); Type: FUNCTION; Schema: pgbouncer; Owner: -
--

CREATE FUNCTION pgbouncer.get_auth(username text) RETURNS TABLE(username text, password text)
    LANGUAGE sql STABLE SECURITY DEFINER
    AS $_$
  SELECT rolname::TEXT, rolpassword::TEXT
  FROM pg_catalog.pg_authid
  WHERE pg_authid.rolname = $1
    AND pg_authid.rolcanlogin
    AND NOT pg_authid.rolsuper
    AND NOT pg_authid.rolreplication
    AND pg_authid.rolname <> '_crunchypgbouncer'
    AND (pg_authid.rolvaliduntil IS NULL OR pg_authid.rolvaliduntil >= CURRENT_TIMESTAMP)$_$;


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: content_sources; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.content_sources (
    id bigint NOT NULL,
    affinity_reasoning text,
    affinity_score integer,
    author character varying,
    body_images_processed_at timestamp(6) without time zone,
    classified_at timestamp(6) without time zone,
    clean_content text,
    content_hash character varying,
    conversation_id character varying,
    crawl_status character varying DEFAULT 'pending'::character varying NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    error_count integer DEFAULT 0 NOT NULL,
    error_metadata jsonb DEFAULT '{}'::jsonb,
    in_reply_to_tweet_id character varying,
    last_attempted_at timestamp(6) without time zone,
    last_embedded_at timestamp(6) without time zone,
    last_error text,
    last_fetched_at timestamp(6) without time zone,
    metadata jsonb DEFAULT '{}'::jsonb,
    organization_id bigint,
    parent_content_source_id bigint,
    publication_id bigint,
    published_at timestamp(6) without time zone,
    raw_content text,
    relationship_type character varying,
    scored_at timestamp(6) without time zone,
    source_type character varying NOT NULL,
    source_url character varying NOT NULL,
    thread_position integer,
    title character varying,
    updated_at timestamp(6) without time zone NOT NULL,
    pdf_page_count integer,
    pdf_extraction_method character varying,
    generated_summary text,
    word_count integer,
    extraction_status character varying DEFAULT 'pending'::character varying,
    pdf_hosted_file_id bigint,
    garrylist_worthy boolean,
    author_expertise character varying,
    publication_type character varying,
    search_vector tsvector,
    writer_id bigint
);


--
-- Name: content_sources_build_search_vector(public.content_sources); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.content_sources_build_search_vector(cs public.content_sources) RETURNS tsvector
    LANGUAGE plpgsql IMMUTABLE
    AS $$
BEGIN
  RETURN
    setweight(to_tsvector('english', coalesce(cs.title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(cs.generated_summary, '')), 'B');
END
$$;


--
-- Name: content_sources_search_vector_trigger(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.content_sources_search_vector_trigger() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW.search_vector := content_sources_build_search_vector(NEW);
  RETURN NEW;
END
$$;


--
-- Name: posts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.posts (
    id bigint NOT NULL,
    approved_at timestamp(6) without time zone,
    approved_by_id bigint,
    author_id bigint NOT NULL,
    category character varying,
    content_bundle_id bigint,
    created_at timestamp(6) without time zone NOT NULL,
    display_date timestamp(6) without time zone,
    generated_at timestamp(6) without time zone,
    generation_prompt text,
    generation_response text,
    generation_status character varying DEFAULT 'manual'::character varying NOT NULL,
    image_caption text,
    outline jsonb,
    published_at timestamp(6) without time zone,
    research_context jsonb,
    status character varying DEFAULT 'draft'::character varying NOT NULL,
    structured_content jsonb DEFAULT '{}'::jsonb NOT NULL,
    subtitle text,
    title character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    visibility character varying DEFAULT 'public'::character varying NOT NULL,
    pending_content_urls jsonb DEFAULT '[]'::jsonb,
    async_job_type character varying,
    async_job_started_at timestamp(6) without time zone,
    user_prompt text,
    featured_content_media_id bigint,
    featured_image_source_url character varying,
    view_count integer DEFAULT 0 NOT NULL,
    view_count_7d integer DEFAULT 0 NOT NULL,
    view_count_synced_at timestamp(6) without time zone,
    median_time_on_page_7d double precision,
    median_time_on_page double precision,
    search_vector tsvector,
    publish_at timestamp(6) without time zone,
    synthesis_context jsonb,
    fact_check_reviewed_at timestamp(6) without time zone,
    article_idea_id bigint,
    outline_only boolean DEFAULT false NOT NULL,
    research_briefing jsonb,
    draft_reviewer_ids jsonb DEFAULT '[]'::jsonb,
    writing_voice_id bigint,
    writing_context_id bigint,
    generation_tier character varying,
    cached_cost_cents numeric(10,4) DEFAULT 0.0,
    source_index jsonb DEFAULT '[]'::jsonb,
    lock_version integer DEFAULT 0 NOT NULL,
    newsroom_id bigint NOT NULL
);


--
-- Name: posts_build_search_vector(public.posts); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.posts_build_search_vector(p public.posts) RETURNS tsvector
    LANGUAGE plpgsql IMMUTABLE
    AS $$
BEGIN
  RETURN
    setweight(to_tsvector('english', coalesce(p.title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(p.subtitle, '')), 'B') ||
    setweight(to_tsvector('english', coalesce(p.structured_content->>'tldr', '')), 'B') ||
    setweight(to_tsvector('english', coalesce(p.structured_content->>'body', '')), 'C') ||
    setweight(to_tsvector('english', coalesce(p.structured_content->>'call_to_action', '')), 'D');
END
$$;


--
-- Name: posts_search_vector_trigger(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.posts_search_vector_trigger() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW.search_vector := posts_build_search_vector(NEW);
  RETURN NEW;
END
$$;


--
-- Name: action_group_memberships; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.action_group_memberships (
    id bigint NOT NULL,
    action_group_id bigint NOT NULL,
    user_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: action_group_memberships_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.action_group_memberships_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: action_group_memberships_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.action_group_memberships_id_seq OWNED BY public.action_group_memberships.id;


--
-- Name: action_groups; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.action_groups (
    id bigint NOT NULL,
    name character varying NOT NULL,
    description text,
    join_info text,
    emoji character varying,
    "position" integer DEFAULT 0 NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: action_groups_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.action_groups_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: action_groups_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.action_groups_id_seq OWNED BY public.action_groups.id;


--
-- Name: action_text_rich_texts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.action_text_rich_texts (
    id bigint NOT NULL,
    body text,
    created_at timestamp(6) without time zone NOT NULL,
    name character varying NOT NULL,
    record_id bigint NOT NULL,
    record_type character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: action_text_rich_texts_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.action_text_rich_texts_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: action_text_rich_texts_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.action_text_rich_texts_id_seq OWNED BY public.action_text_rich_texts.id;


--
-- Name: active_storage_attachments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.active_storage_attachments (
    id bigint NOT NULL,
    blob_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    name character varying NOT NULL,
    record_id bigint NOT NULL,
    record_type character varying NOT NULL
);


--
-- Name: active_storage_attachments_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.active_storage_attachments_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: active_storage_attachments_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.active_storage_attachments_id_seq OWNED BY public.active_storage_attachments.id;


--
-- Name: active_storage_blobs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.active_storage_blobs (
    id bigint NOT NULL,
    byte_size bigint NOT NULL,
    checksum character varying,
    content_type character varying,
    created_at timestamp(6) without time zone NOT NULL,
    filename character varying NOT NULL,
    key character varying NOT NULL,
    metadata text,
    service_name character varying NOT NULL
);


--
-- Name: active_storage_blobs_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.active_storage_blobs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: active_storage_blobs_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.active_storage_blobs_id_seq OWNED BY public.active_storage_blobs.id;


--
-- Name: active_storage_variant_records; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.active_storage_variant_records (
    id bigint NOT NULL,
    blob_id bigint NOT NULL,
    variation_digest character varying NOT NULL
);


--
-- Name: active_storage_variant_records_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.active_storage_variant_records_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: active_storage_variant_records_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.active_storage_variant_records_id_seq OWNED BY public.active_storage_variant_records.id;


--
-- Name: admin_audit_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.admin_audit_events (
    id bigint NOT NULL,
    admin_user_id bigint NOT NULL,
    target_user_id bigint,
    action character varying NOT NULL,
    target_type character varying,
    target_id bigint,
    metadata jsonb DEFAULT '{}'::jsonb,
    ip_address character varying,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: admin_audit_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.admin_audit_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: admin_audit_events_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.admin_audit_events_id_seq OWNED BY public.admin_audit_events.id;


--
-- Name: api_usage_logs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.api_usage_logs (
    id bigint NOT NULL,
    service character varying NOT NULL,
    operation character varying NOT NULL,
    model character varying,
    input_tokens integer,
    output_tokens integer,
    estimated_cost_cents numeric(10,4),
    duration_ms integer,
    status character varying DEFAULT 'success'::character varying,
    error_class character varying,
    caller_class character varying,
    correlation_id character varying,
    user_id bigint,
    metadata jsonb DEFAULT '{}'::jsonb,
    recorded_at timestamp(6) without time zone NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: api_usage_logs_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.api_usage_logs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: api_usage_logs_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.api_usage_logs_id_seq OWNED BY public.api_usage_logs.id;


--
-- Name: applicant_screenings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.applicant_screenings (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    profile_snapshot jsonb DEFAULT '{}'::jsonb,
    affinity_score integer,
    affinity_reasoning text,
    flags jsonb DEFAULT '[]'::jsonb,
    screening_status character varying DEFAULT 'pending'::character varying,
    block_list_matches jsonb DEFAULT '[]'::jsonb,
    screened_at timestamp(6) without time zone,
    last_error text,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    admin_summary text,
    web_search_results jsonb,
    score_history jsonb DEFAULT '[]'::jsonb,
    identity_block_matches jsonb DEFAULT '[]'::jsonb
);


--
-- Name: applicant_screenings_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.applicant_screenings_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: applicant_screenings_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.applicant_screenings_id_seq OWNED BY public.applicant_screenings.id;


--
-- Name: ar_internal_metadata; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ar_internal_metadata (
    key character varying NOT NULL,
    value character varying,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: article_analyses; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.article_analyses (
    id bigint NOT NULL,
    content_source_id bigint NOT NULL,
    publication_id bigint,
    article_type character varying,
    bias_score integer,
    quality_score integer,
    bias_reasoning text,
    logical_fallacies jsonb DEFAULT '[]'::jsonb,
    loaded_language jsonb DEFAULT '[]'::jsonb,
    sourcing_analysis jsonb DEFAULT '{}'::jsonb,
    unsubstantiated_claims jsonb DEFAULT '[]'::jsonb,
    framing_analysis jsonb DEFAULT '{}'::jsonb,
    key_concerns jsonb DEFAULT '[]'::jsonb,
    model_used character varying,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    last_error text,
    input_token_count integer,
    output_token_count integer,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    violation_scores jsonb DEFAULT '{}'::jsonb,
    figure_sentiments jsonb DEFAULT '[]'::jsonb,
    topic_tags jsonb DEFAULT '[]'::jsonb,
    implied_beliefs jsonb DEFAULT '[]'::jsonb,
    bias_sub_scores jsonb DEFAULT '{}'::jsonb,
    quality_sub_scores jsonb DEFAULT '{}'::jsonb,
    writer_id bigint,
    analysis_mode character varying DEFAULT 'news'::character varying,
    commentary_violation_scores jsonb,
    commentary_quality_sub_scores jsonb,
    commentary_quality_score integer,
    entity_sentiments jsonb
);


--
-- Name: article_analyses_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.article_analyses_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: article_analyses_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.article_analyses_id_seq OWNED BY public.article_analyses.id;


--
-- Name: article_crawls; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.article_crawls (
    id bigint NOT NULL,
    completed_at timestamp(6) without time zone,
    content_source_id bigint,
    crawl_run_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    error_message text,
    started_at timestamp(6) without time zone,
    status integer DEFAULT 0,
    updated_at timestamp(6) without time zone NOT NULL,
    url character varying NOT NULL
);


--
-- Name: article_crawls_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.article_crawls_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: article_crawls_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.article_crawls_id_seq OWNED BY public.article_crawls.id;


--
-- Name: article_entity_mentions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.article_entity_mentions (
    id bigint NOT NULL,
    article_analysis_id bigint NOT NULL,
    entity_id bigint NOT NULL,
    role character varying,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    sentiment character varying,
    intensity integer,
    evidence text,
    framing character varying
);


--
-- Name: article_entity_mentions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.article_entity_mentions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: article_entity_mentions_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.article_entity_mentions_id_seq OWNED BY public.article_entity_mentions.id;


--
-- Name: article_figure_mentions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.article_figure_mentions (
    id bigint NOT NULL,
    article_analysis_id bigint NOT NULL,
    figure_id bigint NOT NULL,
    role character varying,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    sentiment character varying,
    intensity integer,
    evidence text,
    framing character varying
);


--
-- Name: article_figure_mentions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.article_figure_mentions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: article_figure_mentions_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.article_figure_mentions_id_seq OWNED BY public.article_figure_mentions.id;


--
-- Name: article_ideas; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.article_ideas (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    body text NOT NULL,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    enrichment_data jsonb DEFAULT '{}'::jsonb NOT NULL,
    post_id bigint,
    admin_read_at timestamp(6) without time zone,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: article_ideas_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.article_ideas_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: article_ideas_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.article_ideas_id_seq OWNED BY public.article_ideas.id;


--
-- Name: article_views; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.article_views (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    post_id bigint NOT NULL,
    duration_seconds integer DEFAULT 0,
    visited_at timestamp(6) without time zone NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: article_views_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.article_views_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: article_views_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.article_views_id_seq OWNED BY public.article_views.id;


--
-- Name: ballot_measures; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ballot_measures (
    id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    election_id bigint NOT NULL,
    fiscal_impact text,
    full_text_url text,
    gl_position integer,
    gl_reasoning text,
    identifier character varying,
    jurisdiction_id bigint,
    measure_type character varying,
    no_pct numeric(5,2),
    no_votes integer,
    official_summary text,
    opponents jsonb DEFAULT '[]'::jsonb,
    placed_by character varying,
    plain_english_summary text,
    result character varying,
    sources jsonb DEFAULT '[]'::jsonb,
    supporters jsonb DEFAULT '[]'::jsonb,
    threshold character varying,
    title character varying,
    updated_at timestamp(6) without time zone NOT NULL,
    verified boolean DEFAULT false,
    yes_pct numeric(5,2),
    yes_votes integer,
    status character varying,
    ballotpedia_url text,
    scope_key character varying,
    scope_value character varying,
    data_sources jsonb DEFAULT '{}'::jsonb,
    ocd_id character varying
);


--
-- Name: ballot_measures_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.ballot_measures_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: ballot_measures_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.ballot_measures_id_seq OWNED BY public.ballot_measures.id;


--
-- Name: ballotpedia_imports; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ballotpedia_imports (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    urls text[] DEFAULT '{}'::text[],
    results jsonb DEFAULT '[]'::jsonb NOT NULL,
    races_created integer DEFAULT 0 NOT NULL,
    candidates_created integer DEFAULT 0 NOT NULL,
    started_at timestamp(6) without time zone,
    completed_at timestamp(6) without time zone,
    duration_ms integer,
    error_message text,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    measures_created integer DEFAULT 0 NOT NULL
);


--
-- Name: ballotpedia_imports_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.ballotpedia_imports_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: ballotpedia_imports_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.ballotpedia_imports_id_seq OWNED BY public.ballotpedia_imports.id;


--
-- Name: block_list_matches; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.block_list_matches (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    blocked_account_id bigint NOT NULL,
    confidence character varying NOT NULL,
    match_type character varying NOT NULL,
    scanned_at timestamp(6) without time zone NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: block_list_matches_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.block_list_matches_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: block_list_matches_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.block_list_matches_id_seq OWNED BY public.block_list_matches.id;


--
-- Name: blocked_accounts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.blocked_accounts (
    id bigint NOT NULL,
    x_user_id character varying NOT NULL,
    username character varying,
    display_name character varying,
    bio text,
    profile_image_url character varying,
    public_metrics jsonb DEFAULT '{}'::jsonb,
    blocked_by_garrytan boolean DEFAULT true NOT NULL,
    hydration_status character varying DEFAULT 'pending'::character varying NOT NULL,
    hydrated_at timestamp(6) without time zone,
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    notes text,
    tags jsonb DEFAULT '[]'::jsonb NOT NULL,
    tag_source character varying,
    classified_at timestamp(6) without time zone,
    recent_tweets jsonb,
    diarized_summary text,
    enriched_at timestamp(6) without time zone,
    classification_reasoning text,
    muted_by_garrytan boolean DEFAULT false NOT NULL
);


--
-- Name: blocked_accounts_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.blocked_accounts_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: blocked_accounts_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.blocked_accounts_id_seq OWNED BY public.blocked_accounts.id;


--
-- Name: bookmark_folder_notifiers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.bookmark_folder_notifiers (
    id bigint NOT NULL,
    bookmark_folder_id bigint NOT NULL,
    user_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: bookmark_folder_notifiers_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.bookmark_folder_notifiers_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: bookmark_folder_notifiers_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.bookmark_folder_notifiers_id_seq OWNED BY public.bookmark_folder_notifiers.id;


--
-- Name: bookmark_folders; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.bookmark_folders (
    id bigint NOT NULL,
    name character varying NOT NULL,
    created_by_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: bookmark_folders_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.bookmark_folders_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: bookmark_folders_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.bookmark_folders_id_seq OWNED BY public.bookmark_folders.id;


--
-- Name: bundle_merge_candidates; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.bundle_merge_candidates (
    id bigint NOT NULL,
    bundle_merge_group_id bigint NOT NULL,
    content_bundle_id bigint NOT NULL,
    similarity_score double precision,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: bundle_merge_candidates_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.bundle_merge_candidates_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: bundle_merge_candidates_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.bundle_merge_candidates_id_seq OWNED BY public.bundle_merge_candidates.id;


--
-- Name: bundle_merge_groups; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.bundle_merge_groups (
    id bigint NOT NULL,
    anchor_post_id bigint NOT NULL,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    similarity_score double precision,
    merged_at timestamp(6) without time zone,
    merged_by_id bigint,
    dismissed_at timestamp(6) without time zone,
    dismissed_by_id bigint,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: bundle_merge_groups_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.bundle_merge_groups_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: bundle_merge_groups_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.bundle_merge_groups_id_seq OWNED BY public.bundle_merge_groups.id;


--
-- Name: candidacies; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.candidacies (
    id bigint NOT NULL,
    campaign_website character varying,
    created_at timestamp(6) without time zone NOT NULL,
    endorsements jsonb DEFAULT '[]'::jsonb,
    final_pct numeric(5,2),
    final_votes integer,
    first_round_pct numeric(5,2),
    first_round_votes integer,
    funding_raised_cents integer,
    funding_spent_cents integer,
    gl_endorsement integer,
    gl_reasoning text,
    is_incumbent boolean DEFAULT false,
    is_write_in boolean DEFAULT false,
    person_id bigint NOT NULL,
    policy_positions jsonb DEFAULT '{}'::jsonb,
    race_id bigint NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    withdrew boolean DEFAULT false,
    withdrew_date date,
    bio text,
    photo_url character varying,
    social_links jsonb DEFAULT '{}'::jsonb,
    education jsonb DEFAULT '[]'::jsonb,
    previous_offices jsonb DEFAULT '[]'::jsonb,
    ballotpedia_url character varying,
    vote_smart_id integer,
    vote_smart_data jsonb DEFAULT '{}'::jsonb,
    data_sources jsonb DEFAULT '{}'::jsonb,
    bio_status character varying,
    enrichment_run_id bigint,
    CONSTRAINT candidacies_bio_status_check CHECK (((bio_status IS NULL) OR ((bio_status)::text = ANY (ARRAY[('pending'::character varying)::text, ('generating'::character varying)::text, ('generated'::character varying)::text, ('failed'::character varying)::text, ('approved'::character varying)::text]))))
);


--
-- Name: candidacies_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.candidacies_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: candidacies_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.candidacies_id_seq OWNED BY public.candidacies.id;


--
-- Name: candidates; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.candidates (
    id bigint NOT NULL,
    bio_summary text,
    campaign_url character varying,
    created_at timestamp(6) without time zone NOT NULL,
    endorsement_reasoning text,
    gl_endorsement integer,
    name character varying,
    party character varying,
    positions jsonb,
    race_id bigint NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: candidates_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.candidates_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: candidates_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.candidates_id_seq OWNED BY public.candidates.id;


--
-- Name: captain_api_logs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.captain_api_logs (
    id bigint NOT NULL,
    endpoint character varying NOT NULL,
    dataset character varying NOT NULL,
    query text,
    url character varying,
    caller_name character varying NOT NULL,
    caller_context character varying,
    result_count integer,
    response_time_ms integer,
    cache_hit boolean DEFAULT false NOT NULL,
    error boolean DEFAULT false NOT NULL,
    error_message character varying,
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: captain_api_logs_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.captain_api_logs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: captain_api_logs_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.captain_api_logs_id_seq OWNED BY public.captain_api_logs.id;


--
-- Name: channels; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.channels (
    id bigint NOT NULL,
    channel_type character varying NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    description text,
    display_name character varying NOT NULL,
    embedding public.vector(1536),
    is_active boolean DEFAULT true,
    keywords jsonb DEFAULT '[]'::jsonb,
    metadata jsonb DEFAULT '{}'::jsonb,
    name character varying NOT NULL,
    "position" integer DEFAULT 0,
    updated_at timestamp(6) without time zone NOT NULL,
    summary text,
    summary_generation_status character varying DEFAULT 'idle'::character varying,
    summary_generation_started_at timestamp(6) without time zone
);


--
-- Name: channels_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.channels_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: channels_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.channels_id_seq OWNED BY public.channels.id;


--
-- Name: chat_conversations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.chat_conversations (
    id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    message_count integer,
    title character varying,
    updated_at timestamp(6) without time zone NOT NULL,
    user_deleted_at timestamp(6) without time zone,
    user_id bigint NOT NULL,
    context_type character varying,
    context_id bigint,
    working_draft jsonb,
    metadata jsonb DEFAULT '{}'::jsonb
);


--
-- Name: chat_conversations_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.chat_conversations_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: chat_conversations_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.chat_conversations_id_seq OWNED BY public.chat_conversations.id;


--
-- Name: chat_messages; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.chat_messages (
    id bigint NOT NULL,
    chat_conversation_id bigint NOT NULL,
    cited_source_ids jsonb DEFAULT '[]'::jsonb,
    content text,
    created_at timestamp(6) without time zone NOT NULL,
    metadata jsonb,
    role character varying,
    updated_at timestamp(6) without time zone NOT NULL,
    channel_id bigint,
    classified_at timestamp(6) without time zone
);


--
-- Name: chat_messages_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.chat_messages_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: chat_messages_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.chat_messages_id_seq OWNED BY public.chat_messages.id;


--
-- Name: comment_subscriptions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.comment_subscriptions (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    post_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: comment_subscriptions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.comment_subscriptions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: comment_subscriptions_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.comment_subscriptions_id_seq OWNED BY public.comment_subscriptions.id;


--
-- Name: comments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.comments (
    id bigint NOT NULL,
    body text NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    parent_id bigint,
    post_id bigint NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL,
    moderation_status character varying DEFAULT 'visible'::character varying NOT NULL,
    moderated_at timestamp(6) without time zone,
    moderated_by_id bigint,
    moderation_score integer,
    moderation_reasoning text
);


--
-- Name: comments_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.comments_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: comments_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.comments_id_seq OWNED BY public.comments.id;


--
-- Name: content_bundle_items; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.content_bundle_items (
    id bigint NOT NULL,
    content_bundle_id bigint NOT NULL,
    content_source_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    "position" integer NOT NULL,
    role character varying,
    updated_at timestamp(6) without time zone NOT NULL,
    included boolean DEFAULT true NOT NULL
);


--
-- Name: content_bundle_items_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.content_bundle_items_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: content_bundle_items_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.content_bundle_items_id_seq OWNED BY public.content_bundle_items.id;


--
-- Name: content_bundles; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.content_bundles (
    id bigint NOT NULL,
    bundle_type character varying NOT NULL,
    completeness_status character varying DEFAULT 'pending'::character varying NOT NULL,
    context_generated_at timestamp(6) without time zone,
    created_at timestamp(6) without time zone NOT NULL,
    display_headline character varying,
    feed_eligible boolean DEFAULT true,
    formatted_context text,
    incomplete_reason text,
    metadata jsonb DEFAULT '{}'::jsonb,
    post_worthy boolean,
    post_worthy_reasoning text,
    primary_author character varying,
    published_at timestamp(6) without time zone,
    root_content_source_id bigint,
    updated_at timestamp(6) without time zone NOT NULL,
    worthiness_evaluated_at timestamp(6) without time zone,
    embedding public.vector(1536),
    topic_summary text,
    promoted_at timestamp(6) without time zone,
    promoted_by_id bigint,
    merged_into_id bigint,
    merged_at timestamp(6) without time zone,
    merge_candidate_bundle_id bigint,
    merge_candidate_at timestamp(6) without time zone,
    merge_candidate_reason text
);


--
-- Name: content_bundles_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.content_bundles_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: content_bundles_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.content_bundles_id_seq OWNED BY public.content_bundles.id;


--
-- Name: content_chunks; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.content_chunks (
    id bigint NOT NULL,
    chunk_position integer,
    chunk_text text NOT NULL,
    content_source_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    embedded_at timestamp(6) without time zone,
    embedding public.vector(1536),
    token_count integer,
    updated_at timestamp(6) without time zone NOT NULL,
    content_media_id bigint
);


--
-- Name: content_chunks_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.content_chunks_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: content_chunks_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.content_chunks_id_seq OWNED BY public.content_chunks.id;


--
-- Name: content_media; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.content_media (
    id bigint NOT NULL,
    content_hash character varying,
    content_source_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    deleted_at timestamp(6) without time zone,
    duplicate_of_id bigint,
    error_count integer DEFAULT 0 NOT NULL,
    error_metadata jsonb DEFAULT '{}'::jsonb,
    extracted_text text,
    last_attempted_at timestamp(6) without time zone,
    last_error text,
    media_type character varying NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb,
    ocr_completed_at timestamp(6) without time zone,
    original_url character varying,
    "position" integer DEFAULT 0 NOT NULL,
    processing_status character varying DEFAULT 'pending'::character varying NOT NULL,
    s3_key character varying,
    source_id character varying,
    thumbnail_id bigint,
    updated_at timestamp(6) without time zone NOT NULL,
    visual_description text,
    generated_summary text,
    taken_down_at timestamp(6) without time zone,
    analysis_completed_at timestamp(6) without time zone,
    research_instructions text,
    analysis_status character varying DEFAULT 'idle'::character varying,
    analysis_started_at timestamp(6) without time zone,
    transcript_segments jsonb
);


--
-- Name: content_media_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.content_media_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: content_media_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.content_media_id_seq OWNED BY public.content_media.id;


--
-- Name: content_sources_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.content_sources_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: content_sources_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.content_sources_id_seq OWNED BY public.content_sources.id;


--
-- Name: crawl_runs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crawl_runs (
    id bigint NOT NULL,
    completed_at timestamp(6) without time zone,
    created_at timestamp(6) without time zone NOT NULL,
    error_message text,
    failed_articles integer DEFAULT 0,
    metadata jsonb DEFAULT '{}'::jsonb,
    processed_articles integer DEFAULT 0,
    publication_id bigint NOT NULL,
    skipped_articles integer DEFAULT 0,
    started_at timestamp(6) without time zone,
    status integer DEFAULT 0,
    successful_articles integer DEFAULT 0,
    total_articles integer DEFAULT 0,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: crawl_runs_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.crawl_runs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: crawl_runs_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.crawl_runs_id_seq OWNED BY public.crawl_runs.id;


--
-- Name: cron_logs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.cron_logs (
    id bigint NOT NULL,
    task_key character varying NOT NULL,
    started_at timestamp(6) without time zone NOT NULL,
    completed_at timestamp(6) without time zone,
    status character varying DEFAULT 'running'::character varying NOT NULL,
    error_message text,
    duration_ms integer,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: cron_logs_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.cron_logs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: cron_logs_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.cron_logs_id_seq OWNED BY public.cron_logs.id;


--
-- Name: dedup_merge_logs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.dedup_merge_logs (
    id bigint NOT NULL,
    source_bundle_id bigint NOT NULL,
    target_bundle_id bigint NOT NULL,
    action character varying NOT NULL,
    similarity_score double precision,
    overlap_ratio double precision,
    cosine_distance double precision,
    reason text,
    copied_source_ids json,
    common_source_ids json,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: dedup_merge_logs_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.dedup_merge_logs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: dedup_merge_logs_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.dedup_merge_logs_id_seq OWNED BY public.dedup_merge_logs.id;


--
-- Name: device_blocks; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.device_blocks (
    id bigint NOT NULL,
    device_id uuid NOT NULL,
    block_type integer DEFAULT 0 NOT NULL,
    reason text,
    blocked_by_id bigint NOT NULL,
    expires_at timestamp(6) without time zone,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: device_blocks_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.device_blocks_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: device_blocks_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.device_blocks_id_seq OWNED BY public.device_blocks.id;


--
-- Name: device_fingerprints; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.device_fingerprints (
    id bigint NOT NULL,
    device_id uuid NOT NULL,
    fingerprint_hash character varying,
    components jsonb DEFAULT '{}'::jsonb,
    first_seen_at timestamp(6) without time zone NOT NULL,
    last_seen_at timestamp(6) without time zone NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: device_fingerprints_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.device_fingerprints_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: device_fingerprints_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.device_fingerprints_id_seq OWNED BY public.device_fingerprints.id;


--
-- Name: device_sightings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.device_sightings (
    id bigint NOT NULL,
    device_fingerprint_id bigint NOT NULL,
    user_id bigint NOT NULL,
    ip_address character varying,
    created_at timestamp(6) without time zone NOT NULL
);


--
-- Name: device_sightings_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.device_sightings_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: device_sightings_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.device_sightings_id_seq OWNED BY public.device_sightings.id;


--
-- Name: digest_runs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.digest_runs (
    id bigint NOT NULL,
    frequency character varying NOT NULL,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    audience character varying DEFAULT 'active'::character varying,
    special_instructions text,
    total_count integer DEFAULT 0,
    generated_count integer DEFAULT 0,
    approved_count integer DEFAULT 0,
    sent_count integer DEFAULT 0,
    skipped_count integer DEFAULT 0,
    triggered_by character varying,
    post_catalog jsonb DEFAULT '[]'::jsonb,
    generation_started_at timestamp(6) without time zone,
    generation_completed_at timestamp(6) without time zone,
    approved_at timestamp(6) without time zone,
    sent_at timestamp(6) without time zone,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    period_start timestamp(6) without time zone,
    period_end timestamp(6) without time zone,
    deleted_at timestamp(6) without time zone,
    writing_voice_id bigint,
    error_message text,
    failed_count integer DEFAULT 0 NOT NULL
);


--
-- Name: digest_runs_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.digest_runs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: digest_runs_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.digest_runs_id_seq OWNED BY public.digest_runs.id;


--
-- Name: discovery_sources; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.discovery_sources (
    id bigint NOT NULL,
    url character varying NOT NULL,
    source_type character varying NOT NULL,
    state character varying DEFAULT 'CA'::character varying,
    last_checked_at timestamp(6) without time zone,
    status character varying DEFAULT 'active'::character varying,
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    CONSTRAINT chk_discovery_sources_source_type CHECK (((source_type)::text = ANY (ARRAY[('ballotpedia'::character varying)::text, ('vote_smart'::character varying)::text, ('sf_soda'::character varying)::text, ('ca_sos'::character varying)::text]))),
    CONSTRAINT chk_discovery_sources_status CHECK (((status)::text = ANY (ARRAY[('active'::character varying)::text, ('inactive'::character varying)::text, ('error'::character varying)::text])))
);


--
-- Name: discovery_sources_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.discovery_sources_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: discovery_sources_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.discovery_sources_id_seq OWNED BY public.discovery_sources.id;


--
-- Name: districts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.districts (
    id bigint NOT NULL,
    boundary public.geography(Geometry,4326),
    code character varying NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    district_type character varying NOT NULL,
    jurisdiction_id bigint NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb,
    name character varying,
    number integer,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: districts_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.districts_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: districts_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.districts_id_seq OWNED BY public.districts.id;


--
-- Name: draft_comments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.draft_comments (
    id bigint NOT NULL,
    post_id bigint NOT NULL,
    user_id bigint NOT NULL,
    body text NOT NULL,
    highlighted_text text,
    text_context text,
    paragraph_index integer,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: draft_comments_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.draft_comments_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: draft_comments_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.draft_comments_id_seq OWNED BY public.draft_comments.id;


--
-- Name: elections; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.elections (
    id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    date date,
    early_voting_end date,
    early_voting_start date,
    metadata jsonb DEFAULT '{}'::jsonb,
    name character varying,
    registration_deadline date,
    updated_at timestamp(6) without time zone NOT NULL,
    ca_sos_race_ids jsonb DEFAULT '{}'::jsonb,
    reporting_pct numeric(5,2),
    last_synced_at timestamp(6) without time zone,
    enrichment_status character varying DEFAULT 'idle'::character varying,
    enrichment_progress character varying,
    enrichment_started_at timestamp(6) without time zone,
    candidates_enrichment_total integer DEFAULT 0,
    candidates_enriched integer DEFAULT 0,
    CONSTRAINT elections_enriched_non_negative CHECK ((candidates_enriched >= 0)),
    CONSTRAINT elections_enrichment_total_non_negative CHECK ((candidates_enrichment_total >= 0))
);


--
-- Name: elections_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.elections_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: elections_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.elections_id_seq OWNED BY public.elections.id;


--
-- Name: email_attachments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.email_attachments (
    id bigint NOT NULL,
    user_reply_id bigint NOT NULL,
    resend_attachment_id character varying NOT NULL,
    filename character varying NOT NULL,
    content_type character varying NOT NULL,
    byte_size integer,
    extracted_text text,
    visual_description text,
    processing_status character varying DEFAULT 'pending'::character varying NOT NULL,
    last_error character varying,
    error_count integer DEFAULT 0 NOT NULL,
    processed_at timestamp(6) without time zone,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: email_attachments_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.email_attachments_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: email_attachments_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.email_attachments_id_seq OWNED BY public.email_attachments.id;


--
-- Name: email_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.email_events (
    id bigint NOT NULL,
    email_address character varying NOT NULL,
    event_type character varying NOT NULL,
    resend_email_id character varying,
    mailer_class character varying,
    subject character varying,
    clicked_url character varying,
    payload jsonb DEFAULT '{}'::jsonb,
    user_id bigint,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    webhook_id character varying
);


--
-- Name: email_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.email_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: email_events_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.email_events_id_seq OWNED BY public.email_events.id;


--
-- Name: enrichment_runs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.enrichment_runs (
    id bigint NOT NULL,
    election_id bigint NOT NULL,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    total_count integer DEFAULT 0 NOT NULL,
    generated_count integer DEFAULT 0 NOT NULL,
    skipped_count integer DEFAULT 0 NOT NULL,
    approved_count integer DEFAULT 0 NOT NULL,
    sent_count integer DEFAULT 0 NOT NULL,
    generation_started_at timestamp(6) without time zone,
    generation_completed_at timestamp(6) without time zone,
    sent_at timestamp(6) without time zone,
    deleted_at timestamp(6) without time zone,
    special_instructions text,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    CONSTRAINT enrichment_runs_approved_count_non_negative CHECK ((approved_count >= 0)),
    CONSTRAINT enrichment_runs_generated_count_non_negative CHECK ((generated_count >= 0)),
    CONSTRAINT enrichment_runs_sent_count_non_negative CHECK ((sent_count >= 0)),
    CONSTRAINT enrichment_runs_skipped_count_non_negative CHECK ((skipped_count >= 0)),
    CONSTRAINT enrichment_runs_status_check CHECK (((status)::text = ANY (ARRAY[('pending'::character varying)::text, ('generating'::character varying)::text, ('ready_for_review'::character varying)::text, ('failed'::character varying)::text]))),
    CONSTRAINT enrichment_runs_total_count_non_negative CHECK ((total_count >= 0))
);


--
-- Name: enrichment_runs_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.enrichment_runs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: enrichment_runs_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.enrichment_runs_id_seq OWNED BY public.enrichment_runs.id;


--
-- Name: entities; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.entities (
    id bigint NOT NULL,
    name character varying NOT NULL,
    canonical_name character varying NOT NULL,
    slug character varying NOT NULL,
    entity_type character varying,
    organization_id bigint,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: entities_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.entities_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: entities_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.entities_id_seq OWNED BY public.entities.id;


--
-- Name: event_email_runs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.event_email_runs (
    id bigint NOT NULL,
    event_id bigint NOT NULL,
    email_type character varying NOT NULL,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    special_instructions text,
    total_count integer DEFAULT 0 NOT NULL,
    generated_count integer DEFAULT 0 NOT NULL,
    approved_count integer DEFAULT 0 NOT NULL,
    sent_count integer DEFAULT 0 NOT NULL,
    skipped_count integer DEFAULT 0 NOT NULL,
    triggered_by character varying,
    generation_started_at timestamp(6) without time zone,
    generation_completed_at timestamp(6) without time zone,
    sent_at timestamp(6) without time zone,
    deleted_at timestamp(6) without time zone,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: event_email_runs_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.event_email_runs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: event_email_runs_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.event_email_runs_id_seq OWNED BY public.event_email_runs.id;


--
-- Name: event_invitations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.event_invitations (
    id bigint NOT NULL,
    event_id bigint NOT NULL,
    user_id bigint NOT NULL,
    status character varying DEFAULT 'awaiting_reply'::character varying NOT NULL,
    invited_at timestamp(6) without time zone,
    responded_at timestamp(6) without time zone,
    confirmed_at timestamp(6) without time zone,
    declined_at timestamp(6) without time zone,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: event_invitations_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.event_invitations_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: event_invitations_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.event_invitations_id_seq OWNED BY public.event_invitations.id;


--
-- Name: event_meeting_emails; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.event_meeting_emails (
    id bigint NOT NULL,
    event_id bigint NOT NULL,
    event_meeting_group_id bigint NOT NULL,
    user_id bigint NOT NULL,
    subject character varying,
    status character varying DEFAULT 'draft'::character varying,
    error_message character varying,
    sent_at timestamp(6) without time zone,
    sent_message_id character varying,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: event_meeting_emails_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.event_meeting_emails_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: event_meeting_emails_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.event_meeting_emails_id_seq OWNED BY public.event_meeting_emails.id;


--
-- Name: event_meeting_groups; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.event_meeting_groups (
    id bigint NOT NULL,
    event_id bigint NOT NULL,
    name character varying NOT NULL,
    connection_theme text,
    talking_points jsonb DEFAULT '[]'::jsonb,
    member_profiles jsonb DEFAULT '[]'::jsonb,
    "position" integer DEFAULT 0,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    meeting_area integer
);


--
-- Name: event_meeting_groups_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.event_meeting_groups_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: event_meeting_groups_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.event_meeting_groups_id_seq OWNED BY public.event_meeting_groups.id;


--
-- Name: events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.events (
    id bigint NOT NULL,
    name character varying NOT NULL,
    description text,
    event_date timestamp(6) without time zone,
    capacity integer DEFAULT 888,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    score_threshold integer,
    auto_invite_enabled boolean DEFAULT false NOT NULL,
    location character varying,
    you_should_meet_generated_at timestamp(6) without time zone,
    you_should_meet_status character varying DEFAULT 'idle'::character varying,
    you_should_meet_progress character varying,
    ysm_group_size integer DEFAULT 8,
    ysm_custom_instructions text,
    generation_started_at timestamp(6) without time zone
);


--
-- Name: events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: events_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.events_id_seq OWNED BY public.events.id;


--
-- Name: feature_flags; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.feature_flags (
    id bigint NOT NULL,
    key character varying NOT NULL,
    enabled boolean DEFAULT false NOT NULL,
    description character varying,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: feature_flags_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.feature_flags_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: feature_flags_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.feature_flags_id_seq OWNED BY public.feature_flags.id;


--
-- Name: figures; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.figures (
    id bigint NOT NULL,
    name character varying NOT NULL,
    canonical_name character varying NOT NULL,
    slug character varying NOT NULL,
    affiliation character varying,
    person_id bigint,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: figures_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.figures_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: figures_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.figures_id_seq OWNED BY public.figures.id;


--
-- Name: follow_ups; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.follow_ups (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    chat_conversation_id bigint,
    user_reply_id bigint,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    prompt text NOT NULL,
    context text,
    topic_category character varying,
    priority integer DEFAULT 0,
    surfaced_at timestamp(6) without time zone,
    resolved_at timestamp(6) without time zone,
    expires_at timestamp(6) without time zone,
    resolved_by_memory_id bigint,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: follow_ups_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.follow_ups_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: follow_ups_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.follow_ups_id_seq OWNED BY public.follow_ups.id;


--
-- Name: funnel_snapshots; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.funnel_snapshots (
    id bigint NOT NULL,
    date date NOT NULL,
    visitors integer,
    signups integer NOT NULL,
    applications integer NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: funnel_snapshots_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.funnel_snapshots_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: funnel_snapshots_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.funnel_snapshots_id_seq OWNED BY public.funnel_snapshots.id;


--
-- Name: highlight_sets; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.highlight_sets (
    id bigint NOT NULL,
    content_media_id bigint NOT NULL,
    user_id bigint NOT NULL,
    intent character varying,
    instructions text,
    post_context text,
    ocr_data jsonb DEFAULT '{}'::jsonb,
    options jsonb DEFAULT '[]'::jsonb,
    active_option_index integer,
    active_regions jsonb DEFAULT '[]'::jsonb,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: highlight_sets_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.highlight_sets_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: highlight_sets_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.highlight_sets_id_seq OWNED BY public.highlight_sets.id;


--
-- Name: identity_blocks; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.identity_blocks (
    id bigint NOT NULL,
    value character varying NOT NULL,
    block_type integer DEFAULT 0 NOT NULL,
    reason text,
    blocked_by_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    CONSTRAINT chk_identity_blocks_block_type CHECK ((block_type = ANY (ARRAY[0, 1])))
);


--
-- Name: identity_blocks_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.identity_blocks_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: identity_blocks_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.identity_blocks_id_seq OWNED BY public.identity_blocks.id;


--
-- Name: incumbents; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.incumbents (
    id bigint NOT NULL,
    appointed boolean DEFAULT false,
    created_at timestamp(6) without time zone NOT NULL,
    departure_reason text,
    district_id bigint,
    office_id bigint NOT NULL,
    person_id bigint NOT NULL,
    status character varying,
    term_end date,
    term_start date,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: incumbents_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.incumbents_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: incumbents_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.incumbents_id_seq OWNED BY public.incumbents.id;


--
-- Name: ingest_logs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ingest_logs (
    id bigint NOT NULL,
    x_post_id bigint,
    content_source_id bigint,
    content_bundle_id bigint,
    content_media_id bigint,
    job_id character varying,
    thread_id character varying,
    step character varying,
    level character varying DEFAULT 'info'::character varying,
    message text,
    duration_ms double precision,
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp(6) without time zone NOT NULL
);


--
-- Name: ingest_logs_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.ingest_logs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: ingest_logs_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.ingest_logs_id_seq OWNED BY public.ingest_logs.id;


--
-- Name: ip_blocks; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ip_blocks (
    id bigint NOT NULL,
    ip_cidr inet NOT NULL,
    block_type integer DEFAULT 0 NOT NULL,
    reason text,
    blocked_by_id bigint NOT NULL,
    expires_at timestamp(6) without time zone,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: ip_blocks_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.ip_blocks_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: ip_blocks_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.ip_blocks_id_seq OWNED BY public.ip_blocks.id;


--
-- Name: jurisdictions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.jurisdictions (
    id bigint NOT NULL,
    code character varying NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    is_consolidated_city_county boolean DEFAULT false,
    jurisdiction_type character varying,
    metadata jsonb DEFAULT '{}'::jsonb,
    name character varying NOT NULL,
    parent_id bigint,
    updated_at timestamp(6) without time zone NOT NULL,
    voting_methods jsonb DEFAULT '{}'::jsonb
);


--
-- Name: jurisdictions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.jurisdictions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: jurisdictions_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.jurisdictions_id_seq OWNED BY public.jurisdictions.id;


--
-- Name: link_clicks; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.link_clicks (
    id bigint NOT NULL,
    short_link_id bigint NOT NULL,
    user_id bigint,
    user_email_id bigint,
    ip_address character varying,
    user_agent character varying(500),
    referrer character varying(2000),
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: link_clicks_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.link_clicks_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: link_clicks_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.link_clicks_id_seq OWNED BY public.link_clicks.id;


--
-- Name: linked_emails; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.linked_emails (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    email character varying NOT NULL,
    provider character varying,
    uid character varying,
    verified_at timestamp(6) without time zone,
    source character varying NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: linked_emails_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.linked_emails_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: linked_emails_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.linked_emails_id_seq OWNED BY public.linked_emails.id;


--
-- Name: login_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.login_events (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    ip_address character varying,
    latitude numeric(10,7),
    longitude numeric(10,7),
    city character varying,
    country character varying,
    user_agent character varying,
    created_at timestamp(6) without time zone NOT NULL,
    device_id uuid
);


--
-- Name: login_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.login_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: login_events_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.login_events_id_seq OWNED BY public.login_events.id;


--
-- Name: meeting_agenda_item_interests; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.meeting_agenda_item_interests (
    id bigint NOT NULL,
    meeting_agenda_item_id bigint NOT NULL,
    user_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: meeting_agenda_item_interests_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.meeting_agenda_item_interests_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: meeting_agenda_item_interests_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.meeting_agenda_item_interests_id_seq OWNED BY public.meeting_agenda_item_interests.id;


--
-- Name: meeting_agenda_items; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.meeting_agenda_items (
    id bigint NOT NULL,
    meeting_id bigint NOT NULL,
    channel_id bigint,
    number character varying,
    title character varying NOT NULL,
    description text,
    summary text,
    status character varying DEFAULT 'scheduled'::character varying NOT NULL,
    featured boolean DEFAULT false,
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: meeting_agenda_items_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.meeting_agenda_items_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: meeting_agenda_items_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.meeting_agenda_items_id_seq OWNED BY public.meeting_agenda_items.id;


--
-- Name: meeting_broadcasts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.meeting_broadcasts (
    id bigint NOT NULL,
    meeting_id bigint NOT NULL,
    stream_url character varying,
    recording_url character varying,
    live_at timestamp(6) without time zone,
    ended_live_at timestamp(6) without time zone,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: meeting_broadcasts_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.meeting_broadcasts_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: meeting_broadcasts_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.meeting_broadcasts_id_seq OWNED BY public.meeting_broadcasts.id;


--
-- Name: meeting_chat_messages; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.meeting_chat_messages (
    id bigint NOT NULL,
    meeting_id bigint NOT NULL,
    meeting_broadcast_id bigint,
    user_id bigint NOT NULL,
    body text NOT NULL,
    username character varying NOT NULL,
    occurred_at timestamp(6) without time zone,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: meeting_chat_messages_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.meeting_chat_messages_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: meeting_chat_messages_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.meeting_chat_messages_id_seq OWNED BY public.meeting_chat_messages.id;


--
-- Name: meeting_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.meeting_events (
    id bigint NOT NULL,
    meeting_id bigint NOT NULL,
    person_id bigint,
    meeting_agenda_item_id bigint,
    entry_type character varying NOT NULL,
    body text NOT NULL,
    speaker_role character varying,
    motion_result character varying,
    motion_result_summary character varying,
    motion_text text,
    moved_by_id bigint,
    seconded_by_id bigint,
    off_camera boolean DEFAULT false,
    related_url character varying,
    occurred_at timestamp(6) without time zone,
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: meeting_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.meeting_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: meeting_events_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.meeting_events_id_seq OWNED BY public.meeting_events.id;


--
-- Name: meeting_participants; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.meeting_participants (
    id bigint NOT NULL,
    meeting_id bigint NOT NULL,
    person_id bigint NOT NULL,
    role character varying NOT NULL,
    title character varying,
    present boolean DEFAULT false,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: meeting_participants_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.meeting_participants_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: meeting_participants_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.meeting_participants_id_seq OWNED BY public.meeting_participants.id;


--
-- Name: meeting_vote_tallies; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.meeting_vote_tallies (
    id bigint NOT NULL,
    meeting_event_id bigint NOT NULL,
    person_id bigint NOT NULL,
    vote character varying NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: meeting_vote_tallies_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.meeting_vote_tallies_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: meeting_vote_tallies_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.meeting_vote_tallies_id_seq OWNED BY public.meeting_vote_tallies.id;


--
-- Name: meetings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.meetings (
    id bigint NOT NULL,
    title character varying NOT NULL,
    body_name character varying,
    status character varying DEFAULT 'scheduled'::character varying NOT NULL,
    starts_at timestamp(6) without time zone,
    ends_at timestamp(6) without time zone,
    agenda_url character varying,
    metadata jsonb DEFAULT '{}'::jsonb,
    office_id bigint,
    content_source_id bigint,
    recap text,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: meetings_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.meetings_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: meetings_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.meetings_id_seq OWNED BY public.meetings.id;


--
-- Name: memberships; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.memberships (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    location character varying,
    civic_issues text,
    civic_engagement text,
    why_join text,
    referral_source character varying,
    status character varying DEFAULT 'applied'::character varying NOT NULL,
    membership_type character varying DEFAULT 'standard'::character varying NOT NULL,
    activation_source character varying,
    applied_at timestamp(6) without time zone,
    approved_at timestamp(6) without time zone,
    activated_at timestamp(6) without time zone,
    expires_at timestamp(6) without time zone,
    rejected_at timestamp(6) without time zone,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    current_step integer DEFAULT 0,
    grew_up text,
    civic_anger_story text,
    most_broken text,
    influential_leader text,
    evaluation_data jsonb DEFAULT '{}'::jsonb,
    civic_issues_selected jsonb DEFAULT '[]'::jsonb,
    civic_engagement_selected jsonb DEFAULT '[]'::jsonb,
    skipped_at timestamp(6) without time zone,
    approved_by_id bigint,
    outreach_step character varying,
    outreach_conversation_id bigint,
    ping_sent_at timestamp(6) without time zone,
    extracted_profile_data jsonb DEFAULT '{}'::jsonb,
    shared_personal_example boolean DEFAULT false NOT NULL,
    membership_version integer DEFAULT 1 NOT NULL
);


--
-- Name: memberships_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.memberships_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: memberships_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.memberships_id_seq OWNED BY public.memberships.id;


--
-- Name: news_scan_articles; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.news_scan_articles (
    id bigint NOT NULL,
    news_scan_id bigint NOT NULL,
    channel_id bigint,
    url character varying NOT NULL,
    title character varying,
    author character varying,
    published_date timestamp(6) without time zone,
    image_url character varying,
    exa_summary text,
    exa_text text,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    story_id bigint
);


--
-- Name: news_scan_articles_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.news_scan_articles_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: news_scan_articles_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.news_scan_articles_id_seq OWNED BY public.news_scan_articles.id;


--
-- Name: news_scan_clusters; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.news_scan_clusters (
    id bigint NOT NULL,
    news_scan_id bigint NOT NULL,
    channel_id bigint,
    headline character varying NOT NULL,
    angle character varying,
    why_interesting text,
    worthiness_score integer DEFAULT 0,
    article_ids jsonb DEFAULT '[]'::jsonb,
    evidence_preview jsonb DEFAULT '[]'::jsonb,
    editorial_brief text,
    post_id bigint,
    dismissed boolean DEFAULT false NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    story_id bigint
);


--
-- Name: news_scan_clusters_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.news_scan_clusters_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: news_scan_clusters_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.news_scan_clusters_id_seq OWNED BY public.news_scan_clusters.id;


--
-- Name: news_scans; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.news_scans (
    id bigint NOT NULL,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    started_at timestamp(6) without time zone,
    completed_at timestamp(6) without time zone,
    search_completed_at timestamp(6) without time zone,
    cluster_completed_at timestamp(6) without time zone,
    duration_ms integer,
    error_message text,
    channel_count integer DEFAULT 0,
    article_count integer DEFAULT 0,
    cluster_count integer DEFAULT 0,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    channel_id bigint,
    story_id bigint
);


--
-- Name: news_scans_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.news_scans_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: news_scans_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.news_scans_id_seq OWNED BY public.news_scans.id;


--
-- Name: newsroom_memberships; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.newsroom_memberships (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    newsroom_id bigint NOT NULL,
    role character varying NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: newsroom_memberships_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.newsroom_memberships_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: newsroom_memberships_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.newsroom_memberships_id_seq OWNED BY public.newsroom_memberships.id;


--
-- Name: newsrooms; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.newsrooms (
    id bigint NOT NULL,
    name character varying NOT NULL,
    slug character varying NOT NULL,
    outlet_module character varying NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: newsrooms_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.newsrooms_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: newsrooms_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.newsrooms_id_seq OWNED BY public.newsrooms.id;


--
-- Name: offices; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.offices (
    id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    district_count integer,
    is_districted boolean DEFAULT false,
    jurisdiction_id bigint NOT NULL,
    level character varying,
    metadata jsonb DEFAULT '{}'::jsonb,
    nonpartisan boolean DEFAULT false,
    term_limit integer,
    term_years integer,
    title character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    voting_method character varying,
    slug character varying,
    district_type character varying,
    needs_classification boolean DEFAULT false NOT NULL
);


--
-- Name: offices_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.offices_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: offices_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.offices_id_seq OWNED BY public.offices.id;


--
-- Name: organizations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.organizations (
    id bigint NOT NULL,
    active boolean DEFAULT true,
    core_issues jsonb DEFAULT '[]'::jsonb,
    created_at timestamp(6) without time zone NOT NULL,
    description text,
    gl_affinity_score integer DEFAULT 0,
    group_type character varying,
    membership_url character varying,
    mission_statement text,
    name character varying NOT NULL,
    policy_positions jsonb DEFAULT '{}'::jsonb,
    profile_embedding public.vector(1536),
    region character varying,
    slug character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    url_patterns jsonb DEFAULT '[]'::jsonb,
    website_url character varying
);


--
-- Name: organizations_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.organizations_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: organizations_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.organizations_id_seq OWNED BY public.organizations.id;


--
-- Name: page_positions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.page_positions (
    id bigint NOT NULL,
    page character varying NOT NULL,
    "position" integer NOT NULL,
    positionable_type character varying NOT NULL,
    positionable_id bigint NOT NULL,
    pinned_at timestamp(6) without time zone,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: page_positions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.page_positions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: page_positions_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.page_positions_id_seq OWNED BY public.page_positions.id;


--
-- Name: pdf_hosted_files; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.pdf_hosted_files (
    id bigint NOT NULL,
    content_hash character varying NOT NULL,
    source_url character varying NOT NULL,
    s3_key character varying NOT NULL,
    file_size integer,
    page_count integer,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: pdf_hosted_files_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.pdf_hosted_files_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: pdf_hosted_files_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.pdf_hosted_files_id_seq OWNED BY public.pdf_hosted_files.id;


--
-- Name: people; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.people (
    id bigint NOT NULL,
    bio text,
    created_at timestamp(6) without time zone NOT NULL,
    name character varying NOT NULL,
    party character varying,
    photo_url character varying,
    previous_offices jsonb DEFAULT '[]'::jsonb,
    slug character varying NOT NULL,
    social_links jsonb DEFAULT '{}'::jsonb,
    updated_at timestamp(6) without time zone NOT NULL,
    website character varying,
    vote_smart_id integer,
    interest_group_ratings jsonb DEFAULT '{}'::jsonb,
    ballotpedia_url character varying,
    data_sources jsonb DEFAULT '{}'::jsonb
);


--
-- Name: people_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.people_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: people_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.people_id_seq OWNED BY public.people.id;


--
-- Name: permaslugs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.permaslugs (
    id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    post_id bigint NOT NULL,
    "primary" boolean DEFAULT false NOT NULL,
    slug character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: permaslugs_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.permaslugs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: permaslugs_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.permaslugs_id_seq OWNED BY public.permaslugs.id;


--
-- Name: post_authors; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.post_authors (
    id bigint NOT NULL,
    post_id bigint NOT NULL,
    user_id bigint NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: post_authors_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.post_authors_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: post_authors_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.post_authors_id_seq OWNED BY public.post_authors.id;


--
-- Name: post_bundle_associations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.post_bundle_associations (
    id bigint NOT NULL,
    post_id bigint NOT NULL,
    content_bundle_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: post_bundle_associations_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.post_bundle_associations_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: post_bundle_associations_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.post_bundle_associations_id_seq OWNED BY public.post_bundle_associations.id;


--
-- Name: post_classifications; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.post_classifications (
    id bigint NOT NULL,
    channel_id bigint NOT NULL,
    confidence double precision DEFAULT 1.0 NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    inherited boolean DEFAULT true,
    post_id bigint NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: post_classifications_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.post_classifications_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: post_classifications_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.post_classifications_id_seq OWNED BY public.post_classifications.id;


--
-- Name: post_notes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.post_notes (
    id bigint NOT NULL,
    post_id bigint NOT NULL,
    author_id bigint NOT NULL,
    body text,
    priority integer,
    resolved_at timestamp(6) without time zone,
    resolved_by_id bigint,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    bookmark_folder_id bigint
);


--
-- Name: post_notes_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.post_notes_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: post_notes_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.post_notes_id_seq OWNED BY public.post_notes.id;


--
-- Name: post_versions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.post_versions (
    id bigint NOT NULL,
    post_id bigint NOT NULL,
    version_number integer NOT NULL,
    content_snapshot jsonb DEFAULT '{}'::jsonb NOT NULL,
    edit_log jsonb DEFAULT '[]'::jsonb NOT NULL,
    superseded_by_processing_run_id bigint,
    snapshot_trigger character varying NOT NULL,
    generated_at timestamp(6) without time zone,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    sub_version integer DEFAULT 0 NOT NULL
);


--
-- Name: post_versions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.post_versions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: post_versions_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.post_versions_id_seq OWNED BY public.post_versions.id;


--
-- Name: posts_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.posts_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: posts_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.posts_id_seq OWNED BY public.posts.id;


--
-- Name: processing_outcomes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.processing_outcomes (
    id bigint NOT NULL,
    processing_run_id bigint NOT NULL,
    operation_type character varying NOT NULL,
    service_name character varying,
    content_source_id bigint,
    content_media_id bigint,
    thread_id character varying,
    batch_number integer,
    pass_number integer,
    outcome character varying NOT NULL,
    duration_ms double precision,
    error_class character varying,
    error_message text,
    error_backtrace text,
    error_context jsonb DEFAULT '{}'::jsonb,
    attempt_number integer DEFAULT 1,
    will_retry boolean DEFAULT false,
    started_at timestamp(6) without time zone,
    completed_at timestamp(6) without time zone,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    status character varying DEFAULT 'running'::character varying,
    target_url character varying
);


--
-- Name: processing_outcomes_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.processing_outcomes_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: processing_outcomes_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.processing_outcomes_id_seq OWNED BY public.processing_outcomes.id;


--
-- Name: processing_runs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.processing_runs (
    id bigint NOT NULL,
    job_id character varying NOT NULL,
    job_type character varying DEFAULT 'ProcessJob'::character varying,
    x_post_id bigint,
    content_bundle_id bigint,
    status character varying DEFAULT 'running'::character varying,
    final_step character varying,
    started_at timestamp(6) without time zone,
    completed_at timestamp(6) without time zone,
    duration_ms double precision,
    estimated_duration_ms double precision,
    work_items_total integer DEFAULT 0,
    work_items_success integer DEFAULT 0,
    work_items_failed integer DEFAULT 0,
    error_class character varying,
    error_message text,
    error_backtrace text,
    degraded_reason character varying,
    degraded_details jsonb DEFAULT '{}'::jsonb,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    post_id bigint,
    current_step_detail jsonb DEFAULT '{}'::jsonb,
    phase_1_started_at timestamp(6) without time zone,
    phase_1_completed_at timestamp(6) without time zone,
    phase_2_started_at timestamp(6) without time zone,
    phase_2_completed_at timestamp(6) without time zone,
    research_prompt text,
    research_response text,
    generation_prompt text,
    generation_response text,
    user_id bigint,
    phase_3_started_at timestamp(6) without time zone,
    phase_3_completed_at timestamp(6) without time zone,
    metadata jsonb DEFAULT '{}'::jsonb,
    content_source_id bigint
);


--
-- Name: processing_runs_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.processing_runs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: processing_runs_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.processing_runs_id_seq OWNED BY public.processing_runs.id;


--
-- Name: publication_insights; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.publication_insights (
    id bigint NOT NULL,
    publication_id bigint NOT NULL,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    observations jsonb DEFAULT '[]'::jsonb,
    stats_snapshot jsonb DEFAULT '{}'::jsonb,
    model_used character varying,
    last_error character varying,
    generated_at timestamp(6) without time zone,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: publication_insights_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.publication_insights_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: publication_insights_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.publication_insights_id_seq OWNED BY public.publication_insights.id;


--
-- Name: publications; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.publications (
    id bigint NOT NULL,
    active boolean DEFAULT true,
    article_count integer DEFAULT 0,
    article_link_selector character varying,
    author_selector character varying,
    content_selector character varying,
    crawl_delay_ms integer DEFAULT 500,
    crawl_notes jsonb DEFAULT '{}'::jsonb,
    created_at timestamp(6) without time zone NOT NULL,
    date_format character varying,
    date_selector character varying,
    last_analyzed_at timestamp(6) without time zone,
    last_crawled_at timestamp(6) without time zone,
    last_error text,
    name character varying NOT NULL,
    organization_id bigint,
    pagination_pattern character varying,
    requires_js boolean DEFAULT false,
    root_url character varying NOT NULL,
    slug character varying NOT NULL,
    source_type character varying NOT NULL,
    status integer DEFAULT 0,
    title_selector character varying,
    updated_at timestamp(6) without time zone NOT NULL,
    rss_url character varying,
    scraper_type character varying DEFAULT 'firecrawl'::character varying,
    max_articles_per_sync integer DEFAULT 50,
    outlet_mode character varying DEFAULT 'news'::character varying,
    affinity_score integer
);


--
-- Name: publications_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.publications_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: publications_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.publications_id_seq OWNED BY public.publications.id;


--
-- Name: race_change_alerts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.race_change_alerts (
    id bigint NOT NULL,
    election_id bigint NOT NULL,
    race_id bigint NOT NULL,
    candidacy_id bigint,
    person_id bigint,
    change_type character varying NOT NULL,
    person_name character varying NOT NULL,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    evidence_summary text,
    source_urls jsonb DEFAULT '[]'::jsonb,
    confidence character varying,
    detected_at timestamp(6) without time zone,
    resolved_at timestamp(6) without time zone,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    CONSTRAINT chk_race_change_alerts_change_type CHECK (((change_type)::text = ANY (ARRAY[('withdrawal'::character varying)::text, ('new_entry'::character varying)::text]))),
    CONSTRAINT chk_race_change_alerts_confidence CHECK (((confidence IS NULL) OR ((confidence)::text = ANY (ARRAY[('high'::character varying)::text, ('medium'::character varying)::text, ('low'::character varying)::text])))),
    CONSTRAINT chk_race_change_alerts_status CHECK (((status)::text = ANY (ARRAY[('pending'::character varying)::text, ('approved'::character varying)::text, ('dismissed'::character varying)::text])))
);


--
-- Name: race_change_alerts_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.race_change_alerts_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: race_change_alerts_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.race_change_alerts_id_seq OWNED BY public.race_change_alerts.id;


--
-- Name: races; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.races (
    id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    district_id bigint,
    district_number integer,
    district_type character varying,
    election_id bigint NOT NULL,
    jurisdiction character varying,
    name character varying,
    office_id bigint,
    primary_race_id bigint,
    results jsonb DEFAULT '{}'::jsonb,
    sources jsonb DEFAULT '[]'::jsonb,
    status character varying,
    total_votes integer,
    updated_at timestamp(6) without time zone NOT NULL,
    verified boolean DEFAULT false,
    race_type character varying DEFAULT 'general'::character varying,
    ballotpedia_url character varying,
    data_sources jsonb DEFAULT '{}'::jsonb,
    ocd_id character varying
);


--
-- Name: races_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.races_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: races_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.races_id_seq OWNED BY public.races.id;


--
-- Name: retention_snapshots; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.retention_snapshots (
    id bigint NOT NULL,
    week_start date NOT NULL,
    wau_count integer DEFAULT 0 NOT NULL,
    wau_user_ids bigint[] DEFAULT '{}'::bigint[],
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: retention_snapshots_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.retention_snapshots_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: retention_snapshots_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.retention_snapshots_id_seq OWNED BY public.retention_snapshots.id;


--
-- Name: schema_migrations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.schema_migrations (
    version character varying NOT NULL
);


--
-- Name: sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.sessions (
    id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    ip_address character varying,
    updated_at timestamp(6) without time zone NOT NULL,
    user_agent character varying,
    user_id bigint NOT NULL,
    impersonating_user_id bigint,
    login_latitude numeric(10,7),
    login_longitude numeric(10,7),
    login_city character varying,
    login_country character varying
);


--
-- Name: sessions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.sessions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: sessions_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.sessions_id_seq OWNED BY public.sessions.id;


--
-- Name: short_links; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.short_links (
    id bigint NOT NULL,
    code character varying(8) NOT NULL,
    original_url text NOT NULL,
    source character varying,
    click_count integer DEFAULT 0 NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: short_links_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.short_links_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: short_links_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.short_links_id_seq OWNED BY public.short_links.id;


--
-- Name: social_connections; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.social_connections (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    provider character varying NOT NULL,
    uid character varying NOT NULL,
    username character varying,
    display_name character varying,
    profile_url character varying,
    profile_image_url character varying,
    raw_data jsonb DEFAULT '{}'::jsonb,
    verified_at timestamp(6) without time zone NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    disconnected_at timestamp(6) without time zone,
    access_token text,
    refresh_token text,
    token_expires_at timestamp(6) without time zone,
    organization_id bigint
);


--
-- Name: social_connections_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.social_connections_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: social_connections_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.social_connections_id_seq OWNED BY public.social_connections.id;


--
-- Name: solid_cable_messages; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.solid_cable_messages (
    id bigint NOT NULL,
    channel bytea NOT NULL,
    payload bytea NOT NULL,
    channel_hash bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL
);


--
-- Name: solid_cable_messages_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.solid_cable_messages_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: solid_cable_messages_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.solid_cable_messages_id_seq OWNED BY public.solid_cable_messages.id;


--
-- Name: spam_tests; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.spam_tests (
    id bigint NOT NULL,
    mailreach_test_id character varying,
    status character varying,
    inbox_rate numeric,
    spam_rate numeric,
    missing_rate numeric,
    results_json jsonb,
    error_message text,
    triggered_by_id bigint,
    tested_at timestamp(6) without time zone,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    seeds_total integer,
    seeds_sent integer,
    seeds_failed integer,
    email_type character varying,
    rendered_html text
);


--
-- Name: spam_tests_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.spam_tests_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: spam_tests_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.spam_tests_id_seq OWNED BY public.spam_tests.id;


--
-- Name: stories; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.stories (
    id bigint NOT NULL,
    title character varying NOT NULL,
    tldr text,
    status character varying DEFAULT 'draft'::character varying NOT NULL,
    "position" integer DEFAULT 0,
    generated_at timestamp(6) without time zone,
    post_count integer DEFAULT 0,
    latest_post_at timestamp(6) without time zone,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    revision_instructions text,
    representative_post_id bigint,
    admin_edited_at timestamp(6) without time zone,
    excluded_post_ids integer[] DEFAULT '{}'::integer[],
    generation_status character varying DEFAULT 'idle'::character varying,
    generation_started_at timestamp(6) without time zone
);


--
-- Name: stories_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.stories_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: stories_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.stories_id_seq OWNED BY public.stories.id;


--
-- Name: story_channels; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.story_channels (
    id bigint NOT NULL,
    story_id bigint NOT NULL,
    channel_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: story_channels_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.story_channels_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: story_channels_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.story_channels_id_seq OWNED BY public.story_channels.id;


--
-- Name: story_posts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.story_posts (
    id bigint NOT NULL,
    story_id bigint NOT NULL,
    post_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    commentary text
);


--
-- Name: story_posts_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.story_posts_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: story_posts_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.story_posts_id_seq OWNED BY public.story_posts.id;


--
-- Name: stripe_payments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.stripe_payments (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    stripe_session_id character varying NOT NULL,
    stripe_payment_intent_id character varying,
    amount_cents integer NOT NULL,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: stripe_payments_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.stripe_payments_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: stripe_payments_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.stripe_payments_id_seq OWNED BY public.stripe_payments.id;


--
-- Name: takedown_hashes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.takedown_hashes (
    id bigint NOT NULL,
    content_hash character varying NOT NULL,
    content_media_id bigint,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: takedown_hashes_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.takedown_hashes_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: takedown_hashes_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.takedown_hashes_id_seq OWNED BY public.takedown_hashes.id;


--
-- Name: team_members; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.team_members (
    id bigint NOT NULL,
    bio text,
    created_at timestamp(6) without time zone NOT NULL,
    display_order integer DEFAULT 0 NOT NULL,
    name character varying NOT NULL,
    title character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: team_members_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.team_members_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: team_members_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.team_members_id_seq OWNED BY public.team_members.id;


--
-- Name: tweet_links; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tweet_links (
    id bigint NOT NULL,
    commentary text,
    created_at timestamp(6) without time zone NOT NULL,
    linked_content_id bigint NOT NULL,
    sentiment integer DEFAULT 0,
    sentiment_confidence double precision,
    tweet_id bigint NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    x_account_id bigint NOT NULL
);


--
-- Name: tweet_links_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.tweet_links_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: tweet_links_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.tweet_links_id_seq OWNED BY public.tweet_links.id;


--
-- Name: user_channel_preferences; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_channel_preferences (
    id bigint NOT NULL,
    channel_id bigint NOT NULL,
    confidence integer DEFAULT 50,
    created_at timestamp(6) without time zone NOT NULL,
    reasoning text,
    source character varying,
    stance character varying,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL
);


--
-- Name: user_channel_preferences_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.user_channel_preferences_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: user_channel_preferences_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.user_channel_preferences_id_seq OWNED BY public.user_channel_preferences.id;


--
-- Name: user_emails; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_emails (
    id bigint NOT NULL,
    digest_run_id bigint,
    user_id bigint,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    generated_subject character varying,
    generated_body text,
    final_subject character varying,
    final_body text,
    diff text,
    user_context jsonb DEFAULT '{}'::jsonb,
    post_data jsonb DEFAULT '{}'::jsonb,
    membership_status character varying,
    llm_prompt text,
    llm_response text,
    llm_model character varying,
    input_tokens integer,
    output_tokens integer,
    llm_duration_ms integer,
    error_message character varying,
    generated_at timestamp(6) without time zone,
    approved_at timestamp(6) without time zone,
    sent_at timestamp(6) without time zone,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    personal_references jsonb DEFAULT '{}'::jsonb,
    email_type character varying DEFAULT 'digest'::character varying NOT NULL,
    conversation_id bigint,
    in_response_to_reply_id bigint,
    sent_message_id character varying,
    final_to jsonb DEFAULT '[]'::jsonb,
    final_cc jsonb DEFAULT '[]'::jsonb,
    final_bcc jsonb DEFAULT '[]'::jsonb,
    retry_count integer DEFAULT 0 NOT NULL,
    edited_by_id bigint,
    event_invitation_id bigint,
    event_email_run_id bigint,
    outreach_step character varying,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    reply_token character varying,
    reminder_for_email_id bigint
);


--
-- Name: user_emails_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.user_emails_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: user_emails_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.user_emails_id_seq OWNED BY public.user_emails.id;


--
-- Name: user_memories; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_memories (
    id bigint NOT NULL,
    category character varying,
    channel_id bigint,
    confidence integer DEFAULT 50,
    content text NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    embedding public.vector(1536),
    last_reinforced_at timestamp(6) without time zone,
    memory_type character varying NOT NULL,
    reinforcement_count integer DEFAULT 1,
    source_context text,
    superseded boolean DEFAULT false,
    superseded_by_id bigint,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL
);


--
-- Name: user_memories_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.user_memories_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: user_memories_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.user_memories_id_seq OWNED BY public.user_memories.id;


--
-- Name: user_notes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_notes (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    author_id bigint,
    body text NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    rating integer
);


--
-- Name: user_notes_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.user_notes_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: user_notes_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.user_notes_id_seq OWNED BY public.user_notes.id;


--
-- Name: user_organization_matches; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_organization_matches (
    id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    match_reasoning text,
    match_score numeric(5,4),
    matching_issues jsonb DEFAULT '[]'::jsonb,
    organization_id bigint NOT NULL,
    status character varying DEFAULT 'suggested'::character varying,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL
);


--
-- Name: user_organization_matches_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.user_organization_matches_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: user_organization_matches_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.user_organization_matches_id_seq OWNED BY public.user_organization_matches.id;


--
-- Name: user_political_profiles; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_political_profiles (
    id bigint NOT NULL,
    admired_politicians jsonb DEFAULT '[]'::jsonb,
    completeness_score integer DEFAULT 0,
    created_at timestamp(6) without time zone NOT NULL,
    disliked_politicians jsonb DEFAULT '[]'::jsonb,
    garrys_list_motivation text,
    issue_positions jsonb DEFAULT '[]'::jsonb,
    political_goals text,
    political_origin_story text,
    profile_summary text,
    questions_asked jsonb DEFAULT '[]'::jsonb,
    summary_updated_at timestamp(6) without time zone,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL
);


--
-- Name: user_political_profiles_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.user_political_profiles_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: user_political_profiles_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.user_political_profiles_id_seq OWNED BY public.user_political_profiles.id;


--
-- Name: user_replies; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_replies (
    id bigint NOT NULL,
    user_email_id bigint,
    user_id bigint,
    raw_body text NOT NULL,
    extracted_body text,
    from_email character varying,
    subject character varying,
    message_id character varying,
    in_reply_to character varying,
    extracted_memories jsonb DEFAULT '[]'::jsonb,
    processing_status character varying DEFAULT 'pending'::character varying,
    received_at timestamp(6) without time zone,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    admin_read_at timestamp(6) without time zone,
    conversation_id bigint,
    inbox_status character varying DEFAULT 'pending'::character varying,
    to_addresses jsonb DEFAULT '[]'::jsonb,
    cc_addresses jsonb DEFAULT '[]'::jsonb,
    html_body text,
    resend_email_id character varying
);


--
-- Name: user_replies_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.user_replies_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: user_replies_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.user_replies_id_seq OWNED BY public.user_replies.id;


--
-- Name: users; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.users (
    id bigint NOT NULL,
    address_1 character varying,
    address_2 character varying,
    admin boolean DEFAULT false NOT NULL,
    city character varying,
    country character varying DEFAULT 'US'::character varying,
    county character varying,
    created_at timestamp(6) without time zone NOT NULL,
    districts jsonb DEFAULT '{}'::jsonb,
    email_address character varying NOT NULL,
    email_frequency character varying DEFAULT 'daily'::character varying,
    instagram_handle character varying,
    latitude numeric(10,7),
    location_history jsonb DEFAULT '[]'::jsonb,
    longitude numeric(10,7),
    name character varying,
    password_digest character varying,
    primary_district_code character varying,
    primary_district_type character varying,
    provider character varying,
    public_profile boolean DEFAULT true,
    state character varying,
    supervisor_district integer,
    threads_handle character varying,
    uid character varying,
    updated_at timestamp(6) without time zone NOT NULL,
    x_handle character varying,
    zip_code character varying,
    accepted_tos_at timestamp(6) without time zone,
    email_verified_at timestamp(6) without time zone,
    signup_metadata jsonb DEFAULT '{}'::jsonb,
    last_digest_sent_at timestamp(6) without time zone,
    first_name_extracted character varying,
    blocked_at timestamp(6) without time zone,
    blocked_by_id bigint,
    discovered_via character varying,
    discovered_at timestamp(6) without time zone,
    force_password_reset boolean DEFAULT false NOT NULL,
    comment_notifications boolean DEFAULT true NOT NULL,
    date_of_birth date,
    comments_require_approval boolean DEFAULT false NOT NULL,
    registration_ip character varying,
    last_sign_in_ip character varying,
    sign_in_count integer DEFAULT 0 NOT NULL,
    last_sign_in_at timestamp(6) without time zone,
    profile_embedding public.vector(1536),
    event_notifications boolean DEFAULT true NOT NULL,
    contributing_writer boolean DEFAULT false NOT NULL,
    name_flagged boolean DEFAULT false NOT NULL,
    name_flag_reason character varying,
    name_flagged_at timestamp(6) without time zone,
    merged_into_id bigint,
    merged_at timestamp(6) without time zone,
    elected_official boolean DEFAULT false NOT NULL,
    elected_official_description text,
    ocd_ids text[] DEFAULT '{}'::text[]
);


--
-- Name: users_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.users_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: users_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.users_id_seq OWNED BY public.users.id;


--
-- Name: versions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.versions (
    id bigint NOT NULL,
    item_type character varying NOT NULL,
    item_id bigint NOT NULL,
    event character varying NOT NULL,
    whodunnit character varying,
    object jsonb,
    object_changes jsonb,
    created_at timestamp(6) without time zone
);


--
-- Name: versions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.versions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: versions_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.versions_id_seq OWNED BY public.versions.id;


--
-- Name: video_gen_sources; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.video_gen_sources (
    id bigint NOT NULL,
    video_gen_id bigint NOT NULL,
    content_media_id bigint NOT NULL,
    content_source_id bigint,
    role character varying DEFAULT 'input'::character varying NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: video_gen_sources_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.video_gen_sources_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: video_gen_sources_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.video_gen_sources_id_seq OWNED BY public.video_gen_sources.id;


--
-- Name: video_gens; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.video_gens (
    id bigint NOT NULL,
    topic character varying NOT NULL,
    instructions text NOT NULL,
    source_urls text[] DEFAULT '{}'::text[],
    created_by_id bigint NOT NULL,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    use_rough_cut boolean DEFAULT false NOT NULL,
    use_captions boolean DEFAULT false NOT NULL,
    research_output jsonb DEFAULT '{}'::jsonb,
    video_script jsonb DEFAULT '{}'::jsonb,
    script_prompt text,
    mosaic_agent_id character varying,
    mosaic_run_id character varying,
    mosaic_metadata jsonb DEFAULT '{}'::jsonb,
    review_status character varying DEFAULT 'pending'::character varying NOT NULL,
    reviewed_by_id bigint,
    reviewed_at timestamp(6) without time zone,
    last_error text,
    error_count integer DEFAULT 0 NOT NULL,
    async_job_type character varying,
    async_job_started_at timestamp(6) without time zone,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    x_post_id bigint,
    post_id bigint
);


--
-- Name: video_gens_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.video_gens_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: video_gens_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.video_gens_id_seq OWNED BY public.video_gens.id;


--
-- Name: voice_lab_runs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.voice_lab_runs (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    writing_voice_id bigint NOT NULL,
    writing_context_id bigint,
    content_bundle_id bigint,
    concept text,
    model_tier character varying NOT NULL,
    output_title character varying,
    output_body text,
    scores jsonb DEFAULT '{}'::jsonb,
    generation_time_ms integer,
    token_count integer,
    estimated_cost numeric(8,4),
    model_id character varying,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    run_type character varying DEFAULT 'sample'::character varying NOT NULL,
    channel character varying DEFAULT 'post'::character varying NOT NULL,
    target_user_id bigint,
    eval_suite character varying,
    eval_tier character varying,
    eval_label character varying,
    generation_prompt text,
    generation_response text,
    error_message text,
    started_at timestamp without time zone,
    completed_at timestamp without time zone
);


--
-- Name: voice_lab_runs_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.voice_lab_runs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: voice_lab_runs_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.voice_lab_runs_id_seq OWNED BY public.voice_lab_runs.id;


--
-- Name: writers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.writers (
    id bigint NOT NULL,
    name character varying NOT NULL,
    canonical_name character varying NOT NULL,
    slug character varying NOT NULL,
    publication_id bigint,
    bio text,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: writers_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.writers_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: writers_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.writers_id_seq OWNED BY public.writers.id;


--
-- Name: writing_contexts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.writing_contexts (
    id bigint NOT NULL,
    user_id bigint,
    writing_voice_id bigint,
    cloned_from_id bigint,
    name character varying NOT NULL,
    slug character varying NOT NULL,
    description text,
    context_profile jsonb DEFAULT '{}'::jsonb,
    context_instructions text,
    is_global boolean DEFAULT false NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);


--
-- Name: writing_contexts_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.writing_contexts_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: writing_contexts_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.writing_contexts_id_seq OWNED BY public.writing_contexts.id;


--
-- Name: writing_voices; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.writing_voices (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    name character varying NOT NULL,
    is_primary boolean DEFAULT false NOT NULL,
    status character varying DEFAULT 'draft'::character varying NOT NULL,
    voice_dna jsonb DEFAULT '{}'::jsonb,
    channel_voices jsonb DEFAULT '{}'::jsonb,
    banned_phrases jsonb DEFAULT '[]'::jsonb,
    banned_vocabulary jsonb DEFAULT '[]'::jsonb,
    vocabulary_rules jsonb DEFAULT '{}'::jsonb,
    voice_trait_schema jsonb DEFAULT '{}'::jsonb,
    edge_case_guidance text,
    extraction_bundle_id bigint,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    writer_name character varying,
    writer_aliases jsonb DEFAULT '[]'::jsonb,
    writer_x_username character varying,
    synthesis_instructions text,
    discovery_status character varying,
    discovery_results jsonb
);


--
-- Name: writing_voices_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.writing_voices_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: writing_voices_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.writing_voices_id_seq OWNED BY public.writing_voices.id;


--
-- Name: x_accounts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.x_accounts (
    id bigint NOT NULL,
    active boolean DEFAULT true,
    created_at timestamp(6) without time zone NOT NULL,
    display_name character varying,
    is_garry boolean DEFAULT false,
    last_synced_at timestamp(6) without time zone,
    last_tweet_id character varying,
    metadata jsonb DEFAULT '{}'::jsonb,
    organization_id bigint,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id character varying,
    username character varying NOT NULL,
    writer_id bigint
);


--
-- Name: x_accounts_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.x_accounts_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: x_accounts_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.x_accounts_id_seq OWNED BY public.x_accounts.id;


--
-- Name: x_posts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.x_posts (
    id bigint NOT NULL,
    author_id character varying,
    author_username character varying NOT NULL,
    bundle_created_at timestamp(6) without time zone,
    classification_category character varying,
    classification_confidence character varying,
    classification_reasoning text,
    classified_at timestamp(6) without time zone,
    content_bundle_id bigint,
    content_source_id bigint,
    conversation_id character varying,
    created_at timestamp(6) without time zone NOT NULL,
    garrylist_worthy boolean,
    in_reply_to_id bigint,
    post_generated_at timestamp(6) without time zone,
    post_id bigint,
    quoted_id bigint,
    raw_api_response jsonb DEFAULT '{}'::jsonb NOT NULL,
    reposted_id bigint,
    text text NOT NULL,
    tweet_id character varying NOT NULL,
    tweeted_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    x_account_id bigint,
    channel_id bigint,
    processing_step character varying DEFAULT 'pending'::character varying,
    processing_error text,
    processing_attempted_at timestamp(6) without time zone,
    degraded_reason character varying,
    degraded_details jsonb DEFAULT '{}'::jsonb,
    can_retry boolean DEFAULT false,
    metrics jsonb DEFAULT '{}'::jsonb NOT NULL
);


--
-- Name: x_posts_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.x_posts_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: x_posts_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.x_posts_id_seq OWNED BY public.x_posts.id;


--
-- Name: x_threads; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.x_threads (
    id bigint NOT NULL,
    post_id bigint NOT NULL,
    created_by_id bigint NOT NULL,
    tweets jsonb DEFAULT '[]'::jsonb NOT NULL,
    status character varying DEFAULT 'draft'::character varying NOT NULL,
    scheduled_at timestamp(6) without time zone,
    posted_at timestamp(6) without time zone,
    direction text,
    generation_prompt text,
    generation_response text,
    generation_status character varying,
    generated_at timestamp(6) without time zone,
    last_error text,
    error_count integer DEFAULT 0 NOT NULL,
    last_attempted_at timestamp(6) without time zone,
    root_tweet_id character varying,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    atoms jsonb DEFAULT '[]'::jsonb,
    tool_call_log jsonb DEFAULT '{}'::jsonb,
    posted_by_id bigint,
    auto_approve_post boolean DEFAULT false,
    generation_started_at timestamp(6) without time zone,
    post_to_org boolean DEFAULT false,
    org_root_tweet_id character varying,
    org_posted_at timestamp(6) without time zone,
    org_status character varying,
    org_last_error text,
    source_content_hash character varying,
    posting_mode character varying DEFAULT 'auto'::character varying NOT NULL,
    target_account character varying DEFAULT 'personal'::character varying NOT NULL,
    alt_tweets jsonb,
    max_tweet_chars integer,
    target_tweet_count integer,
    writing_voice_id bigint
);


--
-- Name: x_threads_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.x_threads_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: x_threads_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.x_threads_id_seq OWNED BY public.x_threads.id;


--
-- Name: action_group_memberships id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.action_group_memberships ALTER COLUMN id SET DEFAULT nextval('public.action_group_memberships_id_seq'::regclass);


--
-- Name: action_groups id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.action_groups ALTER COLUMN id SET DEFAULT nextval('public.action_groups_id_seq'::regclass);


--
-- Name: action_text_rich_texts id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.action_text_rich_texts ALTER COLUMN id SET DEFAULT nextval('public.action_text_rich_texts_id_seq'::regclass);


--
-- Name: active_storage_attachments id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.active_storage_attachments ALTER COLUMN id SET DEFAULT nextval('public.active_storage_attachments_id_seq'::regclass);


--
-- Name: active_storage_blobs id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.active_storage_blobs ALTER COLUMN id SET DEFAULT nextval('public.active_storage_blobs_id_seq'::regclass);


--
-- Name: active_storage_variant_records id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.active_storage_variant_records ALTER COLUMN id SET DEFAULT nextval('public.active_storage_variant_records_id_seq'::regclass);


--
-- Name: admin_audit_events id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.admin_audit_events ALTER COLUMN id SET DEFAULT nextval('public.admin_audit_events_id_seq'::regclass);


--
-- Name: api_usage_logs id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_usage_logs ALTER COLUMN id SET DEFAULT nextval('public.api_usage_logs_id_seq'::regclass);


--
-- Name: applicant_screenings id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.applicant_screenings ALTER COLUMN id SET DEFAULT nextval('public.applicant_screenings_id_seq'::regclass);


--
-- Name: article_analyses id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.article_analyses ALTER COLUMN id SET DEFAULT nextval('public.article_analyses_id_seq'::regclass);


--
-- Name: article_crawls id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.article_crawls ALTER COLUMN id SET DEFAULT nextval('public.article_crawls_id_seq'::regclass);


--
-- Name: article_entity_mentions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.article_entity_mentions ALTER COLUMN id SET DEFAULT nextval('public.article_entity_mentions_id_seq'::regclass);


--
-- Name: article_figure_mentions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.article_figure_mentions ALTER COLUMN id SET DEFAULT nextval('public.article_figure_mentions_id_seq'::regclass);


--
-- Name: article_ideas id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.article_ideas ALTER COLUMN id SET DEFAULT nextval('public.article_ideas_id_seq'::regclass);


--
-- Name: article_views id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.article_views ALTER COLUMN id SET DEFAULT nextval('public.article_views_id_seq'::regclass);


--
-- Name: ballot_measures id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ballot_measures ALTER COLUMN id SET DEFAULT nextval('public.ballot_measures_id_seq'::regclass);


--
-- Name: ballotpedia_imports id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ballotpedia_imports ALTER COLUMN id SET DEFAULT nextval('public.ballotpedia_imports_id_seq'::regclass);


--
-- Name: block_list_matches id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.block_list_matches ALTER COLUMN id SET DEFAULT nextval('public.block_list_matches_id_seq'::regclass);


--
-- Name: blocked_accounts id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.blocked_accounts ALTER COLUMN id SET DEFAULT nextval('public.blocked_accounts_id_seq'::regclass);


--
-- Name: bookmark_folder_notifiers id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bookmark_folder_notifiers ALTER COLUMN id SET DEFAULT nextval('public.bookmark_folder_notifiers_id_seq'::regclass);


--
-- Name: bookmark_folders id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bookmark_folders ALTER COLUMN id SET DEFAULT nextval('public.bookmark_folders_id_seq'::regclass);


--
-- Name: bundle_merge_candidates id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bundle_merge_candidates ALTER COLUMN id SET DEFAULT nextval('public.bundle_merge_candidates_id_seq'::regclass);


--
-- Name: bundle_merge_groups id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bundle_merge_groups ALTER COLUMN id SET DEFAULT nextval('public.bundle_merge_groups_id_seq'::regclass);


--
-- Name: candidacies id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.candidacies ALTER COLUMN id SET DEFAULT nextval('public.candidacies_id_seq'::regclass);


--
-- Name: candidates id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.candidates ALTER COLUMN id SET DEFAULT nextval('public.candidates_id_seq'::regclass);


--
-- Name: captain_api_logs id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.captain_api_logs ALTER COLUMN id SET DEFAULT nextval('public.captain_api_logs_id_seq'::regclass);


--
-- Name: channels id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.channels ALTER COLUMN id SET DEFAULT nextval('public.channels_id_seq'::regclass);


--
-- Name: chat_conversations id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.chat_conversations ALTER COLUMN id SET DEFAULT nextval('public.chat_conversations_id_seq'::regclass);


--
-- Name: chat_messages id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.chat_messages ALTER COLUMN id SET DEFAULT nextval('public.chat_messages_id_seq'::regclass);


--
-- Name: comment_subscriptions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.comment_subscriptions ALTER COLUMN id SET DEFAULT nextval('public.comment_subscriptions_id_seq'::regclass);


--
-- Name: comments id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.comments ALTER COLUMN id SET DEFAULT nextval('public.comments_id_seq'::regclass);


--
-- Name: content_bundle_items id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.content_bundle_items ALTER COLUMN id SET DEFAULT nextval('public.content_bundle_items_id_seq'::regclass);


--
-- Name: content_bundles id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.content_bundles ALTER COLUMN id SET DEFAULT nextval('public.content_bundles_id_seq'::regclass);


--
-- Name: content_chunks id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.content_chunks ALTER COLUMN id SET DEFAULT nextval('public.content_chunks_id_seq'::regclass);


--
-- Name: content_media id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.content_media ALTER COLUMN id SET DEFAULT nextval('public.content_media_id_seq'::regclass);


--
-- Name: content_sources id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.content_sources ALTER COLUMN id SET DEFAULT nextval('public.content_sources_id_seq'::regclass);


--
-- Name: crawl_runs id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crawl_runs ALTER COLUMN id SET DEFAULT nextval('public.crawl_runs_id_seq'::regclass);


--
-- Name: cron_logs id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.cron_logs ALTER COLUMN id SET DEFAULT nextval('public.cron_logs_id_seq'::regclass);


--
-- Name: dedup_merge_logs id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dedup_merge_logs ALTER COLUMN id SET DEFAULT nextval('public.dedup_merge_logs_id_seq'::regclass);


--
-- Name: device_blocks id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.device_blocks ALTER COLUMN id SET DEFAULT nextval('public.device_blocks_id_seq'::regclass);


--
-- Name: device_fingerprints id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.device_fingerprints ALTER COLUMN id SET DEFAULT nextval('public.device_fingerprints_id_seq'::regclass);


--
-- Name: device_sightings id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.device_sightings ALTER COLUMN id SET DEFAULT nextval('public.device_sightings_id_seq'::regclass);


--
-- Name: digest_runs id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.digest_runs ALTER COLUMN id SET DEFAULT nextval('public.digest_runs_id_seq'::regclass);


--
-- Name: discovery_sources id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_sources ALTER COLUMN id SET DEFAULT nextval('public.discovery_sources_id_seq'::regclass);


--
-- Name: districts id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.districts ALTER COLUMN id SET DEFAULT nextval('public.districts_id_seq'::regclass);


--
-- Name: draft_comments id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.draft_comments ALTER COLUMN id SET DEFAULT nextval('public.draft_comments_id_seq'::regclass);


--
-- Name: elections id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.elections ALTER COLUMN id SET DEFAULT nextval('public.elections_id_seq'::regclass);


--
-- Name: email_attachments id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.email_attachments ALTER COLUMN id SET DEFAULT nextval('public.email_attachments_id_seq'::regclass);


--
-- Name: email_events id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.email_events ALTER COLUMN id SET DEFAULT nextval('public.email_events_id_seq'::regclass);


--
-- Name: enrichment_runs id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.enrichment_runs ALTER COLUMN id SET DEFAULT nextval('public.enrichment_runs_id_seq'::regclass);


--
-- Name: entities id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.entities ALTER COLUMN id SET DEFAULT nextval('public.entities_id_seq'::regclass);


--
-- Name: event_email_runs id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_email_runs ALTER COLUMN id SET DEFAULT nextval('public.event_email_runs_id_seq'::regclass);


--
-- Name: event_invitations id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_invitations ALTER COLUMN id SET DEFAULT nextval('public.event_invitations_id_seq'::regclass);


--
-- Name: event_meeting_emails id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_meeting_emails ALTER COLUMN id SET DEFAULT nextval('public.event_meeting_emails_id_seq'::regclass);


--
-- Name: event_meeting_groups id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_meeting_groups ALTER COLUMN id SET DEFAULT nextval('public.event_meeting_groups_id_seq'::regclass);


--
-- Name: events id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.events ALTER COLUMN id SET DEFAULT nextval('public.events_id_seq'::regclass);


--
-- Name: feature_flags id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.feature_flags ALTER COLUMN id SET DEFAULT nextval('public.feature_flags_id_seq'::regclass);


--
-- Name: figures id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.figures ALTER COLUMN id SET DEFAULT nextval('public.figures_id_seq'::regclass);


--
-- Name: follow_ups id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.follow_ups ALTER COLUMN id SET DEFAULT nextval('public.follow_ups_id_seq'::regclass);


--
-- Name: funnel_snapshots id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.funnel_snapshots ALTER COLUMN id SET DEFAULT nextval('public.funnel_snapshots_id_seq'::regclass);


--
-- Name: highlight_sets id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.highlight_sets ALTER COLUMN id SET DEFAULT nextval('public.highlight_sets_id_seq'::regclass);


--
-- Name: identity_blocks id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.identity_blocks ALTER COLUMN id SET DEFAULT nextval('public.identity_blocks_id_seq'::regclass);


--
-- Name: incumbents id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incumbents ALTER COLUMN id SET DEFAULT nextval('public.incumbents_id_seq'::regclass);


--
-- Name: ingest_logs id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ingest_logs ALTER COLUMN id SET DEFAULT nextval('public.ingest_logs_id_seq'::regclass);


--
-- Name: ip_blocks id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ip_blocks ALTER COLUMN id SET DEFAULT nextval('public.ip_blocks_id_seq'::regclass);


--
-- Name: jurisdictions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.jurisdictions ALTER COLUMN id SET DEFAULT nextval('public.jurisdictions_id_seq'::regclass);


--
-- Name: link_clicks id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.link_clicks ALTER COLUMN id SET DEFAULT nextval('public.link_clicks_id_seq'::regclass);


--
-- Name: linked_emails id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.linked_emails ALTER COLUMN id SET DEFAULT nextval('public.linked_emails_id_seq'::regclass);


--
-- Name: login_events id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.login_events ALTER COLUMN id SET DEFAULT nextval('public.login_events_id_seq'::regclass);


--
-- Name: meeting_agenda_item_interests id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_agenda_item_interests ALTER COLUMN id SET DEFAULT nextval('public.meeting_agenda_item_interests_id_seq'::regclass);


--
-- Name: meeting_agenda_items id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_agenda_items ALTER COLUMN id SET DEFAULT nextval('public.meeting_agenda_items_id_seq'::regclass);


--
-- Name: meeting_broadcasts id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_broadcasts ALTER COLUMN id SET DEFAULT nextval('public.meeting_broadcasts_id_seq'::regclass);


--
-- Name: meeting_chat_messages id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_chat_messages ALTER COLUMN id SET DEFAULT nextval('public.meeting_chat_messages_id_seq'::regclass);


--
-- Name: meeting_events id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_events ALTER COLUMN id SET DEFAULT nextval('public.meeting_events_id_seq'::regclass);


--
-- Name: meeting_participants id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_participants ALTER COLUMN id SET DEFAULT nextval('public.meeting_participants_id_seq'::regclass);


--
-- Name: meeting_vote_tallies id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_vote_tallies ALTER COLUMN id SET DEFAULT nextval('public.meeting_vote_tallies_id_seq'::regclass);


--
-- Name: meetings id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meetings ALTER COLUMN id SET DEFAULT nextval('public.meetings_id_seq'::regclass);


--
-- Name: memberships id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.memberships ALTER COLUMN id SET DEFAULT nextval('public.memberships_id_seq'::regclass);


--
-- Name: news_scan_articles id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.news_scan_articles ALTER COLUMN id SET DEFAULT nextval('public.news_scan_articles_id_seq'::regclass);


--
-- Name: news_scan_clusters id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.news_scan_clusters ALTER COLUMN id SET DEFAULT nextval('public.news_scan_clusters_id_seq'::regclass);


--
-- Name: news_scans id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.news_scans ALTER COLUMN id SET DEFAULT nextval('public.news_scans_id_seq'::regclass);


--
-- Name: newsroom_memberships id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.newsroom_memberships ALTER COLUMN id SET DEFAULT nextval('public.newsroom_memberships_id_seq'::regclass);


--
-- Name: newsrooms id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.newsrooms ALTER COLUMN id SET DEFAULT nextval('public.newsrooms_id_seq'::regclass);


--
-- Name: offices id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offices ALTER COLUMN id SET DEFAULT nextval('public.offices_id_seq'::regclass);


--
-- Name: organizations id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organizations ALTER COLUMN id SET DEFAULT nextval('public.organizations_id_seq'::regclass);


--
-- Name: page_positions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.page_positions ALTER COLUMN id SET DEFAULT nextval('public.page_positions_id_seq'::regclass);


--
-- Name: pdf_hosted_files id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pdf_hosted_files ALTER COLUMN id SET DEFAULT nextval('public.pdf_hosted_files_id_seq'::regclass);


--
-- Name: people id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.people ALTER COLUMN id SET DEFAULT nextval('public.people_id_seq'::regclass);


--
-- Name: permaslugs id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.permaslugs ALTER COLUMN id SET DEFAULT nextval('public.permaslugs_id_seq'::regclass);


--
-- Name: post_authors id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.post_authors ALTER COLUMN id SET DEFAULT nextval('public.post_authors_id_seq'::regclass);


--
-- Name: post_bundle_associations id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.post_bundle_associations ALTER COLUMN id SET DEFAULT nextval('public.post_bundle_associations_id_seq'::regclass);


--
-- Name: post_classifications id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.post_classifications ALTER COLUMN id SET DEFAULT nextval('public.post_classifications_id_seq'::regclass);


--
-- Name: post_notes id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.post_notes ALTER COLUMN id SET DEFAULT nextval('public.post_notes_id_seq'::regclass);


--
-- Name: post_versions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.post_versions ALTER COLUMN id SET DEFAULT nextval('public.post_versions_id_seq'::regclass);


--
-- Name: posts id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.posts ALTER COLUMN id SET DEFAULT nextval('public.posts_id_seq'::regclass);


--
-- Name: processing_outcomes id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.processing_outcomes ALTER COLUMN id SET DEFAULT nextval('public.processing_outcomes_id_seq'::regclass);


--
-- Name: processing_runs id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.processing_runs ALTER COLUMN id SET DEFAULT nextval('public.processing_runs_id_seq'::regclass);


--
-- Name: publication_insights id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.publication_insights ALTER COLUMN id SET DEFAULT nextval('public.publication_insights_id_seq'::regclass);


--
-- Name: publications id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.publications ALTER COLUMN id SET DEFAULT nextval('public.publications_id_seq'::regclass);


--
-- Name: race_change_alerts id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.race_change_alerts ALTER COLUMN id SET DEFAULT nextval('public.race_change_alerts_id_seq'::regclass);


--
-- Name: races id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.races ALTER COLUMN id SET DEFAULT nextval('public.races_id_seq'::regclass);


--
-- Name: retention_snapshots id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.retention_snapshots ALTER COLUMN id SET DEFAULT nextval('public.retention_snapshots_id_seq'::regclass);


--
-- Name: sessions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions ALTER COLUMN id SET DEFAULT nextval('public.sessions_id_seq'::regclass);


--
-- Name: short_links id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.short_links ALTER COLUMN id SET DEFAULT nextval('public.short_links_id_seq'::regclass);


--
-- Name: social_connections id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.social_connections ALTER COLUMN id SET DEFAULT nextval('public.social_connections_id_seq'::regclass);


--
-- Name: solid_cable_messages id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.solid_cable_messages ALTER COLUMN id SET DEFAULT nextval('public.solid_cable_messages_id_seq'::regclass);


--
-- Name: spam_tests id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.spam_tests ALTER COLUMN id SET DEFAULT nextval('public.spam_tests_id_seq'::regclass);


--
-- Name: stories id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stories ALTER COLUMN id SET DEFAULT nextval('public.stories_id_seq'::regclass);


--
-- Name: story_channels id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.story_channels ALTER COLUMN id SET DEFAULT nextval('public.story_channels_id_seq'::regclass);


--
-- Name: story_posts id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.story_posts ALTER COLUMN id SET DEFAULT nextval('public.story_posts_id_seq'::regclass);


--
-- Name: stripe_payments id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stripe_payments ALTER COLUMN id SET DEFAULT nextval('public.stripe_payments_id_seq'::regclass);


--
-- Name: takedown_hashes id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.takedown_hashes ALTER COLUMN id SET DEFAULT nextval('public.takedown_hashes_id_seq'::regclass);


--
-- Name: team_members id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.team_members ALTER COLUMN id SET DEFAULT nextval('public.team_members_id_seq'::regclass);


--
-- Name: tweet_links id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tweet_links ALTER COLUMN id SET DEFAULT nextval('public.tweet_links_id_seq'::regclass);


--
-- Name: user_channel_preferences id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_channel_preferences ALTER COLUMN id SET DEFAULT nextval('public.user_channel_preferences_id_seq'::regclass);


--
-- Name: user_emails id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_emails ALTER COLUMN id SET DEFAULT nextval('public.user_emails_id_seq'::regclass);


--
-- Name: user_memories id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_memories ALTER COLUMN id SET DEFAULT nextval('public.user_memories_id_seq'::regclass);


--
-- Name: user_notes id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_notes ALTER COLUMN id SET DEFAULT nextval('public.user_notes_id_seq'::regclass);


--
-- Name: user_organization_matches id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_organization_matches ALTER COLUMN id SET DEFAULT nextval('public.user_organization_matches_id_seq'::regclass);


--
-- Name: user_political_profiles id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_political_profiles ALTER COLUMN id SET DEFAULT nextval('public.user_political_profiles_id_seq'::regclass);


--
-- Name: user_replies id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_replies ALTER COLUMN id SET DEFAULT nextval('public.user_replies_id_seq'::regclass);


--
-- Name: users id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users ALTER COLUMN id SET DEFAULT nextval('public.users_id_seq'::regclass);


--
-- Name: versions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.versions ALTER COLUMN id SET DEFAULT nextval('public.versions_id_seq'::regclass);


--
-- Name: video_gen_sources id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.video_gen_sources ALTER COLUMN id SET DEFAULT nextval('public.video_gen_sources_id_seq'::regclass);


--
-- Name: video_gens id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.video_gens ALTER COLUMN id SET DEFAULT nextval('public.video_gens_id_seq'::regclass);


--
-- Name: voice_lab_runs id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.voice_lab_runs ALTER COLUMN id SET DEFAULT nextval('public.voice_lab_runs_id_seq'::regclass);


--
-- Name: writers id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.writers ALTER COLUMN id SET DEFAULT nextval('public.writers_id_seq'::regclass);


--
-- Name: writing_contexts id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.writing_contexts ALTER COLUMN id SET DEFAULT nextval('public.writing_contexts_id_seq'::regclass);


--
-- Name: writing_voices id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.writing_voices ALTER COLUMN id SET DEFAULT nextval('public.writing_voices_id_seq'::regclass);


--
-- Name: x_accounts id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.x_accounts ALTER COLUMN id SET DEFAULT nextval('public.x_accounts_id_seq'::regclass);


--
-- Name: x_posts id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.x_posts ALTER COLUMN id SET DEFAULT nextval('public.x_posts_id_seq'::regclass);


--
-- Name: x_threads id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.x_threads ALTER COLUMN id SET DEFAULT nextval('public.x_threads_id_seq'::regclass);


--
-- Name: action_group_memberships action_group_memberships_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.action_group_memberships
    ADD CONSTRAINT action_group_memberships_pkey PRIMARY KEY (id);


--
-- Name: action_groups action_groups_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.action_groups
    ADD CONSTRAINT action_groups_pkey PRIMARY KEY (id);


--
-- Name: action_text_rich_texts action_text_rich_texts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.action_text_rich_texts
    ADD CONSTRAINT action_text_rich_texts_pkey PRIMARY KEY (id);


--
-- Name: active_storage_attachments active_storage_attachments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.active_storage_attachments
    ADD CONSTRAINT active_storage_attachments_pkey PRIMARY KEY (id);


--
-- Name: active_storage_blobs active_storage_blobs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.active_storage_blobs
    ADD CONSTRAINT active_storage_blobs_pkey PRIMARY KEY (id);


--
-- Name: active_storage_variant_records active_storage_variant_records_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.active_storage_variant_records
    ADD CONSTRAINT active_storage_variant_records_pkey PRIMARY KEY (id);


--
-- Name: admin_audit_events admin_audit_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.admin_audit_events
    ADD CONSTRAINT admin_audit_events_pkey PRIMARY KEY (id);


--
-- Name: api_usage_logs api_usage_logs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_usage_logs
    ADD CONSTRAINT api_usage_logs_pkey PRIMARY KEY (id);


--
-- Name: applicant_screenings applicant_screenings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.applicant_screenings
    ADD CONSTRAINT applicant_screenings_pkey PRIMARY KEY (id);


--
-- Name: ar_internal_metadata ar_internal_metadata_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ar_internal_metadata
    ADD CONSTRAINT ar_internal_metadata_pkey PRIMARY KEY (key);


--
-- Name: article_analyses article_analyses_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.article_analyses
    ADD CONSTRAINT article_analyses_pkey PRIMARY KEY (id);


--
-- Name: article_crawls article_crawls_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.article_crawls
    ADD CONSTRAINT article_crawls_pkey PRIMARY KEY (id);


--
-- Name: article_entity_mentions article_entity_mentions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.article_entity_mentions
    ADD CONSTRAINT article_entity_mentions_pkey PRIMARY KEY (id);


--
-- Name: article_figure_mentions article_figure_mentions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.article_figure_mentions
    ADD CONSTRAINT article_figure_mentions_pkey PRIMARY KEY (id);


--
-- Name: article_ideas article_ideas_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.article_ideas
    ADD CONSTRAINT article_ideas_pkey PRIMARY KEY (id);


--
-- Name: article_views article_views_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.article_views
    ADD CONSTRAINT article_views_pkey PRIMARY KEY (id);


--
-- Name: ballot_measures ballot_measures_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ballot_measures
    ADD CONSTRAINT ballot_measures_pkey PRIMARY KEY (id);


--
-- Name: ballotpedia_imports ballotpedia_imports_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ballotpedia_imports
    ADD CONSTRAINT ballotpedia_imports_pkey PRIMARY KEY (id);


--
-- Name: block_list_matches block_list_matches_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.block_list_matches
    ADD CONSTRAINT block_list_matches_pkey PRIMARY KEY (id);


--
-- Name: blocked_accounts blocked_accounts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.blocked_accounts
    ADD CONSTRAINT blocked_accounts_pkey PRIMARY KEY (id);


--
-- Name: bookmark_folder_notifiers bookmark_folder_notifiers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bookmark_folder_notifiers
    ADD CONSTRAINT bookmark_folder_notifiers_pkey PRIMARY KEY (id);


--
-- Name: bookmark_folders bookmark_folders_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bookmark_folders
    ADD CONSTRAINT bookmark_folders_pkey PRIMARY KEY (id);


--
-- Name: bundle_merge_candidates bundle_merge_candidates_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bundle_merge_candidates
    ADD CONSTRAINT bundle_merge_candidates_pkey PRIMARY KEY (id);


--
-- Name: bundle_merge_groups bundle_merge_groups_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bundle_merge_groups
    ADD CONSTRAINT bundle_merge_groups_pkey PRIMARY KEY (id);


--
-- Name: candidacies candidacies_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.candidacies
    ADD CONSTRAINT candidacies_pkey PRIMARY KEY (id);


--
-- Name: candidates candidates_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.candidates
    ADD CONSTRAINT candidates_pkey PRIMARY KEY (id);


--
-- Name: captain_api_logs captain_api_logs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.captain_api_logs
    ADD CONSTRAINT captain_api_logs_pkey PRIMARY KEY (id);


--
-- Name: channels channels_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.channels
    ADD CONSTRAINT channels_pkey PRIMARY KEY (id);


--
-- Name: chat_conversations chat_conversations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.chat_conversations
    ADD CONSTRAINT chat_conversations_pkey PRIMARY KEY (id);


--
-- Name: chat_messages chat_messages_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.chat_messages
    ADD CONSTRAINT chat_messages_pkey PRIMARY KEY (id);


--
-- Name: comment_subscriptions comment_subscriptions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.comment_subscriptions
    ADD CONSTRAINT comment_subscriptions_pkey PRIMARY KEY (id);


--
-- Name: comments comments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.comments
    ADD CONSTRAINT comments_pkey PRIMARY KEY (id);


--
-- Name: content_bundle_items content_bundle_items_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.content_bundle_items
    ADD CONSTRAINT content_bundle_items_pkey PRIMARY KEY (id);


--
-- Name: content_bundles content_bundles_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.content_bundles
    ADD CONSTRAINT content_bundles_pkey PRIMARY KEY (id);


--
-- Name: content_chunks content_chunks_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.content_chunks
    ADD CONSTRAINT content_chunks_pkey PRIMARY KEY (id);


--
-- Name: content_media content_media_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.content_media
    ADD CONSTRAINT content_media_pkey PRIMARY KEY (id);


--
-- Name: content_sources content_sources_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.content_sources
    ADD CONSTRAINT content_sources_pkey PRIMARY KEY (id);


--
-- Name: crawl_runs crawl_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crawl_runs
    ADD CONSTRAINT crawl_runs_pkey PRIMARY KEY (id);


--
-- Name: cron_logs cron_logs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.cron_logs
    ADD CONSTRAINT cron_logs_pkey PRIMARY KEY (id);


--
-- Name: dedup_merge_logs dedup_merge_logs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dedup_merge_logs
    ADD CONSTRAINT dedup_merge_logs_pkey PRIMARY KEY (id);


--
-- Name: device_blocks device_blocks_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.device_blocks
    ADD CONSTRAINT device_blocks_pkey PRIMARY KEY (id);


--
-- Name: device_fingerprints device_fingerprints_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.device_fingerprints
    ADD CONSTRAINT device_fingerprints_pkey PRIMARY KEY (id);


--
-- Name: device_sightings device_sightings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.device_sightings
    ADD CONSTRAINT device_sightings_pkey PRIMARY KEY (id);


--
-- Name: digest_runs digest_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.digest_runs
    ADD CONSTRAINT digest_runs_pkey PRIMARY KEY (id);


--
-- Name: discovery_sources discovery_sources_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_sources
    ADD CONSTRAINT discovery_sources_pkey PRIMARY KEY (id);


--
-- Name: districts districts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.districts
    ADD CONSTRAINT districts_pkey PRIMARY KEY (id);


--
-- Name: draft_comments draft_comments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.draft_comments
    ADD CONSTRAINT draft_comments_pkey PRIMARY KEY (id);


--
-- Name: elections elections_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.elections
    ADD CONSTRAINT elections_pkey PRIMARY KEY (id);


--
-- Name: email_attachments email_attachments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.email_attachments
    ADD CONSTRAINT email_attachments_pkey PRIMARY KEY (id);


--
-- Name: email_events email_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.email_events
    ADD CONSTRAINT email_events_pkey PRIMARY KEY (id);


--
-- Name: enrichment_runs enrichment_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.enrichment_runs
    ADD CONSTRAINT enrichment_runs_pkey PRIMARY KEY (id);


--
-- Name: entities entities_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.entities
    ADD CONSTRAINT entities_pkey PRIMARY KEY (id);


--
-- Name: event_email_runs event_email_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_email_runs
    ADD CONSTRAINT event_email_runs_pkey PRIMARY KEY (id);


--
-- Name: event_invitations event_invitations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_invitations
    ADD CONSTRAINT event_invitations_pkey PRIMARY KEY (id);


--
-- Name: event_meeting_emails event_meeting_emails_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_meeting_emails
    ADD CONSTRAINT event_meeting_emails_pkey PRIMARY KEY (id);


--
-- Name: event_meeting_groups event_meeting_groups_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_meeting_groups
    ADD CONSTRAINT event_meeting_groups_pkey PRIMARY KEY (id);


--
-- Name: events events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.events
    ADD CONSTRAINT events_pkey PRIMARY KEY (id);


--
-- Name: feature_flags feature_flags_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.feature_flags
    ADD CONSTRAINT feature_flags_pkey PRIMARY KEY (id);


--
-- Name: figures figures_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.figures
    ADD CONSTRAINT figures_pkey PRIMARY KEY (id);


--
-- Name: follow_ups follow_ups_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.follow_ups
    ADD CONSTRAINT follow_ups_pkey PRIMARY KEY (id);


--
-- Name: funnel_snapshots funnel_snapshots_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.funnel_snapshots
    ADD CONSTRAINT funnel_snapshots_pkey PRIMARY KEY (id);


--
-- Name: highlight_sets highlight_sets_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.highlight_sets
    ADD CONSTRAINT highlight_sets_pkey PRIMARY KEY (id);


--
-- Name: identity_blocks identity_blocks_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.identity_blocks
    ADD CONSTRAINT identity_blocks_pkey PRIMARY KEY (id);


--
-- Name: incumbents incumbents_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incumbents
    ADD CONSTRAINT incumbents_pkey PRIMARY KEY (id);


--
-- Name: ingest_logs ingest_logs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ingest_logs
    ADD CONSTRAINT ingest_logs_pkey PRIMARY KEY (id);


--
-- Name: ip_blocks ip_blocks_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ip_blocks
    ADD CONSTRAINT ip_blocks_pkey PRIMARY KEY (id);


--
-- Name: jurisdictions jurisdictions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.jurisdictions
    ADD CONSTRAINT jurisdictions_pkey PRIMARY KEY (id);


--
-- Name: link_clicks link_clicks_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.link_clicks
    ADD CONSTRAINT link_clicks_pkey PRIMARY KEY (id);


--
-- Name: linked_emails linked_emails_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.linked_emails
    ADD CONSTRAINT linked_emails_pkey PRIMARY KEY (id);


--
-- Name: login_events login_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.login_events
    ADD CONSTRAINT login_events_pkey PRIMARY KEY (id);


--
-- Name: meeting_agenda_item_interests meeting_agenda_item_interests_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_agenda_item_interests
    ADD CONSTRAINT meeting_agenda_item_interests_pkey PRIMARY KEY (id);


--
-- Name: meeting_agenda_items meeting_agenda_items_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_agenda_items
    ADD CONSTRAINT meeting_agenda_items_pkey PRIMARY KEY (id);


--
-- Name: meeting_broadcasts meeting_broadcasts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_broadcasts
    ADD CONSTRAINT meeting_broadcasts_pkey PRIMARY KEY (id);


--
-- Name: meeting_chat_messages meeting_chat_messages_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_chat_messages
    ADD CONSTRAINT meeting_chat_messages_pkey PRIMARY KEY (id);


--
-- Name: meeting_events meeting_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_events
    ADD CONSTRAINT meeting_events_pkey PRIMARY KEY (id);


--
-- Name: meeting_participants meeting_participants_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_participants
    ADD CONSTRAINT meeting_participants_pkey PRIMARY KEY (id);


--
-- Name: meeting_vote_tallies meeting_vote_tallies_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_vote_tallies
    ADD CONSTRAINT meeting_vote_tallies_pkey PRIMARY KEY (id);


--
-- Name: meetings meetings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meetings
    ADD CONSTRAINT meetings_pkey PRIMARY KEY (id);


--
-- Name: memberships memberships_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.memberships
    ADD CONSTRAINT memberships_pkey PRIMARY KEY (id);


--
-- Name: news_scan_articles news_scan_articles_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.news_scan_articles
    ADD CONSTRAINT news_scan_articles_pkey PRIMARY KEY (id);


--
-- Name: news_scan_clusters news_scan_clusters_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.news_scan_clusters
    ADD CONSTRAINT news_scan_clusters_pkey PRIMARY KEY (id);


--
-- Name: news_scans news_scans_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.news_scans
    ADD CONSTRAINT news_scans_pkey PRIMARY KEY (id);


--
-- Name: newsroom_memberships newsroom_memberships_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.newsroom_memberships
    ADD CONSTRAINT newsroom_memberships_pkey PRIMARY KEY (id);


--
-- Name: newsrooms newsrooms_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.newsrooms
    ADD CONSTRAINT newsrooms_pkey PRIMARY KEY (id);


--
-- Name: offices offices_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offices
    ADD CONSTRAINT offices_pkey PRIMARY KEY (id);


--
-- Name: organizations organizations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organizations
    ADD CONSTRAINT organizations_pkey PRIMARY KEY (id);


--
-- Name: page_positions page_positions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.page_positions
    ADD CONSTRAINT page_positions_pkey PRIMARY KEY (id);


--
-- Name: pdf_hosted_files pdf_hosted_files_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pdf_hosted_files
    ADD CONSTRAINT pdf_hosted_files_pkey PRIMARY KEY (id);


--
-- Name: people people_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.people
    ADD CONSTRAINT people_pkey PRIMARY KEY (id);


--
-- Name: permaslugs permaslugs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.permaslugs
    ADD CONSTRAINT permaslugs_pkey PRIMARY KEY (id);


--
-- Name: post_authors post_authors_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.post_authors
    ADD CONSTRAINT post_authors_pkey PRIMARY KEY (id);


--
-- Name: post_bundle_associations post_bundle_associations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.post_bundle_associations
    ADD CONSTRAINT post_bundle_associations_pkey PRIMARY KEY (id);


--
-- Name: post_classifications post_classifications_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.post_classifications
    ADD CONSTRAINT post_classifications_pkey PRIMARY KEY (id);


--
-- Name: post_notes post_notes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.post_notes
    ADD CONSTRAINT post_notes_pkey PRIMARY KEY (id);


--
-- Name: post_versions post_versions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.post_versions
    ADD CONSTRAINT post_versions_pkey PRIMARY KEY (id);


--
-- Name: posts posts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.posts
    ADD CONSTRAINT posts_pkey PRIMARY KEY (id);


--
-- Name: processing_outcomes processing_outcomes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.processing_outcomes
    ADD CONSTRAINT processing_outcomes_pkey PRIMARY KEY (id);


--
-- Name: processing_runs processing_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.processing_runs
    ADD CONSTRAINT processing_runs_pkey PRIMARY KEY (id);


--
-- Name: publication_insights publication_insights_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.publication_insights
    ADD CONSTRAINT publication_insights_pkey PRIMARY KEY (id);


--
-- Name: publications publications_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.publications
    ADD CONSTRAINT publications_pkey PRIMARY KEY (id);


--
-- Name: race_change_alerts race_change_alerts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.race_change_alerts
    ADD CONSTRAINT race_change_alerts_pkey PRIMARY KEY (id);


--
-- Name: races races_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.races
    ADD CONSTRAINT races_pkey PRIMARY KEY (id);


--
-- Name: retention_snapshots retention_snapshots_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.retention_snapshots
    ADD CONSTRAINT retention_snapshots_pkey PRIMARY KEY (id);


--
-- Name: schema_migrations schema_migrations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.schema_migrations
    ADD CONSTRAINT schema_migrations_pkey PRIMARY KEY (version);


--
-- Name: sessions sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_pkey PRIMARY KEY (id);


--
-- Name: short_links short_links_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.short_links
    ADD CONSTRAINT short_links_pkey PRIMARY KEY (id);


--
-- Name: social_connections social_connections_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.social_connections
    ADD CONSTRAINT social_connections_pkey PRIMARY KEY (id);


--
-- Name: solid_cable_messages solid_cable_messages_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.solid_cable_messages
    ADD CONSTRAINT solid_cable_messages_pkey PRIMARY KEY (id);


--
-- Name: spam_tests spam_tests_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.spam_tests
    ADD CONSTRAINT spam_tests_pkey PRIMARY KEY (id);


--
-- Name: stories stories_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stories
    ADD CONSTRAINT stories_pkey PRIMARY KEY (id);


--
-- Name: story_channels story_channels_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.story_channels
    ADD CONSTRAINT story_channels_pkey PRIMARY KEY (id);


--
-- Name: story_posts story_posts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.story_posts
    ADD CONSTRAINT story_posts_pkey PRIMARY KEY (id);


--
-- Name: stripe_payments stripe_payments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stripe_payments
    ADD CONSTRAINT stripe_payments_pkey PRIMARY KEY (id);


--
-- Name: takedown_hashes takedown_hashes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.takedown_hashes
    ADD CONSTRAINT takedown_hashes_pkey PRIMARY KEY (id);


--
-- Name: team_members team_members_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.team_members
    ADD CONSTRAINT team_members_pkey PRIMARY KEY (id);


--
-- Name: tweet_links tweet_links_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tweet_links
    ADD CONSTRAINT tweet_links_pkey PRIMARY KEY (id);


--
-- Name: user_channel_preferences user_channel_preferences_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_channel_preferences
    ADD CONSTRAINT user_channel_preferences_pkey PRIMARY KEY (id);


--
-- Name: user_emails user_emails_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_emails
    ADD CONSTRAINT user_emails_pkey PRIMARY KEY (id);


--
-- Name: user_memories user_memories_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_memories
    ADD CONSTRAINT user_memories_pkey PRIMARY KEY (id);


--
-- Name: user_notes user_notes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_notes
    ADD CONSTRAINT user_notes_pkey PRIMARY KEY (id);


--
-- Name: user_organization_matches user_organization_matches_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_organization_matches
    ADD CONSTRAINT user_organization_matches_pkey PRIMARY KEY (id);


--
-- Name: user_political_profiles user_political_profiles_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_political_profiles
    ADD CONSTRAINT user_political_profiles_pkey PRIMARY KEY (id);


--
-- Name: user_replies user_replies_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_replies
    ADD CONSTRAINT user_replies_pkey PRIMARY KEY (id);


--
-- Name: users users_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);


--
-- Name: versions versions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.versions
    ADD CONSTRAINT versions_pkey PRIMARY KEY (id);


--
-- Name: video_gen_sources video_gen_sources_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.video_gen_sources
    ADD CONSTRAINT video_gen_sources_pkey PRIMARY KEY (id);


--
-- Name: video_gens video_gens_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.video_gens
    ADD CONSTRAINT video_gens_pkey PRIMARY KEY (id);


--
-- Name: voice_lab_runs voice_lab_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.voice_lab_runs
    ADD CONSTRAINT voice_lab_runs_pkey PRIMARY KEY (id);


--
-- Name: writers writers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.writers
    ADD CONSTRAINT writers_pkey PRIMARY KEY (id);


--
-- Name: writing_contexts writing_contexts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.writing_contexts
    ADD CONSTRAINT writing_contexts_pkey PRIMARY KEY (id);


--
-- Name: writing_voices writing_voices_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.writing_voices
    ADD CONSTRAINT writing_voices_pkey PRIMARY KEY (id);


--
-- Name: x_accounts x_accounts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.x_accounts
    ADD CONSTRAINT x_accounts_pkey PRIMARY KEY (id);


--
-- Name: x_posts x_posts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.x_posts
    ADD CONSTRAINT x_posts_pkey PRIMARY KEY (id);


--
-- Name: x_threads x_threads_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.x_threads
    ADD CONSTRAINT x_threads_pkey PRIMARY KEY (id);


--
-- Name: idx_agenda_item_interests_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_agenda_item_interests_unique ON public.meeting_agenda_item_interests USING btree (meeting_agenda_item_id, user_id);


--
-- Name: idx_article_entity_uniq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_article_entity_uniq ON public.article_entity_mentions USING btree (article_analysis_id, entity_id);


--
-- Name: idx_article_figure_uniq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_article_figure_uniq ON public.article_figure_mentions USING btree (article_analysis_id, figure_id);


--
-- Name: idx_ballot_measures_election_identifier; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_ballot_measures_election_identifier ON public.ballot_measures USING btree (election_id, identifier);


--
-- Name: idx_bundle_items_unique_source; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_bundle_items_unique_source ON public.content_bundle_items USING btree (content_bundle_id, content_source_id);


--
-- Name: idx_bundles_merge_candidates; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_bundles_merge_candidates ON public.content_bundles USING btree (merge_candidate_bundle_id) WHERE (merge_candidate_bundle_id IS NOT NULL);


--
-- Name: idx_content_bundles_embedding_hnsw; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_content_bundles_embedding_hnsw ON public.content_bundles USING hnsw (embedding public.vector_cosine_ops);


--
-- Name: idx_content_media_not_deleted; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_content_media_not_deleted ON public.content_media USING btree (deleted_at) WHERE (deleted_at IS NULL);


--
-- Name: idx_content_media_unique_source_url; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_content_media_unique_source_url ON public.content_media USING btree (content_source_id, original_url) WHERE ((deleted_at IS NULL) AND (original_url IS NOT NULL));


--
-- Name: idx_eligible_unclassified; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_eligible_unclassified ON public.x_posts USING btree (x_account_id, classified_at) WHERE (x_account_id IS NOT NULL);


--
-- Name: idx_email_events_bridge_idempotency; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_email_events_bridge_idempotency ON public.email_events USING btree (resend_email_id, user_id, event_type, ((payload ->> 'short_link_id'::text))) WHERE ((payload ->> 'source'::text) = 'gli_st_bridge'::text);


--
-- Name: idx_email_events_unique_webhook_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_email_events_unique_webhook_id ON public.email_events USING btree (webhook_id) WHERE (webhook_id IS NOT NULL);


--
-- Name: idx_merge_candidates_group_bundle; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_merge_candidates_group_bundle ON public.bundle_merge_candidates USING btree (bundle_merge_group_id, content_bundle_id);


--
-- Name: idx_on_bookmark_folder_id_user_id_3bcea85c1a; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_on_bookmark_folder_id_user_id_3bcea85c1a ON public.bookmark_folder_notifiers USING btree (bookmark_folder_id, user_id);


--
-- Name: idx_on_event_id_email_type_created_at_81828744ae; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_on_event_id_email_type_created_at_81828744ae ON public.event_email_runs USING btree (event_id, email_type, created_at);


--
-- Name: idx_post_bundle_assoc_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_post_bundle_assoc_unique ON public.post_bundle_associations USING btree (post_id, content_bundle_id);


--
-- Name: idx_post_class_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_post_class_unique ON public.post_classifications USING btree (post_id, channel_id);


--
-- Name: idx_posts_unique_bundle; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_posts_unique_bundle ON public.posts USING btree (content_bundle_id) WHERE (content_bundle_id IS NOT NULL);


--
-- Name: idx_race_change_alerts_pending_dedup; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_race_change_alerts_pending_dedup ON public.race_change_alerts USING btree (race_id, change_type, person_name) WHERE ((status)::text = 'pending'::text);


--
-- Name: idx_social_connections_active_provider_uid; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_social_connections_active_provider_uid ON public.social_connections USING btree (provider, uid) WHERE (disconnected_at IS NULL);


--
-- Name: idx_social_connections_active_user_provider; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_social_connections_active_user_provider ON public.social_connections USING btree (user_id, provider, COALESCE(organization_id, (0)::bigint)) WHERE (disconnected_at IS NULL);


--
-- Name: idx_social_connections_org_provider_active; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_social_connections_org_provider_active ON public.social_connections USING btree (organization_id, provider) WHERE ((disconnected_at IS NULL) AND (organization_id IS NOT NULL));


--
-- Name: idx_story_channels_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_story_channels_unique ON public.story_channels USING btree (story_id, channel_id);


--
-- Name: idx_story_posts_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_story_posts_unique ON public.story_posts USING btree (story_id, post_id);


--
-- Name: idx_user_emails_on_event_email_run_and_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_emails_on_event_email_run_and_status ON public.user_emails USING btree (event_email_run_id, status) WHERE (event_email_run_id IS NOT NULL);


--
-- Name: idx_user_emails_on_event_email_run_and_user; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_user_emails_on_event_email_run_and_user ON public.user_emails USING btree (event_email_run_id, user_id) WHERE (event_email_run_id IS NOT NULL);


--
-- Name: idx_vgs_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_vgs_unique ON public.video_gen_sources USING btree (video_gen_id, content_media_id, role);


--
-- Name: idx_worthy_needs_bundle; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_worthy_needs_bundle ON public.x_posts USING btree (garrylist_worthy, content_bundle_id) WHERE ((garrylist_worthy = true) AND (content_bundle_id IS NULL));


--
-- Name: index_action_group_memberships_on_action_group_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_action_group_memberships_on_action_group_id ON public.action_group_memberships USING btree (action_group_id);


--
-- Name: index_action_group_memberships_on_action_group_id_and_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_action_group_memberships_on_action_group_id_and_user_id ON public.action_group_memberships USING btree (action_group_id, user_id);


--
-- Name: index_action_group_memberships_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_action_group_memberships_on_user_id ON public.action_group_memberships USING btree (user_id);


--
-- Name: index_action_text_rich_texts_uniqueness; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_action_text_rich_texts_uniqueness ON public.action_text_rich_texts USING btree (record_type, record_id, name);


--
-- Name: index_active_storage_attachments_on_blob_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_active_storage_attachments_on_blob_id ON public.active_storage_attachments USING btree (blob_id);


--
-- Name: index_active_storage_attachments_uniqueness; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_active_storage_attachments_uniqueness ON public.active_storage_attachments USING btree (record_type, record_id, name, blob_id);


--
-- Name: index_active_storage_blobs_on_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_active_storage_blobs_on_key ON public.active_storage_blobs USING btree (key);


--
-- Name: index_active_storage_variant_records_uniqueness; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_active_storage_variant_records_uniqueness ON public.active_storage_variant_records USING btree (blob_id, variation_digest);


--
-- Name: index_admin_audit_events_on_action; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_admin_audit_events_on_action ON public.admin_audit_events USING btree (action);


--
-- Name: index_admin_audit_events_on_admin_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_admin_audit_events_on_admin_user_id ON public.admin_audit_events USING btree (admin_user_id);


--
-- Name: index_admin_audit_events_on_ip_address; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_admin_audit_events_on_ip_address ON public.admin_audit_events USING btree (ip_address);


--
-- Name: index_admin_audit_events_on_target_type_and_target_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_admin_audit_events_on_target_type_and_target_id ON public.admin_audit_events USING btree (target_type, target_id);


--
-- Name: index_admin_audit_events_on_target_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_admin_audit_events_on_target_user_id ON public.admin_audit_events USING btree (target_user_id);


--
-- Name: index_api_usage_logs_on_correlation_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_api_usage_logs_on_correlation_id ON public.api_usage_logs USING btree (correlation_id) WHERE (correlation_id IS NOT NULL);


--
-- Name: index_api_usage_logs_on_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_api_usage_logs_on_created_at ON public.api_usage_logs USING btree (created_at);


--
-- Name: index_api_usage_logs_on_model_and_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_api_usage_logs_on_model_and_created_at ON public.api_usage_logs USING btree (model, created_at);


--
-- Name: index_api_usage_logs_on_recorded_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_api_usage_logs_on_recorded_at ON public.api_usage_logs USING btree (recorded_at);


--
-- Name: index_api_usage_logs_on_service_and_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_api_usage_logs_on_service_and_created_at ON public.api_usage_logs USING btree (service, created_at);


--
-- Name: index_api_usage_logs_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_api_usage_logs_on_user_id ON public.api_usage_logs USING btree (user_id);


--
-- Name: index_api_usage_logs_on_user_id_and_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_api_usage_logs_on_user_id_and_created_at ON public.api_usage_logs USING btree (user_id, created_at);


--
-- Name: index_applicant_screenings_on_screening_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_applicant_screenings_on_screening_status ON public.applicant_screenings USING btree (screening_status);


--
-- Name: index_applicant_screenings_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_applicant_screenings_on_user_id ON public.applicant_screenings USING btree (user_id);


--
-- Name: index_article_analyses_on_analysis_mode; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_article_analyses_on_analysis_mode ON public.article_analyses USING btree (analysis_mode);


--
-- Name: index_article_analyses_on_content_source_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_article_analyses_on_content_source_id ON public.article_analyses USING btree (content_source_id);


--
-- Name: index_article_analyses_on_publication_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_article_analyses_on_publication_id ON public.article_analyses USING btree (publication_id);


--
-- Name: index_article_analyses_on_publication_id_and_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_article_analyses_on_publication_id_and_status ON public.article_analyses USING btree (publication_id, status);


--
-- Name: index_article_analyses_on_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_article_analyses_on_status ON public.article_analyses USING btree (status);


--
-- Name: index_article_analyses_on_writer_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_article_analyses_on_writer_id ON public.article_analyses USING btree (writer_id);


--
-- Name: index_article_crawls_on_content_source_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_article_crawls_on_content_source_id ON public.article_crawls USING btree (content_source_id);


--
-- Name: index_article_crawls_on_crawl_run_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_article_crawls_on_crawl_run_id ON public.article_crawls USING btree (crawl_run_id);


--
-- Name: index_article_crawls_on_crawl_run_id_and_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_article_crawls_on_crawl_run_id_and_status ON public.article_crawls USING btree (crawl_run_id, status);


--
-- Name: index_article_crawls_on_url; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_article_crawls_on_url ON public.article_crawls USING btree (url);


--
-- Name: index_article_entity_mentions_on_article_analysis_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_article_entity_mentions_on_article_analysis_id ON public.article_entity_mentions USING btree (article_analysis_id);


--
-- Name: index_article_entity_mentions_on_entity_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_article_entity_mentions_on_entity_id ON public.article_entity_mentions USING btree (entity_id);


--
-- Name: index_article_figure_mentions_on_article_analysis_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_article_figure_mentions_on_article_analysis_id ON public.article_figure_mentions USING btree (article_analysis_id);


--
-- Name: index_article_figure_mentions_on_figure_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_article_figure_mentions_on_figure_id ON public.article_figure_mentions USING btree (figure_id);


--
-- Name: index_article_ideas_on_post_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_article_ideas_on_post_id ON public.article_ideas USING btree (post_id);


--
-- Name: index_article_ideas_on_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_article_ideas_on_status ON public.article_ideas USING btree (status);


--
-- Name: index_article_ideas_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_article_ideas_on_user_id ON public.article_ideas USING btree (user_id);


--
-- Name: index_article_views_on_post_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_article_views_on_post_id ON public.article_views USING btree (post_id);


--
-- Name: index_article_views_on_post_id_and_visited_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_article_views_on_post_id_and_visited_at ON public.article_views USING btree (post_id, visited_at);


--
-- Name: index_article_views_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_article_views_on_user_id ON public.article_views USING btree (user_id);


--
-- Name: index_article_views_on_user_id_and_post_id_and_visited_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_article_views_on_user_id_and_post_id_and_visited_at ON public.article_views USING btree (user_id, post_id, visited_at);


--
-- Name: index_article_views_on_user_id_and_visited_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_article_views_on_user_id_and_visited_at ON public.article_views USING btree (user_id, visited_at);


--
-- Name: index_ballot_measures_on_election_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_ballot_measures_on_election_id ON public.ballot_measures USING btree (election_id);


--
-- Name: index_ballot_measures_on_jurisdiction_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_ballot_measures_on_jurisdiction_id ON public.ballot_measures USING btree (jurisdiction_id);


--
-- Name: index_ballot_measures_on_ocd_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_ballot_measures_on_ocd_id ON public.ballot_measures USING btree (ocd_id);


--
-- Name: index_ballot_measures_pending_review; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_ballot_measures_pending_review ON public.ballot_measures USING btree (verified) WHERE (verified = false);


--
-- Name: index_ballotpedia_imports_on_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_ballotpedia_imports_on_status ON public.ballotpedia_imports USING btree (status);


--
-- Name: index_ballotpedia_imports_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_ballotpedia_imports_on_user_id ON public.ballotpedia_imports USING btree (user_id);


--
-- Name: index_block_list_matches_on_blocked_account_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_block_list_matches_on_blocked_account_id ON public.block_list_matches USING btree (blocked_account_id);


--
-- Name: index_block_list_matches_on_scanned_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_block_list_matches_on_scanned_at ON public.block_list_matches USING btree (scanned_at);


--
-- Name: index_block_list_matches_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_block_list_matches_on_user_id ON public.block_list_matches USING btree (user_id);


--
-- Name: index_block_list_matches_on_user_id_and_blocked_account_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_block_list_matches_on_user_id_and_blocked_account_id ON public.block_list_matches USING btree (user_id, blocked_account_id);


--
-- Name: index_blocked_accounts_on_classified_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_blocked_accounts_on_classified_at ON public.blocked_accounts USING btree (classified_at);


--
-- Name: index_blocked_accounts_on_display_name; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_blocked_accounts_on_display_name ON public.blocked_accounts USING btree (display_name);


--
-- Name: index_blocked_accounts_on_enriched_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_blocked_accounts_on_enriched_at ON public.blocked_accounts USING btree (enriched_at);


--
-- Name: index_blocked_accounts_on_hydration_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_blocked_accounts_on_hydration_status ON public.blocked_accounts USING btree (hydration_status);


--
-- Name: index_blocked_accounts_on_lower_display_name; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_blocked_accounts_on_lower_display_name ON public.blocked_accounts USING btree (lower(TRIM(BOTH FROM display_name)));


--
-- Name: index_blocked_accounts_on_lower_username; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_blocked_accounts_on_lower_username ON public.blocked_accounts USING btree (lower((username)::text));


--
-- Name: index_blocked_accounts_on_tags; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_blocked_accounts_on_tags ON public.blocked_accounts USING gin (tags);


--
-- Name: index_blocked_accounts_on_username; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_blocked_accounts_on_username ON public.blocked_accounts USING btree (username);


--
-- Name: index_blocked_accounts_on_x_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_blocked_accounts_on_x_user_id ON public.blocked_accounts USING btree (x_user_id);


--
-- Name: index_bookmark_folder_notifiers_on_bookmark_folder_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_bookmark_folder_notifiers_on_bookmark_folder_id ON public.bookmark_folder_notifiers USING btree (bookmark_folder_id);


--
-- Name: index_bookmark_folder_notifiers_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_bookmark_folder_notifiers_on_user_id ON public.bookmark_folder_notifiers USING btree (user_id);


--
-- Name: index_bookmark_folders_on_created_by_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_bookmark_folders_on_created_by_id ON public.bookmark_folders USING btree (created_by_id);


--
-- Name: index_bookmark_folders_on_name; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_bookmark_folders_on_name ON public.bookmark_folders USING btree (name);


--
-- Name: index_bundle_merge_candidates_on_bundle_merge_group_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_bundle_merge_candidates_on_bundle_merge_group_id ON public.bundle_merge_candidates USING btree (bundle_merge_group_id);


--
-- Name: index_bundle_merge_candidates_on_content_bundle_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_bundle_merge_candidates_on_content_bundle_id ON public.bundle_merge_candidates USING btree (content_bundle_id);


--
-- Name: index_bundle_merge_groups_on_anchor_post_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_bundle_merge_groups_on_anchor_post_id ON public.bundle_merge_groups USING btree (anchor_post_id);


--
-- Name: index_bundle_merge_groups_on_dismissed_by_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_bundle_merge_groups_on_dismissed_by_id ON public.bundle_merge_groups USING btree (dismissed_by_id);


--
-- Name: index_bundle_merge_groups_on_merged_by_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_bundle_merge_groups_on_merged_by_id ON public.bundle_merge_groups USING btree (merged_by_id);


--
-- Name: index_bundle_merge_groups_on_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_bundle_merge_groups_on_status ON public.bundle_merge_groups USING btree (status);


--
-- Name: index_candidacies_on_bio_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_candidacies_on_bio_status ON public.candidacies USING btree (bio_status);


--
-- Name: index_candidacies_on_enrichment_run_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_candidacies_on_enrichment_run_id ON public.candidacies USING btree (enrichment_run_id);


--
-- Name: index_candidacies_on_person_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_candidacies_on_person_id ON public.candidacies USING btree (person_id);


--
-- Name: index_candidacies_on_race_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_candidacies_on_race_id ON public.candidacies USING btree (race_id);


--
-- Name: index_candidacies_on_race_id_and_person_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_candidacies_on_race_id_and_person_id ON public.candidacies USING btree (race_id, person_id);


--
-- Name: index_candidates_on_race_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_candidates_on_race_id ON public.candidates USING btree (race_id);


--
-- Name: index_captain_api_logs_on_caller_name; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_captain_api_logs_on_caller_name ON public.captain_api_logs USING btree (caller_name);


--
-- Name: index_captain_api_logs_on_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_captain_api_logs_on_created_at ON public.captain_api_logs USING btree (created_at);


--
-- Name: index_captain_api_logs_on_created_at_and_caller_name; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_captain_api_logs_on_created_at_and_caller_name ON public.captain_api_logs USING btree (created_at, caller_name);


--
-- Name: index_captain_api_logs_on_dataset_and_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_captain_api_logs_on_dataset_and_created_at ON public.captain_api_logs USING btree (dataset, created_at);


--
-- Name: index_channels_on_channel_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_channels_on_channel_type ON public.channels USING btree (channel_type);


--
-- Name: index_channels_on_embedding; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_channels_on_embedding ON public.channels USING hnsw (embedding public.vector_cosine_ops);


--
-- Name: index_channels_on_is_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_channels_on_is_active ON public.channels USING btree (is_active);


--
-- Name: index_channels_on_name; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_channels_on_name ON public.channels USING btree (name);


--
-- Name: index_channels_on_summary_generation_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_channels_on_summary_generation_status ON public.channels USING btree (summary_generation_status);


--
-- Name: index_chat_conversations_on_context_type_and_context_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_chat_conversations_on_context_type_and_context_id ON public.chat_conversations USING btree (context_type, context_id);


--
-- Name: index_chat_conversations_on_updated_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_chat_conversations_on_updated_at ON public.chat_conversations USING btree (updated_at);


--
-- Name: index_chat_conversations_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_chat_conversations_on_user_id ON public.chat_conversations USING btree (user_id);


--
-- Name: index_chat_messages_on_channel_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_chat_messages_on_channel_id ON public.chat_messages USING btree (channel_id);


--
-- Name: index_chat_messages_on_chat_conversation_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_chat_messages_on_chat_conversation_id ON public.chat_messages USING btree (chat_conversation_id);


--
-- Name: index_chat_messages_on_role_and_channel; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_chat_messages_on_role_and_channel ON public.chat_messages USING btree (role, channel_id) WHERE (((role)::text = 'user'::text) AND (channel_id IS NOT NULL));


--
-- Name: index_comment_subscriptions_on_post_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_comment_subscriptions_on_post_id ON public.comment_subscriptions USING btree (post_id);


--
-- Name: index_comment_subscriptions_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_comment_subscriptions_on_user_id ON public.comment_subscriptions USING btree (user_id);


--
-- Name: index_comment_subscriptions_on_user_id_and_post_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_comment_subscriptions_on_user_id_and_post_id ON public.comment_subscriptions USING btree (user_id, post_id);


--
-- Name: index_comments_on_moderation_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_comments_on_moderation_status ON public.comments USING btree (moderation_status);


--
-- Name: index_comments_on_parent_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_comments_on_parent_id ON public.comments USING btree (parent_id);


--
-- Name: index_comments_on_post_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_comments_on_post_id ON public.comments USING btree (post_id);


--
-- Name: index_comments_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_comments_on_user_id ON public.comments USING btree (user_id);


--
-- Name: index_content_bundle_items_on_content_bundle_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_bundle_items_on_content_bundle_id ON public.content_bundle_items USING btree (content_bundle_id);


--
-- Name: index_content_bundle_items_on_content_bundle_id_and_position; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_bundle_items_on_content_bundle_id_and_position ON public.content_bundle_items USING btree (content_bundle_id, "position");


--
-- Name: index_content_bundle_items_on_content_source_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_bundle_items_on_content_source_id ON public.content_bundle_items USING btree (content_source_id);


--
-- Name: index_content_bundles_on_completeness_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_bundles_on_completeness_status ON public.content_bundles USING btree (completeness_status);


--
-- Name: index_content_bundles_on_feed_eligible_and_published_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_bundles_on_feed_eligible_and_published_at ON public.content_bundles USING btree (feed_eligible, published_at);


--
-- Name: index_content_bundles_on_merged_into_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_bundles_on_merged_into_id ON public.content_bundles USING btree (merged_into_id);


--
-- Name: index_content_bundles_on_post_worthy; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_bundles_on_post_worthy ON public.content_bundles USING btree (post_worthy);


--
-- Name: index_content_bundles_on_promoted_by_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_bundles_on_promoted_by_id ON public.content_bundles USING btree (promoted_by_id);


--
-- Name: index_content_bundles_on_root_content_source_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_bundles_on_root_content_source_id ON public.content_bundles USING btree (root_content_source_id);


--
-- Name: index_content_chunks_on_content_media_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_chunks_on_content_media_id ON public.content_chunks USING btree (content_media_id);


--
-- Name: index_content_chunks_on_content_source_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_chunks_on_content_source_id ON public.content_chunks USING btree (content_source_id);


--
-- Name: index_content_chunks_on_embedding; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_chunks_on_embedding ON public.content_chunks USING hnsw (embedding public.vector_cosine_ops);


--
-- Name: index_content_media_on_analysis_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_media_on_analysis_status ON public.content_media USING btree (analysis_status);


--
-- Name: index_content_media_on_content_hash; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_media_on_content_hash ON public.content_media USING btree (content_hash);


--
-- Name: index_content_media_on_content_source_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_media_on_content_source_id ON public.content_media USING btree (content_source_id);


--
-- Name: index_content_media_on_content_source_id_and_position; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_media_on_content_source_id_and_position ON public.content_media USING btree (content_source_id, "position");


--
-- Name: index_content_media_on_media_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_media_on_media_type ON public.content_media USING btree (media_type);


--
-- Name: index_content_media_on_processing_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_media_on_processing_status ON public.content_media USING btree (processing_status);


--
-- Name: index_content_media_on_processing_status_and_error_count; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_media_on_processing_status_and_error_count ON public.content_media USING btree (processing_status, error_count);


--
-- Name: index_content_media_on_source_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_media_on_source_id ON public.content_media USING btree (source_id);


--
-- Name: index_content_media_on_taken_down; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_media_on_taken_down ON public.content_media USING btree (taken_down_at) WHERE (taken_down_at IS NOT NULL);


--
-- Name: index_content_media_on_thumbnail_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_media_on_thumbnail_id ON public.content_media USING btree (thumbnail_id);


--
-- Name: index_content_sources_on_affinity_score; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_sources_on_affinity_score ON public.content_sources USING btree (affinity_score);


--
-- Name: index_content_sources_on_classified_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_sources_on_classified_at ON public.content_sources USING btree (classified_at);


--
-- Name: index_content_sources_on_conversation_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_sources_on_conversation_id ON public.content_sources USING btree (conversation_id);


--
-- Name: index_content_sources_on_crawl_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_sources_on_crawl_status ON public.content_sources USING btree (crawl_status);


--
-- Name: index_content_sources_on_crawl_status_and_error_count; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_sources_on_crawl_status_and_error_count ON public.content_sources USING btree (crawl_status, error_count);


--
-- Name: index_content_sources_on_garrylist_worthy; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_sources_on_garrylist_worthy ON public.content_sources USING btree (garrylist_worthy) WHERE (garrylist_worthy = true);


--
-- Name: index_content_sources_on_organization_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_sources_on_organization_id ON public.content_sources USING btree (organization_id);


--
-- Name: index_content_sources_on_parent_content_source_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_sources_on_parent_content_source_id ON public.content_sources USING btree (parent_content_source_id);


--
-- Name: index_content_sources_on_pdf_hosted_file_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_sources_on_pdf_hosted_file_id ON public.content_sources USING btree (pdf_hosted_file_id);


--
-- Name: index_content_sources_on_publication_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_sources_on_publication_id ON public.content_sources USING btree (publication_id);


--
-- Name: index_content_sources_on_publication_id_and_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_sources_on_publication_id_and_created_at ON public.content_sources USING btree (publication_id, created_at);


--
-- Name: index_content_sources_on_search_vector; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_sources_on_search_vector ON public.content_sources USING gin (search_vector);


--
-- Name: index_content_sources_on_source_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_sources_on_source_type ON public.content_sources USING btree (source_type);


--
-- Name: index_content_sources_on_source_url; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_content_sources_on_source_url ON public.content_sources USING btree (source_url);


--
-- Name: index_content_sources_on_writer_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_content_sources_on_writer_id ON public.content_sources USING btree (writer_id);


--
-- Name: index_crawl_runs_on_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_crawl_runs_on_created_at ON public.crawl_runs USING btree (created_at);


--
-- Name: index_crawl_runs_on_publication_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_crawl_runs_on_publication_id ON public.crawl_runs USING btree (publication_id);


--
-- Name: index_crawl_runs_on_publication_id_and_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_crawl_runs_on_publication_id_and_status ON public.crawl_runs USING btree (publication_id, status);


--
-- Name: index_cron_logs_on_task_key; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_cron_logs_on_task_key ON public.cron_logs USING btree (task_key);


--
-- Name: index_cron_logs_on_task_key_and_started_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_cron_logs_on_task_key_and_started_at ON public.cron_logs USING btree (task_key, started_at);


--
-- Name: index_dedup_merge_logs_on_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_dedup_merge_logs_on_created_at ON public.dedup_merge_logs USING btree (created_at);


--
-- Name: index_dedup_merge_logs_on_source_bundle_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_dedup_merge_logs_on_source_bundle_id ON public.dedup_merge_logs USING btree (source_bundle_id);


--
-- Name: index_dedup_merge_logs_on_target_bundle_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_dedup_merge_logs_on_target_bundle_id ON public.dedup_merge_logs USING btree (target_bundle_id);


--
-- Name: index_device_blocks_on_device_id_and_block_type; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_device_blocks_on_device_id_and_block_type ON public.device_blocks USING btree (device_id, block_type);


--
-- Name: index_device_fingerprints_on_device_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_device_fingerprints_on_device_id ON public.device_fingerprints USING btree (device_id);


--
-- Name: index_device_fingerprints_on_fingerprint_hash; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_device_fingerprints_on_fingerprint_hash ON public.device_fingerprints USING btree (fingerprint_hash);


--
-- Name: index_device_sightings_on_device_fingerprint_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_device_sightings_on_device_fingerprint_id ON public.device_sightings USING btree (device_fingerprint_id);


--
-- Name: index_device_sightings_on_device_fingerprint_id_and_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_device_sightings_on_device_fingerprint_id_and_user_id ON public.device_sightings USING btree (device_fingerprint_id, user_id);


--
-- Name: index_device_sightings_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_device_sightings_on_user_id ON public.device_sightings USING btree (user_id);


--
-- Name: index_digest_runs_on_writing_voice_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_digest_runs_on_writing_voice_id ON public.digest_runs USING btree (writing_voice_id);


--
-- Name: index_discovery_sources_on_source_type_and_last_checked_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_discovery_sources_on_source_type_and_last_checked_at ON public.discovery_sources USING btree (source_type, last_checked_at);


--
-- Name: index_discovery_sources_on_url; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_discovery_sources_on_url ON public.discovery_sources USING btree (url);


--
-- Name: index_districts_on_boundary; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_districts_on_boundary ON public.districts USING gist (boundary);


--
-- Name: index_districts_on_jurisdiction_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_districts_on_jurisdiction_id ON public.districts USING btree (jurisdiction_id);


--
-- Name: index_districts_on_jurisdiction_id_and_district_type_and_code; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_districts_on_jurisdiction_id_and_district_type_and_code ON public.districts USING btree (jurisdiction_id, district_type, code);


--
-- Name: index_draft_comments_on_post_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_draft_comments_on_post_id ON public.draft_comments USING btree (post_id);


--
-- Name: index_draft_comments_on_post_id_and_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_draft_comments_on_post_id_and_created_at ON public.draft_comments USING btree (post_id, created_at);


--
-- Name: index_draft_comments_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_draft_comments_on_user_id ON public.draft_comments USING btree (user_id);


--
-- Name: index_elections_on_date; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_elections_on_date ON public.elections USING btree (date);


--
-- Name: index_elections_on_enrichment_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_elections_on_enrichment_status ON public.elections USING btree (enrichment_status);


--
-- Name: index_email_attachments_on_processing_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_email_attachments_on_processing_status ON public.email_attachments USING btree (processing_status);


--
-- Name: index_email_attachments_on_resend_attachment_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_email_attachments_on_resend_attachment_id ON public.email_attachments USING btree (resend_attachment_id);


--
-- Name: index_email_attachments_on_user_reply_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_email_attachments_on_user_reply_id ON public.email_attachments USING btree (user_reply_id);


--
-- Name: index_email_events_on_email_address; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_email_events_on_email_address ON public.email_events USING btree (email_address);


--
-- Name: index_email_events_on_email_address_and_event_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_email_events_on_email_address_and_event_type ON public.email_events USING btree (email_address, event_type);


--
-- Name: index_email_events_on_resend_email_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_email_events_on_resend_email_id ON public.email_events USING btree (resend_email_id);


--
-- Name: index_email_events_on_resend_email_id_and_event_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_email_events_on_resend_email_id_and_event_type ON public.email_events USING btree (resend_email_id, event_type);


--
-- Name: index_email_events_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_email_events_on_user_id ON public.email_events USING btree (user_id);


--
-- Name: index_enrichment_runs_on_election_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_enrichment_runs_on_election_id ON public.enrichment_runs USING btree (election_id);


--
-- Name: index_entities_on_canonical_name; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_entities_on_canonical_name ON public.entities USING btree (canonical_name);


--
-- Name: index_entities_on_organization_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_entities_on_organization_id ON public.entities USING btree (organization_id);


--
-- Name: index_entities_on_slug; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_entities_on_slug ON public.entities USING btree (slug);


--
-- Name: index_event_email_runs_on_event_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_event_email_runs_on_event_id ON public.event_email_runs USING btree (event_id);


--
-- Name: index_event_invitations_on_event_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_event_invitations_on_event_id ON public.event_invitations USING btree (event_id);


--
-- Name: index_event_invitations_on_event_id_and_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_event_invitations_on_event_id_and_status ON public.event_invitations USING btree (event_id, status);


--
-- Name: index_event_invitations_on_event_id_and_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_event_invitations_on_event_id_and_user_id ON public.event_invitations USING btree (event_id, user_id);


--
-- Name: index_event_invitations_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_event_invitations_on_user_id ON public.event_invitations USING btree (user_id);


--
-- Name: index_event_meeting_emails_on_event_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_event_meeting_emails_on_event_id ON public.event_meeting_emails USING btree (event_id);


--
-- Name: index_event_meeting_emails_on_event_meeting_group_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_event_meeting_emails_on_event_meeting_group_id ON public.event_meeting_emails USING btree (event_meeting_group_id);


--
-- Name: index_event_meeting_emails_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_event_meeting_emails_on_user_id ON public.event_meeting_emails USING btree (user_id);


--
-- Name: index_event_meeting_groups_on_event_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_event_meeting_groups_on_event_id ON public.event_meeting_groups USING btree (event_id);


--
-- Name: index_events_on_name; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_events_on_name ON public.events USING btree (name);


--
-- Name: index_feature_flags_on_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_feature_flags_on_key ON public.feature_flags USING btree (key);


--
-- Name: index_figures_on_canonical_name; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_figures_on_canonical_name ON public.figures USING btree (canonical_name);


--
-- Name: index_figures_on_person_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_figures_on_person_id ON public.figures USING btree (person_id);


--
-- Name: index_figures_on_slug; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_figures_on_slug ON public.figures USING btree (slug);


--
-- Name: index_follow_ups_on_chat_conversation_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_follow_ups_on_chat_conversation_id ON public.follow_ups USING btree (chat_conversation_id);


--
-- Name: index_follow_ups_on_resolved_by_memory_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_follow_ups_on_resolved_by_memory_id ON public.follow_ups USING btree (resolved_by_memory_id);


--
-- Name: index_follow_ups_on_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_follow_ups_on_status ON public.follow_ups USING btree (status);


--
-- Name: index_follow_ups_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_follow_ups_on_user_id ON public.follow_ups USING btree (user_id);


--
-- Name: index_follow_ups_on_user_id_and_expires_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_follow_ups_on_user_id_and_expires_at ON public.follow_ups USING btree (user_id, expires_at);


--
-- Name: index_follow_ups_on_user_id_and_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_follow_ups_on_user_id_and_status ON public.follow_ups USING btree (user_id, status);


--
-- Name: index_follow_ups_on_user_reply_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_follow_ups_on_user_reply_id ON public.follow_ups USING btree (user_reply_id);


--
-- Name: index_funnel_snapshots_on_date; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_funnel_snapshots_on_date ON public.funnel_snapshots USING btree (date);


--
-- Name: index_highlight_sets_on_content_media_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_highlight_sets_on_content_media_id ON public.highlight_sets USING btree (content_media_id);


--
-- Name: index_highlight_sets_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_highlight_sets_on_user_id ON public.highlight_sets USING btree (user_id);


--
-- Name: index_identity_blocks_on_blocked_by_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_identity_blocks_on_blocked_by_id ON public.identity_blocks USING btree (blocked_by_id);


--
-- Name: index_identity_blocks_on_value_and_block_type; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_identity_blocks_on_value_and_block_type ON public.identity_blocks USING btree (value, block_type);


--
-- Name: index_incumbents_on_district_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_incumbents_on_district_id ON public.incumbents USING btree (district_id);


--
-- Name: index_incumbents_on_office_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_incumbents_on_office_id ON public.incumbents USING btree (office_id);


--
-- Name: index_incumbents_on_person_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_incumbents_on_person_id ON public.incumbents USING btree (person_id);


--
-- Name: index_incumbents_uniqueness; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_incumbents_uniqueness ON public.incumbents USING btree (office_id, district_id, person_id, term_start);


--
-- Name: index_ingest_logs_on_content_bundle_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_ingest_logs_on_content_bundle_id ON public.ingest_logs USING btree (content_bundle_id);


--
-- Name: index_ingest_logs_on_content_media_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_ingest_logs_on_content_media_id ON public.ingest_logs USING btree (content_media_id);


--
-- Name: index_ingest_logs_on_content_source_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_ingest_logs_on_content_source_id ON public.ingest_logs USING btree (content_source_id);


--
-- Name: index_ingest_logs_on_job_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_ingest_logs_on_job_id ON public.ingest_logs USING btree (job_id);


--
-- Name: index_ingest_logs_on_job_id_and_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_ingest_logs_on_job_id_and_created_at ON public.ingest_logs USING btree (job_id, created_at);


--
-- Name: index_ingest_logs_on_level; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_ingest_logs_on_level ON public.ingest_logs USING btree (level);


--
-- Name: index_ingest_logs_on_step; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_ingest_logs_on_step ON public.ingest_logs USING btree (step);


--
-- Name: index_ingest_logs_on_x_post_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_ingest_logs_on_x_post_id ON public.ingest_logs USING btree (x_post_id);


--
-- Name: index_ingest_logs_on_x_post_id_and_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_ingest_logs_on_x_post_id_and_created_at ON public.ingest_logs USING btree (x_post_id, created_at);


--
-- Name: index_ip_blocks_on_blocked_by_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_ip_blocks_on_blocked_by_id ON public.ip_blocks USING btree (blocked_by_id);


--
-- Name: index_ip_blocks_on_ip_cidr; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_ip_blocks_on_ip_cidr ON public.ip_blocks USING gist (ip_cidr inet_ops);


--
-- Name: index_ip_blocks_on_ip_cidr_and_block_type; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_ip_blocks_on_ip_cidr_and_block_type ON public.ip_blocks USING btree (ip_cidr, block_type);


--
-- Name: index_jurisdictions_on_code; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_jurisdictions_on_code ON public.jurisdictions USING btree (code);


--
-- Name: index_jurisdictions_on_parent_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_jurisdictions_on_parent_id ON public.jurisdictions USING btree (parent_id);


--
-- Name: index_link_clicks_on_short_link_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_link_clicks_on_short_link_id ON public.link_clicks USING btree (short_link_id);


--
-- Name: index_link_clicks_on_short_link_id_and_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_link_clicks_on_short_link_id_and_created_at ON public.link_clicks USING btree (short_link_id, created_at);


--
-- Name: index_link_clicks_on_user_email_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_link_clicks_on_user_email_id ON public.link_clicks USING btree (user_email_id);


--
-- Name: index_link_clicks_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_link_clicks_on_user_id ON public.link_clicks USING btree (user_id);


--
-- Name: index_link_clicks_on_user_id_and_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_link_clicks_on_user_id_and_created_at ON public.link_clicks USING btree (user_id, created_at);


--
-- Name: index_linked_emails_on_email; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_linked_emails_on_email ON public.linked_emails USING btree (email);


--
-- Name: index_linked_emails_on_provider_uid; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_linked_emails_on_provider_uid ON public.linked_emails USING btree (provider, uid) WHERE ((provider IS NOT NULL) AND (uid IS NOT NULL));


--
-- Name: index_linked_emails_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_linked_emails_on_user_id ON public.linked_emails USING btree (user_id);


--
-- Name: index_login_events_on_device_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_login_events_on_device_id ON public.login_events USING btree (device_id);


--
-- Name: index_login_events_on_ip_address; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_login_events_on_ip_address ON public.login_events USING btree (ip_address);


--
-- Name: index_login_events_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_login_events_on_user_id ON public.login_events USING btree (user_id);


--
-- Name: index_login_events_on_user_id_and_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_login_events_on_user_id_and_created_at ON public.login_events USING btree (user_id, created_at);


--
-- Name: index_meeting_agenda_item_interests_on_meeting_agenda_item_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_meeting_agenda_item_interests_on_meeting_agenda_item_id ON public.meeting_agenda_item_interests USING btree (meeting_agenda_item_id);


--
-- Name: index_meeting_agenda_item_interests_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_meeting_agenda_item_interests_on_user_id ON public.meeting_agenda_item_interests USING btree (user_id);


--
-- Name: index_meeting_agenda_items_on_channel_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_meeting_agenda_items_on_channel_id ON public.meeting_agenda_items USING btree (channel_id);


--
-- Name: index_meeting_agenda_items_on_meeting_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_meeting_agenda_items_on_meeting_id ON public.meeting_agenda_items USING btree (meeting_id);


--
-- Name: index_meeting_broadcasts_on_meeting_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_meeting_broadcasts_on_meeting_id ON public.meeting_broadcasts USING btree (meeting_id);


--
-- Name: index_meeting_chat_messages_on_meeting_broadcast_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_meeting_chat_messages_on_meeting_broadcast_id ON public.meeting_chat_messages USING btree (meeting_broadcast_id);


--
-- Name: index_meeting_chat_messages_on_meeting_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_meeting_chat_messages_on_meeting_id ON public.meeting_chat_messages USING btree (meeting_id);


--
-- Name: index_meeting_chat_messages_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_meeting_chat_messages_on_user_id ON public.meeting_chat_messages USING btree (user_id);


--
-- Name: index_meeting_events_on_meeting_agenda_item_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_meeting_events_on_meeting_agenda_item_id ON public.meeting_events USING btree (meeting_agenda_item_id);


--
-- Name: index_meeting_events_on_meeting_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_meeting_events_on_meeting_id ON public.meeting_events USING btree (meeting_id);


--
-- Name: index_meeting_events_on_moved_by_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_meeting_events_on_moved_by_id ON public.meeting_events USING btree (moved_by_id);


--
-- Name: index_meeting_events_on_person_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_meeting_events_on_person_id ON public.meeting_events USING btree (person_id);


--
-- Name: index_meeting_events_on_seconded_by_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_meeting_events_on_seconded_by_id ON public.meeting_events USING btree (seconded_by_id);


--
-- Name: index_meeting_participants_on_meeting_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_meeting_participants_on_meeting_id ON public.meeting_participants USING btree (meeting_id);


--
-- Name: index_meeting_participants_on_meeting_id_and_person_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_meeting_participants_on_meeting_id_and_person_id ON public.meeting_participants USING btree (meeting_id, person_id);


--
-- Name: index_meeting_participants_on_person_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_meeting_participants_on_person_id ON public.meeting_participants USING btree (person_id);


--
-- Name: index_meeting_vote_tallies_on_meeting_event_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_meeting_vote_tallies_on_meeting_event_id ON public.meeting_vote_tallies USING btree (meeting_event_id);


--
-- Name: index_meeting_vote_tallies_on_meeting_event_id_and_person_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_meeting_vote_tallies_on_meeting_event_id_and_person_id ON public.meeting_vote_tallies USING btree (meeting_event_id, person_id);


--
-- Name: index_meeting_vote_tallies_on_person_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_meeting_vote_tallies_on_person_id ON public.meeting_vote_tallies USING btree (person_id);


--
-- Name: index_meetings_on_content_source_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_meetings_on_content_source_id ON public.meetings USING btree (content_source_id);


--
-- Name: index_meetings_on_office_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_meetings_on_office_id ON public.meetings USING btree (office_id);


--
-- Name: index_meetings_on_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_meetings_on_status ON public.meetings USING btree (status);


--
-- Name: index_memberships_on_approved_by_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_memberships_on_approved_by_id ON public.memberships USING btree (approved_by_id);


--
-- Name: index_memberships_on_outreach_conversation_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_memberships_on_outreach_conversation_id ON public.memberships USING btree (outreach_conversation_id);


--
-- Name: index_memberships_on_outreach_step; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_memberships_on_outreach_step ON public.memberships USING btree (outreach_step);


--
-- Name: index_memberships_on_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_memberships_on_status ON public.memberships USING btree (status);


--
-- Name: index_memberships_on_status_and_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_memberships_on_status_and_created_at ON public.memberships USING btree (status, created_at DESC);


--
-- Name: index_memberships_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_memberships_on_user_id ON public.memberships USING btree (user_id);


--
-- Name: index_news_scan_articles_on_channel_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_news_scan_articles_on_channel_id ON public.news_scan_articles USING btree (channel_id);


--
-- Name: index_news_scan_articles_on_news_scan_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_news_scan_articles_on_news_scan_id ON public.news_scan_articles USING btree (news_scan_id);


--
-- Name: index_news_scan_articles_on_news_scan_id_and_url; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_news_scan_articles_on_news_scan_id_and_url ON public.news_scan_articles USING btree (news_scan_id, url);


--
-- Name: index_news_scan_articles_on_story_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_news_scan_articles_on_story_id ON public.news_scan_articles USING btree (story_id);


--
-- Name: index_news_scan_articles_on_url_and_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_news_scan_articles_on_url_and_created_at ON public.news_scan_articles USING btree (url, created_at);


--
-- Name: index_news_scan_clusters_on_channel_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_news_scan_clusters_on_channel_id ON public.news_scan_clusters USING btree (channel_id);


--
-- Name: index_news_scan_clusters_on_dismissed; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_news_scan_clusters_on_dismissed ON public.news_scan_clusters USING btree (dismissed);


--
-- Name: index_news_scan_clusters_on_news_scan_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_news_scan_clusters_on_news_scan_id ON public.news_scan_clusters USING btree (news_scan_id);


--
-- Name: index_news_scan_clusters_on_news_scan_id_and_channel_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_news_scan_clusters_on_news_scan_id_and_channel_id ON public.news_scan_clusters USING btree (news_scan_id, channel_id);


--
-- Name: index_news_scan_clusters_on_post_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_news_scan_clusters_on_post_id ON public.news_scan_clusters USING btree (post_id);


--
-- Name: index_news_scan_clusters_on_story_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_news_scan_clusters_on_story_id ON public.news_scan_clusters USING btree (story_id);


--
-- Name: index_news_scan_clusters_on_worthiness_score; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_news_scan_clusters_on_worthiness_score ON public.news_scan_clusters USING btree (worthiness_score);


--
-- Name: index_news_scans_on_channel_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_news_scans_on_channel_id ON public.news_scans USING btree (channel_id);


--
-- Name: index_news_scans_on_completed_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_news_scans_on_completed_at ON public.news_scans USING btree (completed_at);


--
-- Name: index_news_scans_on_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_news_scans_on_status ON public.news_scans USING btree (status);


--
-- Name: index_news_scans_on_story_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_news_scans_on_story_id ON public.news_scans USING btree (story_id);


--
-- Name: index_newsroom_memberships_on_newsroom_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_newsroom_memberships_on_newsroom_id ON public.newsroom_memberships USING btree (newsroom_id);


--
-- Name: index_newsroom_memberships_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_newsroom_memberships_on_user_id ON public.newsroom_memberships USING btree (user_id);


--
-- Name: index_newsroom_memberships_on_user_id_and_newsroom_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_newsroom_memberships_on_user_id_and_newsroom_id ON public.newsroom_memberships USING btree (user_id, newsroom_id);


--
-- Name: index_newsrooms_on_outlet_module; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_newsrooms_on_outlet_module ON public.newsrooms USING btree (outlet_module);


--
-- Name: index_newsrooms_on_slug; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_newsrooms_on_slug ON public.newsrooms USING btree (slug);


--
-- Name: index_offices_on_jurisdiction_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_offices_on_jurisdiction_id ON public.offices USING btree (jurisdiction_id);


--
-- Name: index_offices_on_jurisdiction_id_and_title; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_offices_on_jurisdiction_id_and_title ON public.offices USING btree (jurisdiction_id, title);


--
-- Name: index_offices_on_slug; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_offices_on_slug ON public.offices USING btree (slug);


--
-- Name: index_organizations_on_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_organizations_on_active ON public.organizations USING btree (active);


--
-- Name: index_organizations_on_gl_affinity_score; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_organizations_on_gl_affinity_score ON public.organizations USING btree (gl_affinity_score);


--
-- Name: index_organizations_on_profile_embedding; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_organizations_on_profile_embedding ON public.organizations USING hnsw (profile_embedding public.vector_cosine_ops);


--
-- Name: index_organizations_on_region; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_organizations_on_region ON public.organizations USING btree (region);


--
-- Name: index_organizations_on_slug; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_organizations_on_slug ON public.organizations USING btree (slug);


--
-- Name: index_page_positions_on_page_and_position; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_page_positions_on_page_and_position ON public.page_positions USING btree (page, "position");


--
-- Name: index_page_positions_on_positionable_type_and_positionable_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_page_positions_on_positionable_type_and_positionable_id ON public.page_positions USING btree (positionable_type, positionable_id);


--
-- Name: index_pdf_hosted_files_on_content_hash; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_pdf_hosted_files_on_content_hash ON public.pdf_hosted_files USING btree (content_hash);


--
-- Name: index_pdf_hosted_files_on_s3_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_pdf_hosted_files_on_s3_key ON public.pdf_hosted_files USING btree (s3_key);


--
-- Name: index_pdf_hosted_files_on_source_url; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_pdf_hosted_files_on_source_url ON public.pdf_hosted_files USING btree (source_url);


--
-- Name: index_people_on_slug; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_people_on_slug ON public.people USING btree (slug);


--
-- Name: index_people_on_vote_smart_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_people_on_vote_smart_id ON public.people USING btree (vote_smart_id);


--
-- Name: index_permaslugs_on_post_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_permaslugs_on_post_id ON public.permaslugs USING btree (post_id);


--
-- Name: index_permaslugs_on_slug; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_permaslugs_on_slug ON public.permaslugs USING btree (slug);


--
-- Name: index_post_authors_on_post_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_post_authors_on_post_id ON public.post_authors USING btree (post_id);


--
-- Name: index_post_authors_on_post_id_and_position; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_post_authors_on_post_id_and_position ON public.post_authors USING btree (post_id, "position");


--
-- Name: index_post_authors_on_post_id_and_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_post_authors_on_post_id_and_user_id ON public.post_authors USING btree (post_id, user_id);


--
-- Name: index_post_authors_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_post_authors_on_user_id ON public.post_authors USING btree (user_id);


--
-- Name: index_post_bundle_associations_on_content_bundle_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_post_bundle_associations_on_content_bundle_id ON public.post_bundle_associations USING btree (content_bundle_id);


--
-- Name: index_post_bundle_associations_on_post_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_post_bundle_associations_on_post_id ON public.post_bundle_associations USING btree (post_id);


--
-- Name: index_post_classifications_on_channel_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_post_classifications_on_channel_id ON public.post_classifications USING btree (channel_id);


--
-- Name: index_post_classifications_on_post_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_post_classifications_on_post_id ON public.post_classifications USING btree (post_id);


--
-- Name: index_post_notes_on_author_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_post_notes_on_author_id ON public.post_notes USING btree (author_id);


--
-- Name: index_post_notes_on_bookmark_folder_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_post_notes_on_bookmark_folder_id ON public.post_notes USING btree (bookmark_folder_id);


--
-- Name: index_post_notes_on_post_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_post_notes_on_post_id ON public.post_notes USING btree (post_id);


--
-- Name: index_post_notes_on_post_id_and_author_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_post_notes_on_post_id_and_author_id ON public.post_notes USING btree (post_id, author_id);


--
-- Name: index_post_notes_on_resolved_by_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_post_notes_on_resolved_by_id ON public.post_notes USING btree (resolved_by_id);


--
-- Name: index_post_versions_on_post_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_post_versions_on_post_id ON public.post_versions USING btree (post_id);


--
-- Name: index_post_versions_on_post_id_and_snapshot_trigger; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_post_versions_on_post_id_and_snapshot_trigger ON public.post_versions USING btree (post_id, snapshot_trigger);


--
-- Name: index_post_versions_on_post_version_sub; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_post_versions_on_post_version_sub ON public.post_versions USING btree (post_id, version_number, sub_version);


--
-- Name: index_post_versions_on_superseded_by_processing_run_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_post_versions_on_superseded_by_processing_run_id ON public.post_versions USING btree (superseded_by_processing_run_id);


--
-- Name: index_posts_on_approved_by_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_posts_on_approved_by_id ON public.posts USING btree (approved_by_id);


--
-- Name: index_posts_on_article_idea_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_posts_on_article_idea_id ON public.posts USING btree (article_idea_id);


--
-- Name: index_posts_on_author_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_posts_on_author_id ON public.posts USING btree (author_id);


--
-- Name: index_posts_on_content_bundle_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_posts_on_content_bundle_id ON public.posts USING btree (content_bundle_id);


--
-- Name: index_posts_on_featured_content_media_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_posts_on_featured_content_media_id ON public.posts USING btree (featured_content_media_id);


--
-- Name: index_posts_on_generation_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_posts_on_generation_status ON public.posts USING btree (generation_status);


--
-- Name: index_posts_on_generation_tier; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_posts_on_generation_tier ON public.posts USING btree (generation_tier);


--
-- Name: index_posts_on_newsroom_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_posts_on_newsroom_id ON public.posts USING btree (newsroom_id);


--
-- Name: index_posts_on_publish_at_drafts; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_posts_on_publish_at_drafts ON public.posts USING btree (publish_at) WHERE ((publish_at IS NOT NULL) AND ((status)::text = 'draft'::text));


--
-- Name: index_posts_on_search_vector; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_posts_on_search_vector ON public.posts USING gin (search_vector);


--
-- Name: index_posts_on_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_posts_on_status ON public.posts USING btree (status);


--
-- Name: index_posts_on_status_and_display_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_posts_on_status_and_display_date ON public.posts USING btree (status, display_date);


--
-- Name: index_posts_on_status_and_published_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_posts_on_status_and_published_at ON public.posts USING btree (status, published_at);


--
-- Name: index_posts_on_title_trigram; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_posts_on_title_trigram ON public.posts USING gin (title public.gin_trgm_ops);


--
-- Name: index_posts_on_view_count; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_posts_on_view_count ON public.posts USING btree (view_count);


--
-- Name: index_posts_on_view_count_7d; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_posts_on_view_count_7d ON public.posts USING btree (view_count_7d);


--
-- Name: index_posts_on_visibility; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_posts_on_visibility ON public.posts USING btree (visibility);


--
-- Name: index_posts_on_writing_context_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_posts_on_writing_context_id ON public.posts USING btree (writing_context_id);


--
-- Name: index_posts_on_writing_voice_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_posts_on_writing_voice_id ON public.posts USING btree (writing_voice_id);


--
-- Name: index_processing_outcomes_on_content_media_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_processing_outcomes_on_content_media_id ON public.processing_outcomes USING btree (content_media_id);


--
-- Name: index_processing_outcomes_on_content_source_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_processing_outcomes_on_content_source_id ON public.processing_outcomes USING btree (content_source_id);


--
-- Name: index_processing_outcomes_on_operation_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_processing_outcomes_on_operation_type ON public.processing_outcomes USING btree (operation_type);


--
-- Name: index_processing_outcomes_on_operation_type_and_outcome; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_processing_outcomes_on_operation_type_and_outcome ON public.processing_outcomes USING btree (operation_type, outcome);


--
-- Name: index_processing_outcomes_on_outcome; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_processing_outcomes_on_outcome ON public.processing_outcomes USING btree (outcome);


--
-- Name: index_processing_outcomes_on_processing_run_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_processing_outcomes_on_processing_run_id ON public.processing_outcomes USING btree (processing_run_id);


--
-- Name: index_processing_outcomes_on_processing_run_id_and_started_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_processing_outcomes_on_processing_run_id_and_started_at ON public.processing_outcomes USING btree (processing_run_id, started_at);


--
-- Name: index_processing_outcomes_on_processing_run_id_and_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_processing_outcomes_on_processing_run_id_and_status ON public.processing_outcomes USING btree (processing_run_id, status);


--
-- Name: index_processing_runs_on_content_bundle_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_processing_runs_on_content_bundle_id ON public.processing_runs USING btree (content_bundle_id);


--
-- Name: index_processing_runs_on_content_source_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_processing_runs_on_content_source_id ON public.processing_runs USING btree (content_source_id);


--
-- Name: index_processing_runs_on_job_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_processing_runs_on_job_id ON public.processing_runs USING btree (job_id);


--
-- Name: index_processing_runs_on_post_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_processing_runs_on_post_id ON public.processing_runs USING btree (post_id);


--
-- Name: index_processing_runs_on_post_id_created_at_desc; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_processing_runs_on_post_id_created_at_desc ON public.processing_runs USING btree (post_id, created_at DESC);


--
-- Name: index_processing_runs_on_started_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_processing_runs_on_started_at ON public.processing_runs USING btree (started_at);


--
-- Name: index_processing_runs_on_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_processing_runs_on_status ON public.processing_runs USING btree (status);


--
-- Name: index_processing_runs_on_status_and_started_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_processing_runs_on_status_and_started_at ON public.processing_runs USING btree (status, started_at);


--
-- Name: index_processing_runs_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_processing_runs_on_user_id ON public.processing_runs USING btree (user_id);


--
-- Name: index_processing_runs_on_x_post_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_processing_runs_on_x_post_id ON public.processing_runs USING btree (x_post_id);


--
-- Name: index_publication_insights_on_publication_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_publication_insights_on_publication_id ON public.publication_insights USING btree (publication_id);


--
-- Name: index_publications_on_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_publications_on_active ON public.publications USING btree (active);


--
-- Name: index_publications_on_organization_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_publications_on_organization_id ON public.publications USING btree (organization_id);


--
-- Name: index_publications_on_slug; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_publications_on_slug ON public.publications USING btree (slug);


--
-- Name: index_race_change_alerts_on_candidacy_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_race_change_alerts_on_candidacy_id ON public.race_change_alerts USING btree (candidacy_id);


--
-- Name: index_race_change_alerts_on_election_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_race_change_alerts_on_election_id ON public.race_change_alerts USING btree (election_id);


--
-- Name: index_race_change_alerts_on_person_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_race_change_alerts_on_person_id ON public.race_change_alerts USING btree (person_id);


--
-- Name: index_race_change_alerts_on_race_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_race_change_alerts_on_race_id ON public.race_change_alerts USING btree (race_id);


--
-- Name: index_races_on_district_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_races_on_district_id ON public.races USING btree (district_id);


--
-- Name: index_races_on_election_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_races_on_election_id ON public.races USING btree (election_id);


--
-- Name: index_races_on_election_id_and_office_id_and_district_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_races_on_election_id_and_office_id_and_district_id ON public.races USING btree (election_id, office_id, district_id) WHERE (office_id IS NOT NULL);


--
-- Name: index_races_on_ocd_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_races_on_ocd_id ON public.races USING btree (ocd_id);


--
-- Name: index_races_on_office_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_races_on_office_id ON public.races USING btree (office_id);


--
-- Name: index_races_on_primary_race_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_races_on_primary_race_id ON public.races USING btree (primary_race_id);


--
-- Name: index_races_pending_review; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_races_pending_review ON public.races USING btree (verified) WHERE (verified = false);


--
-- Name: index_retention_snapshots_on_week_start; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_retention_snapshots_on_week_start ON public.retention_snapshots USING btree (week_start);


--
-- Name: index_sessions_on_ip_address; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_sessions_on_ip_address ON public.sessions USING btree (ip_address);


--
-- Name: index_sessions_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_sessions_on_user_id ON public.sessions USING btree (user_id);


--
-- Name: index_short_links_on_code; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_short_links_on_code ON public.short_links USING btree (code);


--
-- Name: index_short_links_on_original_url; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_short_links_on_original_url ON public.short_links USING btree (original_url);


--
-- Name: index_social_connections_on_organization_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_social_connections_on_organization_id ON public.social_connections USING btree (organization_id);


--
-- Name: index_social_connections_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_social_connections_on_user_id ON public.social_connections USING btree (user_id);


--
-- Name: index_solid_cable_messages_on_channel; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_solid_cable_messages_on_channel ON public.solid_cable_messages USING btree (channel);


--
-- Name: index_solid_cable_messages_on_channel_hash; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_solid_cable_messages_on_channel_hash ON public.solid_cable_messages USING btree (channel_hash);


--
-- Name: index_solid_cable_messages_on_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_solid_cable_messages_on_created_at ON public.solid_cable_messages USING btree (created_at);


--
-- Name: index_spam_tests_on_mailreach_test_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_spam_tests_on_mailreach_test_id ON public.spam_tests USING btree (mailreach_test_id);


--
-- Name: index_spam_tests_on_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_spam_tests_on_status ON public.spam_tests USING btree (status);


--
-- Name: index_stories_on_latest_post_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_stories_on_latest_post_at ON public.stories USING btree (latest_post_at);


--
-- Name: index_stories_on_representative_post_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_stories_on_representative_post_id ON public.stories USING btree (representative_post_id);


--
-- Name: index_stories_on_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_stories_on_status ON public.stories USING btree (status);


--
-- Name: index_story_channels_on_channel_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_story_channels_on_channel_id ON public.story_channels USING btree (channel_id);


--
-- Name: index_story_channels_on_story_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_story_channels_on_story_id ON public.story_channels USING btree (story_id);


--
-- Name: index_story_posts_on_post_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_story_posts_on_post_id ON public.story_posts USING btree (post_id);


--
-- Name: index_story_posts_on_story_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_story_posts_on_story_id ON public.story_posts USING btree (story_id);


--
-- Name: index_stripe_payments_on_stripe_session_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_stripe_payments_on_stripe_session_id ON public.stripe_payments USING btree (stripe_session_id);


--
-- Name: index_stripe_payments_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_stripe_payments_on_user_id ON public.stripe_payments USING btree (user_id);


--
-- Name: index_takedown_hashes_on_content_hash; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_takedown_hashes_on_content_hash ON public.takedown_hashes USING btree (content_hash);


--
-- Name: index_takedown_hashes_on_content_media_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_takedown_hashes_on_content_media_id ON public.takedown_hashes USING btree (content_media_id);


--
-- Name: index_team_members_on_display_order; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_team_members_on_display_order ON public.team_members USING btree (display_order);


--
-- Name: index_tweet_links_on_linked_content_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_tweet_links_on_linked_content_id ON public.tweet_links USING btree (linked_content_id);


--
-- Name: index_tweet_links_on_linked_content_id_and_x_account_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_tweet_links_on_linked_content_id_and_x_account_id ON public.tweet_links USING btree (linked_content_id, x_account_id);


--
-- Name: index_tweet_links_on_tweet_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_tweet_links_on_tweet_id ON public.tweet_links USING btree (tweet_id);


--
-- Name: index_tweet_links_on_x_account_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_tweet_links_on_x_account_id ON public.tweet_links USING btree (x_account_id);


--
-- Name: index_user_channel_preferences_on_channel_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_user_channel_preferences_on_channel_id ON public.user_channel_preferences USING btree (channel_id);


--
-- Name: index_user_channel_preferences_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_user_channel_preferences_on_user_id ON public.user_channel_preferences USING btree (user_id);


--
-- Name: index_user_channel_preferences_on_user_id_and_channel_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_user_channel_preferences_on_user_id_and_channel_id ON public.user_channel_preferences USING btree (user_id, channel_id);


--
-- Name: index_user_emails_on_conversation_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_user_emails_on_conversation_id ON public.user_emails USING btree (conversation_id);


--
-- Name: index_user_emails_on_digest_run_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_user_emails_on_digest_run_id ON public.user_emails USING btree (digest_run_id);


--
-- Name: index_user_emails_on_digest_run_id_and_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_user_emails_on_digest_run_id_and_user_id ON public.user_emails USING btree (digest_run_id, user_id) WHERE (digest_run_id IS NOT NULL);


--
-- Name: index_user_emails_on_edited_by_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_user_emails_on_edited_by_id ON public.user_emails USING btree (edited_by_id);


--
-- Name: index_user_emails_on_email_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_user_emails_on_email_type ON public.user_emails USING btree (email_type);


--
-- Name: index_user_emails_on_event_email_run_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_user_emails_on_event_email_run_id ON public.user_emails USING btree (event_email_run_id);


--
-- Name: index_user_emails_on_event_invitation_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_user_emails_on_event_invitation_id ON public.user_emails USING btree (event_invitation_id);


--
-- Name: index_user_emails_on_reminder_for_email_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_user_emails_on_reminder_for_email_id ON public.user_emails USING btree (reminder_for_email_id);


--
-- Name: index_user_emails_on_reply_token; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_user_emails_on_reply_token ON public.user_emails USING btree (reply_token) WHERE (reply_token IS NOT NULL);


--
-- Name: index_user_emails_on_sent_message_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_user_emails_on_sent_message_id ON public.user_emails USING btree (sent_message_id) WHERE (sent_message_id IS NOT NULL);


--
-- Name: index_user_emails_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_user_emails_on_user_id ON public.user_emails USING btree (user_id);


--
-- Name: index_user_emails_on_user_id_and_email_type_and_outreach_step; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_user_emails_on_user_id_and_email_type_and_outreach_step ON public.user_emails USING btree (user_id, email_type, outreach_step);


--
-- Name: index_user_emails_on_user_status_sent; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_user_emails_on_user_status_sent ON public.user_emails USING btree (user_id, status, sent_at DESC);


--
-- Name: index_user_emails_unique_active_draft_per_reply; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_user_emails_unique_active_draft_per_reply ON public.user_emails USING btree (in_response_to_reply_id) WHERE ((in_response_to_reply_id IS NOT NULL) AND ((status)::text <> ALL (ARRAY[('sent'::character varying)::text, ('bounced'::character varying)::text])));


--
-- Name: index_user_emails_unique_active_reminder_per_email; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_user_emails_unique_active_reminder_per_email ON public.user_emails USING btree (reminder_for_email_id) WHERE ((reminder_for_email_id IS NOT NULL) AND ((status)::text <> ALL (ARRAY[('sent'::character varying)::text, ('bounced'::character varying)::text])));


--
-- Name: index_user_memories_on_channel_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_user_memories_on_channel_id ON public.user_memories USING btree (channel_id);


--
-- Name: index_user_memories_on_embedding; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_user_memories_on_embedding ON public.user_memories USING hnsw (embedding public.vector_cosine_ops);


--
-- Name: index_user_memories_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_user_memories_on_user_id ON public.user_memories USING btree (user_id);


--
-- Name: index_user_memories_on_user_id_and_category; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_user_memories_on_user_id_and_category ON public.user_memories USING btree (user_id, category);


--
-- Name: index_user_memories_on_user_id_and_channel_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_user_memories_on_user_id_and_channel_id ON public.user_memories USING btree (user_id, channel_id);


--
-- Name: index_user_memories_on_user_id_and_memory_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_user_memories_on_user_id_and_memory_type ON public.user_memories USING btree (user_id, memory_type);


--
-- Name: index_user_memories_on_user_id_and_superseded; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_user_memories_on_user_id_and_superseded ON public.user_memories USING btree (user_id, superseded);


--
-- Name: index_user_notes_on_author_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_user_notes_on_author_id ON public.user_notes USING btree (author_id);


--
-- Name: index_user_notes_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_user_notes_on_user_id ON public.user_notes USING btree (user_id);


--
-- Name: index_user_notes_on_user_id_and_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_user_notes_on_user_id_and_created_at ON public.user_notes USING btree (user_id, created_at);


--
-- Name: index_user_organization_matches_on_organization_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_user_organization_matches_on_organization_id ON public.user_organization_matches USING btree (organization_id);


--
-- Name: index_user_organization_matches_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_user_organization_matches_on_user_id ON public.user_organization_matches USING btree (user_id);


--
-- Name: index_user_organization_matches_on_user_id_and_match_score; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_user_organization_matches_on_user_id_and_match_score ON public.user_organization_matches USING btree (user_id, match_score);


--
-- Name: index_user_organization_matches_on_user_id_and_organization_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_user_organization_matches_on_user_id_and_organization_id ON public.user_organization_matches USING btree (user_id, organization_id);


--
-- Name: index_user_organization_matches_on_user_id_and_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_user_organization_matches_on_user_id_and_status ON public.user_organization_matches USING btree (user_id, status);


--
-- Name: index_user_political_profiles_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_user_political_profiles_on_user_id ON public.user_political_profiles USING btree (user_id);


--
-- Name: index_user_replies_on_conversation_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_user_replies_on_conversation_id ON public.user_replies USING btree (conversation_id);


--
-- Name: index_user_replies_on_inbox_status_and_conversation_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_user_replies_on_inbox_status_and_conversation_id ON public.user_replies USING btree (inbox_status, conversation_id);


--
-- Name: index_user_replies_on_inbox_status_and_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_user_replies_on_inbox_status_and_created_at ON public.user_replies USING btree (inbox_status, created_at DESC);


--
-- Name: index_user_replies_on_message_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_user_replies_on_message_id ON public.user_replies USING btree (message_id);


--
-- Name: index_user_replies_on_resend_email_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_user_replies_on_resend_email_id ON public.user_replies USING btree (resend_email_id) WHERE (resend_email_id IS NOT NULL);


--
-- Name: index_user_replies_on_user_email_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_user_replies_on_user_email_id ON public.user_replies USING btree (user_email_id);


--
-- Name: index_user_replies_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_user_replies_on_user_id ON public.user_replies USING btree (user_id);


--
-- Name: index_users_on_blocked; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_users_on_blocked ON public.users USING btree (blocked_at) WHERE (blocked_at IS NOT NULL);


--
-- Name: index_users_on_email_address; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_users_on_email_address ON public.users USING btree (email_address);


--
-- Name: index_users_on_last_sign_in_ip; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_users_on_last_sign_in_ip ON public.users USING btree (last_sign_in_ip);


--
-- Name: index_users_on_merged_into_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_users_on_merged_into_id ON public.users USING btree (merged_into_id);


--
-- Name: index_users_on_ocd_ids; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_users_on_ocd_ids ON public.users USING gin (ocd_ids);


--
-- Name: index_users_on_primary_district_type_and_primary_district_code; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_users_on_primary_district_type_and_primary_district_code ON public.users USING btree (primary_district_type, primary_district_code);


--
-- Name: index_users_on_profile_embedding; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_users_on_profile_embedding ON public.users USING hnsw (profile_embedding public.vector_cosine_ops);


--
-- Name: index_users_on_provider_and_uid; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_users_on_provider_and_uid ON public.users USING btree (provider, uid) WHERE ((provider IS NOT NULL) AND (uid IS NOT NULL));


--
-- Name: index_users_on_registration_ip; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_users_on_registration_ip ON public.users USING btree (registration_ip);


--
-- Name: index_versions_on_item_type_and_item_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_versions_on_item_type_and_item_id ON public.versions USING btree (item_type, item_id);


--
-- Name: index_video_gen_sources_on_content_media_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_video_gen_sources_on_content_media_id ON public.video_gen_sources USING btree (content_media_id);


--
-- Name: index_video_gen_sources_on_content_source_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_video_gen_sources_on_content_source_id ON public.video_gen_sources USING btree (content_source_id);


--
-- Name: index_video_gen_sources_on_video_gen_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_video_gen_sources_on_video_gen_id ON public.video_gen_sources USING btree (video_gen_id);


--
-- Name: index_video_gens_on_created_by_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_video_gens_on_created_by_id ON public.video_gens USING btree (created_by_id);


--
-- Name: index_video_gens_on_mosaic_run_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_video_gens_on_mosaic_run_id ON public.video_gens USING btree (mosaic_run_id) WHERE (mosaic_run_id IS NOT NULL);


--
-- Name: index_video_gens_on_post_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_video_gens_on_post_id ON public.video_gens USING btree (post_id);


--
-- Name: index_video_gens_on_reviewed_by_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_video_gens_on_reviewed_by_id ON public.video_gens USING btree (reviewed_by_id);


--
-- Name: index_video_gens_on_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_video_gens_on_status ON public.video_gens USING btree (status);


--
-- Name: index_video_gens_on_x_post_id_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_video_gens_on_x_post_id_unique ON public.video_gens USING btree (x_post_id) WHERE (x_post_id IS NOT NULL);


--
-- Name: index_voice_lab_runs_on_content_bundle_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_voice_lab_runs_on_content_bundle_id ON public.voice_lab_runs USING btree (content_bundle_id);


--
-- Name: index_voice_lab_runs_on_run_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_voice_lab_runs_on_run_type ON public.voice_lab_runs USING btree (run_type);


--
-- Name: index_voice_lab_runs_on_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_voice_lab_runs_on_status ON public.voice_lab_runs USING btree (status);


--
-- Name: index_voice_lab_runs_on_target_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_voice_lab_runs_on_target_user_id ON public.voice_lab_runs USING btree (target_user_id);


--
-- Name: index_voice_lab_runs_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_voice_lab_runs_on_user_id ON public.voice_lab_runs USING btree (user_id);


--
-- Name: index_voice_lab_runs_on_writing_context_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_voice_lab_runs_on_writing_context_id ON public.voice_lab_runs USING btree (writing_context_id);


--
-- Name: index_voice_lab_runs_on_writing_voice_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_voice_lab_runs_on_writing_voice_id ON public.voice_lab_runs USING btree (writing_voice_id);


--
-- Name: index_voice_lab_runs_on_writing_voice_id_and_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_voice_lab_runs_on_writing_voice_id_and_created_at ON public.voice_lab_runs USING btree (writing_voice_id, created_at);


--
-- Name: index_writers_on_canonical_name; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_writers_on_canonical_name ON public.writers USING btree (canonical_name);


--
-- Name: index_writers_on_publication_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_writers_on_publication_id ON public.writers USING btree (publication_id);


--
-- Name: index_writers_on_slug; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_writers_on_slug ON public.writers USING btree (slug);


--
-- Name: index_writing_contexts_on_cloned_from_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_writing_contexts_on_cloned_from_id ON public.writing_contexts USING btree (cloned_from_id);


--
-- Name: index_writing_contexts_on_slug; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_writing_contexts_on_slug ON public.writing_contexts USING btree (slug);


--
-- Name: index_writing_contexts_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_writing_contexts_on_user_id ON public.writing_contexts USING btree (user_id);


--
-- Name: index_writing_contexts_on_user_id_and_is_global; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_writing_contexts_on_user_id_and_is_global ON public.writing_contexts USING btree (user_id, is_global);


--
-- Name: index_writing_contexts_on_writing_voice_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_writing_contexts_on_writing_voice_id ON public.writing_contexts USING btree (writing_voice_id);


--
-- Name: index_writing_voices_on_extraction_bundle_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_writing_voices_on_extraction_bundle_id ON public.writing_voices USING btree (extraction_bundle_id);


--
-- Name: index_writing_voices_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_writing_voices_on_user_id ON public.writing_voices USING btree (user_id);


--
-- Name: index_writing_voices_on_user_id_and_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_writing_voices_on_user_id_and_status ON public.writing_voices USING btree (user_id, status);


--
-- Name: index_writing_voices_on_user_primary; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_writing_voices_on_user_primary ON public.writing_voices USING btree (user_id, is_primary) WHERE (is_primary = true);


--
-- Name: index_x_accounts_on_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_x_accounts_on_active ON public.x_accounts USING btree (active);


--
-- Name: index_x_accounts_on_is_garry; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_x_accounts_on_is_garry ON public.x_accounts USING btree (is_garry);


--
-- Name: index_x_accounts_on_organization_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_x_accounts_on_organization_id ON public.x_accounts USING btree (organization_id);


--
-- Name: index_x_accounts_on_username; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_x_accounts_on_username ON public.x_accounts USING btree (username);


--
-- Name: index_x_accounts_on_writer_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_x_accounts_on_writer_id ON public.x_accounts USING btree (writer_id);


--
-- Name: index_x_posts_on_author_username_and_tweeted_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_x_posts_on_author_username_and_tweeted_at ON public.x_posts USING btree (author_username, tweeted_at);


--
-- Name: index_x_posts_on_channel_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_x_posts_on_channel_id ON public.x_posts USING btree (channel_id);


--
-- Name: index_x_posts_on_content_bundle_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_x_posts_on_content_bundle_id ON public.x_posts USING btree (content_bundle_id);


--
-- Name: index_x_posts_on_content_source_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_x_posts_on_content_source_id ON public.x_posts USING btree (content_source_id);


--
-- Name: index_x_posts_on_conversation_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_x_posts_on_conversation_id ON public.x_posts USING btree (conversation_id);


--
-- Name: index_x_posts_on_degraded_reason; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_x_posts_on_degraded_reason ON public.x_posts USING btree (degraded_reason);


--
-- Name: index_x_posts_on_in_reply_to_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_x_posts_on_in_reply_to_id ON public.x_posts USING btree (in_reply_to_id);


--
-- Name: index_x_posts_on_post_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_x_posts_on_post_id ON public.x_posts USING btree (post_id);


--
-- Name: index_x_posts_on_processing_attempted_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_x_posts_on_processing_attempted_at ON public.x_posts USING btree (processing_attempted_at);


--
-- Name: index_x_posts_on_processing_step; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_x_posts_on_processing_step ON public.x_posts USING btree (processing_step);


--
-- Name: index_x_posts_on_quoted_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_x_posts_on_quoted_id ON public.x_posts USING btree (quoted_id);


--
-- Name: index_x_posts_on_reposted_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_x_posts_on_reposted_id ON public.x_posts USING btree (reposted_id);


--
-- Name: index_x_posts_on_tweet_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_x_posts_on_tweet_id ON public.x_posts USING btree (tweet_id);


--
-- Name: index_x_posts_on_x_account_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_x_posts_on_x_account_id ON public.x_posts USING btree (x_account_id);


--
-- Name: index_x_posts_on_x_account_id_and_tweeted_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_x_posts_on_x_account_id_and_tweeted_at ON public.x_posts USING btree (x_account_id, tweeted_at);


--
-- Name: index_x_threads_on_created_by_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_x_threads_on_created_by_id ON public.x_threads USING btree (created_by_id);


--
-- Name: index_x_threads_on_post_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_x_threads_on_post_id ON public.x_threads USING btree (post_id);


--
-- Name: index_x_threads_on_post_id_and_target_account; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_x_threads_on_post_id_and_target_account ON public.x_threads USING btree (post_id, target_account);


--
-- Name: index_x_threads_on_posted_by_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_x_threads_on_posted_by_id ON public.x_threads USING btree (posted_by_id);


--
-- Name: index_x_threads_on_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_x_threads_on_status ON public.x_threads USING btree (status);


--
-- Name: index_x_threads_on_status_and_scheduled_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_x_threads_on_status_and_scheduled_at ON public.x_threads USING btree (status, scheduled_at);


--
-- Name: index_x_threads_on_writing_voice_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_x_threads_on_writing_voice_id ON public.x_threads USING btree (writing_voice_id);


--
-- Name: content_sources content_sources_search_vector_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER content_sources_search_vector_update BEFORE INSERT OR UPDATE OF title, generated_summary ON public.content_sources FOR EACH ROW EXECUTE FUNCTION public.content_sources_search_vector_trigger();


--
-- Name: posts posts_search_vector_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER posts_search_vector_update BEFORE INSERT OR UPDATE OF title, subtitle, structured_content ON public.posts FOR EACH ROW EXECUTE FUNCTION public.posts_search_vector_trigger();


--
-- Name: permaslugs fk_rails_00e924637c; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.permaslugs
    ADD CONSTRAINT fk_rails_00e924637c FOREIGN KEY (post_id) REFERENCES public.posts(id);


--
-- Name: posts fk_rails_0181bc0e5c; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.posts
    ADD CONSTRAINT fk_rails_0181bc0e5c FOREIGN KEY (featured_content_media_id) REFERENCES public.content_media(id);


--
-- Name: candidacies fk_rails_01a916123b; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.candidacies
    ADD CONSTRAINT fk_rails_01a916123b FOREIGN KEY (person_id) REFERENCES public.people(id);


--
-- Name: link_clicks fk_rails_029e05d192; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.link_clicks
    ADD CONSTRAINT fk_rails_029e05d192 FOREIGN KEY (short_link_id) REFERENCES public.short_links(id);


--
-- Name: voice_lab_runs fk_rails_02d46334d4; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.voice_lab_runs
    ADD CONSTRAINT fk_rails_02d46334d4 FOREIGN KEY (target_user_id) REFERENCES public.users(id);


--
-- Name: action_group_memberships fk_rails_0307dc9595; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.action_group_memberships
    ADD CONSTRAINT fk_rails_0307dc9595 FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: x_posts fk_rails_031c9f1f2c; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.x_posts
    ADD CONSTRAINT fk_rails_031c9f1f2c FOREIGN KEY (in_reply_to_id) REFERENCES public.x_posts(id);


--
-- Name: comments fk_rails_03de2dc08c; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.comments
    ADD CONSTRAINT fk_rails_03de2dc08c FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: article_crawls fk_rails_04587f8995; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.article_crawls
    ADD CONSTRAINT fk_rails_04587f8995 FOREIGN KEY (crawl_run_id) REFERENCES public.crawl_runs(id);


--
-- Name: action_group_memberships fk_rails_04c468dbee; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.action_group_memberships
    ADD CONSTRAINT fk_rails_04c468dbee FOREIGN KEY (action_group_id) REFERENCES public.action_groups(id);


--
-- Name: posts fk_rails_04d13ef8c7; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.posts
    ADD CONSTRAINT fk_rails_04d13ef8c7 FOREIGN KEY (author_id) REFERENCES public.users(id);


--
-- Name: device_sightings fk_rails_070b7879eb; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.device_sightings
    ADD CONSTRAINT fk_rails_070b7879eb FOREIGN KEY (device_fingerprint_id) REFERENCES public.device_fingerprints(id);


--
-- Name: event_meeting_emails fk_rails_0985c6f299; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_meeting_emails
    ADD CONSTRAINT fk_rails_0985c6f299 FOREIGN KEY (event_meeting_group_id) REFERENCES public.event_meeting_groups(id);


--
-- Name: x_threads fk_rails_0a289097a8; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.x_threads
    ADD CONSTRAINT fk_rails_0a289097a8 FOREIGN KEY (created_by_id) REFERENCES public.users(id);


--
-- Name: meetings fk_rails_0b57aebb61; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meetings
    ADD CONSTRAINT fk_rails_0b57aebb61 FOREIGN KEY (content_source_id) REFERENCES public.content_sources(id);


--
-- Name: posts fk_rails_0bef75fa87; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.posts
    ADD CONSTRAINT fk_rails_0bef75fa87 FOREIGN KEY (article_idea_id) REFERENCES public.article_ideas(id);


--
-- Name: device_sightings fk_rails_0e68d08151; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.device_sightings
    ADD CONSTRAINT fk_rails_0e68d08151 FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: x_posts fk_rails_1069cc1479; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.x_posts
    ADD CONSTRAINT fk_rails_1069cc1479 FOREIGN KEY (channel_id) REFERENCES public.channels(id) ON DELETE SET NULL;


--
-- Name: districts fk_rails_10b0286cb8; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.districts
    ADD CONSTRAINT fk_rails_10b0286cb8 FOREIGN KEY (jurisdiction_id) REFERENCES public.jurisdictions(id);


--
-- Name: enrichment_runs fk_rails_115e0b0356; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.enrichment_runs
    ADD CONSTRAINT fk_rails_115e0b0356 FOREIGN KEY (election_id) REFERENCES public.elections(id);


--
-- Name: article_ideas fk_rails_12a4f70ccd; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.article_ideas
    ADD CONSTRAINT fk_rails_12a4f70ccd FOREIGN KEY (post_id) REFERENCES public.posts(id) ON DELETE SET NULL;


--
-- Name: article_entity_mentions fk_rails_142a0819b2; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.article_entity_mentions
    ADD CONSTRAINT fk_rails_142a0819b2 FOREIGN KEY (entity_id) REFERENCES public.entities(id);


--
-- Name: writing_contexts fk_rails_14c796558b; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.writing_contexts
    ADD CONSTRAINT fk_rails_14c796558b FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: user_emails fk_rails_164a616cfb; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_emails
    ADD CONSTRAINT fk_rails_164a616cfb FOREIGN KEY (conversation_id) REFERENCES public.user_emails(id);


--
-- Name: processing_runs fk_rails_185eb3110c; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.processing_runs
    ADD CONSTRAINT fk_rails_185eb3110c FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: meeting_broadcasts fk_rails_19045198b3; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_broadcasts
    ADD CONSTRAINT fk_rails_19045198b3 FOREIGN KEY (meeting_id) REFERENCES public.meetings(id);


--
-- Name: post_bundle_associations fk_rails_1996a63644; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.post_bundle_associations
    ADD CONSTRAINT fk_rails_1996a63644 FOREIGN KEY (content_bundle_id) REFERENCES public.content_bundles(id);


--
-- Name: bookmark_folders fk_rails_19caa7332f; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bookmark_folders
    ADD CONSTRAINT fk_rails_19caa7332f FOREIGN KEY (created_by_id) REFERENCES public.users(id);


--
-- Name: story_channels fk_rails_1a65bed0c6; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.story_channels
    ADD CONSTRAINT fk_rails_1a65bed0c6 FOREIGN KEY (story_id) REFERENCES public.stories(id);


--
-- Name: admin_audit_events fk_rails_1b9f64c4cc; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.admin_audit_events
    ADD CONSTRAINT fk_rails_1b9f64c4cc FOREIGN KEY (admin_user_id) REFERENCES public.users(id);


--
-- Name: bundle_merge_groups fk_rails_1dfd9417e8; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bundle_merge_groups
    ADD CONSTRAINT fk_rails_1dfd9417e8 FOREIGN KEY (merged_by_id) REFERENCES public.users(id);


--
-- Name: meeting_events fk_rails_1f567ae28e; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_events
    ADD CONSTRAINT fk_rails_1f567ae28e FOREIGN KEY (meeting_agenda_item_id) REFERENCES public.meeting_agenda_items(id);


--
-- Name: incumbents fk_rails_2284251647; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incumbents
    ADD CONSTRAINT fk_rails_2284251647 FOREIGN KEY (person_id) REFERENCES public.people(id);


--
-- Name: candidacies fk_rails_22bde68d1f; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.candidacies
    ADD CONSTRAINT fk_rails_22bde68d1f FOREIGN KEY (enrichment_run_id) REFERENCES public.enrichment_runs(id);


--
-- Name: email_events fk_rails_23e270027b; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.email_events
    ADD CONSTRAINT fk_rails_23e270027b FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: bundle_merge_candidates fk_rails_247df1368c; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bundle_merge_candidates
    ADD CONSTRAINT fk_rails_247df1368c FOREIGN KEY (bundle_merge_group_id) REFERENCES public.bundle_merge_groups(id);


--
-- Name: post_notes fk_rails_24ea1bced5; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.post_notes
    ADD CONSTRAINT fk_rails_24ea1bced5 FOREIGN KEY (resolved_by_id) REFERENCES public.users(id);


--
-- Name: news_scans fk_rails_2836444518; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.news_scans
    ADD CONSTRAINT fk_rails_2836444518 FOREIGN KEY (story_id) REFERENCES public.stories(id);


--
-- Name: incumbents fk_rails_29a7079de7; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incumbents
    ADD CONSTRAINT fk_rails_29a7079de7 FOREIGN KEY (district_id) REFERENCES public.districts(id);


--
-- Name: x_accounts fk_rails_2c08fa28d5; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.x_accounts
    ADD CONSTRAINT fk_rails_2c08fa28d5 FOREIGN KEY (organization_id) REFERENCES public.organizations(id);


--
-- Name: crawl_runs fk_rails_2c17ca4175; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crawl_runs
    ADD CONSTRAINT fk_rails_2c17ca4175 FOREIGN KEY (publication_id) REFERENCES public.publications(id);


--
-- Name: comment_subscriptions fk_rails_2ccaecbb0a; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.comment_subscriptions
    ADD CONSTRAINT fk_rails_2ccaecbb0a FOREIGN KEY (post_id) REFERENCES public.posts(id);


--
-- Name: candidacies fk_rails_2ef571e910; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.candidacies
    ADD CONSTRAINT fk_rails_2ef571e910 FOREIGN KEY (race_id) REFERENCES public.races(id);


--
-- Name: user_memories fk_rails_2f8a6463da; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_memories
    ADD CONSTRAINT fk_rails_2f8a6463da FOREIGN KEY (channel_id) REFERENCES public.channels(id) ON DELETE SET NULL;


--
-- Name: comments fk_rails_2fd19c0db7; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.comments
    ADD CONSTRAINT fk_rails_2fd19c0db7 FOREIGN KEY (post_id) REFERENCES public.posts(id);


--
-- Name: comments fk_rails_31554e7034; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.comments
    ADD CONSTRAINT fk_rails_31554e7034 FOREIGN KEY (parent_id) REFERENCES public.comments(id);


--
-- Name: race_change_alerts fk_rails_321442452c; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.race_change_alerts
    ADD CONSTRAINT fk_rails_321442452c FOREIGN KEY (race_id) REFERENCES public.races(id);


--
-- Name: article_figure_mentions fk_rails_324ce0c32a; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.article_figure_mentions
    ADD CONSTRAINT fk_rails_324ce0c32a FOREIGN KEY (figure_id) REFERENCES public.figures(id);


--
-- Name: chat_messages fk_rails_32ca7a4872; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.chat_messages
    ADD CONSTRAINT fk_rails_32ca7a4872 FOREIGN KEY (chat_conversation_id) REFERENCES public.chat_conversations(id);


--
-- Name: meeting_agenda_item_interests fk_rails_3413ffef42; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_agenda_item_interests
    ADD CONSTRAINT fk_rails_3413ffef42 FOREIGN KEY (meeting_agenda_item_id) REFERENCES public.meeting_agenda_items(id);


--
-- Name: link_clicks fk_rails_34570f3ccc; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.link_clicks
    ADD CONSTRAINT fk_rails_34570f3ccc FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: content_chunks fk_rails_34b2d57a46; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.content_chunks
    ADD CONSTRAINT fk_rails_34b2d57a46 FOREIGN KEY (content_media_id) REFERENCES public.content_media(id);


--
-- Name: email_attachments fk_rails_34b49039d1; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.email_attachments
    ADD CONSTRAINT fk_rails_34b49039d1 FOREIGN KEY (user_reply_id) REFERENCES public.user_replies(id);


--
-- Name: x_posts fk_rails_364e6002a0; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.x_posts
    ADD CONSTRAINT fk_rails_364e6002a0 FOREIGN KEY (content_bundle_id) REFERENCES public.content_bundles(id);


--
-- Name: post_authors fk_rails_36de943768; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.post_authors
    ADD CONSTRAINT fk_rails_36de943768 FOREIGN KEY (post_id) REFERENCES public.posts(id);


--
-- Name: x_posts fk_rails_374ea01a0b; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.x_posts
    ADD CONSTRAINT fk_rails_374ea01a0b FOREIGN KEY (quoted_id) REFERENCES public.x_posts(id);


--
-- Name: video_gen_sources fk_rails_379316abd7; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.video_gen_sources
    ADD CONSTRAINT fk_rails_379316abd7 FOREIGN KEY (video_gen_id) REFERENCES public.video_gens(id);


--
-- Name: publications fk_rails_39139e7f52; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.publications
    ADD CONSTRAINT fk_rails_39139e7f52 FOREIGN KEY (organization_id) REFERENCES public.organizations(id);


--
-- Name: meeting_events fk_rails_3941bd7dda; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_events
    ADD CONSTRAINT fk_rails_3941bd7dda FOREIGN KEY (meeting_id) REFERENCES public.meetings(id);


--
-- Name: draft_comments fk_rails_39d062c66b; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.draft_comments
    ADD CONSTRAINT fk_rails_39d062c66b FOREIGN KEY (post_id) REFERENCES public.posts(id);


--
-- Name: publication_insights fk_rails_3bc2ce27eb; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.publication_insights
    ADD CONSTRAINT fk_rails_3bc2ce27eb FOREIGN KEY (publication_id) REFERENCES public.publications(id);


--
-- Name: voice_lab_runs fk_rails_3c0adf8cf7; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.voice_lab_runs
    ADD CONSTRAINT fk_rails_3c0adf8cf7 FOREIGN KEY (writing_voice_id) REFERENCES public.writing_voices(id);


--
-- Name: content_sources fk_rails_3e8a661022; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.content_sources
    ADD CONSTRAINT fk_rails_3e8a661022 FOREIGN KEY (organization_id) REFERENCES public.organizations(id);


--
-- Name: meeting_vote_tallies fk_rails_40bfaa37db; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_vote_tallies
    ADD CONSTRAINT fk_rails_40bfaa37db FOREIGN KEY (meeting_event_id) REFERENCES public.meeting_events(id);


--
-- Name: block_list_matches fk_rails_40e4fa7b0a; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.block_list_matches
    ADD CONSTRAINT fk_rails_40e4fa7b0a FOREIGN KEY (blocked_account_id) REFERENCES public.blocked_accounts(id);


--
-- Name: article_views fk_rails_40ea717882; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.article_views
    ADD CONSTRAINT fk_rails_40ea717882 FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: bookmark_folder_notifiers fk_rails_4695a26732; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bookmark_folder_notifiers
    ADD CONSTRAINT fk_rails_4695a26732 FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: bundle_merge_groups fk_rails_46ab080669; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bundle_merge_groups
    ADD CONSTRAINT fk_rails_46ab080669 FOREIGN KEY (dismissed_by_id) REFERENCES public.users(id);


--
-- Name: follow_ups fk_rails_47d5d3d390; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.follow_ups
    ADD CONSTRAINT fk_rails_47d5d3d390 FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: stories fk_rails_49d937119a; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stories
    ADD CONSTRAINT fk_rails_49d937119a FOREIGN KEY (representative_post_id) REFERENCES public.posts(id);


--
-- Name: article_views fk_rails_49fa8bdd29; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.article_views
    ADD CONSTRAINT fk_rails_49fa8bdd29 FOREIGN KEY (post_id) REFERENCES public.posts(id);


--
-- Name: newsroom_memberships fk_rails_4a5f0a2384; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.newsroom_memberships
    ADD CONSTRAINT fk_rails_4a5f0a2384 FOREIGN KEY (newsroom_id) REFERENCES public.newsrooms(id);


--
-- Name: user_emails fk_rails_4b3d3275aa; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_emails
    ADD CONSTRAINT fk_rails_4b3d3275aa FOREIGN KEY (in_response_to_reply_id) REFERENCES public.user_replies(id);


--
-- Name: post_bundle_associations fk_rails_4c1e4e0a7d; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.post_bundle_associations
    ADD CONSTRAINT fk_rails_4c1e4e0a7d FOREIGN KEY (post_id) REFERENCES public.posts(id);


--
-- Name: comments fk_rails_4c620d9d6c; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.comments
    ADD CONSTRAINT fk_rails_4c620d9d6c FOREIGN KEY (moderated_by_id) REFERENCES public.users(id);


--
-- Name: event_meeting_groups fk_rails_4cd6cdd9f5; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_meeting_groups
    ADD CONSTRAINT fk_rails_4cd6cdd9f5 FOREIGN KEY (event_id) REFERENCES public.events(id);


--
-- Name: meeting_participants fk_rails_4cfc655948; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_participants
    ADD CONSTRAINT fk_rails_4cfc655948 FOREIGN KEY (person_id) REFERENCES public.people(id);


--
-- Name: bundle_merge_candidates fk_rails_4d2ea7dbcd; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bundle_merge_candidates
    ADD CONSTRAINT fk_rails_4d2ea7dbcd FOREIGN KEY (content_bundle_id) REFERENCES public.content_bundles(id);


--
-- Name: posts fk_rails_4f10afc4c1; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.posts
    ADD CONSTRAINT fk_rails_4f10afc4c1 FOREIGN KEY (writing_context_id) REFERENCES public.writing_contexts(id);


--
-- Name: article_analyses fk_rails_4f2fa1dab3; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.article_analyses
    ADD CONSTRAINT fk_rails_4f2fa1dab3 FOREIGN KEY (writer_id) REFERENCES public.writers(id);


--
-- Name: article_entity_mentions fk_rails_4fbf35d585; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.article_entity_mentions
    ADD CONSTRAINT fk_rails_4fbf35d585 FOREIGN KEY (article_analysis_id) REFERENCES public.article_analyses(id);


--
-- Name: offices fk_rails_532c598edd; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offices
    ADD CONSTRAINT fk_rails_532c598edd FOREIGN KEY (jurisdiction_id) REFERENCES public.jurisdictions(id);


--
-- Name: content_sources fk_rails_55fd177c14; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.content_sources
    ADD CONSTRAINT fk_rails_55fd177c14 FOREIGN KEY (pdf_hosted_file_id) REFERENCES public.pdf_hosted_files(id);


--
-- Name: newsroom_memberships fk_rails_5683999bb5; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.newsroom_memberships
    ADD CONSTRAINT fk_rails_5683999bb5 FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: api_usage_logs fk_rails_56c6fe7079; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_usage_logs
    ADD CONSTRAINT fk_rails_56c6fe7079 FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: event_meeting_emails fk_rails_58d1d1b9a4; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_meeting_emails
    ADD CONSTRAINT fk_rails_58d1d1b9a4 FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: meeting_chat_messages fk_rails_5f3d4bae0b; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_chat_messages
    ADD CONSTRAINT fk_rails_5f3d4bae0b FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: post_versions fk_rails_5f7c4b6bbb; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.post_versions
    ADD CONSTRAINT fk_rails_5f7c4b6bbb FOREIGN KEY (post_id) REFERENCES public.posts(id);


--
-- Name: article_analyses fk_rails_60f02c6969; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.article_analyses
    ADD CONSTRAINT fk_rails_60f02c6969 FOREIGN KEY (publication_id) REFERENCES public.publications(id);


--
-- Name: x_accounts fk_rails_615fe42775; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.x_accounts
    ADD CONSTRAINT fk_rails_615fe42775 FOREIGN KEY (writer_id) REFERENCES public.users(id);


--
-- Name: news_scans fk_rails_61a532fc6a; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.news_scans
    ADD CONSTRAINT fk_rails_61a532fc6a FOREIGN KEY (channel_id) REFERENCES public.channels(id);


--
-- Name: user_channel_preferences fk_rails_61da68148e; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_channel_preferences
    ADD CONSTRAINT fk_rails_61da68148e FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: meeting_chat_messages fk_rails_61fd27e0e0; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_chat_messages
    ADD CONSTRAINT fk_rails_61fd27e0e0 FOREIGN KEY (meeting_id) REFERENCES public.meetings(id);


--
-- Name: user_memories fk_rails_66667aed9d; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_memories
    ADD CONSTRAINT fk_rails_66667aed9d FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: story_posts fk_rails_67737c3054; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.story_posts
    ADD CONSTRAINT fk_rails_67737c3054 FOREIGN KEY (post_id) REFERENCES public.posts(id);


--
-- Name: dedup_merge_logs fk_rails_687946b88c; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dedup_merge_logs
    ADD CONSTRAINT fk_rails_687946b88c FOREIGN KEY (target_bundle_id) REFERENCES public.content_bundles(id);


--
-- Name: news_scan_clusters fk_rails_6c184abb86; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.news_scan_clusters
    ADD CONSTRAINT fk_rails_6c184abb86 FOREIGN KEY (channel_id) REFERENCES public.channels(id);


--
-- Name: content_bundles fk_rails_6e254de1a8; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.content_bundles
    ADD CONSTRAINT fk_rails_6e254de1a8 FOREIGN KEY (merge_candidate_bundle_id) REFERENCES public.content_bundles(id);


--
-- Name: meeting_agenda_item_interests fk_rails_6e298b3e2b; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_agenda_item_interests
    ADD CONSTRAINT fk_rails_6e298b3e2b FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: dedup_merge_logs fk_rails_6f2416304f; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dedup_merge_logs
    ADD CONSTRAINT fk_rails_6f2416304f FOREIGN KEY (source_bundle_id) REFERENCES public.content_bundles(id);


--
-- Name: meeting_chat_messages fk_rails_6f96b9e738; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_chat_messages
    ADD CONSTRAINT fk_rails_6f96b9e738 FOREIGN KEY (meeting_broadcast_id) REFERENCES public.meeting_broadcasts(id);


--
-- Name: user_organization_matches fk_rails_6fec66fb62; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_organization_matches
    ADD CONSTRAINT fk_rails_6fec66fb62 FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: incumbents fk_rails_6feec7da4b; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incumbents
    ADD CONSTRAINT fk_rails_6feec7da4b FOREIGN KEY (office_id) REFERENCES public.offices(id);


--
-- Name: link_clicks fk_rails_702f83b480; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.link_clicks
    ADD CONSTRAINT fk_rails_702f83b480 FOREIGN KEY (user_email_id) REFERENCES public.user_emails(id);


--
-- Name: content_bundles fk_rails_70fb61815f; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.content_bundles
    ADD CONSTRAINT fk_rails_70fb61815f FOREIGN KEY (promoted_by_id) REFERENCES public.content_bundles(id);


--
-- Name: x_posts fk_rails_733e5e7036; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.x_posts
    ADD CONSTRAINT fk_rails_733e5e7036 FOREIGN KEY (post_id) REFERENCES public.posts(id);


--
-- Name: bookmark_folder_notifiers fk_rails_7354e159cf; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bookmark_folder_notifiers
    ADD CONSTRAINT fk_rails_7354e159cf FOREIGN KEY (bookmark_folder_id) REFERENCES public.bookmark_folders(id);


--
-- Name: jurisdictions fk_rails_739f46700f; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.jurisdictions
    ADD CONSTRAINT fk_rails_739f46700f FOREIGN KEY (parent_id) REFERENCES public.jurisdictions(id);


--
-- Name: user_replies fk_rails_745fbfbada; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_replies
    ADD CONSTRAINT fk_rails_745fbfbada FOREIGN KEY (user_email_id) REFERENCES public.user_emails(id);


--
-- Name: sessions fk_rails_758836b4f0; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT fk_rails_758836b4f0 FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: sessions fk_rails_7771cddb5b; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT fk_rails_7771cddb5b FOREIGN KEY (impersonating_user_id) REFERENCES public.users(id) ON DELETE SET NULL;


--
-- Name: user_emails fk_rails_782cfed63c; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_emails
    ADD CONSTRAINT fk_rails_782cfed63c FOREIGN KEY (event_email_run_id) REFERENCES public.event_email_runs(id);


--
-- Name: stripe_payments fk_rails_78909a4d7b; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stripe_payments
    ADD CONSTRAINT fk_rails_78909a4d7b FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: takedown_hashes fk_rails_7936995360; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.takedown_hashes
    ADD CONSTRAINT fk_rails_7936995360 FOREIGN KEY (content_media_id) REFERENCES public.content_media(id);


--
-- Name: spam_tests fk_rails_79de5584d8; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.spam_tests
    ADD CONSTRAINT fk_rails_79de5584d8 FOREIGN KEY (triggered_by_id) REFERENCES public.users(id);


--
-- Name: draft_comments fk_rails_7b6e676beb; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.draft_comments
    ADD CONSTRAINT fk_rails_7b6e676beb FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: identity_blocks fk_rails_7e39a895f2; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.identity_blocks
    ADD CONSTRAINT fk_rails_7e39a895f2 FOREIGN KEY (blocked_by_id) REFERENCES public.users(id);


--
-- Name: video_gen_sources fk_rails_804cb581ea; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.video_gen_sources
    ADD CONSTRAINT fk_rails_804cb581ea FOREIGN KEY (content_media_id) REFERENCES public.content_media(id);


--
-- Name: users fk_rails_8270fec21b; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT fk_rails_8270fec21b FOREIGN KEY (merged_into_id) REFERENCES public.users(id);


--
-- Name: memberships fk_rails_84e8ff2dbd; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.memberships
    ADD CONSTRAINT fk_rails_84e8ff2dbd FOREIGN KEY (approved_by_id) REFERENCES public.users(id);


--
-- Name: posts fk_rails_857352aab5; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.posts
    ADD CONSTRAINT fk_rails_857352aab5 FOREIGN KEY (newsroom_id) REFERENCES public.newsrooms(id);


--
-- Name: video_gens fk_rails_85be484fdd; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.video_gens
    ADD CONSTRAINT fk_rails_85be484fdd FOREIGN KEY (post_id) REFERENCES public.posts(id);


--
-- Name: post_versions fk_rails_87ac6a9aa0; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.post_versions
    ADD CONSTRAINT fk_rails_87ac6a9aa0 FOREIGN KEY (superseded_by_processing_run_id) REFERENCES public.processing_runs(id);


--
-- Name: chat_messages fk_rails_887067f772; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.chat_messages
    ADD CONSTRAINT fk_rails_887067f772 FOREIGN KEY (channel_id) REFERENCES public.channels(id);


--
-- Name: digest_runs fk_rails_8874fed4b9; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.digest_runs
    ADD CONSTRAINT fk_rails_8874fed4b9 FOREIGN KEY (writing_voice_id) REFERENCES public.writing_voices(id);


--
-- Name: tweet_links fk_rails_8971acb326; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tweet_links
    ADD CONSTRAINT fk_rails_8971acb326 FOREIGN KEY (linked_content_id) REFERENCES public.content_sources(id);


--
-- Name: races fk_rails_899b7797c6; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.races
    ADD CONSTRAINT fk_rails_899b7797c6 FOREIGN KEY (office_id) REFERENCES public.offices(id);


--
-- Name: content_bundle_items fk_rails_8b1ab78546; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.content_bundle_items
    ADD CONSTRAINT fk_rails_8b1ab78546 FOREIGN KEY (content_bundle_id) REFERENCES public.content_bundles(id);


--
-- Name: candidates fk_rails_8b69f7bf42; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.candidates
    ADD CONSTRAINT fk_rails_8b69f7bf42 FOREIGN KEY (race_id) REFERENCES public.races(id);


--
-- Name: x_threads fk_rails_8b71891d34; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.x_threads
    ADD CONSTRAINT fk_rails_8b71891d34 FOREIGN KEY (post_id) REFERENCES public.posts(id);


--
-- Name: meeting_events fk_rails_8be42a455f; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_events
    ADD CONSTRAINT fk_rails_8be42a455f FOREIGN KEY (seconded_by_id) REFERENCES public.people(id);


--
-- Name: device_blocks fk_rails_8c8823d4ec; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.device_blocks
    ADD CONSTRAINT fk_rails_8c8823d4ec FOREIGN KEY (blocked_by_id) REFERENCES public.users(id);


--
-- Name: user_emails fk_rails_8e47553f4e; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_emails
    ADD CONSTRAINT fk_rails_8e47553f4e FOREIGN KEY (event_invitation_id) REFERENCES public.event_invitations(id);


--
-- Name: posts fk_rails_8f392f1784; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.posts
    ADD CONSTRAINT fk_rails_8f392f1784 FOREIGN KEY (writing_voice_id) REFERENCES public.writing_voices(id);


--
-- Name: writing_contexts fk_rails_8fadda62a5; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.writing_contexts
    ADD CONSTRAINT fk_rails_8fadda62a5 FOREIGN KEY (writing_voice_id) REFERENCES public.writing_voices(id);


--
-- Name: meeting_events fk_rails_8fe78d3eb2; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_events
    ADD CONSTRAINT fk_rails_8fe78d3eb2 FOREIGN KEY (moved_by_id) REFERENCES public.people(id);


--
-- Name: meeting_agenda_items fk_rails_9089886cdd; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_agenda_items
    ADD CONSTRAINT fk_rails_9089886cdd FOREIGN KEY (meeting_id) REFERENCES public.meetings(id);


--
-- Name: linked_emails fk_rails_911644fdcd; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.linked_emails
    ADD CONSTRAINT fk_rails_911644fdcd FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: ballot_measures fk_rails_9305a41755; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ballot_measures
    ADD CONSTRAINT fk_rails_9305a41755 FOREIGN KEY (election_id) REFERENCES public.elections(id);


--
-- Name: content_sources fk_rails_97a213da45; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.content_sources
    ADD CONSTRAINT fk_rails_97a213da45 FOREIGN KEY (writer_id) REFERENCES public.writers(id);


--
-- Name: news_scan_articles fk_rails_97c16ed23c; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.news_scan_articles
    ADD CONSTRAINT fk_rails_97c16ed23c FOREIGN KEY (news_scan_id) REFERENCES public.news_scans(id);


--
-- Name: tweet_links fk_rails_98a4f49e22; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tweet_links
    ADD CONSTRAINT fk_rails_98a4f49e22 FOREIGN KEY (tweet_id) REFERENCES public.content_sources(id);


--
-- Name: memberships fk_rails_99326fb65d; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.memberships
    ADD CONSTRAINT fk_rails_99326fb65d FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: active_storage_variant_records fk_rails_993965df05; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.active_storage_variant_records
    ADD CONSTRAINT fk_rails_993965df05 FOREIGN KEY (blob_id) REFERENCES public.active_storage_blobs(id);


--
-- Name: login_events fk_rails_9b3abaedfe; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.login_events
    ADD CONSTRAINT fk_rails_9b3abaedfe FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: user_notes fk_rails_9bcd528c60; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_notes
    ADD CONSTRAINT fk_rails_9bcd528c60 FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: content_bundles fk_rails_9cc7ec65f6; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.content_bundles
    ADD CONSTRAINT fk_rails_9cc7ec65f6 FOREIGN KEY (merged_into_id) REFERENCES public.content_bundles(id);


--
-- Name: ballot_measures fk_rails_9d1106d978; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ballot_measures
    ADD CONSTRAINT fk_rails_9d1106d978 FOREIGN KEY (jurisdiction_id) REFERENCES public.jurisdictions(id);


--
-- Name: event_invitations fk_rails_9d17290119; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_invitations
    ADD CONSTRAINT fk_rails_9d17290119 FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: highlight_sets fk_rails_9d5abd6600; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.highlight_sets
    ADD CONSTRAINT fk_rails_9d5abd6600 FOREIGN KEY (content_media_id) REFERENCES public.content_media(id);


--
-- Name: user_emails fk_rails_a1c8de960c; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_emails
    ADD CONSTRAINT fk_rails_a1c8de960c FOREIGN KEY (edited_by_id) REFERENCES public.users(id);


--
-- Name: video_gen_sources fk_rails_a308300f97; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.video_gen_sources
    ADD CONSTRAINT fk_rails_a308300f97 FOREIGN KEY (content_source_id) REFERENCES public.content_sources(id);


--
-- Name: content_sources fk_rails_a45f8190c7; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.content_sources
    ADD CONSTRAINT fk_rails_a45f8190c7 FOREIGN KEY (parent_content_source_id) REFERENCES public.content_sources(id);


--
-- Name: story_channels fk_rails_a57ed32345; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.story_channels
    ADD CONSTRAINT fk_rails_a57ed32345 FOREIGN KEY (channel_id) REFERENCES public.channels(id);


--
-- Name: user_political_profiles fk_rails_a6843fae1e; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_political_profiles
    ADD CONSTRAINT fk_rails_a6843fae1e FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: chat_conversations fk_rails_a871e7129c; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.chat_conversations
    ADD CONSTRAINT fk_rails_a871e7129c FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: comment_subscriptions fk_rails_ac47d62ac7; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.comment_subscriptions
    ADD CONSTRAINT fk_rails_ac47d62ac7 FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: meeting_events fk_rails_ac5d1f2ce3; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_events
    ADD CONSTRAINT fk_rails_ac5d1f2ce3 FOREIGN KEY (person_id) REFERENCES public.people(id);


--
-- Name: writing_voices fk_rails_accbfca870; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.writing_voices
    ADD CONSTRAINT fk_rails_accbfca870 FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: meeting_participants fk_rails_ad58214d14; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_participants
    ADD CONSTRAINT fk_rails_ad58214d14 FOREIGN KEY (meeting_id) REFERENCES public.meetings(id);


--
-- Name: article_ideas fk_rails_ad7c9b573f; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.article_ideas
    ADD CONSTRAINT fk_rails_ad7c9b573f FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: news_scan_articles fk_rails_adcf6b3fce; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.news_scan_articles
    ADD CONSTRAINT fk_rails_adcf6b3fce FOREIGN KEY (story_id) REFERENCES public.stories(id);


--
-- Name: post_notes fk_rails_ae5c22b6dc; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.post_notes
    ADD CONSTRAINT fk_rails_ae5c22b6dc FOREIGN KEY (author_id) REFERENCES public.users(id);


--
-- Name: article_crawls fk_rails_b07f3837a0; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.article_crawls
    ADD CONSTRAINT fk_rails_b07f3837a0 FOREIGN KEY (content_source_id) REFERENCES public.content_sources(id);


--
-- Name: article_figure_mentions fk_rails_b2f52e5f35; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.article_figure_mentions
    ADD CONSTRAINT fk_rails_b2f52e5f35 FOREIGN KEY (article_analysis_id) REFERENCES public.article_analyses(id);


--
-- Name: story_posts fk_rails_b3a0b1dbb3; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.story_posts
    ADD CONSTRAINT fk_rails_b3a0b1dbb3 FOREIGN KEY (story_id) REFERENCES public.stories(id);


--
-- Name: meeting_agenda_items fk_rails_ba8b0bfedb; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_agenda_items
    ADD CONSTRAINT fk_rails_ba8b0bfedb FOREIGN KEY (channel_id) REFERENCES public.channels(id);


--
-- Name: user_emails fk_rails_bbf5d68d3e; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_emails
    ADD CONSTRAINT fk_rails_bbf5d68d3e FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: user_notes fk_rails_bc3922f34f; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_notes
    ADD CONSTRAINT fk_rails_bc3922f34f FOREIGN KEY (author_id) REFERENCES public.users(id);


--
-- Name: post_notes fk_rails_bcebfa2a5d; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.post_notes
    ADD CONSTRAINT fk_rails_bcebfa2a5d FOREIGN KEY (bookmark_folder_id) REFERENCES public.bookmark_folders(id);


--
-- Name: content_bundle_items fk_rails_bd7eaae60a; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.content_bundle_items
    ADD CONSTRAINT fk_rails_bd7eaae60a FOREIGN KEY (content_source_id) REFERENCES public.content_sources(id);


--
-- Name: video_gens fk_rails_be2bf6436d; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.video_gens
    ADD CONSTRAINT fk_rails_be2bf6436d FOREIGN KEY (created_by_id) REFERENCES public.users(id);


--
-- Name: content_bundles fk_rails_be967f39b8; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.content_bundles
    ADD CONSTRAINT fk_rails_be967f39b8 FOREIGN KEY (root_content_source_id) REFERENCES public.content_sources(id);


--
-- Name: voice_lab_runs fk_rails_bff6e2fbfa; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.voice_lab_runs
    ADD CONSTRAINT fk_rails_bff6e2fbfa FOREIGN KEY (writing_context_id) REFERENCES public.writing_contexts(id);


--
-- Name: meeting_vote_tallies fk_rails_c09d7308d5; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_vote_tallies
    ADD CONSTRAINT fk_rails_c09d7308d5 FOREIGN KEY (person_id) REFERENCES public.people(id);


--
-- Name: video_gens fk_rails_c23047c684; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.video_gens
    ADD CONSTRAINT fk_rails_c23047c684 FOREIGN KEY (reviewed_by_id) REFERENCES public.users(id);


--
-- Name: event_meeting_emails fk_rails_c2418bc645; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_meeting_emails
    ADD CONSTRAINT fk_rails_c2418bc645 FOREIGN KEY (event_id) REFERENCES public.events(id);


--
-- Name: user_replies fk_rails_c28a26a62e; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_replies
    ADD CONSTRAINT fk_rails_c28a26a62e FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: active_storage_attachments fk_rails_c3b3935057; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.active_storage_attachments
    ADD CONSTRAINT fk_rails_c3b3935057 FOREIGN KEY (blob_id) REFERENCES public.active_storage_blobs(id);


--
-- Name: video_gens fk_rails_c6c8de8b8b; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.video_gens
    ADD CONSTRAINT fk_rails_c6c8de8b8b FOREIGN KEY (x_post_id) REFERENCES public.x_posts(id);


--
-- Name: admin_audit_events fk_rails_c7c78977ff; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.admin_audit_events
    ADD CONSTRAINT fk_rails_c7c78977ff FOREIGN KEY (target_user_id) REFERENCES public.users(id) ON DELETE SET NULL;


--
-- Name: event_email_runs fk_rails_c80b7e30bb; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_email_runs
    ADD CONSTRAINT fk_rails_c80b7e30bb FOREIGN KEY (event_id) REFERENCES public.events(id);


--
-- Name: post_classifications fk_rails_cbb7271ac4; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.post_classifications
    ADD CONSTRAINT fk_rails_cbb7271ac4 FOREIGN KEY (post_id) REFERENCES public.posts(id);


--
-- Name: block_list_matches fk_rails_cdb799a992; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.block_list_matches
    ADD CONSTRAINT fk_rails_cdb799a992 FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: follow_ups fk_rails_cee94259f6; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.follow_ups
    ADD CONSTRAINT fk_rails_cee94259f6 FOREIGN KEY (resolved_by_memory_id) REFERENCES public.user_memories(id);


--
-- Name: processing_runs fk_rails_cf03d8b3b6; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.processing_runs
    ADD CONSTRAINT fk_rails_cf03d8b3b6 FOREIGN KEY (post_id) REFERENCES public.posts(id);


--
-- Name: writers fk_rails_cffd5350c9; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.writers
    ADD CONSTRAINT fk_rails_cffd5350c9 FOREIGN KEY (publication_id) REFERENCES public.publications(id);


--
-- Name: content_media fk_rails_d01a3294d3; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.content_media
    ADD CONSTRAINT fk_rails_d01a3294d3 FOREIGN KEY (content_source_id) REFERENCES public.content_sources(id);


--
-- Name: meetings fk_rails_d036694f28; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meetings
    ADD CONSTRAINT fk_rails_d036694f28 FOREIGN KEY (office_id) REFERENCES public.offices(id);


--
-- Name: races fk_rails_d2b6162b4b; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.races
    ADD CONSTRAINT fk_rails_d2b6162b4b FOREIGN KEY (district_id) REFERENCES public.districts(id);


--
-- Name: applicant_screenings fk_rails_d2fcff661b; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.applicant_screenings
    ADD CONSTRAINT fk_rails_d2fcff661b FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: news_scan_clusters fk_rails_d347b44a95; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.news_scan_clusters
    ADD CONSTRAINT fk_rails_d347b44a95 FOREIGN KEY (news_scan_id) REFERENCES public.news_scans(id);


--
-- Name: post_classifications fk_rails_d66c1b662a; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.post_classifications
    ADD CONSTRAINT fk_rails_d66c1b662a FOREIGN KEY (channel_id) REFERENCES public.channels(id) ON DELETE CASCADE;


--
-- Name: race_change_alerts fk_rails_da67733d7f; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.race_change_alerts
    ADD CONSTRAINT fk_rails_da67733d7f FOREIGN KEY (candidacy_id) REFERENCES public.candidacies(id);


--
-- Name: follow_ups fk_rails_da8fd334aa; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.follow_ups
    ADD CONSTRAINT fk_rails_da8fd334aa FOREIGN KEY (chat_conversation_id) REFERENCES public.chat_conversations(id);


--
-- Name: x_posts fk_rails_dc385a9710; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.x_posts
    ADD CONSTRAINT fk_rails_dc385a9710 FOREIGN KEY (content_source_id) REFERENCES public.content_sources(id);


--
-- Name: entities fk_rails_dc402a0917; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.entities
    ADD CONSTRAINT fk_rails_dc402a0917 FOREIGN KEY (organization_id) REFERENCES public.organizations(id);


--
-- Name: user_organization_matches fk_rails_dc7825a01e; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_organization_matches
    ADD CONSTRAINT fk_rails_dc7825a01e FOREIGN KEY (organization_id) REFERENCES public.organizations(id);


--
-- Name: posts fk_rails_dd8c66a5ce; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.posts
    ADD CONSTRAINT fk_rails_dd8c66a5ce FOREIGN KEY (content_bundle_id) REFERENCES public.content_bundles(id);


--
-- Name: ballotpedia_imports fk_rails_df2f00810e; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ballotpedia_imports
    ADD CONSTRAINT fk_rails_df2f00810e FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: post_notes fk_rails_dfc62fb53a; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.post_notes
    ADD CONSTRAINT fk_rails_dfc62fb53a FOREIGN KEY (post_id) REFERENCES public.posts(id);


--
-- Name: bundle_merge_groups fk_rails_e16e542c3e; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bundle_merge_groups
    ADD CONSTRAINT fk_rails_e16e542c3e FOREIGN KEY (anchor_post_id) REFERENCES public.posts(id);


--
-- Name: post_authors fk_rails_e41308ddb1; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.post_authors
    ADD CONSTRAINT fk_rails_e41308ddb1 FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: content_sources fk_rails_e5a2ac97a6; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.content_sources
    ADD CONSTRAINT fk_rails_e5a2ac97a6 FOREIGN KEY (publication_id) REFERENCES public.publications(id);


--
-- Name: x_posts fk_rails_e6cd6b8bc2; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.x_posts
    ADD CONSTRAINT fk_rails_e6cd6b8bc2 FOREIGN KEY (x_account_id) REFERENCES public.x_accounts(id);


--
-- Name: user_emails fk_rails_e93b6dffd6; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_emails
    ADD CONSTRAINT fk_rails_e93b6dffd6 FOREIGN KEY (reminder_for_email_id) REFERENCES public.user_emails(id);


--
-- Name: user_emails fk_rails_e990cb2563; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_emails
    ADD CONSTRAINT fk_rails_e990cb2563 FOREIGN KEY (digest_run_id) REFERENCES public.digest_runs(id);


--
-- Name: article_analyses fk_rails_e9a209b49f; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.article_analyses
    ADD CONSTRAINT fk_rails_e9a209b49f FOREIGN KEY (content_source_id) REFERENCES public.content_sources(id);


--
-- Name: news_scan_clusters fk_rails_ec747fda64; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.news_scan_clusters
    ADD CONSTRAINT fk_rails_ec747fda64 FOREIGN KEY (post_id) REFERENCES public.posts(id);


--
-- Name: figures fk_rails_ecf1b88ffb; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.figures
    ADD CONSTRAINT fk_rails_ecf1b88ffb FOREIGN KEY (person_id) REFERENCES public.people(id);


--
-- Name: news_scan_clusters fk_rails_ed000d0a84; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.news_scan_clusters
    ADD CONSTRAINT fk_rails_ed000d0a84 FOREIGN KEY (story_id) REFERENCES public.stories(id);


--
-- Name: x_threads fk_rails_ed508ac5ad; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.x_threads
    ADD CONSTRAINT fk_rails_ed508ac5ad FOREIGN KEY (writing_voice_id) REFERENCES public.writing_voices(id);


--
-- Name: social_connections fk_rails_ee730c1296; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.social_connections
    ADD CONSTRAINT fk_rails_ee730c1296 FOREIGN KEY (organization_id) REFERENCES public.organizations(id);


--
-- Name: user_channel_preferences fk_rails_ef26e8572f; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_channel_preferences
    ADD CONSTRAINT fk_rails_ef26e8572f FOREIGN KEY (channel_id) REFERENCES public.channels(id) ON DELETE CASCADE;


--
-- Name: x_threads fk_rails_efcd289333; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.x_threads
    ADD CONSTRAINT fk_rails_efcd289333 FOREIGN KEY (posted_by_id) REFERENCES public.users(id);


--
-- Name: voice_lab_runs fk_rails_efcf4e1eed; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.voice_lab_runs
    ADD CONSTRAINT fk_rails_efcf4e1eed FOREIGN KEY (content_bundle_id) REFERENCES public.content_bundles(id);


--
-- Name: x_posts fk_rails_f01835d19a; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.x_posts
    ADD CONSTRAINT fk_rails_f01835d19a FOREIGN KEY (reposted_id) REFERENCES public.x_posts(id);


--
-- Name: social_connections fk_rails_f1636d1e23; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.social_connections
    ADD CONSTRAINT fk_rails_f1636d1e23 FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: voice_lab_runs fk_rails_f217469729; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.voice_lab_runs
    ADD CONSTRAINT fk_rails_f217469729 FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: tweet_links fk_rails_f245b696b8; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tweet_links
    ADD CONSTRAINT fk_rails_f245b696b8 FOREIGN KEY (x_account_id) REFERENCES public.x_accounts(id);


--
-- Name: highlight_sets fk_rails_f26bab80f4; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.highlight_sets
    ADD CONSTRAINT fk_rails_f26bab80f4 FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: ip_blocks fk_rails_f5d3dfc5ed; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ip_blocks
    ADD CONSTRAINT fk_rails_f5d3dfc5ed FOREIGN KEY (blocked_by_id) REFERENCES public.users(id);


--
-- Name: processing_runs fk_rails_f6be7f2d8b; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.processing_runs
    ADD CONSTRAINT fk_rails_f6be7f2d8b FOREIGN KEY (content_source_id) REFERENCES public.content_sources(id);


--
-- Name: news_scan_articles fk_rails_f749512830; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.news_scan_articles
    ADD CONSTRAINT fk_rails_f749512830 FOREIGN KEY (channel_id) REFERENCES public.channels(id);


--
-- Name: event_invitations fk_rails_f85852b8c8; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_invitations
    ADD CONSTRAINT fk_rails_f85852b8c8 FOREIGN KEY (event_id) REFERENCES public.events(id);


--
-- Name: content_media fk_rails_f95bb219cf; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.content_media
    ADD CONSTRAINT fk_rails_f95bb219cf FOREIGN KEY (duplicate_of_id) REFERENCES public.content_media(id);


--
-- Name: users fk_rails_f986d95c2c; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT fk_rails_f986d95c2c FOREIGN KEY (blocked_by_id) REFERENCES public.users(id);


--
-- Name: follow_ups fk_rails_f9ebc5bc07; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.follow_ups
    ADD CONSTRAINT fk_rails_f9ebc5bc07 FOREIGN KEY (user_reply_id) REFERENCES public.user_replies(id);


--
-- Name: writing_voices fk_rails_fa63ba47e6; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.writing_voices
    ADD CONSTRAINT fk_rails_fa63ba47e6 FOREIGN KEY (extraction_bundle_id) REFERENCES public.content_bundles(id);


--
-- Name: races fk_rails_fb2a4df63e; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.races
    ADD CONSTRAINT fk_rails_fb2a4df63e FOREIGN KEY (primary_race_id) REFERENCES public.races(id);


--
-- Name: race_change_alerts fk_rails_fb7a19b81e; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.race_change_alerts
    ADD CONSTRAINT fk_rails_fb7a19b81e FOREIGN KEY (person_id) REFERENCES public.people(id);


--
-- Name: content_media fk_rails_fc537c3222; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.content_media
    ADD CONSTRAINT fk_rails_fc537c3222 FOREIGN KEY (thumbnail_id) REFERENCES public.content_media(id);


--
-- Name: race_change_alerts fk_rails_fcdd1f647a; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.race_change_alerts
    ADD CONSTRAINT fk_rails_fcdd1f647a FOREIGN KEY (election_id) REFERENCES public.elections(id);


--
-- Name: races fk_rails_fddac6cfb5; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.races
    ADD CONSTRAINT fk_rails_fddac6cfb5 FOREIGN KEY (election_id) REFERENCES public.elections(id);


--
-- Name: writing_contexts fk_rails_fe2b75f06e; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.writing_contexts
    ADD CONSTRAINT fk_rails_fe2b75f06e FOREIGN KEY (cloned_from_id) REFERENCES public.writing_contexts(id);


--
-- Name: content_chunks fk_rails_fe7df650c9; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.content_chunks
    ADD CONSTRAINT fk_rails_fe7df650c9 FOREIGN KEY (content_source_id) REFERENCES public.content_sources(id);


--
-- PostgreSQL database dump complete
--

SET search_path TO "$user", public;

INSERT INTO "schema_migrations" (version) VALUES
('20260321160000'),
('20260319202525'),
('20260319010459'),
('20260318033159'),
('20260317053304'),
('20260317000003'),
('20260317000002'),
('20260317000001'),
('20260316070105'),
('20260316000000'),
('20260315221250'),
('20260315203330'),
('20260315203325'),
('20260315194500'),
('20260315193030'),
('20260315070638'),
('20260315005758'),
('20260315000002'),
('20260315000001'),
('20260314141635'),
('20260314075613'),
('20260314073713'),
('20260314042856'),
('20260314032814'),
('20260313233618'),
('20260313200001'),
('20260313200000'),
('20260313185424'),
('20260313174907'),
('20260313100000'),
('20260313075047'),
('20260313031727'),
('20260312194913'),
('20260312120001'),
('20260312120000'),
('20260312100001'),
('20260312100000'),
('20260312082345'),
('20260312040546'),
('20260312022157'),
('20260312000000'),
('20260311200000'),
('20260311120001'),
('20260311120000'),
('20260311095328'),
('20260311062958'),
('20260311020000'),
('20260311011449'),
('20260311002707'),
('20260311000103'),
('20260311000102'),
('20260311000101'),
('20260311000056'),
('20260310160000'),
('20260310100001'),
('20260310100000'),
('20260310055208'),
('20260310023200'),
('20260310000000'),
('20260309220000'),
('20260309210558'),
('20260309195411'),
('20260309195410'),
('20260309180000'),
('20260309100000'),
('20260309025720'),
('20260308203451'),
('20260308200003'),
('20260308200002'),
('20260308200001'),
('20260308200000'),
('20260308161832'),
('20260308150000'),
('20260308072339'),
('20260308042700'),
('20260308030918'),
('20260308000001'),
('20260307202246'),
('20260307174333'),
('20260307100005'),
('20260307100004'),
('20260307100003'),
('20260307100002'),
('20260307100001'),
('20260307100000'),
('20260307082154'),
('20260307055150'),
('20260307055142'),
('20260307025650'),
('20260306183138'),
('20260306010001'),
('20260306010000'),
('20260305200001'),
('20260305200000'),
('20260305181645'),
('20260305181644'),
('20260305181643'),
('20260304193054'),
('20260304175016'),
('20260304013944'),
('20260303172800'),
('20260303105059'),
('20260303085621'),
('20260303072921'),
('20260303072406'),
('20260303065801'),
('20260303013821'),
('20260303011039'),
('20260302235624'),
('20260302213121'),
('20260302044827'),
('20260301144613'),
('20260301140756'),
('20260301060054'),
('20260301043008'),
('20260228183429'),
('20260228173303'),
('20260228061001'),
('20260228060639'),
('20260228010931'),
('20260227152534'),
('20260227151846'),
('20260227070359'),
('20260227061919'),
('20260227052940'),
('20260227015710'),
('20260227015709'),
('20260227015045'),
('20260227005013'),
('20260225051005'),
('20260224164650'),
('20260224082133'),
('20260224081759'),
('20260224052808'),
('20260224000001'),
('20260223193024'),
('20260223185559'),
('20260223033340'),
('20260223012917'),
('20260223010342'),
('20260222231000'),
('20260222230742'),
('20260222223456'),
('20260222221315'),
('20260222220000'),
('20260222215856'),
('20260222214812'),
('20260222210645'),
('20260222175218'),
('20260222092105'),
('20260222085713'),
('20260222085712'),
('20260222074302'),
('20260222061108'),
('20260222034803'),
('20260222014652'),
('20260221155207'),
('20260221033334'),
('20260221022940'),
('20260221022816'),
('20260220050722'),
('20260220045502'),
('20260220045413'),
('20260220035224'),
('20260220032152'),
('20260220012852'),
('20260220012843'),
('20260219214306'),
('20260219201656'),
('20260219130000'),
('20260219100009'),
('20260219100008'),
('20260219100007'),
('20260219100006'),
('20260219100005'),
('20260219100004'),
('20260219100003'),
('20260219100002'),
('20260219100001'),
('20260219100000'),
('20260219070000'),
('20260219060000'),
('20260219040000'),
('20260219033751'),
('20260219010939'),
('20260219001054'),
('20260219001053'),
('20260219000003'),
('20260219000002'),
('20260219000001'),
('20260219000000'),
('20260218202220'),
('20260218200001'),
('20260218200000'),
('20260218160502'),
('20260218155643'),
('20260218150433'),
('20260218150000'),
('20260218100000'),
('20260218045559'),
('20260218044002'),
('20260218043957'),
('20260217055148'),
('20260216161721'),
('20260216090951'),
('20260216075656'),
('20260215060447'),
('20260215035604'),
('20260215000001'),
('20260214225321'),
('20260214213539'),
('20260214171057'),
('20260214100000'),
('20260214091004'),
('20260214085719'),
('20260213160039'),
('20260213080000'),
('20260212100000'),
('20260212080000'),
('20260212065355'),
('20260212033730'),
('20260212005824'),
('20260212005629'),
('20260211152945'),
('20260211075345'),
('20260211053338'),
('20260211052356'),
('20260210034434'),
('20260209190204'),
('20260209040640'),
('20260209035129'),
('20260209030241'),
('20260208054446'),
('20260208052156'),
('20260207100000'),
('20260207091251'),
('20260207084916'),
('20260207084901'),
('20260207083517'),
('20260207083511'),
('20260207071703'),
('20260206195222'),
('20260206084900'),
('20260206064514'),
('20260206061914'),
('20260205052749'),
('20260205051907'),
('20260205051837'),
('20260205045437'),
('20260205044152'),
('20260205044151'),
('20260205044137'),
('20260204034323'),
('20260203152439'),
('20260203062155'),
('20260203043532'),
('20260203031814'),
('20260203005522'),
('20260202051037'),
('20260202031004'),
('20260201180002'),
('20260201180001'),
('20260201180000'),
('20260201162521'),
('20260201162520'),
('20260201155630'),
('20260201084652'),
('20260201023851'),
('20260201023850'),
('20260131205555'),
('20260131181218'),
('20260131025114'),
('20260131021605'),
('20260130191945'),
('20260130153544'),
('20260130050456'),
('20260129171535'),
('20260129151321'),
('20260129041903'),
('20260128173754'),
('20260128034917'),
('20260128033545'),
('20260127183948'),
('20260127182810'),
('20260127182313'),
('20260127125241'),
('20260126213718'),
('20260126162646'),
('20260126151434'),
('20260126074241'),
('20260126063757'),
('20260126063602'),
('20260126053804'),
('20260126041347'),
('20260126041346'),
('20260126041345'),
('20260126021417'),
('20260125200004'),
('20260125200003'),
('20260125200002'),
('20260125200001'),
('20260125200000'),
('20260125100003'),
('20260125100002'),
('20260125100001'),
('20260125100000'),
('20260125001435'),
('20260125001220'),
('20260125001219'),
('20260125001218'),
('20260125001217'),
('20260124205423'),
('20260124204527'),
('20260124025529'),
('20260123210912'),
('20260123210911'),
('20260123175238'),
('20260123175229'),
('20260123175221'),
('20260123175212'),
('20260123175203'),
('20260123100007'),
('20260123100006'),
('20260123100005'),
('20260123100004'),
('20260123100000'),
('20260123073654'),
('20260123053508'),
('20260123011442'),
('20260122100016'),
('20260122100015'),
('20260122100014'),
('20260122100013'),
('20260122100012'),
('20260122100011'),
('20260122100010'),
('20260122100009'),
('20260122100008'),
('20260122100007'),
('20260122100006'),
('20260122100005'),
('20260122100004'),
('20260122100003'),
('20260122100002'),
('20260122100001'),
('20260122100000'),
('20260122002603'),
('20260121234555'),
('20260121231338'),
('20260121231332'),
('20260121231326'),
('20260121231319'),
('20260121231312'),
('20260121231304'),
('20260121231258'),
('20260120170813'),
('20260119063333'),
('20260119042942'),
('20260119042938'),
('20260119042933'),
('20260119042928'),
('20260119042924'),
('20260119042917'),
('20260119042828'),
('20260119042827'),
('20260119042812'),
('20260119042811');

