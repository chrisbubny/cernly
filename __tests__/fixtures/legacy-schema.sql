-- Legacy production-shaped schema (schema-only), used by __tests__/migrate-db.mjs.
-- Built the legacy way: db/schema.sql + /api/init-db DDL + lib/store.js ensure*() +
-- migrations 001-004 + the columns the removed /api/admin/migrate endpoint added
-- (ai_insights, ux_annotations). pg_dump 16 --schema-only, schema name replaced by
-- __SCHEMA__. No data, no owners, no privileges.

CREATE TABLE __SCHEMA__.ask_usage (
    user_id text NOT NULL,
    month date NOT NULL,
    ask_count integer DEFAULT 0 NOT NULL
);

CREATE TABLE __SCHEMA__.recommendations (
    id integer NOT NULL,
    report_id integer,
    user_id text,
    fingerprint text NOT NULL,
    title text NOT NULL,
    explanation text,
    why_it_matters text,
    category text NOT NULL,
    priority text NOT NULL,
    finding_fingerprints jsonb,
    supporting_findings jsonb,
    evidence jsonb,
    actions jsonb,
    effort text,
    confidence text,
    verification_approach text,
    status text DEFAULT 'open'::text NOT NULL,
    ai_enriched boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    group_key text,
    guidance_plan jsonb,
    rec_type text DEFAULT 'group'::text NOT NULL,
    CONSTRAINT recommendations_confidence_check CHECK (((confidence = ANY (ARRAY['high'::text, 'medium'::text, 'low'::text])) OR (confidence IS NULL))),
    CONSTRAINT recommendations_effort_check CHECK (((effort = ANY (ARRAY['low'::text, 'medium'::text, 'high'::text])) OR (effort IS NULL))),
    CONSTRAINT recommendations_priority_check CHECK ((priority = ANY (ARRAY['critical'::text, 'high'::text, 'medium'::text, 'low'::text]))),
    CONSTRAINT recommendations_rec_type_check CHECK ((rec_type = ANY (ARRAY['group'::text, 'finding'::text]))),
    CONSTRAINT recommendations_status_check CHECK ((status = ANY (ARRAY['open'::text, 'in_progress'::text, 'dismissed'::text, 'verified'::text])))
);

CREATE SEQUENCE __SCHEMA__.recommendations_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE __SCHEMA__.recommendations_id_seq OWNED BY __SCHEMA__.recommendations.id;

CREATE TABLE __SCHEMA__.reports (
    id integer NOT NULL,
    url text NOT NULL,
    scores jsonb,
    issues jsonb,
    ai_summary text,
    lh_data jsonb,
    seo_data jsonb,
    ssl_data jsonb,
    a11y_data jsonb,
    paid boolean DEFAULT false NOT NULL,
    user_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone,
    slug text,
    is_public boolean DEFAULT false NOT NULL,
    assessment jsonb,
    assessment_status text,
    site_type text,
    ux_score integer,
    ux_insights jsonb,
    ai_insights jsonb,
    ux_annotations jsonb
);

CREATE SEQUENCE __SCHEMA__.reports_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE __SCHEMA__.reports_id_seq OWNED BY __SCHEMA__.reports.id;

CREATE TABLE __SCHEMA__.schema_migrations (
    name text NOT NULL,
    run_at timestamp with time zone DEFAULT now()
);

CREATE TABLE __SCHEMA__.site_preferences (
    user_id text NOT NULL,
    domain text NOT NULL,
    platform_name text NOT NULL,
    platform_category text DEFAULT 'unknown'::text NOT NULL,
    confirmed_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE __SCHEMA__.subscriptions (
    id integer NOT NULL,
    user_id text NOT NULL,
    stripe_customer_id text,
    stripe_sub_id text,
    status text DEFAULT 'active'::text NOT NULL,
    plan text DEFAULT 'pro'::text NOT NULL,
    current_period_end timestamp with time zone,
    cancel_at_period_end boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE SEQUENCE __SCHEMA__.subscriptions_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE __SCHEMA__.subscriptions_id_seq OWNED BY __SCHEMA__.subscriptions.id;

CREATE TABLE __SCHEMA__.work_items (
    id integer NOT NULL,
    user_id text NOT NULL,
    rec_fingerprint text NOT NULL,
    scope_key text NOT NULL,
    user_status text DEFAULT 'open'::text NOT NULL,
    verified_status text,
    verified_report_id integer,
    verified_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    guide_progress jsonb,
    CONSTRAINT work_items_user_status_check CHECK ((user_status = ANY (ARRAY['open'::text, 'in_progress'::text, 'verify'::text, 'dismissed'::text]))),
    CONSTRAINT work_items_verified_status_check CHECK ((verified_status = ANY (ARRAY['still_detected'::text, 'likely_resolved'::text, 'partially_resolved'::text, 'unable_to_verify'::text])))
);

CREATE SEQUENCE __SCHEMA__.work_items_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE __SCHEMA__.work_items_id_seq OWNED BY __SCHEMA__.work_items.id;

ALTER TABLE ONLY __SCHEMA__.recommendations ALTER COLUMN id SET DEFAULT nextval('__SCHEMA__.recommendations_id_seq'::regclass);

ALTER TABLE ONLY __SCHEMA__.reports ALTER COLUMN id SET DEFAULT nextval('__SCHEMA__.reports_id_seq'::regclass);

ALTER TABLE ONLY __SCHEMA__.subscriptions ALTER COLUMN id SET DEFAULT nextval('__SCHEMA__.subscriptions_id_seq'::regclass);

ALTER TABLE ONLY __SCHEMA__.work_items ALTER COLUMN id SET DEFAULT nextval('__SCHEMA__.work_items_id_seq'::regclass);

ALTER TABLE ONLY __SCHEMA__.ask_usage
    ADD CONSTRAINT ask_usage_pkey PRIMARY KEY (user_id, month);

ALTER TABLE ONLY __SCHEMA__.recommendations
    ADD CONSTRAINT recommendations_pkey PRIMARY KEY (id);

ALTER TABLE ONLY __SCHEMA__.reports
    ADD CONSTRAINT reports_pkey PRIMARY KEY (id);

ALTER TABLE ONLY __SCHEMA__.schema_migrations
    ADD CONSTRAINT schema_migrations_pkey PRIMARY KEY (name);

ALTER TABLE ONLY __SCHEMA__.site_preferences
    ADD CONSTRAINT site_preferences_pkey PRIMARY KEY (user_id, domain);

ALTER TABLE ONLY __SCHEMA__.subscriptions
    ADD CONSTRAINT subscriptions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY __SCHEMA__.subscriptions
    ADD CONSTRAINT subscriptions_stripe_sub_id_key UNIQUE (stripe_sub_id);

ALTER TABLE ONLY __SCHEMA__.work_items
    ADD CONSTRAINT work_items_pkey PRIMARY KEY (id);

ALTER TABLE ONLY __SCHEMA__.work_items
    ADD CONSTRAINT work_items_user_id_rec_fingerprint_scope_key_key UNIQUE (user_id, rec_fingerprint, scope_key);

CREATE INDEX idx_reports_created ON __SCHEMA__.reports USING btree (created_at);

CREATE INDEX idx_reports_user ON __SCHEMA__.reports USING btree (user_id) WHERE (user_id IS NOT NULL);

CREATE INDEX idx_subs_stripe ON __SCHEMA__.subscriptions USING btree (stripe_sub_id) WHERE (stripe_sub_id IS NOT NULL);

CREATE INDEX idx_subs_user ON __SCHEMA__.subscriptions USING btree (user_id);

CREATE INDEX recommendations_report_id_idx ON __SCHEMA__.recommendations USING btree (report_id);

CREATE INDEX recommendations_user_id_idx ON __SCHEMA__.recommendations USING btree (user_id) WHERE (user_id IS NOT NULL);

CREATE UNIQUE INDEX reports_slug_idx ON __SCHEMA__.reports USING btree (slug) WHERE (slug IS NOT NULL);

CREATE INDEX site_preferences_domain_idx ON __SCHEMA__.site_preferences USING btree (domain);

CREATE INDEX work_items_scope_idx ON __SCHEMA__.work_items USING btree (user_id, scope_key);

CREATE INDEX work_items_user_idx ON __SCHEMA__.work_items USING btree (user_id);

ALTER TABLE ONLY __SCHEMA__.recommendations
    ADD CONSTRAINT recommendations_report_id_fkey FOREIGN KEY (report_id) REFERENCES __SCHEMA__.reports(id) ON DELETE CASCADE;

ALTER TABLE ONLY __SCHEMA__.work_items
    ADD CONSTRAINT work_items_verified_report_id_fkey FOREIGN KEY (verified_report_id) REFERENCES __SCHEMA__.reports(id) ON DELETE SET NULL;

INSERT INTO __SCHEMA__.schema_migrations (name) VALUES ('001_add_site_type_ux_columns'), ('002_create_ask_usage'), ('003_add_rec_type_column'), ('004_create_site_preferences');
