import React, { useMemo, useState } from 'react';
import {
  ChartCandleLike,
  ChartZoneProjectionInput,
  ChartZoneRectProjection,
  computeChartZoneProjections
} from '../lib/zone-settings';

export interface SupplyDemandChartProps {
  pair: string;
  timeframe?: string;
  candles?: ChartCandleLike[];
  primaryZone?: (ChartZoneProjectionInput & { tradeBlockReason?: string | null }) | null;
  markedZones?: Array<ChartZoneProjectionInput & { tradeBlockReason?: string | null }>;
  persistedZones?: Array<ChartZoneProjectionInput & { tradeBlockReason?: string | null }>;
  srLevels?: ChartZoneProjectionInput[];
  currentPrice?: number;
  loading?: boolean;
  height?: number;
}

interface ZoneVisualStyle {
  label: string;
  shortLabel: string;
  stroke: string;
  fill: string;
  text: string;
  fillOpacity: number;
  strokeDash?: string;
  badgeClass: string;
  dotClass: string;
}

function getZoneVisualStyle(
  displayState: string,
  direction: 'BUY' | 'SELL',
  isHighlighted: boolean
): ZoneVisualStyle {
  const isSupply = direction === 'SELL';
  const baseHue = isSupply ? '#f43f5e' : '#10b981';
  const baseText = isSupply ? '#e11d48' : '#059669';

  switch (displayState) {
    case 'FRESH':
      return {
        label: 'Fresh',
        shortLabel: 'FRESH',
        stroke: baseHue,
        fill: baseHue,
        text: baseText,
        fillOpacity: isHighlighted ? 0.24 : 0.16,
        badgeClass: isSupply
          ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/35'
          : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/35',
        dotClass: isSupply ? 'bg-rose-500' : 'bg-emerald-500'
      };
    case 'WAITING_FOR_TAP':
      return {
        label: 'Waiting for Tap',
        shortLabel: 'WAITING',
        stroke: baseHue,
        fill: baseHue,
        text: baseText,
        fillOpacity: isHighlighted ? 0.20 : 0.12,
        strokeDash: '5 2',
        badgeClass: isSupply
          ? 'bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/25'
          : 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/25',
        dotClass: isSupply ? 'bg-rose-400' : 'bg-emerald-400'
      };
    case 'TOUCHED_MINIMAL':
      return {
        label: 'Minimally Touched',
        shortLabel: 'TOUCHED',
        stroke: '#0ea5e9',
        fill: '#0ea5e9',
        text: '#0284c7',
        fillOpacity: isHighlighted ? 0.22 : 0.13,
        badgeClass: 'bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/30',
        dotClass: 'bg-sky-500'
      };
    case 'PARTIALLY_MITIGATED':
      return {
        label: 'Partially Mitigated',
        shortLabel: 'PARTIAL',
        stroke: '#f59e0b',
        fill: '#f59e0b',
        text: '#d97706',
        fillOpacity: isHighlighted ? 0.20 : 0.12,
        strokeDash: '4 3',
        badgeClass: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30',
        dotClass: 'bg-amber-500'
      };
    case 'AWAITING_REJECTION':
      return {
        label: 'Awaiting Rejection',
        shortLabel: 'AWAIT REJ',
        stroke: '#8b5cf6',
        fill: '#8b5cf6',
        text: '#7c3aed',
        fillOpacity: isHighlighted ? 0.22 : 0.13,
        strokeDash: '3 2',
        badgeClass: 'bg-violet-500/15 text-violet-700 dark:text-violet-300 border-violet-500/30',
        dotClass: 'bg-violet-500'
      };
    case 'CONFIRMED':
      return {
        label: 'Confirmed',
        shortLabel: 'CONFIRMED',
        stroke: isSupply ? '#be123c' : '#047857',
        fill: isSupply ? '#f43f5e' : '#10b981',
        text: isSupply ? '#be123c' : '#047857',
        fillOpacity: isHighlighted ? 0.28 : 0.18,
        badgeClass: isSupply
          ? 'bg-rose-600/20 text-rose-800 dark:text-rose-200 border-rose-500/50'
          : 'bg-emerald-600/20 text-emerald-800 dark:text-emerald-200 border-emerald-500/50',
        dotClass: isSupply ? 'bg-rose-600' : 'bg-emerald-600'
      };
    case 'FULLY_MITIGATED':
      return {
        label: 'Fully Mitigated',
        shortLabel: 'MITIGATED',
        stroke: '#64748b',
        fill: '#64748b',
        text: '#475569',
        fillOpacity: isHighlighted ? 0.14 : 0.07,
        strokeDash: '2 4',
        badgeClass: 'bg-slate-500/15 text-slate-600 dark:text-slate-300 border-slate-400/30',
        dotClass: 'bg-slate-400'
      };
    case 'INVALIDATED':
      return {
        label: 'Invalidated',
        shortLabel: 'INVALID',
        stroke: '#ef4444',
        fill: '#7f1d1d',
        text: '#b91c1c',
        fillOpacity: isHighlighted ? 0.12 : 0.05,
        strokeDash: '2 3',
        badgeClass: 'bg-red-500/10 text-red-600 dark:text-red-400 border-red-500/25 line-through',
        dotClass: 'bg-red-500'
      };
    case 'EXPIRED':
    default:
      return {
        label: 'Expired',
        shortLabel: 'EXPIRED',
        stroke: '#71717a',
        fill: '#71717a',
        text: '#52525b',
        fillOpacity: isHighlighted ? 0.10 : 0.05,
        strokeDash: '1 4',
        badgeClass: 'bg-zinc-500/10 text-zinc-500 dark:text-zinc-400 border-zinc-400/25',
        dotClass: 'bg-zinc-400'
      };
  }
}

function formatAxisPrice(value: number, pair: string): string {
  if (!Number.isFinite(value)) return '—';
  const upper = (pair || '').toUpperCase();
  if (upper.includes('JPY') || upper.includes('XAU') || upper.includes('US30') || upper.includes('NAS') || upper.includes('SPX') || upper.includes('BTC')) {
    return value >= 1000
      ? value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      : value.toFixed(2);
  }
  return value >= 100 ? value.toFixed(2) : value.toFixed(5);
}

export const SupplyDemandChart: React.FC<SupplyDemandChartProps> = ({
  pair,
  timeframe = 'H1',
  candles = [],
  primaryZone,
  markedZones,
  persistedZones,
  srLevels = [],
  currentPrice,
  loading = false,
  height = 280
}) => {
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const [selectedZoneId, setSelectedZoneId] = useState<string | null>(null);

  const svgWidth = 680;
  const svgHeight = height;

  const displayCandles = useMemo(() => {
    const valid = (Array.isArray(candles) ? candles : []).filter(
      (c) =>
        c &&
        Number.isFinite(Number(c.open)) &&
        Number.isFinite(Number(c.high)) &&
        Number.isFinite(Number(c.low)) &&
        Number.isFinite(Number(c.close))
    );
    return valid.slice(-80);
  }, [candles]);

  // Combine persistedZones (authoritative multi-zone source), markedZones, and primaryZone
  // deduplicated strictly by deterministic zoneKey (or id) so duplicates never overlap.
  const combinedZones = useMemo(() => {
    const byKey = new Map<string, ChartZoneProjectionInput & { tradeBlockReason?: string | null }>();
    const addZone = (z?: (ChartZoneProjectionInput & { tradeBlockReason?: string | null }) | null) => {
      if (!z || typeof z.high !== 'number' || typeof z.low !== 'number') return;
      const key = (z.zoneKey || z.id || `${z.direction || 'Z'}_${z.type || 'OB'}_${z.low}_${z.high}`).trim();
      if (byKey.has(key)) {
        const existing = byKey.get(key)!;
        byKey.set(key, { ...existing, ...z, zoneKey: z.zoneKey || existing.zoneKey });
      } else {
        byKey.set(key, z);
      }
    };

    if (Array.isArray(markedZones)) {
      markedZones.forEach(addZone);
    }
    if (Array.isArray(persistedZones)) {
      persistedZones.forEach(addZone);
    }
    if (primaryZone) {
      addZone(primaryZone);
    }

    return Array.from(byKey.values());
  }, [persistedZones, markedZones, primaryZone]);

  const projection = useMemo(
    () =>
      computeChartZoneProjections({
        candles: displayCandles,
        zones: combinedZones,
        srLevels,
        width: svgWidth,
        height: svgHeight,
        padding: { top: 16, right: 78, bottom: 24, left: 10 },
        futureExtensionPx: 66
      }),
    [displayCandles, combinedZones, srLevels, svgHeight]
  );

  const priceRange = projection.maxPrice - projection.minPrice || 1;
  const plotHeight = projection.plotBottom - projection.plotTop;
  const priceToY = (p: number) =>
    projection.plotTop + ((projection.maxPrice - p) / priceRange) * plotHeight;

  const candleCount = Math.max(1, displayCandles.length);
  const candleSpan = projection.candlePlotRight - projection.plotLeft;
  const stepX = candleSpan / candleCount;
  const bodyWidth = Math.max(2.5, Math.min(9, stepX * 0.66));

  const latestClose =
    currentPrice && Number.isFinite(currentPrice) && currentPrice > 0
      ? currentPrice
      : displayCandles.length > 0
      ? displayCandles[displayCandles.length - 1].close
      : null;

  const yTicks = useMemo(() => {
    const ticks: { price: number; y: number }[] = [];
    for (let i = 0; i <= 4; i++) {
      const ratio = i / 4;
      const p = projection.maxPrice - ratio * priceRange;
      ticks.push({
        price: p,
        y: projection.plotTop + ratio * plotHeight
      });
    }
    return ticks;
  }, [projection.maxPrice, projection.plotTop, priceRange, plotHeight]);

  const primaryKey = primaryZone?.zoneKey || primaryZone?.id || null;

  const activeZoneRect: ChartZoneRectProjection | null = useMemo(() => {
    if (selectedZoneId) {
      const matched = projection.zoneRects.find((z) => z.id === selectedZoneId || z.zoneKey === selectedZoneId);
      if (matched) return matched;
    }
    if (primaryKey) {
      const matched = projection.zoneRects.find((z) => z.id === primaryKey || z.zoneKey === primaryKey);
      if (matched) return matched;
    }
    return projection.zoneRects.find((z) => !z.isTerminal) || projection.zoneRects[0] || null;
  }, [projection.zoneRects, selectedZoneId, primaryKey]);

  const hoveredCandle =
    hoveredIndex !== null && hoveredIndex >= 0 && hoveredIndex < displayCandles.length
      ? displayCandles[hoveredIndex]
      : null;

  const activeCount = projection.zoneRects.filter((z) => !z.isTerminal).length;
  const terminalCount = projection.zoneRects.filter((z) => z.isTerminal).length;
  const supplyCount = projection.zoneRects.filter((z) => z.direction === 'SELL').length;
  const demandCount = projection.zoneRects.filter((z) => z.direction === 'BUY').length;

  return (
    <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white/95 dark:bg-zinc-950/90 overflow-hidden shadow-xs">
      {/* Top Toolbar */}
      <div className="px-3.5 py-2.5 border-b border-zinc-200/80 dark:border-zinc-800/80 flex flex-wrap items-center justify-between gap-2 bg-zinc-50/70 dark:bg-zinc-900/50">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs font-bold font-mono text-zinc-900 dark:text-white mr-1">
            {pair} · {timeframe}
          </span>
          <span className="px-2 py-0.5 rounded-md text-[10px] font-semibold bg-rose-500/10 text-rose-600 dark:text-rose-400 border border-rose-500/20">
            Supply ({supplyCount})
          </span>
          <span className="px-2 py-0.5 rounded-md text-[10px] font-semibold bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20">
            Demand ({demandCount})
          </span>
          <span className="px-2 py-0.5 rounded-md text-[10px] font-semibold bg-zinc-500/10 text-zinc-600 dark:text-zinc-300 border border-zinc-400/20">
            Active {activeCount}{terminalCount > 0 ? ` · Closed ${terminalCount}` : ''}
          </span>
          {projection.srLines.length > 0 && (
            <span className="px-2 py-0.5 rounded-md text-[10px] font-semibold bg-sky-500/10 text-sky-600 dark:text-sky-400 border border-sky-500/20">
              S/R ({projection.srLines.length})
            </span>
          )}
        </div>

        <div className="text-[10px] font-mono text-zinc-500 dark:text-zinc-400">
          {hoveredCandle ? (
            <span>
              O:{formatAxisPrice(hoveredCandle.open, pair)} H:{formatAxisPrice(hoveredCandle.high, pair)} L:{formatAxisPrice(hoveredCandle.low, pair)} C:{formatAxisPrice(hoveredCandle.close, pair)}
            </span>
          ) : activeZoneRect ? (
            <span>
              [{formatAxisPrice(activeZoneRect.low, pair)} – {formatAxisPrice(activeZoneRect.high, pair)}] · {activeZoneRect.displayState.replace(/_/g, ' ')}
              {typeof activeZoneRect.mitigationPct === 'number' && activeZoneRect.mitigationPct > 0
                ? ` · ${Math.round(activeZoneRect.mitigationPct)}% mit.`
                : ''}
            </span>
          ) : (
            <span>Multi-Zone Institutional View</span>
          )}
        </div>
      </div>

      {/* SVG Canvas */}
      <div className="relative w-full bg-zinc-950/2 dark:bg-zinc-950">
        {loading && displayCandles.length === 0 ? (
          <div className="h-56 flex items-center justify-center text-xs text-zinc-500 dark:text-zinc-400">
            Loading {pair} {timeframe} chart candles...
          </div>
        ) : (
          <svg
            viewBox={`0 0 ${svgWidth} ${svgHeight}`}
            className="w-full h-auto block select-none"
            onMouseMove={(e) => {
              if (displayCandles.length === 0) return;
              const rect = e.currentTarget.getBoundingClientRect();
              const relX = ((e.clientX - rect.left) / rect.width) * svgWidth;
              if (relX >= projection.plotLeft && relX <= projection.candlePlotRight) {
                const idx = Math.floor((relX - projection.plotLeft) / stepX);
                setHoveredIndex(Math.max(0, Math.min(displayCandles.length - 1, idx)));
              } else {
                setHoveredIndex(null);
              }
            }}
            onMouseLeave={() => setHoveredIndex(null)}
          >
            {/* Horizontal Price Grid */}
            {yTicks.map((tick, i) => (
              <g key={i}>
                <line
                  x1={projection.plotLeft}
                  y1={tick.y}
                  x2={projection.plotRight}
                  y2={tick.y}
                  stroke="currentColor"
                  className="text-zinc-200 dark:text-zinc-800/70"
                  strokeWidth="0.8"
                  strokeDasharray="2 3"
                />
                <text
                  x={projection.plotRight + 5}
                  y={tick.y + 3}
                  fontSize="9"
                  className="fill-zinc-500 dark:fill-zinc-400 font-mono"
                >
                  {formatAxisPrice(tick.price, pair)}
                </text>
              </g>
            ))}

            {/* Reserved Future Extension Area */}
            <rect
              x={projection.candlePlotRight}
              y={projection.plotTop}
              width={projection.plotRight - projection.candlePlotRight}
              height={plotHeight}
              className="fill-zinc-100/50 dark:fill-zinc-900/40"
            />
            <line
              x1={projection.candlePlotRight}
              y1={projection.plotTop}
              x2={projection.candlePlotRight}
              y2={projection.plotBottom}
              stroke="currentColor"
              className="text-zinc-300 dark:text-zinc-800"
              strokeWidth="1"
              strokeDasharray="3 3"
            />
            <text
              x={projection.candlePlotRight + 6}
              y={projection.plotBottom + 14}
              fontSize="8.5"
              className="fill-zinc-400 dark:fill-zinc-500 font-mono uppercase"
            >
              Future
            </text>

            {/* Support & Resistance Horizontal Lines */}
            {projection.srLines.map((sr) => (
              <g key={sr.id}>
                <line
                  x1={projection.plotLeft}
                  y1={sr.y}
                  x2={projection.plotRight}
                  y2={sr.y}
                  stroke={sr.type === 'RESISTANCE' ? '#f59e0b' : '#38bdf8'}
                  strokeWidth="1"
                  strokeDasharray="5 4"
                  strokeOpacity="0.75"
                />
                <text
                  x={projection.plotLeft + 4}
                  y={Math.max(projection.plotTop + 9, sr.y - 3)}
                  fontSize="8"
                  fill={sr.type === 'RESISTANCE' ? '#d97706' : '#0284c7'}
                  className="font-mono font-bold"
                >
                  {sr.type === 'RESISTANCE' ? 'R (S/R)' : 'S (S/R)'} {formatAxisPrice(sr.price, pair)}
                </text>
              </g>
            ))}

            {/* Multiple Persisted Supply & Demand Rectangles (Terminal zones stop at last candle, never projected into future) */}
            {projection.zoneRects.map((z) => {
              const isSupply = z.direction === 'SELL';
              const isPrimary = Boolean(primaryKey && (z.id === primaryKey || z.zoneKey === primaryKey));
              const isSelected = activeZoneRect?.id === z.id;
              const style = getZoneVisualStyle(z.displayState, z.direction, isPrimary || isSelected);
              const labelY = Math.max(projection.plotTop + 10, z.y + 10);
              const flags: string[] = [style.shortLabel];
              if (!z.htfAligned && !z.isTerminal) flags.push('cHTF');
              if (!z.strategyEligible && !z.isTerminal) flags.push('DISP');
              if (!z.isTerminal && !z.tradeQualified && z.htfAligned && z.strategyEligible) flags.push('<75%');

              return (
                <g
                  key={z.id}
                  onClick={() => setSelectedZoneId(z.id)}
                  className="cursor-pointer"
                >
                  <rect
                    x={z.xStart}
                    y={z.y}
                    width={z.width}
                    height={z.height}
                    fill={style.fill}
                    fillOpacity={style.fillOpacity}
                    stroke={style.stroke}
                    strokeWidth={isPrimary || isSelected ? '1.35' : '0.9'}
                    strokeOpacity={z.isTerminal ? 0.55 : isPrimary || isSelected ? 0.95 : 0.72}
                    strokeDasharray={style.strokeDash}
                    rx="2"
                  />
                  {/* Origin candle anchor dot */}
                  <circle
                    cx={z.xStart}
                    cy={z.y + z.height / 2}
                    r={isPrimary || isSelected ? '3' : '2.4'}
                    fill={style.stroke}
                    fillOpacity={z.isTerminal ? 0.55 : 0.95}
                  />
                  <text
                    x={Math.min(z.xStart + 6, projection.candlePlotRight - 140)}
                    y={labelY}
                    fontSize="8"
                    fill={style.text}
                    fillOpacity={z.isTerminal ? 0.75 : 1}
                    className="font-mono font-bold"
                  >
                    {isSupply ? 'SUPPLY' : 'DEMAND'} · {flags.join(' · ')}
                  </text>
                </g>
              );
            })}

            {/* OHLC Candlesticks */}
            {displayCandles.map((c, idx) => {
              const cx = projection.plotLeft + idx * stepX + stepX / 2;
              const yHigh = priceToY(c.high);
              const yLow = priceToY(c.low);
              const yOpen = priceToY(c.open);
              const yClose = priceToY(c.close);
              const isBull = c.close >= c.open;
              const color = isBull ? '#10b981' : '#f43f5e';
              const bodyTop = Math.min(yOpen, yClose);
              const bodyH = Math.max(1.5, Math.abs(yClose - yOpen));
              const isHovered = hoveredIndex === idx;

              return (
                <g key={idx}>
                  {isHovered && (
                    <line
                      x1={cx}
                      y1={projection.plotTop}
                      x2={cx}
                      y2={projection.plotBottom}
                      stroke="currentColor"
                      className="text-zinc-400/50"
                      strokeWidth="0.8"
                      strokeDasharray="2 2"
                    />
                  )}
                  <line
                    x1={cx}
                    y1={yHigh}
                    x2={cx}
                    y2={yLow}
                    stroke={color}
                    strokeWidth={isHovered ? '1.6' : '1.1'}
                  />
                  <rect
                    x={cx - bodyWidth / 2}
                    y={bodyTop}
                    width={bodyWidth}
                    height={bodyH}
                    fill={color}
                    fillOpacity={isHovered ? 1 : 0.88}
                    rx="0.6"
                  />
                </g>
              );
            })}

            {/* Fallback notice when candles haven't loaded yet */}
            {displayCandles.length === 0 && (
              <text
                x={(projection.plotLeft + projection.candlePlotRight) / 2}
                y={(projection.plotTop + projection.plotBottom) / 2}
                textAnchor="middle"
                fontSize="10"
                className="fill-zinc-400 dark:fill-zinc-500 font-sans"
              >
                Zones scaled proportionally — OHLC candle feed standby
              </text>
            )}

            {/* Current Price Line */}
            {latestClose !== null && Number.isFinite(latestClose) && (
              <g>
                <line
                  x1={projection.plotLeft}
                  y1={priceToY(latestClose)}
                  x2={projection.plotRight}
                  y2={priceToY(latestClose)}
                  stroke="#6366f1"
                  strokeWidth="1"
                  strokeDasharray="2 2"
                />
                <rect
                  x={projection.plotRight + 2}
                  y={priceToY(latestClose) - 8}
                  width="70"
                  height="16"
                  rx="3"
                  fill="#4f46e5"
                />
                <text
                  x={projection.plotRight + 6}
                  y={priceToY(latestClose) + 3}
                  fontSize="8.5"
                  fill="#ffffff"
                  className="font-mono font-bold"
                >
                  {formatAxisPrice(latestClose, pair)}
                </text>
              </g>
            )}
          </svg>
        )}
      </div>

      {/* Bottom Zone Selector Strip (Independent Multi-Zone List with Lifecycle State Badges) */}
      {projection.zoneRects.length > 0 && (
        <div className="px-3.5 py-2.5 border-t border-zinc-200/80 dark:border-zinc-800/80 bg-zinc-50/50 dark:bg-zinc-900/30 flex flex-wrap items-center gap-1.5 max-h-28 overflow-y-auto">
          {projection.zoneRects.map((z) => {
            const isSupply = z.direction === 'SELL';
            const isSelected = activeZoneRect?.id === z.id;
            const style = getZoneVisualStyle(z.displayState, z.direction, isSelected);
            return (
              <button
                key={z.id}
                type="button"
                onClick={() => setSelectedZoneId(z.id)}
                className={`px-2 py-1 rounded-lg text-[10px] font-mono border transition-all flex items-center gap-1.5 cursor-pointer ${
                  isSelected
                    ? style.badgeClass + ' font-bold ring-1 ring-current/25'
                    : 'bg-white dark:bg-zinc-900 border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-400 hover:border-zinc-400'
                }`}
              >
                <span className={`w-1.5 h-1.5 rounded-full ${style.dotClass}`} />
                <span>{isSupply ? 'S' : 'D'}</span>
                <span>[{formatAxisPrice(z.low, pair)}–{formatAxisPrice(z.high, pair)}]</span>
                <span className="text-[9px] font-semibold opacity-80">{style.shortLabel}</span>
                {!z.htfAligned && !z.isTerminal && (
                  <span className="px-1 rounded bg-zinc-500/15 text-zinc-600 dark:text-zinc-300 text-[9px]">cHTF</span>
                )}
                {!z.strategyEligible && !z.isTerminal && (
                  <span className="px-1 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300 text-[9px]">Display</span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default SupplyDemandChart;
