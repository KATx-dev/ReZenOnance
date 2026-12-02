import type { Config } from '../config.js';
import type { FetchLike } from '../qobuz-pool.js';
import {
  buildTidalHeaders,
  decodeTidalManifestUrl,
  resolveTidalEndpoint,
  tidalPool,
  type TidalAccountPool,
  type TidalAccountRecord,
  type TidalProxyConfig,
} from '../tidal-pool.js';
import type { QobuzProvider, QobuzStream, QobuzTrack, Quality } from '../types.js';
import { UpstreamError } from './http.js';

type RecordValue = Record<string, unknown>;

/**
 * Direct Tidal provider backed by the dynamic TidalAccountPool.
 * Supports catalog search (/v1/search/tracks), Hi-Res FLAC, Lossless FLAC, and Dolby Atmos
 * (/v1/tracks/:id/playbackinfopostpaywall) with auto OAuth refresh and pool failover.
 */
export class DirectTidalProvider implements QobuzProvider {
  private fetchImpl: FetchLike;
  private pool: TidalAccountPool;

  constructor(private readonly config: Config, fetchImpl?: FetchLike, poolOverride?: TidalAccountPool) {
    this.fetchImpl = fetchImpl ?? fetch;
    this.pool = poolOverride ?? tidalPool;
  }

  async search(query: string, quality: Quality, atmos: string): Promise<QobuzTrack[]> {
    const accounts = await this.pool.getSelectableAccounts();
    if (accounts.length === 0) {
      throw new UpstreamError(503, 'Direct Tidal pool has no alive accounts configured.');
    }

    const atmosNorm = normalizeAtmosFlag(atmos, quality);
    let lastError: unknown;

    for (const account of accounts) {
      const start = Date.now();
      try {
        let token = await this.pool.ensureValidAccessToken(account, false);
        if (!token) {
          lastError = new UpstreamError(502, 'Direct Tidal account token refresh failed');
          continue;
        }

        const proxy = this.activeProxyConfig();
        const buildUrl = () => {
          const qs = new URLSearchParams({
            query,
            limit: '20',
            countryCode: account.countryCode || 'US',
          });
          return resolveTidalEndpoint('api', `/v1/search/tracks?${qs.toString()}`, proxy.proxyUrl);
        };
        const makeHeaders = (tk: string) =>
          buildTidalHeaders({ Authorization: `Bearer ${tk}`, Accept: 'application/json' }, proxy);

        let res = await this.fetchImpl(buildUrl(), {
          headers: makeHeaders(token),
          signal: AbortSignal.timeout(Math.max(this.config.requestTimeoutMs, 10000)),
        });

        if (res.status === 401 && account.refreshToken) {
          const refreshed = await this.pool.ensureValidAccessToken(account, true);
          if (refreshed) {
            token = refreshed;
            res = await this.fetchImpl(buildUrl(), {
              headers: makeHeaders(token),
              signal: AbortSignal.timeout(Math.max(this.config.requestTimeoutMs, 10000)),
            });
          }
        }

        if (res.status === 429) {
          await this.pool.recordFailure(account.id, 'rate_limited', 'HTTP 429 on /search/tracks');
          lastError = new UpstreamError(503, 'Direct Tidal account rate-limited');
          continue;
        }
        if (res.status === 401 || res.status === 403) {
          await this.pool.recordFailure(account.id, 'dead', `HTTP ${res.status} on /search/tracks`);
          lastError = new UpstreamError(502, `Direct Tidal account auth failed (${res.status})`);
          continue;
        }
        if (!res.ok) {
          lastError = new UpstreamError(502, `Direct Tidal search returned HTTP ${res.status}`);
          continue;
        }

        const body = (await res.json().catch(() => null)) as RecordValue | null;
        await this.pool.recordSuccess(account.id, Date.now() - start);

        const rawItems = isRecord(body) && Array.isArray(body.items) ? body.items : [];
        let tracks = rawItems
          .filter(isRecord)
          .filter(item => item.allowStreaming !== false && item.streamReady !== false)
          .map(toTidalTrack)
          .filter((track): track is QobuzTrack => track !== null);

        if (atmosNorm === 'only') {
          const onlyAtmos = tracks.filter(t => t.atmos === true);
          if (onlyAtmos.length > 0) tracks = onlyAtmos;
        } else if (atmosNorm === 'prefer') {
          tracks = [...tracks].sort((a, b) => Number(Boolean(b.atmos)) - Number(Boolean(a.atmos)));
        } else if (atmosNorm === 'off') {
          const stereoOnly = tracks.filter(t => !t.atmos || (Array.isArray(t.audioModes) && t.audioModes.includes('STEREO')));
          if (stereoOnly.length > 0) tracks = stereoOnly;
        }

        return tracks;
      } catch (err: any) {
        lastError = err;
        await this.pool.recordFailure(account.id, 'rate_limited', err?.message || 'Tidal search timeout');
      }
    }

    if (lastError instanceof UpstreamError) throw lastError;
    throw new UpstreamError(502, 'All Direct Tidal accounts failed search');
  }

  async getStream(trackId: string, quality: Quality, atmos: string): Promise<QobuzStream | null> {
    const cleanId = trackId.includes(':') ? trackId.slice(trackId.lastIndexOf(':') + 1) : trackId;
    if (!/^\d+$/.test(cleanId)) return null;

    const accounts = await this.pool.getSelectableAccounts();
    if (accounts.length === 0) return null;

    const atmosNorm = normalizeAtmosFlag(atmos, quality);
    const immersiveOrder: boolean[] =
      atmosNorm === 'only'
        ? [true]
        : atmosNorm === 'prefer'
          ? [true, false]
          : atmosNorm === 'off'
            ? [false]
            : [false, true];
    const qualityTiers = tidalQualityOrder(quality);

    for (const account of accounts) {
      const start = Date.now();
      let token = await this.pool.ensureValidAccessToken(account, false);
      if (!token) continue;

      let switchAccount = false;
      for (const immersiveAudio of immersiveOrder) {
        if (switchAccount) break;
        for (const tidalQuality of qualityTiers) {
          try {
            const stream = await this.fetchPlaybackInfo(
              account,
              token,
              cleanId,
              tidalQuality,
              immersiveAudio,
              quality,
            );
            if (stream) {
              await this.pool.recordSuccess(account.id, Date.now() - start);
              return stream;
            }
          } catch (err) {
            if (err instanceof TidalTokenExpiredError && account.refreshToken) {
              const renewed = await this.pool.ensureValidAccessToken(account, true);
              if (renewed) {
                token = renewed;
                try {
                  const retried = await this.fetchPlaybackInfo(
                    account,
                    token,
                    cleanId,
                    tidalQuality,
                    immersiveAudio,
                    quality,
                  );
                  if (retried) {
                    await this.pool.recordSuccess(account.id, Date.now() - start);
                    return retried;
                  }
                } catch {}
              }
              switchAccount = true;
              break;
            }
            if (err instanceof TidalAccountError) {
              if (err.kind === 'dead' || err.kind === 'rate_limited') {
                await this.pool.recordFailure(account.id, err.kind, err.message);
                switchAccount = true;
                break;
              }
              // Track-level 4005 ("Asset not ready"): do not kill account permanently; try next tier/account
            }
          }
        }
      }
    }

    return null;
  }

  private activeProxyConfig(): TidalProxyConfig {
    const poolProxy = this.pool.getProxyConfig();
    return {
      proxyUrl: this.config.tidalProxyUrl?.trim() || poolProxy.proxyUrl,
      proxySecret: this.config.tidalProxySecret?.trim() || poolProxy.proxySecret,
    };
  }

  private async fetchPlaybackInfo(
    account: TidalAccountRecord,
    accessToken: string,
    trackId: string,
    tidalQuality: string,
    immersiveAudio: boolean,
    requestedQuality: Quality,
  ): Promise<QobuzStream | null> {
    const proxy = this.activeProxyConfig();
    const qs = new URLSearchParams({
      audioquality: tidalQuality,
      playbackmode: 'STREAM',
      assetpresentation: 'FULL',
      immersiveaudio: immersiveAudio ? 'true' : 'false',
      countryCode: account.countryCode || 'US',
    });
    const endpoint = resolveTidalEndpoint(
      'api',
      `/v1/tracks/${trackId}/playbackinfopostpaywall?${qs.toString()}`,
      proxy.proxyUrl,
    );

    const res = await this.fetchImpl(endpoint, {
      headers: buildTidalHeaders({
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      }, proxy),
      signal: AbortSignal.timeout(Math.max(this.config.requestTimeoutMs, 10000)),
    });

    if (res.status === 429) {
      throw new TidalAccountError('rate_limited', 'HTTP 429 on /playbackinfopostpaywall');
    }

    const body = (await res.json().catch(() => null)) as RecordValue | null;

    if (res.status === 401 || res.status === 403) {
      const subStatus = typeof body?.subStatus === 'number' ? body.subStatus : 0;
      const userMsg = typeof body?.userMessage === 'string' ? body.userMessage : `HTTP ${res.status}`;
      if (subStatus === 4005 || /not ready for playback/i.test(userMsg)) {
        throw new TidalAccountError('track_unavailable', `subStatus 4005: ${userMsg}`);
      }
      if (/expired|invalid_token|session/i.test(userMsg) || subStatus === 6001) {
        throw new TidalTokenExpiredError(userMsg);
      }
      throw new TidalAccountError('dead', userMsg);
    }

    if (!res.ok || !body) {
      return null;
    }

    const decoded = decodeTidalManifestUrl(body);
    if (!decoded.url || decoded.encrypted) {
      return null;
    }

    const audioMode = typeof body.audioMode === 'string' ? body.audioMode : immersiveAudio ? 'DOLBY_ATMOS' : 'STEREO';
    const resolvedQuality =
      audioMode === 'DOLBY_ATMOS'
        ? 'DOLBY_ATMOS'
        : typeof body.audioQuality === 'string'
          ? body.audioQuality
          : requestedQuality;

    return {
      url: decoded.url,
      format: decoded.format || (audioMode === 'DOLBY_ATMOS' ? 'eac3' : 'flac'),
      quality: resolvedQuality,
      codec: decoded.codec,
      audioMode,
      sampleRate: typeof body.sampleRate === 'number' ? body.sampleRate : undefined,
      bitDepth: typeof body.bitDepth === 'number' ? body.bitDepth : undefined,
      manifest: decoded.manifestType,
      encrypted: false,
    };
  }
}

class TidalTokenExpiredError extends Error {}

class TidalAccountError extends Error {
  constructor(public readonly kind: 'rate_limited' | 'dead' | 'track_unavailable', message: string) {
    super(message);
  }
}

function normalizeAtmosFlag(atmos: string, quality: Quality): 'only' | 'prefer' | 'off' | 'auto' {
  if (quality === 'DOLBY_ATMOS') return 'only';
  const norm = (atmos || 'auto').trim().toLowerCase();
  if (norm === 'only' || norm === 'dolby' || norm === 'dolby_atmos' || norm === 'true' || norm === '1') return 'only';
  if (norm === 'prefer') return 'prefer';
  if (norm === 'off' || norm === 'false' || norm === '0' || norm === 'stereo') return 'off';
  return 'auto';
}

function tidalQualityOrder(quality: Quality): string[] {
  if (quality === 'HIGH') return ['HIGH', 'LOW'];
  if (quality === 'LOW') return ['LOW'];
  return ['HI_RES_LOSSLESS', 'LOSSLESS', 'HIGH'];
}

function tidalCoverUrl(coverUuid: unknown): string | undefined {
  if (typeof coverUuid !== 'string' || !coverUuid.trim()) return undefined;
  const clean = coverUuid.trim().replace(/-/g, '/');
  return `https://resources.tidal.com/images/${clean}/640x640.jpg`;
}

function toTidalTrack(raw: RecordValue): QobuzTrack | null {
  const id = raw.id;
  const baseTitle = typeof raw.title === 'string' ? raw.title.trim() : '';
  if ((typeof id !== 'number' && typeof id !== 'string') || !baseTitle) return null;

  const version = typeof raw.version === 'string' ? raw.version.trim() : '';
  const title = version && !baseTitle.toLowerCase().includes(version.toLowerCase())
    ? `${baseTitle} (${version})`
    : baseTitle;

  const artistsArr = Array.isArray(raw.artists)
    ? raw.artists.filter(isRecord).map(a => (typeof a.name === 'string' ? a.name.trim() : '')).filter(Boolean)
    : [];
  const primaryArtist = isRecord(raw.artist) && typeof raw.artist.name === 'string' ? raw.artist.name.trim() : '';
  const artist = artistsArr.length > 0 ? artistsArr.join(', ') : primaryArtist || undefined;

  const album = isRecord(raw.album) ? raw.album : undefined;
  const albumTitle = album && typeof album.title === 'string' ? album.title.trim() : undefined;
  const artworkURL = tidalCoverUrl(album?.cover);

  const audioModesRaw = Array.isArray(raw.audioModes)
    ? raw.audioModes.filter((m): m is string => typeof m === 'string')
    : [];
  const mediaMeta = isRecord(raw.mediaMetadata) ? raw.mediaMetadata : undefined;
  const tagsRaw = mediaMeta && Array.isArray(mediaMeta.tags)
    ? mediaMeta.tags.filter((t): t is string => typeof t === 'string')
    : [];

  const isAtmos = audioModesRaw.includes('DOLBY_ATMOS') || tagsRaw.includes('DOLBY_ATMOS');
  const isHiRes = tagsRaw.includes('HIRES_LOSSLESS') || raw.audioQuality === 'HI_RES' || raw.audioQuality === 'HI_RES_LOSSLESS';

  const audioQuality = isAtmos
    ? 'DOLBY_ATMOS'
    : isHiRes
      ? 'HI_RES_LOSSLESS'
      : typeof raw.audioQuality === 'string'
        ? raw.audioQuality
        : 'LOSSLESS';

  const audioModes = audioModesRaw.length > 0
    ? audioModesRaw
    : isAtmos
      ? ['DOLBY_ATMOS']
      : ['STEREO'];

  return {
    upstreamId: String(id),
    title,
    artist,
    album: albumTitle,
    duration: typeof raw.duration === 'number' ? raw.duration : undefined,
    artworkURL,
    format: isAtmos ? 'eac3' : 'flac',
    audioQuality,
    audioModes,
    atmos: isAtmos,
  };
}

function isRecord(value: unknown): value is RecordValue {
  return typeof value === 'object' && value !== null;
}
