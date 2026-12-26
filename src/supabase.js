import { createClient } from '@supabase/supabase-js';

const url = process.env.SUPABASE_URL?.trim();
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
const anonKey = process.env.SUPABASE_ANON_KEY?.trim();

if (url && !serviceRoleKey || !url && serviceRoleKey) {
  throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be configured together.');
}

export const supabase = url && serviceRoleKey
  ? createClient(url, serviceRoleKey, { auth: { autoRefreshToken: false, persistSession: false } })
  : null;

// Keep password sign-in state separate from the service-role client used by admin and data operations.
export const supabaseAuth = url && (anonKey || serviceRoleKey)
  ? createClient(url, anonKey || serviceRoleKey, { auth: { autoRefreshToken: false, persistSession: false } })
  : null;

export const createIsolatedAuthClient = () => (url && (anonKey || serviceRoleKey)
  ? createClient(url, anonKey || serviceRoleKey, { auth: { autoRefreshToken: false, persistSession: false } })
  : null);

export const supabaseAuthFallback = url && anonKey && serviceRoleKey
  ? createClient(url, serviceRoleKey, { auth: { autoRefreshToken: false, persistSession: false } })
  : null;
