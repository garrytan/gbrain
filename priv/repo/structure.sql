--
-- PostgreSQL database dump
--

\restrict naFtPfSOTqGg41h4iaNViJLkxtVWNfoLgcPchOq2rr5W7tHBA5Rb2z9NRKlX2Yd

-- Dumped from database version 17.9 (Homebrew)
-- Dumped by pg_dump version 17.9 (Homebrew)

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
-- Name: citext; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS citext WITH SCHEMA public;


--
-- Name: EXTENSION citext; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON EXTENSION citext IS 'data type for case-insensitive character strings';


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
-- Name: chatgpt_clients; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.chatgpt_clients (
    id bigint NOT NULL,
    client_id character varying(255) NOT NULL,
    client_name character varying(255) NOT NULL,
    redirect_uris character varying(255)[] DEFAULT ARRAY[]::character varying[] NOT NULL,
    last_used_at timestamp without time zone,
    inserted_at timestamp without time zone NOT NULL,
    updated_at timestamp without time zone NOT NULL
);


--
-- Name: chatgpt_clients_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.chatgpt_clients_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: chatgpt_clients_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.chatgpt_clients_id_seq OWNED BY public.chatgpt_clients.id;


--
-- Name: chatgpt_grants; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.chatgpt_grants (
    id bigint NOT NULL,
    memory_id bigint NOT NULL,
    user_id bigint NOT NULL,
    client_id bigint NOT NULL,
    code_hash bytea,
    code_challenge character varying(255),
    code_challenge_method character varying(255),
    code_redirect_uri character varying(255),
    code_expires_at timestamp without time zone,
    code_consumed_at timestamp without time zone,
    token_hash bytea,
    token_expires_at timestamp without time zone,
    upstream_client_id character varying(255),
    upstream_client_secret_enc bytea,
    last_used_at timestamp without time zone,
    revoked_at timestamp without time zone,
    inserted_at timestamp without time zone NOT NULL,
    updated_at timestamp without time zone NOT NULL
);


--
-- Name: chatgpt_grants_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.chatgpt_grants_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: chatgpt_grants_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.chatgpt_grants_id_seq OWNED BY public.chatgpt_grants.id;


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
-- Name: harness_entitlements; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.harness_entitlements (
    id bigint NOT NULL,
    harness_id bigint NOT NULL,
    stripe_subscription_id character varying(255),
    inserted_at timestamp without time zone NOT NULL,
    updated_at timestamp without time zone NOT NULL,
    inference_shutoff_at timestamp without time zone,
    inference_shutoff_reason character varying(255)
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
    inference_token_hash bytea,
    inference_token_enc bytea,
    previous_inference_token_hash bytea,
    previous_inference_token_expires_at timestamp without time zone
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
-- Name: inference_usage; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.inference_usage (
    id bigint NOT NULL,
    consumer_type character varying(255) NOT NULL,
    consumer_id integer NOT NULL,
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
    inserted_at timestamp without time zone NOT NULL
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
    image_ref character varying(255)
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

COMMENT ON TABLE public.oban_jobs IS '12';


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
    inserted_at timestamp without time zone NOT NULL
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
    deleting_at timestamp without time zone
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
-- Name: schema_migrations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.schema_migrations (
    version bigint NOT NULL,
    inserted_at timestamp(0) without time zone
);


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
-- Name: chatgpt_clients id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.chatgpt_clients ALTER COLUMN id SET DEFAULT nextval('public.chatgpt_clients_id_seq'::regclass);


--
-- Name: chatgpt_grants id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.chatgpt_grants ALTER COLUMN id SET DEFAULT nextval('public.chatgpt_grants_id_seq'::regclass);


--
-- Name: customers id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.customers ALTER COLUMN id SET DEFAULT nextval('public.customers_id_seq'::regclass);


--
-- Name: harness_entitlements id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.harness_entitlements ALTER COLUMN id SET DEFAULT nextval('public.harness_entitlements_id_seq'::regclass);


--
-- Name: harnesses id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.harnesses ALTER COLUMN id SET DEFAULT nextval('public.harnesses_id_seq'::regclass);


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
-- Name: setup_sessions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.setup_sessions ALTER COLUMN id SET DEFAULT nextval('public.setup_sessions_id_seq'::regclass);


--
-- Name: users id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users ALTER COLUMN id SET DEFAULT nextval('public.users_id_seq'::regclass);


--
-- Name: waitlist_entries id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.waitlist_entries ALTER COLUMN id SET DEFAULT nextval('public.waitlist_entries_id_seq'::regclass);


--
-- Name: chatgpt_clients chatgpt_clients_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.chatgpt_clients
    ADD CONSTRAINT chatgpt_clients_pkey PRIMARY KEY (id);


--
-- Name: chatgpt_grants chatgpt_grants_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.chatgpt_grants
    ADD CONSTRAINT chatgpt_grants_pkey PRIMARY KEY (id);


--
-- Name: customers customers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.customers
    ADD CONSTRAINT customers_pkey PRIMARY KEY (id);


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
-- Name: harnesses harnesses_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.harnesses
    ADD CONSTRAINT harnesses_pkey PRIMARY KEY (id);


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
-- Name: schema_migrations schema_migrations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.schema_migrations
    ADD CONSTRAINT schema_migrations_pkey PRIMARY KEY (version);


--
-- Name: setup_sessions setup_sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.setup_sessions
    ADD CONSTRAINT setup_sessions_pkey PRIMARY KEY (id);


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
-- Name: chatgpt_clients_client_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX chatgpt_clients_client_id_index ON public.chatgpt_clients USING btree (client_id);


--
-- Name: chatgpt_grants_code_hash_index; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX chatgpt_grants_code_hash_index ON public.chatgpt_grants USING btree (code_hash) WHERE (code_hash IS NOT NULL);


--
-- Name: chatgpt_grants_memory_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX chatgpt_grants_memory_id_index ON public.chatgpt_grants USING btree (memory_id);


--
-- Name: chatgpt_grants_token_hash_index; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX chatgpt_grants_token_hash_index ON public.chatgpt_grants USING btree (token_hash) WHERE (token_hash IS NOT NULL);


--
-- Name: chatgpt_grants_user_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX chatgpt_grants_user_id_index ON public.chatgpt_grants USING btree (user_id);


--
-- Name: customers_stripe_customer_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX customers_stripe_customer_id_index ON public.customers USING btree (stripe_customer_id);


--
-- Name: customers_user_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX customers_user_id_index ON public.customers USING btree (user_id);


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
-- Name: harnesses_inference_token_hash_index; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX harnesses_inference_token_hash_index ON public.harnesses USING btree (inference_token_hash) WHERE (inference_token_hash IS NOT NULL);


--
-- Name: harnesses_machine_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX harnesses_machine_id_index ON public.harnesses USING btree (machine_id);


--
-- Name: harnesses_previous_inference_token_hash_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX harnesses_previous_inference_token_hash_index ON public.harnesses USING btree (previous_inference_token_hash) WHERE (previous_inference_token_hash IS NOT NULL);


--
-- Name: inference_usage_consumer_type_consumer_id_inserted_at_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX inference_usage_consumer_type_consumer_id_inserted_at_index ON public.inference_usage USING btree (consumer_type, consumer_id, inserted_at);


--
-- Name: inference_usage_idempotency_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX inference_usage_idempotency_unique ON public.inference_usage USING btree (consumer_type, consumer_id, idempotency_key) WHERE (idempotency_key IS NOT NULL);


--
-- Name: inference_usage_inserted_at_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX inference_usage_inserted_at_index ON public.inference_usage USING btree (inserted_at);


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
-- Name: oban_jobs_args_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oban_jobs_args_index ON public.oban_jobs USING gin (args);


--
-- Name: oban_jobs_meta_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oban_jobs_meta_index ON public.oban_jobs USING gin (meta);


--
-- Name: oban_jobs_state_queue_priority_scheduled_at_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oban_jobs_state_queue_priority_scheduled_at_id_index ON public.oban_jobs USING btree (state, queue, priority, scheduled_at, id);


--
-- Name: openclaw_credentials_harness_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX openclaw_credentials_harness_id_index ON public.openclaw_credentials USING btree (harness_id);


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
-- Name: setup_sessions_user_id_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX setup_sessions_user_id_index ON public.setup_sessions USING btree (user_id);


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
-- Name: chatgpt_grants chatgpt_grants_client_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.chatgpt_grants
    ADD CONSTRAINT chatgpt_grants_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.chatgpt_clients(id) ON DELETE CASCADE;


--
-- Name: chatgpt_grants chatgpt_grants_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.chatgpt_grants
    ADD CONSTRAINT chatgpt_grants_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;


--
-- Name: customers customers_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.customers
    ADD CONSTRAINT customers_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;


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
-- Name: openclaw_credentials openclaw_credentials_harness_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.openclaw_credentials
    ADD CONSTRAINT openclaw_credentials_harness_id_fkey FOREIGN KEY (harness_id) REFERENCES public.harnesses(id) ON DELETE CASCADE;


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
-- Name: setup_sessions setup_sessions_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.setup_sessions
    ADD CONSTRAINT setup_sessions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;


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

\unrestrict naFtPfSOTqGg41h4iaNViJLkxtVWNfoLgcPchOq2rr5W7tHBA5Rb2z9NRKlX2Yd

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
INSERT INTO public."schema_migrations" (version) VALUES (20260514213000);
INSERT INTO public."schema_migrations" (version) VALUES (20260514233542);
INSERT INTO public."schema_migrations" (version) VALUES (20260515090000);
INSERT INTO public."schema_migrations" (version) VALUES (20260515090649);
INSERT INTO public."schema_migrations" (version) VALUES (20260515092951);
