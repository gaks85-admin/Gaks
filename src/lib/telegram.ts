async function getSupabase() {
  const { supabase } = await import('../supabaseClient.js');
  return supabase;
}

export interface TelegramConnection {
  id?: string;
  user_id?: string;
  telegram_chat_id?: string | null;
  telegram_chat_id_masked?: string | null;
  telegram_user_id?: string | null;
  telegram_user_id_masked?: string | null;
  telegram_username: string | null;
  connection_token?: string;
  connected: boolean;
  connected_at: string | null;
  created_at?: string;
  updated_at?: string | null;
  token_pending?: boolean;
  token_expires_at?: string | null;
  last_delivery?: {
    status: string;
    deliveredAt: string | null;
    errorDescription: string | null;
  } | null;
}

export interface TelegramApiOptions {
  accessToken?: string;
  fetchImpl?: typeof fetch;
}

/**
 * Helper to generate secure random token using Web Crypto (works in browser and Node 19+)
 */
export function generateSecureToken(): string {
  const array = new Uint8Array(24);
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj || typeof cryptoObj.getRandomValues !== 'function') {
    throw new Error('Secure random generator unavailable.');
  }
  cryptoObj.getRandomValues(array);
  return Array.from(array)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Resolves the active Telegram chat ID only when the connection is explicitly connected.
 */
export function resolveActiveTelegramChatId(
  connection: Pick<TelegramConnection, 'connected' | 'telegram_chat_id'> | null | undefined
): string | null {
  if (!connection || connection.connected !== true || !connection.telegram_chat_id) {
    return null;
  }
  return String(connection.telegram_chat_id);
}

function isMissingTableError(error: any): boolean {
  const code = String(error?.code || '');
  const msg = String(error?.message || '').toLowerCase();
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    (msg.includes('relation') && msg.includes('does not exist')) ||
    msg.includes('could not find the table')
  );
}

/**
 * LocalStorage Fallback helper for telegram connections
 */
function getLocalConnection(userId: string): TelegramConnection | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const connectionsStr = localStorage.getItem('gaks_telegram_connections') || '[]';
    const connections: TelegramConnection[] = JSON.parse(connectionsStr);
    return connections.find(c => c.user_id === userId) || null;
  } catch {
    return null;
  }
}

function saveLocalConnection(userId: string, connection: TelegramConnection) {
  try {
    if (typeof localStorage === 'undefined') return;
    const connectionsStr = localStorage.getItem('gaks_telegram_connections') || '[]';
    const connections: TelegramConnection[] = JSON.parse(connectionsStr);
    const index = connections.findIndex(c => c.user_id === userId);

    if (index !== -1) {
      connections[index] = connection;
    } else {
      connections.push(connection);
    }

    localStorage.setItem('gaks_telegram_connections', JSON.stringify(connections));
  } catch (e) {
    console.error('Error saving local telegram connection', e);
  }
}

function removeLocalConnection(userId: string) {
  try {
    if (typeof localStorage === 'undefined') return;
    const connectionsStr = localStorage.getItem('gaks_telegram_connections') || '[]';
    const connections: TelegramConnection[] = JSON.parse(connectionsStr);
    const filtered = connections.filter(c => c.user_id !== userId);
    localStorage.setItem('gaks_telegram_connections', JSON.stringify(filtered));
  } catch {
    // Non-fatal
  }
}

function clearPendingLocalToken(userId: string) {
  try {
    if (typeof localStorage === 'undefined') return;
    if (localStorage.getItem('gaks_pending_telegram_user') === userId) {
      localStorage.removeItem('gaks_pending_telegram_token');
      localStorage.removeItem('gaks_pending_telegram_user');
    }
  } catch {
    // Non-fatal
  }
}

async function resolveAccessToken(explicitToken?: string): Promise<string> {
  if (explicitToken) return explicitToken;
  try {
    const supabase = await getSupabase();
    const { data: sessionData } = await supabase.auth.getSession();
    return sessionData?.session?.access_token || '';
  } catch {
    return '';
  }
}

function isTransientNetworkError(error: any): boolean {
  if (!error) return false;
  const combined = `${error?.name || ''} ${error?.message || ''} ${error?.details || ''}`.toLowerCase();
  return (
    combined.includes('failed to fetch') ||
    combined.includes('fetch failed') ||
    combined.includes('networkerror') ||
    combined.includes('network request failed') ||
    combined.includes('load failed') ||
    combined.includes('econnreset') ||
    combined.includes('econnrefused') ||
    combined.includes('etimedout') ||
    combined.includes('aborterror')
  );
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Fetch connection details from Supabase (only falling back to LocalStorage if table is missing or offline)
 */
export async function getTelegramConnection(userId: string): Promise<{ data: TelegramConnection | null; isFallback: boolean; error: any }> {
  try {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      const local = getLocalConnection(userId);
      return { data: local, isFallback: true, error: null };
    }

    const supabase = await getSupabase();
    const retryDelays = [0, 350, 800];
    let lastData: any = null;
    let lastError: any = null;

    for (let attempt = 0; attempt < retryDelays.length; attempt++) {
      if (retryDelays[attempt] > 0) {
        await delayMs(retryDelays[attempt]);
      }
      const { data, error } = await supabase
        .from('telegram_connections')
        .select('*')
        .eq('user_id', userId);

      lastData = data;
      lastError = error;

      if (!error) {
        break;
      }

      if (isMissingTableError(error)) {
        const local = getLocalConnection(userId);
        return { data: local, isFallback: true, error: null };
      }

      if (!isTransientNetworkError(error) || attempt === retryDelays.length - 1) {
        break;
      }
    }

    if (lastError) {
      if (isTransientNetworkError(lastError)) {
        console.warn('Transient network issue loading Telegram connection; using cached state.');
        const local = getLocalConnection(userId);
        return { data: local, isFallback: true, error: null };
      }
      return { data: null, isFallback: false, error: lastError };
    }

    const connection = (lastData && lastData.length > 0) ? (lastData[0] as TelegramConnection) : null;
    if (connection && connection.connected) {
      saveLocalConnection(userId, connection);
    } else if (connection) {
      saveLocalConnection(userId, {
        ...connection,
        connected: false,
        connected_at: null,
        telegram_chat_id: null,
        telegram_user_id: null,
        telegram_username: null,
      });
    } else {
      // Authoritative empty result from Supabase: never leave stale connected cache behind
      removeLocalConnection(userId);
    }
    return { data: connection, isFallback: false, error: null };
  } catch (err: any) {
    const local = getLocalConnection(userId);
    return { data: local, isFallback: true, error: null };
  }
}

/**
 * Fetches authoritative Telegram connection status from the authenticated server endpoint.
 * Never returns connection_token.
 */
export async function getTelegramStatus(
  userId?: string,
  accessTokenOrOptions?: string | TelegramApiOptions
): Promise<{ data: TelegramConnection | null; error: any }> {
  const options: TelegramApiOptions =
    typeof accessTokenOrOptions === 'string'
      ? { accessToken: accessTokenOrOptions }
      : (accessTokenOrOptions || {});
  const fetchFn = options.fetchImpl || fetch;

  try {
    const token = await resolveAccessToken(options.accessToken);
    if (!token) {
      return {
        data: null,
        error: { message: 'Authentication required to check Telegram status.' },
      };
    }

    const response = await fetchFn('/api/telegram/status', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    let payload: any = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }

    if (!response.ok || !payload?.success || !payload?.connection) {
      return {
        data: null,
        error: { message: payload?.error || 'Failed to check Telegram connection status.' },
      };
    }

    const conn: TelegramConnection = {
      ...payload.connection,
      user_id: userId,
    };

    if (userId) {
      if (conn.connected) {
        saveLocalConnection(userId, conn);
        clearPendingLocalToken(userId);
      } else {
        removeLocalConnection(userId);
      }
    }

    return { data: conn, error: null };
  } catch (err: any) {
    return {
      data: null,
      error: { message: err?.message || 'Network error checking Telegram status.' },
    };
  }
}

export interface InitiateTelegramResult {
  token: string | null;
  deepLink: string | null;
  botUsername?: string;
  expiresAt?: string | null;
  alreadyConnected: boolean;
  error: any;
}

/**
 * Initiates a secure, short-lived, single-use Telegram connection link via the server API.
 * Refuses to fabricate localStorage-only tokens that the webhook cannot validate.
 */
export async function initiateTelegramConnection(
  userId: string,
  accessTokenOrOptions?: string | TelegramApiOptions
): Promise<InitiateTelegramResult> {
  const options: TelegramApiOptions =
    typeof accessTokenOrOptions === 'string'
      ? { accessToken: accessTokenOrOptions }
      : (accessTokenOrOptions || {});
  const fetchFn = options.fetchImpl || fetch;

  try {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return {
        token: null,
        deepLink: null,
        alreadyConnected: false,
        error: { message: 'You appear to be offline. Connect to the internet to link Telegram.' },
      };
    }

    const accessToken = await resolveAccessToken(options.accessToken);
    if (!accessToken) {
      return {
        token: null,
        deepLink: null,
        alreadyConnected: false,
        error: { message: 'Authentication required to connect Telegram.' },
      };
    }

    const response = await fetchFn('/api/telegram/connect', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({}),
    });

    let payload: any = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }

    if (!response.ok || !payload?.success) {
      return {
        token: null,
        deepLink: null,
        alreadyConnected: false,
        error: {
          message: payload?.error || 'Failed to generate Telegram connection link. Please try again.',
        },
      };
    }

    if (payload.alreadyConnected) {
      if (payload.connection && userId) {
        saveLocalConnection(userId, { ...payload.connection, user_id: userId });
      }
      return {
        token: null,
        deepLink: null,
        alreadyConnected: true,
        error: null,
      };
    }

    const token = typeof payload.token === 'string' ? payload.token : null;
    const deepLink = token ? (payload.deepLink || getTelegramDeepLink(token)) : null;

    if (!token || !deepLink) {
      return {
        token: null,
        deepLink: null,
        alreadyConnected: false,
        error: { message: 'Server did not return a valid Telegram verification link.' },
      };
    }

    return {
      token,
      deepLink,
      botUsername: payload.botUsername,
      expiresAt: payload.expiresAt || null,
      alreadyConnected: false,
      error: null,
    };
  } catch (err: any) {
    return {
      token: null,
      deepLink: null,
      alreadyConnected: false,
      error: { message: err?.message || 'Network error while initiating Telegram connection.' },
    };
  }
}

/**
 * Returns deep link URL to open in Telegram
 */
export function getTelegramDeepLink(token: string): string {
  return `https://t.me/Gaksai_bot?start=${token}`;
}

export interface DisconnectTelegramOptions {
  accessToken?: string;
  fetchImpl?: typeof fetch;
}

/**
 * Disconnects the user's Telegram account via the authenticated server endpoint.
 * Never fakes success if authentication or the database update fails.
 */
export async function disconnectTelegramConnection(
  userId: string,
  accessTokenOrOptions?: string | DisconnectTelegramOptions
): Promise<{ success: boolean; disconnectedAt?: string; error: any }> {
  const options: DisconnectTelegramOptions =
    typeof accessTokenOrOptions === 'string'
      ? { accessToken: accessTokenOrOptions }
      : (accessTokenOrOptions || {});

  const fetchFn = options.fetchImpl || fetch;

  try {
    let token = options.accessToken || '';
    if (!token) {
      const supabase = await getSupabase();
      const { data: sessionData } = await supabase.auth.getSession();
      token = sessionData?.session?.access_token || '';
    }

    if (!token) {
      return {
        success: false,
        error: { message: 'Authentication required to disconnect Telegram.' }
      };
    }

    const response = await fetchFn('/api/telegram/disconnect', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({})
    });

    let payload: any = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }

    if (!response.ok || !payload?.success) {
      return {
        success: false,
        error: {
          message: payload?.error || 'Failed to disconnect Telegram account.'
        }
      };
    }

    clearPendingLocalToken(userId);
    const existingLocal = getLocalConnection(userId);
    if (existingLocal) {
      saveLocalConnection(userId, {
        ...existingLocal,
        connected: false,
        connected_at: null,
        telegram_chat_id: null,
        telegram_user_id: null,
        telegram_username: null,
        updated_at: payload.disconnectedAt || new Date().toISOString()
      });
    }

    return {
      success: true,
      disconnectedAt: payload.disconnectedAt,
      error: null
    };
  } catch (err: any) {
    return {
      success: false,
      error: {
        message: err?.message || 'Network error while disconnecting Telegram.'
      }
    };
  }
}

