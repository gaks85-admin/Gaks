type VercelRequest = any;
type VercelResponse = any;
import { createClient } from '@supabase/supabase-js';
import {
  verifyGeminiCredential,
  classifyCredentialFormat,
  maskGeminiApiKey,
  GEMINI_VERIFICATION_MESSAGES,
  type GeminiVerificationResponse,
  type VerificationUiStatus,
} from '../../src/lib/gemini-verification-service.js';
import { encryptGeminiKey, decryptGeminiKey } from '../../src/lib/gemini-key-crypto.js';
import { computeKeyFingerprint, resolveUserGeminiKey } from '../../src/lib/gemini-key-resolver.js';
import { redactSecretsInText, sanitizeErrorMessage } from '../../src/lib/secret-sanitizer.js';

const DEFAULT_SUPABASE_URL = 'https://wkujrqmxivljnuvumfau.supabase.co';
const DEFAULT_SUPABASE_ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6IndrdWpycW14aXZsam51dnVtZmF1Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODI2NTY5OTAsImV4cCI6MjA5ODIzMjk5MH0.XsQYwuH5KMcGPgEnyYZST2Qq4dd4c2sV8Zc3z7I5xrA';

const ALLOWED_ORIGINS = [
  'https://gaks-ai.vercel.app',
  'http://localhost:5173',
  'http://localhost:3000',
];

const RECENT_VERIFIED_TTL_MS = 120_000;
const recentVerificationCache = new Map<string, { result: GeminiVerificationResponse; expiresAt: number }>();

export interface GeminiKeysHandlerDeps {
  supabase?: any;
  verifyCredential?: typeof verifyGeminiCredential;
  encryptKey?: typeof encryptGeminiKey;
  decryptKey?: typeof decryptGeminiKey;
}

function isAllowedOrigin(origin: string | undefined, hostHeader?: string): boolean {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  if (
    origin.endsWith('.vercel.app') ||
    origin.endsWith('.run.app') ||
    origin.endsWith('.googleusercontent.com') ||
    origin.endsWith('.scf.usercontent.goog') ||
    origin === 'https://aistudio.google.com'
  ) {
    return true;
  }
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
    return true;
  }
  if (hostHeader && (origin === `https://${hostHeader}` || origin === `http://${hostHeader}`)) {
    return true;
  }
  return false;
}

function applyCorsHeaders(req: VercelRequest, res: VercelResponse) {
  const origin = req?.headers?.origin;
  const hostHeader = typeof req?.headers?.host === 'string' ? req.headers.host : undefined;
  res.setHeader('Vary', 'Origin');

  if (isAllowedOrigin(origin, hostHeader)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  } else if (!origin) {
    res.setHeader('Access-Control-Allow-Origin', 'https://gaks-ai.vercel.app');
  }

  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
}

function extractBearerToken(req: VercelRequest): string {
  const authHeader = String(req?.headers?.authorization || req?.headers?.Authorization || '');
  if (!authHeader.startsWith('Bearer ')) return '';
  return authHeader.slice(7).trim();
}

function getSupabaseServerClient(bearerToken?: string) {
  const url =
    process.env.SUPABASE_URL ||
    process.env.VITE_SUPABASE_URL ||
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    DEFAULT_SUPABASE_URL;

  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  const anonKey =
    process.env.SUPABASE_ANON_KEY ||
    process.env.VITE_SUPABASE_ANON_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    DEFAULT_SUPABASE_ANON_KEY;

  const key = serviceRoleKey || anonKey;
  const headers: Record<string, string> = {};
  if (!serviceRoleKey && bearerToken) {
    headers['Authorization'] = `Bearer ${bearerToken}`;
  }

  return createClient(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
    global: {
      headers,
    },
  });
}

function isMissingColumnError(error: any): boolean {
  const msg = String(error?.message || '').toLowerCase();
  const code = String(error?.code || '');
  return (
    code === '42703' ||
    code === 'PGRST204' ||
    (msg.includes('column') && msg.includes('does not exist')) ||
    msg.includes('could not find the') ||
    msg.includes('schema cache')
  );
}

function mapDbStatusToUiStatus(dbStatus: string | null | undefined, profileStatus?: string | null): VerificationUiStatus | 'not_connected' {
  const normalized = String(dbStatus || '').trim().toLowerCase();
  if (normalized === 'pending_verification') return 'pending_verification';
  if (normalized === 'invalid') return 'invalid';
  if (normalized === 'quota_exhausted') return 'quota_exhausted';
  if (normalized === 'active' || normalized === 'verified') return 'connected';

  const prof = String(profileStatus || '').trim().toUpperCase();
  if (prof === 'PENDING_VERIFICATION') return 'pending_verification';
  if (prof === 'INVALID_KEY') return 'invalid';
  if (prof === 'QUOTA_EXHAUSTED') return 'quota_exhausted';
  return 'connected';
}

async function upsertUserGeminiKeyRow(
  supabase: any,
  userId: string,
  encryptedApiKey: string,
  payloadFields: Record<string, any>
): Promise<{ error: any }> {
  const nowIso = new Date().toISOString();
  const { data: existingKey } = await supabase
    .from('user_api_keys')
    .select('id')
    .eq('user_id', userId)
    .eq('provider', 'gemini')
    .maybeSingle();

  const fullFields = {
    api_key: encryptedApiKey,
    updated_at: nowIso,
    ...payloadFields,
  };

  let res: any;
  if (existingKey?.id) {
    res = await supabase.from('user_api_keys').update(fullFields).eq('id', existingKey.id);
  } else {
    res = await supabase.from('user_api_keys').insert({
      user_id: userId,
      provider: 'gemini',
      created_at: nowIso,
      ...fullFields,
    });
  }

  // Fallback gracefully if optional monitoring columns haven't been migrated yet,
  // while still preserving `status` if possible.
  if (res?.error && isMissingColumnError(res.error)) {
    const statusOnlyFields: Record<string, any> = {
      api_key: encryptedApiKey,
      updated_at: nowIso,
      ...(payloadFields.status ? { status: payloadFields.status } : {}),
    };
    if (existingKey?.id) {
      res = await supabase.from('user_api_keys').update(statusOnlyFields).eq('id', existingKey.id);
    } else {
      res = await supabase.from('user_api_keys').insert({
        user_id: userId,
        provider: 'gemini',
        created_at: nowIso,
        ...statusOnlyFields,
      });
    }

    if (res?.error && isMissingColumnError(res.error)) {
      const minimalFields = {
        api_key: encryptedApiKey,
        updated_at: nowIso,
      };
      if (existingKey?.id) {
        res = await supabase.from('user_api_keys').update(minimalFields).eq('id', existingKey.id);
      } else {
        res = await supabase.from('user_api_keys').insert({
          user_id: userId,
          provider: 'gemini',
          created_at: nowIso,
          ...minimalFields,
        });
      }
    }
  }

  return { error: res?.error || null };
}

async function syncProfileAndWatchersOnVerify(
  supabase: any,
  userId: string,
  state: 'verified' | 'pending_verification' | 'invalid' | 'not_connected',
  errorMessage: string | null = null
) {
  const nowIso = new Date().toISOString();
  const profileStatus =
    state === 'verified'
      ? 'READY'
      : state === 'pending_verification'
      ? 'PENDING_VERIFICATION'
      : state === 'invalid'
      ? 'INVALID_KEY'
      : 'NOT_CONNECTED';

  try {
    await supabase
      .from('profiles')
      .update({
        gemini_status: profileStatus,
        gemini_last_error: errorMessage ? redactSecretsInText(errorMessage) : null,
        gemini_last_checked: nowIso,
        updated_at: nowIso,
      })
      .eq('id', userId);
  } catch {
    // non-fatal
  }

  if (state === 'verified') {
    try {
      await supabase
        .from('watchers')
        .update({
          status: 'active',
          gemini_status: 'READY',
          last_gemini_error: null,
          next_gemini_retry_at: null,
          updated_at: nowIso,
        })
        .eq('user_id', userId);
    } catch {
      // non-fatal
    }
  }
}

export async function handleGeminiKeysRequest(
  req: VercelRequest,
  res: VercelResponse,
  deps: GeminiKeysHandlerDeps = {}
) {
  applyCorsHeaders(req, res);

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const bearerToken = extractBearerToken(req);
  if (!bearerToken) {
    return res.status(401).json({
      success: false,
      error: 'Authentication required.',
    });
  }

  const supabase = deps.supabase || getSupabaseServerClient(bearerToken);
  const verifyFn = deps.verifyCredential || verifyGeminiCredential;
  const encryptFn = deps.encryptKey || encryptGeminiKey;
  const decryptFn = deps.decryptKey || decryptGeminiKey;

  let userId = '';
  let userEmail = '';
  try {
    const { data: authData, error: authError } = await supabase.auth.getUser(bearerToken);
    if (authError || !authData?.user?.id) {
      return res.status(401).json({
        success: false,
        error: 'Authentication failed. Please sign in again.',
      });
    }
    userId = authData.user.id;
    userEmail = authData.user.email || '';
  } catch (err: any) {
    return res.status(401).json({
      success: false,
      error: sanitizeErrorMessage(err, 'Authentication failed.'),
    });
  }

  // ==================== GET: Masked status only (never exposes raw API key) ====================
  if (req.method === 'GET') {
    try {
      let keyQuery = await supabase
        .from('user_api_keys')
        .select('api_key, status, last_tested_at, last_success_at, last_error, last_error_at, updated_at')
        .eq('user_id', userId)
        .eq('provider', 'gemini')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (keyQuery?.error && isMissingColumnError(keyQuery.error)) {
        keyQuery = await supabase
          .from('user_api_keys')
          .select('api_key, updated_at')
          .eq('user_id', userId)
          .eq('provider', 'gemini')
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();
      }

      if (keyQuery?.error) {
        return res.status(500).json({
          success: false,
          error: 'Database error while checking Gemini key status.',
        });
      }

      const row = keyQuery?.data;
      if (!row || !row.api_key) {
        return res.status(200).json({
          success: true,
          configured: false,
          status: 'not_connected',
          verificationStatus: 'not_connected',
          maskedKey: null,
          credentialType: 'unknown',
        });
      }

      let plainKey = '';
      try {
        plainKey = decryptFn(String(row.api_key));
      } catch {
        plainKey = '';
      }

      let profileGeminiStatus: string | null = null;
      try {
        const { data: prof } = await supabase
          .from('profiles')
          .select('gemini_status')
          .eq('id', userId)
          .maybeSingle();
        profileGeminiStatus = prof?.gemini_status || null;
      } catch {
        // ignore
      }

      const uiStatus = mapDbStatusToUiStatus(row.status, profileGeminiStatus);
      const verificationStatus =
        uiStatus === 'connected'
          ? 'verified'
          : uiStatus === 'pending_verification'
          ? 'pending_verification'
          : uiStatus;

      return res.status(200).json({
        success: true,
        configured: true,
        status: uiStatus,
        verificationStatus,
        maskedKey: plainKey ? maskGeminiApiKey(plainKey) : '[REDACTED]',
        credentialType: plainKey ? classifyCredentialFormat(plainKey) : 'unknown',
        lastTestedAt: row.last_tested_at || row.updated_at || null,
        lastSuccessAt: row.last_success_at || null,
        lastError: row.last_error ? redactSecretsInText(row.last_error) : null,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: sanitizeErrorMessage(err, 'Failed to read Gemini key status.'),
      });
    }
  }

  // ==================== DELETE: Remove saved key ====================
  if (req.method === 'DELETE') {
    try {
      const { error } = await supabase
        .from('user_api_keys')
        .delete()
        .eq('user_id', userId)
        .eq('provider', 'gemini');

      if (error) {
        return res.status(500).json({
          success: false,
          error: 'Failed to delete saved Gemini API key.',
        });
      }

      await syncProfileAndWatchersOnVerify(supabase, userId, 'not_connected', null);
      return res.status(200).json({ success: true });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: sanitizeErrorMessage(err, 'Failed to delete Gemini API key.'),
      });
    }
  }

  // ==================== POST: test | save | verify_saved ====================
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method not allowed.' });
  }

  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const action = String(body.action || 'test').trim().toLowerCase();
    const rawKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';

    if (action === 'test') {
      if (!rawKey) {
        return res.status(400).json({
          success: false,
          provider: 'gemini',
          credentialType: 'unknown',
          status: 'invalid',
          httpStatus: 400,
          code: 'CREDENTIAL_REQUIRED',
          message: GEMINI_VERIFICATION_MESSAGES.INVALID_KEY,
          canSaveAsPending: false,
        });
      }

      const result = await verifyFn(rawKey, { userId, userEmail });
      if (result.success) {
        const cacheKey = `${userId}:${computeKeyFingerprint(rawKey)}`;
        recentVerificationCache.set(cacheKey, {
          result,
          expiresAt: Date.now() + RECENT_VERIFIED_TTL_MS,
        });
      }

      return res.status(200).json({
        ...result,
        maskedKey: maskGeminiApiKey(rawKey),
      });
    }

    if (action === 'save') {
      if (!rawKey) {
        return res.status(400).json({
          success: false,
          error: GEMINI_VERIFICATION_MESSAGES.INVALID_KEY,
          status: 'invalid',
        });
      }

      const cacheKey = `${userId}:${computeKeyFingerprint(rawKey)}`;
      const cached = recentVerificationCache.get(cacheKey);
      let verification: GeminiVerificationResponse;

      if (cached && cached.expiresAt > Date.now() && !body.forceVerify) {
        verification = cached.result;
      } else {
        verification = await verifyFn(rawKey, { userId, userEmail });
        if (verification.success) {
          recentVerificationCache.set(cacheKey, {
            result: verification,
            expiresAt: Date.now() + RECENT_VERIFIED_TTL_MS,
          });
        }
      }

      const nowIso = new Date().toISOString();
      const maskedKey = maskGeminiApiKey(rawKey);
      const credentialType = classifyCredentialFormat(rawKey);

      // 1. Verified successfully -> encrypt & save as active/verified
      if (verification.success) {
        const encrypted = encryptFn(rawKey);
        const { error: dbErr } = await upsertUserGeminiKeyRow(supabase, userId, encrypted, {
          status: 'active',
          last_tested_at: nowIso,
          last_success_at: nowIso,
          last_error: null,
          last_error_at: null,
        });

        if (dbErr) {
          console.error('[Gemini Keys Save] DB error:', redactSecretsInText(dbErr.message || String(dbErr)));
          return res.status(500).json({
            success: false,
            error: 'Database error: Failed to persist API key.',
            status: 'database_error',
            classifiedError: 'DATABASE_ERROR',
          });
        }

        await syncProfileAndWatchersOnVerify(supabase, userId, 'verified', null);

        return res.status(200).json({
          success: true,
          status: 'connected',
          verificationStatus: 'verified',
          maskedKey,
          credentialType,
          message: GEMINI_VERIFICATION_MESSAGES.SUCCESS,
          testResult: verification,
        });
      }

      // 2. Temporary upstream outage (500, 502, 503, 504, timeout) -> save securely as pending_verification!
      if (verification.isTemporaryOutage) {
        const encrypted = encryptFn(rawKey);
        const safeErr = redactSecretsInText(verification.message);
        const { error: dbErr } = await upsertUserGeminiKeyRow(supabase, userId, encrypted, {
          status: 'pending_verification',
          last_tested_at: nowIso,
          last_error: safeErr,
          last_error_at: nowIso,
        });

        if (dbErr) {
          console.error('[Gemini Keys Save Pending] DB error:', redactSecretsInText(dbErr.message || String(dbErr)));
          return res.status(500).json({
            success: false,
            error: 'Database error: Failed to persist API key.',
            status: 'database_error',
            classifiedError: 'DATABASE_ERROR',
          });
        }

        await syncProfileAndWatchersOnVerify(supabase, userId, 'pending_verification', safeErr);

        return res.status(200).json({
          success: true,
          status: 'pending_verification',
          verificationStatus: 'pending_verification',
          maskedKey,
          credentialType,
          message: verification.message,
          testResult: verification,
        });
      }

      // 3. Invalid / Unauthorized / Rate Limited -> do NOT store as verified or pending
      return res.status(verification.httpStatus === 429 ? 429 : 400).json({
        success: false,
        status: verification.status,
        error: verification.message,
        classifiedError: verification.code,
        testResult: verification,
      });
    }

    if (action === 'verify_saved') {
      const resolved = await resolveUserGeminiKey(supabase, userId, 'settings-reverify', {
        userEmail,
        includePendingVerification: true,
      });

      let storedKey = resolved.apiKey;
      // Also support re-testing an encrypted key if status was marked invalid previously
      if (!storedKey) {
        const { data: rawRow } = await supabase
          .from('user_api_keys')
          .select('api_key')
          .eq('user_id', userId)
          .eq('provider', 'gemini')
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();
        if (rawRow?.api_key) {
          try {
            storedKey = decryptFn(String(rawRow.api_key));
          } catch {
            storedKey = null;
          }
        }
      }

      if (!storedKey) {
        return res.status(404).json({
          success: false,
          status: 'not_connected',
          error: 'No saved Gemini API key found for your account.',
        });
      }

      const verification = await verifyFn(storedKey, { userId, userEmail });
      const nowIso = new Date().toISOString();
      const maskedKey = maskGeminiApiKey(storedKey);
      const credentialType = classifyCredentialFormat(storedKey);

      if (verification.success) {
        await supabase
          .from('user_api_keys')
          .update({
            status: 'active',
            last_tested_at: nowIso,
            last_success_at: nowIso,
            last_error: null,
            last_error_at: null,
            updated_at: nowIso,
          })
          .eq('user_id', userId)
          .eq('provider', 'gemini');

        await syncProfileAndWatchersOnVerify(supabase, userId, 'verified', null);

        return res.status(200).json({
          success: true,
          status: 'connected',
          verificationStatus: 'verified',
          maskedKey,
          credentialType,
          message: GEMINI_VERIFICATION_MESSAGES.SUCCESS,
          testResult: verification,
        });
      }

      if (verification.isTemporaryOutage) {
        const safeErr = redactSecretsInText(verification.message);
        await supabase
          .from('user_api_keys')
          .update({
            status: 'pending_verification',
            last_tested_at: nowIso,
            last_error: safeErr,
            last_error_at: nowIso,
            updated_at: nowIso,
          })
          .eq('user_id', userId)
          .eq('provider', 'gemini');

        await syncProfileAndWatchersOnVerify(supabase, userId, 'pending_verification', safeErr);

        return res.status(200).json({
          success: false,
          status: 'pending_verification',
          verificationStatus: 'pending_verification',
          maskedKey,
          credentialType,
          message: verification.message,
          testResult: verification,
        });
      }

      // 400 / 401 / 403 / 429
      const nextDbStatus = verification.httpStatus === 429 ? 'quota_exhausted' : 'invalid';
      const safeErr = redactSecretsInText(verification.message);
      await supabase
        .from('user_api_keys')
        .update({
          status: nextDbStatus,
          last_tested_at: nowIso,
          last_error: safeErr,
          last_error_at: nowIso,
          updated_at: nowIso,
        })
        .eq('user_id', userId)
        .eq('provider', 'gemini');

      if (nextDbStatus === 'invalid') {
        await syncProfileAndWatchersOnVerify(supabase, userId, 'invalid', safeErr);
      }

      return res.status(verification.httpStatus === 429 ? 429 : 400).json({
        success: false,
        status: verification.status,
        verificationStatus: nextDbStatus,
        maskedKey,
        credentialType,
        error: verification.message,
        testResult: verification,
      });
    }

    return res.status(400).json({
      success: false,
      error: `Unsupported action '${action}'.`,
    });
  } catch (err: any) {
    const safeMsg = sanitizeErrorMessage(err, 'Internal server error handling Gemini credential.');
    console.error('[Gemini Keys API] Error:', safeMsg);
    return res.status(500).json({
      success: false,
      error: safeMsg,
    });
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  return handleGeminiKeysRequest(req, res);
}
