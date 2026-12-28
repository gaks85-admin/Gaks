type VercelRequest = any;
type VercelResponse = any;
import { createClient } from '@supabase/supabase-js';
import { z } from 'zod';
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
import {
  applyStrictCorsHeaders,
  geminiKeysRateLimiter,
  getClientIp,
} from '../../src/lib/security-http.js';
import {
  getAdminMonitoringSettings,
  recordThresholdedSignal,
  reportDatabaseMonitoringFailure,
  reportMonitoringEvent,
} from '../../src/lib/admin-monitoring.js';

const RECENT_VERIFIED_TTL_MS = 120_000;
const recentVerificationCache = new Map<string, { result: GeminiVerificationResponse; expiresAt: number }>();

const GeminiKeysPostSchema = z.object({
  action: z.enum(['test', 'save', 'verify_saved']).default('test'),
  apiKey: z.string().max(512).optional(),
  forceVerify: z.boolean().optional(),
});

export interface GeminiKeysHandlerDeps {
  supabase?: any;
  verifyCredential?: typeof verifyGeminiCredential;
  encryptKey?: typeof encryptGeminiKey;
  decryptKey?: typeof decryptGeminiKey;
  disableRateLimit?: boolean;
}

function extractBearerToken(req: VercelRequest): string {
  const authHeader = String(req?.headers?.authorization || req?.headers?.Authorization || '');
  if (!authHeader.startsWith('Bearer ')) return '';
  return authHeader.slice(7).trim();
}

function getSupabaseServerClient() {
  const url =
    process.env.SUPABASE_URL ||
    process.env.VITE_SUPABASE_URL ||
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    '';

  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!url || !serviceRoleKey) {
    throw new Error(
      'Server Supabase configuration missing (SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required).'
    );
  }

  return createClient(url, serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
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
  applyStrictCorsHeaders(req, res, 'GET, POST, DELETE, OPTIONS');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (!deps.disableRateLimit) {
    const ipRate = geminiKeysRateLimiter.check(`gemini-ip:${getClientIp(req)}`);
    if (!ipRate.allowed) {
      res.setHeader('Retry-After', String(ipRate.retryAfterSeconds));
      const { settings } = await getAdminMonitoringSettings(deps.supabase);
      const secCounter = await recordThresholdedSignal({
        counterKey: 'security:gemini_credential_rate_burst',
        windowSeconds: 300,
        actor: getClientIp(req),
        supabase: deps.supabase,
      });
      if (secCounter.count >= settings.thresholds.securityFailureThreshold) {
        await reportMonitoringEvent({
          incidentKey: 'security:credential_management_burst',
          category: 'security',
          service: 'Gemini Credential Endpoint',
          event: 'Suspicious Credential-Management Activity',
          severity: 'WARNING',
          status: `${secCounter.count} rate-limited credential requests across ${secCounter.uniqueActorCount} IP(s) in 5m`,
          impact: 'Potential credential stuffing or automated probing on /api/gemini/keys.',
          action: 'Review IP rate limits and recent account authentication events.',
          supabase: deps.supabase,
        });
      }
      return res.status(429).json({
        success: false,
        error: 'Too many requests. Please try again shortly.',
      });
    }
  }

  const bearerToken = extractBearerToken(req);
  if (!bearerToken) {
    return res.status(401).json({
      success: false,
      error: 'Authentication required.',
    });
  }

  let supabase: any;
  try {
    supabase = deps.supabase || getSupabaseServerClient();
  } catch (cfgErr: any) {
    console.error('[Gemini Keys API] Config error:', sanitizeErrorMessage(cfgErr));
    return res.status(500).json({
      success: false,
      error: 'Server configuration error while managing Gemini credentials.',
    });
  }

  const verifyFn = deps.verifyCredential || verifyGeminiCredential;
  const encryptFn = deps.encryptKey || encryptGeminiKey;
  const decryptFn = deps.decryptKey || decryptGeminiKey;

  let userId = '';
  let userEmail = '';
  try {
    const { data: authData, error: authError } = await supabase.auth.getUser(bearerToken);
    if (authError || !authData?.user?.id) {
      const { settings } = await getAdminMonitoringSettings(supabase);
      const authFailCounter = await recordThresholdedSignal({
        counterKey: 'security:auth_failures_endpoints',
        windowSeconds: 300,
        actor: getClientIp(req),
        supabase,
      });
      if (authFailCounter.count >= settings.thresholds.securityFailureThreshold) {
        await reportMonitoringEvent({
          incidentKey: 'security:repeated_auth_failures',
          category: 'security',
          service: 'API Auth Guard',
          event: 'Repeated Authentication Failures',
          severity: authFailCounter.count >= settings.thresholds.securityFailureThreshold * 2 ? 'CRITICAL' : 'WARNING',
          status: `${authFailCounter.count} rejected bearer tokens across ${authFailCounter.uniqueActorCount} source(s) in 5m`,
          impact: 'Repeated invalid authentication attempts against protected user API endpoints.',
          action: 'Check Supabase auth logs for brute-force or token replay activity.',
          supabase,
        });
      }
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

  if (!deps.disableRateLimit) {
    const userRate = geminiKeysRateLimiter.check(`gemini-user:${userId}`);
    if (!userRate.allowed) {
      res.setHeader('Retry-After', String(userRate.retryAfterSeconds));
      const { settings } = await getAdminMonitoringSettings(supabase);
      const secCounter = await recordThresholdedSignal({
        counterKey: 'security:gemini_credential_rate_burst',
        windowSeconds: 300,
        actor: userId,
        supabase,
      });
      if (secCounter.count >= settings.thresholds.securityFailureThreshold) {
        await reportMonitoringEvent({
          incidentKey: 'security:credential_management_burst',
          category: 'security',
          service: 'Gemini Credential Endpoint',
          event: 'Suspicious Credential-Management Activity',
          severity: 'WARNING',
          status: `${secCounter.count} credential rate-limit violations in 5m`,
          impact: 'Abnormally high credential mutation/test frequency detected.',
          action: 'Verify recent account activity; rate limits are holding.',
          supabase,
        });
      }
      return res.status(429).json({
        success: false,
        error: 'Rate limit exceeded for Gemini credential operations. Please wait a moment.',
      });
    }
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
    const rawBody = req.body && typeof req.body === 'object' ? req.body : {};
    const parsedBody = GeminiKeysPostSchema.safeParse({
      action: typeof rawBody.action === 'string' ? rawBody.action.trim().toLowerCase() : 'test',
      apiKey: typeof rawBody.apiKey === 'string' ? rawBody.apiKey.trim() : undefined,
      forceVerify: typeof rawBody.forceVerify === 'boolean' ? rawBody.forceVerify : undefined,
    });
    if (!parsedBody.success) {
      return res.status(400).json({
        success: false,
        error: 'Invalid request payload for Gemini credential operation.',
      });
    }
    const { action, apiKey, forceVerify } = parsedBody.data;
    const rawKey = apiKey || '';
    const body = { ...rawBody, forceVerify };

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
          void reportDatabaseMonitoringFailure({
            operation: 'user_api_keys_upsert',
            service: 'Supabase Database',
            error: dbErr,
            supabase,
          });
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
