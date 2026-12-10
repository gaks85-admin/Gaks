export type ZoneBoundaryMode = 'FULL_CANDLE' | 'BODY_TO_WICK';

export const DEFAULT_ZONE_BOUNDARY_MODE: ZoneBoundaryMode = 'FULL_CANDLE';

export interface ZoneBoundaryModeOption {
  value: ZoneBoundaryMode;
  label: string;
  shortLabel: string;
  description: string;
}

export const ZONE_BOUNDARY_MODE_OPTIONS: ZoneBoundaryModeOption[] = [
  {
    value: 'FULL_CANDLE',
    label: 'Full Candle (High to Low)',
    shortLabel: 'Full Candle',
    description: 'Uses the entire origin candle range from its actual high to its actual low, including both wicks and body.'
  },
  {
    value: 'BODY_TO_WICK',
    label: 'Body to Extreme Wick',
    shortLabel: 'Body to Wick',
    description: 'Uses candle high to body low for supply zones, or body high to candle low for demand zones.'
  }
];

export function normalizeZoneBoundaryMode(raw?: unknown): ZoneBoundaryMode {
  if (typeof raw !== 'string') return DEFAULT_ZONE_BOUNDARY_MODE;
  const clean = raw.trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (clean === 'BODY_TO_WICK' || clean === 'BODY_WICK' || clean === 'BODY') {
    return 'BODY_TO_WICK';
  }
  if (clean === 'FULL_CANDLE' || clean === 'HIGH_TO_LOW' || clean === 'FULL') {
    return 'FULL_CANDLE';
  }
  return DEFAULT_ZONE_BOUNDARY_MODE;
}

export function parseZoneBoundaryModeFromAccountType(rawAccountType: unknown): {
  found: boolean;
  mode: ZoneBoundaryMode;
} {
  if (typeof rawAccountType !== 'string' || !rawAccountType.trim()) {
    return { found: false, mode: DEFAULT_ZONE_BOUNDARY_MODE };
  }

  const segments = rawAccountType
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean);

  for (const seg of segments) {
    const upper = seg.toUpperCase();
    if (upper.startsWith('ZONEMODE:')) {
      const val = upper.slice('ZONEMODE:'.length).trim();
      return {
        found: true,
        mode: normalizeZoneBoundaryMode(val)
      };
    }
  }

  return { found: false, mode: DEFAULT_ZONE_BOUNDARY_MODE };
}

export function encodeAccountTypeWithZoneMode(
  rawAccountType: string | null | undefined,
  mode: ZoneBoundaryMode
): string {
  const normalized = normalizeZoneBoundaryMode(mode);
  const segments = String(rawAccountType || 'personal')
    .split('|')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !s.toUpperCase().startsWith('ZONEMODE:'));
  const base = segments.length > 0 ? segments.join('|') : 'personal';
  return `${base}|ZONEMODE:${normalized}`;
}

export function parseZoneBoundaryModeFromPrefs(prefsRecord: any): ZoneBoundaryMode {
  if (!prefsRecord || typeof prefsRecord !== 'object') {
    return DEFAULT_ZONE_BOUNDARY_MODE;
  }

  const directCol = prefsRecord.zone_boundary_mode ?? prefsRecord.zoneBoundaryMode;
  if (typeof directCol === 'string' && directCol.trim()) {
    return normalizeZoneBoundaryMode(directCol);
  }

  const parsedToken = parseZoneBoundaryModeFromAccountType(prefsRecord.account_type);
  if (parsedToken.found) {
    return parsedToken.mode;
  }

  return DEFAULT_ZONE_BOUNDARY_MODE;
}

export interface CandleBoundsInput {
  open: number;
  high: number;
  low: number;
  close: number;
}

/**
 * Computes institutional order block upper (high) and lower (low) boundaries
 * from a selected origin candle using the configured ZoneBoundaryMode.
 *
 * FULL_CANDLE (default): exact candle HIGH and LOW covering both body and wicks.
 * BODY_TO_WICK: extreme wick to body open/close.
 */
export function computeOrderBlockBounds(
  candle: CandleBoundsInput,
  direction: 'BUY' | 'SELL',
  mode: ZoneBoundaryMode = DEFAULT_ZONE_BOUNDARY_MODE,
  minZoneHeight: number = 0.00001
): { high: number; low: number; mode: ZoneBoundaryMode } {
  const cHigh = Number(candle.high);
  const cLow = Number(candle.low);
  const cOpen = Number(candle.open);
  const cClose = Number(candle.close);
  const normalizedMode = normalizeZoneBoundaryMode(mode);

  if (normalizedMode === 'FULL_CANDLE') {
    const high = Number(Math.max(cHigh, cLow).toFixed(5));
    const low = Number(Math.min(cHigh, cLow).toFixed(5));
    return { high, low, mode: 'FULL_CANDLE' };
  }

  if (direction === 'BUY') {
    const obLow = Number(cLow.toFixed(5));
    let obHigh = Number(Math.max(cOpen, cClose).toFixed(5));
    if (obHigh - obLow < minZoneHeight) {
      obHigh = Number(Math.min(cHigh, obLow + minZoneHeight).toFixed(5));
    }
    if (obHigh <= obLow) {
      obHigh = Number(cHigh.toFixed(5));
    }
    return { high: obHigh, low: obLow, mode: 'BODY_TO_WICK' };
  }

  const obHigh = Number(cHigh.toFixed(5));
  let obLow = Number(Math.min(cOpen, cClose).toFixed(5));
  if (obHigh - obLow < minZoneHeight) {
    obLow = Number(Math.max(cLow, obHigh - minZoneHeight).toFixed(5));
  }
  if (obHigh <= obLow) {
    obLow = Number(cLow.toFixed(5));
  }
  return { high: obHigh, low: obLow, mode: 'BODY_TO_WICK' };
}

export interface ZoneOverlayRect {
  min: number;
  max: number;
  y: number;
  height: number;
  yHigh: number;
  yLow: number;
}

/**
 * Computes shared vertical domain bounds and SVG <rect> coordinates so the stored
 * marked zone [zoneLow, zoneHigh] is drawn at its exact proportional scale alongside
 * the price series without shrinkage or off-canvas clipping.
 */
export function computeZoneOverlayRect(
  history: number[],
  zoneHigh: number,
  zoneLow: number,
  height: number = 24,
  padding: number = 3
): ZoneOverlayRect | null {
  const validHistory = Array.isArray(history)
    ? history.filter((v) => typeof v === 'number' && Number.isFinite(v))
    : [];

  if (!Number.isFinite(zoneHigh) || !Number.isFinite(zoneLow)) {
    return null;
  }

  const upper = Math.max(zoneHigh, zoneLow);
  const lower = Math.min(zoneHigh, zoneLow);
  const allValues = [...validHistory, upper, lower];
  if (allValues.length === 0) return null;

  const min = Math.min(...allValues);
  const max = Math.max(...allValues);
  const range = max - min || 1;
  const usableHeight = Math.max(1, height - padding * 2);

  const yHigh = height - ((upper - min) / range) * usableHeight - padding;
  const yLow = height - ((lower - min) / range) * usableHeight - padding;
  const rectY = Math.min(yHigh, yLow);
  const rectH = Math.max(2, Math.abs(yLow - yHigh));

  return {
    min,
    max,
    y: rectY,
    height: rectH,
    yHigh,
    yLow
  };
}
