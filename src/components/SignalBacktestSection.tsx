import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  Activity,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Filter,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  TrendingUp
} from 'lucide-react';
import {
  ResponsiveContainer,
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip
} from 'recharts';
import {
  runSignalBacktest,
  RawBacktestTradeRow,
  RawBacktestTradeEventRow,
  SignalBacktestRiskMode,
  EvaluatedSignalTrade
} from '../lib/signal-backtest-engine';

interface PermittedAccountOption {
  id: string;
  email: string | null;
  fullName: string | null;
  label: string;
}

interface SignalBacktestSectionProps {
  fetchWithAuth: (url: string, options?: RequestInit) => Promise<Response>;
  showToast: (message: string, type?: 'success' | 'error') => void;
  isAdmin?: boolean;
}

function formatUsd(val: number | null | undefined, showPlus = false): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  const abs = Math.abs(val).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
  if (val < 0) return `-$${abs}`;
  if (val > 0 && showPlus) return `+$${abs}`;
  return `$${abs}`;
}

function formatPrice(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  if (val >= 100) return val.toFixed(2);
  if (val >= 10) return val.toFixed(3);
  return val.toFixed(5);
}

function formatTimestamp(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const min = String(d.getUTCMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${min}`;
}

export const SignalBacktestSection: React.FC<SignalBacktestSectionProps> = ({
  fetchWithAuth,
  showToast,
  isAdmin = false
}) => {
  const [loading, setLoading] = useState<boolean>(true);
  const [syncingReconciliation, setSyncingReconciliation] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [schemaReady, setSchemaReady] = useState<boolean>(true);
  const [schemaMessage, setSchemaMessage] = useState<string | null>(null);

  const [rawTrades, setRawTrades] = useState<RawBacktestTradeRow[]>([]);
  const [rawEvents, setRawEvents] = useState<RawBacktestTradeEventRow[]>([]);
  const [serverIsAdmin, setServerIsAdmin] = useState<boolean>(isAdmin);
  const [permittedAccounts, setPermittedAccounts] = useState<PermittedAccountOption[]>([]);

  // Filters
  const [dateFrom, setDateFrom] = useState<string>('');
  const [dateTo, setDateTo] = useState<string>('');
  const [pairFilter, setPairFilter] = useState<string>('ALL');
  const [timeframeFilter, setTimeframeFilter] = useState<string>('ALL');
  const [strategyFilter, setStrategyFilter] = useState<string>('ALL');
  const [accountFilter, setAccountFilter] = useState<string>('ALL');

  // Simulation controls
  const [startingBalance, setStartingBalance] = useState<string>('10');
  const [riskMode, setRiskMode] = useState<SignalBacktestRiskMode>('PERCENT_COMPOUNDING');
  const [fixedRiskAmount, setFixedRiskAmount] = useState<string>('1');
  const [riskPercent, setRiskPercent] = useState<string>('10');

  // UI view state
  const [breakdownTab, setBreakdownTab] = useState<'pair' | 'timeframe' | 'strategy' | 'month'>('pair');
  const [showExcludedRows, setShowExcludedRows] = useState<boolean>(false);
  const [expandedTradeId, setExpandedTradeId] = useState<string | null>(null);

  const loadSignalData = useCallback(
    async (selectedAccount?: string) => {
      setLoading(true);
      setError(null);
      try {
        const params = new URLSearchParams();
        if (selectedAccount && selectedAccount !== 'ALL') {
          params.set('userId', selectedAccount);
        }
        const qs = params.toString();
        const url = `/api/backtest/signals${qs ? `?${qs}` : ''}`;
        const res = await fetchWithAuth(url);
        const json = await res.json();

        if (!res.ok || !json.success) {
          throw new Error(json.error || `Request failed (${res.status})`);
        }

        setRawTrades(Array.isArray(json.rawTrades) ? json.rawTrades : []);
        setRawEvents(Array.isArray(json.rawEvents) ? json.rawEvents : []);
        setServerIsAdmin(Boolean(json.isAdmin));
        setPermittedAccounts(Array.isArray(json.permittedAccounts) ? json.permittedAccounts : []);
        setSchemaReady(json.schemaReady !== false);
        setSchemaMessage(json.schemaMessage || null);
      } catch (err: any) {
        setError(err?.message || 'Unable to load reconciled historical signals.');
      } finally {
        setLoading(false);
      }
    },
    [fetchWithAuth]
  );

  useEffect(() => {
    loadSignalData(serverIsAdmin ? accountFilter : undefined);
  }, [loadSignalData]);

  const handleAccountFilterChange = (nextUserId: string) => {
    setAccountFilter(nextUserId);
    loadSignalData(nextUserId);
  };

  const handleRunReconciliationSync = async () => {
    if (!serverIsAdmin) return;
    setSyncingReconciliation(true);
    try {
      const res = await fetchWithAuth('/api/admin/reconciliation/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          dryRun: false,
          userId: accountFilter !== 'ALL' ? accountFilter : null
        })
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error || 'Reconciliation sync failed');
      }
      showToast(
        `Historical signal reconciliation synced (${json.report?.summary?.matchedTradesCount ?? 0} matched).`,
        'success'
      );
      await loadSignalData(accountFilter);
    } catch (err: any) {
      showToast(err?.message || 'Error running reconciliation sync', 'error');
    } finally {
      setSyncingReconciliation(false);
    }
  };

  const handleResetFilters = () => {
    setDateFrom('');
    setDateTo('');
    setPairFilter('ALL');
    setTimeframeFilter('ALL');
    setStrategyFilter('ALL');
    if (serverIsAdmin && accountFilter !== 'ALL') {
      setAccountFilter('ALL');
      loadSignalData('ALL');
    }
  };

  // Run deterministic Signal Backtest calculation immediately on active state
  const backtestResult = useMemo(() => {
    const parsedBal = parseFloat(startingBalance);
    const safeBalance = Number.isFinite(parsedBal) && parsedBal > 0 ? parsedBal : 10;

    const parsedFixed = parseFloat(fixedRiskAmount);
    const safeFixed = Number.isFinite(parsedFixed) && parsedFixed > 0 ? parsedFixed : 1;

    const parsedPct = parseFloat(riskPercent);
    const safePct = Number.isFinite(parsedPct) && parsedPct > 0 ? parsedPct : 1;

    return runSignalBacktest({
      rawTrades,
      rawEvents,
      filters: {
        dateFrom: dateFrom || null,
        dateTo: dateTo || null,
        pair: pairFilter,
        timeframe: timeframeFilter,
        strategy: strategyFilter,
        userId: serverIsAdmin ? accountFilter : null
      },
      simulation: {
        startingBalance: safeBalance,
        riskMode,
        fixedRiskAmount: safeFixed,
        riskPercent: safePct
      }
    });
  }, [
    rawTrades,
    rawEvents,
    dateFrom,
    dateTo,
    pairFilter,
    timeframeFilter,
    strategyFilter,
    serverIsAdmin,
    accountFilter,
    startingBalance,
    riskMode,
    fixedRiskAmount,
    riskPercent
  ]);

  const { metrics, completeness, equityCurve, breakdowns, trades, availableFilters } = backtestResult;

  const activeBreakdownRows =
    breakdownTab === 'pair'
      ? breakdowns.byPair
      : breakdownTab === 'timeframe'
        ? breakdowns.byTimeframe
        : breakdownTab === 'strategy'
          ? breakdowns.byStrategy
          : breakdowns.byMonth;

  const displayedTrades: EvaluatedSignalTrade[] = useMemo(() => {
    const base = showExcludedRows ? trades : trades.filter((t) => t.includedInClosedMetrics);
    return [...base].reverse(); // Most recent first for table readability
  }, [trades, showExcludedRows]);

  const activeAccountLabel = useMemo(() => {
    if (!serverIsAdmin) {
      return permittedAccounts[0]?.label || 'Your Account';
    }
    if (accountFilter === 'ALL') return 'All Permitted Accounts';
    return permittedAccounts.find((a) => a.id === accountFilter)?.label || accountFilter;
  }, [serverIsAdmin, accountFilter, permittedAccounts]);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-5 border-b border-zinc-200 dark:border-zinc-800">
        <div>
          <h2 className="text-lg font-bold text-zinc-950 dark:text-white tracking-tight">
            Signal Backtesting Engine
          </h2>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">
            Evaluates verified historical signals and multi-stage closures independently from candle simulations. Scope: {activeAccountLabel}.
          </p>
        </div>

        <div className="flex items-center gap-2 self-start sm:self-auto">
          {serverIsAdmin && (
            <button
              type="button"
              onClick={handleRunReconciliationSync}
              disabled={syncingReconciliation || loading}
              className="px-3.5 py-2 rounded-xl border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-xs font-semibold text-zinc-900 dark:text-zinc-100 flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${syncingReconciliation ? 'animate-spin' : ''}`} />
              {syncingReconciliation ? 'Syncing Records...' : 'Sync Signals'}
            </button>
          )}
          <button
            type="button"
            onClick={() => loadSignalData(serverIsAdmin ? accountFilter : undefined)}
            disabled={loading}
            className="px-3.5 py-2 rounded-xl bg-zinc-900 dark:bg-white text-white dark:text-zinc-950 hover:opacity-90 text-xs font-semibold flex items-center gap-1.5 transition-opacity cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      {/* Schema Warning (if reconciliation tables aren't migrated yet) */}
      {!schemaReady && schemaMessage && (
        <div className="p-4 rounded-xl border border-amber-500/30 bg-amber-500/5 text-amber-700 dark:text-amber-300 text-xs flex items-start gap-2.5">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <div>
            <p className="font-semibold">Historical Reconciliation Schema Required</p>
            <p className="mt-0.5 text-zinc-600 dark:text-zinc-400">{schemaMessage}</p>
          </div>
        </div>
      )}

      {/* Error State */}
      {error && (
        <div className="p-4 rounded-xl border border-rose-500/30 bg-rose-500/5 text-rose-600 dark:text-rose-400 text-xs flex items-center justify-between gap-3 shadow-tint-risk">
          <div className="flex items-center gap-2">
            <ShieldAlert className="w-4 h-4 shrink-0" />
            <span><strong>Error:</strong> {error}</span>
          </div>
          <button
            type="button"
            onClick={() => loadSignalData(serverIsAdmin ? accountFilter : undefined)}
            className="px-3 py-1.5 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 font-semibold whitespace-nowrap shrink-0 cursor-pointer"
          >
            Retry
          </button>
        </div>
      )}

      {/* Filters & Simulation Parameters Panel */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Filter Controls */}
        <div className="lg:col-span-7 p-4 sm:p-5 rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/40 space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold text-zinc-900 dark:text-zinc-100 flex items-center gap-1.5">
              <Filter className="w-3.5 h-3.5 text-sky-500" />
              Historical Signal Filters
            </h3>
            <button
              type="button"
              onClick={handleResetFilters}
              className="text-[11px] font-medium text-zinc-500 hover:text-zinc-900 dark:hover:text-white flex items-center gap-1 cursor-pointer whitespace-nowrap shrink-0"
            >
              <RotateCcw className="w-3 h-3" />
              Reset
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3">
            <div>
              <label className="block text-[11px] font-medium text-zinc-600 dark:text-zinc-400 mb-1">
                From Date
              </label>
              <input
                type="date"
                value={dateFrom}
                onChange={(e) => setDateFrom(e.target.value)}
                className="w-full px-3 py-2 rounded-lg border border-zinc-300 dark:border-zinc-800 bg-white dark:bg-zinc-950 text-xs font-mono text-zinc-900 dark:text-white focus:outline-none focus:border-sky-500"
              />
            </div>

            <div>
              <label className="block text-[11px] font-medium text-zinc-600 dark:text-zinc-400 mb-1">
                To Date
              </label>
              <input
                type="date"
                value={dateTo}
                onChange={(e) => setDateTo(e.target.value)}
                className="w-full px-3 py-2 rounded-lg border border-zinc-300 dark:border-zinc-800 bg-white dark:bg-zinc-950 text-xs font-mono text-zinc-900 dark:text-white focus:outline-none focus:border-sky-500"
              />
            </div>

            <div>
              <label className="block text-[11px] font-medium text-zinc-600 dark:text-zinc-400 mb-1">
                Trading Pair
              </label>
              <select
                value={pairFilter}
                onChange={(e) => setPairFilter(e.target.value)}
                className="w-full px-3 py-2 rounded-lg border border-zinc-300 dark:border-zinc-800 bg-white dark:bg-zinc-950 text-xs text-zinc-900 dark:text-white focus:outline-none focus:border-sky-500"
              >
                <option value="ALL">All Pairs ({availableFilters.pairs.length})</option>
                {availableFilters.pairs.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-[11px] font-medium text-zinc-600 dark:text-zinc-400 mb-1">
                Timeframe
              </label>
              <select
                value={timeframeFilter}
                onChange={(e) => setTimeframeFilter(e.target.value)}
                className="w-full px-3 py-2 rounded-lg border border-zinc-300 dark:border-zinc-800 bg-white dark:bg-zinc-950 text-xs text-zinc-900 dark:text-white focus:outline-none focus:border-sky-500"
              >
                <option value="ALL">All Timeframes ({availableFilters.timeframes.length})</option>
                {availableFilters.timeframes.map((tf) => (
                  <option key={tf} value={tf}>
                    {tf}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-[11px] font-medium text-zinc-600 dark:text-zinc-400 mb-1">
                Strategy
              </label>
              <select
                value={strategyFilter}
                onChange={(e) => setStrategyFilter(e.target.value)}
                className="w-full px-3 py-2 rounded-lg border border-zinc-300 dark:border-zinc-800 bg-white dark:bg-zinc-950 text-xs text-zinc-900 dark:text-white focus:outline-none focus:border-sky-500"
              >
                <option value="ALL">All Strategies ({availableFilters.strategies.length})</option>
                {availableFilters.strategies.map((st) => (
                  <option key={st} value={st}>
                    {st}
                  </option>
                ))}
              </select>
            </div>

            {serverIsAdmin && (
              <div>
                <label className="block text-[11px] font-medium text-zinc-600 dark:text-zinc-400 mb-1">
                  User / Account
                </label>
                <select
                  value={accountFilter}
                  onChange={(e) => handleAccountFilterChange(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg border border-zinc-300 dark:border-zinc-800 bg-white dark:bg-zinc-950 text-xs text-zinc-900 dark:text-white focus:outline-none focus:border-sky-500"
                >
                  <option value="ALL">All Permitted Accounts ({permittedAccounts.length})</option>
                  {permittedAccounts.map((acc) => (
                    <option key={acc.id} value={acc.id}>
                      {acc.label}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>
        </div>

        {/* Account Capital & Risk Simulation */}
        <div className="lg:col-span-5 p-4 sm:p-5 rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/40 space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold text-zinc-900 dark:text-zinc-100 flex items-center gap-1.5">
              <TrendingUp className="w-3.5 h-3.5 text-emerald-500" />
              Account &amp; Risk Simulation
            </h3>
            <span className="text-[11px] font-mono tabular-nums text-zinc-500">
              Start {formatUsd(metrics.startingBalance)}
            </span>
          </div>

          {/* Starting Balance */}
          <div className="space-y-1.5">
            <label className="block text-[11px] font-medium text-zinc-600 dark:text-zinc-400">
              Starting Balance ($)
            </label>
            <div className="flex items-center gap-2">
              <input
                type="number"
                min="1"
                step="any"
                value={startingBalance}
                onChange={(e) => setStartingBalance(e.target.value)}
                disabled={riskMode === 'RECORDED'}
                className="w-32 px-3 py-1.5 rounded-lg border border-zinc-300 dark:border-zinc-800 bg-white dark:bg-zinc-950 text-xs font-mono tabular-nums text-zinc-900 dark:text-white focus:outline-none focus:border-sky-500 disabled:opacity-50"
              />
              <div className="flex items-center gap-1 flex-wrap">
                {['10', '100', '1000', '5000', '100000'].map((bal) => (
                  <button
                    key={bal}
                    type="button"
                    disabled={riskMode === 'RECORDED'}
                    onClick={() => setStartingBalance(bal)}
                    className={`px-2 py-1 rounded-md text-[11px] font-mono font-semibold tabular-nums transition-colors cursor-pointer disabled:opacity-40 whitespace-nowrap shrink-0 ${
                      startingBalance === bal && riskMode !== 'RECORDED'
                        ? 'bg-sky-600 text-white'
                        : 'bg-zinc-200 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-300 dark:hover:bg-zinc-700'
                    }`}
                  >
                    ${Number(bal).toLocaleString()}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Risk Mode Segmented Control */}
          <div className="space-y-1.5">
            <label className="block text-[11px] font-medium text-zinc-600 dark:text-zinc-400">
              Position Sizing &amp; P/L Mode
            </label>
            <div className="grid grid-cols-3 gap-1 p-1 rounded-lg bg-zinc-200/70 dark:bg-zinc-800/80">
              {(
                [
                  { id: 'RECORDED', label: 'Recorded P/L' },
                  { id: 'FIXED_DOLLAR', label: 'Fixed ($)' },
                  { id: 'PERCENT_COMPOUNDING', label: '% Compound' }
                ] as const
              ).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setRiskMode(m.id)}
                  className={`px-2 py-1.5 rounded-md text-[11px] font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                    riskMode === m.id
                      ? 'bg-white dark:bg-zinc-950 text-zinc-950 dark:text-white shadow-xs'
                      : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white'
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>

          {/* Risk Input */}
          {riskMode === 'FIXED_DOLLAR' && (
            <div className="space-y-1.5">
              <label className="block text-[11px] font-medium text-zinc-600 dark:text-zinc-400">
                Fixed Risk Per Trade ($)
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min="0.1"
                  step="any"
                  value={fixedRiskAmount}
                  onChange={(e) => setFixedRiskAmount(e.target.value)}
                  className="w-28 px-3 py-1.5 rounded-lg border border-zinc-300 dark:border-zinc-800 bg-white dark:bg-zinc-950 text-xs font-mono tabular-nums text-zinc-900 dark:text-white focus:outline-none focus:border-sky-500"
                />
                <div className="flex items-center gap-1 flex-wrap">
                  {['1', '2', '5', '10', '50'].map((amt) => (
                    <button
                      key={amt}
                      type="button"
                      onClick={() => setFixedRiskAmount(amt)}
                      className={`px-2 py-1 rounded-md text-[11px] font-mono font-semibold tabular-nums transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                        fixedRiskAmount === amt
                          ? 'bg-sky-600 text-white'
                          : 'bg-zinc-200 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300'
                      }`}
                    >
                      ${amt}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {riskMode === 'PERCENT_COMPOUNDING' && (
            <div className="space-y-1.5">
              <label className="block text-[11px] font-medium text-zinc-600 dark:text-zinc-400">
                Compounding Risk Per Trade (% of Current Balance)
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min="0.1"
                  max="100"
                  step="0.1"
                  value={riskPercent}
                  onChange={(e) => setRiskPercent(e.target.value)}
                  className="w-28 px-3 py-1.5 rounded-lg border border-zinc-300 dark:border-zinc-800 bg-white dark:bg-zinc-950 text-xs font-mono tabular-nums text-zinc-900 dark:text-white focus:outline-none focus:border-sky-500"
                />
                <div className="flex items-center gap-1 flex-wrap">
                  {['0.5', '1', '2', '5', '10'].map((pct) => (
                    <button
                      key={pct}
                      type="button"
                      onClick={() => setRiskPercent(pct)}
                      className={`px-2 py-1 rounded-md text-[11px] font-mono font-semibold tabular-nums transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                        riskPercent === pct
                          ? 'bg-sky-600 text-white'
                          : 'bg-zinc-200 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300'
                      }`}
                    >
                      {pct}%
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {riskMode === 'RECORDED' && (
            <p className="text-[11px] text-zinc-500 dark:text-zinc-400 leading-relaxed">
              Uses the exact recorded realized P/L and risk amount on each reconciled historical trade without re-scaling.
            </p>
          )}
        </div>
      </div>

      {/* Loading Skeleton */}
      {loading ? (
        <div className="space-y-4 animate-pulse">
          <div className="h-16 rounded-xl bg-zinc-200 dark:bg-zinc-900" />
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="h-20 rounded-xl bg-zinc-200 dark:bg-zinc-900" />
            <div className="h-20 rounded-xl bg-zinc-200 dark:bg-zinc-900" />
            <div className="h-20 rounded-xl bg-zinc-200 dark:bg-zinc-900" />
            <div className="h-20 rounded-xl bg-zinc-200 dark:bg-zinc-900" />
          </div>
          <div className="h-56 rounded-xl bg-zinc-200 dark:bg-zinc-900" />
        </div>
      ) : (
        <>
          {/* Sample Size & Data Completeness Notice */}
          <div className="p-4 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950/60 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex flex-wrap items-center gap-2 text-zinc-700 dark:text-zinc-300 font-mono tabular-nums">
                <span className="font-semibold text-zinc-950 dark:text-white">
                  Sample Size: {completeness.closedSampleSize} closed trades
                </span>
                <span aria-hidden="true" className="text-zinc-400">·</span>
                <span>{completeness.totalMatchedSignals} total signals</span>
                <span aria-hidden="true" className="text-zinc-400">·</span>
                <span>{completeness.financialSimulationSampleSize} with verified P/L metrics</span>
                <span aria-hidden="true" className="text-zinc-400">·</span>
                <span>{completeness.rMultipleSampleSize} with recorded R-multiple</span>
              </div>
              <div className="text-[11px] font-mono tabular-nums text-zinc-500">
                Excluded: Open {completeness.excludedCounts.open} · Cancelled {completeness.excludedCounts.cancelled} · Unresolved {completeness.excludedCounts.unresolved} · Needs Review {completeness.excludedCounts.needsReview}
              </div>
            </div>

            {completeness.warnings.length > 0 && (
              <div className="pt-2 border-t border-zinc-100 dark:border-zinc-900 space-y-1">
                {completeness.warnings.map((w, idx) => (
                  <p key={idx} className="text-[11px] text-amber-600 dark:text-amber-400 flex items-start gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                    <span>{w}</span>
                  </p>
                ))}
              </div>
            )}
          </div>

          {/* Primary KPI Summary */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
            <div className="p-4 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/40">
              <div className="text-[11px] text-zinc-500">Closed Trades</div>
              <div className="text-lg font-bold font-mono tabular-nums text-zinc-950 dark:text-white mt-1">
                {metrics.totalClosedTrades}
              </div>
              <div className="text-[11px] font-mono tabular-nums text-zinc-500 mt-1">
                {metrics.wins}W · {metrics.losses}L · {metrics.breakevens}BE
              </div>
            </div>

            <div className="p-4 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/40">
              <div className="text-[11px] text-zinc-500">Win Rate</div>
              <div className="text-lg font-bold font-mono tabular-nums text-sky-600 dark:text-sky-400 mt-1">
                {metrics.winRate !== null ? `${metrics.winRate.toFixed(2)}%` : 'N/A'}
              </div>
              <div className="text-[11px] font-mono tabular-nums text-zinc-500 mt-1">
                {metrics.partialTradesCount} partial{metrics.partialTradesCount === 1 ? '' : 's'}
              </div>
            </div>

            <div className="p-4 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/40">
              <div className="text-[11px] text-zinc-500">Net Profit</div>
              <div
                className={`text-lg font-bold font-mono tabular-nums mt-1 ${
                  metrics.netProfit >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'
                }`}
              >
                {formatUsd(metrics.netProfit, true)}
              </div>
              <div className="text-[11px] font-mono tabular-nums text-zinc-500 mt-1">
                {metrics.returnPercent >= 0 ? '+' : ''}
                {metrics.returnPercent.toFixed(2)}% · End {formatUsd(metrics.endingBalance)}
              </div>
            </div>

            <div className="p-4 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/40">
              <div className="text-[11px] text-zinc-500">Profit Factor</div>
              <div className="text-lg font-bold font-mono tabular-nums text-zinc-950 dark:text-white mt-1">
                {metrics.profitFactor !== null ? metrics.profitFactor.toFixed(2) : 'N/A'}
              </div>
              <div className="text-[11px] font-mono tabular-nums text-zinc-500 mt-1">
                GP {formatUsd(metrics.grossProfit)} · GL {formatUsd(metrics.grossLoss)}
              </div>
            </div>

            <div className="p-4 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/40">
              <div className="text-[11px] text-zinc-500">Avg Realized R</div>
              <div
                className={`text-lg font-bold font-mono tabular-nums mt-1 ${
                  metrics.averageRealizedR === null
                    ? 'text-zinc-400'
                    : metrics.averageRealizedR >= 0
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-rose-600 dark:text-rose-400'
                }`}
              >
                {metrics.averageRealizedR !== null
                  ? `${metrics.averageRealizedR >= 0 ? '+' : ''}${metrics.averageRealizedR.toFixed(2)}R`
                  : 'N/A'}
              </div>
              <div className="text-[11px] font-mono tabular-nums text-zinc-500 mt-1">
                Total {metrics.totalRealizedR !== null ? `${metrics.totalRealizedR >= 0 ? '+' : ''}${metrics.totalRealizedR.toFixed(2)}R` : 'N/A'}
              </div>
            </div>

            <div className="p-4 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/40">
              <div className="text-[11px] text-zinc-500">Gross Profit</div>
              <div className="text-base font-semibold font-mono tabular-nums text-emerald-600 dark:text-emerald-400 mt-1">
                {formatUsd(metrics.grossProfit, true)}
              </div>
              <div className="text-[11px] font-mono tabular-nums text-zinc-500 mt-1">
                Avg Win {formatUsd(metrics.averageWin, true)}
              </div>
            </div>

            <div className="p-4 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/40">
              <div className="text-[11px] text-zinc-500">Gross Loss</div>
              <div className="text-base font-semibold font-mono tabular-nums text-rose-600 dark:text-rose-400 mt-1">
                -{formatUsd(metrics.grossLoss)}
              </div>
              <div className="text-[11px] font-mono tabular-nums text-zinc-500 mt-1">
                Avg Loss {metrics.averageLoss !== null ? `-${formatUsd(metrics.averageLoss)}` : '—'}
              </div>
            </div>

            <div className="p-4 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/40">
              <div className="text-[11px] text-zinc-500">Max Drawdown</div>
              <div className="text-base font-semibold font-mono tabular-nums text-rose-600 dark:text-rose-400 mt-1">
                -{formatUsd(metrics.maxDrawdownCurrency)}
              </div>
              <div className="text-[11px] font-mono tabular-nums text-zinc-500 mt-1">
                {metrics.maxDrawdownPercent.toFixed(2)}% peak-to-trough
              </div>
            </div>

            <div className="p-4 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/40">
              <div className="text-[11px] text-zinc-500">Consecutive Streaks</div>
              <div className="text-base font-semibold font-mono tabular-nums text-zinc-950 dark:text-white mt-1">
                {metrics.maxConsecutiveWins}W / {metrics.maxConsecutiveLosses}L
              </div>
              <div className="text-[11px] font-mono tabular-nums text-zinc-500 mt-1">
                Current: {metrics.currentConsecutiveWins > 0 ? `${metrics.currentConsecutiveWins}W` : metrics.currentConsecutiveLosses > 0 ? `${metrics.currentConsecutiveLosses}L` : '0'}
              </div>
            </div>

            <div className="p-4 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/40">
              <div className="text-[11px] text-zinc-500">Expectancy / Trade</div>
              <div className="text-base font-semibold font-mono tabular-nums text-zinc-950 dark:text-white mt-1">
                {formatUsd(metrics.expectancyCurrency, true)}
              </div>
              <div className="text-[11px] font-mono tabular-nums text-zinc-500 mt-1">
                Per financially priced trade
              </div>
            </div>
          </div>

          {/* Equity Curve Chart */}
          <div className="p-5 rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/40 space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-sm font-semibold text-zinc-950 dark:text-white flex items-center gap-2">
                  <Activity className="w-4 h-4 text-sky-500" />
                  Simulated Signal Equity Curve
                </h3>
                <p className="text-[11px] text-zinc-500 mt-0.5">
                  Chronological equity progression across closed trades with recorded execution metrics.
                </p>
              </div>
              <span className="text-xs font-mono tabular-nums text-zinc-500">
                {equityCurve.length - 1} plotted exit{equityCurve.length - 1 === 1 ? '' : 's'}
              </span>
            </div>

            {equityCurve.length <= 1 ? (
              <div className="h-44 flex flex-col items-center justify-center text-center border border-dashed border-zinc-200 dark:border-zinc-800 rounded-xl p-4">
                <p className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
                  No closed trades with verified financial P/L or R-multiple in the current filter.
                </p>
                <p className="text-[11px] text-zinc-500 mt-1">
                  Adjust filters or sync historical signal reconciliation records to inspect equity progression.
                </p>
              </div>
            ) : (
              <div className="h-60 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={equityCurve} margin={{ top: 8, right: 12, left: 4, bottom: 0 }}>
                    <defs>
                      <linearGradient id="signalEquityFill" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="#0ea5e9" stopOpacity={0.28} />
                        <stop offset="28%" stopColor="#0ea5e9" stopOpacity={0.18} />
                        <stop offset="56%" stopColor="#0ea5e9" stopOpacity={0.09} />
                        <stop offset="82%" stopColor="#0ea5e9" stopOpacity={0.02} />
                        <stop offset="100%" stopColor="#0ea5e9" stopOpacity={0} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" stroke="#27272a" opacity={0.35} />
                    <XAxis
                      dataKey="index"
                      tick={{ fontSize: 11, fill: '#71717a' }}
                      tickFormatter={(v) => `#${v}`}
                    />
                    <YAxis
                      tick={{ fontSize: 11, fill: '#71717a' }}
                      domain={['auto', 'auto']}
                      tickFormatter={(v) => `$${Number(v).toLocaleString()}`}
                      width={68}
                    />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: '#09090b',
                        borderColor: '#27272a',
                        borderRadius: '10px',
                        fontSize: '12px',
                        color: '#f4f4f5'
                      }}
                      formatter={(value: any, name: string) => {
                        if (name === 'balance') return [formatUsd(Number(value)), 'Equity'];
                        return [value, name];
                      }}
                      labelFormatter={(idx) => {
                        const pt = equityCurve[Number(idx)];
                        return pt ? `Trade #${idx} · ${pt.symbol} · ${formatTimestamp(pt.timestamp)}` : `Trade #${idx}`;
                      }}
                    />
                    <Area
                      type="monotone"
                      dataKey="balance"
                      stroke="#0ea5e9"
                      strokeWidth={2}
                      fillOpacity={1}
                      fill="url(#signalEquityFill)"
                    />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>

          {/* Breakdowns by Pair, Timeframe, Strategy, and Month */}
          <div className="p-5 rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/40 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <h3 className="text-sm font-semibold text-zinc-950 dark:text-white">
                Performance Breakdown
              </h3>
              <div className="flex items-center gap-1 p-1 rounded-lg bg-zinc-100 dark:bg-zinc-800/80 self-start sm:self-auto">
                {(
                  [
                    { id: 'pair', label: 'By Pair' },
                    { id: 'timeframe', label: 'By Timeframe' },
                    { id: 'strategy', label: 'By Strategy' },
                    { id: 'month', label: 'By Month' }
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setBreakdownTab(tab.id)}
                    className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                      breakdownTab === tab.id
                        ? 'bg-white dark:bg-zinc-950 text-zinc-950 dark:text-white shadow-xs'
                        : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            </div>

            {activeBreakdownRows.length === 0 ? (
              <p className="text-xs text-zinc-500 py-4">No signal records available for this breakdown.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-zinc-200 dark:border-zinc-800 text-zinc-500">
                      <th className="py-2.5 px-3 text-left font-medium">Group</th>
                      <th className="py-2.5 px-3 text-right font-medium">Closed (Signals)</th>
                      <th className="py-2.5 px-3 text-right font-medium">W / L / BE</th>
                      <th className="py-2.5 px-3 text-right font-medium">Win Rate</th>
                      <th className="py-2.5 px-3 text-right font-medium">Gross Profit</th>
                      <th className="py-2.5 px-3 text-right font-medium">Gross Loss</th>
                      <th className="py-2.5 px-3 text-right font-medium">Net Profit</th>
                      <th className="py-2.5 px-3 text-right font-medium">Profit Factor</th>
                      <th className="py-2.5 px-3 text-right font-medium">Avg R</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800/70 font-mono tabular-nums">
                    {activeBreakdownRows.map((row) => (
                      <tr key={row.key} className="hover:bg-zinc-50 dark:hover:bg-zinc-800/30">
                        <td className="py-2.5 px-3 text-left font-sans font-semibold text-zinc-900 dark:text-zinc-100">
                          {row.key}
                          {row.incompletePnlCount > 0 && (
                            <span className="ml-2 text-[11px] font-normal text-amber-500">
                              ({row.incompletePnlCount} missing P/L)
                            </span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-right text-zinc-700 dark:text-zinc-300">
                          {row.closedTrades} ({row.totalSignals})
                        </td>
                        <td className="py-2.5 px-3 text-right text-zinc-600 dark:text-zinc-400">
                          {row.wins} / {row.losses} / {row.breakevens}
                        </td>
                        <td className="py-2.5 px-3 text-right text-sky-600 dark:text-sky-400">
                          {row.winRate !== null ? `${row.winRate.toFixed(1)}%` : 'N/A'}
                        </td>
                        <td className="py-2.5 px-3 text-right text-emerald-600 dark:text-emerald-400">
                          {row.financialTradesCount > 0 ? formatUsd(row.grossProfit, true) : '—'}
                        </td>
                        <td className="py-2.5 px-3 text-right text-rose-600 dark:text-rose-400">
                          {row.financialTradesCount > 0 ? `-${formatUsd(row.grossLoss)}` : '—'}
                        </td>
                        <td
                          className={`py-2.5 px-3 text-right font-semibold ${
                            row.financialTradesCount === 0
                              ? 'text-zinc-400'
                              : row.netProfit >= 0
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : 'text-rose-600 dark:text-rose-400'
                          }`}
                        >
                          {row.financialTradesCount > 0 ? formatUsd(row.netProfit, true) : '—'}
                        </td>
                        <td className="py-2.5 px-3 text-right text-zinc-700 dark:text-zinc-300">
                          {row.profitFactor !== null ? row.profitFactor.toFixed(2) : 'N/A'}
                        </td>
                        <td className="py-2.5 px-3 text-right text-zinc-700 dark:text-zinc-300">
                          {row.averageRealizedR !== null
                            ? `${row.averageRealizedR >= 0 ? '+' : ''}${row.averageRealizedR.toFixed(2)}R`
                            : 'N/A'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Detailed Trade History Table */}
          <div className="p-5 rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/40 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-zinc-950 dark:text-white">
                  Signal Trade History ({displayedTrades.length})
                </h3>
                <p className="text-[11px] text-zinc-500 mt-0.5">
                  One row per reconciled signal. Click any trade with multiple exits to inspect partial TP &amp; closure events.
                </p>
              </div>

              <div className="flex items-center gap-1 p-1 rounded-lg bg-zinc-100 dark:bg-zinc-800/80 self-start sm:self-auto">
                <button
                  type="button"
                  onClick={() => setShowExcludedRows(false)}
                  className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                    !showExcludedRows
                      ? 'bg-white dark:bg-zinc-950 text-zinc-950 dark:text-white shadow-xs'
                      : 'text-zinc-600 dark:text-zinc-400'
                  }`}
                >
                  Closed Only ({metrics.totalClosedTrades})
                </button>
                <button
                  type="button"
                  onClick={() => setShowExcludedRows(true)}
                  className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                    showExcludedRows
                      ? 'bg-white dark:bg-zinc-950 text-zinc-950 dark:text-white shadow-xs'
                      : 'text-zinc-600 dark:text-zinc-400'
                  }`}
                >
                  All Signals ({metrics.totalSignalsMatched})
                </button>
              </div>
            </div>

            {displayedTrades.length === 0 ? (
              <div className="p-8 text-center border border-dashed border-zinc-200 dark:border-zinc-800 rounded-xl">
                <p className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
                  No historical signal trades match your active filter selection.
                </p>
                {completeness.excludedCounts.totalExcluded > 0 && !showExcludedRows && (
                  <button
                    type="button"
                    onClick={() => setShowExcludedRows(true)}
                    className="mt-3 px-3.5 py-1.5 rounded-lg bg-zinc-900 dark:bg-white text-white dark:text-zinc-950 text-xs font-semibold cursor-pointer"
                  >
                    View {completeness.excludedCounts.totalExcluded} Excluded Signals
                  </button>
                )}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-zinc-200 dark:border-zinc-800 text-zinc-500">
                      <th className="py-2.5 px-2.5 text-left font-medium">Entry (UTC)</th>
                      <th className="py-2.5 px-2.5 text-left font-medium">Pair / TF</th>
                      <th className="py-2.5 px-2.5 text-left font-medium">Dir</th>
                      <th className="py-2.5 px-2.5 text-right font-medium">Entry</th>
                      <th className="py-2.5 px-2.5 text-right font-medium">SL</th>
                      <th className="py-2.5 px-2.5 text-right font-medium">TP</th>
                      <th className="py-2.5 px-2.5 text-right font-medium">Exit</th>
                      <th className="py-2.5 px-2.5 text-left font-medium">Outcome</th>
                      <th className="py-2.5 px-2.5 text-right font-medium">Risk ($)</th>
                      <th className="py-2.5 px-2.5 text-right font-medium">Realized P/L</th>
                      <th className="py-2.5 px-2.5 text-right font-medium">R-Mult</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800/70 font-mono tabular-nums">
                    {displayedTrades.map((t) => {
                      const isExpanded = expandedTradeId === t.id;
                      const displayRisk = t.includedInFinancialSimulation
                        ? t.simulatedRiskAmount
                        : t.recordedRiskAmount;
                      const displayPnl = t.includedInFinancialSimulation
                        ? t.simulatedPnl
                        : t.recordedNetPnl;

                      const outcomeColor =
                        t.classifiedOutcome === 'WIN'
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : t.classifiedOutcome === 'LOSS'
                            ? 'text-rose-600 dark:text-rose-400'
                            : t.classifiedOutcome === 'EXCLUDED'
                              ? 'text-zinc-500'
                              : 'text-amber-600 dark:text-amber-400';

                      return (
                        <React.Fragment key={t.id}>
                          <tr
                            onClick={() => setExpandedTradeId(isExpanded ? null : t.id)}
                            className="hover:bg-zinc-50 dark:hover:bg-zinc-800/30 cursor-pointer"
                          >
                            <td className="py-2.5 px-2.5 text-left text-zinc-600 dark:text-zinc-400 whitespace-nowrap">
                              <div className="flex items-center gap-1">
                                {t.exitLegs.length > 0 && (
                                  isExpanded ? (
                                    <ChevronUp className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                                  ) : (
                                    <ChevronDown className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                                  )
                                )}
                                <span>{formatTimestamp(t.entryTimestamp)}</span>
                              </div>
                            </td>
                            <td className="py-2.5 px-2.5 text-left font-sans text-zinc-900 dark:text-zinc-100 whitespace-nowrap">
                              <span className="font-semibold">{t.symbol}</span>
                              <span className="text-zinc-400 mx-1">·</span>
                              <span className="text-zinc-500">{t.timeframe}</span>
                              <span className="text-zinc-400 mx-1">·</span>
                              <span className="text-zinc-500 text-[11px]">{t.strategy}</span>
                            </td>
                            <td
                              className={`py-2.5 px-2.5 text-left font-semibold ${
                                t.direction === 'BUY' || t.direction === 'LONG'
                                  ? 'text-emerald-600 dark:text-emerald-400'
                                  : t.direction === 'SELL' || t.direction === 'SHORT'
                                    ? 'text-rose-600 dark:text-rose-400'
                                    : 'text-zinc-500'
                              }`}
                            >
                              {t.direction}
                            </td>
                            <td className="py-2.5 px-2.5 text-right text-zinc-700 dark:text-zinc-300">
                              {formatPrice(t.entryPrice)}
                            </td>
                            <td className="py-2.5 px-2.5 text-right text-zinc-500">
                              {formatPrice(t.stopLoss)}
                            </td>
                            <td className="py-2.5 px-2.5 text-right text-zinc-500">
                              {formatPrice(t.takeProfit)}
                            </td>
                            <td className="py-2.5 px-2.5 text-right text-zinc-700 dark:text-zinc-300">
                              {formatPrice(t.exitPrice)}
                            </td>
                            <td className={`py-2.5 px-2.5 text-left font-sans font-medium ${outcomeColor}`}>
                              <span>{t.reconciliationStatus}</span>
                              {t.outcomeDetail && t.outcomeDetail !== t.reconciliationStatus && (
                                <span className="text-zinc-500 font-normal ml-1 text-[11px]">
                                  ({t.outcomeDetail})
                                </span>
                              )}
                              {!t.includedInClosedMetrics && (
                                <span className="text-zinc-500 font-normal ml-1 text-[11px]">
                                  · Excluded
                                </span>
                              )}
                              {t.exitCount > 1 && (
                                <span className="text-sky-500 font-normal ml-1 text-[11px]">
                                  · {t.exitCount} exits
                                </span>
                              )}
                            </td>
                            <td className="py-2.5 px-2.5 text-right text-zinc-700 dark:text-zinc-300">
                              {formatUsd(displayRisk)}
                            </td>
                            <td
                              className={`py-2.5 px-2.5 text-right font-semibold ${
                                displayPnl === null
                                  ? 'text-amber-500'
                                  : displayPnl > 0
                                    ? 'text-emerald-600 dark:text-emerald-400'
                                    : displayPnl < 0
                                      ? 'text-rose-600 dark:text-rose-400'
                                      : 'text-zinc-500'
                              }`}
                            >
                              {displayPnl !== null ? formatUsd(displayPnl, true) : 'Missing'}
                            </td>
                            <td
                              className={`py-2.5 px-2.5 text-right ${
                                t.recordedRealizedR === null
                                  ? 'text-amber-500'
                                  : t.recordedRealizedR > 0
                                    ? 'text-emerald-600 dark:text-emerald-400'
                                    : t.recordedRealizedR < 0
                                      ? 'text-rose-600 dark:text-rose-400'
                                      : 'text-zinc-500'
                              }`}
                            >
                              {t.recordedRealizedR !== null
                                ? `${t.recordedRealizedR >= 0 ? '+' : ''}${t.recordedRealizedR.toFixed(2)}R`
                                : 'Missing'}
                            </td>
                          </tr>
                          {isExpanded && (
                            <tr className="bg-zinc-50/70 dark:bg-zinc-950/60">
                              <td colSpan={11} className="px-4 py-3 text-left font-sans">
                                <div className="space-y-2 text-[11px] text-zinc-600 dark:text-zinc-400">
                                  <div className="flex flex-wrap gap-x-4 gap-y-1 font-mono">
                                    <span>Signal Source: {t.primarySignalSource || '—'}</span>
                                    <span>Outcome Source: {t.primaryOutcomeSource || '—'}</span>
                                    <span>Match: {t.matchMethod || '—'}</span>
                                    <span>Recorded Risk: {formatUsd(t.recordedRiskAmount)}</span>
                                    <span>Recorded Net P/L: {formatUsd(t.recordedNetPnl, true)}</span>
                                    {t.incompleteDataReasons.length > 0 && (
                                      <span className="text-amber-500">
                                        Incomplete: {t.incompleteDataReasons.join(', ')}
                                      </span>
                                    )}
                                  </div>
                                  {t.exitLegs.length > 0 && (
                                    <div className="pt-1 border-t border-zinc-200 dark:border-zinc-800 space-y-1">
                                      <div className="font-semibold text-zinc-800 dark:text-zinc-200">
                                        Exit Event Timeline
                                      </div>
                                      {t.exitLegs.map((leg, i) => (
                                        <div key={i} className="flex flex-wrap items-center gap-3 font-mono">
                                          <span className="text-zinc-500">{formatTimestamp(leg.eventTimestamp)}</span>
                                          <span className="font-semibold text-zinc-900 dark:text-zinc-100">{leg.eventType}</span>
                                          <span>Price: {formatPrice(leg.price)}</span>
                                          <span>P/L: {formatUsd(leg.netPnl, true)}</span>
                                          <span>
                                            R:{' '}
                                            {leg.realizedR !== null
                                              ? `${leg.realizedR >= 0 ? '+' : ''}${leg.realizedR.toFixed(2)}R`
                                              : '—'}
                                          </span>
                                          <span className="text-zinc-500">({leg.sourceTable || 'unknown'})</span>
                                        </div>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
};
