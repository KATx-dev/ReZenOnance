import type { Config } from '../config.js';
import { QOBUZ_API_BASE, qobuzPool, signQobuzGetFileUrl, type FetchLike, type QobuzAccountPool, type QobuzAccountRecord } from '../qobuz-pool.js';
import type { QobuzProvider, QobuzStream, QobuzTrack, Quality } from '../types.js';
import { UpstreamError } from './http.js';

type RecordValue = Record<string, unknown>;

/**
 * Direct Qobuz provider backed by the dynamic QobuzAccountPool.
 * Supports search (/track/search) and signed lossless streaming (/track/getFileUrl)
 * with round-robin balancing and automatic failover across alive pool accounts.
 */
export class DirectQobuzProvider implements QobuzProvider {
  private fetchImpl: FetchLike;
  private pool: QobuzAccountPool;

  constructor(private readonly config: Config, fetchImpl?: FetchLike, poolOverride?: QobuzAccountPool) {
    this.fetchImpl = fetchImpl ?? fetch;
    this.pool = poolOverride ?? qobuzPool;
  }

  async search(query: string, _quality: Quality, _atmos: string): Promise<QobuzTrack[]> {
    const accounts = await this.pool.getSelectableAccounts();
    if (accounts.length === 0) {
      throw new UpstreamError(503, 'Direct Qobuz pool has no alive accounts configured.');
    }

    let lastError: unknown;
    for (const account of accounts) {
      const start = Date.now();
      try {
        const url = new URL(`${QOBUZ_API_BASE}/track/search`);
        url.searchParams.set('query', query);
        url.searchParams.set('limit', '15');

        const res = await this.fetchImpl(url.toString(), {
          headers: {
            'X-App-Id': account.appId,
            'X-User-Auth-Token': account.userAuthToken,
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(Math.max(this.config.requestTimeoutMs, 10000)),
        });

        if (res.status === 429) {
          await this.pool.recordFailure(account.id, 'rate_limited', 'HTTP 429 on /track/search');
          lastError = new UpstreamError(503, 'Direct Qobuz account rate-limited');
          continue;
        }
        if (res.status === 401 || res.status === 403) {
          await this.pool.recordFailure(account.id, 'dead', `HTTP ${res.status} on /track/search`);
          lastError = new UpstreamError(502, `Direct Qobuz account auth failed (${res.status})`);
          continue;
        }
        if (!res.ok) {
          lastError = new UpstreamError(502, `Direct Qobuz search returned HTTP ${res.status}`);
          continue;
        }

        const body = await res.json().catch(() => null);
        await this.pool.recordSuccess(account.id, Date.now() - start);
        const items = isRecord(body) && isRecord(body.tracks) && Array.isArray(body.tracks.items)
          ? body.tracks.items
          : [];
        return items
          .filter(isRecord)
          .filter(item => item.streamable !== false)
          .map(toTrack)
          .filter((track): track is QobuzTrack => track !== null);
      } catch (err: any) {
        lastError = err;
        await this.pool.recordFailure(account.id, 'rate_limited', err?.message || 'Search timeout');
      }
    }

    if (lastError instanceof UpstreamError) throw lastError;
    throw new UpstreamError(502, 'All Direct Qobuz accounts failed search');
  }

  async getStream(trackId: string, quality: Quality, _atmos: string): Promise<QobuzStream | null> {
    const cleanId = trackId.includes(':') ? trackId.slice(trackId.lastIndexOf(':') + 1) : trackId;
    if (!/^\d+$/.test(cleanId)) return null;

    const accounts = await this.pool.getSelectableAccounts();
    if (accounts.length === 0) return null;

    const formats = formatOrderForQuality(quality);

    for (const account of accounts) {
      const start = Date.now();
      for (const formatId of formats) {
        try {
          const stream = await this.fetchSignedFileUrl(account, cleanId, formatId, quality);
          if (stream) {
            await this.pool.recordSuccess(account.id, Date.now() - start);
            return stream;
          }
        } catch (err) {
          if (err instanceof AccountAuthError) {
            await this.pool.recordFailure(account.id, err.kind, err.message);
            break; // Try next account in pool
          }
          // Try next lower format tier or next account
        }
      }
    }

    return null;
  }

  private async fetchSignedFileUrl(
    account: QobuzAccountRecord,
    trackId: string,
    formatId: string,
    requestedQuality: Quality,
  ): Promise<QobuzStream | null> {
    const ts = Math.floor(Date.now() / 1000);
    const sig = signQobuzGetFileUrl(trackId, formatId, ts, account.appSecret);
    const url = new URL(`${QOBUZ_API_BASE}/track/getFileUrl`);
    url.searchParams.set('track_id', trackId);
    url.searchParams.set('format_id', formatId);
    url.searchParams.set('intent', 'stream');
    url.searchParams.set('request_ts', String(ts));
    url.searchParams.set('request_sig', sig);

    const res = await this.fetchImpl(url.toString(), {
      headers: {
        'X-App-Id': account.appId,
        'X-User-Auth-Token': account.userAuthToken,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(Math.max(this.config.requestTimeoutMs, 10000)),
    });

    if (res.status === 429) {
      throw new AccountAuthError('rate_limited', 'HTTP 429 on /track/getFileUrl');
    }
    if (res.status === 401 || res.status === 403) {
      throw new AccountAuthError('dead', `HTTP ${res.status} on /track/getFileUrl`);
    }

    const body = (await res.json().catch(() => null)) as RecordValue | null;
    if (!res.ok || !body) {
      const msg = body && typeof body.message === 'string' ? body.message : `HTTP ${res.status}`;
      if (res.status === 400 && /signature|token|credential/i.test(msg)) {
        throw new AccountAuthError('dead', msg);
      }
      return null;
    }

    if (body.sample === true) {
      throw new AccountAuthError('dead', 'Returned 30s sample instead of full stream');
    }

    const streamUrl = typeof body.url === 'string' ? body.url : undefined;
    if (!streamUrl || !/^https:\/\//i.test(streamUrl)) return null;

    const mime = typeof body.mime_type === 'string' ? body.mime_type.toLowerCase() : '';
    const format = mime.includes('flac') ? 'flac' : mime.includes('mpeg') || mime.includes('mp3') ? 'mp3' : 'flac';
    const sampleRate = typeof body.sampling_rate === 'number' ? body.sampling_rate : undefined;
    const bitDepth = typeof body.bit_depth === 'number' ? body.bit_depth : undefined;

    return {
      url: streamUrl,
      format,
      quality: requestedQuality,
      sampleRate,
      bitDepth,
      manifest: 'none',
      encrypted: false,
    };
  }
}

class AccountAuthError extends Error {
  constructor(public readonly kind: 'rate_limited' | 'dead', message: string) {
    super(message);
  }
}

function formatOrderForQuality(quality: Quality): string[] {
  if (quality === 'LOSSLESS' || quality === 'DOLBY_ATMOS') return ['27', '7', '6', '5'];
  return ['5'];
}

function toTrack(raw: RecordValue): QobuzTrack | null {
  const id = raw.id;
  const baseTitle = typeof raw.title === 'string' ? raw.title.trim() : '';
  if ((typeof id !== 'number' && typeof id !== 'string') || !baseTitle) return null;

  const version = typeof raw.version === 'string' ? raw.version.trim() : '';
  const title = version && !baseTitle.toLowerCase().includes(version.toLowerCase())
    ? `${baseTitle} (${version})`
    : baseTitle;

  const performer = isRecord(raw.performer) ? raw.performer : undefined;
  const album = isRecord(raw.album) ? raw.album : undefined;
  const albumArtist = album && isRecord(album.artist) ? album.artist : undefined;
  const image = album && isRecord(album.image) ? album.image : undefined;

  const artistName =
    (performer && typeof performer.name === 'string' && performer.name.trim()) ||
    (albumArtist && typeof albumArtist.name === 'string' && albumArtist.name.trim()) ||
    undefined;

  const artworkURL =
    (image && typeof image.large === 'string' && image.large) ||
    (image && typeof image.small === 'string' && image.small) ||
    (image && typeof image.thumbnail === 'string' && image.thumbnail) ||
    undefined;

  const maxBitDepth = typeof raw.maximum_bit_depth === 'number' ? raw.maximum_bit_depth : undefined;

  return {
    upstreamId: String(id),
    title,
    artist: artistName,
    album: album && typeof album.title === 'string' ? album.title.trim() : undefined,
    duration: typeof raw.duration === 'number' ? raw.duration : undefined,
    artworkURL,
    format: maxBitDepth ? 'flac' : undefined,
    audioQuality: raw.hires_streamable === true ? 'HI_RES_LOSSLESS' : maxBitDepth ? 'LOSSLESS' : undefined,
  };
}

function isRecord(value: unknown): value is RecordValue {
  return typeof value === 'object' && value !== null;
}
