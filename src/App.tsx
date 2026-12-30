import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { useLiveRates } from './hooks/useLiveRates';
import { supabase } from './supabaseClient';
import { getGeminiKeyStatus, saveGeminiKey, deleteGeminiKey, testGeminiKey, verifySavedGeminiKey, GeminiTestResult, parseGeminiError, classifyCredentialType } from './lib/apiKeys';
import { getPropFirmSettings, savePropFirmSettings, PropFirmSettings } from './lib/prop-firm-service';
import { toCanonicalSymbol, toDisplaySymbol, normalizeSymbol } from '../lib/market-utils';
import { compileStrategy } from './lib/strategy-compiler';
import {
  encodeAccountTypeWithSpread,
  formatSpreadNumber,
  normalizeSpreadProtectionSettings,
  validateSpreadProtectionSettingsInput
} from './lib/spread-units';
import {
  saveTradingPreferencesRemote
} from './lib/preferences-persistence';
import {
  DEFAULT_ZONE_BOUNDARY_MODE,
  encodeAccountTypeWithZoneMode,
  normalizeZoneBoundaryMode,
  parseZoneBoundaryModeFromPrefs,
  ZoneBoundaryMode
} from './lib/zone-settings';

import Auth, { AuthSkeleton } from './components/Auth';
import ResetPassword from './components/ResetPassword';
import AdminDashboard from './components/admin/AdminDashboard';
import { BacktestPage } from './components/admin/BacktestPage';
import { StrategyTab } from './components/StrategyTab';
import { WatcherTab, ActiveTradeData } from './components/WatcherTab';
import { SettingsTab } from './components/SettingsTab';
import { PWAInstallButton } from './components/PWAInstallButton';
import { OfflineIndicator } from './components/OfflineIndicator';

const TabLoading = () => (
  <div className="space-y-8 animate-pulse p-4">
    <div className="h-8 bg-zinc-200 dark:bg-zinc-800 rounded w-1/3"></div>
    <div className="h-4 bg-zinc-200 dark:bg-zinc-800 rounded w-2/3"></div>
    <div className="h-64 bg-zinc-200 dark:bg-zinc-800 rounded"></div>
  </div>
);
import {
  Home as HomeIcon,
  TrendingUp as TrendingUpIcon,
  Activity,
  Eye,
  LogOut,
  RefreshCw,
  Zap,
  Check,
  Plus,
  Search,
  Trash2,
  X,
  Play,
  RotateCcw,
  CloudLightning,
  Sparkles,
  ArrowUpRight,
  ArrowDownRight,
  TrendingDown,
  ChevronRight,
  Info,
  AlertTriangle,
  User as UserIcon,
  Settings as SettingsIcon,
  Shield,
  CheckCircle2,
  Lock,
  Key,
  Send,
  Minus,
  CreditCard,
  Globe,
  Palette,
  ChevronDown,
  Sun,
  Moon,
  Monitor,
  Layers
} from 'lucide-react';

import { getTelegramConnection, getTelegramStatus, initiateTelegramConnection, disconnectTelegramConnection, getTelegramDeepLink } from './lib/telegram';
import { ForexPair, WatchlistItem, Strategy } from './types';


// Interfaces

const GAKS_DEFAULT_STRATEGY: Strategy = {
  id: 'default',
  name: 'Unmitigated Supply & Demand Order Block Strategy',
  isDefault: true,
  text: `# Unmitigated Supply & Demand Order Block Strategy

## Overview:
Identify key institutional Supply and Demand zones created by sharp displacement moves. When multiple zones exist on the chart, filter out any mitigated zones (zones that price has already retested or filled in past price action) and mark ONLY fresh, unmitigated zones as valid trading levels.

## Core Entry Rules:

1. Unmitigated Zone Identification (Mandatory):
   - Demand Zone: The last bearish/consolidating candle before a strong bullish displacement that created a Break of Structure (BOS) or Change of Character (CHOCH).
   - Supply Zone: The last bullish/consolidating candle before a sharp bearish displacement that created a Break of Structure (BOS).
   - Unmitigated Filter: Ignore any zone if subsequent candles have already touched or mitigated its boundaries. Focus exclusively on fresh, unmitigated order blocks.

2. Risk & Reward (Mandatory)
   - Stop Loss: Placed structurally beyond the outer edge of the unmitigated zone boundary (below Demand low for Buy, above Supply high for Sell) plus spread buffer.
   - Take Profit: Target the nearest opposite swing liquidity high/low or unmitigated zone for a minimum 1:2 Risk-to-Reward ratio.`
};

const parseStrategyText = (rawText: string) => {
  if (!rawText || rawText.trim() === '' || rawText.trim() === '• Entry conditions\n• Confirmation indicators\n• Exit & stop-loss logic\n• Risk management rules') {
    return {
      activeId: 'default',
      strategies: [GAKS_DEFAULT_STRATEGY]
    };
  }

  try {
    const parsed = JSON.parse(rawText);
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.strategies)) {
      const hasDefault = parsed.strategies.some((s: any) => s.isDefault || s.id === 'default');
      const list = hasDefault ? parsed.strategies : [GAKS_DEFAULT_STRATEGY, ...parsed.strategies];
      
      const updatedList = list.map((s: any) => {
        if (s.id === 'default' || s.isDefault) {
          return GAKS_DEFAULT_STRATEGY;
        }
        return s;
      });

      return {
        activeId: parsed.activeId || 'default',
        strategies: updatedList
      };
    }
  } catch (e) {
    const customStrategyId = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).substring(2) + '-' + Date.now();
    const existingCustom: Strategy = {
      id: customStrategyId,
      name: 'My Custom Strategy',
      isDefault: false,
      text: rawText
    };
    return {
      activeId: customStrategyId,
      strategies: [GAKS_DEFAULT_STRATEGY, existingCustom]
    };
  }

  return {
    activeId: 'default',
    strategies: [GAKS_DEFAULT_STRATEGY]
  };
};

const serializeStrategies = (activeId: string, list: Strategy[]) => {
  return JSON.stringify({
    activeId,
    strategies: list
  });
};

export default function App() {
  const [activeTab, setActiveTab] = useState<'home' | 'strategy' | 'watcher' | 'settings' | 'admin' | 'backtest'>('home');
  const [adminInitialTab, setAdminInitialTab] = useState<'dashboard' | 'learning' | 'live-logs' | 'users' | 'watchers' | 'signals' | 'health' | 'settings'>('dashboard');

  const [isResetPasswordPage, setIsResetPasswordPage] = useState(() => {
    if (typeof window !== 'undefined') {
      return (
        window.location.pathname === '/reset-password' ||
        window.location.hash.includes('type=recovery')
      );
    }
    return false;
  });

  useEffect(() => {
    const checkRoute = () => {
      if (
        window.location.pathname === '/reset-password' ||
        window.location.hash.includes('type=recovery')
      ) {
        setIsResetPasswordPage(true);
      } else if (window.location.pathname === '/admin') {
        setActiveTab('admin');
      } else if (window.location.pathname === '/learning' || window.location.pathname === '/performance') {
        setActiveTab('admin');
        setAdminInitialTab('learning');
      }
    };

    checkRoute();
    window.addEventListener('popstate', checkRoute);
    window.addEventListener('hashchange', checkRoute);
    return () => {
      window.removeEventListener('popstate', checkRoute);
      window.removeEventListener('hashchange', checkRoute);
    };
  }, []);
  const [currentTime, setCurrentTime] = useState<Date>(new Date('2026-06-28T15:01:00'));
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [analysisResult, setAnalysisResult] = useState<string | null>(null);

  // Theme State
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    if (typeof window !== 'undefined') {
      try {
        const saved = localStorage.getItem('gaks_theme');
        if (saved === 'light' || saved === 'dark') return saved;
      } catch (_) {}
    }
    return 'dark';
  });

  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    root.style.colorScheme = theme;
    try {
      localStorage.setItem('gaks_theme', theme);
    } catch (_) {}
  }, [theme]);

  const toggleTheme = () => {
    setTheme(prev => prev === 'dark' ? 'light' : 'dark');
  };
  
  // Auth & Profile states
  const [session, setSession] = useState<any>(null);
  const [userProfile, setUserProfile] = useState<any>(null);
  const [isAuthLoading, setIsAuthLoading] = useState(true);
  
  // Profile settings form states
  const [profileFullName, setProfileFullName] = useState('');
  const [profilePlan, setProfilePlan] = useState('Free');
  const [profileTelegram, setProfileTelegram] = useState(false);
  const [profileAvatarUrl, setProfileAvatarUrl] = useState('');
  const [isProfileUpdating, setIsProfileUpdating] = useState(false);

  // Gemini API Key States
  const [geminiKey, setGeminiKey] = useState('');
  const [geminiMaskedKey, setGeminiMaskedKey] = useState<string | null>(null);
  const [geminiSavedCredType, setGeminiSavedCredType] = useState<'standard' | 'authorization' | 'unknown'>('unknown');
  const [isGeminiKeyLoading, setIsGeminiKeyLoading] = useState(false);
  const [isGeminiKeySaving, setIsGeminiKeySaving] = useState(false);
  const [isGeminiKeyTesting, setIsGeminiKeyTesting] = useState(false);
  const [geminiKeyExists, setGeminiKeyExists] = useState(false);
  const [geminiStatus, setGeminiStatus] = useState<string>('not_connected');
  const [geminiTestResult, setGeminiTestResult] = useState<GeminiTestResult | null>(null);
  const [geminiKeySuccess, setGeminiKeySuccess] = useState<string | null>(null);
  const [geminiKeyError, setGeminiKeyError] = useState<string | null>(null);
  const isTestingGeminiRef = useRef(false);

  // Watcher Engine States
  const [isWatcherActive, setIsWatcherActive] = useState(false);
  const [watcherErrorMessage, setWatcherErrorMessage] = useState<string | null>(null);

  // Telegram Integration States
  const [telegramConnection, setTelegramConnection] = useState<any>(null);
  const [isTelegramConnecting, setIsTelegramConnecting] = useState(false);
  const [isTelegramDisconnecting, setIsTelegramDisconnecting] = useState(false);
  const [isTelegramLoading, setIsTelegramLoading] = useState(false);
  const [telegramSuccessMessage, setTelegramSuccessMessage] = useState<string | null>(null);
  const [telegramErrorMessage, setTelegramErrorMessage] = useState<string | null>(null);
  const [telegramPendingLink, setTelegramPendingLink] = useState<{ deepLink: string; expiresAt?: string | null } | null>(null);


  // Strategy States
  const [strategyText, setStrategyText] = useState<string>('');
  const [strategies, setStrategies] = useState<Strategy[]>([GAKS_DEFAULT_STRATEGY]);
  const [activeStrategyId, setActiveStrategyId] = useState<string>('default');
  const [selectedStrategyId, setSelectedStrategyId] = useState<string>('default');
  const [capital, setCapital] = useState<string>('$1,000');
  const [customCapital, setCustomCapital] = useState<string>('');
  const [preferredRisk, setPreferredRisk] = useState<string>('1%');
  const [maxDailyLoss, setMaxDailyLoss] = useState<string>('$100');
  const [riskReward, setRiskReward] = useState<string>('1:2');
  const [accountType, setAccountType] = useState<'personal' | 'prop' | null>(null);
  const [positionMode, setPositionMode] = useState<'AUTO_RISK' | 'FIXED_LOT'>('AUTO_RISK');
  const [fixedLotSize, setFixedLotSize] = useState<string>("0.01");
  const [analysisMode, setAnalysisMode] = useState<"HYBRID" | "RULE_ONLY" | "AI_ONLY">("HYBRID");
  const [preferredSessions, setPreferredSessions] = useState<string[]>(['London', 'New York', 'Tokyo']);
  const [preferredTimeframes, setPreferredTimeframes] = useState<string[]>(['M15', 'H1']);
  const [lastSavedStrategyText, setLastSavedStrategyText] = useState<string>('');
  const strategyTextareaRef = useRef<HTMLTextAreaElement>(null);
  const prevSelectedId = useRef<string>('default');

  // Personal News Protection States
  const [personalNewsRestriction, setPersonalNewsRestriction] = useState<boolean>(false);
  const [personalNewsBufferBefore, setPersonalNewsBufferBefore] = useState<string>('30');
  const [personalNewsBufferAfter, setPersonalNewsBufferAfter] = useState<string>('30');

  // High Spread Protection States (defaults to disabled for existing users)
  const [highSpreadProtectionEnabled, setHighSpreadProtectionEnabled] = useState<boolean>(false);
  const [maxSpreadPips, setMaxSpreadPips] = useState<string>('2.0');
  const [symbolSpreadLimits, setSymbolSpreadLimits] = useState<Record<string, number>>({});
  const [zoneBoundaryMode, setZoneBoundaryMode] = useState<ZoneBoundaryMode>(DEFAULT_ZONE_BOUNDARY_MODE);
  const [isSavingPrefs, setIsSavingPrefs] = useState<boolean>(false);
  const [prefsSaveStatus, setPrefsSaveStatus] = useState<{ type: 'success' | 'error' | 'info'; message: string } | null>(null);
  const isSavingPrefsRef = useRef<boolean>(false);

  // Prop Firm Form States
  const [propFirmName, setPropFirmName] = useState('');
  const [propFirmAccountPhase, setPropFirmAccountPhase] = useState('Phase 1');
  const [propFirmAccountSize, setPropFirmAccountSize] = useState('100000');
  const [propFirmProfitTarget, setPropFirmProfitTarget] = useState('8');
  const [propFirmProfitTargetType, setPropFirmProfitTargetType] = useState<'PERCENTAGE' | 'AMOUNT'>('PERCENTAGE');
  const [propFirmDailyLossLimit, setPropFirmDailyLossLimit] = useState('5');
  const [propFirmDailyLossLimitType, setPropFirmDailyLossLimitType] = useState<'PERCENTAGE' | 'AMOUNT'>('PERCENTAGE');
  const [propFirmDailyLossCalcBasis, setPropFirmDailyLossCalcBasis] = useState<'BALANCE' | 'EQUITY'>('BALANCE');
  const [propFirmDailyResetTime, setPropFirmDailyResetTime] = useState('00:00');
  const [propFirmDailyResetTimezone, setPropFirmDailyResetTimezone] = useState('UTC');
  const [propFirmMaxDrawdown, setPropFirmMaxDrawdown] = useState('10');
  const [propFirmDrawdownType, setPropFirmDrawdownType] = useState<'STATIC' | 'TRAILING'>('STATIC');
  const [propFirmDrawdownCalcBasis, setPropFirmDrawdownCalcBasis] = useState<'BALANCE' | 'EQUITY'>('BALANCE');
  const [propFirmRiskPerTrade, setPropFirmRiskPerTrade] = useState('1');
  const [propFirmRiskPerTradeType, setPropFirmRiskPerTradeType] = useState<'PERCENTAGE' | 'AMOUNT'>('PERCENTAGE');
  const [propFirmMaxTradesPerDay, setPropFirmMaxTradesPerDay] = useState('');
  const [propFirmNewsRestriction, setPropFirmNewsRestriction] = useState(false);
  const [propFirmNewsBufferBefore, setPropFirmNewsBufferBefore] = useState('5');
  const [propFirmNewsBufferAfter, setPropFirmNewsBufferAfter] = useState('5');
  const [propFirmAdaptiveRiskEnabled, setPropFirmAdaptiveRiskEnabled] = useState<boolean>(true);
  const [propFirmNormalBudgetPct, setPropFirmNormalBudgetPct] = useState('1');
  const [propFirmStrongBudgetPct, setPropFirmStrongBudgetPct] = useState('2');
  const [propFirmCautiousBudgetPct, setPropFirmCautiousBudgetPct] = useState('0.5');
  const [propFirmConsecutiveLossThreshold, setPropFirmConsecutiveLossThreshold] = useState('2');
  const [propRiskRefreshTrigger, setPropRiskRefreshTrigger] = useState(0);

  // Baseline snapshots for change detection (isPrefsDirty)
  const [initialPropFirmPrefs, setInitialPropFirmPrefs] = useState<{
    propFirmName: string;
    propFirmAccountPhase: string;
    propFirmAccountSize: string;
    propFirmProfitTarget: string;
    propFirmProfitTargetType: 'PERCENTAGE' | 'AMOUNT';
    propFirmDailyLossLimit: string;
    propFirmDailyLossLimitType: 'PERCENTAGE' | 'AMOUNT';
    propFirmDailyLossCalcBasis: 'BALANCE' | 'EQUITY';
    propFirmDailyResetTime: string;
    propFirmDailyResetTimezone: string;
    propFirmMaxDrawdown: string;
    propFirmDrawdownType: 'STATIC' | 'TRAILING';
    propFirmDrawdownCalcBasis: 'BALANCE' | 'EQUITY';
    propFirmRiskPerTrade: string;
    propFirmRiskPerTradeType: 'PERCENTAGE' | 'AMOUNT';
    propFirmMaxTradesPerDay: string;
    propFirmNewsRestriction: boolean;
    propFirmNewsBufferBefore: string;
    propFirmNewsBufferAfter: string;
    propFirmAdaptiveRiskEnabled: boolean;
    propFirmNormalBudgetPct: string;
    propFirmStrongBudgetPct: string;
    propFirmCautiousBudgetPct: string;
    propFirmConsecutiveLossThreshold: string;
  }>({
    propFirmName: '',
    propFirmAccountPhase: 'Phase 1',
    propFirmAccountSize: '100000',
    propFirmProfitTarget: '8',
    propFirmProfitTargetType: 'PERCENTAGE',
    propFirmDailyLossLimit: '5',
    propFirmDailyLossLimitType: 'PERCENTAGE',
    propFirmDailyLossCalcBasis: 'BALANCE',
    propFirmDailyResetTime: '00:00',
    propFirmDailyResetTimezone: 'UTC',
    propFirmMaxDrawdown: '10',
    propFirmDrawdownType: 'STATIC',
    propFirmDrawdownCalcBasis: 'BALANCE',
    propFirmRiskPerTrade: '1',
    propFirmRiskPerTradeType: 'PERCENTAGE',
    propFirmMaxTradesPerDay: '',
    propFirmNewsRestriction: false,
    propFirmNewsBufferBefore: '5',
    propFirmNewsBufferAfter: '5',
    propFirmAdaptiveRiskEnabled: true,
    propFirmNormalBudgetPct: '1',
    propFirmStrongBudgetPct: '2',
    propFirmCautiousBudgetPct: '0.5',
    propFirmConsecutiveLossThreshold: '2'
  });

  const applyPropFirmSettings = (pfData: PropFirmSettings | null) => {
    if (!pfData) return;
    const firmName = pfData.firm_name !== null && pfData.firm_name !== undefined ? String(pfData.firm_name) : '';
    const accountPhase = pfData.account_phase !== null && pfData.account_phase !== undefined ? String(pfData.account_phase) : 'Phase 1';
    const accountSize = pfData.account_size !== null && pfData.account_size !== undefined ? String(pfData.account_size) : '100000';
    const profitTarget = pfData.profit_target !== null && pfData.profit_target !== undefined ? String(pfData.profit_target) : '8';
    const profitTargetType = (pfData.profit_target_type || 'PERCENTAGE') as 'PERCENTAGE' | 'AMOUNT';
    const dailyLossLimit = pfData.daily_loss_limit !== null && pfData.daily_loss_limit !== undefined ? String(pfData.daily_loss_limit) : '5';
    const dailyLossLimitType = (pfData.daily_loss_limit_type || 'PERCENTAGE') as 'PERCENTAGE' | 'AMOUNT';
    const dailyLossCalcBasis = (pfData.daily_loss_calculation_basis || 'BALANCE') as 'BALANCE' | 'EQUITY';
    const dailyResetTime = pfData.daily_reset_time ? String(pfData.daily_reset_time) : '00:00';
    const dailyResetTimezone = pfData.daily_reset_timezone ? String(pfData.daily_reset_timezone) : 'UTC';
    const maxDrawdown = pfData.maximum_drawdown !== null && pfData.maximum_drawdown !== undefined ? String(pfData.maximum_drawdown) : '10';
    const drawdownType = (pfData.drawdown_type || 'STATIC') as 'STATIC' | 'TRAILING';
    const drawdownCalcBasis = (pfData.drawdown_calculation_basis || 'BALANCE') as 'BALANCE' | 'EQUITY';
    const riskPerTrade = pfData.risk_per_trade !== null && pfData.risk_per_trade !== undefined ? String(pfData.risk_per_trade) : '1';
    const riskPerTradeType = (pfData.risk_per_trade_type || 'PERCENTAGE') as 'PERCENTAGE' | 'AMOUNT';
    const maxTradesPerDay = pfData.maximum_trades_per_day !== null && pfData.maximum_trades_per_day !== undefined ? String(pfData.maximum_trades_per_day) : '';
    const newsRestriction = pfData.news_restriction_enabled !== undefined ? Boolean(pfData.news_restriction_enabled) : false;
    const newsBufferBefore = pfData.news_buffer_before_minutes !== undefined ? String(pfData.news_buffer_before_minutes) : '5';
    const newsBufferAfter = pfData.news_buffer_after_minutes !== undefined ? String(pfData.news_buffer_after_minutes) : '5';
    const adaptiveEnabled = pfData.adaptive_risk_enabled !== undefined && pfData.adaptive_risk_enabled !== null ? Boolean(pfData.adaptive_risk_enabled) : true;
    const normalBudgetPct = pfData.normal_daily_budget_pct !== undefined && pfData.normal_daily_budget_pct !== null ? String(pfData.normal_daily_budget_pct) : '1';
    const strongBudgetPct = pfData.strong_daily_budget_pct !== undefined && pfData.strong_daily_budget_pct !== null ? String(pfData.strong_daily_budget_pct) : '2';
    const cautiousBudgetPct = pfData.cautious_daily_budget_pct !== undefined && pfData.cautious_daily_budget_pct !== null ? String(pfData.cautious_daily_budget_pct) : '0.5';
    const consecutiveLossThreshold = pfData.consecutive_loss_pause_threshold !== undefined && pfData.consecutive_loss_pause_threshold !== null ? String(pfData.consecutive_loss_pause_threshold) : '2';

    setPropFirmName(firmName);
    setPropFirmAccountPhase(accountPhase);
    setPropFirmAccountSize(accountSize);
    setPropFirmProfitTarget(profitTarget);
    setPropFirmProfitTargetType(profitTargetType);
    setPropFirmDailyLossLimit(dailyLossLimit);
    setPropFirmDailyLossLimitType(dailyLossLimitType);
    setPropFirmDailyLossCalcBasis(dailyLossCalcBasis);
    setPropFirmDailyResetTime(dailyResetTime);
    setPropFirmDailyResetTimezone(dailyResetTimezone);
    setPropFirmMaxDrawdown(maxDrawdown);
    setPropFirmDrawdownType(drawdownType);
    setPropFirmDrawdownCalcBasis(drawdownCalcBasis);
    setPropFirmRiskPerTrade(riskPerTrade);
    setPropFirmRiskPerTradeType(riskPerTradeType);
    setPropFirmMaxTradesPerDay(maxTradesPerDay);
    setPropFirmNewsRestriction(newsRestriction);
    setPropFirmNewsBufferBefore(newsBufferBefore);
    setPropFirmNewsBufferAfter(newsBufferAfter);
    setPropFirmAdaptiveRiskEnabled(adaptiveEnabled);
    setPropFirmNormalBudgetPct(normalBudgetPct);
    setPropFirmStrongBudgetPct(strongBudgetPct);
    setPropFirmCautiousBudgetPct(cautiousBudgetPct);
    setPropFirmConsecutiveLossThreshold(consecutiveLossThreshold);

    setInitialPropFirmPrefs({
      propFirmName: firmName,
      propFirmAccountPhase: accountPhase,
      propFirmAccountSize: accountSize,
      propFirmProfitTarget: profitTarget,
      propFirmProfitTargetType: profitTargetType,
      propFirmDailyLossLimit: dailyLossLimit,
      propFirmDailyLossLimitType: dailyLossLimitType,
      propFirmDailyLossCalcBasis: dailyLossCalcBasis,
      propFirmDailyResetTime: dailyResetTime,
      propFirmDailyResetTimezone: dailyResetTimezone,
      propFirmMaxDrawdown: maxDrawdown,
      propFirmDrawdownType: drawdownType,
      propFirmDrawdownCalcBasis: drawdownCalcBasis,
      propFirmRiskPerTrade: riskPerTrade,
      propFirmRiskPerTradeType: riskPerTradeType,
      propFirmMaxTradesPerDay: maxTradesPerDay,
      propFirmNewsRestriction: newsRestriction,
      propFirmNewsBufferBefore: newsBufferBefore,
      propFirmNewsBufferAfter: newsBufferAfter,
      propFirmAdaptiveRiskEnabled: adaptiveEnabled,
      propFirmNormalBudgetPct: normalBudgetPct,
      propFirmStrongBudgetPct: strongBudgetPct,
      propFirmCautiousBudgetPct: cautiousBudgetPct,
      propFirmConsecutiveLossThreshold: consecutiveLossThreshold
    });
  };

  useEffect(() => {
    if (accountType === 'prop' && session?.user) {
      getPropFirmSettings(supabase, session.user.id).then(pfData => {
        if (pfData) {
          applyPropFirmSettings(pfData);
        }
      });
    }
  }, [accountType, session?.user]);

  // Strategy Editor ref
  // (height controlled via fixed CSS viewport with overflow-y-auto)

  const [initialPrefs, setInitialPrefs] = useState<{
    capital: string;
    customCapital: string;
    preferredRisk: string;
    maxDailyLoss: string;
    riskReward: string;
    accountType: 'personal' | 'prop' | null;
    positionMode: 'AUTO_RISK' | 'FIXED_LOT';
    fixedLotSize: string;
    analysisMode?: 'HYBRID' | 'RULE_ONLY' | 'AI_ONLY';
    preferredSessions: string[];
    preferredTimeframes: string[];
    personalNewsRestriction: boolean;
    personalNewsBufferBefore: string;
    personalNewsBufferAfter: string;
    highSpreadProtectionEnabled: boolean;
    maxSpreadPips: string;
    symbolSpreadLimits: Record<string, number>;
    zoneBoundaryMode: ZoneBoundaryMode;
  }>({
    capital: '$1,000',
    customCapital: '',
    preferredRisk: '1%',
    maxDailyLoss: '$100',
    riskReward: '1:2',
    accountType: null,
    positionMode: 'AUTO_RISK',
    fixedLotSize: '0.01',
    analysisMode: 'HYBRID' as 'HYBRID' | 'RULE_ONLY' | 'AI_ONLY',
    preferredSessions: ['London', 'New York', 'Tokyo'],
    preferredTimeframes: ['M15', 'H1'],
    personalNewsRestriction: false,
    personalNewsBufferBefore: '30',
    personalNewsBufferAfter: '30',
    highSpreadProtectionEnabled: false,
    maxSpreadPips: '2.0',
    symbolSpreadLimits: {},
    zoneBoundaryMode: DEFAULT_ZONE_BOUNDARY_MODE
  });

  const isPrefsDirty = useMemo(() => {
    // 1. Trading Preferences dirty check
    if (capital !== initialPrefs.capital) return true;
    if (customCapital !== initialPrefs.customCapital) return true;
    if (preferredRisk !== initialPrefs.preferredRisk) return true;
    if (maxDailyLoss !== initialPrefs.maxDailyLoss) return true;
    if (riskReward !== initialPrefs.riskReward) return true;
    if (accountType !== initialPrefs.accountType) return true;
    if (positionMode !== initialPrefs.positionMode) return true;
    if (fixedLotSize !== initialPrefs.fixedLotSize) return true;
    if (analysisMode !== initialPrefs.analysisMode) return true;
    
    if (preferredSessions.length !== initialPrefs.preferredSessions.length) return true;
    const sortedSessions = [...preferredSessions].sort();
    const sortedInitialSessions = [...initialPrefs.preferredSessions].sort();
    if (sortedSessions.some((s, idx) => s !== sortedInitialSessions[idx])) return true;

    if (preferredTimeframes.length !== initialPrefs.preferredTimeframes.length) return true;
    const sortedTimeframes = [...preferredTimeframes].sort();
    const sortedInitialTimeframes = [...initialPrefs.preferredTimeframes].sort();
    if (sortedTimeframes.some((t, idx) => t !== sortedInitialTimeframes[idx])) return true;

    // High Spread Protection dirty check (applies to both personal & prop accounts)
    if (highSpreadProtectionEnabled !== initialPrefs.highSpreadProtectionEnabled) return true;
    if (maxSpreadPips.trim() !== initialPrefs.maxSpreadPips.trim()) return true;
    const currentSpreadKeys = Object.keys(symbolSpreadLimits).sort();
    const initialSpreadKeys = Object.keys(initialPrefs.symbolSpreadLimits).sort();
    if (currentSpreadKeys.length !== initialSpreadKeys.length) return true;
    if (currentSpreadKeys.some((k, idx) => k !== initialSpreadKeys[idx] || symbolSpreadLimits[k] !== initialPrefs.symbolSpreadLimits[k])) {
      return true;
    }
    if (zoneBoundaryMode !== initialPrefs.zoneBoundaryMode) return true;

    // Personal Account News Protection dirty check
    if (accountType === 'personal' || accountType === null) {
      if (personalNewsRestriction !== initialPrefs.personalNewsRestriction) return true;
      if (personalNewsBufferBefore.trim() !== initialPrefs.personalNewsBufferBefore.trim()) return true;
      if (personalNewsBufferAfter.trim() !== initialPrefs.personalNewsBufferAfter.trim()) return true;
    }

    // 2. Prop Firm Settings dirty check (evaluated when accountType === 'prop')
    if (accountType === 'prop') {
      if (propFirmName.trim() !== initialPropFirmPrefs.propFirmName.trim()) return true;
      if (propFirmAccountPhase.trim() !== initialPropFirmPrefs.propFirmAccountPhase.trim()) return true;
      if (propFirmAccountSize.trim() !== initialPropFirmPrefs.propFirmAccountSize.trim()) return true;
      if (propFirmProfitTarget.trim() !== initialPropFirmPrefs.propFirmProfitTarget.trim()) return true;
      if (propFirmProfitTargetType !== initialPropFirmPrefs.propFirmProfitTargetType) return true;
      if (propFirmDailyLossLimit.trim() !== initialPropFirmPrefs.propFirmDailyLossLimit.trim()) return true;
      if (propFirmDailyLossLimitType !== initialPropFirmPrefs.propFirmDailyLossLimitType) return true;
      if (propFirmDailyLossCalcBasis !== initialPropFirmPrefs.propFirmDailyLossCalcBasis) return true;
      if (propFirmDailyResetTime.trim() !== initialPropFirmPrefs.propFirmDailyResetTime.trim()) return true;
      if (propFirmDailyResetTimezone.trim() !== initialPropFirmPrefs.propFirmDailyResetTimezone.trim()) return true;
      if (propFirmMaxDrawdown.trim() !== initialPropFirmPrefs.propFirmMaxDrawdown.trim()) return true;
      if (propFirmDrawdownType !== initialPropFirmPrefs.propFirmDrawdownType) return true;
      if (propFirmDrawdownCalcBasis !== initialPropFirmPrefs.propFirmDrawdownCalcBasis) return true;
      if (propFirmRiskPerTrade.trim() !== initialPropFirmPrefs.propFirmRiskPerTrade.trim()) return true;
      if (propFirmRiskPerTradeType !== initialPropFirmPrefs.propFirmRiskPerTradeType) return true;
      if (propFirmMaxTradesPerDay.trim() !== initialPropFirmPrefs.propFirmMaxTradesPerDay.trim()) return true;
      if (propFirmNewsRestriction !== initialPropFirmPrefs.propFirmNewsRestriction) return true;
      if (propFirmNewsBufferBefore.trim() !== initialPropFirmPrefs.propFirmNewsBufferBefore.trim()) return true;
      if (propFirmNewsBufferAfter.trim() !== initialPropFirmPrefs.propFirmNewsBufferAfter.trim()) return true;
      if (propFirmAdaptiveRiskEnabled !== initialPropFirmPrefs.propFirmAdaptiveRiskEnabled) return true;
      if (propFirmNormalBudgetPct.trim() !== initialPropFirmPrefs.propFirmNormalBudgetPct.trim()) return true;
      if (propFirmStrongBudgetPct.trim() !== initialPropFirmPrefs.propFirmStrongBudgetPct.trim()) return true;
      if (propFirmCautiousBudgetPct.trim() !== initialPropFirmPrefs.propFirmCautiousBudgetPct.trim()) return true;
      if (propFirmConsecutiveLossThreshold.trim() !== initialPropFirmPrefs.propFirmConsecutiveLossThreshold.trim()) return true;
    }

    return false;
  }, [
    capital, customCapital, preferredRisk, maxDailyLoss, riskReward, accountType, positionMode, fixedLotSize, analysisMode, preferredSessions, preferredTimeframes,
    highSpreadProtectionEnabled, maxSpreadPips, symbolSpreadLimits, zoneBoundaryMode,
    personalNewsRestriction, personalNewsBufferBefore, personalNewsBufferAfter, initialPrefs,
    propFirmName, propFirmAccountPhase, propFirmAccountSize, propFirmProfitTarget, propFirmProfitTargetType,
    propFirmDailyLossLimit, propFirmDailyLossLimitType, propFirmDailyLossCalcBasis, propFirmDailyResetTime,
    propFirmDailyResetTimezone, propFirmMaxDrawdown, propFirmDrawdownType, propFirmDrawdownCalcBasis,
    propFirmRiskPerTrade, propFirmRiskPerTradeType, propFirmMaxTradesPerDay, propFirmNewsRestriction,
    propFirmNewsBufferBefore, propFirmNewsBufferAfter, propFirmAdaptiveRiskEnabled,
    propFirmNormalBudgetPct, propFirmStrongBudgetPct, propFirmCautiousBudgetPct,
    propFirmConsecutiveLossThreshold, initialPropFirmPrefs
  ]);

  const ADMIN_EMAIL = "gaks6535@gmail.com";
  const [isAppAdmin, setIsAppAdmin] = useState(false);

  useEffect(() => {
    let active = true;
    const checkAdminMembership = async () => {
      const uid = session?.user?.id;
      const email = session?.user?.email?.trim().toLowerCase();
      if (!uid) {
        if (active) setIsAppAdmin(false);
        return;
      }
      if (email === ADMIN_EMAIL) {
        if (active) setIsAppAdmin(true);
        return;
      }
      try {
        const { data } = await supabase
          .from('app_admins')
          .select('user_id')
          .eq('user_id', uid)
          .maybeSingle();
        if (active) setIsAppAdmin(Boolean(data?.user_id));
      } catch {
        if (active) setIsAppAdmin(false);
      }
    };
    void checkAdminMembership();
    return () => {
      active = false;
    };
  }, [session?.user?.id, session?.user?.email]);

  const isAdmin = useMemo(() => {
    return isAppAdmin || session?.user?.email?.trim().toLowerCase() === ADMIN_EMAIL;
  }, [isAppAdmin, session]);

  // Enforce access control on admin-only & authenticated tabs
  useEffect(() => {
    if (!isAuthLoading && !isAdmin && activeTab === 'admin') {
      setActiveTab('home');
    }
    if (!isAuthLoading && !session?.user && activeTab === 'backtest') {
      setActiveTab('home');
    }
  }, [isAuthLoading, isAdmin, session, activeTab]);

  const showToast = useCallback((message: string, type: 'success' | 'error' = 'success') => {
    setShowNotification({ message, type: type === 'error' ? 'info' : 'success' });
    setTimeout(() => {
      setShowNotification(null);
    }, 4000);
  }, []);

  const fetchWithAuth = useCallback(async (url: string, options: RequestInit = {}) => {
    const headers = new Headers(options.headers || {});
    let token = session?.access_token;
    if (!token) {
      try {
        const { data } = await supabase.auth.getSession();
        token = data?.session?.access_token;
      } catch (e) {
        console.warn('Failed to get session token fallback:', e);
      }
    }
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    }
    return fetch(url, { ...options, headers });
  }, [session]);

  useEffect(() => {
    if (prevSelectedId.current !== selectedStrategyId) {
      const nextStrat = strategies.find(s => s.id === selectedStrategyId);
      if (nextStrat) {
        setLastSavedStrategyText(nextStrat.text);
      }
      prevSelectedId.current = selectedStrategyId;
    }
  }, [selectedStrategyId, strategies]);
  const [showNotification, setShowNotification] = useState<{message: string; type: 'success' | 'info' | 'error'} | null>(null);

  // Market Watcher States
  const [watcherSearch, setWatcherSearch] = useState<string>('');
  const [watcherTimeframe, setWatcherTimeframe] = useState<string>('H1');
  const [watchlist, setWatchlist] = useState<WatchlistItem[]>([]);

  useEffect(() => {
    console.log(`[Watchlist Debug] Final rendered watcher count: ${watchlist.length}`);
  }, [watchlist.length]);

  // Real-time Watcher Status & Timeframe Validation States
  const [watcherTradeStatus, setWatcherTradeStatus] = useState<string>('WAITING');
  const [watcherLastScanAt, setWatcherLastScanAt] = useState<string>('');
  const [watcherLastCandle, setWatcherLastCandle] = useState<string>('');
  const [watcherZone, setWatcherZone] = useState<any>(null);
  const [watcherPersistedZones, setWatcherPersistedZones] = useState<any[]>([]);
  const [activeTrade, setActiveTrade] = useState<ActiveTradeData | null>(null);
  const [isResolvingTrade, setIsResolvingTrade] = useState<boolean>(false);

  // Client-side Strategy Timeframe Compilation
  const compiledStrategyTimeframes = useMemo(() => {
    try {
      if (!strategyText || !strategyText.trim()) return [];
      
      let textToCompile = strategyText;
      // If it looks like JSON, extract the active strategy text
      if (strategyText.trim().startsWith('{')) {
        try {
          const parsed = JSON.parse(strategyText);
          if (parsed && parsed.strategies && Array.isArray(parsed.strategies)) {
             const active = parsed.strategies.find((s: any) => s.id === parsed.activeId) || parsed.strategies[0];
             if (active) textToCompile = active.text;
          }
        } catch (e) {
          // Not valid JSON or missing expected fields, fallback to raw text
        }
      }
      
      const res = compileStrategy(textToCompile);
      return res.compiled_rules?.timeframes || [];
    } catch (e) {
      console.warn("Error compiling strategy on client-side:", e);
      return [];
    }
  }, [strategyText]);

  // Check if there is a timeframe mismatch
  const isTimeframeMismatch = useMemo(() => {
    if (compiledStrategyTimeframes.length === 0 || !watcherTimeframe) return false;
    return !compiledStrategyTimeframes.some(
      tf => tf.toLowerCase().trim() === watcherTimeframe.toLowerCase().trim()
    );
  }, [compiledStrategyTimeframes, watcherTimeframe]);

  // Auto recommendation of timeframe
  useEffect(() => {
    if (compiledStrategyTimeframes.length === 1) {
      const tf = compiledStrategyTimeframes[0];
      setWatcherTimeframe(tf);
    }
  }, [compiledStrategyTimeframes]);

  // Watchlist Sync Helpers
  const loadWatchlistFromSupabase = async (userId: string) => {
    try {
      const { data, error } = await supabase
        .from('watchers')
        .select('*')
        .eq('user_id', userId)
        .eq('status', 'active');
      console.log(`[WATCHER LIFECYCLE] WATCHER FETCHED (loadWatchlistFromSupabase): count=${Array.isArray(data) ? data.length : 0}`);

      if (error) {
        console.warn("Could not load watchers from Supabase:", error.message);
        return;
      }

      console.log(`[Watchlist Debug] Refetched watcher count from DB: ${data ? data.length : 0}`);
      if (data && data.length > 0) {
        const mapped: WatchlistItem[] = data.map((item: any) => ({
          symbol: normalizeSymbol(item.selected_pair),
          name: getFullNameForSymbol(item.selected_pair),
          price: 0, // Will be updated by live rates or scan
          change: 0,
          spread: 0,
          volatility: 'Medium',
          confidence: 0,
          direction: 'Neutral',
          history: Array.from({ length: 7 }, () => 0), // Default history to prevent crashes
          timeframe: item.selected_timeframe || 'H1'
        }));
        setWatchlist(prev => {
          const nextList = [...prev];
          mapped.forEach(incoming => {
             const existingIdx = nextList.findIndex(w => w.symbol.replace(/[^a-zA-Z0-9]/g, '').toUpperCase() === incoming.symbol.replace(/[^a-zA-Z0-9]/g, '').toUpperCase());
             if (existingIdx >= 0) {
                // Update existing, preserving live price/change which loadWatchlistFromSupabase resets to 0
                nextList[existingIdx] = { 
                  ...nextList[existingIdx], 
                  timeframe: incoming.timeframe,
                  name: incoming.name
                };
             } else {
                nextList.push(incoming);
             }
          });
          console.log(`[Watchlist Debug] WATCHERS UPDATED\nPrevious: ${prev.length}\nCurrent: ${nextList.length}\nReason: API LOAD MERGE`);
          localStorage.setItem('gaks_watchlist', JSON.stringify(nextList));
          return nextList;
        });
      } else {
        console.log(`[Watchlist Debug] API returned empty for watchers. Relying on loadWatcherStatus for cleanup.`);
      }
    } catch (err) {
      console.error("Exception loading watchers from Supabase:", err);
    }
  };

  // Auth Restoration & Profile Initialization logic
  useEffect(() => {
    const fetchOrCreateUserProfile = async (user: any) => {
      if (!user) return null;
      try {
        const { data: profile } = await supabase
          .from('profiles')
          .select('*')
          .eq('id', user.id)
          .maybeSingle();

        if (profile) {
          setUserProfile(profile);
          setProfileFullName(profile.full_name || '');
          setProfilePlan(profile.subscription_plan || 'Free');
          setProfileTelegram(profile.telegram_connected || false);
          setProfileAvatarUrl(profile.avatar_url || '');
          return profile;
        } else {
          // Auto-provision profile with safe cosmetic fields only; privileged defaults stay server-managed
          const safeProfileInsert = {
            id: user.id,
            email: user.email || '',
            full_name: user.user_metadata?.full_name || user.email?.split('@')[0] || 'Gaks User',
            avatar_url: user.user_metadata?.avatar_url || '',
            updated_at: new Date().toISOString()
          };
          const { data: createdProfile } = await supabase
            .from('profiles')
            .upsert(safeProfileInsert, { onConflict: 'id' })
            .select('*')
            .maybeSingle();
          const hydratedProfile = createdProfile || {
            ...safeProfileInsert,
            email: user.email,
            subscription_plan: 'Free',
            telegram_connected: false,
          };
          setUserProfile(hydratedProfile);
          setProfileFullName(hydratedProfile.full_name || '');
          setProfilePlan(hydratedProfile.subscription_plan || 'Free');
          setProfileTelegram(Boolean(hydratedProfile.telegram_connected));
          setProfileAvatarUrl(hydratedProfile.avatar_url || '');
          return hydratedProfile;
        }
      } catch (err) {
        console.error('Error fetching or creating profile:', err);
        setProfilePlan('Free');
        return null;
      }
    };

    let activeLoadUserId: string | null = null;
    let activeLoadPromise: Promise<void> | null = null;

    const loadUserData = async (user: any) => {
      if (!user?.id) return;
      if (activeLoadPromise && activeLoadUserId === user.id) {
        return activeLoadPromise;
      }
      activeLoadUserId = user.id;
      const run = (async () => {
        try {
          await Promise.all([
            fetchOrCreateUserProfile(user),
            loadWatchlistFromSupabase(user.id),
            loadTelegramConnection(user.id),
            loadTradingPreferences(user.id),
            loadWatcherStatus(user.id)
          ]);
        } catch (err) {
          console.error('Error fetching user data:', err);
        } finally {
          if (activeLoadPromise === run) {
            activeLoadPromise = null;
          }
        }
      })();
      activeLoadPromise = run;
      return run;
    };

    const initAuth = async () => {
      try {
        const { data: { session: activeSession } } = await supabase.auth.getSession();
        if (activeSession) {
          setSession(activeSession);
          await loadUserData(activeSession.user);
        }
      } catch (err) {
        console.error('Error restoring session:', err);
      } finally {
        setIsAuthLoading(false);
      }
    };

    initAuth();

    const { data: { subscription } } = supabase.auth.onAuthStateChange((event: string, currentSession: any) => {
      if (event === 'PASSWORD_RECOVERY') {
        setIsResetPasswordPage(true);
      }
      if (currentSession) {
        setSession(currentSession);
        // Trigger external async function only on meaningful session changes (skip redundant token refresh re-fetches)
        if (event !== 'TOKEN_REFRESHED') {
          loadUserData(currentSession.user);
        }
      } else {
        activeLoadUserId = null;
        activeLoadPromise = null;
        setSession(null);
        setUserProfile(null);
        setTelegramConnection(null);
        setTelegramSuccessMessage(null);
        setTelegramErrorMessage(null);
        setTelegramPendingLink(null);
        setWatchlist([]);
        try {
          localStorage.removeItem('gaks_watchlist');
        } catch (_) {}
      }
    });

    return () => {
      subscription.unsubscribe();
    };
  }, []);

  // Sync Telegram Connection on app resume (focus / visibilitychange / pageshow) and poll while pending
  useEffect(() => {
    if (!session?.user?.id) return;
    const userId = session.user.id;
    const accessToken = session.access_token;

    const hasPendingLink = () => {
      try {
        const pendingToken = localStorage.getItem('gaks_pending_telegram_token');
        const pendingUserId = localStorage.getItem('gaks_pending_telegram_user');
        return Boolean((pendingToken && pendingUserId === userId) || telegramPendingLink?.deepLink);
      } catch {
        return Boolean(telegramPendingLink?.deepLink);
      }
    };

    const checkAndTriggerActivation = async (announceIfNewlyConnected: boolean): Promise<boolean> => {
      const conn = await loadTelegramConnection(userId, false, accessToken);
      if (conn?.connected) {
        try {
          if (localStorage.getItem('gaks_pending_telegram_user') === userId) {
            localStorage.removeItem('gaks_pending_telegram_token');
            localStorage.removeItem('gaks_pending_telegram_user');
          }
        } catch (_) {}
        setTelegramPendingLink(null);
        if (announceIfNewlyConnected) {
          triggerNotification('Telegram linked successfully!', 'success');
          setTelegramSuccessMessage('Telegram Connected!');
        }
        return true;
      }
      return false;
    };

    const pendingAtStart = hasPendingLink();

    // Always re-verify status when the user switches back from Telegram (critical on iOS/Android)
    const handleResume = () => {
      checkAndTriggerActivation(hasPendingLink());
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        handleResume();
      }
    };

    window.addEventListener('focus', handleResume);
    window.addEventListener('pageshow', handleResume);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    if (!pendingAtStart) {
      return () => {
        window.removeEventListener('focus', handleResume);
        window.removeEventListener('pageshow', handleResume);
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      };
    }

    // Immediate check when pending link is active
    checkAndTriggerActivation(true);

    // Realtime subscription for instant updates
    const channel = supabase
      .channel(`telegram_conn_${userId}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'telegram_connections',
          filter: `user_id=eq.${userId}`,
        },
        async () => {
          const isConnected = await checkAndTriggerActivation(true);
          if (isConnected) {
            supabase.removeChannel(channel);
          }
        }
      )
      .subscribe();

    // Fast fallback polling (4s) for up to 15 minutes while awaiting /start confirmation
    const startedAt = Date.now();
    const maxPollMs = 15 * 60 * 1000;
    const interval = setInterval(async () => {
      if (Date.now() - startedAt > maxPollMs) {
        clearInterval(interval);
        supabase.removeChannel(channel);
        return;
      }
      const isConnected = await checkAndTriggerActivation(true);
      if (isConnected) {
        clearInterval(interval);
        supabase.removeChannel(channel);
      }
    }, 4000);

    return () => {
      window.removeEventListener('focus', handleResume);
      window.removeEventListener('pageshow', handleResume);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      clearInterval(interval);
      supabase.removeChannel(channel);
    };
  }, [session?.user?.id, session?.access_token, telegramPendingLink?.deepLink]);

  // Load from LocalStorage if available
  useEffect(() => {
    try {
      const savedStrategy = localStorage.getItem('gaks_strategy_text');
      if (savedStrategy) {
        setStrategyText(savedStrategy);
        const parsed = parseStrategyText(savedStrategy);
        setStrategies(parsed.strategies);
        setActiveStrategyId(parsed.activeId);
        setSelectedStrategyId(parsed.activeId);
        prevSelectedId.current = parsed.activeId;
        const activeStrat = parsed.strategies.find((s: any) => s.id === parsed.activeId);
        if (activeStrat) {
          setLastSavedStrategyText(activeStrat.text);
        }
      } else {
        const defaultState = {
          activeId: 'default',
          strategies: [GAKS_DEFAULT_STRATEGY]
        };
        const serialized = JSON.stringify(defaultState);
        setStrategyText(serialized);
        setStrategies(defaultState.strategies);
        setActiveStrategyId(defaultState.activeId);
        setSelectedStrategyId(defaultState.activeId);
        prevSelectedId.current = defaultState.activeId;
        setLastSavedStrategyText(GAKS_DEFAULT_STRATEGY.text);
        localStorage.setItem('gaks_strategy_text', serialized);
      }
      
      const savedCapital = localStorage.getItem('gaks_capital') || '$1,000';
      if (savedCapital) setCapital(savedCapital);

      const savedCustomCapital = localStorage.getItem('gaks_custom_capital') || '';
      if (savedCustomCapital) setCustomCapital(savedCustomCapital);
      
      const savedRisk = localStorage.getItem('gaks_preferred_risk') || '1%';
      if (savedRisk) setPreferredRisk(savedRisk);

      const savedMaxDaily = localStorage.getItem('gaks_max_daily_loss') || '$100';
      if (savedMaxDaily) setMaxDailyLoss(savedMaxDaily);
      
      const savedRR = localStorage.getItem('gaks_risk_reward') || '1:2';
      if (savedRR) setRiskReward(savedRR);
      
      const savedAccount = localStorage.getItem('gaks_account_type');
      if (savedAccount === 'personal' || savedAccount === 'prop') {
        setAccountType(savedAccount as 'personal' | 'prop');
      }
      
      const savedSessions = localStorage.getItem('gaks_sessions') ? JSON.parse(localStorage.getItem('gaks_sessions')!) : ['London', 'New York', 'Tokyo'];
      if (savedSessions) setPreferredSessions(savedSessions);
      
      const savedTimeframes = localStorage.getItem('gaks_timeframes') ? JSON.parse(localStorage.getItem('gaks_timeframes')!) : ['M15', 'H1'];
      if (savedTimeframes) setPreferredTimeframes(savedTimeframes);

      const savedNewsRest = localStorage.getItem('gaks_personal_news_restriction') === 'true';
      const savedNewsBefore = localStorage.getItem('gaks_personal_news_buffer_before') || '30';
      const savedNewsAfter = localStorage.getItem('gaks_personal_news_buffer_after') || '30';
      setPersonalNewsRestriction(savedNewsRest);
      setPersonalNewsBufferBefore(savedNewsBefore);
      setPersonalNewsBufferAfter(savedNewsAfter);

      const savedSpreadRaw = {
        high_spread_protection_enabled: localStorage.getItem('gaks_high_spread_protection_enabled') === 'true',
        max_spread_pips: localStorage.getItem('gaks_max_spread_pips') || '2.0',
        symbol_spread_limits: localStorage.getItem('gaks_symbol_spread_limits')
          ? JSON.parse(localStorage.getItem('gaks_symbol_spread_limits')!)
          : {}
      };
      const normalizedSpread = normalizeSpreadProtectionSettings(savedSpreadRaw);
      const savedMaxSpreadStr = formatSpreadNumber(normalizedSpread.defaultMaxSpread);
      setHighSpreadProtectionEnabled(normalizedSpread.enabled);
      setMaxSpreadPips(savedMaxSpreadStr);
      setSymbolSpreadLimits(normalizedSpread.symbolSpreadLimits);

      const savedZoneBoundaryMode = normalizeZoneBoundaryMode(localStorage.getItem('gaks_zone_boundary_mode'));
      setZoneBoundaryMode(savedZoneBoundaryMode);

      setInitialPrefs({
        capital: savedCapital,
        customCapital: savedCustomCapital,
        preferredRisk: savedRisk,
        maxDailyLoss: savedMaxDaily,
        riskReward: savedRR,
        accountType: (savedAccount === 'personal' || savedAccount === 'prop') ? (savedAccount as 'personal' | 'prop') : null,
        positionMode: 'AUTO_RISK',
        fixedLotSize: '0.01',
        analysisMode: 'HYBRID',
        preferredSessions: savedSessions,
        preferredTimeframes: savedTimeframes,
        personalNewsRestriction: savedNewsRest,
        personalNewsBufferBefore: savedNewsBefore,
        personalNewsBufferAfter: savedNewsAfter,
        highSpreadProtectionEnabled: normalizedSpread.enabled,
        maxSpreadPips: savedMaxSpreadStr,
        symbolSpreadLimits: normalizedSpread.symbolSpreadLimits,
        zoneBoundaryMode: savedZoneBoundaryMode
      });

      const savedWatchlist = localStorage.getItem('gaks_watchlist');
      if (savedWatchlist) setWatchlist(JSON.parse(savedWatchlist));
    } catch (e) {
      console.error('Error loading saved state:', e);
    }
  }, []);

  // Show auto-dismiss notifications
  const triggerNotification = (message: string, type: 'success' | 'info' | 'error' = 'success') => {
    setShowNotification({ message, type });
    setTimeout(() => {
      setShowNotification(null);
    }, 3000);
  };

  // Helper to format timestamps exactly as screenshots: "Sun, Jun 28, 03:01 PM"
  const formattedTime = useMemo(() => {
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    
    const dayName = days[currentTime.getDay()];
    const monthName = months[currentTime.getMonth()];
    const dayNum = currentTime.getDate();
    
    let hours = currentTime.getHours();
    const minutes = currentTime.getMinutes();
    const ampm = hours >= 12 ? 'PM' : 'AM';
    
    hours = hours % 12;
    hours = hours ? hours : 12; // the hour '0' should be '12'
    const minutesStr = minutes < 10 ? '0' + minutes : minutes;
    
    return `${dayName}, ${monthName} ${dayNum}, ${hours < 10 ? '0' + hours : hours}:${minutesStr} ${ampm}`;
  }, [currentTime]);

  const [sparklineTimeframe, setSparklineTimeframe] = useState<{interval: string, range: string, label: string}>({ interval: '1h', range: '5d', label: 'H1' });

  // Forex live rates fetched from Express API (with public er-api.com USD rate mapping)
  const { rates: liveRates, isLoading: isRatesLoading, error: ratesError, refetch: refetchRates } = useLiveRates(sparklineTimeframe.interval, sparklineTimeframe.range);

  // Sync live rates into the monitored watchlist for real-time price updates
  useEffect(() => {
    if (liveRates.length > 0) {
      setWatchlist(prevWatchlist => {
        if (prevWatchlist.length === 0) return prevWatchlist;
        
        const hasUpdates = prevWatchlist.some(item => {
          const live = liveRates.find(r => normalizeSymbol(r.symbol) === normalizeSymbol(item.symbol));
          return live && (
            live.price !== item.price ||
            live.change !== item.change ||
            (Array.isArray(live.candles) && live.candles.length !== (item.candles?.length || 0))
          );
        });

        if (!hasUpdates) return prevWatchlist;

        const updated = prevWatchlist.map(item => {
          const live = liveRates.find(r => normalizeSymbol(r.symbol) === normalizeSymbol(item.symbol));
          if (live) {
            return {
              ...item,
              price: live.price,
              change: live.change,
              direction: live.change > 0 ? 'Bullish' : live.change < 0 ? 'Bearish' : 'Neutral',
              history: live.history?.length ? live.history : item.history,
              candles: Array.isArray(live.candles) && live.candles.length > 0 ? live.candles : item.candles,
              status: live.status
            };
          }
          return item;
        });
        return updated as WatchlistItem[];
      });
    }
  }, [liveRates]);

  // Quick Analyze Mock Results
  const mockAnalysisPhrases = [
    "Divergence detected on EURUSD H1 chart near key support. Expect a potential reversal.",
    "USDJPY displaying a strong breakout sequence above daily consolidation range.",
    "High volatility expected in London session due to CPI release. Risk management is key.",
    "AUDUSD oversold on M15 RSI. Minor scalp buying opportunities detected.",
    "GBPUSD correlation with EURUSD remains tight at 0.92. Avoid double exposure."
  ];

  // Refresh live rates from server-side API route /api/live-rates
  const handleRefresh = async () => {
    setIsRefreshing(true);
    try {
      await refetchRates();
      setCurrentTime(new Date());
      triggerNotification("Rates updated from live Forex API", "info");
    } catch (err) {
      triggerNotification("Failed to refresh rates from API", "info");
    } finally {
      setIsRefreshing(false);
    }
  };

  // Quick Analyze Trigger
  const handleQuickAnalyze = () => {
    setIsAnalyzing(true);
    setAnalysisResult(null);
    setTimeout(() => {
      setIsAnalyzing(false);
      const randomPhrase = mockAnalysisPhrases[Math.floor(Math.random() * mockAnalysisPhrases.length)];
      setAnalysisResult(randomPhrase);
      triggerNotification("AI Quick Scan completed!", "success");
    }, 1200);
  };

  // Save Strategy Page Form
  const saveStrategyPlaybook = async () => {
    const selectedStrat = strategies.find(s => s.id === selectedStrategyId);
    if (!selectedStrat || selectedStrat.text.trim().length === 0) {
      triggerNotification("Strategy cannot be empty.", "info");
      return;
    }
    const serialized = serializeStrategies(activeStrategyId, strategies);
    setStrategyText(serialized);
    localStorage.setItem('gaks_strategy_text', serialized);
    setLastSavedStrategyText(selectedStrat.text);
    
    if (session?.user) {
      try {
        console.log(`[Strategy Parser] Strategy received: ${selectedStrat.name}`);
        let parsedJson = null;
        if (geminiKeyExists && session?.access_token) {
          try {
            const parseRes = await fetch('/api/strategy/summary', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${session.access_token}`
              },
              body: JSON.stringify({
                action: 'parse',
                strategyText: selectedStrat.text,
                userId: session.user.id
              })
            });
            const parseData = await parseRes.json().catch(() => null);
            if (parseRes.ok && parseData?.success) {
              parsedJson = parseData.parsed_strategy || null;
              console.log("[Strategy Parser] Parsed JSON:", parsedJson);
            }
          } catch (parseError) {
            console.error("[Strategy Parser] Parse failed:", parseError instanceof Error ? parseError.message.replace(/AIza[A-Za-z0-9_-]{20,}|\bAQ\.?[A-Za-z0-9_-]{10,}/g, '[REDACTED_GEMINI_KEY]') : 'Parse error');
          }
        } else {
          console.warn("[Strategy Parser] No Gemini API key found. Skipping parsing.");
        }

        // Upsert to strategies table
        const { error: stratError } = await supabase
          .from('strategies')
          .upsert({
            id: selectedStrat.id,
            user_id: session.user.id,
            name: selectedStrat.name,
            text: selectedStrat.text,
            is_default: selectedStrat.isDefault || false,
            parsed_strategy: parsedJson,
            updated_at: new Date().toISOString()
          });
          
        if (stratError) {
           console.error("[Strategy Parser] Error saving strategy to public.strategies:", stratError.message);
        } else {
           console.log("[Strategy Parser] Save successful.");
        }

        const { error } = await supabase
          .from('trading_preferences')
          .upsert({
            user_id: session.user.id,
            strategy_text: serialized,
            updated_at: new Date().toISOString()
          }, { onConflict: 'user_id' });
          
        if (error) {
          console.error("Error saving strategy to Supabase:", error.message);
          triggerNotification(`Saved locally. Remote save failed: ${error.message}`, "error");
        } else {
          triggerNotification("Strategy playbook saved & synchronized successfully!");
          syncStrategySummary(serialized, session.user.id);
        }
      } catch (err: any) {
        console.error("Exception saving strategy to Supabase:", err);
        triggerNotification(`Saved locally. Remote save failed: ${err?.message || 'Unexpected error'}`, "error");
      }
    } else {
      triggerNotification("Not signed in. Strategy saved locally only.", "info");
    }
  };

  const syncStrategySummary = async (text: string, userId: string) => {
    try {
      await fetch('/api/strategy/summary', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session?.access_token || ''}`
        },
        body: JSON.stringify({ strategyText: text, userId })
      });
    } catch (err) {
      console.warn('Failed to sync strategy summary:', err);
    }
  };

  const handleSetActiveStrategy = async (id: string) => {
    setActiveStrategyId(id);
    const serialized = serializeStrategies(id, strategies);
    setStrategyText(serialized);
    localStorage.setItem('gaks_strategy_text', serialized);
    
    if (session?.user) {
      try {
        const { error } = await supabase
          .from('trading_preferences')
          .upsert({
            user_id: session.user.id,
            strategy_text: serialized,
            updated_at: new Date().toISOString()
          }, { onConflict: 'user_id' });
          
        if (error) {
          console.error("Error activating strategy:", error.message);
          triggerNotification("Activated locally. DB sync failed.", "info");
        } else {
          triggerNotification(`"${strategies.find(s => s.id === id)?.name}" is now active!`);
          syncStrategySummary(serialized, session.user.id);
        }
      } catch (err: any) {
        console.error("Exception activating strategy:", err);
        triggerNotification("Activated locally.", "info");
      }
    } else {
      triggerNotification(`"${strategies.find(s => s.id === id)?.name}" is now active!`);
    }
  };

  const handleCreateCustomStrategy = () => {
    const newId = crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).substring(2) + '-' + Date.now();
    const newStrategy: Strategy = {
      id: newId,
      name: `Custom Strategy ${strategies.filter(s => !s.isDefault).length + 1}`,
      isDefault: false,
      text: `• Entry conditions\n• Confirmation indicators\n• Exit & stop-loss logic\n• Risk management rules`
    };
    const updatedList = [...strategies, newStrategy];
    setStrategies(updatedList);
    setSelectedStrategyId(newId);
    
    const serialized = serializeStrategies(activeStrategyId, updatedList);
    setStrategyText(serialized);
    localStorage.setItem('gaks_strategy_text', serialized);
    triggerNotification("Custom strategy created!");
  };

  const handleDuplicateStrategy = (strategyToDuplicate: Strategy) => {
    const newId = crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).substring(2) + '-' + Date.now();
    const newStrategy: Strategy = {
      id: newId,
      name: `${strategyToDuplicate.name} (Copy)`,
      isDefault: false,
      text: strategyToDuplicate.text
    };
    const updatedList = [...strategies, newStrategy];
    setStrategies(updatedList);
    setSelectedStrategyId(newId);
    
    const serialized = serializeStrategies(activeStrategyId, updatedList);
    setStrategyText(serialized);
    localStorage.setItem('gaks_strategy_text', serialized);
    triggerNotification(`Duplicated "${strategyToDuplicate.name}"!`);
  };

  const handleDeleteStrategy = (id: string) => {
    if (id === 'default') {
      triggerNotification("The default strategy cannot be deleted.", "info");
      return;
    }
    
    const updatedList = strategies.filter(s => s.id !== id);
    let newActiveId = activeStrategyId;
    if (activeStrategyId === id) {
      newActiveId = 'default';
    }
    let newSelectedId = selectedStrategyId;
    if (selectedStrategyId === id) {
      newSelectedId = 'default';
    }
    
    setStrategies(updatedList);
    setActiveStrategyId(newActiveId);
    setSelectedStrategyId(newSelectedId);
    
    const serialized = serializeStrategies(newActiveId, updatedList);
    setStrategyText(serialized);
    localStorage.setItem('gaks_strategy_text', serialized);
    triggerNotification("Strategy deleted.");
  };

  const handleRenameStrategy = (newName: string) => {
    if (selectedStrategyId === 'default') return;
    const updatedList = strategies.map(s => {
      if (s.id === selectedStrategyId) {
        return { ...s, name: newName };
      }
      return s;
    });
    setStrategies(updatedList);
    const serialized = serializeStrategies(activeStrategyId, updatedList);
    setStrategyText(serialized);
    localStorage.setItem('gaks_strategy_text', serialized);
  };

  const handleStrategyTextChange = (newText: string) => {
    const updatedList = strategies.map(s => {
      if (s.id === selectedStrategyId) {
        return { ...s, text: newText };
      }
      return s;
    });
    setStrategies(updatedList);
    const serialized = serializeStrategies(activeStrategyId, updatedList);
    setStrategyText(serialized);
    localStorage.setItem('gaks_strategy_text', serialized);
  };

  const handleRestoreStrategy = () => {
    const textToRestore = lastSavedStrategyText || GAKS_DEFAULT_STRATEGY.text;
    const updatedList = strategies.map(s => {
      if (s.id === selectedStrategyId) {
        return { ...s, text: textToRestore };
      }
      return s;
    });
    setStrategies(updatedList);
    const serialized = serializeStrategies(activeStrategyId, updatedList);
    setStrategyText(serialized);
    localStorage.setItem('gaks_strategy_text', serialized);
    triggerNotification("Strategy restored from previous version.");
  };

  const handleClearStrategy = () => {
    if (!window.confirm("Are you sure you want to delete your strategy? This will clear the editor.")) return;
    
    const updatedList = strategies.map(s => {
      if (s.id === selectedStrategyId) {
        return { ...s, text: '' };
      }
      return s;
    });
    setStrategies(updatedList);
    const serialized = serializeStrategies(activeStrategyId, updatedList);
    setStrategyText(serialized);
    localStorage.setItem('gaks_strategy_text', serialized);
    triggerNotification("Strategy editor cleared.");
  };

  // Save Preferences Form
  const handleLogout = async () => {
    try {
      await supabase.auth.signOut();
      setSession(null);
      setUserProfile(null);
      triggerNotification("Signed out successfully!", "info");
    } catch (e) {
      triggerNotification("Logout failed.", "info");
    }
  };

  const handleUpdateProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!session || !session.user) return;
    
    setIsProfileUpdating(true);
    try {
      // NOTE: role, subscription_plan, and telegram_connected are excluded from client updates.
      // Privileged account and connection flags are managed authoritatively on the server.
      const { error } = await supabase
        .from('profiles')
        .update({
          full_name: profileFullName,
          avatar_url: profileAvatarUrl
        })
        .eq('id', session.user.id);

      if (error) {
        triggerNotification(error.message, "info");
        return;
      }
      
      setUserProfile({
        ...userProfile,
        full_name: profileFullName,
        avatar_url: profileAvatarUrl
      });
      triggerNotification("Profile details saved successfully!", "success");
    } catch (err: any) {
      triggerNotification(err.message || "Failed to update profile", "info");
    } finally {
      setIsProfileUpdating(false);
    }
  };

  const loadTelegramConnection = async (userId: string, showLoader = false, accessToken?: string): Promise<any> => {
    if (showLoader) {
      setIsTelegramLoading(true);
    }
    try {
      const tokenToUse = accessToken || session?.access_token;
      // Prefer authoritative server status endpoint (never exposes connection_token)
      if (tokenToUse) {
        const statusRes = await getTelegramStatus(userId, tokenToUse);
        if (!statusRes.error && statusRes.data) {
          setTelegramConnection(statusRes.data);
          setProfileTelegram(Boolean(statusRes.data.connected));
          if (statusRes.data.connected) {
            setTelegramPendingLink(null);
          }
          return statusRes.data;
        }
      }

      const { data, error } = await getTelegramConnection(userId);
      if (!error) {
        setTelegramConnection(data || null);
        // Sync profileTelegram state with authoritative DB state
        setProfileTelegram(Boolean(data?.connected));
        if (data?.connected) {
          setTelegramPendingLink(null);
        }
        return data || null;
      } else {
        console.warn('Could not fetch Telegram connection:', error?.message || error);
      }
    } catch (err) {
      console.warn('Transient error loading Telegram connection state:', err);
    } finally {
      if (showLoader) {
        setIsTelegramLoading(false);
      }
    }
    return null;
  };

  const handleRefreshTelegramStatus = async () => {
    if (!session?.user?.id) return;
    setTelegramErrorMessage(null);
    const conn = await loadTelegramConnection(session.user.id, true, session.access_token);
    if (conn?.connected) {
      try {
        if (localStorage.getItem('gaks_pending_telegram_user') === session.user.id) {
          localStorage.removeItem('gaks_pending_telegram_token');
          localStorage.removeItem('gaks_pending_telegram_user');
        }
      } catch (_) {}
      setTelegramPendingLink(null);
      setTelegramSuccessMessage('Telegram is connected and ready for trading signals.');
      triggerNotification('Telegram connection confirmed!', 'success');
    } else {
      triggerNotification('Telegram is not connected yet. Open @Gaksai_bot and tap Start.', 'info');
    }
  };

  const syncPrefsStateAndLocalStorage = (data: any) => {
    if (!data) return;

    const capVal = data.capital || '$1,000';
    const customCapVal = data.custom_capital || '';
    const riskVal = data.preferred_risk || '1%';
    const rrVal = data.risk_reward || '1:2';

    const rawAccountType = data.account_type ? String(data.account_type) : '';
    let accountVal: 'personal' | 'prop' | null = null;
    if (rawAccountType) {
      accountVal = rawAccountType.startsWith('prop') ? 'prop' : 'personal';
    }

    let maxDailyVal = data.max_daily_loss ?? data.max_daily_risk;
    if ((maxDailyVal === null || maxDailyVal === undefined || maxDailyVal === '') && rawAccountType && rawAccountType.includes('|MAXLOSS:')) {
      const mlMatch = rawAccountType.match(/\|MAXLOSS:([0-9.]+)/);
      if (mlMatch) maxDailyVal = `${mlMatch[1]}`;
    } else if (rawAccountType && rawAccountType.includes('|MAXLOSS:')) {
      const mlMatch = rawAccountType.match(/\|MAXLOSS:([0-9.]+)/);
      if (mlMatch && (data.max_daily_loss === null || data.max_daily_loss === undefined)) {
        maxDailyVal = `${mlMatch[1]}`;
      }
    }
    if (maxDailyVal === null || maxDailyVal === undefined || maxDailyVal === '') {
      maxDailyVal = localStorage.getItem('gaks_max_daily_loss') || '$100';
    }

    let modeVal: 'AUTO_RISK' | 'FIXED_LOT' = 'AUTO_RISK';
    if (
      data.position_mode === 'FIXED_LOT' ||
      data.position_size_mode === 'FIXED_LOT' ||
      rawAccountType.includes('MODE:FIXED_LOT')
    ) {
      modeVal = 'FIXED_LOT';
    }

    let amVal: 'HYBRID' | 'RULE_ONLY' | 'AI_ONLY' = 'HYBRID';
    const amMatch = rawAccountType.match(/ANALYSIS:([^|]+)/);
    if (amMatch) {
      const parsed = amMatch[1];
      if (parsed === 'HYBRID' || parsed === 'RULE_ONLY' || parsed === 'AI_ONLY') amVal = parsed as any;
    }
    setAnalysisMode(amVal);

    let lotVal = data.preferred_lot_size || data.fixed_lot_size || data.custom_lot_size;
    if (!lotVal && rawAccountType.includes('|LOT:')) {
      const match = rawAccountType.match(/\|LOT:([0-9.]+)/);
      if (match) lotVal = match[1];
    }
    if (!lotVal) lotVal = '0.01';

    const sessionsVal = Array.isArray(data.preferred_sessions)
      ? data.preferred_sessions
      : ['London', 'New York', 'Tokyo'];
    const timeframesVal = Array.isArray(data.preferred_timeframes)
      ? data.preferred_timeframes
      : ['M15', 'H1'];
    const newsRestVal = data.news_restriction_enabled ?? false;
    const newsBeforeVal =
      data.news_buffer_before_minutes !== null && data.news_buffer_before_minutes !== undefined
        ? String(data.news_buffer_before_minutes)
        : '30';
    const newsAfterVal =
      data.news_buffer_after_minutes !== null && data.news_buffer_after_minutes !== undefined
        ? String(data.news_buffer_after_minutes)
        : '30';

    const spreadSettings = normalizeSpreadProtectionSettings(data);
    const spreadMaxStr = formatSpreadNumber(spreadSettings.defaultMaxSpread);
    const zoneBoundaryVal = parseZoneBoundaryModeFromPrefs(data);

    setCapital(capVal);
    setCustomCapital(customCapVal);
    setPreferredRisk(riskVal);
    setMaxDailyLoss(String(maxDailyVal));
    setRiskReward(rrVal);
    setAccountType(accountVal);
    setPositionMode(modeVal);
    setFixedLotSize(String(lotVal));
    setPersonalNewsRestriction(Boolean(newsRestVal));
    setPersonalNewsBufferBefore(newsBeforeVal);
    setPersonalNewsBufferAfter(newsAfterVal);
    setHighSpreadProtectionEnabled(spreadSettings.enabled);
    setMaxSpreadPips(spreadMaxStr);
    setSymbolSpreadLimits(spreadSettings.symbolSpreadLimits);
    setZoneBoundaryMode(zoneBoundaryVal);
    setPreferredSessions(sessionsVal);
    setPreferredTimeframes(timeframesVal);

    setInitialPrefs({
      capital: capVal,
      customCapital: customCapVal,
      preferredRisk: riskVal,
      maxDailyLoss: String(maxDailyVal),
      riskReward: rrVal,
      accountType: accountVal,
      positionMode: modeVal,
      fixedLotSize: String(lotVal),
      analysisMode: amVal,
      preferredSessions: sessionsVal,
      preferredTimeframes: timeframesVal,
      personalNewsRestriction: Boolean(newsRestVal),
      personalNewsBufferBefore: newsBeforeVal,
      personalNewsBufferAfter: newsAfterVal,
      highSpreadProtectionEnabled: spreadSettings.enabled,
      maxSpreadPips: spreadMaxStr,
      symbolSpreadLimits: spreadSettings.symbolSpreadLimits,
      zoneBoundaryMode: zoneBoundaryVal
    });

    localStorage.setItem('gaks_capital', capVal);
    localStorage.setItem('gaks_custom_capital', customCapVal);
    localStorage.setItem('gaks_preferred_risk', riskVal);
    localStorage.setItem('gaks_max_daily_loss', String(maxDailyVal));
    localStorage.setItem('gaks_risk_reward', rrVal);
    if (accountVal) localStorage.setItem('gaks_account_type', accountVal);
    localStorage.setItem('gaks_position_mode', modeVal);
    localStorage.setItem('gaks_fixed_lot_size', String(lotVal));
    localStorage.setItem('gaks_personal_news_restriction', String(Boolean(newsRestVal)));
    localStorage.setItem('gaks_personal_news_buffer_before', newsBeforeVal);
    localStorage.setItem('gaks_personal_news_buffer_after', newsAfterVal);
    localStorage.setItem('gaks_high_spread_protection_enabled', String(spreadSettings.enabled));
    localStorage.setItem('gaks_max_spread_pips', spreadMaxStr);
    localStorage.setItem('gaks_symbol_spread_limits', JSON.stringify(spreadSettings.symbolSpreadLimits));
    localStorage.setItem('gaks_zone_boundary_mode', zoneBoundaryVal);
    localStorage.setItem('gaks_sessions', JSON.stringify(sessionsVal));
    localStorage.setItem('gaks_timeframes', JSON.stringify(timeframesVal));
  };

  const loadTradingPreferences = async (userId: string) => {
    try {
      const { data, error } = await supabase
        .from('trading_preferences')
        .select('*')
        .eq('user_id', userId)
        .maybeSingle();

      if (error) {
        console.warn("Could not load trading preferences from Supabase:", error.message);
        return;
      }

      if (data) {
        if (data.strategy_text) {
          setStrategyText(data.strategy_text);
          localStorage.setItem('gaks_strategy_text', data.strategy_text);
          const parsed = parseStrategyText(data.strategy_text);
          setStrategies(parsed.strategies);
          setActiveStrategyId(parsed.activeId);
          setSelectedStrategyId(parsed.activeId);
          prevSelectedId.current = parsed.activeId;
          const activeStrat = parsed.strategies.find((s: any) => s.id === parsed.activeId);
          if (activeStrat) {
            setLastSavedStrategyText(activeStrat.text);
          }
        }

        syncPrefsStateAndLocalStorage(data);
        setPrefsSaveStatus(null);

        const pfData = await getPropFirmSettings(supabase, userId);
        if (pfData) {
          applyPropFirmSettings(pfData);
        }
      }
    } catch (err: any) {
      console.error("Exception loading trading preferences:", err);
    }
  };

  const loadWatcherStatus = async (userId: string) => {
    try {
      const { data, error } = await supabase
        .from('watchers')
        .select('id, status, selected_pair, selected_timeframe, trade_status, active_trade_id, direction, entry_price, stop_loss, take_profit, opened_at, cooldown_until, last_scan_at, last_analyzed_closed_candle_time, last_signal_data, zone_data, zone_status, zone_high, zone_low, zone_type, zone_invalidation_level')
        .eq('user_id', userId);
      console.log(`[WATCHER LIFECYCLE] WATCHER FETCHED (loadWatcherStatus): count=${Array.isArray(data) ? data.length : 0}`);
        
      if (data) {
        const anyActive = data.some(w => w.status === 'active');
        setIsWatcherActive(anyActive);
        
        // Sync watchlist with actual DB statuses to remove crons/server-stopped watchers
        // This avoids race conditions by ONLY removing if the DB explicitly says it's stopped/deleted.
        setWatchlist(prev => {
          if (!prev || prev.length === 0) return prev;
          const nextList = prev.filter(w => {
            const dbW = data.find(d => d.selected_pair && d.selected_pair.replace(/[^a-zA-Z0-9]/g, '').toUpperCase() === w.symbol.replace(/[^a-zA-Z0-9]/g, '').toUpperCase());
            // If the DB explicitly says it's not active, remove it.
            // If it's missing entirely from the DB result (e.g. out-of-order race condition), KEEP IT.
            if (dbW && dbW.status !== 'active') {
              console.log(`[WATCHER LIFECYCLE] WATCHER REMOVED from UI: ${w.symbol}, Status: ${dbW.status}`);
              return false;
            }
            return true;
          });
          if (nextList.length !== prev.length) {
            if (nextList.length === 0) {
              console.log(`[WATCHER LIFECYCLE] WATCHER HIDDEN (Watchlist Empty)`);
              localStorage.removeItem('gaks_watchlist');
            }
            else localStorage.setItem('gaks_watchlist', JSON.stringify(nextList));
          }
          return nextList;
        });
      }

      if (data && data.length > 0) {
        const activeOne = data.find(w => w.status === 'active') || data[0];
        if (activeOne.selected_pair) setWatcherSearch(activeOne.selected_pair);
        if (activeOne.selected_timeframe) setWatcherTimeframe(activeOne.selected_timeframe);
        if (activeOne.trade_status) setWatcherTradeStatus(activeOne.trade_status);
        if (activeOne.last_scan_at) setWatcherLastScanAt(activeOne.last_scan_at);
        if (activeOne.last_analyzed_closed_candle_time) setWatcherLastCandle(activeOne.last_analyzed_closed_candle_time);
        if (activeOne.zone_data) {
          try {
            setWatcherZone(typeof activeOne.zone_data === 'string' ? JSON.parse(activeOne.zone_data) : activeOne.zone_data);
          } catch (e) {
            setWatcherZone(null);
          }
        } else {
          setWatcherZone(null);
        }

        try {
          const { data: mzRows, error: mzErr } = await supabase
            .from('market_zones')
            .select('*')
            .eq('watcher_id', activeOne.id)
            .order('is_terminal', { ascending: true })
            .order('updated_at', { ascending: false })
            .limit(100);
          if (mzErr) {
            const msg = String(mzErr.message || '').toLowerCase();
            if (!(mzErr.code === '42P01' || mzErr.code === 'PGRST205' || msg.includes('market_zones'))) {
              console.error('Error loading persisted market_zones:', mzErr.message);
            }
            setWatcherPersistedZones([]);
          } else if (Array.isArray(mzRows)) {
            setWatcherPersistedZones(
              mzRows.map((row: any) => ({
                id: row.zone_key || row.id,
                zoneKey: row.zone_key,
                type: row.zone_type,
                zoneCategory: row.zone_category,
                zoneSubType: row.zone_sub_type,
                direction: row.direction,
                high: Number(row.zone_high),
                low: Number(row.zone_low),
                invalidationLevel: row.invalidation_level !== null && row.invalidation_level !== undefined ? Number(row.invalidation_level) : undefined,
                state: row.state,
                status: row.state,
                mitigationPct: Number(row.mitigation_pct || 0),
                maxWickPenetrationPct: Number(row.max_wick_penetration_pct || 0),
                maxBodyPenetrationPct: Number(row.max_body_penetration_pct || 0),
                tapCount: Number(row.tap_count || 0),
                htfAligned: row.htf_aligned !== false,
                strategyEligible: row.strategy_eligible !== false,
                isTerminal: Boolean(row.is_terminal),
                tradeQualified: Boolean(row.trade_qualified),
                tradeQualityScore: row.trade_quality_score !== null && row.trade_quality_score !== undefined ? Number(row.trade_quality_score) : undefined,
                tradeBlockReason: row.trade_block_reason || null,
                originCandleTime: row.origin_candle_time || undefined,
                createdCandleTime: row.origin_candle_time || undefined,
                tappedAt: row.first_tap_time || null
              }))
            );
          } else {
            setWatcherPersistedZones([]);
          }
        } catch (mzEx) {
          console.error('Exception loading persisted market_zones:', mzEx);
          setWatcherPersistedZones([]);
        }

        if (activeOne.trade_status === 'ACTIVE' && activeOne.entry_price && activeOne.stop_loss && activeOne.take_profit) {
          const matchingRate = liveRates.find(r => normalizeSymbol(r.symbol) === normalizeSymbol(activeOne.selected_pair));
          setActiveTrade({
            watcherId: activeOne.id,
            tradeId: activeOne.active_trade_id || activeOne.last_signal_data?.trade_id || null,
            symbol: activeOne.selected_pair,
            timeframe: activeOne.selected_timeframe || 'H1',
            direction: ((activeOne.direction || 'BUY').toUpperCase() === 'SELL' ? 'SELL' : 'BUY'),
            entryPrice: parseFloat(String(activeOne.entry_price)),
            stopLoss: parseFloat(String(activeOne.stop_loss)),
            takeProfit: parseFloat(String(activeOne.take_profit)),
            currentPrice: matchingRate?.price ? matchingRate.price : undefined,
            openedAt: activeOne.opened_at
          });
        } else {
          setActiveTrade(null);
        }
      } else {
        setWatcherPersistedZones([]);
        setActiveTrade(null);
      }
    } catch (err) {
      console.error("Error loading watcher status:", err);
    }
  };

  const handleResolveTrade = async (watcherId: string, resolutionType: 'TP_HIT' | 'SL_HIT' | 'BREAKEVEN' | 'MANUAL_CLOSE', exitPrice?: number) => {
    if (!session?.user) return;
    setIsResolvingTrade(true);
    try {
      const res = await fetch('/api/watcher/resolve-trade', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session.access_token}`
        },
        body: JSON.stringify({
          userId: session.user.id,
          watcherId,
          resolutionType,
          exitPrice
        })
      });
      const data = await res.json();
      if (data.success) {
        const pnlLabel = data.data?.pnlR !== undefined ? ` (${data.data.pnlR >= 0 ? '+' : ''}${data.data.pnlR}R)` : '';
        triggerNotification(`Trade resolved: ${resolutionType}${pnlLabel}`, 'success');
        await loadWatcherStatus(session.user.id);
      } else {
        triggerNotification(data.error || "Failed to resolve trade", "info");
      }
    } catch (err: any) {
      console.error("Error resolving trade:", err);
      triggerNotification("Failed to resolve trade", "info");
    } finally {
      setIsResolvingTrade(false);
    }
  };

  // Poll watcher status in real-time to show the active evaluation state
  useEffect(() => {
    if (!session?.user?.id || !isWatcherActive) return;

    const interval = setInterval(() => {
      loadWatcherStatus(session.user.id);
    }, 5000);

    return () => clearInterval(interval);
  }, [session?.user?.id, isWatcherActive]);

  const handleConnectTelegram = async () => {
    if (!session || !session.user) {
      setTelegramErrorMessage('You must be logged in to connect Telegram.');
      triggerNotification('Auth session required.', 'info');
      return;
    }

    setIsTelegramConnecting(true);
    setTelegramErrorMessage(null);
    setTelegramSuccessMessage(null);

    try {
      const { token, deepLink: serverDeepLink, expiresAt, alreadyConnected, error } =
        await initiateTelegramConnection(session.user.id, session.access_token);

      if (error) {
        setTelegramErrorMessage(error.message || 'Failed to initialize Telegram connection.');
        triggerNotification(error.message || 'Failed to initialize Telegram connection.', 'info');
        return;
      }

      if (alreadyConnected) {
        setTelegramPendingLink(null);
        await loadTelegramConnection(session.user.id, false, session.access_token);
        setTelegramSuccessMessage('Telegram is already connected.');
        triggerNotification('Telegram is already connected.', 'info');
        return;
      }

      if (token) {
        const deepLink = serverDeepLink || getTelegramDeepLink(token);
        try {
          localStorage.setItem('gaks_pending_telegram_token', token);
          localStorage.setItem('gaks_pending_telegram_user', session.user.id);
        } catch (_) {}

        // Store clickable deep link in UI so mobile users can open @Gaksai_bot even if popups are blocked
        setTelegramPendingLink({ deepLink, expiresAt: expiresAt || null });
        setTelegramSuccessMessage('Telegram link ready! Tap "Open @Gaksai_bot" if Telegram does not open automatically, then press Start.');
        triggerNotification('Opening Telegram bot...', 'success');

        // Launch synchronously (no setTimeout) so mobile Safari / Chrome do not block the popup
        window.open(deepLink, '_blank', 'noopener,noreferrer');

        // Refresh connection state in background
        loadTelegramConnection(session.user.id, false, session.access_token);
      }
    } catch (err: any) {
      setTelegramErrorMessage(err.message || 'An unexpected error occurred during configuration.');
      triggerNotification('Connection attempt failed.', 'info');
    } finally {
      setIsTelegramConnecting(false);
    }
  };

  const handleDisconnectTelegram = async () => {
    if (!session || !session.user) {
      setTelegramErrorMessage('You must be logged in to disconnect Telegram.');
      triggerNotification('Auth session required.', 'info');
      return;
    }

    setIsTelegramDisconnecting(true);
    setTelegramErrorMessage(null);
    setTelegramSuccessMessage(null);

    try {
      const { success, error } = await disconnectTelegramConnection(
        session.user.id,
        session.access_token
      );
      if (!success || error) {
        const message = error?.message || 'Failed to disconnect Telegram.';
        setTelegramErrorMessage(message);
        triggerNotification(message, 'error');
        return;
      }

      try {
        if (localStorage.getItem('gaks_pending_telegram_user') === session.user.id) {
          localStorage.removeItem('gaks_pending_telegram_token');
          localStorage.removeItem('gaks_pending_telegram_user');
        }
      } catch (_) {}
      setTelegramPendingLink(null);

      // Immediately reflect disconnected state in UI
      setTelegramConnection((prev: any) =>
        prev
          ? {
              ...prev,
              connected: false,
              connected_at: null,
              telegram_chat_id: null,
              telegram_chat_id_masked: null,
              telegram_user_id: null,
              telegram_user_id_masked: null,
              telegram_username: null,
              token_pending: false,
              token_expires_at: null,
            }
          : null
      );
      setProfileTelegram(false);
      setUserProfile((prev: any) =>
        prev ? { ...prev, telegram_connected: false } : prev
      );
      setTelegramSuccessMessage('Telegram disconnected. You can connect a different account whenever you are ready.');
      triggerNotification('Telegram disconnected successfully. Notifications have been stopped.', 'success');

      await loadTelegramConnection(session.user.id, false, session.access_token);
    } catch (err: any) {
      const message = err?.message || 'Failed to disconnect Telegram.';
      setTelegramErrorMessage(message);
      triggerNotification(message, 'error');
    } finally {
      setIsTelegramDisconnecting(false);
    }
  };

  // Load Gemini key status (masked metadata only — never exposes full stored key)
  const loadUserGeminiKey = async () => {
    setIsGeminiKeyLoading(true);
    setGeminiKeySuccess(null);
    setGeminiKeyError(null);
    try {
      const info = await getGeminiKeyStatus();
      setGeminiKey('');
      if (info.configured) {
        setGeminiKeyExists(true);
        setGeminiMaskedKey(info.maskedKey);
        setGeminiSavedCredType(info.credentialType);
        setGeminiStatus(info.status || 'connected');
      } else if (info.status === 'network_error' || info.status === 'temporary_error') {
        setGeminiStatus(prev => (prev === 'connected' ? prev : info.status));
      } else {
        setGeminiKeyExists(false);
        setGeminiMaskedKey(null);
        setGeminiSavedCredType('unknown');
        setGeminiStatus('not_connected');
      }
    } catch (err: any) {
      console.warn("Transient issue loading Gemini key:", err?.message ? String(err.message).replace(/AIza[A-Za-z0-9_-]{20,}|\bAQ\.?[A-Za-z0-9_-]{10,}/g, '[REDACTED_GEMINI_KEY]') : 'Failed to load key');
      setGeminiStatus(prev => (prev === 'connected' ? prev : 'not_connected'));
    } finally {
      setIsGeminiKeyLoading(false);
    }
  };

  const handleTestGeminiKey = async () => {
    if (isTestingGeminiRef.current || isGeminiKeyTesting || isGeminiKeySaving) {
      return;
    }

    setGeminiKeySuccess(null);
    setGeminiKeyError(null);
    setGeminiTestResult(null);
    const trimmed = geminiKey.trim();
    if (!trimmed) {
      if (geminiKeyExists) {
        await handleRetrySavedGeminiVerification();
        return;
      }
      const res: GeminiTestResult = {
        success: false,
        provider: 'gemini',
        credentialType: 'unknown',
        status: 'invalid',
        code: 'CREDENTIAL_REQUIRED',
        message: 'Your Gemini API key is invalid. Check the key and try again.'
      };
      setGeminiTestResult(res);
      setGeminiStatus('invalid');
      return;
    }

    isTestingGeminiRef.current = true;
    setIsGeminiKeyTesting(true);
    try {
      const userEmail = session?.user?.email || undefined;
      const res = await testGeminiKey(trimmed, userEmail);
      setGeminiTestResult(res);
      setGeminiStatus(res.status);
      if (res.success) {
        triggerNotification(res.message, "success");
      } else {
        triggerNotification(res.message, "info");
      }
    } catch (err: any) {
      const parsed = parseGeminiError(err);
      const res: GeminiTestResult = {
        success: false,
        provider: 'gemini',
        credentialType: classifyCredentialType(trimmed),
        status: parsed.testStatus,
        code: parsed.code,
        message: parsed.message,
        errorType: parsed.classifiedError,
        httpStatus: parsed.status
      };
      setGeminiTestResult(res);
      setGeminiStatus(parsed.testStatus);
      triggerNotification(parsed.message, "info");
    } finally {
      isTestingGeminiRef.current = false;
      setIsGeminiKeyTesting(false);
    }
  };

  const handleRetrySavedGeminiVerification = async () => {
    if (isTestingGeminiRef.current || isGeminiKeyTesting || isGeminiKeySaving) {
      return;
    }

    setGeminiKeySuccess(null);
    setGeminiKeyError(null);
    setGeminiTestResult(null);
    isTestingGeminiRef.current = true;
    setIsGeminiKeyTesting(true);
    try {
      const res = await verifySavedGeminiKey();
      if (res.testResult) {
        setGeminiTestResult(res.testResult);
      }
      if (res.maskedKey) setGeminiMaskedKey(res.maskedKey);
      if (res.credentialType) setGeminiSavedCredType(res.credentialType);

      if (res.success) {
        setGeminiKeyExists(true);
        setGeminiStatus('connected');
        setWatcherErrorMessage(null);
        setGeminiKeySuccess(res.message || 'Gemini API key verified successfully.');
        triggerNotification(res.message || 'Gemini API key verified successfully.', 'success');
      } else {
        const nextStatus = res.status || 'pending_verification';
        setGeminiStatus(nextStatus);
        const msg = res.message || res.error || 'Google Gemini is temporarily unavailable. Your key has not been marked invalid.';
        if (nextStatus === 'pending_verification') {
          setGeminiTestResult(res.testResult || {
            success: false,
            provider: 'gemini',
            credentialType: res.credentialType || geminiSavedCredType,
            status: 'temporary_error',
            message: msg,
            isTemporaryOutage: true,
            canSaveAsPending: true
          });
        } else {
          setGeminiKeyError(msg);
        }
        triggerNotification(msg, 'info');
      }
    } catch (err: any) {
      const parsed = parseGeminiError(err);
      setGeminiKeyError(parsed.message);
      setGeminiStatus(parsed.testStatus);
      triggerNotification(parsed.message, 'info');
    } finally {
      isTestingGeminiRef.current = false;
      setIsGeminiKeyTesting(false);
    }
  };

  const handleSaveGeminiKey = async () => {
    if (isGeminiKeySaving || isGeminiKeyTesting) {
      return;
    }
    setGeminiKeySuccess(null);
    setGeminiKeyError(null);
    const trimmed = geminiKey.trim();
    if (!trimmed) {
      setGeminiKeyError("Your Gemini API key is invalid. Check the key and try again.");
      triggerNotification("Your Gemini API key is invalid. Check the key and try again.", "info");
      return;
    }

    const isAlreadyVerified = Boolean(
      geminiTestResult &&
      geminiTestResult.success &&
      geminiTestResult.status === 'connected'
    );

    setIsGeminiKeySaving(true);
    try {
      const result = await saveGeminiKey(trimmed, {
        isAlreadyVerified,
        verifiedResult: isAlreadyVerified ? geminiTestResult! : undefined
      });
      if (result.testResult) {
        setGeminiTestResult(result.testResult);
      }
      if (result.success) {
        setGeminiKeyExists(true);
        setGeminiKey('');
        if (result.maskedKey) setGeminiMaskedKey(result.maskedKey);
        if (result.credentialType) setGeminiSavedCredType(result.credentialType);

        if (result.verificationStatus === 'pending_verification' || result.status === 'pending_verification') {
          setGeminiStatus('pending_verification');
          const pendingMsg = 'Saved securely as pending verification. Google Gemini is temporarily unavailable; your key has not been marked invalid.';
          setGeminiKeySuccess(pendingMsg);
          triggerNotification('Saved as pending verification.', 'info');
        } else {
          setGeminiStatus(result.status || 'connected');
          setWatcherErrorMessage(null);
          setGeminiKeySuccess(result.message || 'Gemini API key verified successfully.');
          triggerNotification(result.message || 'Gemini API key verified successfully.', 'success');
        }
      } else {
        const errorMsg = result.error || "Could not save Gemini API key. Please try again.";
        setGeminiKeyError(errorMsg);
        if (result.status) {
          setGeminiStatus(result.status);
        }
        triggerNotification(errorMsg, "info");
      }
    } catch (err: any) {
      const parsed = parseGeminiError(err);
      const errorMsg = parsed.message || "Could not save Gemini API key. Please try again.";
      setGeminiKeyError(errorMsg);
      setGeminiStatus(parsed.testStatus);
      triggerNotification(errorMsg, "info");
    } finally {
      setIsGeminiKeySaving(false);
    }
  };

  const handleDeleteGeminiKey = async () => {
    setGeminiKeySuccess(null);
    setGeminiKeyError(null);
    setGeminiTestResult(null);
    if (!window.confirm("Are you sure you want to delete your saved Gemini API key?")) {
      return;
    }

    setIsGeminiKeySaving(true);
    try {
      const result = await deleteGeminiKey();
      if (result.success) {
        setGeminiKey('');
        setGeminiMaskedKey(null);
        setGeminiSavedCredType('unknown');
        setGeminiKeyExists(false);
        setGeminiStatus('not_connected');
        setGeminiKeySuccess("Gemini API key deleted successfully!");
        triggerNotification("Gemini API key deleted!", "info");
      } else {
        setGeminiKeyError(result.error || "Failed to delete API key.");
        triggerNotification(result.error || "Failed to delete API key.", "info");
      }
    } catch (err: any) {
      setGeminiKeyError(err.message || "An unexpected error occurred.");
    } finally {
      setIsGeminiKeySaving(false);
    }
  };

  // Activate and Start AI Market Watcher with backend requirements validation
  const startAiMarketWatcher = async (symbolToAdd?: string, timeframeToWatch?: string) => {
    setWatcherErrorMessage(null);
    
    if (!session?.user) {
      setWatcherErrorMessage("You must be logged in to activate the AI Market Watcher.");
      triggerNotification("Auth session required", "info");
      return;
    }

    const targetSymbol = symbolToAdd || watcherSearch;
    const targetTimeframe = timeframeToWatch || watcherTimeframe;

    if (!targetSymbol || !targetTimeframe) {
      setWatcherErrorMessage("Please select a pair and timeframe before activating.");
      triggerNotification("Selection required", "info");
      return;
    }

    if (!geminiKeyExists) {
      setWatcherErrorMessage("Gemini API key is required to activate Market Watcher. Please configure your Gemini API key under Settings.");
      return;
    }

    if (geminiStatus === 'pending_verification' || geminiStatus === 'invalid') {
      setWatcherErrorMessage("Your Gemini API key is not verified yet. Please retry verification under Settings before activating Market Watcher.");
      return;
    }

    try {
      // First ensure local changes are synced to Supabase (so backend checks pass)
      triggerNotification("Synchronizing local setup with Gaks AI...", "info");
      
      const rawMaxDailyLossStr = String(maxDailyLoss || '').trim();
      const hasPercentDailyLoss = rawMaxDailyLossStr.includes('%');
      const parsedWatchMaxDailyLoss = Number(rawMaxDailyLossStr.replace(/[$,\s]/g, ''));
      if ((accountType === 'personal' || accountType === null) && (hasPercentDailyLoss || !Number.isFinite(parsedWatchMaxDailyLoss) || parsedWatchMaxDailyLoss <= 0)) {
        const errMsg = "Max Daily Loss Limit must be a positive USD dollar amount greater than $0 (without '%').";
        setWatcherErrorMessage(errMsg);
        triggerNotification(errMsg, "error");
        return;
      }

      const maxLossCleanStr = Number.isFinite(parsedWatchMaxDailyLoss) && parsedWatchMaxDailyLoss > 0
        ? String(parsedWatchMaxDailyLoss)
        : rawMaxDailyLossStr.replace(/[^0-9.]/g, '');

      // Save playbooks & preferences to Supabase first so the backend validation doesn't fail on stale cache
      const baseAccountTypeStr = accountType
        ? `${accountType}|MODE:${positionMode}|LOT:${fixedLotSize}|MAXLOSS:${maxLossCleanStr}|ANALYSIS:${analysisMode}`
        : `personal|MODE:${positionMode}|LOT:${fixedLotSize}|MAXLOSS:${maxLossCleanStr}|ANALYSIS:${analysisMode}`;
      const spreadSyncValidation = validateSpreadProtectionSettingsInput({
        high_spread_protection_enabled: highSpreadProtectionEnabled,
        max_spread_pips: Number(maxSpreadPips),
        symbol_spread_limits: symbolSpreadLimits
      });
      const encodedAccountTypeWithSpread = spreadSyncValidation.valid && spreadSyncValidation.normalized
        ? encodeAccountTypeWithSpread(baseAccountTypeStr, spreadSyncValidation.normalized)
        : baseAccountTypeStr;
      const encodedAccountType = encodeAccountTypeWithZoneMode(encodedAccountTypeWithSpread, zoneBoundaryMode);
      const syncPreRes = await saveTradingPreferencesRemote(supabase, {
        userId: session.user.id,
        payload: {
          strategy_text: strategyText,
          capital: capital,
          custom_capital: customCapital,
          preferred_risk: preferredRisk,
          risk_reward: riskReward,
          account_type: encodedAccountType,
          ...(Number.isFinite(parsedWatchMaxDailyLoss) && parsedWatchMaxDailyLoss > 0
            ? { max_daily_loss: parsedWatchMaxDailyLoss }
            : {}),
          preferred_sessions: preferredSessions,
          preferred_timeframes: preferredTimeframes,
          news_restriction_enabled: personalNewsRestriction,
          news_buffer_before_minutes: parseInt(personalNewsBufferBefore, 10) || 30,
          news_buffer_after_minutes: parseInt(personalNewsBufferAfter, 10) || 30,
          updated_at: new Date().toISOString()
        },
        spreadSettings: spreadSyncValidation.valid && spreadSyncValidation.normalized
          ? spreadSyncValidation.normalized
          : undefined,
        zoneBoundaryMode
      });

      if (!syncPreRes.success) {
        console.warn("Could not auto-sync trading preferences to Supabase:", syncPreRes.errorMessage);
      }

      if (accountType === 'prop') {
        const parsedPropSize = parseFloat(propFirmAccountSize);
        const parsedPropRisk = parseFloat(propFirmRiskPerTrade);
        if (
          !propFirmName.trim() ||
          !propFirmAccountPhase.trim() ||
          isNaN(parsedPropSize) ||
          parsedPropSize <= 0 ||
          isNaN(parsedPropRisk) ||
          parsedPropRisk <= 0
        ) {
          const msg = "Please complete and save valid Prop Firm settings (Firm Name, Account Phase, Account Size > 0, and Risk Per Trade > 0) before activating Prop Firm watcher.";
          setWatcherErrorMessage(msg);
          triggerNotification(msg, "error");
          return;
        }

        const propSyncPayload: Partial<PropFirmSettings> = {
          firm_name: propFirmName.trim(),
          account_phase: propFirmAccountPhase.trim(),
          account_size: parsedPropSize,
          profit_target: propFirmProfitTarget ? parseFloat(propFirmProfitTarget) : null,
          profit_target_type: propFirmProfitTargetType,
          daily_loss_limit: parseFloat(propFirmDailyLossLimit) || 0,
          daily_loss_limit_type: propFirmDailyLossLimitType,
          daily_loss_calculation_basis: propFirmDailyLossCalcBasis,
          daily_reset_time: propFirmDailyResetTime.trim() || null,
          daily_reset_timezone: propFirmDailyResetTimezone.trim() || null,
          maximum_drawdown: parseFloat(propFirmMaxDrawdown) || 0,
          drawdown_type: propFirmDrawdownType,
          drawdown_calculation_basis: propFirmDrawdownCalcBasis,
          risk_per_trade: parsedPropRisk,
          risk_per_trade_type: propFirmRiskPerTradeType,
          maximum_trades_per_day: propFirmMaxTradesPerDay ? parseInt(propFirmMaxTradesPerDay, 10) : null,
          news_restriction_enabled: propFirmNewsRestriction,
          news_buffer_before_minutes: parseInt(propFirmNewsBufferBefore, 10) || 5,
          news_buffer_after_minutes: parseInt(propFirmNewsBufferAfter, 10) || 5,
          adaptive_risk_enabled: propFirmAdaptiveRiskEnabled,
          normal_daily_budget_pct: parseFloat(propFirmNormalBudgetPct) || 1,
          strong_daily_budget_pct: parseFloat(propFirmStrongBudgetPct) || 2,
          cautious_daily_budget_pct: parseFloat(propFirmCautiousBudgetPct) || 0.5,
          consecutive_loss_pause_threshold: parseInt(propFirmConsecutiveLossThreshold, 10) || 2
        };
        const propSyncRes = await savePropFirmSettings(supabase, session.user.id, propSyncPayload);
        if (propSyncRes.error) {
          const errMsg = `Could not sync Prop Firm settings before starting watcher: ${propSyncRes.error?.message || propSyncRes.error}`;
          setWatcherErrorMessage(errMsg);
          triggerNotification(errMsg, "error");
          return;
        }
        if (propSyncRes.data) {
          applyPropFirmSettings(propSyncRes.data);
        }
        setPropRiskRefreshTrigger(prev => prev + 1);
      }

      console.log(`[WATCHER LIFECYCLE] Frontend payload sent to backend for ${targetSymbol} / ${targetTimeframe}`);
      // Call secure backend activation route
      const response = await fetch('/api/watcher/start', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session?.access_token || ''}`
        },
        body: JSON.stringify({ 
          userId: session.user.id,
          selectedPair: targetSymbol,
          selectedTimeframe: targetTimeframe
        })
      });

      const contentType = response.headers.get("content-type");
      let result;
      
      if (contentType && contentType.includes("application/json")) {
        result = await response.json();
      } else {
        const text = await response.text();
        console.error("Non-JSON response from /api/watcher/start:", response.status, text.substring(0, 200));
        throw new Error(`Server returned an invalid response (${response.status}). This endpoint may be missing or misconfigured.`);
      }

      if (!response.ok || !result.success) {
        const errMsg = result.error || "Failed to activate AI Market Watcher.";
        setWatcherErrorMessage(errMsg);
        return;
      }

      setIsWatcherActive(true);
      setWatcherErrorMessage(null);
      triggerNotification(result.message || "AI Market Watcher activated successfully!", "success");

      // Optimistic update to guarantee visibility
      const cleanTarget = normalizeSymbol(targetSymbol);
      setWatchlist(prev => {
        const nextList = [...prev];
        const existingIdx = nextList.findIndex(w => w.symbol.replace(/[^a-zA-Z0-9]/g, '').toUpperCase() === cleanTarget.replace(/[^a-zA-Z0-9]/g, '').toUpperCase());
        if (existingIdx >= 0) {
           nextList[existingIdx] = { ...nextList[existingIdx], timeframe: targetTimeframe };
        } else {
           nextList.push({
             symbol: cleanTarget,
             name: getFullNameForSymbol(cleanTarget),
             price: 0,
             change: 0,
             spread: 0,
             volatility: 'Medium',
             confidence: 0,
             direction: 'Neutral',
             history: [0,0,0,0,0,0,0],
             timeframe: targetTimeframe,
             status: 'active'
           });
        }
        localStorage.setItem('gaks_watchlist', JSON.stringify(nextList));
        return nextList;
      });

      // Refresh source of truth from Supabase instead of just mocking locally
      await loadWatchlistFromSupabase(session.user.id);
      
      // Clear UI state
      setWatcherSearch("");
    } catch (err: any) {
      console.error("Exception in startAiMarketWatcher:", err);
      
      let friendlyError = err.message || "An unexpected error occurred during activation.";
      
      // If it's a TypeError from fetch, it's likely a network/CORS issue
      if (err instanceof TypeError && err.message === "Failed to fetch") {
        friendlyError = "Network connection failed or was blocked. Please check your internet and server status.";
      }
      
      setWatcherErrorMessage(friendlyError);
    }
  };

  const stopAiMarketWatcher = async () => {
    if (!session?.user) return;
    
    try {
      // 1. Call the backend stop handler first to clear trade state & notify bot
      const response = await fetch('/api/watcher/stop', {
        method: 'POST',
        headers: { 
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session.access_token || ''}`
        },
        body: JSON.stringify({ userId: session.user.id })
      });

      if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Server failed to stop watcher: ${errText}`);
      }

      // 2. Authoritative database update from client (matching local expectations)
      const { error: dbErr } = await supabase
        .from('watchers')
        .update({
          status: 'stopped',
          trade_status: 'WAITING',
          entry_price: null,
          stop_loss: null,
          take_profit: null,
          direction: null,
          opened_at: null,
          closed_at: null,
          cooldown_until: null,
          signal_message_id: null,
          last_scan_at: null,
          updated_at: new Date().toISOString()
        })
        .eq('user_id', session.user.id);

      if (dbErr) {
        throw new Error(`Database update failed: ${dbErr.message}`);
      }

      // 3. Update local state only after successful sync
      setIsWatcherActive(false);
      console.log(`[Watchlist Debug] WATCHERS UPDATED\nPrevious: ${watchlist.length}\nCurrent: 0\nReason: STOP`);
      setWatchlist([]);
      localStorage.removeItem('gaks_watchlist');
      triggerNotification("AI Market Watcher stopped and state synchronized.", "info");

    } catch (err: any) {
      console.error("Error stopping watcher:", err);
      triggerNotification(`Failed to stop watcher: ${err.message}`, "info");
    }
  };

  // Load Gemini API Key when authenticated user changes
  useEffect(() => {
    if (session?.user?.id) {
      loadUserGeminiKey();
    } else {
      setGeminiKey('');
      setGeminiKeyExists(false);
      setIsWatcherActive(false);
    }
  }, [session?.user?.id]);

  const persistLocalPreferencesBackup = (
    normalizedSpreadPayload: {
      high_spread_protection_enabled: boolean;
      max_spread_pips: number;
      symbol_spread_limits: Record<string, number>;
    },
    normalizedSpreadMaxStr: string
  ) => {
    localStorage.setItem('gaks_capital', capital);
    localStorage.setItem('gaks_custom_capital', customCapital);
    localStorage.setItem('gaks_preferred_risk', preferredRisk);
    localStorage.setItem('gaks_max_daily_loss', maxDailyLoss);
    localStorage.setItem('gaks_risk_reward', riskReward);
    if (accountType) localStorage.setItem('gaks_account_type', accountType);
    localStorage.setItem('gaks_position_mode', positionMode);
    localStorage.setItem('gaks_fixed_lot_size', fixedLotSize);
    localStorage.setItem('gaks_personal_news_restriction', String(personalNewsRestriction));
    localStorage.setItem('gaks_personal_news_buffer_before', personalNewsBufferBefore);
    localStorage.setItem('gaks_personal_news_buffer_after', personalNewsBufferAfter);
    localStorage.setItem('gaks_high_spread_protection_enabled', String(normalizedSpreadPayload.high_spread_protection_enabled));
    localStorage.setItem('gaks_max_spread_pips', normalizedSpreadMaxStr);
    localStorage.setItem('gaks_symbol_spread_limits', JSON.stringify(normalizedSpreadPayload.symbol_spread_limits));
    localStorage.setItem('gaks_zone_boundary_mode', zoneBoundaryMode);
    localStorage.setItem('gaks_sessions', JSON.stringify(preferredSessions));
    localStorage.setItem('gaks_timeframes', JSON.stringify(preferredTimeframes));
  };

  useEffect(() => {
    if (isPrefsDirty && prefsSaveStatus?.type === 'success') {
      setPrefsSaveStatus(null);
    }
  }, [isPrefsDirty, prefsSaveStatus?.type]);

  const savePreferences = async () => {
    if (isSavingPrefsRef.current) return;

    // Client-side validation
    if (positionMode === 'FIXED_LOT') {
      const parsedLot = parseFloat(fixedLotSize);
      if (isNaN(parsedLot) || parsedLot <= 0) {
        const msg = "Please enter a valid fixed lot size greater than 0.";
        setPrefsSaveStatus({ type: 'error', message: msg });
        triggerNotification(msg, "error");
        return;
      }
    }
    if (capital === 'Custom') {
      const parsedCustomCap = parseFloat(customCapital.replace(/[^0-9.]/g, ''));
      if (isNaN(parsedCustomCap) || parsedCustomCap <= 0) {
        const msg = "Please enter a valid custom account capital.";
        setPrefsSaveStatus({ type: 'error', message: msg });
        triggerNotification(msg, "error");
        return;
      }
    }
    if (accountType === 'prop') {
      if (!propFirmName.trim()) {
        const msg = "Please enter a Prop Firm Name.";
        setPrefsSaveStatus({ type: 'error', message: msg });
        triggerNotification(msg, "error");
        return;
      }
      if (!propFirmAccountPhase.trim()) {
        const msg = "Please enter an Account Phase.";
        setPrefsSaveStatus({ type: 'error', message: msg });
        triggerNotification(msg, "error");
        return;
      }
      const parsedSize = parseFloat(propFirmAccountSize);
      if (isNaN(parsedSize) || parsedSize <= 0) {
        const msg = "Please enter a valid Account Size greater than 0.";
        setPrefsSaveStatus({ type: 'error', message: msg });
        triggerNotification(msg, "error");
        return;
      }
      const parsedDailyLoss = parseFloat(propFirmDailyLossLimit);
      if (isNaN(parsedDailyLoss) || parsedDailyLoss < 0) {
        const msg = "Please enter a valid Daily Loss Limit (>= 0).";
        setPrefsSaveStatus({ type: 'error', message: msg });
        triggerNotification(msg, "error");
        return;
      }
      const parsedDrawdown = parseFloat(propFirmMaxDrawdown);
      if (isNaN(parsedDrawdown) || parsedDrawdown < 0) {
        const msg = "Please enter a valid Maximum Drawdown (>= 0).";
        setPrefsSaveStatus({ type: 'error', message: msg });
        triggerNotification(msg, "error");
        return;
      }
      const parsedRisk = parseFloat(propFirmRiskPerTrade);
      if (isNaN(parsedRisk) || parsedRisk <= 0) {
        const msg = "Please enter a valid Risk Per Trade greater than 0.";
        setPrefsSaveStatus({ type: 'error', message: msg });
        triggerNotification(msg, "error");
        return;
      }
      if (propFirmProfitTarget) {
        const parsedTarget = parseFloat(propFirmProfitTarget);
        if (isNaN(parsedTarget) || parsedTarget < 0) {
          const msg = "Please enter a valid Profit Target (>= 0).";
          setPrefsSaveStatus({ type: 'error', message: msg });
          triggerNotification(msg, "error");
          return;
        }
      }
      if (propFirmMaxTradesPerDay) {
        const parsedMaxTrades = parseInt(propFirmMaxTradesPerDay, 10);
        if (isNaN(parsedMaxTrades) || parsedMaxTrades < 0) {
          const msg = "Please enter a valid Maximum Trades Per Day (>= 0).";
          setPrefsSaveStatus({ type: 'error', message: msg });
          triggerNotification(msg, "error");
          return;
        }
      }
      const parsedNormalBudget = parseFloat(propFirmNormalBudgetPct);
      const parsedStrongBudget = parseFloat(propFirmStrongBudgetPct);
      const parsedCautiousBudget = parseFloat(propFirmCautiousBudgetPct);
      const parsedLossStreakThreshold = Number(propFirmConsecutiveLossThreshold);
      if (!Number.isFinite(parsedNormalBudget) || parsedNormalBudget <= 0 || parsedNormalBudget > 100) {
        const msg = "Normal Adaptive Daily Risk Budget (%) must be greater than 0 and at most 100.";
        setPrefsSaveStatus({ type: 'error', message: msg });
        triggerNotification(msg, "error");
        return;
      }
      if (!Number.isFinite(parsedStrongBudget) || parsedStrongBudget <= 0 || parsedStrongBudget > 100) {
        const msg = "Strong Conditions Adaptive Daily Risk Budget (%) must be greater than 0 and at most 100.";
        setPrefsSaveStatus({ type: 'error', message: msg });
        triggerNotification(msg, "error");
        return;
      }
      if (!Number.isFinite(parsedCautiousBudget) || parsedCautiousBudget <= 0 || parsedCautiousBudget > 100) {
        const msg = "Cautious Adaptive Daily Risk Budget (%) must be greater than 0 and at most 100.";
        setPrefsSaveStatus({ type: 'error', message: msg });
        triggerNotification(msg, "error");
        return;
      }
      if (
        !Number.isFinite(parsedLossStreakThreshold) ||
        !Number.isInteger(parsedLossStreakThreshold) ||
        parsedLossStreakThreshold < 1 ||
        parsedLossStreakThreshold > 10
      ) {
        const msg = "Consecutive-Loss Circuit Breaker threshold must be a whole number between 1 and 10.";
        setPrefsSaveStatus({ type: 'error', message: msg });
        triggerNotification(msg, "error");
        return;
      }
    }

    // Validate Personal News Protection values
    if (accountType === 'personal' || accountType === null) {
      if (typeof personalNewsRestriction !== 'boolean') {
        const msg = "Invalid news restriction configuration.";
        setPrefsSaveStatus({ type: 'error', message: msg });
        triggerNotification(msg, "error");
        return;
      }
      const beforeNum = Number(personalNewsBufferBefore);
      const afterNum = Number(personalNewsBufferAfter);

      if (
        !Number.isFinite(beforeNum) ||
        !Number.isInteger(beforeNum) ||
        beforeNum < 0 ||
        beforeNum > 1440
      ) {
        const msg = "News Buffer Before must be an integer between 0 and 1440 minutes.";
        setPrefsSaveStatus({ type: 'error', message: msg });
        triggerNotification(msg, "error");
        return;
      }

      if (
        !Number.isFinite(afterNum) ||
        !Number.isInteger(afterNum) ||
        afterNum < 0 ||
        afterNum > 1440
      ) {
        const msg = "News Buffer After must be an integer between 0 and 1440 minutes.";
        setPrefsSaveStatus({ type: 'error', message: msg });
        triggerNotification(msg, "error");
        return;
      }
    }

    const rawMaxDailyLossInput = String(maxDailyLoss || '').trim();
    const cleanedPersonalMaxDailyLoss = rawMaxDailyLossInput.replace(/[$,\s]/g, '');
    const parsedPersonalMaxDailyLoss = /^-?[0-9]+(?:\.[0-9]+)?$/.test(cleanedPersonalMaxDailyLoss)
      ? Number(cleanedPersonalMaxDailyLoss)
      : NaN;
    if (accountType === 'personal' || accountType === null) {
      if (rawMaxDailyLossInput.includes('%') || !Number.isFinite(parsedPersonalMaxDailyLoss) || parsedPersonalMaxDailyLoss <= 0) {
        const msg = "Max Daily Loss Limit must be a positive USD dollar amount greater than $0 (without '%').";
        setPrefsSaveStatus({ type: 'error', message: msg });
        triggerNotification(msg, "error");
        return;
      }
    }

    const spreadValidation = validateSpreadProtectionSettingsInput({
      high_spread_protection_enabled: highSpreadProtectionEnabled,
      max_spread_pips: Number(maxSpreadPips),
      symbol_spread_limits: symbolSpreadLimits
    });
    if (!spreadValidation.valid || !spreadValidation.normalized) {
      const msg = spreadValidation.error || "Please enter a valid spread threshold.";
      setPrefsSaveStatus({ type: 'error', message: msg });
      triggerNotification(msg, "error");
      return;
    }

    const normalizedSpreadPayload = spreadValidation.normalized;
    const normalizedSpreadMaxStr = formatSpreadNumber(normalizedSpreadPayload.max_spread_pips);
    const maxLossTokenVal = Number.isFinite(parsedPersonalMaxDailyLoss) && parsedPersonalMaxDailyLoss > 0
      ? String(parsedPersonalMaxDailyLoss)
      : maxDailyLoss.replace(/[^0-9.]/g, '');

    const baseAccountType = accountType
      ? `${accountType}|MODE:${positionMode}|LOT:${fixedLotSize}|MAXLOSS:${maxLossTokenVal}|ANALYSIS:${analysisMode}`
      : `personal|MODE:${positionMode}|LOT:${fixedLotSize}|MAXLOSS:${maxLossTokenVal}|ANALYSIS:${analysisMode}`;
    const encodedAccountType = encodeAccountTypeWithZoneMode(
      encodeAccountTypeWithSpread(baseAccountType, normalizedSpreadPayload),
      zoneBoundaryMode
    );

    isSavingPrefsRef.current = true;
    setIsSavingPrefs(true);
    setPrefsSaveStatus(null);

    try {
      // Preserve a local backup so user edits are never lost if remote write fails
      persistLocalPreferencesBackup(normalizedSpreadPayload, normalizedSpreadMaxStr);

      let activeSession = session;
      if (!activeSession?.user?.id) {
        try {
          const { data: sessionData } = await supabase.auth.getSession();
          activeSession = sessionData?.session || null;
        } catch {
          activeSession = null;
        }
      }

      if (!activeSession?.user?.id) {
        const authMsg = "Not signed in. Local copy retained — please sign in to save preferences to the remote server.";
        setPrefsSaveStatus({ type: 'error', message: authMsg });
        triggerNotification(authMsg, "error");
        return;
      }

      const userId = activeSession.user.id;
      const beforeMinutesVal = parseInt(personalNewsBufferBefore, 10);
      const afterMinutesVal = parseInt(personalNewsBufferAfter, 10);

      const payload: Record<string, any> = {
        user_id: userId,
        capital: capital,
        custom_capital: customCapital,
        preferred_risk: preferredRisk,
        risk_reward: riskReward,
        account_type: encodedAccountType,
        ...(Number.isFinite(parsedPersonalMaxDailyLoss) && parsedPersonalMaxDailyLoss > 0
          ? { max_daily_loss: parsedPersonalMaxDailyLoss }
          : {}),
        preferred_sessions: preferredSessions,
        preferred_timeframes: preferredTimeframes,
        news_restriction_enabled: personalNewsRestriction,
        news_buffer_before_minutes: Number.isFinite(beforeMinutesVal) && beforeMinutesVal >= 0 && beforeMinutesVal <= 1440 ? beforeMinutesVal : 30,
        news_buffer_after_minutes: Number.isFinite(afterMinutesVal) && afterMinutesVal >= 0 && afterMinutesVal <= 1440 ? afterMinutesVal : 30,
        updated_at: new Date().toISOString()
      };
      if (strategyText && strategyText.trim()) {
        payload.strategy_text = strategyText;
      }

      const remoteRes = await saveTradingPreferencesRemote(supabase, {
        userId,
        payload,
        spreadSettings: normalizedSpreadPayload,
        zoneBoundaryMode
      });

      if (!remoteRes.success || !remoteRes.data) {
        const failMsg = remoteRes.errorMessage || "Could not save to remote server. Local copy retained.";
        console.error(`[Preferences Sync]\nUser ID: ${userId}\nOperation: UPSERT\nStatus: FAILED\nError: ${failMsg}`);
        // Retain local copy ONLY; do NOT reset initialPrefs so user can retry save
        setPrefsSaveStatus({ type: 'error', message: failMsg });
        triggerNotification(failMsg, "error");
        return;
      }

      if (accountType === 'prop') {
        const propPayload: Partial<PropFirmSettings> = {
          firm_name: propFirmName.trim(),
          account_phase: propFirmAccountPhase.trim(),
          account_size: parseFloat(propFirmAccountSize) || 0,
          profit_target: propFirmProfitTarget ? parseFloat(propFirmProfitTarget) : null,
          profit_target_type: propFirmProfitTargetType,
          daily_loss_limit: parseFloat(propFirmDailyLossLimit) || 0,
          daily_loss_limit_type: propFirmDailyLossLimitType,
          daily_loss_calculation_basis: propFirmDailyLossCalcBasis,
          daily_reset_time: propFirmDailyResetTime.trim() || null,
          daily_reset_timezone: propFirmDailyResetTimezone.trim() || null,
          maximum_drawdown: parseFloat(propFirmMaxDrawdown) || 0,
          drawdown_type: propFirmDrawdownType,
          drawdown_calculation_basis: propFirmDrawdownCalcBasis,
          risk_per_trade: parseFloat(propFirmRiskPerTrade) || 0,
          risk_per_trade_type: propFirmRiskPerTradeType,
          maximum_trades_per_day: propFirmMaxTradesPerDay ? parseInt(propFirmMaxTradesPerDay, 10) : null,
          news_restriction_enabled: propFirmNewsRestriction,
          news_buffer_before_minutes: parseInt(propFirmNewsBufferBefore, 10) || 5,
          news_buffer_after_minutes: parseInt(propFirmNewsBufferAfter, 10) || 5,
          adaptive_risk_enabled: propFirmAdaptiveRiskEnabled,
          normal_daily_budget_pct: parseFloat(propFirmNormalBudgetPct) || 1,
          strong_daily_budget_pct: parseFloat(propFirmStrongBudgetPct) || 2,
          cautious_daily_budget_pct: parseFloat(propFirmCautiousBudgetPct) || 0.5,
          consecutive_loss_pause_threshold: parseInt(propFirmConsecutiveLossThreshold, 10) || 2
        };

        const propRes = await savePropFirmSettings(supabase, userId, propPayload);
        if (propRes.error) {
          syncPrefsStateAndLocalStorage(remoteRes.data);
          const propFailMsg = `Trading preferences synced, but Prop Firm settings failed: ${propRes.error?.message || propRes.error || 'Unknown database error'}`;
          setPrefsSaveStatus({ type: 'error', message: propFailMsg });
          triggerNotification(propFailMsg, "error");
          return;
        }
        if (propRes.data) {
          applyPropFirmSettings(propRes.data);
        } else {
          setInitialPropFirmPrefs({
            propFirmName,
            propFirmAccountPhase,
            propFirmAccountSize,
            propFirmProfitTarget,
            propFirmProfitTargetType,
            propFirmDailyLossLimit,
            propFirmDailyLossLimitType,
            propFirmDailyLossCalcBasis,
            propFirmDailyResetTime,
            propFirmDailyResetTimezone,
            propFirmMaxDrawdown,
            propFirmDrawdownType,
            propFirmDrawdownCalcBasis,
            propFirmRiskPerTrade,
            propFirmRiskPerTradeType,
            propFirmMaxTradesPerDay,
            propFirmNewsRestriction,
            propFirmNewsBufferBefore,
            propFirmNewsBufferAfter,
            propFirmAdaptiveRiskEnabled,
            propFirmNormalBudgetPct,
            propFirmStrongBudgetPct,
            propFirmCautiousBudgetPct,
            propFirmConsecutiveLossThreshold
          });
        }
        setPropRiskRefreshTrigger(prev => prev + 1);
      }

      // Best-effort sync of existing watchers telemetry in-place (never creates duplicates or clears zones/strategy)
      try {
        let syncAccountSize: number | null = null;
        let syncRiskPct: number | null = null;

        if (accountType === 'prop') {
          const propSz = parseFloat(propFirmAccountSize);
          const propRk = parseFloat(propFirmRiskPerTrade);
          if (!isNaN(propSz) && propSz > 0) {
            syncAccountSize = propSz;
            if (!isNaN(propRk) && propRk > 0) {
              syncRiskPct = propFirmRiskPerTradeType === 'AMOUNT' ? (propRk / propSz) * 100 : propRk;
            }
          }
        } else {
          const rawCap = capital === 'Custom' ? customCapital : capital;
          const personalSz = parseFloat(String(rawCap || '').replace(/[^0-9.]/g, ''));
          const personalRk = parseFloat(String(preferredRisk || '').replace(/[^0-9.]/g, ''));
          if (!isNaN(personalSz) && personalSz > 0) syncAccountSize = personalSz;
          if (!isNaN(personalRk) && personalRk > 0) syncRiskPct = personalRk;
        }

        if (syncAccountSize !== null && syncRiskPct !== null) {
          await supabase
            .from('watchers')
            .update({
              account_size: syncAccountSize,
              risk_percentage: syncRiskPct,
              updated_at: new Date().toISOString()
            })
            .eq('user_id', userId);
        }
      } catch (watcherSyncErr) {
        console.warn("[Preferences Sync] Non-fatal existing watcher telemetry sync failure:", watcherSyncErr);
      }

      // Synchronize React state, localStorage, and baseline dirty snapshot with the confirmed remote row
      syncPrefsStateAndLocalStorage(remoteRes.data);
      console.log(`[Preferences Sync]\nUser ID: ${userId}\nOperation: UPSERT\nStatus: SUCCESS`);

      setPrefsSaveStatus({ type: 'success', message: "Preferences saved successfully" });
      triggerNotification("Preferences saved successfully", "success");
    } catch (err: any) {
      const errMsg = `Could not save to remote server (local copy retained): ${err?.message || 'Unexpected error'}`;
      console.error(`[Preferences Sync]\nOperation: UPSERT\nStatus: FAILED\nError: ${err?.message || err}`);
      setPrefsSaveStatus({ type: 'error', message: errMsg });
      triggerNotification(errMsg, "error");
    } finally {
      isSavingPrefsRef.current = false;
      setIsSavingPrefs(false);
    }
  };

  // Toggle Preferred Sessions list
  const toggleSession = (session: string) => {
    setPreferredSessions(prev =>
      prev.includes(session) ? prev.filter(s => s !== session) : [...prev, session]
    );
  };

  // Toggle Preferred Timeframes list
  const toggleTimeframe = (tf: string) => {
    setPreferredTimeframes(prev =>
      prev.includes(tf) ? prev.filter(t => t !== tf) : [...prev, tf]
    );
  };

  // Market Watcher Add Ticker
  const handleAddPair = async (symbolToAdd: string, timeframeToWatch: string = 'H1') => {
    const cleanSymbol = normalizeSymbol(symbolToAdd);
    if (!cleanSymbol) return;

    // Check if we already have live data for this
    const live = liveRates.find(r => normalizeSymbol(r.symbol) === normalizeSymbol(cleanSymbol));

    const newPair: WatchlistItem = {
      symbol: cleanSymbol,
      name: getFullNameForSymbol(cleanSymbol),
      price: live ? live.price : 0,
      change: live ? live.change : 0,
      spread: 0,
      volatility: 'Medium',
      confidence: 0,
      direction: live ? (live.change > 0 ? 'Bullish' : live.change < 0 ? 'Bearish' : 'Neutral') : 'Neutral',
      history: live ? live.history : [],
      candles: live?.candles,
      timeframe: timeframeToWatch,
      status: live ? 'active' : 'unavailable'
    };

    setWatchlist(prev => {
      let updatedWatchlist;
      if (prev.some(w => normalizeSymbol(w.symbol) === normalizeSymbol(cleanSymbol))) {
        updatedWatchlist = prev.map(w => normalizeSymbol(w.symbol) === normalizeSymbol(cleanSymbol) ? { ...w, timeframe: timeframeToWatch } : w);
      } else {
        updatedWatchlist = [...prev, newPair];
      }
      localStorage.setItem('gaks_watchlist', JSON.stringify(updatedWatchlist));
      return updatedWatchlist;
    });

    setWatcherSearch(cleanSymbol);
      
    if (session?.user) {
      console.log(`[Watchlist Debug] Watchers before insert: ${watchlist.length}`);
      
      const doStartWatcher = async () => {
        try {
          const response = await fetch('/api/watcher/start', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${session.access_token || ''}`
            },
            body: JSON.stringify({
              userId: session.user.id,
              selectedPair: cleanSymbol,
              selectedTimeframe: timeframeToWatch
            })
          });
          
          console.log(`[Watchlist Debug] Insert response status: ${response.status}`);
          
          // Immediate refetch from DB so the UI always reflects what the DB actually stored
          await loadWatchlistFromSupabase(session.user.id);
          
          console.log(`[Watchlist Debug] Final rendered watcher count loaded from Supabase.`);
        } catch (err) {
          console.error("Error creating watcher in handleAddPair:", err);
        }
      };
      
      doStartWatcher();
    }
      
    triggerNotification(`${cleanSymbol} added to watchlist!`);
  };

  const handleRemovePair = async (symbolToRemove: string) => {
    const canonical = normalizeSymbol(symbolToRemove);
    const toDisplay = toDisplaySymbol(symbolToRemove);

    if (isAdmin) {
      if (session?.user) {
        try {
          triggerNotification(`Removing ${toDisplay}...`, 'info');

          // 1. Synchronize with backend
          const response = await fetch('/api/watcher/stop', {
            method: 'POST',
            headers: { 
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${session.access_token || ''}`
            },
            body: JSON.stringify({ 
              userId: session.user.id, 
              selected_pair: symbolToRemove,
              action: 'delete' // Treat "Remove" as "Delete" for admin to completely clear record
            })
          });

          if (!response.ok) {
            const errText = await response.text();
            throw new Error(`Sync failed: ${errText}`);
          }

          // 2. Direct database update to ensure immediate enforcement
          const { error: dbErr } = await supabase
            .from('watchers')
            .update({
              status: 'stopped',
              trade_status: 'WAITING',
              entry_price: null,
              stop_loss: null,
              take_profit: null,
              direction: null,
              opened_at: null,
              closed_at: null,
              cooldown_until: null,
              signal_message_id: null,
              last_scan_at: null,
              updated_at: new Date().toISOString()
            })
            .eq('user_id', session.user.id)
            .eq('selected_pair', symbolToRemove);

          if (dbErr) {
            throw new Error(`Database sync failed: ${dbErr.message}`);
          }

          // 3. Update UI state only on success
          setWatchlist(prev => {
            const updated = prev.filter(w => normalizeSymbol(w.symbol) !== canonical);
            localStorage.setItem('gaks_watchlist', JSON.stringify(updated));
            return updated;
          });

          triggerNotification(`${toDisplay} removed from watchlist`, 'info');

        } catch (err: any) {
          console.error("Error removing pair:", err);
          triggerNotification(`Failed to remove ${toDisplay}: ${err.message}`, "info");
        }
      }
    } else {
      // For standard users, stopping the watcher resets the entire state
      await stopAiMarketWatcher();
    }
  };

  const getFullNameForSymbol = (symbol: string): string => {
    if (!symbol) return 'Unknown Asset';
    return toDisplaySymbol(symbol);
  };

  // Helper to generate coordinates for sparkline graph
  const getSparklinePaths = (points: number[] = [], width = 100, height = 30, bounds?: { min?: number; max?: number }) => {
    if (!Array.isArray(points) || points.length === 0) {
      return { lineD: 'M 0 0', fillD: 'M 0 0 Z' };
    }
    
    // Safety check for all elements being numbers
    const validPoints = points.filter(p => typeof p === 'number' && !isNaN(p));
    if (validPoints.length === 0) {
      return { lineD: 'M 0 0', fillD: 'M 0 0 Z' };
    }

    if (validPoints.length === 1) {
      const y = height / 2;
      return { lineD: `M 0 ${y} L ${width} ${y}`, fillD: `M 0 ${y} L ${width} ${y} L ${width} ${height} L 0 ${height} Z` };
    }

    const dataMin = Math.min(...validPoints);
    const dataMax = Math.max(...validPoints);
    const min = typeof bounds?.min === 'number' && Number.isFinite(bounds.min) ? Math.min(dataMin, bounds.min) : dataMin;
    const max = typeof bounds?.max === 'number' && Number.isFinite(bounds.max) ? Math.max(dataMax, bounds.max) : dataMax;
    const range = max - min || 1;
    const coords = validPoints.map((val, i) => {
      const x = (i / (validPoints.length - 1)) * width;
      const y = height - ((val - min) / range) * (height - 6) - 3;
      return { x, y };
    });
    
    if (!coords[0]) return { lineD: 'M 0 0', fillD: 'M 0 0 Z' };

    let lineD = `M ${coords[0].x} ${coords[0].y}`;
    for (let i = 1; i < coords.length; i++) {
      const cpX = (coords[i-1].x + coords[i].x) / 2;
      lineD += ` C ${cpX} ${coords[i-1].y}, ${cpX} ${coords[i].y}, ${coords[i].x} ${coords[i].y}`;
    }
    
    const fillD = `${lineD} L ${width} ${height} L 0 ${height} Z`;
    return { lineD, fillD };
  };

  if (isResetPasswordPage) {
    return (
      <ResetPassword
        onComplete={() => {
          setIsResetPasswordPage(false);
          window.history.pushState({}, '', '/');
        }}
      />
    );
  }

  if (isAuthLoading) {
    return <AuthSkeleton />;
  }

  if (!session) {
    return (
      <Auth onAuthSuccess={(newSession) => setSession(newSession)} />
    );
  }

  return (
    <div className="min-h-svh bg-white dark:bg-[#030303] text-zinc-950 dark:text-zinc-100 flex justify-center items-start font-sans antialiased overflow-x-clip selection:bg-sky-500/20 dark:selection:bg-sky-400/20 selection:text-zinc-900 dark:selection:text-white transition-colors duration-300">
      {/* Maximum-width wrapper modeled for clean mobile layout & desktop expansion */}
      <div className={`w-full ${activeTab === 'admin' || activeTab === 'backtest' ? 'max-w-6xl' : 'max-w-md'} bg-white dark:bg-[#080808] min-h-svh pb-36 sm:border-x border-zinc-100 dark:border-zinc-900 shadow-sm relative flex flex-col transition-[max-width,background-color] duration-300`}>
        <OfflineIndicator />
        
        {/* Minimalist Header - Matches reference UI */}
        <header className="px-6 py-4 border-b border-zinc-100 dark:border-zinc-900/80 flex justify-between items-center bg-white dark:bg-[#080808] sticky top-0 z-40 transition-colors duration-300">
          <div className="flex items-center gap-1.5 cursor-pointer select-none py-0.5" onClick={() => setActiveTab('home')}>
            <img 
              src="/gaks-logo-white.png" 
              alt="Gaks" 
              className="h-6 w-auto object-contain hidden dark:block"
            />
            <img 
              src="/gaks-logo-dark.png" 
              alt="Gaks" 
              className="h-6 w-auto object-contain block dark:hidden"
            />
          </div>
          <div className="flex items-center gap-3">
            {activeTab !== 'home' && userProfile && (
              <div 
                onClick={() => setActiveTab('settings')}
                className="flex items-center gap-2 px-3 py-1 rounded-full bg-zinc-50 dark:bg-zinc-900/50 border border-zinc-200 dark:border-zinc-800/60 hover:border-zinc-300 dark:hover:border-zinc-700 transition-all cursor-pointer"
              >
                <div className="w-5 h-5 rounded-full bg-zinc-200 dark:bg-white/10 text-zinc-950 dark:text-white flex items-center justify-center text-[10px] font-semibold uppercase overflow-hidden shrink-0">
                  {profileAvatarUrl ? (
                    <img src={profileAvatarUrl} alt="" className="w-full h-full object-cover" referrerPolicy="no-referrer" />
                  ) : (
                    profileFullName ? profileFullName.charAt(0) : 'U'
                  )}
                </div>
                <span className="text-[11px] font-normal text-zinc-700 dark:text-zinc-300 max-w-[80px] truncate">{profileFullName}</span>
              </div>
            )}
            <PWAInstallButton />
            <button 
              onClick={toggleTheme}
              className="p-2 text-zinc-500 dark:text-zinc-400 hover:text-zinc-950 dark:hover:text-white transition-all rounded-xl hover:bg-zinc-100 dark:hover:bg-zinc-900 cursor-pointer" 
              title={theme === 'dark' ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
            >
              {theme === 'dark' ? <Sun className="w-4.5 h-4.5 stroke-[1.8]" /> : <Moon className="w-4.5 h-4.5 stroke-[1.8]" />}
            </button>
            <button 
              onClick={handleLogout}
              className="p-2 text-zinc-500 dark:text-zinc-400 hover:text-zinc-950 dark:hover:text-white transition-all rounded-xl hover:bg-zinc-100 dark:hover:bg-zinc-900 cursor-pointer" 
              title="Logout"
            >
              <LogOut className="w-4.5 h-4.5 stroke-[1.8]" />
            </button>
          </div>
        </header>

        {/* Global Floating Toast Notification */}
        {showNotification && (
          <div
            role={showNotification.type === 'error' ? 'alert' : 'status'}
            className={`fixed top-20 left-1/2 -translate-x-1/2 z-50 w-[90%] max-w-sm px-4 py-3 rounded-xl bg-zinc-900 border flex items-center gap-2.5 animate-toast-enter fade-group ${
              showNotification.type === 'error'
                ? 'border-rose-500/35 shadow-tint-risk'
                : showNotification.type === 'success'
                ? 'border-emerald-500/35 shadow-tint-profit'
                : 'border-sky-500/30 shadow-tint-accent'
            }`}
          >
            <div className={`p-1 rounded-full shrink-0 ${
              showNotification.type === 'success'
                ? 'bg-emerald-500/20 text-emerald-400'
                : showNotification.type === 'error'
                ? 'bg-rose-500/20 text-rose-400'
                : 'bg-sky-500/15 text-sky-400'
            }`}>
              {showNotification.type === 'error' ? (
                <AlertTriangle className="w-4 h-4 stroke-[2.5]" />
              ) : (
                <Check className="w-4 h-4 stroke-[2.5]" />
              )}
            </div>
            <span className="text-xs font-normal text-zinc-200 leading-snug">
              <strong className="font-semibold text-white mr-1">
                {showNotification.type === 'error' ? 'Error:' : showNotification.type === 'success' ? 'Confirmed:' : 'Notice:'}
              </strong>
              {showNotification.message}
            </span>
          </div>
        )}

        {/* Dynamic scanning indicator */}
        {isAnalyzing && (
          <div className="fixed inset-0 bg-black/80 z-50 flex flex-col items-center justify-center p-6 backdrop-blur-sm fade-group animate-fade-in">
            <div className="w-16 h-16 rounded-full border-4 border-zinc-800 border-t-white animate-spin mb-6"></div>
            <h3 className="text-lg font-semibold tracking-tight text-white mb-2">Analyzing Markets...</h3>
            <p className="text-xs font-normal text-zinc-400 text-center max-w-xs leading-relaxed">
              Scanning technical oscillators, volume profiles, and historical candle patterns for perfect entries.
            </p>
          </div>
        )}

        {/* Main Content Scroll Container */}
        <main className="flex-1 px-6 pt-6">

          {/* ==================== TAB 1: HOME ==================== */}
          {activeTab === 'home' && (
            <div className="space-y-6 animate-fade-in pb-8">
              
              {/* Live markets status & date row */}
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                <div className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full border border-zinc-200 dark:border-zinc-800/80 bg-zinc-50 dark:bg-[#121214] w-fit">
                  <span className="w-1.5 h-1.5 rounded-full bg-white animate-pulse shadow-[0_0_8px_rgba(255,255,255,0.8)]"></span>
                  <span className="text-[13px] text-zinc-600 dark:text-zinc-300 font-normal tracking-normal">Live · markets open</span>
                </div>
                <span className="text-[13px] text-zinc-400 dark:text-zinc-500 font-normal tracking-normal">
                  Updated {formattedTime}
                </span>
              </div>

              {/* Title & Description Header */}
              <div className="space-y-2">
                <h1 className="text-[32px] sm:text-[36px] font-semibold tracking-[-0.035em] text-zinc-950 dark:text-white leading-[1.15] font-sans max-w-[280px] sm:max-w-md">
                  Good signal, good trade.
                </h1>
                <p className="text-[15px] sm:text-[16px] font-normal tracking-[-0.01em] text-zinc-500 dark:text-zinc-400 leading-[1.45] max-w-[340px] sm:max-w-lg">
                  Your AI-curated view of the forex market — refreshed every few seconds.
                </p>
              </div>

              {/* Action Buttons - matched proportions and single-line safe */}
              <div className="flex gap-3">
                <button
                  onClick={handleRefresh}
                  disabled={isRefreshing}
                  className="h-11 sm:h-12 flex-1 min-w-0 flex items-center justify-center gap-2 px-4 sm:px-5 rounded-full border border-zinc-200 dark:border-zinc-800/80 bg-zinc-50 dark:bg-[#141416] text-[13px] sm:text-[15px] font-medium tracking-[-0.01em] text-zinc-950 dark:text-white hover:bg-zinc-100 dark:hover:bg-[#1f1f22] hover:border-zinc-300 dark:hover:border-zinc-700 transition-colors cursor-pointer shadow-sm whitespace-nowrap"
                >
                  <RefreshCw className={`w-4 h-4 stroke-[1.8] shrink-0 ${isRefreshing ? 'animate-spin' : ''}`} />
                  <span>Refresh</span>
                </button>
                {isAdmin && (
                  <button
                    onClick={handleQuickAnalyze}
                    className="h-11 sm:h-12 flex-1 min-w-0 flex items-center justify-center gap-2 px-4 sm:px-5 rounded-full bg-zinc-950 dark:bg-white text-[13px] sm:text-[15px] font-semibold tracking-[-0.01em] text-white dark:text-black hover:bg-zinc-800 dark:hover:bg-zinc-100 transition-colors cursor-pointer shadow-md whitespace-nowrap"
                  >
                    <Zap className="w-4 h-4 stroke-[2] shrink-0 fill-current opacity-15 dark:fill-black/15" />
                    <span>Quick Analyze</span>
                  </button>
                )}
              </div>

              {/* AI Quick Scan recommendation result if present (Admin Only) */}
              {isAdmin && analysisResult && (
                <div className="p-4 rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/30 flex gap-3.5 items-start">
                  <div className="p-2 rounded-xl bg-amber-500/10 text-amber-500 dark:text-amber-400 shrink-0">
                    <Sparkles className="w-4 h-4" />
                  </div>
                  <div className="space-y-1">
                    <h4 className="text-xs font-bold text-zinc-950 dark:text-white uppercase tracking-wider">Gaks AI Recommendation</h4>
                    <p className="text-xs text-zinc-600 dark:text-zinc-300 leading-relaxed">{analysisResult}</p>
                  </div>
                </div>
              )}

              {/* Live Rates Card Deck */}
              <div className="space-y-3.5">
                <div className="flex justify-between items-end">
                  <div className="space-y-0.5">
                    <h2 className="text-[19px] sm:text-[21px] font-semibold tracking-[-0.025em] text-zinc-950 dark:text-white font-sans">Live Rates</h2>
                    <p className="text-[13px] text-zinc-500 font-normal tracking-normal">Major forex pairs</p>
                  </div>
                  
                  {/* Quick-switch timeframe toggle */}
                  <div className="flex bg-zinc-100 dark:bg-zinc-900/50 p-1 rounded-xl border border-zinc-200 dark:border-zinc-800/60">
                    {[
                      { label: 'M15', interval: '15m', range: '5d' },
                      { label: 'H1', interval: '1h', range: '5d' },
                      { label: 'H4', interval: '1h', range: '14d' }
                    ].map((tf) => (
                      <button
                        key={tf.label}
                        onClick={() => setSparklineTimeframe(tf)}
                        className={`px-3 py-1 text-[11px] font-bold rounded-lg transition-all ${
                          sparklineTimeframe.label === tf.label
                            ? 'bg-white dark:bg-zinc-800 text-zinc-950 dark:text-white shadow-sm'
                            : 'text-zinc-500 hover:text-zinc-700 dark:hover:text-zinc-300'
                        }`}
                      >
                        {tf.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-3.5">
                  {isRatesLoading && liveRates.length === 0 ? (
                    [1, 2, 3].map(i => (
                      <div
                        key={i}
                        className="p-6 rounded-3xl border border-zinc-100 dark:border-zinc-800/60 bg-zinc-50/50 dark:bg-[#111113]/60 animate-pulse flex flex-col justify-between min-h-[140px]"
                      >
                        <div className="flex justify-between items-start">
                          <div className="space-y-2">
                            <div className="h-5 w-24 bg-zinc-200 dark:bg-zinc-800 rounded-lg"></div>
                            <div className="h-3 w-32 bg-zinc-100 dark:bg-zinc-900 rounded-md"></div>
                          </div>
                          <div className="h-6 w-16 bg-zinc-200/80 dark:bg-zinc-800/80 rounded-full"></div>
                        </div>
                        <div className="mt-6 flex items-end justify-between gap-4">
                          <div className="w-1/2 h-10 bg-zinc-100/80 dark:bg-zinc-900/80 rounded-xl"></div>
                          <div className="space-y-2 flex flex-col items-end">
                            <div className="h-7 w-28 bg-zinc-200 dark:bg-zinc-800 rounded-lg"></div>
                            <div className="h-4 w-16 bg-zinc-100 dark:bg-zinc-900 rounded-md"></div>
                          </div>
                        </div>
                      </div>
                    ))
                  ) : (
                    liveRates.map(pair => {
                      const isNegativeChange = pair.change < 0;
                      const chartColor = pair.sentiment === 'Bullish' ? "#10b981" : pair.sentiment === 'Bearish' ? "#ef4444" : "#71717a";
                      const { lineD, fillD } = getSparklinePaths(pair.history, 110, 28);

                      return (
                        <div
                          key={pair.symbol}
                          className="p-6 rounded-3xl border border-zinc-200 dark:border-zinc-800/80 bg-zinc-50 dark:bg-[#111113]/90 relative overflow-hidden flex flex-col justify-between hover:border-zinc-300 dark:hover:border-zinc-700 transition-colors shadow-lg"
                        >
                          {/* Top Info Row */}
                          <div className="flex justify-between items-start gap-2 z-10">
                            <div className="space-y-0.5 min-w-0">
                              <h3 className="text-[17px] sm:text-[18px] font-semibold text-zinc-950 dark:text-white tracking-[-0.02em] font-sans">{pair.symbol}</h3>
                              <p className="text-[13px] text-zinc-500 font-normal tracking-normal truncate">{pair.name}</p>
                            </div>
                            <span className={`px-3 py-1 rounded-full text-[12px] font-medium tracking-normal border flex items-center gap-1.5 shrink-0 ${
                              pair.sentiment === 'Bullish'
                                ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-400 border-emerald-200 dark:border-emerald-900/70'
                                : pair.sentiment === 'Bearish'
                                ? 'bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-400 border-rose-200 dark:border-rose-900/70'
                                : 'bg-zinc-100 dark:bg-[#1a1a1e] text-zinc-600 dark:text-zinc-300 border-zinc-200 dark:border-zinc-800'
                            }`}>
                              {pair.sentiment === 'Bullish' && <TrendingUpIcon className="w-3.5 h-3.5 shrink-0" />}
                              {pair.sentiment === 'Bearish' && <TrendingDown className="w-3.5 h-3.5 shrink-0" />}
                              {pair.sentiment === 'Neutral' && <Minus className="w-3.5 h-3.5 shrink-0" />}
                              <span>{pair.sentiment}</span>
                            </span>
                          </div>

                          {/* Bottom Row: Eased Chart Area & Tabular Rate Display */}
                          <div className="mt-6 flex items-end justify-between gap-4">
                            {/* Left Curve Plot (Visual Sparkline with cubic eased fade) */}
                            <div className="w-1/2 max-w-[180px] h-12 opacity-90">
                              <svg className="w-full h-full overflow-visible" viewBox="0 0 110 28" preserveAspectRatio="none">
                                <defs>
                                  <linearGradient id={`grad-${pair.symbol}`} x1="0" y1="0" x2="0" y2="1">
                                    <stop offset="0%" stopColor={chartColor} stopOpacity="0.28"/>
                                    <stop offset="28%" stopColor={chartColor} stopOpacity="0.16"/>
                                    <stop offset="58%" stopColor={chartColor} stopOpacity="0.06"/>
                                    <stop offset="84%" stopColor={chartColor} stopOpacity="0.015"/>
                                    <stop offset="100%" stopColor={chartColor} stopOpacity="0"/>
                                  </linearGradient>
                                </defs>
                                <path d={fillD} fill={`url(#grad-${pair.symbol})`} />
                                <path d={lineD} fill="none" stroke={chartColor} strokeWidth="1.2" />
                              </svg>
                            </div>

                            {/* Right Rate / Badge Column */}
                            <div className="text-right space-y-1 z-10">
                              {pair.status === 'unavailable' ? (
                                <div className="text-[12px] font-medium text-zinc-500 uppercase tracking-wider">Data unavailable</div>
                              ) : (
                                <>
                                  <div className="text-[24px] sm:text-[26px] font-semibold text-zinc-950 dark:text-white tracking-[-0.03em] font-mono">{pair.price.toLocaleString(undefined, { minimumFractionDigits: pair.price > 10 ? 2 : 4 })}</div>
                                  <div className={`text-[13px] sm:text-[14px] font-medium tracking-normal font-mono flex items-center justify-end gap-1 ${isNegativeChange ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
                                    {isNegativeChange ? <ArrowDownRight className="w-4 h-4 stroke-[2]" /> : <ArrowUpRight className="w-4 h-4 stroke-[2]" />}
                                    <span>{isNegativeChange ? '' : '+'}{pair.change.toFixed(2)}%</span>
                                  </div>
                                </>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>

              {/* Top Movers Section */}
              <div className="p-6 rounded-3xl border border-zinc-200 dark:border-zinc-800/80 bg-zinc-50/50 dark:bg-[#111113]/80 space-y-4">
                <div className="flex justify-between items-baseline">
                  <h3 className="text-[16px] sm:text-[17px] font-semibold tracking-[-0.02em] text-zinc-950 dark:text-white font-sans">Top Movers</h3>
                  <span className="text-[12px] text-zinc-500 font-normal tracking-normal">Biggest % change today</span>
                </div>
                <div className="divide-y divide-zinc-200 dark:divide-zinc-900">
                  {isRatesLoading && liveRates.length === 0 ? (
                    <div className="space-y-3 py-2 animate-pulse">
                      {[1, 2, 3, 4].map(i => (
                        <div key={i} className="flex justify-between items-center py-2.5">
                          <div className="space-y-1.5">
                            <div className="h-4 w-16 bg-zinc-200 dark:bg-zinc-800 rounded"></div>
                            <div className="h-2.5 w-24 bg-zinc-100 dark:bg-zinc-900 rounded"></div>
                          </div>
                          <div className="space-y-1.5 flex flex-col items-end">
                            <div className="h-4 w-14 bg-zinc-200 dark:bg-zinc-800 rounded"></div>
                            <div className="h-2.5 w-10 bg-zinc-100 dark:bg-zinc-900 rounded"></div>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : liveRates.filter(r => r.status !== 'unavailable' && r.price > 0).length > 0 ? (
                    [...liveRates]
                      .filter(r => r.status !== 'unavailable' && r.price > 0)
                      .sort((a, b) => Math.abs(b.change) - Math.abs(a.change))
                      .slice(0, 5)
                      .map((mover, idx) => (
                        <div key={idx} className="py-3 flex justify-between items-center first:pt-0 last:pb-0">
                          <div>
                            <div className="text-[14px] sm:text-[15px] font-semibold tracking-[-0.015em] text-zinc-950 dark:text-white">{mover.symbol}</div>
                            <div className="text-[12px] text-zinc-500 font-normal tracking-normal">{mover.name}</div>
                          </div>
                          <div className="text-right">
                            <div className="text-[14px] sm:text-[15px] font-semibold tracking-[-0.02em] text-zinc-950 dark:text-white tabular-nums">{mover.price.toLocaleString(undefined, { minimumFractionDigits: mover.price > 10 ? 2 : 4 })}</div>
                            <div className={`text-[13px] font-medium tracking-normal tabular-nums ${mover.change >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
                              {mover.change >= 0 ? '+' : ''}{mover.change.toFixed(2)}%
                            </div>
                          </div>
                        </div>
                      ))
                  ) : (
                    <div className="py-8 text-center text-zinc-500 text-xs font-medium">
                      Gathering market movement data...
                    </div>
                  )}
                </div>
              </div>

              {/* Trending Pairs Grid */}
              <div className="p-6 rounded-3xl border border-zinc-200 dark:border-zinc-800/80 bg-zinc-50/50 dark:bg-[#111113]/80 space-y-4">
                <div className="flex flex-col">
                  <span className="text-[19px] sm:text-[21px] font-semibold tracking-[-0.025em] text-zinc-950 dark:text-white font-sans">Trending Pairs</span>
                  <span className="text-[13px] text-zinc-500 mt-0.5 font-normal tracking-normal">What traders are watching</span>
                </div>

                <div className="grid grid-cols-2 gap-4">
                  {isRatesLoading && liveRates.length === 0 ? (
                    [1, 2, 3, 4].map(i => (
                      <div key={i} className="p-4 rounded-2xl border border-zinc-100 dark:border-zinc-800/60 bg-zinc-100/60 dark:bg-[#161618]/60 flex flex-col justify-between h-24 sm:h-28 animate-pulse">
                        <div className="flex justify-between items-center">
                          <div className="h-4 w-14 bg-zinc-200 dark:bg-zinc-800 rounded"></div>
                          <div className="h-3 w-10 bg-zinc-100 dark:bg-zinc-900 rounded"></div>
                        </div>
                        <div className="w-full h-8 bg-zinc-200/80 dark:bg-zinc-900/80 rounded-lg mt-3"></div>
                      </div>
                    ))
                  ) : liveRates.filter(r => r.status !== 'unavailable' && r.price > 0).length > 0 ? (
                    liveRates.filter(r => r.status !== 'unavailable' && r.price > 0).slice(0, 4).map((trend, idx) => {
                      const isBearish = trend.change < 0;
                      const { lineD, fillD } = getSparklinePaths(trend.history.length > 0 ? trend.history : [10, 10, 10], 80, 18);
                      return (
                        <div key={idx} className="p-4 rounded-2xl border border-zinc-200 dark:border-zinc-800/80 bg-zinc-50 dark:bg-[#161618] relative overflow-hidden flex flex-col justify-between h-24 sm:h-28 hover:border-zinc-300 dark:hover:border-zinc-700 transition-all shadow-sm">
                          <div className="flex justify-between items-center z-10">
                            <span className="text-[14px] sm:text-[15px] font-semibold tracking-[-0.02em] text-zinc-950 dark:text-white">{trend.symbol}</span>
                            <span className={`text-[13px] font-medium font-mono tracking-normal ${isBearish ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
                              {trend.change >= 0 ? '+' : ''}{trend.change.toFixed(2)}%
                            </span>
                          </div>
                          {/* Mini Sparkline in trend cards - eased gradient fade */}
                          <div className="h-8 sm:h-10 w-full opacity-90 z-0 mt-2">
                            {trend.history.length > 0 && (
                              <svg className="w-full h-full overflow-visible" viewBox="0 0 80 18" preserveAspectRatio="none">
                                <defs>
                                  <linearGradient id={`trend-grad-${idx}`} x1="0" y1="0" x2="0" y2="1">
                                    <stop offset="0%" stopColor={isBearish ? "#f43f5e" : "#10b981"} stopOpacity="0.28"/>
                                    <stop offset="30%" stopColor={isBearish ? "#f43f5e" : "#10b981"} stopOpacity="0.15"/>
                                    <stop offset="62%" stopColor={isBearish ? "#f43f5e" : "#10b981"} stopOpacity="0.05"/>
                                    <stop offset="86%" stopColor={isBearish ? "#f43f5e" : "#10b981"} stopOpacity="0.01"/>
                                    <stop offset="100%" stopColor={isBearish ? "#f43f5e" : "#10b981"} stopOpacity="0"/>
                                  </linearGradient>
                                </defs>
                                <path d={fillD} fill={`url(#trend-grad-${idx})`} />
                                <path d={lineD} fill="none" stroke={isBearish ? "#f43f5e" : "#10b981"} strokeWidth="1.2" />
                              </svg>
                            )}
                          </div>
                        </div>
                      );
                    })
                  ) : (
                    <div className="col-span-2 py-6 text-center text-zinc-500 text-xs font-medium">Awaiting trend data...</div>
                  )}
                </div>
              </div>

              {/* Market Heatmap Section */}
              <div className="p-6 rounded-3xl border border-zinc-200 dark:border-zinc-800/80 bg-white dark:bg-[#111113]/80 space-y-4">
                <div className="flex flex-col">
                  <span className="text-[19px] sm:text-[21px] font-semibold tracking-[-0.025em] text-zinc-950 dark:text-white font-sans">Market Heatmap</span>
                  <span className="text-[13px] text-zinc-500 dark:text-zinc-400 mt-0.5 font-normal tracking-normal">Performance at a glance</span>
                </div>

                <div className="grid grid-cols-3 sm:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-2">
                  {isRatesLoading && liveRates.length === 0 ? (
                    [1, 2, 3, 4, 5, 6].map(i => (
                      <div key={i} className="aspect-square rounded-2xl bg-zinc-100 dark:bg-zinc-900/50 border border-zinc-200/40 dark:border-zinc-800/40 flex flex-col justify-center items-center p-2 animate-pulse gap-1">
                        <div className="h-3 w-8 bg-zinc-200 dark:bg-zinc-800 rounded"></div>
                        <div className="h-2.5 w-6 bg-zinc-100 dark:bg-zinc-900 rounded"></div>
                      </div>
                    ))
                  ) : liveRates.filter(r => r.status !== 'unavailable' && r.price > 0).length > 0 ? (
                    liveRates.filter(r => r.status !== 'unavailable' && r.price > 0).slice(0, 18).map((pair, idx) => {
                      const isBearish = pair.change < 0;
                      const absChange = Math.abs(pair.change);
                      const shadeStyle = isBearish
                        ? absChange < 0.25 ? 'bg-rose-600/35 shadow-tint-risk' : absChange < 0.75 ? 'bg-rose-600/55 shadow-tint-risk' : absChange < 1.5 ? 'bg-rose-600/75 shadow-tint-risk' : 'bg-rose-600 shadow-tint-risk'
                        : absChange < 0.25 ? 'bg-emerald-600/35 shadow-tint-profit' : absChange < 0.75 ? 'bg-emerald-600/55 shadow-tint-profit' : absChange < 1.5 ? 'bg-emerald-600/75 shadow-tint-profit' : 'bg-emerald-600 shadow-tint-profit';

                      return (
                        <div
                          key={idx}
                          className={`aspect-[4/3] rounded-2xl p-3 flex flex-col justify-between transition-transform duration-200 ease-out hover:scale-[1.03] cursor-pointer ${shadeStyle}`}
                        >
                          <div className="flex justify-between items-start">
                            <span className="text-[10px] sm:text-[11px] font-bold text-white tracking-wide">{pair.symbol}</span>
                            {isBearish ? <TrendingDown className="w-3 h-3 text-white/90" /> : <TrendingUpIcon className="w-3 h-3 text-white/90" />}
                          </div>
                          <div className="text-[12px] sm:text-[13px] font-bold font-mono text-white text-right">
                             {pair.change >= 0 ? '+' : ''}{pair.change.toFixed(2)}%
                          </div>
                        </div>
                      );
                    })
                  ) : (
                    <div className="col-span-3 sm:col-span-4 lg:col-span-6 py-8 text-center text-zinc-400 dark:text-zinc-500 text-xs font-medium">Generating heatmap from live data...</div>
                  )}
                </div>
              </div>

            </div>
          )}

          {/* ==================== TAB 2: STRATEGY ==================== */}
          {activeTab === 'strategy' && (
            <StrategyTab
              userId={session?.user?.id || ''}
              supabase={supabase}
              strategies={strategies}
              selectedStrategyId={selectedStrategyId}
              activeStrategyId={activeStrategyId}
              lastSavedStrategyText={lastSavedStrategyText}
              GAKS_DEFAULT_STRATEGY={GAKS_DEFAULT_STRATEGY}
              strategyTextareaRef={strategyTextareaRef}
              handleClearStrategy={handleClearStrategy}
              handleRestoreStrategy={handleRestoreStrategy}
              handleSetActiveStrategy={handleSetActiveStrategy}
              handleStrategyTextChange={handleStrategyTextChange}
              saveStrategyPlaybook={saveStrategyPlaybook}
              capital={capital}
              setCapital={setCapital}
              customCapital={customCapital}
              setCustomCapital={setCustomCapital}
              preferredRisk={preferredRisk}
              setPreferredRisk={setPreferredRisk}
              maxDailyLoss={maxDailyLoss}
              setMaxDailyLoss={setMaxDailyLoss}
              riskReward={riskReward}
              setRiskReward={setRiskReward}
              positionMode={positionMode}
              setPositionMode={setPositionMode}
              fixedLotSize={fixedLotSize}
              setFixedLotSize={setFixedLotSize}
              accountType={accountType}
              setAccountType={setAccountType}
              propFirmName={propFirmName}
              setPropFirmName={setPropFirmName}
              propFirmAccountPhase={propFirmAccountPhase}
              setPropFirmAccountPhase={setPropFirmAccountPhase}
              propFirmAccountSize={propFirmAccountSize}
              setPropFirmAccountSize={setPropFirmAccountSize}
              propFirmProfitTarget={propFirmProfitTarget}
              setPropFirmProfitTarget={setPropFirmProfitTarget}
              propFirmProfitTargetType={propFirmProfitTargetType}
              setPropFirmProfitTargetType={setPropFirmProfitTargetType}
              propFirmDailyLossLimit={propFirmDailyLossLimit}
              setPropFirmDailyLossLimit={setPropFirmDailyLossLimit}
              propFirmDailyLossLimitType={propFirmDailyLossLimitType}
              setPropFirmDailyLossLimitType={setPropFirmDailyLossLimitType}
              propFirmDailyLossCalcBasis={propFirmDailyLossCalcBasis}
              setPropFirmDailyLossCalcBasis={setPropFirmDailyLossCalcBasis}
              propFirmDailyResetTime={propFirmDailyResetTime}
              setPropFirmDailyResetTime={setPropFirmDailyResetTime}
              propFirmDailyResetTimezone={propFirmDailyResetTimezone}
              setPropFirmDailyResetTimezone={setPropFirmDailyResetTimezone}
              propFirmMaxDrawdown={propFirmMaxDrawdown}
              setPropFirmMaxDrawdown={setPropFirmMaxDrawdown}
              propFirmDrawdownType={propFirmDrawdownType}
              setPropFirmDrawdownType={setPropFirmDrawdownType}
              propFirmDrawdownCalcBasis={propFirmDrawdownCalcBasis}
              setPropFirmDrawdownCalcBasis={setPropFirmDrawdownCalcBasis}
              propFirmRiskPerTrade={propFirmRiskPerTrade}
              setPropFirmRiskPerTrade={setPropFirmRiskPerTrade}
              propFirmRiskPerTradeType={propFirmRiskPerTradeType}
              setPropFirmRiskPerTradeType={setPropFirmRiskPerTradeType}
              propFirmMaxTradesPerDay={propFirmMaxTradesPerDay}
              setPropFirmMaxTradesPerDay={setPropFirmMaxTradesPerDay}
              propFirmNewsRestriction={propFirmNewsRestriction}
              setPropFirmNewsRestriction={setPropFirmNewsRestriction}
              propFirmNewsBufferBefore={propFirmNewsBufferBefore}
              setPropFirmNewsBufferBefore={setPropFirmNewsBufferBefore}
              propFirmNewsBufferAfter={propFirmNewsBufferAfter}
              setPropFirmNewsBufferAfter={setPropFirmNewsBufferAfter}
              propFirmAdaptiveRiskEnabled={propFirmAdaptiveRiskEnabled}
              setPropFirmAdaptiveRiskEnabled={setPropFirmAdaptiveRiskEnabled}
              propFirmNormalBudgetPct={propFirmNormalBudgetPct}
              setPropFirmNormalBudgetPct={setPropFirmNormalBudgetPct}
              propFirmStrongBudgetPct={propFirmStrongBudgetPct}
              setPropFirmStrongBudgetPct={setPropFirmStrongBudgetPct}
              propFirmCautiousBudgetPct={propFirmCautiousBudgetPct}
              setPropFirmCautiousBudgetPct={setPropFirmCautiousBudgetPct}
              propFirmConsecutiveLossThreshold={propFirmConsecutiveLossThreshold}
              setPropFirmConsecutiveLossThreshold={setPropFirmConsecutiveLossThreshold}
              propRiskRefreshTrigger={propRiskRefreshTrigger}
              personalNewsRestriction={personalNewsRestriction}
              setPersonalNewsRestriction={setPersonalNewsRestriction}
              personalNewsBufferBefore={personalNewsBufferBefore}
              setPersonalNewsBufferBefore={setPersonalNewsBufferBefore}
              personalNewsBufferAfter={personalNewsBufferAfter}
              setPersonalNewsBufferAfter={setPersonalNewsBufferAfter}
              highSpreadProtectionEnabled={highSpreadProtectionEnabled}
              setHighSpreadProtectionEnabled={setHighSpreadProtectionEnabled}
              maxSpreadPips={maxSpreadPips}
              setMaxSpreadPips={setMaxSpreadPips}
              symbolSpreadLimits={symbolSpreadLimits}
              setSymbolSpreadLimits={setSymbolSpreadLimits}
              zoneBoundaryMode={zoneBoundaryMode}
              setZoneBoundaryMode={setZoneBoundaryMode}
              preferredSessions={preferredSessions}
              toggleSession={toggleSession}
              preferredTimeframes={preferredTimeframes}
              toggleTimeframe={toggleTimeframe}
              isPrefsDirty={isPrefsDirty}
              isSavingPrefs={isSavingPrefs}
              prefsSaveStatus={prefsSaveStatus}
              savePreferences={savePreferences}
              triggerNotification={triggerNotification}
              isAdmin={isAdmin}
            />
          )}

          {/* ==================== TAB 3: MARKET WATCHER ==================== */}
          {activeTab === 'watcher' && (
            <WatcherTab
              isTelegramLoading={isTelegramLoading}
              telegramConnection={telegramConnection}
              isTelegramConnecting={isTelegramConnecting}
              isTelegramDisconnecting={isTelegramDisconnecting}
              handleConnectTelegram={handleConnectTelegram}
              handleDisconnectTelegram={handleDisconnectTelegram}
              telegramSuccessMessage={telegramSuccessMessage}
              telegramErrorMessage={telegramErrorMessage}
              telegramPendingLink={telegramPendingLink}
              isWatcherActive={isWatcherActive}
              watcherTradeStatus={watcherTradeStatus}
              watcherSearch={watcherSearch}
              setWatcherSearch={setWatcherSearch}
              watcherTimeframe={watcherTimeframe}
              setWatcherTimeframe={setWatcherTimeframe}
              watcherLastScanAt={watcherLastScanAt}
              watcherLastCandle={watcherLastCandle}
              watcherErrorMessage={watcherErrorMessage}
              isTimeframeMismatch={isTimeframeMismatch}
              compiledStrategyTimeframes={compiledStrategyTimeframes}
              watchlist={watchlist}
              stopAiMarketWatcher={stopAiMarketWatcher}
              startAiMarketWatcher={startAiMarketWatcher}
              isAdmin={isAdmin}
              triggerNotification={triggerNotification}
              getSparklinePaths={getSparklinePaths}
              handleRemovePair={handleRemovePair}
              geminiKeyExists={geminiKeyExists}
              onGoToSettings={() => setActiveTab('settings')}
              activeTrade={activeTrade}
              watcherZone={watcherZone}
              persistedZones={watcherPersistedZones}
              onResolveTrade={handleResolveTrade}
              isResolvingTrade={isResolvingTrade}
              userId={session?.user?.id}
              accessToken={session?.access_token}
            />
          )}

          {/* ==================== TAB 5: SETTINGS & PROFILE ==================== */}
          {activeTab === 'settings' && (
            <SettingsTab
              profileAvatarUrl={profileAvatarUrl}
              setProfileAvatarUrl={setProfileAvatarUrl}
              profileFullName={profileFullName}
              setProfileFullName={setProfileFullName}
              profilePlan={profilePlan}
              setProfilePlan={setProfilePlan}
              session={session}
              handleUpdateProfile={handleUpdateProfile}
              isProfileUpdating={isProfileUpdating}
              analysisMode={analysisMode}
              setAnalysisMode={setAnalysisMode}
              savePreferences={savePreferences}
              isSavingPrefs={isSavingPrefs}
              prefsSaveStatus={prefsSaveStatus}
              geminiKey={geminiKey}
              setGeminiKey={setGeminiKey}
              geminiKeyExists={geminiKeyExists}
              geminiMaskedKey={geminiMaskedKey}
              geminiSavedCredType={geminiSavedCredType}
              handleSaveGeminiKey={handleSaveGeminiKey}
              isGeminiKeySaving={isGeminiKeySaving}
              handleLogout={handleLogout}
              theme={theme}
              toggleTheme={toggleTheme}
              handleTestGeminiKey={handleTestGeminiKey}
              handleRetrySavedGeminiVerification={handleRetrySavedGeminiVerification}
              isGeminiKeyTesting={isGeminiKeyTesting}
              geminiTestResult={geminiTestResult}
              geminiStatus={geminiStatus}
              handleDeleteGeminiKey={handleDeleteGeminiKey}
              geminiSaveError={geminiKeyError}
              geminiSaveSuccess={geminiKeySuccess}
              telegramConnection={telegramConnection}
              isTelegramLoading={isTelegramLoading}
              isTelegramConnecting={isTelegramConnecting}
              isTelegramDisconnecting={isTelegramDisconnecting}
              telegramSuccessMessage={telegramSuccessMessage}
              telegramErrorMessage={telegramErrorMessage}
              telegramPendingLink={telegramPendingLink}
              handleConnectTelegram={handleConnectTelegram}
              handleDisconnectTelegram={handleDisconnectTelegram}
              handleRefreshTelegramStatus={handleRefreshTelegramStatus}
            />
          )}

          {/* ==================== TAB 5: ADMIN (ADMIN ONLY) ==================== */}
          {activeTab === 'admin' && (
            isAdmin ? (
              <AdminDashboard userProfile={userProfile} session={session} authLoading={isAuthLoading} initialTab={adminInitialTab} />
            ) : (
              <div className="p-8 rounded-3xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#0c0c0e]/60 space-y-4 text-center my-8">
                <Shield className="w-10 h-10 text-zinc-400 mx-auto" />
                <h3 className="text-base font-semibold text-zinc-900 dark:text-white">Access Restricted</h3>
                <p className="text-xs text-zinc-500 max-w-md mx-auto">
                  The Admin dashboard is restricted to administrators.
                </p>
                <button
                  onClick={() => setActiveTab('home')}
                  className="px-4 py-2 text-xs font-semibold rounded-xl bg-zinc-900 text-white dark:bg-white dark:text-zinc-900 hover:opacity-90 transition-all inline-flex items-center gap-2"
                >
                  Return to Home
                </button>
              </div>
            )
          )}

          {/* ==================== TAB 6: BACKTEST ==================== */}
          {activeTab === 'backtest' && (
            session?.user ? (
              <div className="space-y-6">
                <div className="flex justify-between items-center mb-2 px-1">
                  <div>
                    <h2 className="text-base font-bold tracking-tight text-zinc-900 dark:text-white flex items-center gap-2">
                      <Layers className="w-5 h-5 text-sky-500" />
                      Gaks AI Backtesting Studio
                    </h2>
                    <p className="text-[11px] text-zinc-500 mt-0.5">
                      {isAdmin
                        ? 'Analyze verified historical signal outcomes and run deterministic candle-based simulations.'
                        : 'Analyze your historical signal performance and simulate starting capital & risk compounding.'}
                    </p>
                  </div>
                </div>
                <BacktestPage 
                  fetchWithAuth={fetchWithAuth} 
                  showToast={showToast}
                  isAdmin={isAdmin}
                  // Configured Risk Sync
                  accountType={accountType}
                  globalCapital={capital === 'Custom' ? customCapital : capital}
                  globalRisk={preferredRisk}
                  propFirmAccountSize={propFirmAccountSize}
                  propFirmRiskPerTrade={propFirmRiskPerTrade}
                  globalPositionMode={positionMode}
                  globalFixedLotSize={fixedLotSize}
                  globalRR={riskReward}
                />
              </div>
            ) : (
              <div className="p-8 rounded-3xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#0c0c0e]/60 space-y-4 text-center my-8">
                <Shield className="w-10 h-10 text-zinc-400 mx-auto" />
                <h3 className="text-base font-semibold text-zinc-900 dark:text-white">Sign In Required</h3>
                <p className="text-xs text-zinc-500 max-w-md mx-auto">
                  Please sign in to inspect your historical signal backtesting metrics.
                </p>
                <button
                  onClick={() => setActiveTab('home')}
                  className="px-4 py-2 text-xs font-semibold rounded-xl bg-zinc-900 text-white dark:bg-white dark:text-zinc-900 hover:opacity-90 transition-all inline-flex items-center gap-2"
                >
                  Return to Home
                </button>
              </div>
            )
          )}

        </main>

        {/* Floating/Bottom Navigation Bar - Matches minimalist reference UI */}
        <nav className="fixed bottom-3 sm:bottom-4 left-2 sm:left-4 right-2 sm:right-4 mx-auto w-auto max-w-[440px] bg-white/95 dark:bg-[#0c0c0e]/95 backdrop-blur-md border border-zinc-200 dark:border-zinc-800 px-1.5 sm:px-3 py-1.5 z-50 rounded-full flex justify-between items-center shadow-lg">
          <button
            onClick={() => setActiveTab('home')}
            className={`flex-1 min-w-0 flex flex-col items-center cursor-pointer transition-colors ${
              activeTab === 'home'
                ? 'text-zinc-950 dark:text-white'
                : 'text-zinc-500 hover:text-zinc-700 dark:text-zinc-400 dark:hover:text-zinc-200'
            }`}
          >
            <div className={`py-1 sm:py-1.5 px-1 sm:px-2.5 rounded-xl sm:rounded-2xl flex flex-col items-center gap-0.5 sm:gap-1 transition-colors w-full ${
              activeTab === 'home' ? 'bg-zinc-100 dark:bg-[#1a1a1e] text-zinc-950 dark:text-white shadow-xs' : ''
            }`}>
              <HomeIcon className="w-3.5 h-3.5 sm:w-4 sm:h-4 stroke-[1.8] shrink-0" />
              <span className="text-[10px] font-medium tracking-tight whitespace-nowrap">Home</span>
            </div>
          </button>

          <button
            onClick={() => setActiveTab('strategy')}
            className={`flex-1 min-w-0 flex flex-col items-center cursor-pointer transition-colors ${
              activeTab === 'strategy'
                ? 'text-zinc-950 dark:text-white'
                : 'text-zinc-500 hover:text-zinc-700 dark:text-zinc-400 dark:hover:text-zinc-200'
            }`}
          >
            <div className={`py-1 sm:py-1.5 px-1 sm:px-2.5 rounded-xl sm:rounded-2xl flex flex-col items-center gap-0.5 sm:gap-1 transition-colors w-full ${
              activeTab === 'strategy' ? 'bg-zinc-100 dark:bg-[#1a1a1e] text-zinc-950 dark:text-white shadow-xs' : ''
            }`}>
              <TrendingUpIcon className="w-3.5 h-3.5 sm:w-4 sm:h-4 stroke-[1.8] shrink-0" />
              <span className="text-[10px] font-medium tracking-tight whitespace-nowrap">Strategy</span>
            </div>
          </button>

          <button
            onClick={() => setActiveTab('watcher')}
            className={`flex-1 min-w-0 flex flex-col items-center cursor-pointer transition-colors ${
              activeTab === 'watcher'
                ? 'text-zinc-950 dark:text-white'
                : 'text-zinc-500 hover:text-zinc-700 dark:text-zinc-400 dark:hover:text-zinc-200'
            }`}
          >
            <div className={`py-1 sm:py-1.5 px-1 sm:px-2.5 rounded-xl sm:rounded-2xl flex flex-col items-center gap-0.5 sm:gap-1 transition-colors w-full ${
              activeTab === 'watcher' ? 'bg-zinc-100 dark:bg-[#1a1a1e] text-zinc-950 dark:text-white shadow-xs' : ''
            }`}>
              <Eye className="w-3.5 h-3.5 sm:w-4 sm:h-4 stroke-[1.8] shrink-0" />
              <span className="text-[10px] font-medium tracking-tight whitespace-nowrap">Watcher</span>
            </div>
          </button>

          {/* Settings Tab */}
          <button
            onClick={() => setActiveTab('settings')}
            className={`flex-1 min-w-0 flex flex-col items-center cursor-pointer transition-colors ${
              activeTab === 'settings'
                ? 'text-zinc-950 dark:text-white'
                : 'text-zinc-500 hover:text-zinc-700 dark:text-zinc-400 dark:hover:text-zinc-200'
            }`}
          >
            <div className={`py-1 sm:py-1.5 px-1 sm:px-2.5 rounded-xl sm:rounded-2xl flex flex-col items-center gap-0.5 sm:gap-1 transition-colors w-full ${
              activeTab === 'settings' ? 'bg-zinc-100 dark:bg-[#1a1a1e] text-zinc-950 dark:text-white shadow-xs' : ''
            }`}>
              <SettingsIcon className="w-3.5 h-3.5 sm:w-4 sm:h-4 stroke-[1.8] shrink-0" />
              <span className="text-[10px] font-medium tracking-tight whitespace-nowrap">Settings</span>
            </div>
          </button>

          {/* Backtest Tab (Signed-in Users: Signal Backtest; Admins: Signal + Candle Backtest) */}
          {session?.user && (
            <button
              onClick={() => setActiveTab('backtest')}
              className={`flex-1 min-w-0 flex flex-col items-center cursor-pointer transition-colors ${
                activeTab === 'backtest'
                  ? 'text-zinc-950 dark:text-white'
                  : 'text-zinc-500 hover:text-zinc-700 dark:text-zinc-400 dark:hover:text-zinc-200'
              }`}
            >
              <div className={`py-1 sm:py-1.5 px-1 sm:px-2.5 rounded-xl sm:rounded-2xl flex flex-col items-center gap-0.5 sm:gap-1 transition-colors w-full ${
                activeTab === 'backtest' ? 'bg-zinc-100 dark:bg-[#1a1a1e] text-zinc-950 dark:text-white shadow-xs' : ''
              }`}>
                <Layers className="w-3.5 h-3.5 sm:w-4 sm:h-4 stroke-[1.8] shrink-0" />
                <span className="text-[10px] font-medium tracking-tight whitespace-nowrap">Backtest</span>
              </div>
            </button>
          )}
          
          {/* Admin Tab (Admin Only) */}
          {isAdmin && (
            <button
              onClick={() => setActiveTab('admin')}
              className={`flex-1 min-w-0 flex flex-col items-center cursor-pointer transition-colors ${
                activeTab === 'admin'
                  ? 'text-zinc-950 dark:text-white'
                  : 'text-zinc-500 hover:text-zinc-700 dark:text-zinc-400 dark:hover:text-zinc-200'
              }`}
            >
              <div className={`py-1 sm:py-1.5 px-1 sm:px-2.5 rounded-xl sm:rounded-2xl flex flex-col items-center gap-0.5 sm:gap-1 transition-colors w-full ${
                activeTab === 'admin' ? 'bg-zinc-100 dark:bg-[#1a1a1e] text-zinc-950 dark:text-white shadow-xs' : ''
              }`}>
                <Shield className="w-3.5 h-3.5 sm:w-4 sm:h-4 stroke-[1.8] shrink-0" />
                <span className="text-[10px] font-medium tracking-tight whitespace-nowrap">Admin</span>
              </div>
            </button>
          )}
        </nav>

      </div>
    </div>
  );
}
