import crypto from 'node:crypto';

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

const DEFAULT_ALLOWED_EXACT_ORIGINS = new Set([
  'https://gaks-ai.vercel.app',
  'https://aistudio.google.com',
  'http://localhost:5173',
  'http://localhost:3000',
  'http://127.0.0.1:5173',
  'http://127.0.0.1:3000',
]);

function getConfiguredAllowedOrigins(): Set<string> {
  const extra = String(process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (extra.length === 0) return DEFAULT_ALLOWED_EXACT_ORIGINS;
  return new Set([...DEFAULT_ALLOWED_EXACT_ORIGINS, ...extra]);
}

function isSafeHostHeader(host: string | undefined): boolean {
  if (!host || typeof host !== 'string') return false;
  return /^[a-z0-9.-]+(:\d{1,5})?$/i.test(host.trim());
}

export function isAllowedOrigin(origin: string | undefined, hostHeader?: string): boolean {
  if (!origin || typeof origin !== 'string') return false;
  const trimmedOrigin = origin.trim();
  if (!trimmedOrigin) return false;

  const exact = getConfiguredAllowedOrigins();
  if (exact.has(trimmedOrigin)) return true;

  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/i.test(trimmedOrigin)) {
    return true;
  }

  if (
    /^https:\/\/[a-z0-9.-]+\.(vercel\.app|run\.app|googleusercontent\.com|scf\.usercontent\.goog)(:\d{1,5})?$/i.test(
      trimmedOrigin
    )
  ) {
    return true;
  }

  if (hostHeader && isSafeHostHeader(hostHeader)) {
    const cleanHost = hostHeader.trim();
    if (trimmedOrigin === `https://${cleanHost}` || trimmedOrigin === `http://${cleanHost}`) {
      return true;
    }
  }

  return false;
}

export interface CorsOptions {
  allowCredentials?: boolean;
  allowedHeaders?: string;
}

/**
 * Applies strict origin-allowlisted CORS headers and standard HTTP security headers.
 * Never sets Access-Control-Allow-Origin: *.
 */
export function applyStrictCorsHeaders(
  req: any,
  res: any,
  methods: string = 'GET, POST, OPTIONS',
  options: CorsOptions = {}
): void {
  const origin = typeof req?.headers?.origin === 'string' ? req.headers.origin : undefined;
  const hostHeader = typeof req?.headers?.host === 'string' ? req.headers.host : undefined;
  const allowCredentials = options.allowCredentials !== false;
  const allowedHeaders =
    options.allowedHeaders || 'Content-Type, Authorization, X-Requested-With';

  res.setHeader('Vary', 'Origin');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');

  if (isAllowedOrigin(origin, hostHeader)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    if (allowCredentials) {
      res.setHeader('Access-Control-Allow-Credentials', 'true');
    }
  }

  res.setHeader('Access-Control-Allow-Methods', methods);
  res.setHeader('Access-Control-Allow-Headers', allowedHeaders);
}

export function getClientIp(req: any): string {
  const xff = req?.headers?.['x-forwarded-for'] || req?.headers?.['X-Forwarded-For'];
  if (typeof xff === 'string' && xff.trim()) {
    const first = xff.split(',')[0].trim();
    if (first) return first.slice(0, 64);
  }
  const realIp = req?.headers?.['x-real-ip'] || req?.headers?.['X-Real-Ip'];
  if (typeof realIp === 'string' && realIp.trim()) {
    return realIp.trim().slice(0, 64);
  }
  const remote = req?.socket?.remoteAddress || req?.ip || 'unknown';
  return String(remote).slice(0, 64);
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const aBuf = Buffer.from(a, 'utf8');
  const bBuf = Buffer.from(b, 'utf8');
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

interface RateBucket {
  timestamps: number[];
}

export class SlidingWindowRateLimiter {
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly buckets = new Map<string, RateBucket>();

  constructor(maxRequests: number, windowMs: number) {
    this.maxRequests = Math.max(1, maxRequests);
    this.windowMs = Math.max(1000, windowMs);
  }

  check(key: string, nowMs: number = Date.now()): RateLimitResult {
    const cleanKey = String(key || 'anonymous').slice(0, 128);
    const cutoff = nowMs - this.windowMs;

    let bucket = this.buckets.get(cleanKey);
    if (!bucket) {
      if (this.buckets.size > 5000) {
        this.prune(cutoff);
      }
      bucket = { timestamps: [] };
      this.buckets.set(cleanKey, bucket);
    }

    bucket.timestamps = bucket.timestamps.filter((ts) => ts > cutoff);

    if (bucket.timestamps.length >= this.maxRequests) {
      const oldest = bucket.timestamps[0];
      const retryAfterMs = Math.max(1000, oldest + this.windowMs - nowMs);
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
      };
    }

    bucket.timestamps.push(nowMs);
    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - bucket.timestamps.length),
      retryAfterSeconds: 0,
    };
  }

  reset(key?: string): void {
    if (key) {
      this.buckets.delete(key);
    } else {
      this.buckets.clear();
    }
  }

  private prune(cutoff: number): void {
    for (const [k, b] of this.buckets.entries()) {
      b.timestamps = b.timestamps.filter((ts) => ts > cutoff);
      if (b.timestamps.length === 0) {
        this.buckets.delete(k);
      }
    }
  }
}

// Shared per-process limiters (can be bypassed or isolated via test deps/resets)
export const geminiKeysRateLimiter = new SlidingWindowRateLimiter(30, 60_000);
export const strategySummaryRateLimiter = new SlidingWindowRateLimiter(20, 60_000);
export const watcherApiRateLimiter = new SlidingWindowRateLimiter(60, 60_000);
export const liveRatesRateLimiter = new SlidingWindowRateLimiter(90, 60_000);
export const telegramWebhookRateLimiter = new SlidingWindowRateLimiter(120, 60_000);
export const adminApiRateLimiter = new SlidingWindowRateLimiter(120, 60_000);
