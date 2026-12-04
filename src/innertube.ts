/**
 * InnerTubeX — extended InnerTube client for YouTube Music.
 *
 * Provides search across music.youtube.com (WEB_REMIX) and audio stream
 * resolution through the VISIONOS player client, whose adaptive formats expose
 * direct googlevideo URLs that still serve the whole file (the iOS/ANDROID_VR
 * URLs are cut off after ~1 MB without a GVS PoToken). VISIONOS requires a
 * visitorData id, which is cached from any InnerTube response.
 *
 * Streams are always proxied through the addon `/stream/:id/audio` route so the
 * browser never has to talk to googlevideo directly.
 */
import type { QobuzProvider, QobuzStream, QobuzTrack, Quality } from './types.js';

const SEARCH_CLIENT = {
  clientName: 'WEB_REMIX',
  clientVersion: '1.20240701.01.00',
  hl: 'en',
  gl: 'US',
};

const PLAYER_CLIENTS = [
  {
    clientName: 'VISIONOS',
    clientVersion: '1.02.4',
    hl: 'en',
    gl: 'US',
  },
  {
    clientName: 'IOS',
    clientVersion: '20.10.4',
    deviceMake: 'Apple',
    deviceModel: 'iPhone16,2',
    osName: 'iPhone',
    osVersion: '18.3.2.22D82',
    hl: 'en',
    gl: 'US',
  },
  {
    clientName: 'IOS',
    clientVersion: '19.45.4',
    deviceMake: 'Apple',
    deviceModel: 'iPhone15,3',
    osName: 'iPhone',
    osVersion: '17.6.1.21G93',
    hl: 'en',
    gl: 'US',
  },
  {
    clientName: 'ANDROID_VR',
    clientVersion: '1.62.27',
    deviceMake: 'Oculus',
    deviceModel: 'Quest 3',
    osName: 'Android',
    osVersion: '12L',
    androidSdkVersion: '32',
    hl: 'en',
    gl: 'US',
  },
] as const;

const IOS_USER_AGENT = 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)';
const VISIONOS_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
const SEARCH_TIMEOUT_MS = 9000;
const PLAYER_TIMEOUT_MS = 12000;

/** visitorData is per-IP and required by the VISIONOS player client. */
let visitorData: string | undefined;
let visitorPending: Promise<string | undefined> | null = null;

export const YOUTUBE_UPSTREAM_PREFIX = 'yt:';

interface Thumbnail {
  url?: string;
  width?: number;
  height?: number;
}

export interface YouTubeSearchResult extends QobuzTrack {
  videoId: string;
}

function extractVideoId(upstreamId: string): string | null {
  const id = upstreamId.startsWith(YOUTUBE_UPSTREAM_PREFIX)
    ? upstreamId.slice(YOUTUBE_UPSTREAM_PREFIX.length)
    : upstreamId;
  return /^[A-Za-z0-9_-]{6,20}$/.test(id) ? id : null;
}

function bestThumbnail(thumbnails: Thumbnail[] | undefined): string | undefined {
  if (!Array.isArray(thumbnails) || thumbnails.length === 0) return undefined;
  const sorted = [...thumbnails].sort((a, b) => (b.width ?? 0) - (a.width ?? 0));
  return sorted[0]?.url;
}

function runsText(value: any): string {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (typeof value.simpleText === 'string') return value.simpleText;
  if (Array.isArray(value.runs)) return value.runs.map((r: any) => r?.text ?? '').join('');
  return '';
}

function parseClock(value: string): number | undefined {
  const match = /(\d{1,3}):(\d{2})(?::(\d{2}))?/.exec(value);
  if (!match) return undefined;
  const first = Number(match[1]);
  const second = Number(match[2]);
  const third = match[3] ? Number(match[3]) : undefined;
  return third !== undefined ? first * 3600 + second * 60 + third : first * 60 + second;
}

function walk(node: any, visit: (value: any) => void): void {
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const key of Object.keys(node)) walk(node[key], visit);
}

function dedupe(items: YouTubeSearchResult[]): YouTubeSearchResult[] {
  const seen = new Set<string>();
  const out: YouTubeSearchResult[] = [];
  for (const item of items) {
    if (!item.videoId || seen.has(item.videoId)) continue;
    seen.add(item.videoId);
    out.push(item);
  }
  return out;
}

function parseSearchItems(payload: any): YouTubeSearchResult[] {
  const items: YouTubeSearchResult[] = [];

  walk(payload, (node) => {
    const renderer = node.musicResponsiveListItemRenderer;
    if (!renderer) return;

    let videoId: string | undefined =
      renderer?.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer
        ?.playNavigationEndpoint?.watchEndpoint?.videoId;

    if (!videoId && Array.isArray(renderer.flexColumns)) {
      for (const column of renderer.flexColumns) {
        const runs = column?.musicResponsiveListItemFlexColumnRenderer?.text?.runs;
        if (!Array.isArray(runs)) continue;
        for (const run of runs) {
          const candidate = run?.navigationEndpoint?.watchEndpoint?.videoId;
          if (candidate) {
            videoId = candidate;
            break;
          }
        }
        if (videoId) break;
      }
    }
    if (!videoId) return;

    const flex = Array.isArray(renderer.flexColumns) ? renderer.flexColumns : [];
    const title = runsText(flex[0]?.musicResponsiveListItemFlexColumnRenderer?.text).trim();
    const subtitle = runsText(flex[1]?.musicResponsiveListItemFlexColumnRenderer?.text).trim();
    if (!title) return;

    const parts = subtitle.split('•').map((part) => part.trim());
    const artist = parts[0] || undefined;
    const album = parts[1] || undefined;
    const year = /^\d{4}$/.test(parts[2] ?? '') ? Number(parts[2]) : undefined;

    const fixed = Array.isArray(renderer.fixedColumns) ? renderer.fixedColumns : [];
    const fixedText = fixed
      .map((column: any) => runsText(column?.musicResponsiveListItemFixedColumnRenderer?.text))
      .join(' ');
    const duration = parseClock(fixedText) ?? parseClock(subtitle);

    const artworkURL =
      bestThumbnail(renderer?.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails) ??
      renderer?.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails?.[0]?.url;

    items.push({
      videoId,
      upstreamId: `${YOUTUBE_UPSTREAM_PREFIX}${videoId}`,
      title,
      artist,
      album,
      duration,
      artworkURL,
      format: 'aac',
      audioQuality: 'YT MUSIC · HIGH',
      year,
    } as YouTubeSearchResult & { year?: number });
  });

  return dedupe(items);
}

async function postInnerTube(
  endpoint: 'search' | 'player',
  body: Record<string, unknown>,
  timeoutMs: number,
  authenticatedToken?: string,
): Promise<any> {
  const isPlayer = endpoint === 'player';
  const clientName = (body?.context as any)?.client?.clientName;
  const base = isPlayer ? 'https://www.youtube.com/youtubei/v1/' : 'https://music.youtube.com/youtubei/v1/';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': clientName === 'VISIONOS' ? VISIONOS_USER_AGENT : IOS_USER_AGENT,
      Origin: isPlayer ? 'https://www.youtube.com' : 'https://music.youtube.com',
      Referer: isPlayer ? 'https://www.youtube.com/' : 'https://music.youtube.com/',
    };
    if (!isPlayer) {
      headers['X-YouTube-Client-Name'] = '67';
      headers['X-YouTube-Client-Version'] = SEARCH_CLIENT.clientVersion;
    }
    if (visitorData) headers['X-Goog-Visitor-Id'] = visitorData;
    if (authenticatedToken) headers.Authorization = `Bearer ${authenticatedToken}`;

    const res = await fetch(`${base}${endpoint}?prettyPrint=false`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`InnerTube ${endpoint} HTTP ${res.status}`);
    const payload = (await res.json()) as any;
    const nextVisitor = payload?.responseContext?.visitorData;
    if (typeof nextVisitor === 'string' && nextVisitor) visitorData = nextVisitor;
    return payload;
  } finally {
    clearTimeout(timer);
  }
}

export async function searchYouTubeMusic(query: string, limit = 24): Promise<YouTubeSearchResult[]> {
  const data = await postInnerTube(
    'search',
    {
      context: { client: SEARCH_CLIENT },
      query,
      params: 'EgWKAQIIAWoKEAkQBRAKEAMQBA%3D%3D',
    },
    SEARCH_TIMEOUT_MS,
  );
  return parseSearchItems(data).slice(0, limit);
}

interface AudioFormat {
  itag: number;
  url: string;
  mimeType: string;
  bitrate: number;
  contentLength?: string;
}

function audioFormats(payload: any): AudioFormat[] {
  const adaptive = Array.isArray(payload?.streamingData?.adaptiveFormats) ? payload.streamingData.adaptiveFormats : [];
  const progressive = Array.isArray(payload?.streamingData?.formats) ? payload.streamingData.formats : [];
  const formats: AudioFormat[] = [];
  for (const raw of [...adaptive, ...progressive]) {
    const mimeType: string = raw?.mimeType ?? '';
    if (!mimeType.startsWith('audio/')) continue;
    const url: string | undefined = raw?.url;
    if (!url) continue;
    formats.push({
      itag: Number(raw.itag),
      url,
      mimeType,
      bitrate: Number(raw.bitrate) || 0,
      contentLength: raw.contentLength,
    });
  }
  return formats;
}

/** Preference order: Opus 251 → AAC 140 → Opus 250 → AAC 139. */
function pickAudioFormat(formats: AudioFormat[], quality: Quality): AudioFormat | null {
  const byItag = (itag: number) => formats.find((f) => f.itag === itag);
  if (quality === 'LOW') return byItag(139) ?? byItag(249) ?? byItag(140) ?? formats[0] ?? null;
  if (quality === 'HIGH') return byItag(140) ?? byItag(251) ?? formats[0] ?? null;
  return byItag(251) ?? byItag(140) ?? byItag(250) ?? byItag(139) ?? formats.sort((a, b) => b.bitrate - a.bitrate)[0] ?? null;
}

function formatFromMime(mime: string): string {
  if (mime.includes('webm') || mime.includes('opus')) return 'opus';
  if (mime.includes('mp4')) return 'aac';
  return 'audio';
}

async function ensureVisitorData(): Promise<string | undefined> {
  if (visitorData) return visitorData;
  if (!visitorPending) {
    visitorPending = postInnerTube(
      'search',
      { context: { client: SEARCH_CLIENT }, query: 'music' },
      SEARCH_TIMEOUT_MS,
    )
      .then(() => visitorData)
      .catch(() => undefined)
      .finally(() => {
        visitorPending = null;
      });
  }
  return visitorPending;
}

export async function resolveYouTubeStream(
  videoId: string,
  quality: Quality,
  accessToken?: string,
): Promise<QobuzStream | null> {
  await ensureVisitorData();
  let lastError: unknown;
  for (const client of PLAYER_CLIENTS) {
    try {
      const payload = await postInnerTube(
        'player',
        {
          context: { client: visitorData ? { ...client, visitorData } : client },
          videoId,
          contentCheckOk: true,
          racyCheckOk: true,
        },
        PLAYER_TIMEOUT_MS,
        accessToken,
      );
      const status = payload?.playabilityStatus?.status;
      if (status !== 'OK') {
        lastError = new Error(`YouTube playability ${status ?? 'UNKNOWN'}`);
        continue;
      }
      const picked = pickAudioFormat(audioFormats(payload), quality);
      if (!picked) {
        lastError = new Error('YouTube returned no audio formats');
        continue;
      }
      return {
        url: picked.url,
        format: formatFromMime(picked.mimeType),
        quality: 'HIGH',
        codec: picked.mimeType.includes('opus') ? 'opus' : 'aac',
        container: picked.mimeType.includes('webm') ? 'webm' : 'm4a',
        manifest: 'none',
        encrypted: false,
        bitrate: picked.bitrate,
      };
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError) throw lastError;
  return null;
}

/** Addon provider for `/p/ytmusic`. */
export class YouTubeMusicProvider implements QobuzProvider {
  async search(query: string, _quality: Quality, _atmos: string): Promise<QobuzTrack[]> {
    const results = await searchYouTubeMusic(query);
    return results.map(({ videoId: _videoId, ...track }) => track);
  }

  async getStream(trackId: string, quality: Quality, _atmos: string): Promise<QobuzStream | null> {
    const videoId = extractVideoId(trackId);
    if (!videoId) return null;
    return resolveYouTubeStream(videoId, quality);
  }
}
