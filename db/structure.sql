SET statement_timeout = 0;
SET lock_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET client_min_messages = warning;

-- Name: pgbouncer; Type: SCHEMA

CREATE SCHEMA pgbouncer;

-- Name: pg_trgm; Type: EXTENSION

CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;

-- Name: EXTENSION pg_trgm; Type: COMMENT

-- Name: postgis; Type: EXTENSION

CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA public;

-- Name: EXTENSION postgis; Type: COMMENT

-- Name: vector; Type: EXTENSION

CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;

-- Name: EXTENSION vector; Type: COMMENT

-- Name: get_auth(text); Type: FUNCTION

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

-- Name: content_sources; Type: TABLE

CREATE TABLE public.content_sources (
    affinity_reasoning text,
    affinity_score integer,
    author character varying,
    author_expertise character varying,
    body_images_processed_at timestamp(6) without time zone,
    classified_at timestamp(6) without time zone,
    clean_content text,
    content_hash character varying,
    conversation_id character varying,
    crawl_status character varying DEFAULT 'pending'::character varying NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    error_count integer DEFAULT 0 NOT NULL,
    error_metadata jsonb DEFAULT '{}'::jsonb,
    extraction_status character varying DEFAULT 'pending'::character varying,
    garrylist_worthy boolean,
    generated_summary text,
    id BIGSERIAL PRIMARY KEY,
    in_reply_to_tweet_id character varying,
    last_attempted_at timestamp(6) without time zone,
    last_embedded_at timestamp(6) without time zone,
    last_error text,
    last_fetched_at timestamp(6) without time zone,
    metadata jsonb DEFAULT '{}'::jsonb,
    newsroom_id bigint NOT NULL,
    organization_id bigint,
    parent_content_source_id bigint,
    pdf_extraction_method character varying,
    pdf_hosted_file_id bigint,
    pdf_page_count integer,
    publication_id bigint,
    publication_type character varying,
    published_at timestamp(6) without time zone,
    raw_content text,
    relationship_type character varying,
    scored_at timestamp(6) without time zone,
    search_vector tsvector,
    source_type character varying NOT NULL,
    source_url character varying NOT NULL,
    thread_position integer,
    title character varying,
    updated_at timestamp(6) without time zone NOT NULL,
    word_count integer,
    writer_id bigint
);

-- Name: content_sources_build_search_vector(public.content_sources); Type: FUNCTION

CREATE FUNCTION public.content_sources_build_search_vector(cs public.content_sources) RETURNS tsvector
    LANGUAGE plpgsql IMMUTABLE
    AS $$
BEGIN
  RETURN
    setweight(to_tsvector('english', coalesce(cs.title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(cs.generated_summary, '')), 'B');
END
$$;

-- Name: content_sources_search_vector_trigger(); Type: FUNCTION

CREATE FUNCTION public.content_sources_search_vector_trigger() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW.search_vector := content_sources_build_search_vector(NEW);
  RETURN NEW;
END
$$;

-- Name: posts; Type: TABLE

CREATE TABLE public.posts (
    approved_at timestamp(6) without time zone,
    approved_by_id bigint,
    article_idea_id bigint,
    async_job_started_at timestamp(6) without time zone,
    async_job_type character varying,
    author_id bigint NOT NULL,
    byline_override character varying,
    cached_cost_cents numeric(10,4) DEFAULT 0.0,
    category character varying,
    content_bundle_id bigint,
    created_at timestamp(6) without time zone NOT NULL,
    display_date timestamp(6) without time zone,
    draft_reviewer_ids jsonb DEFAULT '[]'::jsonb,
    fact_check_reviewed_at timestamp(6) without time zone,
    featured_content_media_id bigint,
    featured_image_source_url character varying,
    generated_at timestamp(6) without time zone,
    generation_prompt text,
    generation_response text,
    generation_status character varying DEFAULT 'manual'::character varying NOT NULL,
    generation_tier character varying,
    id BIGSERIAL PRIMARY KEY,
    image_caption text,
    lock_version integer DEFAULT 0 NOT NULL,
    median_time_on_page double precision,
    median_time_on_page_7d double precision,
    newsroom_id bigint NOT NULL,
    outline jsonb,
    outline_only boolean DEFAULT false NOT NULL,
    pending_content_urls jsonb DEFAULT '[]'::jsonb,
    publish_at timestamp(6) without time zone,
    published_at timestamp(6) without time zone,
    research_briefing jsonb,
    research_context jsonb,
    search_vector tsvector,
    source_index jsonb DEFAULT '[]'::jsonb,
    status character varying DEFAULT 'draft'::character varying NOT NULL,
    structured_content jsonb DEFAULT '{}'::jsonb NOT NULL,
    subtitle text,
    synthesis_context jsonb,
    title character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    user_prompt text,
    view_count integer DEFAULT 0 NOT NULL,
    view_count_7d integer DEFAULT 0 NOT NULL,
    view_count_synced_at timestamp(6) without time zone,
    visibility character varying DEFAULT 'public'::character varying NOT NULL,
    writing_context_id bigint,
    writing_voice_id bigint
);

-- Name: posts_build_search_vector(public.posts); Type: FUNCTION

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

-- Name: posts_search_vector_trigger(); Type: FUNCTION

CREATE FUNCTION public.posts_search_vector_trigger() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW.search_vector := posts_build_search_vector(NEW);
  RETURN NEW;
END
$$;

-- Name: actblue_webhook_events; Type: TABLE

CREATE TABLE public.actblue_webhook_events (
    amount_cents integer,
    auth_ok boolean DEFAULT false NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    donor_email character varying,
    donor_name character varying,
    error_message text,
    event_id bigint,
    event_invitation_id bigint,
    id BIGSERIAL PRIMARY KEY,
    match_status character varying NOT NULL,
    processed_at timestamp(6) without time zone,
    raw_payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    receipt_id character varying,
    received_at timestamp(6) without time zone NOT NULL,
    request_headers jsonb DEFAULT '{}'::jsonb NOT NULL,
    resolved_at timestamp(6) without time zone,
    resolved_by_id bigint,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: action_group_memberships; Type: TABLE

CREATE TABLE public.action_group_memberships (
    action_group_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    reason text,
    status character varying DEFAULT 'approved'::character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL
);

-- Name: action_group_suggestions; Type: TABLE

CREATE TABLE public.action_group_suggestions (
    created_at timestamp(6) without time zone NOT NULL,
    description text,
    id BIGSERIAL PRIMARY KEY,
    name character varying NOT NULL,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL
);

-- Name: action_group_topic_votes; Type: TABLE

CREATE TABLE public.action_group_topic_votes (
    action_group_topic_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL
);

-- Name: action_group_topics; Type: TABLE

CREATE TABLE public.action_group_topics (
    action_group_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    description text NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    title character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    upvotes_count integer DEFAULT 0 NOT NULL,
    user_id bigint NOT NULL
);

-- Name: action_groups; Type: TABLE

CREATE TABLE public.action_groups (
    created_at timestamp(6) without time zone NOT NULL,
    description text,
    emoji character varying,
    id BIGSERIAL PRIMARY KEY,
    is_active boolean DEFAULT true NOT NULL,
    join_info text,
    name character varying NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: action_text_rich_texts; Type: TABLE

CREATE TABLE public.action_text_rich_texts (
    body text,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    name character varying NOT NULL,
    record_id bigint NOT NULL,
    record_type character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: active_storage_attachments; Type: TABLE

CREATE TABLE public.active_storage_attachments (
    blob_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    name character varying NOT NULL,
    record_id bigint NOT NULL,
    record_type character varying NOT NULL
);

-- Name: active_storage_blobs; Type: TABLE

CREATE TABLE public.active_storage_blobs (
    byte_size bigint NOT NULL,
    checksum character varying,
    content_type character varying,
    created_at timestamp(6) without time zone NOT NULL,
    filename character varying NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    key character varying NOT NULL,
    metadata text,
    service_name character varying NOT NULL
);

-- Name: active_storage_variant_records; Type: TABLE

CREATE TABLE public.active_storage_variant_records (
    blob_id bigint NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    variation_digest character varying NOT NULL
);

-- Name: admin_audit_events; Type: TABLE

CREATE TABLE public.admin_audit_events (
    action character varying NOT NULL,
    admin_user_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    ip_address character varying,
    metadata jsonb DEFAULT '{}'::jsonb,
    target_id bigint,
    target_type character varying,
    target_user_id bigint,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: api_keys; Type: TABLE

CREATE TABLE public.api_keys (
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    last_used_at timestamp(6) without time zone,
    name character varying NOT NULL,
    revoked_at timestamp(6) without time zone,
    scopes character varying DEFAULT 'read write'::character varying NOT NULL,
    token_digest character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL
);

-- Name: api_usage_logs; Type: TABLE

CREATE TABLE public.api_usage_logs (
    caller_class character varying,
    correlation_id character varying,
    created_at timestamp(6) without time zone NOT NULL,
    duration_ms integer,
    error_class character varying,
    estimated_cost_cents numeric(10,4),
    id BIGSERIAL PRIMARY KEY,
    input_tokens integer,
    metadata jsonb DEFAULT '{}'::jsonb,
    model character varying,
    operation character varying NOT NULL,
    output_tokens integer,
    recorded_at timestamp(6) without time zone NOT NULL,
    service character varying NOT NULL,
    status character varying DEFAULT 'success'::character varying,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint
);

-- Name: applicant_screenings; Type: TABLE

CREATE TABLE public.applicant_screenings (
    admin_summary text,
    affinity_reasoning text,
    affinity_score integer,
    block_list_matches jsonb DEFAULT '[]'::jsonb,
    created_at timestamp(6) without time zone NOT NULL,
    flags jsonb DEFAULT '[]'::jsonb,
    id BIGSERIAL PRIMARY KEY,
    identity_block_matches jsonb DEFAULT '[]'::jsonb,
    last_error text,
    profile_snapshot jsonb DEFAULT '{}'::jsonb,
    score_history jsonb DEFAULT '[]'::jsonb,
    screened_at timestamp(6) without time zone,
    screening_status character varying DEFAULT 'pending'::character varying,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL,
    web_search_results jsonb
);

-- Name: ar_internal_metadata; Type: TABLE

CREATE TABLE public.ar_internal_metadata (
    created_at timestamp(6) without time zone NOT NULL,
    key character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    value character varying
);

-- Name: article_analyses; Type: TABLE

CREATE TABLE public.article_analyses (
    analysis_mode character varying DEFAULT 'news'::character varying,
    article_type character varying,
    bias_reasoning text,
    bias_score integer,
    bias_sub_scores jsonb DEFAULT '{}'::jsonb,
    commentary_quality_score integer,
    commentary_quality_sub_scores jsonb,
    commentary_violation_scores jsonb,
    content_source_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    entity_sentiments jsonb,
    figure_sentiments jsonb DEFAULT '[]'::jsonb,
    framing_analysis jsonb DEFAULT '{}'::jsonb,
    id BIGSERIAL PRIMARY KEY,
    implied_beliefs jsonb DEFAULT '[]'::jsonb,
    input_token_count integer,
    key_concerns jsonb DEFAULT '[]'::jsonb,
    last_error text,
    loaded_language jsonb DEFAULT '[]'::jsonb,
    logical_fallacies jsonb DEFAULT '[]'::jsonb,
    model_used character varying,
    output_token_count integer,
    publication_id bigint,
    quality_score integer,
    quality_sub_scores jsonb DEFAULT '{}'::jsonb,
    sourcing_analysis jsonb DEFAULT '{}'::jsonb,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    topic_tags jsonb DEFAULT '[]'::jsonb,
    unsubstantiated_claims jsonb DEFAULT '[]'::jsonb,
    updated_at timestamp(6) without time zone NOT NULL,
    violation_scores jsonb DEFAULT '{}'::jsonb,
    writer_id bigint
);

-- Name: article_crawls; Type: TABLE

CREATE TABLE public.article_crawls (
    completed_at timestamp(6) without time zone,
    content_source_id bigint,
    crawl_run_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    error_message text,
    id BIGSERIAL PRIMARY KEY,
    started_at timestamp(6) without time zone,
    status integer DEFAULT 0,
    updated_at timestamp(6) without time zone NOT NULL,
    url character varying NOT NULL
);

-- Name: article_entity_mentions; Type: TABLE

CREATE TABLE public.article_entity_mentions (
    article_analysis_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    entity_id bigint NOT NULL,
    evidence text,
    framing character varying,
    id BIGSERIAL PRIMARY KEY,
    intensity integer,
    role character varying,
    sentiment character varying,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: article_figure_mentions; Type: TABLE

CREATE TABLE public.article_figure_mentions (
    article_analysis_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    evidence text,
    figure_id bigint NOT NULL,
    framing character varying,
    id BIGSERIAL PRIMARY KEY,
    intensity integer,
    role character varying,
    sentiment character varying,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: article_ideas; Type: TABLE

CREATE TABLE public.article_ideas (
    admin_read_at timestamp(6) without time zone,
    body text NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    enrichment_data jsonb DEFAULT '{}'::jsonb NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    post_id bigint,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL
);

-- Name: article_views; Type: TABLE

CREATE TABLE public.article_views (
    created_at timestamp(6) without time zone NOT NULL,
    duration_seconds integer DEFAULT 0,
    id BIGSERIAL PRIMARY KEY,
    post_id bigint NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL,
    visited_at timestamp(6) without time zone NOT NULL
);

-- Name: award_categories; Type: TABLE

CREATE TABLE public.award_categories (
    award_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    description text,
    id BIGSERIAL PRIMARY KEY,
    name character varying NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    slug character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: award_nominees; Type: TABLE

CREATE TABLE public.award_nominees (
    award_category_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    expanded_bio text,
    id BIGSERIAL PRIMARY KEY,
    link_label character varying,
    link_url character varying,
    name character varying NOT NULL,
    photo_position character varying,
    photo_scale numeric(4,2),
    photo_source_url character varying,
    "position" integer DEFAULT 0 NOT NULL,
    slug character varying NOT NULL,
    tagline text,
    updated_at timestamp(6) without time zone NOT NULL,
    video_id character varying
);

-- Name: award_votes; Type: TABLE

CREATE TABLE public.award_votes (
    award_category_id bigint NOT NULL,
    award_nominee_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL
);

-- Name: awards; Type: TABLE

CREATE TABLE public.awards (
    closes_at timestamp(6) without time zone NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    name character varying NOT NULL,
    opens_at timestamp(6) without time zone NOT NULL,
    tagline character varying,
    updated_at timestamp(6) without time zone NOT NULL,
    year integer NOT NULL
);

-- Name: ballot_measures; Type: TABLE

CREATE TABLE public.ballot_measures (
    ballotpedia_url text,
    created_at timestamp(6) without time zone NOT NULL,
    data_sources jsonb DEFAULT '{}'::jsonb,
    election_id bigint NOT NULL,
    endorsements jsonb DEFAULT '[]'::jsonb,
    fiscal_impact text,
    full_text_url text,
    id BIGSERIAL PRIMARY KEY,
    identifier character varying,
    jurisdiction_id bigint,
    measure_type character varying,
    no_pct numeric(5,2),
    no_votes integer,
    ocd_id character varying,
    official_summary text,
    placed_by character varying,
    result character varying,
    scope_key character varying,
    scope_value character varying,
    slug character varying,
    sources jsonb DEFAULT '[]'::jsonb,
    status character varying,
    summary text,
    threshold character varying,
    title character varying,
    updated_at timestamp(6) without time zone NOT NULL,
    verified boolean DEFAULT false,
    yes_pct numeric(5,2),
    yes_votes integer
);

-- Name: ballotpedia_imports; Type: TABLE

CREATE TABLE public.ballotpedia_imports (
    candidates_created integer DEFAULT 0 NOT NULL,
    completed_at timestamp(6) without time zone,
    created_at timestamp(6) without time zone NOT NULL,
    duration_ms integer,
    error_message text,
    id BIGSERIAL PRIMARY KEY,
    measures_created integer DEFAULT 0 NOT NULL,
    races_created integer DEFAULT 0 NOT NULL,
    results jsonb DEFAULT '[]'::jsonb NOT NULL,
    started_at timestamp(6) without time zone,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    urls text[] DEFAULT '{}'::text[],
    user_id bigint NOT NULL
);

-- Name: block_list_matches; Type: TABLE

CREATE TABLE public.block_list_matches (
    blocked_account_id bigint NOT NULL,
    confidence character varying NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    match_type character varying NOT NULL,
    scanned_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL
);

-- Name: blocked_accounts; Type: TABLE

CREATE TABLE public.blocked_accounts (
    bio text,
    blocked_by_garrytan boolean DEFAULT true NOT NULL,
    classification_reasoning text,
    classified_at timestamp(6) without time zone,
    created_at timestamp(6) without time zone NOT NULL,
    diarized_summary text,
    display_name character varying,
    enriched_at timestamp(6) without time zone,
    hydrated_at timestamp(6) without time zone,
    hydration_status character varying DEFAULT 'pending'::character varying NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    metadata jsonb DEFAULT '{}'::jsonb,
    muted_by_garrytan boolean DEFAULT false NOT NULL,
    notes text,
    profile_image_url character varying,
    public_metrics jsonb DEFAULT '{}'::jsonb,
    recent_tweets jsonb,
    tag_source character varying,
    tags jsonb DEFAULT '[]'::jsonb NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    username character varying,
    x_user_id character varying NOT NULL
);

-- Name: bookmark_folder_notifiers; Type: TABLE

CREATE TABLE public.bookmark_folder_notifiers (
    bookmark_folder_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL
);

-- Name: bookmark_folders; Type: TABLE

CREATE TABLE public.bookmark_folders (
    created_at timestamp(6) without time zone NOT NULL,
    created_by_id bigint NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    name character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: bundle_merge_candidates; Type: TABLE

CREATE TABLE public.bundle_merge_candidates (
    bundle_merge_group_id bigint NOT NULL,
    content_bundle_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    similarity_score double precision,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: bundle_merge_groups; Type: TABLE

CREATE TABLE public.bundle_merge_groups (
    anchor_post_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    dismissed_at timestamp(6) without time zone,
    dismissed_by_id bigint,
    id BIGSERIAL PRIMARY KEY,
    merged_at timestamp(6) without time zone,
    merged_by_id bigint,
    similarity_score double precision,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: candidacies; Type: TABLE

CREATE TABLE public.candidacies (
    CONSTRAINT candidacies_bio_status_check CHECK (((bio_status IS NULL) OR ((bio_status)::text = ANY ((ARRAY['pending'::character varying, 'generating'::character varying, 'generated'::character varying, 'failed'::character varying, 'approved'::character varying])::text[])))),
    ballotpedia_url character varying,
    bio text,
    bio_status character varying,
    campaign_website character varying,
    created_at timestamp(6) without time zone NOT NULL,
    data_sources jsonb DEFAULT '{}'::jsonb,
    education jsonb DEFAULT '[]'::jsonb,
    endorsements jsonb DEFAULT '[]'::jsonb,
    enrichment_run_id bigint,
    final_pct numeric(5,2),
    final_votes integer,
    first_round_pct numeric(5,2),
    first_round_votes integer,
    funding_raised_cents integer,
    funding_spent_cents integer,
    id BIGSERIAL PRIMARY KEY,
    is_incumbent boolean DEFAULT false,
    is_write_in boolean DEFAULT false,
    lock_version integer DEFAULT 0 NOT NULL,
    party character varying,
    person_id bigint NOT NULL,
    photo_url character varying,
    policy_positions jsonb DEFAULT '{}'::jsonb,
    previous_offices jsonb DEFAULT '[]'::jsonb,
    race_id bigint NOT NULL,
    role_title character varying,
    social_links jsonb DEFAULT '{}'::jsonb,
    updated_at timestamp(6) without time zone NOT NULL,
    vote_smart_data jsonb DEFAULT '{}'::jsonb,
    vote_smart_id integer,
    withdrew boolean DEFAULT false,
    withdrew_date date
);

-- Name: candidates; Type: TABLE

CREATE TABLE public.candidates (
    bio_summary text,
    campaign_url character varying,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    name character varying,
    party character varying,
    positions jsonb,
    race_id bigint NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: captain_api_logs; Type: TABLE

CREATE TABLE public.captain_api_logs (
    cache_hit boolean DEFAULT false NOT NULL,
    caller_context character varying,
    caller_name character varying NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    dataset character varying NOT NULL,
    endpoint character varying NOT NULL,
    error boolean DEFAULT false NOT NULL,
    error_message character varying,
    id BIGSERIAL PRIMARY KEY,
    metadata jsonb DEFAULT '{}'::jsonb,
    query text,
    response_time_ms integer,
    result_count integer,
    updated_at timestamp(6) without time zone NOT NULL,
    url character varying
);

-- Name: channels; Type: TABLE

CREATE TABLE public.channels (
    channel_type character varying NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    description text,
    display_name character varying NOT NULL,
    embedding public.vector(1536),
    id BIGSERIAL PRIMARY KEY,
    is_active boolean DEFAULT true,
    keywords jsonb DEFAULT '[]'::jsonb,
    metadata jsonb DEFAULT '{}'::jsonb,
    name character varying NOT NULL,
    newsroom_id bigint,
    "position" integer DEFAULT 0,
    summary text,
    summary_generation_started_at timestamp(6) without time zone,
    summary_generation_status character varying DEFAULT 'idle'::character varying,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: chat_conversations; Type: TABLE

CREATE TABLE public.chat_conversations (
    context_id bigint,
    context_type character varying,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    message_count integer,
    metadata jsonb DEFAULT '{}'::jsonb,
    title character varying,
    updated_at timestamp(6) without time zone NOT NULL,
    user_deleted_at timestamp(6) without time zone,
    user_id bigint NOT NULL,
    working_draft jsonb
);

-- Name: chat_messages; Type: TABLE

CREATE TABLE public.chat_messages (
    channel_id bigint,
    chat_conversation_id bigint NOT NULL,
    cited_source_ids jsonb DEFAULT '[]'::jsonb,
    classified_at timestamp(6) without time zone,
    content text,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    metadata jsonb,
    role character varying,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: civic_alerts; Type: TABLE

CREATE TABLE public.civic_alerts (
    action_deadline timestamp(6) without time zone,
    channel_id bigint,
    created_at timestamp(6) without time zone NOT NULL,
    cta_text text,
    dismissed boolean DEFAULT false,
    headline character varying NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    issue_framing text,
    meeting_agenda_item_id bigint,
    meeting_id bigint NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb,
    score integer,
    summary text,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: comment_subscriptions; Type: TABLE

CREATE TABLE public.comment_subscriptions (
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    post_id bigint NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL
);

-- Name: comments; Type: TABLE

CREATE TABLE public.comments (
    body text NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    moderated_at timestamp(6) without time zone,
    moderated_by_id bigint,
    moderation_reasoning text,
    moderation_score integer,
    moderation_status character varying DEFAULT 'visible'::character varying NOT NULL,
    parent_id bigint,
    post_id bigint NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL
);

-- Name: content_bundle_items; Type: TABLE

CREATE TABLE public.content_bundle_items (
    content_bundle_id bigint NOT NULL,
    content_source_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    included boolean DEFAULT true NOT NULL,
    "position" integer NOT NULL,
    role character varying,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: content_bundles; Type: TABLE

CREATE TABLE public.content_bundles (
    bundle_type character varying NOT NULL,
    completeness_status character varying DEFAULT 'pending'::character varying NOT NULL,
    context_generated_at timestamp(6) without time zone,
    created_at timestamp(6) without time zone NOT NULL,
    display_headline character varying,
    embedding public.vector(1536),
    feed_eligible boolean DEFAULT true,
    formatted_context text,
    id BIGSERIAL PRIMARY KEY,
    incomplete_reason text,
    ingesting_x_account_id bigint,
    merge_candidate_at timestamp(6) without time zone,
    merge_candidate_bundle_id bigint,
    merge_candidate_reason text,
    merged_at timestamp(6) without time zone,
    merged_into_id bigint,
    metadata jsonb DEFAULT '{}'::jsonb,
    newsroom_id bigint NOT NULL,
    post_worthy boolean,
    post_worthy_reasoning text,
    primary_author character varying,
    promoted_at timestamp(6) without time zone,
    promoted_by_id bigint,
    published_at timestamp(6) without time zone,
    root_content_source_id bigint,
    topic_summary text,
    updated_at timestamp(6) without time zone NOT NULL,
    worthiness_evaluated_at timestamp(6) without time zone
);

-- Name: change_sets; Type: TABLE

CREATE TABLE public.change_sets (
    applied_at timestamp(6) without time zone,
    applied_by_id bigint,
    blast_radius integer,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    instruction text,
    inverse_ops jsonb DEFAULT '[]'::jsonb,
    lock_version integer DEFAULT 0 NOT NULL,
    ops jsonb DEFAULT '[]'::jsonb NOT NULL,
    reverted_at timestamp(6) without time zone,
    source character varying,
    status character varying DEFAULT 'proposed'::character varying NOT NULL,
    summary text,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: index_change_sets_on_applied_by_id; Type: INDEX

CREATE INDEX index_change_sets_on_applied_by_id ON public.change_sets USING btree (applied_by_id);

-- Name: index_change_sets_on_source; Type: INDEX

CREATE INDEX index_change_sets_on_source ON public.change_sets USING btree (source);

-- Name: index_change_sets_on_status; Type: INDEX

CREATE INDEX index_change_sets_on_status ON public.change_sets USING btree (status);

-- Name: content_chunks; Type: TABLE

CREATE TABLE public.content_chunks (
    chunk_position integer,
    chunk_text text NOT NULL,
    content_media_id bigint,
    content_source_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    embedded_at timestamp(6) without time zone,
    embedding public.vector(1536),
    id BIGSERIAL PRIMARY KEY,
    token_count integer,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: content_media; Type: TABLE

CREATE TABLE public.content_media (
    analysis_completed_at timestamp(6) without time zone,
    analysis_started_at timestamp(6) without time zone,
    analysis_status character varying DEFAULT 'idle'::character varying,
    content_hash character varying,
    content_source_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    deleted_at timestamp(6) without time zone,
    duplicate_of_id bigint,
    error_count integer DEFAULT 0 NOT NULL,
    error_metadata jsonb DEFAULT '{}'::jsonb,
    extracted_text text,
    generated_summary text,
    id BIGSERIAL PRIMARY KEY,
    last_attempted_at timestamp(6) without time zone,
    last_error text,
    media_type character varying NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb,
    ocr_completed_at timestamp(6) without time zone,
    original_url character varying,
    "position" integer DEFAULT 0 NOT NULL,
    processing_status character varying DEFAULT 'pending'::character varying NOT NULL,
    research_instructions text,
    s3_key character varying,
    source_id character varying,
    taken_down_at timestamp(6) without time zone,
    thumbnail_id bigint,
    transcript_segments jsonb,
    updated_at timestamp(6) without time zone NOT NULL,
    visual_description text
);

-- Name: crawl_runs; Type: TABLE

CREATE TABLE public.crawl_runs (
    completed_at timestamp(6) without time zone,
    created_at timestamp(6) without time zone NOT NULL,
    error_message text,
    failed_articles integer DEFAULT 0,
    id BIGSERIAL PRIMARY KEY,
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

-- Name: cron_logs; Type: TABLE

CREATE TABLE public.cron_logs (
    completed_at timestamp(6) without time zone,
    created_at timestamp(6) without time zone NOT NULL,
    duration_ms integer,
    error_message text,
    id BIGSERIAL PRIMARY KEY,
    started_at timestamp(6) without time zone NOT NULL,
    status character varying DEFAULT 'running'::character varying NOT NULL,
    task_key character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: dedup_merge_logs; Type: TABLE

CREATE TABLE public.dedup_merge_logs (
    action character varying NOT NULL,
    common_source_ids json,
    confirmation_method character varying,
    copied_source_ids json,
    cosine_distance double precision,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    overlap_ratio double precision,
    reason text,
    similarity_score double precision,
    source_bundle_id bigint NOT NULL,
    target_bundle_id bigint NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: device_blocks; Type: TABLE

CREATE TABLE public.device_blocks (
    block_type integer DEFAULT 0 NOT NULL,
    blocked_by_id bigint NOT NULL,
    blocked_user_id bigint,
    created_at timestamp(6) without time zone NOT NULL,
    device_id uuid NOT NULL,
    expires_at timestamp(6) without time zone,
    id BIGSERIAL PRIMARY KEY,
    reason text,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: device_fingerprints; Type: TABLE

CREATE TABLE public.device_fingerprints (
    components jsonb DEFAULT '{}'::jsonb,
    created_at timestamp(6) without time zone NOT NULL,
    device_id uuid NOT NULL,
    fingerprint_hash character varying,
    first_seen_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    last_seen_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: device_sightings; Type: TABLE

CREATE TABLE public.device_sightings (
    created_at timestamp(6) without time zone NOT NULL,
    device_fingerprint_id bigint NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    ip_address character varying,
    user_id bigint NOT NULL
);

-- Name: digest_runs; Type: TABLE

CREATE TABLE public.digest_runs (
    approved_at timestamp(6) without time zone,
    approved_count integer DEFAULT 0,
    audience character varying DEFAULT 'active'::character varying,
    created_at timestamp(6) without time zone NOT NULL,
    deleted_at timestamp(6) without time zone,
    error_message text,
    failed_count integer DEFAULT 0 NOT NULL,
    frequency character varying NOT NULL,
    generated_count integer DEFAULT 0,
    generation_completed_at timestamp(6) without time zone,
    generation_started_at timestamp(6) without time zone,
    id BIGSERIAL PRIMARY KEY,
    period_end timestamp(6) without time zone,
    period_start timestamp(6) without time zone,
    post_catalog jsonb DEFAULT '[]'::jsonb,
    sent_at timestamp(6) without time zone,
    sent_count integer DEFAULT 0,
    skipped_count integer DEFAULT 0,
    special_instructions text,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    total_count integer DEFAULT 0,
    triggered_by character varying,
    updated_at timestamp(6) without time zone NOT NULL,
    writing_voice_id bigint
);

-- Name: discovery_sources; Type: TABLE

CREATE TABLE public.discovery_sources (
    CONSTRAINT chk_discovery_sources_status CHECK (((status)::text = ANY ((ARRAY['active'::character varying, 'inactive'::character varying, 'error'::character varying])::text[]))),
    CONSTRAINT chk_discovery_sources_source_type CHECK (((source_type)::text = ANY ((ARRAY['ballotpedia'::character varying, 'vote_smart'::character varying, 'sf_soda'::character varying, 'ca_sos'::character varying])::text[]))),
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    last_checked_at timestamp(6) without time zone,
    metadata jsonb DEFAULT '{}'::jsonb,
    source_type character varying NOT NULL,
    state character varying DEFAULT 'CA'::character varying,
    status character varying DEFAULT 'active'::character varying,
    updated_at timestamp(6) without time zone NOT NULL,
    url character varying NOT NULL
);

-- Name: districts; Type: TABLE

CREATE TABLE public.districts (
    boundary public.geography(Geometry,4326),
    code character varying NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    district_type character varying NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    jurisdiction_id bigint NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb,
    name character varying,
    number integer,
    ocd_id character varying,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: draft_comments; Type: TABLE

CREATE TABLE public.draft_comments (
    body text NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    highlighted_text text,
    id BIGSERIAL PRIMARY KEY,
    paragraph_index integer,
    post_id bigint NOT NULL,
    text_context text,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL
);

-- Name: elections; Type: TABLE

CREATE TABLE public.elections (
    CONSTRAINT elections_enriched_non_negative CHECK ((candidates_enriched >= 0)),
    CONSTRAINT elections_enrichment_total_non_negative CHECK ((candidates_enrichment_total >= 0)),
    ca_sos_race_ids jsonb DEFAULT '{}'::jsonb,
    candidates_enriched integer DEFAULT 0,
    candidates_enrichment_total integer DEFAULT 0,
    created_at timestamp(6) without time zone NOT NULL,
    date date,
    early_voting_end date,
    early_voting_start date,
    enrichment_progress character varying,
    enrichment_started_at timestamp(6) without time zone,
    enrichment_status character varying DEFAULT 'idle'::character varying,
    id BIGSERIAL PRIMARY KEY,
    last_synced_at timestamp(6) without time zone,
    metadata jsonb DEFAULT '{}'::jsonb,
    name character varying,
    registration_deadline date,
    reporting_pct numeric(5,2),
    slug character varying,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: email_attachments; Type: TABLE

CREATE TABLE public.email_attachments (
    byte_size integer,
    content_type character varying NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    error_count integer DEFAULT 0 NOT NULL,
    extracted_text text,
    filename character varying NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    last_error character varying,
    processed_at timestamp(6) without time zone,
    processing_status character varying DEFAULT 'pending'::character varying NOT NULL,
    resend_attachment_id character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    user_reply_id bigint NOT NULL,
    visual_description text
);

-- Name: email_events; Type: TABLE

CREATE TABLE public.email_events (
    clicked_url character varying,
    created_at timestamp(6) without time zone NOT NULL,
    email_address character varying NOT NULL,
    event_type character varying NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    mailer_class character varying,
    payload jsonb DEFAULT '{}'::jsonb,
    resend_email_id character varying,
    subject character varying,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint,
    webhook_id character varying
);

-- Name: enrichment_runs; Type: TABLE

CREATE TABLE public.enrichment_runs (
    CONSTRAINT enrichment_runs_approved_count_non_negative CHECK ((approved_count >= 0)),
    CONSTRAINT enrichment_runs_total_count_non_negative CHECK ((total_count >= 0)),
    CONSTRAINT enrichment_runs_status_check CHECK (((status)::text = ANY ((ARRAY['pending'::character varying, 'generating'::character varying, 'ready_for_review'::character varying, 'failed'::character varying])::text[]))),
    CONSTRAINT enrichment_runs_skipped_count_non_negative CHECK ((skipped_count >= 0)),
    CONSTRAINT enrichment_runs_sent_count_non_negative CHECK ((sent_count >= 0)),
    CONSTRAINT enrichment_runs_generated_count_non_negative CHECK ((generated_count >= 0)),
    approved_count integer DEFAULT 0 NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    deleted_at timestamp(6) without time zone,
    election_id bigint NOT NULL,
    generated_count integer DEFAULT 0 NOT NULL,
    generation_completed_at timestamp(6) without time zone,
    generation_started_at timestamp(6) without time zone,
    id BIGSERIAL PRIMARY KEY,
    results jsonb DEFAULT '{}'::jsonb,
    run_type character varying DEFAULT 'enrichment'::character varying,
    sent_at timestamp(6) without time zone,
    sent_count integer DEFAULT 0 NOT NULL,
    skipped_count integer DEFAULT 0 NOT NULL,
    special_instructions text,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    total_count integer DEFAULT 0 NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: entities; Type: TABLE

CREATE TABLE public.entities (
    canonical_name character varying NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    entity_type character varying,
    id BIGSERIAL PRIMARY KEY,
    name character varying NOT NULL,
    organization_id bigint,
    slug character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: event_email_runs; Type: TABLE

CREATE TABLE public.event_email_runs (
    approved_count integer DEFAULT 0 NOT NULL,
    audience character varying DEFAULT 'all'::character varying NOT NULL,
    blocks jsonb DEFAULT '[]'::jsonb NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    deleted_at timestamp(6) without time zone,
    email_type character varying NOT NULL,
    event_id bigint NOT NULL,
    generated_count integer DEFAULT 0 NOT NULL,
    generation_completed_at timestamp(6) without time zone,
    generation_started_at timestamp(6) without time zone,
    id BIGSERIAL PRIMARY KEY,
    sent_at timestamp(6) without time zone,
    sent_count integer DEFAULT 0 NOT NULL,
    skipped_count integer DEFAULT 0 NOT NULL,
    special_instructions text,
    static_body text,
    static_subject text,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    total_count integer DEFAULT 0 NOT NULL,
    triggered_by character varying,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: event_invitations; Type: TABLE

CREATE TABLE public.event_invitations (
    CONSTRAINT chk_event_invitations_amount_cents_non_negative CHECK (((amount_cents IS NULL) OR (amount_cents >= 0))),
    CONSTRAINT chk_event_invitations_seats_range CHECK (((seats >= 1) AND (seats <= 100))),
    CONSTRAINT chk_event_invitations_review_reason CHECK (((review_reason IS NULL) OR ((review_reason)::text = ANY ((ARRAY['shadow_user'::character varying, 'non_member'::character varying, 'custom_amount'::character varying, 'at_capacity'::character varying, 'repeat_purchase'::character varying])::text[])))),
    CONSTRAINT chk_event_invitations_payment_status CHECK (((payment_status)::text = ANY ((ARRAY['unpaid'::character varying, 'paid'::character varying, 'refunded'::character varying])::text[]))),
    actblue_receipt_id character varying,
    actblue_tier_name character varying,
    amount_cents integer,
    confirmed_at timestamp(6) without time zone,
    created_at timestamp(6) without time zone NOT NULL,
    declined_at timestamp(6) without time zone,
    event_id bigint NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    invited_at timestamp(6) without time zone,
    needs_review boolean DEFAULT false NOT NULL,
    paid_at timestamp(6) without time zone,
    payment_status character varying DEFAULT 'unpaid'::character varying NOT NULL,
    responded_at timestamp(6) without time zone,
    review_reason character varying,
    seats integer DEFAULT 1 NOT NULL,
    status character varying DEFAULT 'awaiting_reply'::character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL
);

-- Name: event_meeting_emails; Type: TABLE

CREATE TABLE public.event_meeting_emails (
    created_at timestamp(6) without time zone NOT NULL,
    error_message character varying,
    event_id bigint NOT NULL,
    event_meeting_group_id bigint NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    sent_at timestamp(6) without time zone,
    sent_message_id character varying,
    status character varying DEFAULT 'draft'::character varying,
    subject character varying,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL
);

-- Name: event_meeting_groups; Type: TABLE

CREATE TABLE public.event_meeting_groups (
    connection_theme text,
    created_at timestamp(6) without time zone NOT NULL,
    event_id bigint NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    meeting_area integer,
    member_profiles jsonb DEFAULT '[]'::jsonb,
    name character varying NOT NULL,
    "position" integer DEFAULT 0,
    talking_points jsonb DEFAULT '[]'::jsonb,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: event_waitlist_entries; Type: TABLE

CREATE TABLE public.event_waitlist_entries (
    created_at timestamp(6) without time zone NOT NULL,
    event_id bigint NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL
);

-- Name: events; Type: TABLE

CREATE TABLE public.events (
    CONSTRAINT chk_events_ticketing_mode CHECK (((ticketing_mode)::text = ANY ((ARRAY['free'::character varying, 'actblue'::character varying])::text[]))),
    actblue_form_slug character varying,
    actblue_form_url character varying,
    alternate_form_slugs character varying[] DEFAULT '{}'::character varying[] NOT NULL,
    auto_invite_enabled boolean DEFAULT false NOT NULL,
    capacity integer DEFAULT 888,
    created_at timestamp(6) without time zone NOT NULL,
    description text,
    event_date timestamp(6) without time zone,
    generation_started_at timestamp(6) without time zone,
    id BIGSERIAL PRIMARY KEY,
    location character varying,
    location_confirmed boolean DEFAULT false NOT NULL,
    name character varying NOT NULL,
    score_threshold integer,
    ticket_tiers jsonb DEFAULT '[]'::jsonb NOT NULL,
    ticketing_mode character varying DEFAULT 'free'::character varying NOT NULL,
    time_tbd boolean DEFAULT false NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    you_should_meet_generated_at timestamp(6) without time zone,
    you_should_meet_progress character varying,
    you_should_meet_status character varying DEFAULT 'idle'::character varying,
    ysm_custom_instructions text,
    ysm_group_size integer DEFAULT 8
);

-- Name: feature_flags; Type: TABLE

CREATE TABLE public.feature_flags (
    created_at timestamp(6) without time zone NOT NULL,
    description character varying,
    enabled boolean DEFAULT false NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    key character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: figures; Type: TABLE

CREATE TABLE public.figures (
    affiliation character varying,
    canonical_name character varying NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    name character varying NOT NULL,
    person_id bigint,
    slug character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: follow_ups; Type: TABLE

CREATE TABLE public.follow_ups (
    chat_conversation_id bigint,
    context text,
    created_at timestamp(6) without time zone NOT NULL,
    expires_at timestamp(6) without time zone,
    id BIGSERIAL PRIMARY KEY,
    priority integer DEFAULT 0,
    prompt text NOT NULL,
    resolved_at timestamp(6) without time zone,
    resolved_by_memory_id bigint,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    surfaced_at timestamp(6) without time zone,
    topic_category character varying,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL,
    user_reply_id bigint
);

-- Name: funnel_snapshots; Type: TABLE

CREATE TABLE public.funnel_snapshots (
    applications integer NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    date date NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    newsroom_id bigint NOT NULL,
    signups integer NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    visitors integer
);

-- Name: generic_email_runs; Type: TABLE

CREATE TABLE public.generic_email_runs (
    approved_count integer DEFAULT 0 NOT NULL,
    audience_filter jsonb DEFAULT '{}'::jsonb NOT NULL,
    blocks jsonb DEFAULT '[]'::jsonb NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    deleted_at timestamp(6) without time zone,
    email_type character varying DEFAULT 'initial_invite'::character varying NOT NULL,
    event_id bigint,
    generated_count integer DEFAULT 0 NOT NULL,
    generation_completed_at timestamp(6) without time zone,
    generation_started_at timestamp(6) without time zone,
    id BIGSERIAL PRIMARY KEY,
    legacy_event_email_run_id bigint,
    name character varying,
    sent_at timestamp(6) without time zone,
    sent_count integer DEFAULT 0 NOT NULL,
    skipped_count integer DEFAULT 0 NOT NULL,
    special_instructions text,
    static_subject character varying(200),
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    total_count integer DEFAULT 0 NOT NULL,
    triggered_by character varying,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: highlight_sets; Type: TABLE

CREATE TABLE public.highlight_sets (
    active_option_index integer,
    active_regions jsonb DEFAULT '[]'::jsonb,
    content_media_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    instructions text,
    intent character varying,
    ocr_data jsonb DEFAULT '{}'::jsonb,
    options jsonb DEFAULT '[]'::jsonb,
    post_context text,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL
);

-- Name: identity_blocks; Type: TABLE

CREATE TABLE public.identity_blocks (
    CONSTRAINT chk_identity_blocks_block_type CHECK ((block_type = ANY (ARRAY[0, 1]))),
    block_type integer DEFAULT 0 NOT NULL,
    blocked_by_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    reason text,
    updated_at timestamp(6) without time zone NOT NULL,
    value character varying NOT NULL
);

-- Name: incumbents; Type: TABLE

CREATE TABLE public.incumbents (
    appointed boolean DEFAULT false,
    created_at timestamp(6) without time zone NOT NULL,
    departure_reason text,
    district_id bigint,
    id BIGSERIAL PRIMARY KEY,
    office_id bigint NOT NULL,
    person_id bigint NOT NULL,
    status character varying,
    term_end date,
    term_start date,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: ingest_logs; Type: TABLE

CREATE TABLE public.ingest_logs (
    content_bundle_id bigint,
    content_media_id bigint,
    content_source_id bigint,
    created_at timestamp(6) without time zone NOT NULL,
    duration_ms double precision,
    id BIGSERIAL PRIMARY KEY,
    job_id character varying,
    level character varying DEFAULT 'info'::character varying,
    message text,
    metadata jsonb DEFAULT '{}'::jsonb,
    step character varying,
    thread_id character varying,
    x_post_id bigint
);

-- Name: investigations; Type: TABLE

CREATE TABLE public.investigations (
    created_at timestamp(6) without time zone NOT NULL,
    created_by_id bigint,
    diary jsonb DEFAULT '[]'::jsonb,
    hypotheses jsonb DEFAULT '[]'::jsonb,
    id BIGSERIAL PRIMARY KEY,
    metadata jsonb DEFAULT '{}'::jsonb,
    public_report text,
    publication_id bigint,
    report text,
    session_id character varying,
    status character varying DEFAULT 'draft'::character varying NOT NULL,
    title character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    writer_id bigint
);

-- Name: ip_blocks; Type: TABLE

CREATE TABLE public.ip_blocks (
    block_type integer DEFAULT 0 NOT NULL,
    blocked_by_id bigint NOT NULL,
    blocked_user_id bigint,
    created_at timestamp(6) without time zone NOT NULL,
    expires_at timestamp(6) without time zone,
    id BIGSERIAL PRIMARY KEY,
    ip_cidr inet NOT NULL,
    reason text,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: jurisdictions; Type: TABLE

CREATE TABLE public.jurisdictions (
    code character varying NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    is_consolidated_city_county boolean DEFAULT false,
    jurisdiction_type character varying,
    metadata jsonb DEFAULT '{}'::jsonb,
    name character varying NOT NULL,
    parent_id bigint,
    updated_at timestamp(6) without time zone NOT NULL,
    voting_methods jsonb DEFAULT '{}'::jsonb
);

-- Name: link_clicks; Type: TABLE

CREATE TABLE public.link_clicks (
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    ip_address character varying,
    referrer character varying(2000),
    short_link_id bigint NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    user_agent character varying(500),
    user_email_id bigint,
    user_id bigint
);

-- Name: linked_emails; Type: TABLE

CREATE TABLE public.linked_emails (
    canonical_email character varying NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    email character varying NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    provider character varying,
    source character varying NOT NULL,
    uid character varying,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL,
    verified_at timestamp(6) without time zone
);

-- Name: login_events; Type: TABLE

CREATE TABLE public.login_events (
    city character varying,
    country character varying,
    created_at timestamp(6) without time zone NOT NULL,
    device_id uuid,
    id BIGSERIAL PRIMARY KEY,
    ip_address character varying,
    latitude numeric(10,7),
    longitude numeric(10,7),
    user_agent character varying,
    user_id bigint NOT NULL
);

-- Name: meeting_agenda_item_interests; Type: TABLE

CREATE TABLE public.meeting_agenda_item_interests (
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    meeting_agenda_item_id bigint NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL
);

-- Name: meeting_agenda_items; Type: TABLE

CREATE TABLE public.meeting_agenda_items (
    channel_id bigint,
    created_at timestamp(6) without time zone NOT NULL,
    description text,
    featured boolean DEFAULT false,
    id BIGSERIAL PRIMARY KEY,
    meeting_id bigint NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb,
    number character varying,
    status character varying DEFAULT 'scheduled'::character varying NOT NULL,
    summary text,
    title character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: meeting_broadcasts; Type: TABLE

CREATE TABLE public.meeting_broadcasts (
    created_at timestamp(6) without time zone NOT NULL,
    ended_live_at timestamp(6) without time zone,
    id BIGSERIAL PRIMARY KEY,
    live_at timestamp(6) without time zone,
    meeting_id bigint NOT NULL,
    recording_url character varying,
    stream_url character varying,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: meeting_chat_messages; Type: TABLE

CREATE TABLE public.meeting_chat_messages (
    body text NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    meeting_broadcast_id bigint,
    meeting_id bigint NOT NULL,
    occurred_at timestamp(6) without time zone,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL,
    username character varying NOT NULL
);

-- Name: meeting_events; Type: TABLE

CREATE TABLE public.meeting_events (
    body text NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    entry_type character varying NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    meeting_agenda_item_id bigint,
    meeting_id bigint NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb,
    motion_result character varying,
    motion_result_summary character varying,
    motion_text text,
    moved_by_id bigint,
    occurred_at timestamp(6) without time zone,
    off_camera boolean DEFAULT false,
    person_id bigint,
    related_url character varying,
    seconded_by_id bigint,
    speaker_role character varying,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: meeting_participants; Type: TABLE

CREATE TABLE public.meeting_participants (
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    meeting_id bigint NOT NULL,
    person_id bigint NOT NULL,
    present boolean DEFAULT false,
    role character varying NOT NULL,
    title character varying,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: meeting_vote_tallies; Type: TABLE

CREATE TABLE public.meeting_vote_tallies (
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    meeting_event_id bigint NOT NULL,
    person_id bigint NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    vote character varying NOT NULL
);

-- Name: meetings; Type: TABLE

CREATE TABLE public.meetings (
    agenda_url character varying,
    body_name character varying,
    content_source_id bigint,
    created_at timestamp(6) without time zone NOT NULL,
    discovery_source character varying,
    ends_at timestamp(6) without time zone,
    external_id character varying,
    id BIGSERIAL PRIMARY KEY,
    metadata jsonb DEFAULT '{}'::jsonb,
    minutes_content_source_id bigint,
    minutes_url character varying,
    office_id bigint,
    recap text,
    starts_at timestamp(6) without time zone,
    status character varying DEFAULT 'scheduled'::character varying NOT NULL,
    title character varying NOT NULL,
    transcript_content_source_id bigint,
    transcript_url character varying,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: memberships; Type: TABLE

CREATE TABLE public.memberships (
    activated_at timestamp(6) without time zone,
    activation_source character varying,
    applied_at timestamp(6) without time zone,
    approved_at timestamp(6) without time zone,
    approved_by_id bigint,
    civic_anger_story text,
    civic_engagement text,
    civic_engagement_selected jsonb DEFAULT '[]'::jsonb,
    civic_issues text,
    civic_issues_selected jsonb DEFAULT '[]'::jsonb,
    created_at timestamp(6) without time zone NOT NULL,
    current_step integer DEFAULT 0,
    evaluation_data jsonb DEFAULT '{}'::jsonb,
    expires_at timestamp(6) without time zone,
    extracted_profile_data jsonb DEFAULT '{}'::jsonb,
    grew_up text,
    id BIGSERIAL PRIMARY KEY,
    influential_leader text,
    last_activity_at timestamp(6) without time zone,
    location character varying,
    membership_type character varying DEFAULT 'standard'::character varying NOT NULL,
    membership_version integer DEFAULT 1 NOT NULL,
    most_broken text,
    outreach_conversation_id bigint,
    outreach_step character varying,
    ping_sent_at timestamp(6) without time zone,
    referral_source character varying,
    rejected_at timestamp(6) without time zone,
    shared_personal_example boolean DEFAULT false NOT NULL,
    skipped_at timestamp(6) without time zone,
    status character varying DEFAULT 'applied'::character varying NOT NULL,
    status_before_block character varying,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL,
    why_join text
);

-- Name: news_scan_articles; Type: TABLE

CREATE TABLE public.news_scan_articles (
    author character varying,
    channel_id bigint,
    created_at timestamp(6) without time zone NOT NULL,
    exa_summary text,
    exa_text text,
    id BIGSERIAL PRIMARY KEY,
    image_url character varying,
    news_scan_id bigint NOT NULL,
    published_date timestamp(6) without time zone,
    story_id bigint,
    title character varying,
    updated_at timestamp(6) without time zone NOT NULL,
    url character varying NOT NULL
);

-- Name: news_scan_clusters; Type: TABLE

CREATE TABLE public.news_scan_clusters (
    angle character varying,
    article_ids jsonb DEFAULT '[]'::jsonb,
    channel_id bigint,
    created_at timestamp(6) without time zone NOT NULL,
    dismissed boolean DEFAULT false NOT NULL,
    editorial_brief text,
    evidence_preview jsonb DEFAULT '[]'::jsonb,
    headline character varying NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    news_scan_id bigint NOT NULL,
    post_id bigint,
    story_id bigint,
    updated_at timestamp(6) without time zone NOT NULL,
    why_interesting text,
    worthiness_score integer DEFAULT 0
);

-- Name: news_scans; Type: TABLE

CREATE TABLE public.news_scans (
    article_count integer DEFAULT 0,
    channel_count integer DEFAULT 0,
    channel_id bigint,
    cluster_completed_at timestamp(6) without time zone,
    cluster_count integer DEFAULT 0,
    completed_at timestamp(6) without time zone,
    created_at timestamp(6) without time zone NOT NULL,
    duration_ms integer,
    error_message text,
    id BIGSERIAL PRIMARY KEY,
    meeting_id bigint,
    search_completed_at timestamp(6) without time zone,
    started_at timestamp(6) without time zone,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    story_id bigint,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: newsroom_invitations; Type: TABLE

CREATE TABLE public.newsroom_invitations (
    accepted_at timestamp(6) without time zone,
    accepted_by_id bigint,
    created_at timestamp(6) without time zone NOT NULL,
    email character varying,
    expires_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    invited_by_id bigint NOT NULL,
    newsroom_id bigint NOT NULL,
    role character varying NOT NULL,
    token character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: newsroom_memberships; Type: TABLE

CREATE TABLE public.newsroom_memberships (
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    newsroom_id bigint NOT NULL,
    onboarded_at timestamp(6) without time zone,
    role character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL
);

-- Name: newsroom_x_accounts; Type: TABLE

CREATE TABLE public.newsroom_x_accounts (
    active boolean DEFAULT true NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    newsroom_id bigint NOT NULL,
    posts_count integer DEFAULT 0 NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    x_account_id bigint NOT NULL
);

-- Name: newsrooms; Type: TABLE

CREATE TABLE public.newsrooms (
    created_at timestamp(6) without time zone NOT NULL,
    default_author_id bigint,
    editorial_focus jsonb DEFAULT '{}'::jsonb NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    name character varying NOT NULL,
    outlet_module character varying NOT NULL,
    slug character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: oauth_access_grants; Type: TABLE

CREATE TABLE public.oauth_access_grants (
    application_id bigint NOT NULL,
    code_challenge character varying,
    code_challenge_method character varying,
    created_at timestamp(6) without time zone NOT NULL,
    expires_in integer NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    redirect_uri text NOT NULL,
    resource_owner_id bigint NOT NULL,
    revoked_at timestamp(6) without time zone,
    scopes character varying DEFAULT ''::character varying NOT NULL,
    token character varying NOT NULL
);

-- Name: oauth_access_tokens; Type: TABLE

CREATE TABLE public.oauth_access_tokens (
    application_id bigint,
    created_at timestamp(6) without time zone NOT NULL,
    expires_in integer,
    id BIGSERIAL PRIMARY KEY,
    previous_refresh_token character varying DEFAULT ''::character varying NOT NULL,
    refresh_token character varying,
    resource_owner_id bigint,
    revoked_at timestamp(6) without time zone,
    scopes character varying DEFAULT ''::character varying NOT NULL,
    token character varying NOT NULL
);

-- Name: oauth_applications; Type: TABLE

CREATE TABLE public.oauth_applications (
    confidential boolean DEFAULT true NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    name character varying NOT NULL,
    redirect_uri text,
    scopes character varying DEFAULT ''::character varying NOT NULL,
    secret character varying,
    uid character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: offices; Type: TABLE

CREATE TABLE public.offices (
    created_at timestamp(6) without time zone NOT NULL,
    district_count integer,
    district_type character varying,
    id BIGSERIAL PRIMARY KEY,
    is_districted boolean DEFAULT false,
    jurisdiction_id bigint NOT NULL,
    level character varying,
    meeting_ingestion_sources jsonb DEFAULT '{}'::jsonb,
    metadata jsonb DEFAULT '{}'::jsonb,
    needs_classification boolean DEFAULT false NOT NULL,
    nonpartisan boolean DEFAULT false,
    ocd_id character varying,
    slug character varying,
    term_limit integer,
    term_years integer,
    title character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    voting_method character varying
);

-- Name: organizations; Type: TABLE

CREATE TABLE public.organizations (
    accent_color character varying,
    active boolean DEFAULT true,
    bullets jsonb DEFAULT '[]'::jsonb NOT NULL,
    core_issues jsonb DEFAULT '[]'::jsonb,
    created_at timestamp(6) without time zone NOT NULL,
    description text,
    gl_affinity_score integer DEFAULT 0,
    group_type character varying,
    id BIGSERIAL PRIMARY KEY,
    lock_version integer DEFAULT 0 NOT NULL,
    logo_url character varying,
    membership_url character varying,
    mission_statement text,
    name character varying NOT NULL,
    policy_positions jsonb DEFAULT '{}'::jsonb,
    profile_embedding public.vector(1536),
    region character varying,
    slug character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    url_patterns jsonb DEFAULT '[]'::jsonb,
    voter_guide_urls jsonb,
    website_url character varying
);

-- Name: page_positions; Type: TABLE

CREATE TABLE public.page_positions (
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    page character varying NOT NULL,
    pinned_at timestamp(6) without time zone,
    "position" integer NOT NULL,
    positionable_id bigint NOT NULL,
    positionable_type character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: pdf_hosted_files; Type: TABLE

CREATE TABLE public.pdf_hosted_files (
    content_hash character varying NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    file_size integer,
    id BIGSERIAL PRIMARY KEY,
    page_count integer,
    s3_key character varying NOT NULL,
    source_url character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: pending_tool_actions; Type: TABLE

CREATE TABLE public.pending_tool_actions (
    chat_conversation_id bigint NOT NULL,
    chat_message_id bigint,
    confirmed_at timestamp(6) without time zone,
    confirmed_by_id bigint,
    created_at timestamp(6) without time zone NOT NULL,
    expires_at timestamp(6) without time zone,
    id BIGSERIAL PRIMARY KEY,
    lock_version integer DEFAULT 0,
    preview_data jsonb DEFAULT '{}'::jsonb NOT NULL,
    proposal_data jsonb DEFAULT '{}'::jsonb NOT NULL,
    result_message text,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    tool_name character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL
);

-- Name: people; Type: TABLE

CREATE TABLE public.people (
    ballotpedia_url character varying,
    bio text,
    created_at timestamp(6) without time zone NOT NULL,
    data_sources jsonb DEFAULT '{}'::jsonb,
    id BIGSERIAL PRIMARY KEY,
    interest_group_ratings jsonb DEFAULT '{}'::jsonb,
    lock_version integer DEFAULT 0 NOT NULL,
    name character varying NOT NULL,
    party character varying,
    photo_url character varying,
    previous_offices jsonb DEFAULT '[]'::jsonb,
    slug character varying NOT NULL,
    social_links jsonb DEFAULT '{}'::jsonb,
    updated_at timestamp(6) without time zone NOT NULL,
    vote_smart_id integer,
    website character varying
);

-- Name: permaslugs; Type: TABLE

CREATE TABLE public.permaslugs (
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    post_id bigint NOT NULL,
    "primary" boolean DEFAULT false NOT NULL,
    slug character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: post_authors; Type: TABLE

CREATE TABLE public.post_authors (
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    "position" integer DEFAULT 0 NOT NULL,
    post_id bigint NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL
);

-- Name: post_bundle_associations; Type: TABLE

CREATE TABLE public.post_bundle_associations (
    content_bundle_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    post_id bigint NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: post_classifications; Type: TABLE

CREATE TABLE public.post_classifications (
    channel_id bigint NOT NULL,
    confidence double precision DEFAULT 1.0 NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    inherited boolean DEFAULT true,
    post_id bigint NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: post_notes; Type: TABLE

CREATE TABLE public.post_notes (
    author_id bigint NOT NULL,
    body text,
    bookmark_folder_id bigint,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    post_id bigint NOT NULL,
    priority integer,
    resolved_at timestamp(6) without time zone,
    resolved_by_id bigint,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: post_versions; Type: TABLE

CREATE TABLE public.post_versions (
    content_snapshot jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    edit_log jsonb DEFAULT '[]'::jsonb NOT NULL,
    edit_plan jsonb,
    generated_at timestamp(6) without time zone,
    id BIGSERIAL PRIMARY KEY,
    initiated_by_user_id bigint,
    post_id bigint NOT NULL,
    snapshot_trigger character varying NOT NULL,
    sub_version integer DEFAULT 0 NOT NULL,
    superseded_by_processing_run_id bigint,
    updated_at timestamp(6) without time zone NOT NULL,
    version_number integer NOT NULL
);

-- Name: processing_outcomes; Type: TABLE

CREATE TABLE public.processing_outcomes (
    attempt_number integer DEFAULT 1,
    batch_number integer,
    completed_at timestamp(6) without time zone,
    content_media_id bigint,
    content_source_id bigint,
    created_at timestamp(6) without time zone NOT NULL,
    duration_ms double precision,
    error_backtrace text,
    error_class character varying,
    error_context jsonb DEFAULT '{}'::jsonb,
    error_message text,
    id BIGSERIAL PRIMARY KEY,
    operation_type character varying NOT NULL,
    outcome character varying NOT NULL,
    pass_number integer,
    processing_run_id bigint NOT NULL,
    service_name character varying,
    started_at timestamp(6) without time zone,
    status character varying DEFAULT 'running'::character varying,
    target_url character varying,
    thread_id character varying,
    updated_at timestamp(6) without time zone NOT NULL,
    will_retry boolean DEFAULT false
);

-- Name: processing_runs; Type: TABLE

CREATE TABLE public.processing_runs (
    completed_at timestamp(6) without time zone,
    content_bundle_id bigint,
    content_source_id bigint,
    created_at timestamp(6) without time zone NOT NULL,
    current_step_detail jsonb DEFAULT '{}'::jsonb,
    degraded_details jsonb DEFAULT '{}'::jsonb,
    degraded_reason character varying,
    duration_ms double precision,
    error_backtrace text,
    error_class character varying,
    error_message text,
    estimated_duration_ms double precision,
    final_step character varying,
    generation_prompt text,
    generation_response text,
    id BIGSERIAL PRIMARY KEY,
    job_id character varying NOT NULL,
    job_type character varying DEFAULT 'ProcessJob'::character varying,
    metadata jsonb DEFAULT '{}'::jsonb,
    phase_1_completed_at timestamp(6) without time zone,
    phase_1_started_at timestamp(6) without time zone,
    phase_2_completed_at timestamp(6) without time zone,
    phase_2_started_at timestamp(6) without time zone,
    phase_3_completed_at timestamp(6) without time zone,
    phase_3_started_at timestamp(6) without time zone,
    post_id bigint,
    research_prompt text,
    research_response text,
    started_at timestamp(6) without time zone,
    status character varying DEFAULT 'running'::character varying,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint,
    work_items_failed integer DEFAULT 0,
    work_items_success integer DEFAULT 0,
    work_items_total integer DEFAULT 0,
    x_post_id bigint
);

-- Name: publication_insights; Type: TABLE

CREATE TABLE public.publication_insights (
    created_at timestamp(6) without time zone NOT NULL,
    generated_at timestamp(6) without time zone,
    id BIGSERIAL PRIMARY KEY,
    last_error character varying,
    model_used character varying,
    observations jsonb DEFAULT '[]'::jsonb,
    publication_id bigint NOT NULL,
    stats_snapshot jsonb DEFAULT '{}'::jsonb,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: publications; Type: TABLE

CREATE TABLE public.publications (
    active boolean DEFAULT true,
    affinity_score integer,
    article_count integer DEFAULT 0,
    article_link_selector character varying,
    author_selector character varying,
    content_selector character varying,
    crawl_delay_ms integer DEFAULT 500,
    crawl_notes jsonb DEFAULT '{}'::jsonb,
    created_at timestamp(6) without time zone NOT NULL,
    date_format character varying,
    date_selector character varying,
    id BIGSERIAL PRIMARY KEY,
    last_analyzed_at timestamp(6) without time zone,
    last_crawled_at timestamp(6) without time zone,
    last_error text,
    max_articles_per_sync integer DEFAULT 50,
    name character varying NOT NULL,
    organization_id bigint,
    outlet_mode character varying DEFAULT 'news'::character varying,
    pagination_pattern character varying,
    requires_js boolean DEFAULT false,
    root_url character varying NOT NULL,
    rss_url character varying,
    scraper_type character varying DEFAULT 'firecrawl'::character varying,
    slug character varying NOT NULL,
    source_type character varying NOT NULL,
    status integer DEFAULT 0,
    title_selector character varying,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: race_change_alerts; Type: TABLE

CREATE TABLE public.race_change_alerts (
    CONSTRAINT chk_race_change_alerts_change_type CHECK (((change_type)::text = ANY ((ARRAY['withdrawal'::character varying, 'new_entry'::character varying])::text[]))),
    CONSTRAINT chk_race_change_alerts_status CHECK (((status)::text = ANY ((ARRAY['pending'::character varying, 'approved'::character varying, 'dismissed'::character varying])::text[]))),
    CONSTRAINT chk_race_change_alerts_confidence CHECK (((confidence IS NULL) OR ((confidence)::text = ANY ((ARRAY['high'::character varying, 'medium'::character varying, 'low'::character varying])::text[])))),
    candidacy_id bigint,
    change_type character varying NOT NULL,
    confidence character varying,
    created_at timestamp(6) without time zone NOT NULL,
    detected_at timestamp(6) without time zone,
    election_id bigint NOT NULL,
    evidence_summary text,
    id BIGSERIAL PRIMARY KEY,
    person_id bigint,
    person_name character varying NOT NULL,
    race_id bigint NOT NULL,
    resolved_at timestamp(6) without time zone,
    source_urls jsonb DEFAULT '[]'::jsonb,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: races; Type: TABLE

CREATE TABLE public.races (
    ai_briefing jsonb,
    ballotpedia_url character varying,
    created_at timestamp(6) without time zone NOT NULL,
    data_sources jsonb DEFAULT '{}'::jsonb,
    district_id bigint,
    district_number integer,
    district_type character varying,
    election_id bigint NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    jurisdiction character varying,
    lock_version integer DEFAULT 0 NOT NULL,
    name character varying,
    ocd_id character varying,
    office_id bigint,
    primary_race_id bigint,
    race_type character varying DEFAULT 'general'::character varying,
    results jsonb DEFAULT '{}'::jsonb,
    slug character varying,
    sources jsonb DEFAULT '[]'::jsonb,
    status character varying,
    summary text,
    total_votes integer,
    updated_at timestamp(6) without time zone NOT NULL,
    verified boolean DEFAULT false
);

-- Name: retention_snapshots; Type: TABLE

CREATE TABLE public.retention_snapshots (
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    updated_at timestamp(6) without time zone NOT NULL,
    wau_count integer DEFAULT 0 NOT NULL,
    wau_user_ids bigint[] DEFAULT '{}'::bigint[],
    week_start date NOT NULL
);

-- Name: schema_migrations; Type: TABLE

CREATE TABLE public.schema_migrations (
    version character varying NOT NULL
);

-- Name: sessions; Type: TABLE

CREATE TABLE public.sessions (
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    impersonating_user_id bigint,
    ip_address character varying,
    login_city character varying,
    login_country character varying,
    login_latitude numeric(10,7),
    login_longitude numeric(10,7),
    updated_at timestamp(6) without time zone NOT NULL,
    user_agent character varying,
    user_id bigint NOT NULL
);

-- Name: short_links; Type: TABLE

CREATE TABLE public.short_links (
    click_count integer DEFAULT 0 NOT NULL,
    code character varying(8) NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    original_url text NOT NULL,
    source character varying,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: social_connections; Type: TABLE

CREATE TABLE public.social_connections (
    access_token text,
    created_at timestamp(6) without time zone NOT NULL,
    disconnected_at timestamp(6) without time zone,
    display_name character varying,
    id BIGSERIAL PRIMARY KEY,
    organization_id bigint,
    profile_image_url character varying,
    profile_url character varying,
    provider character varying NOT NULL,
    raw_data jsonb DEFAULT '{}'::jsonb,
    refresh_token text,
    token_expires_at timestamp(6) without time zone,
    uid character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL,
    username character varying,
    verified_at timestamp(6) without time zone NOT NULL
);

-- Name: solid_cable_messages; Type: TABLE

CREATE TABLE public.solid_cable_messages (
    channel bytea NOT NULL,
    channel_hash bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    payload bytea NOT NULL
);

-- Name: spam_tests; Type: TABLE

CREATE TABLE public.spam_tests (
    created_at timestamp(6) without time zone NOT NULL,
    email_type character varying,
    error_message text,
    id BIGSERIAL PRIMARY KEY,
    inbox_rate numeric,
    mailreach_test_id character varying,
    missing_rate numeric,
    rendered_html text,
    results_json jsonb,
    seeds_failed integer,
    seeds_sent integer,
    seeds_total integer,
    spam_rate numeric,
    status character varying,
    tested_at timestamp(6) without time zone,
    triggered_by_id bigint,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: stories; Type: TABLE

CREATE TABLE public.stories (
    admin_edited_at timestamp(6) without time zone,
    created_at timestamp(6) without time zone NOT NULL,
    excluded_post_ids integer[] DEFAULT '{}'::integer[],
    generated_at timestamp(6) without time zone,
    generation_started_at timestamp(6) without time zone,
    generation_status character varying DEFAULT 'idle'::character varying,
    id BIGSERIAL PRIMARY KEY,
    latest_post_at timestamp(6) without time zone,
    newsroom_id bigint,
    "position" integer DEFAULT 0,
    post_count integer DEFAULT 0,
    representative_post_id bigint,
    revision_instructions text,
    status character varying DEFAULT 'draft'::character varying NOT NULL,
    title character varying NOT NULL,
    tldr text,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: story_channels; Type: TABLE

CREATE TABLE public.story_channels (
    channel_id bigint NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    story_id bigint NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: story_posts; Type: TABLE

CREATE TABLE public.story_posts (
    commentary text,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    post_id bigint NOT NULL,
    story_id bigint NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: stripe_payments; Type: TABLE

CREATE TABLE public.stripe_payments (
    amount_cents integer NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    stripe_payment_intent_id character varying,
    stripe_session_id character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL
);

-- Name: takedown_hashes; Type: TABLE

CREATE TABLE public.takedown_hashes (
    content_hash character varying NOT NULL,
    content_media_id bigint,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: team_members; Type: TABLE

CREATE TABLE public.team_members (
    bio text,
    created_at timestamp(6) without time zone NOT NULL,
    display_order integer DEFAULT 0 NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    name character varying NOT NULL,
    title character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: tweet_links; Type: TABLE

CREATE TABLE public.tweet_links (
    commentary text,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    linked_content_id bigint NOT NULL,
    sentiment integer DEFAULT 0,
    sentiment_confidence double precision,
    tweet_id bigint NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    x_account_id bigint NOT NULL
);

-- Name: user_channel_preferences; Type: TABLE

CREATE TABLE public.user_channel_preferences (
    channel_id bigint NOT NULL,
    confidence integer DEFAULT 50,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    reasoning text,
    source character varying,
    stance character varying,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL
);

-- Name: user_deletions; Type: TABLE

CREATE TABLE public.user_deletions (
    created_at timestamp(6) without time zone NOT NULL,
    deleted_by_id bigint,
    email_hash character varying NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    reason character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: user_emails; Type: TABLE

CREATE TABLE public.user_emails (
    approved_at timestamp(6) without time zone,
    blocks jsonb,
    conversation_id bigint,
    created_at timestamp(6) without time zone NOT NULL,
    diff text,
    digest_run_id bigint,
    edited_by_id bigint,
    email_type character varying DEFAULT 'digest'::character varying NOT NULL,
    error_message character varying,
    event_email_run_id bigint,
    event_invitation_id bigint,
    failed_stage character varying,
    final_bcc jsonb DEFAULT '[]'::jsonb,
    final_body text,
    final_cc jsonb DEFAULT '[]'::jsonb,
    final_subject character varying,
    final_to jsonb DEFAULT '[]'::jsonb,
    generated_at timestamp(6) without time zone,
    generated_body text,
    generated_subject character varying,
    generic_email_run_id bigint,
    id BIGSERIAL PRIMARY KEY,
    in_response_to_reply_id bigint,
    input_tokens integer,
    llm_duration_ms integer,
    llm_model character varying,
    llm_prompt text,
    llm_response text,
    membership_status character varying,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    output_tokens integer,
    outreach_step character varying,
    personal_references jsonb DEFAULT '{}'::jsonb,
    post_data jsonb DEFAULT '{}'::jsonb,
    previous_error_message text,
    reminder_for_email_id bigint,
    reply_token character varying,
    retry_count integer DEFAULT 0 NOT NULL,
    sent_at timestamp(6) without time zone,
    sent_by_id bigint,
    sent_message_id character varying,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    user_context jsonb DEFAULT '{}'::jsonb,
    user_id bigint
);

-- Name: user_memories; Type: TABLE

CREATE TABLE public.user_memories (
    category character varying,
    channel_id bigint,
    confidence integer DEFAULT 50,
    content text NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    embedding public.vector(1536),
    id BIGSERIAL PRIMARY KEY,
    last_reinforced_at timestamp(6) without time zone,
    memory_type character varying NOT NULL,
    reinforcement_count integer DEFAULT 1,
    source_context text,
    superseded boolean DEFAULT false,
    superseded_by_id bigint,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL
);

-- Name: user_notes; Type: TABLE

CREATE TABLE public.user_notes (
    author_id bigint,
    body text NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    rating integer,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL
);

-- Name: user_organization_matches; Type: TABLE

CREATE TABLE public.user_organization_matches (
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    match_reasoning text,
    match_score numeric(5,4),
    matching_issues jsonb DEFAULT '[]'::jsonb,
    organization_id bigint NOT NULL,
    status character varying DEFAULT 'suggested'::character varying,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL
);

-- Name: user_political_profiles; Type: TABLE

CREATE TABLE public.user_political_profiles (
    admired_politicians jsonb DEFAULT '[]'::jsonb,
    completeness_score integer DEFAULT 0,
    created_at timestamp(6) without time zone NOT NULL,
    disliked_politicians jsonb DEFAULT '[]'::jsonb,
    garrys_list_motivation text,
    id BIGSERIAL PRIMARY KEY,
    issue_positions jsonb DEFAULT '[]'::jsonb,
    political_goals text,
    political_origin_story text,
    profile_summary text,
    questions_asked jsonb DEFAULT '[]'::jsonb,
    summary_updated_at timestamp(6) without time zone,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL
);

-- Name: user_replies; Type: TABLE

CREATE TABLE public.user_replies (
    admin_read_at timestamp(6) without time zone,
    cc_addresses jsonb DEFAULT '[]'::jsonb,
    conversation_id bigint,
    created_at timestamp(6) without time zone NOT NULL,
    extracted_body text,
    extracted_memories jsonb DEFAULT '[]'::jsonb,
    from_email character varying,
    html_body text,
    id BIGSERIAL PRIMARY KEY,
    in_reply_to character varying,
    inbox_status character varying DEFAULT 'pending'::character varying,
    message_id character varying,
    processing_status character varying DEFAULT 'pending'::character varying,
    raw_body text NOT NULL,
    received_at timestamp(6) without time zone,
    resend_email_id character varying,
    subject character varying,
    to_addresses jsonb DEFAULT '[]'::jsonb,
    updated_at timestamp(6) without time zone NOT NULL,
    user_email_id bigint,
    user_id bigint
);

-- Name: users; Type: TABLE

CREATE TABLE public.users (
    accepted_tos_at timestamp(6) without time zone,
    address_1 character varying,
    address_2 character varying,
    admin boolean DEFAULT false NOT NULL,
    blocked_at timestamp(6) without time zone,
    blocked_by_id bigint,
    canonical_email character varying NOT NULL,
    city character varying,
    comment_notifications boolean DEFAULT true NOT NULL,
    comments_require_approval boolean DEFAULT false NOT NULL,
    contributing_writer boolean DEFAULT false NOT NULL,
    country character varying DEFAULT 'US'::character varying,
    county character varying,
    created_at timestamp(6) without time zone NOT NULL,
    data_sharing_opt_out jsonb,
    date_of_birth date,
    discovered_at timestamp(6) without time zone,
    discovered_via character varying,
    districts jsonb DEFAULT '{}'::jsonb,
    elected_official boolean DEFAULT false NOT NULL,
    elected_official_description text,
    elected_official_jurisdiction text,
    elected_official_office text,
    email_address character varying NOT NULL,
    email_frequency character varying DEFAULT 'daily'::character varying,
    email_verified_at timestamp(6) without time zone,
    event_notifications boolean DEFAULT true NOT NULL,
    first_name_extracted character varying,
    force_password_reset boolean DEFAULT false NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    instagram_handle character varying,
    last_digest_sent_at timestamp(6) without time zone,
    last_sign_in_at timestamp(6) without time zone,
    last_sign_in_ip character varying,
    latitude numeric(10,7),
    location_history jsonb DEFAULT '[]'::jsonb,
    longitude numeric(10,7),
    marketing_notifications boolean DEFAULT true NOT NULL,
    member_of_press boolean DEFAULT false NOT NULL,
    merged_at timestamp(6) without time zone,
    merged_into_id bigint,
    name character varying,
    name_flag_reason character varying,
    name_flagged boolean DEFAULT false NOT NULL,
    name_flagged_at timestamp(6) without time zone,
    ocd_ids text[] DEFAULT '{}'::text[],
    password_digest character varying,
    phone_number character varying,
    press_outlet text,
    press_role text,
    previous_email_frequency character varying,
    primary_district_code character varying,
    primary_district_type character varying,
    profile_embedding public.vector(1536),
    provider character varying,
    public_profile boolean DEFAULT true,
    registration_ip character varying,
    sign_in_count integer DEFAULT 0 NOT NULL,
    signup_metadata jsonb DEFAULT '{}'::jsonb,
    state character varying,
    supervisor_district integer,
    threads_handle character varying,
    uid character varying,
    updated_at timestamp(6) without time zone NOT NULL,
    x_handle character varying,
    zip_code character varying
);

-- Name: versions; Type: TABLE

CREATE TABLE public.versions (
    created_at timestamp(6) without time zone,
    event character varying NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    item_id bigint NOT NULL,
    item_type character varying NOT NULL,
    object jsonb,
    object_changes jsonb,
    whodunnit character varying
);

-- Name: video_gen_sources; Type: TABLE

CREATE TABLE public.video_gen_sources (
    content_media_id bigint NOT NULL,
    content_source_id bigint,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    role character varying DEFAULT 'input'::character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    video_gen_id bigint NOT NULL
);

-- Name: video_gens; Type: TABLE

CREATE TABLE public.video_gens (
    async_job_started_at timestamp(6) without time zone,
    async_job_type character varying,
    created_at timestamp(6) without time zone NOT NULL,
    created_by_id bigint NOT NULL,
    error_count integer DEFAULT 0 NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    instructions text NOT NULL,
    last_error text,
    mosaic_agent_id character varying,
    mosaic_metadata jsonb DEFAULT '{}'::jsonb,
    mosaic_run_id character varying,
    post_id bigint,
    research_output jsonb DEFAULT '{}'::jsonb,
    review_status character varying DEFAULT 'pending'::character varying NOT NULL,
    reviewed_at timestamp(6) without time zone,
    reviewed_by_id bigint,
    script_prompt text,
    source_urls text[] DEFAULT '{}'::text[],
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    topic character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    use_captions boolean DEFAULT false NOT NULL,
    use_rough_cut boolean DEFAULT false NOT NULL,
    video_script jsonb DEFAULT '{}'::jsonb,
    x_post_id bigint
);

-- Name: voice_lab_runs; Type: TABLE

CREATE TABLE public.voice_lab_runs (
    channel character varying DEFAULT 'post'::character varying NOT NULL,
    completed_at timestamp without time zone,
    concept text,
    content_bundle_id bigint,
    created_at timestamp(6) without time zone NOT NULL,
    error_message text,
    estimated_cost numeric(8,4),
    eval_label character varying,
    eval_suite character varying,
    eval_tier character varying,
    generation_prompt text,
    generation_response text,
    generation_time_ms integer,
    id BIGSERIAL PRIMARY KEY,
    model_id character varying,
    model_tier character varying NOT NULL,
    output_body text,
    output_title character varying,
    run_type character varying DEFAULT 'sample'::character varying NOT NULL,
    scores jsonb DEFAULT '{}'::jsonb,
    started_at timestamp without time zone,
    status character varying DEFAULT 'pending'::character varying NOT NULL,
    target_user_id bigint,
    token_count integer,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL,
    writing_context_id bigint,
    writing_voice_id bigint NOT NULL
);

-- Name: writers; Type: TABLE

CREATE TABLE public.writers (
    bio text,
    canonical_name character varying NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    ideological_fingerprint jsonb DEFAULT '{}'::jsonb,
    name character varying NOT NULL,
    publication_id bigint,
    slug character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL
);

-- Name: writing_contexts; Type: TABLE

CREATE TABLE public.writing_contexts (
    cloned_from_id bigint,
    context_instructions text,
    context_profile jsonb DEFAULT '{}'::jsonb,
    created_at timestamp(6) without time zone NOT NULL,
    description text,
    id BIGSERIAL PRIMARY KEY,
    is_global boolean DEFAULT false NOT NULL,
    name character varying NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    slug character varying NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint,
    writing_voice_id bigint
);

-- Name: writing_voices; Type: TABLE

CREATE TABLE public.writing_voices (
    banned_phrases jsonb DEFAULT '[]'::jsonb,
    banned_vocabulary jsonb DEFAULT '[]'::jsonb,
    channel_voices jsonb DEFAULT '{}'::jsonb,
    created_at timestamp(6) without time zone NOT NULL,
    discovery_results jsonb,
    discovery_status character varying,
    edge_case_guidance text,
    extraction_bundle_id bigint,
    id BIGSERIAL PRIMARY KEY,
    is_primary boolean DEFAULT false NOT NULL,
    name character varying NOT NULL,
    status character varying DEFAULT 'draft'::character varying NOT NULL,
    synthesis_instructions text,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint NOT NULL,
    vocabulary_rules jsonb DEFAULT '{}'::jsonb,
    voice_dna jsonb DEFAULT '{}'::jsonb,
    voice_trait_schema jsonb DEFAULT '{}'::jsonb,
    writer_aliases jsonb DEFAULT '[]'::jsonb,
    writer_name character varying,
    writer_x_username character varying
);

-- Name: x_account_newsrooms; Type: TABLE

CREATE TABLE public.x_account_newsrooms (
    created_at timestamp(6) without time zone NOT NULL,
    id BIGSERIAL PRIMARY KEY,
    newsroom_id bigint NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    x_account_id bigint NOT NULL
);

-- Name: x_accounts; Type: TABLE

CREATE TABLE public.x_accounts (
    active boolean DEFAULT true,
    can_become_root_content_source boolean DEFAULT false NOT NULL,
    created_at timestamp(6) without time zone NOT NULL,
    display_name character varying,
    id BIGSERIAL PRIMARY KEY,
    is_garry boolean DEFAULT false,
    last_synced_at timestamp(6) without time zone,
    last_tweet_id character varying,
    metadata jsonb DEFAULT '{}'::jsonb,
    organization_id bigint,
    updated_at timestamp(6) without time zone NOT NULL,
    user_id bigint,
    username character varying NOT NULL,
    writer_id bigint
);

-- Name: x_post_ingestions; Type: TABLE

CREATE TABLE public.x_post_ingestions (
    bundle_created_at timestamp(6) without time zone,
    can_retry boolean DEFAULT true NOT NULL,
    content_bundle_id bigint,
    content_source_id bigint,
    created_at timestamp(6) without time zone NOT NULL,
    degraded_details jsonb,
    degraded_reason character varying,
    id BIGSERIAL PRIMARY KEY,
    newsroom_id bigint NOT NULL,
    post_generated_at timestamp(6) without time zone,
    post_id bigint,
    processing_attempted_at timestamp(6) without time zone,
    processing_error text,
    processing_step character varying,
    updated_at timestamp(6) without time zone NOT NULL,
    x_post_id bigint NOT NULL
);

-- Name: x_posts; Type: TABLE

CREATE TABLE public.x_posts (
    author_id character varying,
    author_username character varying NOT NULL,
    bundle_created_at timestamp(6) without time zone,
    can_retry boolean DEFAULT false,
    channel_id bigint,
    classification_category character varying,
    classification_confidence character varying,
    classification_reasoning text,
    classified_at timestamp(6) without time zone,
    content_bundle_id bigint,
    content_source_id bigint,
    conversation_id character varying,
    created_at timestamp(6) without time zone NOT NULL,
    degraded_details jsonb DEFAULT '{}'::jsonb,
    degraded_reason character varying,
    garrylist_worthy boolean,
    id BIGSERIAL PRIMARY KEY,
    in_reply_to_id bigint,
    metrics jsonb DEFAULT '{}'::jsonb NOT NULL,
    post_generated_at timestamp(6) without time zone,
    post_id bigint,
    processing_attempted_at timestamp(6) without time zone,
    processing_error text,
    processing_step character varying DEFAULT 'pending'::character varying,
    quoted_id bigint,
    raw_api_response jsonb DEFAULT '{}'::jsonb NOT NULL,
    reposted_id bigint,
    text text NOT NULL,
    tweet_id character varying NOT NULL,
    tweeted_at timestamp(6) without time zone NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    x_account_id bigint
);

-- Name: x_threads; Type: TABLE

CREATE TABLE public.x_threads (
    alt_tweets jsonb,
    atoms jsonb DEFAULT '[]'::jsonb,
    auto_approve_post boolean DEFAULT false,
    created_at timestamp(6) without time zone NOT NULL,
    created_by_id bigint NOT NULL,
    direction text,
    error_count integer DEFAULT 0 NOT NULL,
    generated_at timestamp(6) without time zone,
    generation_prompt text,
    generation_response text,
    generation_started_at timestamp(6) without time zone,
    generation_status character varying,
    id BIGSERIAL PRIMARY KEY,
    last_attempted_at timestamp(6) without time zone,
    last_error text,
    max_tweet_chars integer,
    newsroom_id bigint,
    org_last_error text,
    org_posted_at timestamp(6) without time zone,
    org_root_tweet_id character varying,
    org_status character varying,
    post_id bigint NOT NULL,
    post_to_org boolean DEFAULT false,
    posted_at timestamp(6) without time zone,
    posted_by_id bigint,
    posting_mode character varying DEFAULT 'auto'::character varying NOT NULL,
    root_tweet_id character varying,
    scheduled_at timestamp(6) without time zone,
    source_content_hash character varying,
    status character varying DEFAULT 'draft'::character varying NOT NULL,
    target_account character varying DEFAULT 'personal'::character varying NOT NULL,
    target_tweet_count integer,
    tool_call_log jsonb DEFAULT '{}'::jsonb,
    tweets jsonb DEFAULT '[]'::jsonb NOT NULL,
    updated_at timestamp(6) without time zone NOT NULL,
    writing_voice_id bigint
);

ALTER TABLE ONLY public.ar_internal_metadata
    ADD CONSTRAINT ar_internal_metadata_pkey PRIMARY KEY (key);

ALTER TABLE ONLY public.schema_migrations
    ADD CONSTRAINT schema_migrations_pkey PRIMARY KEY (version);

-- Name: idx_agenda_item_interests_unique; Type: INDEX

CREATE UNIQUE INDEX idx_agenda_item_interests_unique ON public.meeting_agenda_item_interests USING btree (meeting_agenda_item_id, user_id);

-- Name: idx_article_entity_uniq; Type: INDEX

CREATE UNIQUE INDEX idx_article_entity_uniq ON public.article_entity_mentions USING btree (article_analysis_id, entity_id);

-- Name: idx_article_figure_uniq; Type: INDEX

CREATE UNIQUE INDEX idx_article_figure_uniq ON public.article_figure_mentions USING btree (article_analysis_id, figure_id);

-- Name: idx_bundle_items_unique_source; Type: INDEX

CREATE UNIQUE INDEX idx_bundle_items_unique_source ON public.content_bundle_items USING btree (content_bundle_id, content_source_id);

-- Name: idx_bundles_merge_candidates; Type: INDEX

CREATE INDEX idx_bundles_merge_candidates ON public.content_bundles USING btree (merge_candidate_bundle_id) WHERE (merge_candidate_bundle_id IS NOT NULL);

-- Name: idx_content_bundles_embedding_hnsw; Type: INDEX

CREATE INDEX idx_content_bundles_embedding_hnsw ON public.content_bundles USING hnsw (embedding public.vector_cosine_ops);

-- Name: idx_content_media_not_deleted; Type: INDEX

CREATE INDEX idx_content_media_not_deleted ON public.content_media USING btree (deleted_at) WHERE (deleted_at IS NULL);

-- Name: idx_content_media_unique_source_url; Type: INDEX

CREATE UNIQUE INDEX idx_content_media_unique_source_url ON public.content_media USING btree (content_source_id, original_url) WHERE ((deleted_at IS NULL) AND (original_url IS NOT NULL));

-- Name: idx_content_sources_url_newsroom; Type: INDEX

CREATE UNIQUE INDEX idx_content_sources_url_newsroom ON public.content_sources USING btree (source_url, newsroom_id) WHERE ((source_type)::text <> 'writing_sample'::text);

-- Name: idx_content_sources_writing_sample_url; Type: INDEX

CREATE UNIQUE INDEX idx_content_sources_writing_sample_url ON public.content_sources USING btree (source_url) WHERE ((source_type)::text = 'writing_sample'::text);

-- Name: idx_eligible_unclassified; Type: INDEX

CREATE INDEX idx_eligible_unclassified ON public.x_posts USING btree (x_account_id, classified_at) WHERE (x_account_id IS NOT NULL);

-- Name: idx_email_events_bridge_idempotency; Type: INDEX

CREATE UNIQUE INDEX idx_email_events_bridge_idempotency ON public.email_events USING btree (resend_email_id, user_id, event_type, ((payload ->> 'short_link_id'::text))) WHERE ((payload ->> 'source'::text) = 'gli_st_bridge'::text);

-- Name: idx_email_events_unique_webhook_id; Type: INDEX

CREATE UNIQUE INDEX idx_email_events_unique_webhook_id ON public.email_events USING btree (webhook_id) WHERE (webhook_id IS NOT NULL);

-- Name: idx_generic_email_runs_on_legacy_event_email_run_id; Type: INDEX

CREATE UNIQUE INDEX idx_generic_email_runs_on_legacy_event_email_run_id ON public.generic_email_runs USING btree (legacy_event_email_run_id) WHERE (legacy_event_email_run_id IS NOT NULL);

-- Name: idx_merge_candidates_group_bundle; Type: INDEX

CREATE UNIQUE INDEX idx_merge_candidates_group_bundle ON public.bundle_merge_candidates USING btree (bundle_merge_group_id, content_bundle_id);

-- Name: idx_on_bookmark_folder_id_user_id_3bcea85c1a; Type: INDEX

CREATE UNIQUE INDEX idx_on_bookmark_folder_id_user_id_3bcea85c1a ON public.bookmark_folder_notifiers USING btree (bookmark_folder_id, user_id);

-- Name: idx_on_event_id_email_type_created_at_81828744ae; Type: INDEX

CREATE INDEX idx_on_event_id_email_type_created_at_81828744ae ON public.event_email_runs USING btree (event_id, email_type, created_at);

-- Name: idx_post_bundle_assoc_unique; Type: INDEX

CREATE UNIQUE INDEX idx_post_bundle_assoc_unique ON public.post_bundle_associations USING btree (post_id, content_bundle_id);

-- Name: idx_post_class_unique; Type: INDEX

CREATE UNIQUE INDEX idx_post_class_unique ON public.post_classifications USING btree (post_id, channel_id);

-- Name: idx_post_classifications_channel_post; Type: INDEX

CREATE INDEX idx_post_classifications_channel_post ON public.post_classifications USING btree (channel_id, post_id);

-- Name: idx_posts_newsroom_status_display_date; Type: INDEX

CREATE INDEX idx_posts_newsroom_status_display_date ON public.posts USING btree (newsroom_id, status, display_date DESC);

-- Name: idx_posts_unique_bundle; Type: INDEX

CREATE UNIQUE INDEX idx_posts_unique_bundle ON public.posts USING btree (content_bundle_id) WHERE (content_bundle_id IS NOT NULL);

-- Name: idx_race_change_alerts_pending_dedup; Type: INDEX

CREATE UNIQUE INDEX idx_race_change_alerts_pending_dedup ON public.race_change_alerts USING btree (race_id, change_type, person_name) WHERE ((status)::text = 'pending'::text);

-- Name: idx_social_connections_active_provider_uid; Type: INDEX

CREATE UNIQUE INDEX idx_social_connections_active_provider_uid ON public.social_connections USING btree (provider, uid) WHERE (disconnected_at IS NULL);

-- Name: idx_social_connections_active_user_provider; Type: INDEX

CREATE UNIQUE INDEX idx_social_connections_active_user_provider ON public.social_connections USING btree (user_id, provider, COALESCE(organization_id, (0)::bigint)) WHERE (disconnected_at IS NULL);

-- Name: idx_social_connections_org_provider_active; Type: INDEX

CREATE UNIQUE INDEX idx_social_connections_org_provider_active ON public.social_connections USING btree (organization_id, provider) WHERE ((disconnected_at IS NULL) AND (organization_id IS NOT NULL));

-- Name: idx_stories_status_latest_post_at; Type: INDEX

CREATE INDEX idx_stories_status_latest_post_at ON public.stories USING btree (status, latest_post_at DESC);

-- Name: idx_story_channels_unique; Type: INDEX

CREATE UNIQUE INDEX idx_story_channels_unique ON public.story_channels USING btree (story_id, channel_id);

-- Name: idx_story_posts_unique; Type: INDEX

CREATE UNIQUE INDEX idx_story_posts_unique ON public.story_posts USING btree (story_id, post_id);

-- Name: idx_topic_votes_unique; Type: INDEX

CREATE UNIQUE INDEX idx_topic_votes_unique ON public.action_group_topic_votes USING btree (action_group_topic_id, user_id);

-- Name: idx_user_emails_on_event_email_run_and_status; Type: INDEX

CREATE INDEX idx_user_emails_on_event_email_run_and_status ON public.user_emails USING btree (event_email_run_id, status) WHERE (event_email_run_id IS NOT NULL);

-- Name: idx_user_emails_on_event_email_run_and_user; Type: INDEX

CREATE UNIQUE INDEX idx_user_emails_on_event_email_run_and_user ON public.user_emails USING btree (event_email_run_id, user_id) WHERE (event_email_run_id IS NOT NULL);

-- Name: idx_vgs_unique; Type: INDEX

CREATE UNIQUE INDEX idx_vgs_unique ON public.video_gen_sources USING btree (video_gen_id, content_media_id, role);

-- Name: idx_worthy_needs_bundle; Type: INDEX

CREATE INDEX idx_worthy_needs_bundle ON public.x_posts USING btree (garrylist_worthy, content_bundle_id) WHERE ((garrylist_worthy = true) AND (content_bundle_id IS NULL));

-- Name: index_actblue_webhook_events_on_event_id; Type: INDEX

CREATE INDEX index_actblue_webhook_events_on_event_id ON public.actblue_webhook_events USING btree (event_id);

-- Name: index_actblue_webhook_events_on_event_invitation_id; Type: INDEX

CREATE INDEX index_actblue_webhook_events_on_event_invitation_id ON public.actblue_webhook_events USING btree (event_invitation_id);

-- Name: index_actblue_webhook_events_on_match_status; Type: INDEX

CREATE INDEX index_actblue_webhook_events_on_match_status ON public.actblue_webhook_events USING btree (match_status);

-- Name: index_actblue_webhook_events_on_receipt_id; Type: INDEX

CREATE INDEX index_actblue_webhook_events_on_receipt_id ON public.actblue_webhook_events USING btree (receipt_id);

-- Name: index_actblue_webhook_events_on_received_at; Type: INDEX

CREATE INDEX index_actblue_webhook_events_on_received_at ON public.actblue_webhook_events USING btree (received_at);

-- Name: index_action_group_memberships_on_action_group_id; Type: INDEX

CREATE INDEX index_action_group_memberships_on_action_group_id ON public.action_group_memberships USING btree (action_group_id);

-- Name: index_action_group_memberships_on_action_group_id_and_user_id; Type: INDEX

CREATE UNIQUE INDEX index_action_group_memberships_on_action_group_id_and_user_id ON public.action_group_memberships USING btree (action_group_id, user_id);

-- Name: index_action_group_memberships_on_user_id; Type: INDEX

CREATE INDEX index_action_group_memberships_on_user_id ON public.action_group_memberships USING btree (user_id);

-- Name: index_action_group_suggestions_on_user_id; Type: INDEX

CREATE INDEX index_action_group_suggestions_on_user_id ON public.action_group_suggestions USING btree (user_id);

-- Name: index_action_group_topic_votes_on_action_group_topic_id; Type: INDEX

CREATE INDEX index_action_group_topic_votes_on_action_group_topic_id ON public.action_group_topic_votes USING btree (action_group_topic_id);

-- Name: index_action_group_topic_votes_on_user_id; Type: INDEX

CREATE INDEX index_action_group_topic_votes_on_user_id ON public.action_group_topic_votes USING btree (user_id);

-- Name: index_action_group_topics_on_action_group_id; Type: INDEX

CREATE INDEX index_action_group_topics_on_action_group_id ON public.action_group_topics USING btree (action_group_id);

-- Name: index_action_group_topics_on_user_id; Type: INDEX

CREATE INDEX index_action_group_topics_on_user_id ON public.action_group_topics USING btree (user_id);

-- Name: index_action_text_rich_texts_uniqueness; Type: INDEX

CREATE UNIQUE INDEX index_action_text_rich_texts_uniqueness ON public.action_text_rich_texts USING btree (record_type, record_id, name);

-- Name: index_active_storage_attachments_on_blob_id; Type: INDEX

CREATE INDEX index_active_storage_attachments_on_blob_id ON public.active_storage_attachments USING btree (blob_id);

-- Name: index_active_storage_attachments_uniqueness; Type: INDEX

CREATE UNIQUE INDEX index_active_storage_attachments_uniqueness ON public.active_storage_attachments USING btree (record_type, record_id, name, blob_id);

-- Name: index_active_storage_blobs_on_key; Type: INDEX

CREATE UNIQUE INDEX index_active_storage_blobs_on_key ON public.active_storage_blobs USING btree (key);

-- Name: index_active_storage_variant_records_uniqueness; Type: INDEX

CREATE UNIQUE INDEX index_active_storage_variant_records_uniqueness ON public.active_storage_variant_records USING btree (blob_id, variation_digest);

-- Name: index_admin_audit_events_on_action; Type: INDEX

CREATE INDEX index_admin_audit_events_on_action ON public.admin_audit_events USING btree (action);

-- Name: index_admin_audit_events_on_admin_user_id; Type: INDEX

CREATE INDEX index_admin_audit_events_on_admin_user_id ON public.admin_audit_events USING btree (admin_user_id);

-- Name: index_admin_audit_events_on_ip_address; Type: INDEX

CREATE INDEX index_admin_audit_events_on_ip_address ON public.admin_audit_events USING btree (ip_address);

-- Name: index_admin_audit_events_on_target_type_and_target_id; Type: INDEX

CREATE INDEX index_admin_audit_events_on_target_type_and_target_id ON public.admin_audit_events USING btree (target_type, target_id);

-- Name: index_admin_audit_events_on_target_user_id; Type: INDEX

CREATE INDEX index_admin_audit_events_on_target_user_id ON public.admin_audit_events USING btree (target_user_id);

-- Name: index_api_keys_on_token_digest; Type: INDEX

CREATE UNIQUE INDEX index_api_keys_on_token_digest ON public.api_keys USING btree (token_digest);

-- Name: index_api_keys_on_user_active; Type: INDEX

CREATE INDEX index_api_keys_on_user_active ON public.api_keys USING btree (user_id, revoked_at);

-- Name: index_api_keys_on_user_id; Type: INDEX

CREATE INDEX index_api_keys_on_user_id ON public.api_keys USING btree (user_id);

-- Name: index_api_usage_logs_on_correlation_id; Type: INDEX

CREATE INDEX index_api_usage_logs_on_correlation_id ON public.api_usage_logs USING btree (correlation_id) WHERE (correlation_id IS NOT NULL);

-- Name: index_api_usage_logs_on_created_at; Type: INDEX

CREATE INDEX index_api_usage_logs_on_created_at ON public.api_usage_logs USING btree (created_at);

-- Name: index_api_usage_logs_on_model_and_created_at; Type: INDEX

CREATE INDEX index_api_usage_logs_on_model_and_created_at ON public.api_usage_logs USING btree (model, created_at);

-- Name: index_api_usage_logs_on_recorded_at; Type: INDEX

CREATE INDEX index_api_usage_logs_on_recorded_at ON public.api_usage_logs USING btree (recorded_at);

-- Name: index_api_usage_logs_on_service_and_created_at; Type: INDEX

CREATE INDEX index_api_usage_logs_on_service_and_created_at ON public.api_usage_logs USING btree (service, created_at);

-- Name: index_api_usage_logs_on_user_id; Type: INDEX

CREATE INDEX index_api_usage_logs_on_user_id ON public.api_usage_logs USING btree (user_id);

-- Name: index_api_usage_logs_on_user_id_and_created_at; Type: INDEX

CREATE INDEX index_api_usage_logs_on_user_id_and_created_at ON public.api_usage_logs USING btree (user_id, created_at);

-- Name: index_applicant_screenings_on_screening_status; Type: INDEX

CREATE INDEX index_applicant_screenings_on_screening_status ON public.applicant_screenings USING btree (screening_status);

-- Name: index_applicant_screenings_on_user_id; Type: INDEX

CREATE UNIQUE INDEX index_applicant_screenings_on_user_id ON public.applicant_screenings USING btree (user_id);

-- Name: index_article_analyses_on_analysis_mode; Type: INDEX

CREATE INDEX index_article_analyses_on_analysis_mode ON public.article_analyses USING btree (analysis_mode);

-- Name: index_article_analyses_on_content_source_id; Type: INDEX

CREATE UNIQUE INDEX index_article_analyses_on_content_source_id ON public.article_analyses USING btree (content_source_id);

-- Name: index_article_analyses_on_publication_id; Type: INDEX

CREATE INDEX index_article_analyses_on_publication_id ON public.article_analyses USING btree (publication_id);

-- Name: index_article_analyses_on_publication_id_and_status; Type: INDEX

CREATE INDEX index_article_analyses_on_publication_id_and_status ON public.article_analyses USING btree (publication_id, status);

-- Name: index_article_analyses_on_status; Type: INDEX

CREATE INDEX index_article_analyses_on_status ON public.article_analyses USING btree (status);

-- Name: index_article_analyses_on_writer_id; Type: INDEX

CREATE INDEX index_article_analyses_on_writer_id ON public.article_analyses USING btree (writer_id);

-- Name: index_article_crawls_on_content_source_id; Type: INDEX

CREATE INDEX index_article_crawls_on_content_source_id ON public.article_crawls USING btree (content_source_id);

-- Name: index_article_crawls_on_crawl_run_id; Type: INDEX

CREATE INDEX index_article_crawls_on_crawl_run_id ON public.article_crawls USING btree (crawl_run_id);

-- Name: index_article_crawls_on_crawl_run_id_and_status; Type: INDEX

CREATE INDEX index_article_crawls_on_crawl_run_id_and_status ON public.article_crawls USING btree (crawl_run_id, status);

-- Name: index_article_crawls_on_url; Type: INDEX

CREATE INDEX index_article_crawls_on_url ON public.article_crawls USING btree (url);

-- Name: index_article_entity_mentions_on_article_analysis_id; Type: INDEX

CREATE INDEX index_article_entity_mentions_on_article_analysis_id ON public.article_entity_mentions USING btree (article_analysis_id);

-- Name: index_article_entity_mentions_on_entity_id; Type: INDEX

CREATE INDEX index_article_entity_mentions_on_entity_id ON public.article_entity_mentions USING btree (entity_id);

-- Name: index_article_figure_mentions_on_article_analysis_id; Type: INDEX

CREATE INDEX index_article_figure_mentions_on_article_analysis_id ON public.article_figure_mentions USING btree (article_analysis_id);

-- Name: index_article_figure_mentions_on_figure_id; Type: INDEX

CREATE INDEX index_article_figure_mentions_on_figure_id ON public.article_figure_mentions USING btree (figure_id);

-- Name: index_article_ideas_on_post_id; Type: INDEX

CREATE INDEX index_article_ideas_on_post_id ON public.article_ideas USING btree (post_id);

-- Name: index_article_ideas_on_status; Type: INDEX

CREATE INDEX index_article_ideas_on_status ON public.article_ideas USING btree (status);

-- Name: index_article_ideas_on_user_id; Type: INDEX

CREATE INDEX index_article_ideas_on_user_id ON public.article_ideas USING btree (user_id);

-- Name: index_article_views_on_post_id; Type: INDEX

CREATE INDEX index_article_views_on_post_id ON public.article_views USING btree (post_id);

-- Name: index_article_views_on_post_id_and_visited_at; Type: INDEX

CREATE INDEX index_article_views_on_post_id_and_visited_at ON public.article_views USING btree (post_id, visited_at);

-- Name: index_article_views_on_user_id; Type: INDEX

CREATE INDEX index_article_views_on_user_id ON public.article_views USING btree (user_id);

-- Name: index_article_views_on_user_id_and_post_id_and_visited_at; Type: INDEX

CREATE INDEX index_article_views_on_user_id_and_post_id_and_visited_at ON public.article_views USING btree (user_id, post_id, visited_at);

-- Name: index_article_views_on_user_id_and_visited_at; Type: INDEX

CREATE INDEX index_article_views_on_user_id_and_visited_at ON public.article_views USING btree (user_id, visited_at);

-- Name: index_award_categories_on_award_id; Type: INDEX

CREATE INDEX index_award_categories_on_award_id ON public.award_categories USING btree (award_id);

-- Name: index_award_categories_on_award_id_and_position; Type: INDEX

CREATE INDEX index_award_categories_on_award_id_and_position ON public.award_categories USING btree (award_id, "position");

-- Name: index_award_categories_on_award_id_and_slug; Type: INDEX

CREATE UNIQUE INDEX index_award_categories_on_award_id_and_slug ON public.award_categories USING btree (award_id, slug);

-- Name: index_award_nominees_on_award_category_id; Type: INDEX

CREATE INDEX index_award_nominees_on_award_category_id ON public.award_nominees USING btree (award_category_id);

-- Name: index_award_nominees_on_award_category_id_and_position; Type: INDEX

CREATE INDEX index_award_nominees_on_award_category_id_and_position ON public.award_nominees USING btree (award_category_id, "position");

-- Name: index_award_nominees_on_award_category_id_and_slug; Type: INDEX

CREATE UNIQUE INDEX index_award_nominees_on_award_category_id_and_slug ON public.award_nominees USING btree (award_category_id, slug);

-- Name: index_award_votes_on_award_category_id; Type: INDEX

CREATE INDEX index_award_votes_on_award_category_id ON public.award_votes USING btree (award_category_id);

-- Name: index_award_votes_on_award_nominee_id; Type: INDEX

CREATE INDEX index_award_votes_on_award_nominee_id ON public.award_votes USING btree (award_nominee_id);

-- Name: index_award_votes_on_nominee; Type: INDEX

CREATE INDEX index_award_votes_on_nominee ON public.award_votes USING btree (award_nominee_id);

-- Name: index_award_votes_on_user_id; Type: INDEX

CREATE INDEX index_award_votes_on_user_id ON public.award_votes USING btree (user_id);

-- Name: index_award_votes_on_user_id_and_award_category_id; Type: INDEX

CREATE UNIQUE INDEX index_award_votes_on_user_id_and_award_category_id ON public.award_votes USING btree (user_id, award_category_id);

-- Name: index_ballot_measures_on_election_id; Type: INDEX

CREATE INDEX index_ballot_measures_on_election_id ON public.ballot_measures USING btree (election_id);

-- Name: index_ballot_measures_on_election_id_and_slug; Type: INDEX

CREATE UNIQUE INDEX index_ballot_measures_on_election_id_and_slug ON public.ballot_measures USING btree (election_id, slug);

-- Name: index_ballot_measures_on_jurisdiction_id; Type: INDEX

CREATE INDEX index_ballot_measures_on_jurisdiction_id ON public.ballot_measures USING btree (jurisdiction_id);

-- Name: index_ballot_measures_on_ocd_id; Type: INDEX

CREATE INDEX index_ballot_measures_on_ocd_id ON public.ballot_measures USING btree (ocd_id);

-- Name: index_ballot_measures_pending_review; Type: INDEX

CREATE INDEX index_ballot_measures_pending_review ON public.ballot_measures USING btree (verified) WHERE (verified = false);

-- Name: index_ballotpedia_imports_on_status; Type: INDEX

CREATE INDEX index_ballotpedia_imports_on_status ON public.ballotpedia_imports USING btree (status);

-- Name: index_ballotpedia_imports_on_user_id; Type: INDEX

CREATE INDEX index_ballotpedia_imports_on_user_id ON public.ballotpedia_imports USING btree (user_id);

-- Name: index_block_list_matches_on_blocked_account_id; Type: INDEX

CREATE INDEX index_block_list_matches_on_blocked_account_id ON public.block_list_matches USING btree (blocked_account_id);

-- Name: index_block_list_matches_on_scanned_at; Type: INDEX

CREATE INDEX index_block_list_matches_on_scanned_at ON public.block_list_matches USING btree (scanned_at);

-- Name: index_block_list_matches_on_user_id; Type: INDEX

CREATE INDEX index_block_list_matches_on_user_id ON public.block_list_matches USING btree (user_id);

-- Name: index_block_list_matches_on_user_id_and_blocked_account_id; Type: INDEX

CREATE UNIQUE INDEX index_block_list_matches_on_user_id_and_blocked_account_id ON public.block_list_matches USING btree (user_id, blocked_account_id);

-- Name: index_blocked_accounts_on_classified_at; Type: INDEX

CREATE INDEX index_blocked_accounts_on_classified_at ON public.blocked_accounts USING btree (classified_at);

-- Name: index_blocked_accounts_on_display_name; Type: INDEX

CREATE INDEX index_blocked_accounts_on_display_name ON public.blocked_accounts USING btree (display_name);

-- Name: index_blocked_accounts_on_enriched_at; Type: INDEX

CREATE INDEX index_blocked_accounts_on_enriched_at ON public.blocked_accounts USING btree (enriched_at);

-- Name: index_blocked_accounts_on_hydration_status; Type: INDEX

CREATE INDEX index_blocked_accounts_on_hydration_status ON public.blocked_accounts USING btree (hydration_status);

-- Name: index_blocked_accounts_on_lower_display_name; Type: INDEX

CREATE INDEX index_blocked_accounts_on_lower_display_name ON public.blocked_accounts USING btree (lower(TRIM(BOTH FROM display_name)));

-- Name: index_blocked_accounts_on_lower_username; Type: INDEX

CREATE INDEX index_blocked_accounts_on_lower_username ON public.blocked_accounts USING btree (lower((username)::text));

-- Name: index_blocked_accounts_on_tags; Type: INDEX

CREATE INDEX index_blocked_accounts_on_tags ON public.blocked_accounts USING gin (tags);

-- Name: index_blocked_accounts_on_username; Type: INDEX

CREATE INDEX index_blocked_accounts_on_username ON public.blocked_accounts USING btree (username);

-- Name: index_blocked_accounts_on_x_user_id; Type: INDEX

CREATE UNIQUE INDEX index_blocked_accounts_on_x_user_id ON public.blocked_accounts USING btree (x_user_id);

-- Name: index_bookmark_folder_notifiers_on_bookmark_folder_id; Type: INDEX

CREATE INDEX index_bookmark_folder_notifiers_on_bookmark_folder_id ON public.bookmark_folder_notifiers USING btree (bookmark_folder_id);

-- Name: index_bookmark_folder_notifiers_on_user_id; Type: INDEX

CREATE INDEX index_bookmark_folder_notifiers_on_user_id ON public.bookmark_folder_notifiers USING btree (user_id);

-- Name: index_bookmark_folders_on_created_by_id; Type: INDEX

CREATE INDEX index_bookmark_folders_on_created_by_id ON public.bookmark_folders USING btree (created_by_id);

-- Name: index_bookmark_folders_on_name; Type: INDEX

CREATE UNIQUE INDEX index_bookmark_folders_on_name ON public.bookmark_folders USING btree (name);

-- Name: index_bundle_merge_candidates_on_bundle_merge_group_id; Type: INDEX

CREATE INDEX index_bundle_merge_candidates_on_bundle_merge_group_id ON public.bundle_merge_candidates USING btree (bundle_merge_group_id);

-- Name: index_bundle_merge_candidates_on_content_bundle_id; Type: INDEX

CREATE INDEX index_bundle_merge_candidates_on_content_bundle_id ON public.bundle_merge_candidates USING btree (content_bundle_id);

-- Name: index_bundle_merge_groups_on_anchor_post_id; Type: INDEX

CREATE INDEX index_bundle_merge_groups_on_anchor_post_id ON public.bundle_merge_groups USING btree (anchor_post_id);

-- Name: index_bundle_merge_groups_on_dismissed_by_id; Type: INDEX

CREATE INDEX index_bundle_merge_groups_on_dismissed_by_id ON public.bundle_merge_groups USING btree (dismissed_by_id);

-- Name: index_bundle_merge_groups_on_merged_by_id; Type: INDEX

CREATE INDEX index_bundle_merge_groups_on_merged_by_id ON public.bundle_merge_groups USING btree (merged_by_id);

-- Name: index_bundle_merge_groups_on_status; Type: INDEX

CREATE INDEX index_bundle_merge_groups_on_status ON public.bundle_merge_groups USING btree (status);

-- Name: index_candidacies_on_bio_status; Type: INDEX

CREATE INDEX index_candidacies_on_bio_status ON public.candidacies USING btree (bio_status);

-- Name: index_candidacies_on_enrichment_run_id; Type: INDEX

CREATE INDEX index_candidacies_on_enrichment_run_id ON public.candidacies USING btree (enrichment_run_id);

-- Name: index_candidacies_on_person_id; Type: INDEX

CREATE INDEX index_candidacies_on_person_id ON public.candidacies USING btree (person_id);

-- Name: index_candidacies_on_race_id; Type: INDEX

CREATE INDEX index_candidacies_on_race_id ON public.candidacies USING btree (race_id);

-- Name: index_candidacies_on_race_id_and_person_id; Type: INDEX

CREATE UNIQUE INDEX index_candidacies_on_race_id_and_person_id ON public.candidacies USING btree (race_id, person_id);

-- Name: index_candidates_on_race_id; Type: INDEX

CREATE INDEX index_candidates_on_race_id ON public.candidates USING btree (race_id);

-- Name: index_captain_api_logs_on_caller_name; Type: INDEX

CREATE INDEX index_captain_api_logs_on_caller_name ON public.captain_api_logs USING btree (caller_name);

-- Name: index_captain_api_logs_on_created_at; Type: INDEX

CREATE INDEX index_captain_api_logs_on_created_at ON public.captain_api_logs USING btree (created_at);

-- Name: index_captain_api_logs_on_created_at_and_caller_name; Type: INDEX

CREATE INDEX index_captain_api_logs_on_created_at_and_caller_name ON public.captain_api_logs USING btree (created_at, caller_name);

-- Name: index_captain_api_logs_on_dataset_and_created_at; Type: INDEX

CREATE INDEX index_captain_api_logs_on_dataset_and_created_at ON public.captain_api_logs USING btree (dataset, created_at);

-- Name: index_channels_on_channel_type; Type: INDEX

CREATE INDEX index_channels_on_channel_type ON public.channels USING btree (channel_type);

-- Name: index_channels_on_embedding; Type: INDEX

CREATE INDEX index_channels_on_embedding ON public.channels USING hnsw (embedding public.vector_cosine_ops);

-- Name: index_channels_on_is_active; Type: INDEX

CREATE INDEX index_channels_on_is_active ON public.channels USING btree (is_active);

-- Name: index_channels_on_name; Type: INDEX

CREATE UNIQUE INDEX index_channels_on_name ON public.channels USING btree (name);

-- Name: index_channels_on_newsroom_id; Type: INDEX

CREATE INDEX index_channels_on_newsroom_id ON public.channels USING btree (newsroom_id);

-- Name: index_channels_on_summary_generation_status; Type: INDEX

CREATE INDEX index_channels_on_summary_generation_status ON public.channels USING btree (summary_generation_status);

-- Name: index_chat_conversations_on_context_type_and_context_id; Type: INDEX

CREATE INDEX index_chat_conversations_on_context_type_and_context_id ON public.chat_conversations USING btree (context_type, context_id);

-- Name: index_chat_conversations_on_updated_at; Type: INDEX

CREATE INDEX index_chat_conversations_on_updated_at ON public.chat_conversations USING btree (updated_at);

-- Name: index_chat_conversations_on_user_id; Type: INDEX

CREATE INDEX index_chat_conversations_on_user_id ON public.chat_conversations USING btree (user_id);

-- Name: index_chat_messages_on_channel_id; Type: INDEX

CREATE INDEX index_chat_messages_on_channel_id ON public.chat_messages USING btree (channel_id);

-- Name: index_chat_messages_on_chat_conversation_id; Type: INDEX

CREATE INDEX index_chat_messages_on_chat_conversation_id ON public.chat_messages USING btree (chat_conversation_id);

-- Name: index_chat_messages_on_role_and_channel; Type: INDEX

CREATE INDEX index_chat_messages_on_role_and_channel ON public.chat_messages USING btree (role, channel_id) WHERE (((role)::text = 'user'::text) AND (channel_id IS NOT NULL));

-- Name: index_civic_alerts_on_action_deadline; Type: INDEX

CREATE INDEX index_civic_alerts_on_action_deadline ON public.civic_alerts USING btree (action_deadline);

-- Name: index_civic_alerts_on_channel_id; Type: INDEX

CREATE INDEX index_civic_alerts_on_channel_id ON public.civic_alerts USING btree (channel_id);

-- Name: index_civic_alerts_on_meeting_agenda_item_id; Type: INDEX

CREATE INDEX index_civic_alerts_on_meeting_agenda_item_id ON public.civic_alerts USING btree (meeting_agenda_item_id);

-- Name: index_civic_alerts_on_meeting_id; Type: INDEX

CREATE INDEX index_civic_alerts_on_meeting_id ON public.civic_alerts USING btree (meeting_id);

-- Name: index_comment_subscriptions_on_post_id; Type: INDEX

CREATE INDEX index_comment_subscriptions_on_post_id ON public.comment_subscriptions USING btree (post_id);

-- Name: index_comment_subscriptions_on_user_id; Type: INDEX

CREATE INDEX index_comment_subscriptions_on_user_id ON public.comment_subscriptions USING btree (user_id);

-- Name: index_comment_subscriptions_on_user_id_and_post_id; Type: INDEX

CREATE UNIQUE INDEX index_comment_subscriptions_on_user_id_and_post_id ON public.comment_subscriptions USING btree (user_id, post_id);

-- Name: index_comments_on_moderation_status; Type: INDEX

CREATE INDEX index_comments_on_moderation_status ON public.comments USING btree (moderation_status);

-- Name: index_comments_on_parent_id; Type: INDEX

CREATE INDEX index_comments_on_parent_id ON public.comments USING btree (parent_id);

-- Name: index_comments_on_post_id; Type: INDEX

CREATE INDEX index_comments_on_post_id ON public.comments USING btree (post_id);

-- Name: index_comments_on_user_id; Type: INDEX

CREATE INDEX index_comments_on_user_id ON public.comments USING btree (user_id);

-- Name: index_content_bundle_items_on_content_bundle_id; Type: INDEX

CREATE INDEX index_content_bundle_items_on_content_bundle_id ON public.content_bundle_items USING btree (content_bundle_id);

-- Name: index_content_bundle_items_on_content_bundle_id_and_position; Type: INDEX

CREATE INDEX index_content_bundle_items_on_content_bundle_id_and_position ON public.content_bundle_items USING btree (content_bundle_id, "position");

-- Name: index_content_bundle_items_on_content_source_id; Type: INDEX

CREATE INDEX index_content_bundle_items_on_content_source_id ON public.content_bundle_items USING btree (content_source_id);

-- Name: index_content_bundles_on_completeness_status; Type: INDEX

CREATE INDEX index_content_bundles_on_completeness_status ON public.content_bundles USING btree (completeness_status);

-- Name: index_content_bundles_on_feed_eligible_and_published_at; Type: INDEX

CREATE INDEX index_content_bundles_on_feed_eligible_and_published_at ON public.content_bundles USING btree (feed_eligible, published_at);

-- Name: index_content_bundles_on_ingesting_x_account_id; Type: INDEX

CREATE INDEX index_content_bundles_on_ingesting_x_account_id ON public.content_bundles USING btree (ingesting_x_account_id);

-- Name: index_content_bundles_on_merged_into_id; Type: INDEX

CREATE INDEX index_content_bundles_on_merged_into_id ON public.content_bundles USING btree (merged_into_id);

-- Name: index_content_bundles_on_newsroom_id; Type: INDEX

CREATE INDEX index_content_bundles_on_newsroom_id ON public.content_bundles USING btree (newsroom_id);

-- Name: index_content_bundles_on_post_worthy; Type: INDEX

CREATE INDEX index_content_bundles_on_post_worthy ON public.content_bundles USING btree (post_worthy);

-- Name: index_content_bundles_on_promoted_by_id; Type: INDEX

CREATE INDEX index_content_bundles_on_promoted_by_id ON public.content_bundles USING btree (promoted_by_id);

-- Name: index_content_bundles_on_root_content_source_id; Type: INDEX

CREATE INDEX index_content_bundles_on_root_content_source_id ON public.content_bundles USING btree (root_content_source_id);

-- Name: index_content_chunks_on_content_media_id; Type: INDEX

CREATE INDEX index_content_chunks_on_content_media_id ON public.content_chunks USING btree (content_media_id);

-- Name: index_content_chunks_on_content_source_id; Type: INDEX

CREATE INDEX index_content_chunks_on_content_source_id ON public.content_chunks USING btree (content_source_id);

-- Name: index_content_chunks_on_embedding; Type: INDEX

CREATE INDEX index_content_chunks_on_embedding ON public.content_chunks USING hnsw (embedding public.vector_cosine_ops);

-- Name: index_content_media_on_analysis_status; Type: INDEX

CREATE INDEX index_content_media_on_analysis_status ON public.content_media USING btree (analysis_status);

-- Name: index_content_media_on_content_hash; Type: INDEX

CREATE INDEX index_content_media_on_content_hash ON public.content_media USING btree (content_hash);

-- Name: index_content_media_on_content_source_id; Type: INDEX

CREATE INDEX index_content_media_on_content_source_id ON public.content_media USING btree (content_source_id);

-- Name: index_content_media_on_content_source_id_and_position; Type: INDEX

CREATE INDEX index_content_media_on_content_source_id_and_position ON public.content_media USING btree (content_source_id, "position");

-- Name: index_content_media_on_media_type; Type: INDEX

CREATE INDEX index_content_media_on_media_type ON public.content_media USING btree (media_type);

-- Name: index_content_media_on_processing_status; Type: INDEX

CREATE INDEX index_content_media_on_processing_status ON public.content_media USING btree (processing_status);

-- Name: index_content_media_on_processing_status_and_error_count; Type: INDEX

CREATE INDEX index_content_media_on_processing_status_and_error_count ON public.content_media USING btree (processing_status, error_count);

-- Name: index_content_media_on_source_id; Type: INDEX

CREATE INDEX index_content_media_on_source_id ON public.content_media USING btree (source_id);

-- Name: index_content_media_on_taken_down; Type: INDEX

CREATE INDEX index_content_media_on_taken_down ON public.content_media USING btree (taken_down_at) WHERE (taken_down_at IS NOT NULL);

-- Name: index_content_media_on_thumbnail_id; Type: INDEX

CREATE INDEX index_content_media_on_thumbnail_id ON public.content_media USING btree (thumbnail_id);

-- Name: index_content_sources_on_affinity_score; Type: INDEX

CREATE INDEX index_content_sources_on_affinity_score ON public.content_sources USING btree (affinity_score);

-- Name: index_content_sources_on_classified_at; Type: INDEX

CREATE INDEX index_content_sources_on_classified_at ON public.content_sources USING btree (classified_at);

-- Name: index_content_sources_on_conversation_id; Type: INDEX

CREATE INDEX index_content_sources_on_conversation_id ON public.content_sources USING btree (conversation_id);

-- Name: index_content_sources_on_crawl_status; Type: INDEX

CREATE INDEX index_content_sources_on_crawl_status ON public.content_sources USING btree (crawl_status);

-- Name: index_content_sources_on_crawl_status_and_error_count; Type: INDEX

CREATE INDEX index_content_sources_on_crawl_status_and_error_count ON public.content_sources USING btree (crawl_status, error_count);

-- Name: index_content_sources_on_garrylist_worthy; Type: INDEX

CREATE INDEX index_content_sources_on_garrylist_worthy ON public.content_sources USING btree (garrylist_worthy) WHERE (garrylist_worthy = true);

-- Name: index_content_sources_on_newsroom_id; Type: INDEX

CREATE INDEX index_content_sources_on_newsroom_id ON public.content_sources USING btree (newsroom_id);

-- Name: index_content_sources_on_organization_id; Type: INDEX

CREATE INDEX index_content_sources_on_organization_id ON public.content_sources USING btree (organization_id);

-- Name: index_content_sources_on_parent_content_source_id; Type: INDEX

CREATE INDEX index_content_sources_on_parent_content_source_id ON public.content_sources USING btree (parent_content_source_id);

-- Name: index_content_sources_on_pdf_hosted_file_id; Type: INDEX

CREATE INDEX index_content_sources_on_pdf_hosted_file_id ON public.content_sources USING btree (pdf_hosted_file_id);

-- Name: index_content_sources_on_publication_id; Type: INDEX

CREATE INDEX index_content_sources_on_publication_id ON public.content_sources USING btree (publication_id);

-- Name: index_content_sources_on_publication_id_and_created_at; Type: INDEX

CREATE INDEX index_content_sources_on_publication_id_and_created_at ON public.content_sources USING btree (publication_id, created_at);

-- Name: index_content_sources_on_search_vector; Type: INDEX

CREATE INDEX index_content_sources_on_search_vector ON public.content_sources USING gin (search_vector);

-- Name: index_content_sources_on_source_type; Type: INDEX

CREATE INDEX index_content_sources_on_source_type ON public.content_sources USING btree (source_type);

-- Name: index_content_sources_on_writer_id; Type: INDEX

CREATE INDEX index_content_sources_on_writer_id ON public.content_sources USING btree (writer_id);

-- Name: index_crawl_runs_on_created_at; Type: INDEX

CREATE INDEX index_crawl_runs_on_created_at ON public.crawl_runs USING btree (created_at);

-- Name: index_crawl_runs_on_publication_id; Type: INDEX

CREATE INDEX index_crawl_runs_on_publication_id ON public.crawl_runs USING btree (publication_id);

-- Name: index_crawl_runs_on_publication_id_and_status; Type: INDEX

CREATE INDEX index_crawl_runs_on_publication_id_and_status ON public.crawl_runs USING btree (publication_id, status);

-- Name: index_cron_logs_on_task_key; Type: INDEX

CREATE INDEX index_cron_logs_on_task_key ON public.cron_logs USING btree (task_key);

-- Name: index_cron_logs_on_task_key_and_started_at; Type: INDEX

CREATE INDEX index_cron_logs_on_task_key_and_started_at ON public.cron_logs USING btree (task_key, started_at);

-- Name: index_dedup_merge_logs_on_created_at; Type: INDEX

CREATE INDEX index_dedup_merge_logs_on_created_at ON public.dedup_merge_logs USING btree (created_at);

-- Name: index_dedup_merge_logs_on_source_bundle_id; Type: INDEX

CREATE INDEX index_dedup_merge_logs_on_source_bundle_id ON public.dedup_merge_logs USING btree (source_bundle_id);

-- Name: index_dedup_merge_logs_on_target_bundle_id; Type: INDEX

CREATE INDEX index_dedup_merge_logs_on_target_bundle_id ON public.dedup_merge_logs USING btree (target_bundle_id);

-- Name: index_device_blocks_on_blocked_user_id; Type: INDEX

CREATE INDEX index_device_blocks_on_blocked_user_id ON public.device_blocks USING btree (blocked_user_id);

-- Name: index_device_blocks_on_device_id_and_block_type; Type: INDEX

CREATE UNIQUE INDEX index_device_blocks_on_device_id_and_block_type ON public.device_blocks USING btree (device_id, block_type);

-- Name: index_device_fingerprints_on_device_id; Type: INDEX

CREATE UNIQUE INDEX index_device_fingerprints_on_device_id ON public.device_fingerprints USING btree (device_id);

-- Name: index_device_fingerprints_on_fingerprint_hash; Type: INDEX

CREATE INDEX index_device_fingerprints_on_fingerprint_hash ON public.device_fingerprints USING btree (fingerprint_hash);

-- Name: index_device_sightings_on_device_fingerprint_id; Type: INDEX

CREATE INDEX index_device_sightings_on_device_fingerprint_id ON public.device_sightings USING btree (device_fingerprint_id);

-- Name: index_device_sightings_on_device_fingerprint_id_and_user_id; Type: INDEX

CREATE UNIQUE INDEX index_device_sightings_on_device_fingerprint_id_and_user_id ON public.device_sightings USING btree (device_fingerprint_id, user_id);

-- Name: index_device_sightings_on_user_id; Type: INDEX

CREATE INDEX index_device_sightings_on_user_id ON public.device_sightings USING btree (user_id);

-- Name: index_digest_runs_on_writing_voice_id; Type: INDEX

CREATE INDEX index_digest_runs_on_writing_voice_id ON public.digest_runs USING btree (writing_voice_id);

-- Name: index_discovery_sources_on_source_type_and_last_checked_at; Type: INDEX

CREATE INDEX index_discovery_sources_on_source_type_and_last_checked_at ON public.discovery_sources USING btree (source_type, last_checked_at);

-- Name: index_discovery_sources_on_url; Type: INDEX

CREATE UNIQUE INDEX index_discovery_sources_on_url ON public.discovery_sources USING btree (url);

-- Name: index_districts_on_boundary; Type: INDEX

CREATE INDEX index_districts_on_boundary ON public.districts USING gist (boundary);

-- Name: index_districts_on_jurisdiction_id; Type: INDEX

CREATE INDEX index_districts_on_jurisdiction_id ON public.districts USING btree (jurisdiction_id);

-- Name: index_districts_on_jurisdiction_id_and_district_type_and_code; Type: INDEX

CREATE UNIQUE INDEX index_districts_on_jurisdiction_id_and_district_type_and_code ON public.districts USING btree (jurisdiction_id, district_type, code);

-- Name: index_districts_on_ocd_id; Type: INDEX

CREATE INDEX index_districts_on_ocd_id ON public.districts USING btree (ocd_id);

-- Name: index_districts_on_ocd_id_and_district_type_and_code; Type: INDEX

CREATE UNIQUE INDEX index_districts_on_ocd_id_and_district_type_and_code ON public.districts USING btree (ocd_id, district_type, code) WHERE (ocd_id IS NOT NULL);

-- Name: index_draft_comments_on_post_id; Type: INDEX

CREATE INDEX index_draft_comments_on_post_id ON public.draft_comments USING btree (post_id);

-- Name: index_draft_comments_on_post_id_and_created_at; Type: INDEX

CREATE INDEX index_draft_comments_on_post_id_and_created_at ON public.draft_comments USING btree (post_id, created_at);

-- Name: index_draft_comments_on_user_id; Type: INDEX

CREATE INDEX index_draft_comments_on_user_id ON public.draft_comments USING btree (user_id);

-- Name: index_elections_on_date; Type: INDEX

CREATE UNIQUE INDEX index_elections_on_date ON public.elections USING btree (date);

-- Name: index_elections_on_slug; Type: INDEX

CREATE UNIQUE INDEX index_elections_on_slug ON public.elections USING btree (slug);

-- Name: index_elections_on_enrichment_status; Type: INDEX

CREATE INDEX index_elections_on_enrichment_status ON public.elections USING btree (enrichment_status);

-- Name: index_email_attachments_on_processing_status; Type: INDEX

CREATE INDEX index_email_attachments_on_processing_status ON public.email_attachments USING btree (processing_status);

-- Name: index_email_attachments_on_resend_attachment_id; Type: INDEX

CREATE UNIQUE INDEX index_email_attachments_on_resend_attachment_id ON public.email_attachments USING btree (resend_attachment_id);

-- Name: index_email_attachments_on_user_reply_id; Type: INDEX

CREATE INDEX index_email_attachments_on_user_reply_id ON public.email_attachments USING btree (user_reply_id);

-- Name: index_email_events_on_email_address; Type: INDEX

CREATE INDEX index_email_events_on_email_address ON public.email_events USING btree (email_address);

-- Name: index_email_events_on_email_address_and_event_type; Type: INDEX

CREATE INDEX index_email_events_on_email_address_and_event_type ON public.email_events USING btree (email_address, event_type);

-- Name: index_email_events_on_resend_email_id; Type: INDEX

CREATE INDEX index_email_events_on_resend_email_id ON public.email_events USING btree (resend_email_id);

-- Name: index_email_events_on_resend_email_id_and_event_type; Type: INDEX

CREATE INDEX index_email_events_on_resend_email_id_and_event_type ON public.email_events USING btree (resend_email_id, event_type);

-- Name: index_email_events_on_user_id; Type: INDEX

CREATE INDEX index_email_events_on_user_id ON public.email_events USING btree (user_id);

-- Name: index_enrichment_runs_on_election_id; Type: INDEX

CREATE INDEX index_enrichment_runs_on_election_id ON public.enrichment_runs USING btree (election_id);

-- Name: index_entities_on_canonical_name; Type: INDEX

CREATE UNIQUE INDEX index_entities_on_canonical_name ON public.entities USING btree (canonical_name);

-- Name: index_entities_on_organization_id; Type: INDEX

CREATE INDEX index_entities_on_organization_id ON public.entities USING btree (organization_id);

-- Name: index_entities_on_slug; Type: INDEX

CREATE UNIQUE INDEX index_entities_on_slug ON public.entities USING btree (slug);

-- Name: index_event_email_runs_on_event_id; Type: INDEX

CREATE INDEX index_event_email_runs_on_event_id ON public.event_email_runs USING btree (event_id);

-- Name: index_event_invitations_on_actblue_receipt_id; Type: INDEX

CREATE UNIQUE INDEX index_event_invitations_on_actblue_receipt_id ON public.event_invitations USING btree (actblue_receipt_id) WHERE (actblue_receipt_id IS NOT NULL);

-- Name: index_event_invitations_on_event_id; Type: INDEX

CREATE INDEX index_event_invitations_on_event_id ON public.event_invitations USING btree (event_id);

-- Name: index_event_invitations_on_event_id_and_status; Type: INDEX

CREATE INDEX index_event_invitations_on_event_id_and_status ON public.event_invitations USING btree (event_id, status);

-- Name: index_event_invitations_on_event_id_and_user_id; Type: INDEX

CREATE UNIQUE INDEX index_event_invitations_on_event_id_and_user_id ON public.event_invitations USING btree (event_id, user_id);

-- Name: index_event_invitations_on_needs_review_partial; Type: INDEX

CREATE INDEX index_event_invitations_on_needs_review_partial ON public.event_invitations USING btree (needs_review) WHERE (needs_review = true);

-- Name: index_event_invitations_on_user_id; Type: INDEX

CREATE INDEX index_event_invitations_on_user_id ON public.event_invitations USING btree (user_id);

-- Name: index_event_meeting_emails_on_event_id; Type: INDEX

CREATE INDEX index_event_meeting_emails_on_event_id ON public.event_meeting_emails USING btree (event_id);

-- Name: index_event_meeting_emails_on_event_meeting_group_id; Type: INDEX

CREATE INDEX index_event_meeting_emails_on_event_meeting_group_id ON public.event_meeting_emails USING btree (event_meeting_group_id);

-- Name: index_event_meeting_emails_on_user_id; Type: INDEX

CREATE INDEX index_event_meeting_emails_on_user_id ON public.event_meeting_emails USING btree (user_id);

-- Name: index_event_meeting_groups_on_event_id; Type: INDEX

CREATE INDEX index_event_meeting_groups_on_event_id ON public.event_meeting_groups USING btree (event_id);

-- Name: index_event_waitlist_entries_on_event_id; Type: INDEX

CREATE INDEX index_event_waitlist_entries_on_event_id ON public.event_waitlist_entries USING btree (event_id);

-- Name: index_event_waitlist_entries_on_event_id_and_user_id; Type: INDEX

CREATE UNIQUE INDEX index_event_waitlist_entries_on_event_id_and_user_id ON public.event_waitlist_entries USING btree (event_id, user_id);

-- Name: index_event_waitlist_entries_on_user_id; Type: INDEX

CREATE INDEX index_event_waitlist_entries_on_user_id ON public.event_waitlist_entries USING btree (user_id);

-- Name: index_events_on_actblue_form_slug; Type: INDEX

CREATE UNIQUE INDEX index_events_on_actblue_form_slug ON public.events USING btree (actblue_form_slug) WHERE (actblue_form_slug IS NOT NULL);

-- Name: index_events_on_actblue_form_url; Type: INDEX

CREATE UNIQUE INDEX index_events_on_actblue_form_url ON public.events USING btree (actblue_form_url) WHERE (actblue_form_url IS NOT NULL);

-- Name: index_events_on_name; Type: INDEX

CREATE UNIQUE INDEX index_events_on_name ON public.events USING btree (name);

-- Name: index_feature_flags_on_key; Type: INDEX

CREATE UNIQUE INDEX index_feature_flags_on_key ON public.feature_flags USING btree (key);

-- Name: index_figures_on_canonical_name; Type: INDEX

CREATE UNIQUE INDEX index_figures_on_canonical_name ON public.figures USING btree (canonical_name);

-- Name: index_figures_on_person_id; Type: INDEX

CREATE INDEX index_figures_on_person_id ON public.figures USING btree (person_id);

-- Name: index_figures_on_slug; Type: INDEX

CREATE UNIQUE INDEX index_figures_on_slug ON public.figures USING btree (slug);

-- Name: index_follow_ups_on_chat_conversation_id; Type: INDEX

CREATE INDEX index_follow_ups_on_chat_conversation_id ON public.follow_ups USING btree (chat_conversation_id);

-- Name: index_follow_ups_on_resolved_by_memory_id; Type: INDEX

CREATE INDEX index_follow_ups_on_resolved_by_memory_id ON public.follow_ups USING btree (resolved_by_memory_id);

-- Name: index_follow_ups_on_status; Type: INDEX

CREATE INDEX index_follow_ups_on_status ON public.follow_ups USING btree (status);

-- Name: index_follow_ups_on_user_id; Type: INDEX

CREATE INDEX index_follow_ups_on_user_id ON public.follow_ups USING btree (user_id);

-- Name: index_follow_ups_on_user_id_and_expires_at; Type: INDEX

CREATE INDEX index_follow_ups_on_user_id_and_expires_at ON public.follow_ups USING btree (user_id, expires_at);

-- Name: index_follow_ups_on_user_id_and_status; Type: INDEX

CREATE INDEX index_follow_ups_on_user_id_and_status ON public.follow_ups USING btree (user_id, status);

-- Name: index_follow_ups_on_user_reply_id; Type: INDEX

CREATE INDEX index_follow_ups_on_user_reply_id ON public.follow_ups USING btree (user_reply_id);

-- Name: index_funnel_snapshots_on_date_and_newsroom_id; Type: INDEX

CREATE UNIQUE INDEX index_funnel_snapshots_on_date_and_newsroom_id ON public.funnel_snapshots USING btree (date, newsroom_id);

-- Name: index_funnel_snapshots_on_newsroom_id; Type: INDEX

CREATE INDEX index_funnel_snapshots_on_newsroom_id ON public.funnel_snapshots USING btree (newsroom_id);

-- Name: index_generic_email_runs_on_deleted_at; Type: INDEX

CREATE INDEX index_generic_email_runs_on_deleted_at ON public.generic_email_runs USING btree (deleted_at);

-- Name: index_generic_email_runs_on_event_id; Type: INDEX

CREATE INDEX index_generic_email_runs_on_event_id ON public.generic_email_runs USING btree (event_id);

-- Name: index_generic_email_runs_on_status; Type: INDEX

CREATE INDEX index_generic_email_runs_on_status ON public.generic_email_runs USING btree (status);

-- Name: index_highlight_sets_on_content_media_id; Type: INDEX

CREATE UNIQUE INDEX index_highlight_sets_on_content_media_id ON public.highlight_sets USING btree (content_media_id);

-- Name: index_highlight_sets_on_user_id; Type: INDEX

CREATE INDEX index_highlight_sets_on_user_id ON public.highlight_sets USING btree (user_id);

-- Name: index_identity_blocks_on_blocked_by_id; Type: INDEX

CREATE INDEX index_identity_blocks_on_blocked_by_id ON public.identity_blocks USING btree (blocked_by_id);

-- Name: index_identity_blocks_on_value_and_block_type; Type: INDEX

CREATE UNIQUE INDEX index_identity_blocks_on_value_and_block_type ON public.identity_blocks USING btree (value, block_type);

-- Name: index_incumbents_on_district_id; Type: INDEX

CREATE INDEX index_incumbents_on_district_id ON public.incumbents USING btree (district_id);

-- Name: index_incumbents_on_office_id; Type: INDEX

CREATE INDEX index_incumbents_on_office_id ON public.incumbents USING btree (office_id);

-- Name: index_incumbents_on_person_id; Type: INDEX

CREATE INDEX index_incumbents_on_person_id ON public.incumbents USING btree (person_id);

-- Name: index_incumbents_uniqueness; Type: INDEX

CREATE UNIQUE INDEX index_incumbents_uniqueness ON public.incumbents USING btree (office_id, district_id, person_id, term_start);

-- Name: index_ingest_logs_on_content_bundle_id; Type: INDEX

CREATE INDEX index_ingest_logs_on_content_bundle_id ON public.ingest_logs USING btree (content_bundle_id);

-- Name: index_ingest_logs_on_content_media_id; Type: INDEX

CREATE INDEX index_ingest_logs_on_content_media_id ON public.ingest_logs USING btree (content_media_id);

-- Name: index_ingest_logs_on_content_source_id; Type: INDEX

CREATE INDEX index_ingest_logs_on_content_source_id ON public.ingest_logs USING btree (content_source_id);

-- Name: index_ingest_logs_on_job_id; Type: INDEX

CREATE INDEX index_ingest_logs_on_job_id ON public.ingest_logs USING btree (job_id);

-- Name: index_ingest_logs_on_job_id_and_created_at; Type: INDEX

CREATE INDEX index_ingest_logs_on_job_id_and_created_at ON public.ingest_logs USING btree (job_id, created_at);

-- Name: index_ingest_logs_on_level; Type: INDEX

CREATE INDEX index_ingest_logs_on_level ON public.ingest_logs USING btree (level);

-- Name: index_ingest_logs_on_step; Type: INDEX

CREATE INDEX index_ingest_logs_on_step ON public.ingest_logs USING btree (step);

-- Name: index_ingest_logs_on_x_post_id; Type: INDEX

CREATE INDEX index_ingest_logs_on_x_post_id ON public.ingest_logs USING btree (x_post_id);

-- Name: index_ingest_logs_on_x_post_id_and_created_at; Type: INDEX

CREATE INDEX index_ingest_logs_on_x_post_id_and_created_at ON public.ingest_logs USING btree (x_post_id, created_at);

-- Name: index_investigations_on_created_by_id; Type: INDEX

CREATE INDEX index_investigations_on_created_by_id ON public.investigations USING btree (created_by_id);

-- Name: index_investigations_on_publication_id; Type: INDEX

CREATE INDEX index_investigations_on_publication_id ON public.investigations USING btree (publication_id);

-- Name: index_investigations_on_session_id; Type: INDEX

CREATE INDEX index_investigations_on_session_id ON public.investigations USING btree (session_id);

-- Name: index_investigations_on_status; Type: INDEX

CREATE INDEX index_investigations_on_status ON public.investigations USING btree (status);

-- Name: index_investigations_on_writer_id; Type: INDEX

CREATE INDEX index_investigations_on_writer_id ON public.investigations USING btree (writer_id);

-- Name: index_ip_blocks_on_blocked_by_id; Type: INDEX

CREATE INDEX index_ip_blocks_on_blocked_by_id ON public.ip_blocks USING btree (blocked_by_id);

-- Name: index_ip_blocks_on_blocked_user_id; Type: INDEX

CREATE INDEX index_ip_blocks_on_blocked_user_id ON public.ip_blocks USING btree (blocked_user_id);

-- Name: index_ip_blocks_on_ip_cidr; Type: INDEX

CREATE INDEX index_ip_blocks_on_ip_cidr ON public.ip_blocks USING gist (ip_cidr inet_ops);

-- Name: index_ip_blocks_on_ip_cidr_and_block_type; Type: INDEX

CREATE UNIQUE INDEX index_ip_blocks_on_ip_cidr_and_block_type ON public.ip_blocks USING btree (ip_cidr, block_type);

-- Name: index_jurisdictions_on_code; Type: INDEX

CREATE UNIQUE INDEX index_jurisdictions_on_code ON public.jurisdictions USING btree (code);

-- Name: index_jurisdictions_on_parent_id; Type: INDEX

CREATE INDEX index_jurisdictions_on_parent_id ON public.jurisdictions USING btree (parent_id);

-- Name: index_link_clicks_on_short_link_id; Type: INDEX

CREATE INDEX index_link_clicks_on_short_link_id ON public.link_clicks USING btree (short_link_id);

-- Name: index_link_clicks_on_short_link_id_and_created_at; Type: INDEX

CREATE INDEX index_link_clicks_on_short_link_id_and_created_at ON public.link_clicks USING btree (short_link_id, created_at);

-- Name: index_link_clicks_on_user_email_id; Type: INDEX

CREATE INDEX index_link_clicks_on_user_email_id ON public.link_clicks USING btree (user_email_id);

-- Name: index_link_clicks_on_user_id; Type: INDEX

CREATE INDEX index_link_clicks_on_user_id ON public.link_clicks USING btree (user_id);

-- Name: index_link_clicks_on_user_id_and_created_at; Type: INDEX

CREATE INDEX index_link_clicks_on_user_id_and_created_at ON public.link_clicks USING btree (user_id, created_at);

-- Name: index_linked_emails_on_canonical_email; Type: INDEX

CREATE UNIQUE INDEX index_linked_emails_on_canonical_email ON public.linked_emails USING btree (canonical_email);

-- Name: index_linked_emails_on_email; Type: INDEX

CREATE UNIQUE INDEX index_linked_emails_on_email ON public.linked_emails USING btree (email);

-- Name: index_linked_emails_on_provider_uid; Type: INDEX

CREATE UNIQUE INDEX index_linked_emails_on_provider_uid ON public.linked_emails USING btree (provider, uid) WHERE ((provider IS NOT NULL) AND (uid IS NOT NULL));

-- Name: index_linked_emails_on_user_id; Type: INDEX

CREATE INDEX index_linked_emails_on_user_id ON public.linked_emails USING btree (user_id);

-- Name: index_login_events_on_device_id; Type: INDEX

CREATE INDEX index_login_events_on_device_id ON public.login_events USING btree (device_id);

-- Name: index_login_events_on_ip_address; Type: INDEX

CREATE INDEX index_login_events_on_ip_address ON public.login_events USING btree (ip_address);

-- Name: index_login_events_on_user_id; Type: INDEX

CREATE INDEX index_login_events_on_user_id ON public.login_events USING btree (user_id);

-- Name: index_login_events_on_user_id_and_created_at; Type: INDEX

CREATE INDEX index_login_events_on_user_id_and_created_at ON public.login_events USING btree (user_id, created_at);

-- Name: index_meeting_agenda_item_interests_on_meeting_agenda_item_id; Type: INDEX

CREATE INDEX index_meeting_agenda_item_interests_on_meeting_agenda_item_id ON public.meeting_agenda_item_interests USING btree (meeting_agenda_item_id);

-- Name: index_meeting_agenda_item_interests_on_user_id; Type: INDEX

CREATE INDEX index_meeting_agenda_item_interests_on_user_id ON public.meeting_agenda_item_interests USING btree (user_id);

-- Name: index_meeting_agenda_items_on_channel_id; Type: INDEX

CREATE INDEX index_meeting_agenda_items_on_channel_id ON public.meeting_agenda_items USING btree (channel_id);

-- Name: index_meeting_agenda_items_on_meeting_id; Type: INDEX

CREATE INDEX index_meeting_agenda_items_on_meeting_id ON public.meeting_agenda_items USING btree (meeting_id);

-- Name: index_meeting_broadcasts_on_meeting_id; Type: INDEX

CREATE INDEX index_meeting_broadcasts_on_meeting_id ON public.meeting_broadcasts USING btree (meeting_id);

-- Name: index_meeting_chat_messages_on_meeting_broadcast_id; Type: INDEX

CREATE INDEX index_meeting_chat_messages_on_meeting_broadcast_id ON public.meeting_chat_messages USING btree (meeting_broadcast_id);

-- Name: index_meeting_chat_messages_on_meeting_id; Type: INDEX

CREATE INDEX index_meeting_chat_messages_on_meeting_id ON public.meeting_chat_messages USING btree (meeting_id);

-- Name: index_meeting_chat_messages_on_user_id; Type: INDEX

CREATE INDEX index_meeting_chat_messages_on_user_id ON public.meeting_chat_messages USING btree (user_id);

-- Name: index_meeting_events_on_meeting_agenda_item_id; Type: INDEX

CREATE INDEX index_meeting_events_on_meeting_agenda_item_id ON public.meeting_events USING btree (meeting_agenda_item_id);

-- Name: index_meeting_events_on_meeting_id; Type: INDEX

CREATE INDEX index_meeting_events_on_meeting_id ON public.meeting_events USING btree (meeting_id);

-- Name: index_meeting_events_on_moved_by_id; Type: INDEX

CREATE INDEX index_meeting_events_on_moved_by_id ON public.meeting_events USING btree (moved_by_id);

-- Name: index_meeting_events_on_person_id; Type: INDEX

CREATE INDEX index_meeting_events_on_person_id ON public.meeting_events USING btree (person_id);

-- Name: index_meeting_events_on_seconded_by_id; Type: INDEX

CREATE INDEX index_meeting_events_on_seconded_by_id ON public.meeting_events USING btree (seconded_by_id);

-- Name: index_meeting_participants_on_meeting_id; Type: INDEX

CREATE INDEX index_meeting_participants_on_meeting_id ON public.meeting_participants USING btree (meeting_id);

-- Name: index_meeting_participants_on_meeting_id_and_person_id; Type: INDEX

CREATE UNIQUE INDEX index_meeting_participants_on_meeting_id_and_person_id ON public.meeting_participants USING btree (meeting_id, person_id);

-- Name: index_meeting_participants_on_person_id; Type: INDEX

CREATE INDEX index_meeting_participants_on_person_id ON public.meeting_participants USING btree (person_id);

-- Name: index_meeting_vote_tallies_on_meeting_event_id; Type: INDEX

CREATE INDEX index_meeting_vote_tallies_on_meeting_event_id ON public.meeting_vote_tallies USING btree (meeting_event_id);

-- Name: index_meeting_vote_tallies_on_meeting_event_id_and_person_id; Type: INDEX

CREATE UNIQUE INDEX index_meeting_vote_tallies_on_meeting_event_id_and_person_id ON public.meeting_vote_tallies USING btree (meeting_event_id, person_id);

-- Name: index_meeting_vote_tallies_on_person_id; Type: INDEX

CREATE INDEX index_meeting_vote_tallies_on_person_id ON public.meeting_vote_tallies USING btree (person_id);

-- Name: index_meetings_on_content_source_id; Type: INDEX

CREATE INDEX index_meetings_on_content_source_id ON public.meetings USING btree (content_source_id);

-- Name: index_meetings_on_discovery_source_and_external_id; Type: INDEX

CREATE UNIQUE INDEX index_meetings_on_discovery_source_and_external_id ON public.meetings USING btree (discovery_source, external_id);

-- Name: index_meetings_on_minutes_content_source_id; Type: INDEX

CREATE INDEX index_meetings_on_minutes_content_source_id ON public.meetings USING btree (minutes_content_source_id);

-- Name: index_meetings_on_office_id; Type: INDEX

CREATE INDEX index_meetings_on_office_id ON public.meetings USING btree (office_id);

-- Name: index_meetings_on_status; Type: INDEX

CREATE INDEX index_meetings_on_status ON public.meetings USING btree (status);

-- Name: index_meetings_on_transcript_content_source_id; Type: INDEX

CREATE INDEX index_meetings_on_transcript_content_source_id ON public.meetings USING btree (transcript_content_source_id);

-- Name: index_memberships_on_approved_by_id; Type: INDEX

CREATE INDEX index_memberships_on_approved_by_id ON public.memberships USING btree (approved_by_id);

-- Name: index_memberships_on_last_activity_at; Type: INDEX

CREATE INDEX index_memberships_on_last_activity_at ON public.memberships USING btree (last_activity_at);

-- Name: index_memberships_on_outreach_conversation_id; Type: INDEX

CREATE INDEX index_memberships_on_outreach_conversation_id ON public.memberships USING btree (outreach_conversation_id);

-- Name: index_memberships_on_outreach_step; Type: INDEX

CREATE INDEX index_memberships_on_outreach_step ON public.memberships USING btree (outreach_step);

-- Name: index_memberships_on_status; Type: INDEX

CREATE INDEX index_memberships_on_status ON public.memberships USING btree (status);

-- Name: index_memberships_on_status_and_created_at; Type: INDEX

CREATE INDEX index_memberships_on_status_and_created_at ON public.memberships USING btree (status, created_at DESC);

-- Name: index_memberships_on_user_id; Type: INDEX

CREATE UNIQUE INDEX index_memberships_on_user_id ON public.memberships USING btree (user_id);

-- Name: index_news_scan_articles_on_channel_id; Type: INDEX

CREATE INDEX index_news_scan_articles_on_channel_id ON public.news_scan_articles USING btree (channel_id);

-- Name: index_news_scan_articles_on_news_scan_id; Type: INDEX

CREATE INDEX index_news_scan_articles_on_news_scan_id ON public.news_scan_articles USING btree (news_scan_id);

-- Name: index_news_scan_articles_on_news_scan_id_and_url; Type: INDEX

CREATE UNIQUE INDEX index_news_scan_articles_on_news_scan_id_and_url ON public.news_scan_articles USING btree (news_scan_id, url);

-- Name: index_news_scan_articles_on_story_id; Type: INDEX

CREATE INDEX index_news_scan_articles_on_story_id ON public.news_scan_articles USING btree (story_id);

-- Name: index_news_scan_articles_on_url_and_created_at; Type: INDEX

CREATE INDEX index_news_scan_articles_on_url_and_created_at ON public.news_scan_articles USING btree (url, created_at);

-- Name: index_news_scan_clusters_on_channel_id; Type: INDEX

CREATE INDEX index_news_scan_clusters_on_channel_id ON public.news_scan_clusters USING btree (channel_id);

-- Name: index_news_scan_clusters_on_dismissed; Type: INDEX

CREATE INDEX index_news_scan_clusters_on_dismissed ON public.news_scan_clusters USING btree (dismissed);

-- Name: index_news_scan_clusters_on_news_scan_id; Type: INDEX

CREATE INDEX index_news_scan_clusters_on_news_scan_id ON public.news_scan_clusters USING btree (news_scan_id);

-- Name: index_news_scan_clusters_on_news_scan_id_and_channel_id; Type: INDEX

CREATE INDEX index_news_scan_clusters_on_news_scan_id_and_channel_id ON public.news_scan_clusters USING btree (news_scan_id, channel_id);

-- Name: index_news_scan_clusters_on_post_id; Type: INDEX

CREATE INDEX index_news_scan_clusters_on_post_id ON public.news_scan_clusters USING btree (post_id);

-- Name: index_news_scan_clusters_on_story_id; Type: INDEX

CREATE INDEX index_news_scan_clusters_on_story_id ON public.news_scan_clusters USING btree (story_id);

-- Name: index_news_scan_clusters_on_worthiness_score; Type: INDEX

CREATE INDEX index_news_scan_clusters_on_worthiness_score ON public.news_scan_clusters USING btree (worthiness_score);

-- Name: index_news_scans_on_channel_id; Type: INDEX

CREATE INDEX index_news_scans_on_channel_id ON public.news_scans USING btree (channel_id);

-- Name: index_news_scans_on_completed_at; Type: INDEX

CREATE INDEX index_news_scans_on_completed_at ON public.news_scans USING btree (completed_at);

-- Name: index_news_scans_on_meeting_id; Type: INDEX

CREATE INDEX index_news_scans_on_meeting_id ON public.news_scans USING btree (meeting_id);

-- Name: index_news_scans_on_status; Type: INDEX

CREATE INDEX index_news_scans_on_status ON public.news_scans USING btree (status);

-- Name: index_news_scans_on_story_id; Type: INDEX

CREATE INDEX index_news_scans_on_story_id ON public.news_scans USING btree (story_id);

-- Name: index_newsroom_invitations_on_accepted_by_id; Type: INDEX

CREATE INDEX index_newsroom_invitations_on_accepted_by_id ON public.newsroom_invitations USING btree (accepted_by_id);

-- Name: index_newsroom_invitations_on_expires_at; Type: INDEX

CREATE INDEX index_newsroom_invitations_on_expires_at ON public.newsroom_invitations USING btree (expires_at);

-- Name: index_newsroom_invitations_on_invited_by_id; Type: INDEX

CREATE INDEX index_newsroom_invitations_on_invited_by_id ON public.newsroom_invitations USING btree (invited_by_id);

-- Name: index_newsroom_invitations_on_newsroom_id; Type: INDEX

CREATE INDEX index_newsroom_invitations_on_newsroom_id ON public.newsroom_invitations USING btree (newsroom_id);

-- Name: index_newsroom_invitations_on_token; Type: INDEX

CREATE UNIQUE INDEX index_newsroom_invitations_on_token ON public.newsroom_invitations USING btree (token);

-- Name: index_newsroom_memberships_on_newsroom_id; Type: INDEX

CREATE INDEX index_newsroom_memberships_on_newsroom_id ON public.newsroom_memberships USING btree (newsroom_id);

-- Name: index_newsroom_memberships_on_user_id; Type: INDEX

CREATE INDEX index_newsroom_memberships_on_user_id ON public.newsroom_memberships USING btree (user_id);

-- Name: index_newsroom_memberships_on_user_id_and_newsroom_id; Type: INDEX

CREATE UNIQUE INDEX index_newsroom_memberships_on_user_id_and_newsroom_id ON public.newsroom_memberships USING btree (user_id, newsroom_id);

-- Name: index_newsroom_x_accounts_on_newsroom_id; Type: INDEX

CREATE INDEX index_newsroom_x_accounts_on_newsroom_id ON public.newsroom_x_accounts USING btree (newsroom_id);

-- Name: index_newsroom_x_accounts_on_newsroom_id_and_active; Type: INDEX

CREATE INDEX index_newsroom_x_accounts_on_newsroom_id_and_active ON public.newsroom_x_accounts USING btree (newsroom_id, active);

-- Name: index_newsroom_x_accounts_on_newsroom_id_and_x_account_id; Type: INDEX

CREATE UNIQUE INDEX index_newsroom_x_accounts_on_newsroom_id_and_x_account_id ON public.newsroom_x_accounts USING btree (newsroom_id, x_account_id);

-- Name: index_newsroom_x_accounts_on_x_account_id; Type: INDEX

CREATE INDEX index_newsroom_x_accounts_on_x_account_id ON public.newsroom_x_accounts USING btree (x_account_id);

-- Name: index_newsrooms_on_default_author_id; Type: INDEX

CREATE INDEX index_newsrooms_on_default_author_id ON public.newsrooms USING btree (default_author_id);

-- Name: index_newsrooms_on_outlet_module; Type: INDEX

CREATE UNIQUE INDEX index_newsrooms_on_outlet_module ON public.newsrooms USING btree (outlet_module);

-- Name: index_newsrooms_on_slug; Type: INDEX

CREATE UNIQUE INDEX index_newsrooms_on_slug ON public.newsrooms USING btree (slug);

-- Name: index_oauth_access_grants_on_application_id; Type: INDEX

CREATE INDEX index_oauth_access_grants_on_application_id ON public.oauth_access_grants USING btree (application_id);

-- Name: index_oauth_access_grants_on_resource_owner_id; Type: INDEX

CREATE INDEX index_oauth_access_grants_on_resource_owner_id ON public.oauth_access_grants USING btree (resource_owner_id);

-- Name: index_oauth_access_grants_on_token; Type: INDEX

CREATE UNIQUE INDEX index_oauth_access_grants_on_token ON public.oauth_access_grants USING btree (token);

-- Name: index_oauth_access_tokens_on_application_id; Type: INDEX

CREATE INDEX index_oauth_access_tokens_on_application_id ON public.oauth_access_tokens USING btree (application_id);

-- Name: index_oauth_access_tokens_on_refresh_token; Type: INDEX

CREATE UNIQUE INDEX index_oauth_access_tokens_on_refresh_token ON public.oauth_access_tokens USING btree (refresh_token);

-- Name: index_oauth_access_tokens_on_resource_owner_id; Type: INDEX

CREATE INDEX index_oauth_access_tokens_on_resource_owner_id ON public.oauth_access_tokens USING btree (resource_owner_id);

-- Name: index_oauth_access_tokens_on_token; Type: INDEX

CREATE UNIQUE INDEX index_oauth_access_tokens_on_token ON public.oauth_access_tokens USING btree (token);

-- Name: index_oauth_applications_on_uid; Type: INDEX

CREATE UNIQUE INDEX index_oauth_applications_on_uid ON public.oauth_applications USING btree (uid);

-- Name: index_offices_on_jurisdiction_id; Type: INDEX

CREATE INDEX index_offices_on_jurisdiction_id ON public.offices USING btree (jurisdiction_id);

-- Name: index_offices_on_jurisdiction_id_and_title; Type: INDEX

CREATE UNIQUE INDEX index_offices_on_jurisdiction_id_and_title ON public.offices USING btree (jurisdiction_id, title);

-- Name: index_offices_on_ocd_id; Type: INDEX

CREATE INDEX index_offices_on_ocd_id ON public.offices USING btree (ocd_id);

-- Name: index_offices_on_ocd_id_and_title; Type: INDEX

CREATE UNIQUE INDEX index_offices_on_ocd_id_and_title ON public.offices USING btree (ocd_id, title) WHERE (ocd_id IS NOT NULL);

-- Name: index_offices_on_slug; Type: INDEX

CREATE UNIQUE INDEX index_offices_on_slug ON public.offices USING btree (slug);

-- Name: index_organizations_on_active; Type: INDEX

CREATE INDEX index_organizations_on_active ON public.organizations USING btree (active);

-- Name: index_organizations_on_gl_affinity_score; Type: INDEX

CREATE INDEX index_organizations_on_gl_affinity_score ON public.organizations USING btree (gl_affinity_score);

-- Name: index_organizations_on_profile_embedding; Type: INDEX

CREATE INDEX index_organizations_on_profile_embedding ON public.organizations USING hnsw (profile_embedding public.vector_cosine_ops);

-- Name: index_organizations_on_region; Type: INDEX

CREATE INDEX index_organizations_on_region ON public.organizations USING btree (region);

-- Name: index_organizations_on_slug; Type: INDEX

CREATE UNIQUE INDEX index_organizations_on_slug ON public.organizations USING btree (slug);

-- Name: index_page_positions_on_page_and_position; Type: INDEX

CREATE UNIQUE INDEX index_page_positions_on_page_and_position ON public.page_positions USING btree (page, "position");

-- Name: index_page_positions_on_positionable_type_and_positionable_id; Type: INDEX

CREATE INDEX index_page_positions_on_positionable_type_and_positionable_id ON public.page_positions USING btree (positionable_type, positionable_id);

-- Name: index_pdf_hosted_files_on_content_hash; Type: INDEX

CREATE UNIQUE INDEX index_pdf_hosted_files_on_content_hash ON public.pdf_hosted_files USING btree (content_hash);

-- Name: index_pdf_hosted_files_on_s3_key; Type: INDEX

CREATE UNIQUE INDEX index_pdf_hosted_files_on_s3_key ON public.pdf_hosted_files USING btree (s3_key);

-- Name: index_pdf_hosted_files_on_source_url; Type: INDEX

CREATE INDEX index_pdf_hosted_files_on_source_url ON public.pdf_hosted_files USING btree (source_url);

-- Name: index_pending_tool_actions_on_chat_conversation_id; Type: INDEX

CREATE INDEX index_pending_tool_actions_on_chat_conversation_id ON public.pending_tool_actions USING btree (chat_conversation_id);

-- Name: index_pending_tool_actions_on_chat_conversation_id_and_status; Type: INDEX

CREATE INDEX index_pending_tool_actions_on_chat_conversation_id_and_status ON public.pending_tool_actions USING btree (chat_conversation_id, status);

-- Name: index_pending_tool_actions_on_chat_message_id; Type: INDEX

CREATE INDEX index_pending_tool_actions_on_chat_message_id ON public.pending_tool_actions USING btree (chat_message_id);

-- Name: index_pending_tool_actions_on_confirmed_by_id; Type: INDEX

CREATE INDEX index_pending_tool_actions_on_confirmed_by_id ON public.pending_tool_actions USING btree (confirmed_by_id);

-- Name: index_pending_tool_actions_on_status; Type: INDEX

CREATE INDEX index_pending_tool_actions_on_status ON public.pending_tool_actions USING btree (status);

-- Name: index_pending_tool_actions_on_user_id; Type: INDEX

CREATE INDEX index_pending_tool_actions_on_user_id ON public.pending_tool_actions USING btree (user_id);

-- Name: index_people_on_slug; Type: INDEX

CREATE UNIQUE INDEX index_people_on_slug ON public.people USING btree (slug);

-- Name: index_people_on_vote_smart_id; Type: INDEX

CREATE UNIQUE INDEX index_people_on_vote_smart_id ON public.people USING btree (vote_smart_id);

-- Name: index_permaslugs_on_post_id; Type: INDEX

CREATE INDEX index_permaslugs_on_post_id ON public.permaslugs USING btree (post_id);

-- Name: index_permaslugs_on_slug; Type: INDEX

CREATE UNIQUE INDEX index_permaslugs_on_slug ON public.permaslugs USING btree (slug);

-- Name: index_post_authors_on_post_id; Type: INDEX

CREATE INDEX index_post_authors_on_post_id ON public.post_authors USING btree (post_id);

-- Name: index_post_authors_on_post_id_and_position; Type: INDEX

CREATE INDEX index_post_authors_on_post_id_and_position ON public.post_authors USING btree (post_id, "position");

-- Name: index_post_authors_on_post_id_and_user_id; Type: INDEX

CREATE UNIQUE INDEX index_post_authors_on_post_id_and_user_id ON public.post_authors USING btree (post_id, user_id);

-- Name: index_post_authors_on_user_id; Type: INDEX

CREATE INDEX index_post_authors_on_user_id ON public.post_authors USING btree (user_id);

-- Name: index_post_bundle_associations_on_content_bundle_id; Type: INDEX

CREATE INDEX index_post_bundle_associations_on_content_bundle_id ON public.post_bundle_associations USING btree (content_bundle_id);

-- Name: index_post_bundle_associations_on_post_id; Type: INDEX

CREATE INDEX index_post_bundle_associations_on_post_id ON public.post_bundle_associations USING btree (post_id);

-- Name: index_post_classifications_on_channel_id; Type: INDEX

CREATE INDEX index_post_classifications_on_channel_id ON public.post_classifications USING btree (channel_id);

-- Name: index_post_classifications_on_post_id; Type: INDEX

CREATE INDEX index_post_classifications_on_post_id ON public.post_classifications USING btree (post_id);

-- Name: index_post_notes_on_author_id; Type: INDEX

CREATE INDEX index_post_notes_on_author_id ON public.post_notes USING btree (author_id);

-- Name: index_post_notes_on_bookmark_folder_id; Type: INDEX

CREATE INDEX index_post_notes_on_bookmark_folder_id ON public.post_notes USING btree (bookmark_folder_id);

-- Name: index_post_notes_on_post_id; Type: INDEX

CREATE INDEX index_post_notes_on_post_id ON public.post_notes USING btree (post_id);

-- Name: index_post_notes_on_post_id_and_author_id; Type: INDEX

CREATE UNIQUE INDEX index_post_notes_on_post_id_and_author_id ON public.post_notes USING btree (post_id, author_id);

-- Name: index_post_notes_on_resolved_by_id; Type: INDEX

CREATE INDEX index_post_notes_on_resolved_by_id ON public.post_notes USING btree (resolved_by_id);

-- Name: index_post_versions_on_initiated_by_user_id; Type: INDEX

CREATE INDEX index_post_versions_on_initiated_by_user_id ON public.post_versions USING btree (initiated_by_user_id);

-- Name: index_post_versions_on_post_id; Type: INDEX

CREATE INDEX index_post_versions_on_post_id ON public.post_versions USING btree (post_id);

-- Name: index_post_versions_on_post_id_and_snapshot_trigger; Type: INDEX

CREATE INDEX index_post_versions_on_post_id_and_snapshot_trigger ON public.post_versions USING btree (post_id, snapshot_trigger);

-- Name: index_post_versions_on_post_version_sub; Type: INDEX

CREATE UNIQUE INDEX index_post_versions_on_post_version_sub ON public.post_versions USING btree (post_id, version_number, sub_version);

-- Name: index_post_versions_on_superseded_by_processing_run_id; Type: INDEX

CREATE INDEX index_post_versions_on_superseded_by_processing_run_id ON public.post_versions USING btree (superseded_by_processing_run_id);

-- Name: index_posts_on_approved_by_id; Type: INDEX

CREATE INDEX index_posts_on_approved_by_id ON public.posts USING btree (approved_by_id);

-- Name: index_posts_on_article_idea_id; Type: INDEX

CREATE INDEX index_posts_on_article_idea_id ON public.posts USING btree (article_idea_id);

-- Name: index_posts_on_author_id; Type: INDEX

CREATE INDEX index_posts_on_author_id ON public.posts USING btree (author_id);

-- Name: index_posts_on_content_bundle_id; Type: INDEX

CREATE INDEX index_posts_on_content_bundle_id ON public.posts USING btree (content_bundle_id);

-- Name: index_posts_on_featured_content_media_id; Type: INDEX

CREATE INDEX index_posts_on_featured_content_media_id ON public.posts USING btree (featured_content_media_id);

-- Name: index_posts_on_generation_status; Type: INDEX

CREATE INDEX index_posts_on_generation_status ON public.posts USING btree (generation_status);

-- Name: index_posts_on_generation_tier; Type: INDEX

CREATE INDEX index_posts_on_generation_tier ON public.posts USING btree (generation_tier);

-- Name: index_posts_on_newsroom_id; Type: INDEX

CREATE INDEX index_posts_on_newsroom_id ON public.posts USING btree (newsroom_id);

-- Name: index_posts_on_publish_at_drafts; Type: INDEX

CREATE INDEX index_posts_on_publish_at_drafts ON public.posts USING btree (publish_at) WHERE ((publish_at IS NOT NULL) AND ((status)::text = 'draft'::text));

-- Name: index_posts_on_publish_at_scheduled; Type: INDEX

CREATE INDEX index_posts_on_publish_at_scheduled ON public.posts USING btree (publish_at) WHERE ((publish_at IS NOT NULL) AND ((status)::text = 'scheduled'::text));

-- Name: index_posts_on_search_vector; Type: INDEX

CREATE INDEX index_posts_on_search_vector ON public.posts USING gin (search_vector);

-- Name: index_posts_on_status; Type: INDEX

CREATE INDEX index_posts_on_status ON public.posts USING btree (status);

-- Name: index_posts_on_status_and_display_date; Type: INDEX

CREATE INDEX index_posts_on_status_and_display_date ON public.posts USING btree (status, display_date);

-- Name: index_posts_on_status_and_published_at; Type: INDEX

CREATE INDEX index_posts_on_status_and_published_at ON public.posts USING btree (status, published_at);

-- Name: index_posts_on_title_trigram; Type: INDEX

CREATE INDEX index_posts_on_title_trigram ON public.posts USING gin (title public.gin_trgm_ops);

-- Name: index_posts_on_view_count; Type: INDEX

CREATE INDEX index_posts_on_view_count ON public.posts USING btree (view_count);

-- Name: index_posts_on_view_count_7d; Type: INDEX

CREATE INDEX index_posts_on_view_count_7d ON public.posts USING btree (view_count_7d);

-- Name: index_posts_on_visibility; Type: INDEX

CREATE INDEX index_posts_on_visibility ON public.posts USING btree (visibility);

-- Name: index_posts_on_writing_context_id; Type: INDEX

CREATE INDEX index_posts_on_writing_context_id ON public.posts USING btree (writing_context_id);

-- Name: index_posts_on_writing_voice_id; Type: INDEX

CREATE INDEX index_posts_on_writing_voice_id ON public.posts USING btree (writing_voice_id);

-- Name: index_processing_outcomes_on_content_media_id; Type: INDEX

CREATE INDEX index_processing_outcomes_on_content_media_id ON public.processing_outcomes USING btree (content_media_id);

-- Name: index_processing_outcomes_on_content_source_id; Type: INDEX

CREATE INDEX index_processing_outcomes_on_content_source_id ON public.processing_outcomes USING btree (content_source_id);

-- Name: index_processing_outcomes_on_operation_type; Type: INDEX

CREATE INDEX index_processing_outcomes_on_operation_type ON public.processing_outcomes USING btree (operation_type);

-- Name: index_processing_outcomes_on_operation_type_and_outcome; Type: INDEX

CREATE INDEX index_processing_outcomes_on_operation_type_and_outcome ON public.processing_outcomes USING btree (operation_type, outcome);

-- Name: index_processing_outcomes_on_outcome; Type: INDEX

CREATE INDEX index_processing_outcomes_on_outcome ON public.processing_outcomes USING btree (outcome);

-- Name: index_processing_outcomes_on_processing_run_id; Type: INDEX

CREATE INDEX index_processing_outcomes_on_processing_run_id ON public.processing_outcomes USING btree (processing_run_id);

-- Name: index_processing_outcomes_on_processing_run_id_and_started_at; Type: INDEX

CREATE INDEX index_processing_outcomes_on_processing_run_id_and_started_at ON public.processing_outcomes USING btree (processing_run_id, started_at);

-- Name: index_processing_outcomes_on_processing_run_id_and_status; Type: INDEX

CREATE INDEX index_processing_outcomes_on_processing_run_id_and_status ON public.processing_outcomes USING btree (processing_run_id, status);

-- Name: index_processing_runs_on_content_bundle_id; Type: INDEX

CREATE INDEX index_processing_runs_on_content_bundle_id ON public.processing_runs USING btree (content_bundle_id);

-- Name: index_processing_runs_on_content_source_id; Type: INDEX

CREATE INDEX index_processing_runs_on_content_source_id ON public.processing_runs USING btree (content_source_id);

-- Name: index_processing_runs_on_job_id; Type: INDEX

CREATE UNIQUE INDEX index_processing_runs_on_job_id ON public.processing_runs USING btree (job_id);

-- Name: index_processing_runs_on_post_id; Type: INDEX

CREATE INDEX index_processing_runs_on_post_id ON public.processing_runs USING btree (post_id);

-- Name: index_processing_runs_on_post_id_created_at_desc; Type: INDEX

CREATE INDEX index_processing_runs_on_post_id_created_at_desc ON public.processing_runs USING btree (post_id, created_at DESC);

-- Name: index_processing_runs_on_started_at; Type: INDEX

CREATE INDEX index_processing_runs_on_started_at ON public.processing_runs USING btree (started_at);

-- Name: index_processing_runs_on_status; Type: INDEX

CREATE INDEX index_processing_runs_on_status ON public.processing_runs USING btree (status);

-- Name: index_processing_runs_on_status_and_started_at; Type: INDEX

CREATE INDEX index_processing_runs_on_status_and_started_at ON public.processing_runs USING btree (status, started_at);

-- Name: index_processing_runs_on_user_id; Type: INDEX

CREATE INDEX index_processing_runs_on_user_id ON public.processing_runs USING btree (user_id);

-- Name: index_processing_runs_on_x_post_id; Type: INDEX

CREATE INDEX index_processing_runs_on_x_post_id ON public.processing_runs USING btree (x_post_id);

-- Name: index_publication_insights_on_publication_id; Type: INDEX

CREATE UNIQUE INDEX index_publication_insights_on_publication_id ON public.publication_insights USING btree (publication_id);

-- Name: index_publications_on_active; Type: INDEX

CREATE INDEX index_publications_on_active ON public.publications USING btree (active);

-- Name: index_publications_on_organization_id; Type: INDEX

CREATE INDEX index_publications_on_organization_id ON public.publications USING btree (organization_id);

-- Name: index_publications_on_slug; Type: INDEX

CREATE UNIQUE INDEX index_publications_on_slug ON public.publications USING btree (slug);

-- Name: index_race_change_alerts_on_candidacy_id; Type: INDEX

CREATE INDEX index_race_change_alerts_on_candidacy_id ON public.race_change_alerts USING btree (candidacy_id);

-- Name: index_race_change_alerts_on_election_id; Type: INDEX

CREATE INDEX index_race_change_alerts_on_election_id ON public.race_change_alerts USING btree (election_id);

-- Name: index_race_change_alerts_on_person_id; Type: INDEX

CREATE INDEX index_race_change_alerts_on_person_id ON public.race_change_alerts USING btree (person_id);

-- Name: index_race_change_alerts_on_race_id; Type: INDEX

CREATE INDEX index_race_change_alerts_on_race_id ON public.race_change_alerts USING btree (race_id);

-- Name: index_races_on_district_id; Type: INDEX

CREATE INDEX index_races_on_district_id ON public.races USING btree (district_id);

-- Name: index_races_on_election_id; Type: INDEX

CREATE INDEX index_races_on_election_id ON public.races USING btree (election_id);

-- Name: index_races_on_election_id_and_office_id_and_district_id; Type: INDEX

CREATE UNIQUE INDEX index_races_on_election_id_and_office_id_and_district_id ON public.races USING btree (election_id, office_id, district_id) WHERE (office_id IS NOT NULL);

-- Name: index_races_on_election_id_and_slug; Type: INDEX

CREATE UNIQUE INDEX index_races_on_election_id_and_slug ON public.races USING btree (election_id, slug);

-- Name: index_races_on_ocd_id; Type: INDEX

CREATE INDEX index_races_on_ocd_id ON public.races USING btree (ocd_id);

-- Name: index_races_on_office_id; Type: INDEX

CREATE INDEX index_races_on_office_id ON public.races USING btree (office_id);

-- Name: index_races_on_primary_race_id; Type: INDEX

CREATE INDEX index_races_on_primary_race_id ON public.races USING btree (primary_race_id);

-- Name: index_races_pending_review; Type: INDEX

CREATE INDEX index_races_pending_review ON public.races USING btree (verified) WHERE (verified = false);

-- Name: index_retention_snapshots_on_week_start; Type: INDEX

CREATE UNIQUE INDEX index_retention_snapshots_on_week_start ON public.retention_snapshots USING btree (week_start);

-- Name: index_sessions_on_ip_address; Type: INDEX

CREATE INDEX index_sessions_on_ip_address ON public.sessions USING btree (ip_address);

-- Name: index_sessions_on_user_id; Type: INDEX

CREATE INDEX index_sessions_on_user_id ON public.sessions USING btree (user_id);

-- Name: index_short_links_on_code; Type: INDEX

CREATE UNIQUE INDEX index_short_links_on_code ON public.short_links USING btree (code);

-- Name: index_short_links_on_original_url; Type: INDEX

CREATE UNIQUE INDEX index_short_links_on_original_url ON public.short_links USING btree (original_url);

-- Name: index_social_connections_on_organization_id; Type: INDEX

CREATE INDEX index_social_connections_on_organization_id ON public.social_connections USING btree (organization_id);

-- Name: index_social_connections_on_user_id; Type: INDEX

CREATE INDEX index_social_connections_on_user_id ON public.social_connections USING btree (user_id);

-- Name: index_solid_cable_messages_on_channel; Type: INDEX

CREATE INDEX index_solid_cable_messages_on_channel ON public.solid_cable_messages USING btree (channel);

-- Name: index_solid_cable_messages_on_channel_hash; Type: INDEX

CREATE INDEX index_solid_cable_messages_on_channel_hash ON public.solid_cable_messages USING btree (channel_hash);

-- Name: index_solid_cable_messages_on_created_at; Type: INDEX

CREATE INDEX index_solid_cable_messages_on_created_at ON public.solid_cable_messages USING btree (created_at);

-- Name: index_spam_tests_on_mailreach_test_id; Type: INDEX

CREATE UNIQUE INDEX index_spam_tests_on_mailreach_test_id ON public.spam_tests USING btree (mailreach_test_id);

-- Name: index_spam_tests_on_status; Type: INDEX

CREATE INDEX index_spam_tests_on_status ON public.spam_tests USING btree (status);

-- Name: index_stories_on_latest_post_at; Type: INDEX

CREATE INDEX index_stories_on_latest_post_at ON public.stories USING btree (latest_post_at);

-- Name: index_stories_on_newsroom_id; Type: INDEX

CREATE INDEX index_stories_on_newsroom_id ON public.stories USING btree (newsroom_id);

-- Name: index_stories_on_representative_post_id; Type: INDEX

CREATE INDEX index_stories_on_representative_post_id ON public.stories USING btree (representative_post_id);

-- Name: index_stories_on_status; Type: INDEX

CREATE INDEX index_stories_on_status ON public.stories USING btree (status);

-- Name: index_story_channels_on_channel_id; Type: INDEX

CREATE INDEX index_story_channels_on_channel_id ON public.story_channels USING btree (channel_id);

-- Name: index_story_channels_on_story_id; Type: INDEX

CREATE INDEX index_story_channels_on_story_id ON public.story_channels USING btree (story_id);

-- Name: index_story_posts_on_post_id; Type: INDEX

CREATE INDEX index_story_posts_on_post_id ON public.story_posts USING btree (post_id);

-- Name: index_story_posts_on_story_id; Type: INDEX

CREATE INDEX index_story_posts_on_story_id ON public.story_posts USING btree (story_id);

-- Name: index_stripe_payments_on_stripe_session_id; Type: INDEX

CREATE UNIQUE INDEX index_stripe_payments_on_stripe_session_id ON public.stripe_payments USING btree (stripe_session_id);

-- Name: index_stripe_payments_on_user_id; Type: INDEX

CREATE INDEX index_stripe_payments_on_user_id ON public.stripe_payments USING btree (user_id);

-- Name: index_takedown_hashes_on_content_hash; Type: INDEX

CREATE UNIQUE INDEX index_takedown_hashes_on_content_hash ON public.takedown_hashes USING btree (content_hash);

-- Name: index_takedown_hashes_on_content_media_id; Type: INDEX

CREATE INDEX index_takedown_hashes_on_content_media_id ON public.takedown_hashes USING btree (content_media_id);

-- Name: index_team_members_on_display_order; Type: INDEX

CREATE INDEX index_team_members_on_display_order ON public.team_members USING btree (display_order);

-- Name: index_tweet_links_on_linked_content_id; Type: INDEX

CREATE INDEX index_tweet_links_on_linked_content_id ON public.tweet_links USING btree (linked_content_id);

-- Name: index_tweet_links_on_linked_content_id_and_x_account_id; Type: INDEX

CREATE UNIQUE INDEX index_tweet_links_on_linked_content_id_and_x_account_id ON public.tweet_links USING btree (linked_content_id, x_account_id);

-- Name: index_tweet_links_on_tweet_id; Type: INDEX

CREATE INDEX index_tweet_links_on_tweet_id ON public.tweet_links USING btree (tweet_id);

-- Name: index_tweet_links_on_x_account_id; Type: INDEX

CREATE INDEX index_tweet_links_on_x_account_id ON public.tweet_links USING btree (x_account_id);

-- Name: index_user_channel_preferences_on_channel_id; Type: INDEX

CREATE INDEX index_user_channel_preferences_on_channel_id ON public.user_channel_preferences USING btree (channel_id);

-- Name: index_user_channel_preferences_on_user_id; Type: INDEX

CREATE INDEX index_user_channel_preferences_on_user_id ON public.user_channel_preferences USING btree (user_id);

-- Name: index_user_channel_preferences_on_user_id_and_channel_id; Type: INDEX

CREATE UNIQUE INDEX index_user_channel_preferences_on_user_id_and_channel_id ON public.user_channel_preferences USING btree (user_id, channel_id);

-- Name: index_user_deletions_on_deleted_by_id; Type: INDEX

CREATE INDEX index_user_deletions_on_deleted_by_id ON public.user_deletions USING btree (deleted_by_id);

-- Name: index_user_deletions_on_email_hash; Type: INDEX

CREATE INDEX index_user_deletions_on_email_hash ON public.user_deletions USING btree (email_hash);

-- Name: index_user_emails_on_conversation_id; Type: INDEX

CREATE INDEX index_user_emails_on_conversation_id ON public.user_emails USING btree (conversation_id);

-- Name: index_user_emails_on_digest_run_id; Type: INDEX

CREATE INDEX index_user_emails_on_digest_run_id ON public.user_emails USING btree (digest_run_id);

-- Name: index_user_emails_on_digest_run_id_and_user_id; Type: INDEX

CREATE UNIQUE INDEX index_user_emails_on_digest_run_id_and_user_id ON public.user_emails USING btree (digest_run_id, user_id) WHERE (digest_run_id IS NOT NULL);

-- Name: index_user_emails_on_edited_by_id; Type: INDEX

CREATE INDEX index_user_emails_on_edited_by_id ON public.user_emails USING btree (edited_by_id);

-- Name: index_user_emails_on_email_type; Type: INDEX

CREATE INDEX index_user_emails_on_email_type ON public.user_emails USING btree (email_type);

-- Name: index_user_emails_on_event_email_run_id; Type: INDEX

CREATE INDEX index_user_emails_on_event_email_run_id ON public.user_emails USING btree (event_email_run_id);

-- Name: index_user_emails_on_event_invitation_id; Type: INDEX

CREATE INDEX index_user_emails_on_event_invitation_id ON public.user_emails USING btree (event_invitation_id);

-- Name: index_user_emails_on_failed_stage; Type: INDEX

CREATE INDEX index_user_emails_on_failed_stage ON public.user_emails USING btree (failed_stage) WHERE ((status)::text = 'failed'::text);

-- Name: index_user_emails_on_generic_email_run_id; Type: INDEX

CREATE INDEX index_user_emails_on_generic_email_run_id ON public.user_emails USING btree (generic_email_run_id);

-- Name: index_user_emails_on_reminder_for_email_id; Type: INDEX

CREATE INDEX index_user_emails_on_reminder_for_email_id ON public.user_emails USING btree (reminder_for_email_id);

-- Name: index_user_emails_on_reply_token; Type: INDEX

CREATE UNIQUE INDEX index_user_emails_on_reply_token ON public.user_emails USING btree (reply_token) WHERE (reply_token IS NOT NULL);

-- Name: index_user_emails_on_sent_by_id; Type: INDEX

CREATE INDEX index_user_emails_on_sent_by_id ON public.user_emails USING btree (sent_by_id);

-- Name: index_user_emails_on_sent_message_id; Type: INDEX

CREATE INDEX index_user_emails_on_sent_message_id ON public.user_emails USING btree (sent_message_id) WHERE (sent_message_id IS NOT NULL);

-- Name: index_user_emails_on_user_id; Type: INDEX

CREATE INDEX index_user_emails_on_user_id ON public.user_emails USING btree (user_id);

-- Name: index_user_emails_on_user_id_and_email_type_and_outreach_step; Type: INDEX

CREATE INDEX index_user_emails_on_user_id_and_email_type_and_outreach_step ON public.user_emails USING btree (user_id, email_type, outreach_step);

-- Name: index_user_emails_on_user_status_sent; Type: INDEX

CREATE INDEX index_user_emails_on_user_status_sent ON public.user_emails USING btree (user_id, status, sent_at DESC);

-- Name: index_user_emails_unique_active_draft_per_reply; Type: INDEX

CREATE UNIQUE INDEX index_user_emails_unique_active_draft_per_reply ON public.user_emails USING btree (in_response_to_reply_id) WHERE ((in_response_to_reply_id IS NOT NULL) AND ((status)::text <> ALL ((ARRAY['sent'::character varying, 'bounced'::character varying])::text[])));

-- Name: index_user_emails_unique_active_reminder_per_email; Type: INDEX

CREATE UNIQUE INDEX index_user_emails_unique_active_reminder_per_email ON public.user_emails USING btree (reminder_for_email_id) WHERE ((reminder_for_email_id IS NOT NULL) AND ((status)::text <> ALL ((ARRAY['sent'::character varying, 'bounced'::character varying])::text[])));

-- Name: index_user_memories_on_channel_id; Type: INDEX

CREATE INDEX index_user_memories_on_channel_id ON public.user_memories USING btree (channel_id);

-- Name: index_user_memories_on_embedding; Type: INDEX

CREATE INDEX index_user_memories_on_embedding ON public.user_memories USING hnsw (embedding public.vector_cosine_ops);

-- Name: index_user_memories_on_user_id; Type: INDEX

CREATE INDEX index_user_memories_on_user_id ON public.user_memories USING btree (user_id);

-- Name: index_user_memories_on_user_id_and_category; Type: INDEX

CREATE INDEX index_user_memories_on_user_id_and_category ON public.user_memories USING btree (user_id, category);

-- Name: index_user_memories_on_user_id_and_channel_id; Type: INDEX

CREATE INDEX index_user_memories_on_user_id_and_channel_id ON public.user_memories USING btree (user_id, channel_id);

-- Name: index_user_memories_on_user_id_and_memory_type; Type: INDEX

CREATE INDEX index_user_memories_on_user_id_and_memory_type ON public.user_memories USING btree (user_id, memory_type);

-- Name: index_user_memories_on_user_id_and_superseded; Type: INDEX

CREATE INDEX index_user_memories_on_user_id_and_superseded ON public.user_memories USING btree (user_id, superseded);

-- Name: index_user_notes_on_author_id; Type: INDEX

CREATE INDEX index_user_notes_on_author_id ON public.user_notes USING btree (author_id);

-- Name: index_user_notes_on_user_id; Type: INDEX

CREATE INDEX index_user_notes_on_user_id ON public.user_notes USING btree (user_id);

-- Name: index_user_notes_on_user_id_and_created_at; Type: INDEX

CREATE INDEX index_user_notes_on_user_id_and_created_at ON public.user_notes USING btree (user_id, created_at);

-- Name: index_user_organization_matches_on_organization_id; Type: INDEX

CREATE INDEX index_user_organization_matches_on_organization_id ON public.user_organization_matches USING btree (organization_id);

-- Name: index_user_organization_matches_on_user_id; Type: INDEX

CREATE INDEX index_user_organization_matches_on_user_id ON public.user_organization_matches USING btree (user_id);

-- Name: index_user_organization_matches_on_user_id_and_match_score; Type: INDEX

CREATE INDEX index_user_organization_matches_on_user_id_and_match_score ON public.user_organization_matches USING btree (user_id, match_score);

-- Name: index_user_organization_matches_on_user_id_and_organization_id; Type: INDEX

CREATE UNIQUE INDEX index_user_organization_matches_on_user_id_and_organization_id ON public.user_organization_matches USING btree (user_id, organization_id);

-- Name: index_user_organization_matches_on_user_id_and_status; Type: INDEX

CREATE INDEX index_user_organization_matches_on_user_id_and_status ON public.user_organization_matches USING btree (user_id, status);

-- Name: index_user_political_profiles_on_user_id; Type: INDEX

CREATE UNIQUE INDEX index_user_political_profiles_on_user_id ON public.user_political_profiles USING btree (user_id);

-- Name: index_user_replies_on_conversation_id; Type: INDEX

CREATE INDEX index_user_replies_on_conversation_id ON public.user_replies USING btree (conversation_id);

-- Name: index_user_replies_on_inbox_status_and_conversation_id; Type: INDEX

CREATE INDEX index_user_replies_on_inbox_status_and_conversation_id ON public.user_replies USING btree (inbox_status, conversation_id);

-- Name: index_user_replies_on_inbox_status_and_created_at; Type: INDEX

CREATE INDEX index_user_replies_on_inbox_status_and_created_at ON public.user_replies USING btree (inbox_status, created_at DESC);

-- Name: index_user_replies_on_message_id; Type: INDEX

CREATE UNIQUE INDEX index_user_replies_on_message_id ON public.user_replies USING btree (message_id);

-- Name: index_user_replies_on_resend_email_id; Type: INDEX

CREATE UNIQUE INDEX index_user_replies_on_resend_email_id ON public.user_replies USING btree (resend_email_id) WHERE (resend_email_id IS NOT NULL);

-- Name: index_user_replies_on_user_email_id; Type: INDEX

CREATE INDEX index_user_replies_on_user_email_id ON public.user_replies USING btree (user_email_id);

-- Name: index_user_replies_on_user_id; Type: INDEX

CREATE INDEX index_user_replies_on_user_id ON public.user_replies USING btree (user_id);

-- Name: index_users_on_blocked; Type: INDEX

CREATE INDEX index_users_on_blocked ON public.users USING btree (blocked_at) WHERE (blocked_at IS NOT NULL);

-- Name: index_users_on_canonical_email; Type: INDEX

CREATE UNIQUE INDEX index_users_on_canonical_email ON public.users USING btree (canonical_email) WHERE ((blocked_at IS NULL) AND (merged_at IS NULL));

-- Name: index_users_on_email_address; Type: INDEX

CREATE UNIQUE INDEX index_users_on_email_address ON public.users USING btree (email_address);

-- Name: index_users_on_last_sign_in_ip; Type: INDEX

CREATE INDEX index_users_on_last_sign_in_ip ON public.users USING btree (last_sign_in_ip);

-- Name: index_users_on_merged_into_id; Type: INDEX

CREATE INDEX index_users_on_merged_into_id ON public.users USING btree (merged_into_id);

-- Name: index_users_on_ocd_ids; Type: INDEX

CREATE INDEX index_users_on_ocd_ids ON public.users USING gin (ocd_ids);

-- Name: index_users_on_primary_district_type_and_primary_district_code; Type: INDEX

CREATE INDEX index_users_on_primary_district_type_and_primary_district_code ON public.users USING btree (primary_district_type, primary_district_code);

-- Name: index_users_on_profile_embedding; Type: INDEX

CREATE INDEX index_users_on_profile_embedding ON public.users USING hnsw (profile_embedding public.vector_cosine_ops);

-- Name: index_users_on_provider_and_uid; Type: INDEX

CREATE UNIQUE INDEX index_users_on_provider_and_uid ON public.users USING btree (provider, uid) WHERE ((provider IS NOT NULL) AND (uid IS NOT NULL));

-- Name: index_users_on_registration_ip; Type: INDEX

CREATE INDEX index_users_on_registration_ip ON public.users USING btree (registration_ip);

-- Name: index_versions_on_item_type_and_item_id; Type: INDEX

CREATE INDEX index_versions_on_item_type_and_item_id ON public.versions USING btree (item_type, item_id);

-- Name: index_video_gen_sources_on_content_media_id; Type: INDEX

CREATE INDEX index_video_gen_sources_on_content_media_id ON public.video_gen_sources USING btree (content_media_id);

-- Name: index_video_gen_sources_on_content_source_id; Type: INDEX

CREATE INDEX index_video_gen_sources_on_content_source_id ON public.video_gen_sources USING btree (content_source_id);

-- Name: index_video_gen_sources_on_video_gen_id; Type: INDEX

CREATE INDEX index_video_gen_sources_on_video_gen_id ON public.video_gen_sources USING btree (video_gen_id);

-- Name: index_video_gens_on_created_by_id; Type: INDEX

CREATE INDEX index_video_gens_on_created_by_id ON public.video_gens USING btree (created_by_id);

-- Name: index_video_gens_on_mosaic_run_id; Type: INDEX

CREATE UNIQUE INDEX index_video_gens_on_mosaic_run_id ON public.video_gens USING btree (mosaic_run_id) WHERE (mosaic_run_id IS NOT NULL);

-- Name: index_video_gens_on_post_id; Type: INDEX

CREATE INDEX index_video_gens_on_post_id ON public.video_gens USING btree (post_id);

-- Name: index_video_gens_on_reviewed_by_id; Type: INDEX

CREATE INDEX index_video_gens_on_reviewed_by_id ON public.video_gens USING btree (reviewed_by_id);

-- Name: index_video_gens_on_status; Type: INDEX

CREATE INDEX index_video_gens_on_status ON public.video_gens USING btree (status);

-- Name: index_video_gens_on_x_post_id_unique; Type: INDEX

CREATE UNIQUE INDEX index_video_gens_on_x_post_id_unique ON public.video_gens USING btree (x_post_id) WHERE (x_post_id IS NOT NULL);

-- Name: index_voice_lab_runs_on_content_bundle_id; Type: INDEX

CREATE INDEX index_voice_lab_runs_on_content_bundle_id ON public.voice_lab_runs USING btree (content_bundle_id);

-- Name: index_voice_lab_runs_on_run_type; Type: INDEX

CREATE INDEX index_voice_lab_runs_on_run_type ON public.voice_lab_runs USING btree (run_type);

-- Name: index_voice_lab_runs_on_status; Type: INDEX

CREATE INDEX index_voice_lab_runs_on_status ON public.voice_lab_runs USING btree (status);

-- Name: index_voice_lab_runs_on_target_user_id; Type: INDEX

CREATE INDEX index_voice_lab_runs_on_target_user_id ON public.voice_lab_runs USING btree (target_user_id);

-- Name: index_voice_lab_runs_on_user_id; Type: INDEX

CREATE INDEX index_voice_lab_runs_on_user_id ON public.voice_lab_runs USING btree (user_id);

-- Name: index_voice_lab_runs_on_writing_context_id; Type: INDEX

CREATE INDEX index_voice_lab_runs_on_writing_context_id ON public.voice_lab_runs USING btree (writing_context_id);

-- Name: index_voice_lab_runs_on_writing_voice_id; Type: INDEX

CREATE INDEX index_voice_lab_runs_on_writing_voice_id ON public.voice_lab_runs USING btree (writing_voice_id);

-- Name: index_voice_lab_runs_on_writing_voice_id_and_created_at; Type: INDEX

CREATE INDEX index_voice_lab_runs_on_writing_voice_id_and_created_at ON public.voice_lab_runs USING btree (writing_voice_id, created_at);

-- Name: index_writers_on_canonical_name; Type: INDEX

CREATE UNIQUE INDEX index_writers_on_canonical_name ON public.writers USING btree (canonical_name);

-- Name: index_writers_on_publication_id; Type: INDEX

CREATE INDEX index_writers_on_publication_id ON public.writers USING btree (publication_id);

-- Name: index_writers_on_slug; Type: INDEX

CREATE UNIQUE INDEX index_writers_on_slug ON public.writers USING btree (slug);

-- Name: index_writing_contexts_on_cloned_from_id; Type: INDEX

CREATE INDEX index_writing_contexts_on_cloned_from_id ON public.writing_contexts USING btree (cloned_from_id);

-- Name: index_writing_contexts_on_slug; Type: INDEX

CREATE UNIQUE INDEX index_writing_contexts_on_slug ON public.writing_contexts USING btree (slug);

-- Name: index_writing_contexts_on_user_id; Type: INDEX

CREATE INDEX index_writing_contexts_on_user_id ON public.writing_contexts USING btree (user_id);

-- Name: index_writing_contexts_on_user_id_and_is_global; Type: INDEX

CREATE INDEX index_writing_contexts_on_user_id_and_is_global ON public.writing_contexts USING btree (user_id, is_global);

-- Name: index_writing_contexts_on_writing_voice_id; Type: INDEX

CREATE INDEX index_writing_contexts_on_writing_voice_id ON public.writing_contexts USING btree (writing_voice_id);

-- Name: index_writing_voices_on_extraction_bundle_id; Type: INDEX

CREATE INDEX index_writing_voices_on_extraction_bundle_id ON public.writing_voices USING btree (extraction_bundle_id);

-- Name: index_writing_voices_on_user_id; Type: INDEX

CREATE INDEX index_writing_voices_on_user_id ON public.writing_voices USING btree (user_id);

-- Name: index_writing_voices_on_user_id_and_status; Type: INDEX

CREATE INDEX index_writing_voices_on_user_id_and_status ON public.writing_voices USING btree (user_id, status);

-- Name: index_writing_voices_on_user_primary; Type: INDEX

CREATE UNIQUE INDEX index_writing_voices_on_user_primary ON public.writing_voices USING btree (user_id, is_primary) WHERE (is_primary = true);

-- Name: index_x_account_newsrooms_on_newsroom_id; Type: INDEX

CREATE INDEX index_x_account_newsrooms_on_newsroom_id ON public.x_account_newsrooms USING btree (newsroom_id);

-- Name: index_x_account_newsrooms_on_x_account_id; Type: INDEX

CREATE INDEX index_x_account_newsrooms_on_x_account_id ON public.x_account_newsrooms USING btree (x_account_id);

-- Name: index_x_account_newsrooms_on_x_account_id_and_newsroom_id; Type: INDEX

CREATE UNIQUE INDEX index_x_account_newsrooms_on_x_account_id_and_newsroom_id ON public.x_account_newsrooms USING btree (x_account_id, newsroom_id);

-- Name: index_x_accounts_on_active; Type: INDEX

CREATE INDEX index_x_accounts_on_active ON public.x_accounts USING btree (active);

-- Name: index_x_accounts_on_is_garry; Type: INDEX

CREATE INDEX index_x_accounts_on_is_garry ON public.x_accounts USING btree (is_garry);

-- Name: index_x_accounts_on_organization_id; Type: INDEX

CREATE INDEX index_x_accounts_on_organization_id ON public.x_accounts USING btree (organization_id);

-- Name: index_x_accounts_on_username; Type: INDEX

CREATE UNIQUE INDEX index_x_accounts_on_username ON public.x_accounts USING btree (username);

-- Name: index_x_accounts_on_writer_id; Type: INDEX

CREATE INDEX index_x_accounts_on_writer_id ON public.x_accounts USING btree (writer_id);

-- Name: index_x_post_ingestions_on_content_bundle_id; Type: INDEX

CREATE INDEX index_x_post_ingestions_on_content_bundle_id ON public.x_post_ingestions USING btree (content_bundle_id);

-- Name: index_x_post_ingestions_on_content_source_id; Type: INDEX

CREATE INDEX index_x_post_ingestions_on_content_source_id ON public.x_post_ingestions USING btree (content_source_id);

-- Name: index_x_post_ingestions_on_newsroom_id; Type: INDEX

CREATE INDEX index_x_post_ingestions_on_newsroom_id ON public.x_post_ingestions USING btree (newsroom_id);

-- Name: index_x_post_ingestions_on_post_id; Type: INDEX

CREATE INDEX index_x_post_ingestions_on_post_id ON public.x_post_ingestions USING btree (post_id);

-- Name: index_x_post_ingestions_on_processing_step; Type: INDEX

CREATE INDEX index_x_post_ingestions_on_processing_step ON public.x_post_ingestions USING btree (processing_step);

-- Name: index_x_post_ingestions_on_x_post_id; Type: INDEX

CREATE INDEX index_x_post_ingestions_on_x_post_id ON public.x_post_ingestions USING btree (x_post_id);

-- Name: index_x_post_ingestions_on_x_post_id_and_newsroom_id; Type: INDEX

CREATE UNIQUE INDEX index_x_post_ingestions_on_x_post_id_and_newsroom_id ON public.x_post_ingestions USING btree (x_post_id, newsroom_id);

-- Name: index_x_posts_on_author_username_and_tweeted_at; Type: INDEX

CREATE INDEX index_x_posts_on_author_username_and_tweeted_at ON public.x_posts USING btree (author_username, tweeted_at);

-- Name: index_x_posts_on_channel_id; Type: INDEX

CREATE INDEX index_x_posts_on_channel_id ON public.x_posts USING btree (channel_id);

-- Name: index_x_posts_on_content_bundle_id; Type: INDEX

CREATE INDEX index_x_posts_on_content_bundle_id ON public.x_posts USING btree (content_bundle_id);

-- Name: index_x_posts_on_content_source_id; Type: INDEX

CREATE INDEX index_x_posts_on_content_source_id ON public.x_posts USING btree (content_source_id);

-- Name: index_x_posts_on_conversation_id; Type: INDEX

CREATE INDEX index_x_posts_on_conversation_id ON public.x_posts USING btree (conversation_id);

-- Name: index_x_posts_on_degraded_reason; Type: INDEX

CREATE INDEX index_x_posts_on_degraded_reason ON public.x_posts USING btree (degraded_reason);

-- Name: index_x_posts_on_in_reply_to_id; Type: INDEX

CREATE INDEX index_x_posts_on_in_reply_to_id ON public.x_posts USING btree (in_reply_to_id);

-- Name: index_x_posts_on_post_id; Type: INDEX

CREATE INDEX index_x_posts_on_post_id ON public.x_posts USING btree (post_id);

-- Name: index_x_posts_on_processing_attempted_at; Type: INDEX

CREATE INDEX index_x_posts_on_processing_attempted_at ON public.x_posts USING btree (processing_attempted_at);

-- Name: index_x_posts_on_processing_step; Type: INDEX

CREATE INDEX index_x_posts_on_processing_step ON public.x_posts USING btree (processing_step);

-- Name: index_x_posts_on_quoted_id; Type: INDEX

CREATE INDEX index_x_posts_on_quoted_id ON public.x_posts USING btree (quoted_id);

-- Name: index_x_posts_on_reposted_id; Type: INDEX

CREATE INDEX index_x_posts_on_reposted_id ON public.x_posts USING btree (reposted_id);

-- Name: index_x_posts_on_tweet_id; Type: INDEX

CREATE UNIQUE INDEX index_x_posts_on_tweet_id ON public.x_posts USING btree (tweet_id);

-- Name: index_x_posts_on_x_account_id; Type: INDEX

CREATE INDEX index_x_posts_on_x_account_id ON public.x_posts USING btree (x_account_id);

-- Name: index_x_posts_on_x_account_id_and_tweeted_at; Type: INDEX

CREATE INDEX index_x_posts_on_x_account_id_and_tweeted_at ON public.x_posts USING btree (x_account_id, tweeted_at);

-- Name: index_x_threads_on_created_by_id; Type: INDEX

CREATE INDEX index_x_threads_on_created_by_id ON public.x_threads USING btree (created_by_id);

-- Name: index_x_threads_on_newsroom_id; Type: INDEX

CREATE INDEX index_x_threads_on_newsroom_id ON public.x_threads USING btree (newsroom_id);

-- Name: index_x_threads_on_post_id; Type: INDEX

CREATE INDEX index_x_threads_on_post_id ON public.x_threads USING btree (post_id);

-- Name: index_x_threads_on_post_id_and_target_account; Type: INDEX

CREATE INDEX index_x_threads_on_post_id_and_target_account ON public.x_threads USING btree (post_id, target_account);

-- Name: index_x_threads_on_posted_by_id; Type: INDEX

CREATE INDEX index_x_threads_on_posted_by_id ON public.x_threads USING btree (posted_by_id);

-- Name: index_x_threads_on_status; Type: INDEX

CREATE INDEX index_x_threads_on_status ON public.x_threads USING btree (status);

-- Name: index_x_threads_on_status_and_scheduled_at; Type: INDEX

CREATE INDEX index_x_threads_on_status_and_scheduled_at ON public.x_threads USING btree (status, scheduled_at);

-- Name: index_x_threads_on_writing_voice_id; Type: INDEX

CREATE INDEX index_x_threads_on_writing_voice_id ON public.x_threads USING btree (writing_voice_id);

-- Name: content_sources content_sources_search_vector_update; Type: TRIGGER

CREATE TRIGGER content_sources_search_vector_update BEFORE INSERT OR UPDATE OF title, generated_summary ON public.content_sources FOR EACH ROW EXECUTE FUNCTION public.content_sources_search_vector_trigger();

-- Name: posts posts_search_vector_update; Type: TRIGGER

CREATE TRIGGER posts_search_vector_update BEFORE INSERT OR UPDATE OF title, subtitle, structured_content ON public.posts FOR EACH ROW EXECUTE FUNCTION public.posts_search_vector_trigger();

-- Name: permaslugs fk_rails_00e924637c; Type: FK CONSTRAINT

ALTER TABLE ONLY public.permaslugs
    ADD CONSTRAINT fk_rails_00e924637c FOREIGN KEY (post_id) REFERENCES public.posts(id);

-- Name: posts fk_rails_0181bc0e5c; Type: FK CONSTRAINT

ALTER TABLE ONLY public.posts
    ADD CONSTRAINT fk_rails_0181bc0e5c FOREIGN KEY (featured_content_media_id) REFERENCES public.content_media(id);

-- Name: candidacies fk_rails_01a916123b; Type: FK CONSTRAINT

ALTER TABLE ONLY public.candidacies
    ADD CONSTRAINT fk_rails_01a916123b FOREIGN KEY (person_id) REFERENCES public.people(id);

-- Name: link_clicks fk_rails_029e05d192; Type: FK CONSTRAINT

ALTER TABLE ONLY public.link_clicks
    ADD CONSTRAINT fk_rails_029e05d192 FOREIGN KEY (short_link_id) REFERENCES public.short_links(id);

-- Name: voice_lab_runs fk_rails_02d46334d4; Type: FK CONSTRAINT

ALTER TABLE ONLY public.voice_lab_runs
    ADD CONSTRAINT fk_rails_02d46334d4 FOREIGN KEY (target_user_id) REFERENCES public.users(id);

-- Name: action_group_memberships fk_rails_0307dc9595; Type: FK CONSTRAINT

ALTER TABLE ONLY public.action_group_memberships
    ADD CONSTRAINT fk_rails_0307dc9595 FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: content_bundles fk_rails_03127289d0; Type: FK CONSTRAINT

ALTER TABLE ONLY public.content_bundles
    ADD CONSTRAINT fk_rails_03127289d0 FOREIGN KEY (newsroom_id) REFERENCES public.newsrooms(id);

-- Name: x_posts fk_rails_031c9f1f2c; Type: FK CONSTRAINT

ALTER TABLE ONLY public.x_posts
    ADD CONSTRAINT fk_rails_031c9f1f2c FOREIGN KEY (in_reply_to_id) REFERENCES public.x_posts(id);

-- Name: comments fk_rails_03de2dc08c; Type: FK CONSTRAINT

ALTER TABLE ONLY public.comments
    ADD CONSTRAINT fk_rails_03de2dc08c FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: article_crawls fk_rails_04587f8995; Type: FK CONSTRAINT

ALTER TABLE ONLY public.article_crawls
    ADD CONSTRAINT fk_rails_04587f8995 FOREIGN KEY (crawl_run_id) REFERENCES public.crawl_runs(id);

-- Name: action_group_memberships fk_rails_04c468dbee; Type: FK CONSTRAINT

ALTER TABLE ONLY public.action_group_memberships
    ADD CONSTRAINT fk_rails_04c468dbee FOREIGN KEY (action_group_id) REFERENCES public.action_groups(id);

-- Name: posts fk_rails_04d13ef8c7; Type: FK CONSTRAINT

ALTER TABLE ONLY public.posts
    ADD CONSTRAINT fk_rails_04d13ef8c7 FOREIGN KEY (author_id) REFERENCES public.users(id);

-- Name: action_group_suggestions fk_rails_0656c8fae7; Type: FK CONSTRAINT

ALTER TABLE ONLY public.action_group_suggestions
    ADD CONSTRAINT fk_rails_0656c8fae7 FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: device_sightings fk_rails_070b7879eb; Type: FK CONSTRAINT

ALTER TABLE ONLY public.device_sightings
    ADD CONSTRAINT fk_rails_070b7879eb FOREIGN KEY (device_fingerprint_id) REFERENCES public.device_fingerprints(id);

-- Name: event_meeting_emails fk_rails_0985c6f299; Type: FK CONSTRAINT

ALTER TABLE ONLY public.event_meeting_emails
    ADD CONSTRAINT fk_rails_0985c6f299 FOREIGN KEY (event_meeting_group_id) REFERENCES public.event_meeting_groups(id);

-- Name: x_post_ingestions fk_rails_09aae8f87e; Type: FK CONSTRAINT

ALTER TABLE ONLY public.x_post_ingestions
    ADD CONSTRAINT fk_rails_09aae8f87e FOREIGN KEY (content_source_id) REFERENCES public.content_sources(id);

-- Name: user_emails fk_rails_09afe22b4d; Type: FK CONSTRAINT

ALTER TABLE ONLY public.user_emails
    ADD CONSTRAINT fk_rails_09afe22b4d FOREIGN KEY (sent_by_id) REFERENCES public.users(id);

-- Name: x_threads fk_rails_0a289097a8; Type: FK CONSTRAINT

ALTER TABLE ONLY public.x_threads
    ADD CONSTRAINT fk_rails_0a289097a8 FOREIGN KEY (created_by_id) REFERENCES public.users(id);

-- Name: meetings fk_rails_0b57aebb61; Type: FK CONSTRAINT

ALTER TABLE ONLY public.meetings
    ADD CONSTRAINT fk_rails_0b57aebb61 FOREIGN KEY (content_source_id) REFERENCES public.content_sources(id);

-- Name: posts fk_rails_0bef75fa87; Type: FK CONSTRAINT

ALTER TABLE ONLY public.posts
    ADD CONSTRAINT fk_rails_0bef75fa87 FOREIGN KEY (article_idea_id) REFERENCES public.article_ideas(id);

-- Name: content_bundles fk_rails_0d8374604f; Type: FK CONSTRAINT

ALTER TABLE ONLY public.content_bundles
    ADD CONSTRAINT fk_rails_0d8374604f FOREIGN KEY (ingesting_x_account_id) REFERENCES public.x_accounts(id);

-- Name: device_sightings fk_rails_0e68d08151; Type: FK CONSTRAINT

ALTER TABLE ONLY public.device_sightings
    ADD CONSTRAINT fk_rails_0e68d08151 FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: x_posts fk_rails_1069cc1479; Type: FK CONSTRAINT

ALTER TABLE ONLY public.x_posts
    ADD CONSTRAINT fk_rails_1069cc1479 FOREIGN KEY (channel_id) REFERENCES public.channels(id) ON DELETE SET NULL;

-- Name: districts fk_rails_10b0286cb8; Type: FK CONSTRAINT

ALTER TABLE ONLY public.districts
    ADD CONSTRAINT fk_rails_10b0286cb8 FOREIGN KEY (jurisdiction_id) REFERENCES public.jurisdictions(id);

-- Name: enrichment_runs fk_rails_115e0b0356; Type: FK CONSTRAINT

ALTER TABLE ONLY public.enrichment_runs
    ADD CONSTRAINT fk_rails_115e0b0356 FOREIGN KEY (election_id) REFERENCES public.elections(id);

-- Name: x_post_ingestions fk_rails_11ee5a88c8; Type: FK CONSTRAINT

ALTER TABLE ONLY public.x_post_ingestions
    ADD CONSTRAINT fk_rails_11ee5a88c8 FOREIGN KEY (post_id) REFERENCES public.posts(id);

-- Name: article_ideas fk_rails_12a4f70ccd; Type: FK CONSTRAINT

ALTER TABLE ONLY public.article_ideas
    ADD CONSTRAINT fk_rails_12a4f70ccd FOREIGN KEY (post_id) REFERENCES public.posts(id) ON DELETE SET NULL;

-- Name: user_emails fk_rails_13577a6f69; Type: FK CONSTRAINT

ALTER TABLE ONLY public.user_emails
    ADD CONSTRAINT fk_rails_13577a6f69 FOREIGN KEY (generic_email_run_id) REFERENCES public.generic_email_runs(id);

-- Name: action_group_topics fk_rails_13f05f7ae6; Type: FK CONSTRAINT

ALTER TABLE ONLY public.action_group_topics
    ADD CONSTRAINT fk_rails_13f05f7ae6 FOREIGN KEY (action_group_id) REFERENCES public.action_groups(id);

-- Name: article_entity_mentions fk_rails_142a0819b2; Type: FK CONSTRAINT

ALTER TABLE ONLY public.article_entity_mentions
    ADD CONSTRAINT fk_rails_142a0819b2 FOREIGN KEY (entity_id) REFERENCES public.entities(id);

-- Name: writing_contexts fk_rails_14c796558b; Type: FK CONSTRAINT

ALTER TABLE ONLY public.writing_contexts
    ADD CONSTRAINT fk_rails_14c796558b FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: user_emails fk_rails_164a616cfb; Type: FK CONSTRAINT

ALTER TABLE ONLY public.user_emails
    ADD CONSTRAINT fk_rails_164a616cfb FOREIGN KEY (conversation_id) REFERENCES public.user_emails(id);

-- Name: stories fk_rails_1652e56ed5; Type: FK CONSTRAINT

ALTER TABLE ONLY public.stories
    ADD CONSTRAINT fk_rails_1652e56ed5 FOREIGN KEY (newsroom_id) REFERENCES public.newsrooms(id);

-- Name: processing_runs fk_rails_185eb3110c; Type: FK CONSTRAINT

ALTER TABLE ONLY public.processing_runs
    ADD CONSTRAINT fk_rails_185eb3110c FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: meeting_broadcasts fk_rails_19045198b3; Type: FK CONSTRAINT

ALTER TABLE ONLY public.meeting_broadcasts
    ADD CONSTRAINT fk_rails_19045198b3 FOREIGN KEY (meeting_id) REFERENCES public.meetings(id);

-- Name: post_bundle_associations fk_rails_1996a63644; Type: FK CONSTRAINT

ALTER TABLE ONLY public.post_bundle_associations
    ADD CONSTRAINT fk_rails_1996a63644 FOREIGN KEY (content_bundle_id) REFERENCES public.content_bundles(id);

-- Name: bookmark_folders fk_rails_19caa7332f; Type: FK CONSTRAINT

ALTER TABLE ONLY public.bookmark_folders
    ADD CONSTRAINT fk_rails_19caa7332f FOREIGN KEY (created_by_id) REFERENCES public.users(id);

-- Name: story_channels fk_rails_1a65bed0c6; Type: FK CONSTRAINT

ALTER TABLE ONLY public.story_channels
    ADD CONSTRAINT fk_rails_1a65bed0c6 FOREIGN KEY (story_id) REFERENCES public.stories(id);

-- Name: admin_audit_events fk_rails_1b9f64c4cc; Type: FK CONSTRAINT

ALTER TABLE ONLY public.admin_audit_events
    ADD CONSTRAINT fk_rails_1b9f64c4cc FOREIGN KEY (admin_user_id) REFERENCES public.users(id);

-- Name: bundle_merge_groups fk_rails_1dfd9417e8; Type: FK CONSTRAINT

ALTER TABLE ONLY public.bundle_merge_groups
    ADD CONSTRAINT fk_rails_1dfd9417e8 FOREIGN KEY (merged_by_id) REFERENCES public.users(id);

-- Name: meeting_events fk_rails_1f567ae28e; Type: FK CONSTRAINT

ALTER TABLE ONLY public.meeting_events
    ADD CONSTRAINT fk_rails_1f567ae28e FOREIGN KEY (meeting_agenda_item_id) REFERENCES public.meeting_agenda_items(id);

-- Name: incumbents fk_rails_2284251647; Type: FK CONSTRAINT

ALTER TABLE ONLY public.incumbents
    ADD CONSTRAINT fk_rails_2284251647 FOREIGN KEY (person_id) REFERENCES public.people(id);

-- Name: candidacies fk_rails_22bde68d1f; Type: FK CONSTRAINT

ALTER TABLE ONLY public.candidacies
    ADD CONSTRAINT fk_rails_22bde68d1f FOREIGN KEY (enrichment_run_id) REFERENCES public.enrichment_runs(id);

-- Name: award_votes fk_rails_238cd30094; Type: FK CONSTRAINT

ALTER TABLE ONLY public.award_votes
    ADD CONSTRAINT fk_rails_238cd30094 FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: email_events fk_rails_23e270027b; Type: FK CONSTRAINT

ALTER TABLE ONLY public.email_events
    ADD CONSTRAINT fk_rails_23e270027b FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: bundle_merge_candidates fk_rails_247df1368c; Type: FK CONSTRAINT

ALTER TABLE ONLY public.bundle_merge_candidates
    ADD CONSTRAINT fk_rails_247df1368c FOREIGN KEY (bundle_merge_group_id) REFERENCES public.bundle_merge_groups(id);

-- Name: post_notes fk_rails_24ea1bced5; Type: FK CONSTRAINT

ALTER TABLE ONLY public.post_notes
    ADD CONSTRAINT fk_rails_24ea1bced5 FOREIGN KEY (resolved_by_id) REFERENCES public.users(id);

-- Name: news_scans fk_rails_2836444518; Type: FK CONSTRAINT

ALTER TABLE ONLY public.news_scans
    ADD CONSTRAINT fk_rails_2836444518 FOREIGN KEY (story_id) REFERENCES public.stories(id);

-- Name: x_account_newsrooms fk_rails_289df947e2; Type: FK CONSTRAINT

ALTER TABLE ONLY public.x_account_newsrooms
    ADD CONSTRAINT fk_rails_289df947e2 FOREIGN KEY (x_account_id) REFERENCES public.x_accounts(id);

-- Name: incumbents fk_rails_29a7079de7; Type: FK CONSTRAINT

ALTER TABLE ONLY public.incumbents
    ADD CONSTRAINT fk_rails_29a7079de7 FOREIGN KEY (district_id) REFERENCES public.districts(id);

-- Name: x_accounts fk_rails_2c08fa28d5; Type: FK CONSTRAINT

ALTER TABLE ONLY public.x_accounts
    ADD CONSTRAINT fk_rails_2c08fa28d5 FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

-- Name: crawl_runs fk_rails_2c17ca4175; Type: FK CONSTRAINT

ALTER TABLE ONLY public.crawl_runs
    ADD CONSTRAINT fk_rails_2c17ca4175 FOREIGN KEY (publication_id) REFERENCES public.publications(id);

-- Name: comment_subscriptions fk_rails_2ccaecbb0a; Type: FK CONSTRAINT

ALTER TABLE ONLY public.comment_subscriptions
    ADD CONSTRAINT fk_rails_2ccaecbb0a FOREIGN KEY (post_id) REFERENCES public.posts(id);

-- Name: candidacies fk_rails_2ef571e910; Type: FK CONSTRAINT

ALTER TABLE ONLY public.candidacies
    ADD CONSTRAINT fk_rails_2ef571e910 FOREIGN KEY (race_id) REFERENCES public.races(id);

-- Name: user_memories fk_rails_2f8a6463da; Type: FK CONSTRAINT

ALTER TABLE ONLY public.user_memories
    ADD CONSTRAINT fk_rails_2f8a6463da FOREIGN KEY (channel_id) REFERENCES public.channels(id) ON DELETE SET NULL;

-- Name: comments fk_rails_2fd19c0db7; Type: FK CONSTRAINT

ALTER TABLE ONLY public.comments
    ADD CONSTRAINT fk_rails_2fd19c0db7 FOREIGN KEY (post_id) REFERENCES public.posts(id);

-- Name: comments fk_rails_31554e7034; Type: FK CONSTRAINT

ALTER TABLE ONLY public.comments
    ADD CONSTRAINT fk_rails_31554e7034 FOREIGN KEY (parent_id) REFERENCES public.comments(id);

-- Name: race_change_alerts fk_rails_321442452c; Type: FK CONSTRAINT

ALTER TABLE ONLY public.race_change_alerts
    ADD CONSTRAINT fk_rails_321442452c FOREIGN KEY (race_id) REFERENCES public.races(id);

-- Name: meetings fk_rails_32288ad645; Type: FK CONSTRAINT

ALTER TABLE ONLY public.meetings
    ADD CONSTRAINT fk_rails_32288ad645 FOREIGN KEY (transcript_content_source_id) REFERENCES public.content_sources(id);

-- Name: article_figure_mentions fk_rails_324ce0c32a; Type: FK CONSTRAINT

ALTER TABLE ONLY public.article_figure_mentions
    ADD CONSTRAINT fk_rails_324ce0c32a FOREIGN KEY (figure_id) REFERENCES public.figures(id);

-- Name: api_keys fk_rails_32c28d0dc2; Type: FK CONSTRAINT

ALTER TABLE ONLY public.api_keys
    ADD CONSTRAINT fk_rails_32c28d0dc2 FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: chat_messages fk_rails_32ca7a4872; Type: FK CONSTRAINT

ALTER TABLE ONLY public.chat_messages
    ADD CONSTRAINT fk_rails_32ca7a4872 FOREIGN KEY (chat_conversation_id) REFERENCES public.chat_conversations(id);

-- Name: oauth_access_grants fk_rails_330c32d8d9; Type: FK CONSTRAINT

ALTER TABLE ONLY public.oauth_access_grants
    ADD CONSTRAINT fk_rails_330c32d8d9 FOREIGN KEY (resource_owner_id) REFERENCES public.users(id);

-- Name: meeting_agenda_item_interests fk_rails_3413ffef42; Type: FK CONSTRAINT

ALTER TABLE ONLY public.meeting_agenda_item_interests
    ADD CONSTRAINT fk_rails_3413ffef42 FOREIGN KEY (meeting_agenda_item_id) REFERENCES public.meeting_agenda_items(id);

-- Name: link_clicks fk_rails_34570f3ccc; Type: FK CONSTRAINT

ALTER TABLE ONLY public.link_clicks
    ADD CONSTRAINT fk_rails_34570f3ccc FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: content_chunks fk_rails_34b2d57a46; Type: FK CONSTRAINT

ALTER TABLE ONLY public.content_chunks
    ADD CONSTRAINT fk_rails_34b2d57a46 FOREIGN KEY (content_media_id) REFERENCES public.content_media(id);

-- Name: email_attachments fk_rails_34b49039d1; Type: FK CONSTRAINT

ALTER TABLE ONLY public.email_attachments
    ADD CONSTRAINT fk_rails_34b49039d1 FOREIGN KEY (user_reply_id) REFERENCES public.user_replies(id);

-- Name: x_posts fk_rails_364e6002a0; Type: FK CONSTRAINT

ALTER TABLE ONLY public.x_posts
    ADD CONSTRAINT fk_rails_364e6002a0 FOREIGN KEY (content_bundle_id) REFERENCES public.content_bundles(id);

-- Name: post_authors fk_rails_36de943768; Type: FK CONSTRAINT

ALTER TABLE ONLY public.post_authors
    ADD CONSTRAINT fk_rails_36de943768 FOREIGN KEY (post_id) REFERENCES public.posts(id);

-- Name: x_posts fk_rails_374ea01a0b; Type: FK CONSTRAINT

ALTER TABLE ONLY public.x_posts
    ADD CONSTRAINT fk_rails_374ea01a0b FOREIGN KEY (quoted_id) REFERENCES public.x_posts(id);

-- Name: video_gen_sources fk_rails_379316abd7; Type: FK CONSTRAINT

ALTER TABLE ONLY public.video_gen_sources
    ADD CONSTRAINT fk_rails_379316abd7 FOREIGN KEY (video_gen_id) REFERENCES public.video_gens(id);

-- Name: award_votes fk_rails_38ed16b8e2; Type: FK CONSTRAINT

ALTER TABLE ONLY public.award_votes
    ADD CONSTRAINT fk_rails_38ed16b8e2 FOREIGN KEY (award_category_id) REFERENCES public.award_categories(id);

-- Name: publications fk_rails_39139e7f52; Type: FK CONSTRAINT

ALTER TABLE ONLY public.publications
    ADD CONSTRAINT fk_rails_39139e7f52 FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

-- Name: meeting_events fk_rails_3941bd7dda; Type: FK CONSTRAINT

ALTER TABLE ONLY public.meeting_events
    ADD CONSTRAINT fk_rails_3941bd7dda FOREIGN KEY (meeting_id) REFERENCES public.meetings(id);

-- Name: draft_comments fk_rails_39d062c66b; Type: FK CONSTRAINT

ALTER TABLE ONLY public.draft_comments
    ADD CONSTRAINT fk_rails_39d062c66b FOREIGN KEY (post_id) REFERENCES public.posts(id);

-- Name: award_categories fk_rails_3a2be1aaf0; Type: FK CONSTRAINT

ALTER TABLE ONLY public.award_categories
    ADD CONSTRAINT fk_rails_3a2be1aaf0 FOREIGN KEY (award_id) REFERENCES public.awards(id);

-- Name: publication_insights fk_rails_3bc2ce27eb; Type: FK CONSTRAINT

ALTER TABLE ONLY public.publication_insights
    ADD CONSTRAINT fk_rails_3bc2ce27eb FOREIGN KEY (publication_id) REFERENCES public.publications(id);

-- Name: voice_lab_runs fk_rails_3c0adf8cf7; Type: FK CONSTRAINT

ALTER TABLE ONLY public.voice_lab_runs
    ADD CONSTRAINT fk_rails_3c0adf8cf7 FOREIGN KEY (writing_voice_id) REFERENCES public.writing_voices(id);

-- Name: content_sources fk_rails_3e8a661022; Type: FK CONSTRAINT

ALTER TABLE ONLY public.content_sources
    ADD CONSTRAINT fk_rails_3e8a661022 FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

-- Name: civic_alerts fk_rails_3fa0c558ed; Type: FK CONSTRAINT

ALTER TABLE ONLY public.civic_alerts
    ADD CONSTRAINT fk_rails_3fa0c558ed FOREIGN KEY (meeting_agenda_item_id) REFERENCES public.meeting_agenda_items(id);

-- Name: meeting_vote_tallies fk_rails_40bfaa37db; Type: FK CONSTRAINT

ALTER TABLE ONLY public.meeting_vote_tallies
    ADD CONSTRAINT fk_rails_40bfaa37db FOREIGN KEY (meeting_event_id) REFERENCES public.meeting_events(id);

-- Name: block_list_matches fk_rails_40e4fa7b0a; Type: FK CONSTRAINT

ALTER TABLE ONLY public.block_list_matches
    ADD CONSTRAINT fk_rails_40e4fa7b0a FOREIGN KEY (blocked_account_id) REFERENCES public.blocked_accounts(id);

-- Name: article_views fk_rails_40ea717882; Type: FK CONSTRAINT

ALTER TABLE ONLY public.article_views
    ADD CONSTRAINT fk_rails_40ea717882 FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: newsrooms fk_rails_4283888e03; Type: FK CONSTRAINT

ALTER TABLE ONLY public.newsrooms
    ADD CONSTRAINT fk_rails_4283888e03 FOREIGN KEY (default_author_id) REFERENCES public.users(id);

-- Name: pending_tool_actions fk_rails_42c4f1d7eb; Type: FK CONSTRAINT

ALTER TABLE ONLY public.pending_tool_actions
    ADD CONSTRAINT fk_rails_42c4f1d7eb FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: x_post_ingestions fk_rails_45081760f2; Type: FK CONSTRAINT

ALTER TABLE ONLY public.x_post_ingestions
    ADD CONSTRAINT fk_rails_45081760f2 FOREIGN KEY (x_post_id) REFERENCES public.x_posts(id);

-- Name: bookmark_folder_notifiers fk_rails_4695a26732; Type: FK CONSTRAINT

ALTER TABLE ONLY public.bookmark_folder_notifiers
    ADD CONSTRAINT fk_rails_4695a26732 FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: bundle_merge_groups fk_rails_46ab080669; Type: FK CONSTRAINT

ALTER TABLE ONLY public.bundle_merge_groups
    ADD CONSTRAINT fk_rails_46ab080669 FOREIGN KEY (dismissed_by_id) REFERENCES public.users(id);

-- Name: follow_ups fk_rails_47d5d3d390; Type: FK CONSTRAINT

ALTER TABLE ONLY public.follow_ups
    ADD CONSTRAINT fk_rails_47d5d3d390 FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: x_post_ingestions fk_rails_492019a790; Type: FK CONSTRAINT

ALTER TABLE ONLY public.x_post_ingestions
    ADD CONSTRAINT fk_rails_492019a790 FOREIGN KEY (newsroom_id) REFERENCES public.newsrooms(id);

-- Name: stories fk_rails_49d937119a; Type: FK CONSTRAINT

ALTER TABLE ONLY public.stories
    ADD CONSTRAINT fk_rails_49d937119a FOREIGN KEY (representative_post_id) REFERENCES public.posts(id);

-- Name: article_views fk_rails_49fa8bdd29; Type: FK CONSTRAINT

ALTER TABLE ONLY public.article_views
    ADD CONSTRAINT fk_rails_49fa8bdd29 FOREIGN KEY (post_id) REFERENCES public.posts(id);

-- Name: newsroom_memberships fk_rails_4a5f0a2384; Type: FK CONSTRAINT

ALTER TABLE ONLY public.newsroom_memberships
    ADD CONSTRAINT fk_rails_4a5f0a2384 FOREIGN KEY (newsroom_id) REFERENCES public.newsrooms(id);

-- Name: user_emails fk_rails_4b3d3275aa; Type: FK CONSTRAINT

ALTER TABLE ONLY public.user_emails
    ADD CONSTRAINT fk_rails_4b3d3275aa FOREIGN KEY (in_response_to_reply_id) REFERENCES public.user_replies(id);

-- Name: post_bundle_associations fk_rails_4c1e4e0a7d; Type: FK CONSTRAINT

ALTER TABLE ONLY public.post_bundle_associations
    ADD CONSTRAINT fk_rails_4c1e4e0a7d FOREIGN KEY (post_id) REFERENCES public.posts(id);

-- Name: comments fk_rails_4c620d9d6c; Type: FK CONSTRAINT

ALTER TABLE ONLY public.comments
    ADD CONSTRAINT fk_rails_4c620d9d6c FOREIGN KEY (moderated_by_id) REFERENCES public.users(id);

-- Name: event_meeting_groups fk_rails_4cd6cdd9f5; Type: FK CONSTRAINT

ALTER TABLE ONLY public.event_meeting_groups
    ADD CONSTRAINT fk_rails_4cd6cdd9f5 FOREIGN KEY (event_id) REFERENCES public.events(id);

-- Name: meeting_participants fk_rails_4cfc655948; Type: FK CONSTRAINT

ALTER TABLE ONLY public.meeting_participants
    ADD CONSTRAINT fk_rails_4cfc655948 FOREIGN KEY (person_id) REFERENCES public.people(id);

-- Name: bundle_merge_candidates fk_rails_4d2ea7dbcd; Type: FK CONSTRAINT

ALTER TABLE ONLY public.bundle_merge_candidates
    ADD CONSTRAINT fk_rails_4d2ea7dbcd FOREIGN KEY (content_bundle_id) REFERENCES public.content_bundles(id);

-- Name: meetings fk_rails_4d90beacec; Type: FK CONSTRAINT

ALTER TABLE ONLY public.meetings
    ADD CONSTRAINT fk_rails_4d90beacec FOREIGN KEY (minutes_content_source_id) REFERENCES public.content_sources(id);

-- Name: posts fk_rails_4f10afc4c1; Type: FK CONSTRAINT

ALTER TABLE ONLY public.posts
    ADD CONSTRAINT fk_rails_4f10afc4c1 FOREIGN KEY (writing_context_id) REFERENCES public.writing_contexts(id);

-- Name: article_analyses fk_rails_4f2fa1dab3; Type: FK CONSTRAINT

ALTER TABLE ONLY public.article_analyses
    ADD CONSTRAINT fk_rails_4f2fa1dab3 FOREIGN KEY (writer_id) REFERENCES public.writers(id);

-- Name: article_entity_mentions fk_rails_4fbf35d585; Type: FK CONSTRAINT

ALTER TABLE ONLY public.article_entity_mentions
    ADD CONSTRAINT fk_rails_4fbf35d585 FOREIGN KEY (article_analysis_id) REFERENCES public.article_analyses(id);

-- Name: investigations fk_rails_4fd4e9fe0b; Type: FK CONSTRAINT

ALTER TABLE ONLY public.investigations
    ADD CONSTRAINT fk_rails_4fd4e9fe0b FOREIGN KEY (created_by_id) REFERENCES public.users(id);

-- Name: pending_tool_actions fk_rails_51d9fa2a1c; Type: FK CONSTRAINT

ALTER TABLE ONLY public.pending_tool_actions
    ADD CONSTRAINT fk_rails_51d9fa2a1c FOREIGN KEY (chat_message_id) REFERENCES public.chat_messages(id);

-- Name: offices fk_rails_532c598edd; Type: FK CONSTRAINT

ALTER TABLE ONLY public.offices
    ADD CONSTRAINT fk_rails_532c598edd FOREIGN KEY (jurisdiction_id) REFERENCES public.jurisdictions(id);

-- Name: post_versions fk_rails_54df3d69cc; Type: FK CONSTRAINT

ALTER TABLE ONLY public.post_versions
    ADD CONSTRAINT fk_rails_54df3d69cc FOREIGN KEY (initiated_by_user_id) REFERENCES public.users(id);

-- Name: content_sources fk_rails_55fd177c14; Type: FK CONSTRAINT

ALTER TABLE ONLY public.content_sources
    ADD CONSTRAINT fk_rails_55fd177c14 FOREIGN KEY (pdf_hosted_file_id) REFERENCES public.pdf_hosted_files(id);

-- Name: newsroom_memberships fk_rails_5683999bb5; Type: FK CONSTRAINT

ALTER TABLE ONLY public.newsroom_memberships
    ADD CONSTRAINT fk_rails_5683999bb5 FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: api_usage_logs fk_rails_56c6fe7079; Type: FK CONSTRAINT

ALTER TABLE ONLY public.api_usage_logs
    ADD CONSTRAINT fk_rails_56c6fe7079 FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: event_meeting_emails fk_rails_58d1d1b9a4; Type: FK CONSTRAINT

ALTER TABLE ONLY public.event_meeting_emails
    ADD CONSTRAINT fk_rails_58d1d1b9a4 FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: civic_alerts fk_rails_5a1efe605c; Type: FK CONSTRAINT

ALTER TABLE ONLY public.civic_alerts
    ADD CONSTRAINT fk_rails_5a1efe605c FOREIGN KEY (channel_id) REFERENCES public.channels(id);

-- Name: x_post_ingestions fk_rails_5bbc25ffb0; Type: FK CONSTRAINT

ALTER TABLE ONLY public.x_post_ingestions
    ADD CONSTRAINT fk_rails_5bbc25ffb0 FOREIGN KEY (content_bundle_id) REFERENCES public.content_bundles(id);

-- Name: meeting_chat_messages fk_rails_5f3d4bae0b; Type: FK CONSTRAINT

ALTER TABLE ONLY public.meeting_chat_messages
    ADD CONSTRAINT fk_rails_5f3d4bae0b FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: post_versions fk_rails_5f7c4b6bbb; Type: FK CONSTRAINT

ALTER TABLE ONLY public.post_versions
    ADD CONSTRAINT fk_rails_5f7c4b6bbb FOREIGN KEY (post_id) REFERENCES public.posts(id);

-- Name: funnel_snapshots fk_rails_6072875b95; Type: FK CONSTRAINT

ALTER TABLE ONLY public.funnel_snapshots
    ADD CONSTRAINT fk_rails_6072875b95 FOREIGN KEY (newsroom_id) REFERENCES public.newsrooms(id);

-- Name: newsroom_invitations fk_rails_60d0c2833a; Type: FK CONSTRAINT

ALTER TABLE ONLY public.newsroom_invitations
    ADD CONSTRAINT fk_rails_60d0c2833a FOREIGN KEY (accepted_by_id) REFERENCES public.users(id);

-- Name: article_analyses fk_rails_60f02c6969; Type: FK CONSTRAINT

ALTER TABLE ONLY public.article_analyses
    ADD CONSTRAINT fk_rails_60f02c6969 FOREIGN KEY (publication_id) REFERENCES public.publications(id);

-- Name: x_accounts fk_rails_615fe42775; Type: FK CONSTRAINT

ALTER TABLE ONLY public.x_accounts
    ADD CONSTRAINT fk_rails_615fe42775 FOREIGN KEY (writer_id) REFERENCES public.users(id);

-- Name: news_scans fk_rails_61a532fc6a; Type: FK CONSTRAINT

ALTER TABLE ONLY public.news_scans
    ADD CONSTRAINT fk_rails_61a532fc6a FOREIGN KEY (channel_id) REFERENCES public.channels(id);

-- Name: user_channel_preferences fk_rails_61da68148e; Type: FK CONSTRAINT

ALTER TABLE ONLY public.user_channel_preferences
    ADD CONSTRAINT fk_rails_61da68148e FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: meeting_chat_messages fk_rails_61fd27e0e0; Type: FK CONSTRAINT

ALTER TABLE ONLY public.meeting_chat_messages
    ADD CONSTRAINT fk_rails_61fd27e0e0 FOREIGN KEY (meeting_id) REFERENCES public.meetings(id);

-- Name: award_votes fk_rails_6399acc46a; Type: FK CONSTRAINT

ALTER TABLE ONLY public.award_votes
    ADD CONSTRAINT fk_rails_6399acc46a FOREIGN KEY (award_nominee_id) REFERENCES public.award_nominees(id);

-- Name: user_memories fk_rails_66667aed9d; Type: FK CONSTRAINT

ALTER TABLE ONLY public.user_memories
    ADD CONSTRAINT fk_rails_66667aed9d FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: content_sources fk_rails_673b0b830c; Type: FK CONSTRAINT

ALTER TABLE ONLY public.content_sources
    ADD CONSTRAINT fk_rails_673b0b830c FOREIGN KEY (newsroom_id) REFERENCES public.newsrooms(id);

-- Name: story_posts fk_rails_67737c3054; Type: FK CONSTRAINT

ALTER TABLE ONLY public.story_posts
    ADD CONSTRAINT fk_rails_67737c3054 FOREIGN KEY (post_id) REFERENCES public.posts(id);

-- Name: pending_tool_actions fk_rails_67ffe48c34; Type: FK CONSTRAINT

ALTER TABLE ONLY public.pending_tool_actions
    ADD CONSTRAINT fk_rails_67ffe48c34 FOREIGN KEY (chat_conversation_id) REFERENCES public.chat_conversations(id);

-- Name: dedup_merge_logs fk_rails_687946b88c; Type: FK CONSTRAINT

ALTER TABLE ONLY public.dedup_merge_logs
    ADD CONSTRAINT fk_rails_687946b88c FOREIGN KEY (target_bundle_id) REFERENCES public.content_bundles(id);

-- Name: news_scan_clusters fk_rails_6c184abb86; Type: FK CONSTRAINT

ALTER TABLE ONLY public.news_scan_clusters
    ADD CONSTRAINT fk_rails_6c184abb86 FOREIGN KEY (channel_id) REFERENCES public.channels(id);

-- Name: content_bundles fk_rails_6e254de1a8; Type: FK CONSTRAINT

ALTER TABLE ONLY public.content_bundles
    ADD CONSTRAINT fk_rails_6e254de1a8 FOREIGN KEY (merge_candidate_bundle_id) REFERENCES public.content_bundles(id);

-- Name: meeting_agenda_item_interests fk_rails_6e298b3e2b; Type: FK CONSTRAINT

ALTER TABLE ONLY public.meeting_agenda_item_interests
    ADD CONSTRAINT fk_rails_6e298b3e2b FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: dedup_merge_logs fk_rails_6f2416304f; Type: FK CONSTRAINT

ALTER TABLE ONLY public.dedup_merge_logs
    ADD CONSTRAINT fk_rails_6f2416304f FOREIGN KEY (source_bundle_id) REFERENCES public.content_bundles(id);

-- Name: newsroom_invitations fk_rails_6f32d7c1e9; Type: FK CONSTRAINT

ALTER TABLE ONLY public.newsroom_invitations
    ADD CONSTRAINT fk_rails_6f32d7c1e9 FOREIGN KEY (newsroom_id) REFERENCES public.newsrooms(id);

-- Name: meeting_chat_messages fk_rails_6f96b9e738; Type: FK CONSTRAINT

ALTER TABLE ONLY public.meeting_chat_messages
    ADD CONSTRAINT fk_rails_6f96b9e738 FOREIGN KEY (meeting_broadcast_id) REFERENCES public.meeting_broadcasts(id);

-- Name: user_organization_matches fk_rails_6fec66fb62; Type: FK CONSTRAINT

ALTER TABLE ONLY public.user_organization_matches
    ADD CONSTRAINT fk_rails_6fec66fb62 FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: incumbents fk_rails_6feec7da4b; Type: FK CONSTRAINT

ALTER TABLE ONLY public.incumbents
    ADD CONSTRAINT fk_rails_6feec7da4b FOREIGN KEY (office_id) REFERENCES public.offices(id);

-- Name: link_clicks fk_rails_702f83b480; Type: FK CONSTRAINT

ALTER TABLE ONLY public.link_clicks
    ADD CONSTRAINT fk_rails_702f83b480 FOREIGN KEY (user_email_id) REFERENCES public.user_emails(id);

-- Name: content_bundles fk_rails_70fb61815f; Type: FK CONSTRAINT

ALTER TABLE ONLY public.content_bundles
    ADD CONSTRAINT fk_rails_70fb61815f FOREIGN KEY (promoted_by_id) REFERENCES public.content_bundles(id);

-- Name: x_posts fk_rails_733e5e7036; Type: FK CONSTRAINT

ALTER TABLE ONLY public.x_posts
    ADD CONSTRAINT fk_rails_733e5e7036 FOREIGN KEY (post_id) REFERENCES public.posts(id);

-- Name: bookmark_folder_notifiers fk_rails_7354e159cf; Type: FK CONSTRAINT

ALTER TABLE ONLY public.bookmark_folder_notifiers
    ADD CONSTRAINT fk_rails_7354e159cf FOREIGN KEY (bookmark_folder_id) REFERENCES public.bookmark_folders(id);

-- Name: jurisdictions fk_rails_739f46700f; Type: FK CONSTRAINT

ALTER TABLE ONLY public.jurisdictions
    ADD CONSTRAINT fk_rails_739f46700f FOREIGN KEY (parent_id) REFERENCES public.jurisdictions(id);

-- Name: user_replies fk_rails_745fbfbada; Type: FK CONSTRAINT

ALTER TABLE ONLY public.user_replies
    ADD CONSTRAINT fk_rails_745fbfbada FOREIGN KEY (user_email_id) REFERENCES public.user_emails(id);

-- Name: sessions fk_rails_758836b4f0; Type: FK CONSTRAINT

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT fk_rails_758836b4f0 FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: sessions fk_rails_7771cddb5b; Type: FK CONSTRAINT

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT fk_rails_7771cddb5b FOREIGN KEY (impersonating_user_id) REFERENCES public.users(id) ON DELETE SET NULL;

-- Name: user_emails fk_rails_782cfed63c; Type: FK CONSTRAINT

ALTER TABLE ONLY public.user_emails
    ADD CONSTRAINT fk_rails_782cfed63c FOREIGN KEY (event_email_run_id) REFERENCES public.event_email_runs(id);

-- Name: stripe_payments fk_rails_78909a4d7b; Type: FK CONSTRAINT

ALTER TABLE ONLY public.stripe_payments
    ADD CONSTRAINT fk_rails_78909a4d7b FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: takedown_hashes fk_rails_7936995360; Type: FK CONSTRAINT

ALTER TABLE ONLY public.takedown_hashes
    ADD CONSTRAINT fk_rails_7936995360 FOREIGN KEY (content_media_id) REFERENCES public.content_media(id);

-- Name: spam_tests fk_rails_79de5584d8; Type: FK CONSTRAINT

ALTER TABLE ONLY public.spam_tests
    ADD CONSTRAINT fk_rails_79de5584d8 FOREIGN KEY (triggered_by_id) REFERENCES public.users(id);

-- Name: draft_comments fk_rails_7b6e676beb; Type: FK CONSTRAINT

ALTER TABLE ONLY public.draft_comments
    ADD CONSTRAINT fk_rails_7b6e676beb FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: newsroom_x_accounts fk_rails_7c1f0c19fc; Type: FK CONSTRAINT

ALTER TABLE ONLY public.newsroom_x_accounts
    ADD CONSTRAINT fk_rails_7c1f0c19fc FOREIGN KEY (x_account_id) REFERENCES public.x_accounts(id);

-- Name: identity_blocks fk_rails_7e39a895f2; Type: FK CONSTRAINT

ALTER TABLE ONLY public.identity_blocks
    ADD CONSTRAINT fk_rails_7e39a895f2 FOREIGN KEY (blocked_by_id) REFERENCES public.users(id);

-- Name: video_gen_sources fk_rails_804cb581ea; Type: FK CONSTRAINT

ALTER TABLE ONLY public.video_gen_sources
    ADD CONSTRAINT fk_rails_804cb581ea FOREIGN KEY (content_media_id) REFERENCES public.content_media(id);

-- Name: users fk_rails_8270fec21b; Type: FK CONSTRAINT

ALTER TABLE ONLY public.users
    ADD CONSTRAINT fk_rails_8270fec21b FOREIGN KEY (merged_into_id) REFERENCES public.users(id);

-- Name: memberships fk_rails_84e8ff2dbd; Type: FK CONSTRAINT

ALTER TABLE ONLY public.memberships
    ADD CONSTRAINT fk_rails_84e8ff2dbd FOREIGN KEY (approved_by_id) REFERENCES public.users(id);

-- Name: posts fk_rails_857352aab5; Type: FK CONSTRAINT

ALTER TABLE ONLY public.posts
    ADD CONSTRAINT fk_rails_857352aab5 FOREIGN KEY (newsroom_id) REFERENCES public.newsrooms(id);

-- Name: video_gens fk_rails_85be484fdd; Type: FK CONSTRAINT

ALTER TABLE ONLY public.video_gens
    ADD CONSTRAINT fk_rails_85be484fdd FOREIGN KEY (post_id) REFERENCES public.posts(id);

-- Name: post_versions fk_rails_87ac6a9aa0; Type: FK CONSTRAINT

ALTER TABLE ONLY public.post_versions
    ADD CONSTRAINT fk_rails_87ac6a9aa0 FOREIGN KEY (superseded_by_processing_run_id) REFERENCES public.processing_runs(id);

-- Name: chat_messages fk_rails_887067f772; Type: FK CONSTRAINT

ALTER TABLE ONLY public.chat_messages
    ADD CONSTRAINT fk_rails_887067f772 FOREIGN KEY (channel_id) REFERENCES public.channels(id);

-- Name: digest_runs fk_rails_8874fed4b9; Type: FK CONSTRAINT

ALTER TABLE ONLY public.digest_runs
    ADD CONSTRAINT fk_rails_8874fed4b9 FOREIGN KEY (writing_voice_id) REFERENCES public.writing_voices(id);

-- Name: tweet_links fk_rails_8971acb326; Type: FK CONSTRAINT

ALTER TABLE ONLY public.tweet_links
    ADD CONSTRAINT fk_rails_8971acb326 FOREIGN KEY (linked_content_id) REFERENCES public.content_sources(id);

-- Name: races fk_rails_899b7797c6; Type: FK CONSTRAINT

ALTER TABLE ONLY public.races
    ADD CONSTRAINT fk_rails_899b7797c6 FOREIGN KEY (office_id) REFERENCES public.offices(id);

-- Name: event_waitlist_entries fk_rails_8a4f379f66; Type: FK CONSTRAINT

ALTER TABLE ONLY public.event_waitlist_entries
    ADD CONSTRAINT fk_rails_8a4f379f66 FOREIGN KEY (event_id) REFERENCES public.events(id);

-- Name: content_bundle_items fk_rails_8b1ab78546; Type: FK CONSTRAINT

ALTER TABLE ONLY public.content_bundle_items
    ADD CONSTRAINT fk_rails_8b1ab78546 FOREIGN KEY (content_bundle_id) REFERENCES public.content_bundles(id);

-- Name: candidates fk_rails_8b69f7bf42; Type: FK CONSTRAINT

ALTER TABLE ONLY public.candidates
    ADD CONSTRAINT fk_rails_8b69f7bf42 FOREIGN KEY (race_id) REFERENCES public.races(id);

-- Name: x_threads fk_rails_8b71891d34; Type: FK CONSTRAINT

ALTER TABLE ONLY public.x_threads
    ADD CONSTRAINT fk_rails_8b71891d34 FOREIGN KEY (post_id) REFERENCES public.posts(id);

-- Name: award_nominees fk_rails_8ba7256652; Type: FK CONSTRAINT

ALTER TABLE ONLY public.award_nominees
    ADD CONSTRAINT fk_rails_8ba7256652 FOREIGN KEY (award_category_id) REFERENCES public.award_categories(id);

-- Name: meeting_events fk_rails_8be42a455f; Type: FK CONSTRAINT

ALTER TABLE ONLY public.meeting_events
    ADD CONSTRAINT fk_rails_8be42a455f FOREIGN KEY (seconded_by_id) REFERENCES public.people(id);

-- Name: device_blocks fk_rails_8c8823d4ec; Type: FK CONSTRAINT

ALTER TABLE ONLY public.device_blocks
    ADD CONSTRAINT fk_rails_8c8823d4ec FOREIGN KEY (blocked_by_id) REFERENCES public.users(id);

-- Name: investigations fk_rails_8d3c070f67; Type: FK CONSTRAINT

ALTER TABLE ONLY public.investigations
    ADD CONSTRAINT fk_rails_8d3c070f67 FOREIGN KEY (publication_id) REFERENCES public.publications(id);

-- Name: user_emails fk_rails_8e47553f4e; Type: FK CONSTRAINT

ALTER TABLE ONLY public.user_emails
    ADD CONSTRAINT fk_rails_8e47553f4e FOREIGN KEY (event_invitation_id) REFERENCES public.event_invitations(id);

-- Name: posts fk_rails_8f392f1784; Type: FK CONSTRAINT

ALTER TABLE ONLY public.posts
    ADD CONSTRAINT fk_rails_8f392f1784 FOREIGN KEY (writing_voice_id) REFERENCES public.writing_voices(id);

-- Name: writing_contexts fk_rails_8fadda62a5; Type: FK CONSTRAINT

ALTER TABLE ONLY public.writing_contexts
    ADD CONSTRAINT fk_rails_8fadda62a5 FOREIGN KEY (writing_voice_id) REFERENCES public.writing_voices(id);

-- Name: meeting_events fk_rails_8fe78d3eb2; Type: FK CONSTRAINT

ALTER TABLE ONLY public.meeting_events
    ADD CONSTRAINT fk_rails_8fe78d3eb2 FOREIGN KEY (moved_by_id) REFERENCES public.people(id);

-- Name: meeting_agenda_items fk_rails_9089886cdd; Type: FK CONSTRAINT

ALTER TABLE ONLY public.meeting_agenda_items
    ADD CONSTRAINT fk_rails_9089886cdd FOREIGN KEY (meeting_id) REFERENCES public.meetings(id);

-- Name: linked_emails fk_rails_911644fdcd; Type: FK CONSTRAINT

ALTER TABLE ONLY public.linked_emails
    ADD CONSTRAINT fk_rails_911644fdcd FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: ballot_measures fk_rails_9305a41755; Type: FK CONSTRAINT

ALTER TABLE ONLY public.ballot_measures
    ADD CONSTRAINT fk_rails_9305a41755 FOREIGN KEY (election_id) REFERENCES public.elections(id);

-- Name: action_group_topics fk_rails_9337f1aa04; Type: FK CONSTRAINT

ALTER TABLE ONLY public.action_group_topics
    ADD CONSTRAINT fk_rails_9337f1aa04 FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: newsroom_x_accounts fk_rails_973ef01aed; Type: FK CONSTRAINT

ALTER TABLE ONLY public.newsroom_x_accounts
    ADD CONSTRAINT fk_rails_973ef01aed FOREIGN KEY (newsroom_id) REFERENCES public.newsrooms(id);

-- Name: content_sources fk_rails_97a213da45; Type: FK CONSTRAINT

ALTER TABLE ONLY public.content_sources
    ADD CONSTRAINT fk_rails_97a213da45 FOREIGN KEY (writer_id) REFERENCES public.writers(id);

-- Name: news_scan_articles fk_rails_97c16ed23c; Type: FK CONSTRAINT

ALTER TABLE ONLY public.news_scan_articles
    ADD CONSTRAINT fk_rails_97c16ed23c FOREIGN KEY (news_scan_id) REFERENCES public.news_scans(id);

-- Name: actblue_webhook_events fk_rails_9846b033fd; Type: FK CONSTRAINT

ALTER TABLE ONLY public.actblue_webhook_events
    ADD CONSTRAINT fk_rails_9846b033fd FOREIGN KEY (event_invitation_id) REFERENCES public.event_invitations(id);

-- Name: tweet_links fk_rails_98a4f49e22; Type: FK CONSTRAINT

ALTER TABLE ONLY public.tweet_links
    ADD CONSTRAINT fk_rails_98a4f49e22 FOREIGN KEY (tweet_id) REFERENCES public.content_sources(id);

-- Name: memberships fk_rails_99326fb65d; Type: FK CONSTRAINT

ALTER TABLE ONLY public.memberships
    ADD CONSTRAINT fk_rails_99326fb65d FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: active_storage_variant_records fk_rails_993965df05; Type: FK CONSTRAINT

ALTER TABLE ONLY public.active_storage_variant_records
    ADD CONSTRAINT fk_rails_993965df05 FOREIGN KEY (blob_id) REFERENCES public.active_storage_blobs(id);

-- Name: login_events fk_rails_9b3abaedfe; Type: FK CONSTRAINT

ALTER TABLE ONLY public.login_events
    ADD CONSTRAINT fk_rails_9b3abaedfe FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: investigations fk_rails_9b5c7455be; Type: FK CONSTRAINT

ALTER TABLE ONLY public.investigations
    ADD CONSTRAINT fk_rails_9b5c7455be FOREIGN KEY (writer_id) REFERENCES public.writers(id);

-- Name: user_notes fk_rails_9bcd528c60; Type: FK CONSTRAINT

ALTER TABLE ONLY public.user_notes
    ADD CONSTRAINT fk_rails_9bcd528c60 FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: content_bundles fk_rails_9cc7ec65f6; Type: FK CONSTRAINT

ALTER TABLE ONLY public.content_bundles
    ADD CONSTRAINT fk_rails_9cc7ec65f6 FOREIGN KEY (merged_into_id) REFERENCES public.content_bundles(id);

-- Name: ballot_measures fk_rails_9d1106d978; Type: FK CONSTRAINT

ALTER TABLE ONLY public.ballot_measures
    ADD CONSTRAINT fk_rails_9d1106d978 FOREIGN KEY (jurisdiction_id) REFERENCES public.jurisdictions(id);

-- Name: event_invitations fk_rails_9d17290119; Type: FK CONSTRAINT

ALTER TABLE ONLY public.event_invitations
    ADD CONSTRAINT fk_rails_9d17290119 FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: highlight_sets fk_rails_9d5abd6600; Type: FK CONSTRAINT

ALTER TABLE ONLY public.highlight_sets
    ADD CONSTRAINT fk_rails_9d5abd6600 FOREIGN KEY (content_media_id) REFERENCES public.content_media(id);

-- Name: civic_alerts fk_rails_a0bca106d3; Type: FK CONSTRAINT

ALTER TABLE ONLY public.civic_alerts
    ADD CONSTRAINT fk_rails_a0bca106d3 FOREIGN KEY (meeting_id) REFERENCES public.meetings(id);

-- Name: user_emails fk_rails_a1c8de960c; Type: FK CONSTRAINT

ALTER TABLE ONLY public.user_emails
    ADD CONSTRAINT fk_rails_a1c8de960c FOREIGN KEY (edited_by_id) REFERENCES public.users(id);

-- Name: video_gen_sources fk_rails_a308300f97; Type: FK CONSTRAINT

ALTER TABLE ONLY public.video_gen_sources
    ADD CONSTRAINT fk_rails_a308300f97 FOREIGN KEY (content_source_id) REFERENCES public.content_sources(id);

-- Name: action_group_topic_votes fk_rails_a3ff70dc28; Type: FK CONSTRAINT

ALTER TABLE ONLY public.action_group_topic_votes
    ADD CONSTRAINT fk_rails_a3ff70dc28 FOREIGN KEY (action_group_topic_id) REFERENCES public.action_group_topics(id);

-- Name: content_sources fk_rails_a45f8190c7; Type: FK CONSTRAINT

ALTER TABLE ONLY public.content_sources
    ADD CONSTRAINT fk_rails_a45f8190c7 FOREIGN KEY (parent_content_source_id) REFERENCES public.content_sources(id);

-- Name: story_channels fk_rails_a57ed32345; Type: FK CONSTRAINT

ALTER TABLE ONLY public.story_channels
    ADD CONSTRAINT fk_rails_a57ed32345 FOREIGN KEY (channel_id) REFERENCES public.channels(id);

-- Name: user_political_profiles fk_rails_a6843fae1e; Type: FK CONSTRAINT

ALTER TABLE ONLY public.user_political_profiles
    ADD CONSTRAINT fk_rails_a6843fae1e FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: chat_conversations fk_rails_a871e7129c; Type: FK CONSTRAINT

ALTER TABLE ONLY public.chat_conversations
    ADD CONSTRAINT fk_rails_a871e7129c FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: comment_subscriptions fk_rails_ac47d62ac7; Type: FK CONSTRAINT

ALTER TABLE ONLY public.comment_subscriptions
    ADD CONSTRAINT fk_rails_ac47d62ac7 FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: meeting_events fk_rails_ac5d1f2ce3; Type: FK CONSTRAINT

ALTER TABLE ONLY public.meeting_events
    ADD CONSTRAINT fk_rails_ac5d1f2ce3 FOREIGN KEY (person_id) REFERENCES public.people(id);

-- Name: writing_voices fk_rails_accbfca870; Type: FK CONSTRAINT

ALTER TABLE ONLY public.writing_voices
    ADD CONSTRAINT fk_rails_accbfca870 FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: meeting_participants fk_rails_ad58214d14; Type: FK CONSTRAINT

ALTER TABLE ONLY public.meeting_participants
    ADD CONSTRAINT fk_rails_ad58214d14 FOREIGN KEY (meeting_id) REFERENCES public.meetings(id);

-- Name: article_ideas fk_rails_ad7c9b573f; Type: FK CONSTRAINT

ALTER TABLE ONLY public.article_ideas
    ADD CONSTRAINT fk_rails_ad7c9b573f FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: news_scan_articles fk_rails_adcf6b3fce; Type: FK CONSTRAINT

ALTER TABLE ONLY public.news_scan_articles
    ADD CONSTRAINT fk_rails_adcf6b3fce FOREIGN KEY (story_id) REFERENCES public.stories(id);

-- Name: post_notes fk_rails_ae5c22b6dc; Type: FK CONSTRAINT

ALTER TABLE ONLY public.post_notes
    ADD CONSTRAINT fk_rails_ae5c22b6dc FOREIGN KEY (author_id) REFERENCES public.users(id);

-- Name: article_crawls fk_rails_b07f3837a0; Type: FK CONSTRAINT

ALTER TABLE ONLY public.article_crawls
    ADD CONSTRAINT fk_rails_b07f3837a0 FOREIGN KEY (content_source_id) REFERENCES public.content_sources(id);

-- Name: article_figure_mentions fk_rails_b2f52e5f35; Type: FK CONSTRAINT

ALTER TABLE ONLY public.article_figure_mentions
    ADD CONSTRAINT fk_rails_b2f52e5f35 FOREIGN KEY (article_analysis_id) REFERENCES public.article_analyses(id);

-- Name: story_posts fk_rails_b3a0b1dbb3; Type: FK CONSTRAINT

ALTER TABLE ONLY public.story_posts
    ADD CONSTRAINT fk_rails_b3a0b1dbb3 FOREIGN KEY (story_id) REFERENCES public.stories(id);

-- Name: action_group_topic_votes fk_rails_b48c869047; Type: FK CONSTRAINT

ALTER TABLE ONLY public.action_group_topic_votes
    ADD CONSTRAINT fk_rails_b48c869047 FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: user_deletions fk_rails_b4cab9ef72; Type: FK CONSTRAINT

ALTER TABLE ONLY public.user_deletions
    ADD CONSTRAINT fk_rails_b4cab9ef72 FOREIGN KEY (deleted_by_id) REFERENCES public.users(id);

-- Name: event_waitlist_entries fk_rails_b616cd5997; Type: FK CONSTRAINT

ALTER TABLE ONLY public.event_waitlist_entries
    ADD CONSTRAINT fk_rails_b616cd5997 FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: meeting_agenda_items fk_rails_ba8b0bfedb; Type: FK CONSTRAINT

ALTER TABLE ONLY public.meeting_agenda_items
    ADD CONSTRAINT fk_rails_ba8b0bfedb FOREIGN KEY (channel_id) REFERENCES public.channels(id);

-- Name: user_emails fk_rails_bbf5d68d3e; Type: FK CONSTRAINT

ALTER TABLE ONLY public.user_emails
    ADD CONSTRAINT fk_rails_bbf5d68d3e FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: user_notes fk_rails_bc3922f34f; Type: FK CONSTRAINT

ALTER TABLE ONLY public.user_notes
    ADD CONSTRAINT fk_rails_bc3922f34f FOREIGN KEY (author_id) REFERENCES public.users(id);

-- Name: post_notes fk_rails_bcebfa2a5d; Type: FK CONSTRAINT

ALTER TABLE ONLY public.post_notes
    ADD CONSTRAINT fk_rails_bcebfa2a5d FOREIGN KEY (bookmark_folder_id) REFERENCES public.bookmark_folders(id);

-- Name: content_bundle_items fk_rails_bd7eaae60a; Type: FK CONSTRAINT

ALTER TABLE ONLY public.content_bundle_items
    ADD CONSTRAINT fk_rails_bd7eaae60a FOREIGN KEY (content_source_id) REFERENCES public.content_sources(id);

-- Name: video_gens fk_rails_be2bf6436d; Type: FK CONSTRAINT

ALTER TABLE ONLY public.video_gens
    ADD CONSTRAINT fk_rails_be2bf6436d FOREIGN KEY (created_by_id) REFERENCES public.users(id);

-- Name: content_bundles fk_rails_be967f39b8; Type: FK CONSTRAINT

ALTER TABLE ONLY public.content_bundles
    ADD CONSTRAINT fk_rails_be967f39b8 FOREIGN KEY (root_content_source_id) REFERENCES public.content_sources(id);

-- Name: voice_lab_runs fk_rails_bff6e2fbfa; Type: FK CONSTRAINT

ALTER TABLE ONLY public.voice_lab_runs
    ADD CONSTRAINT fk_rails_bff6e2fbfa FOREIGN KEY (writing_context_id) REFERENCES public.writing_contexts(id);

-- Name: meeting_vote_tallies fk_rails_c09d7308d5; Type: FK CONSTRAINT

ALTER TABLE ONLY public.meeting_vote_tallies
    ADD CONSTRAINT fk_rails_c09d7308d5 FOREIGN KEY (person_id) REFERENCES public.people(id);

-- Name: video_gens fk_rails_c23047c684; Type: FK CONSTRAINT

ALTER TABLE ONLY public.video_gens
    ADD CONSTRAINT fk_rails_c23047c684 FOREIGN KEY (reviewed_by_id) REFERENCES public.users(id);

-- Name: event_meeting_emails fk_rails_c2418bc645; Type: FK CONSTRAINT

ALTER TABLE ONLY public.event_meeting_emails
    ADD CONSTRAINT fk_rails_c2418bc645 FOREIGN KEY (event_id) REFERENCES public.events(id);

-- Name: user_replies fk_rails_c28a26a62e; Type: FK CONSTRAINT

ALTER TABLE ONLY public.user_replies
    ADD CONSTRAINT fk_rails_c28a26a62e FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: active_storage_attachments fk_rails_c3b3935057; Type: FK CONSTRAINT

ALTER TABLE ONLY public.active_storage_attachments
    ADD CONSTRAINT fk_rails_c3b3935057 FOREIGN KEY (blob_id) REFERENCES public.active_storage_blobs(id);

-- Name: video_gens fk_rails_c6c8de8b8b; Type: FK CONSTRAINT

ALTER TABLE ONLY public.video_gens
    ADD CONSTRAINT fk_rails_c6c8de8b8b FOREIGN KEY (x_post_id) REFERENCES public.x_posts(id);

-- Name: admin_audit_events fk_rails_c7c78977ff; Type: FK CONSTRAINT

ALTER TABLE ONLY public.admin_audit_events
    ADD CONSTRAINT fk_rails_c7c78977ff FOREIGN KEY (target_user_id) REFERENCES public.users(id) ON DELETE SET NULL;

-- Name: event_email_runs fk_rails_c80b7e30bb; Type: FK CONSTRAINT

ALTER TABLE ONLY public.event_email_runs
    ADD CONSTRAINT fk_rails_c80b7e30bb FOREIGN KEY (event_id) REFERENCES public.events(id);

-- Name: actblue_webhook_events fk_rails_c8bf98abd2; Type: FK CONSTRAINT

ALTER TABLE ONLY public.actblue_webhook_events
    ADD CONSTRAINT fk_rails_c8bf98abd2 FOREIGN KEY (event_id) REFERENCES public.events(id);

-- Name: newsroom_invitations fk_rails_cad500932d; Type: FK CONSTRAINT

ALTER TABLE ONLY public.newsroom_invitations
    ADD CONSTRAINT fk_rails_cad500932d FOREIGN KEY (invited_by_id) REFERENCES public.users(id);

-- Name: device_blocks fk_rails_cb90ad15ea; Type: FK CONSTRAINT

ALTER TABLE ONLY public.device_blocks
    ADD CONSTRAINT fk_rails_cb90ad15ea FOREIGN KEY (blocked_user_id) REFERENCES public.users(id);

-- Name: post_classifications fk_rails_cbb7271ac4; Type: FK CONSTRAINT

ALTER TABLE ONLY public.post_classifications
    ADD CONSTRAINT fk_rails_cbb7271ac4 FOREIGN KEY (post_id) REFERENCES public.posts(id);

-- Name: block_list_matches fk_rails_cdb799a992; Type: FK CONSTRAINT

ALTER TABLE ONLY public.block_list_matches
    ADD CONSTRAINT fk_rails_cdb799a992 FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: follow_ups fk_rails_cee94259f6; Type: FK CONSTRAINT

ALTER TABLE ONLY public.follow_ups
    ADD CONSTRAINT fk_rails_cee94259f6 FOREIGN KEY (resolved_by_memory_id) REFERENCES public.user_memories(id);

-- Name: processing_runs fk_rails_cf03d8b3b6; Type: FK CONSTRAINT

ALTER TABLE ONLY public.processing_runs
    ADD CONSTRAINT fk_rails_cf03d8b3b6 FOREIGN KEY (post_id) REFERENCES public.posts(id);

-- Name: writers fk_rails_cffd5350c9; Type: FK CONSTRAINT

ALTER TABLE ONLY public.writers
    ADD CONSTRAINT fk_rails_cffd5350c9 FOREIGN KEY (publication_id) REFERENCES public.publications(id);

-- Name: content_media fk_rails_d01a3294d3; Type: FK CONSTRAINT

ALTER TABLE ONLY public.content_media
    ADD CONSTRAINT fk_rails_d01a3294d3 FOREIGN KEY (content_source_id) REFERENCES public.content_sources(id);

-- Name: meetings fk_rails_d036694f28; Type: FK CONSTRAINT

ALTER TABLE ONLY public.meetings
    ADD CONSTRAINT fk_rails_d036694f28 FOREIGN KEY (office_id) REFERENCES public.offices(id);

-- Name: races fk_rails_d2b6162b4b; Type: FK CONSTRAINT

ALTER TABLE ONLY public.races
    ADD CONSTRAINT fk_rails_d2b6162b4b FOREIGN KEY (district_id) REFERENCES public.districts(id);

-- Name: applicant_screenings fk_rails_d2fcff661b; Type: FK CONSTRAINT

ALTER TABLE ONLY public.applicant_screenings
    ADD CONSTRAINT fk_rails_d2fcff661b FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: news_scan_clusters fk_rails_d347b44a95; Type: FK CONSTRAINT

ALTER TABLE ONLY public.news_scan_clusters
    ADD CONSTRAINT fk_rails_d347b44a95 FOREIGN KEY (news_scan_id) REFERENCES public.news_scans(id);

-- Name: post_classifications fk_rails_d66c1b662a; Type: FK CONSTRAINT

ALTER TABLE ONLY public.post_classifications
    ADD CONSTRAINT fk_rails_d66c1b662a FOREIGN KEY (channel_id) REFERENCES public.channels(id) ON DELETE CASCADE;

-- Name: generic_email_runs fk_rails_d9c5a92e13; Type: FK CONSTRAINT

ALTER TABLE ONLY public.generic_email_runs
    ADD CONSTRAINT fk_rails_d9c5a92e13 FOREIGN KEY (event_id) REFERENCES public.events(id) ON DELETE SET NULL;

-- Name: race_change_alerts fk_rails_da67733d7f; Type: FK CONSTRAINT

ALTER TABLE ONLY public.race_change_alerts
    ADD CONSTRAINT fk_rails_da67733d7f FOREIGN KEY (candidacy_id) REFERENCES public.candidacies(id);

-- Name: follow_ups fk_rails_da8fd334aa; Type: FK CONSTRAINT

ALTER TABLE ONLY public.follow_ups
    ADD CONSTRAINT fk_rails_da8fd334aa FOREIGN KEY (chat_conversation_id) REFERENCES public.chat_conversations(id);

-- Name: x_posts fk_rails_dc385a9710; Type: FK CONSTRAINT

ALTER TABLE ONLY public.x_posts
    ADD CONSTRAINT fk_rails_dc385a9710 FOREIGN KEY (content_source_id) REFERENCES public.content_sources(id);

-- Name: entities fk_rails_dc402a0917; Type: FK CONSTRAINT

ALTER TABLE ONLY public.entities
    ADD CONSTRAINT fk_rails_dc402a0917 FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

-- Name: user_organization_matches fk_rails_dc7825a01e; Type: FK CONSTRAINT

ALTER TABLE ONLY public.user_organization_matches
    ADD CONSTRAINT fk_rails_dc7825a01e FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

-- Name: news_scans fk_rails_dd197e679c; Type: FK CONSTRAINT

ALTER TABLE ONLY public.news_scans
    ADD CONSTRAINT fk_rails_dd197e679c FOREIGN KEY (meeting_id) REFERENCES public.meetings(id);

-- Name: posts fk_rails_dd8c66a5ce; Type: FK CONSTRAINT

ALTER TABLE ONLY public.posts
    ADD CONSTRAINT fk_rails_dd8c66a5ce FOREIGN KEY (content_bundle_id) REFERENCES public.content_bundles(id);

-- Name: ballotpedia_imports fk_rails_df2f00810e; Type: FK CONSTRAINT

ALTER TABLE ONLY public.ballotpedia_imports
    ADD CONSTRAINT fk_rails_df2f00810e FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: post_notes fk_rails_dfc62fb53a; Type: FK CONSTRAINT

ALTER TABLE ONLY public.post_notes
    ADD CONSTRAINT fk_rails_dfc62fb53a FOREIGN KEY (post_id) REFERENCES public.posts(id);

-- Name: bundle_merge_groups fk_rails_e16e542c3e; Type: FK CONSTRAINT

ALTER TABLE ONLY public.bundle_merge_groups
    ADD CONSTRAINT fk_rails_e16e542c3e FOREIGN KEY (anchor_post_id) REFERENCES public.posts(id);

-- Name: ip_blocks fk_rails_e2d3e3f0b5; Type: FK CONSTRAINT

ALTER TABLE ONLY public.ip_blocks
    ADD CONSTRAINT fk_rails_e2d3e3f0b5 FOREIGN KEY (blocked_user_id) REFERENCES public.users(id);

-- Name: post_authors fk_rails_e41308ddb1; Type: FK CONSTRAINT

ALTER TABLE ONLY public.post_authors
    ADD CONSTRAINT fk_rails_e41308ddb1 FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: content_sources fk_rails_e5a2ac97a6; Type: FK CONSTRAINT

ALTER TABLE ONLY public.content_sources
    ADD CONSTRAINT fk_rails_e5a2ac97a6 FOREIGN KEY (publication_id) REFERENCES public.publications(id);

-- Name: pending_tool_actions fk_rails_e5c8aa19f8; Type: FK CONSTRAINT

ALTER TABLE ONLY public.pending_tool_actions
    ADD CONSTRAINT fk_rails_e5c8aa19f8 FOREIGN KEY (confirmed_by_id) REFERENCES public.users(id);

-- Name: x_posts fk_rails_e6cd6b8bc2; Type: FK CONSTRAINT

ALTER TABLE ONLY public.x_posts
    ADD CONSTRAINT fk_rails_e6cd6b8bc2 FOREIGN KEY (x_account_id) REFERENCES public.x_accounts(id);

-- Name: user_emails fk_rails_e93b6dffd6; Type: FK CONSTRAINT

ALTER TABLE ONLY public.user_emails
    ADD CONSTRAINT fk_rails_e93b6dffd6 FOREIGN KEY (reminder_for_email_id) REFERENCES public.user_emails(id);

-- Name: user_emails fk_rails_e990cb2563; Type: FK CONSTRAINT

ALTER TABLE ONLY public.user_emails
    ADD CONSTRAINT fk_rails_e990cb2563 FOREIGN KEY (digest_run_id) REFERENCES public.digest_runs(id);

-- Name: article_analyses fk_rails_e9a209b49f; Type: FK CONSTRAINT

ALTER TABLE ONLY public.article_analyses
    ADD CONSTRAINT fk_rails_e9a209b49f FOREIGN KEY (content_source_id) REFERENCES public.content_sources(id);

-- Name: news_scan_clusters fk_rails_ec747fda64; Type: FK CONSTRAINT

ALTER TABLE ONLY public.news_scan_clusters
    ADD CONSTRAINT fk_rails_ec747fda64 FOREIGN KEY (post_id) REFERENCES public.posts(id);

-- Name: figures fk_rails_ecf1b88ffb; Type: FK CONSTRAINT

ALTER TABLE ONLY public.figures
    ADD CONSTRAINT fk_rails_ecf1b88ffb FOREIGN KEY (person_id) REFERENCES public.people(id);

-- Name: news_scan_clusters fk_rails_ed000d0a84; Type: FK CONSTRAINT

ALTER TABLE ONLY public.news_scan_clusters
    ADD CONSTRAINT fk_rails_ed000d0a84 FOREIGN KEY (story_id) REFERENCES public.stories(id);

-- Name: x_threads fk_rails_ed508ac5ad; Type: FK CONSTRAINT

ALTER TABLE ONLY public.x_threads
    ADD CONSTRAINT fk_rails_ed508ac5ad FOREIGN KEY (writing_voice_id) REFERENCES public.writing_voices(id);

-- Name: channels fk_rails_ed962732da; Type: FK CONSTRAINT

ALTER TABLE ONLY public.channels
    ADD CONSTRAINT fk_rails_ed962732da FOREIGN KEY (newsroom_id) REFERENCES public.newsrooms(id);

-- Name: oauth_access_tokens fk_rails_ee63f25419; Type: FK CONSTRAINT

ALTER TABLE ONLY public.oauth_access_tokens
    ADD CONSTRAINT fk_rails_ee63f25419 FOREIGN KEY (resource_owner_id) REFERENCES public.users(id);

-- Name: social_connections fk_rails_ee730c1296; Type: FK CONSTRAINT

ALTER TABLE ONLY public.social_connections
    ADD CONSTRAINT fk_rails_ee730c1296 FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

-- Name: user_channel_preferences fk_rails_ef26e8572f; Type: FK CONSTRAINT

ALTER TABLE ONLY public.user_channel_preferences
    ADD CONSTRAINT fk_rails_ef26e8572f FOREIGN KEY (channel_id) REFERENCES public.channels(id) ON DELETE CASCADE;

-- Name: x_threads fk_rails_efcd289333; Type: FK CONSTRAINT

ALTER TABLE ONLY public.x_threads
    ADD CONSTRAINT fk_rails_efcd289333 FOREIGN KEY (posted_by_id) REFERENCES public.users(id);

-- Name: voice_lab_runs fk_rails_efcf4e1eed; Type: FK CONSTRAINT

ALTER TABLE ONLY public.voice_lab_runs
    ADD CONSTRAINT fk_rails_efcf4e1eed FOREIGN KEY (content_bundle_id) REFERENCES public.content_bundles(id);

-- Name: x_posts fk_rails_f01835d19a; Type: FK CONSTRAINT

ALTER TABLE ONLY public.x_posts
    ADD CONSTRAINT fk_rails_f01835d19a FOREIGN KEY (reposted_id) REFERENCES public.x_posts(id);

-- Name: social_connections fk_rails_f1636d1e23; Type: FK CONSTRAINT

ALTER TABLE ONLY public.social_connections
    ADD CONSTRAINT fk_rails_f1636d1e23 FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: voice_lab_runs fk_rails_f217469729; Type: FK CONSTRAINT

ALTER TABLE ONLY public.voice_lab_runs
    ADD CONSTRAINT fk_rails_f217469729 FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: tweet_links fk_rails_f245b696b8; Type: FK CONSTRAINT

ALTER TABLE ONLY public.tweet_links
    ADD CONSTRAINT fk_rails_f245b696b8 FOREIGN KEY (x_account_id) REFERENCES public.x_accounts(id);

-- Name: highlight_sets fk_rails_f26bab80f4; Type: FK CONSTRAINT

ALTER TABLE ONLY public.highlight_sets
    ADD CONSTRAINT fk_rails_f26bab80f4 FOREIGN KEY (user_id) REFERENCES public.users(id);

-- Name: ip_blocks fk_rails_f5d3dfc5ed; Type: FK CONSTRAINT

ALTER TABLE ONLY public.ip_blocks
    ADD CONSTRAINT fk_rails_f5d3dfc5ed FOREIGN KEY (blocked_by_id) REFERENCES public.users(id);

-- Name: processing_runs fk_rails_f6be7f2d8b; Type: FK CONSTRAINT

ALTER TABLE ONLY public.processing_runs
    ADD CONSTRAINT fk_rails_f6be7f2d8b FOREIGN KEY (content_source_id) REFERENCES public.content_sources(id);

-- Name: news_scan_articles fk_rails_f749512830; Type: FK CONSTRAINT

ALTER TABLE ONLY public.news_scan_articles
    ADD CONSTRAINT fk_rails_f749512830 FOREIGN KEY (channel_id) REFERENCES public.channels(id);

-- Name: x_threads fk_rails_f7b7813563; Type: FK CONSTRAINT

ALTER TABLE ONLY public.x_threads
    ADD CONSTRAINT fk_rails_f7b7813563 FOREIGN KEY (newsroom_id) REFERENCES public.newsrooms(id);

-- Name: event_invitations fk_rails_f85852b8c8; Type: FK CONSTRAINT

ALTER TABLE ONLY public.event_invitations
    ADD CONSTRAINT fk_rails_f85852b8c8 FOREIGN KEY (event_id) REFERENCES public.events(id);

-- Name: content_media fk_rails_f95bb219cf; Type: FK CONSTRAINT

ALTER TABLE ONLY public.content_media
    ADD CONSTRAINT fk_rails_f95bb219cf FOREIGN KEY (duplicate_of_id) REFERENCES public.content_media(id);

-- Name: users fk_rails_f986d95c2c; Type: FK CONSTRAINT

ALTER TABLE ONLY public.users
    ADD CONSTRAINT fk_rails_f986d95c2c FOREIGN KEY (blocked_by_id) REFERENCES public.users(id);

-- Name: follow_ups fk_rails_f9ebc5bc07; Type: FK CONSTRAINT

ALTER TABLE ONLY public.follow_ups
    ADD CONSTRAINT fk_rails_f9ebc5bc07 FOREIGN KEY (user_reply_id) REFERENCES public.user_replies(id);

-- Name: writing_voices fk_rails_fa63ba47e6; Type: FK CONSTRAINT

ALTER TABLE ONLY public.writing_voices
    ADD CONSTRAINT fk_rails_fa63ba47e6 FOREIGN KEY (extraction_bundle_id) REFERENCES public.content_bundles(id);

-- Name: x_account_newsrooms fk_rails_fa99492809; Type: FK CONSTRAINT

ALTER TABLE ONLY public.x_account_newsrooms
    ADD CONSTRAINT fk_rails_fa99492809 FOREIGN KEY (newsroom_id) REFERENCES public.newsrooms(id);

-- Name: races fk_rails_fb2a4df63e; Type: FK CONSTRAINT

ALTER TABLE ONLY public.races
    ADD CONSTRAINT fk_rails_fb2a4df63e FOREIGN KEY (primary_race_id) REFERENCES public.races(id);

-- Name: race_change_alerts fk_rails_fb7a19b81e; Type: FK CONSTRAINT

ALTER TABLE ONLY public.race_change_alerts
    ADD CONSTRAINT fk_rails_fb7a19b81e FOREIGN KEY (person_id) REFERENCES public.people(id);

-- Name: content_media fk_rails_fc537c3222; Type: FK CONSTRAINT

ALTER TABLE ONLY public.content_media
    ADD CONSTRAINT fk_rails_fc537c3222 FOREIGN KEY (thumbnail_id) REFERENCES public.content_media(id);

-- Name: race_change_alerts fk_rails_fcdd1f647a; Type: FK CONSTRAINT

ALTER TABLE ONLY public.race_change_alerts
    ADD CONSTRAINT fk_rails_fcdd1f647a FOREIGN KEY (election_id) REFERENCES public.elections(id);

-- Name: races fk_rails_fddac6cfb5; Type: FK CONSTRAINT

ALTER TABLE ONLY public.races
    ADD CONSTRAINT fk_rails_fddac6cfb5 FOREIGN KEY (election_id) REFERENCES public.elections(id);

-- Name: writing_contexts fk_rails_fe2b75f06e; Type: FK CONSTRAINT

ALTER TABLE ONLY public.writing_contexts
    ADD CONSTRAINT fk_rails_fe2b75f06e FOREIGN KEY (cloned_from_id) REFERENCES public.writing_contexts(id);

-- Name: content_chunks fk_rails_fe7df650c9; Type: FK CONSTRAINT

ALTER TABLE ONLY public.content_chunks
    ADD CONSTRAINT fk_rails_fe7df650c9 FOREIGN KEY (content_source_id) REFERENCES public.content_sources(id);

-- Name: fk_rails_36fa99b62b; Type: FK CONSTRAINT

ALTER TABLE ONLY public.change_sets
    ADD CONSTRAINT fk_rails_36fa99b62b FOREIGN KEY (applied_by_id) REFERENCES public.users(id);

-- PostgreSQL database dump complete

SET search_path TO "$user", public;

INSERT INTO "schema_migrations" (version) VALUES
 ('20260119042811')
,('20260119042812')
,('20260119042827')
,('20260119042828')
,('20260119042917')
,('20260119042924')
,('20260119042928')
,('20260119042933')
,('20260119042938')
,('20260119042942')
,('20260119063333')
,('20260120170813')
,('20260121231258')
,('20260121231304')
,('20260121231312')
,('20260121231319')
,('20260121231326')
,('20260121231332')
,('20260121231338')
,('20260121234555')
,('20260122002603')
,('20260122100000')
,('20260122100001')
,('20260122100002')
,('20260122100003')
,('20260122100004')
,('20260122100005')
,('20260122100006')
,('20260122100007')
,('20260122100008')
,('20260122100009')
,('20260122100010')
,('20260122100011')
,('20260122100012')
,('20260122100013')
,('20260122100014')
,('20260122100015')
,('20260122100016')
,('20260123011442')
,('20260123053508')
,('20260123073654')
,('20260123100000')
,('20260123100004')
,('20260123100005')
,('20260123100006')
,('20260123100007')
,('20260123175203')
,('20260123175212')
,('20260123175221')
,('20260123175229')
,('20260123175238')
,('20260123210911')
,('20260123210912')
,('20260124025529')
,('20260124204527')
,('20260124205423')
,('20260125001217')
,('20260125001218')
,('20260125001219')
,('20260125001220')
,('20260125001435')
,('20260125100000')
,('20260125100001')
,('20260125100002')
,('20260125100003')
,('20260125200000')
,('20260125200001')
,('20260125200002')
,('20260125200003')
,('20260125200004')
,('20260126021417')
,('20260126041345')
,('20260126041346')
,('20260126041347')
,('20260126053804')
,('20260126063602')
,('20260126063757')
,('20260126074241')
,('20260126151434')
,('20260126162646')
,('20260126213718')
,('20260127125241')
,('20260127182313')
,('20260127182810')
,('20260127183948')
,('20260128033545')
,('20260128034917')
,('20260128173754')
,('20260129041903')
,('20260129151321')
,('20260129171535')
,('20260130050456')
,('20260130153544')
,('20260130191945')
,('20260131021605')
,('20260131025114')
,('20260131181218')
,('20260131205555')
,('20260201023850')
,('20260201023851')
,('20260201084652')
,('20260201155630')
,('20260201162520')
,('20260201162521')
,('20260201180000')
,('20260201180001')
,('20260201180002')
,('20260202031004')
,('20260202051037')
,('20260203005522')
,('20260203031814')
,('20260203043532')
,('20260203062155')
,('20260203152439')
,('20260204034323')
,('20260205044137')
,('20260205044151')
,('20260205044152')
,('20260205045437')
,('20260205051837')
,('20260205051907')
,('20260205052749')
,('20260206061914')
,('20260206064514')
,('20260206084900')
,('20260206195222')
,('20260207071703')
,('20260207083511')
,('20260207083517')
,('20260207084901')
,('20260207084916')
,('20260207091251')
,('20260207100000')
,('20260208052156')
,('20260208054446')
,('20260209030241')
,('20260209035129')
,('20260209040640')
,('20260209190204')
,('20260210034434')
,('20260211052356')
,('20260211053338')
,('20260211075345')
,('20260211152945')
,('20260212005629')
,('20260212005824')
,('20260212033730')
,('20260212065355')
,('20260212080000')
,('20260212100000')
,('20260213080000')
,('20260213160039')
,('20260214085719')
,('20260214091004')
,('20260214100000')
,('20260214171057')
,('20260214213539')
,('20260214225321')
,('20260215000001')
,('20260215035604')
,('20260215060447')
,('20260216075656')
,('20260216090951')
,('20260216161721')
,('20260217055148')
,('20260218043957')
,('20260218044002')
,('20260218045559')
,('20260218100000')
,('20260218150000')
,('20260218150433')
,('20260218155643')
,('20260218160502')
,('20260218200000')
,('20260218200001')
,('20260218202220')
,('20260219000000')
,('20260219000001')
,('20260219000002')
,('20260219000003')
,('20260219001053')
,('20260219001054')
,('20260219010939')
,('20260219033751')
,('20260219040000')
,('20260219060000')
,('20260219070000')
,('20260219100000')
,('20260219100001')
,('20260219100002')
,('20260219100003')
,('20260219100004')
,('20260219100005')
,('20260219100006')
,('20260219100007')
,('20260219100008')
,('20260219100009')
,('20260219130000')
,('20260219201656')
,('20260219214306')
,('20260220012843')
,('20260220012852')
,('20260220032152')
,('20260220035224')
,('20260220045413')
,('20260220045502')
,('20260220050722')
,('20260221022816')
,('20260221022940')
,('20260221033334')
,('20260221155207')
,('20260222014652')
,('20260222034803')
,('20260222061108')
,('20260222074302')
,('20260222085712')
,('20260222085713')
,('20260222092105')
,('20260222175218')
,('20260222210645')
,('20260222214812')
,('20260222215856')
,('20260222220000')
,('20260222221315')
,('20260222223456')
,('20260222230742')
,('20260222231000')
,('20260223010342')
,('20260223012917')
,('20260223033340')
,('20260223185559')
,('20260223193024')
,('20260224000001')
,('20260224052808')
,('20260224081759')
,('20260224082133')
,('20260224164650')
,('20260225051005')
,('20260227005013')
,('20260227015045')
,('20260227015709')
,('20260227015710')
,('20260227052940')
,('20260227061919')
,('20260227070359')
,('20260227151846')
,('20260227152534')
,('20260228010931')
,('20260228060639')
,('20260228061001')
,('20260228173303')
,('20260228183429')
,('20260301043008')
,('20260301060054')
,('20260301140756')
,('20260301144613')
,('20260302044827')
,('20260302213121')
,('20260302235624')
,('20260303011039')
,('20260303013821')
,('20260303065801')
,('20260303072406')
,('20260303072921')
,('20260303085621')
,('20260303105059')
,('20260303172800')
,('20260304013944')
,('20260304175016')
,('20260304193054')
,('20260305181643')
,('20260305181644')
,('20260305181645')
,('20260305200000')
,('20260305200001')
,('20260306010000')
,('20260306010001')
,('20260306183138')
,('20260307025650')
,('20260307055142')
,('20260307055150')
,('20260307082154')
,('20260307100000')
,('20260307100001')
,('20260307100002')
,('20260307100003')
,('20260307100004')
,('20260307100005')
,('20260307174333')
,('20260307202246')
,('20260308000001')
,('20260308030918')
,('20260308042700')
,('20260308072339')
,('20260308150000')
,('20260308161832')
,('20260308200000')
,('20260308200001')
,('20260308200002')
,('20260308200003')
,('20260308203451')
,('20260309025720')
,('20260309100000')
,('20260309180000')
,('20260309195410')
,('20260309195411')
,('20260309210558')
,('20260309220000')
,('20260310000000')
,('20260310023200')
,('20260310055208')
,('20260310100000')
,('20260310100001')
,('20260310160000')
,('20260311000056')
,('20260311000101')
,('20260311000102')
,('20260311000103')
,('20260311002707')
,('20260311011449')
,('20260311020000')
,('20260311062958')
,('20260311095328')
,('20260311120000')
,('20260311120001')
,('20260311200000')
,('20260312000000')
,('20260312022157')
,('20260312040546')
,('20260312082345')
,('20260312100000')
,('20260312100001')
,('20260312120000')
,('20260312120001')
,('20260312194913')
,('20260313031727')
,('20260313075047')
,('20260313100000')
,('20260313174907')
,('20260313185424')
,('20260313200000')
,('20260313200001')
,('20260313233618')
,('20260314032814')
,('20260314042856')
,('20260314073713')
,('20260314075613')
,('20260314141635')
,('20260315000001')
,('20260315000002')
,('20260315005758')
,('20260315070638')
,('20260315193030')
,('20260315194500')
,('20260315203325')
,('20260315203330')
,('20260315221250')
,('20260316000000')
,('20260316070105')
,('20260317000001')
,('20260317000002')
,('20260317000003')
,('20260317053304')
,('20260318033159')
,('20260319010459')
,('20260319202525')
,('20260321053808')
,('20260321160000')
,('20260321204447')
,('20260321235305')
,('20260323181622')
,('20260323181628')
,('20260323181633')
,('20260323181639')
,('20260323181645')
,('20260324045522')
,('20260325043144')
,('20260325200000')
,('20260325200100')
,('20260325200200')
,('20260325200300')
,('20260325200400')
,('20260325200500')
,('20260325200600')
,('20260326193352')
,('20260326233101')
,('20260327051040')
,('20260327154033')
,('20260327201756')
,('20260328011824')
,('20260328020459')
,('20260328021854')
,('20260328204602')
,('20260329005626')
,('20260329042500')
,('20260330100000')
,('20260330233029')
,('20260331000000')
,('20260331000002')
,('20260331000003')
,('20260331043933')
,('20260331170000')
,('20260331222347')
,('20260403200000')
,('20260404055209')
,('20260404055914')
,('20260404173622')
,('20260404173623')
,('20260404180731')
,('20260404195229')
,('20260404222151')
,('20260405025757')
,('20260405182253')
,('20260405213815')
,('20260405231315')
,('20260406214831')
,('20260407200000')
,('20260408042708')
,('20260408070000')
,('20260408070001')
,('20260408070002')
,('20260408100000')
,('20260408100001')
,('20260408120000')
,('20260408120001')
,('20260408160549')
,('20260408222314')
,('20260408223223')
,('20260410165047')
,('20260410170000')
,('20260413000100')
,('20260413213001')
,('20260413213002')
,('20260414121837')
,('20260414150400')
,('20260414170000')
,('20260414220100')
,('20260414220101')
,('20260414220200')
,('20260415023236')
,('20260415223155')
,('20260416050406')
,('20260416120000')
,('20260421111308')
,('20260421111634')
,('20260421171500')
,('20260421172620')
,('20260422100000')
,('20260422110000')
,('20260422120000')
,('20260422173810')
,('20260423103000')
,('20260424210000')
,('20260424210001')
,('20260425100000')
,('20260427140629')
,('20260427140630')
,('20260427140631')
,('20260427140632')
,('20260427140645')
,('20260427140700')
,('20260427140705')
,('20260427140800')
,('20260427140801')
,('20260427140802')
,('20260427140803')
,('20260427140900')
,('20260427140901')
,('20260427141000')
,('20260427141001')
,('20260504120314')
,('20260504175100')
,('20260505142411')
,('20260505143149')
,('20260506100000')
,('20260506102656')
,('20260506130859')
,('20260506185840')
,('20260506223249')
,('20260507220322')
,('20260507222200')
,('20260507230815')
,('20260508021348')
,('20260515213101')
,('20260515213127')
,('20260515213616')
,('20260515213629')
,('20260526160001')
,('20260526160002')
,('20260526160003')
,('20260526160004')
,('20260526160005')
,('20260526180000')
,('20260527183416')
,('20260527200354')
;

