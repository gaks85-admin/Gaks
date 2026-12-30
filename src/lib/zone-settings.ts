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

export interface ChartCandleLike {
  timestamp?: string | number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface ChartZoneProjectionInput {
  id?: string;
  zoneKey?: string;
  type?: string;
  direction?: 'BUY' | 'SELL';
  high: number;
  low: number;
  invalidationLevel?: number;
  status?: string;
  state?: string;
  mitigationStatus?: string;
  mitigationPct?: number;
  maxWickPenetrationPct?: number;
  maxBodyPenetrationPct?: number;
  tapCount?: number;
  htfAligned?: boolean;
  strategyEligible?: boolean;
  isTerminal?: boolean;
  zoneCategory?: string;
  zoneSubType?: string;
  createdCandleTime?: string;
  originCandleTime?: string;
  originCandle?: string;
  candleIndex?: number;
  strength?: number;
  tradeQualified?: boolean;
  tradeQualityScore?: number;
}

export interface ChartZoneRectProjection {
  id: string;
  zoneKey?: string;
  direction: 'BUY' | 'SELL';
  type: string;
  subTypeLabel: string;
  high: number;
  low: number;
  xStart: number;
  xEnd: number;
  width: number;
  y: number;
  height: number;
  originIndex: number;
  extendsToFuture: boolean;
  status: string;
  displayState: string;
  mitigationStatus?: string;
  mitigationPct?: number;
  tapCount?: number;
  htfAligned: boolean;
  strategyEligible: boolean;
  isTerminal: boolean;
  tradeQualified: boolean;
  tradeQualityScore?: number;
}

export interface ChartSrLevelProjection {
  id: string;
  type: 'SUPPORT' | 'RESISTANCE';
  price: number;
  low: number;
  high: number;
  y: number;
}

export function formatZoneOriginLabel(zoneSubType?: string, zoneType?: string): string {
  switch (zoneSubType) {
    case 'BOS_ORIGIN':
      return 'BOS Origin';
    case 'CHOCH_ORIGIN':
      return 'CHOCH Origin';
    case 'CONTINUATION':
      return 'Continuation';
    case 'CONSOLIDATION_BASE':
      return 'Base Origin';
    case 'REVERSAL_ORIGIN':
      return 'Reversal Origin';
    case 'SUPPORT_LEVEL':
      return 'Support S/R';
    case 'RESISTANCE_LEVEL':
      return 'Resistance S/R';
    default:
      if (zoneType?.includes('BULLISH')) return 'Demand Zone';
      if (zoneType?.includes('BEARISH')) return 'Supply Zone';
      return (zoneType || 'Zone').replace(/_/g, ' ');
  }
}

/**
 * Projects institutional Supply/Demand zones onto an OHLC SVG canvas with:
 * - exact upper/lower price boundaries mapped to vertical Y coordinates
 * - left X edge anchored on the origin candle (or left chart edge if older)
 * - right X edge extending into reserved right-hand future chart space while valid
 * Also projects Support/Resistance horizontal levels cleanly separated from Supply/Demand boxes.
 */
export function computeChartZoneProjections(params: {
  candles: ChartCandleLike[];
  zones: ChartZoneProjectionInput[];
  srLevels?: ChartZoneProjectionInput[];
  width?: number;
  height?: number;
  padding?: { top?: number; right?: number; bottom?: number; left?: number };
  futureExtensionPx?: number;
}): {
  minPrice: number;
  maxPrice: number;
  plotLeft: number;
  plotRight: number;
  candlePlotRight: number;
  plotTop: number;
  plotBottom: number;
  zoneRects: ChartZoneRectProjection[];
  srLines: ChartSrLevelProjection[];
} {
  const width = params.width ?? 640;
  const height = params.height ?? 240;
  const padTop = params.padding?.top ?? 14;
  const padRight = params.padding?.right ?? 66;
  const padBottom = params.padding?.bottom ?? 22;
  const padLeft = params.padding?.left ?? 8;
  const futureExtensionPx = params.futureExtensionPx ?? 56;

  const plotLeft = padLeft;
  const plotRight = Math.max(plotLeft + 40, width - padRight);
  const candlePlotRight = Math.max(plotLeft + 24, plotRight - futureExtensionPx);
  const plotTop = padTop;
  const plotBottom = Math.max(plotTop + 20, height - padBottom);
  const plotHeight = plotBottom - plotTop;
  const candleSpanWidth = candlePlotRight - plotLeft;

  const candles = Array.isArray(params.candles) ? params.candles : [];
  const rawZones = (Array.isArray(params.zones) ? params.zones : []).filter(
    (z) =>
      z &&
      typeof z.high === 'number' &&
      Number.isFinite(z.high) &&
      typeof z.low === 'number' &&
      Number.isFinite(z.low) &&
      z.zoneCategory !== 'SUPPORT_RESISTANCE' &&
      z.type !== 'SUPPORT' &&
      z.type !== 'RESISTANCE'
  );
  // Deduplicate strictly by deterministic zoneKey (or id) so multiple distinct nearby zones render cleanly
  const seenZoneKeys = new Set<string>();
  const zones: ChartZoneProjectionInput[] = [];
  for (const z of rawZones) {
    const dedupKey = (z.zoneKey || z.id || '').trim();
    if (dedupKey) {
      if (seenZoneKeys.has(dedupKey)) continue;
      seenZoneKeys.add(dedupKey);
    }
    zones.push(z);
  }
  const srLevels = (Array.isArray(params.srLevels) ? params.srLevels : []).filter(
    (s) => s && typeof s.high === 'number' && typeof s.low === 'number'
  );

  const priceValues: number[] = [];
  for (const c of candles) {
    if (Number.isFinite(c.high)) priceValues.push(c.high);
    if (Number.isFinite(c.low)) priceValues.push(c.low);
  }
  for (const z of zones) {
    priceValues.push(z.high, z.low);
  }
  for (const s of srLevels) {
    priceValues.push((s.high + s.low) / 2);
  }

  const rawMin = priceValues.length > 0 ? Math.min(...priceValues) : 0;
  const rawMax = priceValues.length > 0 ? Math.max(...priceValues) : 1;
  const rawRange = rawMax - rawMin || Math.max(Math.abs(rawMax) * 0.01, 0.0001);
  const minPrice = rawMin - rawRange * 0.05;
  const maxPrice = rawMax + rawRange * 0.05;
  const range = maxPrice - minPrice || 1;

  const priceToY = (p: number) =>
    plotTop + ((maxPrice - p) / range) * plotHeight;

  const count = Math.max(1, candles.length);
  const stepX = candleSpanWidth / count;

  const findOriginIndex = (z: ChartZoneProjectionInput): number => {
    const originTime = z.originCandleTime || z.originCandle || z.createdCandleTime;
    if (originTime && candles.length > 0) {
      const originMs = new Date(originTime).getTime();
      if (!Number.isNaN(originMs)) {
        let bestIdx = -1;
        let bestDiff = Infinity;
        for (let idx = 0; idx < candles.length; idx++) {
          const ts = candles[idx].timestamp;
          if (!ts) continue;
          const cMs = new Date(ts).getTime();
          if (Number.isNaN(cMs)) continue;
          const diff = Math.abs(cMs - originMs);
          if (diff < bestDiff) {
            bestDiff = diff;
            bestIdx = idx;
          }
        }
        // Only snap to timestamp match if within ~2 bars of spacing
        const barSpacingMs =
          candles.length >= 2 && candles[0].timestamp && candles[candles.length - 1].timestamp
            ? Math.abs(
                new Date(candles[candles.length - 1].timestamp!).getTime() -
                  new Date(candles[0].timestamp!).getTime()
              ) / Math.max(1, candles.length - 1)
            : 0;
        if (bestIdx !== -1 && (barSpacingMs === 0 || bestDiff <= barSpacingMs * 2.5)) {
          return bestIdx;
        }
        const firstMs = candles[0].timestamp ? new Date(candles[0].timestamp!).getTime() : NaN;
        if (!Number.isNaN(firstMs) && originMs < firstMs) {
          return 0;
        }
      }
    }
    if (typeof z.candleIndex === 'number' && z.candleIndex >= 0 && z.candleIndex < candles.length) {
      return z.candleIndex;
    }
    return 0;
  };

  const zoneRects: ChartZoneRectProjection[] = zones.map((z, idx) => {
    const upper = Math.max(z.high, z.low);
    const lower = Math.min(z.high, z.low);
    const yHigh = priceToY(upper);
    const yLow = priceToY(lower);
    const y = Math.min(yHigh, yLow);
    const rectH = Math.max(4, Math.abs(yLow - yHigh));

    const rawState = String(z.state || z.status || 'WAITING_FOR_TAP').toUpperCase();
    const rawMit = String(z.mitigationStatus || '').toUpperCase();
    const isTerminal =
      z.isTerminal === true ||
      rawState === 'FULLY_MITIGATED' ||
      rawState === 'MITIGATED' ||
      rawState === 'INVALIDATED' ||
      rawState === 'EXPIRED' ||
      rawState === 'EXPIRED_WITHOUT_ENTRY' ||
      rawState === 'ARCHIVED' ||
      rawMit === 'FULLY_MITIGATED' ||
      rawMit === 'INVALIDATED';

    const displayState =
      rawState === 'INVALIDATED' || rawMit === 'INVALIDATED'
        ? 'INVALIDATED'
        : rawState === 'FULLY_MITIGATED' || rawState === 'MITIGATED' || rawMit === 'FULLY_MITIGATED'
        ? 'FULLY_MITIGATED'
        : rawState === 'EXPIRED' || rawState === 'EXPIRED_WITHOUT_ENTRY' || rawState === 'ARCHIVED'
        ? 'EXPIRED'
        : rawState === 'CONFIRMED'
        ? 'CONFIRMED'
        : rawState === 'PARTIALLY_MITIGATED' || rawMit === 'PARTIALLY_MITIGATED'
        ? 'PARTIALLY_MITIGATED'
        : rawState === 'AWAITING_REJECTION'
        ? 'AWAITING_REJECTION'
        : rawState === 'TOUCHED_MINIMAL' || rawState === 'ZONE_TAPPED' || rawMit === 'TOUCHED_MINIMAL'
        ? 'TOUCHED_MINIMAL'
        : rawState === 'FRESH'
        ? 'FRESH'
        : rawState === 'WAITING_FOR_TAP'
        ? (rawMit === 'FRESH' && (z.tapCount || 0) === 0 ? 'FRESH' : 'WAITING_FOR_TAP')
        : 'WAITING_FOR_TAP';

    const originIdx = findOriginIndex(z);
    const xStart = candles.length > 0 ? plotLeft + originIdx * stepX : plotLeft;
    const extendsToFuture = !isTerminal;
    const xEnd = extendsToFuture ? plotRight : candlePlotRight;
    const rectW = Math.max(12, xEnd - xStart);

    const direction: 'BUY' | 'SELL' =
      z.direction === 'BUY' || z.type?.includes('BULLISH') || z.type === 'DEMAND'
        ? 'BUY'
        : 'SELL';

    return {
      id: z.zoneKey || z.id || `zone-${idx}`,
      zoneKey: z.zoneKey || z.id,
      direction,
      type: z.type || (direction === 'BUY' ? 'BULLISH_ORDER_BLOCK' : 'BEARISH_ORDER_BLOCK'),
      subTypeLabel: formatZoneOriginLabel(z.zoneSubType, z.type),
      high: upper,
      low: lower,
      xStart,
      xEnd,
      width: rectW,
      y,
      height: rectH,
      originIndex: originIdx,
      extendsToFuture,
      status: z.status || rawState,
      displayState,
      mitigationStatus: z.mitigationStatus,
      mitigationPct: z.mitigationPct,
      tapCount: z.tapCount,
      htfAligned: z.htfAligned !== false,
      strategyEligible: z.strategyEligible !== false,
      isTerminal,
      tradeQualified: !isTerminal && z.tradeQualified !== false,
      tradeQualityScore: z.tradeQualityScore
    };
  });

  const srLines: ChartSrLevelProjection[] = srLevels.map((s, idx) => {
    const mid = (s.high + s.low) / 2;
    const levelType: 'SUPPORT' | 'RESISTANCE' =
      s.type === 'RESISTANCE' || s.direction === 'SELL' ? 'RESISTANCE' : 'SUPPORT';
    return {
      id: s.id || `sr-${idx}`,
      type: levelType,
      price: Number(mid.toFixed(5)),
      low: Math.min(s.low, s.high),
      high: Math.max(s.low, s.high),
      y: priceToY(mid)
    };
  });

  return {
    minPrice,
    maxPrice,
    plotLeft,
    plotRight,
    candlePlotRight,
    plotTop,
    plotBottom,
    zoneRects,
    srLines
  };
}

