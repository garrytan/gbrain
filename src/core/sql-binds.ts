export function bindParam(params: unknown[], value: unknown): string {
  params.push(value);
  return `$${params.length}`;
}
