/**
 * InnerTubeX cookie authentication + YouTube Music browsing.
 *
 * There is no Google OAuth here: YouTube Music has no public API. The user
 * signs in at music.youtube.com and hands us that browser session's cookies.
 * Authenticated requests then use the same scheme music.youtube.com itself
 * uses — the raw `Cookie` header plus `Authorization: SAPISIDHASH <ts>_<sha1>`
 * — so liked songs, playlists, the personalised home page and artist pages all
 * work with the account the user is actually signed into.
 *
 * Cookies are full account access. They are only ever kept in the signed,
 * HttpOnly `__rz_yt` session cookie on the server and are never sent back to
 * the browser in a response body.
 */
import { createHash } from 'node:crypto';

export const MUSIC_ORIGIN = 'https://music.youtube.com';
const MUSIC_CLIENT_VERSION = '1.20251006.03.00';
const MUSIC_CLIENT = {
  clientName: 'WEB_REMIX',
  clientVersion: MUSIC_CLIENT_VERSION,
  hl: 'en',
  gl: 'US',
};
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';
const REQUEST_TIMEOUT_MS = 12000;

/** Search filter params used by the YouTube Music web client. */
const SEARCH_PARAMS = {
  songs: 'EgWKAQIIAWoKEAkQBRAKEAMQBA%3D%3D',
  videos: 'EgWKAQIQAWoKEAkQChAFEAMQBA%3D%3D',
  albums: 'EgWKAQIYAWoKEAkQChAFEAMQBA%3D%3D',
  artists: 'EgWKAQIgAWoKEAkQChAFEAMQBA%3D%3D',
  playlists: 'EgWKAQIoAWoKEAkQChAFEAMQBA%3D%3D',
} as const;

export type YTSearchFilter = keyof typeof SEARCH_PARAMS;

export class YTAuthError extends Error {
  constructor(message = 'YouTube Music cookies are missing or expired') {
    super(message);
    this.name = 'YTAuthError';
  }
}

export interface YTTrackItem {
  videoId: string;
  title: string;
  artist?: string;
  album?: string;
  duration?: number;
  artworkURL?: string;
}

export type YTCollectionKind = 'album' | 'playlist' | 'artist' | 'video';

export interface YTCollectionItem {
  browseId: string;
  params?: string;
  title: string;
  subtitle?: string;
  thumbnail?: string;
  kind: YTCollectionKind;
}

export interface YTShelf {
  title: string;
  subtitle?: string;
  tracks: YTTrackItem[];
  collections: YTCollectionItem[];
}

export interface YTAccount {
  name: string;
  avatar?: string;
  handle?: string;
}

export interface YTHeaderInfo {
  title: string;
  subtitle?: string;
  description?: string;
  thumbnail?: string;
  kind: string;
}

export interface YTBrowsePage {
  header: YTHeaderInfo | null;
  tracks: YTTrackItem[];
  shelves: YTShelf[];
}

export interface YTSearchResults {
  tracks: YTTrackItem[];
  videos: YTTrackItem[];
  albums: YTCollectionItem[];
  artists: YTCollectionItem[];
  playlists: YTCollectionItem[];
}

export function extractVideoId(trackId: string): string | null {
  const id = trackId.startsWith('yt:') ? trackId.slice(3) : trackId;
  return /^[A-Za-z0-9_-]{6,20}$/.test(id) ? id : null;
}

interface Thumbnail {
  url?: string;
  width?: number;
  height?: number;
}

function runsText(value: any): string {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (typeof value.simpleText === 'string') return value.simpleText;
  if (Array.isArray(value.runs)) return value.runs.map((run: any) => run?.text ?? '').join('');
  if (Array.isArray(value)) return value.map((run: any) => run?.text ?? '').join('');
  return '';
}

function bestThumbnail(thumbnails: Thumbnail[] | undefined): string | undefined {
  if (!Array.isArray(thumbnails) || thumbnails.length === 0) return undefined;
  return [...thumbnails].sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0]?.url;
}

function parseClock(value: string): number | undefined {
  const match = /(\d{1,3}):(\d{2})(?::(\d{2}))?/.exec(value);
  if (!match) return undefined;
  const first = Number(match[1]);
  const second = Number(match[2]);
  const third = match[3] ? Number(match[3]) : undefined;
  return third !== undefined ? first * 3600 + second * 60 + third : first * 60 + second;
}

function walk(node: any, visit: (value: any) => void, depth = 0): void {
  if (!node || typeof node !== 'object' || depth > 40) return;
  visit(node);
  for (const key of Object.keys(node)) walk(node[key], visit, depth + 1);
}

function findNodes(node: any, key: string): any[] {
  const out: any[] = [];
  walk(node, (value) => {
    if (value[key]) out.push(value[key]);
  });
  return out;
}

function pageTypeOf(endpoint: any): string | undefined {
  return endpoint?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType;
}

function kindFromPageType(pageType?: string): YTCollectionKind | null {
  switch (pageType) {
    case 'MUSIC_PAGE_TYPE_ALBUM':
      return 'album';
    case 'MUSIC_PAGE_TYPE_PLAYLIST':
      return 'playlist';
    case 'MUSIC_PAGE_TYPE_ARTIST':
    case 'MUSIC_PAGE_TYPE_USER_CHANNEL':
      return 'artist';
    case 'MUSIC_PAGE_TYPE_VIDEO':
      return 'video';
    default:
      return null;
  }
}

function titleOf(item: any): string {
  return runsText(item?.title).trim();
}

function subtitleOf(item: any): string {
  return runsText(item?.subtitle).trim();
}

function collectionFromTwoRow(item: any): YTCollectionItem | null {
  const endpoint = item?.navigationEndpoint?.browseEndpoint;
  if (!endpoint?.browseId) return null;
  const title = titleOf(item);
  if (!title) return null;
  const kind = kindFromPageType(pageTypeOf(endpoint)) ?? 'playlist';
  return {
    browseId: String(endpoint.browseId),
    params: typeof endpoint.params === 'string' ? endpoint.params : undefined,
    title,
    subtitle: subtitleOf(item) || undefined,
    thumbnail: bestThumbnail(item?.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails),
    kind,
  };
}

function collectionFromRow(row: any, expected?: YTCollectionKind): YTCollectionItem | null {
  const flex = Array.isArray(row?.flexColumns) ? row.flexColumns : [];
  const title = runsText(flex[0]?.musicResponsiveListItemFlexColumnRenderer?.text).trim();
  if (!title) return null;
  const subtitle = runsText(flex[1]?.musicResponsiveListItemFlexColumnRenderer?.text).trim();

  const endpoints = findNodes(row, 'browseEndpoint').filter((endpoint) => endpoint?.browseId);
  const endpoint =
    endpoints.find((candidate) => kindFromPageType(pageTypeOf(candidate)) === expected) ??
    endpoints.find((candidate) => pageTypeOf(candidate)) ??
    endpoints[0];
  if (!endpoint?.browseId) return null;

  const kind = kindFromPageType(pageTypeOf(endpoint)) ?? expected ?? 'playlist';
  return {
    browseId: String(endpoint.browseId),
    params: typeof endpoint.params === 'string' ? endpoint.params : undefined,
    title,
    subtitle: subtitle || undefined,
    thumbnail:
      bestThumbnail(row?.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails) ??
      bestThumbnail(findNodes(row, 'thumbnail')[0]?.thumbnails),

    kind,
  };
}

function trackFromRow(row: any, fallbackAlbum?: string): YTTrackItem | null {
  const flex = Array.isArray(row?.flexColumns) ? row.flexColumns : [];
  const title = runsText(flex[0]?.musicResponsiveListItemFlexColumnRenderer?.text).trim();
  if (!title) return null;

  let videoId: string | undefined =
    row?.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer
      ?.playNavigationEndpoint?.watchEndpoint?.videoId ??
    row?.playlistItemData?.videoId;

  if (!videoId) {
    const watch = findNodes(row, 'watchEndpoint').find((endpoint) => endpoint?.videoId);
    videoId = watch?.videoId;
  }
  if (!videoId || !/^[A-Za-z0-9_-]{6,20}$/.test(String(videoId))) return null;

  const subtitle = runsText(flex[1]?.musicResponsiveListItemFlexColumnRenderer?.text).trim();
  const parts = subtitle.split('•').map((part) => part.trim()).filter(Boolean);
  const artist = parts[0] || undefined;
  const albumPart = parts
    .slice(1)
    .find((part) => !parseClock(part) && !/plays|views|subscribers|monthly/i.test(part) && !/^\d{4}$/.test(part));
  const albumCol = flex[3]
    ? runsText(flex[3]?.musicResponsiveListItemFlexColumnRenderer?.text).trim()
    : '';
  const fixedText = (Array.isArray(row?.fixedColumns) ? row.fixedColumns : [])
    .map((column: any) => runsText(column?.musicResponsiveListItemFixedColumnRenderer?.text))
    .join(' ');
  const duration = parseClock(fixedText) ?? parseClock(subtitle);
  const artworkURL =
    bestThumbnail(row?.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails) ??
    (() => {
      const thumbs = findNodes(row, 'thumbnail')[0]?.thumbnails;
      return bestThumbnail(thumbs);
    })();

  return {
    videoId: String(videoId),
    title,
    artist,
    album: albumCol || (albumPart && albumPart !== artist ? albumPart : undefined) || fallbackAlbum,
    duration,
    artworkURL,
  };
}

function dedupeTracks(tracks: YTTrackItem[]): YTTrackItem[] {
  const seen = new Set<string>();
  const out: YTTrackItem[] = [];
  for (const track of tracks) {
    if (seen.has(track.videoId)) continue;
    seen.add(track.videoId);
    out.push(track);
  }
  return out;
}

function parseShelf(shelf: any, fallbackAlbum?: string): YTShelf | null {
  const title = runsText(shelf?.title ?? shelf?.header?.musicCarouselShelfBasicHeaderRenderer?.title).trim();
  const tracks = dedupeTracks(
    findNodes(shelf, 'musicResponsiveListItemRenderer')
      .map((row) => trackFromRow(row, fallbackAlbum))
      .filter((track): track is YTTrackItem => track !== null),
  );
  const collections = findNodes(shelf, 'musicTwoRowItemRenderer')
    .map(collectionFromTwoRow)
    .filter((item): item is YTCollectionItem => item !== null);
  if (!title && tracks.length === 0 && collections.length === 0) return null;
  return { title: title || 'YouTube Music', tracks, collections };
}

function dedupeShelves(shelves: YTShelf[]): YTShelf[] {
  const seen = new Set<string>();
  const out: YTShelf[] = [];
  for (const shelf of shelves) {
    const key = `${shelf.title}|${shelf.collections.map((item) => item.browseId).join(',')}|${shelf.tracks.map((track) => track.videoId).slice(0, 3).join(',')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(shelf);
  }
  return out;
}

function parseShelves(payload: any, fallbackAlbum?: string): YTShelf[] {
  const shelfNodes = [
    ...findNodes(payload, 'musicShelfRenderer'),
    ...findNodes(payload, 'musicPlaylistShelfRenderer'),
    ...findNodes(payload, 'musicCarouselShelfRenderer'),
  ];
  return dedupeShelves(
    shelfNodes.map((shelf) => parseShelf(shelf, fallbackAlbum)).filter((shelf): shelf is YTShelf => shelf !== null),
  );
}

function parseHeader(payload: any): YTHeaderInfo | null {
  const responsive = findNodes(payload, 'musicResponsiveHeaderRenderer')[0];
  const immersive = findNodes(payload, 'musicImmersiveHeaderRenderer')[0];
  const detail = findNodes(payload, 'musicDetailHeaderRenderer')[0];
  const visual = findNodes(payload, 'musicVisualHeaderRenderer')[0];
  const editable = findNodes(payload, 'musicEditablePlaylistDetailHeaderRenderer')[0];
  const header = responsive ?? immersive ?? detail ?? visual ?? editable;
  if (!header) return null;

  const title = titleOf(header);
  if (!title) return null;

  const thumbs =
    header?.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails ??
    header?.thumbnail?.croppedSquareThumbnailRenderer?.thumbnail?.thumbnails ??
    findNodes(header, 'thumbnail')[0]?.thumbnails;

  const subtitle = subtitleOf(header);
  const description =
    runsText(header?.description).trim() ||
    runsText(header?.description?.description).trim() ||
    undefined;

  const pageType =
    header?.navigationEndpoint?.browseEndpoint?.browseEndpointContextSupportedConfigs
      ?.browseEndpointContextMusicConfig?.pageType ??
    (immersive ? 'MUSIC_PAGE_TYPE_ARTIST' : responsive ? 'MUSIC_PAGE_TYPE_ALBUM' : undefined);

  return {
    title,
    subtitle: subtitle || undefined,
    description,
    thumbnail: bestThumbnail(thumbs),
    kind: kindFromPageType(pageType) ?? 'playlist',
  };
}

// ---------------------------------------------------------------------------
// Cookie handling
// ---------------------------------------------------------------------------

const AUTH_COOKIE_PREFIXES = ['SID', 'HSID', 'SSID', 'APISID', 'SAPISID', 'LOGIN_INFO', '__Secure-'];

function isAuthCookie(name: string): boolean {
  return AUTH_COOKIE_PREFIXES.some((prefix) => name === prefix || name.startsWith(prefix));
}

/**
 * Accepts a whole `Cookie:` request header, a `document.cookie` string, a
 * Netscape `cookies.txt` export, or a JSON object of cookie names to values.
 */
export function parseCookieInput(raw: string): string {
  const text = (raw ?? '').trim();
  if (!text) throw new YTAuthError('Paste the Cookie header from music.youtube.com first.');

  const pairs = new Map<string, string>();

  if (text.startsWith('{')) {
    try {
      const json = JSON.parse(text) as Record<string, unknown>;
      for (const [name, value] of Object.entries(json)) {
        if (typeof value === 'string') pairs.set(name, value);
      }
    } catch {
      throw new YTAuthError('That JSON cookie export could not be parsed.');
    }
  } else if (text.includes('\t')) {
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim() || line.startsWith('#')) continue;
      const columns = line.split('\t');
      if (columns.length < 7) continue;
      const name = columns[5]?.trim();
      const value = columns[6]?.trim();
      if (name && value) pairs.set(name, value);
    }
  } else {
    for (const part of text.replace(/^cookie:\s*/i, '').split(';')) {
      const index = part.indexOf('=');
      if (index <= 0) continue;
      const name = part.slice(0, index).trim();
      const value = part.slice(index + 1).trim();
      if (name) pairs.set(name, value);
    }
  }

  const filtered = Array.from(pairs.entries()).filter(([name]) => isAuthCookie(name));
  const normalized = filtered.map(([name, value]) => `${name}=${value}`).join('; ');

  if (!filtered.some(([name]) => name === 'SAPISID' || name === '__Secure-3PAPISID' || name === '__Secure-1PAPISID')) {
    throw new YTAuthError('Those cookies contain no SAPISID — copy the full Cookie header from a music.youtube.com request.');
  }
  if (normalized.length > 3500) {
    throw new YTAuthError('That cookie header is too large; copy the Cookie request header rather than the whole cookie store.');
  }
  return normalized;
}

export function cookieValue(cookieHeader: string, name: string): string | undefined {
  for (const part of cookieHeader.split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return undefined;
}

export function cookieFingerprint(cookieHeader: string): string {
  return createHash('sha256').update(cookieHeader).digest('hex').slice(0, 24);
}

/** SAPISIDHASH / SAPISID1PHASH / SAPISID3PHASH, exactly as YouTube's web client sends it. */
function sapisidAuthorization(cookieHeader: string, origin = 'music.youtube.com'): string | null {
  const sapisid = cookieValue(cookieHeader, 'SAPISID') ?? cookieValue(cookieHeader, '__Secure-3PAPISID');
  if (!sapisid) return null;
  const timestamp = Math.floor(Date.now() / 1000);
  const hash = (secret: string) =>
    createHash('sha1').update(`${timestamp} ${secret} ${origin}`).digest('hex');

  const parts = [`SAPISIDHASH ${timestamp}_${hash(sapisid)}`];
  const firstParty = cookieValue(cookieHeader, '__Secure-1PAPISID');
  const thirdParty = cookieValue(cookieHeader, '__Secure-3PAPISID');
  if (firstParty) parts.push(`SAPISID1PHASH ${timestamp}_${hash(firstParty)}`);
  if (thirdParty) parts.push(`SAPISID3PHASH ${timestamp}_${hash(thirdParty)}`);
  return parts.join(' ');
}

const visitorDataCache = new Map<string, string>();

async function innerTube(endpoint: string, body: Record<string, unknown>, cookie?: string): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const fingerprint = cookie ? cookieFingerprint(cookie) : 'guest';
    const visitorData = visitorDataCache.get(fingerprint);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
      Origin: MUSIC_ORIGIN,
      Referer: `${MUSIC_ORIGIN}/`,
      'X-YouTube-Client-Name': '67',
      'X-YouTube-Client-Version': MUSIC_CLIENT_VERSION,
    };

    if (cookie) {
      headers.Cookie = cookie;
      headers['X-Origin'] = MUSIC_ORIGIN;
      headers['X-Goog-AuthUser'] = '0';
      const authorization = sapisidAuthorization(cookie);
      if (authorization) headers.Authorization = authorization;
    }

    const res = await fetch(`${MUSIC_ORIGIN}/youtubei/v1/${endpoint}?prettyPrint=false`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        context: {
          client: { ...MUSIC_CLIENT, ...(visitorData ? { visitorData } : {}) },
        },
        ...body,
      }),
      signal: controller.signal,
    });

    if (res.status === 401 || res.status === 403) throw new YTAuthError();
    if (!res.ok) throw new Error(`InnerTube ${endpoint} HTTP ${res.status}`);

    const payload = (await res.json()) as any;
    const nextVisitor = payload?.responseContext?.visitorData;
    if (typeof nextVisitor === 'string' && nextVisitor) visitorDataCache.set(fingerprint, nextVisitor);
    return payload;
  } catch (error: any) {
    if (error?.name === 'AbortError') throw new Error('YouTube Music timed out');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Account + browsing
// ---------------------------------------------------------------------------

const accountCache = new Map<string, { account: YTAccount; expiresAt: number }>();

export async function fetchAccount(cookie: string): Promise<YTAccount> {
  let payload: any;
  try {
    payload = await innerTube('account/account_menu', {}, cookie);
  } catch (error) {
    if (error instanceof YTAuthError) throw error;
    throw new YTAuthError('Could not reach YouTube Music with those cookies.');
  }

  const item =
    findNodes(payload, 'accountItemRenderer').find((entry) => titleOf(entry) || runsText(entry?.accountName)) ??
    findNodes(payload, 'activeAccountHeaderRenderer')[0];

  const name =
    runsText(item?.accountName).trim() ||
    titleOf(item) ||
    runsText(item?.accountByline).trim();

  if (!name) throw new YTAuthError('Those cookies are not signed in to YouTube Music.');

  const thumbnails =
    item?.accountPhoto?.thumbnails ??
    item?.accountPhoto?.thumbnail?.thumbnails ??
    findNodes(item, 'thumbnail')[0]?.thumbnails;

  return {
    name,
    avatar: bestThumbnail(thumbnails),
    handle: runsText(item?.channelHandle).trim() || undefined,
  };
}

export async function getAccount(cookie: string): Promise<YTAccount> {
  const key = cookieFingerprint(cookie);
  const cached = accountCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.account;
  const account = await fetchAccount(cookie);
  accountCache.set(key, { account, expiresAt: Date.now() + 5 * 60 * 1000 });
  return account;
}

export function clearAccountCache(cookie?: string): void {
  if (cookie) accountCache.delete(cookieFingerprint(cookie));
}

export async function fetchHome(cookie?: string): Promise<YTShelf[]> {
  const payload = await innerTube('browse', { browseId: 'FEmusic_home' }, cookie);
  return parseShelves(payload);
}

export async function fetchLibrary(cookie: string): Promise<YTCollectionItem[]> {
  const payload = await innerTube('browse', { browseId: 'FEmusic_library_landing' }, cookie);
  const collections = findNodes(payload, 'musicTwoRowItemRenderer')
    .map(collectionFromTwoRow)
    .filter((item): item is YTCollectionItem => item !== null);

  // `VLLM` is the auto-generated playlist id for thumbs-upped songs.
  const liked: YTCollectionItem = {
    browseId: 'VLLM',
    title: 'Liked Music',
    subtitle: 'Your YouTube Music likes',
    kind: 'playlist',
  };
  if (!collections.some((item) => item.browseId === 'VLLM')) collections.unshift(liked);

  const seen = new Set<string>();
  return collections.filter((item) => {
    if (seen.has(item.browseId)) return false;
    seen.add(item.browseId);
    return true;
  });
}

export async function fetchBrowse(cookie: string | undefined, browseId: string, params?: string): Promise<YTBrowsePage> {
  const payload = await innerTube('browse', { browseId, ...(params ? { params } : {}) }, cookie);
  const header = parseHeader(payload);
  if (header) {
    // The responsive header carries no page type; the id tells us what it is.
    if (browseId.startsWith('MPRE')) header.kind = 'album';
    else if (!browseId.startsWith('UC')) header.kind = 'playlist';
  }
  const shelves = parseShelves(payload, header?.kind === 'album' ? header.title : undefined);
  const tracks = dedupeTracks(shelves.flatMap((shelf) => shelf.tracks));
  return { header, tracks: tracks.slice(0, 300), shelves };
}

export async function fetchArtist(cookie: string | undefined, browseId: string, params?: string): Promise<YTBrowsePage> {
  return fetchBrowse(cookie, browseId, params);
}

export async function fetchSearch(cookie: string | undefined, query: string, filter: YTSearchFilter): Promise<YTSearchResults> {
  const payload = await innerTube(
    'search',
    { query, params: SEARCH_PARAMS[filter] },
    cookie,
  );

  const empty: YTSearchResults = { tracks: [], videos: [], albums: [], artists: [], playlists: [] };
  const rows = findNodes(payload, 'musicResponsiveListItemRenderer');

  if (filter === 'songs' || filter === 'videos') {
    const tracks = dedupeTracks(
      rows.map((row) => trackFromRow(row)).filter((track): track is YTTrackItem => track !== null),
    );
    return { ...empty, [filter]: tracks, tracks: filter === 'songs' ? tracks : [] };
  }

  const expected: YTCollectionKind = filter === 'albums' ? 'album' : filter === 'artists' ? 'artist' : 'playlist';
  const collections = rows
    .map((row) => collectionFromRow(row, expected))
    .filter((item): item is YTCollectionItem => item !== null && item.kind === expected);

  return { ...empty, [filter]: collections };
}

export async function fetchSearchBundle(cookie: string | undefined, query: string): Promise<YTSearchResults> {
  const [songs, artists, albums, playlists] = await Promise.all([
    fetchSearch(cookie, query, 'songs'),
    fetchSearch(cookie, query, 'artists').catch(() => null),
    fetchSearch(cookie, query, 'albums').catch(() => null),
    fetchSearch(cookie, query, 'playlists').catch(() => null),
  ]);
  return {
    tracks: songs.tracks,
    videos: [],
    artists: artists?.artists ?? [],
    albums: albums?.albums ?? [],
    playlists: playlists?.playlists ?? [],
  };
}

/** Resolve the audio stream for a video id. YouTube's guest iOS player returns direct URLs. */
export async function searchMusicGuest(query: string): Promise<YTTrackItem[]> {
  const results = await fetchSearch(undefined, query, 'songs');
  return results.tracks;
}
