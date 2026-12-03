/**
 * Lyrics providers for the ReZenOnance player.
 *
 * YouLy+ (LyricsPlus backend) is preferred because it returns line- and
 * word-level timing. LRCLIB remains the fallback for line-synced and plain
 * lyrics.
 */

export interface LyricWord {
  /** Start time in seconds. */
  t: number;
  /** Duration in seconds. */
  d?: number;
  text: string;
}

export interface LyricLine {
  /** Start time in seconds. */
  t: number;
  text: string;
  words?: LyricWord[];
}

export interface LyricsResult {
  provider: 'youlyplus' | 'lrclib';
  source?: string;
  synced: boolean;
  wordSynced: boolean;
  lines: LyricLine[];
}

export type LyricsProviderChoice = 'auto' | 'youlyplus' | 'lrclib';

export const YOULYPLUS_MIRRORS = [
  'https://lyricsplus.binimum.org',
  'https://lyricsplus.atomix.one',
  'https://lyricsplus.prjktla.workers.dev',
  'https://lyricsplus-seven.vercel.app',
  'https://lyricsplus.prjktla.my.id',
];

const REQUEST_TIMEOUT_MS = 8000;
const CACHE_TTL_MS = 60 * 60 * 1000;
const CACHE_LIMIT = 600;

const cache = new Map<string, { at: number; value: LyricsResult | null }>();

function cacheKey(params: LyricsQuery): string {
  return [params.title, params.artist, params.album ?? '', params.duration ?? '', params.provider].join('\u0000').toLowerCase();
}

function readCache(key: string): LyricsResult | null | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    cache.delete(key);
    return undefined;
  }
  return hit.value;
}

function writeCache(key: string, value: LyricsResult | null): void {
  if (cache.size >= CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  cache.set(key, { at: Date.now(), value });
}

async function fetchJson(url: string, timeoutMs = REQUEST_TIMEOUT_MS): Promise<any | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'ReZenOnance/1.0 (+https://github.com/KATx-dev/ReZenOnance)',
        'X-Client-Package': 'ReZenOnance <https://github.com/KATx-dev/ReZenOnance>',
      },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return (await res.json()) as any;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function seconds(value: unknown): number | undefined {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return n;
}

/** Parse a standard LRC document into timed lines. */
export function parseLrc(lrc: string): LyricLine[] {
  const lines: Array<LyricLine & { order: number }> = [];
  lrc.split(/\r?\n/).forEach((rawLine, order) => {
    const stamps = [...rawLine.matchAll(/\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g)];
    if (stamps.length === 0) return;
    const text = rawLine.replace(/\[[^\]]*\]/g, '').trim();
    if (!text) return;
    for (const stamp of stamps) {
      const min = Number(stamp[1]);
      const sec = Number(stamp[2]);
      const fracRaw = stamp[3] ?? '';
      const frac = fracRaw ? Number(`0.${fracRaw.padEnd(3, '0').slice(0, 3)}`) : 0;
      lines.push({ t: min * 60 + sec + frac, text, order });
    }
  });
  return lines
    .sort((a, b) => a.t - b.t || a.order - b.order)
    .map(({ order: _order, ...line }) => line);
}

/** Convert the LyricsPlus KPoe payload (ms timings) into the player shape. */
export function parseLyricsPlus(payload: any): LyricsResult | null {
  const root = payload?.data && !payload?.lyrics ? payload.data : payload;
  if (!root) return null;

  const source = typeof root?.metadata?.source === 'string' ? root.metadata.source : undefined;

  if (typeof root.lyrics === 'string') {
    const lines = parseLrc(root.lyrics);
    if (lines.length === 0) return null;
    return { provider: 'youlyplus', source, synced: true, wordSynced: false, lines };
  }

  if (!Array.isArray(root.lyrics)) return null;

  const lines: LyricLine[] = [];
  let wordSynced = false;

  for (const entry of root.lyrics) {
    const startMs = seconds(entry?.time);
    if (startMs === undefined) continue;
    const text = String(entry?.text ?? '').trim();
    if (!text) continue;

    const words: LyricWord[] = [];
    if (Array.isArray(entry?.syllabus)) {
      for (const syllable of entry.syllabus) {
        const syllableMs = seconds(syllable?.time);
        const syllableText = String(syllable?.text ?? '');
        if (syllableMs === undefined || !syllableText) continue;
        words.push({
          t: syllableMs / 1000,
          d: (seconds(syllable?.duration) ?? 0) / 1000 || undefined,
          text: syllableText,
        });
      }
    }

    if (words.length > 0) wordSynced = true;
    lines.push({
      t: startMs / 1000,
      text,
      words: words.length > 0 ? words : undefined,
    });
  }

  if (lines.length === 0) return null;
  lines.sort((a, b) => a.t - b.t);
  return { provider: 'youlyplus', source, synced: true, wordSynced, lines };
}

export interface LyricsQuery {
  title: string;
  artist: string;
  album?: string;
  duration?: number;
  provider?: LyricsProviderChoice;
  isrc?: string;
}

async function fetchYouLyPlus(query: LyricsQuery): Promise<LyricsResult | null> {
  const params = new URLSearchParams({ title: query.title, artist: query.artist });
  if (query.album) params.set('album', query.album);
  if (query.duration && Number.isFinite(query.duration)) params.set('duration', String(Math.round(query.duration)));
  if (query.isrc) params.set('isrc', query.isrc);

  for (const mirror of YOULYPLUS_MIRRORS) {
    const payload = await fetchJson(`${mirror}/v2/lyrics/get?${params.toString()}`, 7000);
    if (!payload) continue;
    const parsed = parseLyricsPlus(payload);
    if (parsed && parsed.lines.length > 0) return parsed;
  }
  return null;
}

async function fetchLrclib(query: LyricsQuery): Promise<LyricsResult | null> {
  const exact = new URLSearchParams({
    track_name: query.title,
    artist_name: query.artist,
  });
  if (query.album) exact.set('album_name', query.album);
  if (query.duration && Number.isFinite(query.duration)) exact.set('duration', String(Math.round(query.duration)));

  const direct = await fetchJson(`https://lrclib.net/api/get?${exact.toString()}`);
  const candidates: any[] = direct ? [direct] : [];
  if (candidates.length === 0) {
    const search = await fetchJson(
      `https://lrclib.net/api/search?${new URLSearchParams({ track_name: query.title, artist_name: query.artist }).toString()}`,
    );
    if (Array.isArray(search)) candidates.push(...search.slice(0, 6));
  }

  for (const candidate of candidates) {
    if (typeof candidate?.syncedLyrics === 'string') {
      const lines = parseLrc(candidate.syncedLyrics);
      if (lines.length > 0) {
        return { provider: 'lrclib', source: 'LRCLIB', synced: true, wordSynced: false, lines };
      }
    }
  }
  for (const candidate of candidates) {
    if (typeof candidate?.plainLyrics === 'string') {
      const lines = candidate.plainLyrics
        .split(/\r?\n/)
        .map((line: string) => line.trim())
        .filter(Boolean)
        .map((text: string, index: number) => ({ t: index * 5, text }));
      if (lines.length > 0) {
        return { provider: 'lrclib', source: 'LRCLIB', synced: false, wordSynced: false, lines };
      }
    }
  }
  return null;
}

export async function fetchLyrics(query: LyricsQuery): Promise<LyricsResult | null> {
  const provider = query.provider ?? 'auto';
  const key = cacheKey(query);
  const cached = readCache(key);
  if (cached !== undefined) return cached;

  let result: LyricsResult | null = null;
  if (provider !== 'lrclib') result = await fetchYouLyPlus(query);
  if (!result && provider !== 'youlyplus') result = await fetchLrclib(query);

  writeCache(key, result);
  return result;
}
