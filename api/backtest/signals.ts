import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { verifyAdminAuth } from '../../src/lib/auth-admin.js';
import { sanitizeErrorMessage } from '../../src/lib/secret-sanitizer.js';
import { getSupabase } from '../../lib/supabase-server.js';
import {
  runSignalBacktest,
  RawBacktestTradeRow,
  RawBacktestTradeEventRow,
  SignalBacktestRiskMode
} from '../../src/lib/signal-backtest-engine.js';

export interface PermittedAccountOption {
  id: string;
  email: string | null;
  fullName: string | null;
  label: string;
}

export interface SignalBacktestApiDeps {
  authSupabase?: SupabaseClient;
  rlsSupabase?: SupabaseClient;
  adminSupabase?: SupabaseClient;
}

function getSupabaseUrl(): string {
  return (
    process.env.SUPABASE_URL ||
    process.env.VITE_SUPABASE_URL ||
    'https://wkujrqmxivljnuvumfau.supabase.co'
  );
}

function createUserScopedRlsClient(token: string): SupabaseClient | null {
  const url = getSupabaseUrl();
  const anonKey = process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY;
  if (!url || !anonKey) return null;

  return createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      headers: {
        Authorization: `Bearer ${token}`
      }
    }
  });
}

function isMissingSchemaError(err: any): boolean {
  if (!err) return false;
  const msg = String(err.message || '').toLowerCase();
  const code = String(err.code || '').toUpperCase();
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    code === '42703' ||
    msg.includes('does not exist') ||
    msg.includes('schema cache')
  );
}

async function fetchPaginated<T>(
  queryBuilderFactory: (from: number, to: number) => any,
  pageSize = 1000,
  maxRows = 10000
): Promise<{ rows: T[]; error: any }> {
  const rows: T[] = [];
  let offset = 0;
  while (offset < maxRows) {
    const { data, error } = await queryBuilderFactory(offset, offset + pageSize - 1);
    if (error) {
      return { rows, error };
    }
    const batch = Array.isArray(data) ? data : [];
    rows.push(...batch);
    if (batch.length < pageSize) break;
    offset += pageSize;
  }
  return { rows, error: null };
}

function parseFiniteNum(val: unknown): number | undefined {
  if (val === null || val === undefined || val === '') return undefined;
  const n = Number(val);
  return Number.isFinite(n) ? n : undefined;
}

function parseRiskMode(raw: unknown): SignalBacktestRiskMode {
  const s = String(raw || 'RECORDED').trim().toUpperCase();
  if (s === 'FIXED_DOLLAR' || s === 'PERCENT_COMPOUNDING' || s === 'RECORDED') {
    return s;
  }
  return 'RECORDED';
}

export default async function signalBacktestHandler(
  req: any,
  res: any,
  depsOverride?: SignalBacktestApiDeps
) {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  }

  try {
    const authHeader = String(req.headers?.authorization || req.headers?.Authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.substring(7).trim() : authHeader.trim();
    if (!token) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }

    const adminSupabase = depsOverride?.adminSupabase || getSupabase();
    const authSupabase = depsOverride?.authSupabase || adminSupabase;

    // 1. Verify bearer JWT cryptographically
    const {
      data: { user },
      error: userErr
    } = await authSupabase.auth.getUser(token);

    if (userErr || !user) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }

    // 2. Verify whether caller is an authorized admin (via authoritative server-side check)
    const adminCheck = await verifyAdminAuth(req, authSupabase);
    if (adminCheck.statusCode === 500) {
      return res.status(500).json({ success: false, error: 'Internal Server Error' });
    }
    const isAdmin = Boolean(adminCheck.isAdmin);

    // 3. Parse filters & simulation inputs (query or body)
    const input = req.method === 'POST' ? { ...(req.query || {}), ...(req.body || {}) } : req.query || {};
    const requestedUserId =
      typeof input.userId === 'string' && input.userId.trim() ? input.userId.trim() : null;

    // Non-admin users can strictly inspect ONLY their own records
    if (!isAdmin && requestedUserId && requestedUserId !== user.id) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: You may only access your own signal backtest data.'
      });
    }

    const effectiveUserFilter = isAdmin ? requestedUserId || 'ALL' : user.id;

    // 4. Use a user-JWT-scoped Supabase client when anon key is available so PostgreSQL RLS
    //    policies (`public.is_admin() OR user_id = auth.uid()`) are enforced at the database layer.
    const rlsClient = depsOverride?.rlsSupabase || createUserScopedRlsClient(token) || adminSupabase;

    // 5. Fetch HISTORICAL_RECONCILED trades strictly separate from SIMULATED candle backtests
    const tradesQueryRes = await fetchPaginated<RawBacktestTradeRow>((from, to) => {
      let q = rlsClient
        .from('backtest_trades')
        .select('*')
        .eq('source_type', 'HISTORICAL_RECONCILED')
        .is('backtest_run_id', null)
        .order('entry_timestamp', { ascending: true })
        .range(from, to);

      if (effectiveUserFilter !== 'ALL') {
        q = q.eq('user_id', effectiveUserFilter);
      }
      return q;
    });

    if (tradesQueryRes.error) {
      if (isMissingSchemaError(tradesQueryRes.error)) {
        const emptyResult = runSignalBacktest({
          rawTrades: [],
          rawEvents: [],
          simulation: { startingBalance: 10, riskMode: 'RECORDED' }
        });
        return res.status(200).json({
          success: true,
          schemaReady: false,
          schemaMessage:
            'Historical reconciliation columns/tables (backtest_trades historical extension and backtest_trade_events) are not yet migrated in Supabase.',
          isAdmin,
          currentUserId: user.id,
          permittedAccounts: [
            {
              id: user.id,
              email: user.email || null,
              fullName: user.user_metadata?.full_name || null,
              label: user.email || user.id
            }
          ],
          rawTrades: [],
          rawEvents: [],
          result: emptyResult
        });
      }

      throw new Error(tradesQueryRes.error.message || 'Failed to query reconciled trades');
    }

    // Defense-in-depth ownership & separation filter
    const authorizedTrades = (tradesQueryRes.rows || []).filter((row) => {
      if (String(row.source_type || '').toUpperCase() === 'SIMULATED') return false;
      if (row.backtest_run_id) return false;
      if (!isAdmin && row.user_id !== user.id) return false;
      return true;
    });

    // 6. Fetch linked backtest_trade_events for those trades
    let eventsSchemaReady = true;
    let authorizedEvents: RawBacktestTradeEventRow[] = [];

    if (authorizedTrades.length > 0) {
      const eventsQueryRes = await fetchPaginated<RawBacktestTradeEventRow>((from, to) => {
        let q = rlsClient
          .from('backtest_trade_events')
          .select('*')
          .order('event_timestamp', { ascending: true })
          .range(from, to);

        if (effectiveUserFilter !== 'ALL') {
          q = q.eq('user_id', effectiveUserFilter);
        }
        return q;
      });

      if (eventsQueryRes.error) {
        if (isMissingSchemaError(eventsQueryRes.error)) {
          eventsSchemaReady = false;
        } else {
          throw new Error(eventsQueryRes.error.message || 'Failed to query trade events');
        }
      } else {
        const allowedTradeIdSet = new Set(authorizedTrades.map((t) => t.id));
        authorizedEvents = (eventsQueryRes.rows || []).filter((ev) => {
          if (!isAdmin && ev.user_id !== user.id) return false;
          return allowedTradeIdSet.has(ev.backtest_trade_id);
        });
      }
    }

    // 7. Build permitted accounts list (Admin sees permitted profiles; standard user sees only self)
    const permittedAccounts: PermittedAccountOption[] = [];
    if (isAdmin) {
      const accountMap = new Map<string, PermittedAccountOption>();
      accountMap.set(user.id, {
        id: user.id,
        email: user.email || null,
        fullName: user.user_metadata?.full_name || null,
        label: user.email ? `${user.email} (You)` : user.id
      });

      try {
        const { data: profilesData } = await adminSupabase
          .from('profiles')
          .select('id, email, full_name')
          .limit(500);
        if (Array.isArray(profilesData)) {
          for (const p of profilesData) {
            if (!p?.id) continue;
            const existing = accountMap.get(p.id);
            const email = p.email || existing?.email || null;
            const fullName = p.full_name || existing?.fullName || null;
            const label =
              p.id === user.id
                ? `${email || p.id} (You)`
                : fullName && email
                  ? `${fullName} (${email})`
                  : email || fullName || p.id;
            accountMap.set(p.id, { id: p.id, email, fullName, label });
          }
        }
      } catch {
        // Non-fatal: continue with user IDs observed in reconciled trades
      }

      for (const tr of authorizedTrades) {
        if (tr.user_id && !accountMap.has(tr.user_id)) {
          accountMap.set(tr.user_id, {
            id: tr.user_id,
            email: null,
            fullName: null,
            label: tr.user_id
          });
        }
      }

      permittedAccounts.push(...Array.from(accountMap.values()));
    } else {
      permittedAccounts.push({
        id: user.id,
        email: user.email || null,
        fullName: user.user_metadata?.full_name || null,
        label: user.email || user.id
      });
    }

    // 8. Run deterministic Signal Backtest calculation
    const startingBalance = parseFiniteNum(input.startingBalance) ?? 10;
    const riskMode = parseRiskMode(input.riskMode);
    const fixedRiskAmount = parseFiniteNum(input.fixedRiskAmount) ?? 1;
    const riskPercent = parseFiniteNum(input.riskPercent) ?? 2;

    const result = runSignalBacktest({
      rawTrades: authorizedTrades,
      rawEvents: authorizedEvents,
      filters: {
        dateFrom: typeof input.dateFrom === 'string' ? input.dateFrom : null,
        dateTo: typeof input.dateTo === 'string' ? input.dateTo : null,
        pair: typeof input.pair === 'string' ? input.pair : null,
        timeframe: typeof input.timeframe === 'string' ? input.timeframe : null,
        strategy: typeof input.strategy === 'string' ? input.strategy : null,
        userId: effectiveUserFilter
      },
      simulation: {
        startingBalance,
        riskMode,
        fixedRiskAmount,
        riskPercent
      }
    });

    return res.status(200).json({
      success: true,
      schemaReady: eventsSchemaReady,
      isAdmin,
      currentUserId: user.id,
      effectiveUserFilter,
      permittedAccounts,
      rawTrades: authorizedTrades,
      rawEvents: authorizedEvents,
      result
    });
  } catch (err: any) {
    const safeErr = sanitizeErrorMessage(err);
    console.error('[Signal Backtest API Error]:', safeErr);
    return res.status(500).json({ success: false, error: safeErr });
  }
}
