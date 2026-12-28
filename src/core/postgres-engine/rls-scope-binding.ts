/** Whether opt-in Postgres RLS source-scope binding (`GBRAIN_RLS_SCOPE_BINDING`) is enabled. */
export function rlsScopeBindingEnabled(): boolean {
  const v = process.env.GBRAIN_RLS_SCOPE_BINDING;
  return v === '1' || v === 'true';
}
