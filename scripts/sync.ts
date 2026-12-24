/**
 * Developer utility: run an incremental sync against a database and print a summary.
 *
 *   bun run scripts/sync.ts [--force] [--db <path>] [--cache <dir>]
 */
import { Engine } from "../src/server/engine.ts"
import { formatMs } from "./format.ts"

const args = process.argv.slice(2)
const flag = (name: string) => args.includes(name)
const opt = (name: string) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}

const engine = new Engine({ dbPath: opt("--db"), cacheDir: opt("--cache") })
const status = engine.sourceStatus()
console.log("source:", status.path, status.exists ? `${(status.sizeBytes! / 1024 / 1024).toFixed(1)} MB` : "MISSING")
console.log("tables:", status.schema.tables.join(", "), "| event rows:", status.eventRows, "| latest version:", status.opencodeVersion)
const result = await engine.ensureSynced({ force: flag("--force"), maxAgeMs: 0, onProgress: (d, t) => process.stdout.write(`\r  extracting ${d}/${t}`) })
console.log("\nsync:", JSON.stringify(result, null, 2))
const dataset = engine.dataset()
console.log(`cached: ${dataset.sessions.length} sessions, ${dataset.steps.length} steps, ${dataset.tools.length} tools, ${dataset.compactions.length} compactions, ${dataset.shells.length} shells, ${dataset.turns.length} turns`)
const overview = engine.overview({ range: { kind: "all" } })
console.log("\n=== ALL TIME ===")
console.log(`active ${formatMs(overview.active.ms)} | work ${formatMs(overview.active.workMs)} | steps ${overview.active.steps} | tools ${overview.active.tools} | sessions ${overview.scope.sessions}`)
for (const c of overview.categories) console.log(`  ${c.key.padEnd(10)} ${(c.share * 100).toFixed(1).padStart(5)}%  wall ${formatMs(c.wallMs).padStart(10)}  work ${formatMs(c.workMs).padStart(10)}  n=${c.count}  median=${formatMs(c.medianMs)}  p90=${formatMs(c.p90Ms)}  [${c.reliability}]`)
console.log("TTFT:", JSON.stringify(overview.ttft.effective), "coverage", JSON.stringify(overview.ttft.coverage))
console.log("GEN:", JSON.stringify(overview.generation.effective), "speed", overview.generation.speed, "tps")
console.log("SHELL:", JSON.stringify(overview.shell.summary))
console.log("MODELS:")
for (const m of overview.models.slice(0, 8)) console.log(`  ${m.key} steps=${m.steps} ttftMed=${formatMs(m.ttftMedianMs)} p90=${formatMs(m.ttftP90Ms)} speed=${m.tokensPerSecMedian} attributed=${formatMs(m.attributedMs)} (${(m.share * 100).toFixed(1)}%)`)
console.log("NOTES:")
for (const n of overview.notes) console.log(" -", n)
engine.close()
