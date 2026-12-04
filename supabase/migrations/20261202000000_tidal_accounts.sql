-- ReZenOnance: Private Tidal Account Pool for Direct Tidal Hi-Res & Dolby Atmos Streaming
-- Never grant anon/authenticated access to this table; server accesses via SUPABASE_SERVICE_ROLE_KEY only.

CREATE TABLE IF NOT EXISTS public.tidal_accounts (
  id text PRIMARY KEY,
  country_code text NOT NULL,
  user_id text NOT NULL,
  refresh_token text,
  access_token text,
  client_id text,
  client_secret text,
  access_token_expires_at bigint NOT NULL DEFAULT 0,
  subscription_label text NOT NULL DEFAULT 'PREMIUM',
  valid_until text,
  supports_hires boolean NOT NULL DEFAULT true,
  supports_dolby_atmos boolean NOT NULL DEFAULT true,
  playback_verified boolean NOT NULL DEFAULT false,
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

ALTER TABLE public.tidal_accounts ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.tidal_accounts FROM anon, authenticated, PUBLIC;
GRANT ALL ON TABLE public.tidal_accounts TO service_role;
