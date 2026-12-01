-- ReZenOnance: Private Qobuz Account Pool for Direct Qobuz Streaming
-- Never grant anon/authenticated access to this table; server accesses via SUPABASE_SERVICE_ROLE_KEY only.

CREATE TABLE IF NOT EXISTS public.qobuz_accounts (
  id text PRIMARY KEY,
  country_code text NOT NULL,
  user_id text NOT NULL,
  user_auth_token text NOT NULL,
  app_id text NOT NULL,
  app_secret text NOT NULL,
  subscription_label text NOT NULL DEFAULT 'active',
  enabled boolean NOT NULL DEFAULT true,
  status text NOT NULL DEFAULT 'alive',
  cooldown_until bigint NOT NULL DEFAULT 0,
  last_checked_at bigint NOT NULL DEFAULT 0,
  last_used_at bigint NOT NULL DEFAULT 0,
  last_latency_ms integer,
  last_error text,
  success_count integer NOT NULL DEFAULT 0,
  failure_count integer NOT NULL DEFAULT 0,
  source text NOT NULL DEFAULT 'admin',
  created_at bigint NOT NULL
);

ALTER TABLE public.qobuz_accounts ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.qobuz_accounts FROM anon, authenticated, PUBLIC;
GRANT ALL ON TABLE public.qobuz_accounts TO service_role;
