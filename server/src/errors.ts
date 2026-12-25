/** Central place for unexpected server errors: logged with their stack, and counted for metrics. */

let total = 0;

export function reportError(where: string, err: unknown): void {
  total++;
  const e = err instanceof Error ? err : new Error(String(err));
  console.error(`[bump-club] error in ${where}: ${e.stack ?? e.message}`);
}

/** Unexpected errors since the server started. */
export function errorCount(): number {
  return total;
}
