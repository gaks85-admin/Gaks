import React from 'react';
import { 
  Info, 
  Send, 
  CheckCircle2, 
  Sparkles, 
  Search, 
  AlertTriangle, 
  X, 
  Play, 
  Check,
  TrendingUp,
  TrendingDown,
  Target,
  ShieldAlert,
  Clock,
  Activity,
  Zap,
  Unlink
} from 'lucide-react';
import { ChartCandle, WatchlistItem } from '../types';
import { normalizeSymbol } from '../../lib/market-utils';
import { getMarketStatusBadge } from '../lib/market-hours';
import { computeZoneOverlayRect } from '../lib/zone-settings';

import { TradeHistory } from './TradeHistory';
import { SupplyDemandChart } from './SupplyDemandChart';

export interface ActiveTradeData {
  watcherId?: string;
  tradeId?: string | null;
  symbol: string;
  timeframe: string;
  direction: 'BUY' | 'SELL';
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  currentPrice?: number;
  openedAt?: string | null;
}

export interface WatcherTabProps {
  isTelegramLoading: boolean;
  telegramConnection: {
    connected: boolean;
    telegram_username?: string | null;
    telegram_user_id?: string | null;
    telegram_user_id_masked?: string | null;
    telegram_chat_id?: string | null;
    telegram_chat_id_masked?: string | null;
  } | null;
  isTelegramConnecting: boolean;
  isTelegramDisconnecting?: boolean;
  handleConnectTelegram: () => void;
  handleDisconnectTelegram?: () => Promise<void> | void;
  telegramSuccessMessage?: string | null;
  telegramErrorMessage?: string | null;
  telegramPendingLink?: { deepLink: string; expiresAt?: string | null } | null;
  isWatcherActive: boolean;
  watcherTradeStatus: string;
  watcherSearch: string;
  setWatcherSearch: (val: string) => void;
  watcherTimeframe: string;
  setWatcherTimeframe: (val: string) => void;
  watcherLastScanAt: string | null;
  watcherLastCandle: string | null;
  watcherErrorMessage: string | null;
  isTimeframeMismatch: boolean;
  compiledStrategyTimeframes: string[];
  watchlist: WatchlistItem[];
  stopAiMarketWatcher: () => void;
  startAiMarketWatcher: (symbol: string, tf: string) => void;
  isAdmin: boolean;
  triggerNotification: (msg: string, type?: 'success' | 'error' | 'info') => void;
  getSparklinePaths: (points?: number[], width?: number, height?: number, bounds?: { min?: number; max?: number }) => { lineD: string; fillD: string };
  handleRemovePair: (symbol: string) => void;
  geminiKeyExists?: boolean;
  onGoToSettings?: () => void;
  activeTrade?: ActiveTradeData | null;
  watcherZone?: {
    id?: string;
    type?: string;
    direction?: 'BUY' | 'SELL';
    high?: number;
    low?: number;
    invalidationLevel?: number;
    status?: string;
    reasoning?: string;
    tappedAt?: string | null;
    htfTrend?: string;
    htfTimeframe?: string;
    zoneCategory?: string;
    zoneSubType?: string;
    originCandle?: string;
    createdCandleTime?: string;
    candleIndex?: number;
    tradeQualified?: boolean;
    tradeQualityScore?: number;
    tradeBlockReason?: string | null;
    markedZones?: any[];
    srLevels?: any[];
  } | null;
  persistedZones?: any[];
  onResolveTrade?: (watcherId: string, resolutionType: 'TP_HIT' | 'SL_HIT' | 'BREAKEVEN' | 'MANUAL_CLOSE', exitPrice?: number) => Promise<void>;
  isResolvingTrade?: boolean;
  userId?: string;
  accessToken?: string;
}

export const WatcherTab: React.FC<WatcherTabProps> = ({
  isTelegramLoading,
  telegramConnection,
  isTelegramConnecting,
  isTelegramDisconnecting = false,
  handleConnectTelegram,
  handleDisconnectTelegram,
  telegramSuccessMessage = null,
  telegramErrorMessage = null,
  telegramPendingLink = null,
  isWatcherActive,
  watcherTradeStatus,
  watcherSearch,
  setWatcherSearch,
  watcherTimeframe,
  setWatcherTimeframe,
  watcherLastScanAt,
  watcherLastCandle,
  watcherErrorMessage,
  isTimeframeMismatch,
  compiledStrategyTimeframes,
  watchlist,
  stopAiMarketWatcher,
  startAiMarketWatcher,
  isAdmin,
  triggerNotification,
  getSparklinePaths,
  handleRemovePair,
  geminiKeyExists = true,
  onGoToSettings,
  activeTrade,
  watcherZone,
  persistedZones = [],
  onResolveTrade,
  isResolvingTrade = false,
  userId,
  accessToken,
}) => {
  const [zoneChartCandles, setZoneChartCandles] = React.useState<ChartCandle[]>([]);
  const [isLoadingZoneCandles, setIsLoadingZoneCandles] = React.useState(false);
  const [isDisconnectModalOpen, setIsDisconnectModalOpen] = React.useState(false);

  React.useEffect(() => {
    if (!isDisconnectModalOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isTelegramDisconnecting) {
        setIsDisconnectModalOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isDisconnectModalOpen, isTelegramDisconnecting]);

  const telegramAccountIdentifier = React.useMemo(() => {
    if (telegramConnection?.telegram_username) {
      return `@${telegramConnection.telegram_username}`;
    }
    if (telegramConnection?.telegram_user_id) {
      return `ID: ${telegramConnection.telegram_user_id}`;
    }
    if (telegramConnection?.telegram_user_id_masked) {
      return `ID: ${telegramConnection.telegram_user_id_masked}`;
    }
    if (telegramConnection?.telegram_chat_id) {
      return `Chat ID: ${telegramConnection.telegram_chat_id}`;
    }
    if (telegramConnection?.telegram_chat_id_masked) {
      return `Chat ID: ${telegramConnection.telegram_chat_id_masked}`;
    }
    return null;
  }, [telegramConnection]);

  const onConfirmDisconnect = async () => {
    if (!handleDisconnectTelegram || isTelegramDisconnecting) return;
    await handleDisconnectTelegram();
    setIsDisconnectModalOpen(false);
  };

  React.useEffect(() => {
    if (!isWatcherActive || !watcherSearch || !accessToken) {
      setZoneChartCandles([]);
      return;
    }
    let cancelled = false;
    const fetchZoneCandles = async () => {
      setIsLoadingZoneCandles(true);
      try {
        const res = await fetch(
          `/api/watcher/candles?pair=${encodeURIComponent(watcherSearch)}&timeframe=${encodeURIComponent(watcherTimeframe || 'H1')}&limit=90`,
          {
            headers: { Authorization: `Bearer ${accessToken}` }
          }
        );
        if (!res.ok) return;
        const json = await res.json();
        if (!cancelled && json?.success && Array.isArray(json.candles)) {
          setZoneChartCandles(json.candles);
        }
      } catch {
        // Fallback to watchlist candles below when network/rate feed is unavailable
      } finally {
        if (!cancelled) setIsLoadingZoneCandles(false);
      }
    };
    fetchZoneCandles();
    const timer = setInterval(fetchZoneCandles, 30000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [isWatcherActive, watcherSearch, watcherTimeframe, accessToken, watcherZone?.id]);

  const matchingMonitoredPair = React.useMemo(
    () => (watchlist || []).find((w) => w && w.symbol && normalizeSymbol(w.symbol) === normalizeSymbol(watcherSearch || '')),
    [watchlist, watcherSearch]
  );

  // Derive telemetry if activeTrade is available
  const activeTelemetry = React.useMemo(() => {
    if (!activeTrade || !activeTrade.entryPrice || !activeTrade.stopLoss || !activeTrade.takeProfit) {
      return null;
    }
    const cleanSym = (activeTrade.symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const isIndex = ['NAS', 'NDX', 'US100', 'US30', 'DOW', 'SPX', 'US500', 'US2000', 'GER', 'DE30', 'DE40', 'DAX', 'UK100', 'FTSE', 'JP225', 'HK50'].some(k => cleanSym.includes(k));
    const isCrypto = ['BTC', 'ETH', 'SOL', 'XRP', 'LTC', 'ADA', 'DOGE', 'BNB', 'AVAX', 'DOT', 'LINK', 'MATIC', 'TON', 'SUI'].some(k => cleanSym.startsWith(k)) || cleanSym.endsWith('USDT') || cleanSym.endsWith('USDC');
    const pipSize = isIndex
      ? 1.0
      : isCrypto
        ? (activeTrade.entryPrice >= 1000 ? 1.0 : activeTrade.entryPrice >= 10 ? 0.01 : 0.0001)
        : (cleanSym.includes('JPY') || cleanSym.includes('XAU') || cleanSym.includes('GOLD') || cleanSym.includes('XAG') || cleanSym.includes('SILVER'))
          ? 0.01
          : 0.0001;
    const isBuy = (activeTrade.direction || 'BUY').toUpperCase() === 'BUY';
    const currentPrice = activeTrade.currentPrice || activeTrade.entryPrice;
    
    const riskDist = isBuy ? activeTrade.entryPrice - activeTrade.stopLoss : activeTrade.stopLoss - activeTrade.entryPrice;
    const rewardDist = isBuy ? activeTrade.takeProfit - activeTrade.entryPrice : activeTrade.entryPrice - activeTrade.takeProfit;
    const profitDist = isBuy ? currentPrice - activeTrade.entryPrice : activeTrade.entryPrice - currentPrice;

    const unrealizedR = riskDist > 0 ? Math.round((profitDist / riskDist) * 100) / 100 : 0;
    const targetR = riskDist > 0 ? Math.round((rewardDist / riskDist) * 100) / 100 : 2.0;

    const pipsProfit = Math.round((profitDist / pipSize) * 10) / 10;
    const pipsToTP = Math.round((Math.abs(activeTrade.takeProfit - currentPrice) / pipSize) * 10) / 10;
    const pipsToSL = Math.round((Math.abs(activeTrade.stopLoss - currentPrice) / pipSize) * 10) / 10;

    const totalRange = Math.abs(activeTrade.takeProfit - activeTrade.stopLoss);
    let progressPct = 50;
    if (totalRange > 0) {
      if (isBuy) {
        progressPct = Math.min(100, Math.max(0, Math.round(((currentPrice - activeTrade.stopLoss) / totalRange) * 100)));
      } else {
        progressPct = Math.min(100, Math.max(0, Math.round(((activeTrade.stopLoss - currentPrice) / totalRange) * 100)));
      }
    }

    return {
      unrealizedR,
      targetR,
      pipsProfit,
      pipsToTP,
      pipsToSL,
      progressPct,
      currentPrice
    };
  }, [activeTrade]);
  return (
    <div className="space-y-8 animate-fade-in">
      
      {/* Header Title */}
      <div className="space-y-2">
        <h1 className="text-[32px] sm:text-[36px] font-semibold tracking-[-0.035em] text-zinc-950 dark:text-white leading-[1.15] font-sans">Market Watcher</h1>
        <p className="text-[15px] sm:text-[16px] font-normal tracking-[-0.01em] text-zinc-500 dark:text-zinc-400 leading-[1.45] max-w-sm">
          Build a personal watchlist with AI signals and confidence scoring.
        </p>
      </div>

      {/* AI Watcher Activation Widget */}
      <div className="p-5 rounded-3xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#0c0c0e]/60 space-y-4 shadow-sm">
        {isTelegramLoading ? (
          <div className="flex items-center justify-between py-2">
            <div className="flex items-center gap-3">
              <div className="w-4 h-4 rounded-full border-2 border-zinc-200 dark:border-zinc-700 border-t-zinc-400 dark:border-t-zinc-400 animate-spin"></div>
              <div>
                <h4 className="text-xs font-bold text-zinc-700 dark:text-zinc-300">Checking Telegram Connection...</h4>
                <p className="text-[10px] text-zinc-500">Querying secure alert routing states</p>
              </div>
            </div>
          </div>
        ) : !telegramConnection?.connected ? (
          <div className="space-y-4 w-full">
            <div className="p-4 rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/50 text-xs space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 font-semibold text-zinc-950 dark:text-white">
                  <span className="w-2 h-2 rounded-full bg-zinc-400 dark:bg-zinc-500" aria-hidden="true"></span>
                  <span>Telegram: Not connected</span>
                </div>
                <span className="text-[10px] font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
                  Disconnected
                </span>
              </div>
              <p className="text-[11px] text-zinc-500 dark:text-zinc-400 leading-normal">
                Connect your Telegram account to receive trade signals and activate the AI Market Watcher.
              </p>
            </div>

            {telegramErrorMessage && (
              <div className="p-3 rounded-xl border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/30 text-[11px] text-rose-800 dark:text-rose-200 flex items-start gap-2 shadow-tint-risk">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-rose-600 dark:text-rose-400" />
                <span><strong className="font-bold mr-1">Action Required:</strong>{telegramErrorMessage}</span>
              </div>
            )}

            {telegramSuccessMessage && (
              <div className="p-3 rounded-xl border border-emerald-200 dark:border-emerald-800/60 bg-emerald-50/70 dark:bg-emerald-950/30 text-[11px] text-emerald-800 dark:text-emerald-200 flex items-start gap-2 shadow-tint-profit">
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5 text-emerald-600 dark:text-emerald-400" />
                <span><strong className="font-bold mr-1">Confirmed:</strong>{telegramSuccessMessage}</span>
              </div>
            )}

            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
              <div className="flex items-center gap-3">
                <div className="w-3.5 h-3.5 rounded-full bg-zinc-200 dark:bg-zinc-700 shrink-0"></div>
                <div>
                  <h4 className="text-xs font-bold text-zinc-950 dark:text-white">AI Market Watcher Engine</h4>
                  <p className="text-[10px] text-zinc-500">Status: <span className="font-bold">STANDBY (LINK REQUIRED)</span></p>
                </div>
              </div>

              <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 w-full sm:w-auto">
                {telegramPendingLink?.deepLink && (
                  <a
                    href={telegramPendingLink.deepLink}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="w-full sm:w-auto justify-center px-5 py-2.5 rounded-full text-xs font-bold border border-zinc-900 dark:border-zinc-100 bg-white dark:bg-zinc-900 text-zinc-950 dark:text-white hover:bg-zinc-100 dark:hover:bg-zinc-800 active:scale-95 transition-all flex items-center gap-1.5 whitespace-nowrap"
                  >
                    <Send className="w-3.5 h-3.5" />
                    <span>Open @Gaksai_bot</span>
                  </a>
                )}

                <button
                  type="button"
                  onClick={handleConnectTelegram}
                  disabled={isTelegramConnecting}
                  className="w-full sm:w-auto justify-center px-5 py-2.5 rounded-full text-xs font-bold bg-zinc-950 dark:bg-white text-white dark:text-black hover:bg-zinc-800 dark:hover:bg-zinc-200 active:scale-95 transition-all flex items-center gap-1.5 cursor-pointer shadow-md disabled:opacity-50 whitespace-nowrap"
                >
                  {isTelegramConnecting ? (
                    <div className="w-3.5 h-3.5 rounded-full border-2 border-white dark:border-black border-t-transparent animate-spin"></div>
                  ) : (
                    <>
                      <Send className="w-3.5 h-3.5" />
                      <span>Connect Telegram</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div className="w-full space-y-4">
            {/* Connection status bar */}
            <div className="p-4 rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/60 text-zinc-900 dark:text-zinc-200 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-xs">
              <div className="flex flex-wrap items-center gap-2 min-w-0">
                <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                <span className="font-semibold text-zinc-950 dark:text-white">Telegram: Connected</span>
                {telegramAccountIdentifier && (
                  <span className="text-[11px] font-mono text-zinc-700 dark:text-zinc-300 bg-zinc-200/80 dark:bg-zinc-800 px-2.5 py-0.5 rounded-full truncate max-w-full">
                    {telegramAccountIdentifier}
                  </span>
                )}
              </div>

              {handleDisconnectTelegram && (
                <button
                  type="button"
                  onClick={() => setIsDisconnectModalOpen(true)}
                  disabled={isTelegramDisconnecting}
                  className="w-full sm:w-auto justify-center px-3.5 py-1.5 rounded-full text-[11px] font-semibold border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-900 active:scale-95 transition-all flex items-center gap-1.5 cursor-pointer disabled:opacity-50 shrink-0"
                >
                  {isTelegramDisconnecting ? (
                    <div className="w-3 h-3 rounded-full border-2 border-zinc-900 dark:border-zinc-100 border-t-transparent animate-spin"></div>
                  ) : (
                    <Unlink className="w-3.5 h-3.5" />
                  )}
                  <span>{isTelegramDisconnecting ? 'Disconnecting...' : 'Disconnect Telegram'}</span>
                </button>
              )}
            </div>

            {telegramErrorMessage && (
              <div className="p-3 rounded-xl border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/30 text-[11px] text-rose-800 dark:text-rose-200 flex items-start gap-2 shadow-tint-risk">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-rose-600 dark:text-rose-400" />
                <span><strong className="font-bold mr-1">Action Required:</strong>{telegramErrorMessage}</span>
              </div>
            )}

            {telegramSuccessMessage && (
              <div className="p-3 rounded-xl border border-emerald-200 dark:border-emerald-800/60 bg-emerald-50/70 dark:bg-emerald-950/30 text-[11px] text-emerald-800 dark:text-emerald-200 flex items-start gap-2 shadow-tint-profit">
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5 text-emerald-600 dark:text-emerald-400" />
                <span><strong className="font-bold mr-1">Confirmed:</strong>{telegramSuccessMessage}</span>
              </div>
            )}

            {!geminiKeyExists && !isWatcherActive && (
              <div className="p-4 rounded-2xl border border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300 text-xs space-y-2 shadow-tint-caution">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-semibold">
                    <Info className="w-4 h-4 shrink-0 text-amber-500" />
                    <span>Action Required: Gemini API Key</span>
                  </div>
                  {onGoToSettings && (
                    <button
                      type="button"
                      onClick={onGoToSettings}
                      className="px-3 py-1 rounded-full bg-amber-500/15 hover:bg-amber-500/25 text-amber-700 dark:text-amber-300 font-semibold text-[11px] transition-colors cursor-pointer whitespace-nowrap shrink-0"
                    >
                      Open Settings →
                    </button>
                  )}
                </div>
                <p className="text-[11px] text-zinc-600 dark:text-zinc-400 leading-normal">
                  Market Watcher requires a valid Gemini API key to perform automated market analysis. Please add your key in Settings before activating.
                </p>
              </div>
            )}

            <div className="flex items-center justify-between gap-4">
              <div className="flex items-center gap-3">
                <div className="relative">
                  <div className={`w-3.5 h-3.5 rounded-full ${isWatcherActive ? 'bg-zinc-950 dark:bg-white animate-pulse' : 'bg-zinc-200 dark:bg-zinc-700'}`}></div>
                  {isWatcherActive && <div className="absolute inset-0 rounded-full bg-zinc-950 dark:bg-white animate-ping opacity-70"></div>}
                </div>
                <div>
                  <h4 className="text-xs font-bold text-zinc-950 dark:text-white">AI Market Watcher Engine</h4>
                  <div className="text-[10px] text-zinc-500 dark:text-zinc-400 space-y-0.5">
                    <p>
                      Status: <span className={isWatcherActive ? 'text-zinc-950 dark:text-white font-bold' : (!geminiKeyExists ? 'text-amber-500 font-bold' : 'text-zinc-400 dark:text-zinc-500 font-bold')}>
                        {isWatcherActive 
                          ? `ACTIVE & MONITORED (${watcherTradeStatus})` 
                          : (!geminiKeyExists ? 'STANDBY (GEMINI KEY REQUIRED)' : 'STANDBY')}
                      </span>
                    </p>
                    {isWatcherActive && watcherSearch && (
                      <p className="text-[9px] text-zinc-500 font-mono">
                        Action: Analyzing {watcherSearch} on {watcherTimeframe}
                      </p>
                    )}
                    {isWatcherActive && watcherLastScanAt && (
                      <p className="text-[9px] text-zinc-500 font-mono">
                        Last Scan: {new Date(watcherLastScanAt).toLocaleTimeString()}
                      </p>
                    )}
                    {isWatcherActive && watcherLastCandle && (
                      <p className="text-[9px] text-zinc-500 font-mono">
                        Last Candle: {watcherLastCandle}
                      </p>
                    )}
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}

        {watcherErrorMessage && (
          <div className="p-3 rounded-2xl bg-rose-500/10 border border-rose-500/25 text-rose-600 dark:text-rose-400 text-xs flex items-start gap-2 shadow-tint-risk">
            <Info className="w-4 h-4 mt-0.5 shrink-0" />
            <p className="leading-normal"><strong className="font-bold mr-1">Error:</strong>{watcherErrorMessage}</p>
          </div>
        )}
      </div>

      {/* Sideways / Unclear Trend Banner (Default to NO TRADE per user rule) */}
      {isWatcherActive && watcherTradeStatus === 'SIDEWAYS_NO_TRADE' && (
        <div className="p-4 rounded-3xl border border-amber-500/30 dark:border-amber-500/20 bg-amber-500/5 dark:bg-amber-950/20 flex items-start gap-3 shadow-tint-caution animate-fade-in">
          <ShieldAlert className="w-5 h-5 text-amber-500 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <span className="text-xs font-bold text-zinc-900 dark:text-white uppercase tracking-wider block">
              Notice — Sideways Trend: No Trade Mode Active
            </span>
            <p className="text-[11px] text-zinc-600 dark:text-zinc-400 leading-relaxed">
              Market structure analysis indicates sideways consolidation or ambiguous momentum. Per your strategy rules, Gaks AI has defaulted to NO TRADE to protect capital. The engine will resume marking zones as soon as a decisive directional trend is established.
            </p>
          </div>
        </div>
      )}

      {/* No Distinct Zone Found Banner */}
      {isWatcherActive && watcherTradeStatus === 'NO_DISTINCT_ZONE_FOUND' && !watcherZone && (
        <div className="p-4 rounded-3xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/60 flex items-center gap-3 shadow-xs animate-fade-in">
          <Info className="w-4 h-4 text-zinc-500 shrink-0" />
          <p className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
            No distinct zone identified.
          </p>
        </div>
      )}

      {/* Marked Trading Zone Card (When waiting for tap or tapped) */}
      {isWatcherActive && watcherTradeStatus !== 'ACTIVE' && watcherZone && (
        <div className={`p-5 rounded-3xl border ${
          watcherZone.status === 'ZONE_TAPPED'
            ? 'border-sky-500/30 dark:border-sky-500/20 bg-sky-500/5 dark:bg-sky-950/20 shadow-tint-accent'
            : 'border-amber-500/30 dark:border-amber-500/20 bg-amber-500/5 dark:bg-amber-950/20 shadow-tint-caution'
        } space-y-4 animate-fade-in`}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2.5">
              <Target className={`w-4 h-4 shrink-0 ${watcherZone.status === 'ZONE_TAPPED' ? 'text-sky-500' : 'text-amber-500'}`} />
              <span className="text-xs font-bold uppercase tracking-wider text-zinc-900 dark:text-white">
                Marked Zone Markout
              </span>
              <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold tracking-wider uppercase border whitespace-nowrap ${
                watcherZone.status === 'ZONE_TAPPED'
                  ? 'bg-sky-100 dark:bg-sky-950/60 text-sky-700 dark:text-sky-300 border-sky-300 dark:border-sky-800'
                  : 'bg-amber-100 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border-amber-300 dark:border-amber-800'
              }`}>
                {watcherZone.status === 'ZONE_TAPPED' ? 'ZONE TAPPED · EVALUATING' : 'WAITING FOR TAP'}
              </span>
              {watcherZone.type && (
                <span className="text-[10px] font-mono text-zinc-500 dark:text-zinc-400 bg-zinc-100 dark:bg-zinc-800 px-2 py-0.5 rounded-md uppercase">
                  {watcherZone.type} ({watcherZone.direction || 'ZONE'})
                </span>
              )}
              {watcherZone.htfTrend && (
                <span className={`px-2 py-0.5 rounded-md text-[10px] font-mono font-semibold uppercase border ${
                  watcherZone.htfTrend === 'BULLISH'
                    ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20'
                    : watcherZone.htfTrend === 'BEARISH'
                    ? 'bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/20'
                    : 'bg-zinc-500/10 text-zinc-600 dark:text-zinc-400 border-zinc-500/20'
                }`}>
                  {watcherZone.htfTimeframe || 'H4'} TREND: {watcherZone.htfTrend}
                </span>
              )}
            </div>
            {watcherZone.reasoning && (
              <span className="text-[11px] text-zinc-500 dark:text-zinc-400 italic">
                {watcherZone.reasoning}
              </span>
            )}
          </div>

          <div className="rounded-2xl bg-white/80 dark:bg-zinc-900/60 border border-zinc-200/80 dark:border-zinc-800 grid grid-cols-2 sm:grid-cols-3 divide-y sm:divide-y-0 sm:divide-x divide-zinc-200/80 dark:divide-zinc-800">
            <div className="p-3 space-y-0.5">
              <span className="text-[10px] uppercase font-bold text-zinc-500 block">Zone High</span>
              <span className="text-xs sm:text-sm font-bold font-mono text-zinc-900 dark:text-white tabular-nums">
                {watcherZone.high}
              </span>
            </div>
            <div className="p-3 space-y-0.5">
              <span className="text-[10px] uppercase font-bold text-zinc-500 block">Zone Low</span>
              <span className="text-xs sm:text-sm font-bold font-mono text-zinc-900 dark:text-white tabular-nums">
                {watcherZone.low}
              </span>
            </div>
            {watcherZone.invalidationLevel && (
              <div className="p-3 space-y-0.5 col-span-2 sm:col-span-1">
                <span className="text-[10px] uppercase font-bold text-rose-500 block">Invalidation Level</span>
                <span className="text-xs sm:text-sm font-bold font-mono text-zinc-900 dark:text-white tabular-nums">
                  {watcherZone.invalidationLevel}
                </span>
              </div>
            )}
          </div>

          {watcherZone.tradeQualified === false && (
            <div className="p-3 rounded-2xl border border-amber-500/25 bg-amber-500/10 text-amber-800 dark:text-amber-300 text-[11px] flex items-start gap-2 shadow-tint-caution">
              <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-amber-500" />
              <div>
                <span className="font-bold">Warning: Zone Marked — Trade Not Authorized</span>
                {typeof watcherZone.tradeQualityScore === 'number' && (
                  <span className="ml-1.5 font-mono">(Quality Score: {watcherZone.tradeQualityScore}% / Required &ge; 75%)</span>
                )}
                {watcherZone.tradeBlockReason && (
                  <p className="text-[10px] text-amber-700/90 dark:text-amber-200/80 mt-0.5">{watcherZone.tradeBlockReason}</p>
                )}
              </div>
            </div>
          )}

          <SupplyDemandChart
            pair={watcherSearch || matchingMonitoredPair?.symbol || 'MARKET'}
            timeframe={watcherTimeframe || matchingMonitoredPair?.timeframe || 'H1'}
            candles={zoneChartCandles.length > 0 ? zoneChartCandles : (matchingMonitoredPair?.candles || [])}
            primaryZone={typeof watcherZone.high === 'number' && typeof watcherZone.low === 'number' ? (watcherZone as any) : null}
            markedZones={Array.isArray(watcherZone.markedZones) ? watcherZone.markedZones : undefined}
            persistedZones={Array.isArray(persistedZones) && persistedZones.length > 0 ? persistedZones : undefined}
            srLevels={Array.isArray(watcherZone.srLevels) ? watcherZone.srLevels : undefined}
            currentPrice={matchingMonitoredPair?.price}
            loading={isLoadingZoneCandles}
          />
        </div>
      )}

      {/* Persisted Multi-Zone View (Retained even when primary watchers.zone_data is cleared) */}
      {isWatcherActive && watcherTradeStatus !== 'ACTIVE' && !watcherZone && Array.isArray(persistedZones) && persistedZones.length > 0 && (
        <div className="p-5 rounded-3xl border border-zinc-200/80 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/40 space-y-4 animate-fade-in">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Target className="w-4 h-4 text-zinc-500" />
              <span className="text-xs font-bold uppercase tracking-wider text-zinc-900 dark:text-white">
                Persisted Zone Map
              </span>
              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase border bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300 border-zinc-300 dark:border-zinc-700">
                {persistedZones.length} Stored
              </span>
            </div>
            <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
              No active primary execution zone selected; persisted zones remain tracked.
            </span>
          </div>
          <SupplyDemandChart
            pair={watcherSearch || matchingMonitoredPair?.symbol || 'MARKET'}
            timeframe={watcherTimeframe || matchingMonitoredPair?.timeframe || 'H1'}
            candles={zoneChartCandles.length > 0 ? zoneChartCandles : (matchingMonitoredPair?.candles || [])}
            primaryZone={null}
            persistedZones={persistedZones}
            currentPrice={matchingMonitoredPair?.price}
            loading={isLoadingZoneCandles}
          />
        </div>
      )}

      {/* Active Trade Live Telemetry Card (When in ACTIVE trade status) */}
      {isWatcherActive && watcherTradeStatus === 'ACTIVE' && activeTrade && activeTelemetry && (
        <div className="p-6 rounded-3xl border border-emerald-500/30 dark:border-emerald-500/20 bg-emerald-500/5 dark:bg-[#0c1610]/80 space-y-5 shadow-tint-profit animate-fade-in relative overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="flex h-2.5 w-2.5 relative">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
                <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-emerald-500"></span>
              </span>
              <span className="text-xs font-bold uppercase tracking-wider text-emerald-700 dark:text-emerald-400">
                Active Live Position
              </span>
              <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold tracking-wider uppercase border ${
                activeTrade.direction === 'BUY'
                  ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border-emerald-300 dark:border-emerald-800'
                  : 'bg-rose-100 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 border-rose-300 dark:border-rose-800'
              }`}>
                {activeTrade.direction}
              </span>
              <span className="text-xs font-bold text-zinc-900 dark:text-white">
                {activeTrade.symbol} · {activeTrade.timeframe}
              </span>
              {activeTrade.tradeId && (
                <span className="text-[10px] font-mono text-zinc-500 dark:text-zinc-400 bg-zinc-100 dark:bg-zinc-800 px-2 py-0.5 rounded-md">
                  {activeTrade.tradeId}
                </span>
              )}
            </div>

            <div className="text-right">
              <div className={`text-base sm:text-lg font-bold font-mono tracking-tight ${
                activeTelemetry.unrealizedR >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-500'
              }`}>
                {activeTelemetry.unrealizedR >= 0 ? '+' : ''}{activeTelemetry.unrealizedR.toFixed(2)} R
                <span className="text-xs font-normal text-zinc-500 dark:text-zinc-400 ml-1.5 font-sans">
                  ({activeTelemetry.pipsProfit >= 0 ? '+' : ''}{activeTelemetry.pipsProfit} pips)
                </span>
              </div>
            </div>
          </div>

          {/* 4-Metric Grid — Unified container with hairlines (fewer alignment lines) */}
          <div className="rounded-2xl bg-white/80 dark:bg-zinc-900/60 border border-zinc-200/80 dark:border-zinc-800 grid grid-cols-2 sm:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-zinc-200/80 dark:divide-zinc-800">
            <div className="p-3 space-y-0.5">
              <span className="text-[10px] uppercase font-bold text-zinc-500 block">Entry Price</span>
              <span className="text-xs sm:text-sm font-bold font-mono text-zinc-900 dark:text-white tabular-nums">
                {activeTrade.entryPrice}
              </span>
            </div>
            <div className="p-3 space-y-0.5">
              <span className="text-[10px] uppercase font-bold text-zinc-500 block">Current Price</span>
              <span className="text-xs sm:text-sm font-bold font-mono text-zinc-900 dark:text-white tabular-nums">
                {activeTelemetry.currentPrice}
              </span>
            </div>
            <div className="p-3 space-y-0.5">
              <span className="text-[10px] uppercase font-bold text-rose-500 block">Stop Loss</span>
              <div className="flex items-center justify-between gap-1">
                <span className="text-xs sm:text-sm font-bold font-mono text-zinc-900 dark:text-white tabular-nums">
                  {activeTrade.stopLoss}
                </span>
                <span className="text-[10px] text-zinc-400 font-mono">
                  {activeTelemetry.pipsToSL}p
                </span>
              </div>
            </div>
            <div className="p-3 space-y-0.5">
              <span className="text-[10px] uppercase font-bold text-emerald-600 dark:text-emerald-400 block">Take Profit</span>
              <div className="flex items-center justify-between gap-1">
                <span className="text-xs sm:text-sm font-bold font-mono text-zinc-900 dark:text-white tabular-nums">
                  {activeTrade.takeProfit}
                </span>
                <span className="text-[10px] text-zinc-400 font-mono">
                  {activeTelemetry.pipsToTP}p
                </span>
              </div>
            </div>
          </div>

          {/* Visual Range Bar */}
          <div className="space-y-1.5 pt-1">
            <div className="flex justify-between text-[10px] font-bold font-mono text-zinc-500">
              <span className="text-rose-500">SL: {activeTrade.stopLoss}</span>
              <span className="text-zinc-600 dark:text-zinc-300">Progress: {activeTelemetry.progressPct}%</span>
              <span className="text-emerald-600 dark:text-emerald-400">TP: {activeTrade.takeProfit} ({activeTelemetry.targetR}R)</span>
            </div>
            <div className="w-full h-2 rounded-full bg-zinc-200 dark:bg-zinc-800 overflow-hidden relative">
              <div 
                className={`h-full transition-[width] duration-500 ${
                  activeTelemetry.unrealizedR >= 0 ? 'bg-emerald-500' : 'bg-rose-500'
                }`}
                style={{ width: `${activeTelemetry.progressPct}%` }}
              ></div>
            </div>
          </div>

          {/* Manual Outcome Resolution Controls (Admin Only) */}
          {isAdmin && onResolveTrade && activeTrade.watcherId && (
            <div className="pt-2 border-t border-emerald-500/20 dark:border-emerald-500/10 flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                Manual broker sync actions:
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  disabled={isResolvingTrade}
                  onClick={() => onResolveTrade(activeTrade.watcherId!, 'TP_HIT', activeTrade.takeProfit)}
                  className="px-3 py-1.5 rounded-xl text-[10px] font-bold bg-emerald-600 hover:bg-emerald-700 text-white transition-colors cursor-pointer shadow-tint-profit disabled:opacity-50 whitespace-nowrap"
                >
                  Hit Target (+{activeTelemetry.targetR}R)
                </button>
                <button
                  disabled={isResolvingTrade}
                  onClick={() => onResolveTrade(activeTrade.watcherId!, 'BREAKEVEN', activeTrade.entryPrice)}
                  className="px-3 py-1.5 rounded-xl text-[10px] font-bold bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-700 dark:text-zinc-300 transition-colors cursor-pointer shadow-xs disabled:opacity-50 whitespace-nowrap"
                >
                  Breakeven (0.0R)
                </button>
                <button
                  disabled={isResolvingTrade}
                  onClick={() => onResolveTrade(activeTrade.watcherId!, 'SL_HIT', activeTrade.stopLoss)}
                  className="px-3 py-1.5 rounded-xl text-[10px] font-bold bg-rose-600 hover:bg-rose-700 text-white transition-colors cursor-pointer shadow-tint-risk disabled:opacity-50 whitespace-nowrap"
                >
                  Hit Stop (-1.0R)
                </button>
                <button
                  disabled={isResolvingTrade}
                  onClick={() => onResolveTrade(activeTrade.watcherId!, 'MANUAL_CLOSE', activeTelemetry.currentPrice)}
                  className="px-3 py-1.5 rounded-xl text-[10px] font-bold border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-800 dark:text-zinc-200 transition-colors cursor-pointer shadow-xs disabled:opacity-50 whitespace-nowrap"
                >
                  Close at Market
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Add Custom Forex Ticker Form with Timeframe and Activate Button */}
      <div className="p-6 rounded-3xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#0c0c0e]/80 space-y-5 shadow-sm">
        <div className="flex items-center gap-2">
          <Sparkles className="w-4 h-4 text-zinc-950 dark:text-white animate-pulse" />
          <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-600 dark:text-zinc-300">Configure Market Watcher</h3>
        </div>
        
        <div className="space-y-4">
          {/* Pair input */}
          <div className="space-y-2">
            <label className="text-[11px] font-bold uppercase tracking-wider text-zinc-500 block">Forex Pair / Asset Symbol</label>
            <div className="relative rounded-2xl border border-zinc-200 dark:border-zinc-900 bg-white dark:bg-zinc-950/60 overflow-hidden focus-within:border-zinc-400 dark:focus-within:border-zinc-700 shadow-sm">
              <Search className="absolute left-4 top-1/2 -translate-y-1/2 w-4 h-4 text-zinc-400 dark:text-zinc-500" />
              <input
                type="text"
                value={watcherSearch}
                onChange={(e) => setWatcherSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.currentTarget.blur();
                  }
                }}
                className="w-full bg-transparent border-0 py-3.5 pl-11 pr-4 text-xs font-semibold text-zinc-800 dark:text-white focus:outline-none"
              />
            </div>
          </div>

           {/* Timeframe selector */}
          <div className="space-y-2">
            <label className="text-[11px] font-bold uppercase tracking-wider text-zinc-500 block">Analysis Timeframe</label>
            <div className="flex flex-wrap gap-1.5 p-1 rounded-2xl border border-zinc-200 dark:border-zinc-900 bg-zinc-50 dark:bg-zinc-950/40 shadow-inner">
              {['M1', 'M5', 'M15', 'M30', 'H1', 'H4', 'Daily'].map(tf => {
                const isSelected = watcherTimeframe === tf;
                return (
                  <button
                    key={tf}
                    type="button"
                    onClick={() => setWatcherTimeframe(tf)}
                    className={`flex-1 min-w-[42px] py-2 rounded-xl text-[10px] font-bold transition-all cursor-pointer ${
                      isSelected
                        ? 'bg-white dark:bg-zinc-900 text-zinc-950 dark:text-white shadow-sm border border-zinc-200 dark:border-zinc-800'
                        : 'text-zinc-500 dark:text-zinc-400 hover:text-zinc-950 dark:hover:text-white hover:bg-white/50 dark:hover:bg-zinc-900/40'
                    }`}
                  >
                    {tf}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Timeframe Mismatch Warning */}
          {isTimeframeMismatch && (
            <div className="p-4 rounded-2xl border border-rose-500/20 bg-rose-500/5 text-rose-600 dark:text-rose-400 text-xs space-y-2 shadow-tint-risk">
              <div className="flex items-center gap-2 font-semibold">
                <AlertTriangle className="w-4 h-4 shrink-0 text-rose-600 dark:text-rose-400" />
                <span>Action Required: Strategy Timeframe Mismatch</span>
              </div>
              <p className="text-[11px] text-zinc-500 dark:text-zinc-400 leading-normal">
                Your strategy was written for: <span className="font-bold font-mono text-zinc-950 dark:text-white">{compiledStrategyTimeframes.join(', ')}</span>.
                You selected: <span className="font-bold font-mono text-zinc-950 dark:text-white">{watcherTimeframe}</span>.
                <br />
                Please select <span className="font-bold font-mono text-zinc-950 dark:text-white">{compiledStrategyTimeframes.join(' or ')}</span> or edit your strategy.
              </p>
            </div>
          )}

          {/* Activation Trigger */}
          {(() => {
            const isPairInWatchlist = (watchlist || []).some(w => w && w.symbol && normalizeSymbol(w.symbol) === normalizeSymbol(watcherSearch || ''));
            
            if (isWatcherActive && (isAdmin || isPairInWatchlist)) {
              const isUpdateDisabled = !watcherSearch.trim() || !watcherTimeframe || isTimeframeMismatch;
              return (
                <div className="flex items-center gap-2 mt-2">
                  <button
                    onClick={stopAiMarketWatcher}
                    className="flex-1 flex items-center justify-center gap-2 px-4 sm:px-5 py-3.5 rounded-full text-xs font-bold transition-colors shadow-sm font-display bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-300 hover:text-zinc-950 dark:hover:text-white hover:border-zinc-400 dark:hover:border-zinc-700 cursor-pointer whitespace-nowrap min-w-0"
                  >
                    <X className="w-3.5 h-3.5 shrink-0" />
                    <span>Stop Watcher</span>
                  </button>
                  <button
                    disabled={isUpdateDisabled}
                    onClick={() => {
                      if (isUpdateDisabled) return;
                      startAiMarketWatcher(watcherSearch, watcherTimeframe);
                    }}
                    className={`flex-1 flex items-center justify-center gap-2 px-4 sm:px-5 py-3.5 rounded-full text-xs font-bold transition-colors shadow-sm font-display whitespace-nowrap min-w-0 ${
                      isUpdateDisabled
                        ? 'bg-zinc-100 dark:bg-zinc-800 text-zinc-400 dark:text-zinc-500 cursor-not-allowed'
                        : 'bg-zinc-950 dark:bg-white text-white dark:text-black hover:bg-zinc-800 dark:hover:bg-zinc-200 active:scale-[0.98] cursor-pointer'
                    }`}
                  >
                    <Play className={`w-3.5 h-3.5 shrink-0 fill-current ${isUpdateDisabled ? 'text-zinc-400 dark:text-zinc-500' : 'text-white dark:text-zinc-950 stroke-white dark:stroke-zinc-950'}`} />
                    <span>Update Watcher</span>
                  </button>
                </div>
              );
            } else {
              const isDisabled = (isWatcherActive && !isAdmin) || !watcherSearch.trim() || !watcherTimeframe || isTimeframeMismatch || !geminiKeyExists;
              return (
                <div className="space-y-3 mt-2">
                  <button
                    disabled={isDisabled}
                    onClick={() => {
                      if (isDisabled) return;
                      startAiMarketWatcher(watcherSearch, watcherTimeframe);
                    }}
                    className={`w-full flex items-center justify-center gap-2 px-5 py-3.5 rounded-full text-xs font-bold transition-colors shadow-sm font-display whitespace-nowrap ${
                      isDisabled
                        ? 'bg-zinc-100 dark:bg-zinc-800 text-zinc-400 dark:text-zinc-500 cursor-not-allowed'
                        : 'bg-zinc-950 dark:bg-white text-white dark:text-black hover:bg-zinc-800 dark:hover:bg-zinc-200 active:scale-[0.98] cursor-pointer'
                    }`}
                  >
                    <Play className={`w-3.5 h-3.5 shrink-0 fill-current ${isDisabled ? 'text-zinc-400 dark:text-zinc-500' : 'text-white dark:text-zinc-950 stroke-white dark:stroke-zinc-950'}`} />
                    <span>Activate Watcher</span>
                  </button>

                  {!geminiKeyExists && (
                    <p className="text-[11px] text-amber-600 dark:text-amber-400 text-center font-medium">
                      Action Required: Gemini API key needed. Configure your key in Settings to activate.
                    </p>
                  )}
                  
                  {isWatcherActive && !isAdmin && (
                    <div className="p-3 rounded-2xl bg-zinc-50 dark:bg-zinc-900/50 border border-zinc-100 dark:border-zinc-800 text-zinc-500 dark:text-zinc-400 text-center text-[11px] leading-relaxed shadow-inner">
                      Free accounts can monitor one market at a time.
                    </div>
                  )}
                </div>
              );
            }
          })()}
        </div>
      </div>

      {/* Quick Add Pills */}
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <span className="text-[11px] font-bold text-zinc-500 uppercase tracking-wider">Select Symbol to Configure:</span>
          <span className="text-[10px] text-zinc-400 font-medium">
            Nigeria Time (WAT / GMT+1) • Crypto 24/7 • Forex/Metals pause Fri 10 PM – Sun 10 PM WAT
          </span>
        </div>
        <div className="flex flex-wrap gap-2">
          {['EURUSD', 'GBPUSD', 'XAUUSD', 'BTCUSD', 'NAS100', 'US30'].map(symbol => {
            const isSelected = normalizeSymbol(watcherSearch) === normalizeSymbol(symbol);
            const badge = getMarketStatusBadge(symbol);
            return (
              <button
                key={symbol}
                onClick={() => {
                  setWatcherSearch(symbol);
                  triggerNotification(`Selected ${symbol}. Choose a timeframe and press Activate.`, 'info');
                }}
                className={`px-3.5 py-1.5 rounded-full text-xs font-semibold border transition-all cursor-pointer flex items-center gap-1.5 ${
                  isSelected
                    ? 'border-zinc-950 dark:border-white bg-zinc-950 dark:bg-white text-white dark:text-black shadow-md'
                    : 'border-zinc-200 dark:border-zinc-900 bg-white dark:bg-zinc-950/40 text-zinc-500 dark:text-zinc-300 hover:text-zinc-950 dark:hover:text-white hover:border-zinc-400 dark:hover:border-zinc-800'
                }`}
                title={`${symbol} (${badge.label}: ${badge.detail})`}
              >
                {isSelected && <Check className="w-3.5 h-3.5" />}
                    <span className={`w-1.5 h-1.5 rounded-full ${
                      badge.status === '24_7'
                        ? 'bg-emerald-500'
                        : badge.status === 'open'
                        ? 'bg-sky-500'
                        : 'bg-amber-400'
                    }`} />
                    <span>{symbol}</span>
                    {badge.status === '24_7' && (
                      <span className="text-[9px] px-1 py-0.2 rounded bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-400 font-bold">24/7</span>
                    )}
                    {badge.status === 'closed' && (
                      <span className="text-[9px] px-1 py-0.2 rounded bg-amber-100 dark:bg-amber-950/60 text-amber-700 dark:text-amber-400 font-bold">Closed</span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Watchlist Display area */}
          <div className="space-y-4">
            {(watchlist || []).length === 0 ? (
              /* Empty state */
              <div className="p-12 rounded-3xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#0c0c0e]/40 flex flex-col items-center text-center space-y-4 shadow-sm">
                <div className="w-12 h-12 rounded-full bg-zinc-50 dark:bg-zinc-950/80 border border-zinc-100 dark:border-zinc-900 flex items-center justify-center text-zinc-400">
                  <Search className="w-5 h-5 text-zinc-400 dark:text-zinc-500 stroke-[1.8]" />
                </div>
                <div className="space-y-1.5 max-w-[240px]">
                  <h3 className="text-sm font-bold text-zinc-950 dark:text-white">No pair selected</h3>
                  <p className="text-[11px] text-zinc-500 leading-relaxed">
                    Select a symbol above to configure the Market Watcher.
                  </p>
                </div>
              </div>
            ) : (
              /* Watchlisted symbols cards deck */
              <div className="space-y-3">
                <h4 className="text-xs font-bold uppercase tracking-wider text-zinc-500 mb-1">Monitored Pair</h4>
                {(watchlist || []).map(pair => {
                  if (!pair) return null;
                  const isBullish = pair.direction === 'Bullish';
                  const isBearish = pair.direction === 'Bearish';
                  const isMatchingWatcherPair =
                    Boolean(watcherZone) &&
                    normalizeSymbol(pair.symbol) === normalizeSymbol(watcherSearch) &&
                    typeof watcherZone?.high === 'number' &&
                    typeof watcherZone?.low === 'number' &&
                    Number.isFinite(watcherZone.high) &&
                    Number.isFinite(watcherZone.low);
                  const zoneOverlayRect =
                    isMatchingWatcherPair && watcherZone
                      ? computeZoneOverlayRect(pair.history || [], Number(watcherZone.high), Number(watcherZone.low), 24, 3)
                      : null;
                  const { lineD, fillD } = getSparklinePaths(
                    pair.history,
                    100,
                    24,
                    zoneOverlayRect ? { min: zoneOverlayRect.min, max: zoneOverlayRect.max } : undefined
                  );
                  const marketBadge = getMarketStatusBadge(pair.symbol);
                  
                  return (
                    <div
                      key={pair.symbol}
                      className="p-6 rounded-3xl border border-zinc-200 dark:border-zinc-800/80 bg-white dark:bg-[#111113]/90 flex flex-col gap-4 hover:border-zinc-400 dark:hover:border-zinc-700 transition-colors relative overflow-hidden shadow-lg"
                    >
                      <div className="flex justify-between items-start gap-2">
                        <div className="space-y-1 min-w-0">
                          <h3 className="text-base font-bold text-zinc-950 dark:text-white font-display tracking-tight flex flex-wrap items-center gap-2">
                            <span>{pair.symbol}</span>
                            <span className={`px-2 py-0.5 rounded-full text-[9px] font-bold tracking-wider uppercase border ${
                              isBullish
                                ? 'bg-emerald-50 dark:bg-[#0c1c0c] text-emerald-600 dark:text-emerald-400 border-emerald-200 dark:border-emerald-950/80'
                                : isBearish
                                ? 'bg-rose-50 dark:bg-rose-950/60 text-rose-600 dark:text-rose-300 border-rose-200 dark:border-rose-900/80'
                                : 'bg-zinc-50 dark:bg-zinc-900 text-zinc-500 dark:text-zinc-400 border-zinc-200 dark:border-zinc-800'
                            }`}>
                              {pair.direction}
                            </span>
                            <span className="px-2 py-0.5 rounded-full text-[9px] font-bold tracking-wider bg-zinc-50 dark:bg-zinc-900 text-zinc-500 dark:text-zinc-300 border border-zinc-200 dark:border-zinc-800/80 uppercase">
                              {pair.timeframe || 'H1'}
                            </span>
                            <span className={`px-2 py-0.5 rounded-full text-[9px] font-bold tracking-wider uppercase border flex items-center gap-1 ${
                              marketBadge.status === '24_7'
                                ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400 border-emerald-200 dark:border-emerald-800'
                                : marketBadge.status === 'open'
                                ? 'bg-sky-50 dark:bg-sky-950/50 text-sky-600 dark:text-sky-400 border-sky-200 dark:border-sky-800'
                                : 'bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800'
                            }`} title={marketBadge.detail}>
                              <span className={`w-1.5 h-1.5 rounded-full ${
                                marketBadge.status === 'closed' ? 'bg-amber-500' : 'bg-emerald-500 animate-pulse'
                              }`} />
                              {marketBadge.label}
                            </span>
                          </h3>
                          <p className="text-[10px] text-zinc-500 dark:text-zinc-400 font-medium">{pair.name}</p>
                        </div>

                        <button
                          onClick={() => handleRemovePair(pair.symbol)}
                          className="p-1 text-zinc-400 dark:text-zinc-600 hover:text-rose-600 dark:hover:text-rose-400 transition-colors rounded-lg hover:bg-zinc-50 dark:hover:bg-zinc-950/80 cursor-pointer shrink-0"
                          title="Remove pair"
                          aria-label={`Remove ${pair.symbol}`}
                        >
                          <X className="w-4 h-4" />
                        </button>
                      </div>

                      {/* Weekend status notice */}
                      {marketBadge.status === 'closed' && (
                        <div className="flex items-center gap-2 px-3.5 py-2 rounded-xl bg-amber-50/80 dark:bg-amber-950/30 border border-amber-200/60 dark:border-amber-900/40 text-[11px] text-amber-800 dark:text-amber-300 font-medium shadow-tint-caution">
                          <Clock className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                          <span>
                            <strong className="font-semibold text-amber-900 dark:text-amber-200">Notice — Market Closed (Nigeria Time):</strong> Candle downloads paused. Reopens {marketBadge.nextOpenWatFormatted || 'Sunday 10:00 PM WAT'} (WAT / GMT+1).
                          </span>
                        </div>
                      )}
                      {marketBadge.status === 'open' && (
                        <div className="flex items-center gap-2 px-3.5 py-2 rounded-xl bg-sky-50/80 dark:bg-sky-950/30 border border-sky-200/60 dark:border-sky-900/40 text-[11px] text-sky-800 dark:text-sky-300 font-medium shadow-tint-accent">
                          <Activity className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400 shrink-0" />
                          <span>
                            <strong className="font-semibold text-sky-900 dark:text-sky-200">Market Open:</strong> Trading actively in Nigerian Time. {marketBadge.closureScheduleWat}.
                          </span>
                        </div>
                      )}
                      {marketBadge.status === '24_7' && (
                        <div className="flex items-center gap-2 px-3.5 py-2 rounded-xl bg-emerald-50/80 dark:bg-emerald-950/30 border border-emerald-200/60 dark:border-emerald-900/40 text-[11px] text-emerald-800 dark:text-emerald-300 font-medium shadow-tint-profit">
                          <Activity className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                          <span>
                            <strong className="font-semibold text-emerald-900 dark:text-emerald-200">24/7 Market Active:</strong> Real-time crypto candle updates and scanning active 24/7 in Nigerian Time (WAT).
                          </span>
                        </div>
                      )}

                      {/* Bid/Ask Price display & tiny sparkline wave */}
                      <div className="flex justify-between items-end">
                        {/* Wave graphics & Zone Marking */}
                        <div className="h-6 w-24 opacity-90 pointer-events-none">
                          {pair.status !== 'unavailable' && pair.history.length > 0 && (
                            <svg className="w-full h-full overflow-visible" viewBox="0 0 100 24" preserveAspectRatio="none">
                              {/* Zone Marking Logic (Stage 8) */}
                              {(() => {
                                if (zoneOverlayRect && watcherZone) {
                                  const isBuyZone = watcherZone.direction === 'BUY' || watcherZone.type?.includes('DEMAND') || watcherZone.type?.includes('BULLISH');
                                  return (
                                    <rect
                                      x="0"
                                      y={zoneOverlayRect.y}
                                      width="100"
                                      height={zoneOverlayRect.height}
                                      fill={isBuyZone ? "#10b981" : "#f43f5e"}
                                      fillOpacity="0.25"
                                      className="animate-pulse"
                                    />
                                  );
                                }
                                return null;
                              })()}

                              <defs>
                                <linearGradient id={`watcher-grad-${pair.symbol.replace(/[^a-zA-Z0-9_-]/g, '')}`} x1="0" y1="0" x2="0" y2="1">
                                  <stop offset="0%" stopColor={isBearish ? "#f43f5e" : "#10b981"} stopOpacity="0.28"/>
                                  <stop offset="28%" stopColor={isBearish ? "#f43f5e" : "#10b981"} stopOpacity="0.16"/>
                                  <stop offset="56%" stopColor={isBearish ? "#f43f5e" : "#10b981"} stopOpacity="0.06"/>
                                  <stop offset="82%" stopColor={isBearish ? "#f43f5e" : "#10b981"} stopOpacity="0.015"/>
                                  <stop offset="100%" stopColor={isBearish ? "#f43f5e" : "#10b981"} stopOpacity="0"/>
                                </linearGradient>
                              </defs>
                              <path d={fillD} fill={`url(#watcher-grad-${pair.symbol.replace(/[^a-zA-Z0-9_-]/g, '')})`} />
                              <path d={lineD} fill="none" stroke={isBearish ? "#f43f5e" : "#10b981"} strokeWidth="1.2" />
                            </svg>
                          )}
                        </div>

                        <div className="text-right">
                          {pair.status === 'unavailable' || pair.price === 0 ? (
                            <div className="text-xs font-bold text-zinc-400 dark:text-zinc-500 uppercase tracking-wider">Data unavailable</div>
                          ) : (
                            <>
                              <div className="text-lg font-bold font-mono text-zinc-950 dark:text-white tracking-tight">{(pair.price || 0).toLocaleString(undefined, { minimumFractionDigits: (pair.price || 0) > 10 ? 2 : 4 })}</div>
                              <div className={`text-xs font-mono font-semibold flex items-center justify-end gap-0.5 ${pair.change >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-500'}`}>
                                {pair.change >= 0 ? '+' : ''}{pair.change}%
                              </div>
                            </>
                          )}
                        </div>
                      </div>

                      {/* Extra info panel: Spread, Volatility, AI Confidence meter */}
                      <div className="pt-3 border-t border-zinc-100 dark:border-zinc-900/60 grid grid-cols-3 gap-2">
                        <div className="space-y-0.5">
                          <div className="text-[9px] uppercase font-bold text-zinc-500">Spread</div>
                          <div className="text-xs font-mono font-semibold text-zinc-700 dark:text-zinc-300">{pair.spread} pips</div>
                        </div>
                        <div className="space-y-0.5">
                          <div className="text-[9px] uppercase font-bold text-zinc-500">Volatility</div>
                          <div className={`text-xs font-semibold ${pair.volatility === 'High' ? 'text-amber-600 dark:text-amber-400' : 'text-zinc-700 dark:text-zinc-300'}`}>{pair.volatility}</div>
                        </div>
                        <div className="space-y-0.5">
                          <div className="text-[9px] uppercase font-bold text-zinc-500">AI Confidence</div>
                          <div className="text-xs font-mono font-bold text-zinc-950 dark:text-white flex items-center gap-1">
                            <span>{pair.confidence}%</span>
                            <div className="w-1.5 h-1.5 rounded-full bg-zinc-950 dark:bg-white animate-pulse"></div>
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Resolved Trade History Section (Admin Only) */}
          {isAdmin && userId && (
            <div className="pt-8 border-t border-zinc-100 dark:border-zinc-900">
              <TradeHistory userId={userId} />
            </div>
          )}

          {/* Disconnect Telegram Confirmation Dialog */}
          {isDisconnectModalOpen && (
            <div
              className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs fade-group animate-fade-in"
              role="dialog"
              aria-modal="true"
              aria-labelledby="disconnect-telegram-title"
              onClick={() => {
                if (!isTelegramDisconnecting) setIsDisconnectModalOpen(false);
              }}
            >
          <div
            className="w-full max-w-md rounded-3xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#0c0c0e] p-6 shadow-2xl space-y-5"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-zinc-100 dark:bg-zinc-900 flex items-center justify-center shrink-0">
                  <Unlink className="w-4 h-4 text-zinc-950 dark:text-white" />
                </div>
                <div>
                  <h3 id="disconnect-telegram-title" className="text-base font-bold text-zinc-950 dark:text-white">
                    Disconnect Telegram?
                  </h3>
                  {telegramAccountIdentifier && (
                    <p className="text-xs font-mono text-zinc-500 dark:text-zinc-400">
                      {telegramAccountIdentifier}
                    </p>
                  )}
                </div>
              </div>
              <button
                type="button"
                aria-label="Close dialog"
                disabled={isTelegramDisconnecting}
                onClick={() => setIsDisconnectModalOpen(false)}
                className="p-1.5 rounded-full text-zinc-500 hover:text-zinc-950 dark:hover:text-white hover:bg-zinc-100 dark:hover:bg-zinc-900 transition-colors cursor-pointer disabled:opacity-50"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-2.5 text-xs text-zinc-600 dark:text-zinc-300 leading-relaxed">
              <p>
                Gaks AI will stop sending trade signals and notifications to your currently connected Telegram account immediately.
              </p>
              <p className="text-zinc-500 dark:text-zinc-400">
                Your Market Watcher settings and notification history will remain preserved. You can connect a different Telegram account immediately after disconnecting.
              </p>
            </div>

            <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2.5 pt-1">
              <button
                type="button"
                disabled={isTelegramDisconnecting}
                onClick={() => setIsDisconnectModalOpen(false)}
                className="w-full sm:w-auto px-4 py-2.5 rounded-full text-xs font-semibold border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-900 transition-colors cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isTelegramDisconnecting}
                onClick={onConfirmDisconnect}
                className="w-full sm:w-auto justify-center px-5 py-2.5 rounded-full text-xs font-bold bg-zinc-950 dark:bg-white text-white dark:text-black hover:bg-zinc-800 dark:hover:bg-zinc-200 transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                {isTelegramDisconnecting && (
                  <div className="w-3.5 h-3.5 rounded-full border-2 border-white dark:border-black border-t-transparent animate-spin"></div>
                )}
                <span>{isTelegramDisconnecting ? 'Disconnecting...' : 'Confirm Disconnect'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
};

export default WatcherTab;
