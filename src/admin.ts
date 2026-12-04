import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Config } from './config.js';
import type { AddonDatabase } from './db.js';
import type { RacingProvider, DynamicSource } from './providers/racing.js';
import { RemoteAddonProvider } from './providers/remote-addon.js';
import { QOBUZ_COUNTRIES } from './qobuz-pool.js';
import { TIDAL_COUNTRIES } from './tidal-pool.js';

export function generateAdminToken(config: Config): string {
  return createHmac('sha256', config.idSecret)
    .update(`admin_auth_session:${config.adminPassword}`)
    .digest('hex');
}

export function verifyAdminToken(token: string | undefined, config: Config): boolean {
  if (!token) return false;
  const expected = generateAdminToken(config);
  try {
    return timingSafeEqual(Buffer.from(token, 'hex'), Buffer.from(expected, 'hex'));
  } catch {
    return false;
  }
}

export function verifyAdminPassword(candidate: string | undefined, config: Config): boolean {
  if (!candidate) return false;
  try {
    const candidateBuf = Buffer.from(candidate);
    const expectedBuf = Buffer.from(config.adminPassword);
    if (candidateBuf.length !== expectedBuf.length) return false;
    return timingSafeEqual(candidateBuf, expectedBuf);
  } catch {
    return false;
  }
}

let gatewayFrozen = false;
export function isGatewayFrozen(): boolean { return gatewayFrozen; }
export function setGatewayFreeze(freeze: boolean): void { gatewayFrozen = freeze; }

export interface BenchmarkResult {
  ok: boolean;
  id?: string;
  name?: string;
  baseUrl?: string;
  latencyMs?: number;
  trackCount?: number;
  sampleTitle?: string;
  error?: string;
}

export async function benchmarkAndVerifyAddon(rawUrl: string, config: Config): Promise<BenchmarkResult> {
  let target = rawUrl.trim();
  if (!target) return { ok: false, error: 'Addon URL is required' };
  if (!/^https?:\/\//i.test(target)) target = `https://${target}`;

  let parsed: URL;
  try {
    parsed = new URL(target);
  } catch {
    return { ok: false, error: 'Invalid URL format' };
  }

  // Base URL without manifest.json
  const basePath = parsed.pathname.replace(/\/manifest\.json$/i, '').replace(/\/+$/, '');
  const baseUrl = `${parsed.origin}${basePath}`;
  const manifestUrl = `${baseUrl}/manifest.json`;

  const startTime = Date.now();

  // 1. Manifest verification
  let manifestName = 'External Lossless Addon';
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);
    const res = await fetch(manifestUrl, {
      headers: { accept: 'application/json', 'user-agent': 'ReZenOnance-AddonTester/1.0' },
      signal: controller.signal,
    });
    clearTimeout(timeout);
    if (!res.ok) return { ok: false, error: `Manifest returned HTTP ${res.status} ${res.statusText}` };
    const manifest: any = await res.json();
    if (!manifest || typeof manifest !== 'object') {
      return { ok: false, error: 'Manifest did not return a valid JSON object' };
    }
    if (manifest.name) manifestName = String(manifest.name);
  } catch (err: any) {
    return { ok: false, error: `Could not reach manifest.json: ${err?.message || err}` };
  }

  // 2. Search probe (benchmark known song)
  const probe = new RemoteAddonProvider(config, baseUrl);
  let tracks: any[] = [];
  try {
    tracks = await probe.search('Hotel California', 'LOSSLESS', 'auto');
    if (!tracks || tracks.length === 0) {
      tracks = await probe.search('Daft Punk', 'LOSSLESS', 'auto');
    }
  } catch (err: any) {
    return { ok: false, error: `Search probe failed: ${err?.message || err}` };
  }

  if (!tracks || tracks.length === 0) {
    return { ok: false, error: 'Benchmark search query returned 0 tracks from addon' };
  }

  const sampleTrack = tracks[0];
  const latencyMs = Date.now() - startTime;

  // 3. Stream resolution probe
  try {
    const stream = await probe.getStream(sampleTrack.upstreamId, 'LOSSLESS', 'auto');
    if (!stream || !stream.url || !/^https:\/\//i.test(stream.url)) {
      return { ok: false, error: 'Stream probe returned an invalid or non-HTTPS media URL' };
    }
  } catch (err: any) {
    return { ok: false, error: `Stream probe failed: ${err?.message || err}` };
  }

  // Generate clean slug ID from hostname and path
  const hostSlug = parsed.hostname.replace(/[^a-z0-9]/gi, '_').toLowerCase();
  const pathSlug = basePath ? basePath.replace(/[^a-z0-9]/gi, '_').toLowerCase() : '';
  const id = `ext_${hostSlug}${pathSlug ? '_' + pathSlug : ''}`.slice(0, 36);

  return {
    ok: true,
    id,
    name: manifestName,
    baseUrl,
    latencyMs,
    trackCount: tracks.length,
    sampleTitle: `${sampleTrack.title}${sampleTrack.artist ? ' - ' + sampleTrack.artist : ''}`,
  };
}

export function renderAdminHtml(): string {
  const countryOptionsHtml = QOBUZ_COUNTRIES
    .map(c => `<option value="${c.code}">${c.code} &mdash; ${c.name}</option>`)
    .join('');
  const tidalCountryOptionsHtml = TIDAL_COUNTRIES
    .map(c => `<option value="${c.code}">${c.code} &mdash; ${c.name}</option>`)
    .join('');

  return `<!DOCTYPE html>
<html lang="en" data-theme="aurora">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>ReZenOnance Control Center &middot; Master Console</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Instrument+Serif:ital@0;1&family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
  <script>
    (function () {
      try {
        var t = localStorage.getItem('rezenonance:theme');
        if (t === 'aurora' || t === 'sunset' || t === 'noir' || t === 'mono') {
          document.documentElement.setAttribute('data-theme', t);
        }
      } catch (e) {}
    })();
  </script>
  <style>
    :root,
    [data-theme='aurora'] {
      --bg: #06060b;
      --panel: rgba(16, 16, 26, 0.58);
      --panel-strong: rgba(20, 20, 32, 0.86);
      --surface: rgba(255, 255, 255, 0.045);
      --surface-hover: rgba(255, 255, 255, 0.085);
      --border: rgba(255, 255, 255, 0.09);
      --border-strong: rgba(255, 255, 255, 0.18);
      --text: #f5f5f7;
      --text-2: rgba(245, 245, 247, 0.72);
      --text-3: rgba(245, 245, 247, 0.48);
      --stage-h1: 276;
      --stage-h2: 196;
      --accent: hsl(var(--stage-h1) 88% 68%);
      --accent-2: hsl(var(--stage-h2) 82% 58%);
      --emerald: #34d399;
      --emerald-dim: rgba(52, 211, 153, 0.14);
      --amber: #fbbf24;
      --amber-dim: rgba(251, 191, 36, 0.14);
      --rose: #fb7185;
      --rose-dim: rgba(251, 113, 133, 0.14);
      --font-sans: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      --font-serif: 'Instrument Serif', Georgia, serif;
      --radius-pill: 999px;
      --ease: cubic-bezier(0.22, 1, 0.36, 1);
    }
    [data-theme='sunset'] { --stage-h1: 18; --stage-h2: 332; }
    [data-theme='noir'] { --stage-h1: 242; --stage-h2: 268; }
    [data-theme='mono'] { --stage-h1: 215; --stage-h2: 226; filter: grayscale(0.88); }

    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      min-height: 100%;
      background: var(--bg);
      color: var(--text);
      font-family: var(--font-sans);
      font-size: 14px;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }
    a { color: inherit; text-decoration: none; }
    button, input, select { font: inherit; color: inherit; }

    /* Ambient Waveform Stage */
    .stage { position: fixed; inset: 0; overflow: hidden; pointer-events: none; z-index: 0; }
    .stage__blob {
      position: absolute; border-radius: 50%; filter: blur(110px); opacity: 0.42;
      transition: background 900ms var(--ease);
    }
    .stage__blob--a {
      top: -18%; left: -8%; width: 62vw; height: 62vw; max-width: 760px; max-height: 760px;
      background: radial-gradient(circle, hsl(var(--stage-h1) 82% 52% / 0.56), transparent 68%);
    }
    .stage__blob--b {
      right: -12%; bottom: -18%; width: 58vw; height: 58vw; max-width: 720px; max-height: 720px;
      background: radial-gradient(circle, hsl(var(--stage-h2) 84% 46% / 0.48), transparent 68%);
    }
    .stage__grid {
      position: absolute; inset: 0;
      background-image:
        linear-gradient(rgba(255, 255, 255, 0.025) 1px, transparent 1px),
        linear-gradient(90deg, rgba(255, 255, 255, 0.025) 1px, transparent 1px);
      background-size: 64px 64px;
      mask-image: radial-gradient(circle at 50% 22%, #000 10%, transparent 78%);
    }
    .stage__grain {
      position: absolute; inset: -40%; opacity: 0.04;
      background-image: radial-gradient(rgba(255, 255, 255, 0.7) 0.6px, transparent 0.6px);
      background-size: 3px 3px;
    }

    .shell {
      position: relative; z-index: 1;
      max-width: 1280px; margin: 0 auto;
      padding: 18px 24px 64px;
      display: flex; flex-direction: column; gap: 24px;
    }

    /* Floating Topbar */
    .header {
      position: sticky; top: 14px; z-index: 40;
      display: flex; justify-content: space-between; align-items: center; gap: 14px; flex-wrap: wrap;
      padding: 10px 14px; border-radius: 20px;
      background: rgba(12, 12, 20, 0.74);
      border: 1px solid var(--border);
      backdrop-filter: blur(26px); -webkit-backdrop-filter: blur(26px);
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.45);
    }
    .brand-wrap { display: flex; align-items: center; gap: 12px; }
    .brand__mark {
      width: 34px; height: 34px; border-radius: 11px;
      background: linear-gradient(135deg, var(--accent), var(--accent-2));
      display: flex; align-items: flex-end; justify-content: center; gap: 2.5px; padding: 8px 6px;
      box-shadow: 0 6px 20px hsl(var(--stage-h1) 80% 50% / 0.38);
    }
    .brand__mark span { width: 2.5px; border-radius: 2px; background: #08080e; animation: eqPulse 1.1s ease-in-out infinite; }
    .brand__mark span:nth-child(1) { height: 45%; animation-delay: 0s; }
    .brand__mark span:nth-child(2) { height: 90%; animation-delay: 0.18s; }
    .brand__mark span:nth-child(3) { height: 60%; animation-delay: 0.36s; }
    .brand__mark span:nth-child(4) { height: 78%; animation-delay: 0.12s; }
    @keyframes eqPulse { 0%, 100% { transform: scaleY(0.55); } 50% { transform: scaleY(1); } }
    .brand-text { display: flex; flex-direction: column; line-height: 1.1; }
    .brand-title { font-size: 14px; font-weight: 600; letter-spacing: -0.02em; }
    .brand-sub { font-size: 11px; color: var(--text-3); }

    .header-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .theme-dots {
      display: flex; align-items: center; gap: 5px;
      padding: 4px 7px; border-radius: var(--radius-pill);
      background: rgba(255, 255, 255, 0.04); border: 1px solid var(--border);
    }
    .theme-dot {
      width: 13px; height: 13px; border-radius: 50%;
      border: 1.5px solid rgba(255, 255, 255, 0.35); cursor: pointer; padding: 0;
      transition: transform 140ms var(--ease), border-color 140ms var(--ease);
    }
    .theme-dot[data-theme-btn='aurora'] { background: linear-gradient(135deg, #a855f7, #06b6d4); }
    .theme-dot[data-theme-btn='sunset'] { background: linear-gradient(135deg, #f97316, #ec4899); }
    .theme-dot[data-theme-btn='noir'] { background: linear-gradient(135deg, #312e81, #581c87); }
    .theme-dot[data-theme-btn='mono'] { background: linear-gradient(135deg, #e2e8f0, #475569); }
    .theme-dot.is-active { transform: scale(1.18); border-color: #fff; }

    /* Buttons */
    .btn {
      display: inline-flex; align-items: center; justify-content: center; gap: 7px;
      border-radius: var(--radius-pill); border: 1px solid transparent;
      padding: 8px 15px; font-size: 12.5px; font-weight: 600;
      cursor: pointer; transition: background 140ms var(--ease), transform 140ms var(--ease), border-color 140ms var(--ease);
      white-space: nowrap;
    }
    .btn:active { transform: scale(0.98); }
    .btn:disabled { opacity: 0.55; cursor: not-allowed; }
    .btn-sm { padding: 5px 11px; font-size: 12px; }
    .btn-primary, .btn-solid { background: #fff; color: #090910; box-shadow: 0 8px 24px rgba(255, 255, 255, 0.12); }
    .btn-primary:hover, .btn-solid:hover { background: #ececf4; }
    .btn-secondary, .btn-ghost { background: rgba(255, 255, 255, 0.06); border-color: var(--border); color: var(--text); }
    .btn-secondary:hover, .btn-ghost:hover { background: rgba(255, 255, 255, 0.12); border-color: var(--border-strong); }
    .btn-danger { background: var(--rose-dim); color: var(--rose); border-color: rgba(251, 113, 133, 0.3); }
    .btn-danger:hover { background: rgba(251, 113, 133, 0.24); }
    .btn-success { background: var(--emerald-dim); color: var(--emerald); border-color: rgba(52, 211, 153, 0.3); }
    .btn-success:hover { background: rgba(52, 211, 153, 0.24); }

    /* Auth Modal */
    #auth-screen {
      position: fixed; inset: 0; background: rgba(6, 6, 11, 0.92);
      backdrop-filter: blur(24px); z-index: 100;
      display: flex; align-items: center; justify-content: center; padding: 20px;
    }
    .login-card {
      width: 100%; max-width: 420px; padding: 32px; border-radius: 24px;
      background: var(--panel-strong); border: 1px solid var(--border-strong);
      box-shadow: 0 28px 70px rgba(0, 0, 0, 0.72); text-align: center;
    }
    .login-icon {
      width: 52px; height: 52px; border-radius: 16px; margin: 0 auto 16px;
      background: linear-gradient(135deg, hsl(var(--stage-h1) 80% 55% / 0.22), hsl(var(--stage-h2) 80% 50% / 0.22));
      border: 1px solid var(--border-strong); display: grid; place-items: center; color: #fff;
    }
    .login-title { font-family: var(--font-serif); font-size: 32px; font-weight: 400; line-height: 1.05; margin-bottom: 6px; }
    .input-field, .select-field {
      width: 100%; height: 42px; padding: 0 13px; border-radius: 12px;
      background: rgba(0, 0, 0, 0.38); border: 1px solid var(--border);
      color: var(--text); font-size: 13px; outline: none;
      transition: border-color 140ms var(--ease);
    }
    .input-field:focus, .select-field:focus { border-color: var(--border-strong); }
    .select-field option { background: #10101a; color: #f5f5f7; }

    /* Hero Heading */
    .console-head { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; flex-wrap: wrap; }
    .eyebrow { font-size: 11px; font-weight: 600; letter-spacing: 0.14em; text-transform: uppercase; color: var(--text-3); }
    .display { font-family: var(--font-serif); font-size: clamp(2rem, 3.6vw, 2.9rem); font-weight: 400; line-height: 0.98; margin-top: 6px; }
    .display em { font-style: italic; color: rgba(255, 255, 255, 0.85); }

    /* Stats */
    .stats-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 12px; }
    .stat-card {
      padding: 18px; border-radius: 18px;
      background: var(--panel); border: 1px solid var(--border); backdrop-filter: blur(22px);
      display: flex; flex-direction: column; gap: 6px;
    }
    .stat-label { font-size: 11px; font-weight: 600; letter-spacing: 0.1em; text-transform: uppercase; color: var(--text-3); }
    .stat-value { font-family: var(--font-serif); font-size: 30px; font-weight: 400; line-height: 1.08; color: var(--text); }
    .stat-sub { font-size: 11.5px; color: var(--text-2); }

    /* Panels */
    .panel {
      background: var(--panel); border: 1px solid var(--border); border-radius: 20px;
      padding: 20px; backdrop-filter: blur(22px);
    }
    .panel-header { display: flex; justify-content: space-between; align-items: center; gap: 14px; flex-wrap: wrap; margin-bottom: 18px; }
    .panel-title { font-size: 16px; font-weight: 600; display: flex; align-items: center; gap: 8px; }
    .panel-desc { font-size: 12.5px; color: var(--text-2); margin-top: 4px; }

    /* Tabs */
    .tabs {
      display: flex; flex-wrap: wrap; gap: 6px; padding: 4px; border-radius: var(--radius-pill);
      background: rgba(255, 255, 255, 0.035); border: 1px solid var(--border); width: fit-content; max-width: 100%;
    }
    .tab-btn {
      padding: 7px 14px; border-radius: var(--radius-pill); border: 0; background: transparent;
      color: var(--text-2); font-size: 12.5px; font-weight: 500; cursor: pointer;
      display: inline-flex; align-items: center; gap: 7px; transition: background 140ms var(--ease), color 140ms var(--ease);
    }
    .tab-btn:hover { color: var(--text); }
    .tab-btn.active { background: rgba(255, 255, 255, 0.13); color: var(--text); }

    /* Qobuz Account Form Grid */
    .form-grid {
      display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
      gap: 12px; align-items: end; margin-bottom: 14px;
    }
    .field-group { display: flex; flex-direction: column; gap: 6px; }
    .field-label { font-size: 11.5px; font-weight: 600; color: var(--text-2); }
    .feedback-box {
      display: none; padding: 12px 14px; border-radius: 12px; font-size: 12.5px; line-height: 1.45; margin-top: 12px;
    }

    /* Tables */
    .table-wrap { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; text-align: left; font-size: 13px; }
    th {
      padding: 10px 12px; font-size: 11px; font-weight: 600; letter-spacing: 0.08em;
      text-transform: uppercase; color: var(--text-3); border-bottom: 1px solid var(--border);
    }
    td { padding: 12px; border-bottom: 1px solid rgba(255, 255, 255, 0.05); vertical-align: middle; }
    tr:hover td { background: rgba(255, 255, 255, 0.025); }

    /* Badges & Switches */
    .badge {
      display: inline-flex; align-items: center; gap: 5px;
      padding: 3px 9px; border-radius: var(--radius-pill); font-size: 11px; font-weight: 600;
      border: 1px solid var(--border); background: rgba(255, 255, 255, 0.05);
    }
    .badge-active { background: var(--emerald-dim); color: var(--emerald); border-color: rgba(52, 211, 153, 0.3); }
    .badge-warn { background: var(--amber-dim); color: var(--amber); border-color: rgba(251, 191, 36, 0.3); }
    .badge-revoked { background: var(--rose-dim); color: var(--rose); border-color: rgba(251, 113, 133, 0.3); }
    .badge-disabled { background: rgba(255, 255, 255, 0.06); color: var(--text-3); }

    .url-chip {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11.5px;
      color: rgba(255, 255, 255, 0.86); background: rgba(0, 0, 0, 0.36);
      padding: 4px 8px; border-radius: 8px; border: 1px solid rgba(255, 255, 255, 0.08);
      max-width: 240px; display: inline-block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }

    .switch { position: relative; display: inline-block; width: 40px; height: 22px; }
    .switch input { opacity: 0; width: 0; height: 0; }
    .slider {
      position: absolute; cursor: pointer; inset: 0; background: rgba(255, 255, 255, 0.1);
      border-radius: 24px; border: 1px solid var(--border); transition: 0.2s;
    }
    .slider:before {
      position: absolute; content: ""; height: 14px; width: 14px; left: 3px; bottom: 3px;
      background: #fff; border-radius: 50%; transition: 0.2s;
    }
    input:checked + .slider { background: rgba(255, 255, 255, 0.88); border-color: #fff; }
    input:checked + .slider:before { transform: translateX(18px); background: #090910; }

    .pool-strip {
      display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 16px;
      padding: 10px 14px; border-radius: 14px; background: rgba(255, 255, 255, 0.03); border: 1px solid var(--border);
    }

    .toast {
      position: fixed; right: 20px; bottom: 22px; z-index: 200;
      padding: 10px 16px; border-radius: var(--radius-pill);
      background: rgba(18, 18, 28, 0.94); border: 1px solid var(--border-strong);
      font-size: 12.5px; font-weight: 500; box-shadow: 0 14px 40px rgba(0, 0, 0, 0.5);
      display: none; align-items: center; gap: 8px;
    }

    @media (max-width: 720px) {
      .shell { padding: 12px 14px 48px; }
      .header { border-radius: 16px; }
    }
  </style>
</head>
<body>
  <div class="stage" id="admin-stage" data-theme="aurora" aria-hidden="true">
    <span class="stage__blob stage__blob--a"></span>
    <span class="stage__blob stage__blob--b"></span>
    <span class="stage__grid"></span>
    <span class="stage__grain"></span>
  </div>

  <div class="shell">
    <header class="header">
      <div class="brand-wrap">
        <span class="brand__mark" aria-hidden="true">
          <span></span><span></span><span></span><span></span>
        </span>
        <div class="brand-text">
          <span class="brand-title">ReZenOnance</span>
          <span class="brand-sub">master control console</span>
        </div>
      </div>

      <div class="header-actions">
        <div class="theme-dots" role="group" aria-label="Theme">
          <button class="theme-dot is-active" data-theme-btn="aurora" onclick="setTheme('aurora')" title="Aurora theme" aria-label="Aurora theme"></button>
          <button class="theme-dot" data-theme-btn="sunset" onclick="setTheme('sunset')" title="Sunset theme" aria-label="Sunset theme"></button>
          <button class="theme-dot" data-theme-btn="noir" onclick="setTheme('noir')" title="Noir theme" aria-label="Noir theme"></button>
          <button class="theme-dot" data-theme-btn="mono" onclick="setTheme('mono')" title="Mono theme" aria-label="Mono theme"></button>
        </div>
        <a href="/" class="btn btn-secondary btn-sm">Public Portal</a>
        <a href="/player" class="btn btn-secondary btn-sm">Web Player</a>
        <button class="btn btn-danger btn-sm" onclick="adminLogout()">Sign Out</button>
      </div>
    </header>

    <div class="console-head">
      <div>
        <span class="eyebrow">Operations &amp; Upstream Routing</span>
        <h1 class="display">Cluster <em>Control Center</em></h1>
      </div>
    </div>

    <!-- Overview Stats -->
    <div class="stats-grid">
      <div class="stat-card">
        <div class="stat-label">Minted Endpoints</div>
        <div class="stat-value" id="stat-total-addons">-</div>
        <span class="stat-sub">User &amp; personal slugs</span>
      </div>
      <div class="stat-card">
        <div class="stat-label">Active Providers</div>
        <div class="stat-value" id="stat-active-providers">-</div>
        <span class="stat-sub">Concurrent race pool</span>
      </div>
      <div class="stat-card">
        <div class="stat-label">Direct Qobuz Pool</div>
        <div class="stat-value" id="stat-qobuz-pool">-</div>
        <span class="stat-sub" id="stat-qobuz-countries">No accounts probed yet</span>
      </div>
      <div class="stat-card">
        <div class="stat-label">Direct Tidal Pool</div>
        <div class="stat-value" id="stat-tidal-pool">-</div>
        <span class="stat-sub" id="stat-tidal-countries">No accounts probed yet</span>
      </div>
      <div class="stat-card">
        <div class="stat-label">Community Cache (30d)</div>
        <div class="stat-value" id="stat-cache-summary">-</div>
        <span class="stat-sub" id="stat-cache-backend">Checking persistence...</span>
      </div>
      <div class="stat-card">
        <div class="stat-label">Gateway State</div>
        <div class="stat-value" id="stat-engine-state" style="color:var(--emerald);">OPERATIONAL</div>
        <span class="stat-sub">Master &amp; split endpoints</span>
      </div>
    </div>

    <!-- Emergency Freeze & Cache Flush -->
    <div class="panel">
      <div class="panel-header" style="margin-bottom:0;">
        <div>
          <div class="panel-title">Gateway &amp; Community Cache Controls</div>
          <p class="panel-desc">Freeze Master and split routes for maintenance, or flush active cached streams.</p>
        </div>
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          <button class="btn btn-secondary" id="btn-toggle-freeze" onclick="toggleGatewayFreeze()">Freeze Gateway</button>
          <button class="btn btn-danger" onclick="clearCommunityCache()">Clear Community Cache</button>
        </div>
      </div>
    </div>

    <!-- Tabs -->
    <div class="tabs" role="tablist">
      <button class="tab-btn active" id="tab-btn-providers" onclick="switchTab('providers')">Providers Pool</button>
      <button class="tab-btn" id="tab-btn-qobuz" onclick="switchTab('qobuz')">Qobuz Accounts</button>
      <button class="tab-btn" id="tab-btn-tidal" onclick="switchTab('tidal')">Tidal Accounts</button>
      <button class="tab-btn" id="tab-btn-addons" onclick="switchTab('addons')">User Addon Links</button>
      <button class="tab-btn" id="tab-btn-import" onclick="switchTab('import')">Benchmark Importer</button>
    </div>

    <!-- Tab 1: Providers -->
    <section id="tab-providers">
      <div class="panel">
        <div class="panel-header">
          <div>
            <div class="panel-title">Live Upstream Racing Pool</div>
            <p class="panel-desc">Enable or pause individual resolvers in the Master race without restarting the server.</p>
          </div>
          <button class="btn btn-secondary" onclick="loadProviders()">Refresh Pool</button>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Status</th>
                <th>Provider</th>
                <th>Type</th>
                <th>Endpoint</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody id="providers-table-body">
              <tr><td colspan="5" style="text-align:center; color:var(--text-3); padding:24px;">Loading providers...</td></tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- Tab 2: Qobuz Account Pool -->
    <section id="tab-qobuz" style="display:none;">
      <div class="panel" style="margin-bottom:18px;">
        <div class="panel-header">
          <div>
            <div class="panel-title">Add Direct Qobuz Account to Pool</div>
            <p class="panel-desc">Credentials are verified live via Qobuz login &amp; signed FLAC stream signature before activation. Secrets stay masked server-side.</p>
          </div>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            <button class="btn btn-secondary" id="btn-qobuz-check-all" onclick="checkAllQobuzHealth()">Probe All Health</button>
            <button class="btn btn-secondary" onclick="loadQobuzAccounts()">Refresh List</button>
          </div>
        </div>

        <div class="pool-strip" id="qobuz-health-strip">
          <span class="badge">Checking pool health...</span>
        </div>

        <form id="qobuz-add-form" onsubmit="addQobuzAccount(event)">
          <div class="form-grid">
            <div class="field-group">
              <label class="field-label" for="qb-country">Country Code</label>
              <select id="qb-country" class="select-field">
                ${countryOptionsHtml}
                <option value="CUSTOM">Other ISO code...</option>
              </select>
            </div>
            <div class="field-group" id="qb-country-custom-wrap" style="display:none;">
              <label class="field-label" for="qb-country-custom">Custom 2-Letter ISO</label>
              <input id="qb-country-custom" class="input-field" placeholder="e.g. SG, PL" maxlength="2" style="text-transform:uppercase;">
            </div>
            <div class="field-group">
              <label class="field-label" for="qb-userid">User ID (optional — auto-detected)</label>
              <input id="qb-userid" class="input-field" placeholder="Auto-resolved from token">
            </div>
            <div class="field-group">
              <label class="field-label" for="qb-appid">App ID</label>
              <input id="qb-appid" class="input-field" placeholder="e.g. 312369995" required>
            </div>
            <div class="field-group">
              <label class="field-label" for="qb-appsecret">App Secret</label>
              <input id="qb-appsecret" type="password" class="input-field" placeholder="32-char Qobuz app_secret" required>
            </div>
          </div>
          <div class="form-grid" style="grid-template-columns: minmax(0, 1fr) auto;">
            <div class="field-group">
              <label class="field-label" for="qb-token">User Auth Token</label>
              <input id="qb-token" type="password" class="input-field" placeholder="Paste Qobuz user_auth_token..." required>
            </div>
            <button type="submit" class="btn btn-primary" id="btn-qb-add" style="height:42px;">Verify &amp; Add Account</button>
          </div>
        </form>
        <div id="qobuz-add-feedback" class="feedback-box"></div>
      </div>

      <div class="panel">
        <div class="panel-header">
          <div>
            <div class="panel-title">Pool Health &amp; Configured Accounts</div>
            <p class="panel-desc">Track alive vs rate-limited vs expired accounts across regions and remove dead tokens immediately.</p>
          </div>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Health</th>
                <th>Country</th>
                <th>User ID &amp; Tier</th>
                <th>App ID &amp; Token</th>
                <th>Stats / Last Probe</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody id="qobuz-table-body">
              <tr><td colspan="6" style="text-align:center; color:var(--text-3); padding:24px;">Loading Qobuz pool...</td></tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- Tab 3: Tidal Account Pool (Hi-Res & Dolby Atmos) -->
    <section id="tab-tidal" style="display:none;">
      <div class="panel" style="margin-bottom:18px;">
        <div class="panel-header">
          <div>
            <div class="panel-title">Add Direct Tidal Account (Hi-Res &amp; Dolby Atmos)</div>
            <p class="panel-desc">Accepts OAuth <code>refresh_token</code> (<code>o2_refresh</code>) or <code>access_token</code> (<code>o2_access</code>), exchanges session tokens, checks active Premium/Hi-Res/Dolby Atmos entitlement, and validates playback.</p>
          </div>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            <button class="btn btn-secondary" id="btn-tidal-check-all" onclick="checkAllTidalHealth()">Probe All Health</button>
            <button class="btn btn-secondary" onclick="loadTidalAccounts()">Refresh List</button>
          </div>
        </div>

        <div class="pool-strip" id="tidal-health-strip">
          <span class="badge">Checking Tidal pool health...</span>
        </div>

        <form id="tidal-add-form" onsubmit="addTidalAccount(event)">
          <div class="form-grid">
            <div class="field-group">
              <label class="field-label" for="td-country">Country Code</label>
              <select id="td-country" class="select-field">
                ${tidalCountryOptionsHtml}
                <option value="CUSTOM">Other ISO code...</option>
              </select>
            </div>
            <div class="field-group" id="td-country-custom-wrap" style="display:none;">
              <label class="field-label" for="td-country-custom">Custom 2-Letter ISO</label>
              <input id="td-country-custom" class="input-field" placeholder="e.g. NZ, SG" maxlength="2" style="text-transform:uppercase;">
            </div>
            <div class="field-group">
              <label class="field-label" for="td-userid">User ID (optional — auto-detected)</label>
              <input id="td-userid" class="input-field" placeholder="e.g. 208679059">
            </div>
            <div class="field-group">
              <label class="field-label" for="td-clientid">Client ID (optional — auto-matched from JWT cid)</label>
              <input id="td-clientid" class="input-field" placeholder="Auto-detected if standard client">
            </div>
            <div class="field-group">
              <label class="field-label" for="td-clientsecret">Client Secret (optional — confidential apps)</label>
              <input id="td-clientsecret" type="password" class="input-field" placeholder="Leave blank for public/PKCE tokens">
            </div>
          </div>
          <div class="form-grid" style="grid-template-columns: minmax(0, 1fr) auto;">
            <div class="field-group">
              <label class="field-label" for="td-token">Tidal Refresh Token or Access Token</label>
              <input id="td-token" type="password" class="input-field" placeholder="Paste Tidal o2_refresh or o2_access JWT token..." required>
            </div>
            <button type="submit" class="btn btn-primary" id="btn-td-add" style="height:42px;">Verify &amp; Add Tidal</button>
          </div>
          <label style="display:flex; align-items:center; gap:8px; margin-top:10px; font-size:12px; color:var(--text-2); cursor:pointer;">
            <input type="checkbox" id="td-skip-probe">
            Allow active Premium account if local IP/client hits <code>subStatus 4005</code> stream geo-block during probe
          </label>
        </form>
        <div id="tidal-add-feedback" class="feedback-box"></div>

        <details style="margin-top:16px; border:1px solid var(--border); border-radius:14px; padding:12px 14px; background:rgba(255,255,255,0.025);">
          <summary style="cursor:pointer; font-size:12.5px; font-weight:600; color:var(--text);">How to Collect Tidal Credentials (Refresh Token / Access Token)</summary>
          <div style="margin-top:10px; display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:10px; font-size:12px; color:var(--text-2);">
            <div style="padding:10px; border-radius:10px; background:rgba(0,0,0,0.22); border:1px solid var(--border);">
              <strong style="color:var(--text); display:block; margin-bottom:4px;">1. CLI / Desktop Auth</strong>
              Run <code>tiddl auth login</code> or sign into <code>tidal-dl-ng</code> and open <code>~/tiddl.json</code> or <code>~/.config/tidal_dl_ng/token.json</code> to copy <code>refresh_token</code> / <code>token</code>.
            </div>
            <div style="padding:10px; border-radius:10px; background:rgba(0,0,0,0.22); border:1px solid var(--border);">
              <strong style="color:var(--text); display:block; margin-bottom:4px;">2. Web Player DevTools</strong>
              Open <code>listen.tidal.com</code>, press <code>F12 &rarr; Network</code>, filter <code>oauth2/token</code> or <code>playbackinfo</code>, and copy <code>refresh_token</code> or <code>Authorization: Bearer</code> token.
            </div>
            <div style="padding:10px; border-radius:10px; background:rgba(0,0,0,0.22); border:1px solid var(--border);">
              <strong style="color:var(--text); display:block; margin-bottom:4px;">3. User ID &amp; Region</strong>
              Paste only the token &amp; Country Code (e.g. <code>NZ</code>, <code>US</code>). ReZenOnance auto-extracts <code>uid</code> &amp; <code>cid</code> from the JWT and checks <code>/subscription</code>.
            </div>
            <div style="padding:10px; border-radius:10px; background:rgba(0,0,0,0.22); border:1px solid var(--border);">
              <strong style="color:var(--text); display:block; margin-bottom:4px;">4. Dolby Atmos &amp; Hi-Res</strong>
              Active Premium/Hi-Res accounts automatically unlock both <code>HI_RES_LOSSLESS</code> FLAC and <code>DOLBY_ATMOS</code> (<code>eac3</code>) streams on <code>/p/tidal</code> &amp; Master.
            </div>
          </div>
        </details>
      </div>

      <div class="panel">
        <div class="panel-header">
          <div>
            <div class="panel-title">Tidal Pool Health &amp; Configured Accounts</div>
            <p class="panel-desc">Monitor alive, rate-limited, and dead Tidal tokens across countries, including Dolby Atmos readiness &amp; expiry dates.</p>
          </div>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Health</th>
                <th>Country</th>
                <th>User ID &amp; Tier</th>
                <th>Client &amp; Tokens</th>
                <th>Stats / Last Probe</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody id="tidal-table-body">
              <tr><td colspan="6" style="text-align:center; color:var(--text-3); padding:24px;">Loading Tidal pool...</td></tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- Tab 4: User Addons -->
    <section id="tab-addons" style="display:none;">
      <div class="panel">
        <div class="panel-header">
          <div>
            <div class="panel-title">Generated User Addon Endpoints</div>
            <p class="panel-desc">Inspect claimed personal slugs and revoke compromised endpoints.</p>
          </div>
          <div style="display:flex; gap:8px;">
            <input type="text" id="addon-search-input" placeholder="Search email or slug..." class="input-field" style="width:220px;" onkeyup="handleAddonSearch(event)">
            <button class="btn btn-secondary" onclick="loadAddons()">Search</button>
          </div>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Status</th>
                <th>User / Email</th>
                <th>Addon Slug</th>
                <th>Created</th>
                <th>Daily Limit</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody id="addons-table-body">
              <tr><td colspan="6" style="text-align:center; color:var(--text-3); padding:24px;">Loading addons...</td></tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- Tab 4: Benchmark Importer -->
    <section id="tab-import" style="display:none;">
      <div class="panel">
        <div class="panel-header">
          <div>
            <div class="panel-title">Automated Benchmark Addon Importer</div>
            <p class="panel-desc">Test any external BitChord / Qobuz manifest URL and hot-attach passing mirrors to the Master racing pool.</p>
          </div>
        </div>
        <div style="max-width:680px;">
          <label class="field-label" for="import-url-input">Upstream Manifest URL</label>
          <div style="display:flex; gap:10px; margin-top:6px;">
            <input type="url" id="import-url-input" class="input-field" placeholder="https://example-addon.vercel.app/manifest.json">
            <button class="btn btn-primary" id="btn-import-addon" onclick="importAddonCandidate()" style="height:42px;">Run Benchmark &amp; Add</button>
          </div>
          <div id="import-feedback" class="feedback-box"></div>
        </div>
      </div>
    </section>
  </div>

  <!-- Login Overlay -->
  <div id="auth-screen" style="display:none;">
    <div class="login-card">
      <div class="login-icon">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
      </div>
      <h2 class="login-title">Master Admin Access</h2>
      <p style="font-size:13px; color:var(--text-2); margin-bottom:18px;">Enter the master key to unlock platform &amp; Qobuz pool controls.</p>
      <form onsubmit="handleAdminLogin(event)" style="display:flex; flex-direction:column; gap:12px;">
        <input type="password" id="admin-password-input" class="input-field" placeholder="Master Administrative Key" required autocomplete="current-password">
        <button type="submit" class="btn btn-primary" id="login-submit-btn" style="height:44px; width:100%;">Unlock Console</button>
      </form>
      <div id="login-error-msg" style="color:var(--rose); font-size:13px; margin-top:12px; display:none;"></div>
    </div>
  </div>

  <div id="toast-el" class="toast"></div>

  <script>
    var THEME_KEY = 'rezenonance:theme';
    var currentTab = 'providers';
    var gatewayIsFrozen = false;

    function esc(s) {
      return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    function setTheme(theme) {
      if (theme !== 'aurora' && theme !== 'sunset' && theme !== 'noir' && theme !== 'mono') return;
      document.documentElement.setAttribute('data-theme', theme);
      var stage = document.getElementById('admin-stage');
      if (stage) stage.setAttribute('data-theme', theme);
      try { localStorage.setItem(THEME_KEY, theme); } catch (e) {}
      document.querySelectorAll('[data-theme-btn]').forEach(function (b) {
        b.classList.toggle('is-active', b.getAttribute('data-theme-btn') === theme);
      });
    }

    function showToast(msg, isError) {
      var t = document.getElementById('toast-el');
      t.innerText = msg;
      t.style.display = 'flex';
      t.style.borderColor = isError ? 'rgba(251, 113, 133, 0.45)' : 'var(--border-strong)';
      t.style.color = isError ? 'var(--rose)' : 'var(--text)';
      clearTimeout(t._timer);
      t._timer = setTimeout(function() { t.style.display = 'none'; }, 2800);
    }

    function switchTab(name) {
      currentTab = name;
      document.querySelectorAll('.tab-btn').forEach(function(b) { b.classList.remove('active'); });
      var activeBtn = document.getElementById('tab-btn-' + name);
      if (activeBtn) activeBtn.classList.add('active');
      document.getElementById('tab-providers').style.display = name === 'providers' ? 'block' : 'none';
      document.getElementById('tab-qobuz').style.display = name === 'qobuz' ? 'block' : 'none';
      document.getElementById('tab-tidal').style.display = name === 'tidal' ? 'block' : 'none';
      document.getElementById('tab-addons').style.display = name === 'addons' ? 'block' : 'none';
      document.getElementById('tab-import').style.display = name === 'import' ? 'block' : 'none';

      if (name === 'providers') loadProviders();
      if (name === 'qobuz') loadQobuzAccounts();
      if (name === 'tidal') loadTidalAccounts();
      if (name === 'addons') loadAddons();
    }

    function applyFreezeUi(frozen) {
      gatewayIsFrozen = frozen === true;
      var stateEl = document.getElementById('stat-engine-state');
      var btn = document.getElementById('btn-toggle-freeze');
      if (stateEl) {
        stateEl.innerText = gatewayIsFrozen ? 'FROZEN' : 'OPERATIONAL';
        stateEl.style.color = gatewayIsFrozen ? 'var(--rose)' : 'var(--emerald)';
      }
      if (btn) {
        btn.innerText = gatewayIsFrozen ? 'Unfreeze Gateway' : 'Freeze Gateway';
        btn.className = gatewayIsFrozen ? 'btn btn-success' : 'btn btn-secondary';
      }
    }

    async function checkAuth() {
      try {
        var res = await fetch('/api/admin/overview');
        if (res.status === 401) {
          document.getElementById('auth-screen').style.display = 'flex';
          return false;
        }
        document.getElementById('auth-screen').style.display = 'none';
        var data = await res.json();
        if (data.ok) {
          document.getElementById('stat-total-addons').innerText = (data.totalAddons || 0).toLocaleString();
          document.getElementById('stat-active-providers').innerText = (data.activeProviders || 0) + ' Upstreams';
          applyFreezeUi(data.frozen === true);
        }
        loadCacheStats();
        loadQobuzAccounts();
        loadTidalAccounts();
        return true;
      } catch (err) {
        return false;
      }
    }

    async function handleAdminLogin(e) {
      e.preventDefault();
      var passInput = document.getElementById('admin-password-input');
      var errEl = document.getElementById('login-error-msg');
      var btn = document.getElementById('login-submit-btn');

      btn.disabled = true;
      btn.innerText = 'Verifying...';
      errEl.style.display = 'none';

      try {
        var res = await fetch('/api/admin/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: passInput.value })
        });
        var data = await res.json();
        if (res.ok && data.ok) {
          document.getElementById('auth-screen').style.display = 'none';
          passInput.value = '';
          loadOverview();
          loadProviders();
          loadQobuzAccounts();
          loadTidalAccounts();
        } else {
          errEl.innerText = data.error || 'Invalid credentials';
          errEl.style.display = 'block';
        }
      } catch (err) {
        errEl.innerText = 'Network error: ' + err.message;
        errEl.style.display = 'block';
      } finally {
        btn.disabled = false;
        btn.innerText = 'Unlock Console';
      }
    }

    async function adminLogout() {
      await fetch('/api/admin/logout', { method: 'POST' });
      document.getElementById('auth-screen').style.display = 'flex';
    }

    async function loadCacheStats() {
      try {
        var res = await fetch('/api/community', { cache: 'no-store' });
        if (!res.ok) return;
        var c = await res.json();
        var sumEl = document.getElementById('stat-cache-summary');
        var backEl = document.getElementById('stat-cache-backend');
        if (sumEl) sumEl.innerText = (c.cachedStreamsCount || 0) + ' · ' + (c.totalHits || 0) + ' hits';
        if (backEl) {
          var totalAttempts = (c.totalHits || 0) + (c.totalMisses || 0);
          var ratio = totalAttempts > 0 ? Math.round(((c.totalHits || 0) / totalAttempts) * 100) : 0;
          backEl.innerText = (c.persistenceBackend || 'disk+memory') + ' (' + ratio + '% hit ratio)';
        }
      } catch {}
    }

    async function loadOverview() {
      try {
        var res = await fetch('/api/admin/overview');
        if (res.ok) {
          var data = await res.json();
          document.getElementById('stat-total-addons').innerText = (data.totalAddons || 0).toLocaleString();
          document.getElementById('stat-active-providers').innerText = (data.activeProviders || 0) + ' Upstreams';
          applyFreezeUi(data.frozen === true);
        }
      } catch {}
      loadCacheStats();
    }

    async function toggleGatewayFreeze() {
      try {
        var res = await fetch('/api/admin/freeze', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ freeze: !gatewayIsFrozen })
        });
        var data = await res.json();
        if (res.ok && data.ok) {
          applyFreezeUi(data.frozen === true);
          showToast(data.frozen ? 'Gateway frozen for maintenance' : 'Gateway resumed');
        } else {
          showToast(data.error || 'Failed to toggle freeze', true);
        }
      } catch (err) {
        showToast('Error: ' + err.message, true);
      }
    }

    async function clearCommunityCache() {
      try {
        var res = await fetch('/api/admin/cache/clear', { method: 'POST' });
        var data = await res.json();
        if (res.ok && data.ok) {
          showToast('Community cache cleared');
          loadCacheStats();
        } else {
          showToast(data.error || 'Failed to clear cache', true);
        }
      } catch (err) {
        showToast('Error: ' + err.message, true);
      }
    }

    async function loadProviders() {
      var tbody = document.getElementById('providers-table-body');
      tbody.innerHTML = '<tr><td colspan="5" style="text-align:center; color:var(--text-3); padding:24px;">Refreshing pool...</td></tr>';
      try {
        var res = await fetch('/api/admin/providers');
        if (res.status === 401) return checkAuth();
        var data = await res.json();
        if (!data.providers || data.providers.length === 0) {
          tbody.innerHTML = '<tr><td colspan="5" style="text-align:center; color:var(--text-3); padding:24px;">No providers in pool</td></tr>';
          return;
        }
        tbody.innerHTML = data.providers.map(function(p) {
          var isChecked = p.enabled ? 'checked' : '';
          var statusBadge = p.enabled
            ? '<span class="badge badge-active">Active</span>'
            : '<span class="badge badge-disabled">Disabled</span>';
          var deleteBtn = p.type === 'remote-addon'
            ? '<button class="btn btn-danger btn-sm" data-del-prov="' + esc(p.id) + '">Delete</button>'
            : '<span style="color:var(--text-3); font-size:11px;">Built-in</span>';

          return '<tr>' +
            '<td>' + statusBadge + '</td>' +
            '<td><strong>' + esc(p.name) + '</strong><br><span style="font-size:11px; color:var(--text-3); font-family:monospace;">' + esc(p.id) + '</span></td>' +
            '<td><span class="badge badge-disabled">' + esc(p.type || 'built-in') + '</span></td>' +
            '<td><span class="url-chip">' + esc(p.baseUrl || 'native') + '</span></td>' +
            '<td><div style="display:flex; align-items:center; gap:10px;">' +
              '<label class="switch"><input type="checkbox" ' + isChecked + ' data-toggle-prov="' + esc(p.id) + '"><span class="slider"></span></label>' +
              deleteBtn +
            '</div></td>' +
          '</tr>';
        }).join('');

        tbody.querySelectorAll('[data-toggle-prov]').forEach(function(inp) {
          inp.addEventListener('change', function() { toggleProvider(inp.getAttribute('data-toggle-prov'), inp.checked); });
        });
        tbody.querySelectorAll('[data-del-prov]').forEach(function(btn) {
          btn.addEventListener('click', function() { deleteProvider(btn.getAttribute('data-del-prov')); });
        });
      } catch (err) {
        tbody.innerHTML = '<tr><td colspan="5" style="text-align:center; color:var(--rose); padding:24px;">Error: ' + esc(err.message) + '</td></tr>';
      }
    }

    async function toggleProvider(id, enabled) {
      try {
        var res = await fetch('/api/admin/providers/toggle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: id, enabled: enabled })
        });
        var data = await res.json();
        if (res.ok && data.ok) {
          showToast(id + (enabled ? ' enabled' : ' disabled'));
          loadProviders();
          loadOverview();
        } else {
          showToast('Toggle failed: ' + (data.error || 'Unknown error'), true);
          loadProviders();
        }
      } catch (err) {
        showToast('Error: ' + err.message, true);
        loadProviders();
      }
    }

    async function deleteProvider(id) {
      if (!confirm('Remove ' + id + ' from provider pool?')) return;
      try {
        var res = await fetch('/api/admin/providers/' + encodeURIComponent(id), { method: 'DELETE' });
        var data = await res.json();
        if (res.ok && data.ok) {
          showToast('Provider removed');
          loadProviders();
          loadOverview();
        } else {
          showToast('Delete failed', true);
        }
      } catch (err) {
        showToast('Error: ' + err.message, true);
      }
    }

    // Qobuz Account Pool Handlers
    function renderPoolStats(summary) {
      if (!summary) return;
      var statVal = document.getElementById('stat-qobuz-pool');
      var statSub = document.getElementById('stat-qobuz-countries');
      var strip = document.getElementById('qobuz-health-strip');
      if (statVal) statVal.innerText = (summary.alive || 0) + ' / ' + (summary.total || 0);
      if (statSub) {
        statSub.innerText = summary.countries && summary.countries.length > 0
          ? 'Regions: ' + summary.countries.join(', ') + ' (' + summary.persistenceBackend + ')'
          : 'No accounts added yet';
      }
      if (strip) {
        strip.innerHTML =
          '<span class="badge badge-active">Alive: ' + (summary.alive || 0) + '</span>' +
          '<span class="badge badge-warn">Rate Limited: ' + (summary.rateLimited || 0) + '</span>' +
          '<span class="badge badge-revoked">Dead / Paused: ' + (summary.dead || 0) + '</span>' +
          '<span class="badge">Regions: ' + (summary.countries && summary.countries.length ? esc(summary.countries.join(', ')) : 'None') + '</span>' +
          '<span class="badge">Store: ' + esc(summary.persistenceBackend || 'disk+memory') + '</span>';
      }
    }

    async function loadQobuzAccounts() {
      var tbody = document.getElementById('qobuz-table-body');
      try {
        var res = await fetch('/api/admin/qobuz-accounts', { cache: 'no-store' });
        if (res.status === 401) return checkAuth();
        var data = await res.json();
        if (data.summary) renderPoolStats(data.summary);

        if (!tbody) return;
        if (!data.accounts || data.accounts.length === 0) {
          tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; color:var(--text-3); padding:24px;">Pool is empty. Verify &amp; add a Qobuz account above.</td></tr>';
          return;
        }

        tbody.innerHTML = data.accounts.map(function(acc) {
          var badge = acc.status === 'alive' && acc.enabled
            ? '<span class="badge badge-active">ALIVE</span>'
            : acc.status === 'rate_limited'
              ? '<span class="badge badge-warn">RATE LIMITED</span>'
              : !acc.enabled
                ? '<span class="badge badge-disabled">PAUSED</span>'
                : '<span class="badge badge-revoked">DEAD</span>';

          var latencyTxt = typeof acc.lastLatencyMs === 'number' ? acc.lastLatencyMs + 'ms' : 'untested';
          var checkAgo = acc.lastCheckedAt ? new Date(acc.lastCheckedAt).toLocaleString() : 'Never';
          var errLine = acc.lastError ? '<div style="font-size:11px; color:var(--rose); margin-top:2px;">' + esc(acc.lastError) + '</div>' : '';

          return '<tr>' +
            '<td>' + badge + '</td>' +
            '<td><span class="badge">' + esc(acc.countryCode) + '</span></td>' +
            '<td><strong>' + esc(acc.userId) + '</strong><br><span style="font-size:11px; color:var(--text-3);">' + esc(acc.subscriptionLabel) + ' &middot; ' + esc(acc.source) + '</span></td>' +
            '<td><span class="url-chip">app: ' + esc(acc.appId) + '</span><br><span style="font-size:11px; color:var(--text-3); font-family:monospace;">tok: ' + esc(acc.tokenPreview) + '</span></td>' +
            '<td><span>' + acc.successCount + ' ok / ' + acc.failureCount + ' fail &middot; ' + esc(latencyTxt) + '</span><br><span style="font-size:11px; color:var(--text-3);">Checked: ' + esc(checkAgo) + '</span>' + errLine + '</td>' +
            '<td><div style="display:flex; gap:6px; align-items:center; flex-wrap:wrap;">' +
              '<button class="btn btn-secondary btn-sm" data-qb-probe="' + esc(acc.id) + '">Probe</button>' +
              '<button class="btn btn-secondary btn-sm" data-qb-toggle="' + esc(acc.id) + '" data-qb-enabled="' + (!acc.enabled ? '1' : '0') + '">' + (acc.enabled ? 'Pause' : 'Enable') + '</button>' +
              '<button class="btn btn-danger btn-sm" data-qb-del="' + esc(acc.id) + '">Remove</button>' +
            '</div></td>' +
          '</tr>';
        }).join('');

        tbody.querySelectorAll('[data-qb-probe]').forEach(function(btn) {
          btn.addEventListener('click', function() { checkQobuzAccount(btn.getAttribute('data-qb-probe'), btn); });
        });
        tbody.querySelectorAll('[data-qb-toggle]').forEach(function(btn) {
          btn.addEventListener('click', function() { toggleQobuzAccount(btn.getAttribute('data-qb-toggle'), btn.getAttribute('data-qb-enabled') === '1'); });
        });
        tbody.querySelectorAll('[data-qb-del]').forEach(function(btn) {
          btn.addEventListener('click', function() { removeQobuzAccount(btn.getAttribute('data-qb-del')); });
        });
      } catch (err) {
        if (tbody) tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; color:var(--rose); padding:24px;">Error loading Qobuz pool: ' + esc(err.message) + '</td></tr>';
      }
    }

    async function addQobuzAccount(e) {
      e.preventDefault();
      var countrySel = document.getElementById('qb-country').value;
      var countryCustom = document.getElementById('qb-country-custom').value.trim().toUpperCase();
      var countryCode = countrySel === 'CUSTOM' ? countryCustom : countrySel;
      var userId = document.getElementById('qb-userid').value.trim();
      var appId = document.getElementById('qb-appid').value.trim();
      var appSecret = document.getElementById('qb-appsecret').value.trim();
      var userAuthToken = document.getElementById('qb-token').value.trim();
      var btn = document.getElementById('btn-qb-add');
      var fb = document.getElementById('qobuz-add-feedback');

      btn.disabled = true;
      btn.innerText = 'Verifying live on Qobuz...';
      fb.style.display = 'block';
      fb.style.background = 'rgba(255, 255, 255, 0.06)';
      fb.style.color = 'var(--text-2)';
      fb.style.border = '1px solid var(--border)';
      fb.innerText = 'Checking /user/login + signing /track/getFileUrl stream probe...';

      try {
        var res = await fetch('/api/admin/qobuz-accounts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ countryCode: countryCode, userId: userId, appId: appId, appSecret: appSecret, userAuthToken: userAuthToken })
        });
        var data = await res.json();
        if (res.ok && data.ok) {
          fb.style.background = 'var(--emerald-dim)';
          fb.style.color = 'var(--emerald)';
          fb.style.border = '1px solid rgba(52, 211, 153, 0.35)';
          fb.innerHTML = '<strong>Account Verified &amp; Added to Pool!</strong> &mdash; Country: ' + esc(data.account.countryCode) +
            ', User ID: ' + esc(data.account.userId) +
            ', Tier: ' + esc(data.account.subscriptionLabel) +
            ', Latency: ' + esc((data.account.lastLatencyMs || 0) + 'ms');
          document.getElementById('qb-token').value = '';
          document.getElementById('qb-appsecret').value = '';
          document.getElementById('qb-userid').value = '';
          showToast('Qobuz account verified & added');
          loadQobuzAccounts();
        } else {
          fb.style.background = 'var(--rose-dim)';
          fb.style.color = 'var(--rose)';
          fb.style.border = '1px solid rgba(251, 113, 133, 0.35)';
          fb.innerHTML = '<strong>Verification Failed:</strong> ' + esc(data.error || 'Rejected by Qobuz');
        }
      } catch (err) {
        fb.style.background = 'var(--rose-dim)';
        fb.style.color = 'var(--rose)';
        fb.innerHTML = '<strong>Network Error:</strong> ' + esc(err.message);
      } finally {
        btn.disabled = false;
        btn.innerText = 'Verify & Add Account';
      }
    }

    async function checkQobuzAccount(id, btn) {
      if (btn) { btn.disabled = true; btn.innerText = 'Probing...'; }
      try {
        var res = await fetch('/api/admin/qobuz-accounts/' + encodeURIComponent(id) + '/check', { method: 'POST' });
        var data = await res.json();
        if (res.ok && data.ok) {
          showToast('Status: ' + data.account.status.toUpperCase());
          loadQobuzAccounts();
        } else {
          showToast(data.error || 'Probe failed', true);
        }
      } catch (err) {
        showToast('Probe error: ' + err.message, true);
      } finally {
        if (btn) { btn.disabled = false; btn.innerText = 'Probe'; }
      }
    }

    async function checkAllQobuzHealth() {
      var btn = document.getElementById('btn-qobuz-check-all');
      if (btn) { btn.disabled = true; btn.innerText = 'Probing all accounts...'; }
      try {
        var res = await fetch('/api/admin/qobuz-accounts/check-all', { method: 'POST' });
        var data = await res.json();
        if (res.ok && data.ok) {
          showToast('All Qobuz pool accounts probed');
          loadQobuzAccounts();
        } else {
          showToast('Health check failed', true);
        }
      } catch (err) {
        showToast('Error: ' + err.message, true);
      } finally {
        if (btn) { btn.disabled = false; btn.innerText = 'Probe All Health'; }
      }
    }

    async function toggleQobuzAccount(id, enabled) {
      try {
        var res = await fetch('/api/admin/qobuz-accounts/' + encodeURIComponent(id) + '/toggle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: enabled })
        });
        var data = await res.json();
        if (res.ok && data.ok) {
          showToast(enabled ? 'Account enabled in pool' : 'Account paused');
          loadQobuzAccounts();
        } else {
          showToast('Toggle failed', true);
        }
      } catch (err) {
        showToast('Error: ' + err.message, true);
      }
    }

    async function removeQobuzAccount(id) {
      if (!confirm('Permanently remove this Qobuz account from the pool?')) return;
      try {
        var res = await fetch('/api/admin/qobuz-accounts/' + encodeURIComponent(id), { method: 'DELETE' });
        var data = await res.json();
        if (res.ok && data.ok) {
          showToast('Account removed from pool');
          loadQobuzAccounts();
        } else {
          showToast(data.error || 'Remove failed', true);
        }
      } catch (err) {
        showToast('Error: ' + err.message, true);
      }
    }

    // Tidal Account Pool Handlers
    function renderTidalPoolStats(summary) {
      if (!summary) return;
      var statVal = document.getElementById('stat-tidal-pool');
      var statSub = document.getElementById('stat-tidal-countries');
      var strip = document.getElementById('tidal-health-strip');
      if (statVal) statVal.innerText = (summary.alive || 0) + ' / ' + (summary.total || 0);
      if (statSub) {
        statSub.innerText = summary.countries && summary.countries.length > 0
          ? 'Regions: ' + summary.countries.join(', ') + ' (' + (summary.dolbyAtmosReady || 0) + ' Atmos ready)'
          : 'No accounts added yet';
      }
      if (strip) {
        strip.innerHTML =
          '<span class="badge badge-active">Alive: ' + (summary.alive || 0) + '</span>' +
          '<span class="badge badge-warn">Rate Limited: ' + (summary.rateLimited || 0) + '</span>' +
          '<span class="badge badge-revoked">Dead / Paused: ' + (summary.dead || 0) + '</span>' +
          '<span class="badge badge-active">Atmos Ready: ' + (summary.dolbyAtmosReady || 0) + '</span>' +
          '<span class="badge">Regions: ' + (summary.countries && summary.countries.length ? esc(summary.countries.join(', ')) : 'None') + '</span>' +
          '<span class="badge">Store: ' + esc(summary.persistenceBackend || 'disk+memory') + '</span>';
      }
    }

    async function loadTidalAccounts() {
      var tbody = document.getElementById('tidal-table-body');
      try {
        var res = await fetch('/api/admin/tidal-accounts', { cache: 'no-store' });
        if (res.status === 401) return checkAuth();
        var data = await res.json();
        if (data.summary) renderTidalPoolStats(data.summary);

        if (!tbody) return;
        if (!data.accounts || data.accounts.length === 0) {
          tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; color:var(--text-3); padding:24px;">Tidal pool is empty. Verify &amp; add a Tidal account above.</td></tr>';
          return;
        }

        tbody.innerHTML = data.accounts.map(function(acc) {
          var badge = acc.status === 'alive' && acc.enabled
            ? '<span class="badge badge-active">ALIVE</span>'
            : acc.status === 'rate_limited'
              ? '<span class="badge badge-warn">RATE LIMITED</span>'
              : !acc.enabled
                ? '<span class="badge badge-disabled">PAUSED</span>'
                : '<span class="badge badge-revoked">DEAD</span>';

          var atmosBadge = acc.supportsDolbyAtmos ? '<span class="badge badge-active" style="margin-left:4px;">ATMOS</span>' : '';
          var validLine = acc.validUntil ? '<br><span style="font-size:11px; color:var(--text-3);">Valid until: ' + esc(String(acc.validUntil).slice(0, 10)) + '</span>' : '';
          var latencyTxt = typeof acc.lastLatencyMs === 'number' ? acc.lastLatencyMs + 'ms' : 'untested';
          var checkAgo = acc.lastCheckedAt ? new Date(acc.lastCheckedAt).toLocaleString() : 'Never';
          var errLine = acc.lastError ? '<div style="font-size:11px; color:var(--rose); margin-top:2px;">' + esc(acc.lastError) + '</div>' : '';

          return '<tr>' +
            '<td>' + badge + '</td>' +
            '<td><span class="badge">' + esc(acc.countryCode) + '</span></td>' +
            '<td><strong>' + esc(acc.userId) + '</strong>' + atmosBadge + '<br><span style="font-size:11px; color:var(--text-3);">' + esc(acc.subscriptionLabel) + ' &middot; ' + esc(acc.source) + '</span>' + validLine + '</td>' +
            '<td><span class="url-chip">cid: ' + esc(acc.clientId || 'auto') + '</span><br><span style="font-size:11px; color:var(--text-3); font-family:monospace;">rt: ' + esc(acc.refreshTokenPreview) + '</span></td>' +
            '<td><span>' + acc.successCount + ' ok / ' + acc.failureCount + ' fail &middot; ' + esc(latencyTxt) + '</span><br><span style="font-size:11px; color:var(--text-3);">Checked: ' + esc(checkAgo) + '</span>' + errLine + '</td>' +
            '<td><div style="display:flex; gap:6px; align-items:center; flex-wrap:wrap;">' +
              '<button class="btn btn-secondary btn-sm" data-td-probe="' + esc(acc.id) + '">Probe</button>' +
              '<button class="btn btn-secondary btn-sm" data-td-toggle="' + esc(acc.id) + '" data-td-enabled="' + (!acc.enabled ? '1' : '0') + '">' + (acc.enabled ? 'Pause' : 'Enable') + '</button>' +
              '<button class="btn btn-danger btn-sm" data-td-del="' + esc(acc.id) + '">Remove</button>' +
            '</div></td>' +
          '</tr>';
        }).join('');

        tbody.querySelectorAll('[data-td-probe]').forEach(function(btn) {
          btn.addEventListener('click', function() { checkTidalAccount(btn.getAttribute('data-td-probe'), btn); });
        });
        tbody.querySelectorAll('[data-td-toggle]').forEach(function(btn) {
          btn.addEventListener('click', function() { toggleTidalAccount(btn.getAttribute('data-td-toggle'), btn.getAttribute('data-td-enabled') === '1'); });
        });
        tbody.querySelectorAll('[data-td-del]').forEach(function(btn) {
          btn.addEventListener('click', function() { removeTidalAccount(btn.getAttribute('data-td-del')); });
        });
      } catch (err) {
        if (tbody) tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; color:var(--rose); padding:24px;">Error loading Tidal pool: ' + esc(err.message) + '</td></tr>';
      }
    }

    async function addTidalAccount(e) {
      e.preventDefault();
      var countrySel = document.getElementById('td-country').value;
      var countryCustom = document.getElementById('td-country-custom').value.trim().toUpperCase();
      var countryCode = countrySel === 'CUSTOM' ? countryCustom : countrySel;
      var userId = document.getElementById('td-userid').value.trim();
      var clientId = document.getElementById('td-clientid').value.trim();
      var clientSecret = document.getElementById('td-clientsecret').value.trim();
      var token = document.getElementById('td-token').value.trim();
      var skipStreamProbe = Boolean(document.getElementById('td-skip-probe')?.checked);
      var btn = document.getElementById('btn-td-add');
      var fb = document.getElementById('tidal-add-feedback');

      btn.disabled = true;
      btn.innerText = 'Verifying live on Tidal...';
      fb.style.display = 'block';
      fb.style.background = 'rgba(255, 255, 255, 0.06)';
      fb.style.color = 'var(--text-2)';
      fb.style.border = '1px solid var(--border)';
      fb.innerText = 'Exchanging Tidal OAuth token & verifying Premium / Hi-Res / Dolby Atmos subscription...';

      try {
        var res = await fetch('/api/admin/tidal-accounts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            countryCode: countryCode,
            userId: userId,
            clientId: clientId,
            clientSecret: clientSecret,
            token: token,
            skipStreamProbe: skipStreamProbe
          })
        });
        var data = await res.json();
        if (res.ok && data.ok) {
          fb.style.background = 'var(--emerald-dim)';
          fb.style.color = 'var(--emerald)';
          fb.style.border = '1px solid rgba(52, 211, 153, 0.35)';
          fb.innerHTML = '<strong>Tidal Account Verified &amp; Added!</strong> &mdash; Country: ' + esc(data.account.countryCode) +
            ', User ID: ' + esc(data.account.userId) +
            ', Tier: ' + esc(data.account.subscriptionLabel) +
            ', Atmos Ready: ' + (data.account.supportsDolbyAtmos ? 'YES' : 'NO') +
            ', Latency: ' + esc((data.account.lastLatencyMs || 0) + 'ms');
          document.getElementById('td-token').value = '';
          document.getElementById('td-clientsecret').value = '';
          document.getElementById('td-userid').value = '';
          showToast('Tidal account verified & added');
          loadTidalAccounts();
        } else {
          fb.style.background = 'var(--rose-dim)';
          fb.style.color = 'var(--rose)';
          fb.style.border = '1px solid rgba(251, 113, 133, 0.35)';
          fb.innerHTML = '<strong>Verification Failed:</strong> ' + esc(data.error || 'Rejected by Tidal');
        }
      } catch (err) {
        fb.style.background = 'var(--rose-dim)';
        fb.style.color = 'var(--rose)';
        fb.innerHTML = '<strong>Network Error:</strong> ' + esc(err.message);
      } finally {
        btn.disabled = false;
        btn.innerText = 'Verify & Add Tidal';
      }
    }

    async function checkTidalAccount(id, btn) {
      if (btn) { btn.disabled = true; btn.innerText = 'Probing...'; }
      try {
        var res = await fetch('/api/admin/tidal-accounts/' + encodeURIComponent(id) + '/check', { method: 'POST' });
        var data = await res.json();
        if (res.ok && data.ok) {
          showToast('Tidal Status: ' + data.account.status.toUpperCase());
          loadTidalAccounts();
        } else {
          showToast(data.error || 'Probe failed', true);
        }
      } catch (err) {
        showToast('Probe error: ' + err.message, true);
      } finally {
        if (btn) { btn.disabled = false; btn.innerText = 'Probe'; }
      }
    }

    async function checkAllTidalHealth() {
      var btn = document.getElementById('btn-tidal-check-all');
      if (btn) { btn.disabled = true; btn.innerText = 'Probing all accounts...'; }
      try {
        var res = await fetch('/api/admin/tidal-accounts/check-all', { method: 'POST' });
        var data = await res.json();
        if (res.ok && data.ok) {
          showToast('All Tidal pool accounts probed');
          loadTidalAccounts();
        } else {
          showToast('Health check failed', true);
        }
      } catch (err) {
        showToast('Error: ' + err.message, true);
      } finally {
        if (btn) { btn.disabled = false; btn.innerText = 'Probe All Health'; }
      }
    }

    async function toggleTidalAccount(id, enabled) {
      try {
        var res = await fetch('/api/admin/tidal-accounts/' + encodeURIComponent(id) + '/toggle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: enabled })
        });
        var data = await res.json();
        if (res.ok && data.ok) {
          showToast(enabled ? 'Tidal account enabled in pool' : 'Tidal account paused');
          loadTidalAccounts();
        } else {
          showToast('Toggle failed', true);
        }
      } catch (err) {
        showToast('Error: ' + err.message, true);
      }
    }

    async function removeTidalAccount(id) {
      if (!confirm('Permanently remove this Tidal account from the pool?')) return;
      try {
        var res = await fetch('/api/admin/tidal-accounts/' + encodeURIComponent(id), { method: 'DELETE' });
        var data = await res.json();
        if (res.ok && data.ok) {
          showToast('Tidal account removed from pool');
          loadTidalAccounts();
        } else {
          showToast(data.error || 'Remove failed', true);
        }
      } catch (err) {
        showToast('Error: ' + err.message, true);
      }
    }

    // Importer & User Addons
    async function importAddonCandidate() {
      var input = document.getElementById('import-url-input');
      var btn = document.getElementById('btn-import-addon');
      var fb = document.getElementById('import-feedback');
      var url = input.value.trim();
      if (!url) return showToast('Enter a manifest URL', true);

      btn.disabled = true;
      btn.innerText = 'Benchmarking...';
      fb.style.display = 'block';
      fb.style.background = 'rgba(255, 255, 255, 0.05)';
      fb.style.color = 'var(--text-2)';
      fb.style.border = '1px solid var(--border)';
      fb.innerText = 'Probing ' + url + '...';

      try {
        var res = await fetch('/api/admin/providers/test-import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ manifestUrl: url })
        });
        var data = await res.json();
        if (res.ok && data.ok) {
          fb.style.background = 'var(--emerald-dim)';
          fb.style.color = 'var(--emerald)';
          fb.style.border = '1px solid rgba(52, 211, 153, 0.35)';
          fb.innerHTML = '<strong>Benchmark Passed:</strong> ' + esc(data.provider.name) + ' (' + data.details.latencyMs + 'ms, ' + esc(data.details.sampleTitle) + ')';
          input.value = '';
          showToast('Provider added to pool');
          loadOverview();
        } else {
          fb.style.background = 'var(--rose-dim)';
          fb.style.color = 'var(--rose)';
          fb.style.border = '1px solid rgba(251, 113, 133, 0.35)';
          fb.innerHTML = '<strong>Benchmark Failed:</strong> ' + esc(data.error || 'Validation failed');
        }
      } catch (err) {
        fb.style.background = 'var(--rose-dim)';
        fb.style.color = 'var(--rose)';
        fb.innerHTML = '<strong>Request Failed:</strong> ' + esc(err.message);
      } finally {
        btn.disabled = false;
        btn.innerText = 'Run Benchmark & Add';
      }
    }

    function handleAddonSearch(e) {
      if (e.key === 'Enter') loadAddons();
    }

    async function loadAddons() {
      var tbody = document.getElementById('addons-table-body');
      var query = (document.getElementById('addon-search-input')?.value || '').trim();
      tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; color:var(--text-3); padding:24px;">Loading endpoints...</td></tr>';
      try {
        var url = '/api/admin/addons?limit=50' + (query ? '&search=' + encodeURIComponent(query) : '');
        var res = await fetch(url);
        if (res.status === 401) return checkAuth();
        var data = await res.json();
        if (!data.addons || data.addons.length === 0) {
          tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; color:var(--text-3); padding:24px;">No matching addons found</td></tr>';
          return;
        }
        tbody.innerHTML = data.addons.map(function(a) {
          var isRevoked = a.is_revoked === true;
          var badge = isRevoked ? '<span class="badge badge-revoked">REVOKED</span>' : '<span class="badge badge-active">ACTIVE</span>';
          var fullUrl = window.location.origin + '/u/' + a.addon_slug + '/manifest.json';
          var dateStr = a.created_at ? new Date(a.created_at).toLocaleDateString() : 'N/A';
          return '<tr>' +
            '<td>' + badge + '</td>' +
            '<td><strong>' + esc(a.email || 'Anonymous') + '</strong></td>' +
            '<td><span class="url-chip" title="' + esc(fullUrl) + '">' + esc(a.addon_slug) + '</span> ' +
              '<button class="btn btn-secondary btn-sm" data-copy-slug="' + esc(fullUrl) + '">Copy</button></td>' +
            '<td>' + esc(dateStr) + '</td>' +
            '<td>' + (a.daily_limit || 300) + ' / day</td>' +
            '<td><button class="btn ' + (isRevoked ? 'btn-success' : 'btn-danger') + ' btn-sm" data-rev-slug="' + esc(a.addon_slug) + '" data-rev-next="' + (!isRevoked ? '1' : '0') + '">' + (isRevoked ? 'Restore' : 'Revoke') + '</button></td>' +
          '</tr>';
        }).join('');

        tbody.querySelectorAll('[data-copy-slug]').forEach(function(btn) {
          btn.addEventListener('click', function() {
            navigator.clipboard.writeText(btn.getAttribute('data-copy-slug')).then(function() { showToast('Gateway URL copied'); });
          });
        });
        tbody.querySelectorAll('[data-rev-slug]').forEach(function(btn) {
          btn.addEventListener('click', function() { toggleAddonRevocation(btn.getAttribute('data-rev-slug'), btn.getAttribute('data-rev-next') === '1'); });
        });
      } catch (err) {
        tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; color:var(--rose); padding:24px;">Error: ' + esc(err.message) + '</td></tr>';
      }
    }

    async function toggleAddonRevocation(slug, isRevoked) {
      try {
        var res = await fetch('/api/admin/addon/revoke', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ slug: slug, isRevoked: isRevoked })
        });
        var data = await res.json();
        if (res.ok && data.ok) {
          showToast(slug + (isRevoked ? ' revoked' : ' restored'));
          loadAddons();
        } else {
          showToast('Update failed', true);
        }
      } catch (err) {
        showToast('Error: ' + err.message, true);
      }
    }

    document.addEventListener('DOMContentLoaded', function() {
      try {
        var saved = localStorage.getItem(THEME_KEY);
        if (saved) setTheme(saved);
      } catch {}

      var sel = document.getElementById('qb-country');
      if (sel) {
        sel.addEventListener('change', function() {
          document.getElementById('qb-country-custom-wrap').style.display = sel.value === 'CUSTOM' ? 'flex' : 'none';
        });
      }

      var tdSel = document.getElementById('td-country');
      if (tdSel) {
        tdSel.addEventListener('change', function() {
          document.getElementById('td-country-custom-wrap').style.display = tdSel.value === 'CUSTOM' ? 'flex' : 'none';
        });
      }

      checkAuth().then(function(authed) {
        if (authed) {
          loadOverview();
          loadProviders();
        }
      });
    });
  </script>
</body>
</html>`;
}
