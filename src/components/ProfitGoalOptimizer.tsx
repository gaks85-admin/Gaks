import React, { useState, useEffect } from 'react';
import { Target, TrendingUp, ShieldAlert, Zap, ArrowRight, BrainCircuit, Check, Trophy, AlertCircle, XCircle } from 'lucide-react';

interface RecommendedSettings {
  riskPerTrade: string;
  maxDailyLoss: string;
  minRR: string;
  tradesPerPeriod: number;
  expectedWinRate: number;
}

interface ProfitGoal {
  id: string;
  target_amount: number;
  start_amount: number;
  current_amount: number;
  status: 'ACTIVE' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'AWAITING_DECISION';
  timeframe: string;
  deadline: string;
  settings_applied: any;
}

interface ProfitGoalOptimizerProps {
  userId: string;
  supabase: any;
  triggerNotification?: (msg: string, type?: 'success' | 'info') => void;
  currentCapital: string;
  onApplySettings: (settings: {
    preferredRisk: string;
    maxDailyLoss: string;
    riskReward: string;
  }) => void;
  isAdmin?: boolean;
}

export const ProfitGoalOptimizer: React.FC<ProfitGoalOptimizerProps> = ({
  userId,
  supabase,
  triggerNotification,
  currentCapital,
  onApplySettings,
  isAdmin = false,
}) => {
  const [profitGoal, setProfitGoal] = useState<string>('');
  const [timeframe, setTimeframe] = useState<'weekly' | 'monthly'>('monthly');
  const [recommendation, setRecommendation] = useState<RecommendedSettings | null>(null);
  const [isCalculating, setIsCalculating] = useState(false);
  const [isApplying, setIsApplying] = useState(false);
  const [applied, setApplied] = useState(false);
  const [activeGoal, setActiveGoal] = useState<ProfitGoal | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  const capitalNum = parseFloat(currentCapital.replace(/[^0-9.]/g, '')) || 1000;

  useEffect(() => {
    if (userId && supabase) {
      fetchActiveGoal();
    }
  }, [userId, supabase]);

  const fetchActiveGoal = async () => {
    setIsLoading(true);
    try {
      if (!userId || !supabase) {
        setIsLoading(false);
        return;
      }

      // Fetch either ACTIVE or recently COMPLETED/FAILED goals that haven't been notified
      const { data, error } = await supabase
        .from('profit_goals')
        .select('*')
        .eq('user_id', userId)
        .in('status', ['ACTIVE', 'COMPLETED', 'FAILED', 'AWAITING_DECISION'])
        .order('updated_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (error) {
        console.error('Error fetching profit goal:', error);
        if (error.code === 'PGRST116' || error.message?.includes('does not exist')) {
          if (triggerNotification) triggerNotification("Database schema update required for Profit Goals. Please run the migration.", "info");
        }
      } else if (data) {
        // If it's COMPLETED or FAILED but already notified, don't show it as the primary view
        if ((data.status === 'COMPLETED' || data.status === 'FAILED') && data.notified) {
          setActiveGoal(null);
        } else {
          setActiveGoal(data);
        }
      } else {
        setActiveGoal(null);
      }
    } catch (err) {
      console.error('Error fetching profit goal:', err);
    } finally {
      setIsLoading(false);
    }
  };

  const handleDismissGoal = async () => {
    if (!activeGoal || !supabase) return;
    try {
      await supabase
        .from('profit_goals')
        .update({ notified: true })
        .eq('id', activeGoal.id);
      setActiveGoal(null);
      if (triggerNotification) triggerNotification("Goal dismissed.", "info");
    } catch (err) {
      console.error('Error dismissing goal:', err);
    }
  };

  const calculateSettings = () => {
    if (!profitGoal || parseFloat(profitGoal) <= 0) {
      if (triggerNotification) triggerNotification("Please enter a valid profit goal.", "info");
      return;
    }

    setIsCalculating(true);
    setApplied(false);
    
    // Simulate AI calculation
    setTimeout(() => {
      const goal = parseFloat(profitGoal);
      if (isNaN(goal) || goal <= 0) {
        setIsCalculating(false);
        if (triggerNotification) triggerNotification("Invalid profit goal amount.", "info");
        return;
      }

      const targetPercent = (goal / capitalNum) * 100;
      let risk = 1;
      let rr = "1:2";
      let trades = timeframe === 'weekly' ? 5 : 20;
      let winRate = 50;

      if (targetPercent > 20) {
        risk = 2.5;
        rr = "1:3";
        winRate = 45;
      } else if (targetPercent > 10) {
        risk = 1.5;
        rr = "1:2.5";
        winRate = 48;
      } else {
        risk = 0.5;
        rr = "1:2";
        winRate = 50;
      }

      const dailyLoss = (capitalNum * (risk / 100) * 2.5).toFixed(0);

      setRecommendation({
        riskPerTrade: `${risk}%`,
        maxDailyLoss: dailyLoss,
        minRR: rr,
        tradesPerPeriod: trades,
        expectedWinRate: winRate
      });
      setIsCalculating(false);
      if (triggerNotification) triggerNotification("AI settings generated!", "success");
    }, 800);
  };

  const handleApply = async () => {
    if (!recommendation) {
      if (triggerNotification) triggerNotification("No recommendation to apply.", "info");
      return;
    }

    if (!userId || !supabase) {
      if (triggerNotification) triggerNotification("Authentication required to start challenge.", "info");
      console.error("Missing userId or supabase", { userId, hasSupabase: !!supabase });
      return;
    }

    setIsApplying(true);

    try {
      // 1. Cancel any existing active goal
      if (activeGoal && (activeGoal.status === 'ACTIVE' || activeGoal.status === 'AWAITING_DECISION')) {
        const { error: cancelErr } = await supabase
          .from('profit_goals')
          .update({ status: 'CANCELLED' })
          .eq('id', activeGoal.id);
        
        if (cancelErr) {
          console.warn("Could not cancel previous goal:", cancelErr.message);
        }
      }

      const deadline = new Date();
      if (timeframe === 'weekly') {
        deadline.setDate(deadline.getDate() + 7);
      } else {
        deadline.setMonth(deadline.getMonth() + 1);
      }

    const goalAmount = parseFloat(profitGoal);
    if (isNaN(goalAmount)) {
      if (triggerNotification) triggerNotification("Invalid profit goal amount.", "info");
      setIsApplying(false);
      return;
    }

    if (goalAmount <= capitalNum) {
      if (!window.confirm(`Your target ($${goalAmount.toLocaleString()}) is currently below or equal to your current balance ($${capitalNum.toLocaleString()}). The challenge will complete immediately. Are you sure?`)) {
        setIsApplying(false);
        return;
      }
    }
    
    // 2. Insert new goal
      const { data, error } = await supabase
        .from('profit_goals')
        .insert({
          user_id: userId,
          target_amount: goalAmount,
          start_amount: capitalNum,
          current_amount: capitalNum,
          status: 'ACTIVE',
          timeframe: timeframe,
          deadline: deadline.toISOString(),
          settings_applied: recommendation,
          notified: false
        })
        .select()
        .single();

      if (error) {
        console.error('Database Error starting challenge:', error);
        if (triggerNotification) triggerNotification(`DB Error: ${error.message}`, "info");
        setIsApplying(false);
        return;
      }

      // 3. Apply to UI/App State (Local State)
      onApplySettings({
        preferredRisk: recommendation.riskPerTrade,
        maxDailyLoss: recommendation.maxDailyLoss,
        riskReward: recommendation.minRR
      });

      if (data) {
        setActiveGoal(data);
        setApplied(true);
        if (triggerNotification) triggerNotification("Performance Challenge Started!", "success");
        
        setTimeout(() => {
          setApplied(false);
          setRecommendation(null);
          setProfitGoal('');
        }, 3000);
      }
    } catch (err: any) {
      console.error('Exception saving profit goal:', err);
      if (triggerNotification) triggerNotification(`Error: ${err.message || 'Unknown error'}`, "info");
    } finally {
      setIsApplying(false);
    }
  };

  const handleCancelGoal = async () => {
    if (!activeGoal || !supabase) return;
    if (!window.confirm('Are you sure you want to cancel your current profit goal?')) return;

    try {
      await supabase
        .from('profit_goals')
        .update({ status: 'CANCELLED' })
        .eq('id', activeGoal.id);
      setActiveGoal(null);
    } catch (err) {
      console.error('Error cancelling goal:', err);
    }
  };

  const handleExtendTime = async () => {
    if (!activeGoal || !supabase) return;
    setIsApplying(true);
    try {
      const newDeadline = new Date(activeGoal.deadline);
      if (activeGoal.timeframe === 'weekly') {
        newDeadline.setDate(newDeadline.getDate() + 7);
      } else {
        newDeadline.setMonth(newDeadline.getMonth() + 1);
      }

      const { data, error } = await supabase
        .from('profit_goals')
        .update({ 
          status: 'ACTIVE', 
          deadline: newDeadline.toISOString(),
          notified_expiry: false 
        })
        .eq('id', activeGoal.id)
        .select()
        .single();

      if (error) throw error;
      setActiveGoal(data);
      if (triggerNotification) triggerNotification("Deadline extended! Trading resumed.", "success");
    } catch (err: any) {
      console.error('Error extending deadline:', err);
      if (triggerNotification) triggerNotification(`Error: ${err.message}`, "info");
    } finally {
      setIsApplying(false);
    }
  };

  const handleSkipChallenge = async () => {
    if (!activeGoal || !supabase) return;
    if (!window.confirm('Are you sure you want to skip this challenge? It will be marked as CANCELLED.')) return;
    
    setIsApplying(true);
    try {
      const { error } = await supabase
        .from('profit_goals')
        .update({ status: 'CANCELLED' })
        .eq('id', activeGoal.id);

      if (error) throw error;
      setActiveGoal(null);
      if (triggerNotification) triggerNotification("Challenge skipped.", "info");
    } catch (err: any) {
      console.error('Error skipping challenge:', err);
      if (triggerNotification) triggerNotification(`Error: ${err.message}`, "info");
    } finally {
      setIsApplying(false);
    }
  };

  const checkTableExists = async () => {
    try {
      const { error } = await supabase.from('profit_goals').select('count', { count: 'exact', head: true });
      if (error) {
        if (error.code === 'PGRST116' || error.message?.includes('does not exist')) {
          if (triggerNotification) triggerNotification("Database table 'profit_goals' is missing. Please run the migration.", "info");
        } else {
          if (triggerNotification) triggerNotification(`DB Connection Error: ${error.message}`, "info");
        }
      } else {
        if (triggerNotification) triggerNotification("Database connection healthy. Table ready.", "success");
      }
    } catch (err: any) {
      if (triggerNotification) triggerNotification(`Connection Check Failed: ${err.message}`, "info");
    }
  };

  if (isLoading) {
    return (
      <div className="p-12 rounded-3xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/50 dark:bg-[#0c0c0e]/40 flex items-center justify-center">
        <RefreshCw className="w-5 h-5 text-zinc-400 animate-spin" />
      </div>
    );
  }

  // If a goal is active or recently completed, show the status view
  if (activeGoal) {
    const totalTarget = activeGoal.target_amount - activeGoal.start_amount;
    const currentProfit = activeGoal.current_amount - activeGoal.start_amount;
    const progressPercent = Math.max(0, Math.min(100, (currentProfit / totalTarget) * 100));
    const isAhead = currentProfit > 0;
    
    if (activeGoal.status === 'COMPLETED') {
      return (
        <div className="p-8 rounded-3xl border border-emerald-500/30 bg-emerald-50 dark:bg-emerald-500/10 text-center space-y-4 shadow-tint-profit fade-group animate-fade-in">
          <div className="w-16 h-16 rounded-full bg-emerald-500 flex items-center justify-center mx-auto shadow-tint-profit">
            <Trophy className="w-8 h-8 text-white" />
          </div>
          <div className="space-y-2">
            <h3 className="text-xl font-bold text-zinc-900 dark:text-white">Confirmed: Goal Achieved</h3>
            <p className="text-sm text-zinc-600 dark:text-zinc-400">
              Congratulations! You&apos;ve reached your target of <span className="font-bold font-mono text-emerald-600 dark:text-emerald-400">${activeGoal.target_amount.toLocaleString()}</span>.
            </p>
          </div>
          <button 
            onClick={handleDismissGoal}
            className="px-8 py-3 rounded-2xl bg-zinc-950 dark:bg-white text-white dark:text-zinc-950 text-xs font-bold shadow-lg hover:scale-[1.02] active:scale-[0.98] transition-transform cursor-pointer whitespace-nowrap"
          >
            Start New Challenge
          </button>
        </div>
      );
    }

    if (activeGoal.status === 'FAILED') {
      return (
        <div className="p-8 rounded-3xl border border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 text-center space-y-4 shadow-tint-risk fade-group animate-fade-in">
          <div className="w-16 h-16 rounded-full bg-rose-500 flex items-center justify-center mx-auto shadow-tint-risk">
            <AlertCircle className="w-8 h-8 text-white" />
          </div>
          <div className="space-y-2">
            <h3 className="text-xl font-bold text-zinc-900 dark:text-white">Critical: Challenge Ended</h3>
            <p className="text-sm text-zinc-600 dark:text-zinc-400">
              The deadline for your profit goal has passed. Don&apos;t worry, every loss is a lesson. Let&apos;s analyze and try again.
            </p>
          </div>
          <button 
            onClick={handleDismissGoal}
            className="px-8 py-3 rounded-2xl bg-zinc-950 dark:bg-white text-white dark:text-zinc-950 text-xs font-bold shadow-lg hover:scale-[1.02] active:scale-[0.98] transition-transform cursor-pointer whitespace-nowrap"
          >
            Analyze &amp; Re-configure
          </button>
        </div>
      );
    }

    if (activeGoal.status === 'AWAITING_DECISION') {
      return (
        <div className="p-8 rounded-3xl border border-amber-500/30 bg-amber-50 dark:bg-amber-500/10 text-center space-y-4 shadow-tint-caution fade-group animate-fade-in">
          <div className="w-16 h-16 rounded-full bg-amber-500 flex items-center justify-center mx-auto shadow-tint-caution">
            <ShieldAlert className="w-8 h-8 text-white" />
          </div>
          <div className="space-y-2">
            <h3 className="text-xl font-bold text-zinc-900 dark:text-white">Warning: Deadline Reached</h3>
            <p className="text-sm text-zinc-600 dark:text-zinc-400">
              Your target hasn&apos;t been met yet and trading is paused. Extend the timeframe or skip this challenge.
            </p>
          </div>
          <div className="flex flex-wrap gap-3 justify-center">
            <button 
              onClick={handleExtendTime}
              disabled={isApplying}
              className="px-6 py-2.5 rounded-xl bg-zinc-950 dark:bg-white text-white dark:text-zinc-950 text-xs font-bold shadow-lg hover:scale-[1.02] active:scale-[0.98] transition-transform disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              Extend (+1 {activeGoal.timeframe === 'weekly' ? 'Week' : 'Month'})
            </button>
            <button 
              onClick={handleSkipChallenge}
              disabled={isApplying}
              className="px-6 py-2.5 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-zinc-600 dark:text-zinc-400 text-xs font-bold shadow-sm hover:bg-zinc-50 dark:hover:bg-zinc-800 transition-colors disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              Skip Challenge
            </button>
          </div>
        </div>
      );
    }

    return (
      <div className="p-6 rounded-3xl border border-sky-500/20 bg-sky-50/30 dark:bg-sky-500/5 space-y-6 shadow-tint-accent fade-group animate-fade-in">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-2xl bg-sky-500 flex items-center justify-center shadow-tint-accent shrink-0">
              <Trophy className="w-5 h-5 text-white" />
            </div>
            <div className="space-y-0.5 min-w-0">
              <h3 className="text-sm font-bold text-zinc-950 dark:text-white uppercase tracking-tight">Active Profit Challenge</h3>
              <p className="text-[11px] font-mono text-zinc-500 truncate">Target ${activeGoal.target_amount.toLocaleString()} · By {new Date(activeGoal.deadline).toLocaleDateString()}</p>
            </div>
          </div>
          <button 
            onClick={handleCancelGoal}
            className="p-2 text-zinc-400 hover:text-rose-500 transition-colors cursor-pointer shrink-0"
            title="Cancel Goal"
            aria-label="Cancel Profit Goal"
          >
            <XCircle className="w-4 h-4" />
          </button>
        </div>

        <div className="space-y-3">
          <div className="flex items-end justify-between">
            <div className="space-y-1">
              <span className="text-[10px] font-bold text-zinc-400 uppercase tracking-widest">Progress</span>
              <div className="flex items-baseline gap-1.5">
                <span className={`text-2xl font-bold font-mono ${isAhead ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
                  {isAhead ? '+' : ''}${currentProfit.toFixed(2)}
                </span>
                <span className="text-xs font-mono text-zinc-500 font-medium">/ ${totalTarget.toLocaleString()} goal</span>
              </div>
            </div>
            <div className="text-right">
              <span className="text-xs font-bold font-mono text-sky-600 dark:text-sky-400">{progressPercent.toFixed(1)}%</span>
            </div>
          </div>

          <div className="w-full bg-zinc-200 dark:bg-zinc-800 h-3 rounded-full overflow-hidden">
            <div 
              className={`h-full transition-[width] duration-700 ease-out ${isAhead ? 'bg-sky-500 shadow-tint-accent' : 'bg-rose-500'}`}
              style={{ width: `${progressPercent}%` }}
            />
          </div>

          <div className="grid grid-cols-2 rounded-2xl bg-white/60 dark:bg-zinc-950/40 border border-zinc-200/60 dark:border-zinc-800/60 divide-x divide-zinc-200/60 dark:divide-zinc-800/60">
            <div className="p-3">
              <p className="text-[10px] font-bold text-zinc-400 uppercase mb-1">Time Remaining</p>
              <p className="text-xs font-bold font-mono text-zinc-900 dark:text-white">
                {Math.ceil((new Date(activeGoal.deadline).getTime() - Date.now()) / (1000 * 60 * 60 * 24))} Days
              </p>
            </div>
            <div className="p-3">
              <p className="text-[10px] font-bold text-zinc-400 uppercase mb-1">Status</p>
              <div className="flex items-center gap-1.5">
                <div className="w-1.5 h-1.5 rounded-full bg-sky-500 animate-pulse" />
                <p className="text-xs font-bold text-sky-600 dark:text-sky-400 uppercase">Tracking</p>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="p-6 rounded-3xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/50 dark:bg-[#0c0c0e]/40 space-y-6 shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-1">
          <h3 className="text-base font-bold text-zinc-950 dark:text-white flex items-center gap-2">
            <BrainCircuit className="w-5 h-5 text-sky-500 shrink-0" />
            <span>AI Profit Goal Optimizer</span>
          </h3>
          <p className="text-xs text-zinc-500">Set a target. The AI handles the math and tracks your progress.</p>
        </div>
        <div className="flex items-center gap-3">
          {isAdmin && (
            <button 
              onClick={checkTableExists}
              className="text-[9px] font-bold text-zinc-400 hover:text-zinc-600 transition-colors uppercase tracking-widest cursor-pointer whitespace-nowrap"
            >
              DB Status
            </button>
          )}
          <div className="px-2.5 py-1 rounded-full bg-sky-500/10 border border-sky-500/20 text-[10px] font-bold text-sky-600 dark:text-sky-400 uppercase tracking-wider whitespace-nowrap">
            Performance Challenge
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <div className="space-y-4">
          <div className="space-y-2">
            <label className="text-[11px] font-bold uppercase tracking-wider text-zinc-500">Target Account Balance (Goal)</label>
            <div className="relative rounded-2xl border border-zinc-200 dark:border-zinc-800 overflow-hidden bg-white dark:bg-zinc-950/60 focus-within:border-sky-500 dark:focus-within:border-sky-500 shadow-sm transition-colors">
              <span className="absolute left-4 top-1/2 -translate-y-1/2 text-sm font-bold text-zinc-400">$</span>
              <input
                type="number"
                value={profitGoal}
                onChange={(e) => setProfitGoal(e.target.value)}
                placeholder={`e.g. ${(capitalNum + 500).toLocaleString()}`}
                className="w-full bg-transparent border-0 py-3 pl-8 pr-4 text-sm font-bold font-mono text-zinc-900 dark:text-white focus:outline-none focus:ring-0"
              />
            </div>
            <p className="text-[10px] font-mono text-zinc-400">Current Balance: ${capitalNum.toLocaleString()}</p>
          </div>

          <div className="space-y-2">
            <label className="text-[11px] font-bold uppercase tracking-wider text-zinc-500">Target Timeframe</label>
            <div className="flex gap-2">
              {(['weekly', 'monthly'] as const).map((t) => (
                <button
                  key={t}
                  onClick={() => setTimeframe(t)}
                  className={`flex-1 py-2.5 rounded-xl text-xs font-bold border transition-colors cursor-pointer whitespace-nowrap ${
                    timeframe === t
                      ? 'bg-zinc-950 dark:bg-white text-white dark:text-zinc-950 border-zinc-950 dark:border-white shadow-md'
                      : 'bg-white dark:bg-zinc-950/40 text-zinc-500 border-zinc-200 dark:border-zinc-800 hover:border-zinc-400'
                  }`}
                >
                  {t.charAt(0).toUpperCase() + t.slice(1)}
                </button>
              ))}
            </div>
          </div>

          <button
            onClick={calculateSettings}
            disabled={isCalculating || !profitGoal}
            className="w-full py-3.5 rounded-2xl bg-sky-600 hover:bg-sky-500 disabled:bg-zinc-300 dark:disabled:bg-zinc-800 text-white text-xs font-bold shadow-tint-accent transition-colors flex items-center justify-center gap-2 active:scale-[0.98] cursor-pointer whitespace-nowrap"
          >
            {isCalculating ? (
              <RefreshCw className="w-4 h-4 animate-spin shrink-0" />
            ) : (
              <Zap className="w-4 h-4 fill-current shrink-0" />
            )}
            <span>{isCalculating ? 'Simulating...' : 'Generate Risk Settings'}</span>
          </button>
        </div>

        <div className="relative">
          {!recommendation ? (
            <div className="h-full flex flex-col items-center justify-center text-center p-6 border-2 border-dashed border-zinc-200 dark:border-zinc-800 rounded-3xl space-y-3">
              <div className="w-12 h-12 rounded-full bg-zinc-100 dark:bg-zinc-900 flex items-center justify-center">
                <Target className="w-6 h-6 text-zinc-300" />
              </div>
              <div className="space-y-1">
                <p className="text-xs font-bold text-zinc-400">Challenge Ready</p>
                <p className="text-[10px] text-zinc-500 max-w-[180px]">Input your target to see AI-optimized risk configurations.</p>
              </div>
            </div>
          ) : (
            <div className="h-full p-5 rounded-3xl bg-white dark:bg-zinc-900 border border-sky-500/30 shadow-tint-accent space-y-5 fade-group animate-fade-in">
              <div className="flex items-center gap-2 text-sky-600 dark:text-sky-400">
                <TrendingUp className="w-4 h-4 shrink-0" />
                <span className="text-[11px] font-bold uppercase tracking-wider">AI Challenge Configuration</span>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-1">
                  <p className="text-[10px] font-bold text-zinc-400 uppercase">Risk / Trade</p>
                  <p className="text-lg font-bold font-mono text-zinc-900 dark:text-white">{recommendation.riskPerTrade}</p>
                </div>
                <div className="space-y-1 text-right">
                  <p className="text-[10px] font-bold text-zinc-400 uppercase">Max Daily Loss</p>
                  <p className="text-lg font-bold font-mono text-rose-500">${recommendation.maxDailyLoss}</p>
                </div>
                <div className="space-y-1">
                  <p className="text-[10px] font-bold text-zinc-400 uppercase">Min RR Ratio</p>
                  <p className="text-lg font-bold font-mono text-emerald-500">{recommendation.minRR}</p>
                </div>
                <div className="space-y-1 text-right">
                  <p className="text-[10px] font-bold text-zinc-400 uppercase">Est. Win Rate</p>
                  <p className="text-lg font-bold font-mono text-zinc-900 dark:text-white">{recommendation.expectedWinRate}%</p>
                </div>
              </div>

              <div className="pt-3 border-t border-zinc-100 dark:border-zinc-800">
                <div className="flex items-center justify-between text-[10px] text-zinc-500 mb-4">
                  <span>Probability of success</span>
                  <span className="font-bold text-emerald-500">HIGH</span>
                </div>
                
                <button
                  onClick={handleApply}
                  disabled={isApplying || applied}
                  className={`w-full py-2.5 rounded-xl text-[11px] font-bold transition-colors flex items-center justify-center gap-2 cursor-pointer whitespace-nowrap ${
                    applied
                      ? 'bg-emerald-500 text-white shadow-tint-profit'
                      : 'bg-zinc-950 dark:bg-white text-white dark:text-zinc-950 hover:bg-zinc-800 disabled:opacity-50 disabled:cursor-not-allowed'
                  }`}
                >
                  {isApplying ? (
                    <RefreshCw className="w-3.5 h-3.5 animate-spin shrink-0" />
                  ) : applied ? (
                    <>
                      <Check className="w-3.5 h-3.5 stroke-[3] shrink-0" />
                      <span>Challenge Started!</span>
                    </>
                  ) : (
                    <>
                      <span>Start Challenge</span>
                      <ArrowRight className="w-3.5 h-3.5 shrink-0" />
                    </>
                  )}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

const RefreshCw = ({ className }: { className?: string }) => (
  <svg 
    xmlns="http://www.w3.org/2000/svg" 
    width="24" 
    height="24" 
    viewBox="0 0 24 24" 
    fill="none" 
    stroke="currentColor" 
    strokeWidth="2" 
    strokeLinecap="round" 
    strokeLinejoin="round" 
    className={className}
  >
    <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
    <path d="M21 3v5h-5" />
    <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
    <path d="M3 21v-5h5" />
  </svg>
);

export default ProfitGoalOptimizer;
