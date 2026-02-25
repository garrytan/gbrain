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
    publish_at timestamp(6) without time zone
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
    web_search_results jsonb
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
    scope_value character varying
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
    updated_at timestamp(6) without time zone NOT NULL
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
    withdrew_date date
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
    summary text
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
    user_id bigint NOT NULL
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
    user_id bigint NOT NULL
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
    updated_at timestamp(6) without time zone NOT NULL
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
    root_content_source_id bigint NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    worthiness_evaluated_at timestamp(6) without time zone,
    embedding public.vector(1536),
    topic_summary text,
    promoted_at timestamp(6) without time zone,
    promoted_by_id bigint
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
    generated_summary text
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
    period_end timestamp(6) without time zone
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
    last_synced_at timestamp(6) without time zone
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
    updated_at timestamp(6) without time zone NOT NULL,
    drip_step integer DEFAULT 0 NOT NULL,
    last_drip_at timestamp(6) without time zone,
    next_drip_at timestamp(6) without time zone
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
    drip_interval_days integer DEFAULT 3 NOT NULL,
    drip_1_subject character varying,
    drip_1_body text,
    drip_2_subject character varying,
    drip_2_body text,
    drip_3_subject character varying,
    drip_3_body text,
    location character varying,
    confirmation_subject character varying,
    confirmation_body text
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
    approved_by_id bigint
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
    channel_id bigint NOT NULL,
    url character varying NOT NULL,
    title character varying,
    author character varying,
    published_date timestamp(6) without time zone,
    image_url character varying,
    exa_summary text,
    exa_text text,
    created_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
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
    channel_id bigint NOT NULL,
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
    updated_at timestamp(6) without time zone NOT NULL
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
    channel_id bigint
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
    slug character varying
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
    ballotpedia_url character varying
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
    phase_3_completed_at timestamp(6) without time zone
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
    ballotpedia_url character varying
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
    impersonating_user_id bigint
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
    token_expires_at timestamp(6) without time zone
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
    generation_status character varying DEFAULT 'idle'::character varying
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
    edited_by_id bigint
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
    date_of_birth date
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
    username character varying NOT NULL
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
    tool_call_log jsonb DEFAULT '{}'::jsonb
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
-- Name: blocked_accounts id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.blocked_accounts ALTER COLUMN id SET DEFAULT nextval('public.blocked_accounts_id_seq'::regclass);


--
-- Name: candidacies id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.candidacies ALTER COLUMN id SET DEFAULT nextval('public.candidacies_id_seq'::regclass);


--
-- Name: candidates id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.candidates ALTER COLUMN id SET DEFAULT nextval('public.candidates_id_seq'::regclass);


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
-- Name: digest_runs id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.digest_runs ALTER COLUMN id SET DEFAULT nextval('public.digest_runs_id_seq'::regclass);


--
-- Name: districts id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.districts ALTER COLUMN id SET DEFAULT nextval('public.districts_id_seq'::regclass);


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
-- Name: entities id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.entities ALTER COLUMN id SET DEFAULT nextval('public.entities_id_seq'::regclass);


--
-- Name: event_invitations id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_invitations ALTER COLUMN id SET DEFAULT nextval('public.event_invitations_id_seq'::regclass);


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
-- Name: highlight_sets id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.highlight_sets ALTER COLUMN id SET DEFAULT nextval('public.highlight_sets_id_seq'::regclass);


--
-- Name: incumbents id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incumbents ALTER COLUMN id SET DEFAULT nextval('public.incumbents_id_seq'::regclass);


--
-- Name: ingest_logs id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ingest_logs ALTER COLUMN id SET DEFAULT nextval('public.ingest_logs_id_seq'::regclass);


--
-- Name: jurisdictions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.jurisdictions ALTER COLUMN id SET DEFAULT nextval('public.jurisdictions_id_seq'::regclass);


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
-- Name: races id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.races ALTER COLUMN id SET DEFAULT nextval('public.races_id_seq'::regclass);


--
-- Name: sessions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions ALTER COLUMN id SET DEFAULT nextval('public.sessions_id_seq'::regclass);


--
-- Name: social_connections id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.social_connections ALTER COLUMN id SET DEFAULT nextval('public.social_connections_id_seq'::regclass);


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
-- Name: writers id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.writers ALTER COLUMN id SET DEFAULT nextval('public.writers_id_seq'::regclass);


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
-- Name: blocked_accounts blocked_accounts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.blocked_accounts
    ADD CONSTRAINT blocked_accounts_pkey PRIMARY KEY (id);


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
-- Name: digest_runs digest_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.digest_runs
    ADD CONSTRAINT digest_runs_pkey PRIMARY KEY (id);


--
-- Name: districts districts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.districts
    ADD CONSTRAINT districts_pkey PRIMARY KEY (id);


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
-- Name: entities entities_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.entities
    ADD CONSTRAINT entities_pkey PRIMARY KEY (id);


--
-- Name: event_invitations event_invitations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_invitations
    ADD CONSTRAINT event_invitations_pkey PRIMARY KEY (id);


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
-- Name: highlight_sets highlight_sets_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.highlight_sets
    ADD CONSTRAINT highlight_sets_pkey PRIMARY KEY (id);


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
-- Name: jurisdictions jurisdictions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.jurisdictions
    ADD CONSTRAINT jurisdictions_pkey PRIMARY KEY (id);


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
-- Name: races races_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.races
    ADD CONSTRAINT races_pkey PRIMARY KEY (id);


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
-- Name: social_connections social_connections_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.social_connections
    ADD CONSTRAINT social_connections_pkey PRIMARY KEY (id);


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
-- Name: writers writers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.writers
    ADD CONSTRAINT writers_pkey PRIMARY KEY (id);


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
-- Name: idx_email_events_unique_webhook_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_email_events_unique_webhook_id ON public.email_events USING btree (webhook_id) WHERE (webhook_id IS NOT NULL);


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
-- Name: idx_social_connections_active_provider_uid; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_social_connections_active_provider_uid ON public.social_connections USING btree (provider, uid) WHERE (disconnected_at IS NULL);


--
-- Name: idx_social_connections_active_user_provider; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_social_connections_active_user_provider ON public.social_connections USING btree (user_id, provider) WHERE (disconnected_at IS NULL);


--
-- Name: idx_story_channels_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_story_channels_unique ON public.story_channels USING btree (story_id, channel_id);


--
-- Name: idx_story_posts_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_story_posts_unique ON public.story_posts USING btree (story_id, post_id);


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
-- Name: index_admin_audit_events_on_target_type_and_target_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_admin_audit_events_on_target_type_and_target_id ON public.admin_audit_events USING btree (target_type, target_id);


--
-- Name: index_admin_audit_events_on_target_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_admin_audit_events_on_target_user_id ON public.admin_audit_events USING btree (target_user_id);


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
-- Name: index_ballotpedia_imports_on_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_ballotpedia_imports_on_status ON public.ballotpedia_imports USING btree (status);


--
-- Name: index_ballotpedia_imports_on_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_ballotpedia_imports_on_user_id ON public.ballotpedia_imports USING btree (user_id);


--
-- Name: index_blocked_accounts_on_display_name; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_blocked_accounts_on_display_name ON public.blocked_accounts USING btree (display_name);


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
-- Name: index_blocked_accounts_on_username; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX index_blocked_accounts_on_username ON public.blocked_accounts USING btree (username);


--
-- Name: index_blocked_accounts_on_x_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX index_blocked_accounts_on_x_user_id ON public.blocked_accounts USING btree (x_user_id);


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
-- PostgreSQL database dump complete
--

SET search_path TO "$user", public;

INSERT INTO "schema_migrations" (version) VALUES
('20260224082133'),
('20260224081759'),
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

