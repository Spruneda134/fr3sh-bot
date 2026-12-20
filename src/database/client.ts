import { createClient } from "@supabase/supabase-js";

export function createSupabaseClient(url: string, secretKey: string, fetcher: typeof fetch = fetch) {
  if (!url || !secretKey) return null;
  return createClient(url, secretKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { "X-Client-Info": "fr3sh-fc-bot" }, fetch: fetcher }
  });
}
