type VercelRequest = any;
type VercelResponse = any;
import { getSupabase } from '../lib/supabase-server.js';
import { determineMarketBias, Candle } from '../src/lib/strategy-engine.js';
import { toCanonicalSymbol, toDisplaySymbol } from '../lib/market-utils.js';
import { sanitizeErrorMessage } from '../src/lib/secret-sanitizer.js';
import { applyStrictCorsHeaders, getClientIp, liveRatesRateLimiter } from '../src/lib/security-http.js';

const ALLOWED_INTERVALS = new Set(['1m', '5m', '15m', '30m', '1h', '4h', '1d']);
const ALLOWED_RANGES = new Set(['1d', '5d', '1mo', '3mo']);

/**
 * Converts a canonical symbol to Yahoo Finance symbol format.
 */
function convertSymbolForYahoo(sym: string): string {
  if (!sym) return "EURUSD=X";
  const canonical = toCanonicalSymbol(sym);
  const mappings: Record<string, string> = {
    'EURUSD': 'EURUSD=X',
    'GBPUSD': 'GBPUSD=X',
    'USDJPY': 'USDJPY=X',
    'AUDUSD': 'AUDUSD=X',
    'USDCAD': 'USDCAD=X',
    'USDCHF': 'USDCHF=X',
    'NZDUSD': 'NZDUSD=X',
    'BTCUSD': 'BTC-USD',
    'ETHUSD': 'ETH-USD',
    'SOLUSD': 'SOL-USD',
    'XRPUSD': 'XRP-USD',
    'LTCUSD': 'LTC-USD',
    'ADAUSD': 'ADA-USD',
    'DOGEUSD': 'DOGE-USD',
    'BNBUSD': 'BNB-USD',
    'AVAXUSD': 'AVAX-USD',
    'DOTUSD': 'DOT-USD',
    'LINKUSD': 'LINK-USD',
    'XAUUSD': 'GC=F',
    'XAGUSD': 'SI=F',
    'NAS100': 'NQ=F',
    'US100': 'NQ=F',
    'US30': 'YM=F',
    'SPX500': 'ES=F',
    'US500': 'ES=F',
    'GER30': 'DAX=F',
    'GER40': 'DAX=F',
    'UK100': 'Z=F'
  };
  if (mappings[canonical]) return mappings[canonical];
  if (canonical.endsWith('USDT') && canonical.length > 4) {
    return `${canonical.slice(0, -4)}-USD`;
  }
  if (canonical.endsWith('USDC') && canonical.length > 4) {
    return `${canonical.slice(0, -4)}-USD`;
  }
  if (canonical.length === 6 && /^[A-Z]{6}$/.test(canonical)) {
    return `${canonical}=X`;
  }
  return canonical;
}

const DEFAULT_SYMBOLS = ['EURUSD', 'GBPUSD', 'XAUUSD', 'BTCUSD', 'NAS100', 'US30'];

// In-memory server cache for Yahoo Finance live rates (20-second TTL)
interface LiveRatesCache {
  data: any;
  timestamp: number;
}
const liveRatesCacheMap = new Map<string, LiveRatesCache>();
const CACHE_TTL_MS = 20 * 1000; // 20 seconds

export default async function handler(req: VercelRequest, res: VercelResponse) {
  applyStrictCorsHeaders(req, res, 'GET, OPTIONS');
  res.setHeader('Cache-Control', 'private, max-age=20');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'GET') {
    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  }

  const clientIp = getClientIp(req);
  const rateCheck = liveRatesRateLimiter.check(`live-rates:${clientIp}`);
  if (!rateCheck.allowed) {
    res.setHeader('Retry-After', String(rateCheck.retryAfterSeconds));
    return res.status(429).json({ success: false, error: 'Too many requests. Please slow down.' });
  }

  const rawInterval = String(req.query?.interval || '1h').trim().toLowerCase();
  const rawRange = String(req.query?.range || '5d').trim().toLowerCase();
  const interval = ALLOWED_INTERVALS.has(rawInterval) ? rawInterval : '1h';
  const range = ALLOWED_RANGES.has(rawRange) ? rawRange : '5d';

  // Only enrich with the authenticated user's own active watcher symbols; never leak cross-user symbols
  let authenticatedUserId: string | null = null;
  let watcherSymbols: string[] = [];
  const authHeader = String(req?.headers?.authorization || req?.headers?.Authorization || '');
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

  if (bearerToken) {
    try {
      const supabase = getSupabase();
      const { data: userRes } = await supabase.auth.getUser(bearerToken);
      if (userRes?.user?.id) {
        authenticatedUserId = userRes.user.id;
        const { data: watchers } = await supabase
          .from('watchers')
          .select('selected_pair')
          .eq('user_id', authenticatedUserId)
          .eq('status', 'active');
        if (watchers) {
          watcherSymbols = watchers.map((w: any) => toCanonicalSymbol(w.selected_pair)).filter(Boolean);
        }
      }
    } catch (dbErr) {
      console.warn('[Live Rates] Could not resolve user watcher pairs:', sanitizeErrorMessage(dbErr));
    }
  }

  const uniqueSymbols = Array.from(new Set([...DEFAULT_SYMBOLS, ...watcherSymbols])).filter(Boolean);
  const cacheKey = `${interval}_${range}_${uniqueSymbols.slice().sort().join(',')}`;

  const now = Date.now();
  const cached = liveRatesCacheMap.get(cacheKey);
  if (cached && (now - cached.timestamp) < CACHE_TTL_MS) {
    return res.status(200).json({
      ...cached.data,
      cached: true,
      cacheAgeMs: now - cached.timestamp
    });
  }

  try {
    // Fetch data from Yahoo Finance public chart endpoint
    const pairsData = await Promise.all(
      uniqueSymbols.map(async (sym) => {
        const canonical = toCanonicalSymbol(sym);
        const yahooSymbol = convertSymbolForYahoo(canonical);
        const displaySymbol = toDisplaySymbol(sym);

        try {
          const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol)}?interval=${encodeURIComponent(interval)}&range=${encodeURIComponent(range)}`;
          const fetchRes = await fetch(url, {
            headers: {
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
            }
          });

          if (!fetchRes.ok) {
            return { symbol: displaySymbol, status: 'unavailable' };
          }

          const data = await fetchRes.json();
          const result = data?.chart?.result?.[0];

          if (!result) {
            return { symbol: displaySymbol, status: 'unavailable' };
          }

          const meta = result.meta || {};
          const currentPrice = meta.regularMarketPrice || meta.chartPreviousClose || 0;
          const basePrice = meta.chartPreviousClose || meta.previousClose || currentPrice;
          const change = basePrice ? ((currentPrice - basePrice) / basePrice) * 100 : 0;

          const quote = result.indicators?.quote?.[0] || {};
          const timestamps: number[] = result.timestamp || [];
          const opens: (number | null)[] = quote.open || [];
          const highs: (number | null)[] = quote.high || [];
          const lows: (number | null)[] = quote.low || [];
          const closes: (number | null)[] = quote.close || [];

          const validCloses = closes.filter((c): c is number => typeof c === 'number' && !isNaN(c));

          const candles: Candle[] = [];
          for (let i = 0; i < timestamps.length; i++) {
            if (
              typeof closes[i] === 'number' && !isNaN(closes[i]!) &&
              typeof opens[i] === 'number' && !isNaN(opens[i]!)
            ) {
              candles.push({
                timestamp: new Date(timestamps[i] * 1000).toISOString(),
                open: opens[i]!,
                high: typeof highs[i] === 'number' ? highs[i]! : closes[i]!,
                low: typeof lows[i] === 'number' ? lows[i]! : closes[i]!,
                close: closes[i]!,
              });
            }
          }

          let sentiment: 'Bullish' | 'Bearish' | 'Neutral' = 'Neutral';
          if (candles.length > 0) {
            sentiment = determineMarketBias(candles);
          } else if (change > 0) {
            sentiment = 'Bullish';
          } else if (change < 0) {
            sentiment = 'Bearish';
          }

          return {
            symbol: displaySymbol,
            name: displaySymbol,
            currentPrice,
            basePrice,
            change,
            sentiment,
            history: validCloses.length > 0 ? validCloses : [basePrice, currentPrice],
            candles: candles.slice(-90),
            status: 'active'
          };
        } catch (err) {
          return { symbol: displaySymbol, status: 'unavailable' };
        }
      })
    );

    // If all or most pairs failed due to Yahoo rate limit (429/403) and we have cache, serve stale cache
    const availablePairs = pairsData.filter(p => p && p.status !== 'unavailable');
    if (availablePairs.length === 0 && cached) {
      console.warn('[Live Rates] Yahoo rate limited or unavailable for all symbols. Serving stale cached rates.');
      return res.status(200).json({
        ...cached.data,
        cached: true,
        stale: true,
        cacheAgeMs: now - cached.timestamp
      });
    }

    const responsePayload = {
      success: true,
      timestamp: Date.now(),
      pairs: pairsData
    };

    liveRatesCacheMap.set(cacheKey, {
      data: responsePayload,
      timestamp: Date.now()
    });

    return res.status(200).json(responsePayload);

  } catch (error: any) {
    const safeErr = sanitizeErrorMessage(error);
    console.error('[Live Rates] Endpoint Error:', safeErr);
    if (cached) {
      console.warn('[Live Rates] Returning stale cached rates after endpoint exception.');
      return res.status(200).json({
        ...cached.data,
        cached: true,
        stale: true
      });
    }
    return res.status(500).json({
      success: false,
      error: safeErr
    });
  }
}
