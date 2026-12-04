/**
 * AutoEQ — parametric equalizer profiles and parsing.
 *
 * The bundled catalogue contains real AutoEQ ParametricEQ profiles generated
 * from oratory1990 measurements (github.com/jaakkopasanen/AutoEq). Each profile
 * is a preamp plus up to 10 peaking / shelf biquad filters, applied by the
 * player's Web Audio chain.
 */
import rawProfiles from './autoeq-profiles.json';

export type EqFilterType = 'PK' | 'LSC' | 'HSC';

export interface EqFilter {
  type: EqFilterType;
  /** Centre / corner frequency in Hz. */
  f: number;
  /** Gain in dB. */
  g: number;
  /** Quality factor. */
  q: number;
}

export type AutoEqCategory = 'over-ear' | 'in-ear' | 'earbud';

export interface AutoEqProfile {
  id: string;
  name: string;
  brand: string;
  category: AutoEqCategory;
  preamp: number;
  filters: EqFilter[];
  source: string;
}

export interface EqConfig {
  id: string;
  label: string;
  preamp: number;
  filters: EqFilter[];
}

export const EQ_FREQUENCIES = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000] as const;

export const AUTOEQ_CATALOG = rawProfiles as AutoEqProfile[];

export const AUTOEQ_BRANDS = Array.from(new Set(AUTOEQ_CATALOG.map((p) => p.brand))).sort((a, b) => a.localeCompare(b));

export const AUTOEQ_CATEGORY_LABELS: Record<AutoEqCategory | 'all', string> = {
  all: 'All',
  'over-ear': 'Over-ear',
  'in-ear': 'In-ear',
  earbud: 'Earbuds',
};

/** Ten fixed bands used by the manual/target-curve equalizer. */
export function filtersFromGains(gains: number[]): EqFilter[] {
  return EQ_FREQUENCIES.map((freq, index) => ({
    type: index === 0 ? 'LSC' : index === EQ_FREQUENCIES.length - 1 ? 'HSC' : 'PK',
    f: freq,
    g: gains[index] ?? 0,
    q: index === 0 || index === EQ_FREQUENCIES.length - 1 ? 0.7 : 1.4,
  }));
}

export function gainsFromFilters(filters: EqFilter[]): number[] {
  return EQ_FREQUENCIES.map((freq) => {
    const match = filters.find((filter) => Math.abs(filter.f - freq) < 1);
    return match ? match.g : 0;
  });
}

export function findAutoEqProfile(id: string): AutoEqProfile | null {
  return AUTOEQ_CATALOG.find((profile) => profile.id === id) ?? null;
}

export function searchAutoEqProfiles(query: string, category: AutoEqCategory | 'all'): AutoEqProfile[] {
  const q = query.trim().toLowerCase();
  return AUTOEQ_CATALOG.filter((profile) => {
    if (category !== 'all' && profile.category !== category) return false;
    if (!q) return true;
    return (
      profile.name.toLowerCase().includes(q) ||
      profile.brand.toLowerCase().includes(q) ||
      profile.category.includes(q)
    );
  });
}

/** Convert a gain in dB to a linear Web Audio gain. */
export function dbToGain(db: number): number {
  return Math.pow(10, db / 20);
}

export function filterLabel(filter: EqFilter): string {
  if (filter.type === 'LSC') return 'Low shelf';
  if (filter.type === 'HSC') return 'High shelf';
  return 'Peak';
}

export function formatFrequency(hz: number): string {
  return hz >= 1000 ? `${(hz / 1000).toFixed(hz >= 10000 ? 1 : 2)} kHz` : `${Math.round(hz)} Hz`;
}

/**
 * Parse an AutoEQ `ParametricEQ.txt` file. Accepts the standard format:
 *   Preamp: -6.3 dB
 *   Filter 1: ON PK Fc 125 Hz Gain -2.7 dB Q 0.55
 *   Filter 2: ON LSC Fc 105 Hz Gain 6.5 dB Q 0.70
 */
export function parseParametricEq(text: string, label = 'Imported AutoEQ'): EqConfig | null {
  if (typeof text !== 'string' || !text.trim()) return null;
  const preampMatch = /Preamp:\s*(-?[\d.]+)\s*dB/i.exec(text);
  const filters: EqFilter[] = [];

  for (const line of text.split(/\r?\n/)) {
    const match = /Filter\s+\d+:\s+(ON|OFF)\s+(LSC|HSC|LS|HS|PK|PEQ)\s+Fc\s+([\d.]+)\s*Hz\s+Gain\s+(-?[\d.]+)\s*dB\s+Q\s+([\d.]+)/i.exec(line);
    if (!match || match[1]?.toUpperCase() !== 'ON') continue;
    const rawType = match[2]!.toUpperCase();
    const type: EqFilterType = rawType === 'LSC' || rawType === 'LS' ? 'LSC' : rawType === 'HSC' || rawType === 'HS' ? 'HSC' : 'PK';
    const freq = Number(match[3]);
    const gain = Number(match[4]);
    const q = Number(match[5]);
    if (!Number.isFinite(freq) || !Number.isFinite(gain) || !Number.isFinite(q)) continue;
    filters.push({
      type,
      f: Math.round(freq * 10) / 10,
      g: Math.round(gain * 10) / 10,
      q: Math.round(q * 100) / 100,
    });
  }

  if (filters.length === 0) return null;
  return {
    id: `import-${Date.now().toString(36)}`,
    label: label.slice(0, 80),
    preamp: preampMatch ? Math.round(Number(preampMatch[1]) * 10) / 10 : 0,
    filters: filters.slice(0, 16),
  };
}
