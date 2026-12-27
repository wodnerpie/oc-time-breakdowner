/**
 * OpenCode V2 server entry point (`@opencode/plugin` Promise API).
 *
 * Installing this package gives OpenCode:
 *  - a read-only analytics cache of the local session database (incremental),
 *  - a live-event collector that fills timing gaps the database omits,
 *  - six RPC methods the Desktop dashboard calls through Server.RpcAsync (including the
 *    lightweight live-state refresh used for real-time updates),
 *  - and a ./gui-experimental Psychoscript dashboard that Desktop adopts.
 *
 * OpenCode activates config plugins once per Location (workspace). Every
 * activation in this process shares one runtime, one cache connection and one
 * background sync through `globalThis`; the runtime closes when the last
 * activation is disposed.
 */
import { Plugin } from "@opencode/plugin"
import { Engine } from "./src/server/engine.ts"
import { LiveCollector } from "./src/server/live.ts"
import { createHandlers, rpcDefinition } from "./src/server/rpc.ts"

interface SharedRuntime {
  /** Identifies the loaded module generation that created this runtime (changes on every plugin reload). */
  gen: string
  engine: Engine
  collector: LiveCollector
  handlers: ReturnType<typeof createHandlers>
  refs: number
}

const RUNTIME_KEY = Symbol.for("oc-time-breakdowner.runtime.v1")
// A fresh id per evaluation of this module. When OpenCode reloads the plugin after a file change,
// the new module evaluation gets a new generation and builds its own runtime instead of reusing
// the previous (older) code's engine; the old runtime closes once its last activation disposes.
const GENERATION = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`

function acquireRuntime(options: { dbPath?: string; cacheDir?: string }): SharedRuntime {
  const scope = globalThis as unknown as Record<symbol, SharedRuntime | undefined>
  let runtime = scope[RUNTIME_KEY]
  if (!runtime || runtime.gen !== GENERATION) {
    const engine = new Engine({ dbPath: options.dbPath, cacheDir: options.cacheDir })
    const collector = new LiveCollector(engine.cache)
    runtime = { gen: GENERATION, engine, collector, handlers: createHandlers(engine, collector), refs: 0 }
    scope[RUNTIME_KEY] = runtime
  }
  runtime.refs++
  return runtime
}

function releaseRuntime(runtime: SharedRuntime) {
  runtime.refs--
  if (runtime.refs > 0) return
  const scope = globalThis as unknown as Record<symbol, SharedRuntime | undefined>
  if (scope[RUNTIME_KEY] === runtime) delete scope[RUNTIME_KEY]
  runtime.collector.stop()
  runtime.engine.close()
}

export default Plugin.define({
  id: "oc-time-breakdowner",
  setup: async (ctx) => {
    const options = (ctx.options ?? {}) as Record<string, unknown>
    const runtime = acquireRuntime({
      dbPath: typeof options.dbPath === "string" ? options.dbPath : undefined,
      cacheDir: typeof options.cacheDir === "string" ? options.cacheDir : undefined,
    })
    const { engine, collector, handlers } = runtime

    await ctx.rpc.register(rpcDefinition, handlers as any)

    // Initial history reconstruction runs in the background so server startup is never
    // blocked by a large database. Concurrent activations share the same sync promise.
    const initial = engine
      .ensureSynced({ maxAgeMs: 0, extraDirty: collector.dirtySessionIds() })
      .then((result) => {
        if (result.ok && !result.skipped) {
          console.log(
            `[oc-time-breakdowner] cache ready: ${result.extracted} session(s) extracted in ${result.durationMs} ms (${engine.dataset().steps.length} steps, ${engine.dataset().tools.length} tools)`,
          )
        } else if (!result.ok && result.error) {
          console.warn(`[oc-time-breakdowner] initial sync skipped: ${result.error}`)
        }
        return result
      })
      .catch((error) => {
        console.error("[oc-time-breakdowner] initial sync failed", error)
      })

    // Live timing capture from OpenCode's event bus. This iterator ends when the plugin unloads.
    const subscription = ctx.event.subscribe()
    const liveLoop = collector.consume(subscription).catch((error) => {
      console.error("[oc-time-breakdowner] live collector stopped", error)
    })

    let disposed = false
    return async () => {
      if (disposed) return
      disposed = true
      await Promise.race([initial, new Promise((resolve) => setTimeout(resolve, 2000))])
      await Promise.race([liveLoop, new Promise((resolve) => setTimeout(resolve, 500))])
      releaseRuntime(runtime)
    }
  },
})
