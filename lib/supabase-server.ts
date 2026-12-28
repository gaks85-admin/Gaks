import { createClient, SupabaseClient } from '@supabase/supabase-js';

let supabaseInstance: SupabaseClient | null = null;

export function getSupabase(): SupabaseClient {
  if (!supabaseInstance) {
    const url =
      process.env.SUPABASE_URL ||
      process.env.VITE_SUPABASE_URL ||
      process.env.NEXT_PUBLIC_SUPABASE_URL ||
      '';
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
    const fallbackAnonKey =
      process.env.NODE_ENV === 'production'
        ? ''
        : process.env.SUPABASE_ANON_KEY ||
          process.env.VITE_SUPABASE_ANON_KEY ||
          process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
          '';
    const key = serviceRoleKey || fallbackAnonKey;

    if (!url || !key) {
      throw new Error(
        'Server Supabase configuration missing: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.'
      );
    }

    if (!serviceRoleKey) {
      console.warn(
        '[Supabase Server] SUPABASE_SERVICE_ROLE_KEY is unset in non-production runtime; falling back to anon key.'
      );
    }

    supabaseInstance = createClient(url, key, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });
  }
  return supabaseInstance;
}
