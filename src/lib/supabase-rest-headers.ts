/** Builds server-side PostgREST auth headers for both Supabase key formats. */
export function createSupabaseRestHeaders(serviceRoleKey: string, additionalHeaders: HeadersInit = {}): Headers {
  const key = serviceRoleKey.trim();
  const headers = new Headers(additionalHeaders);
  headers.set('apikey', key);

  if (key.startsWith('eyJ')) {
    headers.set('Authorization', `Bearer ${key}`);
  } else {
    headers.delete('Authorization');
  }

  return headers;
}
