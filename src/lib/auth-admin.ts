import { SupabaseClient } from '@supabase/supabase-js';
import {
  getAdminMonitoringSettings,
  recordThresholdedSignal,
  reportDatabaseMonitoringFailure,
  reportMonitoringEvent,
  sanitizeMonitoringText,
} from './admin-monitoring.js';
import { getClientIp } from './security-http.js';

export const ADMIN_EMAIL = 'gaks6535@gmail.com';

export interface AdminAuthResult {
  isAdmin: boolean;
  user: any | null;
  userId: string | null;
  email: string | null;
  error?: string;
  statusCode?: number;
}

/**
 * Centralized server-side admin authorization verification.
 * Verifies that the bearer token is valid and belongs to an authorized administrator in public.app_admins.
 * Does NOT trust client-side claims, query params, or body parameters.
 */
export async function verifyAdminAuth(
  req: any,
  supabase: SupabaseClient
): Promise<AdminAuthResult> {
  const authHeader = req.headers?.authorization || req.headers?.Authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.substring(7).trim() : authHeader.trim();
  const routeLabel = sanitizeMonitoringText(req?.url || req?.path || '/api/admin', 80);
  const clientIp = getClientIp(req);

  if (!token) {
    return {
      isAdmin: false,
      user: null,
      userId: null,
      email: null,
      error: 'Unauthorized',
      statusCode: 401
    };
  }

  try {
    // 1. Verify the Supabase JWT cryptographically
    const { data: { user }, error: authError } = await supabase.auth.getUser(token);
    if (authError || !user) {
      try {
        const { settings } = await getAdminMonitoringSettings(supabase);
        const counter = await recordThresholdedSignal({
          counterKey: 'security:admin_auth_failures:5m',
          windowSeconds: 300,
          actor: clientIp,
          supabase,
        });
        if (counter.count >= settings.thresholds.securityFailureThreshold) {
          await reportMonitoringEvent({
            incidentKey: 'security:suspicious_admin_login',
            category: 'security',
            service: 'Admin Auth Guard',
            event: 'Repeated Failed Admin Auth Attempts',
            severity: counter.count >= settings.thresholds.securityFailureThreshold * 2 ? 'CRITICAL' : 'WARNING',
            status: `${counter.count} rejected admin auth tokens across ${counter.uniqueActorCount} source(s) in 5m (Route: ${routeLabel})`,
            impact: 'Repeated unauthorized attempts to authenticate against admin endpoints.',
            action: 'Audit access logs and verify no admin session tokens were exposed.',
            supabase,
          });
        }
      } catch {
        // Non-fatal
      }

      return {
        isAdmin: false,
        user: null,
        userId: null,
        email: null,
        error: 'Unauthorized',
        statusCode: 401
      };
    }

    // 2. Determine identity ONLY from verified user.id and email
    const userId = user.id;
    const userEmail = (user.email || '').toLowerCase().trim();
    const isPrimaryAdmin = userEmail === ADMIN_EMAIL.toLowerCase().trim();

    if (!isPrimaryAdmin) {
      // 3. Query authoritative public.app_admins table for secondary admins
      const { data: adminRecord, error: adminErr } = await supabase
        .from('app_admins')
        .select('user_id')
        .eq('user_id', userId)
        .maybeSingle();

      if (adminErr) {
        console.error('[ADMIN AUTH] app_admins lookup failed:', adminErr.message);
        void reportDatabaseMonitoringFailure({
          operation: 'app_admins_lookup',
          service: 'Supabase Database',
          error: adminErr,
          supabase,
        });
        return {
          isAdmin: false,
          user,
          userId,
          email: user.email || null,
          error: 'Internal Server Error',
          statusCode: 500
        };
      }

      if (!adminRecord) {
        try {
          const { settings } = await getAdminMonitoringSettings(supabase);
          const counter = await recordThresholdedSignal({
            counterKey: 'security:unauthorized_admin_access:5m',
            windowSeconds: 300,
            actor: userId,
            supabase,
          });
          if (counter.count >= Math.max(2, Math.min(3, settings.thresholds.securityFailureThreshold))) {
            await reportMonitoringEvent({
              incidentKey: 'security:unauthorized_admin_endpoint',
              category: 'security',
              service: 'Admin Endpoint RBAC',
              event: 'Unauthorized Admin Endpoint Access Attempts',
              severity: 'WARNING',
              status: `${counter.count} forbidden admin endpoint requests from ${counter.uniqueActorCount} non-admin account(s) in 5m (Route: ${routeLabel})`,
              impact: 'Authenticated non-admin session(s) attempted to invoke admin-only routes.',
              action: 'Review admin endpoint access controls and account activity.',
              supabase,
            });
          }
        } catch {
          // Non-fatal
        }

        return {
          isAdmin: false,
          user,
          userId,
          email: user.email || null,
          error: 'Forbidden',
          statusCode: 403
        };
      }
    }

    // Attach verified user info to request for downstream handlers
    if (req) {
      req.user = user;
      req.userId = userId;
    }

    return {
      isAdmin: true,
      user,
      userId,
      email: user.email || null
    };
  } catch (err: any) {
    console.error('[ADMIN AUTH] Unexpected verification error:', err);
    return {
      isAdmin: false,
      user: null,
      userId: null,
      email: null,
      error: 'Internal Server Error',
      statusCode: 500
    };
  }
}

