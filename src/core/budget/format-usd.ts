export function formatUsdAmount(usd: number): string {
  if (usd === 0 || (usd >= 0.01 && Math.abs(usd * 100 - Math.round(usd * 100)) < 1e-9)) {
    return `$${usd.toFixed(2)}`;
  }
  const digits = usd >= 0.01 ? 4 : Math.min(8, Math.max(5, 1 - Math.floor(Math.log10(usd))));
  const rounded = usd.toFixed(digits).replace(/0+$/, '').replace(/\.$/, '');
  return `$${rounded === '0' ? usd.toExponential(1) : rounded}`;
}
