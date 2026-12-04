import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Config } from './config.js';

export const QOBUZ_API_BASE = 'https://www.qobuz.com/api.json/0.2';

export interface QobuzCountryOption {
  code: string;
  name: string;
}

export const QOBUZ_COUNTRIES: QobuzCountryOption[] = [
  { code: 'JP', name: 'Japan' },
  { code: 'US', name: 'United States' },
  { code: 'GB', name: 'United Kingdom' },
  { code: 'FR', name: 'France' },
  { code: 'DE', name: 'Germany' },
  { code: 'CA', name: 'Canada' },
  { code: 'AU', name: 'Australia' },
  { code: 'NZ', name: 'New Zealand' },
  { code: 'NL', name: 'Netherlands' },
  { code: 'BE', name: 'Belgium' },
  { code: 'CH', name: 'Switzerland' },
  { code: 'AT', name: 'Austria' },
  { code: 'IE', name: 'Ireland' },
  { code: 'LU', name: 'Luxembourg' },
  { code: 'ES', name: 'Spain' },
  { code: 'IT', name: 'Italy' },
  { code: 'PT', name: 'Portugal' },
  { code: 'SE', name: 'Sweden' },
  { code: 'NO', name: 'Norway' },
  { code: 'DK', name: 'Denmark' },
  { code: 'FI', name: 'Finland' },
  { code: 'BR', name: 'Brazil' },
  { code: 'MX', name: 'Mexico' },
  { code: 'AR', name: 'Argentina' },
  { code: 'CO', name: 'Colombia' },
  { code: 'CL', name: 'Chile' },
  { code: 'PE', name: 'Peru' },
];

export type QobuzAccountStatus = 'alive' | 'rate_limited' | 'dead';

export interface QobuzAccountInput {
  countryCode?: string;
  userId?: string;
  userAuthToken: string;
  appId: string;
  appSecret: string;
  source?: 'admin' | 'donated' | 'env';
}

export interface QobuzAccountRecord {
  id: string;
  countryCode: string;
  userId: string;
  userAuthToken: string;
  appId: string;
  appSecret: string;
  subscriptionLabel: string;
  enabled: boolean;
  status: QobuzAccountStatus;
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

export interface QobuzAccountAdminView {
  id: string;
  countryCode: string;
  userId: string;
  tokenPreview: string;
  appId: string;
  secretPreview: string;
  subscriptionLabel: string;
  enabled: boolean;
  status: QobuzAccountStatus;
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

export interface QobuzPoolPublicSummary {
  total: number;
  alive: number;
  rateLimited: number;
  dead: number;
  countries: string[];
  persistenceBackend: 'upstash-redis' | 'supabase' | 'disk+memory' | 'memory';
}

export interface VerifyQobuzResult {
  ok: boolean;
  error?: string;
  status?: QobuzAccountStatus;
  userId?: string;
  countryCode?: string;
  subscriptionLabel?: string;
  latencyMs?: number;
  formatTested?: string;
}

export function signQobuzGetFileUrl(trackId: string, formatId: string, timestampSec: number, appSecret: string): string {
  const payload = `trackgetFileUrlformat_id${formatId}intentstreamtrack_id${trackId}${timestampSec}${appSecret}`;
  return createHash('md5').update(payload).digest('hex');
}

export function maskCredential(value: string, head = 5, tail = 4): string {
  const clean = value.trim();
  if (clean.length <= head + tail) return '••••••';
  return `${clean.slice(0, head)}••••${clean.slice(-tail)}`;
}

function buildAccountId(userId: string, appId: string, token: string): string {
  const basis = userId ? `${userId}:${appId}` : `${token}:${appId}`;
  const digest = createHash('sha256').update(basis).digest('hex').slice(0, 12);
  return `qob_${digest}`;
}

function raceWithTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>(resolve => {
    const timer = setTimeout(() => resolve(fallback), ms);
    if (typeof timer.unref === 'function') timer.unref();
    promise.then(
      val => { clearTimeout(timer); resolve(val); },
      () => { clearTimeout(timer); resolve(fallback); },
    );
  });
}

export type FetchLike = typeof fetch;

export async function verifyQobuzCredentials(
  input: QobuzAccountInput,
  fetchFn: FetchLike = fetch,
): Promise<VerifyQobuzResult> {
  const token = (input.userAuthToken ?? '').trim();
  const appId = (input.appId ?? '').trim();
  const appSecret = (input.appSecret ?? '').trim();
  const suppliedUserId = (input.userId ?? '').trim();
  const requestedCountry = (input.countryCode ?? '').trim().toUpperCase();

  if (!token || token.length < 16) {
    return { ok: false, status: 'dead', error: 'A valid Qobuz user_auth_token is required.' };
  }
  if (!appId || !/^[a-zA-Z0-9_-]{3,32}$/.test(appId)) {
    return { ok: false, status: 'dead', error: 'A valid numeric/string Qobuz app_id is required.' };
  }
  if (!appSecret || appSecret.length < 12) {
    return { ok: false, status: 'dead', error: 'A valid Qobuz app_secret is required for signed stream URLs.' };
  }
  if (requestedCountry && !/^[A-Z]{2}$/.test(requestedCountry)) {
    return { ok: false, status: 'dead', error: 'Country code must be a 2-letter ISO code (e.g. JP, US, GB).' };
  }

  const startMs = Date.now();

  // Step 1: Validate token + resolve user profile via /user/login
  let resolvedUserId = suppliedUserId;
  let resolvedCountry = requestedCountry || 'US';
  let subscriptionLabel = 'verified';

  try {
    const loginUrl = `${QOBUZ_API_BASE}/user/login?user_auth_token=${encodeURIComponent(token)}&app_id=${encodeURIComponent(appId)}`;
    const loginRes = await fetchFn(loginUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });

    if (loginRes.status === 429) {
      return { ok: false, status: 'rate_limited', error: 'Qobuz API rate-limited this verification (HTTP 429). Retry shortly.' };
    }

    const loginJson = (await loginRes.json().catch(() => null)) as Record<string, any> | null;
    if (!loginRes.ok || !loginJson?.user) {
      const msg = typeof loginJson?.message === 'string' ? loginJson.message : `HTTP ${loginRes.status}`;
      return { ok: false, status: 'dead', error: `Token or app_id rejected by Qobuz: ${msg}` };
    }

    const userObj = loginJson.user;
    if (userObj.id !== undefined && userObj.id !== null) {
      resolvedUserId = String(userObj.id).trim();
    }
    if (suppliedUserId && resolvedUserId && suppliedUserId !== resolvedUserId) {
      return {
        ok: false,
        status: 'dead',
        error: `User ID mismatch: provided "${suppliedUserId}" but token belongs to user "${resolvedUserId}".`,
      };
    }

    const apiCountry = typeof userObj.country_code === 'string' ? userObj.country_code.trim().toUpperCase() : '';
    if (/^[A-Z]{2}$/.test(apiCountry)) {
      resolvedCountry = requestedCountry || apiCountry;
    }

    const cred = userObj.credential;
    if (typeof cred?.label === 'string' && cred.label.trim()) {
      subscriptionLabel = cred.label.trim();
    }
    const params = cred?.parameters;
    if (
      params &&
      params.lossy_streaming === false &&
      params.lossless_streaming === false &&
      params.hires_streaming === false
    ) {
      return {
        ok: false,
        status: 'dead',
        error: 'Qobuz account has no active streaming subscription (free/expired tier).',
      };
    }
  } catch (err: any) {
    return {
      ok: false,
      status: 'dead',
      error: `Failed to reach Qobuz login endpoint: ${err?.message || 'network timeout'}`,
    };
  }

  // Step 2: Find a streamable track in this account's region & probe /track/getFileUrl with MD5 app_secret signature
  let probeTrackId = '1068442';
  try {
    const searchRes = await fetchFn(
      `${QOBUZ_API_BASE}/track/search?query=Daft+Punk&limit=5`,
      {
        headers: {
          'X-App-Id': appId,
          'X-User-Auth-Token': token,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(8000),
      },
    );
    if (searchRes.ok) {
      const searchJson = (await searchRes.json().catch(() => null)) as Record<string, any> | null;
      const items = Array.isArray(searchJson?.tracks?.items) ? searchJson.tracks.items : [];
      const streamable = items.find((item: any) => item && item.id && item.streamable !== false);
      if (streamable) {
        probeTrackId = String(streamable.id);
      }
    }
  } catch {
    // Fallback to default track ID
  }

  for (const formatId of ['27', '6', '5']) {
    try {
      const ts = Math.floor(Date.now() / 1000);
      const sig = signQobuzGetFileUrl(probeTrackId, formatId, ts, appSecret);
      const fileUrl = new URL(`${QOBUZ_API_BASE}/track/getFileUrl`);
      fileUrl.searchParams.set('track_id', probeTrackId);
      fileUrl.searchParams.set('format_id', formatId);
      fileUrl.searchParams.set('intent', 'stream');
      fileUrl.searchParams.set('request_ts', String(ts));
      fileUrl.searchParams.set('request_sig', sig);

      const fileRes = await fetchFn(fileUrl.toString(), {
        headers: {
          'X-App-Id': appId,
          'X-User-Auth-Token': token,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(8000),
      });

      if (fileRes.status === 429) {
        return { ok: false, status: 'rate_limited', error: 'Qobuz getFileUrl rate-limited (HTTP 429).' };
      }

      const fileJson = (await fileRes.json().catch(() => null)) as Record<string, any> | null;
      if (!fileRes.ok) {
        const msg = typeof fileJson?.message === 'string' ? fileJson.message : `HTTP ${fileRes.status}`;
        if (formatId !== '5' && fileRes.status >= 500) continue;
        return {
          ok: false,
          status: 'dead',
          error: `Stream signature/entitlement failed (app_secret or subscription): ${msg}`,
        };
      }

      if (fileJson?.sample === true) {
        return {
          ok: false,
          status: 'dead',
          error: 'Qobuz returned only a 30-second sample preview. Full streaming subscription required.',
        };
      }

      if (typeof fileJson?.url === 'string' && /^https:\/\//i.test(fileJson.url)) {
        return {
          ok: true,
          status: 'alive',
          userId: resolvedUserId || suppliedUserId || 'unknown',
          countryCode: resolvedCountry,
          subscriptionLabel,
          latencyMs: Date.now() - startMs,
          formatTested: String(fileJson.mime_type || `format_${formatId}`),
        };
      }
    } catch (err: any) {
      if (formatId === '5') {
        return {
          ok: false,
          status: 'dead',
          error: `Stream probe failed: ${err?.message || 'network timeout'}`,
        };
      }
    }
  }

  return {
    ok: false,
    status: 'dead',
    error: 'Unable to resolve a playable Qobuz stream URL with these credentials.',
  };
}

export class QobuzAccountPool {
  private accounts = new Map<string, QobuzAccountRecord>();
  private rrCursor = 0;
  private redisUrl?: string;
  private redisToken?: string;
  private supabase: SupabaseClient | null = null;
  private supabaseBrokenUntil = 0;
  private diskPath?: string;
  private persistenceMode: QobuzPoolPublicSummary['persistenceBackend'] = 'memory';
  private loadedRemote = false;
  private loadPromise: Promise<void> | null = null;
  private persistTimer?: ReturnType<typeof setTimeout>;
  private fetchImpl: FetchLike = fetch;

  configure(config: Config, fetchImpl?: FetchLike): void {
    if (fetchImpl) this.fetchImpl = fetchImpl;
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
      if (config.qobuzAccountsFilePath) {
        this.diskPath = config.qobuzAccountsFilePath;
      } else if (process.env.VERCEL === '1') {
        this.diskPath = path.join(os.tmpdir(), 'rezen-qobuz-accounts-v1.json');
      } else if (process.env.NODE_ENV !== 'test') {
        this.diskPath = path.resolve(process.cwd(), '.rezen-cache', 'qobuz-accounts-v1.json');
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

  private seedFromEnv(config: Config): void {
    const candidates: QobuzAccountInput[] = [];

    if (config.qobuzAccountsJson) {
      try {
        const parsed = JSON.parse(config.qobuzAccountsJson);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (item && typeof item === 'object' && item.userAuthToken && item.appId && item.appSecret) {
              candidates.push({
                countryCode: item.countryCode || 'US',
                userId: item.userId || '',
                userAuthToken: String(item.userAuthToken),
                appId: String(item.appId),
                appSecret: String(item.appSecret),
                source: 'env',
              });
            }
          }
        }
      } catch {
        // Ignore malformed QOBUZ_ACCOUNTS_JSON
      }
    }

    if (config.qobuzUserAuthToken && config.qobuzAppId && config.qobuzAppSecret) {
      candidates.push({
        countryCode: config.qobuzCountryCode || 'US',
        userId: config.qobuzUserId || '',
        userAuthToken: config.qobuzUserAuthToken,
        appId: config.qobuzAppId,
        appSecret: config.qobuzAppSecret,
        source: 'env',
      });
    }

    const now = Date.now();
    for (const c of candidates) {
      const id = buildAccountId(c.userId || '', c.appId, c.userAuthToken);
      if (!this.accounts.has(id)) {
        this.accounts.set(id, {
          id,
          countryCode: (c.countryCode || 'US').toUpperCase(),
          userId: c.userId || 'env-user',
          userAuthToken: c.userAuthToken.trim(),
          appId: c.appId.trim(),
          appSecret: c.appSecret.trim(),
          subscriptionLabel: 'env-seeded',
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
          if (item && typeof item === 'object' && typeof item.id === 'string' && typeof item.userAuthToken === 'string') {
            this.accounts.set(item.id, item as QobuzAccountRecord);
          }
        }
      }
    } catch {
      // Ignore corrupt disk snapshot
    }
  }

  private flushDiskSync(): void {
    if (!this.diskPath) return;
    try {
      const dir = path.dirname(this.diskPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(this.diskPath, JSON.stringify(Array.from(this.accounts.values())), 'utf8');
    } catch {
      // Ignore read-only filesystem errors
    }
  }

  private scheduleDiskFlush(): void {
    if (!this.diskPath || this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      this.flushDiskSync();
    }, 600);
    if (typeof this.persistTimer.unref === 'function') this.persistTimer.unref();
  }

  async ensureLoaded(): Promise<void> {
    if (this.loadedRemote) return;
    if (this.loadPromise) return this.loadPromise;

    this.loadPromise = (async () => {
      if (this.redisUrl && this.redisToken) {
        const raw = await raceWithTimeout(this.redisCmd<string[]>('HGETALL', 'rezen:qobuz_accounts'), 1200, null);
        if (Array.isArray(raw)) {
          for (let i = 0; i < raw.length; i += 2) {
            try {
              const rec = JSON.parse(String(raw[i + 1])) as QobuzAccountRecord;
              if (rec && rec.id && rec.userAuthToken && rec.appId && rec.appSecret) {
                this.accounts.set(rec.id, rec);
              }
            } catch {}
          }
        }
      } else if (this.isSupabaseReady()) {
        try {
          const res = await raceWithTimeout(
            Promise.resolve(this.supabase!.from('qobuz_accounts').select('*')),
            1200,
            null as any,
          );
          if (res && !res.error && Array.isArray(res.data)) {
            for (const row of res.data) {
              const rec: QobuzAccountRecord = {
                id: row.id,
                countryCode: row.country_code,
                userId: row.user_id,
                userAuthToken: row.user_auth_token,
                appId: row.app_id,
                appSecret: row.app_secret,
                subscriptionLabel: row.subscription_label || 'active',
                enabled: row.enabled !== false,
                status: (row.status as QobuzAccountStatus) || 'alive',
                cooldownUntil: Number(row.cooldown_until) || 0,
                lastCheckedAt: Number(row.last_checked_at) || 0,
                lastUsedAt: Number(row.last_used_at) || 0,
                lastLatencyMs: typeof row.last_latency_ms === 'number' ? row.last_latency_ms : undefined,
                lastError: row.last_error || undefined,
                successCount: Number(row.success_count) || 0,
                failureCount: Number(row.failure_count) || 0,
                source: (row.source as QobuzAccountRecord['source']) || 'admin',
                createdAt: Number(row.created_at) || Date.now(),
              };
              this.accounts.set(rec.id, rec);
            }
          } else if (res?.error) {
            this.tripSupabase();
          }
        } catch {
          this.tripSupabase();
        }
      }
      this.loadedRemote = true;
    })();

    return this.loadPromise;
  }

  private async persistAccountAsync(rec: QobuzAccountRecord): Promise<void> {
    this.flushDiskSync();
    if (this.redisUrl && this.redisToken) {
      await raceWithTimeout(
        this.redisCmd('HSET', 'rezen:qobuz_accounts', rec.id, JSON.stringify(rec)),
        900,
        null,
      );
      return;
    }
    if (this.isSupabaseReady()) {
      try {
        await raceWithTimeout(
          Promise.resolve(
            this.supabase!.from('qobuz_accounts').upsert({
              id: rec.id,
              country_code: rec.countryCode,
              user_id: rec.userId,
              user_auth_token: rec.userAuthToken,
              app_id: rec.appId,
              app_secret: rec.appSecret,
              subscription_label: rec.subscriptionLabel,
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
          ),
          900,
          null as any,
        );
      } catch {
        this.tripSupabase();
      }
    }
  }

  private async deleteAccountRemoteAsync(id: string): Promise<void> {
    this.flushDiskSync();
    if (this.redisUrl && this.redisToken) {
      await raceWithTimeout(this.redisCmd('HDEL', 'rezen:qobuz_accounts', id), 900, null);
      return;
    }
    if (this.isSupabaseReady()) {
      try {
        await raceWithTimeout(
          Promise.resolve(this.supabase!.from('qobuz_accounts').delete().eq('id', id)),
          900,
          null as any,
        );
      } catch {
        this.tripSupabase();
      }
    }
  }

  async verifyAndAddAccount(
    input: QobuzAccountInput,
  ): Promise<{ ok: boolean; error?: string; account?: QobuzAccountAdminView; verification?: VerifyQobuzResult }> {
    await this.ensureLoaded();
    const verification = await verifyQobuzCredentials(input, this.fetchImpl);
    if (!verification.ok) {
      return { ok: false, error: verification.error, verification };
    }

    const userId = verification.userId || (input.userId ?? '').trim() || 'unknown';
    const countryCode = (input.countryCode || verification.countryCode || 'US').trim().toUpperCase();
    const id = buildAccountId(userId, input.appId.trim(), input.userAuthToken.trim());
    const existing = this.accounts.get(id);
    const now = Date.now();

    const record: QobuzAccountRecord = {
      id,
      countryCode,
      userId,
      userAuthToken: input.userAuthToken.trim(),
      appId: input.appId.trim(),
      appSecret: input.appSecret.trim(),
      subscriptionLabel: verification.subscriptionLabel || 'verified',
      enabled: true,
      status: 'alive',
      cooldownUntil: 0,
      lastCheckedAt: now,
      lastUsedAt: existing?.lastUsedAt ?? 0,
      lastLatencyMs: verification.latencyMs,
      lastError: undefined,
      successCount: existing?.successCount ?? 0,
      failureCount: existing?.failureCount ?? 0,
      source: existing?.source === 'admin' && input.source === 'donated' ? 'admin' : (input.source ?? 'admin'),
      createdAt: existing?.createdAt ?? now,
    };

    this.accounts.set(id, record);
    await this.persistAccountAsync(record);
    return { ok: true, account: this.toAdminView(record), verification };
  }

  async checkAccountHealth(id: string): Promise<QobuzAccountAdminView | null> {
    await this.ensureLoaded();
    const existing = this.accounts.get(id);
    if (!existing) return null;

    const check = await verifyQobuzCredentials(
      {
        countryCode: existing.countryCode,
        userId: existing.userId,
        userAuthToken: existing.userAuthToken,
        appId: existing.appId,
        appSecret: existing.appSecret,
      },
      this.fetchImpl,
    );

    const now = Date.now();
    existing.lastCheckedAt = now;
    if (check.ok) {
      existing.status = 'alive';
      existing.cooldownUntil = 0;
      existing.lastError = undefined;
      existing.lastLatencyMs = check.latencyMs;
      if (check.subscriptionLabel) existing.subscriptionLabel = check.subscriptionLabel;
    } else {
      existing.status = check.status || 'dead';
      if (existing.status === 'rate_limited') {
        existing.cooldownUntil = now + 120_000;
      }
      existing.lastError = check.error;
    }

    await this.persistAccountAsync(existing);
    return this.toAdminView(existing);
  }

  async checkAllHealth(): Promise<QobuzAccountAdminView[]> {
    await this.ensureLoaded();
    const ids = Array.from(this.accounts.keys());
    const results: QobuzAccountAdminView[] = [];
    for (const id of ids) {
      const updated = await this.checkAccountHealth(id);
      if (updated) results.push(updated);
    }
    return results;
  }

  async setAccountEnabled(id: string, enabled: boolean): Promise<QobuzAccountAdminView | null> {
    await this.ensureLoaded();
    const rec = this.accounts.get(id);
    if (!rec) return null;
    rec.enabled = enabled;
    await this.persistAccountAsync(rec);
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

  async getSelectableAccounts(): Promise<QobuzAccountRecord[]> {
    await this.ensureLoaded();
    const now = Date.now();
    const eligible: QobuzAccountRecord[] = [];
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
        this.redisCmd('HSET', 'rezen:qobuz_accounts', rec.id, JSON.stringify(rec)),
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
        this.redisCmd('HSET', 'rezen:qobuz_accounts', rec.id, JSON.stringify(rec)),
        400,
        null,
      );
    }
  }

  async listAdminAccounts(): Promise<{ summary: QobuzPoolPublicSummary; accounts: QobuzAccountAdminView[] }> {
    await this.ensureLoaded();
    const list = Array.from(this.accounts.values())
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(rec => this.toAdminView(rec));
    return {
      summary: this.computeSummary(),
      accounts: list,
    };
  }

  async getPublicSummary(): Promise<QobuzPoolPublicSummary> {
    await this.ensureLoaded();
    return this.computeSummary();
  }

  getPublicSummarySync(): QobuzPoolPublicSummary {
    return this.computeSummary();
  }

  private computeSummary(): QobuzPoolPublicSummary {
    const now = Date.now();
    let alive = 0;
    let rateLimited = 0;
    let dead = 0;
    const countries = new Set<string>();

    for (const rec of this.accounts.values()) {
      countries.add(rec.countryCode);
      if (!rec.enabled) {
        dead++;
        continue;
      }
      if (rec.status === 'alive' || (rec.status === 'rate_limited' && rec.cooldownUntil <= now)) {
        alive++;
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
      persistenceBackend: this.persistenceMode,
    };
  }

  private toAdminView(rec: QobuzAccountRecord): QobuzAccountAdminView {
    return {
      id: rec.id,
      countryCode: rec.countryCode,
      userId: rec.userId,
      tokenPreview: maskCredential(rec.userAuthToken),
      appId: rec.appId,
      secretPreview: maskCredential(rec.appSecret, 4, 4),
      subscriptionLabel: rec.subscriptionLabel,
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

export const qobuzPool = new QobuzAccountPool();
