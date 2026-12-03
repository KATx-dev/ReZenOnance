/**
 * Google account helpers for YouTube Music library access.
 *
 * OAuth scopes: `openid email profile https://www.googleapis.com/auth/youtube.readonly`.
 * The refresh token is kept in an HttpOnly cookie and exchanged for short-lived
 * access tokens; it is never exposed to the browser.
 */

export interface YouTubePlaylist {
  id: string;
  title: string;
  description?: string;
  thumbnail?: string;
  itemCount: number;
  kind: 'playlist' | 'liked' | 'uploads';
}

export interface YouTubeVideo {
  videoId: string;
  title: string;
  artist?: string;
  album?: string;
  duration?: number;
  artworkURL?: string;
}

const API_BASE = 'https://www.googleapis.com/youtube/v3';
const REQUEST_TIMEOUT_MS = 10000;

export interface GoogleTokenResponse {
  accessToken: string;
  refreshToken?: string;
  expiresIn: number;
  scope?: string;
}

async function timedFetch(url: string, init: RequestInit, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function refreshGoogleAccessToken(params: {
  refreshToken: string;
  clientId: string;
  clientSecret: string;
}): Promise<GoogleTokenResponse> {
  const res = await timedFetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: params.clientId,
      client_secret: params.clientSecret,
      refresh_token: params.refreshToken,
      grant_type: 'refresh_token',
    }).toString(),
  });
  const data = (await res.json().catch(() => ({}))) as any;
  if (!res.ok || !data.access_token) {
    throw new Error(`Google token refresh failed (${res.status})${data?.error ? `: ${data.error}` : ''}`);
  }
  return {
    accessToken: data.access_token,
    refreshToken: params.refreshToken,
    expiresIn: Number(data.expires_in) || 3600,
    scope: data.scope,
  };
}

async function youtubeGet(path: string, accessToken: string, params: Record<string, string>): Promise<any> {
  const url = new URL(`${API_BASE}/${path}`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const res = await timedFetch(url.toString(), {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
    },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const error = new Error(`YouTube Data API ${path} failed (${res.status})`) as Error & { status?: number; body?: string };
    error.status = res.status;
    error.body = text.slice(0, 500);
    throw error;
  }
  return (await res.json()) as any;
}

function thumbnailOf(snippet: any): string | undefined {
  const thumbs = snippet?.thumbnails ?? {};
  return thumbs.maxres?.url ?? thumbs.standard?.url ?? thumbs.high?.url ?? thumbs.medium?.url ?? thumbs.default?.url;
}

function parseIsoDuration(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const match = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/.exec(value);
  if (!match) return undefined;
  const days = Number(match[1] ?? 0);
  const hours = Number(match[2] ?? 0);
  const minutes = Number(match[3] ?? 0);
  const seconds = Number(match[4] ?? 0);
  const total = days * 86400 + hours * 3600 + minutes * 60 + seconds;
  return total > 0 ? total : undefined;
}

function cleanTrackTitle(value: string): string {
  return value
    .replace(/\s*[([][^)\]]*(?:official|lyrics?|audio|video|visualizer|hd|hq)[^)\]]*[)\]]/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export async function listYouTubePlaylists(accessToken: string, maxResults = 50): Promise<YouTubePlaylist[]> {
  const playlists: YouTubePlaylist[] = [];
  let pageToken: string | undefined;

  do {
    const data = await youtubeGet('playlists', accessToken, {
      part: 'snippet,contentDetails',
      mine: 'true',
      maxResults: String(Math.min(maxResults, 50)),
      ...(pageToken ? { pageToken } : {}),
    });
    for (const item of Array.isArray(data.items) ? data.items : []) {
      if (!item?.id) continue;
      playlists.push({
        id: item.id,
        title: item.snippet?.title ?? 'YouTube playlist',
        description: item.snippet?.description ?? undefined,
        thumbnail: thumbnailOf(item.snippet),
        itemCount: Number(item.contentDetails?.itemCount) || 0,
        kind: 'playlist',
      });
    }
    pageToken = data.nextPageToken;
  } while (pageToken && playlists.length < maxResults);

  const liked = await getLikedVideos(accessToken, 1);
  const likedTotal = await getLikedTotal(accessToken);
  const likedPlaylist: YouTubePlaylist = {
    id: 'liked',
    title: 'Liked Music',
    description: 'Every video you thumbs-upped on YouTube, newest first.',
    thumbnail: liked[0]?.artworkURL,
    itemCount: likedTotal || liked.length,
    kind: 'liked',
  };

  return [likedPlaylist, ...playlists];
}

export async function getLikedTotal(accessToken: string): Promise<number> {
  const data = await youtubeGet('videos', accessToken, {
    part: 'id',
    myRating: 'like',
    maxResults: '1',
  });
  return Number(data?.pageInfo?.totalResults) || 0;
}

export async function getLikedVideos(accessToken: string, maxResults = 200): Promise<YouTubeVideo[]> {
  const videos: YouTubeVideo[] = [];
  const videoIds: string[] = [];
  let pageToken: string | undefined;

  do {
    const data = await youtubeGet('videos', accessToken, {
      part: 'snippet,contentDetails',
      myRating: 'like',
      maxResults: String(Math.min(50, maxResults)),
      ...(pageToken ? { pageToken } : {}),
    });
    for (const item of Array.isArray(data.items) ? data.items : []) {
      if (!item?.id) continue;
      videos.push({
        videoId: item.id,
        title: cleanTrackTitle(item.snippet?.title ?? 'YouTube track'),
        artist: item.snippet?.channelTitle ?? undefined,
        duration: parseIsoDuration(item.contentDetails?.duration),
        artworkURL: thumbnailOf(item.snippet),
      });
      videoIds.push(item.id);
      if (videos.length >= maxResults) break;
    }
    pageToken = data.nextPageToken;
  } while (pageToken && videos.length < maxResults);

  return videos;
}

async function hydrateDurations(accessToken: string, videos: YouTubeVideo[]): Promise<void> {
  const missing = videos.filter((video) => !video.duration).map((video) => video.videoId);
  if (missing.length === 0) return;
  for (let i = 0; i < missing.length; i += 50) {
    const ids = missing.slice(i, i + 50);
    const data = await youtubeGet('videos', accessToken, {
      part: 'contentDetails',
      id: ids.join(','),
      maxResults: String(ids.length),
    });
    for (const item of Array.isArray(data.items) ? data.items : []) {
      const target = videos.find((video) => video.videoId === item.id);
      if (target) target.duration = parseIsoDuration(item.contentDetails?.duration);
    }
  }
}

export async function getPlaylistItems(
  accessToken: string,
  playlistId: string,
  maxResults = 200,
): Promise<YouTubeVideo[]> {
  const videos: YouTubeVideo[] = [];
  let pageToken: string | undefined;

  do {
    const data = await youtubeGet('playlistItems', accessToken, {
      part: 'snippet,contentDetails',
      playlistId,
      maxResults: String(Math.min(50, maxResults)),
      ...(pageToken ? { pageToken } : {}),
    });
    for (const item of Array.isArray(data.items) ? data.items : []) {
      const videoId = item?.contentDetails?.videoId ?? item?.snippet?.resourceId?.videoId;
      if (!videoId) continue;
      const snippet = item.snippet ?? {};
      const rawTitle = snippet.title ?? 'YouTube track';
      videos.push({
        videoId,
        title: cleanTrackTitle(rawTitle),
        artist: snippet.videoOwnerChannelTitle ?? snippet.channelTitle ?? undefined,
        artworkURL: thumbnailOf(snippet),
      });
      if (videos.length >= maxResults) break;
    }
    pageToken = data.nextPageToken;
  } while (pageToken && videos.length < maxResults);

  await hydrateDurations(accessToken, videos);
  return videos;
}
