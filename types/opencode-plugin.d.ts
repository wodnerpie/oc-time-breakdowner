/**
 * Minimal ambient types for the host module `@opencode/plugin` (provided at
 * runtime by the OpenCode server). Only the surface this package uses is
 * declared so `tsc --noEmit` works outside the OpenCode monorepo.
 */
declare module "@opencode/plugin" {
  export interface PluginContext {
    readonly options: Readonly<Record<string, unknown>>
    readonly rpc: {
      register(definition: any, handlers: Record<string, (input: any, context: any) => Promise<any>>): Promise<{ dispose(): Promise<void> }>
    }
    readonly event: {
      subscribe(options?: any): AsyncIterable<any>
    }
    readonly app: { readonly name: string; readonly version: string; readonly channel: string }
  }

  export interface PluginDefinition {
    readonly id: string
    readonly setup: (context: PluginContext) => Promise<(() => Promise<void> | void) | void> | (() => Promise<void> | void) | void
  }

  export const Plugin: {
    define(plugin: PluginDefinition): PluginDefinition
  }
}
