import { encodeAccountTypeWithSpread } from './spread-units.js';
import {
  encodeAccountTypeWithZoneMode,
  normalizeZoneBoundaryMode,
  ZoneBoundaryMode
} from './zone-settings.js';

export interface SpreadPayloadValues {
  high_spread_protection_enabled: boolean;
  max_spread_pips: number;
  symbol_spread_limits: Record<string, number>;
}

export interface SaveTradingPreferencesParams {
  userId: string;
  payload: Record<string, any>;
  spreadSettings?: SpreadPayloadValues;
  zoneBoundaryMode?: ZoneBoundaryMode;
}

export interface SaveTradingPreferencesResult {
  success: boolean;
  data: Record<string, any> | null;
  errorMessage?: string;
  isNetworkError?: boolean;
  isAuthError?: boolean;
  persistedViaAccountTypeFallback?: boolean;
}

const OPTIONAL_PREFERENCE_COLUMNS = [
  'high_spread_protection_enabled',
  'max_spread_pips',
  'symbol_spread_limits',
  'max_daily_loss',
  'zone_boundary_mode'
] as const;

export function isMissingSpreadColumnsError(err: any): boolean {
  if (!err) return false;
  const code = String(err?.code || '').trim().toUpperCase();
  const message = String(err?.message || err || '');
  const lower = message.toLowerCase();

  const mentionsOptionalCol = OPTIONAL_PREFERENCE_COLUMNS.some((col) => lower.includes(col));
  if (mentionsOptionalCol && (code === '42703' || code === 'PGRST204' || lower.includes('does not exist') || lower.includes('schema cache'))) {
    return true;
  }
  if ((code === '42703' || code === 'PGRST204') && lower.includes('trading_preferences') && mentionsOptionalCol) {
    return true;
  }
  return false;
}

export function formatActionablePreferencesError(err: any): {
  message: string;
  isNetworkError: boolean;
  isAuthError: boolean;
} {
  const rawMessage = String(err?.message || err || 'Unknown remote database error').trim();
  const code = String(err?.code || '').trim();
  const status = Number(err?.status || err?.statusCode || 0);
  const lower = rawMessage.toLowerCase();

  const isNetworkError =
    lower.includes('failed to fetch') ||
    lower.includes('networkerror') ||
    lower.includes('network request failed') ||
    lower.includes('load failed') ||
    lower.includes('fetch failed') ||
    lower.includes('econnreset') ||
    lower.includes('etimedout') ||
    lower.includes('timeout');

  if (isNetworkError) {
    return {
      message: `Network error while saving remotely (local copy retained): ${rawMessage}`,
      isNetworkError: true,
      isAuthError: false
    };
  }

  const isAuthError =
    status === 401 ||
    status === 403 ||
    code === '42501' ||
    code === 'PGRST301' ||
    lower.includes('row-level security') ||
    lower.includes('jwt') ||
    lower.includes('not authenticated') ||
    lower.includes('invalid api key') ||
    lower.includes('permission denied');

  if (isAuthError) {
    return {
      message: `Authentication or permission denied (${code || status || 'RLS'}). Local copy retained — please sign in again and retry: ${rawMessage}`,
      isNetworkError: false,
      isAuthError: true
    };
  }

  return {
    message: `Could not save to remote server (local copy retained): ${rawMessage}${code ? ` [${code}]` : ''}`,
    isNetworkError: false,
    isAuthError: false
  };
}

async function executeUpsertWithConfirmation(
  supabaseClient: any,
  upsertPayload: Record<string, any>
): Promise<{ data: any; error: any }> {
  const query = supabaseClient
    .from('trading_preferences')
    .upsert(upsertPayload, { onConflict: 'user_id' });

  if (query && typeof query.select === 'function') {
    const selected = query.select('*');
    if (selected && typeof selected.maybeSingle === 'function') {
      return await selected.maybeSingle();
    }
    const res = await selected;
    const row = Array.isArray(res?.data) ? (res.data[0] ?? null) : (res?.data ?? null);
    return { data: row, error: res?.error ?? null };
  }

  const res = await query;
  if (res?.error) {
    return { data: null, error: res.error };
  }
  const row = Array.isArray(res?.data) ? (res.data[0] ?? null) : (res?.data ?? upsertPayload);
  return { data: row, error: null };
}

/**
 * Executes an authenticated Supabase upsert on `public.trading_preferences` with write confirmation.
 * Automatically preserves High Spread Protection thresholds in `account_type` metadata and retries
 * without unmigrated optional columns if the remote database schema lacks the newer columns.
 */
export async function saveTradingPreferencesRemote(
  supabaseClient: any,
  params: SaveTradingPreferencesParams
): Promise<SaveTradingPreferencesResult> {
  if (!supabaseClient) {
    return {
      success: false,
      data: null,
      errorMessage: 'Supabase client is unavailable. Local copy retained.'
    };
  }

  if (!params?.userId || !String(params.userId).trim()) {
    return {
      success: false,
      data: null,
      errorMessage: 'Authenticated user session is required to save remotely. Local copy retained.',
      isAuthError: true
    };
  }

  const spreadSettings = params.spreadSettings;
  const fullPayload: Record<string, any> = {
    ...params.payload,
    user_id: params.userId
  };

  if (spreadSettings) {
    fullPayload.account_type = encodeAccountTypeWithSpread(
      fullPayload.account_type || 'personal',
      spreadSettings
    );
    fullPayload.high_spread_protection_enabled = spreadSettings.high_spread_protection_enabled;
    fullPayload.max_spread_pips = spreadSettings.max_spread_pips;
    fullPayload.symbol_spread_limits = spreadSettings.symbol_spread_limits;
  }

  const effectiveZoneMode = params.zoneBoundaryMode ?? (
    typeof fullPayload.zone_boundary_mode === 'string' && fullPayload.zone_boundary_mode.trim()
      ? normalizeZoneBoundaryMode(fullPayload.zone_boundary_mode)
      : undefined
  );
  if (effectiveZoneMode) {
    fullPayload.account_type = encodeAccountTypeWithZoneMode(
      fullPayload.account_type || 'personal',
      effectiveZoneMode
    );
    fullPayload.zone_boundary_mode = effectiveZoneMode;
  }

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const { data, error } = await executeUpsertWithConfirmation(supabaseClient, fullPayload);

      if (!error) {
        if (!data) {
          return {
            success: false,
            data: null,
            errorMessage: 'Remote database did not return a confirmed preferences record. Local copy retained.'
          };
        }
        return {
          success: true,
          data,
          persistedViaAccountTypeFallback: false
        };
      }

      if (isMissingSpreadColumnsError(error)) {
        const corePayload = { ...fullPayload };
        delete corePayload.high_spread_protection_enabled;
        delete corePayload.max_spread_pips;
        delete corePayload.symbol_spread_limits;
        delete corePayload.max_daily_loss;
        delete corePayload.zone_boundary_mode;

        const fallbackRes = await executeUpsertWithConfirmation(supabaseClient, corePayload);
        if (!fallbackRes.error) {
          if (!fallbackRes.data) {
            return {
              success: false,
              data: null,
              errorMessage: 'Remote database did not confirm the saved preferences record. Local copy retained.'
            };
          }
          return {
            success: true,
            data: fallbackRes.data,
            persistedViaAccountTypeFallback: true
          };
        }

        const formattedFallbackErr = formatActionablePreferencesError(fallbackRes.error);
        return {
          success: false,
          data: null,
          errorMessage: formattedFallbackErr.message,
          isNetworkError: formattedFallbackErr.isNetworkError,
          isAuthError: formattedFallbackErr.isAuthError
        };
      }

      const formatted = formatActionablePreferencesError(error);
      if (formatted.isNetworkError && attempt < 2) {
        await new Promise((r) => setTimeout(r, 400));
        continue;
      }

      return {
        success: false,
        data: null,
        errorMessage: formatted.message,
        isNetworkError: formatted.isNetworkError,
        isAuthError: formatted.isAuthError
      };
    } catch (netErr: any) {
      const formatted = formatActionablePreferencesError(netErr);
      if (formatted.isNetworkError && attempt < 2) {
        await new Promise((r) => setTimeout(r, 400));
        continue;
      }
      return {
        success: false,
        data: null,
        errorMessage: formatted.message,
        isNetworkError: formatted.isNetworkError,
        isAuthError: formatted.isAuthError
      };
    }
  }

  return {
    success: false,
    data: null,
    errorMessage: 'Could not save to remote server (local copy retained).'
  };
}
