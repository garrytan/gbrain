--
-- PostgreSQL database dump
--



SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: citext; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS citext WITH SCHEMA public;


--
-- Name: EXTENSION citext; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON EXTENSION citext IS 'data type for case-insensitive character strings';


--
-- Name: pgcrypto; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;


--
-- Name: EXTENSION pgcrypto; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON EXTENSION pgcrypto IS 'cryptographic functions';


--
-- Name: oban_job_state; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.oban_job_state AS ENUM (
    'available',
    'suspended',
    'scheduled',
    'executing',
    'retryable',
    'completed',
    'discarded',
    'cancelled'
);


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: allowance_periods; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.allowance_periods (
    id bigint NOT NULL,
    entitlement_id bigint NOT NULL,
    period_start_at timestamp without time zone NOT NULL,
    period_end_at timestamp without time zone NOT NULL,
    allowance_cents integer NOT NULL,
    consumed_cents integer DEFAULT 0 NOT NULL,
    stripe_invoice_id character varying(255),
    inserted_at timestamp without time zone NOT NULL,
    updated_at timestamp without time zone NOT NULL
);


--
-- Name: allowance_periods_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.allowance_periods_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: allowance_periods_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.allowance_periods_id_seq OWNED BY public.allowance_periods.id;


--
-- Name: anthropic_keys; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.anthropic_keys (
    id bigint NOT NULL,
    encrypted_key bytea,
    custodian_org_id integer,
    added_by_user_id bigint,
    key_hint character varying(255),
    label character varying(255),
    key_hash bytea,
    deleted_at timestamp without time zone,
    inserted_at timestamp without time zone NOT NULL,
    last_upstream_error_at timestamp without time zone,
    last_upstream_error_msg text
);


--
-- Name: anthropic_keys_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.anthropic_keys_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: anthropic_keys_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.anthropic_keys_id_seq OWNED BY public.anthropic_keys.id;


--
-- Name: assume_token_redemptions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.assume_token_redemptions (
    jti character varying(255) NOT NULL,
    assumed_user_id bigint,
    redeemed_at timestamp without time zone DEFAULT now() NOT NULL
);


--
-- Name: credit_transactions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.credit_transactions (
    id bigint NOT NULL,
    org_id bigint NOT NULL,
    kind character varying(255) NOT NULL,
    amount_cents integer NOT NULL,
    source character varying(255) NOT NULL,
    stripe_payment_intent_id character varying(255),
    stripe_charge_id character varying(255),
    idempotency_key character varying(255) NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    inserted_at timestamp without time zone NOT NULL
);


--
-- Name: credit_transactions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.credit_transactions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: credit_transactions_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.credit_transactions_id_seq OWNED BY public.credit_transactions.id;


--
-- Name: customers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.customers (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    stripe_customer_id character varying(255) NOT NULL,
    inserted_at timestamp without time zone NOT NULL,
    updated_at timestamp without time zone NOT NULL
);


--
-- Name: customers_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.customers_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: customers_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.customers_id_seq OWNED BY public.customers.id;


--
-- Name: harness_anthropic_keys; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.harness_anthropic_keys (
    harness_id bigint NOT NULL,
    anthropic_key_id bigint NOT NULL,
    attached_by_user_id bigint,
    attached_at timestamp without time zone DEFAULT now() NOT NULL
);


--
-- Name: harness_chats; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.harness_chats (
    id bigint NOT NULL,
    harness_id bigint NOT NULL,
    name character varying(255),
    openclaw_session_id character varying(255) NOT NULL,
    last_active_at timestamp(0) without time zone NOT NULL,
    inserted_at timestamp(0) without time zone NOT NULL,
    updated_at timestamp(0) without time zone NOT NULL
);


--
-- Name: harness_chats_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.harness_chats_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: harness_chats_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.harness_chats_id_seq OWNED BY public.harness_chats.id;


--
-- Name: harness_entitlements; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.harness_entitlements (
    id bigint NOT NULL,
    harness_id bigint NOT NULL,
    stripe_subscription_id character varying(255),
    inserted_at timestamp without time zone NOT NULL,
    updated_at timestamp without time zone NOT NULL,
    inference_shutoff_at timestamp without time zone,
    inference_shutoff_reason character varying(255),
    allowance_cents integer,
    trial_ends_at timestamp without time zone,
    plan_id character varying(255),
    docker_image character varying(255),
    fly_size character varying(255),
    memory_mb integer,
    volume_gb integer
);


--
-- Name: harness_entitlements_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.harness_entitlements_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: harness_entitlements_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.harness_entitlements_id_seq OWNED BY public.harness_entitlements.id;


--
-- Name: machine_health; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.machine_health (
    id bigint NOT NULL,
    machine_id bigint NOT NULL,
    status character varying(255) DEFAULT 'unknown'::character varying NOT NULL,
    reason character varying(255),
    layer character varying(255),
    consecutive_failures integer DEFAULT 0 NOT NULL,
    last_probed_at timestamp without time zone,
    last_l1 character varying(255),
    last_l2 character varying(255),
    inserted_at timestamp without time zone NOT NULL,
    updated_at timestamp without time zone NOT NULL
);


--
-- Name: harness_health_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.harness_health_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: harness_health_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.harness_health_id_seq OWNED BY public.machine_health.id;


--
-- Name: machine_health_transitions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.machine_health_transitions (
    id bigint NOT NULL,
    machine_id bigint NOT NULL,
    from_status character varying(255),
    to_status character varying(255) NOT NULL,
    reason character varying(255),
    layer character varying(255),
    payload jsonb,
    at timestamp without time zone NOT NULL,
    inserted_at timestamp without time zone NOT NULL,
    updated_at timestamp without time zone NOT NULL
);


--
-- Name: harness_health_transitions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.harness_health_transitions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: harness_health_transitions_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.harness_health_transitions_id_seq OWNED BY public.machine_health_transitions.id;


--
-- Name: harness_openai_keys; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.harness_openai_keys (
    harness_id bigint NOT NULL,
    openai_key_id bigint NOT NULL,
    attached_by_user_id bigint,
    attached_at timestamp without time zone DEFAULT now() NOT NULL
);


--
-- Name: harness_security_findings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.harness_security_findings (
    id bigint NOT NULL,
    harness_id bigint NOT NULL,
    runtime character varying(255) DEFAULT 'openclaw'::character varying NOT NULL,
    check_id character varying(255) NOT NULL,
    severity character varying(255) NOT NULL,
    summary text NOT NULL,
    outcome character varying(255) NOT NULL,
    raw jsonb DEFAULT '{}'::jsonb NOT NULL,
    inserted_at timestamp without time zone NOT NULL
);


--
-- Name: harness_security_findings_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.harness_security_findings_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: harness_security_findings_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.harness_security_findings_id_seq OWNED BY public.harness_security_findings.id;


--
-- Name: harnesses; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.harnesses (
    id bigint NOT NULL,
    org_id bigint NOT NULL,
    name character varying(255) NOT NULL,
    inserted_at timestamp without time zone NOT NULL,
    updated_at timestamp without time zone NOT NULL,
    agent character varying(255) DEFAULT 'openclaw'::character varying NOT NULL,
    machine_id bigint,
    proxy_token_hash bytea,
    proxy_token_enc bytea,
    previous_proxy_token_hash bytea,
    previous_proxy_token_expires_at timestamp without time zone,
    timeline_backfilled_at timestamp without time zone
);


--
-- Name: harnesses_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.harnesses_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: harnesses_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.harnesses_id_seq OWNED BY public.harnesses.id;


--
-- Name: inference_daily; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.inference_daily (
    id bigint NOT NULL,
    date date NOT NULL,
    entitlement_id bigint NOT NULL,
    allowance_period_id bigint,
    cost_cents integer DEFAULT 0 NOT NULL,
    call_count integer DEFAULT 0 NOT NULL,
    inserted_at timestamp without time zone NOT NULL,
    updated_at timestamp without time zone NOT NULL
);


--
-- Name: inference_daily_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.inference_daily_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: inference_daily_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.inference_daily_id_seq OWNED BY public.inference_daily.id;


--
-- Name: inference_usage; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.inference_usage (
    id bigint NOT NULL,
    provider character varying(255) NOT NULL,
    model character varying(255) NOT NULL,
    endpoint character varying(255) NOT NULL,
    input_tokens integer,
    output_tokens integer,
    cache_read_input_tokens integer,
    cache_creation_input_tokens integer,
    duration_ms integer NOT NULL,
    status character varying(255) NOT NULL,
    upstream_status integer,
    idempotency_key character varying(255),
    inserted_at timestamp without time zone NOT NULL,
    harness_id bigint NOT NULL,
    paid_by_org_id bigint,
    allowance_period_id bigint,
    paid_from character varying(255),
    cost_cents integer
);


--
-- Name: inference_usage_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.inference_usage_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: inference_usage_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.inference_usage_id_seq OWNED BY public.inference_usage.id;


--
-- Name: machine_fly_details; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.machine_fly_details (
    id bigint NOT NULL,
    machine_id bigint NOT NULL,
    app_name character varying(255) NOT NULL,
    fly_machine_id character varying(255),
    volume_id character varying(255),
    fly_region character varying(255),
    private_host character varying(255),
    inserted_at timestamp without time zone NOT NULL,
    updated_at timestamp without time zone NOT NULL
);


--
-- Name: machine_fly_details_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.machine_fly_details_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: machine_fly_details_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.machine_fly_details_id_seq OWNED BY public.machine_fly_details.id;


--
-- Name: machine_recovery_attempts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.machine_recovery_attempts (
    id bigint NOT NULL,
    machine_id bigint NOT NULL,
    attempt_count integer NOT NULL,
    action character varying(255) NOT NULL,
    started_at timestamp without time zone NOT NULL,
    finished_at timestamp without time zone,
    result character varying(255),
    reason text,
    inserted_at timestamp without time zone NOT NULL
);


--
-- Name: machine_recovery_attempts_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.machine_recovery_attempts_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: machine_recovery_attempts_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.machine_recovery_attempts_id_seq OWNED BY public.machine_recovery_attempts.id;


--
-- Name: machine_transitions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.machine_transitions (
    id bigint NOT NULL,
    machine_id bigint NOT NULL,
    from_status character varying(255),
    to_status character varying(255) NOT NULL,
    source character varying(255) NOT NULL,
    reason text,
    metadata jsonb,
    occurred_at timestamp without time zone NOT NULL
);


--
-- Name: machine_transitions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.machine_transitions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: machine_transitions_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.machine_transitions_id_seq OWNED BY public.machine_transitions.id;


--
-- Name: machines; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.machines (
    id bigint NOT NULL,
    adapter character varying(255) NOT NULL,
    status character varying(255) DEFAULT 'pending'::character varying NOT NULL,
    last_healthy_at timestamp without time zone,
    inserted_at timestamp without time zone NOT NULL,
    updated_at timestamp without time zone NOT NULL,
    external_id character varying(255),
    endpoint_url character varying(255),
    image_ref character varying(255),
    fly_size character varying(255),
    memory_mb integer,
    volume_gb integer,
    runtime_layout character varying(255)
);


--
-- Name: machines_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.machines_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: machines_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.machines_id_seq OWNED BY public.machines.id;


--
-- Name: oauth_identities; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.oauth_identities (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    provider character varying(255) NOT NULL,
    uid character varying(255),
    email character varying(255),
    access_token bytea,
    refresh_token bytea,
    token_expires_at timestamp without time zone,
    inserted_at timestamp without time zone NOT NULL,
    updated_at timestamp without time zone NOT NULL,
    sub character varying(255) NOT NULL
);


--
-- Name: oauth_identities_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.oauth_identities_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: oauth_identities_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.oauth_identities_id_seq OWNED BY public.oauth_identities.id;


--
-- Name: oban_jobs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.oban_jobs (
    id bigint NOT NULL,
    state public.oban_job_state DEFAULT 'available'::public.oban_job_state NOT NULL,
    queue text DEFAULT 'default'::text NOT NULL,
    worker text NOT NULL,
    args jsonb DEFAULT '{}'::jsonb NOT NULL,
    errors jsonb[] DEFAULT ARRAY[]::jsonb[] NOT NULL,
    attempt integer DEFAULT 0 NOT NULL,
    max_attempts integer DEFAULT 20 NOT NULL,
    inserted_at timestamp without time zone DEFAULT timezone('UTC'::text, now()) NOT NULL,
    scheduled_at timestamp without time zone DEFAULT timezone('UTC'::text, now()) NOT NULL,
    attempted_at timestamp without time zone,
    completed_at timestamp without time zone,
    attempted_by text[],
    discarded_at timestamp without time zone,
    priority integer DEFAULT 0 NOT NULL,
    tags text[] DEFAULT ARRAY[]::text[],
    meta jsonb DEFAULT '{}'::jsonb,
    cancelled_at timestamp without time zone,
    CONSTRAINT attempt_range CHECK (((attempt >= 0) AND (attempt <= max_attempts))),
    CONSTRAINT positive_max_attempts CHECK ((max_attempts > 0)),
    CONSTRAINT queue_length CHECK (((char_length(queue) > 0) AND (char_length(queue) < 128))),
    CONSTRAINT worker_length CHECK (((char_length(worker) > 0) AND (char_length(worker) < 128)))
);


--
-- Name: TABLE oban_jobs; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.oban_jobs IS '14';


--
-- Name: oban_jobs_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.oban_jobs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: oban_jobs_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.oban_jobs_id_seq OWNED BY public.oban_jobs.id;


--
-- Name: oban_peers; Type: TABLE; Schema: public; Owner: -
--

CREATE UNLOGGED TABLE public.oban_peers (
    name text NOT NULL,
    node text NOT NULL,
    started_at timestamp without time zone NOT NULL,
    expires_at timestamp without time zone NOT NULL
);


--
-- Name: openai_keys; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.openai_keys (
    id bigint NOT NULL,
    encrypted_key bytea,
    custodian_org_id integer,
    added_by_user_id bigint,
    key_hint character varying(255),
    label character varying(255),
    key_hash bytea,
    deleted_at timestamp without time zone,
    inserted_at timestamp without time zone NOT NULL,
    last_upstream_error_at timestamp without time zone,
    last_upstream_error_msg text
);


--
-- Name: openai_keys_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.openai_keys_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: openai_keys_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.openai_keys_id_seq OWNED BY public.openai_keys.id;


--
-- Name: openclaw_credentials; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.openclaw_credentials (
    id bigint NOT NULL,
    harness_id bigint NOT NULL,
    auth_token bytea NOT NULL,
    inserted_at timestamp without time zone NOT NULL,
    updated_at timestamp without time zone NOT NULL
);


--
-- Name: openclaw_credentials_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.openclaw_credentials_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: openclaw_credentials_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.openclaw_credentials_id_seq OWNED BY public.openclaw_credentials.id;


--
-- Name: openclaw_messages; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.openclaw_messages (
    id bigint NOT NULL,
    harness_id bigint NOT NULL,
    user_id bigint,
    role character varying(255) NOT NULL,
    content text NOT NULL,
    inserted_at timestamp without time zone NOT NULL,
    chat_id bigint NOT NULL
);


--
-- Name: openclaw_messages_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.openclaw_messages_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: openclaw_messages_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.openclaw_messages_id_seq OWNED BY public.openclaw_messages.id;


--
-- Name: org_invite_links; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.org_invite_links (
    id bigint NOT NULL,
    org_id bigint NOT NULL,
    token character varying(255) NOT NULL,
    label character varying(255),
    created_by_user_id bigint,
    disabled_at timestamp without time zone,
    disabled_by_user_id bigint,
    expires_at timestamp without time zone,
    inserted_at timestamp without time zone NOT NULL,
    updated_at timestamp without time zone NOT NULL,
    auto_approve_domain character varying(255)
);


--
-- Name: org_invite_links_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.org_invite_links_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: org_invite_links_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.org_invite_links_id_seq OWNED BY public.org_invite_links.id;


--
-- Name: org_join_requests; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.org_join_requests (
    id bigint NOT NULL,
    org_id bigint NOT NULL,
    user_id bigint NOT NULL,
    status character varying(255) DEFAULT 'pending'::character varying NOT NULL,
    expires_at timestamp without time zone,
    decided_at timestamp without time zone,
    decided_by_user_id bigint,
    inserted_at timestamp without time zone NOT NULL,
    updated_at timestamp without time zone NOT NULL
);


--
-- Name: org_join_requests_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.org_join_requests_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: org_join_requests_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.org_join_requests_id_seq OWNED BY public.org_join_requests.id;


--
-- Name: org_memberships; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.org_memberships (
    id bigint NOT NULL,
    org_id bigint NOT NULL,
    user_id bigint NOT NULL,
    role character varying(255) DEFAULT 'member'::character varying NOT NULL,
    inserted_at timestamp without time zone NOT NULL,
    updated_at timestamp without time zone NOT NULL
);


--
-- Name: org_memberships_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.org_memberships_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: org_memberships_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.org_memberships_id_seq OWNED BY public.org_memberships.id;


--
-- Name: orgs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.orgs (
    id bigint NOT NULL,
    name character varying(255) NOT NULL,
    payor_user_id bigint,
    inserted_at timestamp without time zone NOT NULL,
    updated_at timestamp without time zone NOT NULL,
    auto_join_domain character varying(255),
    deleting_at timestamp without time zone,
    customer_credits_cents integer DEFAULT 0 NOT NULL,
    auto_recharge_enabled boolean DEFAULT true NOT NULL,
    auto_recharge_below_cents integer DEFAULT 2000 NOT NULL,
    fraud_hold_until timestamp without time zone,
    credit_frozen boolean DEFAULT false NOT NULL,
    credit_frozen_reason character varying(255)
);


--
-- Name: orgs_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.orgs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: orgs_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.orgs_id_seq OWNED BY public.orgs.id;


--
-- Name: promo_links; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.promo_links (
    id bigint NOT NULL,
    token character varying(255) NOT NULL,
    label character varying(255),
    plan_id character varying(255) NOT NULL,
    trial_days integer NOT NULL,
    redeemed_by_user_id bigint,
    redeemed_at timestamp without time zone,
    inserted_at timestamp without time zone NOT NULL,
    updated_at timestamp without time zone NOT NULL
);


--
-- Name: promo_links_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.promo_links_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: promo_links_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.promo_links_id_seq OWNED BY public.promo_links.id;


--
-- Name: schema_migrations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.schema_migrations (
    version bigint NOT NULL,
    inserted_at timestamp(0) without time zone
);


--
-- Name: sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.sessions (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    user_agent text,
    signed_in_from_ip character varying(255),
    revoked_at timestamp without time zone,
    last_seen_at timestamp without time zone,
    inserted_at timestamp without time zone NOT NULL,
    updated_at timestamp without time zone NOT NULL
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
-- Name: setup_sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.setup_sessions (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    ability_id character varying(255) NOT NULL,
    status character varying(255) DEFAULT 'in_progress'::character varying NOT NULL,
    inserted_at timestamp without time zone NOT NULL,
    updated_at timestamp without time zone NOT NULL
);


--
-- Name: setup_sessions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.setup_sessions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: setup_sessions_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.setup_sessions_id_seq OWNED BY public.setup_sessions.id;


--
-- Name: stripe_webhook_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.stripe_webhook_events (
    stripe_event_id character varying(255) NOT NULL,
    event_type character varying(255) NOT NULL,
    processed_at timestamp without time zone NOT NULL,
    raw_event jsonb NOT NULL
);


--
-- Name: timeline_agent_lifecycles; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.timeline_agent_lifecycles (
    id bigint NOT NULL,
    kind character varying(255) NOT NULL,
    from_version character varying(255),
    to_version character varying(255),
    detail character varying(255),
    inserted_at timestamp without time zone NOT NULL,
    updated_at timestamp without time zone NOT NULL
);


--
-- Name: timeline_agent_lifecycles_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.timeline_agent_lifecycles_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: timeline_agent_lifecycles_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.timeline_agent_lifecycles_id_seq OWNED BY public.timeline_agent_lifecycles.id;


--
-- Name: timeline_approvals; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.timeline_approvals (
    id bigint NOT NULL,
    action_id character varying(255) NOT NULL,
    prompt text NOT NULL,
    state character varying(255) DEFAULT 'pending'::character varying NOT NULL,
    resolved_by_user_id bigint,
    resolved_at timestamp without time zone,
    expires_at timestamp without time zone NOT NULL,
    inserted_at timestamp without time zone NOT NULL,
    updated_at timestamp without time zone NOT NULL
);


--
-- Name: timeline_approvals_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.timeline_approvals_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: timeline_approvals_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.timeline_approvals_id_seq OWNED BY public.timeline_approvals.id;


--
-- Name: timeline_change_sets; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.timeline_change_sets (
    id bigint NOT NULL,
    change_set_id character varying(255) NOT NULL,
    summary text,
    inserted_at timestamp without time zone NOT NULL,
    updated_at timestamp without time zone NOT NULL
);


--
-- Name: timeline_change_sets_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.timeline_change_sets_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: timeline_change_sets_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.timeline_change_sets_id_seq OWNED BY public.timeline_change_sets.id;


--
-- Name: timeline_credit_alerts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.timeline_credit_alerts (
    id bigint NOT NULL,
    level character varying(255) NOT NULL,
    credit_balance_at_event integer,
    state character varying(255) DEFAULT 'open'::character varying NOT NULL,
    resolved_at timestamp without time zone,
    inserted_at timestamp without time zone NOT NULL,
    updated_at timestamp without time zone NOT NULL
);


--
-- Name: timeline_credit_alerts_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.timeline_credit_alerts_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: timeline_credit_alerts_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.timeline_credit_alerts_id_seq OWNED BY public.timeline_credit_alerts.id;


--
-- Name: timeline_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.timeline_events (
    id bigint NOT NULL,
    harness_id bigint NOT NULL,
    actor_user_id bigint,
    actor_kind character varying(255) NOT NULL,
    event_type character varying(255) NOT NULL,
    thread_id character varying(255),
    parent_event_id bigint,
    body_id bigint NOT NULL,
    occurred_at timestamp without time zone NOT NULL,
    edited_at timestamp without time zone,
    deleted_at timestamp without time zone,
    inserted_at timestamp without time zone NOT NULL,
    updated_at timestamp without time zone NOT NULL
);


--
-- Name: timeline_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.timeline_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: timeline_events_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.timeline_events_id_seq OWNED BY public.timeline_events.id;


--
-- Name: timeline_text_messages; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.timeline_text_messages (
    id bigint NOT NULL,
    content text NOT NULL,
    inserted_at timestamp without time zone NOT NULL,
    updated_at timestamp without time zone NOT NULL,
    completed_at timestamp without time zone
);


--
-- Name: timeline_text_messages_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.timeline_text_messages_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: timeline_text_messages_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.timeline_text_messages_id_seq OWNED BY public.timeline_text_messages.id;


--
-- Name: users; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.users (
    id bigint NOT NULL,
    email public.citext NOT NULL,
    name text,
    picture text,
    inserted_at timestamp without time zone NOT NULL,
    updated_at timestamp without time zone NOT NULL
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
-- Name: waitlist_entries; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.waitlist_entries (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    status character varying(255) DEFAULT 'pending'::character varying NOT NULL,
    source character varying(255) NOT NULL,
    approved_at timestamp without time zone,
    approved_by_id bigint,
    notified_at timestamp without time zone,
    notes text,
    inserted_at timestamp without time zone NOT NULL,
    updated_at timestamp without time zone NOT NULL
);


--
-- Name: waitlist_entries_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.waitlist_entries_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: waitlist_entries_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.waitlist_entries_id_seq OWNED BY public.waitlist_entries.id;


--
-- Name: allowance_periods id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.allowance_periods ALTER COLUMN id SET DEFAULT nextval('public.allowance_periods_id_seq'::regclass);


--
-- Name: anthropic_keys id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.anthropic_keys ALTER COLUMN id SET DEFAULT nextval('public.anthropic_keys_id_seq'::regclass);


--
-- Name: credit_transactions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.credit_transactions ALTER COLUMN id SET DEFAULT nextval('public.credit_transactions_id_seq'::regclass);


--
-- Name: customers id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.customers ALTER COLUMN id SET DEFAULT nextval('public.customers_id_seq'::regclass);


--
-- Name: harness_chats id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.harness_chats ALTER COLUMN id SET DEFAULT nextval('public.harness_chats_id_seq'::regclass);


--
-- Name: harness_entitlements id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.harness_entitlements ALTER COLUMN id SET DEFAULT nextval('public.harness_entitlements_id_seq'::regclass);


--
-- Name: harness_security_findings id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.harness_security_findings ALTER COLUMN id SET DEFAULT nextval('public.harness_security_findings_id_seq'::regclass);


--
-- Name: harnesses id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.harnesses ALTER COLUMN id SET DEFAULT nextval('public.harnesses_id_seq'::regclass);


--
-- Name: inference_daily id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.inference_daily ALTER COLUMN id SET DEFAULT nextval('public.inference_daily_id_seq'::regclass);


--
-- Name: inference_usage id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.inference_usage ALTER COLUMN id SET DEFAULT nextval('public.inference_usage_id_seq'::regclass);


--
-- Name: machine_fly_details id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.machine_fly_details ALTER COLUMN id SET DEFAULT nextval('public.machine_fly_details_id_seq'::regclass);


--
-- Name: machine_health id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.machine_health ALTER COLUMN id SET DEFAULT nextval('public.harness_health_id_seq'::regclass);


--
-- Name: machine_health_transitions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.machine_health_transitions ALTER COLUMN id SET DEFAULT nextval('public.harness_health_transitions_id_seq'::regclass);


--
-- Name: machine_recovery_attempts id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.machine_recovery_attempts ALTER COLUMN id SET DEFAULT nextval('public.machine_recovery_attempts_id_seq'::regclass);


--
-- Name: machine_transitions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.machine_transitions ALTER COLUMN id SET DEFAULT nextval('public.machine_transitions_id_seq'::regclass);


--
-- Name: machines id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.machines ALTER COLUMN id SET DEFAULT nextval('public.machines_id_seq'::regclass);


--
-- Name: oauth_identities id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_identities ALTER COLUMN id SET DEFAULT nextval('public.oauth_identities_id_seq'::regclass);


--
-- Name: oban_jobs id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oban_jobs ALTER COLUMN id SET DEFAULT nextval('public.oban_jobs_id_seq'::regclass);


--
-- Name: openai_keys id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.openai_keys ALTER COLUMN id SET DEFAULT nextval('public.openai_keys_id_seq'::regclass);


--
-- Name: openclaw_credentials id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.openclaw_credentials ALTER COLUMN id SET DEFAULT nextval('public.openclaw_credentials_id_seq'::regclass);


--
-- Name: openclaw_messages id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.openclaw_messages ALTER COLUMN id SET DEFAULT nextval('public.openclaw_messages_id_seq'::regclass);


--
-- Name: org_invite_links id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.org_invite_links ALTER COLUMN id SET DEFAULT nextval('public.org_invite_links_id_seq'::regclass);


--
-- Name: org_join_requests id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.org_join_requests ALTER COLUMN id SET DEFAULT nextval('public.org_join_requests_id_seq'::regclass);


--
-- Name: org_memberships id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.org_memberships ALTER COLUMN id SET DEFAULT nextval('public.org_memberships_id_seq'::regclass);


--
-- Name: orgs id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.orgs ALTER COLUMN id SET DEFAULT nextval('public.orgs_id_seq'::regclass);


--
-- Name: promo_links id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.promo_links ALTER COLUMN id SET DEFAULT nextval('public.promo_links_id_seq'::regclass);


--
-- Name: sessions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions ALTER COLUMN id SET DEFAULT nextval('public.sessions_id_seq'::regclass);


--
-- Name: setup_sessions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.setup_sessions ALTER COLUMN id SET DEFAULT nextval('public.setup_sessions_id_seq'::regclass);


--
-- Name: timeline_agent_lifecycles id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.timeline_agent_lifecycles ALTER COLUMN id SET DEFAULT nextval('public.timeline_agent_lifecycles_id_seq'::regclass);


--
-- Name: timeline_approvals id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.timeline_approvals ALTER COLUMN id SET DEFAULT nextval('public.timeline_approvals_id_seq'::regclass);


--
-- Name: timeline_change_sets id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.timeline_change_sets ALTER COLUMN id SET DEFAULT nextval('public.timeline_change_sets_id_seq'::regclass);


--
-- Name: timeline_credit_alerts id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.timeline_credit_alerts ALTER COLUMN id SET DEFAULT nextval('public.timeline_credit_alerts_id_seq'::regclass);


--
-- Name: timeline_events id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.timeline_events ALTER COLUMN id SET DEFAULT nextval('public.timeline_events_id_seq'::regclass);


--
-- Name: timeline_text_messages id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.timeline_text_messages ALTER COLUMN id SET DEFAULT nextval('public.timeline_text_messages_id_seq'::regclass);


--
-- Name: users id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users ALTER COLUMN id SET DEFAULT nextval('public.users_id_seq'::regclass);


--
-- Name: waitlist_entries id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.waitlist_entries ALTER COLUMN id SET DEFAULT nextval('public.waitlist_entries_id_seq'::regclass);


--
-- Name: allowance_periods allowance_periods_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.allowance_periods
    ADD CONSTRAINT allowance_periods_pkey PRIMARY KEY (id);


--
-- Name: anthropic_keys anthropic_keys_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.anthropic_keys
    ADD CONSTRAINT anthropic_keys_pkey PRIMARY KEY (id);


--
-- Name: assume_token_redemptions assume_token_redemptions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.assume_token_redemptions
    ADD CONSTRAINT assume_token_redemptions_pkey PRIMARY KEY (jti);


--
-- Name: credit_transactions credit_transactions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.credit_transactions
    ADD CONSTRAINT credit_transactions_pkey PRIMARY KEY (id);


--
-- Name: customers customers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.customers
    ADD CONSTRAINT customers_pkey PRIMARY KEY (id);


--
-- Name: harness_anthropic_keys harness_anthropic_keys_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.harness_anthropic_keys
    ADD CONSTRAINT harness_anthropic_keys_pkey PRIMARY KEY (harness_id);


--
-- Name: harness_chats harness_chats_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.harness_chats
    ADD CONSTRAINT harness_chats_pkey PRIMARY KEY (id);


--
-- Name: harness_entitlements harness_entitlements_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.harness_entitlements
    ADD CONSTRAINT harness_entitlements_pkey PRIMARY KEY (id);


--
-- Name: machine_health harness_health_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.machine_health
    ADD CONSTRAINT harness_health_pkey PRIMARY KEY (id);


--
-- Name: machine_health_transitions harness_health_transitions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.machine_health_transitions
    ADD CONSTRAINT harness_health_transitions_pkey PRIMARY KEY (id);


--
-- Name: harness_openai_keys harness_openai_keys_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.harness_openai_keys
    ADD CONSTRAINT harness_openai_keys_pkey PRIMARY KEY (harness_id);


--
-- Name: harness_security_findings harness_security_findings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.harness_security_findings
    ADD CONSTRAINT harness_security_findings_pkey PRIMARY KEY (id);


--
-- Name: harnesses harnesses_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.harnesses
    ADD CONSTRAINT harnesses_pkey PRIMARY KEY (id);


--
-- Name: inference_daily inference_daily_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.inference_daily
    ADD CONSTRAINT inference_daily_pkey PRIMARY KEY (id);


--
-- Name: inference_usage inference_usage_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.inference_usage
    ADD CONSTRAINT inference_usage_pkey PRIMARY KEY (id);


--
-- Name: machine_fly_details machine_fly_details_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.machine_fly_details
    ADD CONSTRAINT machine_fly_details_pkey PRIMARY KEY (id);


--
-- Name: machine_recovery_attempts machine_recovery_attempts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.machine_recovery_attempts
    ADD CONSTRAINT machine_recovery_attempts_pkey PRIMARY KEY (id);


--
-- Name: machine_transitions machine_transitions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.machine_transitions
    ADD CONSTRAINT machine_transitions_pkey PRIMARY KEY (id);


--
-- Name: machines machines_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.machines
    ADD CONSTRAINT machines_pkey PRIMARY KEY (id);


--
-- Name: oban_jobs non_negative_priority; Type: CHECK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE public.oban_jobs
    ADD CONSTRAINT non_negative_priority CHECK ((priority >= 0)) NOT VALID;


--
-- Name: oauth_identities oauth_identities_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_identities
    ADD CONSTRAINT oauth_identities_pkey PRIMARY KEY (id);


--
-- Name: oban_jobs oban_jobs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oban_jobs
    ADD CONSTRAINT oban_jobs_pkey PRIMARY KEY (id);


--
-- Name: oban_peers oban_peers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oban_peers
    ADD CONSTRAINT oban_peers_pkey PRIMARY KEY (name);


--
-- Name: openai_keys openai_keys_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.openai_keys
    ADD CONSTRAINT openai_keys_pkey PRIMARY KEY (id);


--
-- Name: openclaw_credentials openclaw_credentials_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.openclaw_credentials
    ADD CONSTRAINT openclaw_credentials_pkey PRIMARY KEY (id);


--
-- Name: openclaw_messages openclaw_messages_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.openclaw_messages
    ADD CONSTRAINT openclaw_messages_pkey PRIMARY KEY (id);


--
-- Name: org_invite_links org_invite_links_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.org_invite_links
    ADD CONSTRAINT org_invite_links_pkey PRIMARY KEY (id);


--
-- Name: org_join_requests org_join_requests_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.org_join_requests
    ADD CONSTRAINT org_join_requests_pkey PRIMARY KEY (id);


--
-- Name: org_memberships org_memberships_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.org_memberships
    ADD CONSTRAINT org_memberships_pkey PRIMARY KEY (id);


--
-- Name: orgs orgs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.orgs
    ADD CONSTRAINT orgs_pkey PRIMARY KEY (id);


--
-- Name: promo_links promo_links_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.promo_links
    ADD CONSTRAINT promo_links_pkey PRIMARY KEY (id);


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
-- Name: setup_sessions setup_sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.setup_sessions
    ADD CONSTRAINT setup_sessions_pkey PRIMARY KEY (id);


--
-- Name: stripe_webhook_events stripe_webhook_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stripe_webhook_events
    ADD CONSTRAINT stripe_webhook_events_pkey PRIMARY KEY (stripe_event_id);


--
-- Name: timeline_agent_lifecycles timeline_agent_lifecycles_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.timeline_agent_lifecycles
    ADD CONSTRAINT timeline_agent_lifecycles_pkey PRIMARY KEY (id);


--
-- Name: timeline_approvals timeline_approvals_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.timeline_approvals
    ADD CONSTRAINT timeline_approvals_pkey PRIMARY KEY (id);


--
-- Name: timeline_change_sets timeline_change_sets_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.timeline_change_sets
    ADD CONSTRAINT timeline_change_sets_pkey PRIMARY KEY (id);


--
-- Name: timeline_credit_alerts timeline_credit_alerts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.timeline_credit_alerts
    ADD CONSTRAINT timeline_credit_alerts_pkey PRIMARY KEY (id);


--
-- Name: timeline_events timeline_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.timeline_events
    ADD CONSTRAINT timeline_events_pkey PRIMARY KEY (id);


--
-- Name: timeline_text_messages timeline_text_messages_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.timeline_text_messages
    ADD CONSTRAINT timeline_text_messages_pkey PRIMARY KEY (id);


--
-- Name: users users_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);


--
-- Name: waitlist_entries waitlist_entries_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.waitlist_entries
    ADD CONSTRAINT waitlist_entries_pkey PRIMARY KEY (id);


--
-- Name: allowance_periods_entitlement_id_period_end_at_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX allowance_periods_entitlement_id_period_end_at_index ON public.allowance_periods USING btree (entitlement_id, period_end_at);


--
-- Name: allowance_periods_entitlement_id_period_start_at_index; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX allowance_periods_entitlement_id_period_start_at_index ON public.allowance_periods USING btree (entitlement_id, period_start_at);


--
-- Name: anthropic_keys_one_active_key_per_org; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX anthropic_keys_one_active_key_per_org ON public.anthropic_keys USING btree (custodian_org_id, key_hash) WHERE (custodian_org_id IS NOT NULL);


--
-- Name: anthropic_keys_one_platform_row; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX anthropic_keys_one_platform_row ON public.anthropic_keys USING btree ((true)) WHERE (custodian_org_id IS NULL);


--
-- Name: anthropic_keys_owner_org_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX anthropic_keys_owner_org_id_index ON public.anthropic_keys USING btree (custodian_org_id);


--
-- Name: credit_transactions_idempotency_key_index; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX credit_transactions_idempotency_key_index ON public.credit_transactions USING btree (idempotency_key);


--
-- Name: credit_transactions_org_id_inserted_at_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX credit_transactions_org_id_inserted_at_index ON public.credit_transactions USING btree (org_id, inserted_at);


--
-- Name: customers_stripe_customer_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX customers_stripe_customer_id_index ON public.customers USING btree (stripe_customer_id);


--
-- Name: customers_user_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX customers_user_id_index ON public.customers USING btree (user_id);


--
-- Name: harness_anthropic_keys_anthropic_key_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX harness_anthropic_keys_anthropic_key_id_index ON public.harness_anthropic_keys USING btree (anthropic_key_id);


--
-- Name: harness_chats_harness_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX harness_chats_harness_id_index ON public.harness_chats USING btree (harness_id);


--
-- Name: harness_chats_openclaw_session_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX harness_chats_openclaw_session_id_index ON public.harness_chats USING btree (openclaw_session_id);


--
-- Name: harness_entitlements_harness_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX harness_entitlements_harness_id_index ON public.harness_entitlements USING btree (harness_id);


--
-- Name: harness_entitlements_inference_shutoff_at_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX harness_entitlements_inference_shutoff_at_index ON public.harness_entitlements USING btree (inference_shutoff_at) WHERE (inference_shutoff_at IS NOT NULL);


--
-- Name: harness_entitlements_stripe_subscription_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX harness_entitlements_stripe_subscription_id_index ON public.harness_entitlements USING btree (stripe_subscription_id);


--
-- Name: harness_health_machine_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX harness_health_machine_id_index ON public.machine_health USING btree (machine_id);


--
-- Name: harness_health_status_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX harness_health_status_index ON public.machine_health USING btree (status);


--
-- Name: harness_health_transitions_machine_id_at_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX harness_health_transitions_machine_id_at_index ON public.machine_health_transitions USING btree (machine_id, at);


--
-- Name: harness_openai_keys_openai_key_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX harness_openai_keys_openai_key_id_index ON public.harness_openai_keys USING btree (openai_key_id);


--
-- Name: harness_security_findings_harness_id_inserted_at_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX harness_security_findings_harness_id_inserted_at_index ON public.harness_security_findings USING btree (harness_id, inserted_at);


--
-- Name: harness_security_findings_harness_id_outcome_inserted_at_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX harness_security_findings_harness_id_outcome_inserted_at_index ON public.harness_security_findings USING btree (harness_id, outcome, inserted_at);


--
-- Name: harnesses_inference_token_hash_index; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX harnesses_inference_token_hash_index ON public.harnesses USING btree (proxy_token_hash) WHERE (proxy_token_hash IS NOT NULL);


--
-- Name: harnesses_machine_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX harnesses_machine_id_index ON public.harnesses USING btree (machine_id);


--
-- Name: harnesses_previous_inference_token_hash_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX harnesses_previous_inference_token_hash_index ON public.harnesses USING btree (previous_proxy_token_hash) WHERE (previous_proxy_token_hash IS NOT NULL);


--
-- Name: inference_daily_allowance_period_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX inference_daily_allowance_period_id_index ON public.inference_daily USING btree (allowance_period_id);


--
-- Name: inference_daily_date_entitlement_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX inference_daily_date_entitlement_id_index ON public.inference_daily USING btree (date, entitlement_id);


--
-- Name: inference_usage_allowance_period_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX inference_usage_allowance_period_id_index ON public.inference_usage USING btree (allowance_period_id);


--
-- Name: inference_usage_harness_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX inference_usage_harness_id_index ON public.inference_usage USING btree (harness_id);


--
-- Name: inference_usage_harness_id_inserted_at_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX inference_usage_harness_id_inserted_at_index ON public.inference_usage USING btree (harness_id, inserted_at);


--
-- Name: inference_usage_idempotency_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX inference_usage_idempotency_unique ON public.inference_usage USING btree (harness_id, idempotency_key) WHERE (idempotency_key IS NOT NULL);


--
-- Name: inference_usage_inserted_at_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX inference_usage_inserted_at_index ON public.inference_usage USING btree (inserted_at);


--
-- Name: inference_usage_paid_by_org_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX inference_usage_paid_by_org_id_index ON public.inference_usage USING btree (paid_by_org_id);


--
-- Name: machine_fly_details_fly_machine_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX machine_fly_details_fly_machine_id_index ON public.machine_fly_details USING btree (fly_machine_id) WHERE (fly_machine_id IS NOT NULL);


--
-- Name: machine_fly_details_machine_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX machine_fly_details_machine_id_index ON public.machine_fly_details USING btree (machine_id);


--
-- Name: machine_recovery_attempts_in_flight_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX machine_recovery_attempts_in_flight_idx ON public.machine_recovery_attempts USING btree (machine_id) WHERE (finished_at IS NULL);


--
-- Name: machine_recovery_attempts_machine_id_started_at_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX machine_recovery_attempts_machine_id_started_at_index ON public.machine_recovery_attempts USING btree (machine_id, started_at);


--
-- Name: machine_transitions_machine_id_occurred_at_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX machine_transitions_machine_id_occurred_at_index ON public.machine_transitions USING btree (machine_id, occurred_at);


--
-- Name: machines_external_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX machines_external_id_index ON public.machines USING btree (external_id);


--
-- Name: machines_status_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX machines_status_index ON public.machines USING btree (status);


--
-- Name: oauth_identities_provider_sub_index; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX oauth_identities_provider_sub_index ON public.oauth_identities USING btree (provider, sub);


--
-- Name: oauth_identities_user_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oauth_identities_user_id_index ON public.oauth_identities USING btree (user_id);


--
-- Name: oauth_identities_user_id_provider_index; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX oauth_identities_user_id_provider_index ON public.oauth_identities USING btree (user_id, provider);


--
-- Name: oban_jobs_args_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oban_jobs_args_index ON public.oban_jobs USING gin (args);


--
-- Name: oban_jobs_meta_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oban_jobs_meta_index ON public.oban_jobs USING gin (meta);


--
-- Name: oban_jobs_state_cancelled_at_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oban_jobs_state_cancelled_at_index ON public.oban_jobs USING btree (state, cancelled_at);


--
-- Name: oban_jobs_state_discarded_at_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oban_jobs_state_discarded_at_index ON public.oban_jobs USING btree (state, discarded_at);


--
-- Name: oban_jobs_state_queue_priority_scheduled_at_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oban_jobs_state_queue_priority_scheduled_at_id_index ON public.oban_jobs USING btree (state, queue, priority, scheduled_at, id);


--
-- Name: openai_keys_one_active_key_per_org; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX openai_keys_one_active_key_per_org ON public.openai_keys USING btree (custodian_org_id, key_hash) WHERE (custodian_org_id IS NOT NULL);


--
-- Name: openai_keys_one_platform_row; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX openai_keys_one_platform_row ON public.openai_keys USING btree ((true)) WHERE (custodian_org_id IS NULL);


--
-- Name: openai_keys_owner_org_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX openai_keys_owner_org_id_index ON public.openai_keys USING btree (custodian_org_id);


--
-- Name: openclaw_credentials_harness_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX openclaw_credentials_harness_id_index ON public.openclaw_credentials USING btree (harness_id);


--
-- Name: openclaw_messages_chat_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX openclaw_messages_chat_id_index ON public.openclaw_messages USING btree (chat_id);


--
-- Name: openclaw_messages_harness_id_inserted_at_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX openclaw_messages_harness_id_inserted_at_index ON public.openclaw_messages USING btree (harness_id, inserted_at);


--
-- Name: org_invite_links_org_id_disabled_at_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX org_invite_links_org_id_disabled_at_index ON public.org_invite_links USING btree (org_id, disabled_at);


--
-- Name: org_invite_links_token_index; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX org_invite_links_token_index ON public.org_invite_links USING btree (token);


--
-- Name: org_join_requests_org_id_status_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX org_join_requests_org_id_status_index ON public.org_join_requests USING btree (org_id, status);


--
-- Name: org_join_requests_pending_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX org_join_requests_pending_idx ON public.org_join_requests USING btree (org_id, user_id) WHERE ((status)::text = 'pending'::text);


--
-- Name: org_join_requests_user_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX org_join_requests_user_id_index ON public.org_join_requests USING btree (user_id);


--
-- Name: org_memberships_org_id_user_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX org_memberships_org_id_user_id_index ON public.org_memberships USING btree (org_id, user_id);


--
-- Name: org_memberships_user_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX org_memberships_user_id_index ON public.org_memberships USING btree (user_id);


--
-- Name: orgs_auto_join_domain_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX orgs_auto_join_domain_idx ON public.orgs USING btree (auto_join_domain) WHERE (auto_join_domain IS NOT NULL);


--
-- Name: orgs_payor_user_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX orgs_payor_user_id_index ON public.orgs USING btree (payor_user_id);


--
-- Name: promo_links_redeemed_by_user_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX promo_links_redeemed_by_user_id_index ON public.promo_links USING btree (redeemed_by_user_id);


--
-- Name: promo_links_token_index; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX promo_links_token_index ON public.promo_links USING btree (token);


--
-- Name: sessions_user_id_active_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX sessions_user_id_active_index ON public.sessions USING btree (user_id) WHERE (revoked_at IS NULL);


--
-- Name: sessions_user_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX sessions_user_id_index ON public.sessions USING btree (user_id);


--
-- Name: setup_sessions_user_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX setup_sessions_user_id_index ON public.setup_sessions USING btree (user_id);


--
-- Name: stripe_webhook_events_event_type_processed_at_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX stripe_webhook_events_event_type_processed_at_index ON public.stripe_webhook_events USING btree (event_type, processed_at);


--
-- Name: timeline_approvals_action_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX timeline_approvals_action_id_index ON public.timeline_approvals USING btree (action_id);


--
-- Name: timeline_change_sets_change_set_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX timeline_change_sets_change_set_id_index ON public.timeline_change_sets USING btree (change_set_id);


--
-- Name: timeline_events_harness_id_occurred_at_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX timeline_events_harness_id_occurred_at_index ON public.timeline_events USING btree (harness_id, occurred_at);


--
-- Name: timeline_events_parent_event_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX timeline_events_parent_event_id_index ON public.timeline_events USING btree (parent_event_id);


--
-- Name: timeline_events_thread_id_occurred_at_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX timeline_events_thread_id_occurred_at_index ON public.timeline_events USING btree (thread_id, occurred_at);


--
-- Name: timeline_events_unique_per_moment; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX timeline_events_unique_per_moment ON public.timeline_events USING btree (harness_id, thread_id, occurred_at, event_type);


--
-- Name: timeline_text_messages_in_flight_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX timeline_text_messages_in_flight_idx ON public.timeline_text_messages USING btree (completed_at) WHERE (completed_at IS NULL);


--
-- Name: users_email_index; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX users_email_index ON public.users USING btree (email);


--
-- Name: waitlist_entries_status_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX waitlist_entries_status_index ON public.waitlist_entries USING btree (status);


--
-- Name: waitlist_entries_user_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX waitlist_entries_user_id_index ON public.waitlist_entries USING btree (user_id);


--
-- Name: allowance_periods allowance_periods_entitlement_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.allowance_periods
    ADD CONSTRAINT allowance_periods_entitlement_id_fkey FOREIGN KEY (entitlement_id) REFERENCES public.harness_entitlements(id) ON DELETE CASCADE;


--
-- Name: anthropic_keys anthropic_keys_added_by_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.anthropic_keys
    ADD CONSTRAINT anthropic_keys_added_by_user_id_fkey FOREIGN KEY (added_by_user_id) REFERENCES public.users(id) ON DELETE SET NULL;


--
-- Name: anthropic_keys anthropic_keys_owner_org_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.anthropic_keys
    ADD CONSTRAINT anthropic_keys_owner_org_id_fkey FOREIGN KEY (custodian_org_id) REFERENCES public.orgs(id) ON DELETE CASCADE;


--
-- Name: assume_token_redemptions assume_token_redemptions_assumed_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.assume_token_redemptions
    ADD CONSTRAINT assume_token_redemptions_assumed_user_id_fkey FOREIGN KEY (assumed_user_id) REFERENCES public.users(id) ON DELETE SET NULL;


--
-- Name: credit_transactions credit_transactions_org_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.credit_transactions
    ADD CONSTRAINT credit_transactions_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.orgs(id) ON DELETE CASCADE;


--
-- Name: customers customers_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.customers
    ADD CONSTRAINT customers_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;


--
-- Name: harness_anthropic_keys harness_anthropic_keys_anthropic_key_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.harness_anthropic_keys
    ADD CONSTRAINT harness_anthropic_keys_anthropic_key_id_fkey FOREIGN KEY (anthropic_key_id) REFERENCES public.anthropic_keys(id) ON DELETE RESTRICT;


--
-- Name: harness_anthropic_keys harness_anthropic_keys_attached_by_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.harness_anthropic_keys
    ADD CONSTRAINT harness_anthropic_keys_attached_by_user_id_fkey FOREIGN KEY (attached_by_user_id) REFERENCES public.users(id) ON DELETE SET NULL;


--
-- Name: harness_anthropic_keys harness_anthropic_keys_harness_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.harness_anthropic_keys
    ADD CONSTRAINT harness_anthropic_keys_harness_id_fkey FOREIGN KEY (harness_id) REFERENCES public.harnesses(id) ON DELETE CASCADE;


--
-- Name: harness_chats harness_chats_harness_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.harness_chats
    ADD CONSTRAINT harness_chats_harness_id_fkey FOREIGN KEY (harness_id) REFERENCES public.harnesses(id) ON DELETE CASCADE;


--
-- Name: harness_entitlements harness_entitlements_harness_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.harness_entitlements
    ADD CONSTRAINT harness_entitlements_harness_id_fkey FOREIGN KEY (harness_id) REFERENCES public.harnesses(id) ON DELETE CASCADE;


--
-- Name: machine_health harness_health_machine_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.machine_health
    ADD CONSTRAINT harness_health_machine_id_fkey FOREIGN KEY (machine_id) REFERENCES public.machines(id) ON DELETE CASCADE;


--
-- Name: machine_health_transitions harness_health_transitions_machine_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.machine_health_transitions
    ADD CONSTRAINT harness_health_transitions_machine_id_fkey FOREIGN KEY (machine_id) REFERENCES public.machines(id) ON DELETE CASCADE;


--
-- Name: harness_openai_keys harness_openai_keys_attached_by_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.harness_openai_keys
    ADD CONSTRAINT harness_openai_keys_attached_by_user_id_fkey FOREIGN KEY (attached_by_user_id) REFERENCES public.users(id) ON DELETE SET NULL;


--
-- Name: harness_openai_keys harness_openai_keys_harness_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.harness_openai_keys
    ADD CONSTRAINT harness_openai_keys_harness_id_fkey FOREIGN KEY (harness_id) REFERENCES public.harnesses(id) ON DELETE CASCADE;


--
-- Name: harness_openai_keys harness_openai_keys_openai_key_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.harness_openai_keys
    ADD CONSTRAINT harness_openai_keys_openai_key_id_fkey FOREIGN KEY (openai_key_id) REFERENCES public.openai_keys(id) ON DELETE RESTRICT;


--
-- Name: harness_security_findings harness_security_findings_harness_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.harness_security_findings
    ADD CONSTRAINT harness_security_findings_harness_id_fkey FOREIGN KEY (harness_id) REFERENCES public.harnesses(id) ON DELETE CASCADE;


--
-- Name: harnesses harnesses_machine_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.harnesses
    ADD CONSTRAINT harnesses_machine_id_fkey FOREIGN KEY (machine_id) REFERENCES public.machines(id) ON DELETE SET NULL;


--
-- Name: harnesses harnesses_org_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.harnesses
    ADD CONSTRAINT harnesses_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.orgs(id) ON DELETE CASCADE;


--
-- Name: inference_daily inference_daily_allowance_period_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.inference_daily
    ADD CONSTRAINT inference_daily_allowance_period_id_fkey FOREIGN KEY (allowance_period_id) REFERENCES public.allowance_periods(id) ON DELETE CASCADE;


--
-- Name: inference_daily inference_daily_entitlement_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.inference_daily
    ADD CONSTRAINT inference_daily_entitlement_id_fkey FOREIGN KEY (entitlement_id) REFERENCES public.harness_entitlements(id) ON DELETE CASCADE;


--
-- Name: inference_usage inference_usage_allowance_period_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.inference_usage
    ADD CONSTRAINT inference_usage_allowance_period_id_fkey FOREIGN KEY (allowance_period_id) REFERENCES public.allowance_periods(id) ON DELETE CASCADE;


--
-- Name: inference_usage inference_usage_harness_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.inference_usage
    ADD CONSTRAINT inference_usage_harness_id_fkey FOREIGN KEY (harness_id) REFERENCES public.harnesses(id) ON DELETE CASCADE;


--
-- Name: inference_usage inference_usage_paid_by_org_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.inference_usage
    ADD CONSTRAINT inference_usage_paid_by_org_id_fkey FOREIGN KEY (paid_by_org_id) REFERENCES public.orgs(id) ON DELETE CASCADE;


--
-- Name: machine_fly_details machine_fly_details_machine_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.machine_fly_details
    ADD CONSTRAINT machine_fly_details_machine_id_fkey FOREIGN KEY (machine_id) REFERENCES public.machines(id) ON DELETE CASCADE;


--
-- Name: machine_recovery_attempts machine_recovery_attempts_machine_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.machine_recovery_attempts
    ADD CONSTRAINT machine_recovery_attempts_machine_id_fkey FOREIGN KEY (machine_id) REFERENCES public.machines(id) ON DELETE CASCADE;


--
-- Name: machine_transitions machine_transitions_machine_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.machine_transitions
    ADD CONSTRAINT machine_transitions_machine_id_fkey FOREIGN KEY (machine_id) REFERENCES public.machines(id) ON DELETE CASCADE;


--
-- Name: oauth_identities oauth_identities_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_identities
    ADD CONSTRAINT oauth_identities_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;


--
-- Name: openai_keys openai_keys_added_by_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.openai_keys
    ADD CONSTRAINT openai_keys_added_by_user_id_fkey FOREIGN KEY (added_by_user_id) REFERENCES public.users(id) ON DELETE SET NULL;


--
-- Name: openai_keys openai_keys_owner_org_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.openai_keys
    ADD CONSTRAINT openai_keys_owner_org_id_fkey FOREIGN KEY (custodian_org_id) REFERENCES public.orgs(id) ON DELETE CASCADE;


--
-- Name: openclaw_credentials openclaw_credentials_harness_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.openclaw_credentials
    ADD CONSTRAINT openclaw_credentials_harness_id_fkey FOREIGN KEY (harness_id) REFERENCES public.harnesses(id) ON DELETE CASCADE;


--
-- Name: openclaw_messages openclaw_messages_chat_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.openclaw_messages
    ADD CONSTRAINT openclaw_messages_chat_id_fkey FOREIGN KEY (chat_id) REFERENCES public.harness_chats(id) ON DELETE CASCADE;


--
-- Name: openclaw_messages openclaw_messages_harness_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.openclaw_messages
    ADD CONSTRAINT openclaw_messages_harness_id_fkey FOREIGN KEY (harness_id) REFERENCES public.harnesses(id) ON DELETE CASCADE;


--
-- Name: openclaw_messages openclaw_messages_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.openclaw_messages
    ADD CONSTRAINT openclaw_messages_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE SET NULL;


--
-- Name: org_invite_links org_invite_links_created_by_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.org_invite_links
    ADD CONSTRAINT org_invite_links_created_by_user_id_fkey FOREIGN KEY (created_by_user_id) REFERENCES public.users(id) ON DELETE SET NULL;


--
-- Name: org_invite_links org_invite_links_disabled_by_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.org_invite_links
    ADD CONSTRAINT org_invite_links_disabled_by_user_id_fkey FOREIGN KEY (disabled_by_user_id) REFERENCES public.users(id) ON DELETE SET NULL;


--
-- Name: org_invite_links org_invite_links_org_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.org_invite_links
    ADD CONSTRAINT org_invite_links_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.orgs(id) ON DELETE CASCADE;


--
-- Name: org_join_requests org_join_requests_decided_by_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.org_join_requests
    ADD CONSTRAINT org_join_requests_decided_by_user_id_fkey FOREIGN KEY (decided_by_user_id) REFERENCES public.users(id) ON DELETE SET NULL;


--
-- Name: org_join_requests org_join_requests_org_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.org_join_requests
    ADD CONSTRAINT org_join_requests_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.orgs(id) ON DELETE CASCADE;


--
-- Name: org_join_requests org_join_requests_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.org_join_requests
    ADD CONSTRAINT org_join_requests_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;


--
-- Name: org_memberships org_memberships_org_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.org_memberships
    ADD CONSTRAINT org_memberships_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.orgs(id) ON DELETE CASCADE;


--
-- Name: org_memberships org_memberships_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.org_memberships
    ADD CONSTRAINT org_memberships_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;


--
-- Name: orgs orgs_payor_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.orgs
    ADD CONSTRAINT orgs_payor_user_id_fkey FOREIGN KEY (payor_user_id) REFERENCES public.users(id) ON DELETE SET NULL;


--
-- Name: promo_links promo_links_redeemed_by_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.promo_links
    ADD CONSTRAINT promo_links_redeemed_by_user_id_fkey FOREIGN KEY (redeemed_by_user_id) REFERENCES public.users(id) ON DELETE SET NULL;


--
-- Name: sessions sessions_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;


--
-- Name: setup_sessions setup_sessions_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.setup_sessions
    ADD CONSTRAINT setup_sessions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;


--
-- Name: timeline_approvals timeline_approvals_resolved_by_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.timeline_approvals
    ADD CONSTRAINT timeline_approvals_resolved_by_user_id_fkey FOREIGN KEY (resolved_by_user_id) REFERENCES public.users(id) ON DELETE SET NULL;


--
-- Name: timeline_events timeline_events_actor_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.timeline_events
    ADD CONSTRAINT timeline_events_actor_user_id_fkey FOREIGN KEY (actor_user_id) REFERENCES public.users(id) ON DELETE SET NULL;


--
-- Name: timeline_events timeline_events_harness_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.timeline_events
    ADD CONSTRAINT timeline_events_harness_id_fkey FOREIGN KEY (harness_id) REFERENCES public.harnesses(id) ON DELETE CASCADE;


--
-- Name: timeline_events timeline_events_parent_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.timeline_events
    ADD CONSTRAINT timeline_events_parent_event_id_fkey FOREIGN KEY (parent_event_id) REFERENCES public.timeline_events(id) ON DELETE SET NULL;


--
-- Name: waitlist_entries waitlist_entries_approved_by_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.waitlist_entries
    ADD CONSTRAINT waitlist_entries_approved_by_id_fkey FOREIGN KEY (approved_by_id) REFERENCES public.users(id) ON DELETE SET NULL;


--
-- Name: waitlist_entries waitlist_entries_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.waitlist_entries
    ADD CONSTRAINT waitlist_entries_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;


--
-- PostgreSQL database dump complete
--


INSERT INTO public."schema_migrations" (version) VALUES (20260416045111);
INSERT INTO public."schema_migrations" (version) VALUES (20260416045114);
INSERT INTO public."schema_migrations" (version) VALUES (20260417004729);
INSERT INTO public."schema_migrations" (version) VALUES (20260417004730);
INSERT INTO public."schema_migrations" (version) VALUES (20260417004731);
INSERT INTO public."schema_migrations" (version) VALUES (20260417035749);
INSERT INTO public."schema_migrations" (version) VALUES (20260418190000);
INSERT INTO public."schema_migrations" (version) VALUES (20260419200000);
INSERT INTO public."schema_migrations" (version) VALUES (20260419200100);
INSERT INTO public."schema_migrations" (version) VALUES (20260420100000);
INSERT INTO public."schema_migrations" (version) VALUES (20260425100000);
INSERT INTO public."schema_migrations" (version) VALUES (20260425170000);
INSERT INTO public."schema_migrations" (version) VALUES (20260426000000);
INSERT INTO public."schema_migrations" (version) VALUES (20260426000100);
INSERT INTO public."schema_migrations" (version) VALUES (20260426020000);
INSERT INTO public."schema_migrations" (version) VALUES (20260426030000);
INSERT INTO public."schema_migrations" (version) VALUES (20260427180000);
INSERT INTO public."schema_migrations" (version) VALUES (20260427190000);
INSERT INTO public."schema_migrations" (version) VALUES (20260427230000);
INSERT INTO public."schema_migrations" (version) VALUES (20260428100000);
INSERT INTO public."schema_migrations" (version) VALUES (20260428210000);
INSERT INTO public."schema_migrations" (version) VALUES (20260428220000);
INSERT INTO public."schema_migrations" (version) VALUES (20260428220100);
INSERT INTO public."schema_migrations" (version) VALUES (20260429070000);
INSERT INTO public."schema_migrations" (version) VALUES (20260429080000);
INSERT INTO public."schema_migrations" (version) VALUES (20260429213000);
INSERT INTO public."schema_migrations" (version) VALUES (20260430180000);
INSERT INTO public."schema_migrations" (version) VALUES (20260430232218);
INSERT INTO public."schema_migrations" (version) VALUES (20260501172148);
INSERT INTO public."schema_migrations" (version) VALUES (20260501172149);
INSERT INTO public."schema_migrations" (version) VALUES (20260503224209);
INSERT INTO public."schema_migrations" (version) VALUES (20260505224310);
INSERT INTO public."schema_migrations" (version) VALUES (20260508120000);
INSERT INTO public."schema_migrations" (version) VALUES (20260509120000);
INSERT INTO public."schema_migrations" (version) VALUES (20260509130000);
INSERT INTO public."schema_migrations" (version) VALUES (20260509140000);
INSERT INTO public."schema_migrations" (version) VALUES (20260509150000);
INSERT INTO public."schema_migrations" (version) VALUES (20260509160000);
INSERT INTO public."schema_migrations" (version) VALUES (20260509170000);
INSERT INTO public."schema_migrations" (version) VALUES (20260511012927);
INSERT INTO public."schema_migrations" (version) VALUES (20260511012928);
INSERT INTO public."schema_migrations" (version) VALUES (20260511012929);
INSERT INTO public."schema_migrations" (version) VALUES (20260511103757);
INSERT INTO public."schema_migrations" (version) VALUES (20260511104327);
INSERT INTO public."schema_migrations" (version) VALUES (20260512090902);
INSERT INTO public."schema_migrations" (version) VALUES (20260512225056);
INSERT INTO public."schema_migrations" (version) VALUES (20260512225920);
INSERT INTO public."schema_migrations" (version) VALUES (20260514233542);
INSERT INTO public."schema_migrations" (version) VALUES (20260515090000);
INSERT INTO public."schema_migrations" (version) VALUES (20260515090649);
INSERT INTO public."schema_migrations" (version) VALUES (20260515092951);
INSERT INTO public."schema_migrations" (version) VALUES (20260515105559);
INSERT INTO public."schema_migrations" (version) VALUES (20260515200000);
INSERT INTO public."schema_migrations" (version) VALUES (20260516080000);
INSERT INTO public."schema_migrations" (version) VALUES (20260516081000);
INSERT INTO public."schema_migrations" (version) VALUES (20260516081500);
INSERT INTO public."schema_migrations" (version) VALUES (20260516090000);
INSERT INTO public."schema_migrations" (version) VALUES (20260516160000);
INSERT INTO public."schema_migrations" (version) VALUES (20260517220000);
INSERT INTO public."schema_migrations" (version) VALUES (20260517220100);
INSERT INTO public."schema_migrations" (version) VALUES (20260518100000);
INSERT INTO public."schema_migrations" (version) VALUES (20260518160000);
INSERT INTO public."schema_migrations" (version) VALUES (20260518160001);
INSERT INTO public."schema_migrations" (version) VALUES (20260519021000);
INSERT INTO public."schema_migrations" (version) VALUES (20260519100000);
INSERT INTO public."schema_migrations" (version) VALUES (20260519194900);
INSERT INTO public."schema_migrations" (version) VALUES (20260519194901);
INSERT INTO public."schema_migrations" (version) VALUES (20260520140000);
INSERT INTO public."schema_migrations" (version) VALUES (20260520213823);
INSERT INTO public."schema_migrations" (version) VALUES (20260521040000);
INSERT INTO public."schema_migrations" (version) VALUES (20260521060000);
INSERT INTO public."schema_migrations" (version) VALUES (20260521060001);
INSERT INTO public."schema_migrations" (version) VALUES (20260521060002);
INSERT INTO public."schema_migrations" (version) VALUES (20260521190000);
INSERT INTO public."schema_migrations" (version) VALUES (20260522000000);
INSERT INTO public."schema_migrations" (version) VALUES (20260522000100);
INSERT INTO public."schema_migrations" (version) VALUES (20260522210000);
INSERT INTO public."schema_migrations" (version) VALUES (20260527070803);
INSERT INTO public."schema_migrations" (version) VALUES (20260527160000);
