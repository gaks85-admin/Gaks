-- supabase_schema.sql
-- Production-ready Supabase database schema for Gaks AI profiles and user trading data

-- Create the profiles table
CREATE TABLE IF NOT EXISTS public.profiles (
  id UUID REFERENCES auth.users ON DELETE CASCADE PRIMARY KEY,
  full_name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  avatar_url TEXT,
  subscription_plan TEXT NOT NULL DEFAULT 'Free',
  telegram_connected BOOLEAN NOT NULL DEFAULT false,
  role TEXT NOT NULL DEFAULT 'user',
  gemini_status TEXT DEFAULT 'READY',
  gemini_last_error TEXT NULL,
  gemini_last_checked TIMESTAMPTZ NULL,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

-- Enable Row Level Security (RLS) for profiles
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;

-- Create Policies for profiles
CREATE POLICY "Users can read own profile" 
  ON public.profiles 
  FOR SELECT 
  USING (auth.uid() = id);

CREATE POLICY "Users can update own profile" 
  ON public.profiles 
  FOR UPDATE 
  USING (auth.uid() = id);

-- Create the trading_preferences table (Strategy Playbook)
CREATE TABLE IF NOT EXISTS public.trading_preferences (
  user_id UUID REFERENCES auth.users ON DELETE CASCADE PRIMARY KEY,
  strategy_text TEXT NOT NULL DEFAULT '• Entry conditions
• Confirmation indicators
• Exit & stop-loss logic
• Risk management rules',
  strategy_summary TEXT NULL,
  capital TEXT DEFAULT '$1,000',
  custom_capital TEXT DEFAULT '',
  preferred_risk TEXT DEFAULT '1%',
  risk_reward TEXT DEFAULT '1:2',
  account_type TEXT DEFAULT 'personal',
  news_restriction_enabled BOOLEAN DEFAULT false NOT NULL,
  news_buffer_before_minutes INTEGER DEFAULT 30 NOT NULL CHECK (news_buffer_before_minutes >= 0 AND news_buffer_before_minutes <= 1440),
  news_buffer_after_minutes INTEGER DEFAULT 30 NOT NULL CHECK (news_buffer_after_minutes >= 0 AND news_buffer_after_minutes <= 1440),
  high_spread_protection_enabled BOOLEAN DEFAULT false NOT NULL,
  max_spread_pips NUMERIC(10, 4) DEFAULT 2.0 NOT NULL CHECK (max_spread_pips > 0 AND max_spread_pips <= 10000),
  symbol_spread_limits JSONB DEFAULT '{}'::jsonb NOT NULL CHECK (jsonb_typeof(symbol_spread_limits) = 'object'),
  preferred_sessions TEXT[] DEFAULT ARRAY['London', 'New York', 'Tokyo']::TEXT[],
  preferred_timeframes TEXT[] DEFAULT ARRAY['M15', 'H1']::TEXT[],
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

-- Ensure strategy_summary and high spread protection columns exist on existing tables
ALTER TABLE public.trading_preferences ADD COLUMN IF NOT EXISTS strategy_summary TEXT;
ALTER TABLE public.trading_preferences ADD COLUMN IF NOT EXISTS high_spread_protection_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.trading_preferences ADD COLUMN IF NOT EXISTS max_spread_pips NUMERIC(10, 4) NOT NULL DEFAULT 2.0;
ALTER TABLE public.trading_preferences ADD COLUMN IF NOT EXISTS symbol_spread_limits JSONB NOT NULL DEFAULT '{}'::jsonb;

-- Enable Row Level Security (RLS) for trading_preferences
ALTER TABLE public.trading_preferences ENABLE ROW LEVEL SECURITY;

-- Create Policies for trading_preferences
CREATE POLICY "Users can read own trading preferences"
  ON public.trading_preferences
  FOR SELECT
  USING (auth.uid() = user_id);

CREATE POLICY "Users can insert own trading preferences"
  ON public.trading_preferences
  FOR INSERT
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY "Users can update own trading preferences"
  ON public.trading_preferences
  FOR UPDATE
  USING (auth.uid() = user_id);

-- Create the watchlist_items table
CREATE TABLE IF NOT EXISTS public.watchlist_items (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id UUID REFERENCES auth.users ON DELETE CASCADE NOT NULL,
  symbol TEXT NOT NULL,
  name TEXT NOT NULL,
  price NUMERIC NOT NULL,
  change NUMERIC NOT NULL,
  spread NUMERIC NOT NULL,
  volatility TEXT NOT NULL,
  confidence INTEGER NOT NULL,
  direction TEXT NOT NULL,
  history NUMERIC[] NOT NULL,
  timeframe TEXT NOT NULL DEFAULT 'H1',
  created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL,
  UNIQUE (user_id, symbol)
);

-- Enable Row Level Security (RLS) for watchlist_items
ALTER TABLE public.watchlist_items ENABLE ROW LEVEL SECURITY;

-- Create Policies for watchlist_items
CREATE POLICY "Users can read own watchlist items"
  ON public.watchlist_items
  FOR SELECT
  USING (auth.uid() = user_id);

CREATE POLICY "Users can insert own watchlist items"
  ON public.watchlist_items
  FOR INSERT
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY "Users can update own watchlist items"
  ON public.watchlist_items
  FOR UPDATE
  USING (auth.uid() = user_id);

CREATE POLICY "Users can delete own watchlist items"
  ON public.watchlist_items
  FOR DELETE
  USING (auth.uid() = user_id);

-- Trigger to automatically create a profile and default trading preferences record when a new user signs up via auth.users
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER AS $$
BEGIN
  -- Insert user profile
  INSERT INTO public.profiles (id, full_name, email, avatar_url, subscription_plan, telegram_connected)
  VALUES (
    NEW.id,
    COALESCE(NEW.raw_user_meta_data->>'full_name', NEW.email),
    NEW.email,
    NEW.raw_user_meta_data->>'avatar_url',
    'Free',
    false
  );

  -- Insert default trading preferences
  INSERT INTO public.trading_preferences (user_id)
  VALUES (NEW.id);

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- Trigger execution
CREATE OR REPLACE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

-- Create the user_api_keys table
CREATE TABLE IF NOT EXISTS public.user_api_keys (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id UUID REFERENCES auth.users ON DELETE CASCADE NOT NULL,
  provider TEXT NOT NULL,
  api_key TEXT NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL,
  UNIQUE (user_id, provider)
);

-- Enable Row Level Security (RLS) for user_api_keys
ALTER TABLE public.user_api_keys ENABLE ROW LEVEL SECURITY;

-- Create Policies for user_api_keys
CREATE POLICY "Users can read own API keys"
  ON public.user_api_keys
  FOR SELECT
  USING (auth.uid() = user_id);

CREATE POLICY "Users can insert own API keys"
  ON public.user_api_keys
  FOR INSERT
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY "Users can update own API keys"
  ON public.user_api_keys
  FOR UPDATE
  USING (auth.uid() = user_id);

CREATE POLICY "Users can delete own API keys"
  ON public.user_api_keys
  FOR DELETE
  USING (auth.uid() = user_id);


-- =========================================================================
-- TELEGRAM CONNECTIONS FEATURE MIGRATION
-- =========================================================================

-- Create the telegram_connections table
-- Designed to store secure linking tokens and status details for the Gaks AI Telegram Bot
CREATE TABLE IF NOT EXISTS public.telegram_connections (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id UUID REFERENCES auth.users ON DELETE CASCADE NOT NULL UNIQUE,
  telegram_chat_id TEXT,
  telegram_user_id TEXT,
  telegram_username TEXT,
  connection_token TEXT NOT NULL UNIQUE,
  connected BOOLEAN NOT NULL DEFAULT FALSE,
  connected_at TIMESTAMP WITH TIME ZONE,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW() NOT NULL,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW() NOT NULL
);

-- Comments explaining columns for database administrators
COMMENT ON TABLE public.telegram_connections IS 'Stores deep link tokens and active chat mappings for the Gaks AI Telegram alerting engine.';
COMMENT ON COLUMN public.telegram_connections.user_id IS 'References the primary authenticated user; restricted to one row per user.';
COMMENT ON COLUMN public.telegram_connections.connection_token IS 'Secure random hex string generated via Web Crypto API for deep link authorization.';

-- Enable Row Level Security (RLS) for telegram_connections
ALTER TABLE public.telegram_connections ENABLE ROW LEVEL SECURITY;

-- Create Policies for telegram_connections
-- Ensures that users can only interact with their own link mappings
CREATE POLICY "Users can read own telegram connections"
  ON public.telegram_connections
  FOR SELECT
  USING (auth.uid() = user_id);

CREATE POLICY "Users can insert own telegram connections"
  ON public.telegram_connections
  FOR INSERT
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY "Users can update own telegram connections"
  ON public.telegram_connections
  FOR UPDATE
  USING (auth.uid() = user_id);

CREATE POLICY "Users can delete own telegram connections"
  ON public.telegram_connections
  FOR DELETE
  USING (auth.uid() = user_id);

CREATE POLICY "Service role full access on telegram_connections"
  ON public.telegram_connections
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- Create performance indexes for lookup optimizations
CREATE INDEX IF NOT EXISTS idx_telegram_connections_user_id ON public.telegram_connections(user_id);
CREATE INDEX IF NOT EXISTS idx_telegram_connections_token ON public.telegram_connections(connection_token);

-- Reusable trigger function to automatically update the updated_at timestamp
CREATE OR REPLACE FUNCTION public.handle_telegram_connections_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Apply trigger to telegram_connections table
CREATE OR REPLACE TRIGGER update_telegram_connections_modtime
  BEFORE UPDATE ON public.telegram_connections
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_telegram_connections_updated_at();

-- Create the signals table
CREATE TABLE IF NOT EXISTS public.signals (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL,
  pair TEXT NOT NULL,
  signal_type TEXT NOT NULL,
  confidence INTEGER NOT NULL,
  delivery_status TEXT NOT NULL,
  timestamp TIMESTAMP WITH TIME ZONE DEFAULT NOW() NOT NULL
);

-- Enable RLS for signals
ALTER TABLE public.signals ENABLE ROW LEVEL SECURITY;

-- Create Policies for signals
CREATE POLICY select_own_signals ON public.signals
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

-- Create Policy for admin lookup of all signals
CREATE POLICY admin_select_signals ON public.signals
  FOR SELECT
  TO authenticated
  USING (auth.email() = 'gaks6535@gmail.com');


-- =========================================================================
-- MARKET WATCHER ENGINE ACTIVATION SCHEMA
-- =========================================================================

-- Create the market_watchers table to track validation status and timestamps
CREATE TABLE IF NOT EXISTS public.market_watchers (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id UUID REFERENCES auth.users ON DELETE CASCADE NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'inactive',
  activated_at TIMESTAMP WITH TIME ZONE,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW() NOT NULL,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW() NOT NULL
);

-- Enable Row Level Security (RLS) for market_watchers
ALTER TABLE public.market_watchers ENABLE ROW LEVEL SECURITY;

-- Create Policies for market_watchers
CREATE POLICY "Users can read own market watchers"
  ON public.market_watchers
  FOR SELECT
  USING (auth.uid() = user_id);

CREATE POLICY "Users can insert own market watchers"
  ON public.market_watchers
  FOR INSERT
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY "Users can update own market watchers"
  ON public.market_watchers
  FOR UPDATE
  USING (auth.uid() = user_id);

CREATE POLICY "Users can delete own market watchers"
  ON public.market_watchers
  FOR DELETE
  USING (auth.uid() = user_id);

CREATE POLICY "Service role full access on market_watchers"
  ON public.market_watchers
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);


-- =========================================================================
-- STRATEGIES TABLE DEFINITION
-- =========================================================================

-- Create the strategies table to store custom and default user strategies
CREATE TABLE IF NOT EXISTS public.strategies (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  text TEXT NOT NULL,
  is_default BOOLEAN DEFAULT false NOT NULL,
  parsed_strategy JSONB,
  created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT NOW() NOT NULL
);

-- Enable RLS for strategies
ALTER TABLE public.strategies ENABLE ROW LEVEL SECURITY;

-- Create Policies for strategies
CREATE POLICY select_all_strategies ON public.strategies
  FOR SELECT
  TO authenticated
  USING (true);

CREATE POLICY insert_own_strategies ON public.strategies
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY update_own_strategies ON public.strategies
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY delete_own_strategies ON public.strategies
  FOR DELETE
  TO authenticated
  USING (auth.uid() = user_id);

-- Insert global default strategy
INSERT INTO public.strategies (id, name, text, is_default)
VALUES (
  '00000000-0000-0000-0000-000000000000',
  'Gaks AI Default Strategy',
  '# Gaks AI Default Strategy

## 1. Overview
This is the default, institutional-grade multi-timeframe strategy designed for capturing consistent intraday trends in liquid assets (Forex, major Indices, and BTC). It relies on price action structures, key liquidity zones, and volume confirmation to filter out noise.

## 2. Core Methodology & Rules
- **Timeframe Alignment**: Primary analysis on the 1-Hour (H1) chart for structural trend direction, refined on the 15-Minute (M15) chart for precise execution triggers.
- **Support & Resistance / Liquidity**: Identify major daily/weekly highs, lows, and key order blocks. Signals are only generated when price tests these key institutional zones.
- **Momentum & Volume Confirmation**: A trade entry requires a strong candlestick rejection pattern (pin bar, engulfing) accompanied by volume expansion or a clear breakout of local structure (Break of Structure - BOS).
- **Trend Following**: Always prioritize trading in the direction of the dominant H1 market trend. Counter-trend setups require exceptional rejection patterns at critical daily boundaries.

## 3. Risk & Money Management (Strict 1% Rule)
- **Risk Per Trade**: Maximum of 1.0% of total account capital per trade setup.
- **Risk-to-Reward Ratio (R:R)**: Minimum target of 1:2. Trailing stops may be employed to secure profits once the first target (1:1) is achieved.
- **Stop Loss Placement**: Always placed structurally beyond the swing high/low of the trigger candlestick or key institutional zone boundary.
- **Daily Drawdown Cap**: If a user experiences 3 consecutive losses in a 24-hour cycle, trading must halt for that day to preserve capital and prevent emotional over-trading.',
  true
)
ON CONFLICT (id) DO NOTHING;

-- =========================================================================
-- WATCHERS TABLE MIGRATION
-- =========================================================================

-- Create the watchers table representing each user's AI Market Watcher
CREATE TABLE IF NOT EXISTS public.watchers (
  -- Unique identifier for the watcher
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  
  -- Reference to the owning user in Supabase auth
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL,
  
  -- The current operational status of the watcher (must be active, paused, or stopped)
  status TEXT DEFAULT 'stopped' NOT NULL CONSTRAINT chk_watcher_status CHECK (status IN ('active', 'paused', 'stopped')),
  
  -- Optional reference to the active strategy playbook
  strategy_id UUID DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL REFERENCES public.strategies(id),
  
  -- Telegram chat identifier for push notifications
  telegram_chat_id TEXT,
  
  -- Capital sizing under management
  account_size NUMERIC,
  
  -- Risk percentage per trade (e.g., 1.0 for 1%)
  risk_percentage NUMERIC,
  
  -- The single selected trading pair to monitor
  selected_pair TEXT,
  
  -- The selected timeframe for analysis
  selected_timeframe TEXT,
  
  -- Selected Gemini model for scanning and analysis
  gemini_model TEXT,
  
  -- Frequency of scanning intervals in minutes
  scan_interval_minutes INTEGER DEFAULT 5 NOT NULL,
  
  -- Timestamps for monitoring operations
  last_scan_at TIMESTAMPTZ,
  started_at TIMESTAMPTZ,
  stopped_at TIMESTAMPTZ,

  -- Stateful trade lifecycle tracking
  trade_status TEXT DEFAULT 'WAITING',
  entry_price NUMERIC,
  stop_loss NUMERIC,
  take_profit NUMERIC,
  direction TEXT,
  opened_at TIMESTAMPTZ,
  closed_at TIMESTAMPTZ,
  cooldown_until TIMESTAMPTZ,
  signal_message_id TEXT,

  -- Stateful Zone Markout & Tap Confirmation
  zone_data JSONB DEFAULT NULL,
  zone_status TEXT DEFAULT 'NO_ZONE',
  zone_high NUMERIC DEFAULT NULL,
  zone_low NUMERIC DEFAULT NULL,
  zone_type TEXT DEFAULT NULL,
  zone_invalidation_level NUMERIC DEFAULT NULL,
  zone_marked_at TIMESTAMPTZ DEFAULT NULL,
  zone_tapped_at TIMESTAMPTZ DEFAULT NULL,

  -- Gemini Quota & Health Status tracking
  gemini_status TEXT DEFAULT 'READY',
  next_gemini_retry_at TIMESTAMPTZ,
  last_gemini_error TEXT,
  quota_notification_sent BOOLEAN DEFAULT false,
  resume_notification_sent BOOLEAN DEFAULT false,
  
  -- Auditing and metadata timestamps
  created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT NOW() NOT NULL,

  -- Unique constraint per user per pair
  CONSTRAINT unique_user_pair UNIQUE (user_id, selected_pair)
);

-- Ensure zone columns exist on existing databases
ALTER TABLE public.watchers ADD COLUMN IF NOT EXISTS zone_data JSONB DEFAULT NULL;
ALTER TABLE public.watchers ADD COLUMN IF NOT EXISTS zone_status TEXT DEFAULT 'NO_ZONE';
ALTER TABLE public.watchers ADD COLUMN IF NOT EXISTS zone_high NUMERIC DEFAULT NULL;
ALTER TABLE public.watchers ADD COLUMN IF NOT EXISTS zone_low NUMERIC DEFAULT NULL;
ALTER TABLE public.watchers ADD COLUMN IF NOT EXISTS zone_type TEXT DEFAULT NULL;
ALTER TABLE public.watchers ADD COLUMN IF NOT EXISTS zone_invalidation_level NUMERIC DEFAULT NULL;
ALTER TABLE public.watchers ADD COLUMN IF NOT EXISTS zone_marked_at TIMESTAMPTZ DEFAULT NULL;
ALTER TABLE public.watchers ADD COLUMN IF NOT EXISTS zone_tapped_at TIMESTAMPTZ DEFAULT NULL;

-- Enable Row Level Security (RLS) to protect user data privacy
ALTER TABLE public.watchers ENABLE ROW LEVEL SECURITY;

-- Policy to allow authenticated users to view only their own watcher record
CREATE POLICY select_own_watcher ON public.watchers
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

-- Policy to allow authenticated users to register their own watcher record
CREATE POLICY insert_own_watcher ON public.watchers
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = user_id);

-- Policy to allow authenticated users to modify their own watcher record
CREATE POLICY update_own_watcher ON public.watchers
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

-- Policy to allow authenticated users to delete their own watcher record
CREATE POLICY delete_own_watcher ON public.watchers
  FOR DELETE
  TO authenticated
  USING (auth.uid() = user_id);

CREATE POLICY "Admin can select all watchers" ON public.watchers
  FOR SELECT
  TO authenticated
  USING (public.is_admin());

CREATE POLICY "Admin can update all watchers" ON public.watchers
  FOR UPDATE
  TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

CREATE POLICY "Service role full access on watchers" ON public.watchers
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- Performance optimization indexes for standard lookup queries
CREATE INDEX IF NOT EXISTS idx_watchers_user_id ON public.watchers(user_id);
CREATE INDEX IF NOT EXISTS idx_watchers_status ON public.watchers(status);

-- Automatic update trigger for tracking the updated_at timestamp
CREATE OR REPLACE FUNCTION public.handle_watchers_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER update_watchers_modtime
  BEFORE UPDATE ON public.watchers
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_watchers_updated_at();

-- SQL Comment descriptions for schema and administration documentation
COMMENT ON TABLE public.watchers IS 'Represents each user''s custom Gaks AI Market Watcher service configuration and operational status.';
COMMENT ON COLUMN public.watchers.status IS 'Operational status restricted to active, paused, or stopped.';
COMMENT ON COLUMN public.watchers.user_id IS 'User reference with foreign key to auth.users, supporting multiple watchers per admin user.';

-- =========================================================================
-- NOTIFICATION LOGS FEATURE SCHEMA
-- =========================================================================

CREATE TABLE IF NOT EXISTS public.notification_logs (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  type TEXT NOT NULL,
  status TEXT NOT NULL,
  reason TEXT,
  timestamp TIMESTAMPTZ DEFAULT NOW() NOT NULL
);

-- Enable Row Level Security
ALTER TABLE public.notification_logs ENABLE ROW LEVEL SECURITY;

-- Create Policies for notification_logs
CREATE POLICY "Admin can read notification_logs"
  ON public.notification_logs
  FOR SELECT
  TO authenticated
  USING (public.is_admin());

CREATE POLICY "Service role full access on notification_logs"
  ON public.notification_logs
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

COMMENT ON TABLE public.notification_logs IS 'Tracks simulated test alerts and system delivery pipeline telemetry for monitoring.';


-- =========================================================================
-- EXPLAINABILITY & ANALYTICS ENGINE SCHEMA (watcher_evaluations)
-- =========================================================================

CREATE TABLE IF NOT EXISTS public.watcher_evaluations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    watcher_id UUID NOT NULL REFERENCES public.watchers(id) ON DELETE CASCADE,
    pair TEXT,
    timeframe TEXT,
    strategy_mode TEXT,
    decision_score NUMERIC,
    matched_weight NUMERIC,
    possible_weight NUMERIC,
    recommendation TEXT,
    mandatory_rules_passed BOOLEAN,
    matched_rules JSONB,
    failed_rules JSONB,
    gemini_used BOOLEAN,
    gemini_result TEXT,
    trade_sent BOOLEAN,
    trade_reason TEXT,
    scan_duration_ms INTEGER,
    gemini_duration_ms INTEGER,
    execution_source TEXT DEFAULT 'THEORETICAL',
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Enable Row Level Security (RLS) for watcher_evaluations
ALTER TABLE public.watcher_evaluations ENABLE ROW LEVEL SECURITY;

-- Create Policies for watcher_evaluations
CREATE POLICY "Users can read own evaluations"
  ON public.watcher_evaluations
  FOR SELECT
  USING (auth.uid() = user_id);

CREATE POLICY "Users can insert own evaluations"
  ON public.watcher_evaluations
  FOR INSERT
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY "Users can update own evaluations"
  ON public.watcher_evaluations
  FOR UPDATE
  USING (auth.uid() = user_id);

CREATE POLICY "Users can delete own evaluations"
  ON public.watcher_evaluations
  FOR DELETE
  USING (auth.uid() = user_id);

CREATE POLICY "Admin can select all evaluations"
  ON public.watcher_evaluations
  FOR SELECT
  TO authenticated
  USING (public.is_admin());

CREATE POLICY "Service role full access on watcher_evaluations"
  ON public.watcher_evaluations
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- Indexes for performance optimization on analytics queries
CREATE INDEX IF NOT EXISTS idx_watcher_eval_user_id ON public.watcher_evaluations(user_id);
CREATE INDEX IF NOT EXISTS idx_watcher_eval_watcher_id ON public.watcher_evaluations(watcher_id);
CREATE INDEX IF NOT EXISTS idx_watcher_eval_created_at ON public.watcher_evaluations(created_at);
CREATE INDEX IF NOT EXISTS idx_watcher_eval_recommendation ON public.watcher_evaluations(recommendation);

COMMENT ON TABLE public.watcher_evaluations IS 'Stores complete market evaluation logs and analytics trace metrics generated by the Gaks AI Market Watcher pipeline.';
COMMENT ON COLUMN public.watcher_evaluations.watcher_id IS 'References the specific Gaks AI Market Watcher service configuration that triggered the scan.';
COMMENT ON COLUMN public.watcher_evaluations.decision_score IS 'Normalised compliance score calculated by the Weighted Decision Engine.';


-- =========================================================================
-- LEARNING ENGINE SCHEMA (trade_learning)
-- =========================================================================

CREATE TABLE IF NOT EXISTS public.trade_learning (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    watcher_id UUID NOT NULL REFERENCES public.watchers(id) ON DELETE CASCADE,
    evaluation_id UUID REFERENCES public.watcher_evaluations(id) ON DELETE SET NULL,
    pair TEXT NOT NULL,
    timeframe TEXT NOT NULL,
    strategy_mode TEXT NOT NULL,
    entry_price NUMERIC NOT NULL,
    stop_loss NUMERIC,
    take_profit NUMERIC,
    exit_price NUMERIC NOT NULL,
    outcome TEXT NOT NULL CONSTRAINT chk_trade_outcome CHECK (outcome IN ('WIN', 'LOSS', 'BREAKEVEN')),
    rr_expected NUMERIC,
    rr_achieved NUMERIC,
    pips NUMERIC,
    trade_duration_minutes INTEGER,
    decision_score NUMERIC,
    matched_weight NUMERIC,
    possible_weight NUMERIC,
    matched_rules JSONB DEFAULT '[]'::jsonb,
    failed_rules JSONB DEFAULT '[]'::jsonb,
    gemini_used BOOLEAN DEFAULT false,
    gemini_confidence NUMERIC,
    market_snapshot JSONB DEFAULT '{}'::jsonb,
    session TEXT,
    volatility TEXT,
    notes TEXT,
    decision_snapshot JSONB DEFAULT '{}'::jsonb,
    
    -- Broker & Execution Fields
    trade_id TEXT,
    execution_mode TEXT DEFAULT 'THEORETICAL',
    actual_entry_price NUMERIC,
    requested_entry_price NUMERIC,
    entry_slippage_pips NUMERIC,
    gross_pnl NUMERIC,
    net_pnl NUMERIC,
    fees NUMERIC,
    commission NUMERIC,
    swap NUMERIC,
    slippage_pips NUMERIC,
    realized_r NUMERIC,
    broker_order_id TEXT,
    outcome_source TEXT DEFAULT 'THEORETICAL',
    
    execution_source TEXT DEFAULT 'THEORETICAL',
    execution_latency_ms INTEGER,
    actual_spread NUMERIC,
    commission_paid NUMERIC,
    fees_paid NUMERIC,
    is_reconciled BOOLEAN DEFAULT false
);

CREATE INDEX IF NOT EXISTS idx_trade_learning_trade_id ON public.trade_learning(trade_id);
CREATE INDEX IF NOT EXISTS idx_trade_learning_execution_mode ON public.trade_learning(execution_mode);

-- Create the reconciliation_alerts table
CREATE TABLE IF NOT EXISTS public.reconciliation_alerts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    watcher_id UUID REFERENCES public.watchers(id) ON DELETE CASCADE,
    symbol TEXT NOT NULL,
    alert_type TEXT NOT NULL,
    details TEXT NOT NULL,
    severity TEXT NOT NULL,
    is_resolved BOOLEAN DEFAULT false,
    resolved_at TIMESTAMPTZ,
    resolution_notes TEXT
);

-- Enable RLS for reconciliation_alerts
ALTER TABLE public.reconciliation_alerts ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Users can read own alerts" ON public.reconciliation_alerts FOR SELECT USING (auth.uid() = user_id);
CREATE POLICY "Users can update own alerts" ON public.reconciliation_alerts FOR UPDATE USING (auth.uid() = user_id);

-- Enable Row Level Security (RLS) for trade_learning
ALTER TABLE public.trade_learning ENABLE ROW LEVEL SECURITY;

-- Create Policies for trade_learning
CREATE POLICY "Users can read own trade learning"
  ON public.trade_learning
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

CREATE POLICY "Users can insert own trade learning"
  ON public.trade_learning
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY "Users can update own trade learning"
  ON public.trade_learning
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = user_id);

CREATE POLICY "Users can delete own trade learning"
  ON public.trade_learning
  FOR DELETE
  TO authenticated
  USING (auth.uid() = user_id);

-- Admin override policy
CREATE POLICY "Admin can select all trade learning"
  ON public.trade_learning
  FOR SELECT
  TO authenticated
  USING (auth.email() = 'gaks6535@gmail.com');

-- Indexes for performance optimization on analytical queries
CREATE INDEX IF NOT EXISTS idx_trade_learning_user_id ON public.trade_learning(user_id);
CREATE INDEX IF NOT EXISTS idx_trade_learning_watcher_id ON public.trade_learning(watcher_id);
CREATE INDEX IF NOT EXISTS idx_trade_learning_created_at ON public.trade_learning(created_at);
CREATE INDEX IF NOT EXISTS idx_trade_learning_outcome ON public.trade_learning(outcome);
CREATE INDEX IF NOT EXISTS idx_trade_learning_pair ON public.trade_learning(pair);
CREATE INDEX IF NOT EXISTS idx_trade_learning_timeframe ON public.trade_learning(timeframe);

COMMENT ON TABLE public.trade_learning IS 'Stores historical completed trade outcomes and associated execution parameters for statistical learning analytics.';

-- Table: public.signal_fingerprints
CREATE TABLE IF NOT EXISTS public.signal_fingerprints (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  watcher_id UUID REFERENCES public.watchers(id) ON DELETE CASCADE,
  fingerprint TEXT NOT NULL,
  pair TEXT NOT NULL,
  direction TEXT NOT NULL,
  entry_price TEXT,
  stop_loss TEXT,
  take_profit TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_signal_fingerprints_lookup 
ON public.signal_fingerprints (watcher_id, fingerprint, created_at DESC);

ALTER TABLE public.signal_fingerprints ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Allow service role full access on signal_fingerprints"
ON public.signal_fingerprints
FOR ALL
TO service_role
USING (true)
WITH CHECK (true);

CREATE POLICY "Users can read own signal fingerprints"
ON public.signal_fingerprints
FOR SELECT
TO authenticated
USING (
  EXISTS (
    SELECT 1 FROM public.watchers w
    WHERE w.id = signal_fingerprints.watcher_id AND w.user_id = auth.uid()
  )
);

-- =========================================================================
-- PROFIT GOALS SCHEMA
-- =========================================================================

CREATE TABLE IF NOT EXISTS public.profit_goals (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    target_amount NUMERIC NOT NULL,
    start_amount NUMERIC NOT NULL,
    current_amount NUMERIC NOT NULL,
    status TEXT NOT NULL DEFAULT 'ACTIVE' CONSTRAINT chk_profit_goal_status CHECK (status IN ('ACTIVE', 'COMPLETED', 'FAILED', 'CANCELLED', 'AWAITING_DECISION')),
    timeframe TEXT,
    deadline TIMESTAMPTZ NOT NULL,
    settings_applied JSONB,
    notified BOOLEAN DEFAULT FALSE,
    notified_expiry BOOLEAN DEFAULT FALSE
);

-- Enable Row Level Security (RLS) for profit_goals
ALTER TABLE public.profit_goals ENABLE ROW LEVEL SECURITY;

-- Create Policies for profit_goals
CREATE POLICY "Users can read own profit goals"
  ON public.profit_goals
  FOR SELECT
  USING (auth.uid() = user_id);

CREATE POLICY "Users can insert own profit goals"
  ON public.profit_goals
  FOR INSERT
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY "Users can update own profit goals"
  ON public.profit_goals
  FOR UPDATE
  USING (auth.uid() = user_id);

CREATE POLICY "Users can delete own profit goals"
  ON public.profit_goals
  FOR DELETE
  USING (auth.uid() = user_id);

-- Performance indexes
CREATE INDEX IF NOT EXISTS idx_profit_goals_user_id ON public.profit_goals(user_id);
CREATE INDEX IF NOT EXISTS idx_profit_goals_status ON public.profit_goals(status);

-- Automatic update trigger for tracking the updated_at timestamp
CREATE OR REPLACE TRIGGER update_profit_goals_modtime
  BEFORE UPDATE ON public.profit_goals
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_watchers_updated_at();


-- =========================================================================
-- ECONOMIC INTELLIGENCE SCHEMA (economic_events)
-- =========================================================================

CREATE TABLE IF NOT EXISTS public.economic_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_event_id TEXT NOT NULL UNIQUE,
  event_name TEXT NOT NULL,
  country TEXT,
  currency TEXT,
  impact TEXT NOT NULL, -- LOW, MEDIUM, HIGH
  scheduled_at TIMESTAMPTZ NOT NULL,
  actual TEXT,
  forecast TEXT,
  previous TEXT,
  unit TEXT,
  status TEXT NOT NULL DEFAULT 'UPCOMING', -- UPCOMING, RELEASED
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Enable Row Level Security (RLS)
ALTER TABLE public.economic_events ENABLE ROW LEVEL SECURITY;

-- Policy: Anyone can read economic events
CREATE POLICY "Allow public read on economic_events"
  ON public.economic_events
  FOR SELECT
  USING (true);

-- Policy: Allow service role / server-side logic full access
-- Note: Supabase service role key bypasses RLS by default, but we add this for clarity
CREATE POLICY "Allow service role full access on economic_events"
  ON public.economic_events
  FOR ALL
  USING (true)
  WITH CHECK (true);

-- Indexes for performance
CREATE INDEX IF NOT EXISTS idx_economic_events_scheduled_at ON public.economic_events(scheduled_at);
CREATE INDEX IF NOT EXISTS idx_economic_events_impact ON public.economic_events(impact);
CREATE INDEX IF NOT EXISTS idx_economic_events_currency ON public.economic_events(currency);

-- Automatic update trigger for tracking the updated_at timestamp
CREATE OR REPLACE TRIGGER update_economic_events_modtime
  BEFORE UPDATE ON public.economic_events
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_watchers_updated_at();









-- =========================================================================
-- BACKTESTING ENGINE SCHEMA (Phase 3-7)
-- =========================================================================

-- Table: public.backtest_datasets
CREATE TABLE IF NOT EXISTS public.backtest_datasets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_by UUID REFERENCES auth.users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  symbol TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  source_filename TEXT,
  row_count INTEGER DEFAULT 0,
  start_time TIMESTAMPTZ,
  end_time TIMESTAMPTZ,
  status TEXT DEFAULT 'processing' NOT NULL,
  version TEXT DEFAULT '1.0.0' NOT NULL,
  parent_id UUID REFERENCES public.backtest_datasets(id) ON DELETE SET NULL,
  metadata JSONB DEFAULT '{}'::jsonb,
  validation_report JSONB DEFAULT '{}'::jsonb,
  error_message TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT NOW() NOT NULL
);

ALTER TABLE public.backtest_datasets ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Users can manage own datasets" ON public.backtest_datasets FOR ALL USING (auth.uid() = created_by OR created_by = '00000000-0000-0000-0000-000000000000');

-- Table: public.backtest_candles
CREATE TABLE IF NOT EXISTS public.backtest_candles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  dataset_id UUID NOT NULL REFERENCES public.backtest_datasets(id) ON DELETE CASCADE,
  timestamp TIMESTAMPTZ NOT NULL,
  open NUMERIC NOT NULL,
  high NUMERIC NOT NULL,
  low NUMERIC NOT NULL,
  close NUMERIC NOT NULL,
  volume NUMERIC,
  UNIQUE (dataset_id, timestamp)
);

CREATE INDEX IF NOT EXISTS idx_backtest_candles_dataset_ts ON public.backtest_candles(dataset_id, timestamp ASC);

-- Table: public.backtest_runs
CREATE TABLE IF NOT EXISTS public.backtest_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_by UUID REFERENCES auth.users(id) ON DELETE CASCADE,
  dataset_id UUID REFERENCES public.backtest_datasets(id) ON DELETE SET NULL,
  symbol TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  strategy_snapshot JSONB DEFAULT '{}'::jsonb,
  simulation_config JSONB DEFAULT '{}'::jsonb,
  starting_balance NUMERIC NOT NULL,
  ending_balance NUMERIC NOT NULL,
  net_profit NUMERIC NOT NULL,
  return_percent NUMERIC NOT NULL,
  status TEXT DEFAULT 'completed' NOT NULL,
  analytics_snapshot JSONB DEFAULT '{}'::jsonb,
  dataset_metadata JSONB DEFAULT '{}'::jsonb,
  validation_report JSONB DEFAULT '{}'::jsonb,
  error_message TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL,
  completed_at TIMESTAMPTZ DEFAULT NOW() NOT NULL
);

ALTER TABLE public.backtest_runs ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Users can manage own runs" ON public.backtest_runs FOR ALL USING (auth.uid() = created_by);

-- Table: public.backtest_trades
CREATE TABLE IF NOT EXISTS public.backtest_trades (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  backtest_run_id UUID NOT NULL REFERENCES public.backtest_runs(id) ON DELETE CASCADE,
  signal_id TEXT,
  symbol TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  direction TEXT NOT NULL,
  entry_timestamp TIMESTAMPTZ NOT NULL,
  exit_timestamp TIMESTAMPTZ NOT NULL,
  entry_price NUMERIC NOT NULL,
  exit_price NUMERIC NOT NULL,
  stop_loss NUMERIC,
  take_profit NUMERIC,
  lot_size NUMERIC NOT NULL,
  risk_amount NUMERIC,
  risk_reward_ratio NUMERIC,
  gross_pnl NUMERIC NOT NULL,
  spread_cost NUMERIC DEFAULT 0,
  slippage_cost NUMERIC DEFAULT 0,
  commission_cost NUMERIC DEFAULT 0,
  net_pnl NUMERIC NOT NULL,
  balance_before NUMERIC NOT NULL,
  balance_after NUMERIC NOT NULL,
  exit_reason TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_backtest_trades_run_id ON public.backtest_trades(backtest_run_id);

-- Table: public.backtest_stress_suites
CREATE TABLE IF NOT EXISTS public.backtest_stress_suites (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  baseline_run_id UUID REFERENCES public.backtest_runs(id) ON DELETE SET NULL,
  result JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL
);

ALTER TABLE public.backtest_stress_suites ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Admin full access on backtest_stress_suites"
  ON public.backtest_stress_suites
  FOR ALL
  TO authenticated
  USING (auth.email() = 'gaks6535@gmail.com')
  WITH CHECK (auth.email() = 'gaks6535@gmail.com');

CREATE POLICY "Service role full access on backtest_stress_suites"
  ON public.backtest_stress_suites
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- Table: public.backtest_scientific_experiments (Stage E)
CREATE TABLE IF NOT EXISTS public.backtest_scientific_experiments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  dataset_id UUID REFERENCES public.backtest_datasets(id) ON DELETE SET NULL,
  symbol TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  status TEXT DEFAULT 'completed' NOT NULL,
  summary_reason TEXT,
  results JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL
);

ALTER TABLE public.backtest_scientific_experiments ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Admin full access on backtest_scientific_experiments"
  ON public.backtest_scientific_experiments
  FOR ALL
  TO authenticated
  USING (auth.email() = 'gaks6535@gmail.com')
  WITH CHECK (auth.email() = 'gaks6535@gmail.com');

CREATE POLICY "Service role full access on backtest_scientific_experiments"
  ON public.backtest_scientific_experiments
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);


