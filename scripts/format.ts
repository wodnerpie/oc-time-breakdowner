/** Human-readable duration formatting for CLI output and logs. */
export function formatMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "—"
  const abs = Math.abs(ms)
  if (abs < 1000) return `${Math.round(ms)}ms`
  if (abs < 60_000) return `${(ms / 1000).toFixed(abs < 10_000 ? 2 : 1)}s`
  if (abs < 3_600_000) {
    const m = Math.floor(abs / 60_000)
    const s = Math.round((abs % 60_000) / 1000)
    return `${ms < 0 ? "-" : ""}${m}m ${String(s).padStart(2, "0")}s`
  }
  const h = Math.floor(abs / 3_600_000)
  const m = Math.round((abs % 3_600_000) / 60_000)
  return `${ms < 0 ? "-" : ""}${h}h ${String(m).padStart(2, "0")}m`
}
