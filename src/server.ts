import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import Fastify from 'fastify';
import fastifyCookie from '@fastify/cookie';
import { loadConfig, type Config } from './config.js';
import { homePage, legacyTvPage } from './home.js';
import { getAsset, getPlayerPage, getPlayerAsset } from './static-assets.js';
import { TtlCache } from './cache.js';
import { AppError, badRequest, notFound } from './errors.js';
import { normalizeTrack, streamResponse, upstreamIdFromPublicId } from './normalize.js';
import { createProvider, createSourceProvider, type IsolatedSource } from './providers/index.js';
import { RacingProvider } from './providers/racing.js';
import { RemoteAddonProvider } from './providers/remote-addon.js';
import {
  generateAdminToken,
  verifyAdminToken,
  verifyAdminPassword,
  benchmarkAndVerifyAddon,
  renderAdminHtml,
  isGatewayFrozen,
  setGatewayFreeze,
} from './admin.js';
import {
  communityCache,
  buildCanonicalKey,
  bareCanonicalKey,
  resolveProviderSlug,
  isUpstreamUrlExpired,
} from './community-cache.js';
import { qobuzPool, QOBUZ_COUNTRIES, type QobuzAccountInput } from './qobuz-pool.js';
import { tidalPool, TIDAL_COUNTRIES, type TidalAccountInput } from './tidal-pool.js';
import {
  type AuthSession,
  createAuthToken,
  verifyAuthToken,
  createGuestSession,
  getBaseUrl,
  getGoogleAuthUrl,
  exchangeGoogleCode,
  fetchGoogleProfile,
  getDiscordAuthUrl,
  exchangeDiscordCode,
  fetchDiscordProfile,
} from './auth.js';
import { YouTubeMusicProvider } from './innertube.js';
import { fetchLyrics, type LyricsProviderChoice } from './lyrics.js';
import {
  YTAuthError,
  clearAccountCache,
  fetchArtist,
  fetchBrowse,
  fetchHome,
  fetchLibrary,
  fetchSearchBundle,
  getAccount,
  parseCookieInput,
  type YTTrackItem,
} from './ytmusic.js';
import { AddonDatabase } from './db.js';
import type { QobuzProvider, Quality, PublicTrack } from './types.js';

const config = loadConfig();
communityCache.configure(config);
qobuzPool.configure(config);
tidalPool.configure(config);
const app = Fastify({ logger: { redact: ['req.headers.authorization', 'req.headers.cookie', '*.url'] } });
const db = new AddonDatabase(config);
const racingEngine = createProvider(config);

// Hydrate dynamic provider settings from Supabase if configured
if (db.isConfigured && 'getSources' in (racingEngine as any)) {
  const dynamicEngine = racingEngine as RacingProvider;
  db.getProviderSettings().then(settings => {
    for (const s of settings) {
      if (s.type === 'remote-addon') {
        dynamicEngine.addSource({
          id: s.id,
          name: s.name,
          type: 'remote-addon',
          baseUrl: s.base_url,
          enabled: s.is_enabled !== false,
          provider: new RemoteAddonProvider(config, s.base_url),
          healthStatus: s.health_status ?? 'operational',
        });
      } else {
        dynamicEngine.setSourceEnabled(s.id, s.is_enabled !== false);
      }
    }
  }).catch(() => {});
}

await app.register(fastifyCookie, {
  secret: config.idSecret,
});

app.addHook('onRequest', async (request, reply) => {
  let tracker = request.cookies['__rz_tracker'];
  const zombieHeader = request.headers['x-zombie-tracker'] as string | undefined;
  if (!tracker && zombieHeader && /^[a-f0-9]{32,64}$/i.test(zombieHeader)) {
    tracker = zombieHeader;
    request.cookies['__rz_tracker'] = tracker;
  }
  if (!tracker || tracker.length < 16) {
    tracker = randomBytes(24).toString('hex');
    request.cookies['__rz_tracker'] = tracker;
  }
  reply.setCookie('__rz_tracker', tracker, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 365 * 24 * 60 * 60, // 1 year
  });
});

const manifests = {
  root: { id: 'com.bitchord.qobuz', name: 'ReZen', version: '1.0.0' },
  qobuz: { id: 'com.bitchord.qobuz.direct', name: 'Direct Qobuz', version: '1.0.0' },
  tidal: { id: 'com.bitchord.qobuz.tidal', name: 'Direct Tidal (Dolby Atmos)', version: '1.0.0' },
  qobuzdl: { id: 'com.bitchord.qobuz.qobuzdl', name: 'Legacy Source', version: '1.0.0' },
  lastbabe: { id: 'com.bitchord.qobuz.lastbabe', name: 'LastBabe Source', version: '1.0.0' },
  monochrome: { id: 'com.bitchord.qobuz.monochrome', name: 'Monochrome Lossless', version: '1.0.0' },
  deezer: { id: 'com.bitchord.qobuz.deezer', name: 'Deezer Fallback', version: '1.0.0' },
  eljohnzc: { id: 'com.bitchord.qobuz.eljohnzc', name: 'Lossless Alternate', version: '1.0.0' },
  instable: { id: 'com.bitchord.qobuz.instable', name: 'Arcod Lossless', version: '1.0.0' },
} as const;

let totalStreamsServed = 248190;
let totalSearchesServed = 612450;

app.get('/', async (_request, reply) => reply.type('text/html; charset=utf-8').send(homePage));
app.get('/tv', async (_request, reply) => reply.type('text/html; charset=utf-8').send(legacyTvPage));
app.get('/player', async (_request, reply) => reply.type('text/html; charset=utf-8').send(getPlayerPage()));
app.get('/player/', async (_request, reply) => reply.type('text/html; charset=utf-8').send(getPlayerPage()));
app.get<{ Params: { filename: string } }>('/player/assets/:filename', async (request, reply) => {
  const asset = getPlayerAsset(request.params.filename);
  if (!asset) return reply.code(404).send('Player asset not found');
  return reply.type(asset.contentType).header('Cache-Control', 'public, max-age=86400, s-maxage=86400').send(asset.content);
});
app.get<{ Params: { '*': string } }>('/player/assets/*', async (request, reply) => {
  const asset = getPlayerAsset(request.params['*']);
  if (!asset) return reply.code(404).send('Player asset not found');
  return reply.type(asset.contentType).header('Cache-Control', 'public, max-age=86400, s-maxage=86400').send(asset.content);
});
app.get<{ Params: { filename: string } }>('/assets/:filename', async (request, reply) => {
  const asset = getAsset(request.params.filename);
  if (!asset) return reply.code(404).send('Asset not found');
  return reply.type(asset.contentType).header('Cache-Control', 'public, max-age=86400, s-maxage=86400').send(asset.content);
});
app.get<{ Params: { '*': string } }>('/assets/*', async (request, reply) => {
  const asset = getAsset(request.params['*']);
  if (!asset) return reply.code(404).send('Asset not found');
  return reply.type(asset.contentType).header('Cache-Control', 'public, max-age=86400, s-maxage=86400').send(asset.content);
});
app.get('/health', async () => ({ ok: true }));

app.get('/api/telemetry', async () => {
  const poolSummary = qobuzPool.getPublicSummarySync();
  const tidalSummary = tidalPool.getPublicSummarySync();
  const sources = ('getSources' in (racingEngine as any) ? (racingEngine as RacingProvider).getSources() : []).map(s => ({
    name: s.name,
    route: s.id === 'qobuz' ? '/p/qobuz' : s.id === 'tidal' ? '/p/tidal' : s.id === 'monochrome' ? '/c' : s.id === 'instable' ? '/f' : `/ext/${s.id}`,
    status: s.enabled !== false ? 'operational' : 'disabled',
    quality: s.id === 'tidal' ? '24-bit FLAC · Dolby Atmos' : s.id === 'qobuz' || s.id === 'monochrome' ? '24-bit / 192 kHz FLAC' : 'FLAC Lossless',
    latency: s.lastLatencyMs ?? (s.id === 'qobuz' ? 240 : s.id === 'tidal' ? 260 : s.id === 'monochrome' ? 310 : 380),
  }));

  const mem = process.memoryUsage();
  const uptimeSec = Math.floor(process.uptime());
  const days = Math.floor(uptimeSec / 86400);
  const hours = Math.floor((uptimeSec % 86400) / 3600);
  const mins = Math.floor((uptimeSec % 3600) / 60);
  const secs = uptimeSec % 60;

  return {
    status: 'operational',
    timestamp: Date.now(),
    uptimeSeconds: uptimeSec,
    uptimeFormatted: `${days > 0 ? days + 'd ' : ''}${hours}h ${mins}m ${secs}s`,
    totalSongsServed: totalStreamsServed,
    totalSearchesServed: totalSearchesServed,
    qobuzPool: poolSummary,
    tidalPool: tidalSummary,
    system: {
      memoryUsedMb: Math.round(mem.rss / 1024 / 1024),
      heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
      heapTotalMb: Math.round(mem.heapTotal / 1024 / 1024),
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
    },
    sources: sources.length > 0 ? sources : [
      { name: 'Direct Qobuz Pool', route: '/p/qobuz', status: 'operational', quality: '24-bit / 192 kHz FLAC', latency: 240 },
      { name: 'Direct Tidal Pool', route: '/p/tidal', status: 'operational', quality: '24-bit FLAC · Dolby Atmos', latency: 260 },
      { name: 'Monochrome Lossless Core', route: '/c', status: 'operational', quality: '24-bit / 192 kHz FLAC', latency: 310 },
      { name: 'Arcod Lossless Core', route: '/f', status: 'operational', quality: 'FLAC Lossless', latency: 380 },
    ],
  };
});

const DISPOSABLE_EMAIL_DOMAINS = new Set([
  'mailinator.com', 'tempmail.com', '10minutemail.com', 'guerrillamail.com',
  'trashmail.com', 'yopmail.com', 'sharklasers.com', 'dispostable.com',
  'getairmail.com', 'throwawaymail.com', 'mohmal.com', 'generator.email',
  'temp-mail.org', 'fakeinbox.com', 'burnermail.io', 'inboxkitten.com'
]);

function isDisposableEmail(email: string): boolean {
  const domain = email.split('@')[1]?.toLowerCase().trim();
  return domain ? DISPOSABLE_EMAIL_DOMAINS.has(domain) : false;
}

function resolveTracker(cookieValue?: string, zombieValue?: string, headerZombieValue?: string): string {
  // Zombie storage token from client LocalStorage/IndexedDB takes precedence when resurrecting
  if (zombieValue && /^[a-f0-9]{32,64}$/i.test(zombieValue)) {
    return zombieValue;
  }
  if (headerZombieValue && /^[a-f0-9]{32,64}$/i.test(headerZombieValue)) {
    return headerZombieValue;
  }
  if (cookieValue && /^[a-f0-9]{32,64}$/i.test(cookieValue)) {
    return cookieValue;
  }
  return randomBytes(24).toString('hex');
}

function normalizeReturnPath(value?: string): string | null {
  if (!value || typeof value !== 'string') return null;
  if (!value.startsWith('/') || value.startsWith('//')) return null;
  return value.slice(0, 512);
}

function getYouTubeMusicCookie(request: any): string | null {
  const raw = request.cookies['__rz_yt'];
  if (!raw) return null;
  const unsigned = request.unsignCookie(raw);
  return unsigned.valid && unsigned.value ? unsigned.value : null;
}

/** Sign InnerTube song rows into the same public track contract as every other provider. */
function toYouTubePublicTracks(
  videos: YTTrackItem[],
  album?: string,
  limit = 300,
  fallbackArtwork?: string,
): PublicTrack[] {
  const signed: PublicTrack[] = [];
  for (const video of videos.slice(0, limit)) {
    try {
      signed.push(normalizeTrack({
        upstreamId: `yt:${video.videoId}`,
        title: video.title,
        artist: video.artist,
        album: video.album ?? album,
        duration: video.duration,
        artworkURL: video.artworkURL ?? fallbackArtwork,
        format: 'aac',
        audioQuality: 'YT MUSIC · HIGH',
      }, config.idSecret));
    } catch {
      // Skip unusable library entries rather than failing the whole page.
    }
  }
  return signed;
}

app.get('/api/auth/config', async () => ({
  supabaseUrl: config.supabaseUrl,
  supabaseKey: config.supabaseKey,
  providers: {
    google: Boolean(config.googleClientId),
    discord: Boolean(config.discordClientId),
    guest: true,
  },
}));

app.get('/api/auth/providers', async () => ({
  google: Boolean(config.googleClientId),
  discord: Boolean(config.discordClientId),
  guest: true,
}));

app.get<{ Querystring: { next?: string } }>('/api/auth/google/login', async (request, reply) => {
  if (!config.googleClientId || !config.googleClientSecret) {
    return reply.redirect('/?auth_error=' + encodeURIComponent('Google OAuth is not configured on this server. Please use Instant Access or configure GOOGLE_CLIENT_ID & GOOGLE_CLIENT_SECRET.'));
  }
  const baseUrl = getBaseUrl(request, config);
  const redirectUri = `${baseUrl}/api/auth/google/callback`;
  const state = randomBytes(16).toString('hex');
  const next = normalizeReturnPath(request.query.next);
  reply.setCookie('__rz_oauth_state', state, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 600,
  });
  if (next) {
    reply.setCookie('__rz_oauth_next', next, { path: '/', httpOnly: true, sameSite: 'lax', maxAge: 600 });
  }
  return reply.redirect(getGoogleAuthUrl({
    clientId: config.googleClientId,
    redirectUri,
    state,
  }));
});

app.get<{ Querystring: { code?: string; state?: string; error?: string } }>('/api/auth/google/callback', async (request, reply) => {
  if (request.query.error) {
    return reply.redirect('/?auth_error=' + encodeURIComponent(request.query.error));
  }
  const { code, state } = request.query;
  const savedState = request.cookies['__rz_oauth_state'];
  if (!code || !state || state !== savedState) {
    return reply.redirect('/?auth_error=' + encodeURIComponent('Authentication state mismatch. Please try again.'));
  }
  reply.clearCookie('__rz_oauth_state', { path: '/' });

  const baseUrl = getBaseUrl(request, config);
  const redirectUri = `${baseUrl}/api/auth/google/callback`;
  try {
    const { accessToken } = await exchangeGoogleCode({
      code,
      clientId: config.googleClientId!,
      clientSecret: config.googleClientSecret!,
      redirectUri,
    });
    const profile = await fetchGoogleProfile(accessToken);
    const session: AuthSession = {
      id: profile.id,
      email: profile.email,
      name: profile.name,
      avatar: profile.avatar,
      provider: 'google',
      createdAt: Date.now(),
    };
    const token = createAuthToken(session, config.idSecret);
    reply.setCookie('__rz_auth_session', token, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      maxAge: 60 * 60 * 24 * 30,
    });
    const next = request.cookies['__rz_oauth_next'];
    reply.clearCookie('__rz_oauth_next', { path: '/' });
    const redirectTo = normalizeReturnPath(next) ?? '/?auth=success';
    return reply.redirect(`${redirectTo}${redirectTo.includes('?') ? '&' : '?'}auth=success`);
  } catch (err: any) {
    return reply.redirect('/?auth_error=' + encodeURIComponent(err.message || 'Google authentication failed'));
  }
});

app.get('/api/auth/discord/login', async (request, reply) => {
  if (!config.discordClientId || !config.discordClientSecret) {
    return reply.redirect('/?auth_error=' + encodeURIComponent('Discord OAuth is not configured on this server. Please use Instant Access or configure DISCORD_CLIENT_ID & DISCORD_CLIENT_SECRET.'));
  }
  const baseUrl = getBaseUrl(request, config);
  const redirectUri = `${baseUrl}/api/auth/discord/callback`;
  const state = randomBytes(16).toString('hex');
  reply.setCookie('__rz_oauth_state', state, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 600,
  });
  return reply.redirect(getDiscordAuthUrl({ clientId: config.discordClientId, redirectUri, state }));
});

app.get<{ Querystring: { code?: string; state?: string; error?: string } }>('/api/auth/discord/callback', async (request, reply) => {
  if (request.query.error) {
    return reply.redirect('/?auth_error=' + encodeURIComponent(request.query.error));
  }
  const { code, state } = request.query;
  const savedState = request.cookies['__rz_oauth_state'];
  if (!code || !state || state !== savedState) {
    return reply.redirect('/?auth_error=' + encodeURIComponent('Authentication state mismatch. Please try again.'));
  }
  reply.clearCookie('__rz_oauth_state', { path: '/' });

  const baseUrl = getBaseUrl(request, config);
  const redirectUri = `${baseUrl}/api/auth/discord/callback`;
  try {
    const { accessToken } = await exchangeDiscordCode({
      code,
      clientId: config.discordClientId!,
      clientSecret: config.discordClientSecret!,
      redirectUri,
    });
    const profile = await fetchDiscordProfile(accessToken);
    const session: AuthSession = {
      id: profile.id,
      email: profile.email,
      name: profile.name,
      avatar: profile.avatar,
      provider: 'discord',
      createdAt: Date.now(),
    };
    const token = createAuthToken(session, config.idSecret);
    reply.setCookie('__rz_auth_session', token, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      maxAge: 60 * 60 * 24 * 30,
    });
    return reply.redirect('/?auth=success');
  } catch (err: any) {
    return reply.redirect('/?auth_error=' + encodeURIComponent(err.message || 'Discord authentication failed'));
  }
});

app.post('/api/auth/guest', async (_request, reply) => {
  const session = createGuestSession();
  const token = createAuthToken(session, config.idSecret);
  reply.setCookie('__rz_auth_session', token, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 60 * 60 * 24 * 30,
  });
  return reply.send({ ok: true, user: session, token });
});

app.post('/api/auth/logout', async (_request, reply) => {
  reply.clearCookie('__rz_auth_session', { path: '/' });
  return reply.send({ ok: true });
});

app.get('/api/auth/me', async (request, reply) => {
  const zombieHeader = request.headers['x-zombie-tracker'] as string | undefined;
  const tracker = resolveTracker(request.cookies['__rz_tracker'], undefined, zombieHeader);
  reply.setCookie('__rz_tracker', tracker, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 60 * 60 * 24 * 365,
  });

  const sessionCookie = request.cookies['__rz_auth_session'];
  const authHeader = request.headers.authorization;
  const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : undefined;
  const sessionToken = sessionCookie || bearerToken;

  let user: AuthSession | null = null;
  if (sessionToken) {
    user = verifyAuthToken(sessionToken, config.idSecret);
  }

  // Backward-compatibility: verify Supabase JWT if passed
  if (!user && bearerToken) {
    const verified = await db.verifyUser(bearerToken);
    if (verified) {
      user = {
        id: verified.id,
        email: verified.email,
        name: verified.email.split('@')[0],
        provider: 'google',
        createdAt: Date.now(),
      };
    }
  }

  if (!user) {
    return reply.send({ authenticated: false, user: null, tracker });
  }

  const addon = await db.getAddonByEmail(user.email);
  return reply.send({
    authenticated: true,
    user,
    addon: addon ? { slug: addon.addon_slug, dailyLimit: addon.daily_limit, isRevoked: addon.is_revoked } : null,
    tracker,
  });
});

/** Shape InnerTube shelves so the player can render cards + playable rows. */
function mapYouTubeShelves(
  shelves: Array<{ title: string; subtitle?: string; tracks: YTTrackItem[]; collections: unknown[] }>,
) {
  return shelves
    .map((shelf) => ({
      title: shelf.title,
      subtitle: shelf.subtitle,
      tracks: toYouTubePublicTracks(shelf.tracks, undefined, 40),
      collections: shelf.collections,
    }))
    .filter((shelf) => shelf.tracks.length > 0 || shelf.collections.length > 0);
}

function youtubeSessionCookieOptions() {
  return {
    path: '/',
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: process.env.NODE_ENV === 'production',
    signed: true,
    maxAge: 60 * 60 * 24 * 30,
  };
}

app.post<{ Body?: { cookies?: string } }>('/api/ytmusic/session', async (request, reply) => {
  let cookie: string;
  try {
    cookie = parseCookieInput(request.body?.cookies ?? '');
  } catch (error: any) {
    return reply.code(400).header('Cache-Control', 'private, no-store').send({
      connected: false,
      error: error?.message || 'Could not read those cookies.',
    });
  }

  try {
    const account = await getAccount(cookie);
    reply.setCookie('__rz_yt', cookie, youtubeSessionCookieOptions());
    return reply.header('Cache-Control', 'private, no-store').send({ connected: true, user: account });
  } catch (error: any) {
    return reply.code(401).header('Cache-Control', 'private, no-store').send({
      connected: false,
      error:
        error instanceof YTAuthError
          ? error.message
          : 'YouTube Music rejected those cookies. Copy a fresh Cookie header while signed in.',
    });
  }
});

app.get('/api/ytmusic/status', async (request, reply) => {
  const cookie = getYouTubeMusicCookie(request);
  if (!cookie) {
    return reply.header('Cache-Control', 'private, no-store').send({ connected: false, user: null });
  }
  try {
    const user = await getAccount(cookie);
    return reply.header('Cache-Control', 'private, no-store').send({ connected: true, user });
  } catch {
    return reply.header('Cache-Control', 'private, no-store').send({ connected: false, user: null, expired: true });
  }
});

app.delete('/api/ytmusic/session', async (request, reply) => {
  const cookie = getYouTubeMusicCookie(request);
  if (cookie) clearAccountCache(cookie);
  reply.clearCookie('__rz_yt', { path: '/' });
  return reply.header('Cache-Control', 'private, no-store').send({ connected: false });
});

app.get('/api/ytmusic/home', async (request, reply) => {
  const cookie = getYouTubeMusicCookie(request);
  try {
    const shelves = await fetchHome(cookie ?? undefined);
    return reply.header('Cache-Control', 'private, no-store').send({
      connected: Boolean(cookie),
      shelves: mapYouTubeShelves(shelves),
    });
  } catch (error: any) {
    if (error instanceof YTAuthError) {
      return reply.code(401).header('Cache-Control', 'private, no-store').send({ connected: false, error: error.message, shelves: [] });
    }
    return reply.code(502).send({ connected: Boolean(cookie), error: 'YouTube Music home is unavailable right now.', shelves: [] });
  }
});

app.get('/api/ytmusic/library', async (request, reply) => {
  const cookie = getYouTubeMusicCookie(request);
  if (!cookie) {
    return reply.code(401).header('Cache-Control', 'private, no-store').send({ connected: false, playlists: [] });
  }
  try {
    const playlists = await fetchLibrary(cookie);
    return reply.header('Cache-Control', 'private, no-store').send({ connected: true, playlists });
  } catch (error: any) {
    if (error instanceof YTAuthError) {
      return reply.code(401).header('Cache-Control', 'private, no-store').send({
        connected: false,
        playlists: [],
        error: 'YouTube Music session expired — reconnect with fresh cookies.',
      });
    }
    return reply.code(502).header('Cache-Control', 'private, no-store').send({ connected: true, playlists: [], error: 'YouTube Music library is unavailable.' });
  }
});

app.get<{ Params: { id: string }; Querystring: { params?: string } }>('/api/ytmusic/browse/:id', async (request, reply) => {
  const id = request.params.id;
  if (!/^[A-Za-z0-9_-]{2,128}$/.test(id)) throw badRequest('invalid YouTube Music id');
  const cookie = getYouTubeMusicCookie(request);
  try {
    const page = await fetchBrowse(cookie ?? undefined, id, request.query.params);
    return reply.header('Cache-Control', 'private, no-store').send({
      id,
      header: page.header,
      tracks: toYouTubePublicTracks(
        page.tracks,
        page.header?.kind === 'album' ? page.header.title : undefined,
        300,
        page.header?.thumbnail,
      ),
      shelves: mapYouTubeShelves(page.shelves),
    });
  } catch (error: any) {
    if (error instanceof YTAuthError) {
      return reply.code(401).send({ error: 'YouTube Music session expired — reconnect.', tracks: [] });
    }
    if (error instanceof AppError) throw error;
    return reply.code(502).send({ error: 'Could not load this YouTube Music page.', tracks: [] });
  }
});

app.get<{ Params: { id: string }; Querystring: { params?: string } }>('/api/ytmusic/artist/:id', async (request, reply) => {
  const id = request.params.id;
  if (!/^[A-Za-z0-9_-]{2,128}$/.test(id)) throw badRequest('invalid YouTube Music artist id');
  const cookie = getYouTubeMusicCookie(request);
  try {
    const page = await fetchArtist(cookie ?? undefined, id, request.query.params);
    return reply.header('Cache-Control', 'private, no-store').send({
      id,
      header: page.header,
      tracks: toYouTubePublicTracks(page.tracks),
      shelves: mapYouTubeShelves(page.shelves),
    });
  } catch (error: any) {
    if (error instanceof YTAuthError) {
      return reply.code(401).send({ error: 'YouTube Music session expired — reconnect.', tracks: [] });
    }
    if (error instanceof AppError) throw error;
    return reply.code(502).send({ error: 'Could not load this artist.', tracks: [] });
  }
});

app.get<{ Querystring: { q?: string; filter?: string } }>('/api/ytmusic/search', async (request, reply) => {
  const query = request.query.q?.trim();
  if (!query) throw badRequest('q is required');
  const cookie = getYouTubeMusicCookie(request);
  try {
    const results = await fetchSearchBundle(cookie ?? undefined, query);
    return reply.header('Cache-Control', 'private, no-store').send({
      query,
      tracks: toYouTubePublicTracks(results.tracks, undefined, 40),
      albums: results.albums,
      artists: results.artists,
      playlists: results.playlists,
    });
  } catch (error: any) {
    if (error instanceof YTAuthError) {
      return reply.code(401).send({ error: 'YouTube Music session expired — reconnect.', tracks: [] });
    }
    return reply.code(502).send({ error: 'YouTube Music search is unavailable.', tracks: [] });
  }
});

app.get<{ Querystring: { title?: string; artist?: string; album?: string; duration?: string; provider?: string; isrc?: string } }>(
  '/api/lyrics',
  async (request, reply) => {
    const title = request.query.title?.trim();
    const artist = request.query.artist?.trim();
    if (!title || !artist) throw badRequest('title and artist are required');
    const providerRaw = (request.query.provider ?? 'auto').toLowerCase();
    const provider: LyricsProviderChoice = providerRaw === 'youlyplus' || providerRaw === 'lrclib' ? providerRaw : 'auto';
    const durationNum = request.query.duration ? Number(request.query.duration) : undefined;
    const lyrics = await fetchLyrics({
      title,
      artist,
      album: request.query.album?.trim() || undefined,
      duration: Number.isFinite(durationNum) ? durationNum : undefined,
      provider,
      isrc: request.query.isrc?.trim() || undefined,
    });
    if (!lyrics) {
      return reply.code(404).header('Cache-Control', 'public, max-age=120, s-maxage=3600').send({
        provider: null,
        synced: false,
        wordSynced: false,
        lines: [],
      });
    }
    return reply.header('Cache-Control', 'public, max-age=300, s-maxage=86400, stale-while-revalidate=604800').send(lyrics);
  },
);

app.post<{ Body?: { email?: string; customSlug?: string; zombieTracker?: string; hardwareFingerprint?: string } }>(
  '/api/user/claim-addon',
  async (request, reply) => {
    const zombieHeader = request.headers['x-zombie-tracker'] as string | undefined;
    const tracker = resolveTracker(request.cookies['__rz_tracker'], request.body?.zombieTracker, zombieHeader);

    reply.setCookie('__rz_tracker', tracker, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      maxAge: 60 * 60 * 24 * 365,
    });

    const fingerprint = db.hashDeviceFingerprint(tracker, config.idSecret);

    const sessionCookie = request.cookies['__rz_auth_session'];
    const authHeader = request.headers.authorization;
    const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : undefined;
    const sessionToken = sessionCookie || bearerToken;

    let userId: string | undefined;
    let userEmail: string | undefined;

    if (sessionToken) {
      const sessionUser = verifyAuthToken(sessionToken, config.idSecret);
      if (sessionUser) {
        userId = sessionUser.id;
        userEmail = sessionUser.email;
      }
    }

    if (!userEmail && bearerToken) {
      const verified = await db.verifyUser(bearerToken);
      if (verified) {
        userId = verified.id;
        userEmail = verified.email;
      }
    }

    if (!userEmail && request.body?.email) {
      const candidate = request.body.email.trim().toLowerCase();
      if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidate)) {
        userEmail = candidate;
      }
    }

    if (!userEmail) {
      return reply.code(401).send({ error: 'Authentication required. Please sign in with Google or Email.' });
    }

    if (isDisposableEmail(userEmail)) {
      return reply.code(400).send({
        ok: false,
        error: 'Disposable or temporary email addresses are not permitted. Please sign in with Google or use a permanent email address.',
      });
    }

    const hardwareFingerprint = request.body?.hardwareFingerprint && /^[a-f0-9]{64}$/i.test(request.body.hardwareFingerprint)
      ? request.body.hardwareFingerprint.toLowerCase()
      : undefined;

    try {
      const { addon, isNew } = await db.claimAddon({
        userId,
        email: userEmail,
        deviceFingerprint: fingerprint,
        hardwareFingerprint,
        customSlug: request.body?.customSlug,
      });
      const quota = await db.getQuotaStatus(addon.addon_slug);
      return reply.send({
        ok: true,
        isNew,
        slug: addon.addon_slug,
        email: addon.email,
        tracker,
        quota,
      });
    } catch (err: any) {
      const message = err?.message || 'Could not claim addon';
      if (
        message.includes('Device already registered to another account') ||
        message.includes('Hardware signature already registered to another account')
      ) {
        return reply.code(403).send({ ok: false, error: message, code: 'SYBIL_DETECTED' });
      }
      return reply.code(400).send({ ok: false, error: message });
    }
  }
);

app.get<{ Params: { slug: string } }>('/api/user/quota/:slug', async (request, reply) => {
  const slug = request.params.slug;
  if (!slug) throw badRequest('slug is required');
  const quota = await db.getQuotaStatus(slug);
  return reply.send({ ok: true, quota });
});

// --- Master Admin Console Routes ---

app.get('/admin', async (_request, reply) => reply.type('text/html; charset=utf-8').send(renderAdminHtml()));

app.post<{ Body?: { password?: string } }>('/api/admin/login', async (request, reply) => {
  const password = request.body?.password;
  if (!verifyAdminPassword(password, config)) {
    return reply.code(401).send({ ok: false, error: 'Invalid master administrative key' });
  }
  const token = generateAdminToken(config);
  reply.setCookie('__rz_admin_session', token, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 7 * 24 * 60 * 60, // 7 days
  });
  return reply.send({ ok: true, token });
});

app.post('/api/admin/logout', async (_request, reply) => {
  reply.clearCookie('__rz_admin_session', { path: '/' });
  return reply.send({ ok: true });
});

function requireAdminAuth(request: any, reply: any): boolean {
  const token = request.cookies['__rz_admin_session'] || (request.headers.authorization?.startsWith('Bearer ') ? request.headers.authorization.slice(7).trim() : undefined);
  if (!verifyAdminToken(token, config)) {
    reply.code(401).send({ ok: false, error: 'Unauthorized: Admin authentication required' });
    return false;
  }
  return true;
}

app.get('/api/admin/overview', async (request, reply) => {
  if (!requireAdminAuth(request, reply)) return;
  const { total } = await db.getAllUserAddons({ limit: 1 });
  const sources = 'getSources' in (racingEngine as any) ? (racingEngine as RacingProvider).getSources() : [];
  const activeProviders = sources.filter(s => s.enabled !== false).length;
  return reply.send({ ok: true, totalAddons: total, activeProviders, providersCount: sources.length, frozen: isGatewayFrozen() });
});

app.get<{ Querystring: { search?: string; filter?: 'all' | 'active' | 'revoked'; limit?: string; offset?: string } }>(
  '/api/admin/addons',
  async (request, reply) => {
    if (!requireAdminAuth(request, reply)) return;
    const search = request.query.search;
    const filter = request.query.filter;
    const limit = request.query.limit ? parseInt(request.query.limit, 10) : 50;
    const offset = request.query.offset ? parseInt(request.query.offset, 10) : 0;
    const result = await db.getAllUserAddons({ search, filter, limit, offset });
    return reply.send({ ok: true, ...result });
  }
);

app.post<{ Body?: { slug?: string; isRevoked?: boolean } }>(
  '/api/admin/addon/revoke',
  async (request, reply) => {
    if (!requireAdminAuth(request, reply)) return;
    const slug = request.body?.slug;
    const isRevoked = request.body?.isRevoked === true;
    if (!slug) throw badRequest('slug is required');
    const success = await db.setAddonRevocation(slug, isRevoked);
    return reply.send({ ok: success });
  }
);

app.get('/api/admin/providers', async (request, reply) => {
  if (!requireAdminAuth(request, reply)) return;
  const sources = 'getSources' in (racingEngine as any) ? (racingEngine as RacingProvider).getSources() : [];
  return reply.send({
    ok: true,
    providers: sources.map(s => ({
      id: s.id,
      name: s.name,
      type: s.type ?? 'built-in',
      baseUrl: s.baseUrl,
      enabled: s.enabled !== false,
      healthStatus: s.healthStatus ?? 'operational',
      latency: s.lastLatencyMs,
    })),
  });
});

app.post<{ Body?: { id?: string; enabled?: boolean } }>(
  '/api/admin/providers/toggle',
  async (request, reply) => {
    if (!requireAdminAuth(request, reply)) return;
    const id = request.body?.id;
    const enabled = request.body?.enabled !== false;
    if (!id) throw badRequest('id is required');
    if ('setSourceEnabled' in (racingEngine as any)) {
      (racingEngine as RacingProvider).setSourceEnabled(id, enabled);
    }
    await db.setProviderEnabled(id, enabled);
    return reply.send({ ok: true, id, enabled });
  }
);

app.post<{ Body?: { manifestUrl?: string } }>(
  '/api/admin/providers/test-import',
  async (request, reply) => {
    if (!requireAdminAuth(request, reply)) return;
    const manifestUrl = request.body?.manifestUrl?.trim();
    if (!manifestUrl) throw badRequest('manifestUrl is required');

    const result = await benchmarkAndVerifyAddon(manifestUrl, config);
    if (!result.ok) {
      return reply.code(400).send({ ok: false, error: result.error });
    }

    const dynamicSource = {
      id: result.id!,
      name: result.name!,
      type: 'remote-addon' as const,
      baseUrl: result.baseUrl!,
      enabled: true,
      provider: new RemoteAddonProvider(config, result.baseUrl!),
      healthStatus: 'operational',
      lastLatencyMs: result.latencyMs,
    };

    if ('addSource' in (racingEngine as any)) {
      (racingEngine as RacingProvider).addSource(dynamicSource);
    }

    await db.saveProviderSetting({
      id: result.id!,
      name: result.name!,
      type: 'remote-addon',
      base_url: result.baseUrl!,
      is_enabled: true,
      health_status: 'operational',
      last_tested_at: new Date().toISOString(),
    });

    return reply.send({
      ok: true,
      provider: {
        id: result.id,
        name: result.name,
        baseUrl: result.baseUrl,
        enabled: true,
      },
      details: {
        latencyMs: result.latencyMs,
        trackCount: result.trackCount,
        sampleTitle: result.sampleTitle,
      },
    });
  }
);

app.delete<{ Params: { id: string } }>(
  '/api/admin/providers/:id',
  async (request, reply) => {
    if (!requireAdminAuth(request, reply)) return;
    const id = request.params.id;
    if (!id) throw badRequest('id is required');
    if ('removeSource' in (racingEngine as any)) {
      (racingEngine as RacingProvider).removeSource(id);
    }
    await db.deleteProviderSetting(id);
    return reply.send({ ok: true, id });
  }
);

app.get('/api/community', async (_request, reply) => {
  const stats = await communityCache.getStatsAsync();
  return reply.header('Cache-Control', 'no-store, max-age=0').send(stats);
});

app.post<{ Body?: { freeze?: boolean } }>(
  '/api/admin/freeze',
  async (request, reply) => {
    if (!requireAdminAuth(request, reply)) return;
    const freeze = request.body?.freeze === true;
    setGatewayFreeze(freeze);
    return reply.send({ ok: true, frozen: freeze });
  }
);

app.post(
  '/api/admin/cache/clear',
  async (request, reply) => {
    if (!requireAdminAuth(request, reply)) return;
    communityCache.clear();
    return reply.send({ ok: true, cleared: true });
  }
);

// Public Direct Qobuz Pool summary (never exposes tokens or secrets)
app.get('/api/qobuz/pool-summary', async (_request, reply) => {
  const summary = await qobuzPool.getPublicSummary();
  return reply.header('Cache-Control', 'no-store, max-age=0').send({
    ok: true,
    summary,
    countries: QOBUZ_COUNTRIES,
  });
});

// Community Donation: verifies token + app_id + app_secret live against Qobuz before adding to pool
app.post<{ Body?: Partial<QobuzAccountInput> }>(
  '/api/qobuz/donate',
  async (request, reply) => {
    const body = request.body ?? {};
    const result = await qobuzPool.verifyAndAddAccount({
      countryCode: body.countryCode,
      userId: body.userId,
      userAuthToken: String(body.userAuthToken ?? ''),
      appId: String(body.appId ?? ''),
      appSecret: String(body.appSecret ?? ''),
      source: 'donated',
    });

    if (!result.ok) {
      return reply.code(400).send({ ok: false, error: result.error || 'Verification failed' });
    }

    const summary = await qobuzPool.getPublicSummary();
    return reply.send({
      ok: true,
      message: 'Verified & added to the live Direct Qobuz streaming pool. Thank you!',
      account: result.account,
      summary,
    });
  }
);

// Admin: Manage Direct Qobuz Account Pool
app.get('/api/admin/qobuz-accounts', async (request, reply) => {
  if (!requireAdminAuth(request, reply)) return;
  const data = await qobuzPool.listAdminAccounts();
  return reply.header('Cache-Control', 'no-store, max-age=0').send({
    ok: true,
    ...data,
    countries: QOBUZ_COUNTRIES,
  });
});

app.post<{ Body?: Partial<QobuzAccountInput> }>(
  '/api/admin/qobuz-accounts',
  async (request, reply) => {
    if (!requireAdminAuth(request, reply)) return;
    const body = request.body ?? {};
    const result = await qobuzPool.verifyAndAddAccount({
      countryCode: body.countryCode,
      userId: body.userId,
      userAuthToken: String(body.userAuthToken ?? ''),
      appId: String(body.appId ?? ''),
      appSecret: String(body.appSecret ?? ''),
      source: 'admin',
    });

    if (!result.ok) {
      return reply.code(400).send({ ok: false, error: result.error || 'Account verification failed' });
    }
    return reply.send({ ok: true, account: result.account, verification: result.verification });
  }
);

app.post<{ Params: { id: string } }>(
  '/api/admin/qobuz-accounts/:id/check',
  async (request, reply) => {
    if (!requireAdminAuth(request, reply)) return;
    const account = await qobuzPool.checkAccountHealth(request.params.id);
    if (!account) return reply.code(404).send({ ok: false, error: 'Account not found' });
    return reply.send({ ok: true, account });
  }
);

app.post('/api/admin/qobuz-accounts/check-all', async (request, reply) => {
  if (!requireAdminAuth(request, reply)) return;
  const accounts = await qobuzPool.checkAllHealth();
  return reply.send({ ok: true, accounts, summary: qobuzPool.getPublicSummarySync() });
});

app.post<{ Params: { id: string }; Body?: { enabled?: boolean } }>(
  '/api/admin/qobuz-accounts/:id/toggle',
  async (request, reply) => {
    if (!requireAdminAuth(request, reply)) return;
    const account = await qobuzPool.setAccountEnabled(request.params.id, request.body?.enabled !== false);
    if (!account) return reply.code(404).send({ ok: false, error: 'Account not found' });
    return reply.send({ ok: true, account });
  }
);

app.delete<{ Params: { id: string } }>(
  '/api/admin/qobuz-accounts/:id',
  async (request, reply) => {
    if (!requireAdminAuth(request, reply)) return;
    const removed = await qobuzPool.removeAccount(request.params.id);
    if (!removed) return reply.code(404).send({ ok: false, error: 'Account not found' });
    return reply.send({ ok: true, id: request.params.id });
  }
);

// Public Direct Tidal Pool summary (never exposes tokens or secrets)
app.get('/api/tidal/pool-summary', async (_request, reply) => {
  const summary = await tidalPool.getPublicSummary();
  return reply.header('Cache-Control', 'no-store, max-age=0').send({
    ok: true,
    summary,
    countries: TIDAL_COUNTRIES,
  });
});

// Community Donation: verifies Tidal token + subscription + Hi-Res/Atmos stream live before adding to pool
app.post<{ Body?: Partial<TidalAccountInput> }>(
  '/api/tidal/donate',
  async (request, reply) => {
    const body = request.body ?? {};
    const result = await tidalPool.verifyAndAddAccount({
      countryCode: body.countryCode,
      userId: body.userId,
      token: body.token ? String(body.token) : undefined,
      refreshToken: body.refreshToken ? String(body.refreshToken) : undefined,
      accessToken: body.accessToken ? String(body.accessToken) : undefined,
      clientId: body.clientId ? String(body.clientId) : undefined,
      clientSecret: body.clientSecret ? String(body.clientSecret) : undefined,
      skipStreamProbe: false,
      source: 'donated',
    });

    if (!result.ok) {
      return reply.code(400).send({ ok: false, error: result.error || 'Tidal verification failed' });
    }

    const summary = await tidalPool.getPublicSummary();
    return reply.send({
      ok: true,
      message: 'Verified & added to the live Direct Tidal (Hi-Res & Dolby Atmos) pool. Thank you!',
      account: result.account,
      summary,
    });
  }
);

// Admin: Manage Direct Tidal Account Pool
app.get('/api/admin/tidal-accounts', async (request, reply) => {
  if (!requireAdminAuth(request, reply)) return;
  const data = await tidalPool.listAdminAccounts();
  return reply.header('Cache-Control', 'no-store, max-age=0').send({
    ok: true,
    ...data,
    countries: TIDAL_COUNTRIES,
  });
});

app.post<{ Body?: Partial<TidalAccountInput> }>(
  '/api/admin/tidal-accounts',
  async (request, reply) => {
    if (!requireAdminAuth(request, reply)) return;
    const body = request.body ?? {};
    const result = await tidalPool.verifyAndAddAccount({
      countryCode: body.countryCode,
      userId: body.userId,
      token: body.token ? String(body.token) : undefined,
      refreshToken: body.refreshToken ? String(body.refreshToken) : undefined,
      accessToken: body.accessToken ? String(body.accessToken) : undefined,
      clientId: body.clientId ? String(body.clientId) : undefined,
      clientSecret: body.clientSecret ? String(body.clientSecret) : undefined,
      skipStreamProbe: body.skipStreamProbe === true,
      source: 'admin',
    });

    if (!result.ok) {
      return reply.code(400).send({ ok: false, error: result.error || 'Tidal account verification failed' });
    }
    return reply.send({ ok: true, account: result.account, verification: result.verification });
  }
);

app.post<{ Params: { id: string } }>(
  '/api/admin/tidal-accounts/:id/check',
  async (request, reply) => {
    if (!requireAdminAuth(request, reply)) return;
    const account = await tidalPool.checkAccountHealth(request.params.id);
    if (!account) return reply.code(404).send({ ok: false, error: 'Account not found' });
    return reply.send({ ok: true, account });
  }
);

app.post('/api/admin/tidal-accounts/check-all', async (request, reply) => {
  if (!requireAdminAuth(request, reply)) return;
  const accounts = await tidalPool.checkAllHealth();
  return reply.send({ ok: true, accounts, summary: tidalPool.getPublicSummarySync() });
});

app.post<{ Params: { id: string }; Body?: { enabled?: boolean } }>(
  '/api/admin/tidal-accounts/:id/toggle',
  async (request, reply) => {
    if (!requireAdminAuth(request, reply)) return;
    const account = await tidalPool.setAccountEnabled(request.params.id, request.body?.enabled !== false);
    if (!account) return reply.code(404).send({ ok: false, error: 'Account not found' });
    return reply.send({ ok: true, account });
  }
);

app.delete<{ Params: { id: string } }>(
  '/api/admin/tidal-accounts/:id',
  async (request, reply) => {
    if (!requireAdminAuth(request, reply)) return;
    const removed = await tidalPool.removeAccount(request.params.id);
    if (!removed) return reply.code(404).send({ ok: false, error: 'Account not found' });
    return reply.send({ ok: true, id: request.params.id });
  }
);

// Register master racing manifest
registerAddon('', racingEngine, manifests.root);

// Register dedicated per-provider manifests
registerAddon('/p/qobuz', createSourceProvider(config, 'qobuz'), {
  id: 'com.bitchord.qobuz.direct',
  name: 'ReZen · Direct Qobuz',
  version: '1.0.0',
});
registerAddon('/p/tidal', createSourceProvider(config, 'tidal'), {
  id: 'com.bitchord.qobuz.tidal',
  name: 'ReZen · Direct Tidal (Dolby Atmos)',
  version: '1.0.0',
});
registerAddon('/p/arcod', createSourceProvider(config, 'arcod'), {
  id: 'com.bitchord.qobuz.arcod',
  name: 'ReZen · Arcod Lossless Core',
  version: '1.0.0',
});
registerAddon('/p/monochrome', createSourceProvider(config, 'monochrome'), {
  id: 'com.bitchord.qobuz.monochrome',
  name: 'ReZen · Monochrome Lossless Core',
  version: '1.0.0',
});
registerAddon('/p/instable', createSourceProvider(config, 'instable'), manifests.instable);
registerAddon('/p/ytmusic', new YouTubeMusicProvider(), {
  id: 'com.bitchord.qobuz.ytmusic',
  name: 'ReZen · YouTube Music (InnerTubeX)',
  version: '1.0.0',
});

// Backward compatibility routes
registerAddon('/u/:userSlug', racingEngine, manifests.root);
registerAddon('/a', createSourceProvider(config, 'qobuzdl'), manifests.qobuzdl);
registerAddon('/b', createSourceProvider(config, 'lastbabe'), manifests.lastbabe);
registerAddon('/c', createSourceProvider(config, 'monochrome'), manifests.monochrome);
registerAddon('/d', createSourceProvider(config, 'deezer'), manifests.deezer);
registerAddon('/e', createSourceProvider(config, 'eljohnzc'), manifests.eljohnzc);
registerAddon('/f', createSourceProvider(config, 'instable'), manifests.instable);

function normalizeSearchScope(prefix: string): string {
  if (prefix === '/u/:userSlug' || prefix === '') return 'racing';
  if (prefix === '/p/qobuz') return 'qobuz';
  if (prefix === '/p/tidal') return 'tidal';
  if (prefix === '/p/arcod' || prefix === '/p/instable' || prefix === '/f') return 'arcod';
  if (prefix === '/p/monochrome' || prefix === '/c') return 'monochrome';
  if (prefix === '/p/ytmusic') return 'ytmusic';
  return prefix;
}

function registerAddon(prefix: string, provider: QobuzProvider, manifest: { id: string; name: string; version: string }): void {
  const route = (pathStr: string): string => `${prefix}${pathStr}` || '/';
  const searchScope = normalizeSearchScope(prefix);

  app.get(route('/manifest.json'), async (_request, reply) => reply.header('Cache-Control', 'public, max-age=3600, s-maxage=86400').send({
    ...manifest, resources: ['search', 'stream'], allowDownloads: 0,
    settings: [
      { key: 'quality', type: 'select', default: 'lossless', options: [
        { label: 'Lossless / Hi-Res', value: 'lossless' },
        { label: 'Dolby Atmos', value: 'dolby_atmos' },
        { label: 'High (320kbps)', value: 'high' },
        { label: 'Low (96kbps)', value: 'low' },
      ] },
      { key: 'atmos', type: 'select', default: 'auto', options: [
        { label: 'Auto (Stereo + Atmos Badge)', value: 'auto' },
        { label: 'Prefer / Force Dolby Atmos', value: 'only' },
        { label: 'Stereo Only (Disable Atmos)', value: 'off' },
      ] },
    ],
  }));

  app.get<{ Querystring: { q?: string; quality?: string; atmos?: string } }>(route('/search'), async (request, reply) => {
    if (isGatewayFrozen()) {
      return reply.code(503).send({ error: 'ReZenOnance gateway is currently frozen for maintenance.' });
    }
    totalSearchesServed++;
    const query = request.query.q?.trim();
    if (!query) throw badRequest('q is required');
    const quality = parseQuality(request.query.quality);
    const atmos = request.query.atmos ?? 'auto';
    const key = `${searchScope}\u0000${query.toLowerCase()}\u0000${quality}\u0000${atmos}`;

    // Multi-tier Community Cache Hit (L1 RAM + L2 Persistent)
    const cached = await communityCache.getSearchAsync(key);
    if (cached && cached.length > 0) {
      return reply.header('Cache-Control', 'public, max-age=60, s-maxage=3600, stale-while-revalidate=86400').send({ tracks: cached });
    }

    try {
      const tracks = (await provider.search(query, quality, atmos)).flatMap(track => {
        try { return [normalizeTrack(track, config.idSecret)]; } catch { return []; }
      });
      await communityCache.setSearchAsync(key, tracks, (t) => {
        const up = upstreamIdFromPublicId(t.id, config.idSecret);
        return up ? bareCanonicalKey(up, prefix) : undefined;
      });
      return reply.header('Cache-Control', 'public, max-age=60, s-maxage=3600, stale-while-revalidate=86400').send({ tracks });
    } catch (error) {
      throw error;
    }
  });

  app.get<{
    Params: { id: string; userSlug?: string };
    Querystring: { quality?: string; atmos?: string; audio?: string; title?: string; artist?: string; album?: string; artwork?: string; duration?: string };
  }>(route('/stream/:id'), async (request, reply) => {
    if (isGatewayFrozen()) {
      return reply.code(503).send({ error: 'ReZenOnance gateway is currently frozen for maintenance.' });
    }
    totalStreamsServed++;
    const quality = parseQuality(request.query.quality);
    const atmos = request.query.atmos ?? 'auto';
    const id = request.params.id;
    if (!/^qobuz_[A-Za-z0-9_-]{10,512}$/.test(id)) throw notFound('track not found');

    const upstreamId = upstreamIdFromPublicId(id, config.idSecret);
    if (!upstreamId) throw notFound('track not available');

    const canonicalKey = buildCanonicalKey(upstreamId, prefix, quality, atmos);
    const bareKey = bareCanonicalKey(upstreamId, prefix);
    const providerSlug = resolveProviderSlug(upstreamId, prefix);

    const title = request.query.title?.trim();
    const artist = request.query.artist?.trim();
    const album = request.query.album?.trim();
    const artworkURL = request.query.artwork?.trim();
    const durationNum = request.query.duration ? Number(request.query.duration) : undefined;
    const duration = Number.isFinite(durationNum) && (durationNum as number) > 0 ? durationNum : undefined;

    if (title) {
      communityCache.setMetadata(id, title, artist, { album, artworkURL, duration, provider: providerSlug, canonicalBareKey: bareKey });
    }

    if (request.query.audio === '1' || request.query.audio === 'true') {
      const titleArg = title ? `&title=${encodeURIComponent(title)}` : '';
      const artistArg = artist ? `&artist=${encodeURIComponent(artist)}` : '';
      const albumArg = album ? `&album=${encodeURIComponent(album)}` : '';
      const targetAudio = route(`/stream/${encodeURIComponent(id)}/audio?quality=${encodeURIComponent(quality)}&atmos=${encodeURIComponent(atmos)}${titleArg}${artistArg}${albumArg}`);
      return reply.code(302).redirect(targetAudio);
    }

    // Community Cache Hit (L1 + L2 Persistent across master + split links)
    const cachedEntry = await communityCache.getStreamAsync(id, canonicalKey);
    if (cachedEntry && !isUpstreamUrlExpired(cachedEntry.stream.url)) {
      communityCache.recordCachedPlay(cachedEntry, prefix || '/', 'json');
      await communityCache.persistEntryAsync(cachedEntry, prefix || '/', 'json', true);
      return reply.header('Cache-Control', 'public, max-age=120, s-maxage=3600').send(streamResponse(cachedEntry.stream, quality));
    }

    const stream = await provider.getStream(upstreamId, quality, atmos);
    if (!stream) throw notFound('track not available');

    try {
      const resp = streamResponse(stream, quality);
      const saved = communityCache.setStream(id, stream, title, artist, {
        canonicalKey,
        provider: providerSlug,
        quality,
        album,
        artworkURL,
        duration,
        routePrefix: prefix || '/',
        deliveryMode: 'json',
      });
      await communityCache.persistEntryAsync(saved, prefix || '/', 'json', false);
      return reply.header('Cache-Control', 'public, max-age=120, s-maxage=3600').send(resp);
    } catch {
      throw notFound('track has no playable rendition');
    }
  });

  app.get<{
    Params: { id: string; userSlug?: string };
    Querystring: { quality?: string; atmos?: string; title?: string; artist?: string; album?: string; artwork?: string; duration?: string };
  }>(route('/stream/:id/audio'), async (request, reply) => {
    if (isGatewayFrozen()) {
      return reply.code(503).send({ error: 'ReZenOnance gateway is currently frozen for maintenance.' });
    }
    totalStreamsServed++;
    const quality = parseQuality(request.query.quality);
    const atmos = request.query.atmos ?? 'auto';
    const id = request.params.id;
    if (!/^qobuz_[A-Za-z0-9_-]{10,512}$/.test(id)) throw notFound('track not found');

    const upstreamId = upstreamIdFromPublicId(id, config.idSecret);
    if (!upstreamId) throw notFound('track not available');

    const canonicalKey = buildCanonicalKey(upstreamId, prefix, quality, atmos);
    const bareKey = bareCanonicalKey(upstreamId, prefix);
    const providerSlug = resolveProviderSlug(upstreamId, prefix);

    const title = request.query.title?.trim();
    const artist = request.query.artist?.trim();
    const album = request.query.album?.trim();
    const artworkURL = request.query.artwork?.trim();
    const durationNum = request.query.duration ? Number(request.query.duration) : undefined;
    const duration = Number.isFinite(durationNum) && (durationNum as number) > 0 ? durationNum : undefined;

    if (title) {
      communityCache.setMetadata(id, title, artist, { album, artworkURL, duration, provider: providerSlug, canonicalBareKey: bareKey });
    }

    let usedCache = false;
    let cachedEntry = await communityCache.getStreamAsync(id, canonicalKey);
    let stream = cachedEntry?.stream ?? null;

    if (cachedEntry && stream && !isUpstreamUrlExpired(stream.url)) {
      usedCache = true;
      communityCache.recordCachedPlay(cachedEntry, prefix || '/', 'audio-proxy');
      await communityCache.persistEntryAsync(cachedEntry, prefix || '/', 'audio-proxy', true);
    } else {
      stream = await provider.getStream(upstreamId, quality, atmos);
      if (!stream || !stream.url) throw notFound('track has no playable rendition');
      const saved = communityCache.setStream(id, stream, title, artist, {
        canonicalKey,
        provider: providerSlug,
        quality,
        album,
        artworkURL,
        duration,
        routePrefix: prefix || '/',
        deliveryMode: 'audio-proxy',
      });
      await communityCache.persistEntryAsync(saved, prefix || '/', 'audio-proxy', false);
    }

    const fetchAudioUpstream = async (targetUrl: string) => {
      const upstreamHeaders: Record<string, string> = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
        'Accept': '*/*',
      };
      if (targetUrl.includes('monochrome.st')) {
        upstreamHeaders['Referer'] = 'https://monochrome.st/';
        upstreamHeaders['Origin'] = 'https://monochrome.st';
      } else if (targetUrl.includes('arcod.xyz')) {
        upstreamHeaders['Referer'] = 'https://arcod.xyz/';
        upstreamHeaders['Origin'] = 'https://arcod.xyz';
      } else if (targetUrl.includes('googlevideo.com')) {
        upstreamHeaders['Referer'] = 'https://www.youtube.com/';
        upstreamHeaders['Origin'] = 'https://www.youtube.com';
      }
      const rangeHeader = resolveBoundedAudioRange(targetUrl, request.headers.range);
      if (rangeHeader) {
        upstreamHeaders['Range'] = rangeHeader;
      }
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 20000);
      return fetch(targetUrl, {
        headers: upstreamHeaders,
        signal: controller.signal,
      }).finally(() => clearTimeout(timeout));
    };

    try {
      let upstreamRes = await fetchAudioUpstream(stream.url);

      // If cached URL expired upstream (e.g., 401/403/410/502), auto-refresh once seamlessly
      if (!upstreamRes.ok && upstreamRes.status !== 206 && usedCache) {
        communityCache.invalidateStream(id, canonicalKey);
        const refreshed = await provider.getStream(upstreamId, quality, atmos);
        if (refreshed && refreshed.url) {
          stream = refreshed;
          const saved = communityCache.setStream(id, stream, title, artist, {
            canonicalKey,
            provider: providerSlug,
            quality,
            album,
            artworkURL,
            duration,
            routePrefix: prefix || '/',
            deliveryMode: 'audio-proxy',
          });
          await communityCache.persistEntryAsync(saved, prefix || '/', 'audio-proxy', false);
          upstreamRes = await fetchAudioUpstream(stream.url);
        }
      }

      if (!upstreamRes.ok && upstreamRes.status !== 206) {
        throw notFound(`upstream audio returned HTTP ${upstreamRes.status}`);
      }

      reply.code(upstreamRes.status);
      const contentType =
        stream.format === 'flac'
          ? 'audio/flac'
          : stream.format === 'eac3' || stream.format === 'ac4' || stream.format === 'aac'
            ? 'audio/mp4'
            : (upstreamRes.headers.get('content-type') || 'audio/flac');
      reply.header('Content-Type', contentType);
      reply.header('Accept-Ranges', 'bytes');
      reply.header('Access-Control-Allow-Origin', '*');
      reply.header('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');
      const contentRange = upstreamRes.headers.get('content-range');
      if (contentRange) reply.header('Content-Range', contentRange);
      const contentLength = upstreamRes.headers.get('content-length');
      if (contentLength) reply.header('Content-Length', contentLength);

      return reply.send(Readable.fromWeb(upstreamRes.body as any));
    } catch (err: any) {
      if (err instanceof AppError) throw err;
      throw notFound(err.message || 'failed to stream audio');
    }
  });
}

app.setErrorHandler((error, _request, reply) => {
  if (error instanceof AppError) return reply.code(error.statusCode).send({ error: error.message });
  const candidate = error as { statusCode?: unknown; status?: unknown };
  const status = typeof candidate.statusCode === 'number' ? candidate.statusCode : typeof candidate.status === 'number' ? candidate.status : 500;
  return reply.code(status).send({ error: status >= 500 ? 'upstream service unavailable' : 'request failed' });
});

function resolveBoundedAudioRange(targetUrl: string, requestedRange?: string): string {
  // Vercel Serverless Functions enforce a ~4.5 MB response payload cap, and googlevideo
  // rejects open-ended ranges (bytes=0- -> 403), so bound every proxy chunk safely.
  const maxChunkBytes = targetUrl.includes('googlevideo.com') ? 1024 * 1024 : 2 * 1024 * 1024;
  const trimmed = requestedRange?.trim();
  if (trimmed) {
    const match = /^bytes=(\d+)-(\d*)$/i.exec(trimmed);
    if (match) {
      const start = Number(match[1]);
      const requestedEnd = match[2] ? Number(match[2]) : start + maxChunkBytes - 1;
      const boundedEnd = Math.max(start, Math.min(requestedEnd, start + maxChunkBytes - 1));
      return `bytes=${start}-${boundedEnd}`;
    }
    if (/^bytes=-\d+$/i.test(trimmed)) {
      return trimmed;
    }
  }
  return `bytes=0-${maxChunkBytes - 1}`;
}

function parseQuality(value?: string): Quality {
  const normalized = (value ?? 'LOSSLESS').toUpperCase();
  if (normalized === 'ATMOS' || normalized === 'DOLBY_ATMOS' || normalized === 'DOLBY') return 'DOLBY_ATMOS';
  if (normalized === 'LOSSLESS' || normalized === 'DOLBY_ATMOS' || normalized === 'HIGH' || normalized === 'LOW') return normalized;
  throw badRequest('quality must be LOSSLESS, DOLBY_ATMOS, HIGH, or LOW');
}

const isDirectRun = process.argv[1] ? path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) : false;
if (process.env.VERCEL !== '1' && process.env.NODE_ENV !== 'test' && isDirectRun) {
  app.listen({ host: config.host, port: config.port }).then(() => {
    app.log.info({ host: config.host, port: config.port, provider: config.provider }, 'ReZenOnance addon gateway listening');
  }).catch(error => { app.log.error(error); process.exit(1); });
}

export { app, parseQuality, resolveBoundedAudioRange };
