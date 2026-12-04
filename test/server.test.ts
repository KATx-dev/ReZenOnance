import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { app, resolveBoundedAudioRange } from '../src/server.js';
import { publicId } from '../src/normalize.js';
import { loadConfig } from '../src/config.js';

const config = loadConfig();

test('GET /health returns ok', async () => {
  const res = await app.inject({ method: 'GET', url: '/health' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(JSON.parse(res.payload), { ok: true });
});

test('GET / returns modern web portal', async () => {
  const res = await app.inject({ method: 'GET', url: '/' });
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'] ?? '', /text\/html/);
  assert.match(res.payload, /ReZenOnance/);
  assert.match(res.payload, /copyMasterLink/);
  assert.match(res.payload, /Universal Link/);
  assert.match(res.payload, /\/player/);
  assert.match(res.payload, /\/p\/qobuz\/manifest\.json/);
  assert.match(res.payload, /\/p\/arcod\/manifest\.json/);
  assert.match(res.payload, /\/p\/monochrome\/manifest\.json/);
  assert.match(res.payload, /donate-qobuz-form/);
});

test('GET /player and /player/assets/* serve compiled Waveform player bundle', async () => {
  const htmlRes = await app.inject({ method: 'GET', url: '/player' });
  assert.equal(htmlRes.statusCode, 200);
  assert.match(htmlRes.headers['content-type'] ?? '', /text\/html/);
  assert.match(htmlRes.payload, /ReZenOnance/);

  const jsMatch = htmlRes.payload.match(/\/player\/assets\/[^"'\s]+\.js/);
  const cssMatch = htmlRes.payload.match(/\/player\/assets\/[^"'\s]+\.css/);
  assert.ok(jsMatch, 'Player HTML must reference compiled /player/assets/*.js');
  assert.ok(cssMatch, 'Player HTML must reference compiled /player/assets/*.css');

  const jsRes = await app.inject({ method: 'GET', url: jsMatch[0] });
  assert.equal(jsRes.statusCode, 200);
  assert.match(jsRes.headers['content-type'] ?? '', /javascript/);

  const cssRes = await app.inject({ method: 'GET', url: cssMatch[0] });
  assert.equal(cssRes.statusCode, 200);
  assert.match(cssRes.headers['content-type'] ?? '', /text\/css/);
});

test('GET /tv returns lightweight legacy TV page', async () => {
  const res = await app.inject({ method: 'GET', url: '/tv' });
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'] ?? '', /text\/html/);
  assert.match(res.payload, /ReZenOnance TV/);
  assert.match(res.payload, /doSearch/);
});

test('GET /assets/* returns static assets with correct MIME types and cache headers', async () => {
  const cssRes = await app.inject({ method: 'GET', url: '/assets/style.css' });
  assert.equal(cssRes.statusCode, 200);
  assert.match(cssRes.headers['content-type'] ?? '', /text\/css/);
  assert.match(cssRes.payload, /Instrument Serif/);

  const jsRes = await app.inject({ method: 'GET', url: '/assets/player.js' });
  assert.equal(jsRes.statusCode, 200);
  assert.match(jsRes.headers['content-type'] ?? '', /javascript/);
  assert.match(jsRes.payload, /AudioContext/);

  const appRes = await app.inject({ method: 'GET', url: '/assets/app.js' });
  assert.equal(appRes.statusCode, 200);
  assert.match(appRes.headers['content-type'] ?? '', /javascript/);
  assert.match(appRes.payload, /switchView/);
});

test('Community cache retains track title and artist in telemetry and top cached tracks', async () => {
  const { communityCache } = await import('../src/community-cache.js');
  communityCache.setMetadata('test-track-123', 'Solaris Night', 'Synth Wave Master');
  communityCache.setStream('test-track-123', {
    url: 'https://example.com/audio.flac',
    format: 'flac',
    quality: 'LOSSLESS',
    encrypted: false,
    manifest: 'none',
  });

  const res = await app.inject({ method: 'GET', url: '/api/community' });
  assert.equal(res.statusCode, 200);
  const data = JSON.parse(res.payload);
  assert.ok(Array.isArray(data.topCachedTracks));
  const track = data.topCachedTracks.find((t: any) => t.id === 'test-track-123');
  assert.ok(track, 'Track must be present in top cached tracks');
  assert.equal(track.title, 'Solaris Night');
  assert.equal(track.artist, 'Synth Wave Master');
});

test('GET /api/telemetry returns telemetry data', async () => {
  const res = await app.inject({ method: 'GET', url: '/api/telemetry' });
  assert.equal(res.statusCode, 200);
  const data = JSON.parse(res.payload);
  assert.equal(data.status, 'operational');
  assert.ok(Array.isArray(data.sources));
});

test('GET /manifest.json returns valid BitChord contract named ReZen with Dolby Atmos setting', async () => {
  const res = await app.inject({ method: 'GET', url: '/manifest.json' });
  assert.equal(res.statusCode, 200);
  const data = JSON.parse(res.payload);
  assert.equal(data.id, 'com.bitchord.qobuz');
  assert.equal(data.name, 'ReZen');
  assert.deepEqual(data.resources, ['search', 'stream']);
  assert.equal(data.allowDownloads, 0);
  assert.ok(Array.isArray(data.settings));
  assert.ok(data.settings.some((s: any) => s.key === 'atmos'));
});

test('GET /u/:userSlug/manifest.json returns valid personal gateway manifest', async () => {
  const res = await app.inject({ method: 'GET', url: '/u/user-abc-123/manifest.json' });
  assert.equal(res.statusCode, 200);
  const data = JSON.parse(res.payload);
  assert.equal(data.id, 'com.bitchord.qobuz');
  assert.deepEqual(data.resources, ['search', 'stream']);
  assert.equal(data.allowDownloads, 0);
});

test('Isolated manifests (/a through /f) return valid playback-only manifests', async () => {
  const prefixes = ['/a', '/b', '/c', '/d', '/e', '/f'];
  for (const prefix of prefixes) {
    const res = await app.inject({ method: 'GET', url: `${prefix}/manifest.json` });
    assert.equal(res.statusCode, 200);
    const data = JSON.parse(res.payload);
    assert.match(data.id, /^com\.bitchord\.qobuz\./);
    assert.deepEqual(data.resources, ['search', 'stream']);
    assert.equal(data.allowDownloads, 0);
  }
});

test('GET /search requires q parameter', async () => {
  const res = await app.inject({ method: 'GET', url: '/search' });
  assert.equal(res.statusCode, 400);
});

test('GET /search rejects invalid quality', async () => {
  const res = await app.inject({ method: 'GET', url: '/search?q=test&quality=INVALID' });
  assert.equal(res.statusCode, 400);
});

test('GET /stream rejects malformed id', async () => {
  const res = await app.inject({ method: 'GET', url: '/stream/not_a_valid_id' });
  assert.equal(res.statusCode, 404);
});

test('GET /stream rejects tampered signed id', async () => {
  const validId = publicId({ upstreamId: '12345', title: 'Test Track' }, config.idSecret);
  const tampered = `${validId.slice(0, -1)}x`;
  const res = await app.inject({ method: 'GET', url: `/stream/${tampered}` });
  assert.equal(res.statusCode, 404);
});

test('GET /api/auth/config returns Supabase config', async () => {
  const res = await app.inject({ method: 'GET', url: '/api/auth/config' });
  assert.equal(res.statusCode, 200);
  const data = JSON.parse(res.payload);
  assert.equal(typeof data.supabaseUrl, 'string');
  assert.equal(typeof data.supabaseKey, 'string');
  assert.equal(data.supabaseServiceKey, undefined);
});

test('POST /api/user/claim-addon enforces anti-sybil and sets __rz_tracker cookie', async () => {
  const randomEmail1 = `user_${Date.now()}_1@example.com`;
  const randomEmail2 = `user_${Date.now()}_2@example.com`;

  // 1. First claim with email 1
  const res1 = await app.inject({
    method: 'POST',
    url: '/api/user/claim-addon',
    payload: { email: randomEmail1, customSlug: `rz-test-${Date.now().toString(36)}` },
  });
  assert.equal(res1.statusCode, 200);
  const data1 = JSON.parse(res1.payload);
  assert.equal(data1.ok, true);
  assert.ok(data1.slug);
  assert.equal(data1.email, randomEmail1);

  // Extract set-cookie
  const setCookie = res1.headers['set-cookie'];
  assert.ok(setCookie, 'Must set __rz_tracker cookie');
  const cookieHeader = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  const trackerMatch = cookieHeader.match(/__rz_tracker=([^;]+)/);
  assert.ok(trackerMatch, 'Tracker cookie present');
  const trackerCookie = trackerMatch[0];

  // 2. Repeat claim with SAME email and SAME cookie -> succeeds and returns existing slug
  const res2 = await app.inject({
    method: 'POST',
    url: '/api/user/claim-addon',
    headers: { cookie: trackerCookie },
    payload: { email: randomEmail1 },
  });
  assert.equal(res2.statusCode, 200);
  const data2 = JSON.parse(res2.payload);
  assert.equal(data2.ok, true);
  assert.equal(data2.slug, data1.slug);

  // 3. Sybil attempt: SAME cookie, DIFFERENT email -> must reject with 403 SYBIL_DETECTED
  const res3 = await app.inject({
    method: 'POST',
    url: '/api/user/claim-addon',
    headers: { cookie: trackerCookie },
    payload: { email: randomEmail2 },
  });
  assert.equal(res3.statusCode, 403);
  const data3 = JSON.parse(res3.payload);
  assert.equal(data3.ok, false);
  assert.equal(data3.code, 'SYBIL_DETECTED');
  assert.match(data3.error, /Device already registered to another account/);

  // 4. Zombie Tracker Resurrection: NO cookie sent, but zombieTracker provided -> resurrects cookie & blocks sybil
  const rawTrackerToken = trackerMatch[1];
  const resZombie = await app.inject({
    method: 'POST',
    url: '/api/user/claim-addon',
    payload: { email: `user_${Date.now()}_3@example.com`, zombieTracker: rawTrackerToken },
  });
  assert.equal(resZombie.statusCode, 403);
  const dataZombie = JSON.parse(resZombie.payload);
  assert.equal(dataZombie.code, 'SYBIL_DETECTED');
  assert.ok(resZombie.headers['set-cookie'], 'Must resurrect __rz_tracker cookie');

  // 5. Hardware Fingerprint Anti-Sybil: Brand new cookie and no zombieTracker, but matching hardware signature
  const testHwFingerprint = randomBytes(32).toString('hex');
  const hwEmail1 = `user_${Date.now()}_hw1@example.com`;
  const hwEmail2 = `user_${Date.now()}_hw2@example.com`;

  const resHw1 = await app.inject({
    method: 'POST',
    url: '/api/user/claim-addon',
    payload: { email: hwEmail1, hardwareFingerprint: testHwFingerprint },
  });
  assert.equal(resHw1.statusCode, 200);

  // Sybil with cleared cookies & fresh IP, but same hardware fingerprint
  const resHw2 = await app.inject({
    method: 'POST',
    url: '/api/user/claim-addon',
    payload: { email: hwEmail2, hardwareFingerprint: testHwFingerprint },
  });
  assert.equal(resHw2.statusCode, 403);
  const dataHw2 = JSON.parse(resHw2.payload);
  assert.equal(dataHw2.code, 'SYBIL_DETECTED');
  assert.match(dataHw2.error, /Hardware signature already registered/);

  // 6. Disposable Email Rejection
  const resDisposable = await app.inject({
    method: 'POST',
    url: '/api/user/claim-addon',
    payload: { email: 'baduser@tempmail.com' },
  });
  assert.equal(resDisposable.statusCode, 400);
  const dataDisposable = JSON.parse(resDisposable.payload);
  assert.match(dataDisposable.error, /Disposable or temporary email/);

  // 7. Check quota endpoint
  const quotaRes = await app.inject({
    method: 'GET',
    url: `/api/user/quota/${data1.slug}`,
  });
  assert.equal(quotaRes.statusCode, 200);
  const quotaData = JSON.parse(quotaRes.payload);
  assert.equal(quotaData.ok, true);
  assert.equal(quotaData.quota.maxStreams, 300);
  assert.equal(quotaData.quota.maxDevices, 2);
  assert.equal(quotaData.quota.maxIps, 15);
});

test('Admin Console endpoints: auth, overview, provider toggling, and link revocation', async () => {
  // 1. GET /admin returns HTML portal
  const adminHtmlRes = await app.inject({ method: 'GET', url: '/admin' });
  assert.equal(adminHtmlRes.statusCode, 200);
  assert.match(adminHtmlRes.payload, /ReZenOnance/);
  assert.match(adminHtmlRes.payload, /Master Admin Access/);

  // 2. Overview requires auth
  const unauthRes = await app.inject({ method: 'GET', url: '/api/admin/overview' });
  assert.equal(unauthRes.statusCode, 401);

  // 3. Login with wrong password
  const badLoginRes = await app.inject({
    method: 'POST',
    url: '/api/admin/login',
    payload: { password: 'wrong-password-123' },
  });
  assert.equal(badLoginRes.statusCode, 401);

  // 4. Login with correct password
  const goodLoginRes = await app.inject({
    method: 'POST',
    url: '/api/admin/login',
    payload: { password: config.adminPassword },
  });
  assert.equal(goodLoginRes.statusCode, 200);
  const loginData = JSON.parse(goodLoginRes.payload);
  assert.equal(loginData.ok, true);
  assert.ok(loginData.token);

  const adminCookie = goodLoginRes.headers['set-cookie'];
  const cookies = (Array.isArray(adminCookie) ? adminCookie : [adminCookie].filter(Boolean)) as string[];
  const sessionCookieHeader = cookies.find((c) => c?.includes('__rz_admin_session'));
  assert.ok(sessionCookieHeader, 'Must set __rz_admin_session');
  const sessionMatch = sessionCookieHeader.match(/__rz_admin_session=([^;]+)/);
  assert.ok(sessionMatch);
  const sessionCookie = sessionMatch[0];

  // 5. Authorized overview (via cookie)
  const authOverviewRes = await app.inject({
    method: 'GET',
    url: '/api/admin/overview',
    headers: { cookie: sessionCookie },
  });
  assert.equal(authOverviewRes.statusCode, 200);
  const overviewData = JSON.parse(authOverviewRes.payload);
  assert.equal(overviewData.ok, true);
  assert.ok(typeof overviewData.totalAddons === 'number');

  // 6. List providers (via Bearer token)
  const provRes = await app.inject({
    method: 'GET',
    url: '/api/admin/providers',
    headers: { authorization: `Bearer ${loginData.token}` },
  });
  assert.equal(provRes.statusCode, 200);
  const provData = JSON.parse(provRes.payload);
  assert.ok(Array.isArray(provData.providers));

  // 7. Toggle provider enabled state
  const toggleRes = await app.inject({
    method: 'POST',
    url: '/api/admin/providers/toggle',
    headers: { cookie: sessionCookie },
    payload: { id: 'monochrome', enabled: false },
  });
  assert.equal(toggleRes.statusCode, 200);

  // Restore provider to enabled
  await app.inject({
    method: 'POST',
    url: '/api/admin/providers/toggle',
    headers: { cookie: sessionCookie },
    payload: { id: 'monochrome', enabled: true },
  });

  // 8. Toggle global freeze on & verify 503 enforcement, then restore
  const freezeOnRes = await app.inject({
    method: 'POST',
    url: '/api/admin/freeze',
    headers: { cookie: sessionCookie },
    payload: { freeze: true },
  });
  assert.equal(freezeOnRes.statusCode, 200);
  assert.equal(JSON.parse(freezeOnRes.payload).frozen, true);

  const frozenSearch = await app.inject({ method: 'GET', url: '/search?q=test' });
  assert.equal(frozenSearch.statusCode, 503);

  const freezeOffRes = await app.inject({
    method: 'POST',
    url: '/api/admin/freeze',
    headers: { cookie: sessionCookie },
    payload: { freeze: false },
  });
  assert.equal(freezeOffRes.statusCode, 200);
  assert.equal(JSON.parse(freezeOffRes.payload).frozen, false);
});

test('Dedicated split links (/p/qobuz, /p/arcod, /p/monochrome) manifests & real-time 30-day canonical cache', async () => {
  for (const prefix of ['/p/qobuz', '/p/arcod', '/p/monochrome']) {
    const mRes = await app.inject({ method: 'GET', url: `${prefix}/manifest.json` });
    assert.equal(mRes.statusCode, 200);
    const manifest = JSON.parse(mRes.payload);
    assert.deepEqual(manifest.resources, ['search', 'stream']);
    assert.equal(manifest.allowDownloads, 0);
  }

  const { communityCache, buildCanonicalKey } = await import('../src/community-cache.js');
  const arcodPubId = publicId({ upstreamId: 'arcod:track-4242', title: 'Midnight Lossless', artist: 'ReZen Band' }, config.idSecret);
  const canonical = buildCanonicalKey('arcod:track-4242', '/p/arcod', 'LOSSLESS');

  const saved = communityCache.setStream(
    arcodPubId,
    {
      url: 'https://example.com/split-4242.flac',
      format: 'flac',
      quality: 'LOSSLESS',
      encrypted: false,
      manifest: 'none',
    },
    'Midnight Lossless',
    'ReZen Band',
    { canonicalKey: canonical, provider: 'arcod', quality: 'LOSSLESS', routePrefix: '/p/arcod', deliveryMode: 'json' },
  );

  // Lookup from root Master route canonical key matches split link's canonical cache entry!
  const hitFromMaster = await communityCache.getStreamAsync(arcodPubId, buildCanonicalKey('arcod:track-4242', '', 'LOSSLESS'));
  assert.ok(hitFromMaster, 'Canonical key must bridge Master and /p/arcod split route');
  communityCache.recordCachedPlay(hitFromMaster, '/p/arcod', 'audio-proxy');

  assert.ok(saved.expiresAt > Date.now() + 29 * 24 * 60 * 60 * 1000, 'Cache retention must be ~30 days');

  const commRes = await app.inject({ method: 'GET', url: '/api/community' });
  assert.equal(commRes.statusCode, 200);
  const comm = JSON.parse(commRes.payload);
  assert.equal(comm.retentionDays, 30);
  assert.ok(comm.recentPlays.some((p: any) => p.title === 'Midnight Lossless' && p.routePrefix === '/p/arcod'));
  assert.ok((comm.providerBreakdown.arcod ?? 0) >= 1);
});

test('Direct Auth endpoints: providers, guest session, and me', async () => {
  // 1. Providers list
  const provRes = await app.inject({ method: 'GET', url: '/api/auth/providers' });
  assert.equal(provRes.statusCode, 200);
  const provData = JSON.parse(provRes.payload);
  assert.equal(provData.guest, true);

  // 2. Unauthenticated /api/auth/me
  const unauthMe = await app.inject({ method: 'GET', url: '/api/auth/me' });
  assert.equal(unauthMe.statusCode, 200);
  const unauthData = JSON.parse(unauthMe.payload);
  assert.equal(unauthData.authenticated, false);

  // 3. Create guest session
  const guestRes = await app.inject({ method: 'POST', url: '/api/auth/guest' });
  assert.equal(guestRes.statusCode, 200);
  const guestData = JSON.parse(guestRes.payload);
  assert.equal(guestData.ok, true);
  assert.equal(guestData.user.provider, 'guest');
  assert.ok(guestData.token);

  const guestCookies = (Array.isArray(guestRes.headers['set-cookie'])
    ? guestRes.headers['set-cookie']
    : [guestRes.headers['set-cookie']].filter(Boolean)) as string[];
  const authCookieHeader = guestCookies.find(c => c?.includes('__rz_auth_session'));
  assert.ok(authCookieHeader, 'Must set __rz_auth_session');
  const authCookie = authCookieHeader.match(/__rz_auth_session=([^;]+)/)![0];

  // 4. Authenticated /api/auth/me using session cookie
  const authMe = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { cookie: authCookie },
  });
  assert.equal(authMe.statusCode, 200);
  const meData = JSON.parse(authMe.payload);
  assert.equal(meData.authenticated, true);
  assert.equal(meData.user.id, guestData.user.id);

  // 5. Claim addon using guest session
  const claimRes = await app.inject({
    method: 'POST',
    url: '/api/user/claim-addon',
    headers: { cookie: authCookie },
    payload: {},
  });
  assert.equal(claimRes.statusCode, 200);
  const claimData = JSON.parse(claimRes.payload);
  assert.equal(claimData.ok, true);
  assert.equal(claimData.email, guestData.user.email);
});

test('Direct Qobuz Pool & Donate APIs enforce validation, mask credentials, and support admin CRUD', async () => {
  // 1. Public summary hides secrets and returns country list
  const sumRes = await app.inject({ method: 'GET', url: '/api/qobuz/pool-summary' });
  assert.equal(sumRes.statusCode, 200);
  const sumData = JSON.parse(sumRes.payload);
  assert.equal(sumData.ok, true);
  assert.ok(Array.isArray(sumData.countries));
  assert.ok(sumData.countries.some((c: any) => c.code === 'JP'));

  // 2. Donate rejects invalid short token cleanly
  const badDonate = await app.inject({
    method: 'POST',
    url: '/api/qobuz/donate',
    payload: { countryCode: 'JP', userAuthToken: 'short', appId: '123', appSecret: 'sec' },
  });
  assert.equal(badDonate.statusCode, 400);
  assert.equal(JSON.parse(badDonate.payload).ok, false);

  // 3. Unauthenticated admin Qobuz pool access returns 401
  const unauthQobuz = await app.inject({ method: 'GET', url: '/api/admin/qobuz-accounts' });
  assert.equal(unauthQobuz.statusCode, 401);

  // 4. Verify Admin HTML includes Qobuz Account Pool tab and Obsidian theme markers
  const adminHtmlRes = await app.inject({ method: 'GET', url: '/admin' });
  assert.equal(adminHtmlRes.statusCode, 200);
  assert.match(adminHtmlRes.payload, /qobuz-add-form/);
  assert.match(adminHtmlRes.payload, /Master Admin Access/);

  // 5. Authenticate admin and test add/check/toggle/delete with mocked Qobuz fetch
  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/admin/login',
    payload: { password: config.adminPassword },
  });
  assert.equal(loginRes.statusCode, 200);
  const { token } = JSON.parse(loginRes.payload);

  const { qobuzPool } = await import('../src/qobuz-pool.js');
  qobuzPool.setFetchImpl(async (input) => {
    const u = String(input);
    if (u.includes('/user/login')) {
      return new Response(JSON.stringify({ user: { id: 888777, country_code: 'JP', credential: { label: 'streaming-studio' } } }), { status: 200 });
    }
    if (u.includes('/track/search')) {
      return new Response(JSON.stringify({ tracks: { items: [{ id: 1068442, streamable: true }] } }), { status: 200 });
    }
    return new Response(JSON.stringify({ url: 'https://streaming-qobuz-std.akamaized.net/ok.flac?etsp=1899999999', mime_type: 'audio/flac' }), { status: 200 });
  });

  try {
    const addRes = await app.inject({
      method: 'POST',
      url: '/api/admin/qobuz-accounts',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        countryCode: 'JP',
        userAuthToken: 'tok_admin_test_0123456789abcdef',
        appId: '312369995',
        appSecret: 'sec_admin_test_0123456789abcdef',
      },
    });
    assert.equal(addRes.statusCode, 200);
    const addData = JSON.parse(addRes.payload);
    assert.equal(addData.ok, true);
    assert.equal(addData.account.countryCode, 'JP');
    assert.equal(addData.account.status, 'alive');
    assert.match(addData.account.tokenPreview, /••••/);

    const listRes = await app.inject({
      method: 'GET',
      url: '/api/admin/qobuz-accounts',
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(listRes.statusCode, 200);
    const listData = JSON.parse(listRes.payload);
    assert.ok(listData.accounts.some((a: any) => a.id === addData.account.id));

    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/admin/qobuz-accounts/${addData.account.id}`,
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(delRes.statusCode, 200);
  } finally {
    qobuzPool.setFetchImpl(fetch);
  }
});

test('Direct Tidal Split manifest, Pool & Donate APIs support Dolby Atmos, masking, and admin CRUD', async () => {
  const mRes = await app.inject({ method: 'GET', url: '/p/tidal/manifest.json' });
  assert.equal(mRes.statusCode, 200);
  const manifest = JSON.parse(mRes.payload);
  assert.equal(manifest.id, 'com.bitchord.qobuz.tidal');
  assert.match(manifest.name, /Tidal/i);

  const sumRes = await app.inject({ method: 'GET', url: '/api/tidal/pool-summary' });
  assert.equal(sumRes.statusCode, 200);
  const sumData = JSON.parse(sumRes.payload);
  assert.equal(sumData.ok, true);
  assert.ok(sumData.countries.some((c: any) => c.code === 'NZ'));

  const badDonate = await app.inject({
    method: 'POST',
    url: '/api/tidal/donate',
    payload: { countryCode: 'NZ' },
  });
  assert.equal(badDonate.statusCode, 400);

  const unauthTidal = await app.inject({ method: 'GET', url: '/api/admin/tidal-accounts' });
  assert.equal(unauthTidal.statusCode, 401);

  const adminHtmlRes = await app.inject({ method: 'GET', url: '/admin' });
  assert.equal(adminHtmlRes.statusCode, 200);
  assert.match(adminHtmlRes.payload, /tidal-add-form/);

  const homeHtmlRes = await app.inject({ method: 'GET', url: '/' });
  assert.equal(homeHtmlRes.statusCode, 200);
  assert.match(homeHtmlRes.payload, /\/p\/tidal\/manifest\.json/);
  assert.match(homeHtmlRes.payload, /donate-tidal-form/);

  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/admin/login',
    payload: { password: config.adminPassword },
  });
  const { token } = JSON.parse(loginRes.payload);

  const hdr = Buffer.from(JSON.stringify({ alg: 'ES512' })).toString('base64url');
  const pld = Buffer.from(JSON.stringify({ type: 'o2_refresh', uid: 208679059, cid: 13319 })).toString('base64url');
  const fakeRt = `${hdr}.${pld}.sig`;
  const fakeAt = `${hdr}.${Buffer.from(JSON.stringify({ type: 'o2_access', uid: 208679059, exp: 1899999999 })).toString('base64url')}.sig`;

  const { tidalPool } = await import('../src/tidal-pool.js');
  tidalPool.setFetchImpl(async (input) => {
    const u = String(input);
    if (u.includes('/oauth2/token')) {
      return new Response(JSON.stringify({
        access_token: fakeAt,
        expires_in: 14400,
        user: { userId: 208679059, countryCode: 'NZ' },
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
        manifest: Buffer.from(JSON.stringify({
          mimeType: 'audio/flac',
          codecs: 'flac',
          encryptionType: 'NONE',
          urls: ['https://sp-pr-cf.audio.tidal.com/ok.flac?Expires=1899999999'],
        })).toString('base64'),
      }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  });

  try {
    const addRes = await app.inject({
      method: 'POST',
      url: '/api/admin/tidal-accounts',
      headers: { authorization: `Bearer ${token}` },
      payload: { countryCode: 'NZ', token: fakeRt },
    });
    assert.equal(addRes.statusCode, 200);
    const addData = JSON.parse(addRes.payload);
    assert.equal(addData.ok, true);
    assert.equal(addData.account.countryCode, 'NZ');
    assert.equal(addData.account.userId, '208679059');
    assert.equal(addData.account.supportsDolbyAtmos, true);
    assert.match(addData.account.refreshTokenPreview, /••••/);

    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/admin/tidal-accounts/${addData.account.id}`,
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(delRes.statusCode, 200);
  } finally {
    tidalPool.setFetchImpl(fetch);
  }
});

test('resolveBoundedAudioRange caps open-ended and oversized proxy ranges to fit serverless payload limits', () => {
  assert.equal(resolveBoundedAudioRange('https://sp-pr-cf.audio.tidal.com/track.flac'), 'bytes=0-2097151');
  assert.equal(resolveBoundedAudioRange('https://api.arcod.xyz/v2/stream/play?t=1', 'bytes=0-'), 'bytes=0-2097151');
  assert.equal(resolveBoundedAudioRange('https://tracks.monochrome.st/track/1', 'bytes=1024-99999999'), 'bytes=1024-2098175');
  assert.equal(resolveBoundedAudioRange('https://tracks.monochrome.st/track/1', 'bytes=1024-4095'), 'bytes=1024-4095');
  assert.equal(resolveBoundedAudioRange('https://tracks.monochrome.st/track/1', 'bytes=-4096'), 'bytes=-4096');
  assert.equal(resolveBoundedAudioRange('https://rr1.googlevideo.com/videoplayback', 'bytes=0-'), 'bytes=0-1048575');
});

test.after(async () => {
  await app.close();
});
