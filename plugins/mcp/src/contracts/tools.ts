import { defineOperation } from '@notrecode/kernel/operation'
import { Effect, Schema } from 'effect'
import { ToolDescriptor, ToolsListInput } from '@notrecode/runtime-contracts/exposure'
import { settingSourceKey } from '@notrecode/runtime-contracts/setting-keys'

/** Tool listing, describing, calling and surfaces: what MCP and WebMCP channels serve, which the browser SDK never calls. */

/** The plugin operations a listed preset's call policy names: the callers pass them to `ToolPolicy.listRefusal`. */
export const presetCallOperations = {
  wake: 'wake.me',
  send: 'agents.send',
  shell: 'shell.run',
} as const

export const toolsIds = defineOperation({
  id: 'tools.ids',
  kind: 'query',
  description:
    'The operation ids tools.list would list for the same input, without building their JSON Schemas: for callers that only need ids. `views` are the operations plugins mark for their own views (`View` exposures), listed for discovery only: `@tools` does not grant them. Read-only.',
  input: ToolsListInput,
  output: Schema.Struct({ operations: Schema.Array(Schema.String), views: Schema.Array(Schema.String), nextCursor: Schema.optionalKey(Schema.String) }),
})

/** One tool's calling contract, without the CLI and render hints the channels keep for themselves. */
export const ToolSchema = Schema.Struct({
  operation: Schema.String,
  kind: Schema.Literals(['query', 'mutation']),
  title: Schema.optionalKey(Schema.String),
  description: Schema.String,
  readOnly: Schema.Boolean,
  destructive: Schema.Boolean,
  inputSchema: Schema.Json,
})
export type ToolSchema = typeof ToolSchema.Type

export const toolsDescribe = defineOperation({
  id: 'tools.describe',
  kind: 'query',
  description: 'Full descriptions and input JSON Schemas by exposed id for tools.call. Find ids with tools.search. Unexposed ids appear in missing. Read-only.',
  input: Schema.Struct({ operations: Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1), Schema.isMaxLength(20)) }),
  output: Schema.Struct({ tools: Schema.Array(ToolSchema), missing: Schema.Array(Schema.String) }),
})

export class ToolNotExposed extends Schema.TaggedError<ToolNotExposed>()('ToolNotExposed', {
  operation: Schema.String,
  message: Schema.String,
  hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('Find the tool with tools.search, then read its input with tools.describe.'))),
}) {}

export class ToolCallFailed extends Schema.TaggedError<ToolCallFailed>()('ToolCallFailed', {
  operation: Schema.String,
  message: Schema.String,
  /** The called operation's own error, as its wire encoding. */
  error: Schema.Json,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(Effect.succeed("Read `error` for the operation's reason; fix the input (tools.describe shows its schema) and call again.")),
  ),
}) {}

export const toolsCall = defineOperation({
  id: 'tools.call',
  kind: 'mutation',
  description:
    'Run an exposed tool, even if unlisted, by id and input (tools.search finds ids, tools.describe gives inputs). The tool runs as the caller with its own guards and approvals; one that changes something runs only when the person asked.',
  input: Schema.Struct({ operation: Schema.NonEmptyString, input: Schema.optionalKey(Schema.Json) }),
  output: Schema.Json,
  error: Schema.Union([ToolNotExposed, ToolCallFailed]),
})

/** How a channel lists tools: every exposed tool (`flat`), or a small core plus search, describe and call (`progressive`). */
export const SurfaceMode = Schema.Literals(['auto', 'flat', 'progressive'])
export type SurfaceMode = typeof SurfaceMode.Type

/**
 * One channel's tool surface. `auto` (default) lists every tool while they fit `maxTools` and `maxTokens`, and the
 * progressive surface past either. Every exposed tool stays reachable through `tools.search`, `tools.describe` and
 * `tools.call` either way.
 */
export const ToolSurface = Schema.Struct({
  mode: Schema.optionalKey(SurfaceMode),
  /** Always-listed tools in the progressive surface: operation ids or `prefix.*`. Default: the harness's thread, message and inbox basics. */
  core: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)).annotate({
    [settingSourceKey]: { operation: 'tools.list', path: 'tools', id: 'operation', label: 'title' },
  }),
  /** `auto` goes progressive past this many tools. Default 40. */
  maxTools: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 }))),
  /** `auto` goes progressive past this many estimated tokens of tool definitions (4 characters per token). Default 10 000. */
  maxTokens: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 1_000_000 }))),
  /**
   * MCP clients (`clientInfo.name`) that always get the flat list because they defer tools themselves. Default
   * `['claude-code', 'notrecode']` (Claude Code's tool search is on by default; notrecode agents search `mcp.*`); `[]` gives
   * every client the same surface.
   */
  flatClients: Schema.optionalKey(Schema.Array(Schema.String)).annotate({ [settingSourceKey]: { operation: 'tools.surface', path: 'flatClients' } }),
})
export type ToolSurface = typeof ToolSurface.Type

export const SurfaceChannel = Schema.Literals(['mcp', 'webmcp'])
export type SurfaceChannel = typeof SurfaceChannel.Type

export const ToolsSurfaceInput = Schema.Struct({
  channel: SurfaceChannel,
  /** Overrides the channel's configured surface (the WebMCP page passes `webmcp.surface`). */
  surface: Schema.optionalKey(ToolSurface),
  /** The MCP client's `clientInfo.name`: a `flatClients` entry gets the flat list. */
  client: Schema.optionalKey(Schema.String),
  /** What the caller shows now (the web page's open panel kinds): exposed tools whose id starts with one join the core. */
  view: Schema.optionalKey(Schema.Array(Schema.String)),
  include: Schema.optionalKey(Schema.Array(Schema.String)),
  exclude: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type ToolsSurfaceInput = typeof ToolsSurfaceInput.Type

export const ToolsSurfaceOutput = Schema.Struct({
  channel: SurfaceChannel,
  mode: Schema.Literals(['flat', 'progressive']),
  /** Why this mode: the configured one, a flat client, or the measured size against the thresholds. */
  reason: Schema.String,
  /** The tools the channel lists, with full descriptors. */
  tools: Schema.Array(ToolDescriptor),
  /** Exposed tools reachable only through search, describe and call. */
  deferred: Schema.Int,
  /** Estimated tokens of the listed definitions (name, description, input schema; 4 characters per token). */
  estimatedTokens: Schema.Int,
  /** The same estimate for the flat list. */
  flatEstimatedTokens: Schema.Int,
  /** The configured `flatClients`, so a server can list everything to them. */
  flatClients: Schema.Array(Schema.String),
})
export type ToolsSurfaceOutput = typeof ToolsSurfaceOutput.Type

export const toolsSurface = defineOperation({
  id: 'tools.surface',
  kind: 'query',
  exposure: ['ui'],
  description:
    'What one channel (`mcp`, `webmcp`) lists as tools now: the flat exposed list, or past the configured size a small core plus tools.search, tools.describe and tools.call, with token estimates for both. Read-only.',
  input: ToolsSurfaceInput,
  output: ToolsSurfaceOutput,
})
