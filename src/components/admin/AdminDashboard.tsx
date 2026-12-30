import React, { useState, useEffect, useCallback } from 'react';
import { 
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer, AreaChart, Area
} from 'recharts';
import { 
  LayoutDashboard, Users, Eye, Zap, Activity, Settings as SettingsIcon, 
  Shield, Menu, X, Key, MessageSquare, Clock, Heart, Search, RefreshCw, 
  Play, Pause, Trash2, AlertTriangle, CheckCircle2, Power, Terminal, Sliders, Check, ExternalLink, Send, Plus,
  ShieldCheck, RotateCcw, Sparkles, Crosshair, Layers, ArrowUpRight, ArrowDownRight, Info, ChevronDown, ChevronUp, ChevronRight, FileCode, CheckCircle, Target, TrendingUp, TrendingDown, Bell
} from 'lucide-react';
import { supabase } from '../../supabaseClient';
import { LearningPerformanceView } from '../LearningPerformanceView';
import { AdminUserNotificationSection } from './AdminUserNotificationSection';
import { AdminMonitoringPanel } from './AdminMonitoringPanel';
import { BacktestPage } from './BacktestPage';
import { SupplyDemandChart } from '../SupplyDemandChart';

// ----------------------------------------------------
// Toast Component
// ----------------------------------------------------
const Toast = ({ message, type, onClose }: { message: string; type: 'success' | 'error'; onClose: () => void }) => {
  useEffect(() => {
    const timer = setTimeout(onClose, 4000);
    return () => clearTimeout(timer);
  }, [onClose]);

  return (
    <div className="fixed bottom-6 right-6 z-50 max-w-sm px-4 py-3 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 flex items-center gap-2.5 fade-group animate-toast-enter shadow-2xl">
      <div className={`p-1 rounded-full ${type === 'success' ? 'bg-zinc-800 text-zinc-200' : 'bg-rose-500/10 text-rose-600 dark:text-rose-400'}`}>
        {type === 'success' ? <Check className="w-4 h-4 stroke-[2.5]" /> : <AlertTriangle className="w-4 h-4" />}
      </div>
      <span className="text-xs font-semibold text-zinc-800 dark:text-zinc-200">{message}</span>
      <button onClick={onClose} className="ml-2 text-zinc-400 dark:text-zinc-500 hover:text-zinc-950 dark:hover:text-white transition-colors shrink-0">
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  );
};

const TradingPerformanceChart = ({ fetchWithAuth }: { fetchWithAuth: any }) => {
  const [data, setData] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const fetchData = async () => {
      try {
        const res = await fetchWithAuth('/api/admin/performance');
        const json = await res.json();
        if (json.success) {
          setData(json.chartData || []);
        }
      } catch (err) {
        console.error("Error fetching performance data:", err);
      } finally {
        setLoading(false);
      }
    };
    fetchData();
  }, [fetchWithAuth]);

  if (loading) {
    return (
      <div className="h-64 flex items-center justify-center bg-zinc-50 dark:bg-zinc-950 rounded-2xl border border-zinc-200 dark:border-zinc-900 animate-pulse">
        <RefreshCw className="w-6 h-6 animate-spin text-zinc-400" />
      </div>
    );
  }

  return (
    <div className="bg-zinc-50 dark:bg-[#0c0c0e]/40 p-6 rounded-3xl border border-zinc-200 dark:border-zinc-900 shadow-sm">
      <div className="flex items-center justify-between mb-8">
        <div>
          <h4 className="text-[15px] font-bold text-zinc-950 dark:text-white font-sans tracking-tight">Trading Performance History</h4>
          <p className="text-[11px] text-zinc-500 font-medium">Daily win/loss distribution across all AI-managed accounts</p>
        </div>
        <div className="flex items-center gap-5">
          <div className="flex items-center gap-2">
            <div className="w-2.5 h-2.5 rounded-full bg-zinc-950 dark:bg-white shadow-[0_0_8px_rgba(255,255,255,0.3)]"></div>
            <span className="text-[10px] font-bold text-zinc-600 dark:text-zinc-400 uppercase tracking-widest">Wins</span>
          </div>
          <div className="flex items-center gap-2">
            <div className="w-2.5 h-2.5 rounded-full bg-rose-500/80"></div>
            <span className="text-[10px] font-bold text-zinc-600 dark:text-zinc-400 uppercase tracking-widest">Losses</span>
          </div>
        </div>
      </div>

      <div className="h-72 w-full">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={data}>
            <CartesianGrid strokeDasharray="4 4" vertical={false} stroke="currentColor" className="text-zinc-200 dark:text-zinc-800/40" />
            <XAxis 
              dataKey="date" 
              axisLine={false}
              tickLine={false}
              tick={{ fill: '#71717a', fontSize: 10, fontWeight: 700 }}
              tickFormatter={(val) => new Date(val).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}
              minTickGap={30}
              dy={10}
            />
            <YAxis 
              axisLine={false}
              tickLine={false}
              tick={{ fill: '#71717a', fontSize: 10, fontWeight: 700 }}
              dx={-10}
            />
            <Tooltip 
              cursor={{ fill: 'rgba(0,0,0,0.05)', radius: 8 as any }}
              contentStyle={{ 
                backgroundColor: '#000', 
                border: '1px solid #27272a', 
                borderRadius: '16px',
                fontSize: '11px',
                padding: '12px'
              }}
              itemStyle={{ fontWeight: 'bold', color: '#fff' }}
              labelStyle={{ color: '#71717a', marginBottom: '4px', fontWeight: '800', textTransform: 'uppercase', fontSize: '9px' }}
            />
            <Bar 
              dataKey="wins" 
              name="Wins" 
              fill="currentColor" 
              className="text-zinc-950 dark:text-white" 
              radius={[6, 6, 0, 0]} 
              barSize={24}
            />
            <Bar 
              dataKey="losses" 
              name="Losses" 
              fill="rgba(244, 63, 94, 0.7)" 
              radius={[6, 6, 0, 0]} 
              barSize={24}
            />
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
};

// ----------------------------------------------------
// 1. Dashboard Subpage
// ----------------------------------------------------
const DashboardPage = ({ fetchWithAuth, onNavigateToTab }: { fetchWithAuth: any; onNavigateToTab?: (tab: string) => void }) => {
  const [stats, setStats] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchStats = async () => {
    setLoading(true);
    try {
      const res = await fetchWithAuth('/api/admin/stats');
      
      const contentType = res.headers.get("content-type");
      if (!contentType || !contentType.includes("application/json")) {
        const text = await res.text();
        console.error("Admin stats: Received non-JSON response:", text);
        throw new Error(`Server returned non-JSON response: ${text.substring(0, 50)}...`);
      }
      
      const json = await res.json();
      if (json.success) {
        setStats(json.stats);
        setError(null);
      } else {
        setError(json.error || "Failed to load statistics.");
      }
    } catch (err: any) {
      setError(err.message || "Network error fetching statistics.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchStats();
  }, []);

  const statCards = [
    { label: "Total Active Watchers", value: stats?.activeWatchers || 0, desc: "Scanners actively running in background", icon: Eye, color: "text-zinc-950 dark:text-white bg-zinc-100 dark:bg-zinc-800 border-zinc-200 dark:border-zinc-700" },
    { label: "Pairs Being Monitored", value: stats?.totalPairsMonitored || 0, desc: "Unique currency and crypto pairs", icon: Activity, color: "text-zinc-950 dark:text-white bg-zinc-100 dark:bg-zinc-800 border-zinc-200 dark:border-zinc-700" },
    { label: "Signals Sent", value: stats?.totalSignalsSent || 0, desc: "Total alerts processed historically", icon: Zap, color: "text-zinc-950 dark:text-white bg-zinc-100 dark:bg-zinc-800 border-zinc-200 dark:border-zinc-700" },
    { label: "Last Scan Time", value: stats?.lastCronRun ? new Date(stats.lastCronRun).toLocaleTimeString() : "Never", desc: stats?.lastCronRun ? new Date(stats.lastCronRun).toLocaleDateString() : "No scan executed yet", icon: Clock, color: "text-zinc-950 dark:text-white bg-zinc-100 dark:bg-zinc-800 border-zinc-200 dark:border-zinc-700" },
    { label: "Registered Users", value: stats?.totalUsers || 0, desc: "Users in profiles database", icon: Users, color: "text-zinc-950 dark:text-white bg-zinc-100 dark:bg-zinc-800 border-zinc-200 dark:border-zinc-700" },
    { label: "Telegram Connected", value: stats?.telegramConnected || 0, desc: "Profiles with push alerts active", icon: MessageSquare, color: "text-zinc-950 dark:text-white bg-zinc-100 dark:bg-zinc-800 border-zinc-200 dark:border-zinc-700" },
  ];

  return (
    <div className="p-6 space-y-6">
      {/* Header section */}
      <div className="flex justify-between items-center pb-2 border-b border-zinc-200 dark:border-zinc-900">
        <div>
          <h3 className="text-lg font-bold text-zinc-950 dark:text-white font-display">Overview Stats</h3>
          <p className="text-xs text-zinc-500">Real-time statistics fetched from Supabase using Service Role privilege</p>
        </div>
        <button onClick={fetchStats} className="p-2 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-lg hover:bg-zinc-50 dark:hover:bg-zinc-800 text-zinc-600 dark:text-zinc-300 transition-colors cursor-pointer" title="Refresh Stats">
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {error && (
        <div className="p-4 rounded-xl bg-rose-500/10 border border-rose-500/20 text-rose-400 flex items-center gap-3 shadow-tint-risk">
          <AlertTriangle className="w-5 h-5 shrink-0" />
          <span className="text-sm font-semibold">Error: {error}</span>
        </div>
      )}

      {/* Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
        {loading ? (
          [1, 2, 3, 4, 5, 6].map((i) => (
            <div key={i} className="bg-zinc-100/40 dark:bg-zinc-900/40 p-5 rounded-2xl border border-zinc-200 dark:border-zinc-800 animate-pulse space-y-3">
              <div className="flex justify-between items-start">
                <div className="space-y-2">
                  <div className="h-3 w-28 bg-zinc-200 dark:bg-zinc-800 rounded"></div>
                  <div className="h-8 w-20 bg-zinc-200 dark:bg-zinc-800 rounded"></div>
                </div>
                <div className="w-10 h-10 bg-zinc-200 dark:bg-zinc-800 rounded-xl"></div>
              </div>
              <div className="h-2.5 w-36 bg-zinc-100 dark:bg-zinc-900 rounded"></div>
            </div>
          ))
        ) : (
          statCards.map((card, i) => (
            <div key={i} className={`bg-zinc-50 dark:bg-zinc-900/40 p-5 rounded-2xl border flex flex-col justify-between shadow-sm transition-all hover:scale-[1.01] ${card.color.split(' ')[2]}`}>
              <div className="flex justify-between items-start">
                <div>
                  <span className="text-xs font-bold uppercase tracking-wider text-zinc-500">{card.label}</span>
                  <p className="text-3xl font-extrabold text-zinc-950 dark:text-white mt-1.5 font-display">{card.value}</p>
                </div>
                <div className={`p-2.5 rounded-xl ${card.color.split(' ')[1]} ${card.color.split(' ')[0]}`}>
                  <card.icon className="w-5 h-5 stroke-[1.8]" />
                </div>
              </div>
              <span className="text-[10px] text-zinc-500 mt-4">{card.desc}</span>
            </div>
          ))
        )}
      </div>

      {/* Auxiliary Info */}
      <div className="mt-6">
        <TradingPerformanceChart fetchWithAuth={fetchWithAuth} />
      </div>

      {/* Zone History Section - Last 5 Signals & Corresponding Zones */}
      <div className="mt-6">
        <ZoneHistorySection 
          fetchWithAuth={fetchWithAuth} 
          limit={5} 
          onNavigateToFull={() => onNavigateToTab?.('zone-history')} 
          isOverview={true} 
        />
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6 mt-6">
        <div className="bg-zinc-50 dark:bg-zinc-950 p-5 rounded-2xl border border-zinc-200 dark:border-zinc-900/80">
          <h4 className="text-xs font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400 mb-4 flex items-center gap-2">
            <Clock className="w-4 h-4 text-sky-500 dark:text-sky-400" /> Cron Status
          </h4>
          <div className="space-y-3.5">
            <div className="flex justify-between items-center py-2 border-b border-zinc-200 dark:border-zinc-900/60">
              <span className="text-xs text-zinc-500 dark:text-zinc-400">System Status</span>
              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-zinc-200 dark:bg-zinc-800 text-zinc-800 dark:text-zinc-200 border border-zinc-300 dark:border-zinc-700">OPERATIONAL</span>
            </div>
            <div className="flex justify-between items-center py-2 border-b border-zinc-200 dark:border-zinc-900/60">
              <span className="text-xs text-zinc-500 dark:text-zinc-400">Last Scanner Run</span>
              <span className="text-xs font-mono text-zinc-800 dark:text-zinc-200">{stats?.lastCronRun ? new Date(stats.lastCronRun).toLocaleString() : "None"}</span>
            </div>
            <div className="flex justify-between items-center py-2">
              <span className="text-xs text-zinc-500 dark:text-zinc-400">Server Host Ingress</span>
              <span className="text-xs font-mono text-zinc-400 dark:text-zinc-500">Port 3000 / Cloud Run</span>
            </div>
          </div>
        </div>

        <div className="bg-zinc-50 dark:bg-zinc-950 p-5 rounded-2xl border border-zinc-200 dark:border-zinc-900/80">
          <h4 className="text-xs font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400 mb-4 flex items-center gap-2">
            <Heart className="w-4 h-4 text-rose-500" /> Administrative Info
          </h4>
          <div className="space-y-3.5">
            <div className="flex justify-between items-center py-2 border-b border-zinc-200 dark:border-zinc-900/60">
              <span className="text-xs text-zinc-500 dark:text-zinc-400">Primary Database</span>
              <span className="text-xs font-semibold text-zinc-800 dark:text-zinc-200">Supabase (PostgreSQL)</span>
            </div>
            <div className="flex justify-between items-center py-2 border-b border-zinc-200 dark:border-zinc-900/60">
              <span className="text-xs text-zinc-500 dark:text-zinc-400">Authorized Admin</span>
              <span className="text-xs font-mono text-sky-600 dark:text-sky-400 font-semibold">gaks6535@gmail.com</span>
            </div>
            <div className="flex justify-between items-center py-2">
              <span className="text-xs text-zinc-500 dark:text-zinc-400">Active API Key Mode</span>
              <span className="text-xs font-semibold text-zinc-400 dark:text-zinc-500">Server proxy via /api/*</span>
            </div>
          </div>
        </div>
      </div>

      {/* Admin Send Test Notification card */}
      <div className="mt-6 grid grid-cols-1 lg:grid-cols-2 gap-6">
        <SendTestNotificationCard fetchWithAuth={fetchWithAuth} />
        <InstantTradeBroadcaster fetchWithAuth={fetchWithAuth} />
      </div>
    </div>
  );
};

// ----------------------------------------------------
// Instant Trade Broadcaster Component (Analyzed Setup)
// ----------------------------------------------------
const InstantTradeBroadcaster = ({ fetchWithAuth }: { fetchWithAuth: any }) => {
  const [pair, setPair] = useState('USDCAD');
  const [timeframe, setTimeframe] = useState('15M');
  const [direction, setDirection] = useState('SELL');
  const [entryPrice, setEntryPrice] = useState('1.3950');
  const [stopLoss, setStopLoss] = useState('1.3985');
  const [takeProfit, setTakeProfit] = useState('1.3880');
  const [riskReward, setRiskReward] = useState('1:2.5');
  const [reasoning, setReasoning] = useState('Institutional supply zone rejection confirmed on M15 timeframe. Strong displacement downward following breaker block creation. High probability short setup.');
  const [broadcasting, setBroadcasting] = useState(false);
  const [result, setResult] = useState<{ success: boolean; message: string } | null>(null);

  const handleBroadcast = async (e: React.FormEvent) => {
    e.preventDefault();
    setBroadcasting(true);
    setResult(null);

    try {
      const payload = {
        broadcastToAll: true,
        channel: 'telegram',
        tradePayload: {
          pair,
          timeframe,
          direction,
          entryPrice: parseFloat(entryPrice) || entryPrice,
          stopLoss: parseFloat(stopLoss) || stopLoss,
          takeProfit: parseFloat(takeProfit) || takeProfit,
          riskRewardRatio: riskReward,
          confidenceScore: 95,
          aiReasoning: reasoning
        }
      };

      const res = await fetchWithAuth('/api/admin/notifications/send', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (data.success) {
        setResult({ success: true, message: data.message || 'Trade broadcast successfully to all connected users!' });
      } else {
        setResult({ success: false, message: data.error || 'Failed to broadcast trade.' });
      }
    } catch (err: any) {
      setResult({ success: false, message: err.message || 'Network error during broadcast.' });
    } finally {
      setBroadcasting(false);
    }
  };

  return (
    <div className="bg-zinc-50 dark:bg-zinc-950 p-6 rounded-2xl border border-zinc-200 dark:border-zinc-900/80 shadow-sm space-y-4">
      <div className="flex items-center gap-2">
        <Sparkles className="w-5 h-5 text-sky-500" />
        <h4 className="text-sm font-bold text-zinc-950 dark:text-white font-display">
          Instant Trade Signal Broadcaster (Analyzed Setup)
        </h4>
      </div>
      <p className="text-xs text-zinc-500 leading-relaxed">
        Instantly broadcast your analyzed trade setup (pre-loaded with your USD/CAD M15 short analysis from your chart screenshot) to all active users and Telegram channels immediately.
      </p>

      <form onSubmit={handleBroadcast} className="space-y-4">
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div>
            <label className="text-[10px] font-bold text-zinc-400 uppercase">Pair</label>
            <input 
              type="text" 
              value={pair} 
              onChange={e => setPair(e.target.value)} 
              className="w-full mt-1 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-xl px-3 py-2 text-xs font-mono font-bold text-zinc-900 dark:text-white" 
            />
          </div>
          <div>
            <label className="text-[10px] font-bold text-zinc-400 uppercase">Timeframe</label>
            <input 
              type="text" 
              value={timeframe} 
              onChange={e => setTimeframe(e.target.value)} 
              className="w-full mt-1 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-xl px-3 py-2 text-xs font-mono font-bold text-zinc-900 dark:text-white" 
            />
          </div>
          <div>
            <label className="text-[10px] font-bold text-zinc-400 uppercase">Direction</label>
            <select 
              value={direction} 
              onChange={e => setDirection(e.target.value)}
              className="w-full mt-1 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-xl px-3 py-2 text-xs font-bold text-zinc-900 dark:text-white cursor-pointer"
            >
              <option value="SELL">SELL (SHORT)</option>
              <option value="BUY">BUY (LONG)</option>
            </select>
          </div>
          <div>
            <label className="text-[10px] font-bold text-zinc-400 uppercase">Risk:Reward</label>
            <input 
              type="text" 
              value={riskReward} 
              onChange={e => setRiskReward(e.target.value)} 
              className="w-full mt-1 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-xl px-3 py-2 text-xs font-mono font-bold text-zinc-900 dark:text-white" 
            />
          </div>
        </div>

        <div className="grid grid-cols-3 gap-3">
          <div>
            <label className="text-[10px] font-bold text-zinc-400 uppercase">Entry Price</label>
            <input 
              type="text" 
              value={entryPrice} 
              onChange={e => setEntryPrice(e.target.value)} 
              className="w-full mt-1 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-xl px-3 py-2 text-xs font-mono font-bold text-zinc-900 dark:text-white" 
            />
          </div>
          <div>
            <label className="text-[10px] font-bold text-rose-500 uppercase">Stop Loss</label>
            <input 
              type="text" 
              value={stopLoss} 
              onChange={e => setStopLoss(e.target.value)} 
              className="w-full mt-1 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-xl px-3 py-2 text-xs font-mono font-bold text-rose-600 dark:text-rose-400" 
            />
          </div>
          <div>
            <label className="text-[10px] font-bold text-emerald-500 uppercase">Take Profit</label>
            <input 
              type="text" 
              value={takeProfit} 
              onChange={e => setTakeProfit(e.target.value)} 
              className="w-full mt-1 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-xl px-3 py-2 text-xs font-mono font-bold text-emerald-600 dark:text-emerald-400" 
            />
          </div>
        </div>

        <div>
          <label className="text-[10px] font-bold text-zinc-400 uppercase">Analysis & Reasoning</label>
          <textarea 
            value={reasoning} 
            onChange={e => setReasoning(e.target.value)} 
            rows={2}
            className="w-full mt-1 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-xl px-3 py-2 text-xs text-zinc-900 dark:text-white focus:outline-none focus:ring-1 focus:ring-sky-500" 
          />
        </div>

        {result && (
          <div className={`p-3 rounded-xl text-xs flex items-center gap-2 border ${result.success ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-600 dark:text-emerald-400 shadow-tint-profit' : 'bg-rose-500/10 border-rose-500/20 text-rose-600 dark:text-rose-400 shadow-tint-risk'}`}>
            {result.success ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <AlertTriangle className="w-4 h-4 shrink-0" />}
            <span><strong>{result.success ? 'Confirmed:' : 'Error:'}</strong> {result.message}</span>
          </div>
        )}

        <button
          type="submit"
          disabled={broadcasting}
          className="w-full bg-eased-accent text-white font-bold text-xs uppercase tracking-wider py-3 px-4 rounded-xl transition-opacity hover:opacity-95 cursor-pointer flex items-center justify-center gap-2 shadow-tint-accent whitespace-nowrap"
        >
          {broadcasting ? (
            <>
              <RefreshCw className="w-4 h-4 animate-spin shrink-0" />
              Broadcasting Signal...
            </>
          ) : (
            <>
              <Send className="w-4 h-4 shrink-0" />
              Broadcast Signal Now
            </>
          )}
        </button>
      </form>
    </div>
  );
};

// ----------------------------------------------------
// 1b. Send Test Notification Card Component
// ----------------------------------------------------
const SendTestNotificationCard = ({ fetchWithAuth }: { fetchWithAuth: any }) => {
  const [users, setUsers] = useState<any[]>([]);
  const [usersLoading, setUsersLoading] = useState(false);
  
  const [targetType, setTargetType] = useState<'list' | 'email' | 'telegram'>('list');
  const [selectedUserId, setSelectedUserId] = useState('');
  const [emailQuery, setEmailQuery] = useState('');
  const [telegramQuery, setTelegramQuery] = useState('');
  
  const [symbol, setSymbol] = useState('BTCUSD');
  const [timeframe, setTimeframe] = useState('1H');
  
  const [sending, setSending] = useState(false);
  const [status, setStatus] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  useEffect(() => {
    const fetchUsersList = async () => {
      setUsersLoading(true);
      try {
        const res = await fetchWithAuth('/api/admin/users');
        const json = await res.json();
        if (json.success) {
          setUsers(json.users || []);
        }
      } catch (err) {
        console.error("Error loading users for selector:", err);
      } finally {
        setUsersLoading(false);
      }
    };
    fetchUsersList();
  }, []);

  const handleSendTest = async (e: React.FormEvent) => {
    e.preventDefault();
    setSending(true);
    setStatus(null);

    const payload: any = {
      symbol: symbol || "BTCUSD",
      timeframe: timeframe || "1H"
    };

    if (targetType === 'list') {
      if (!selectedUserId) {
        setStatus({ type: 'error', message: 'Please select a registered user.' });
        setSending(false);
        return;
      }
      payload.userId = selectedUserId;
    } else if (targetType === 'email') {
      if (!emailQuery.trim()) {
        setStatus({ type: 'error', message: 'Please enter an email address to search.' });
        setSending(false);
        return;
      }
      payload.email = emailQuery.trim();
    } else if (targetType === 'telegram') {
      if (!telegramQuery.trim()) {
        setStatus({ type: 'error', message: 'Please enter a Telegram username to search.' });
        setSending(false);
        return;
      }
      payload.telegramUsername = telegramQuery.trim();
    }

    try {
      const response = await fetchWithAuth('/api/admin/send-test-alert', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      const data = await response.json();
      if (data.success) {
        setStatus({
          type: 'success',
          message: `Test alert successfully delivered to Telegram chat for user: ${data.user}`
        });
      } else {
        setStatus({
          type: 'error',
          message: data.error || 'Failed to send test alert.'
        });
      }
    } catch (err: any) {
      setStatus({
        type: 'error',
        message: err.message || 'Network error encountered during send.'
      });
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="bg-zinc-50 dark:bg-zinc-950 p-6 rounded-2xl border border-zinc-200 dark:border-zinc-900/80 shadow-sm dark:shadow-none">
      <div className="flex items-center gap-2 mb-2">
        <Send className="w-4.5 h-4.5 text-sky-600 dark:text-sky-400" />
        <h4 className="text-xs font-bold uppercase tracking-wider text-zinc-950 dark:text-zinc-400 font-display">
          Send Test Notification
        </h4>
      </div>
      <p className="text-[11px] text-zinc-500 mb-5 leading-relaxed">
        Send a simulated market signal to any connected user to verify Telegram delivery.
      </p>

      <form onSubmit={handleSendTest} className="space-y-4">
        {/* Target selection tabs */}
        <div className="grid grid-cols-3 gap-1 p-0.5 bg-zinc-100 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-xl text-[10px]">
          <button
            type="button"
            onClick={() => { setTargetType('list'); setStatus(null); }}
            className={`py-1.5 rounded-lg font-bold uppercase transition-all cursor-pointer ${targetType === 'list' ? 'bg-white dark:bg-zinc-800 text-zinc-950 dark:text-white shadow-sm' : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-300'}`}
          >
            User List
          </button>
          <button
            type="button"
            onClick={() => { setTargetType('email'); setStatus(null); }}
            className={`py-1.5 rounded-lg font-bold uppercase transition-all cursor-pointer ${targetType === 'email' ? 'bg-white dark:bg-zinc-800 text-zinc-950 dark:text-white shadow-sm' : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-300'}`}
          >
            Email
          </button>
          <button
            type="button"
            onClick={() => { setTargetType('telegram'); setStatus(null); }}
            className={`py-1.5 rounded-lg font-bold uppercase transition-all cursor-pointer ${targetType === 'telegram' ? 'bg-white dark:bg-zinc-800 text-zinc-950 dark:text-white shadow-sm' : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-300'}`}
          >
            Telegram
          </button>
        </div>

        {/* Dynamic target input */}
        <div>
          {targetType === 'list' && (
            <div className="space-y-1">
              <label className="text-[10px] font-bold text-zinc-500 dark:text-zinc-400 uppercase tracking-wider">Select Registered User</label>
              {usersLoading ? (
                <div className="flex items-center gap-2 py-2 text-xs text-zinc-500">
                  <RefreshCw className="w-3 h-3 animate-spin text-sky-500" /> Loading users list...
                </div>
              ) : (
                <select
                  value={selectedUserId}
                  onChange={(e) => { setSelectedUserId(e.target.value); setStatus(null); }}
                  className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-zinc-950 dark:text-white rounded-xl px-3 py-2 text-xs focus:outline-none focus:ring-1 focus:ring-sky-500 cursor-pointer"
                >
                  <option value="">-- Choose registered user --</option>
                  {users.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.full_name || 'No Name'} ({u.email})
                    </option>
                  ))}
                </select>
              )}
            </div>
          )}

          {targetType === 'email' && (
            <div className="space-y-1">
              <label className="text-[10px] font-bold text-zinc-500 dark:text-zinc-400 uppercase tracking-wider">Search by User Email</label>
              <input
                type="email"
                placeholder="user@example.com"
                value={emailQuery}
                onChange={(e) => { setEmailQuery(e.target.value); setStatus(null); }}
                className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-zinc-950 dark:text-white rounded-xl px-3 py-2 text-xs focus:outline-none focus:ring-1 focus:ring-sky-500"
              />
            </div>
          )}

          {targetType === 'telegram' && (
            <div className="space-y-1">
              <label className="text-[10px] font-bold text-zinc-500 dark:text-zinc-400 uppercase tracking-wider">Search by Telegram Username</label>
              <div className="relative">
                <span className="absolute left-3 top-2 text-zinc-500 text-xs font-semibold">@</span>
                <input
                  type="text"
                  placeholder="username"
                  value={telegramQuery}
                  onChange={(e) => { setTelegramQuery(e.target.value); setStatus(null); }}
                  className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-zinc-950 dark:text-white rounded-xl pl-7 pr-3 py-2 text-xs focus:outline-none focus:ring-1 focus:ring-sky-500"
                />
              </div>
            </div>
          )}
        </div>

        {/* Optional fields */}
        <div className="grid grid-cols-2 gap-4">
          <div className="space-y-1">
            <label className="text-[10px] font-bold text-zinc-500 dark:text-zinc-400 uppercase tracking-wider">Symbol (Optional)</label>
            <input
              type="text"
              placeholder="BTCUSD"
              value={symbol}
              onChange={(e) => setSymbol(e.target.value)}
              className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-zinc-950 dark:text-white rounded-xl px-3 py-2 text-xs focus:outline-none focus:ring-1 focus:ring-sky-500"
            />
          </div>
          <div className="space-y-1">
            <label className="text-[10px] font-bold text-zinc-500 dark:text-zinc-400 uppercase tracking-wider">Timeframe (Optional)</label>
            <input
              type="text"
              placeholder="1H"
              value={timeframe}
              onChange={(e) => setTimeframe(e.target.value)}
              className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-zinc-950 dark:text-white rounded-xl px-3 py-2 text-xs focus:outline-none focus:ring-1 focus:ring-sky-500"
            />
          </div>
        </div>

        {/* Status message */}
        {status && (
          <div className={`p-3 rounded-xl text-xs flex items-start gap-2.5 border ${
            status.type === 'success' 
              ? 'bg-zinc-800 border-zinc-700 text-zinc-200' 
              : 'bg-rose-500/10 border-rose-500/20 text-rose-600 dark:text-rose-400 shadow-tint-risk'
          }`}>
            {status.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
            ) : (
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            )}
            <span><strong>{status.type === 'success' ? 'Confirmed:' : 'Error:'}</strong> {status.message}</span>
          </div>
        )}

        {/* Submit button */}
        <button
          type="submit"
          disabled={sending}
          className="w-full bg-sky-500 hover:bg-sky-400 disabled:bg-sky-500/50 text-black font-extrabold text-xs uppercase tracking-wider py-2.5 rounded-xl transition-all cursor-pointer flex items-center justify-center gap-2 mt-2 shadow-sm"
        >
          {sending ? (
            <>
              <RefreshCw className="w-4 h-4 animate-spin" />
              Sending Test Alert...
            </>
          ) : (
            <>
              <Send className="w-4 h-4" />
              Send Test Alert
            </>
          )}
        </button>
      </form>
    </div>
  );
};

// ----------------------------------------------------
// 1c. Zone History & Signal Inspection Component
// ----------------------------------------------------
interface ZoneHistorySectionProps {
  fetchWithAuth: any;
  limit?: number;
  onNavigateToFull?: () => void;
  isOverview?: boolean;
}

const ZoneHistorySection: React.FC<ZoneHistorySectionProps> = ({ 
  fetchWithAuth, 
  limit, 
  onNavigateToFull, 
  isOverview = false 
}) => {
  const [zones, setZones] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pairFilter, setPairFilter] = useState('ALL');
  const [typeFilter, setTypeFilter] = useState('ALL');
  const [selectedZone, setSelectedZone] = useState<any | null>(null);
  const [showRawJson, setShowRawJson] = useState(false);
  const [inspectorCandles, setInspectorCandles] = useState<any[]>([]);
  const [loadingInspectorCandles, setLoadingInspectorCandles] = useState(false);

  const fetchZoneHistory = async () => {
    setLoading(true);
    try {
      const res = await fetchWithAuth('/api/admin/zone-history');
      const json = await res.json();
      if (json.success) {
        setZones(json.zones || []);
        setError(null);
      } else {
        setError(json.error || 'Failed to load zone history from watchers table.');
      }
    } catch (err: any) {
      console.error('Zone history fetch error:', err);
      setError(err.message || 'Network error fetching zone history.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchZoneHistory();
  }, []);

  useEffect(() => {
    if (!selectedZone?.pair) {
      setInspectorCandles([]);
      return;
    }
    let cancelled = false;
    const loadCandles = async () => {
      setLoadingInspectorCandles(true);
      try {
        const res = await fetchWithAuth(
          `/api/admin/inspector/candles?pair=${encodeURIComponent(selectedZone.pair)}&timeframe=${encodeURIComponent(selectedZone.timeframe || 'H1')}&limit=100`
        );
        const json = await res.json();
        if (!cancelled && json?.success && Array.isArray(json.candles)) {
          setInspectorCandles(json.candles);
        }
      } catch {
        if (!cancelled) setInspectorCandles([]);
      } finally {
        if (!cancelled) setLoadingInspectorCandles(false);
      }
    };
    loadCandles();
    return () => {
      cancelled = true;
    };
  }, [selectedZone?.id, selectedZone?.pair, selectedZone?.timeframe]);

  const formatPrice = (val: number | string | null | undefined, pair?: string) => {
    if (val === null || val === undefined || isNaN(Number(val))) return '—';
    const num = Number(val);
    if (pair?.includes('JPY') || pair?.includes('XAU') || pair?.includes('US30') || pair?.includes('NAS') || pair?.includes('BTC')) {
      return num.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }
    return num.toFixed(5);
  };

  const formatPips = (low: number, high: number, pair?: string) => {
    if (!low || !high) return '—';
    const diff = Math.abs(high - low);
    if (pair?.includes('JPY')) {
      return (diff * 100).toFixed(1) + ' pips';
    }
    if (pair?.includes('BTC') || pair?.includes('XAU')) {
      return '$' + diff.toFixed(2);
    }
    return (diff * 10000).toFixed(1) + ' pips';
  };

  const getZoneTypeBadge = (type: string | null | undefined) => {
    if (!type) return { label: 'Generic Zone', color: 'bg-zinc-500/10 text-zinc-400 border-zinc-500/20' };
    if (type.includes('BEARISH_ORDER_BLOCK') || type === 'SUPPLY') {
      return { label: 'Bearish Order Block (Supply)', color: 'bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/20' };
    }
    if (type.includes('BULLISH_ORDER_BLOCK') || type === 'DEMAND') {
      return { label: 'Bullish Order Block (Demand)', color: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20' };
    }
    if (type.includes('BEARISH_FVG')) {
      return { label: 'Bearish Fair Value Gap (FVG)', color: 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20' };
    }
    if (type.includes('BULLISH_FVG')) {
      return { label: 'Bullish Fair Value Gap (FVG)', color: 'bg-sky-500/10 text-sky-600 dark:text-sky-400 border-sky-500/20' };
    }
    return { label: type.replace(/_/g, ' '), color: 'bg-zinc-500/10 text-zinc-400 border-zinc-500/20' };
  };

  const getStatusBadge = (status: string | null | undefined, isTriggered: boolean) => {
    if (isTriggered || status === 'CONFIRMED') {
      return { label: 'SIGNAL TRIGGERED', color: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20' };
    }
    if (status === 'WAITING_FOR_TAP') {
      return { label: 'WAITING FOR TAP', color: 'bg-sky-500/10 text-sky-600 dark:text-sky-400 border-sky-500/20' };
    }
    if (status === 'ZONE_TAPPED') {
      return { label: 'ZONE TAPPED / EVALUATING', color: 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20' };
    }
    if (status === 'INVALIDATED') {
      return { label: 'INVALIDATED', color: 'bg-zinc-500/10 text-zinc-400 border-zinc-500/20' };
    }
    return { label: status || 'MONITORING', color: 'bg-zinc-500/10 text-zinc-400 border-zinc-500/20' };
  };

  // Filter pairs
  const uniquePairs = Array.from(new Set(zones.map(z => z.pair).filter(Boolean)));

  const filteredZones = zones.filter(z => {
    if (pairFilter !== 'ALL' && z.pair !== pairFilter) return false;
    if (typeFilter === 'SIGNALS' && !z.signal?.isTriggered) return false;
    if (typeFilter === 'WAITING' && z.zoneStatus !== 'WAITING_FOR_TAP') return false;
    return true;
  });

  const displayZones = limit ? filteredZones.slice(0, limit) : filteredZones;

  return (
    <div className="bg-zinc-50 dark:bg-zinc-950 p-6 rounded-2xl border border-zinc-200 dark:border-zinc-900 shadow-sm space-y-5">
      {/* Header Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <div className="p-1.5 bg-sky-500/10 text-sky-600 dark:text-sky-400 rounded-lg">
              <Crosshair className="w-4 h-4" />
            </div>
            <h4 className="text-sm font-bold text-zinc-950 dark:text-white font-display">
              Zone History & Signal Inspection
            </h4>
            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-zinc-200 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 border border-zinc-300 dark:border-zinc-700">
              watchers table
            </span>
          </div>
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            {limit 
              ? `Listing the last ${Math.min(limit, zones.length || 5)} signals and institutional zones. Inspect why each signal was triggered.` 
              : `All recent signals and structural zones recorded in the watchers database.`}
          </p>
        </div>

        <div className="flex items-center gap-2">
          {isOverview && onNavigateToFull && (
            <button
              onClick={onNavigateToFull}
              className="px-3 py-1.5 bg-sky-500/10 hover:bg-sky-500/20 border border-sky-500/20 rounded-xl text-sky-600 dark:text-sky-400 text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer"
            >
              View Full History <ChevronRight className="w-3.5 h-3.5" />
            </button>
          )}

          <button
            onClick={fetchZoneHistory}
            disabled={loading}
            className="p-2 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-600 dark:text-zinc-300 rounded-xl transition-all cursor-pointer shadow-sm"
            title="Refresh Zone History"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Filter Row */}
      <div className="flex flex-wrap items-center justify-between gap-3 pt-1 border-t border-zinc-200 dark:border-zinc-900">
        <div className="flex items-center gap-2">
          <span className="text-[10px] font-bold text-zinc-400 uppercase tracking-wider">Pair:</span>
          <div className="flex items-center gap-1">
            <button
              onClick={() => setPairFilter('ALL')}
              className={`px-2.5 py-1 rounded-lg text-[10px] font-bold uppercase transition-all cursor-pointer ${
                pairFilter === 'ALL'
                  ? 'bg-zinc-900 dark:bg-white text-white dark:text-zinc-900'
                  : 'bg-zinc-100 dark:bg-zinc-900 text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200 dark:hover:bg-zinc-800'
              }`}
            >
              All
            </button>
            {uniquePairs.map(p => (
              <button
                key={p}
                onClick={() => setPairFilter(p)}
                className={`px-2.5 py-1 rounded-lg text-[10px] font-bold uppercase transition-all cursor-pointer ${
                  pairFilter === p
                    ? 'bg-zinc-900 dark:bg-white text-white dark:text-zinc-900'
                    : 'bg-zinc-100 dark:bg-zinc-900 text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200 dark:hover:bg-zinc-800'
                }`}
              >
                {p}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <span className="text-[10px] font-bold text-zinc-400 uppercase tracking-wider">Status:</span>
          <div className="flex items-center gap-1">
            {[
              { id: 'ALL', label: 'All Zones' },
              { id: 'SIGNALS', label: 'Signals Only' },
              { id: 'WAITING', label: 'Waiting for Tap' }
            ].map(f => (
              <button
                key={f.id}
                onClick={() => setTypeFilter(f.id)}
                className={`px-2.5 py-1 rounded-lg text-[10px] font-bold transition-all cursor-pointer ${
                  typeFilter === f.id
                    ? 'bg-zinc-900 dark:bg-white text-white dark:text-zinc-900'
                    : 'bg-zinc-100 dark:bg-zinc-900 text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200 dark:hover:bg-zinc-800'
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Content Area */}
      {loading ? (
        <div className="py-12 flex flex-col items-center justify-center text-zinc-400 space-y-2">
          <RefreshCw className="w-6 h-6 animate-spin text-sky-500" />
          <span className="text-xs font-semibold">Fetching zone records from watchers table...</span>
        </div>
      ) : error ? (
        <div className="p-4 rounded-xl bg-rose-500/10 border border-rose-500/20 text-rose-600 dark:text-rose-400 flex items-center gap-3 text-xs shadow-tint-risk">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span><strong>Error:</strong> {error}</span>
        </div>
      ) : displayZones.length === 0 ? (
        <div className="py-12 text-center text-zinc-500 border border-dashed border-zinc-200 dark:border-zinc-900 rounded-2xl">
          <Crosshair className="w-8 h-8 mx-auto mb-2 text-zinc-400 dark:text-zinc-600" />
          <p className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">No zone history records found</p>
          <p className="text-[11px] text-zinc-400 mt-0.5">Active market watchers have not marked any candidate zones yet.</p>
        </div>
      ) : (
        <div className="space-y-4">
          {displayZones.map((item, idx) => {
            const typeBadge = getZoneTypeBadge(item.zoneType);
            const statusBadge = getStatusBadge(item.zoneStatus, item.signal?.isTriggered);
            const isSell = item.signal?.direction === 'SELL';

            return (
              <div 
                key={item.id || idx}
                className="bg-white dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800/80 rounded-2xl p-4 sm:p-5 hover:border-zinc-300 dark:hover:border-zinc-700 transition-all shadow-sm group"
              >
                {/* Card Top: Pair, Type, Status Pill */}
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pb-3 border-b border-zinc-100 dark:border-zinc-800/60">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-extrabold text-zinc-950 dark:text-white font-mono tracking-tight flex items-center gap-1.5">
                      {item.pair}
                      <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 font-sans border border-zinc-200 dark:border-zinc-700">
                        {item.timeframe || 'M5'}
                      </span>
                    </span>

                    {/* Signal Trigger Badge */}
                    {item.signal?.isTriggered ? (
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-extrabold uppercase tracking-wide flex items-center gap-1 border ${
                        isSell 
                          ? 'bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/20' 
                          : 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20'
                      }`}>
                        {isSell ? <ArrowDownRight className="w-3 h-3" /> : <ArrowUpRight className="w-3 h-3" />}
                        {item.signal.direction} SIGNAL TRIGGERED
                      </span>
                    ) : (
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wide border ${statusBadge.color}`}>
                        {statusBadge.label}
                      </span>
                    )}

                    {/* Zone Type */}
                    <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${typeBadge.color}`}>
                      {typeBadge.label}
                    </span>
                  </div>

                  <div className="text-[11px] text-zinc-400 flex items-center gap-2">
                    <span className="font-mono text-zinc-500 dark:text-zinc-400 truncate max-w-[180px]" title={item.userEmail}>
                      {item.userEmail}
                    </span>
                    {item.timing?.markedAt && (
                      <span className="hidden md:inline text-zinc-500 dark:text-zinc-500">
                        • Marked {new Date(item.timing.markedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                      </span>
                    )}
                  </div>
                </div>

                {/* Price Levels Grid */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 my-3.5">
                  <div className="p-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-950/80 border border-zinc-200/70 dark:border-zinc-800/60">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-400 block mb-0.5">Zone Low</span>
                    <span className="text-xs font-bold font-mono text-zinc-800 dark:text-zinc-200">
                      {formatPrice(item.priceLevels?.low, item.pair)}
                    </span>
                  </div>

                  <div className="p-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-950/80 border border-zinc-200/70 dark:border-zinc-800/60">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-400 block mb-0.5">Zone High</span>
                    <span className="text-xs font-bold font-mono text-zinc-800 dark:text-zinc-200">
                      {formatPrice(item.priceLevels?.high, item.pair)}
                    </span>
                  </div>

                  <div className="p-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-950/80 border border-zinc-200/70 dark:border-zinc-800/60">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-400 block mb-0.5">Zone Width</span>
                    <span className="text-xs font-bold font-mono text-sky-600 dark:text-sky-400">
                      {formatPips(item.priceLevels?.low, item.priceLevels?.high, item.pair)}
                    </span>
                  </div>

                  <div className="p-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-950/80 border border-zinc-200/70 dark:border-zinc-800/60">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-400 block mb-0.5">Invalidation</span>
                    <span className="text-xs font-bold font-mono text-rose-600 dark:text-rose-400">
                      {formatPrice(item.priceLevels?.invalidation, item.pair)}
                    </span>
                  </div>
                </div>

                {/* If Signal was triggered, display execution matrix */}
                {item.signal?.isTriggered && (item.signal.entryPrice || item.signal.stopLoss) && (
                  <div className="p-3 mb-3 rounded-xl bg-zinc-100/60 dark:bg-zinc-900/40 border border-zinc-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-3 text-xs">
                    <div className="flex flex-wrap items-center gap-4">
                      <div>
                        <span className="text-[10px] font-bold text-zinc-400 uppercase mr-1.5">Entry:</span>
                        <span className="font-mono font-bold text-zinc-900 dark:text-white">
                          {formatPrice(item.signal.entryPrice, item.pair)}
                        </span>
                      </div>
                      <div>
                        <span className="text-[10px] font-bold text-rose-500 uppercase mr-1.5">SL:</span>
                        <span className="font-mono font-bold text-rose-600 dark:text-rose-400">
                          {formatPrice(item.signal.stopLoss, item.pair)}
                        </span>
                      </div>
                      <div>
                        <span className="text-[10px] font-bold text-emerald-500 uppercase mr-1.5">TP1:</span>
                        <span className="font-mono font-bold text-emerald-600 dark:text-emerald-400">
                          {formatPrice(item.signal.takeProfit, item.pair)}
                        </span>
                      </div>
                      <div className="hidden sm:block">
                        <span className="text-[10px] font-bold text-zinc-400 uppercase mr-1.5">R:R:</span>
                        <span className="font-mono font-bold text-sky-600 dark:text-sky-400">1:2.0</span>
                      </div>
                    </div>

                    <div className="text-[10px] font-bold uppercase px-2 py-0.5 rounded bg-zinc-200 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300">
                      Execution: {item.signal.tradeStatus || 'ACTIVE'}
                    </div>
                  </div>
                )}

                {/* Why Triggered Executive Reason Callout */}
                <div className="p-3 rounded-xl bg-sky-500/5 dark:bg-sky-500/10 border border-sky-500/15 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-zinc-800 dark:text-zinc-200">
                  <div className="flex items-start gap-2.5">
                    <Sparkles className="w-4 h-4 text-sky-500 shrink-0 mt-0.5" />
                    <div className="space-y-1">
                      <p className="font-medium text-[11px] leading-relaxed">
                        {item.reasons?.reasoning || item.reasons?.tradeReason || 'Candidate institutional zone identified by Market Structure Engine.'}
                      </p>
                      {item.reasons?.htfReason && (
                        <p className="text-[10px] text-zinc-500 dark:text-zinc-400 leading-normal">
                          <span className="font-bold text-zinc-700 dark:text-zinc-300">HTF Validation:</span> {item.reasons.htfReason}
                        </p>
                      )}
                    </div>
                  </div>

                  <button
                    onClick={() => setSelectedZone(item)}
                    className="shrink-0 px-3 py-1.5 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 rounded-xl text-[11px] font-bold text-zinc-900 dark:text-white transition-all flex items-center justify-center gap-1.5 cursor-pointer shadow-sm"
                  >
                    <Sliders className="w-3 h-3 text-sky-500" />
                    Inspect Why Triggered
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Deep Inspection Modal */}
      {selectedZone && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 fade-group animate-fade-in">
          <div className="bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 w-full max-w-2xl rounded-3xl p-6 shadow-2xl max-h-[90svh] overflow-y-auto space-y-5">
            {/* Modal Header */}
            <div className="flex items-start justify-between pb-3 border-b border-zinc-200 dark:border-zinc-800">
              <div>
                <div className="flex items-center gap-2">
                  <div className="p-1.5 bg-sky-500/10 text-sky-600 dark:text-sky-400 rounded-lg">
                    <Crosshair className="w-5 h-5" />
                  </div>
                  <h3 className="text-base font-bold text-zinc-950 dark:text-white font-display">
                    Zone Signal Diagnostics & Strategy Rationale
                  </h3>
                </div>
                <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">
                  Watcher ID: <span className="font-mono text-zinc-700 dark:text-zinc-300">{selectedZone.id}</span>
                </p>
              </div>

              <button
                onClick={() => { setSelectedZone(null); setShowRawJson(false); }}
                className="p-1.5 text-zinc-400 hover:text-zinc-950 dark:hover:text-white rounded-lg transition-colors cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Core Summary Grid */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
                <span className="text-[10px] font-bold text-zinc-400 uppercase block mb-1">Asset Pair</span>
                <span className="text-sm font-extrabold text-zinc-900 dark:text-white font-mono">
                  {selectedZone.pair} <span className="text-xs font-normal text-zinc-500">({selectedZone.timeframe})</span>
                </span>
              </div>

              <div className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
                <span className="text-[10px] font-bold text-zinc-400 uppercase block mb-1">Zone Status</span>
                <span className="text-xs font-extrabold text-zinc-900 dark:text-white">
                  {selectedZone.zoneStatus}
                </span>
              </div>

              <div className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
                <span className="text-[10px] font-bold text-zinc-400 uppercase block mb-1">Direction</span>
                <span className={`text-xs font-extrabold ${selectedZone.signal?.direction === 'SELL' ? 'text-rose-500' : 'text-emerald-500'}`}>
                  {selectedZone.signal?.direction || 'NEUTRAL'}
                </span>
              </div>

              <div className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
                <span className="text-[10px] font-bold text-zinc-400 uppercase block mb-1">Zone Strength</span>
                <span className="text-xs font-extrabold text-sky-600 dark:text-sky-400 font-mono">
                  {selectedZone.reasons?.strength ? `${selectedZone.reasons.strength}%` : '85% (High)'}
                </span>
              </div>
            </div>

            {/* Section 1: Price Levels & Structural Boundaries */}
            <div className="p-4 rounded-2xl bg-zinc-50 dark:bg-zinc-900/70 border border-zinc-200 dark:border-zinc-800 space-y-3">
              <h5 className="text-xs font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400 flex items-center gap-1.5">
                <Layers className="w-3.5 h-3.5 text-sky-500" /> Structural Price Levels (watchers table)
              </h5>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                <div>
                  <span className="text-[10px] text-zinc-400 block">Zone Low</span>
                  <span className="font-mono font-bold text-zinc-800 dark:text-zinc-200">
                    {formatPrice(selectedZone.priceLevels?.low, selectedZone.pair)}
                  </span>
                </div>
                <div>
                  <span className="text-[10px] text-zinc-400 block">Zone High</span>
                  <span className="font-mono font-bold text-zinc-800 dark:text-zinc-200">
                    {formatPrice(selectedZone.priceLevels?.high, selectedZone.pair)}
                  </span>
                </div>
                <div>
                  <span className="text-[10px] text-zinc-400 block">Spread / Width</span>
                  <span className="font-mono font-bold text-sky-600 dark:text-sky-400">
                    {formatPips(selectedZone.priceLevels?.low, selectedZone.priceLevels?.high, selectedZone.pair)}
                  </span>
                </div>
                <div>
                  <span className="text-[10px] text-zinc-400 block">Invalidation Cutoff</span>
                  <span className="font-mono font-bold text-rose-500">
                    {formatPrice(selectedZone.priceLevels?.invalidation, selectedZone.pair)}
                  </span>
                </div>
              </div>
            </div>

            {/* Section 1b: Interactive Supply & Demand Chart Overlay */}
            {(selectedZone.priceLevels?.high || (selectedZone.markedZones && selectedZone.markedZones.length > 0) || (selectedZone.persistedZones && selectedZone.persistedZones.length > 0)) && (
              <SupplyDemandChart
                pair={selectedZone.pair}
                timeframe={selectedZone.timeframe || 'H1'}
                candles={inspectorCandles}
                primaryZone={
                  selectedZone.rawZoneData && typeof selectedZone.rawZoneData.high === 'number'
                    ? selectedZone.rawZoneData
                    : selectedZone.priceLevels?.high && selectedZone.priceLevels?.low
                    ? {
                        id: selectedZone.id,
                        type: selectedZone.zoneType,
                        direction: selectedZone.signal?.direction || (selectedZone.zoneType?.includes('BEARISH') ? 'SELL' : 'BUY'),
                        high: Number(selectedZone.priceLevels.high),
                        low: Number(selectedZone.priceLevels.low),
                        status: selectedZone.zoneStatus,
                        createdCandleTime: selectedZone.timing?.createdCandleTime
                      }
                    : null
                }
                markedZones={selectedZone.markedZones || selectedZone.rawZoneData?.markedZones}
                persistedZones={selectedZone.persistedZones}
                srLevels={selectedZone.srLevels || selectedZone.rawZoneData?.srLevels}
                loading={loadingInspectorCandles}
                height={250}
              />
            )}

            {/* Section 2: Why This Signal Was Triggered */}
            <div className="p-4 rounded-2xl bg-sky-500/5 dark:bg-sky-500/10 border border-sky-500/20 space-y-3">
              <h5 className="text-xs font-bold uppercase tracking-wider text-sky-600 dark:text-sky-400 flex items-center gap-1.5">
                <Sparkles className="w-4 h-4" /> Why Signal Was Triggered (AI Decision Engine)
              </h5>
              
              <div className="space-y-2.5 text-xs">
                <div className="flex items-start gap-2">
                  <CheckCircle className="w-4 h-4 text-emerald-500 shrink-0 mt-0.5" />
                  <div>
                    <span className="font-bold text-zinc-900 dark:text-white">Institutional Zone Detection: </span>
                    <span className="text-zinc-600 dark:text-zinc-300">{selectedZone.reasons?.reasoning}</span>
                  </div>
                </div>

                <div className="flex items-start gap-2">
                  <CheckCircle className="w-4 h-4 text-emerald-500 shrink-0 mt-0.5" />
                  <div>
                    <span className="font-bold text-zinc-900 dark:text-white">Higher Timeframe (HTF) Trend Alignment: </span>
                    <span className="text-zinc-600 dark:text-zinc-300">
                      {selectedZone.reasons?.htfReason || `Aligned with ${selectedZone.reasons?.htfTimeframe || 'H4'} ${selectedZone.reasons?.htfTrend || 'BEARISH'} trend structure.`}
                    </span>
                  </div>
                </div>

                <div className="flex items-start gap-2">
                  <CheckCircle className="w-4 h-4 text-emerald-500 shrink-0 mt-0.5" />
                  <div>
                    <span className="font-bold text-zinc-900 dark:text-white">Zone Mitigation & Entry Validation: </span>
                    <span className="text-zinc-600 dark:text-zinc-300">
                      {selectedZone.timing?.tappedAt 
                        ? `Price tapped unmitigated zone boundary at ${new Date(selectedZone.timing.tappedAt).toUTCString()}, triggering confirmation criteria.`
                        : `Zone marked on unmitigated order flow at ${new Date(selectedZone.timing?.markedAt || Date.now()).toUTCString()}.`}
                    </span>
                  </div>
                </div>

                {selectedZone.signal?.isTriggered && (
                  <div className="flex items-start gap-2">
                    <CheckCircle className="w-4 h-4 text-emerald-500 shrink-0 mt-0.5" />
                    <div>
                      <span className="font-bold text-zinc-900 dark:text-white">Execution Parameters: </span>
                      <span className="text-zinc-600 dark:text-zinc-300 font-mono">
                        Entry: {formatPrice(selectedZone.signal.entryPrice, selectedZone.pair)} • SL: {formatPrice(selectedZone.signal.stopLoss, selectedZone.pair)} • TP: {formatPrice(selectedZone.signal.takeProfit, selectedZone.pair)} (1:2 R:R Ratio)
                      </span>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Section 3: Technical & Database Metadata */}
            <div className="p-4 rounded-2xl bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-zinc-500 dark:text-zinc-400">Database Record & Telemetry</span>
                <button
                  onClick={() => setShowRawJson(!showRawJson)}
                  className="text-xs text-sky-600 dark:text-sky-400 font-bold hover:underline flex items-center gap-1 cursor-pointer"
                >
                  <FileCode className="w-3.5 h-3.5" />
                  {showRawJson ? 'Hide Raw JSON' : 'Inspect Raw zone_data'}
                </button>
              </div>

              <div className="grid grid-cols-2 gap-2 text-xs text-zinc-500 dark:text-zinc-400">
                <div>
                  <span className="text-[10px] text-zinc-400 block">Subscriber Email:</span>
                  <span className="font-mono text-zinc-800 dark:text-zinc-200">{selectedZone.userEmail}</span>
                </div>
                <div>
                  <span className="text-[10px] text-zinc-400 block">Origin Candle Time:</span>
                  <span className="font-mono text-zinc-800 dark:text-zinc-200">{selectedZone.timing?.createdCandleTime || 'N/A'}</span>
                </div>
              </div>

              {showRawJson && (
                <div className="mt-3 p-3 bg-zinc-950 text-zinc-200 rounded-xl font-mono text-[10px] overflow-x-auto border border-zinc-800">
                  <pre>{JSON.stringify({
                    watcher_id: selectedZone.id,
                    pair: selectedZone.pair,
                    zone_type: selectedZone.zoneType,
                    zone_status: selectedZone.zoneStatus,
                    price_levels: selectedZone.priceLevels,
                    signal: selectedZone.signal,
                    zone_data: selectedZone.rawZoneData
                  }, null, 2)}</pre>
                </div>
              )}
            </div>

            {/* Footer Close */}
            <div className="flex justify-end pt-2">
              <button
                onClick={() => { setSelectedZone(null); setShowRawJson(false); }}
                className="px-5 py-2 bg-zinc-900 dark:bg-white text-white dark:text-zinc-900 rounded-xl text-xs font-extrabold hover:bg-zinc-800 dark:hover:bg-zinc-100 transition-all cursor-pointer"
              >
                Close Diagnostics
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

// ----------------------------------------------------
// 2. Users Subpage
// ----------------------------------------------------
const UsersPage = ({ fetchWithAuth, showToast }: { fetchWithAuth: any; showToast: any }) => {
  const [users, setUsers] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [aiStatusFilter, setAiStatusFilter] = useState('ALL');
  const [selectedUser, setSelectedUser] = useState<any | null>(null);
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [sortField, setSortField] = useState<string>('created_at');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('desc');
  const [currentPage, setCurrentPage] = useState(1);
  const itemsPerPage = 10;

  const handleSort = (field: string) => {
    if (sortField === field) {
      setSortOrder(sortOrder === 'asc' ? 'desc' : 'asc');
    } else {
      setSortField(field);
      setSortOrder('asc');
    }
    setCurrentPage(1);
  };

  const fetchUsers = async () => {
    setLoading(true);
    try {
      const res = await fetchWithAuth('/api/admin/users');
      const json = await res.json();
      if (json.success) {
        setUsers(json.users);
        setError(null);
      } else {
        setError(json.error || "Failed to load users list.");
      }
    } catch (err: any) {
      setError(err.message || "Network error fetching users.");
    } finally {
      setLoading(false);
    }
  };

  const [stopReceipt, setStopReceipt] = useState<any | null>(null);
  const [recoveryReceipt, setRecoveryReceipt] = useState<any | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [recoveryStatusLoading, setRecoveryStatusLoading] = useState(false);
  const [recoveryStatusError, setRecoveryStatusError] = useState<string | null>(null);
  const [recoveryStatusData, setRecoveryStatusData] = useState<{ isPropFirm: boolean; snapshot: any | null } | null>(null);
  const [recoveryConfirmOpen, setRecoveryConfirmOpen] = useState(false);
  const [recoveryNote, setRecoveryNote] = useState('');
  const [recoverySubmitting, setRecoverySubmitting] = useState(false);
  const [recoveryPickerOpen, setRecoveryPickerOpen] = useState(false);
  const [recoveryPickerUserId, setRecoveryPickerUserId] = useState('');

  const loadUserRecoveryStatus = useCallback(async (targetUserId: string) => {
    setRecoveryStatusLoading(true);
    setRecoveryStatusError(null);
    try {
      const res = await fetchWithAuth(`/api/admin/prop-firm/recovery?userId=${encodeURIComponent(targetUserId)}`);
      const json = await res.json();
      if (res.ok && json.success) {
        setRecoveryStatusData({
          isPropFirm: Boolean(json.isPropFirm),
          snapshot: json.snapshot || null,
        });
      } else {
        setRecoveryStatusData(null);
        setRecoveryStatusError(json.error || `Could not load Prop Firm risk status (HTTP ${res.status}).`);
      }
    } catch (err: any) {
      setRecoveryStatusData(null);
      setRecoveryStatusError(err.message || 'Network error loading Prop Firm risk status.');
    } finally {
      setRecoveryStatusLoading(false);
    }
  }, [fetchWithAuth]);

  const openUserInspection = (user: any, openRecoveryConfirm = false) => {
    setSelectedUser(user);
    setRecoveryConfirmOpen(openRecoveryConfirm);
    setRecoveryNote('');
    setRecoveryStatusError(null);
    setRecoveryStatusData(null);
    if (user?.id) {
      loadUserRecoveryStatus(user.id);
    }
  };

  const handleAuthorizeRecovery = async (user: any) => {
    if (!user?.id) return;
    setRecoverySubmitting(true);
    setRecoveryStatusError(null);
    setActionError(null);
    try {
      const res = await fetchWithAuth('/api/admin/prop-firm/recovery', {
        method: 'POST',
        body: JSON.stringify({
          userId: user.id,
          confirmAcknowledged: true,
          note: recoveryNote.trim() || undefined,
        }),
      });
      const json = await res.json();
      if (res.ok && json.success) {
        const msg = json.message || 'Prop Firm account recovery authorized by administrator.';
        showToast(msg, 'success');
        if (json.receipt) {
          setRecoveryReceipt(json.receipt);
        }
        setRecoveryConfirmOpen(false);
        setRecoveryNote('');
        if (json.snapshot) {
          setRecoveryStatusData({ isPropFirm: true, snapshot: json.snapshot });
        } else {
          loadUserRecoveryStatus(user.id);
        }
        const updatedRiskPatch = {
          ...(user.prop_firm_risk || {}),
          is_prop_firm: true,
          risk_mode: json.snapshot?.currentRiskMode || user.prop_firm_risk?.risk_mode,
          account_streak_paused: Boolean(json.snapshot?.accountStreakPaused),
          drawdown_safety_paused: Boolean(json.snapshot?.drawdownSafetyPaused),
          account_consecutive_losses: Number(json.snapshot?.accountConsecutiveLosses ?? 0),
          recovery_authorized_at: json.receipt?.authorizedAt || new Date().toISOString(),
          recovery_authorized_by: json.receipt?.authorizedBy || null,
          recovery_required: false,
        };
        setUsers((prev) =>
          prev.map((u) =>
            u.id === user.id
              ? {
                  ...u,
                  prop_firm_risk: updatedRiskPatch,
                }
              : u
          )
        );
        setSelectedUser((prev: any) =>
          prev && prev.id === user.id
            ? {
                ...prev,
                prop_firm_risk: updatedRiskPatch,
              }
            : prev
        );
        fetchUsers();
      } else {
        const errMsg = json.error || `Failed to authorize account recovery (HTTP ${res.status}).`;
        setRecoveryStatusError(errMsg);
        setActionError(errMsg);
        showToast(errMsg, 'error');
        if (json.snapshot) {
          setRecoveryStatusData({ isPropFirm: true, snapshot: json.snapshot });
        }
      }
    } catch (err: any) {
      const errMsg = err.message || 'Account recovery request failed.';
      setRecoveryStatusError(errMsg);
      setActionError(errMsg);
      showToast(errMsg, 'error');
    } finally {
      setRecoverySubmitting(false);
    }
  };

  const handleUserAction = async (
    userId: string,
    action: 'stop' | 'pause' | 'resume' | 'delete',
    watcherId?: string | null
  ) => {
    if (action === 'delete' && !window.confirm("Are you absolutely sure you want to DELETE this user's watcher? This cannot be undone.")) {
      return;
    }

    setActionLoading(userId);
    setActionError(null);
    try {
      const res = await fetchWithAuth('/api/admin/users/action', {
        method: 'POST',
        body: JSON.stringify({ userId, watcherId: watcherId || undefined, action })
      });
      const json = await res.json();
      if (res.ok && json.success) {
        const msg = json.message || (action === 'stop' ? 'Watcher successfully stopped by administrator.' : `Action ${action} executed successfully!`);
        showToast(msg, 'success');
        if ((action === 'stop' || action === 'pause') && json.receipt) {
          setStopReceipt(json.receipt);
        }
        const nextStatus = action === 'stop' || action === 'delete' ? 'stopped' : action === 'pause' ? 'paused' : 'active';
        setUsers((prev) =>
          prev.map((u) =>
            u.id === userId
              ? {
                  ...u,
                  watcher_status: action === 'delete' ? 'none' : nextStatus,
                  stopped_at: action === 'stop' ? (json.receipt?.stoppedAt || new Date().toISOString()) : (action === 'resume' ? null : u.stopped_at)
                }
              : u
          )
        );
        if (selectedUser && selectedUser.id === userId) {
          setSelectedUser((prev: any) => ({
            ...prev,
            watcher_status: action === 'delete' ? 'none' : nextStatus,
            stopped_at: action === 'stop' ? (json.receipt?.stoppedAt || new Date().toISOString()) : prev?.stopped_at
          }));
        }
        fetchUsers();
      } else {
        const errMsg = json.error || `Failed executing ${action} action (HTTP ${res.status}).`;
        setActionError(errMsg);
        showToast(errMsg, 'error');
      }
    } catch (err: any) {
      const errMsg = err.message || "Action request failed.";
      setActionError(errMsg);
      showToast(errMsg, 'error');
    } finally {
      setActionLoading(null);
    }
  };

  useEffect(() => {
    fetchUsers();
  }, []);

  const filteredUsers = users.filter(user => {
    const matchesSearch = user.email?.toLowerCase().includes(searchQuery.toLowerCase()) ||
      user.full_name?.toLowerCase().includes(searchQuery.toLowerCase()) ||
      user.id?.includes(searchQuery);

    if (aiStatusFilter === 'ALL') return matchesSearch;
    const uStatus = user.gemini_status || 'READY';
    return matchesSearch && uStatus === aiStatusFilter;
  });

  const sortedUsers = [...filteredUsers].sort((a, b) => {
    let valA = a[sortField] || '';
    let valB = b[sortField] || '';
    
    if (typeof valA === 'string') valA = valA.toLowerCase();
    if (typeof valB === 'string') valB = valB.toLowerCase();

    if (valA < valB) return sortOrder === 'asc' ? -1 : 1;
    if (valA > valB) return sortOrder === 'asc' ? 1 : -1;
    return 0;
  });

  const totalPages = Math.ceil(sortedUsers.length / itemsPerPage);
  const currentUsers = sortedUsers.slice((currentPage - 1) * itemsPerPage, currentPage * itemsPerPage);

  const recoveryPendingUsers = users.filter(
    (u) => u.prop_firm_risk?.recovery_required && !u.prop_firm_risk?.permanent_drawdown_locked
  );
  const propFirmUsers = users.filter((u) => u.prop_firm_risk?.is_prop_firm);

  const handleOpenTopRecoveryAction = () => {
    if (recoveryPendingUsers.length === 1) {
      openUserInspection(recoveryPendingUsers[0], true);
      return;
    }
    if (recoveryPendingUsers.length === 0 && propFirmUsers.length === 1) {
      openUserInspection(propFirmUsers[0], true);
      return;
    }
    const defaultTarget =
      recoveryPendingUsers[0]?.id || propFirmUsers[0]?.id || sortedUsers[0]?.id || '';
    setRecoveryPickerUserId(defaultTarget);
    setRecoveryPickerOpen(true);
  };

  return (
    <div className="p-6 space-y-6">
      {/* Header & Controls */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-2 border-b border-zinc-200 dark:border-zinc-900">
        <div>
          <h3 className="text-lg font-bold text-zinc-950 dark:text-white font-display">User Accounts</h3>
          <p className="text-xs text-zinc-500">Audit registered users, check integration status, or manage their market scanners.</p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={handleOpenTopRecoveryAction}
            className={`px-3 py-2 text-xs font-bold rounded-xl border transition-colors cursor-pointer flex items-center gap-1.5 whitespace-nowrap shrink-0 ${
              recoveryPendingUsers.length > 0
                ? 'bg-amber-500/15 border-amber-500/40 text-amber-700 dark:text-amber-300 hover:bg-amber-500/25 shadow-tint-caution'
                : 'bg-white dark:bg-zinc-900 border-zinc-200 dark:border-zinc-800 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-800'
            }`}
            title="Inspect and authorize Prop Firm account recovery"
          >
            <RotateCcw className="w-3.5 h-3.5 shrink-0" />
            <span>Authorize Recovery</span>
            {recoveryPendingUsers.length > 0 && (
              <span className="ml-0.5 px-1.5 py-0.5 rounded bg-amber-500/25 text-[10px] font-mono">
                {recoveryPendingUsers.length}
              </span>
            )}
          </button>
          <select 
            value={aiStatusFilter}
            onChange={e => setAiStatusFilter(e.target.value)}
            className="bg-white dark:bg-zinc-950 text-xs text-zinc-600 dark:text-zinc-300 border border-zinc-200 dark:border-zinc-900 rounded-xl px-3 py-2 focus:outline-none focus:border-zinc-400 dark:focus:border-zinc-800 cursor-pointer"
          >
            <option value="ALL">All AI Statuses</option>
            <option value="READY">READY</option>
            <option value="NEEDS_ATTENTION">NEEDS_ATTENTION</option>
            <option value="INVALID_KEY">INVALID_KEY</option>
            <option value="QUOTA_EXHAUSTED">QUOTA_EXHAUSTED</option>
            <option value="BILLING_REQUIRED">BILLING_REQUIRED</option>
          </select>
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-zinc-400 dark:text-zinc-500" />
            <input 
              type="text" 
              placeholder="Search by email..."
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              className="bg-white dark:bg-zinc-950 text-xs text-zinc-800 dark:text-zinc-200 border border-zinc-200 dark:border-zinc-900 rounded-xl pl-9 pr-4 py-2 w-48 sm:w-64 focus:outline-none focus:border-zinc-400 dark:focus:border-zinc-800"
            />
          </div>
          <button onClick={fetchUsers} className="p-2 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-lg hover:bg-zinc-50 dark:hover:bg-zinc-800 text-zinc-600 dark:text-zinc-300 transition-colors cursor-pointer shrink-0" title="Refresh Users">
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {recoveryPendingUsers.length > 0 && (
        <div className="p-4 rounded-2xl bg-amber-500/10 border border-amber-500/30 shadow-tint-caution space-y-2.5">
          <div className="flex items-center gap-2 text-xs font-bold text-amber-700 dark:text-amber-300">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>
              Action Required: {recoveryPendingUsers.length} Prop Firm {recoveryPendingUsers.length === 1 ? 'account is' : 'accounts are'} paused and waiting for recovery authorization.
            </span>
          </div>
          <div className="divide-y divide-amber-500/20 pt-1 border-t border-amber-500/20">
            {recoveryPendingUsers.map((pu) => (
              <div key={pu.id} className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 py-2 first:pt-1 last:pb-0 w-full min-w-0">
                <div className="text-[11px] text-zinc-700 dark:text-zinc-300 min-w-0">
                  <strong className="text-zinc-950 dark:text-white break-all">{pu.email}</strong>
                  <span className="text-zinc-500 block sm:inline sm:ml-2">
                    {pu.prop_firm_risk?.account_streak_pause_reason ||
                      pu.prop_firm_risk?.drawdown_safety_pause_reason ||
                      `${pu.prop_firm_risk?.account_consecutive_losses || 0} consecutive losses`}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => openUserInspection(pu, true)}
                  className="self-start sm:self-auto px-3 py-1.5 text-[11px] font-bold bg-amber-500 hover:bg-amber-400 text-zinc-950 rounded-lg transition-colors cursor-pointer flex items-center gap-1.5 shrink-0 whitespace-nowrap shadow-tint-caution"
                >
                  <RotateCcw className="w-3.5 h-3.5 shrink-0" /> Authorize Recovery
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {actionError && (
        <div className="p-4 rounded-xl bg-rose-500/10 border border-rose-500/20 text-rose-500 dark:text-rose-400 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 text-xs font-semibold">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{actionError}</span>
          </div>
          <button onClick={() => setActionError(null)} className="text-rose-400 hover:text-rose-200 cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {stopReceipt && (
        <div className="p-4 rounded-2xl bg-emerald-500/10 border border-emerald-500/25 text-zinc-900 dark:text-zinc-100 space-y-2">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-xs font-bold text-emerald-700 dark:text-emerald-400">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>Watcher successfully stopped by administrator.</span>
            </div>
            <button onClick={() => setStopReceipt(null)} className="text-zinc-400 hover:text-white cursor-pointer">
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-[11px] font-mono text-zinc-600 dark:text-zinc-300">
            <span>User: <strong className="text-zinc-950 dark:text-white">{stopReceipt.username || stopReceipt.email || stopReceipt.userId}</strong></span>
            <span>Watcher ID: <strong className="text-zinc-950 dark:text-white">{stopReceipt.watcherId}</strong></span>
            <span>Pair: <strong className="text-zinc-950 dark:text-white">{stopReceipt.pair}</strong></span>
            <span>Previous Status: <strong className="uppercase">{stopReceipt.previousStatus}</strong></span>
            <span>New Status: <strong className="uppercase text-rose-500">{stopReceipt.newStatus}</strong></span>
            <span>Stop Time: <strong>{new Date(stopReceipt.stoppedAt).toLocaleString()}</strong></span>
          </div>
        </div>
      )}

      {recoveryReceipt && (
        <div className="p-4 rounded-2xl bg-emerald-500/10 border border-emerald-500/25 text-zinc-900 dark:text-zinc-100 space-y-2">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-xs font-bold text-emerald-700 dark:text-emerald-400">
              <ShieldCheck className="w-4 h-4 shrink-0" />
              <span>Prop Firm account recovery authorized by administrator.</span>
            </div>
            <button onClick={() => setRecoveryReceipt(null)} className="text-zinc-400 hover:text-white cursor-pointer">
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-[11px] font-mono text-zinc-600 dark:text-zinc-300">
            <span>User: <strong className="text-zinc-950 dark:text-white">{recoveryReceipt.username || recoveryReceipt.email || recoveryReceipt.userId}</strong></span>
            <span>Authorized By: <strong className="text-zinc-950 dark:text-white">{recoveryReceipt.authorizedBy}</strong></span>
            <span>Risk Mode: <strong className="uppercase text-emerald-600 dark:text-emerald-400">{recoveryReceipt.riskMode}</strong></span>
            <span>Authorized At: <strong>{new Date(recoveryReceipt.authorizedAt).toLocaleString()}</strong></span>
            {recoveryReceipt.note && <span className="col-span-2">Note: <strong>{recoveryReceipt.note}</strong></span>}
          </div>
        </div>
      )}

      {loading ? (
        <div className="flex flex-col items-center justify-center py-20 text-zinc-400">
          <RefreshCw className="w-8 h-8 animate-spin text-sky-500 mb-3" />
          <span className="text-xs font-semibold">Fetching Gaks AI registered user profiles...</span>
        </div>
      ) : error ? (
        <div className="p-6 rounded-xl bg-rose-500/10 border border-rose-500/20 text-rose-400 flex items-center gap-3 shadow-tint-risk">
          <AlertTriangle className="w-5 h-5 shrink-0" />
          <span className="text-sm font-semibold">Error: {error}</span>
        </div>
      ) : filteredUsers.length === 0 ? (
        <div className="p-12 text-center text-zinc-400 dark:text-zinc-500 border border-dashed border-zinc-200 dark:border-zinc-900 rounded-2xl bg-zinc-50 dark:bg-zinc-950/20">
          <Search className="w-8 h-8 mx-auto mb-2 text-zinc-300 dark:text-zinc-700" />
          <p className="text-xs font-semibold">No users found matching "{searchQuery}"</p>
        </div>
      ) : (
        <div className="bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-2xl overflow-hidden shadow-sm dark:shadow-xl">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-zinc-200 dark:border-zinc-900 text-[10px] font-bold uppercase tracking-wider text-zinc-500 bg-zinc-100 dark:bg-zinc-950/50">
                  <th className="py-4 px-5 cursor-pointer hover:text-zinc-950 dark:hover:text-zinc-300" onClick={() => handleSort('email')}>User Profile / ID</th>
                  <th className="py-4 px-5 text-center">Integrations</th>
                  <th className="py-4 px-5 text-center cursor-pointer hover:text-zinc-950 dark:hover:text-zinc-300" onClick={() => handleSort('gemini_status')}>AI Status</th>
                  <th className="py-4 px-5 text-center cursor-pointer hover:text-zinc-950 dark:hover:text-zinc-300" onClick={() => handleSort('watcher_status')}>Watcher Status</th>
                  <th className="py-4 px-5">Selected Setup</th>
                  <th className="py-4 px-5 cursor-pointer hover:text-zinc-950 dark:hover:text-zinc-300" onClick={() => handleSort('created_at')}>Joined</th>
                  <th className="py-4 px-5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {currentUsers.map(user => (
                  <tr key={user.id} className="border-b border-zinc-200 dark:border-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-900/30 transition-colors">
                    <td className="py-4 px-5">
                      <div className="flex flex-col">
                        <span className="text-xs font-bold text-zinc-800 dark:text-zinc-200">{user.email}</span>
                        <span className="text-[10px] font-mono text-zinc-500 mt-1">{user.full_name || "No name set"}</span>
                        <span className="text-[9px] text-zinc-400 dark:text-zinc-600 font-mono mt-0.5">{user.id}</span>
                      </div>
                    </td>
                    <td className="py-4 px-5">
                      <div className="flex justify-center items-center gap-3">
                        <span className={`flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full font-semibold border ${user.telegram_connected ? 'bg-sky-500/10 text-sky-600 dark:text-sky-400 border-sky-500/10' : 'bg-zinc-100 dark:bg-zinc-900 text-zinc-500 border-zinc-200 dark:border-zinc-900'}`}>
                          TG
                        </span>
                        <span className={`flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full font-semibold border ${user.gemini_configured ? 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/10' : 'bg-zinc-100 dark:bg-zinc-900 text-zinc-500 border-zinc-200 dark:border-zinc-900'}`}>
                          Gemini
                        </span>
                      </div>
                    </td>
                    <td className="py-4 px-5 text-center">
                      <span className={`inline-flex px-2 py-0.5 rounded-full text-[10px] font-bold uppercase border whitespace-nowrap ${
                        (!user.gemini_status || user.gemini_status === 'READY') ? 'bg-zinc-800 text-zinc-200 border-zinc-700' :
                        user.gemini_status === 'QUOTA_EXHAUSTED' ? 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20' :
                        user.gemini_status === 'INVALID_KEY' ? 'bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/20' :
                        user.gemini_status === 'BILLING_REQUIRED' ? 'bg-sky-500/10 text-sky-600 dark:text-sky-400 border-sky-500/20' :
                        'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20'
                      }`}>
                        {user.gemini_status === 'INVALID_KEY'
                          ? 'Error: Invalid Key'
                          : user.gemini_status === 'QUOTA_EXHAUSTED'
                          ? 'Warning: Quota'
                          : user.gemini_status === 'BILLING_REQUIRED'
                          ? 'Notice: Billing'
                          : user.gemini_status || 'READY'}
                      </span>
                    </td>
                    <td className="py-4 px-5 text-center">
                      <span className={`inline-flex px-2 py-0.5 rounded-full text-[10px] font-bold uppercase border ${
                        user.watcher_status === 'active' ? 'bg-zinc-800 text-zinc-200 border-zinc-700' :
                        user.watcher_status === 'paused' ? 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20' :
                        'bg-zinc-100 dark:bg-zinc-900 text-zinc-500 border-zinc-200 dark:border-zinc-900'
                      }`}>
                        {user.watcher_status || 'N/A'}
                      </span>
                    </td>
                    <td className="py-4 px-5">
                      <div className="flex flex-col text-[10px]">
                        <span className="text-zinc-700 dark:text-zinc-300 font-semibold">{user.selected_pair} ({user.selected_timeframe})</span>
                        <span className="text-zinc-500 mt-1">Strategy: {user.selected_strategy}</span>
                        {user.prop_firm_risk?.is_prop_firm && (
                          <div className="mt-1.5 flex flex-wrap items-center gap-1">
                            {user.prop_firm_risk.permanent_drawdown_locked ? (
                              <span className="px-1.5 py-0.5 rounded bg-rose-500/15 border border-rose-500/30 text-rose-600 dark:text-rose-400 font-bold text-[9px] uppercase">
                                Max DD Locked
                              </span>
                            ) : user.prop_firm_risk.recovery_required ? (
                              <span className="px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/30 text-amber-600 dark:text-amber-400 font-bold text-[9px] uppercase">
                                Recovery Needed ({user.prop_firm_risk.account_consecutive_losses || 0} losses)
                              </span>
                            ) : (
                              <span className="px-1.5 py-0.5 rounded bg-zinc-200/70 dark:bg-zinc-900 border border-zinc-300 dark:border-zinc-800 text-zinc-600 dark:text-zinc-400 font-semibold text-[9px] uppercase">
                                Prop Firm {user.prop_firm_risk.risk_mode ? `• ${user.prop_firm_risk.risk_mode}` : ''}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    </td>
                    <td className="py-4 px-5 text-[10px] text-zinc-500 font-mono">
                      {user.created_at ? new Date(user.created_at).toLocaleDateString() : 'N/A'}
                    </td>
                    <td className="py-4 px-5">
                      <div className="flex items-center justify-end gap-2">
                        {user.prop_firm_risk?.is_prop_firm && !user.prop_firm_risk?.permanent_drawdown_locked && (
                          <button
                            onClick={() => openUserInspection(user, true)}
                            className={`px-2.5 py-1 text-[10px] font-bold rounded-lg transition-colors cursor-pointer flex items-center gap-1 border ${
                              user.prop_firm_risk?.recovery_required
                                ? 'bg-amber-500/15 border-amber-500/35 text-amber-700 dark:text-amber-300 hover:bg-amber-500/25'
                                : 'bg-white dark:bg-zinc-900 border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800'
                            }`}
                            title="Authorize Prop Firm Account Recovery"
                          >
                            <RotateCcw className="w-3 h-3" /> Authorize Recovery
                          </button>
                        )}
                        <button 
                          onClick={() => openUserInspection(user, false)}
                          className="px-2.5 py-1 text-[10px] font-bold bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-lg hover:bg-zinc-50 dark:hover:bg-zinc-800 text-zinc-600 dark:text-zinc-300 transition-colors cursor-pointer"
                        >
                          View
                        </button>
                        
                        {user.watcher_status === 'active' || user.watcher_status === 'paused' ? (
                          <button 
                            onClick={() => handleUserAction(user.id, 'stop', user.watcher_id)}
                            disabled={actionLoading !== null}
                            className="px-2 py-1 text-[10px] font-bold text-rose-500 bg-rose-500/10 border border-rose-500/20 hover:bg-rose-500/20 rounded-lg transition-colors cursor-pointer flex items-center gap-1"
                            title="Stop Watcher"
                          >
                            <Power className="w-3 h-3" /> Stop
                          </button>
                        ) : (
                          <button 
                            onClick={() => handleUserAction(user.id, 'resume', user.watcher_id)}
                            disabled={actionLoading !== null || !user.watcher_id}
                            className="p-1.5 text-zinc-200 hover:bg-zinc-800 rounded-lg transition-colors cursor-pointer disabled:opacity-40"
                            title="Resume Scanner"
                          >
                            <Play className="w-3.5 h-3.5" />
                          </button>
                        )}

                        <button 
                          onClick={() => handleUserAction(user.id, 'delete', user.watcher_id)}
                          disabled={actionLoading !== null || !user.watcher_id}
                          className="p-1.5 text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 rounded-lg transition-colors cursor-pointer disabled:opacity-40"
                          title="Delete Watcher"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Pagination */}
          {totalPages > 1 && (
            <div className="px-5 py-4 bg-zinc-100 dark:bg-zinc-950/80 border-t border-zinc-200 dark:border-zinc-900 flex items-center justify-between">
              <span className="text-[10px] text-zinc-500 font-bold uppercase tracking-wider">Page {currentPage} of {totalPages}</span>
              <div className="flex items-center gap-2">
                <button 
                  disabled={currentPage === 1}
                  onClick={() => setCurrentPage(prev => Math.max(1, prev - 1))}
                  className="px-3 py-1.5 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-lg text-[10px] font-bold text-zinc-400 dark:text-zinc-400 hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-50 transition-colors"
                >
                  Previous
                </button>
                <button 
                  disabled={currentPage === totalPages}
                  onClick={() => setCurrentPage(prev => Math.min(totalPages, prev + 1))}
                  className="px-3 py-1.5 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-lg text-[10px] font-bold text-zinc-400 dark:text-zinc-400 hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-50 transition-colors"
                >
                  Next
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Account Picker Modal for Header Authorize Account Recovery */}
      {recoveryPickerOpen && (
        <div className="fixed inset-0 bg-black/80 z-50 flex items-center justify-center p-4 backdrop-blur-xs fade-group animate-fade-in">
          <div className="bg-white dark:bg-[#0c0c0e] border border-zinc-200 dark:border-zinc-900 rounded-2xl p-6 w-full max-w-md shadow-2xl space-y-4 text-zinc-950 dark:text-white">
            <div className="flex justify-between items-start border-b border-zinc-100 dark:border-zinc-900 pb-3">
              <div>
                <h4 className="text-sm font-bold text-zinc-950 dark:text-white">Authorize Account Recovery</h4>
                <p className="text-[11px] text-zinc-500 mt-0.5">Select a user account to inspect Prop Firm pause status and authorize recovery.</p>
              </div>
              <button
                onClick={() => setRecoveryPickerOpen(false)}
                className="text-zinc-400 hover:text-zinc-950 dark:hover:text-white cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-2">
              <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 block">
                Target User Account
              </label>
              <select
                value={recoveryPickerUserId}
                onChange={(e) => setRecoveryPickerUserId(e.target.value)}
                className="w-full px-3 py-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 text-xs text-zinc-900 dark:text-zinc-100 focus:outline-none focus:border-amber-500"
              >
                {(propFirmUsers.length > 0 ? propFirmUsers : sortedUsers).map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.email}
                    {u.prop_firm_risk?.recovery_required ? ' — Recovery Needed' : u.prop_firm_risk?.is_prop_firm ? ' — Prop Firm' : ''}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex gap-2 pt-2">
              <button
                type="button"
                disabled={!recoveryPickerUserId}
                onClick={() => {
                  const chosen = users.find((u) => u.id === recoveryPickerUserId);
                  setRecoveryPickerOpen(false);
                  if (chosen) {
                    openUserInspection(chosen, true);
                  }
                }}
                className="flex-1 py-2.5 px-3 rounded-xl bg-amber-500 hover:bg-amber-400 text-zinc-950 text-xs font-bold transition-colors cursor-pointer disabled:opacity-45 flex items-center justify-center gap-1.5 whitespace-nowrap shadow-tint-caution"
              >
                <RotateCcw className="w-3.5 h-3.5 shrink-0" /> Check &amp; Authorize
              </button>
              <button
                type="button"
                onClick={() => setRecoveryPickerOpen(false)}
                className="py-2.5 px-3 rounded-xl bg-zinc-200 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 text-xs font-bold hover:bg-zinc-300 dark:hover:bg-zinc-700 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* User details Modal overlay */}
      {selectedUser && (
        <div className="fixed inset-0 bg-black/80 z-50 flex items-center justify-center p-4 backdrop-blur-xs fade-group animate-fade-in">
          <div className="bg-white dark:bg-[#0c0c0e] border border-zinc-200 dark:border-zinc-900 rounded-2xl p-5 sm:p-6 w-full max-w-lg max-h-[90svh] overflow-y-auto shadow-2xl space-y-4 text-zinc-950 dark:text-white">
            <div className="flex justify-between items-start border-b border-zinc-100 dark:border-zinc-900 pb-3 gap-3">
              <div className="min-w-0">
                <h4 className="text-sm font-bold text-zinc-950 dark:text-white">User Inspection Details</h4>
                <p className="text-[10px] text-zinc-500 font-mono mt-0.5 break-all">{selectedUser.id}</p>
              </div>
              <button
                onClick={() => {
                  setSelectedUser(null);
                  setRecoveryConfirmOpen(false);
                  setRecoveryStatusError(null);
                }}
                className="text-zinc-400 hover:text-zinc-950 dark:hover:text-white cursor-pointer shrink-0 p-1"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-4 text-xs">
              {/* Unified Inspection Sheet — zero nested boxes, shared hairline grid */}
              <div className="rounded-xl border border-zinc-200 dark:border-zinc-800/90 bg-zinc-50 dark:bg-zinc-950 divide-y divide-zinc-200 dark:divide-zinc-800/80 overflow-hidden">
                <div className="grid grid-cols-2 divide-x divide-zinc-200 dark:divide-zinc-800/80">
                  <div className="p-3 min-w-0">
                    <span className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider block mb-1">Email Address</span>
                    <span className="font-bold text-zinc-800 dark:text-zinc-200 break-all block leading-snug">{selectedUser.email}</span>
                  </div>
                  <div className="p-3 min-w-0">
                    <span className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider block mb-1">Joined</span>
                    <span className="font-bold font-mono text-zinc-800 dark:text-zinc-200">{new Date(selectedUser.created_at).toLocaleDateString()}</span>
                  </div>
                </div>

                <div className="grid grid-cols-2 divide-x divide-zinc-200 dark:divide-zinc-800/80">
                  <div className="p-3 min-w-0">
                    <span className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider block mb-1">Telegram</span>
                    <span className={`font-bold ${selectedUser.telegram_connected ? 'text-sky-600 dark:text-sky-400' : 'text-zinc-500'}`}>
                      {selectedUser.telegram_connected ? 'Confirmed: Connected' : 'Inactive: Disconnected'}
                    </span>
                  </div>
                  <div className="p-3 min-w-0">
                    <span className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider block mb-1">Gemini AI</span>
                    <span className={`font-bold ${selectedUser.gemini_configured ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-500 dark:text-rose-400'}`}>
                      {selectedUser.gemini_configured ? 'Confirmed: Key Set' : 'Action Needed: Missing'}
                    </span>
                  </div>
                </div>

                <div className="p-3 space-y-2">
                  <span className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider block">Watcher Configuration</span>
                  <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-[11px] text-zinc-500">
                    <span>Status: <strong className="text-zinc-800 dark:text-zinc-200 uppercase">{selectedUser.watcher_status}</strong></span>
                    <span>Pair: <strong className="text-zinc-800 dark:text-zinc-200">{selectedUser.selected_pair}</strong></span>
                    <span>Timeframe: <strong className="text-zinc-800 dark:text-zinc-200 font-mono">{selectedUser.selected_timeframe}</strong></span>
                    <span>Strategy: <strong className="text-zinc-800 dark:text-zinc-200">{selectedUser.selected_strategy || 'Default'}</strong></span>
                  </div>
                  {selectedUser.watcher_id && (
                    <div className="text-[10px] font-mono text-zinc-400 pt-1.5 border-t border-zinc-200/70 dark:border-zinc-800/70 break-all">
                      Watcher ID: {selectedUser.watcher_id}
                    </div>
                  )}
                </div>

                <div className="p-3 text-[11px] font-mono flex flex-wrap justify-between items-center gap-2 text-zinc-500">
                  <span>Last Scan</span>
                  <span className="text-zinc-700 dark:text-zinc-300">
                    {selectedUser.last_scan_at ? new Date(selectedUser.last_scan_at).toLocaleString() : 'Never Scanned'}
                  </span>
                </div>
              </div>

              {/* Prop Firm Risk & Account Recovery Panel */}
              {(recoveryStatusLoading || recoveryStatusData?.isPropFirm || selectedUser.prop_firm_risk?.is_prop_firm || recoveryStatusError) && (
                <div className="p-4 bg-zinc-50 dark:bg-zinc-950 rounded-xl border border-zinc-200 dark:border-zinc-800 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <ShieldCheck className="w-4 h-4 text-amber-500 shrink-0" />
                      <span className="text-[11px] font-bold uppercase tracking-wider text-zinc-800 dark:text-zinc-200 truncate">
                        Prop Firm Protection
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => loadUserRecoveryStatus(selectedUser.id)}
                      disabled={recoveryStatusLoading}
                      className="text-[11px] font-semibold text-zinc-500 hover:text-zinc-900 dark:hover:text-white flex items-center gap-1 cursor-pointer whitespace-nowrap shrink-0"
                      title="Refresh live Prop Firm risk state"
                    >
                      <RefreshCw className={`w-3 h-3 shrink-0 ${recoveryStatusLoading ? 'animate-spin' : ''}`} /> Refresh
                    </button>
                  </div>

                  {recoveryStatusLoading && !recoveryStatusData && (
                    <div className="flex items-center gap-2 text-[11px] text-zinc-500 py-1">
                      <RefreshCw className="w-3.5 h-3.5 animate-spin text-sky-500 shrink-0" />
                      <span>Checking live drawdown, streak &amp; protection locks...</span>
                    </div>
                  )}

                  {recoveryStatusError && (
                    <div className="p-2.5 rounded-lg bg-rose-500/10 border border-rose-500/25 text-rose-600 dark:text-rose-400 text-[11px] flex items-start gap-2 shadow-tint-risk">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                      <span><strong>Error:</strong> {recoveryStatusError}</span>
                    </div>
                  )}

                  {(() => {
                    const snap = recoveryStatusData?.snapshot;
                    const cached = selectedUser.prop_firm_risk;
                    const streakPaused = snap ? Boolean(snap.accountStreakPaused) : Boolean(cached?.account_streak_paused);
                    const ddSafetyPaused = snap ? Boolean(snap.drawdownSafetyPaused) : Boolean(cached?.drawdown_safety_paused);
                    const permanentLocked = snap ? Boolean(snap.permanentDrawdownLocked) : Boolean(cached?.permanent_drawdown_locked);
                    const cooldownActive = snap ? Boolean(snap.cooldownActive) : Boolean(cached?.cooldown_until && new Date(cached.cooldown_until).getTime() > Date.now());
                    const rollingPaused = snap ? Boolean(snap.rollingFiveDayPaused) : false;
                    const streakCount = snap ? Number(snap.accountConsecutiveLosses ?? 0) : Number(cached?.account_consecutive_losses ?? 0);
                    const streakThreshold = snap ? Number(snap.accountConsecutiveLossThreshold ?? 3) : 3;
                    const riskMode = snap?.currentRiskMode || cached?.risk_mode || 'NORMAL';
                    const pauseReason =
                      snap?.permanentLockReason ||
                      cached?.permanent_lock_reason ||
                      snap?.accountStreakPauseReason ||
                      cached?.account_streak_pause_reason ||
                      snap?.drawdownSafetyPauseReason ||
                      cached?.drawdown_safety_pause_reason ||
                      null;
                    const lastRecoveryAt = snap?.recoveryAuthorizedAt || cached?.recovery_authorized_at || null;
                    const lastRecoveryBy = snap?.recoveryAuthorizedBy || cached?.recovery_authorized_by || null;
                    const needsRecovery = !permanentLocked && (streakPaused || ddSafetyPaused);

                    return (
                      <div className="space-y-3">
                        <div className="grid grid-cols-2 gap-x-4 gap-y-2 text-[11px] text-zinc-500">
                          <div>
                            <span className="block text-[10px]">Risk Mode</span>
                            <strong className="text-zinc-800 dark:text-zinc-200 uppercase font-mono">
                              {riskMode === 'REDUCED' ? 'REDUCED (Capped)' : riskMode}
                            </strong>
                          </div>
                          <div>
                            <span className="block text-[10px]">Consecutive Losses</span>
                            <strong className={`font-mono ${streakCount >= streakThreshold ? 'text-amber-600 dark:text-amber-400' : 'text-zinc-800 dark:text-zinc-200'}`}>
                              {streakCount}/{streakThreshold}
                            </strong>
                          </div>
                          {snap ? (
                            <>
                              <div>
                                <span className="block text-[10px]">Overall DD</span>
                                <strong className="text-zinc-800 dark:text-zinc-200 font-mono">
                                  ${Number(snap.currentOverallDrawdown || 0).toFixed(2)} / ${Number(snap.maximumOverallDrawdown || 0).toFixed(2)}
                                </strong>
                              </div>
                              <div>
                                <span className="block text-[10px]">Daily Loss</span>
                                <strong className="text-zinc-800 dark:text-zinc-200 font-mono">
                                  ${Number(snap.actualDailyLoss || 0).toFixed(2)} / ${Number(snap.aiHardDailyCeilingAmount || 0).toFixed(2)}
                                </strong>
                              </div>
                            </>
                          ) : (
                            <div>
                              <span className="block text-[10px]">Overall DD</span>
                              <strong className="text-zinc-800 dark:text-zinc-200 font-mono">
                                {Number(cached?.current_overall_drawdown_pct || 0).toFixed(2)}%
                              </strong>
                            </div>
                          )}
                        </div>

                        {permanentLocked && (
                          <div className="p-2.5 rounded-lg bg-rose-500/10 border border-rose-500/30 text-rose-600 dark:text-rose-400 text-[11px] shadow-tint-risk">
                            <strong>Critical — Permanent Drawdown Lock:</strong> {pauseReason || 'Firm maximum overall drawdown breached. Cannot be overridden.'}
                          </div>
                        )}

                        {!permanentLocked && needsRecovery && (
                          <div className="p-2.5 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-700 dark:text-amber-300 text-[11px] shadow-tint-caution">
                            <strong>Urgent — Recovery Required:</strong> {pauseReason || 'Account-wide protection pause is active.'}
                          </div>
                        )}

                        {!permanentLocked && !needsRecovery && (cooldownActive || rollingPaused) && (
                          <div className="p-2.5 rounded-lg bg-amber-500/10 border border-amber-500/25 text-amber-700 dark:text-amber-300 text-[11px] shadow-tint-caution">
                            <strong>Paused — Cooldown / Cap Active:</strong> {cooldownActive ? `24h cooldown until ${new Date(snap?.cooldownUntil || cached?.cooldown_until).toLocaleString()}.` : 'Rolling 5-day loss cap active.'}
                          </div>
                        )}

                        {!permanentLocked && !needsRecovery && !cooldownActive && !rollingPaused && (
                          <div className="p-2.5 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-emerald-700 dark:text-emerald-400 text-[11px] flex items-start gap-2 shadow-tint-profit">
                            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                            <span>
                              <strong>Confirmed — Ready to Trade:</strong>{' '}
                              {lastRecoveryAt
                                ? 'Recovery is authorized and the next scheduled or manual scan can place trades within daily & drawdown limits.'
                                : 'Account is clear to trade within daily & drawdown limits.'}
                            </span>
                          </div>
                        )}

                        {lastRecoveryAt && (
                          <div className="text-[10px] font-mono text-zinc-500 break-all">
                            Last Recovery: {new Date(lastRecoveryAt).toLocaleString()} {lastRecoveryBy ? `by ${lastRecoveryBy}` : ''}
                          </div>
                        )}

                        {!permanentLocked && (
                          recoveryConfirmOpen ? (
                            <div className="p-3 rounded-xl bg-white dark:bg-zinc-900 border border-amber-500/35 space-y-2.5">
                              <p className="text-[11px] text-zinc-700 dark:text-zinc-300 leading-relaxed">
                                Authorizing recovery clears the consecutive-loss and/or 7% drawdown pause (resuming in 0.25% Survival mode if near drawdown). Daily ceilings and max drawdown locks stay enforced.
                              </p>
                              <input
                                type="text"
                                value={recoveryNote}
                                onChange={(e) => setRecoveryNote(e.target.value)}
                                maxLength={500}
                                placeholder="Optional admin note (e.g. reviewed losing streak)"
                                className="w-full px-3 py-2 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 text-xs text-zinc-900 dark:text-zinc-100 focus:outline-none focus:border-amber-500"
                              />
                              <div className="flex gap-2">
                                <button
                                  type="button"
                                  onClick={() => handleAuthorizeRecovery(selectedUser)}
                                  disabled={recoverySubmitting || cooldownActive || rollingPaused}
                                  className="flex-1 py-2 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold transition-colors cursor-pointer disabled:opacity-45 flex items-center justify-center gap-1.5 whitespace-nowrap shadow-tint-profit"
                                >
                                  <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                                  {recoverySubmitting ? 'Authorizing...' : 'Confirm Recovery'}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setRecoveryConfirmOpen(false)}
                                  disabled={recoverySubmitting}
                                  className="py-2 px-3 rounded-lg bg-zinc-200 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 text-xs font-bold hover:bg-zinc-300 dark:hover:bg-zinc-700 transition-colors cursor-pointer whitespace-nowrap shrink-0"
                                >
                                  Cancel
                                </button>
                              </div>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setRecoveryConfirmOpen(true)}
                              disabled={recoverySubmitting || cooldownActive || rollingPaused}
                              className={`w-full py-2.5 px-3 rounded-xl text-xs font-bold transition-colors cursor-pointer flex items-center justify-center gap-1.5 border disabled:opacity-45 whitespace-nowrap ${
                                needsRecovery
                                  ? 'bg-amber-500/15 border-amber-500/40 text-amber-700 dark:text-amber-300 hover:bg-amber-500/25 shadow-tint-caution'
                                  : 'bg-white dark:bg-zinc-900 border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                              }`}
                            >
                              <RotateCcw className="w-3.5 h-3.5 shrink-0" />
                              {needsRecovery ? 'Authorize Recovery' : 'Re-check Recovery'}
                            </button>
                          )
                        )}
                      </div>
                    );
                  })()}
                </div>
              )}
            </div>

            <div className="flex gap-2.5 pt-2">
              {selectedUser.watcher_status === 'active' || selectedUser.watcher_status === 'paused' ? (
                <button 
                  onClick={() => handleUserAction(selectedUser.id, 'stop', selectedUser.watcher_id)}
                  disabled={actionLoading !== null}
                  className="flex-1 py-2 px-3 rounded-xl bg-rose-500/10 border border-rose-500/25 text-rose-500 dark:text-rose-400 text-xs font-bold hover:bg-rose-500/20 transition-colors cursor-pointer flex items-center justify-center gap-1.5 whitespace-nowrap"
                >
                  <Power className="w-3.5 h-3.5 shrink-0" /> Stop Watcher
                </button>
              ) : (
                <button 
                  onClick={() => handleUserAction(selectedUser.id, 'resume', selectedUser.watcher_id)}
                  disabled={actionLoading !== null || !selectedUser.watcher_id}
                  className="flex-1 py-2 px-3 rounded-xl bg-zinc-800 border border-zinc-700 text-zinc-200 text-xs font-bold hover:bg-zinc-700 transition-colors cursor-pointer disabled:opacity-40 whitespace-nowrap"
                >
                  Activate Scanner
                </button>
              )}
              <button 
                onClick={() => handleUserAction(selectedUser.id, 'delete', selectedUser.watcher_id)}
                disabled={actionLoading !== null || !selectedUser.watcher_id}
                className="py-2 px-3 rounded-xl bg-rose-500/10 border border-rose-500/20 text-rose-600 dark:text-rose-400 text-xs font-bold hover:bg-rose-500/20 transition-colors cursor-pointer flex items-center justify-center disabled:opacity-40 shrink-0"
                title="Delete Scanner"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* User Notifications Section */}
      <div className="pt-6 border-t border-zinc-200 dark:border-zinc-800">
        <AdminUserNotificationSection fetchWithAuth={fetchWithAuth} showToast={showToast} />
      </div>
    </div>
  );
};

// ----------------------------------------------------
// 3. Watchers Subpage
// ----------------------------------------------------
const WatchersPage = ({ fetchWithAuth, showToast }: { fetchWithAuth: any; showToast: any }) => {
  const [watchers, setWatchers] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [stopReceipts, setStopReceipts] = useState<any[]>([]);
  const [selectedUserFilter, setSelectedUserFilter] = useState<string>('ALL');
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [searchWatcherQuery, setSearchWatcherQuery] = useState<string>('');
  const [selectedWatcherIds, setSelectedWatcherIds] = useState<string[]>([]);
  const [batchStopping, setBatchStopping] = useState(false);

  const [scanWatcherId, setScanWatcherId] = useState<string | null>(null);
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [scanningStatus, setScanningStatus] = useState<string>('');
  const [foundSignals, setFoundSignals] = useState<any[] | null>(null);

  // Add custom pair state variables for administrators
  const [showAddPairModal, setShowAddPairModal] = useState(false);
  const [addEmail, setAddEmail] = useState('');
  const [addSymbol, setAddSymbol] = useState('EURUSD');
  const [addTimeframe, setAddTimeframe] = useState('H1');
  const [addLoading, setAddLoading] = useState(false);

  const handleAddPair = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!addEmail.trim()) {
      showToast("User email is required.", "error");
      return;
    }
    setAddLoading(true);
    try {
      const res = await fetchWithAuth('/api/admin/watchers/action', {
        method: 'POST',
        body: JSON.stringify({
          action: 'add_pair',
          email: addEmail.trim(),
          symbol: addSymbol,
          timeframe: addTimeframe
        })
      });
      const json = await res.json();
      if (res.ok && json.success) {
        showToast(json.message || "Watcher added successfully!", "success");
        setShowAddPairModal(false);
        setAddEmail('');
        fetchWatchers();
      } else {
        const errMsg = json.error || "Failed to add watcher.";
        setActionError(errMsg);
        showToast(errMsg, "error");
      }
    } catch (err: any) {
      const errMsg = err.message || "Request failed.";
      setActionError(errMsg);
      showToast(errMsg, "error");
    } finally {
      setAddLoading(false);
    }
  };

  const fetchWatchers = async () => {
    setLoading(true);
    try {
      const res = await fetchWithAuth('/api/admin/watchers');
      const json = await res.json();
      if (res.ok && json.success) {
        setWatchers(json.watchers || []);
        setError(null);
      } else {
        setError(json.error || "Failed to load watchers.");
      }
    } catch (err: any) {
      setError(err.message || "Network error fetching watchers.");
    } finally {
      setLoading(false);
    }
  };

  const handleWatcherAction = async (watcherId: string, action: 'restart' | 'stop' | 'force_scan' | 'delete') => {
    setActionError(null);

    if (action === 'force_scan') {
      setScanWatcherId(watcherId);
      setScanningStatus("Initializing Twelve Data price feed and launching Gemini model analysis...");
      setFoundSignals(null);
      try {
        const res = await fetchWithAuth('/api/admin/watchers/action', {
          method: 'POST',
          body: JSON.stringify({ watcherId, action })
        });
        const json = await res.json();
        if (res.ok && json.success) {
          showToast(json.message || "Force scan completed successfully!", 'success');
          setScanningStatus("Scan complete. Displaying results.");
          setFoundSignals(json.signals || []);
          fetchWatchers();
        } else {
          const errMsg = json.error || "Failed to force scan.";
          setActionError(errMsg);
          showToast(errMsg, 'error');
          setScanWatcherId(null);
        }
      } catch (err: any) {
        const errMsg = err.message || "Error during scanning process.";
        setActionError(errMsg);
        showToast(errMsg, 'error');
        setScanWatcherId(null);
      }
      return;
    }

    setActionLoading(watcherId);
    try {
      const res = await fetchWithAuth('/api/admin/watchers/action', {
        method: 'POST',
        body: JSON.stringify({ watcherId, action })
      });
      const json = await res.json();
      if (res.ok && json.success) {
        if (action === 'stop') {
          const confirmedReceipts = Array.isArray(json.receipts) && json.receipts.length > 0
            ? json.receipts
            : (json.receipt ? [json.receipt] : []);
          const receipt = confirmedReceipts[0];
          const confirmedMsg = json.message || "Watcher successfully stopped by administrator.";
          showToast(confirmedMsg, 'success');
          if (confirmedReceipts.length > 0) {
            setStopReceipts(prev => [...confirmedReceipts, ...prev].slice(0, 6));
          }
          setWatchers(prev =>
            prev.map(w =>
              w.id === watcherId
                ? {
                    ...w,
                    status: receipt?.newStatus || 'stopped',
                    stopped_at: receipt?.stoppedAt || new Date().toISOString()
                  }
                : w
            )
          );
          setSelectedWatcherIds(prev => prev.filter(id => id !== watcherId));
        } else {
          showToast(json.message || `Watcher ${action} completed.`, 'success');
        }
        fetchWatchers();
      } else {
        const errMsg = json.error || `Failed watcher ${action} operation (HTTP ${res.status}).`;
        setActionError(errMsg);
        showToast(errMsg, 'error');
      }
    } catch (err: any) {
      const errMsg = err.message || "Request failed.";
      setActionError(errMsg);
      showToast(errMsg, 'error');
    } finally {
      setActionLoading(null);
    }
  };

  const handleBatchStopSelected = async () => {
    if (selectedWatcherIds.length === 0) return;
    setBatchStopping(true);
    setActionError(null);
    try {
      const res = await fetchWithAuth('/api/admin/watchers/action', {
        method: 'POST',
        body: JSON.stringify({ watcherIds: selectedWatcherIds, action: 'stop_multiple' })
      });
      const json = await res.json();
      if (res.ok && json.success) {
        const confirmedReceipts = Array.isArray(json.receipts) ? json.receipts : [];
        showToast(json.message || "Watcher successfully stopped by administrator.", 'success');
        if (confirmedReceipts.length > 0) {
          setStopReceipts(prev => [...confirmedReceipts, ...prev].slice(0, 6));
          const stoppedMap = new Map(confirmedReceipts.map((r: any) => [r.watcherId, r]));
          setWatchers(prev =>
            prev.map(w => {
              const r: any = stoppedMap.get(w.id);
              return r ? { ...w, status: r.newStatus, stopped_at: r.stoppedAt } : w;
            })
          );
        }
        setSelectedWatcherIds([]);
        fetchWatchers();
      } else {
        const errMsg = json.error || "Failed to stop selected watchers.";
        setActionError(errMsg);
        showToast(errMsg, 'error');
      }
    } catch (err: any) {
      const errMsg = err.message || "Batch stop request failed.";
      setActionError(errMsg);
      showToast(errMsg, 'error');
    } finally {
      setBatchStopping(false);
    }
  };

  useEffect(() => {
    fetchWatchers();
  }, []);

  const uniqueUserOptions = Array.from(
    new Map(
      watchers.map(w => [
        w.user_id,
        {
          userId: w.user_id,
          label: w.username && w.username !== w.email ? `${w.username} (${w.email})` : (w.email || w.user_id)
        }
      ])
    ).values()
  );

  const filteredWatchers = watchers.filter(w => {
    if (selectedUserFilter !== 'ALL' && w.user_id !== selectedUserFilter) return false;
    if (statusFilter !== 'ALL' && (w.status || '').toLowerCase() !== statusFilter.toLowerCase()) return false;
    if (searchWatcherQuery.trim()) {
      const q = searchWatcherQuery.toLowerCase().trim();
      const matches =
        String(w.email || '').toLowerCase().includes(q) ||
        String(w.username || '').toLowerCase().includes(q) ||
        String(w.user_id || '').toLowerCase().includes(q) ||
        String(w.id || '').toLowerCase().includes(q) ||
        String(w.selected_pair || '').toLowerCase().includes(q);
      if (!matches) return false;
    }
    return true;
  });

  const toggleWatcherSelection = (id: string) => {
    setSelectedWatcherIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]));
  };

  return (
    <div className="p-6 space-y-6">
      {/* Header & Controls */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-3 border-b border-zinc-200 dark:border-zinc-900">
        <div>
          <h3 className="text-lg font-bold text-zinc-950 dark:text-white font-display">All User Market Watchers</h3>
          <p className="text-xs text-zinc-500">Select any user, inspect their watcher ID, and stop active scanners across all accounts.</p>
        </div>
        <div className="flex items-center gap-2.5 flex-wrap">
          <select
            value={selectedUserFilter}
            onChange={e => setSelectedUserFilter(e.target.value)}
            className="bg-white dark:bg-zinc-950 text-xs text-zinc-700 dark:text-zinc-200 border border-zinc-200 dark:border-zinc-900 rounded-xl px-3 py-2 focus:outline-none cursor-pointer"
            title="Filter by User"
          >
            <option value="ALL">All Users ({uniqueUserOptions.length})</option>
            {uniqueUserOptions.map(opt => (
              <option key={opt.userId} value={opt.userId}>{opt.label}</option>
            ))}
          </select>

          <select
            value={statusFilter}
            onChange={e => setStatusFilter(e.target.value)}
            className="bg-white dark:bg-zinc-950 text-xs text-zinc-700 dark:text-zinc-200 border border-zinc-200 dark:border-zinc-900 rounded-xl px-3 py-2 focus:outline-none cursor-pointer"
            title="Filter by Watcher Status"
          >
            <option value="ALL">All Statuses</option>
            <option value="active">Active Only</option>
            <option value="stopped">Stopped Only</option>
            <option value="paused">Paused Only</option>
          </select>

          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-zinc-400" />
            <input
              type="text"
              placeholder="Search user, watcher ID, pair..."
              value={searchWatcherQuery}
              onChange={e => setSearchWatcherQuery(e.target.value)}
              className="bg-white dark:bg-zinc-950 text-xs text-zinc-800 dark:text-zinc-200 border border-zinc-200 dark:border-zinc-900 rounded-xl pl-8 pr-3 py-2 w-48 focus:outline-none"
            />
          </div>

          {selectedWatcherIds.length > 0 && (
            <button
              onClick={handleBatchStopSelected}
              disabled={batchStopping}
              className="flex items-center gap-1.5 px-3.5 py-2 bg-rose-600 hover:bg-rose-500 text-white text-xs font-bold rounded-lg transition-colors cursor-pointer disabled:opacity-50"
            >
              <Power className="w-3.5 h-3.5" />
              {batchStopping ? 'Stopping...' : `Stop Selected (${selectedWatcherIds.length})`}
            </button>
          )}

          <button 
            onClick={() => setShowAddPairModal(true)}
            className="flex items-center gap-1.5 px-4 py-2 bg-sky-500 hover:bg-sky-400 text-black text-xs font-bold rounded-lg transition-colors cursor-pointer shadow-sm"
            title="Add Custom Watcher"
          >
            <Plus className="w-3.5 h-3.5" /> Add Pair
          </button>
          <button onClick={fetchWatchers} className="p-2 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-lg hover:bg-zinc-50 dark:hover:bg-zinc-800 text-zinc-600 dark:text-zinc-300 transition-colors cursor-pointer" title="Refresh Watchers">
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Backend Error Banner (Never fake success) */}
      {actionError && (
        <div className="p-4 rounded-xl bg-rose-500/10 border border-rose-500/25 text-rose-500 dark:text-rose-400 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 text-xs font-semibold">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>Stop Watcher Error: {actionError}</span>
          </div>
          <button onClick={() => setActionError(null)} className="text-rose-400 hover:text-rose-200 cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Administrator Stop Confirmation Receipt(s) */}
      {stopReceipts.length > 0 && (
        <div className="p-4 rounded-2xl bg-emerald-500/10 border border-emerald-500/25 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-xs font-bold text-emerald-700 dark:text-emerald-400">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>Watcher successfully stopped by administrator.</span>
            </div>
            <button onClick={() => setStopReceipts([])} className="text-zinc-400 hover:text-zinc-200 cursor-pointer">
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="space-y-2">
            {stopReceipts.map((r, idx) => (
              <div
                key={`${r.watcherId}-${r.stoppedAt}-${idx}`}
                className="p-3 rounded-xl bg-white/60 dark:bg-zinc-950/70 border border-emerald-500/20 grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-2 text-[11px] font-mono text-zinc-700 dark:text-zinc-300"
              >
                <div>
                  <span className="text-[9px] uppercase text-zinc-500 block">User / ID</span>
                  <strong className="text-zinc-950 dark:text-white break-all">{r.username || r.email || r.userId}</strong>
                </div>
                <div>
                  <span className="text-[9px] uppercase text-zinc-500 block">Watcher ID</span>
                  <strong className="text-zinc-950 dark:text-white break-all">{r.watcherId}</strong>
                </div>
                <div>
                  <span className="text-[9px] uppercase text-zinc-500 block">Trading Pair</span>
                  <strong className="text-zinc-950 dark:text-white">{r.pair}</strong>
                </div>
                <div>
                  <span className="text-[9px] uppercase text-zinc-500 block">Previous Status</span>
                  <strong className="uppercase">{r.previousStatus}</strong>
                </div>
                <div>
                  <span className="text-[9px] uppercase text-zinc-500 block">New Status</span>
                  <strong className="uppercase text-rose-500">{r.newStatus}</strong>
                </div>
                <div>
                  <span className="text-[9px] uppercase text-zinc-500 block">Stop Timestamp</span>
                  <strong>{new Date(r.stoppedAt).toLocaleString()}</strong>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {loading ? (
        <div className="flex flex-col items-center justify-center py-20 text-zinc-400">
          <RefreshCw className="w-8 h-8 animate-spin text-sky-500 mb-3" />
          <span className="text-xs font-semibold">Loading active scanner processes...</span>
        </div>
      ) : error ? (
        <div className="p-6 rounded-xl bg-rose-500/10 border border-rose-500/20 text-rose-400 flex items-center gap-3 shadow-tint-risk">
          <AlertTriangle className="w-5 h-5 shrink-0" />
          <span className="text-sm font-semibold">Error: {error}</span>
        </div>
      ) : filteredWatchers.length === 0 ? (
        <div className="p-12 text-center text-zinc-400 dark:text-zinc-500 border border-dashed border-zinc-200 dark:border-zinc-900 rounded-2xl bg-zinc-50 dark:bg-zinc-950/20">
          <Eye className="w-8 h-8 mx-auto mb-2 text-zinc-300 dark:text-zinc-700" />
          <p className="text-xs font-semibold">No matching watchers found.</p>
        </div>
      ) : (
        <div className="bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-2xl overflow-hidden shadow-sm dark:shadow-xl">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-zinc-200 dark:border-zinc-900 text-[10px] font-bold uppercase tracking-wider text-zinc-500 bg-zinc-100 dark:bg-zinc-950/50">
                  <th className="py-4 px-4 w-8">
                    <input
                      type="checkbox"
                      checked={
                        filteredWatchers.some(w => w.status !== 'stopped') &&
                        filteredWatchers.filter(w => w.status !== 'stopped').every(w => selectedWatcherIds.includes(w.id))
                      }
                      onChange={e => {
                        if (e.target.checked) {
                          setSelectedWatcherIds(filteredWatchers.filter(w => w.status !== 'stopped').map(w => w.id));
                        } else {
                          setSelectedWatcherIds([]);
                        }
                      }}
                      title="Select all non-stopped watchers"
                    />
                  </th>
                  <th className="py-4 px-5">User Account & Watcher ID</th>
                  <th className="py-4 px-5">Pair</th>
                  <th className="py-4 px-5">Timeframe</th>
                  <th className="py-4 px-5">Status</th>
                  <th className="py-4 px-5">Gemini Health</th>
                  <th className="py-4 px-5">Last Scan / Stopped</th>
                  <th className="py-4 px-5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredWatchers.map(watcher => {
                  const gStatus = watcher.gemini_status || 'READY';
                  const gStatusLabel = 
                    gStatus === 'QUOTA_EXHAUSTED' ? 'WAITING FOR QUOTA' :
                    gStatus === 'INVALID_KEY' ? 'INVALID KEY' :
                    gStatus === 'TEMP_ERROR' ? 'TEMP ERROR' : 'READY';
                  
                  const gBadgeColor = 
                    gStatus === 'READY' ? 'bg-zinc-800 text-zinc-200 border-zinc-700' :
                    gStatus === 'QUOTA_EXHAUSTED' ? 'bg-amber-500/10 text-amber-400 border-amber-500/10' :
                    gStatus === 'TEMP_ERROR' ? 'bg-amber-500/10 text-amber-400 border-amber-500/10' :
                    'bg-rose-500/10 text-rose-400 border-rose-500/10';

                  return (
                    <tr key={watcher.id} className="border-b border-zinc-200 dark:border-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-900/30 transition-colors">
                      <td className="py-4 px-4">
                        <input
                          type="checkbox"
                          checked={selectedWatcherIds.includes(watcher.id)}
                          onChange={() => toggleWatcherSelection(watcher.id)}
                        />
                      </td>
                      <td className="py-4 px-5">
                        <div className="flex flex-col">
                          <span className="text-xs font-bold text-zinc-800 dark:text-zinc-200">{watcher.email || watcher.username || watcher.user_id}</span>
                          <span className="text-[9px] font-mono text-zinc-400 dark:text-zinc-500 mt-0.5">User ID: {watcher.user_id}</span>
                          <span className="text-[9px] font-mono text-zinc-500 dark:text-zinc-400 mt-0.5">Watcher ID: {watcher.id}</span>
                        </div>
                      </td>
                      <td className="py-4 px-5 font-bold text-xs text-zinc-700 dark:text-zinc-300">{watcher.selected_pair}</td>
                      <td className="py-4 px-5 text-xs text-zinc-500 dark:text-zinc-400 font-semibold">{watcher.selected_timeframe}</td>
                      <td className="py-4 px-5">
                        <span className={`inline-flex px-2 py-0.5 rounded-full text-[10px] font-bold uppercase border ${
                          watcher.status === 'active' ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20' :
                          watcher.status === 'paused' ? 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20' :
                          'bg-rose-500/10 text-rose-400 border-rose-500/20'
                        }`}>
                          {watcher.status}
                        </span>
                      </td>
                      <td className="py-4 px-5">
                        <div className="flex flex-col gap-1">
                          <span className={`inline-flex px-2 py-0.5 rounded-full text-[10px] font-bold uppercase border w-fit ${gBadgeColor}`}>
                            {gStatusLabel}
                          </span>
                          {watcher.next_gemini_retry_at && (
                            <span className="text-[10px] font-mono text-zinc-500 dark:text-zinc-400">
                              Retry: {new Date(watcher.next_gemini_retry_at).toLocaleTimeString()}
                            </span>
                          )}
                          {watcher.last_gemini_error && (
                            <span className="text-[9px] font-mono text-rose-600 dark:text-rose-400 max-w-[200px] truncate" title={watcher.last_gemini_error}>
                              Err: {watcher.last_gemini_error}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-4 px-5 text-xs text-zinc-400 font-mono">
                        <div className="flex flex-col gap-0.5">
                          <span>{watcher.last_scan_at ? new Date(watcher.last_scan_at).toLocaleString() : 'Never'}</span>
                          {watcher.stopped_at && watcher.status === 'stopped' && (
                            <span className="text-[10px] text-rose-400">
                              Stopped: {new Date(watcher.stopped_at).toLocaleString()}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-4 px-5">
                        <div className="flex items-center justify-end gap-3">
                          <button 
                            onClick={() => handleWatcherAction(watcher.id, 'force_scan')}
                            className="px-2.5 py-1 text-[10px] font-bold bg-sky-500/10 border border-sky-500/20 rounded-lg hover:bg-sky-500/20 text-sky-400 transition-colors cursor-pointer flex items-center gap-1"
                          >
                            <Zap className="w-3 h-3" /> Force Scan
                          </button>

                          <button 
                            onClick={() => handleWatcherAction(watcher.id, 'restart')}
                            disabled={actionLoading === watcher.id}
                            className="p-1.5 text-zinc-200 hover:bg-zinc-800 rounded-lg transition-colors cursor-pointer"
                            title="Restart / Start Watcher"
                          >
                            <Play className="w-3.5 h-3.5" />
                          </button>

                          <button 
                            onClick={() => handleWatcherAction(watcher.id, 'stop')}
                            disabled={actionLoading === watcher.id || watcher.status === 'stopped'}
                            className="px-2.5 py-1 text-[10px] font-bold text-rose-400 bg-rose-500/10 border border-rose-500/20 hover:bg-rose-500/20 rounded-lg transition-colors cursor-pointer flex items-center gap-1 disabled:opacity-40"
                            title="Stop Watcher"
                          >
                            <Power className="w-3 h-3" /> Stop Watcher
                          </button>

                          <button 
                            onClick={() => {
                              if (window.confirm(`Are you sure you want to delete the ${watcher.selected_pair} watcher for ${watcher.email}?`)) {
                                handleWatcherAction(watcher.id, 'delete');
                              }
                            }}
                            disabled={actionLoading === watcher.id}
                            className="p-1.5 text-zinc-500 hover:text-rose-400 hover:bg-rose-500/10 rounded-lg transition-colors cursor-pointer"
                            title="Delete Watcher"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Force Scan Interactive Modal */}
      {scanWatcherId && (
        <div className="fixed inset-0 bg-black/85 z-50 flex items-center justify-center p-4 backdrop-blur-sm fade-group animate-fade-in">
          <div className="bg-white dark:bg-[#0c0c0e] border border-zinc-200 dark:border-zinc-900 rounded-2xl p-6 w-full max-w-lg shadow-2xl space-y-5 text-zinc-950 dark:text-white">
            <div className="flex justify-between items-start border-b border-zinc-100 dark:border-zinc-900 pb-3">
              <div className="flex items-center gap-2">
                <Terminal className="w-4 h-4 text-sky-600 dark:text-sky-400" />
                <h4 className="text-sm font-bold text-zinc-950 dark:text-white">Force Scan Interactive Shell</h4>
              </div>
              {foundSignals !== null && (
                <button onClick={() => setScanWatcherId(null)} className="text-zinc-500 hover:text-white cursor-pointer">
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>

            {foundSignals === null ? (
              <div className="flex flex-col items-center justify-center py-12 text-center space-y-4">
                <RefreshCw className="w-10 h-10 animate-spin text-sky-500" />
                <div className="space-y-1">
                  <h5 className="text-xs font-bold text-zinc-300">Market Scanner Executing</h5>
                  <p className="text-[11px] text-zinc-500 max-w-sm leading-relaxed">{scanningStatus}</p>
                </div>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="p-3 bg-zinc-800 border border-zinc-700 text-zinc-200 rounded-xl flex items-center gap-2.5 text-xs font-semibold">
                  <CheckCircle2 className="w-4 h-4" />
                  <span>Gemini Market Analysis complete! logged {foundSignals.length} signals.</span>
                </div>

                <div className="space-y-3 max-h-60 overflow-y-auto pr-1">
                  {foundSignals.length === 0 ? (
                    <div className="p-6 text-center text-xs text-zinc-500 bg-zinc-950 rounded-xl border border-zinc-900">
                      Market setup did not match strategy requirements. No signals generated.
                    </div>
                  ) : (
                    foundSignals.map((sig, idx) => (
                      <div key={idx} className="p-4 bg-zinc-950 rounded-xl border border-zinc-900 space-y-2 text-xs">
                        <div className="flex justify-between items-center">
                          <span className="font-extrabold text-white text-sm">{sig.pair}</span>
                          <span className={`px-2 py-0.5 rounded-full text-[9px] font-bold ${sig.direction === 'BUY' ? 'bg-zinc-800 text-zinc-100' : 'bg-rose-500/10 text-rose-400'}`}>
                            {sig.direction}
                          </span>
                        </div>
                        <div className="grid grid-cols-2 gap-2 text-[10px] text-zinc-400 font-mono">
                          <span>Entry Price: {sig.entryPrice}</span>
                          <span>Stop Loss: {sig.stopLoss}</span>
                          <span>Take Profit: {sig.takeProfit}</span>
                          <span>Risk/Reward: {sig.riskRewardRatio}</span>
                        </div>
                        <div className="pt-2 border-t border-zinc-900/60 flex items-center justify-between">
                          <span className="text-[10px] font-semibold text-sky-400">Confidence Score: {sig.confidenceScore}%</span>
                        </div>
                        <p className="text-[10px] text-zinc-500 italic leading-relaxed mt-1">" {sig.aiReasoning} "</p>
                      </div>
                    ))
                  )}
                </div>

                <button 
                  onClick={() => setScanWatcherId(null)}
                  className="w-full py-2 bg-zinc-900 border border-zinc-800 hover:bg-zinc-800 rounded-xl text-zinc-300 font-bold text-xs transition-colors cursor-pointer"
                >
                  Close Console
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Add Pair Modal */}
      {showAddPairModal && (
        <div className="fixed inset-0 bg-black/85 z-50 flex items-center justify-center p-4 backdrop-blur-sm fade-group animate-fade-in">
          <div className="bg-white dark:bg-[#0c0c0e] border border-zinc-200 dark:border-zinc-900 rounded-2xl p-6 w-full max-w-md shadow-2xl space-y-5 text-zinc-950 dark:text-white">
            <div className="flex justify-between items-start border-b border-zinc-100 dark:border-zinc-900 pb-3">
              <div>
                <h4 className="text-sm font-bold text-zinc-950 dark:text-white font-display">Add Custom Watcher</h4>
                <p className="text-[10px] text-zinc-500">Quickly spin up a background watcher for any registered user profile.</p>
              </div>
              <button 
                onClick={() => setShowAddPairModal(false)} 
                className="text-zinc-400 dark:text-zinc-500 hover:text-zinc-950 dark:hover:text-white p-1 rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-900 transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleAddPair} className="space-y-4">
              <div className="space-y-1.5">
                <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 block">User Email Address</label>
                <input 
                  type="email" 
                  required 
                  placeholder="e.g. client@domain.com"
                  value={addEmail} 
                  onChange={e => setAddEmail(e.target.value)}
                  className="w-full bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-xl px-3.5 py-2.5 text-xs text-zinc-950 dark:text-white focus:outline-none focus:border-zinc-400 dark:focus:border-zinc-700 transition-colors shadow-sm"
                />
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 block">Trading Pair</label>
                  <select 
                    value={addSymbol} 
                    onChange={e => setAddSymbol(e.target.value)}
                    className="w-full bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-xl px-3 py-2.5 text-xs text-zinc-950 dark:text-white focus:outline-none focus:border-zinc-400 dark:focus:border-zinc-700 transition-colors cursor-pointer shadow-sm"
                  >
                    <option value="EURUSD">EURUSD</option>
                    <option value="GBPUSD">GBPUSD</option>
                    <option value="XAUUSD">XAUUSD</option>
                    <option value="BTCUSD">BTCUSD</option>
                    <option value="NAS100">NAS100</option>
                    <option value="US30">US30</option>
                  </select>
                </div>

                <div className="space-y-1.5">
                  <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 block">Timeframe</label>
                  <select 
                    value={addTimeframe} 
                    onChange={e => setAddTimeframe(e.target.value)}
                    className="w-full bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-xl px-3 py-2.5 text-xs text-zinc-950 dark:text-white focus:outline-none focus:border-zinc-400 dark:focus:border-zinc-700 transition-colors cursor-pointer shadow-sm"
                  >
                    <option value="M1">M1 (1 Minute)</option>
                    <option value="M5">M5 (5 Minutes)</option>
                    <option value="M15">M15 (15 Minutes)</option>
                    <option value="M30">M30 (30 Minutes)</option>
                    <option value="H1">H1 (1 Hour)</option>
                    <option value="H4">H4 (4 Hours)</option>
                    <option value="D1">D1 (Daily)</option>
                  </select>
                </div>
              </div>

              <div className="pt-3 border-t border-zinc-100 dark:border-zinc-900/60 flex justify-end gap-3">
                <button 
                  type="button" 
                  onClick={() => setShowAddPairModal(false)}
                  className="px-4 py-2.5 border border-zinc-200 dark:border-zinc-900 bg-white dark:bg-zinc-950 hover:bg-zinc-50 dark:hover:bg-zinc-900 text-zinc-600 dark:text-zinc-300 text-xs font-semibold rounded-lg transition-all cursor-pointer shadow-sm"
                >
                  Cancel
                </button>
                <button 
                  type="submit" 
                  disabled={addLoading}
                  className="px-5 py-2.5 bg-sky-600 dark:bg-sky-500 hover:bg-sky-700 dark:hover:bg-sky-400 text-white dark:text-black text-xs font-bold rounded-lg transition-all flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed shadow-md"
                >
                  {addLoading ? (
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <>Add Watcher</>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

// ----------------------------------------------------
// 4. Signals Subpage
// ----------------------------------------------------
const SignalsPage = ({ fetchWithAuth }: { fetchWithAuth: any }) => {
  const [signals, setSignals] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');

  const fetchSignals = async () => {
    setLoading(true);
    try {
      const res = await fetchWithAuth('/api/admin/signals');
      const json = await res.json();
      if (json.success) {
        setSignals(json.signals);
        setError(null);
      } else {
        setError(json.error || "Failed to load signals.");
      }
    } catch (err: any) {
      setError(err.message || "Network error fetching signals.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchSignals();
  }, []);

  const filteredSignals = signals.filter(sig => 
    sig.email?.toLowerCase().includes(searchQuery.toLowerCase()) ||
    sig.pair?.toLowerCase().includes(searchQuery.toLowerCase()) ||
    sig.signal_type?.toLowerCase().includes(searchQuery.toLowerCase())
  );

  return (
    <div className="p-6 space-y-6">
      {/* Header & Controls */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-2 border-b border-zinc-900">
        <div>
          <h3 className="text-lg font-bold text-white font-display">Signals Log</h3>
          <p className="text-xs text-zinc-500">History of signals generated by the AI agent and delivered to users.</p>
        </div>
        <div className="flex items-center gap-2">
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-zinc-500" />
            <input 
              type="text" 
              placeholder="Search by pair or user..."
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              className="bg-zinc-950 text-xs text-zinc-200 border border-zinc-900 rounded-xl pl-9 pr-4 py-2 w-48 sm:w-64 focus:outline-none focus:border-zinc-800"
            />
          </div>
          <button onClick={fetchSignals} className="p-2 bg-zinc-900 border border-zinc-800 rounded-lg hover:bg-zinc-800 text-zinc-300 transition-colors cursor-pointer" title="Refresh Signals">
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {loading ? (
        <div className="flex flex-col items-center justify-center py-20 text-zinc-400">
          <RefreshCw className="w-8 h-8 animate-spin text-sky-500 mb-3" />
          <span className="text-xs font-semibold">Loading signal logs...</span>
        </div>
      ) : error ? (
        <div className="p-6 rounded-xl bg-rose-500/10 border border-rose-500/20 text-rose-400 flex items-center gap-3 shadow-tint-risk">
          <AlertTriangle className="w-5 h-5 shrink-0" />
          <span className="text-sm font-semibold">Error: {error}</span>
        </div>
      ) : filteredSignals.length === 0 ? (
        <div className="p-12 text-center text-zinc-500 border border-dashed border-zinc-900 rounded-2xl bg-zinc-950/20">
          <Zap className="w-8 h-8 mx-auto mb-2 text-zinc-700" />
          <p className="text-xs font-semibold">
            {searchQuery ? `No signals found matching "${searchQuery}"` : "Signal history is not persisted in the current MVP architecture."}
          </p>
        </div>
      ) : (
        <div className="bg-zinc-950 border border-zinc-900 rounded-2xl overflow-hidden shadow-xl">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-zinc-900 text-[10px] font-bold uppercase tracking-wider text-zinc-500 bg-zinc-950/50">
                  <th className="py-4 px-5">User Account</th>
                  <th className="py-4 px-5">Pair</th>
                  <th className="py-4 px-5 text-center">Signal Type</th>
                  <th className="py-4 px-5 text-center">Confidence</th>
                  <th className="py-4 px-5 text-center">Delivery Status</th>
                  <th className="py-4 px-5 text-right">Timestamp</th>
                </tr>
              </thead>
              <tbody>
                {filteredSignals.map(sig => (
                  <tr key={sig.id} className="border-b border-zinc-900 hover:bg-zinc-900/30 transition-colors">
                    <td className="py-4 px-5 text-xs font-semibold text-zinc-300">{sig.email}</td>
                    <td className="py-4 px-5 font-bold text-xs text-white">{sig.pair}</td>
                    <td className="py-4 px-5 text-center">
                      <span className={`inline-flex px-2 py-0.5 rounded-full text-[9px] font-bold ${
                        sig.signal_type === 'BUY' ? 'bg-zinc-800 text-zinc-100 border border-zinc-700' :
                        sig.signal_type === 'SELL' ? 'bg-rose-500/10 text-rose-400 border border-rose-500/10' :
                        'bg-zinc-900 text-zinc-400 border border-zinc-800'
                      }`}>
                        {sig.signal_type}
                      </span>
                    </td>
                    <td className="py-4 px-5">
                      <div className="flex flex-col items-center">
                        <span className="text-xs font-bold text-sky-400 font-mono">{sig.confidence || 0}%</span>
                        <div className="w-16 bg-zinc-900 h-1.5 rounded-full overflow-hidden mt-1 border border-zinc-800/40">
                          <div 
                            className={`h-full rounded-full ${sig.confidence >= 80 ? 'bg-zinc-200' : sig.confidence >= 70 ? 'bg-amber-400' : 'bg-zinc-600'}`}
                            style={{ width: `${sig.confidence || 0}%` }}
                          />
                        </div>
                      </div>
                    </td>
                    <td className="py-4 px-5 text-center">
                      <span className={`inline-flex px-2.5 py-0.5 rounded-full text-[9px] font-bold ${
                        sig.delivery_status === 'delivered' ? 'bg-sky-500/10 text-sky-400 border border-sky-500/10' :
                        'bg-zinc-900 text-zinc-500 border border-zinc-900'
                      }`}>
                        {sig.delivery_status === 'delivered' ? 'Telegram' : 'Local Only'}
                      </span>
                    </td>
                    <td className="py-4 px-5 text-right text-xs text-zinc-500 font-mono">
                      {new Date(sig.timestamp).toLocaleString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};

// ----------------------------------------------------
// 5. System Health Subpage
// ----------------------------------------------------
const SystemHealthPage = ({ fetchWithAuth }: { fetchWithAuth: any }) => {
  const [health, setHealth] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [countdown, setCountdown] = useState(30);

  const checkHealth = async (silent = false) => {
    if (!silent) setLoading(true);
    const start = Date.now();
    try {
      const res = await fetchWithAuth('/api/admin/system-health');
      const json = await res.json();
      const backend_latency_ms = Date.now() - start;
      if (res.ok) {
        setHealth({ ...json, backend_latency_ms });
        setError(null);
      } else {
        setError(json.error || "Failed to retrieve production health telemetry.");
      }
    } catch (err: any) {
      setError(err.message || "Network exception fetching system health metrics.");
    } finally {
      if (!silent) setLoading(false);
    }
  };

  useEffect(() => {
    checkHealth();
  }, []);

  useEffect(() => {
    const timer = setInterval(() => {
      setCountdown((prev) => {
        if (prev <= 1) {
          checkHealth(true);
          return 30;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  const handleManualRefresh = () => {
    setCountdown(30);
    checkHealth();
  };

  const isDbAlert = health?.database === 'offline';
  const isCronAlert = health?.cron === 'stopped';
  const isGeminiAlert = health && health.gemini !== 'healthy';
  const isTelegramAlert = health && health.telegram !== 'healthy';
  const isLearningAlert = health?.learning_engine === 'Database Error';

  const hasCriticalAlerts = isDbAlert || isCronAlert || isGeminiAlert || isTelegramAlert || isLearningAlert;

  const getAlertMessages = () => {
    const alerts = [];
    if (isDbAlert) alerts.push("Database is OFFLINE");
    if (isCronAlert) alerts.push("Cron Scheduler is STOPPED");
    if (isGeminiAlert) alerts.push(`Gemini API is unavailable (${health.gemini})`);
    if (isTelegramAlert) alerts.push(`Telegram Bot is offline/error (${health.telegram})`);
    if (isLearningAlert) alerts.push("Learning Engine failure (Database Error)");
    return alerts;
  };

  return (
    <div id="system-health-page" className="p-6 space-y-6 max-w-7xl mx-auto">
      {/* Page Header */}
      <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4 pb-2 border-b border-zinc-900">
        <div>
          <h3 className="text-lg font-bold text-white font-display">Production Health Monitoring</h3>
          <p className="text-xs text-zinc-500">Autonomous platform diagnostics, latency checks, and metric tracking.</p>
        </div>
        <div className="flex items-center gap-3 w-full md:w-auto">
          <div className="flex items-center gap-2 bg-zinc-950 px-3.5 py-1.5 rounded-xl border border-zinc-900 font-mono text-[11px] text-zinc-400">
            <RefreshCw className="w-3.5 h-3.5 animate-spin text-zinc-500" />
            <span>Refreshes in <b className="text-white">{countdown}s</b></span>
          </div>
          <button 
            onClick={handleManualRefresh}
            className="p-2.5 bg-zinc-950 border border-zinc-900 rounded-xl hover:bg-zinc-900 text-zinc-300 hover:text-white transition-all cursor-pointer"
            title="Refresh Diagnostics"
          >
            <RefreshCw className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Critical Alerts Banner */}
      {hasCriticalAlerts && (
        <div className="p-4 rounded-xl bg-rose-950/40 border border-rose-500/25 text-rose-200 shadow-tint-risk">
          <div className="flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 text-rose-400 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <h4 className="text-xs font-bold uppercase tracking-wider font-display">Critical System Warning</h4>
              <ul className="list-disc list-inside text-xs space-y-1 text-rose-400/90 font-mono">
                {getAlertMessages().map((msg, idx) => (
                  <li key={idx}>{msg}</li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      )}

      {loading ? (
        <div className="flex flex-col items-center justify-center py-24 text-zinc-400">
          <RefreshCw className="w-8 h-8 animate-spin text-sky-500 mb-3" />
          <span className="text-xs font-semibold tracking-wider font-mono">RETRIEVING PRODUCTION METRICS...</span>
        </div>
      ) : error ? (
        <div className="p-6 rounded-2xl bg-rose-500/10 border border-rose-500/20 text-rose-400 flex items-center gap-4 shadow-tint-risk">
          <AlertTriangle className="w-6 h-6 shrink-0" />
          <div className="space-y-1">
            <h4 className="text-sm font-bold">Error: Failed to Fetch Health Telemetry</h4>
            <p className="text-xs text-rose-400/80">{error}</p>
          </div>
        </div>
      ) : (
        <div className="space-y-6">
          {/* Status Indicators Grid */}
          <div>
            <h4 className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 mb-3">Service Health Indicators</h4>
            <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-4">
              
              {/* Backend Status */}
              <div className="bg-zinc-950 p-4 rounded-2xl border border-zinc-900/60 flex flex-col justify-between">
                <div>
                  <span className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Backend API</span>
                  <div className="flex items-center gap-2 mt-2">
                    <span className="w-2 h-2 rounded-full bg-white"></span>
                    <span className="text-xs font-bold text-zinc-200">HEALTHY</span>
                  </div>
                </div>
                <span className="text-[10px] text-zinc-500 font-mono mt-3">Latency: {health?.backend_latency_ms || 0}ms</span>
              </div>

              {/* Database Status */}
              <div className="bg-zinc-950 p-4 rounded-2xl border border-zinc-900/60 flex flex-col justify-between">
                <div>
                  <span className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Database</span>
                  <div className="flex items-center gap-2 mt-2">
                    {health?.database === 'healthy' ? <span className="w-2 h-2 rounded-full bg-white"></span> : <span>{health?.database === 'slow' ? '🟡' : '🔴'}</span>}
                    <span className="text-xs font-bold text-zinc-200 uppercase">{health?.database}</span>
                  </div>
                </div>
                <span className="text-[10px] text-zinc-500 font-mono mt-3">Latency: {health?.database_latency_ms || 0}ms</span>
              </div>

              {/* Telegram Status */}
              <div className="bg-zinc-950 p-4 rounded-2xl border border-zinc-900/60 flex flex-col justify-between">
                <div>
                  <span className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Telegram Bot</span>
                  <div className="flex items-center gap-2 mt-2">
                    {health?.telegram === 'healthy' ? <span className="w-2 h-2 rounded-full bg-white"></span> : <span>{health?.telegram === 'warning' ? '🟡' : '🔴'}</span>}
                    <span className="text-xs font-bold text-zinc-200 uppercase">{health?.telegram}</span>
                  </div>
                </div>
                <span className="text-[10px] text-zinc-500 font-mono mt-3">Latency: {health?.telegram_latency_ms || 0}ms</span>
              </div>

              {/* Gemini Status */}
              <div className="bg-zinc-950 p-4 rounded-2xl border border-zinc-900/60 flex flex-col justify-between">
                <div>
                  <span className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Gemini AI</span>
                  <div className="flex items-center gap-2 mt-2">
                    {health?.gemini === 'healthy' ? <span className="w-2 h-2 rounded-full bg-white"></span> : <span>🔴</span>}
                    <span className="text-xs font-bold text-zinc-200 uppercase truncate max-w-[80px] block" title={health?.gemini}>{health?.gemini}</span>
                  </div>
                </div>
                <span className="text-[10px] text-zinc-500 font-mono mt-3">Latency: {health?.gemini_latency_ms || 0}ms</span>
              </div>

              {/* Cron Status */}
              <div className="bg-zinc-950 p-4 rounded-2xl border border-zinc-900/60 flex flex-col justify-between">
                <div>
                  <span className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Cron Jobs</span>
                  <div className="flex items-center gap-2 mt-2">
                    {health?.cron === 'running' ? <span className="w-2 h-2 rounded-full bg-white"></span> : <span>🔴</span>}
                    <span className="text-xs font-bold text-zinc-200 uppercase">{health?.cron}</span>
                  </div>
                </div>
                <span className="text-[10px] text-zinc-500 font-mono mt-3">Watcher: {health?.watchers || 0}</span>
              </div>

              {/* Learning Engine Status */}
              <div className="bg-zinc-950 p-4 rounded-2xl border border-zinc-900/60 flex flex-col justify-between">
                <div>
                  <span className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Learning Core</span>
                  <div className="flex items-center gap-2 mt-2">
                    {health?.learning_engine === 'healthy' ? <span className="w-2 h-2 rounded-full bg-white"></span> : <span>🔴</span>}
                    <span className="text-xs font-bold text-zinc-200 uppercase truncate max-w-[80px] block" title={health?.learning_engine}>{health?.learning_engine === 'healthy' ? 'healthy' : 'Database Error'}</span>
                  </div>
                </div>
                <span className="text-[10px] text-zinc-500 font-mono mt-3">History tracked</span>
              </div>

            </div>
          </div>

          {/* Metrics Dashboard Grid */}
          <div>
            <h4 className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 mb-3">System Performance Metrics</h4>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
              
              {/* Card 1: Users & Watchers */}
              <div className="bg-zinc-950 p-5 rounded-2xl border border-zinc-900/80 flex flex-col justify-between shadow-lg">
                <span className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Active Ecosystem</span>
                <div className="mt-2.5 space-y-1.5 font-mono">
                  <div className="flex justify-between items-baseline">
                    <span className="text-zinc-500 text-xs">Active Users:</span>
                    <span className="text-xl font-bold text-white">{health?.active_users || 0}</span>
                  </div>
                  <div className="flex justify-between items-baseline">
                    <span className="text-zinc-500 text-xs">Active Watchers:</span>
                    <span className="text-xl font-bold text-sky-400">{health?.watchers || 0}</span>
                  </div>
                </div>
                <span className="text-[9px] text-zinc-500 mt-3 font-semibold">Running autonomous scanners</span>
              </div>

              {/* Card 2: Scans & Signals */}
              <div className="bg-zinc-950 p-5 rounded-2xl border border-zinc-900/80 flex flex-col justify-between shadow-lg">
                <span className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Activity Overview (Today)</span>
                <div className="mt-2.5 space-y-1.5 font-mono">
                  <div className="flex justify-between items-baseline">
                    <span className="text-zinc-500 text-xs">Total Scans:</span>
                    <span className="text-xl font-bold text-white">{health?.today_scans || 0}</span>
                  </div>
                  <div className="flex justify-between items-baseline">
                    <span className="text-zinc-500 text-xs">Signals Sent:</span>
                    <span className="text-xl font-bold text-white">{health?.today_signals || 0}</span>
                  </div>
                </div>
                <span className="text-[9px] text-zinc-500 mt-3 font-semibold">Signals detected and pushed</span>
              </div>

              {/* Card 3: Failed Scans & Last Run */}
              <div className="bg-zinc-950 p-5 rounded-2xl border border-zinc-900/80 flex flex-col justify-between shadow-lg">
                <span className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Scheduler Failures</span>
                <div className="mt-2.5 space-y-1.5 font-mono">
                  <div className="flex justify-between items-baseline">
                    <span className="text-zinc-500 text-xs">Failed Scans:</span>
                    <span className="text-xl font-bold text-rose-400">{health?.today_failures || 0}</span>
                  </div>
                  <div className="flex justify-between items-baseline">
                    <span className="text-zinc-500 text-xs">Last Scan Run:</span>
                    <span className="text-xs font-bold text-zinc-300 truncate max-w-[120px]" title={health?.last_scan ? new Date(health.last_scan).toLocaleTimeString() : 'N/A'}>
                      {health?.last_scan ? new Date(health.last_scan).toLocaleTimeString() : 'Never'}
                    </span>
                  </div>
                </div>
                <span className="text-[9px] text-zinc-500 mt-3 font-semibold">Scan outcomes failing criteria</span>
              </div>

              {/* Card 4: System Uptime & Version */}
              <div className="bg-zinc-950 p-5 rounded-2xl border border-zinc-900/80 flex flex-col justify-between shadow-lg">
                <span className="text-[10px] font-bold text-zinc-500 uppercase tracking-wider">Ecosystem Telemetry</span>
                <div className="mt-2.5 space-y-1.5 font-mono">
                  <div className="flex justify-between items-baseline">
                    <span className="text-zinc-500 text-xs">Server Uptime:</span>
                    <span className="text-sm font-bold text-white">{health?.uptime || 'N/A'}</span>
                  </div>
                  <div className="flex justify-between items-baseline">
                    <span className="text-zinc-500 text-xs">System Version:</span>
                    <span className="text-sm font-bold text-zinc-400 font-bold">v{health?.version || '1.0.0'}</span>
                  </div>
                </div>
                <span className="text-[9px] text-zinc-500 mt-3 font-semibold">Running on container cluster</span>
              </div>

            </div>

            {/* Response Time Breakdown Card */}
            <div className="bg-zinc-950 p-5 rounded-2xl border border-zinc-900/80 mt-5 shadow-lg">
              <h4 className="text-[10px] font-bold uppercase tracking-wider text-zinc-400 mb-3">Average Latency Profile</h4>
              <div className="grid grid-cols-1 sm:grid-cols-4 gap-4 text-xs font-mono">
                <div className="p-3 bg-zinc-900/40 border border-zinc-900 rounded-xl">
                  <span className="text-zinc-500 text-[10px] block mb-1">Average Scan Speed</span>
                  <span className="text-lg font-bold text-white">{health?.average_scan_ms || 0} ms</span>
                </div>
                <div className="p-3 bg-zinc-900/40 border border-zinc-900 rounded-xl">
                  <span className="text-zinc-500 text-[10px] block mb-1">Average Gemini Latency</span>
                  <span className="text-lg font-bold text-amber-400">{health?.average_gemini_ms || 0} ms</span>
                </div>
                <div className="p-3 bg-zinc-900/40 border border-zinc-900 rounded-xl">
                  <span className="text-zinc-500 text-[10px] block mb-1">Average Telegram Dispatch</span>
                  <span className="text-lg font-bold text-sky-400">{health?.average_telegram_ms || 0} ms</span>
                </div>
                <div className="p-3 bg-zinc-900/40 border border-zinc-900 rounded-xl">
                  <span className="text-zinc-500 text-[10px] block mb-1">Direct Database Read</span>
                  <span className="text-lg font-bold text-white">{health?.database_latency_ms || 0} ms</span>
                </div>
              </div>
            </div>
          </div>

          {/* Historical Check Logs */}
          <div className="bg-zinc-950 rounded-2xl border border-zinc-900 shadow-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-zinc-900 bg-zinc-900/10 flex justify-between items-center">
              <span className="text-xs font-bold text-zinc-400 uppercase tracking-wide font-display">Diagnostic Audit History</span>
              <span className="text-[10px] font-mono text-zinc-500">Showing last 50 health events</span>
            </div>

            {(!health?.history || health.history.length === 0) ? (
              <div className="p-12 text-center text-xs text-zinc-500 font-mono">
                Waiting for rolling telemetry checks. The system collects historical logs every 30 seconds.
              </div>
            ) : (
              <div className="overflow-x-auto max-h-[450px]">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-zinc-900 bg-zinc-950 text-zinc-500 font-bold font-mono text-[9px] uppercase tracking-wider">
                      <th className="p-4">Timestamp</th>
                      <th className="p-4">Component</th>
                      <th className="p-4">Status</th>
                      <th className="p-4">Latency</th>
                      <th className="p-4">Message</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-900/40 font-mono text-zinc-300">
                    {health.history.map((log: any, idx: number) => {
                      const isSuccess = log.status === 'healthy' || log.status === 'running' || log.status === 'success';
                      return (
                        <tr key={idx} className="hover:bg-zinc-900/10 transition-colors">
                          <td className="p-4 text-zinc-500 text-[11px] whitespace-nowrap">
                            {new Date(log.timestamp).toLocaleString()}
                          </td>
                          <td className="p-4 font-bold text-white whitespace-nowrap">
                            {log.component}
                          </td>
                          <td className="p-4 whitespace-nowrap">
                            <span className={`px-2 py-0.5 rounded text-[9px] font-bold uppercase tracking-wider border ${
                              isSuccess 
                                ? 'bg-zinc-800 text-zinc-200 border-zinc-700' 
                                : 'bg-rose-500/10 text-rose-400 border-rose-500/10'
                            }`}>
                              {log.status}
                            </span>
                          </td>
                          <td className="p-4 text-zinc-400 whitespace-nowrap">
                            {log.latency > 0 ? `${log.latency}ms` : 'N/A'}
                          </td>
                          <td className="p-4 text-[11px] text-zinc-400" title={log.message}>
                            {log.message}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

        </div>
      )}
    </div>
  );
};

// ----------------------------------------------------
// 6. Settings Subpage
// ----------------------------------------------------
const SettingsPage = ({ fetchWithAuth, showToast }: { fetchWithAuth: any; showToast: any }) => {
  const [settings, setSettings] = useState<any>({
    defaultStrategy: "",
    defaultGeminiModel: "gemini-3.5-flash-lite",
    scanInterval: 15,
    maintenanceMode: false,
    
  });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const fetchSettings = async () => {
    setLoading(true);
    try {
      const res = await fetchWithAuth('/api/admin/settings');
      const json = await res.json();
      if (json.success && json.settings) {
        setSettings(json.settings);
      }
    } catch (err: any) {
      console.error("Failed fetching settings:", err);
    } finally {
      setLoading(false);
    }
  };

  const saveSettings = async () => {
    setSaving(true);
    try {
      const res = await fetchWithAuth('/api/admin/settings', {
        method: 'POST',
        body: JSON.stringify({ settings })
      });
      const json = await res.json();
      if (json.success) {
        showToast(json.message || "Settings saved successfully!", "success");
      } else {
        showToast(json.error || "Failed to save settings.", "error");
      }
    } catch (err: any) {
      showToast(err.message || "Failed saving settings.", "error");
    } finally {
      setSaving(false);
    }
  };

  useEffect(() => {
    fetchSettings();
  }, []);

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center py-20 text-zinc-400">
        <RefreshCw className="w-8 h-8 animate-spin text-sky-500 mb-3" />
        <span className="text-xs font-semibold">Loading system settings...</span>
      </div>
    );
  }

  return (
    <div className="p-6 space-y-6 max-w-2xl text-white">
      {/* Header */}
      <div className="pb-2 border-b border-zinc-900">
        <h3 className="text-lg font-bold text-white font-display">System Configuration</h3>
        <p className="text-xs text-zinc-500">Configure global app defaults and toggle system settings.</p>
      </div>

      <div className="space-y-6">
        {/* Dropdown models */}
        <div className="p-5 bg-zinc-950 rounded-2xl border border-zinc-900 space-y-2">
          <label className="text-xs font-extrabold text-zinc-400 uppercase tracking-wide block">Default Gemini Model</label>
          <span className="text-[10px] text-zinc-500 block mb-2">Configure default neural network for scanner evaluations.</span>
          <select 
            value={settings.defaultGeminiModel}
            onChange={e => setSettings((prev: any) => ({ ...prev, defaultGeminiModel: e.target.value }))}
            className="w-full bg-zinc-50 dark:bg-[#0c0c0e] border border-zinc-200 dark:border-zinc-900 text-xs font-semibold rounded-xl px-4 py-3 focus:outline-none focus:border-zinc-300 dark:focus:border-zinc-800 text-zinc-950 dark:text-zinc-300 shadow-sm"
          >
            <option value="gemini-3.5-flash-lite">Gemini 3.5 Flash-Lite (Default / High Speed)</option>
            <option value="gemini-3.1-pro-preview">Gemini 3.1 Pro (Deep Reasoning)</option>
            <option value="gemini-3.6-flash">Gemini 3.6 Flash</option>
          </select>
        </div>

        {/* Global Execution Mode Toggle */}
        <div className="p-5 bg-zinc-950 rounded-2xl border border-zinc-900 space-y-3">
          <div className="flex justify-between items-center">
            <div className="space-y-1">
              <label className="text-xs font-extrabold text-zinc-400 uppercase tracking-wide block">Global Scanner Execution Mode</label>
              <span className="text-[10px] text-zinc-500 block">Centrally control whether all market watchers execute via Rule-Only, Hybrid, or AI-Only.</span>
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2">
            <button
              type="button"
              onClick={() => setSettings((prev: any) => ({ ...prev, executionMode: 'RULE_ONLY' }))}
              className={`btn-wrap p-3.5 rounded-xl border text-left transition-colors cursor-pointer ${settings.executionMode === 'RULE_ONLY' ? 'bg-emerald-500/10 border-emerald-500 text-white shadow-tint-profit' : 'bg-zinc-900/50 border-zinc-900 text-zinc-400 hover:text-zinc-200'}`}
            >
              <div className="flex items-center justify-between">
                <div className="text-xs font-bold uppercase tracking-wider text-emerald-400">Rule-Only</div>
                {settings.executionMode === 'RULE_ONLY' && <span className="w-2 h-2 rounded-full bg-emerald-400"></span>}
              </div>
              <div className="text-[10px] text-zinc-400 mt-1">Deterministic engine only. Gemini bypassed, zero API quota consumed.</div>
            </button>

            <button
              type="button"
              onClick={() => setSettings((prev: any) => ({ ...prev, executionMode: 'HYBRID' }))}
              className={`btn-wrap p-3.5 rounded-xl border text-left transition-colors cursor-pointer ${settings.executionMode === 'HYBRID' ? 'bg-sky-500/10 border-sky-500 text-white shadow-tint-accent' : 'bg-zinc-900/50 border-zinc-900 text-zinc-400 hover:text-zinc-200'}`}
            >
              <div className="flex items-center justify-between">
                <div className="text-xs font-bold uppercase tracking-wider text-sky-400">Hybrid</div>
                {settings.executionMode === 'HYBRID' && <span className="w-2 h-2 rounded-full bg-sky-400"></span>}
              </div>
              <div className="text-[10px] text-zinc-400 mt-1">Rule engine pre-filter gate first; Gemini confirms qualifying setups.</div>
            </button>

            <button
              type="button"
              onClick={() => setSettings((prev: any) => ({ ...prev, executionMode: 'AI_ONLY' }))}
              className={`btn-wrap p-3.5 rounded-xl border text-left transition-colors cursor-pointer ${settings.executionMode === 'AI_ONLY' ? 'bg-amber-500/10 border-amber-500 text-white shadow-tint-caution' : 'bg-zinc-900/50 border-zinc-900 text-zinc-400 hover:text-zinc-200'}`}
            >
              <div className="flex items-center justify-between">
                <div className="text-xs font-bold uppercase tracking-wider text-amber-400">AI-Only</div>
                {settings.executionMode === 'AI_ONLY' && <span className="w-2 h-2 rounded-full bg-amber-400"></span>}
              </div>
              <div className="text-[10px] text-zinc-400 mt-1">Direct Gemini AI analysis for each watcher. AI leads trade bias & validation.</div>
            </button>
          </div>
        </div>

        {/* Scan interval */}
        <div className="p-5 bg-zinc-950 rounded-2xl border border-zinc-900 space-y-2">
          <label className="text-xs font-extrabold text-zinc-400 uppercase tracking-wide block">Scan Interval (Minutes)</label>
          <span className="text-[10px] text-zinc-500 block mb-2">Duration between sequential scanner runs in background.</span>
          <input 
            type="number" 
            min="1"
            max="1440"
            value={settings.scanInterval}
            onChange={e => setSettings((prev: any) => ({ ...prev, scanInterval: parseInt(e.target.value) || 5 }))}
            className="w-full bg-zinc-50 dark:bg-[#0c0c0e] border border-zinc-200 dark:border-zinc-900 text-xs font-semibold rounded-xl px-4 py-3 focus:outline-none focus:border-zinc-300 dark:focus:border-zinc-800 text-zinc-950 dark:text-zinc-300 shadow-sm"
          />
        </div>

        {/* Text area */}
        <div className="p-5 bg-zinc-950 rounded-2xl border border-zinc-900 space-y-2">
          <label className="text-xs font-extrabold text-zinc-400 uppercase tracking-wide block">Default Strategy Description</label>
          <span className="text-[10px] text-zinc-500 block mb-2">Standard fallback prompt structure for Gemini-based oscillators and trading analysis.</span>
          <textarea 
            rows={5}
            value={settings.defaultStrategy}
            onChange={e => setSettings((prev: any) => ({ ...prev, defaultStrategy: e.target.value }))}
            className="w-full bg-zinc-50 dark:bg-[#0c0c0e] border border-zinc-200 dark:border-zinc-900 text-xs font-semibold rounded-xl px-4 py-3 focus:outline-none focus:border-zinc-300 dark:focus:border-zinc-800 text-zinc-950 dark:text-zinc-300 font-mono shadow-sm"
            placeholder="E.g. Identify high-probability SMA support and RSI oversold setups..."
          />
        </div>

        {/* Maintenance Toggle */}
        <div className="p-5 bg-zinc-950 rounded-2xl border border-zinc-900 flex justify-between items-center">
          <div className="space-y-1">
            <label className="text-xs font-extrabold text-zinc-400 uppercase tracking-wide block">Maintenance Mode</label>
            <span className="text-[10px] text-zinc-500 block">Blocks client-side access for users. Only administrators can use the workspace.</span>
          </div>
          <button 
            onClick={() => setSettings((prev: any) => ({ ...prev, maintenanceMode: !prev.maintenanceMode }))}
            className={`w-12 h-6.5 rounded-full p-1 transition-colors duration-200 cursor-pointer ${settings.maintenanceMode ? 'bg-rose-500' : 'bg-zinc-800'}`}
          >
            <div className={`bg-white w-4.5 h-4.5 rounded-full shadow-md transform transition-transform duration-200 ${settings.maintenanceMode ? 'translate-x-5.5' : 'translate-x-0'}`} />
          </button>
        </div>

        <button 
          onClick={saveSettings}
          disabled={saving}
          className="w-full py-3.5 bg-white text-zinc-950 rounded-xl hover:bg-zinc-200 text-xs font-extrabold tracking-wide transition-all cursor-pointer flex justify-center items-center gap-2"
        >
          {saving ? <RefreshCw className="w-4 h-4 animate-spin text-zinc-950" /> : "Save Configuration"}
        </button>
      </div>
    </div>
  );
};


// ----------------------------------------------------
// ----------------------------------------------------
// 6. Live Logs Subpage
// ----------------------------------------------------
const LiveLogsPage = ({ fetchWithAuth }: { fetchWithAuth: any }) => {
  const [logs, setLogs] = useState<any[]>([]);
  const [users, setUsers] = useState<any[]>([]);
  const [selectedUserId, setSelectedUserId] = useState<string>('');
  const [sourceFilter, setSourceFilter] = useState<'all' | 'cron' | 'manual'>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [loading, setLoading] = useState(true);

  const fetchUsers = async () => {
    try {
      const res = await fetchWithAuth('/api/admin/users');
      const json = await res.json();
      if (json.success && Array.isArray(json.users)) {
        setUsers(json.users);
      }
    } catch {
      // Non-fatal; user dropdown still builds from loaded logs
    }
  };

  const fetchLogs = async () => {
    try {
      const params = new URLSearchParams();
      if (selectedUserId) params.set('userId', selectedUserId);
      if (sourceFilter !== 'all') params.set('executionSource', sourceFilter);
      const qs = params.toString();
      const res = await fetchWithAuth(`/api/admin/logs${qs ? `?${qs}` : ''}`);
      const json = await res.json();
      if (json.success) {
        setLogs(json.logs || []);
      }
    } catch (err) {
      console.error("Error fetching logs:", err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchUsers();
  }, []);

  useEffect(() => {
    setLoading(true);
    fetchLogs();
    const interval = setInterval(fetchLogs, 10000); // Auto-refresh every 10s
    return () => clearInterval(interval);
  }, [selectedUserId, sourceFilter]);

  const userOptions = users.length > 0
    ? users.map((u: any) => ({ id: u.id, label: u.email || u.username || u.id }))
    : Array.from(
        new Map(
          logs
            .filter((l: any) => l.user_id)
            .map((l: any) => [l.user_id, { id: l.user_id, label: l.user_email || l.user_id }])
        ).values()
      );

  const filteredLogs = logs.filter((run) => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return true;
    return (
      String(run.pair || '').toLowerCase().includes(q) ||
      String(run.watcher_id || '').toLowerCase().includes(q) ||
      String(run.user_id || '').toLowerCase().includes(q) ||
      String(run.user_email || '').toLowerCase().includes(q) ||
      String(run.branch || '').toLowerCase().includes(q) ||
      String(run.rejection_reason || '').toLowerCase().includes(q)
    );
  });

  return (
    <div className="p-6 space-y-6">
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-3 border-b border-zinc-200 dark:border-zinc-900">
        <div>
          <h3 className="text-lg font-bold text-zinc-950 dark:text-white font-display">Live Operational Logs</h3>
          <p className="text-xs text-zinc-500">Per-watcher execution trace isolated by owner user ID, account type, and trigger source. Auto-refreshes every 10s.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={selectedUserId}
            onChange={(e) => setSelectedUserId(e.target.value)}
            className="bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-lg px-2.5 py-1.5 text-xs text-zinc-700 dark:text-zinc-200"
          >
            <option value="">All Users</option>
            {userOptions.map((u: any) => (
              <option key={u.id} value={u.id}>
                {u.label} ({String(u.id).slice(0, 8)})
              </option>
            ))}
          </select>
          <select
            value={sourceFilter}
            onChange={(e) => setSourceFilter(e.target.value as 'all' | 'cron' | 'manual')}
            className="bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-lg px-2.5 py-1.5 text-xs text-zinc-700 dark:text-zinc-200"
          >
            <option value="all">All Sources</option>
            <option value="cron">Cron Only</option>
            <option value="manual">Manual / Force Scan</option>
          </select>
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Filter by Watcher ID, user, pair, branch..."
            className="bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-lg px-3 py-1.5 text-xs text-zinc-700 dark:text-zinc-200 w-56"
          />
          <button onClick={fetchLogs} className="p-2 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-lg hover:bg-zinc-50 dark:hover:bg-zinc-800 text-zinc-600 dark:text-zinc-300 transition-colors cursor-pointer">
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {loading && logs.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-20">
          <RefreshCw className="w-8 h-8 animate-spin text-sky-500 mb-3" />
          <p className="text-xs text-zinc-500">Fetching latest execution logs...</p>
        </div>
      ) : filteredLogs.length === 0 ? (
        <div className="p-12 text-center text-zinc-500 border border-dashed border-zinc-200 dark:border-zinc-900 rounded-2xl bg-zinc-50 dark:bg-zinc-950/20">
          <Terminal className="w-8 h-8 mx-auto mb-2 text-zinc-700" />
          <p className="text-xs font-semibold">No matching execution logs found in Supabase.</p>
        </div>
      ) : (
        <div className="space-y-4">
          {filteredLogs.map((run) => (
            <div key={run.id} className="bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-2xl overflow-hidden shadow-sm dark:shadow-xl">
              <div className="px-5 py-3 bg-zinc-50 dark:bg-zinc-900/50 border-b border-zinc-200 dark:border-zinc-900 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2.5">
                  <div className={`w-2 h-2 rounded-full ${run.status === 'success' ? 'bg-emerald-500' : run.status === 'warning' ? 'bg-amber-500' : 'bg-rose-500'}`} />
                  <span className="text-xs font-bold text-zinc-900 dark:text-zinc-100">{run.pair}</span>
                  {run.timeframe && (
                    <span className="px-1.5 py-0.5 rounded bg-zinc-200/70 dark:bg-zinc-800 text-[10px] font-mono text-zinc-700 dark:text-zinc-300">
                      {run.timeframe}
                    </span>
                  )}
                  <span className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase ${
                    String(run.account_type || '').toUpperCase().includes('PROP')
                      ? 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20'
                      : 'bg-sky-500/10 text-sky-500 border border-sky-500/20'
                  }`}>
                    {run.account_type || 'UNKNOWN'}
                  </span>
                  <span className="px-2 py-0.5 rounded bg-zinc-200/70 dark:bg-zinc-800 text-[10px] font-mono uppercase text-zinc-600 dark:text-zinc-300">
                    {run.execution_source || 'cron'}
                  </span>
                  <span className="text-[11px] font-semibold text-zinc-700 dark:text-zinc-300">
                    {run.user_email || run.user_id || 'Unknown User'}
                  </span>
                  <span className="text-[10px] text-zinc-500 font-mono">
                    owner:{String(run.user_id || 'unknown').slice(0, 8)} • watcher:{String(run.watcher_id || 'unknown').slice(0, 8)}
                  </span>
                  <span className="text-[10px] text-zinc-500 font-mono">{new Date(run.run_time).toLocaleString()}</span>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <div className="text-[10px]">
                    <span className="text-zinc-500">Branch: </span>
                    <span className="font-mono font-bold text-zinc-800 dark:text-zinc-200">{run.branch || 'UNKNOWN'}</span>
                  </div>
                  <div className="text-[10px]">
                    <span className="text-zinc-500">Result: </span>
                    <span className={`font-bold ${run.final_signal === 'BUY' ? 'text-emerald-600 dark:text-emerald-400' : run.final_signal === 'SELL' ? 'text-rose-500 dark:text-rose-400' : 'text-zinc-500 dark:text-zinc-300'}`}>
                      {run.result || run.final_signal || 'N/A'}
                    </span>
                  </div>
                  {typeof run.decision_score === 'number' && (
                    <div className="text-[10px]">
                      <span className="text-zinc-500">Score: </span>
                      <span className="font-bold text-zinc-800 dark:text-zinc-200">{run.decision_score.toFixed(1)}%</span>
                    </div>
                  )}
                </div>
              </div>
              {run.rejection_reason && (
                <div className="px-5 py-2 bg-amber-500/5 border-b border-zinc-200 dark:border-zinc-900 text-[11px] text-amber-700 dark:text-amber-400 font-mono">
                  Reason: {run.rejection_reason}
                </div>
              )}
              <div className="p-4 bg-zinc-50/50 dark:bg-black/40 font-mono text-[10px] space-y-1 max-h-60 overflow-y-auto">
                {run.logs?.map((log: any, idx: number) => (
                  <div key={idx} className="flex gap-3">
                    <span className="text-zinc-400 dark:text-zinc-600 shrink-0">[{log.time}]</span>
                    <span className={`${
                      log.type === 'success' ? 'text-zinc-700 dark:text-zinc-300' : 
                      log.type === 'error' ? 'text-rose-600 dark:text-rose-500' : 
                      log.type === 'warning' ? 'text-amber-600 dark:text-amber-500' : 
                      'text-zinc-500 dark:text-zinc-400'
                    }`}>
                      {log.message}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

// ----------------------------------------------------
// Main Admin Component
// ----------------------------------------------------
export default function AdminDashboard({ 
  userProfile, 
  session, 
  authLoading,
  initialTab
}: { 
  userProfile: any, 
  session: any, 
  authLoading: boolean,
  initialTab?: 'dashboard' | 'learning' | 'live-logs' | 'users' | 'notifications' | 'watchers' | 'signals' | 'health' | 'monitoring' | 'settings' | 'backtest' | 'zone-history'
}) {
  const [activeAdminTab, setActiveAdminTab] = useState<'dashboard' | 'zone-history' | 'learning' | 'live-logs' | 'users' | 'notifications' | 'watchers' | 'signals' | 'health' | 'monitoring' | 'settings' | 'backtest'>(initialTab || 'dashboard');
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error' } | null>(null);

  useEffect(() => {
    if (initialTab) {
      setActiveAdminTab(initialTab);
    }
  }, [initialTab]);

  const ADMIN_EMAIL = "gaks6535@gmail.com";
  
  // Clean email formatting
  const userEmail = (userProfile?.email || session?.user?.email)?.trim().toLowerCase();
  const isAdmin = userEmail === ADMIN_EMAIL.trim().toLowerCase();

  const showToast = (message: string, type: 'success' | 'error' = 'success') => {
    setToast({ message, type });
  };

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
    if (!headers.has('Content-Type') && !(options.body instanceof FormData)) {
      headers.set('Content-Type', 'application/json');
    }
    
    let response: Response | null = null;
    let lastError: any = null;
    const targetUrl = url.startsWith('http') ? url : (typeof window !== 'undefined' ? new URL(url, window.location.origin).toString() : url);
    
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const fetchUrl = attempt === 1 ? url : targetUrl;
        response = await fetch(fetchUrl, { ...options, headers });
        if (response) break;
      } catch (err: any) {
        lastError = err;
        if (attempt < 3) {
          await new Promise(r => setTimeout(r, 300 * attempt));
        }
      }
    }

    if (!response) {
      console.warn(`[Admin Fetch Network Warning] URL: ${url}, returning synthetic fallback:`, lastError);
      return new Response(JSON.stringify({ success: false, error: lastError?.message || 'Network request failed' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    const text = await response.text();
    const isHtml = text.trim().startsWith('<') || text.trim().startsWith('<!DOCTYPE html');
    if (isHtml) {
      console.error(`[Admin Fetch HTML Response Alert] URL: ${url}, Status: ${response.status}`);
    }
    
    return new Response(text, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers
    });
  }, [session]);

  if (authLoading) {
    return (
      <div className="flex flex-col items-center justify-center h-[80svh] text-zinc-400">
        <RefreshCw className="w-8 h-8 animate-spin text-sky-500 mb-3" />
        <span className="text-xs font-semibold">Initializing admin session...</span>
      </div>
    );
  }

  if (!isAdmin) {
    return (
      <div className="flex flex-col items-center justify-center h-[80svh] p-6 text-center space-y-4">
        <div className="p-3 bg-rose-500/10 border border-rose-500/20 text-rose-400 rounded-full shadow-tint-risk">
          <Shield className="w-8 h-8" />
        </div>
        <div>
          <h2 className="text-lg font-bold text-zinc-950 dark:text-white">Urgent: Unauthorized Access</h2>
          <p className="text-xs text-zinc-500 max-w-xs leading-relaxed mt-1">
            Your account ({userEmail || "No Email"}) is not registered as an administrator.
          </p>
        </div>
      </div>
    );
  }

  const menuItems = [
    { id: 'dashboard', label: 'Overview', icon: LayoutDashboard },
    { id: 'backtest', label: 'Backtesting', icon: Layers },
    { id: 'zone-history', label: 'Zone History', icon: Crosshair },
    { id: 'learning', label: 'Learning & Performance', icon: Sparkles },
    { id: 'live-logs', label: 'Live Logs', icon: Terminal },
    { id: 'users', label: 'Users', icon: Users },
    { id: 'notifications', label: 'User Notifications', icon: Send },
    { id: 'watchers', label: 'Watchers', icon: Eye },
    { id: 'signals', label: 'Signals', icon: Zap },
    { id: 'health', label: 'System Health', icon: Activity },
    { id: 'monitoring', label: 'Alerts & Monitoring', icon: Bell },
    { id: 'settings', label: 'Settings', icon: SettingsIcon },
  ];

  return (
    <div className="space-y-8 pb-20 animate-fade-in">
      {/* Admin Header & Identity */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-6 px-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2.5">
            <div className="p-2 bg-zinc-950 dark:bg-white text-white dark:text-zinc-950 rounded-xl shadow-sm">
              <Shield className="w-5 h-5 stroke-[2.5]" />
            </div>
            <h2 className="text-xl font-bold text-zinc-950 dark:text-white font-sans tracking-tight uppercase">Admin Shield</h2>
          </div>
          <p className="text-[11px] text-zinc-500 font-medium pl-1">
            Root access authorized for <span className="text-zinc-950 dark:text-zinc-300 font-bold">{userEmail}</span>
          </p>
        </div>
        
        <div className="flex items-center gap-3">
           <button onClick={() => window.location.reload()} className="px-4 py-2.5 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl hover:bg-zinc-50 dark:hover:bg-zinc-800 text-zinc-950 dark:text-white transition-all flex items-center gap-2.5 text-[11px] font-bold cursor-pointer shadow-sm">
            <RefreshCw className="w-3.5 h-3.5" />
            Sync System
          </button>
        </div>
      </div>

      {/* Integrated Navigation Pills */}
      <div className="flex items-center gap-1 p-1 bg-zinc-100 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl overflow-x-auto no-scrollbar scroll-smooth shadow-inner">
        {menuItems.map(item => (
          <button
            key={item.id}
            onClick={() => setActiveAdminTab(item.id as any)}
            className={`flex items-center gap-2 px-4 py-2.5 rounded-xl text-[11px] font-bold uppercase tracking-wider transition-all whitespace-nowrap cursor-pointer shrink-0 ${
              activeAdminTab === item.id 
                ? 'bg-white dark:bg-zinc-800 text-zinc-950 dark:text-white shadow-sm ring-1 ring-zinc-200 dark:ring-zinc-700/50' 
                : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-300 hover:bg-white/50 dark:hover:bg-zinc-800/50'
            }`}
          >
            <item.icon className={`w-4 h-4 ${activeAdminTab === item.id ? 'text-sky-500' : 'text-zinc-400'}`} />
            {item.label}
          </button>
        ))}
      </div>

      {/* Subpage Content Section */}
      <div className="bg-white dark:bg-[#0c0c0e]/30 rounded-[32px] border border-zinc-200 dark:border-zinc-900/80 shadow-sm backdrop-blur-sm overflow-hidden min-h-[60svh]">
        {activeAdminTab === 'dashboard' && <DashboardPage fetchWithAuth={fetchWithAuth} onNavigateToTab={(tab: any) => setActiveAdminTab(tab)} />}
        {activeAdminTab === 'backtest' && <BacktestPage fetchWithAuth={fetchWithAuth} showToast={showToast} />}
        {activeAdminTab === 'zone-history' && (
          <div className="p-4 sm:p-6 space-y-6">
            <ZoneHistorySection fetchWithAuth={fetchWithAuth} isOverview={false} />
          </div>
        )}
        {activeAdminTab === 'learning' && (
          <div className="p-4 sm:p-6 space-y-6">
            <LearningPerformanceView 
              userId={session?.user?.id || userProfile?.id} 
              authToken={session?.access_token} 
            />
          </div>
        )}
        {activeAdminTab === 'live-logs' && <LiveLogsPage fetchWithAuth={fetchWithAuth} />}
        {activeAdminTab === 'users' && <UsersPage fetchWithAuth={fetchWithAuth} showToast={showToast} />}
        {activeAdminTab === 'notifications' && (
          <div className="p-6">
            <AdminUserNotificationSection fetchWithAuth={fetchWithAuth} showToast={showToast} />
          </div>
        )}
        {activeAdminTab === 'watchers' && <WatchersPage fetchWithAuth={fetchWithAuth} showToast={showToast} />}
        {activeAdminTab === 'signals' && <SignalsPage fetchWithAuth={fetchWithAuth} />}
        {activeAdminTab === 'health' && <SystemHealthPage fetchWithAuth={fetchWithAuth} />}
        {activeAdminTab === 'monitoring' && <AdminMonitoringPanel fetchWithAuth={fetchWithAuth} showToast={showToast} />}
        {activeAdminTab === 'settings' && <SettingsPage fetchWithAuth={fetchWithAuth} showToast={showToast} />}
      </div>

      {/* Floating toast alerts */}
      {toast && (
        <Toast 
          message={toast.message} 
          type={toast.type} 
          onClose={() => setToast(null)} 
        />
      )}
    </div>
  );
}
