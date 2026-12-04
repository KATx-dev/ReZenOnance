import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig } from '../src/config.js';
import {
  TidalAccountPool,
  buildTidalHeaders,
  decodeTidalManifestUrl,
  parseTidalJwt,
  resolveTidalClientId,
  resolveTidalEndpoint,
  verifyTidalCredentials,
} from '../src/tidal-pool.js';
import { DirectTidalProvider } from '../src/providers/direct-tidal.js';

function makeFakeJwt(payload: Record<string, unknown>): string {
  const h = Buffer.from(JSON.stringify({ kid: 'k1', alg: 'ES512' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${h}.${p}.fakesig`;
}

function b64Json(obj: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
}

test('parseTidalJwt and resolveTidalClientId match cid 13319 preset cleanly', () => {
  const rt = makeFakeJwt({ type: 'o2_refresh', uid: 208679059, cid: 13319, scope: 'w_usr r_usr' });
  const parsed = parseTidalJwt(rt);
  assert.equal(parsed?.type, 'o2_refresh');
  assert.equal(parsed?.uid, 208679059);
  assert.equal(resolveTidalClientId(parsed), 'zU4XHVVkc2tDPo4t');
  assert.equal(resolveTidalClientId(parsed, 'custom_client'), 'custom_client');
});

test('decodeTidalManifestUrl decodes BTS FLAC, BTS Dolby Atmos eac3, and rejects encrypted streams', () => {
  const atmosBody = {
    audioMode: 'DOLBY_ATMOS',
    manifestMimeType: 'application/vnd.tidal.bts',
    manifest: b64Json({
      mimeType: 'audio/mp4',
      codecs: 'ec-3',
      encryptionType: 'NONE',
      urls: ['https://sp-pr-cf.audio.tidal.com/atmos-track.mp4?Expires=1899999999'],
    }),
  };
  const decAtmos = decodeTidalManifestUrl(atmosBody);
  assert.equal(decAtmos.encrypted, false);
  assert.equal(decAtmos.format, 'eac3');
  assert.equal(decAtmos.codec, 'ec-3');
  assert.equal(decAtmos.manifestType, 'none');
  assert.match(decAtmos.url ?? '', /^https:\/\/sp-pr-cf\.audio\.tidal\.com\/atmos-track\.mp4/);

  const drmBody = {
    manifestMimeType: 'application/vnd.tidal.bts',
    manifest: b64Json({
      mimeType: 'audio/flac',
      codecs: 'flac',
      encryptionType: 'OLD_AES',
      urls: ['https://sp-pr-cf.audio.tidal.com/enc.flac'],
    }),
  };
  const decDrm = decodeTidalManifestUrl(drmBody);
  assert.equal(decDrm.encrypted, true);
});

test('verifyTidalCredentials validates refresh token, active premium sub, and stream playback', async () => {
  const fakeRefresh = makeFakeJwt({ type: 'o2_refresh', uid: 9001, cid: 13319, scope: 'w_usr r_usr' });
  const fakeAccess = makeFakeJwt({ type: 'o2_access', uid: 9001, cid: 13319, exp: Math.floor(Date.now() / 1000) + 3600 });

  const mockFetch: typeof fetch = async (input) => {
    const u = String(input);
    if (u.includes('/oauth2/token')) {
      return new Response(JSON.stringify({
        access_token: fakeAccess,
        expires_in: 14400,
        user_id: 9001,
        user: { userId: 9001, countryCode: 'NZ' },
      }), { status: 200 });
    }
    if (u.includes('/subscription')) {
      return new Response(JSON.stringify({
        status: 'ACTIVE',
        premiumAccess: true,
        highestSoundQuality: 'HI_RES',
        validUntil: '2026-12-14T17:08:17.355+0000',
        subscription: { type: 'PREMIUM' },
      }), { status: 200 });
    }
    if (u.includes('/playbackinfopostpaywall')) {
      return new Response(JSON.stringify({
        audioQuality: 'HI_RES_LOSSLESS',
        audioMode: 'STEREO',
        manifestMimeType: 'application/vnd.tidal.bts',
        manifest: b64Json({
          mimeType: 'audio/flac',
          codecs: 'flac',
          encryptionType: 'NONE',
          urls: ['https://sp-pr-cf.audio.tidal.com/verified.flac'],
        }),
      }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  const ok = await verifyTidalCredentials({ refreshToken: fakeRefresh }, mockFetch);
  assert.equal(ok.ok, true);
  assert.equal(ok.status, 'alive');
  assert.equal(ok.countryCode, 'NZ');
  assert.equal(ok.userId, '9001');
  assert.equal(ok.supportsDolbyAtmos, true);
  assert.equal(ok.playbackVerified, true);

  // Inactive / free subscription rejects cleanly
  const freeFetch: typeof fetch = async (input) => {
    const u = String(input);
    if (u.includes('/oauth2/token')) {
      return new Response(JSON.stringify({ access_token: fakeAccess, user: { userId: 9001, countryCode: 'US' } }), { status: 200 });
    }
    if (u.includes('/subscription')) {
      return new Response(JSON.stringify({ status: 'EXPIRED', premiumAccess: false }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };
  const bad = await verifyTidalCredentials({ refreshToken: fakeRefresh }, freeFetch);
  assert.equal(bad.ok, false);
  assert.equal(bad.status, 'dead');
});

test('DirectTidalProvider supports Dolby Atmos streams and fails over across accounts on 429', async () => {
  const cfg = { ...loadConfig(), tidalAccountsFilePath: undefined };
  const pool = new TidalAccountPool();

  const rt1 = makeFakeJwt({ type: 'o2_refresh', uid: 1001, cid: 13319 });
  const at1 = makeFakeJwt({ type: 'o2_access', uid: 1001, exp: Math.floor(Date.now() / 1000) + 3600 });
  const rt2 = makeFakeJwt({ type: 'o2_refresh', uid: 1002, cid: 13319 });
  const at2 = makeFakeJwt({ type: 'o2_access', uid: 1002, exp: Math.floor(Date.now() / 1000) + 3600 });

  let simulateRateLimit = false;
  let rateLimitedAuthToken = '';

  const mockFetch: typeof fetch = async (input, init) => {
    const u = String(input);
    if (u.includes('/oauth2/token')) {
      const bodyStr = String(init?.body || '');
      const isFirst = bodyStr.includes(rt1);
      return new Response(JSON.stringify({
        access_token: isFirst ? at1 : at2,
        expires_in: 14400,
        user: { userId: isFirst ? 1001 : 1002, countryCode: isFirst ? 'NZ' : 'US' },
      }), { status: 200 });
    }
    if (u.includes('/subscription')) {
      return new Response(JSON.stringify({
        status: 'ACTIVE',
        premiumAccess: true,
        highestSoundQuality: 'HI_RES',
        subscription: { type: 'PREMIUM' },
      }), { status: 200 });
    }
    if (u.includes('/search/tracks')) {
      return new Response(JSON.stringify({
        items: [
          {
            id: 219465633,
            title: 'The Sweet Escape',
            version: 'Dolby Atmos',
            duration: 246,
            allowStreaming: true,
            streamReady: true,
            artist: { name: 'Gwen Stefani' },
            album: { title: 'The Sweet Escape', cover: 'abcd-1234-efgh-5678' },
            audioQuality: 'LOW',
            audioModes: ['DOLBY_ATMOS'],
            mediaMetadata: { tags: ['DOLBY_ATMOS'] },
          },
          {
            id: 20115564,
            title: 'Get Lucky',
            duration: 370,
            allowStreaming: true,
            streamReady: true,
            artist: { name: 'Daft Punk' },
            album: { title: 'Random Access Memories', cover: '1111-2222-3333-4444' },
            audioQuality: 'LOSSLESS',
            audioModes: ['STEREO'],
            mediaMetadata: { tags: ['LOSSLESS', 'HIRES_LOSSLESS'] },
          },
        ],
      }), { status: 200 });
    }
    if (u.includes('/playbackinfopostpaywall')) {
      const headers = init?.headers as Record<string, string> | undefined;
      const auth = headers?.Authorization || '';
      if (simulateRateLimit) {
        if (!rateLimitedAuthToken) rateLimitedAuthToken = auth;
        if (auth === rateLimitedAuthToken) {
          return new Response(JSON.stringify({ userMessage: 'rate limit' }), { status: 429 });
        }
      }
      const wantsAtmos = u.includes('immersiveaudio=true') && u.includes('219465633');
      if (wantsAtmos) {
        return new Response(JSON.stringify({
          audioQuality: 'DOLBY_ATMOS',
          audioMode: 'DOLBY_ATMOS',
          manifestMimeType: 'application/vnd.tidal.bts',
          manifest: b64Json({
            mimeType: 'audio/mp4',
            codecs: 'ec-3',
            encryptionType: 'NONE',
            urls: ['https://sp-pr-cf.audio.tidal.com/219465633-atmos.mp4?Expires=1899999999'],
          }),
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        audioQuality: 'LOSSLESS',
        audioMode: 'STEREO',
        bitDepth: 16,
        sampleRate: 44100,
        manifestMimeType: 'application/vnd.tidal.bts',
        manifest: b64Json({
          mimeType: 'audio/flac',
          codecs: 'flac',
          encryptionType: 'NONE',
          urls: ['https://sp-pr-cf.audio.tidal.com/stream.flac?Expires=1899999999'],
        }),
      }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  pool.configure(cfg, mockFetch);
  await pool.verifyAndAddAccount({ countryCode: 'NZ', refreshToken: rt1 });
  await pool.verifyAndAddAccount({ countryCode: 'US', refreshToken: rt2 });

  const adminView = await pool.listAdminAccounts();
  assert.equal(adminView.summary.total, 2);
  assert.equal(adminView.summary.alive, 2);
  assert.equal(adminView.summary.dolbyAtmosReady, 2);
  assert.equal(adminView.accounts.every(a => a.refreshTokenPreview.includes('••••')), true);

  const direct = new DirectTidalProvider(cfg, mockFetch, pool);

  const atmosTracks = await direct.search('The Sweet Escape', 'DOLBY_ATMOS', 'only');
  assert.equal(atmosTracks.length, 1);
  assert.equal(atmosTracks[0].atmos, true);
  assert.equal(atmosTracks[0].audioQuality, 'DOLBY_ATMOS');

  simulateRateLimit = true;
  const stream = await direct.getStream('tidal:219465633', 'DOLBY_ATMOS', 'only');
  assert.ok(stream, 'Must fail over from rate-limited NZ account to US account and resolve Dolby Atmos stream');
  assert.equal(stream.audioMode, 'DOLBY_ATMOS');
  assert.equal(stream.format, 'eac3');
  assert.equal(stream.url, 'https://sp-pr-cf.audio.tidal.com/219465633-atmos.mp4?Expires=1899999999');

  const updated = await pool.listAdminAccounts();
  assert.equal(updated.summary.rateLimited, 1);
  assert.equal(updated.summary.alive, 1);
});

test('Cloudflare Worker proxy config routes auth and api calls through TIDAL_PROXY_URL with X-Relay-Key', async () => {
  assert.equal(
    resolveTidalEndpoint('auth', '/v1/oauth2/token'),
    'https://auth.tidal.com/v1/oauth2/token',
  );
  assert.equal(
    resolveTidalEndpoint('api', '/v1/sessions', 'https://relay.example.workers.dev/'),
    'https://relay.example.workers.dev/api/v1/sessions',
  );
  assert.equal(
    resolveTidalEndpoint('auth', '/v1/oauth2/token', 'https://relay.example.workers.dev/'),
    'https://relay.example.workers.dev/auth/v1/oauth2/token',
  );

  const directHeaders = buildTidalHeaders({ Accept: 'application/json' });
  assert.equal(directHeaders['X-Relay-Key'], undefined);

  const seenCalls: Array<{ url: string; relayKey?: string }> = [];
  const cfg = {
    ...loadConfig(),
    tidalAccountsFilePath: undefined,
    tidalProxyUrl: 'https://relay.example.workers.dev',
    tidalProxySecret: 'super-secret-relay-key',
  };

  const rt = makeFakeJwt({ type: 'o2_refresh', uid: 7070, cid: 13319 });
  const at = makeFakeJwt({ type: 'o2_access', uid: 7070, exp: Math.floor(Date.now() / 1000) + 3600 });

  const mockFetch: typeof fetch = async (input, init) => {
    const u = String(input);
    const headers = init?.headers as Record<string, string> | undefined;
    seenCalls.push({ url: u, relayKey: headers?.['X-Relay-Key'] });

    if (u.startsWith('https://relay.example.workers.dev/auth/v1/oauth2/token')) {
      return new Response(JSON.stringify({
        access_token: at,
        expires_in: 14400,
        user: { userId: 7070, countryCode: 'NZ' },
      }), { status: 200 });
    }
    if (u.startsWith('https://relay.example.workers.dev/api/v1/users/7070/subscription')) {
      return new Response(JSON.stringify({
        status: 'ACTIVE',
        premiumAccess: true,
        highestSoundQuality: 'HI_RES',
        subscription: { type: 'PREMIUM' },
      }), { status: 200 });
    }
    if (u.startsWith('https://relay.example.workers.dev/api/v1/tracks/')) {
      return new Response(JSON.stringify({
        audioQuality: 'LOSSLESS',
        audioMode: 'STEREO',
        manifestMimeType: 'application/vnd.tidal.bts',
        manifest: b64Json({
          mimeType: 'audio/flac',
          codecs: 'flac',
          encryptionType: 'NONE',
          urls: ['https://sp-pr-cf.audio.tidal.com/proxied.flac?Expires=1899999999'],
        }),
      }), { status: 200 });
    }
    if (u.startsWith('https://relay.example.workers.dev/api/v1/search/tracks')) {
      return new Response(JSON.stringify({
        items: [{ id: 123456, title: 'Relayed Song', artist: { name: 'Worker' }, allowStreaming: true, streamReady: true }],
      }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  const pool = new TidalAccountPool();
  pool.configure(cfg, mockFetch);
  const added = await pool.verifyAndAddAccount({ countryCode: 'NZ', refreshToken: rt });
  assert.equal(added.ok, true);

  const direct = new DirectTidalProvider(cfg, mockFetch, pool);
  const tracks = await direct.search('Relayed Song', 'LOSSLESS', 'auto');
  assert.equal(tracks.length, 1);
  const stream = await direct.getStream('tidal:123456', 'LOSSLESS', 'auto');
  assert.equal(stream?.url, 'https://sp-pr-cf.audio.tidal.com/proxied.flac?Expires=1899999999');

  assert.ok(seenCalls.length >= 4);
  assert.equal(seenCalls.every(c => c.url.startsWith('https://relay.example.workers.dev/') && c.relayKey === 'super-secret-relay-key'), true);
});

test('verifyTidalCredentials sends HTTP Basic Auth for tiddl-style refresh tokens without manual client_id', async () => {
  const tiddlRt = makeFakeJwt({ type: 'o2_refresh', uid: 8888, cid: 99999, scope: 'w_usr r_usr w_sub' });
  const tiddlAt = makeFakeJwt({ type: 'o2_access', uid: 8888, cid: 99999, exp: Math.floor(Date.now() / 1000) + 14400 });
  let sawBasicHeader = '';

  const mockFetch: typeof fetch = async (input, init) => {
    const u = String(input);
    const headers = init?.headers as Record<string, string> | undefined;
    if (u.includes('/oauth2/token')) {
      sawBasicHeader = headers?.Authorization || '';
      return new Response(JSON.stringify({
        access_token: tiddlAt,
        expires_in: 14400,
        user: { userId: 8888, countryCode: 'NZ' },
      }), { status: 200 });
    }
    if (u.includes('/subscription')) {
      return new Response(JSON.stringify({
        status: 'ACTIVE',
        premiumAccess: true,
        highestSoundQuality: 'HI_RES',
        subscription: { type: 'PREMIUM' },
      }), { status: 200 });
    }
    if (u.includes('/playbackinfopostpaywall')) {
      return new Response(JSON.stringify({
        audioQuality: 'LOSSLESS',
        audioMode: 'STEREO',
        manifestMimeType: 'application/vnd.tidal.bts',
        manifest: b64Json({
          mimeType: 'audio/flac',
          codecs: 'flac',
          encryptionType: 'NONE',
          urls: ['https://sp-pr-cf.audio.tidal.com/tiddl-ok.flac?Expires=1899999999'],
        }),
      }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  const res = await verifyTidalCredentials({ refreshToken: tiddlRt }, mockFetch);
  assert.equal(res.ok, true);
  assert.match(sawBasicHeader, /^Basic /);
  assert.equal(res.clientId, Buffer.from('NE4zbjZRMXg5NUxMNUs3cA==', 'base64').toString('utf8'));
  assert.ok(res.clientSecret);
});

test('TidalAccountPool.ensureValidAccessToken falls back to tiddl Basic Auth preset when clientSecret is missing', async () => {
  const tiddlRt = makeFakeJwt({ type: 'o2_refresh', uid: 9911, cid: 6432, scope: 'w_usr r_usr w_sub' });
  const freshAt = makeFakeJwt({ type: 'o2_access', uid: 9911, cid: 6432, exp: Math.floor(Date.now() / 1000) + 14400 });
  const cfg: Config = {
    host: '127.0.0.1',
    port: 0,
    requestTimeoutMs: 2000,
    upstreamRetries: 0,
    cacheTtlMs: 60_000,
    idSecret: 'test-secret',
    provider: 'stub',
    adminPassword: 'pw',
    supabaseUrl: '',
    supabaseKey: '',
    tidalRefreshToken: tiddlRt,
    tidalCountryCode: 'US',
  };

  let authHeaders: string[] = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const u = String(input);
    const headers = init?.headers as Record<string, string> | undefined;
    if (u.includes('/oauth2/token')) {
      const auth = headers?.Authorization || '';
      authHeaders.push(auth);
      if (!auth.startsWith('Basic ')) {
        return new Response(JSON.stringify({ error: 'invalid_client', error_description: 'Missing basic auth' }), { status: 401 });
      }
      return new Response(JSON.stringify({
        access_token: freshAt,
        expires_in: 14400,
        user: { userId: 9911, countryCode: 'US' },
      }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  const pool = new TidalAccountPool();
  pool.configure(cfg, mockFetch);
  const accounts = await pool.getSelectableAccounts();
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].clientSecret, '');

  const token = await pool.ensureValidAccessToken(accounts[0], false);
  assert.equal(token, freshAt);
  assert.ok(authHeaders.some(h => h.startsWith('Basic ')));
  assert.equal(accounts[0].clientId, Buffer.from('NE4zbjZRMXg5NUxMNUs3cA==', 'base64').toString('utf8'));
  assert.ok(accounts[0].clientSecret.length > 0);
});
