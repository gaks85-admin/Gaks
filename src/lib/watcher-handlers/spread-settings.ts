import { createClient } from '@supabase/supabase-js';
import {
  encodeAccountTypeWithSpread,
  normalizeSpreadProtectionSettings,
  validateSpreadProtectionSettingsInput
} from '../spread-units.js';
import { isMissingSpreadColumnsError } from '../preferences-persistence.js';
import { sanitizeErrorMessage } from '../secret-sanitizer.js';

const getSupabase = (token?: string) => {
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || 'https://wkujrqmxivljnuvumfau.supabase.co';
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.VITE_SUPABASE_ANON_KEY;

  if (!url || !key) {
    throw new Error('Supabase configuration missing');
  }

  const headers: Record<string, string> = {};
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  return createClient(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false
    },
    global: {
      headers
    }
  });
};

export default async function handler(req: any, res: any) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const authHeader = req.headers?.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.substring(7).trim() : '';

  if (!token) {
    return res.status(401).json({
      success: false,
      error: 'Authentication required to access spread protection settings.'
    });
  }

  try {
    const authClient = getSupabase();
    const { data: authData, error: authError } = await authClient.auth.getUser(token);
    const authUser = authData?.user;

    if (authError || !authUser?.id) {
      return res.status(401).json({
        success: false,
        error: 'Invalid or expired authentication session.'
      });
    }

    const requestedUserId = req.body?.userId || req.body?.user_id || req.query?.userId || req.query?.user_id;
    if (requestedUserId && String(requestedUserId) !== String(authUser.id)) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: cannot access or modify another user\'s spread settings.'
      });
    }

    const userScopedSupabase = getSupabase(token);

    if (req.method === 'GET') {
      const { data: prefs, error: fetchErr } = await userScopedSupabase
        .from('trading_preferences')
        .select('*')
        .eq('user_id', authUser.id)
        .maybeSingle();

      if (fetchErr) {
        return res.status(500).json({
          success: false,
          error: sanitizeErrorMessage(fetchErr, 'Failed to load spread protection settings.')
        });
      }

      const normalized = normalizeSpreadProtectionSettings(prefs);
      return res.status(200).json({
        success: true,
        settings: {
          high_spread_protection_enabled: normalized.enabled,
          max_spread_pips: normalized.defaultMaxSpread,
          symbol_spread_limits: normalized.symbolSpreadLimits
        }
      });
    }

    if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
      const validation = validateSpreadProtectionSettingsInput(req.body);
      if (!validation.valid || !validation.normalized) {
        return res.status(400).json({
          success: false,
          error: validation.error || 'Invalid spread protection settings.'
        });
      }

      const nowIso = new Date().toISOString();
      const { data: existingRow, error: existingErr } = await userScopedSupabase
        .from('trading_preferences')
        .select('user_id, account_type')
        .eq('user_id', authUser.id)
        .maybeSingle();

      if (existingErr) {
        return res.status(500).json({
          success: false,
          error: sanitizeErrorMessage(existingErr, 'Failed to inspect existing preferences.')
        });
      }

      const updatedAccountType = encodeAccountTypeWithSpread(
        existingRow?.account_type || 'personal',
        validation.normalized
      );

      if (existingRow) {
        // Update ONLY spread protection fields (+ account_type metadata) so no other user preferences are overwritten
        const { error: updateErr } = await userScopedSupabase
          .from('trading_preferences')
          .update({
            account_type: updatedAccountType,
            high_spread_protection_enabled: validation.normalized.high_spread_protection_enabled,
            max_spread_pips: validation.normalized.max_spread_pips,
            symbol_spread_limits: validation.normalized.symbol_spread_limits,
            updated_at: nowIso
          })
          .eq('user_id', authUser.id);

        if (updateErr) {
          if (isMissingSpreadColumnsError(updateErr)) {
            const { error: fallbackUpdateErr } = await userScopedSupabase
              .from('trading_preferences')
              .update({
                account_type: updatedAccountType,
                updated_at: nowIso
              })
              .eq('user_id', authUser.id);

            if (fallbackUpdateErr) {
              return res.status(500).json({
                success: false,
                error: sanitizeErrorMessage(fallbackUpdateErr, 'Failed to save spread protection settings.')
              });
            }
          } else {
            return res.status(500).json({
              success: false,
              error: sanitizeErrorMessage(updateErr, 'Failed to save spread protection settings.')
            });
          }
        }
      } else {
        const { error: insertErr } = await userScopedSupabase
          .from('trading_preferences')
          .insert({
            user_id: authUser.id,
            account_type: updatedAccountType,
            high_spread_protection_enabled: validation.normalized.high_spread_protection_enabled,
            max_spread_pips: validation.normalized.max_spread_pips,
            symbol_spread_limits: validation.normalized.symbol_spread_limits,
            updated_at: nowIso
          });

        if (insertErr) {
          if (isMissingSpreadColumnsError(insertErr)) {
            const { error: fallbackInsertErr } = await userScopedSupabase
              .from('trading_preferences')
              .insert({
                user_id: authUser.id,
                account_type: updatedAccountType,
                updated_at: nowIso
              });

            if (fallbackInsertErr) {
              return res.status(500).json({
                success: false,
                error: sanitizeErrorMessage(fallbackInsertErr, 'Failed to create spread protection settings.')
              });
            }
          } else {
            return res.status(500).json({
              success: false,
              error: sanitizeErrorMessage(insertErr, 'Failed to create spread protection settings.')
            });
          }
        }
      }

      return res.status(200).json({
        success: true,
        settings: validation.normalized
      });
    }

    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  } catch (err: any) {
    return res.status(500).json({
      success: false,
      error: sanitizeErrorMessage(err, 'Internal error handling spread settings.')
    });
  }
}
