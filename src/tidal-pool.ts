import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Config } from './config.js';
import { maskCredential, type FetchLike } from './qobuz-pool.js';

export const TIDAL_API_BASE = 'https://api.tidal.com/v1';
export const TIDAL_AUTH_URL = 'https://auth.tidal.com/v1/oauth2/token';

export interface TidalProxyConfig {
  proxyUrl?: string;
  proxySecret?: string;
}

export function resolveTidalEndpoint(
  target: 'api' | 'auth',
  pathWithQuery: string,
  proxyUrl?: string,
): string {
  const cleanPath = pathWithQuery.startsWith('/') ? pathWithQuery : `/${pathWithQuery}`;
  const cleanProxy = (proxyUrl ?? '').trim().replace(/\/+$/, '');
  if (cleanProxy) {
    return `${cleanProxy}/${target}${cleanPath}`;
  }
  return target === 'auth' ? `https://auth.tidal.com${cleanPath}` : `https://api.tidal.com${cleanPath}`;
}

export function buildTidalHeaders(
  base: Record<string, string>,
  proxy?: TidalProxyConfig,
): Record<string, string> {
  if (proxy?.proxyUrl?.trim() && proxy?.proxySecret?.trim()) {
    return { ...base, 'X-Relay-Key': proxy.proxySecret.trim() };
  }
  return base;
}

export interface TidalCountryOption {
  code: string;
  name: string;
}

export const TIDAL_COUNTRIES: TidalCountryOption[] = [
  { code: 'NZ', name: 'New Zealand' },
  { code: 'US', name: 'United States' },
  { code: 'GB', name: 'United Kingdom' },
  { code: 'AU', name: 'Australia' },
  { code: 'CA', name: 'Canada' },
  { code: 'JP', name: 'Japan' },
  { code: 'DE', name: 'Germany' },
  { code: 'FR', name: 'France' },
  { code: 'NL', name: 'Netherlands' },
  { code: 'NO', name: 'Norway' },
  { code: 'SE', name: 'Sweden' },
  { code: 'DK', name: 'Denmark' },
  { code: 'FI', name: 'Finland' },
  { code: 'BE', name: 'Belgium' },
  { code: 'CH', name: 'Switzerland' },
  { code: 'AT', name: 'Austria' },
  { code: 'IE', name: 'Ireland' },
  { code: 'LU', name: 'Luxembourg' },
  { code: 'ES', name: 'Spain' },
  { code: 'IT', name: 'Italy' },
  { code: 'PT', name: 'Portugal' },
  { code: 'PL', name: 'Poland' },
  { code: 'BR', name: 'Brazil' },
  { code: 'MX', name: 'Mexico' },
  { code: 'AR', name: 'Argentina' },
  { code: 'CO', name: 'Colombia' },
  { code: 'CL', name: 'Chile' },
  { code: 'PE', name: 'Peru' },
  { code: 'HK', name: 'Hong Kong' },
  { code: 'SG', name: 'Singapore' },
  { code: 'MY', name: 'Malaysia' },
  { code: 'TH', name: 'Thailand' },
  { code: 'ZA', name: 'South Africa' },
  { code: 'TR', name: 'Turkey' },
  { code: 'CZ', name: 'Czechia' },
  { code: 'HU', name: 'Hungary' },
  { code: 'RO', name: 'Romania' },
  { code: 'GR', name: 'Greece' },
  { code: 'SK', name: 'Slovakia' },
];

// Known public Tidal client ID strings keyed by numeric JWT `cid` claim.
const TIDAL_CLIENT_ID_BY_CID: Record<string, string> = {
  '13319': 'zU4XHVVkc2tDPo4t',
};

// Public device-flow client credentials used by open-source `tiddl` CLI (`r_usr w_usr w_sub`).
const TIDDL_PUBLIC_CLIENT_ID = Buffer.from('NE4zbjZRMXg5NUxMNUs3cA==', 'base64').toString('utf8');
const TIDDL_PUBLIC_CLIENT_SECRET = Buffer.from('b0tPWGZKVzM3MWNYNnhhWjBQeWhnR05CZE5MbEJaZDRBS0tZb3VnTWppaz0=', 'base64').toString('utf8');

export type TidalAccountStatus = 'alive' | 'rate_limited' | 'dead';

export interface TidalAccountInput {
  countryCode?: string;
  userId?: string;
  token?: string;
  refreshToken?: string;
  accessToken?: string;
  clientId?: string;
  clientSecret?: string;
  skipStreamProbe?: boolean;
  source?: 'admin' | 'donated' | 'env';
}

export interface TidalAccountRecord {
  id: string;
  countryCode: string;
  userId: string;
  refreshToken: string;
  accessToken: string;
  clientId: string;
  clientSecret: string;
  accessTokenExpiresAt: number;
  subscriptionLabel: string;
  validUntil?: string;
  supportsHiRes: boolean;
  supportsDolbyAtmos: boolean;
  playbackVerified: boolean;
  enabled: boolean;
  status: TidalAccountStatus;
  cooldownUntil: number;
  lastCheckedAt: number;
  lastUsedAt: number;
  lastLatencyMs?: number;
  lastError?: string;
  successCount: number;
  failureCount: number;
  source: 'admin' | 'donated' | 'env';
  createdAt: number;
}

export interface TidalAccountAdminView {
  id: string;
  countryCode: string;
  userId: string;
  refreshTokenPreview: string;
  accessTokenPreview: string;
  clientId: string;
  clientSecretPreview: string;
  subscriptionLabel: string;
  validUntil?: string;
  supportsHiRes: boolean;
  supportsDolbyAtmos: boolean;
  playbackVerified: boolean;
  enabled: boolean;
  status: TidalAccountStatus;
  cooldownUntil: number;
  lastCheckedAt: number;
  lastUsedAt: number;
  lastLatencyMs?: number;
  lastError?: string;
  successCount: number;
  failureCount: number;
  source: 'admin' | 'donated' | 'env';
  createdAt: number;
}

export interface TidalPoolPublicSummary {
  total: number;
  alive: number;
  rateLimited: number;
  dead: number;
  countries: string[];
  dolbyAtmosReady: number;
  persistenceBackend: 'upstash-redis' | 'supabase' | 'disk+memory' | 'memory';
}

export interface VerifyTidalResult {
  ok: boolean;
  error?: string;
  status?: TidalAccountStatus;
  userId?: string;
  countryCode?: string;
  clientId?: string;
  clientSecret?: string;
  refreshToken?: string;
  accessToken?: string;
  accessTokenExpiresAt?: number;
  subscriptionLabel?: string;
  validUntil?: string;
  supportsHiRes?: boolean;
  supportsDolbyAtmos?: boolean;
  playbackVerified?: boolean;
  activeSubscription?: boolean;
  latencyMs?: number;
  formatTested?: string;
}

export interface ParsedTidalJwt {
  type?: string;
  uid?: string | number;
  cid?: string | number;
  scope?: string;
  exp?: number;
}

export function parseTidalJwt(token: string): ParsedTidalJwt | null {
  const parts = token.trim().split('.');
  if (parts.length !== 3) return null;
  try {
    const raw = Buffer.from(parts[1], 'base64url').toString('utf8');
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' ? (obj as ParsedTidalJwt) : null;
  } catch {
    return null;
  }
}

export function resolveTidalClientId(jwtPayload: ParsedTidalJwt | null, suppliedClientId?: string): string {
  const explicit = (suppliedClientId ?? '').trim();
  if (explicit) return explicit;
  if (jwtPayload?.cid !== undefined) {
    const cidKey = String(jwtPayload.cid);
    if (TIDAL_CLIENT_ID_BY_CID[cidKey]) return TIDAL_CLIENT_ID_BY_CID[cidKey];
  }
  return 'zU4XHVVkc2tDPo4t';
}

export function resolveTidalClientCandidates(
  jwtPayload: ParsedTidalJwt | null,
  suppliedClientId?: string,
  suppliedClientSecret?: string,
): Array<{ clientId: string; clientSecret: string }> {
  const explicitId = (suppliedClientId ?? '').trim();
  const explicitSecret = (suppliedClientSecret ?? '').trim();
  if (explicitId) {
    return [{ clientId: explicitId, clientSecret: explicitSecret }];
  }
  if (jwtPayload?.cid !== undefined && TIDAL_CLIENT_ID_BY_CID[String(jwtPayload.cid)]) {
    return [{ clientId: TIDAL_CLIENT_ID_BY_CID[String(jwtPayload.cid)], clientSecret: '' }];
  }
  return [
    { clientId: TIDDL_PUBLIC_CLIENT_ID, clientSecret: TIDDL_PUBLIC_CLIENT_SECRET },
    { clientId: 'zU4XHVVkc2tDPo4t', clientSecret: '' },
  ];
}

function buildTidalAccountId(userId: string, refreshToken: string, accessToken: string): string {
  const basis = userId ? `uid:${userId}` : refreshToken || accessToken;
  const digest = createHash('sha256').update(basis).digest('hex').slice(0, 12);
  return `tdl_${digest}`;
}

function raceWithTimeout<T>(promise: PromiseLike<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>(resolve => {
    const timer = setTimeout(() => resolve(fallback), ms);
    if (typeof timer.unref === 'function') timer.unref();
    promise.then(
      val => { clearTimeout(timer); resolve(val); },
      () => { clearTimeout(timer); resolve(fallback); },
    );
  });
}

export function decodeTidalManifestUrl(body: Record<string, unknown>): {
  url?: string;
  format?: string;
  codec?: string;
  manifestType: 'none' | 'dash';
  encrypted: boolean;
} {
  const b64 = typeof body.manifest === 'string' ? body.manifest : '';
  const manifestMime = typeof body.manifestMimeType === 'string' ? body.manifestMimeType.toLowerCase() : '';
  if (!b64) return { manifestType: 'none', encrypted: false };

  let decoded = '';
  try {
    decoded = Buffer.from(b64, 'base64').toString('utf8');
  } catch {
    return { manifestType: 'none', encrypted: false };
  }

  if (manifestMime.includes('vnd.tidal.bts') || decoded.trim().startsWith('{')) {
    try {
      const json = JSON.parse(decoded) as Record<string, unknown>;
      const encryptionType = typeof json.encryptionType === 'string' ? json.encryptionType.toUpperCase() : 'NONE';
      const encrypted = encryptionType !== 'NONE' && encryptionType !== '';
      const urls = Array.isArray(json.urls) ? json.urls.filter((u): u is string => typeof u === 'string') : [];
      const firstUrl = urls.find(u => /^https:\/\//i.test(u));
      const codecs = typeof json.codecs === 'string' ? json.codecs.toLowerCase() : '';
      const mime = typeof json.mimeType === 'string' ? json.mimeType.toLowerCase() : '';

      let format = 'flac';
      if (codecs.includes('ec-3') || codecs.includes('eac3') || codecs.includes('mlp') || body.audioMode === 'DOLBY_ATMOS') {
        format = 'eac3';
      } else if (codecs.includes('ac-4') || codecs.includes('ac4')) {
        format = 'ac4';
      } else if (codecs.includes('flac') || mime.includes('flac')) {
        format = 'flac';
      } else if (codecs.includes('mp4a') || mime.includes('mp4') || mime.includes('aac')) {
        format = 'aac';
      }

      return { url: firstUrl, format, codec: codecs || undefined, manifestType: 'none', encrypted };
    } catch {
      return { manifestType: 'none', encrypted: false };
    }
  }

  if (manifestMime.includes('dash+xml') || decoded.includes('<MPD')) {
    const encrypted = /<ContentProtection/i.test(decoded) && !/cenc:default_KID="0+"/i.test(decoded);
    const baseUrlMatch = decoded.match(/<BaseURL>([^<]+)<\/BaseURL>/i);
    const directUrl = baseUrlMatch?.[1]?.trim();
    const codecsMatch = decoded.match(/codecs="([^"]+)"/i);
    const codecs = codecsMatch?.[1]?.toLowerCase() ?? '';
    let format = 'flac';
    if (codecs.includes('ec-3') || codecs.includes('eac3') || body.audioMode === 'DOLBY_ATMOS') format = 'eac3';
    else if (codecs.includes('ac-4') || codecs.includes('ac4')) format = 'ac4';
    else if (codecs.includes('flac')) format = 'flac';
    else if (codecs.includes('mp4a')) format = 'aac';

    if (directUrl && /^https:\/\//i.test(directUrl)) {
      return { url: directUrl, format, codec: codecs || undefined, manifestType: 'none', encrypted };
    }
    // Multi-segment DASH MPD without a single BaseURL cannot play cleanly inside HTMLAudioElement
    return { url: undefined, format, codec: codecs || undefined, manifestType: 'dash', encrypted };
  }

  return { manifestType: 'none', encrypted: false };
}

export async function refreshTidalAccessToken(
  refreshToken: string,
  clientId: string,
  clientSecret: string,
  fetchFn: FetchLike = fetch,
  proxy?: TidalProxyConfig,
): Promise<{
  ok: boolean;
  accessToken?: string;
  expiresAt?: number;
  userId?: string;
  countryCode?: string;
  error?: string;
  isAuthDead?: boolean;
}> {
  const params = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken.trim(),
    client_id: clientId.trim(),
  });
  const secretTrimmed = clientSecret.trim();
  if (secretTrimmed) {
    params.set('client_secret', secretTrimmed);
  }

  const reqHeaders: Record<string, string> = {
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json',
  };
  if (secretTrimmed) {
    reqHeaders.Authorization = `Basic ${Buffer.from(`${clientId.trim()}:${secretTrimmed}`).toString('base64')}`;
  }

  try {
    const res = await fetchFn(resolveTidalEndpoint('auth', '/v1/oauth2/token', proxy?.proxyUrl), {
      method: 'POST',
      headers: buildTidalHeaders(reqHeaders, proxy),
      body: params.toString(),
      signal: AbortSignal.timeout(10_000),
    });

    const body = (await res.json().catch(() => null)) as Record<string, any> | null;
    if (!res.ok || !body || typeof body.access_token !== 'string') {
      const errDesc = body?.error_description || body?.error || `HTTP ${res.status}`;
      const isAuthDead = res.status === 400 || res.status === 401 || res.status === 403;
      return { ok: false, error: `Tidal OAuth refresh failed: ${errDesc}`, isAuthDead };
    }

    const expiresIn = typeof body.expires_in === 'number' && body.expires_in > 60 ? body.expires_in : 3600;
    const userObj = body.user && typeof body.user === 'object' ? body.user : {};
    const uid = userObj.userId ?? body.user_id ?? body.userId;
    const cc = typeof userObj.countryCode === 'string' ? userObj.countryCode.toUpperCase() : undefined;

    return {
      ok: true,
      accessToken: body.access_token,
      expiresAt: Date.now() + expiresIn * 1000,
      userId: uid !== undefined ? String(uid) : undefined,
      countryCode: cc,
    };
  } catch (err: any) {
    return { ok: false, error: `Tidal OAuth network error: ${err?.message || 'timeout'}`, isAuthDead: false };
  }
}

export async function verifyTidalCredentials(
  input: TidalAccountInput,
  fetchFn: FetchLike = fetch,
  proxy?: TidalProxyConfig,
): Promise<VerifyTidalResult> {
  const combinedToken = (input.token ?? '').trim();
  let refreshToken = (input.refreshToken ?? '').trim();
  let accessToken = (input.accessToken ?? '').trim();

  if (combinedToken) {
    const parsed = parseTidalJwt(combinedToken);
    if (parsed?.type === 'o2_access' && !accessToken) {
      accessToken = combinedToken;
    } else if (!refreshToken) {
      refreshToken = combinedToken;
    }
  }

  if (!refreshToken && !accessToken) {
    return { ok: false, status: 'dead', error: 'A valid Tidal refresh_token or access_token is required.' };
  }

  const refreshJwt = refreshToken ? parseTidalJwt(refreshToken) : null;
  const accessJwt = accessToken ? parseTidalJwt(accessToken) : null;
  if (refreshJwt?.type === 'o2_access' && !accessToken) {
    accessToken = refreshToken;
    refreshToken = '';
  }

  const candidates = resolveTidalClientCandidates(refreshJwt ?? accessJwt, input.clientId, input.clientSecret);
  let clientId = candidates[0].clientId;
  let clientSecret = candidates[0].clientSecret;
  let accessTokenExpiresAt = accessJwt?.exp ? accessJwt.exp * 1000 : Date.now() + 3600_000;
  let detectedUid = (input.userId ?? '').trim() || (refreshJwt?.uid !== undefined ? String(refreshJwt.uid) : '') || (accessJwt?.uid !== undefined ? String(accessJwt.uid) : '');
  let detectedCountry = (input.countryCode ?? '').trim().toUpperCase();

  const startedAt = Date.now();

  if (refreshToken) {
    let lastRefresh: Awaited<ReturnType<typeof refreshTidalAccessToken>> = { ok: false, error: 'Failed to exchange Tidal refresh_token.' };
    for (const cand of candidates) {
      const attempt = await refreshTidalAccessToken(refreshToken, cand.clientId, cand.clientSecret, fetchFn, proxy);
      lastRefresh = attempt;
      if (attempt.ok && attempt.accessToken) {
        clientId = cand.clientId;
        clientSecret = cand.clientSecret;
        break;
      }
      // Retry alternate client preset only on client-mismatch auth failure
      if (!attempt.isAuthDead) break;
    }
    if (!lastRefresh.ok || !lastRefresh.accessToken) {
      return {
        ok: false,
        status: lastRefresh.isAuthDead ? 'dead' : 'rate_limited',
        error: lastRefresh.error || 'Failed to exchange Tidal refresh_token.',
      };
    }
    accessToken = lastRefresh.accessToken;
    accessTokenExpiresAt = lastRefresh.expiresAt ?? Date.now() + 3600_000;
    if (lastRefresh.userId) detectedUid = lastRefresh.userId;
    if (lastRefresh.countryCode && !detectedCountry) detectedCountry = lastRefresh.countryCode;
  }

  const headers = buildTidalHeaders({
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
  }, proxy);

  // Resolve session details if UID or countryCode is missing
  if (!detectedUid || !detectedCountry) {
    try {
      const sessRes = await fetchFn(resolveTidalEndpoint('api', '/v1/sessions', proxy?.proxyUrl), {
        headers,
        signal: AbortSignal.timeout(8_000),
      });
      if (sessRes.status === 401 || sessRes.status === 403) {
        return { ok: false, status: 'dead', error: `Tidal /sessions rejected token (HTTP ${sessRes.status}).` };
      }
      if (sessRes.ok) {
        const sess = (await sessRes.json().catch(() => null)) as Record<string, any> | null;
        if (sess) {
          if (!detectedUid && sess.userId !== undefined) detectedUid = String(sess.userId);
          if (!detectedCountry && typeof sess.countryCode === 'string') detectedCountry = sess.countryCode.toUpperCase();
        }
      }
    } catch {
      // Proceed if UID & country already known
    }
  }

  if (!detectedCountry) detectedCountry = 'US';
  if (!/^[A-Z]{2}$/.test(detectedCountry)) {
    return { ok: false, status: 'dead', error: 'Country code must be a valid 2-letter ISO code (e.g. NZ, US, GB).' };
  }
  if (!detectedUid) {
    return { ok: false, status: 'dead', error: 'Could not determine Tidal User ID from token or /sessions.' };
  }

  // Check active subscription & audio tier
  let subscriptionLabel = 'PREMIUM';
  let validUntil: string | undefined;
  let supportsHiRes = true;
  let supportsDolbyAtmos = true;
  let activeSubscription = false;

  try {
    const subRes = await fetchFn(
      resolveTidalEndpoint(
        'api',
        `/v1/users/${encodeURIComponent(detectedUid)}/subscription?countryCode=${encodeURIComponent(detectedCountry)}`,
        proxy?.proxyUrl,
      ),
      { headers, signal: AbortSignal.timeout(8_000) },
    );

    if (subRes.status === 401 || subRes.status === 403) {
      return { ok: false, status: 'dead', error: `Tidal rejected user subscription check (HTTP ${subRes.status}).` };
    }
    if (subRes.status === 429) {
      return { ok: false, status: 'rate_limited', error: 'Tidal rate-limited validation (HTTP 429).' };
    }
    if (!subRes.ok) {
      return { ok: false, status: 'dead', error: `Tidal subscription endpoint returned HTTP ${subRes.status}.` };
    }

    const sub = (await subRes.json().catch(() => null)) as Record<string, any> | null;
    const statusStr = typeof sub?.status === 'string' ? sub.status.toUpperCase() : '';
    const subType = typeof sub?.subscription?.type === 'string' ? sub.subscription.type.toUpperCase() : 'PREMIUM';
    const highest = typeof sub?.highestSoundQuality === 'string' ? sub.highestSoundQuality.toUpperCase() : 'LOSSLESS';
    const premiumAccess = sub?.premiumAccess === true;
    activeSubscription = statusStr === 'ACTIVE' && premiumAccess;

    if (!activeSubscription) {
      return {
        ok: false,
        status: 'dead',
        activeSubscription: false,
        error: `Tidal account is not an active Premium/HiFi subscription (status=${statusStr || 'UNKNOWN'}, premiumAccess=${String(sub?.premiumAccess)}).`,
      };
    }

    subscriptionLabel = `${subType} · ${highest}`;
    validUntil = typeof sub?.validUntil === 'string' ? sub.validUntil : undefined;
    supportsHiRes = highest.includes('HI_RES') || subType.includes('HIFI') || subType.includes('PREMIUM');
    supportsDolbyAtmos = premiumAccess;
  } catch (err: any) {
    return {
      ok: false,
      status: 'rate_limited',
      error: `Tidal subscription check failed: ${err?.message || 'timeout'}`,
    };
  }

  // Probe live stream resolution across well-known catalog tracks
  const probeTracks = ['251380837', '20115564', '77646169'];
  const qualityOrder = ['HI_RES_LOSSLESS', 'LOSSLESS', 'HIGH'];
  let playbackVerified = false;
  let lastProbeError = '';
  let saw4005 = false;
  let formatTested: string | undefined;

  for (const tid of probeTracks) {
    if (playbackVerified) break;
    for (const q of qualityOrder) {
      try {
        const pParams = new URLSearchParams({
          audioquality: q,
          playbackmode: 'STREAM',
          assetpresentation: 'FULL',
          immersiveaudio: 'false',
          countryCode: detectedCountry,
        });
        const probeEndpoint = resolveTidalEndpoint(
          'api',
          `/v1/tracks/${tid}/playbackinfopostpaywall?${pParams.toString()}`,
          proxy?.proxyUrl,
        );

        const pRes = await fetchFn(probeEndpoint, { headers, signal: AbortSignal.timeout(8_000) });
        if (pRes.status === 429) {
          return { ok: false, status: 'rate_limited', error: 'Tidal rate-limited playback probe (HTTP 429).' };
        }
        const pBody = (await pRes.json().catch(() => null)) as Record<string, any> | null;
        if (pRes.ok && pBody) {
          const decoded = decodeTidalManifestUrl(pBody);
          if (decoded.url && !decoded.encrypted) {
            playbackVerified = true;
            formatTested = `${q}${decoded.format ? ` (${decoded.format.toUpperCase()})` : ''}`;
            break;
          }
          if (decoded.manifestType === 'dash' && !decoded.encrypted && q === 'HI_RES_LOSSLESS') {
            // Segmented Hi-Res DASH ok; continue loop to confirm LOSSLESS BTS URL as well
            continue;
          }
        } else if (pBody?.subStatus === 4005) {
          saw4005 = true;
          lastProbeError = 'HTTP 401 subStatus 4005: Asset is not ready for playback';
          break; // Track-level or client/region-level 4005; test next track
        } else if (pRes.status === 401 || pRes.status === 403) {
          lastProbeError = pBody?.userMessage || `HTTP ${pRes.status}`;
        }
      } catch (err: any) {
        lastProbeError = err?.message || 'Playback probe error';
      }
    }
  }

  const latencyMs = Date.now() - startedAt;

  if (!playbackVerified && !input.skipStreamProbe) {
    const hint = saw4005
      ? `Active subscription verified (${subscriptionLabel}, region ${detectedCountry}), but playbackinfopostpaywall returned subStatus 4005 ("Asset is not ready for playback") — either this server IP region is geo-blocked by Tidal or this OAuth client lacks playback entitlement. Enable "Allow Active Subscription Override" in /admin to add anyway, or supply a FireTV/Desktop/Web PKCE token.`
      : `Subscription active (${subscriptionLabel}), but live stream probe failed: ${lastProbeError || 'No stream URL returned'}.`;
    return {
      ok: false,
      status: 'dead',
      activeSubscription,
      userId: detectedUid,
      countryCode: detectedCountry,
      subscriptionLabel,
      validUntil,
      error: hint,
    };
  }

  return {
    ok: true,
    status: 'alive',
    activeSubscription,
    userId: detectedUid,
    countryCode: detectedCountry,
    clientId,
    clientSecret,
    refreshToken,
    accessToken,
    accessTokenExpiresAt,
    subscriptionLabel,
    validUntil,
    supportsHiRes,
    supportsDolbyAtmos,
    playbackVerified,
    latencyMs,
    formatTested: formatTested ?? (input.skipStreamProbe ? 'subscription-verified (override)' : 'HI_RES_LOSSLESS'),
  };
}

export class TidalAccountPool {
  private accounts = new Map<string, TidalAccountRecord>();
  private rrCursor = 0;
  private redisUrl?: string;
  private redisToken?: string;
  private supabase: SupabaseClient | null = null;
  private supabaseBrokenUntil = 0;
  private diskPath?: string;
  private persistenceMode: TidalPoolPublicSummary['persistenceBackend'] = 'memory';
  private loadedRemote = false;
  private loadPromise: Promise<void> | null = null;
  private persistTimer?: ReturnType<typeof setTimeout>;
  private fetchImpl: FetchLike = fetch;
  private proxyConfig: TidalProxyConfig = {};

  configure(config: Config, fetchImpl?: FetchLike): void {
    if (fetchImpl) this.fetchImpl = fetchImpl;
    this.proxyConfig = {
      proxyUrl: config.tidalProxyUrl?.trim() || undefined,
      proxySecret: config.tidalProxySecret?.trim() || undefined,
    };
    this.accounts.clear();
    this.loadedRemote = false;
    this.loadPromise = null;
    this.redisUrl = undefined;
    this.redisToken = undefined;
    this.supabase = null;
    this.persistenceMode = 'memory';

    if (config.redisRestUrl && config.redisRestToken) {
      this.redisUrl = config.redisRestUrl.replace(/\/+$/, '');
      this.redisToken = config.redisRestToken;
      this.persistenceMode = 'upstash-redis';
    } else {
      const sbKey = config.supabaseServiceKey || config.supabaseKey;
      if (config.supabaseUrl && sbKey && process.env.DISABLE_SUPABASE !== 'true') {
        try {
          this.supabase = createClient(config.supabaseUrl, sbKey, {
            auth: { persistSession: false },
          });
          this.persistenceMode = 'supabase';
        } catch {
          this.supabase = null;
        }
      }
    }

    try {
      if (config.tidalAccountsFilePath) {
        this.diskPath = config.tidalAccountsFilePath;
      } else if (process.env.VERCEL === '1') {
        this.diskPath = path.join(os.tmpdir(), 'rezen-tidal-accounts-v1.json');
      } else if (process.env.NODE_ENV !== 'test') {
        this.diskPath = path.resolve(process.cwd(), '.rezen-cache', 'tidal-accounts-v1.json');
      } else {
        this.diskPath = undefined;
      }
      if (this.diskPath && this.persistenceMode === 'memory') {
        this.persistenceMode = 'disk+memory';
      }
      this.loadFromDiskSync();
    } catch {
      this.diskPath = undefined;
    }

    this.seedFromEnv(config);
  }

  setFetchImpl(fetchImpl: FetchLike): void {
    this.fetchImpl = fetchImpl;
  }

  getProxyConfig(): TidalProxyConfig {
    return { ...this.proxyConfig };
  }

  private seedFromEnv(config: Config): void {
    const candidates: TidalAccountInput[] = [];

    if (config.tidalAccountsJson) {
      try {
        const parsed = JSON.parse(config.tidalAccountsJson);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (item && typeof item === 'object' && (item.refreshToken || item.accessToken || item.token)) {
              candidates.push({
                countryCode: item.countryCode || 'US',
                userId: item.userId || '',
                refreshToken: item.refreshToken || '',
                accessToken: item.accessToken || '',
                token: item.token || '',
                clientId: item.clientId || '',
                clientSecret: item.clientSecret || '',
                source: 'env',
              });
            }
          }
        }
      } catch {
        // Ignore malformed TIDAL_ACCOUNTS_JSON
      }
    }

    if (config.tidalRefreshToken || config.tidalAccessToken) {
      candidates.push({
        countryCode: config.tidalCountryCode || 'US',
        userId: config.tidalUserId || '',
        refreshToken: config.tidalRefreshToken || '',
        accessToken: config.tidalAccessToken || '',
        clientId: config.tidalClientId || '',
        clientSecret: config.tidalClientSecret || '',
        source: 'env',
      });
    }

    const now = Date.now();
    for (const c of candidates) {
      const rt = (c.refreshToken ?? c.token ?? '').trim();
      const at = (c.accessToken ?? '').trim();
      const jwt = parseTidalJwt(rt || at);
      const uid = (c.userId ?? '').trim() || (jwt?.uid !== undefined ? String(jwt.uid) : 'env-user');
      const id = buildTidalAccountId(uid, rt, at);
      if (!this.accounts.has(id)) {
        this.accounts.set(id, {
          id,
          countryCode: (c.countryCode || 'US').toUpperCase(),
          userId: uid,
          refreshToken: rt,
          accessToken: at,
          clientId: resolveTidalClientId(jwt, c.clientId),
          clientSecret: (c.clientSecret ?? '').trim(),
          accessTokenExpiresAt: at && jwt?.exp ? jwt.exp * 1000 : 0,
          subscriptionLabel: 'env-seeded',
          supportsHiRes: true,
          supportsDolbyAtmos: true,
          playbackVerified: false,
          enabled: true,
          status: 'alive',
          cooldownUntil: 0,
          lastCheckedAt: now,
          lastUsedAt: 0,
          successCount: 0,
          failureCount: 0,
          source: 'env',
          createdAt: now,
        });
      }
    }
  }

  private isSupabaseReady(): boolean {
    return Boolean(this.supabase) && Date.now() > this.supabaseBrokenUntil;
  }

  private tripSupabase(): void {
    this.supabaseBrokenUntil = Date.now() + 60_000;
  }

  private async redisCmd<T = unknown>(...args: Array<string | number>): Promise<T | null> {
    if (!this.redisUrl || !this.redisToken) return null;
    try {
      const res = await this.fetchImpl(this.redisUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.redisToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(args),
        signal: AbortSignal.timeout(1500),
      });
      if (!res.ok) return null;
      const body = (await res.json()) as { result?: T };
      return body.result ?? null;
    } catch {
      return null;
    }
  }

  private loadFromDiskSync(): void {
    if (!this.diskPath || !fs.existsSync(this.diskPath)) return;
    try {
      const raw = fs.readFileSync(this.diskPath, 'utf8');
      const items = JSON.parse(raw);
      if (Array.isArray(items)) {
        for (const item of items) {
          if (item && typeof item === 'object' && typeof item.id === 'string' && (item.refreshToken || item.accessToken)) {
            this.accounts.set(item.id, item as TidalAccountRecord);
          }
        }
      }
    } catch {
      // Ignore corrupt snapshot
    }
  }

  private flushDiskSync(): void {
    if (!this.diskPath) return;
    try {
      const dir = path.dirname(this.diskPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(this.diskPath, JSON.stringify(Array.from(this.accounts.values())), 'utf8');
    } catch {
      // Ignore read-only fs errors
    }
  }

  private scheduleDiskFlush(): void {
    if (!this.diskPath) return;
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => this.flushDiskSync(), 150);
    if (typeof this.persistTimer.unref === 'function') this.persistTimer.unref();
  }

  async ensureLoaded(): Promise<void> {
    if (this.loadedRemote) return;
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = this.loadRemoteInternal().finally(() => {
      this.loadedRemote = true;
      this.loadPromise = null;
    });
    return this.loadPromise;
  }

  private async loadRemoteInternal(): Promise<void> {
    if (this.redisUrl && this.redisToken) {
      const mapResult = await raceWithTimeout(
        this.redisCmd<Record<string, string> | string[]>('HGETALL', 'rezen:tidal_accounts'),
        800,
        null,
      );
      if (Array.isArray(mapResult)) {
        for (let i = 0; i < mapResult.length; i += 2) {
          try {
            const parsed = JSON.parse(mapResult[i + 1]) as TidalAccountRecord;
            if (parsed?.id) this.accounts.set(parsed.id, parsed);
          } catch {}
        }
      } else if (mapResult && typeof mapResult === 'object') {
        for (const raw of Object.values(mapResult)) {
          try {
            const parsed = JSON.parse(String(raw)) as TidalAccountRecord;
            if (parsed?.id) this.accounts.set(parsed.id, parsed);
          } catch {}
        }
      }
      this.scheduleDiskFlush();
      return;
    }

    if (this.isSupabaseReady()) {
      try {
        const res = await raceWithTimeout(
          this.supabase!.from('tidal_accounts').select('*'),
          1200,
          { data: null, error: new Error('timeout') } as any,
        );
        if (!res.error && Array.isArray(res.data)) {
          for (const row of res.data as any[]) {
            if (row?.id && (row.refresh_token || row.access_token)) {
              this.accounts.set(row.id, {
                id: row.id,
                countryCode: String(row.country_code || 'US').toUpperCase(),
                userId: String(row.user_id || ''),
                refreshToken: String(row.refresh_token || ''),
                accessToken: String(row.access_token || ''),
                clientId: String(row.client_id || ''),
                clientSecret: String(row.client_secret || ''),
                accessTokenExpiresAt: Number(row.access_token_expires_at || 0),
                subscriptionLabel: String(row.subscription_label || 'PREMIUM'),
                validUntil: row.valid_until || undefined,
                supportsHiRes: row.supports_hires !== false,
                supportsDolbyAtmos: row.supports_dolby_atmos !== false,
                playbackVerified: Boolean(row.playback_verified),
                enabled: row.enabled !== false,
                status: (row.status as TidalAccountStatus) || 'alive',
                cooldownUntil: Number(row.cooldown_until || 0),
                lastCheckedAt: Number(row.last_checked_at || 0),
                lastUsedAt: Number(row.last_used_at || 0),
                lastLatencyMs: typeof row.last_latency_ms === 'number' ? row.last_latency_ms : undefined,
                lastError: row.last_error || undefined,
                successCount: Number(row.success_count || 0),
                failureCount: Number(row.failure_count || 0),
                source: (row.source as any) || 'admin',
                createdAt: Number(row.created_at || Date.now()),
              });
            }
          }
          this.scheduleDiskFlush();
        } else if (res.error) {
          this.tripSupabase();
        }
      } catch {
        this.tripSupabase();
      }
    }
  }

  private async saveAccountRemoteAsync(rec: TidalAccountRecord): Promise<void> {
    this.scheduleDiskFlush();
    if (this.redisUrl && this.redisToken) {
      await raceWithTimeout(
        this.redisCmd('HSET', 'rezen:tidal_accounts', rec.id, JSON.stringify(rec)),
        800,
        null,
      );
      return;
    }

    if (this.isSupabaseReady()) {
      try {
        const res = await raceWithTimeout(
          this.supabase!.from('tidal_accounts').upsert({
            id: rec.id,
            country_code: rec.countryCode,
            user_id: rec.userId,
            refresh_token: rec.refreshToken || null,
            access_token: rec.accessToken || null,
            client_id: rec.clientId || null,
            client_secret: rec.clientSecret || null,
            access_token_expires_at: rec.accessTokenExpiresAt,
            subscription_label: rec.subscriptionLabel,
            valid_until: rec.validUntil ?? null,
            supports_hires: rec.supportsHiRes,
            supports_dolby_atmos: rec.supportsDolbyAtmos,
            playback_verified: rec.playbackVerified,
            enabled: rec.enabled,
            status: rec.status,
            cooldown_until: rec.cooldownUntil,
            last_checked_at: rec.lastCheckedAt,
            last_used_at: rec.lastUsedAt,
            last_latency_ms: rec.lastLatencyMs ?? null,
            last_error: rec.lastError ?? null,
            success_count: rec.successCount,
            failure_count: rec.failureCount,
            source: rec.source,
            created_at: rec.createdAt,
          }),
          1200,
          { error: new Error('timeout') } as any,
        );
        if (res?.error) this.tripSupabase();
      } catch {
        this.tripSupabase();
      }
    }
  }

  private async deleteAccountRemoteAsync(id: string): Promise<void> {
    this.scheduleDiskFlush();
    if (this.redisUrl && this.redisToken) {
      await raceWithTimeout(this.redisCmd('HDEL', 'rezen:tidal_accounts', id), 800, null);
      return;
    }
    if (this.isSupabaseReady()) {
      try {
        await raceWithTimeout(this.supabase!.from('tidal_accounts').delete().eq('id', id), 1200, null);
      } catch {
        this.tripSupabase();
      }
    }
  }

  async verifyAndAddAccount(input: TidalAccountInput): Promise<{
    ok: boolean;
    error?: string;
    account?: TidalAccountAdminView;
    verification?: VerifyTidalResult;
  }> {
    await this.ensureLoaded();
    const verification = await verifyTidalCredentials(input, this.fetchImpl, this.proxyConfig);
    if (!verification.ok || !verification.accessToken) {
      return { ok: false, error: verification.error || 'Tidal account verification failed.', verification };
    }

    const now = Date.now();
    const uid = verification.userId || (input.userId ?? '').trim();
    const rt = (verification.refreshToken ?? input.refreshToken ?? '').trim();
    const at = verification.accessToken;
    const id = buildTidalAccountId(uid, rt, at);
    const existing = this.accounts.get(id);

    const record: TidalAccountRecord = {
      id,
      countryCode: verification.countryCode || (input.countryCode ?? 'US').toUpperCase(),
      userId: uid,
      refreshToken: rt,
      accessToken: at,
      clientId: verification.clientId || (input.clientId ?? '').trim(),
      clientSecret: verification.clientSecret ?? (input.clientSecret ?? '').trim(),
      accessTokenExpiresAt: verification.accessTokenExpiresAt ?? now + 3600_000,
      subscriptionLabel: verification.subscriptionLabel || 'PREMIUM',
      validUntil: verification.validUntil,
      supportsHiRes: verification.supportsHiRes !== false,
      supportsDolbyAtmos: verification.supportsDolbyAtmos !== false,
      playbackVerified: verification.playbackVerified === true,
      enabled: existing?.enabled ?? true,
      status: 'alive',
      cooldownUntil: 0,
      lastCheckedAt: now,
      lastUsedAt: existing?.lastUsedAt ?? 0,
      lastLatencyMs: verification.latencyMs,
      lastError: verification.playbackVerified ? undefined : 'Subscription active (stream probe skipped)',
      successCount: (existing?.successCount ?? 0) + 1,
      failureCount: existing?.failureCount ?? 0,
      source: input.source ?? existing?.source ?? 'admin',
      createdAt: existing?.createdAt ?? now,
    };

    this.accounts.set(id, record);
    await this.saveAccountRemoteAsync(record);
    return {
      ok: true,
      account: this.toAdminView(record),
      verification,
    };
  }

  async ensureValidAccessToken(account: TidalAccountRecord, forceRefresh = false): Promise<string | null> {
    const now = Date.now();
    if (!forceRefresh && account.accessToken && account.accessTokenExpiresAt > now + 120_000) {
      return account.accessToken;
    }
    if (!account.refreshToken) {
      return account.accessToken || null;
    }
    const refreshJwt = parseTidalJwt(account.refreshToken);
    const candidates = resolveTidalClientCandidates(
      refreshJwt,
      account.clientId || undefined,
      account.clientSecret || undefined,
    );
    // Also allow fallback presets when an older record saved a clientId without clientSecret
    if (!account.clientSecret && account.clientId) {
      for (const fallback of resolveTidalClientCandidates(refreshJwt)) {
        if (fallback.clientId !== account.clientId || fallback.clientSecret) {
          candidates.push(fallback);
        }
      }
    }

    let refreshed: Awaited<ReturnType<typeof refreshTidalAccessToken>> = {
      ok: false,
      error: 'Failed to refresh Tidal access token.',
    };
    let matchedCandidate = candidates[0];
    for (const cand of candidates) {
      const attempt = await refreshTidalAccessToken(
        account.refreshToken,
        cand.clientId,
        cand.clientSecret,
        this.fetchImpl,
        this.proxyConfig,
      );
      refreshed = attempt;
      if (attempt.ok && attempt.accessToken) {
        matchedCandidate = cand;
        break;
      }
      if (!attempt.isAuthDead) break;
    }

    if (!refreshed.ok || !refreshed.accessToken) {
      if (refreshed.isAuthDead) {
        await this.recordFailure(account.id, 'dead', refreshed.error || 'Refresh token revoked');
      }
      return null;
    }
    account.clientId = matchedCandidate.clientId;
    account.clientSecret = matchedCandidate.clientSecret;
    account.accessToken = refreshed.accessToken;
    account.accessTokenExpiresAt = refreshed.expiresAt ?? now + 3600_000;
    if (refreshed.countryCode) account.countryCode = refreshed.countryCode;
    if (refreshed.userId) account.userId = refreshed.userId;
    await this.saveAccountRemoteAsync(account);
    return account.accessToken;
  }

  async checkAccountHealth(id: string): Promise<TidalAccountAdminView | null> {
    await this.ensureLoaded();
    const rec = this.accounts.get(id);
    if (!rec) return null;

    const verification = await verifyTidalCredentials(
      {
        countryCode: rec.countryCode,
        userId: rec.userId,
        refreshToken: rec.refreshToken,
        accessToken: rec.accessToken,
        clientId: rec.clientId,
        clientSecret: rec.clientSecret,
      },
      this.fetchImpl,
      this.proxyConfig,
    );

    const now = Date.now();
    rec.lastCheckedAt = now;
    if (verification.ok && verification.accessToken) {
      rec.status = 'alive';
      rec.cooldownUntil = 0;
      rec.accessToken = verification.accessToken;
      rec.accessTokenExpiresAt = verification.accessTokenExpiresAt ?? now + 3600_000;
      rec.lastLatencyMs = verification.latencyMs;
      rec.lastError = undefined;
      rec.playbackVerified = verification.playbackVerified === true;
      rec.supportsHiRes = verification.supportsHiRes !== false;
      rec.supportsDolbyAtmos = verification.supportsDolbyAtmos !== false;
      if (verification.subscriptionLabel) rec.subscriptionLabel = verification.subscriptionLabel;
      if (verification.validUntil) rec.validUntil = verification.validUntil;
      if (verification.countryCode) rec.countryCode = verification.countryCode;
    } else {
      rec.status = verification.status === 'rate_limited' ? 'rate_limited' : 'dead';
      if (rec.status === 'rate_limited') rec.cooldownUntil = now + 120_000;
      rec.lastError = verification.error || 'Health check failed';
    }

    await this.saveAccountRemoteAsync(rec);
    return this.toAdminView(rec);
  }

  async checkAllHealth(): Promise<TidalAccountAdminView[]> {
    await this.ensureLoaded();
    const results: TidalAccountAdminView[] = [];
    for (const id of Array.from(this.accounts.keys())) {
      const checked = await this.checkAccountHealth(id);
      if (checked) results.push(checked);
    }
    return results;
  }

  async setAccountEnabled(id: string, enabled: boolean): Promise<TidalAccountAdminView | null> {
    await this.ensureLoaded();
    const rec = this.accounts.get(id);
    if (!rec) return null;
    rec.enabled = enabled;
    await this.saveAccountRemoteAsync(rec);
    return this.toAdminView(rec);
  }

  async removeAccount(id: string): Promise<boolean> {
    await this.ensureLoaded();
    const existed = this.accounts.delete(id);
    if (existed) {
      await this.deleteAccountRemoteAsync(id);
    }
    return existed;
  }

  async getSelectableAccounts(): Promise<TidalAccountRecord[]> {
    await this.ensureLoaded();
    const now = Date.now();
    const eligible: TidalAccountRecord[] = [];
    for (const rec of this.accounts.values()) {
      if (!rec.enabled) continue;
      if (rec.status === 'alive') {
        eligible.push(rec);
      } else if (rec.status === 'rate_limited' && rec.cooldownUntil <= now) {
        rec.status = 'alive';
        rec.cooldownUntil = 0;
        eligible.push(rec);
      }
    }
    if (eligible.length <= 1) return eligible;
    const offset = this.rrCursor % eligible.length;
    this.rrCursor = (this.rrCursor + 1) % eligible.length;
    return [...eligible.slice(offset), ...eligible.slice(0, offset)];
  }

  async recordSuccess(id: string, latencyMs: number): Promise<void> {
    const rec = this.accounts.get(id);
    if (!rec) return;
    rec.status = 'alive';
    rec.cooldownUntil = 0;
    rec.lastUsedAt = Date.now();
    rec.lastCheckedAt = Date.now();
    rec.lastLatencyMs = latencyMs;
    rec.lastError = undefined;
    rec.successCount += 1;
    this.scheduleDiskFlush();
    if (this.redisUrl && this.redisToken) {
      await raceWithTimeout(
        this.redisCmd('HSET', 'rezen:tidal_accounts', rec.id, JSON.stringify(rec)),
        400,
        null,
      );
    }
  }

  async recordFailure(id: string, kind: 'rate_limited' | 'dead', errorMessage: string): Promise<void> {
    const rec = this.accounts.get(id);
    if (!rec) return;
    const now = Date.now();
    rec.lastUsedAt = now;
    rec.lastCheckedAt = now;
    rec.status = kind;
    rec.lastError = errorMessage.slice(0, 200);
    rec.failureCount += 1;
    if (kind === 'rate_limited') {
      rec.cooldownUntil = now + 120_000;
    }
    this.scheduleDiskFlush();
    if (this.redisUrl && this.redisToken) {
      await raceWithTimeout(
        this.redisCmd('HSET', 'rezen:tidal_accounts', rec.id, JSON.stringify(rec)),
        400,
        null,
      );
    }
  }

  async listAdminAccounts(): Promise<{ summary: TidalPoolPublicSummary; accounts: TidalAccountAdminView[] }> {
    await this.ensureLoaded();
    const list = Array.from(this.accounts.values())
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(rec => this.toAdminView(rec));
    return {
      summary: this.computeSummary(),
      accounts: list,
    };
  }

  async getPublicSummary(): Promise<TidalPoolPublicSummary> {
    await this.ensureLoaded();
    return this.computeSummary();
  }

  getPublicSummarySync(): TidalPoolPublicSummary {
    return this.computeSummary();
  }

  private computeSummary(): TidalPoolPublicSummary {
    const now = Date.now();
    let alive = 0;
    let rateLimited = 0;
    let dead = 0;
    let dolbyAtmosReady = 0;
    const countries = new Set<string>();

    for (const rec of this.accounts.values()) {
      countries.add(rec.countryCode);
      if (!rec.enabled) {
        dead++;
        continue;
      }
      if (rec.status === 'alive' || (rec.status === 'rate_limited' && rec.cooldownUntil <= now)) {
        alive++;
        if (rec.supportsDolbyAtmos) dolbyAtmosReady++;
      } else if (rec.status === 'rate_limited') {
        rateLimited++;
      } else {
        dead++;
      }
    }

    return {
      total: this.accounts.size,
      alive,
      rateLimited,
      dead,
      countries: Array.from(countries).sort(),
      dolbyAtmosReady,
      persistenceBackend: this.persistenceMode,
    };
  }

  private toAdminView(rec: TidalAccountRecord): TidalAccountAdminView {
    return {
      id: rec.id,
      countryCode: rec.countryCode,
      userId: rec.userId,
      refreshTokenPreview: rec.refreshToken ? maskCredential(rec.refreshToken) : '—',
      accessTokenPreview: rec.accessToken ? maskCredential(rec.accessToken) : '—',
      clientId: rec.clientId,
      clientSecretPreview: rec.clientSecret ? maskCredential(rec.clientSecret, 4, 4) : '—',
      subscriptionLabel: rec.subscriptionLabel,
      validUntil: rec.validUntil,
      supportsHiRes: rec.supportsHiRes,
      supportsDolbyAtmos: rec.supportsDolbyAtmos,
      playbackVerified: rec.playbackVerified,
      enabled: rec.enabled,
      status: rec.status === 'rate_limited' && rec.cooldownUntil <= Date.now() ? 'alive' : rec.status,
      cooldownUntil: rec.cooldownUntil,
      lastCheckedAt: rec.lastCheckedAt,
      lastUsedAt: rec.lastUsedAt,
      lastLatencyMs: rec.lastLatencyMs,
      lastError: rec.lastError,
      successCount: rec.successCount,
      failureCount: rec.failureCount,
      source: rec.source,
      createdAt: rec.createdAt,
    };
  }
}

export const tidalPool = new TidalAccountPool();
