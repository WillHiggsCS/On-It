import { supabase } from '@/lib/supabase';

// Calls the `payments` Edge Function; the signed-in user's Firebase token is sent automatically.
export async function payments<T = { ok: true }>(body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke('payments', { body });
  if (error) {
    const detail = await (error as any).context?.json?.().catch(() => null);
    throw new Error(detail?.error ?? 'Could not reach the server. Please try again.');
  }
  return data as T;
}
