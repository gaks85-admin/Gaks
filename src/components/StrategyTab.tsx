import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Check, Plus, Trash2, RefreshCw } from 'lucide-react';
import { Strategy } from '../types';
import {
  COMMON_SPREAD_SYMBOL_PRESETS,
  formatSpreadNumber,
  MAX_SPREAD_THRESHOLD,
  sanitizeSpreadSymbolKey,
  tryGetSpreadUnitSpec
} from '../lib/spread-units';
import {
  DEFAULT_ZONE_BOUNDARY_MODE,
  ZONE_BOUNDARY_MODE_OPTIONS,
  ZoneBoundaryMode
} from '../lib/zone-settings';
import type { PropFirmAccountRiskSnapshot } from '../lib/prop-firm-adaptive-risk';
import ProfitGoalOptimizer from './ProfitGoalOptimizer';

export interface StrategyTabProps {
  userId: string;
  supabase: any;
  strategies: Strategy[];
  selectedStrategyId: string;
  activeStrategyId: string;
  lastSavedStrategyText: string;
  GAKS_DEFAULT_STRATEGY: Strategy;
  strategyTextareaRef: React.RefObject<HTMLTextAreaElement | null>;
  handleClearStrategy: () => void;
  handleRestoreStrategy: () => void;
  handleSetActiveStrategy: (id: string) => void;
  handleStrategyTextChange: (val: string) => void;
  saveStrategyPlaybook: () => void;
  capital: string;
  setCapital: (val: string) => void;
  customCapital: string;
  setCustomCapital: (val: string) => void;
  preferredRisk: string;
  setPreferredRisk: (val: string) => void;
  maxDailyLoss: string;
  setMaxDailyLoss: (val: string) => void;
  riskReward: string;
  setRiskReward: (val: string) => void;
  positionMode: 'AUTO_RISK' | 'FIXED_LOT';
  setPositionMode: (val: 'AUTO_RISK' | 'FIXED_LOT') => void;
  fixedLotSize: string;
  setFixedLotSize: (val: string) => void;
  accountType: 'personal' | 'prop' | null;
  setAccountType: (val: 'personal' | 'prop' | null) => void;
  propFirmName: string;
  setPropFirmName: (val: string) => void;
  propFirmAccountPhase: string;
  setPropFirmAccountPhase: (val: string) => void;
  propFirmAccountSize: string;
  setPropFirmAccountSize: (val: string) => void;
  propFirmProfitTarget: string;
  setPropFirmProfitTarget: (val: string) => void;
  propFirmProfitTargetType: 'PERCENTAGE' | 'AMOUNT';
  setPropFirmProfitTargetType: (val: 'PERCENTAGE' | 'AMOUNT') => void;
  propFirmDailyLossLimit: string;
  setPropFirmDailyLossLimit: (val: string) => void;
  propFirmDailyLossLimitType: 'PERCENTAGE' | 'AMOUNT';
  setPropFirmDailyLossLimitType: (val: 'PERCENTAGE' | 'AMOUNT') => void;
  propFirmDailyLossCalcBasis: 'BALANCE' | 'EQUITY';
  setPropFirmDailyLossCalcBasis: (val: 'BALANCE' | 'EQUITY') => void;
  propFirmDailyResetTime: string;
  setPropFirmDailyResetTime: (val: string) => void;
  propFirmDailyResetTimezone: string;
  setPropFirmDailyResetTimezone: (val: string) => void;
  propFirmMaxDrawdown: string;
  setPropFirmMaxDrawdown: (val: string) => void;
  propFirmDrawdownType: 'STATIC' | 'TRAILING';
  setPropFirmDrawdownType: (val: 'STATIC' | 'TRAILING') => void;
  propFirmDrawdownCalcBasis: 'BALANCE' | 'EQUITY';
  setPropFirmDrawdownCalcBasis: (val: 'BALANCE' | 'EQUITY') => void;
  propFirmRiskPerTrade: string;
  setPropFirmRiskPerTrade: (val: string) => void;
  propFirmRiskPerTradeType: 'PERCENTAGE' | 'AMOUNT';
  setPropFirmRiskPerTradeType: (val: 'PERCENTAGE' | 'AMOUNT') => void;
  propFirmMaxTradesPerDay: string;
  setPropFirmMaxTradesPerDay: (val: string) => void;
  propFirmNewsRestriction: boolean;
  setPropFirmNewsRestriction: (val: boolean) => void;
  propFirmNewsBufferBefore: string;
  setPropFirmNewsBufferBefore: (val: string) => void;
  propFirmNewsBufferAfter: string;
  setPropFirmNewsBufferAfter: (val: string) => void;
  propFirmAdaptiveRiskEnabled?: boolean;
  setPropFirmAdaptiveRiskEnabled?: (val: boolean) => void;
  propFirmNormalBudgetPct?: string;
  setPropFirmNormalBudgetPct?: (val: string) => void;
  propFirmStrongBudgetPct?: string;
  setPropFirmStrongBudgetPct?: (val: string) => void;
  propFirmCautiousBudgetPct?: string;
  setPropFirmCautiousBudgetPct?: (val: string) => void;
  propFirmConsecutiveLossThreshold?: string;
  setPropFirmConsecutiveLossThreshold?: (val: string) => void;
  propRiskRefreshTrigger?: number;
  personalNewsRestriction: boolean;
  setPersonalNewsRestriction: (val: boolean) => void;
  personalNewsBufferBefore: string;
  setPersonalNewsBufferBefore: (val: string) => void;
  personalNewsBufferAfter: string;
  setPersonalNewsBufferAfter: (val: string) => void;
  highSpreadProtectionEnabled: boolean;
  setHighSpreadProtectionEnabled: (val: boolean) => void;
  maxSpreadPips: string;
  setMaxSpreadPips: (val: string) => void;
  symbolSpreadLimits: Record<string, number>;
  setSymbolSpreadLimits: React.Dispatch<React.SetStateAction<Record<string, number>>>;
  zoneBoundaryMode?: ZoneBoundaryMode;
  setZoneBoundaryMode?: (val: ZoneBoundaryMode) => void;
  preferredSessions: string[];
  toggleSession: (session: string) => void;
  preferredTimeframes: string[];
  toggleTimeframe: (tf: string) => void;
  isPrefsDirty: boolean;
  isSavingPrefs?: boolean;
  prefsSaveStatus?: { type: 'success' | 'error' | 'info'; message: string } | null;
  savePreferences: () => void;
  triggerNotification: (msg: string, type?: 'success' | 'info' | 'error') => void;
  isAdmin?: boolean;
}

export const StrategyTab: React.FC<StrategyTabProps> = ({
  userId,
  supabase,
  strategies,
  selectedStrategyId,
  activeStrategyId,
  lastSavedStrategyText,
  GAKS_DEFAULT_STRATEGY,
  strategyTextareaRef,
  handleClearStrategy,
  handleRestoreStrategy,
  handleSetActiveStrategy,
  handleStrategyTextChange,
  saveStrategyPlaybook,
  capital,
  setCapital,
  customCapital,
  setCustomCapital,
  preferredRisk,
  setPreferredRisk,
  maxDailyLoss,
  setMaxDailyLoss,
  riskReward,
  setRiskReward,
  positionMode,
  setPositionMode,
  fixedLotSize,
  setFixedLotSize,
  accountType,
  setAccountType,
  propFirmName,
  setPropFirmName,
  propFirmAccountPhase,
  setPropFirmAccountPhase,
  propFirmAccountSize,
  setPropFirmAccountSize,
  propFirmProfitTarget,
  setPropFirmProfitTarget,
  propFirmProfitTargetType,
  setPropFirmProfitTargetType,
  propFirmDailyLossLimit,
  setPropFirmDailyLossLimit,
  propFirmDailyLossLimitType,
  setPropFirmDailyLossLimitType,
  propFirmDailyLossCalcBasis,
  setPropFirmDailyLossCalcBasis,
  propFirmDailyResetTime,
  setPropFirmDailyResetTime,
  propFirmDailyResetTimezone,
  setPropFirmDailyResetTimezone,
  propFirmMaxDrawdown,
  setPropFirmMaxDrawdown,
  propFirmDrawdownType,
  setPropFirmDrawdownType,
  propFirmDrawdownCalcBasis,
  setPropFirmDrawdownCalcBasis,
  propFirmRiskPerTrade,
  setPropFirmRiskPerTrade,
  propFirmRiskPerTradeType,
  setPropFirmRiskPerTradeType,
  propFirmMaxTradesPerDay,
  setPropFirmMaxTradesPerDay,
  propFirmNewsRestriction,
  setPropFirmNewsRestriction,
  propFirmNewsBufferBefore,
  setPropFirmNewsBufferBefore,
  propFirmNewsBufferAfter,
  setPropFirmNewsBufferAfter,
  propFirmAdaptiveRiskEnabled = true,
  setPropFirmAdaptiveRiskEnabled,
  propFirmNormalBudgetPct = '1',
  setPropFirmNormalBudgetPct,
  propFirmStrongBudgetPct = '2',
  setPropFirmStrongBudgetPct,
  propFirmCautiousBudgetPct = '0.5',
  setPropFirmCautiousBudgetPct,
  propFirmConsecutiveLossThreshold = '2',
  setPropFirmConsecutiveLossThreshold,
  propRiskRefreshTrigger = 0,
  personalNewsRestriction,
  setPersonalNewsRestriction,
  personalNewsBufferBefore,
  setPersonalNewsBufferBefore,
  personalNewsBufferAfter,
  setPersonalNewsBufferAfter,
  highSpreadProtectionEnabled,
  setHighSpreadProtectionEnabled,
  maxSpreadPips,
  setMaxSpreadPips,
  symbolSpreadLimits,
  setSymbolSpreadLimits,
  zoneBoundaryMode = DEFAULT_ZONE_BOUNDARY_MODE,
  setZoneBoundaryMode,
  preferredSessions,
  toggleSession,
  preferredTimeframes,
  toggleTimeframe,
  isPrefsDirty,
  isSavingPrefs = false,
  prefsSaveStatus = null,
  savePreferences,
  triggerNotification,
  isAdmin = false,
}) => {
  const [newSpreadSymbol, setNewSpreadSymbol] = useState<string>('EURUSD');
  const [newSpreadLimit, setNewSpreadLimit] = useState<string>('');
  const [spreadLimitError, setSpreadLimitError] = useState<string | null>(null);
  const [propRiskSnapshot, setPropRiskSnapshot] = useState<PropFirmAccountRiskSnapshot | null>(null);
  const [propRiskLoading, setPropRiskLoading] = useState<boolean>(false);
  const [propRiskError, setPropRiskError] = useState<string | null>(null);

  const fetchPropFirmRiskSnapshot = useCallback(async () => {
    if (accountType !== 'prop' || !userId || !supabase?.auth?.getSession) return;
    setPropRiskLoading(true);
    setPropRiskError(null);
    try {
      const { data: sessionData } = await supabase.auth.getSession();
      const accessToken = sessionData?.session?.access_token || '';
      if (!accessToken) {
        setPropRiskSnapshot(null);
        setPropRiskLoading(false);
        return;
      }
      const res = await fetch('/api/watcher/prop-firm-risk', {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`
        }
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        setPropRiskError(json?.error || 'Could not load Prop Firm risk telemetry.');
        setPropRiskSnapshot(null);
      } else {
        setPropRiskSnapshot(json.snapshot || null);
      }
    } catch (err: any) {
      setPropRiskError(err?.message || 'Unable to reach Prop Firm risk service.');
    } finally {
      setPropRiskLoading(false);
    }
  }, [accountType, userId, supabase]);

  useEffect(() => {
    if (accountType === 'prop' && userId) {
      void fetchPropFirmRiskSnapshot();
    } else {
      setPropRiskSnapshot(null);
      setPropRiskError(null);
    }
  }, [accountType, userId, propRiskRefreshTrigger, fetchPropFirmRiskSnapshot]);

  const formatUsdMetric = (val: number | null | undefined) => {
    const num = Number(val ?? 0);
    if (!Number.isFinite(num)) return '$0.00';
    return `$${num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  };

  const selectedStrat = strategies.find(s => s.id === selectedStrategyId) || GAKS_DEFAULT_STRATEGY;
  const currentStrategyText = selectedStrat.text || '';
  const isDirty = lastSavedStrategyText !== currentStrategyText;
  const canSave = isDirty && currentStrategyText.trim().length > 0;

  const parsedDefaultMaxSpread = Number(maxSpreadPips);
  const hasValidDefaultSpread = Number.isFinite(parsedDefaultMaxSpread) && parsedDefaultMaxSpread > 0 && parsedDefaultMaxSpread <= MAX_SPREAD_THRESHOLD;
  const formattedDefaultSpread = hasValidDefaultSpread ? formatSpreadNumber(parsedDefaultMaxSpread) : maxSpreadPips || '2.0';
  const symbolOverrideEntries = Object.entries(symbolSpreadLimits).sort(([a], [b]) => a.localeCompare(b));
  const selectedPresetSpec = tryGetSpreadUnitSpec(newSpreadSymbol || 'EURUSD');

  const handleAddSymbolSpreadLimit = () => {
    const spec = tryGetSpreadUnitSpec(newSpreadSymbol);
    if (!spec) {
      setSpreadLimitError('Enter a supported trading symbol such as EURUSD, GBPUSD, USDJPY, XAUUSD, XAGUSD, NAS100, US30, BTCUSD, or ETHUSD.');
      return;
    }
    const parsedVal = Number(newSpreadLimit || spec.recommendedDefaultMax);
    if (!Number.isFinite(parsedVal) || parsedVal <= 0 || parsedVal > MAX_SPREAD_THRESHOLD) {
      setSpreadLimitError(`Enter a positive max spread up to ${MAX_SPREAD_THRESHOLD} ${spec.unitLabel}.`);
      return;
    }
    const roundedVal = Math.round(parsedVal * 10000) / 10000;
    setSymbolSpreadLimits(prev => ({
      ...prev,
      [spec.canonicalSymbol]: roundedVal
    }));
    setNewSpreadLimit('');
    setSpreadLimitError(null);
  };

  const handleUpdateSymbolSpreadLimit = (sym: string, rawVal: string) => {
    const parsedVal = Number(rawVal);
    if (!Number.isFinite(parsedVal) || parsedVal <= 0 || parsedVal > MAX_SPREAD_THRESHOLD) {
      return;
    }
    const roundedVal = Math.round(parsedVal * 10000) / 10000;
    setSymbolSpreadLimits(prev => ({
      ...prev,
      [sym]: roundedVal
    }));
  };

  const handleRemoveSymbolSpreadLimit = (sym: string) => {
    setSymbolSpreadLimits(prev => {
      const next = { ...prev };
      delete next[sym];
      return next;
    });
  };

  return (
    <div className="space-y-8 animate-fade-in">
      
      {/* Header Title */}
      <div className="space-y-2">
        <h1 className="text-[32px] sm:text-[36px] font-semibold tracking-[-0.035em] text-zinc-950 dark:text-white leading-[1.15] font-sans">Strategy</h1>
        <p className="text-[15px] sm:text-[16px] font-normal tracking-[-0.01em] text-zinc-500 dark:text-zinc-400 leading-[1.45] max-w-sm">
          Write the playbook your AI assistant trades with.
        </p>
        <div className="flex items-center gap-1.5 pt-0.5">
          {isDirty ? (
            <>
              <AlertTriangle className="w-4 h-4 text-amber-500 animate-pulse shrink-0" />
              <span className="text-xs text-amber-500 font-medium">Warning: Unsaved changes in editor</span>
            </>
          ) : (
            <>
              <Check className="w-4 h-4 text-zinc-300 stroke-[2.5] shrink-0" />
              <span className="text-xs text-zinc-400 dark:text-zinc-500 font-medium">All changes saved</span>
            </>
          )}
        </div>
      </div>

      {/* 1. Account Type Selection (PRIMARY CHOICE) */}
      <div className="p-6 rounded-3xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#0c0c0e]/80 space-y-4 shadow-sm animate-fade-in">
        <div className="space-y-1">
          <label className="text-[11px] font-bold uppercase tracking-widest text-zinc-500 dark:text-zinc-500 flex items-center gap-2">
            <span className="w-1 h-1 rounded-full bg-zinc-400"></span>
            Account Type
          </label>
          <p className="text-[11px] text-zinc-500">Choose your account type to configure the right trading settings.</p>
        </div>
        <div className="grid grid-cols-2 gap-4">
          <button
            onClick={() => setAccountType('personal')}
            className={`btn-wrap p-5 rounded-2xl border text-center transition-colors cursor-pointer flex flex-col items-center gap-1.5 ${
              accountType === 'personal'
                ? 'bg-zinc-950 dark:bg-white border-zinc-950 dark:border-white text-white dark:text-zinc-950 font-bold shadow-lg'
                : 'bg-white dark:bg-zinc-950/40 border-zinc-200 dark:border-zinc-900 text-zinc-500 hover:border-zinc-400 dark:hover:border-zinc-800'
            }`}
          >
            <div className="text-[13px] uppercase tracking-wide">Personal</div>
            <div className="text-[10px] opacity-70 font-medium">Standard Account</div>
          </button>
          <button
            onClick={() => setAccountType('prop')}
            className={`btn-wrap p-5 rounded-2xl border text-center transition-colors cursor-pointer flex flex-col items-center gap-1.5 ${
              accountType === 'prop'
                ? 'bg-zinc-950 dark:bg-white border-zinc-950 dark:border-white text-white dark:text-zinc-950 font-bold shadow-lg'
                : 'bg-white dark:bg-zinc-950/40 border-zinc-200 dark:border-zinc-900 text-zinc-500 hover:border-zinc-400 dark:hover:border-zinc-800'
            }`}
          >
            <div className="text-[13px] uppercase tracking-wide">Prop Firm</div>
            <div className="text-[10px] opacity-70 font-medium">Evaluation / Funded</div>
          </button>
        </div>
      </div>

      {!accountType ? (
         <div className="py-16 flex flex-col items-center justify-center text-center space-y-4 bg-zinc-50/50 dark:bg-zinc-950/30 rounded-[40px] border border-dashed border-zinc-200 dark:border-zinc-800 animate-fade-in">
           <div className="w-12 h-12 rounded-full bg-zinc-100 dark:bg-zinc-900 flex items-center justify-center">
             <RefreshCw className="w-6 h-6 text-zinc-400 animate-spin-slow" />
           </div>
           <div className="space-y-1">
             <p className="text-[15px] font-semibold text-zinc-800 dark:text-zinc-200">Configuration Pending</p>
             <p className="text-xs text-zinc-500 max-w-[240px]">Select an account type above to unlock your strategy and risk settings.</p>
           </div>
         </div>
      ) : (
        <>
          {/* Strategy Board & Editor */}
      <div className="grid grid-cols-1 gap-8">
        
        {/* Full Width Strategy Editor */}
        <div className="space-y-4">
          <div className="rounded-3xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-[#0c0c0e]/80 overflow-hidden flex flex-col">
            <div className="px-5 py-4 border-b border-zinc-200 dark:border-zinc-900 flex flex-wrap items-center justify-between gap-3 bg-zinc-100/70 dark:bg-[#08080a]">
              <div className="flex items-center gap-2.5">
                <span className={`w-2 h-2 rounded-full ${selectedStrat.id === activeStrategyId ? 'bg-zinc-950 dark:bg-white animate-pulse' : 'bg-zinc-400 dark:bg-zinc-600'}`}></span>
                <span className="text-xs font-bold text-zinc-800 dark:text-white uppercase tracking-wider">Strategy Editor</span>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {/* Templates Selector Dropdown */}
                <div className="relative group">
                  <button
                    type="button"
                    className="px-3 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-800 hover:border-zinc-300 dark:hover:border-zinc-700 bg-white dark:bg-zinc-950/40 text-zinc-700 dark:text-zinc-300 hover:text-zinc-950 dark:hover:text-white transition-colors cursor-pointer flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider shadow-xs whitespace-nowrap"
                    title="Load a common trading template"
                  >
                    <span>Load Template ▾</span>
                  </button>
                  <div className="absolute right-0 mt-1 w-48 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl shadow-xl py-1.5 z-50 hidden group-hover:block animate-fade-in">
                    <button
                      onClick={() => handleStrategyTextChange(`# Supply & Demand Strategy
## Rules
- Identify institutional unmitigated Supply and Demand zones
- Wait for price retest and rejection wick
- Minimum RR 1:2`)}
                      className="w-full text-left px-4 py-2 text-xs font-semibold text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors"
                    >
                      Supply &amp; Demand
                    </button>
                    <button
                      onClick={() => handleStrategyTextChange(`# Breakout Scalping Strategy
## Rules
- Identify key support or resistance level
- Wait for impulsive breakout candle with high volume
- Enter on retest of broken level with confirmation candle`)}
                      className="w-full text-left px-4 py-2 text-xs font-semibold text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors"
                    >
                      Breakout Scalping
                    </button>
                    <button
                      onClick={() => handleStrategyTextChange(`# Order Block Reversal Strategy
## Rules
- Locate higher timeframe unmitigated Order Block
- Wait for market structure shift (CHOCH)
- Enter when price taps Order Block with RSI confirmation`)}
                      className="w-full text-left px-4 py-2 text-xs font-semibold text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors"
                    >
                      Order Block Reversal
                    </button>
                  </div>
                </div>

                {/* Delete Button */}
                <button
                  onClick={handleClearStrategy}
                  className="px-3 py-1.5 rounded-xl border border-rose-200 dark:border-rose-950/30 hover:border-rose-300 dark:hover:border-rose-500/40 bg-rose-50 dark:bg-zinc-950/60 text-rose-600 dark:text-rose-400 hover:text-rose-700 dark:hover:text-rose-300 transition-colors cursor-pointer flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider whitespace-nowrap"
                  title="Clear current strategy"
                >
                  <Trash2 className="w-3.5 h-3.5 shrink-0" />
                  <span>Delete</span>
                </button>
                
                {/* Restore Button */}
                <button
                  onClick={handleRestoreStrategy}
                  className="px-3 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-800 hover:border-zinc-300 dark:hover:border-zinc-700 bg-white dark:bg-zinc-950/40 text-zinc-600 dark:text-zinc-400 hover:text-zinc-950 dark:hover:text-white transition-colors cursor-pointer flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider shadow-xs whitespace-nowrap"
                  title="Restore last saved or default version"
                >
                  <RefreshCw className="w-3.5 h-3.5 shrink-0" />
                  <span>Restore</span>
                </button>

                {selectedStrat.id === activeStrategyId ? (
                  <span className="text-[10px] bg-zinc-200 dark:bg-zinc-800 border border-zinc-300 dark:border-zinc-700 text-zinc-900 dark:text-zinc-100 px-2.5 py-1 rounded-full font-bold uppercase tracking-wider flex items-center gap-1.5 whitespace-nowrap">
                    <span className="w-1.5 h-1.5 rounded-full bg-zinc-950 dark:bg-white"></span>
                    Active
                  </span>
                ) : (
                  <button
                    onClick={() => handleSetActiveStrategy(selectedStrat.id)}
                    className="px-3 py-1 text-[10px] bg-zinc-950 dark:bg-white text-white dark:text-black hover:bg-zinc-800 dark:hover:bg-zinc-200 transition-colors rounded-full font-bold uppercase tracking-wider cursor-pointer shadow-md whitespace-nowrap"
                  >
                    Activate
                  </button>
                )}
              </div>
            </div>

            <div className="p-5 flex flex-col gap-4">
              <textarea
                ref={strategyTextareaRef}
                value={selectedStrat.text}
                onChange={(e) => handleStrategyTextChange(e.target.value)}
                placeholder="Describe your trading strategy in detail..."
                className="w-full h-[250px] sm:h-[320px] max-h-[380px] bg-white dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-900 rounded-2xl p-4 sm:p-6 text-[13px] text-zinc-800 dark:text-zinc-300 font-medium leading-relaxed overflow-y-auto resize-y font-sans focus:outline-none focus:border-zinc-400 dark:focus:border-zinc-700 transition-colors shadow-sm"
              />

              {selectedStrat.text.trim().length === 0 && (
                <p className="text-rose-600 dark:text-rose-400 text-[11px] font-semibold flex items-center gap-1.5 px-1 animate-fade-in">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  <span>Error: Strategy cannot be empty.</span>
                </p>
              )}

              {/* Card Actions */}
              <div className="flex justify-center items-center pt-2">
                <button
                  onClick={saveStrategyPlaybook}
                  disabled={!canSave}
                  className={`px-10 py-3 rounded-full text-xs font-bold transition-all flex items-center gap-2 shadow-lg ${
                    canSave 
                      ? 'bg-zinc-950 dark:bg-white text-white dark:text-black hover:bg-zinc-800 dark:hover:bg-zinc-200 cursor-pointer active:scale-[0.98]' 
                      : 'bg-zinc-200 dark:bg-[#5A5A5A] text-zinc-400 dark:text-zinc-300 cursor-not-allowed'
                  }`}
                >
                  <Check className="w-4 h-4 stroke-[2.5]" />
                  <span>Save Changes</span>
                </button>
              </div>
            </div>
          </div>
        </div>

      </div>

      {isAdmin && (
        <ProfitGoalOptimizer 
          userId={userId}
          supabase={supabase}
          triggerNotification={triggerNotification}
          currentCapital={capital === 'Custom' ? customCapital : capital}
          isAdmin={isAdmin}
          onApplySettings={(settings) => {
            setPreferredRisk(settings.preferredRisk);
            setMaxDailyLoss(settings.maxDailyLoss);
            setRiskReward(settings.riskReward);
          }}
        />
      )}

      {/* Trading Preferences Card */}
      <div className="p-6 rounded-3xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#0c0c0e]/80 space-y-8 shadow-sm">
        <div className="space-y-1">
          <h3 className="text-base font-bold text-zinc-950 dark:text-white font-display uppercase tracking-tight">Trading Preferences</h3>
          <p className="text-xs text-zinc-500">Tune how your AI sizes and times trades.</p>
        </div>

        <div className="space-y-8">
          {accountType === 'personal' && (
            <div className="space-y-6 pt-2 animate-fade-in">
              {/* Capital Size Selection */}
              <div className="space-y-2.5">
                <label className="text-[11px] font-bold uppercase tracking-wider text-zinc-500">Capital</label>
                <div className="flex flex-wrap gap-2">
                  {['$100', '$500', '$1,000', '$10,000', 'Custom'].map(option => {
                    const isSelected = capital === option;
                    return (
                      <button
                        key={option}
                        onClick={() => setCapital(option)}
                        className={`px-4 py-2 rounded-full text-xs font-semibold border transition-all cursor-pointer ${
                          isSelected
                            ? 'bg-zinc-950 dark:bg-zinc-100 text-white dark:text-zinc-900 border-zinc-950 dark:border-zinc-100 shadow-md'
                            : 'bg-white dark:bg-zinc-950/40 text-zinc-500 dark:text-zinc-400 border-zinc-200 dark:border-zinc-900 hover:border-zinc-400 dark:hover:border-zinc-800 hover:text-zinc-900 dark:hover:text-white'
                        }`}
                      >
                        {option}
                      </button>
                    );
                  })}
                </div>
                
                {/* Render custom capital field if selected */}
                {capital === 'Custom' && (
                  <div className="mt-2.5 relative rounded-2xl border border-zinc-200 dark:border-zinc-800 overflow-hidden bg-white dark:bg-zinc-950/60 focus-within:border-zinc-400 dark:focus-within:border-zinc-700 shadow-sm">
                    <span className="absolute left-4 top-1/2 -translate-y-1/2 text-xs font-bold text-zinc-500">$</span>
                    <input
                      type="number"
                      value={customCapital}
                      onChange={(e) => setCustomCapital(e.target.value)}
                      placeholder="Enter your custom capital size..."
                      className="w-full bg-transparent border-0 py-2.5 pl-8 pr-4 text-xs text-zinc-800 dark:text-white focus:outline-none focus:ring-0"
                    />
                  </div>
                )}
              </div>

              {/* Preferred Risk Input */}
              <div className="space-y-2">
                <label className="text-[11px] font-bold uppercase tracking-wider text-zinc-500">Preferred Risk (Maximum Risk Cap)</label>
                <input
                  type="text"
                  value={preferredRisk}
                  onChange={(e) => setPreferredRisk(e.target.value)}
                  placeholder="e.g. 1% or 2.5%"
                  className="w-full bg-white dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-900 focus:border-zinc-400 dark:focus:border-zinc-700 rounded-2xl px-4 py-3 text-xs font-semibold text-zinc-800 dark:text-white focus:outline-none shadow-sm transition-colors"
                />
              </div>

              {/* Max Daily Loss Limit Input */}
              <div className="space-y-2">
                <label className="text-[11px] font-bold uppercase tracking-wider text-zinc-500">Max Daily Loss Limit ($)</label>
                <div className="relative rounded-2xl border border-zinc-200 dark:border-zinc-800 overflow-hidden bg-white dark:bg-zinc-950/60 focus-within:border-zinc-400 dark:focus-within:border-zinc-700 shadow-sm">
                  <span className="absolute left-4 top-1/2 -translate-y-1/2 text-xs font-bold text-zinc-500">$</span>
                  <input
                    type="text"
                    value={maxDailyLoss}
                    onChange={(e) => setMaxDailyLoss(e.target.value)}
                    placeholder="e.g. 100 or 250"
                    className="w-full bg-transparent border-0 py-3 pl-8 pr-4 text-xs font-semibold text-zinc-800 dark:text-white focus:outline-none focus:ring-0"
                  />
                </div>
                <p className="text-[11px] text-zinc-400">Trading halts automatically for the day if cumulative losses reach this amount.</p>
              </div>

              {/* Personal News Protection Section */}
              <div className="space-y-3 pt-2">
                <div className="space-y-1">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-400">News Protection</h3>
                  <p className="text-[11px] text-zinc-500">Protect your personal capital from high-impact volatility spikes.</p>
                </div>

                <div className="p-4 rounded-2xl bg-zinc-50 dark:bg-zinc-900/40 border border-zinc-200 dark:border-zinc-800 space-y-4">
                  <div className="flex items-center justify-between">
                    <div className="space-y-0.5 pr-4">
                      <label htmlFor="personalNewsToggle" className="text-xs font-bold text-zinc-800 dark:text-zinc-200 cursor-pointer">
                        Avoid High-Impact News
                      </label>
                      <p className="text-[10px] text-zinc-500">
                        Automatically pause new trade entries during high-impact economic news events.
                      </p>
                    </div>
                    <label className="relative inline-flex items-center cursor-pointer shrink-0">
                      <input
                        type="checkbox"
                        id="personalNewsToggle"
                        checked={personalNewsRestriction}
                        onChange={(e) => setPersonalNewsRestriction(e.target.checked)}
                        className="sr-only peer"
                      />
                      <div className="w-11 h-6 bg-zinc-200 peer-focus:outline-none rounded-full peer dark:bg-zinc-800 peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-zinc-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-zinc-950 dark:peer-checked:bg-white dark:peer-checked:after:bg-zinc-950"></div>
                    </label>
                  </div>

                  {personalNewsRestriction && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-3 border-t border-zinc-200/60 dark:border-zinc-800/60 animate-fade-in">
                      <div className="space-y-1.5">
                        <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">Before news (minutes)</label>
                        <input
                          type="number"
                          min={0}
                          max={1440}
                          value={personalNewsBufferBefore}
                          onChange={(e) => setPersonalNewsBufferBefore(e.target.value)}
                          placeholder="30"
                          className="w-full bg-white dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-900 rounded-xl px-3 py-2.5 text-xs text-zinc-800 dark:text-white focus:outline-none focus:border-zinc-400"
                        />
                      </div>
                      <div className="space-y-1.5">
                        <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">After news (minutes)</label>
                        <input
                          type="number"
                          min={0}
                          max={1440}
                          value={personalNewsBufferAfter}
                          onChange={(e) => setPersonalNewsBufferAfter(e.target.value)}
                          placeholder="30"
                          className="w-full bg-white dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-900 rounded-xl px-3 py-2.5 text-xs text-zinc-800 dark:text-white focus:outline-none focus:border-zinc-400"
                        />
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {accountType === 'prop' && (
            <div className="space-y-6 pt-2 animate-fade-in">
              <div className="p-4 rounded-2xl bg-amber-50 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-900/40 flex gap-3">
                <AlertTriangle className="w-5 h-5 text-amber-600 dark:text-amber-500 shrink-0" />
                <div className="space-y-1">
                  <p className="text-[11px] font-bold text-amber-800 dark:text-amber-400 uppercase tracking-wide">Prop Firm Rule Synchronization</p>
                  <p className="text-[10px] text-amber-700/80 dark:text-amber-500/80 leading-relaxed">
                    Configure your firm&apos;s rules exactly as they appear in your agreement. Gaks AI enforces Maximum Daily Loss as an absolute safety ceiling while trading strictly within a lower Adaptive AI Daily Risk Budget.
                  </p>
                </div>
              </div>

              {/* Live Prop Firm Risk & Account-Wide Drawdown Monitor */}
              <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950/50 p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-100 dark:border-zinc-800/80 pb-3">
                  <div className="space-y-1">
                    <h3 className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                      Prop Firm Risk &amp; Drawdown Monitor
                    </h3>
                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-zinc-500 dark:text-zinc-400">
                      <span>{propRiskSnapshot?.firmName || propFirmName || 'Prop Account'}</span>
                      <span aria-hidden="true">·</span>
                      <span>{propRiskSnapshot?.drawdownType || propFirmDrawdownType} Drawdown</span>
                      <span aria-hidden="true">·</span>
                      <span>{propRiskSnapshot?.drawdownCalculationBasis || propFirmDrawdownCalcBasis} Basis</span>
                      {propRiskSnapshot?.tradingDayKey && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="tabular-nums">Day {propRiskSnapshot.tradingDayKey}</span>
                        </>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-3">
                    {propRiskSnapshot && (
                      <span
                        className={`text-xs font-semibold tracking-wide ${
                          propRiskSnapshot.currentRiskMode === 'PAUSED'
                            ? 'text-rose-600 dark:text-rose-400'
                            : propRiskSnapshot.currentRiskMode === 'CAUTIOUS' || propRiskSnapshot.currentRiskMode === 'REDUCED'
                            ? 'text-amber-600 dark:text-amber-400'
                            : 'text-emerald-600 dark:text-emerald-400'
                        }`}
                      >
                        Risk mode: {propRiskSnapshot.currentRiskMode}
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => void fetchPropFirmRiskSnapshot()}
                      disabled={propRiskLoading}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-800 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-900 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${propRiskLoading ? 'animate-spin' : ''}`} />
                      <span>Refresh</span>
                    </button>
                  </div>
                </div>

                {propRiskLoading && !propRiskSnapshot ? (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 py-2">
                    <div className="h-20 rounded-xl bg-zinc-100 dark:bg-zinc-900 animate-pulse" />
                    <div className="h-20 rounded-xl bg-zinc-100 dark:bg-zinc-900 animate-pulse" />
                    <div className="h-20 rounded-xl bg-zinc-100 dark:bg-zinc-900 animate-pulse" />
                  </div>
                ) : propRiskError ? (
                  <div className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-900/50 text-xs text-rose-700 dark:text-rose-300 flex items-center justify-between gap-3 shadow-tint-risk">
                    <span><strong className="font-bold mr-1">Error:</strong>{propRiskError}</span>
                    <button
                      type="button"
                      onClick={() => void fetchPropFirmRiskSnapshot()}
                      className="text-xs font-semibold underline whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      Retry
                    </button>
                  </div>
                ) : !propRiskSnapshot ? (
                  <p className="text-xs text-zinc-500 dark:text-zinc-400">
                    Save your Prop Firm configuration below to initialize live account-wide drawdown, safety ceiling, and adaptive daily AI risk budget tracking.
                  </p>
                ) : (
                  <div className="space-y-4">
                    {propRiskSnapshot.permanentDrawdownLocked && (
                      <div className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900/60 text-xs text-rose-700 dark:text-rose-300 space-y-1 shadow-tint-risk">
                        <p className="font-semibold">Critical: Permanent Drawdown Breach Lock Active</p>
                        <p>{propRiskSnapshot.permanentLockReason || 'Overall Prop Firm maximum drawdown limit was breached. Automated entries remain permanently locked.'}</p>
                      </div>
                    )}

                    <div className="grid grid-cols-1 md:grid-cols-3 divide-y md:divide-y-0 md:divide-x divide-zinc-100 dark:divide-zinc-800/80 border border-zinc-100 dark:border-zinc-800/80 rounded-xl">
                      {/* Column 1: Hard Daily Safety Ceiling */}
                      <div className="p-3.5 space-y-2.5">
                        <p className="text-[11px] font-semibold text-zinc-500 dark:text-zinc-400">
                          Daily Safety Ceiling (Hard Cap)
                        </p>
                        <div className="flex items-baseline justify-between text-xs">
                          <span className="text-zinc-500 dark:text-zinc-400">Maximum daily loss</span>
                          <span className="font-mono tabular-nums font-semibold text-zinc-900 dark:text-zinc-100">
                            {formatUsdMetric(propRiskSnapshot.maximumDailyLoss)}
                          </span>
                        </div>
                        <div className="flex items-baseline justify-between text-xs">
                          <span className="text-zinc-500 dark:text-zinc-400">Actual daily loss</span>
                          <span className="font-mono tabular-nums font-semibold text-zinc-900 dark:text-zinc-100">
                            {formatUsdMetric(propRiskSnapshot.actualDailyLoss)}
                          </span>
                        </div>
                        <div className="flex items-baseline justify-between text-xs">
                          <span className="text-zinc-500 dark:text-zinc-400">Remaining daily allowance</span>
                          <span className="font-mono tabular-nums font-semibold text-emerald-600 dark:text-emerald-400">
                            {formatUsdMetric(propRiskSnapshot.remainingDailyAllowance)}
                          </span>
                        </div>
                      </div>

                      {/* Column 2: Adaptive AI Daily Risk Budget */}
                      <div className="p-3.5 space-y-2.5">
                        <p className="text-[11px] font-semibold text-zinc-500 dark:text-zinc-400">
                          Adaptive AI Daily Trading Budget
                        </p>
                        <div className="flex items-baseline justify-between text-xs">
                          <span className="text-zinc-500 dark:text-zinc-400">Adaptive AI daily risk budget</span>
                          <span className="font-mono tabular-nums font-semibold text-zinc-900 dark:text-zinc-100">
                            {formatUsdMetric(propRiskSnapshot.adaptiveDailyRiskBudget)}{' '}
                            <span className="text-[10px] text-zinc-500">({propRiskSnapshot.adaptiveBudgetPct.toFixed(2)}%)</span>
                          </span>
                        </div>
                        <div className="flex items-baseline justify-between text-xs">
                          <span className="text-zinc-500 dark:text-zinc-400">Used adaptive risk budget</span>
                          <span className="font-mono tabular-nums font-semibold text-zinc-900 dark:text-zinc-100">
                            {formatUsdMetric(propRiskSnapshot.usedAdaptiveRiskBudget)}
                          </span>
                        </div>
                        <div className="flex items-baseline justify-between text-xs">
                          <span className="text-zinc-500 dark:text-zinc-400">Remaining adaptive budget</span>
                          <span className="font-mono tabular-nums font-semibold text-zinc-900 dark:text-zinc-100">
                            {formatUsdMetric(propRiskSnapshot.remainingAdaptiveBudget)}
                          </span>
                        </div>
                      </div>

                      {/* Column 3: Account-Wide Overall Drawdown */}
                      <div className="p-3.5 space-y-2.5">
                        <p className="text-[11px] font-semibold text-zinc-500 dark:text-zinc-400">
                          Account-Wide Overall Drawdown
                        </p>
                        <div className="flex items-baseline justify-between text-xs">
                          <span className="text-zinc-500 dark:text-zinc-400">Maximum overall drawdown</span>
                          <span className="font-mono tabular-nums font-semibold text-zinc-900 dark:text-zinc-100">
                            {formatUsdMetric(propRiskSnapshot.maximumOverallDrawdown)}
                          </span>
                        </div>
                        <div className="flex items-baseline justify-between text-xs">
                          <span className="text-zinc-500 dark:text-zinc-400">Current overall drawdown</span>
                          <span className="font-mono tabular-nums font-semibold text-zinc-900 dark:text-zinc-100">
                            {formatUsdMetric(propRiskSnapshot.currentOverallDrawdown)}
                          </span>
                        </div>
                        <div className="flex items-baseline justify-between text-xs">
                          <span className="text-zinc-500 dark:text-zinc-400">Remaining overall drawdown</span>
                          <span className="font-mono tabular-nums font-semibold text-emerald-600 dark:text-emerald-400">
                            {formatUsdMetric(propRiskSnapshot.remainingOverallDrawdown)}
                          </span>
                        </div>
                      </div>
                    </div>

                    <div className="space-y-1.5 text-xs text-zinc-600 dark:text-zinc-300">
                      <p>
                        <span className="font-semibold text-zinc-800 dark:text-zinc-100">Risk mode explanation:</span>{' '}
                        {propRiskSnapshot.riskModeReason}
                      </p>
                      <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                        Maximum daily loss ({formatUsdMetric(propRiskSnapshot.maximumDailyLoss)}) is an absolute safety ceiling and is never targeted as a daily trading risk quota.
                        {propRiskSnapshot.drawdownType === 'TRAILING' && (
                          <span className="ml-1 tabular-nums">
                            Trailing high watermark: {formatUsdMetric(propRiskSnapshot.drawdownCalculationBasis === 'EQUITY' ? propRiskSnapshot.highWatermarkEquity : propRiskSnapshot.highWatermarkBalance)}.
                          </span>
                        )}
                      </p>
                      {propRiskSnapshot.circuitPausedWatchers && propRiskSnapshot.circuitPausedWatchers.length > 0 && (
                        <p className="text-[11px] text-amber-700 dark:text-amber-400">
                          Paused by consecutive-loss circuit breaker:{' '}
                          {propRiskSnapshot.circuitPausedWatchers
                            .map((w) => `${w.pair || w.watcherId} (${w.consecutiveLosses}/${w.pauseThreshold} losses)`)
                            .join(', ')}{' '}
                          — requires both a fresh valid setup and passing risk reassessment.
                        </p>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {/* Account Section */}
              <div className="space-y-3">
                <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-400">Account</h3>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">Firm Name *</label>
                    <input
                      type="text"
                      value={propFirmName}
                      onChange={(e) => setPropFirmName(e.target.value)}
                      placeholder="e.g. FTMO, MyFundedFX"
                      className="w-full bg-white dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-900 rounded-xl px-3 py-2.5 text-xs text-zinc-800 dark:text-white focus:outline-none focus:border-zinc-400"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">Account Phase *</label>
                    <input
                      type="text"
                      value={propFirmAccountPhase}
                      onChange={(e) => setPropFirmAccountPhase(e.target.value)}
                      placeholder="e.g. Phase 1, Funded"
                      className="w-full bg-white dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-900 rounded-xl px-3 py-2.5 text-xs text-zinc-800 dark:text-white focus:outline-none focus:border-zinc-400"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">Account Size ($) *</label>
                    <input
                      type="text"
                      value={propFirmAccountSize}
                      onChange={(e) => setPropFirmAccountSize(e.target.value)}
                      placeholder="100000"
                      className="w-full bg-white dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-900 rounded-xl px-3 py-2.5 text-xs text-zinc-800 dark:text-white focus:outline-none focus:border-zinc-400"
                    />
                  </div>
                </div>
              </div>

              {/* Profit Target Section */}
              <div className="space-y-3">
                <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-400">Profit Target</h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">Profit Target Value</label>
                    <input
                      type="text"
                      value={propFirmProfitTarget}
                      onChange={(e) => setPropFirmProfitTarget(e.target.value)}
                      placeholder="8"
                      className="w-full bg-white dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-900 rounded-xl px-3 py-2.5 text-xs text-zinc-800 dark:text-white focus:outline-none focus:border-zinc-400"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">Profit Target Type</label>
                    <select
                      value={propFirmProfitTargetType}
                      onChange={(e) => setPropFirmProfitTargetType(e.target.value as any)}
                      className="w-full bg-white dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-900 rounded-xl px-3 py-2.5 text-xs text-zinc-800 dark:text-white focus:outline-none focus:border-zinc-400"
                    >
                      <option value="PERCENTAGE">PERCENTAGE (%)</option>
                      <option value="AMOUNT">AMOUNT ($)</option>
                    </select>
                  </div>
                </div>
              </div>

              {/* Daily Loss Section */}
              <div className="space-y-3">
                <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-400">Daily Loss</h3>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">Daily Loss Limit *</label>
                    <input
                      type="text"
                      value={propFirmDailyLossLimit}
                      onChange={(e) => setPropFirmDailyLossLimit(e.target.value)}
                      placeholder="5"
                      className="w-full bg-white dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-900 rounded-xl px-3 py-2.5 text-xs text-zinc-800 dark:text-white focus:outline-none focus:border-zinc-400"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">Limit Type</label>
                    <select
                      value={propFirmDailyLossLimitType}
                      onChange={(e) => setPropFirmDailyLossLimitType(e.target.value as any)}
                      className="w-full bg-white dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-900 rounded-xl px-3 py-2.5 text-xs text-zinc-800 dark:text-white focus:outline-none focus:border-zinc-400"
                    >
                      <option value="PERCENTAGE">PERCENTAGE (%)</option>
                      <option value="AMOUNT">AMOUNT ($)</option>
                    </select>
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">Calculation Basis</label>
                    <select
                      value={propFirmDailyLossCalcBasis}
                      onChange={(e) => setPropFirmDailyLossCalcBasis(e.target.value as any)}
                      className="w-full bg-white dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-900 rounded-xl px-3 py-2.5 text-xs text-zinc-800 dark:text-white focus:outline-none focus:border-zinc-400"
                    >
                      <option value="BALANCE">BALANCE</option>
                      <option value="EQUITY">EQUITY</option>
                    </select>
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">Daily Reset Time</label>
                    <input
                      type="text"
                      value={propFirmDailyResetTime}
                      onChange={(e) => setPropFirmDailyResetTime(e.target.value)}
                      placeholder="00:00"
                      className="w-full bg-white dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-900 rounded-xl px-3 py-2.5 text-xs text-zinc-800 dark:text-white focus:outline-none focus:border-zinc-400"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">Reset Timezone</label>
                    <input
                      type="text"
                      value={propFirmDailyResetTimezone}
                      onChange={(e) => setPropFirmDailyResetTimezone(e.target.value)}
                      placeholder="UTC"
                      className="w-full bg-white dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-900 rounded-xl px-3 py-2.5 text-xs text-zinc-800 dark:text-white focus:outline-none focus:border-zinc-400"
                    />
                  </div>
                </div>
              </div>

              {/* Drawdown Section */}
              <div className="space-y-3">
                <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-400">Drawdown</h3>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">Maximum Drawdown *</label>
                    <input
                      type="text"
                      value={propFirmMaxDrawdown}
                      onChange={(e) => setPropFirmMaxDrawdown(e.target.value)}
                      placeholder="10"
                      className="w-full bg-white dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-900 rounded-xl px-3 py-2.5 text-xs text-zinc-800 dark:text-white focus:outline-none focus:border-zinc-400"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">Drawdown Type</label>
                    <select
                      value={propFirmDrawdownType}
                      onChange={(e) => setPropFirmDrawdownType(e.target.value as any)}
                      className="w-full bg-white dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-900 rounded-xl px-3 py-2.5 text-xs text-zinc-800 dark:text-white focus:outline-none focus:border-zinc-400"
                    >
                      <option value="STATIC">STATIC</option>
                      <option value="TRAILING">TRAILING</option>
                    </select>
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">Calculation Basis</label>
                    <select
                      value={propFirmDrawdownCalcBasis}
                      onChange={(e) => setPropFirmDrawdownCalcBasis(e.target.value as any)}
                      className="w-full bg-white dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-900 rounded-xl px-3 py-2.5 text-xs text-zinc-800 dark:text-white focus:outline-none focus:border-zinc-400"
                    >
                      <option value="BALANCE">BALANCE</option>
                      <option value="EQUITY">EQUITY</option>
                    </select>
                  </div>
                </div>
              </div>

              {/* Risk Section */}
              <div className="space-y-3">
                <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-400">Risk</h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">Risk Per Trade *</label>
                    <input
                      type="text"
                      value={propFirmRiskPerTrade}
                      onChange={(e) => setPropFirmRiskPerTrade(e.target.value)}
                      placeholder="1"
                      className="w-full bg-white dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-900 rounded-xl px-3 py-2.5 text-xs text-zinc-800 dark:text-white focus:outline-none focus:border-zinc-400"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">Risk Type</label>
                    <select
                      value={propFirmRiskPerTradeType}
                      onChange={(e) => setPropFirmRiskPerTradeType(e.target.value as any)}
                      className="w-full bg-white dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-900 rounded-xl px-3 py-2.5 text-xs text-zinc-800 dark:text-white focus:outline-none focus:border-zinc-400"
                    >
                      <option value="PERCENTAGE">PERCENTAGE (%)</option>
                      <option value="AMOUNT">AMOUNT ($)</option>
                    </select>
                  </div>
                </div>
              </div>

              {/* Adaptive AI Risk Budget & Consecutive-Loss Circuit Breaker */}
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-400">Adaptive AI Risk Budget &amp; Circuit Breaker</h3>
                    <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                      Keeps AI daily risk well below your Maximum Daily Loss ceiling and pauses streaks automatically.
                    </p>
                  </div>
                  <label className="flex items-center gap-2 text-xs font-semibold text-zinc-700 dark:text-zinc-300 cursor-pointer shrink-0">
                    <input
                      type="checkbox"
                      checked={propFirmAdaptiveRiskEnabled}
                      onChange={(e) => setPropFirmAdaptiveRiskEnabled?.(e.target.checked)}
                      className="w-4 h-4 rounded border-zinc-300 text-zinc-900 focus:ring-0 cursor-pointer"
                    />
                    <span>Enable Adaptive Scaling</span>
                  </label>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">Normal Daily Budget (%)</label>
                    <input
                      type="number"
                      step="0.1"
                      min="0.1"
                      max="100"
                      value={propFirmNormalBudgetPct}
                      onChange={(e) => setPropFirmNormalBudgetPct?.(e.target.value)}
                      placeholder="1"
                      className="w-full bg-white dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-900 rounded-xl px-3 py-2.5 text-xs tabular-nums text-zinc-800 dark:text-white focus:outline-none focus:border-zinc-400"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">Strong Setup Budget (%)</label>
                    <input
                      type="number"
                      step="0.1"
                      min="0.1"
                      max="100"
                      value={propFirmStrongBudgetPct}
                      onChange={(e) => setPropFirmStrongBudgetPct?.(e.target.value)}
                      placeholder="2"
                      className="w-full bg-white dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-900 rounded-xl px-3 py-2.5 text-xs tabular-nums text-zinc-800 dark:text-white focus:outline-none focus:border-zinc-400"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">Cautious Budget (%)</label>
                    <input
                      type="number"
                      step="0.1"
                      min="0.1"
                      max="100"
                      value={propFirmCautiousBudgetPct}
                      onChange={(e) => setPropFirmCautiousBudgetPct?.(e.target.value)}
                      placeholder="0.5"
                      className="w-full bg-white dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-900 rounded-xl px-3 py-2.5 text-xs tabular-nums text-zinc-800 dark:text-white focus:outline-none focus:border-zinc-400"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">Loss Pause Threshold</label>
                    <input
                      type="number"
                      step="1"
                      min="1"
                      max="10"
                      value={propFirmConsecutiveLossThreshold}
                      onChange={(e) => setPropFirmConsecutiveLossThreshold?.(e.target.value)}
                      placeholder="2"
                      className="w-full bg-white dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-900 rounded-xl px-3 py-2.5 text-xs tabular-nums text-zinc-800 dark:text-white focus:outline-none focus:border-zinc-400"
                    />
                  </div>
                </div>
              </div>

              {/* Trading Limits */}
              <div className="space-y-3">
                <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-400">Trading Limits</h3>
                <div className="grid grid-cols-1 sm:grid-cols-1 gap-3">
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">Maximum Trades Per Day (blank for unlimited)</label>
                    <input
                      type="number"
                      value={propFirmMaxTradesPerDay}
                      onChange={(e) => setPropFirmMaxTradesPerDay(e.target.value)}
                      placeholder="e.g. 3"
                      className="w-full bg-white dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-900 rounded-xl px-3 py-2.5 text-xs text-zinc-800 dark:text-white focus:outline-none focus:border-zinc-400"
                    />
                  </div>
                </div>
              </div>

              {/* News Restriction */}
              <div className="space-y-3">
                <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-400">News Restriction</h3>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-center">
                  <div className="space-y-1.5 flex items-center gap-3 pt-4">
                    <input
                      type="checkbox"
                      id="newsRest"
                      checked={propFirmNewsRestriction}
                      onChange={(e) => setPropFirmNewsRestriction(e.target.checked)}
                      className="w-4 h-4 rounded border-zinc-300 text-zinc-900 focus:ring-0 cursor-pointer"
                    />
                    <label htmlFor="newsRest" className="text-xs font-bold text-zinc-700 dark:text-zinc-300 cursor-pointer">Enable News Restriction</label>
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">Mins Before News</label>
                    <input
                      type="number"
                      value={propFirmNewsBufferBefore}
                      onChange={(e) => setPropFirmNewsBufferBefore(e.target.value)}
                      className="w-full bg-white dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-900 rounded-xl px-3 py-2.5 text-xs text-zinc-800 dark:text-white focus:outline-none focus:border-zinc-400"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">Mins After News</label>
                    <input
                      type="number"
                      value={propFirmNewsBufferAfter}
                      onChange={(e) => setPropFirmNewsBufferAfter(e.target.value)}
                      className="w-full bg-white dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-900 rounded-xl px-3 py-2.5 text-xs text-zinc-800 dark:text-white focus:outline-none focus:border-zinc-400"
                    />
                  </div>
                </div>
              </div>
            </div>
          )}

          {accountType && (
            <div className="space-y-8 pt-4 border-t border-zinc-100 dark:border-zinc-900 animate-fade-in">
              {/* Position Sizing Mode Selection */}
              <div className="space-y-2.5">
                <label className="text-[11px] font-bold uppercase tracking-wider text-zinc-500">Position Size Mode</label>
                <div className="grid grid-cols-2 gap-3">
                  <button
                    type="button"
                    onClick={() => setPositionMode('AUTO_RISK')}
                    className={`p-3 rounded-2xl border text-center transition-all cursor-pointer text-xs font-bold ${
                      positionMode === 'AUTO_RISK'
                        ? 'bg-zinc-950 dark:bg-zinc-100 text-white dark:text-zinc-900 border-zinc-950 dark:border-zinc-100 shadow-sm'
                        : 'bg-white dark:bg-zinc-950/40 border-zinc-200 dark:border-zinc-900 text-zinc-500 hover:border-zinc-400 dark:hover:border-zinc-800'
                    }`}
                  >
                    Auto Risk (%)
                  </button>
                  <button
                    type="button"
                    onClick={() => setPositionMode('FIXED_LOT')}
                    className={`p-3 rounded-2xl border text-center transition-all cursor-pointer text-xs font-bold ${
                      positionMode === 'FIXED_LOT'
                        ? 'bg-zinc-950 dark:bg-zinc-100 text-white dark:text-zinc-900 border-zinc-950 dark:border-zinc-100 shadow-sm'
                        : 'bg-white dark:bg-zinc-950/40 border-zinc-200 dark:border-zinc-900 text-zinc-500 hover:border-zinc-400 dark:hover:border-zinc-800'
                    }`}
                  >
                    Fixed Lot
                  </button>
                </div>
                
                {positionMode === 'FIXED_LOT' && (
                  <div className="space-y-1.5 mt-2 animate-fade-in">
                    <label className="text-[11px] font-semibold text-zinc-600 dark:text-zinc-400">Fixed Lot Size</label>
                    <input
                      type="text"
                      value={fixedLotSize}
                      onChange={(e) => setFixedLotSize(e.target.value)}
                      placeholder="e.g. 0.05 or 0.20"
                      className="w-full bg-white dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-900 focus:border-zinc-400 dark:focus:border-zinc-700 rounded-2xl px-4 py-2.5 text-xs font-semibold text-zinc-800 dark:text-white focus:outline-none shadow-sm transition-colors"
                    />
                  </div>
                )}
              </div>

              {/* Risk : Reward Ratio Input */}
              <div className="space-y-2">
                <label className="text-[11px] font-bold uppercase tracking-wider text-zinc-500">Risk : Reward Ratio</label>
                <input
                  type="text"
                  value={riskReward}
                  onChange={(e) => setRiskReward(e.target.value)}
                  placeholder="e.g. 1:2 or 1:3"
                  className="w-full bg-white dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-900 focus:border-zinc-400 dark:focus:border-zinc-700 rounded-2xl px-4 py-3 text-xs font-semibold text-zinc-800 dark:text-white focus:outline-none shadow-sm transition-colors"
                />
              </div>

              {/* High Spread Protection */}
              <div className="space-y-3">
                <div className="flex items-baseline justify-between gap-2">
                  <label className="text-[11px] font-bold uppercase tracking-wider text-zinc-500">
                    Spread Protection
                  </label>
                  <span className="text-[11px] font-semibold tabular-nums text-zinc-600 dark:text-zinc-300">
                    {highSpreadProtectionEnabled
                      ? `Limit: ${formattedDefaultSpread} pips${symbolOverrideEntries.length > 0 ? ` · ${symbolOverrideEntries.length} pair override${symbolOverrideEntries.length === 1 ? '' : 's'}` : ''}`
                      : 'Disabled'}
                  </span>
                </div>

                <div className="p-4 rounded-2xl bg-zinc-50 dark:bg-zinc-900/40 border border-zinc-200 dark:border-zinc-800 space-y-4">
                  <div className="flex items-center justify-between">
                    <div className="space-y-0.5 pr-4">
                      <label htmlFor="highSpreadToggle" className="text-xs font-bold text-zinc-800 dark:text-zinc-200 cursor-pointer">
                        Don&apos;t Trade During High Spread
                      </label>
                      <p className="text-[10px] text-zinc-500 leading-relaxed">
                        Block new trade entries when live ask-bid spread exceeds your threshold. Zone discovery and market monitoring remain active.
                      </p>
                    </div>
                    <label className="relative inline-flex items-center cursor-pointer shrink-0">
                      <input
                        type="checkbox"
                        id="highSpreadToggle"
                        checked={highSpreadProtectionEnabled}
                        onChange={(e) => setHighSpreadProtectionEnabled(e.target.checked)}
                        className="sr-only peer"
                      />
                      <div className="w-11 h-6 bg-zinc-200 peer-focus:outline-none rounded-full peer dark:bg-zinc-800 peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-zinc-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-zinc-950 dark:peer-checked:bg-white dark:peer-checked:after:bg-zinc-950"></div>
                    </label>
                  </div>

                  {highSpreadProtectionEnabled && (
                    <div className="space-y-4 pt-3 border-t border-zinc-200/60 dark:border-zinc-800/60 animate-fade-in">
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between">
                          <label htmlFor="maxSpreadInput" className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">
                            Default Maximum Allowed Spread
                          </label>
                          <span className="text-[11px] font-semibold tabular-nums text-zinc-700 dark:text-zinc-300">
                            {formattedDefaultSpread} pips
                          </span>
                        </div>
                        <div className="relative">
                          <input
                            id="maxSpreadInput"
                            type="number"
                            step="0.1"
                            min="0.1"
                            max={MAX_SPREAD_THRESHOLD}
                            value={maxSpreadPips}
                            onChange={(e) => setMaxSpreadPips(e.target.value)}
                            placeholder="2.0"
                            className="w-full bg-white dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-900 rounded-xl pl-3 pr-14 py-2.5 text-xs font-semibold tabular-nums text-zinc-800 dark:text-white focus:outline-none focus:border-zinc-400"
                          />
                          <span className="absolute right-3 top-1/2 -translate-y-1/2 text-[10px] font-bold uppercase tracking-wider text-zinc-400">
                            pips / pts
                          </span>
                        </div>
                        <p className="text-[10px] text-zinc-500">
                          Standard FX pairs use 0.0001 per pip; JPY pairs &amp; Metals use 0.01 per pip; Indices &amp; Crypto use instrument points.
                        </p>
                      </div>

                      {/* Symbol-Specific Spread Thresholds */}
                      <div className="space-y-2.5 pt-2 border-t border-zinc-200/50 dark:border-zinc-800/50">
                        <div className="flex items-center justify-between">
                          <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">
                            Symbol-Specific Thresholds (Optional)
                          </label>
                          <span className="text-[10px] text-zinc-400 tabular-nums">
                            {symbolOverrideEntries.length} configured
                          </span>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
                          <div className="sm:col-span-5">
                            <input
                              type="text"
                              list="spreadSymbolPresets"
                              value={newSpreadSymbol}
                              onChange={(e) => {
                                setNewSpreadSymbol(e.target.value.toUpperCase());
                                setSpreadLimitError(null);
                              }}
                              placeholder="EURUSD, XAUUSD, NAS100"
                              className="w-full bg-white dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-900 rounded-xl px-3 py-2 text-xs font-semibold uppercase text-zinc-800 dark:text-white focus:outline-none focus:border-zinc-400"
                            />
                            <datalist id="spreadSymbolPresets">
                              {COMMON_SPREAD_SYMBOL_PRESETS.map(sym => (
                                <option key={sym} value={sym} />
                              ))}
                            </datalist>
                          </div>

                          <div className="sm:col-span-4 relative">
                            <input
                              type="number"
                              step="0.1"
                              min="0.1"
                              max={MAX_SPREAD_THRESHOLD}
                              value={newSpreadLimit}
                              onChange={(e) => {
                                setNewSpreadLimit(e.target.value);
                                setSpreadLimitError(null);
                              }}
                              placeholder={selectedPresetSpec ? formatSpreadNumber(selectedPresetSpec.recommendedDefaultMax) : '2.0'}
                              className="w-full bg-white dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-900 rounded-xl pl-3 pr-10 py-2 text-xs font-semibold tabular-nums text-zinc-800 dark:text-white focus:outline-none focus:border-zinc-400"
                            />
                            <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[10px] font-semibold text-zinc-400">
                              {selectedPresetSpec?.unitLabel || 'pips'}
                            </span>
                          </div>

                          <button
                            type="button"
                            onClick={handleAddSymbolSpreadLimit}
                            className="sm:col-span-3 flex items-center justify-center gap-1 bg-zinc-950 dark:bg-white text-white dark:text-zinc-950 rounded-xl px-3 py-2 text-[11px] font-semibold hover:bg-zinc-800 dark:hover:bg-zinc-200 transition-colors cursor-pointer"
                          >
                            <Plus className="w-3.5 h-3.5" />
                            <span>Add</span>
                          </button>
                        </div>

                        {spreadLimitError && (
                          <p className="text-[10px] text-rose-500 font-medium">Error: {spreadLimitError}</p>
                        )}

                        {symbolOverrideEntries.length > 0 && (
                          <div className="space-y-1.5 pt-1">
                            {symbolOverrideEntries.map(([sym, limitVal]) => {
                              const spec = tryGetSpreadUnitSpec(sym);
                              return (
                                <div
                                  key={sym}
                                  className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-white dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-800"
                                >
                                  <div className="flex items-center gap-2 min-w-0">
                                    <span className="text-xs font-bold font-mono text-zinc-800 dark:text-zinc-200">{sym}</span>
                                    <span className="text-[10px] text-zinc-400 uppercase">{(spec?.category || 'CUSTOM').replace('_', ' ')}</span>
                                  </div>
                                  <div className="flex items-center gap-2 shrink-0">
                                    <div className="relative w-24">
                                      <input
                                        type="number"
                                        step="0.1"
                                        min="0.1"
                                        max={MAX_SPREAD_THRESHOLD}
                                        value={limitVal}
                                        onChange={(e) => handleUpdateSymbolSpreadLimit(sym, e.target.value)}
                                        aria-label={`Max spread for ${sym}`}
                                        className="w-full bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-lg pl-2 pr-8 py-1 text-xs font-semibold font-mono tabular-nums text-zinc-800 dark:text-white focus:outline-none focus:border-zinc-400"
                                      />
                                      <span className="absolute right-2 top-1/2 -translate-y-1/2 text-[10px] text-zinc-400">
                                        {spec?.unitLabel || 'pips'}
                                      </span>
                                    </div>
                                    <button
                                      type="button"
                                      onClick={() => handleRemoveSymbolSpreadLimit(sym)}
                                      aria-label={`Remove ${sym} spread limit`}
                                      className="p-1.5 text-zinc-400 hover:text-rose-500 transition-colors cursor-pointer"
                                    >
                                      <Trash2 className="w-3.5 h-3.5" />
                                    </button>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* Zone Boundary Calculation Mode */}
              <div className="space-y-2.5">
                <div className="flex items-baseline justify-between gap-2">
                  <label className="text-[11px] font-bold uppercase tracking-wider text-zinc-500">
                    Zone Boundary Calculation
                  </label>
                  <span className="text-[11px] font-semibold text-zinc-600 dark:text-zinc-300">
                    {zoneBoundaryMode === 'FULL_CANDLE' ? 'Full Candle (High–Low)' : 'Body to Extreme Wick'}
                  </span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  {ZONE_BOUNDARY_MODE_OPTIONS.map((opt) => {
                    const isSelected = zoneBoundaryMode === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => setZoneBoundaryMode?.(opt.value)}
                        className={`btn-wrap p-3.5 rounded-2xl border text-left transition-colors cursor-pointer ${
                          isSelected
                            ? 'bg-zinc-950 dark:bg-zinc-100 text-white dark:text-zinc-900 border-zinc-950 dark:border-zinc-100 shadow-sm'
                            : 'bg-white dark:bg-zinc-950/40 border-zinc-200 dark:border-zinc-900 text-zinc-600 dark:text-zinc-400 hover:border-zinc-400 dark:hover:border-zinc-800'
                        }`}
                      >
                        <div className="text-xs font-bold">{opt.label}</div>
                        <p className={`text-[10px] mt-1 leading-relaxed ${isSelected ? 'text-zinc-300 dark:text-zinc-600' : 'text-zinc-500'}`}>
                          {opt.description}
                        </p>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Preferred Session */}
              <div className="space-y-2.5">
                <label className="text-[11px] font-bold uppercase tracking-wider text-zinc-500">Preferred Session</label>
                <div className="flex flex-wrap gap-2">
                  {['London', 'New York', 'Tokyo', 'Sydney'].map(session => {
                    const isChecked = preferredSessions.includes(session);
                    return (
                      <button
                        key={session}
                        onClick={() => toggleSession(session)}
                        className={`px-4 py-2 rounded-full text-xs font-semibold border flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap ${
                          isChecked
                            ? 'bg-zinc-950 dark:bg-zinc-100/5 text-white dark:text-white border-zinc-950 dark:border-zinc-300 shadow-sm'
                            : 'bg-white dark:bg-zinc-950/40 text-zinc-500 border-zinc-200 dark:border-zinc-900 hover:border-zinc-400 dark:hover:border-zinc-800'
                        }`}
                      >
                        {isChecked && <Check className="w-3 h-3 text-white stroke-[3] shrink-0" />}
                        <span>{session}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Preferred Timeframes */}
              <div className="space-y-2.5">
                <label className="text-[11px] font-bold uppercase tracking-wider text-zinc-500">Preferred Timeframes</label>
                <div className="flex flex-wrap gap-2">
                  {['M1', 'M5', 'M15', 'M30', 'H1', 'H4', 'Daily'].map(tf => {
                    const isChecked = preferredTimeframes.includes(tf);
                    return (
                      <button
                        key={tf}
                        onClick={() => toggleTimeframe(tf)}
                        className={`w-11 h-11 rounded-full text-xs font-semibold border flex items-center justify-center transition-colors cursor-pointer whitespace-nowrap ${
                          isChecked
                            ? 'bg-zinc-950 dark:bg-zinc-100/5 text-white dark:text-white border-zinc-950 dark:border-zinc-300 shadow-sm'
                            : 'bg-white dark:bg-zinc-950/40 text-zinc-500 border-zinc-200 dark:border-zinc-900 hover:border-zinc-400 dark:hover:border-zinc-800'
                        }`}
                      >
                        {tf}
                      </button>
                    );
                  })}
                </div>
              </div>

              {prefsSaveStatus && (
                <div
                  role="status"
                  aria-live="polite"
                  className={`mt-4 px-4 py-3 rounded-2xl border text-xs font-medium flex items-start gap-2 ${
                    prefsSaveStatus.type === 'success'
                      ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-900/60 text-emerald-700 dark:text-emerald-300 shadow-tint-profit'
                      : 'bg-rose-50 dark:bg-rose-950/30 border-rose-200 dark:border-rose-900/60 text-rose-700 dark:text-rose-300 shadow-tint-risk'
                  }`}
                >
                  {prefsSaveStatus.type === 'success' ? (
                    <Check className="w-4 h-4 shrink-0 mt-0.5 stroke-[2.5]" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  )}
                  <span>
                    <strong className="font-bold mr-1">
                      {prefsSaveStatus.type === 'success' ? 'Confirmed:' : 'Error:'}
                    </strong>
                    {prefsSaveStatus.message}
                  </span>
                </div>
              )}

              {/* Save Preferences Trigger */}
              <button
                type="button"
                disabled={!isPrefsDirty || isSavingPrefs}
                onClick={savePreferences}
                className={`w-full flex items-center justify-center gap-2 px-5 py-3 rounded-full transition-colors shadow-md mt-4 whitespace-nowrap ${
                  isSavingPrefs
                    ? 'bg-zinc-900 dark:bg-zinc-200 text-white dark:text-zinc-900 cursor-wait opacity-90'
                    : isPrefsDirty
                    ? 'bg-zinc-950 dark:bg-white text-white dark:text-zinc-950 hover:bg-zinc-800 dark:hover:bg-zinc-200 cursor-pointer'
                    : 'bg-zinc-200 dark:bg-zinc-800 text-zinc-400 dark:text-zinc-500 cursor-not-allowed opacity-70'
                }`}
              >
                {isSavingPrefs ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin text-white dark:text-zinc-900 shrink-0" />
                    <span>Saving...</span>
                  </>
                ) : (
                  <>
                    <Check className={`w-3.5 h-3.5 stroke-[2.5] shrink-0 ${isPrefsDirty ? 'text-white dark:text-zinc-950' : 'text-zinc-400 dark:text-zinc-500'}`} />
                    <span>Save Preferences</span>
                  </>
                )}
              </button>
            </div>
          )}
        </div>
      </div>
      </>
      )}

    </div>
  );
};

export default StrategyTab;
