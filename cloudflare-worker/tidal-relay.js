/**
 * ReZenOnance Private Tidal API & OAuth Relay (Cloudflare Worker)
 *
 * Routes:
 *   GET  /health         -> { ok: true, worker: 'rezen-tidal-relay' }
 *   ANY  /auth/*         -> https://auth.tidal.com/*
 *   ANY  /api/*          -> https://api.tidal.com/*
 *
 * Optional Environment Variables (Cloudflare Dashboard -> Settings -> Variables and Secrets):
 *   RELAY_SECRET : Shared secret checked against incoming `X-Relay-Key` header.
 *                  Recommended in production; leave unset only for local testing.
 */

const UPSTREAMS = {
  auth: 'https://auth.tidal.com',
  api: 'https://api.tidal.com',
};

const FORWARD_HEADERS = [
  'authorization',
  'content-type',
  'accept',
  'x-tidal-sessionid',
  'x-tidal-token',
];

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/health' || url.pathname === '/') {
      return new Response(
        JSON.stringify({
          ok: true,
          worker: 'rezen-tidal-relay',
          protected: Boolean(env && env.RELAY_SECRET),
        }),
        { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } },
      );
    }

    if (env && env.RELAY_SECRET) {
      const provided = request.headers.get('x-relay-key') || '';
      if (!timingSafeEqualStr(provided, String(env.RELAY_SECRET))) {
        return new Response(
          JSON.stringify({ ok: false, error: 'Forbidden: invalid X-Relay-Key' }),
          { status: 403, headers: { 'content-type': 'application/json; charset=utf-8' } },
        );
      }
    }

    let upstreamBase = '';
    let upstreamPath = '';
    if (url.pathname.startsWith('/auth/')) {
      upstreamBase = UPSTREAMS.auth;
      upstreamPath = url.pathname.slice('/auth'.length);
    } else if (url.pathname.startsWith('/api/')) {
      upstreamBase = UPSTREAMS.api;
      upstreamPath = url.pathname.slice('/api'.length);
    } else {
      return new Response(
        JSON.stringify({ ok: false, error: 'Not found: expected /auth/* or /api/*' }),
        { status: 404, headers: { 'content-type': 'application/json; charset=utf-8' } },
      );
    }

    const upstreamUrl = new URL(upstreamPath + url.search, upstreamBase);
    const outHeaders = new Headers();
    for (const name of FORWARD_HEADERS) {
      const val = request.headers.get(name);
      if (val) outHeaders.set(name, val);
    }
    if (!outHeaders.has('accept')) outHeaders.set('accept', 'application/json');
    outHeaders.set('user-agent', 'TIDAL_ANDROID/1039 okhttp/3.14.9');

    const init = {
      method: request.method,
      headers: outHeaders,
    };
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      init.body = request.body;
    }

    const upstreamRes = await fetch(upstreamUrl.toString(), init);
    const respHeaders = new Headers(upstreamRes.headers);
    respHeaders.set('cache-control', 'no-store');
    respHeaders.delete('set-cookie');

    return new Response(upstreamRes.body, {
      status: upstreamRes.status,
      headers: respHeaders,
    });
  },
};
