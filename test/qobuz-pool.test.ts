import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { loadConfig } from '../src/config.js';
import { QobuzAccountPool, signQobuzGetFileUrl, verifyQobuzCredentials } from '../src/qobuz-pool.js';
import { DirectQobuzProvider } from '../src/providers/direct-qobuz.js';
import { isUpstreamUrlExpired } from '../src/community-cache.js';

test('signQobuzGetFileUrl matches Qobuz MD5 v0.2 contract', () => {
  const sig = signQobuzGetFileUrl('1068442', '27', 1700000000, 'testsecret');
  const expected = createHash('md5')
    .update('trackgetFileUrlformat_id27intentstreamtrack_id10684421700000000testsecret')
    .digest('hex');
  assert.equal(sig, expected);
});

test('verifyQobuzCredentials approves active paid account and rejects sample-only or mismatched accounts', async () => {
  const validFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('/user/login')) {
      return new Response(
        JSON.stringify({
          user: {
            id: 998877,
            country_code: 'JP',
            credential: { label: 'streaming-studio', parameters: { lossless_streaming: true } },
          },
        }),
        { status: 200 },
      );
    }
    if (url.includes('/track/search')) {
      return new Response(
        JSON.stringify({ tracks: { items: [{ id: 1068442, streamable: true }] } }),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify({
        url: 'https://streaming-qobuz-std.akamaized.net/audio.flac?etsp=1899999999',
        mime_type: 'audio/flac',
        sampling_rate: 44.1,
        bit_depth: 16,
      }),
      { status: 200 },
    );
  };

  const okRes = await verifyQobuzCredentials(
    {
      countryCode: 'JP',
      userAuthToken: 'tok_mock_valid_0123456789abcdef',
      appId: '312369995',
      appSecret: 'sec_mock_0123456789abcdef01234567',
    },
    validFetch,
  );
  assert.equal(okRes.ok, true);
  assert.equal(okRes.userId, '998877');
  assert.equal(okRes.countryCode, 'JP');
  assert.equal(okRes.subscriptionLabel, 'streaming-studio');

  // Mismatched User ID
  const mismatch = await verifyQobuzCredentials(
    {
      countryCode: 'JP',
      userId: '111111',
      userAuthToken: 'tok_mock_valid_0123456789abcdef',
      appId: '312369995',
      appSecret: 'sec_mock_0123456789abcdef01234567',
    },
    validFetch,
  );
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.error ?? '', /User ID mismatch/i);

  // Sample-only response (unpaid free account) must reject
  const sampleOnlyFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('/user/login')) {
      return new Response(JSON.stringify({ user: { id: 554433, country_code: 'US', credential: { label: 'free' } } }), { status: 200 });
    }
    if (url.includes('/track/search')) {
      return new Response(JSON.stringify({ tracks: { items: [{ id: 1068442, streamable: true }] } }), { status: 200 });
    }
    return new Response(JSON.stringify({ url: 'https://streaming-qobuz-std.akamaized.net/sample.mp3', sample: true }), { status: 200 });
  };

  const sampleFail = await verifyQobuzCredentials(
    {
      countryCode: 'US',
      userAuthToken: 'tok_mock_free_0123456789abcdef',
      appId: '312369995',
      appSecret: 'sec_mock_0123456789abcdef01234567',
    },
    sampleOnlyFetch,
  );
  assert.equal(sampleFail.ok, false);
  assert.match(sampleFail.error ?? '', /30-second sample/i);
});

test('DirectQobuzProvider fails over when one account hits 429 rate limit', async () => {
  const cfg = { ...loadConfig(), qobuzAccountsFilePath: undefined };
  const pool = new QobuzAccountPool();
  let simulateRateLimit = false;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = init?.headers as Record<string, string> | undefined;
    const token = headers?.['X-User-Auth-Token'] || '';

    if (url.includes('/user/login')) {
      const uid = url.includes('tok_acc_1') ? 1001 : 1002;
      return new Response(JSON.stringify({ user: { id: uid, country_code: uid === 1001 ? 'US' : 'JP', credential: { label: 'studio' } } }), { status: 200 });
    }
    if (url.includes('/track/search')) {
      return new Response(JSON.stringify({ tracks: { items: [{ id: 9140031, title: 'Get Lucky', performer: { name: 'Daft Punk' }, duration: 369, maximum_bit_depth: 16, streamable: true }] } }), { status: 200 });
    }
    if (url.includes('/track/getFileUrl')) {
      if (simulateRateLimit && token.includes('tok_acc_1') && url.includes('9140031')) {
        return new Response(JSON.stringify({ message: 'rate limit' }), { status: 429 });
      }
      return new Response(JSON.stringify({ url: 'https://streaming-qobuz-std.akamaized.net/9140031.flac?etsp=1899999999', mime_type: 'audio/flac', sampling_rate: 44.1, bit_depth: 16 }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  // Validate both using pool directly
  pool.configure(cfg, mockFetch);
  await pool.verifyAndAddAccount({ countryCode: 'US', userAuthToken: 'tok_acc_1_0123456789abcdef', appId: '312369995', appSecret: 'sec_acc_1_0123456789abcdef' });
  await pool.verifyAndAddAccount({ countryCode: 'JP', userAuthToken: 'tok_acc_2_0123456789abcdef', appId: '312369995', appSecret: 'sec_acc_2_0123456789abcdef' });

  const adminView = await pool.listAdminAccounts();
  assert.equal(adminView.summary.total, 2);
  assert.equal(adminView.summary.alive, 2);
  assert.equal(adminView.accounts.every(a => a.tokenPreview.includes('••••')), true);

  simulateRateLimit = true;

  // Confirm DirectQobuzProvider actually fails over on 429 and verifies etsp expiry
  const direct = new DirectQobuzProvider(cfg, mockFetch, pool);
  const stream = await direct.getStream('qobuz:9140031', 'LOSSLESS', 'auto');
  assert.ok(stream, 'Provider must fail over from rate-limited US account to JP account');
  assert.equal(stream.url, 'https://streaming-qobuz-std.akamaized.net/9140031.flac?etsp=1899999999');

  const afterFailover = await pool.listAdminAccounts();
  assert.equal(afterFailover.summary.rateLimited, 1);
  assert.equal(afterFailover.summary.alive, 1);

  const pastSec = Math.floor(Date.now() / 1000) - 60;
  const futureSec = Math.floor(Date.now() / 1000) + 600;
  assert.equal(isUpstreamUrlExpired(`https://streaming-qobuz-std.akamaized.net/track.flac?etsp=${pastSec}`), true);
  assert.equal(isUpstreamUrlExpired(`https://streaming-qobuz-std.akamaized.net/track.flac?etsp=${futureSec}`), false);
});
