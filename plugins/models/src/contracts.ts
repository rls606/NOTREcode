import { AccountChoice } from '@notrecode/runtime-contracts/account-choice'
import { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import { RenderFormatterOutput } from '@notrecode/runtime-contracts/render-formatter-output'
import { secretReferenceFormat } from '@notrecode/runtime-contracts/secret-reference'
/* oxlint-disable antislop/no-export-bag -- this module is the models contract seam: every consumer (the agent loop, budgets, codemode, the SDK) reads the operation contracts and the pure `providerOf`/`modelNameOf` mappers and `ScriptedScript` from it, and a boot must read the settings Schema and the scripted-turn format from here rather than from the plugin package whose root carries the whole runtime. */
import { defineOperation } from '@notrecode/kernel/operation'
import { UsagePurpose } from '@notrecode/runtime-contracts/usage-purpose'
import { Context, Effect, Schema } from 'effect'

export const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const PositiveCount = Schema.Int.check(Schema.isGreaterThan(0))

/** `provider/model`, e.g. `anthropic/claude-opus-4`, `deepseek/deepseek-chat`, `openrouter/qwen/qwen3-coder`. */
export const ModelId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]*\/.+$/))
export type ModelId = typeof ModelId.Type

/** The provider is everything before the first `/`; it is the `matchKey` providers contribute their `impl` under. */
export const providerOf = (model: string): string => model.slice(0, Math.max(0, model.indexOf('/')))
/** The provider's own model name: everything after the first `/`. */
export const modelNameOf = (model: string): string => model.slice(model.indexOf('/') + 1)

const TextContent = Schema.TaggedStruct('Text', { text: Schema.String })
const ReasoningContent = Schema.TaggedStruct('Reasoning', { text: Schema.String })
const ToolCallContent = Schema.TaggedStruct('ToolCall', { id: Schema.String, name: Schema.String, params: Schema.Json })
const ToolResultContent = Schema.TaggedStruct('ToolResult', {
  id: Schema.String,
  name: Schema.String,
  result: Schema.Json,
  isError: Schema.Boolean,
})

/** File bytes for the model, base64 without a `data:` prefix. Images (and PDFs) reach vision models; others get a description. */
const FileAttachment = Schema.TaggedStruct('File', {
  mediaType: Schema.String,
  data: Schema.String,
  name: Schema.optionalKey(Schema.String),
  imageRef: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^@Image[1-9]\d*$/u))),
})
/** A stored file by URI (`artifact:sha256:…`), resolved before the call by the plugin that owns the scheme; a provider describes an unresolved one. */
const RefAttachment = Schema.TaggedStruct('Ref', {
  uri: Schema.String,
  mediaType: Schema.String,
  name: Schema.optionalKey(Schema.String),
  size: Schema.optionalKey(Schema.Int),
  imageRef: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^@Image[1-9]\d*$/u))),
})
export const UserAttachment = Schema.Union([FileAttachment, RefAttachment])
export type UserAttachment = typeof UserAttachment.Type

/** `content` is the text; `attachments` (optional) follow it in the same user turn. */
const UserMessage = Schema.Struct({
  role: Schema.Literal('user'),
  content: Schema.String,
  attachments: Schema.optionalKey(Schema.Array(UserAttachment)),
})
const AssistantMessage = Schema.Struct({
  role: Schema.Literal('assistant'),
  content: Schema.Array(Schema.Union([TextContent, ReasoningContent, ToolCallContent])),
})
const ToolMessage = Schema.Struct({ role: Schema.Literal('tool'), content: Schema.Array(ToolResultContent) })

export const ModelMessage = Schema.Union([UserMessage, AssistantMessage, ToolMessage])
export type ModelMessage = typeof ModelMessage.Type

/** A tool the model may call. Parameters cross as JSON Schema, so any operation's input schema can be offered. */
export const ToolSpec = /* @__PURE__ */ Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,64}$/)),
  description: Schema.optionalKey(Schema.String),
  parameters: Schema.Record(Schema.String, Schema.Json),
})
export type ToolSpec = typeof ToolSpec.Type

export const Account = Schema.Struct({
  id: Schema.String,
  /** The provider prefix of the models this account pays for: `anthropic`, `openai`, `deepseek`, `openrouter`, … */
  provider: Schema.String,
  /** A `secret:ALIAS` reference, resolved by the `Secrets` service on use. Never the key itself. */
  apiKey: Schema.String.check(Schema.isPattern(/^secret:[A-Za-z_][A-Za-z0-9_]*$/)).annotate({ format: secretReferenceFormat }),
  baseUrl: Schema.optionalKey(Schema.String),
  /** Model names a custom OpenAI-compatible server serves (`llama3.1:8b`); `models.list` lists them as `<provider>/<name>`. Ignored for the providers this package ships. */
  models: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
})
export type Account = typeof Account.Type

/**
 * The caller's promise that `system` and `tools` are a byte-stable prefix and that `messages` only grow by appending
 * (an agent loop). Providers with explicit cache breakpoints (Anthropic `cache_control`) spend four of them per request,
 * in the order tools → system → messages: the end of the system prompt, then the message before the newest user turn,
 * then the last message. Providers that cache by prefix on their own (OpenAI, DeepSeek) get `key` as a routing hint
 * (`prompt_cache_key`) and `ttl` as a retention (`prompt_cache_retention`) where they accept one. Omitted: no
 * breakpoints, the provider's automatic caching only.
 */
export const PromptCache = /* @__PURE__ */ Schema.Struct({
  /** Anthropic breakpoint lifetime. `1h` costs 2× base input per write instead of 1.25×; worth it only for long pauses. */
  ttl: Schema.optionalKey(Schema.Literals(['5m', '1h'])),
  /** Stable per conversation (a thread id): requests with one key are routed to the same cache. */
  key: Schema.optionalKey(Schema.String),
})
export type PromptCache = typeof PromptCache.Type

/** One way to reach a model: its id and who pays for it (`notre accounts list`). */
export const ModelRoute = /* @__PURE__ */ Schema.Struct({
  model: ModelId,
  account: Schema.optionalKey(AccountChoice),
})
export type ModelRoute = typeof ModelRoute.Type

export const ModelRequest = /* @__PURE__ */ Schema.Struct({
  model: ModelId,
  /** Pins the account that pays (an id `models.account` knows). Omitted: `models.account` picks one for the provider. */
  account: Schema.optionalKey(Schema.String),
  /**
   * The caller's own routes, in order (an agent's model and its fallbacks): the first is `model`'s, each expands into
   * one attempt per paying account (`models.routes`), and a rate limit, an overload, an outage or a refused account moves
   * to the next attempt. They win over a `models.fallbacks` chain for the model.
   */
  routes: Schema.optionalKey(Schema.Array(ModelRoute)),
  system: Schema.optionalKey(Schema.String),
  messages: Schema.Array(ModelMessage),
  tools: Schema.optionalKey(Schema.Array(ToolSpec)),
  /** True: a tool call naming a tool `tools` did not offer comes back as a ToolCall part for the caller to answer, instead of failing as invalid-output. */
  acceptUnofferedToolCalls: Schema.optionalKey(Schema.Boolean),
  reasoningEffort: Schema.optionalKey(ReasoningEffort),
  maxOutputTokens: Schema.optionalKey(PositiveCount),
  cache: Schema.optionalKey(PromptCache),
  /** Why the call is made, for usage reports (`agent`, `compaction`, `summary`); omitted counts as `other`. Never sent to the provider. */
  purpose: Schema.optionalKey(UsagePurpose),
})
export type ModelRequest = typeof ModelRequest.Type

export const TokenUsage = /* @__PURE__ */ Schema.Struct({
  /** Every prompt token, cached or not: uncached + `cachedTokens` + `cacheWriteTokens` when the provider reports all three. */
  inputTokens: Count,
  /** The share of `inputTokens` served from the provider's prompt cache. */
  cachedTokens: Count,
  /** The share of `inputTokens` the provider wrote into its prompt cache on this call (`cache_creation_input_tokens`). */
  cacheWriteTokens: Count,
  outputTokens: Count,
  /** The share of `outputTokens` spent reasoning, when the provider reports it. */
  reasoningTokens: Count,
})
export type TokenUsage = typeof TokenUsage.Type

export const FinishReason = /* @__PURE__ */ Schema.Literals(['stop', 'length', 'tool-calls', 'content-filter', 'error', 'other'])
export type FinishReason = typeof FinishReason.Type

const TextDelta = /* @__PURE__ */ Schema.TaggedStruct('TextDelta', { delta: Schema.String })
const ReasoningDelta = /* @__PURE__ */ Schema.TaggedStruct('ReasoningDelta', { delta: Schema.String })
const ToolCall = /* @__PURE__ */ Schema.TaggedStruct('ToolCall', { id: Schema.String, name: Schema.String, params: Schema.Json })
export const Finish = /* @__PURE__ */ Schema.TaggedStruct('Finish', {
  reason: FinishReason,
  /** The model that answered, which differs from the requested one after a fallback. */
  model: Schema.String,
  provider: Schema.String,
  /** The configured account that paid, `null` for providers without accounts. */
  account: Schema.NullOr(Schema.String),
  usage: TokenUsage,
  costMicros: Count,
  /** False when the provider reported no usage and the numbers are estimates. */
  measured: Schema.Boolean,
  /** The reasoning effort the provider was asked for, after `models.reasoningEfforts` filled a default; absent when none was sent. */
  reasoningEffort: Schema.optionalKey(ReasoningEffort),
  /** Set when a `models.fallbacks` chain moved on: the model that failed last and why. */
  fallbackFrom: Schema.optionalKey(Schema.Struct({ model: Schema.String, reason: Schema.String })),
})
export type Finish = typeof Finish.Type

export const ModelPart = /* @__PURE__ */ Schema.Union([TextDelta, ReasoningDelta, ToolCall, Finish])
export type ModelPart = typeof ModelPart.Type

export const ModelErrorReason = Schema.Literals([
  'rate-limited',
  'overloaded',
  'server',
  'network',
  'stalled',
  'auth',
  'quota',
  'invalid-request',
  'context-length',
  'content-policy',
  'invalid-output',
  'missing-account',
  'unknown',
])
export type ModelErrorReason = typeof ModelErrorReason.Type

const retryableReasons: ReadonlySet<ModelErrorReason> = new Set(['rate-limited', 'overloaded', 'server', 'network', 'stalled'])

/** Never carries credentials: messages are built from the provider's error description with every resolved secret scrubbed. */
export class ModelError extends Schema.TaggedError<ModelError>()('ModelError', {
  model: Schema.String,
  provider: Schema.String,
  reason: ModelErrorReason,
  /** What failed, scrubbed of secrets. */
  message: Schema.String,
  /** What to change or do next. */
  hint: Schema.String,
  status: Schema.optionalKey(Schema.Int),
  /** What the provider asked to wait before the next attempt, when it said (a `retry-after` header or a rate-limit reason). */
  retryAfterMillis: Schema.optionalKey(Count),
}) {
  get retryable(): boolean {
    return retryableReasons.has(this.reason)
  }
}

/** How one call on a model route ended: it answered, it failed with a typed `ModelError`, or the caller gave up on it. */
const RouteOutcome = Schema.Literals(['finished', 'failed', 'interrupted'])

/**
 * One attempted model call, as the resilience wrappers saw it: which retry it was, which fallback step it ran on, which
 * model it reached, and how it ended. Identities, typed reasons and the planned wait only: no prompt, no response text,
 * no profile path, no secret, no usage event.
 */
export const RouteAttempt = Schema.Struct({
  /** 0-based ordinal within its rung: 0 is the first call, 1 the first retry. */
  attempt: Count,
  /** 0-based ordinal of the fallback step: 0 is the model the caller asked for. */
  rung: Count,
  /** The model this attempt called, which differs from the requested one after a fallback. */
  model: ModelId,
  outcome: RouteOutcome,
  /** The typed reason when the attempt failed; `null` when it finished or was interrupted. */
  reason: Schema.NullOr(ModelErrorReason),
  /** The HTTP status the provider answered with, when it sent one. */
  status: Schema.NullOr(Schema.Int),
  /** How long the next attempt on this rung waits; `null` when nothing follows (no retry left, a partial stream, a wait past the cap). */
  nextDelayMillis: Schema.NullOr(Count),
})
export type RouteAttempt = typeof RouteAttempt.Type

/** How many attempts one sink keeps: a route that keeps retrying must not grow the record without bound. */
const maxRouteAttempts = 32

/** Where the resilience wrappers report each attempted call. A caller provides one; absent, they record nothing. */
export interface RouteAttemptSink {
  readonly record: (attempt: RouteAttempt) => Effect.Effect<void>
}

/**
 * The sink a caller opts into by providing it around a `models.invoke` call. A `Context.Reference` because the wrappers
 * read it on the stream's fast path: without one they skip every hook instead of running it against an empty sink.
 */
export const ModelRouteAudit = /* @__PURE__ */ Context.Reference<RouteAttemptSink | undefined>('notrecode/models/ModelRouteAudit', {
  defaultValue: () => undefined,
})

/**
 * True: one attempted model call only. `fallback` runs no configured chain and no second attempt, and `retry` schedules
 * nothing; a refusal or rate limit reaches the caller as it came. A caller asking once (`thread-titles`) provides it.
 */
export const ModelOneAttempt = /* @__PURE__ */ Context.Reference<boolean>('notrecode/models/ModelOneAttempt', {
  defaultValue: () => false,
})

/**
 * A sink a caller or a test can read back: it keeps the first `maxRouteAttempts` attempts it is given and counts the
 * rest as dropped, so a retry loop that never settles cannot grow the record.
 */
export const routeAttemptSink = () => {
  const kept: Array<RouteAttempt> = []
  let dropped = 0
  const sink: RouteAttemptSink = {
    record: attempt =>
      Effect.sync(() => {
        if (kept.length < maxRouteAttempts) kept.push(attempt)
        else dropped += 1
      }),
  }
  return { sink, attempts: (): ReadonlyArray<RouteAttempt> => [...kept], dropped: (): number => dropped }
}

export const Price = Schema.Struct({
  /** Micro-dollars per million tokens. */
  inputPerMillion: Count,
  outputPerMillion: Count,
  /** Defaults to `inputPerMillion` when the provider has no cache discount. */
  cachedInputPerMillion: Schema.optionalKey(Count),
  /**
   * Micro-dollars per million tokens a cache write costs. Defaults to 1.25× `inputPerMillion` (Anthropic's 5-minute
   * lifetime; a 1-hour write costs 2×). Defaulting to the input price would price a warm turn as a cold one.
   */
  cacheWritePerMillion: Schema.optionalKey(Count),
})
export type Price = typeof Price.Type

/** What one call may take and give back; the model catalog knows it, a hand-written provider catalog usually does not. */
export const ModelLimits = /* @__PURE__ */ Schema.Struct({
  contextWindow: PositiveCount,
  /** `null` when the catalog lists no output limit for the model. */
  maxOutputTokens: Schema.NullOr(PositiveCount),
})
export type ModelLimits = typeof ModelLimits.Type

export const ModelInfo = /* @__PURE__ */ Schema.Struct({
  description: Schema.optionalKey(Schema.String),
  id: Schema.String,
  provider: Schema.String,
  /** True when an account for the provider is configured, so the model can be called. */
  available: Schema.Boolean,
  /** `null` when neither the provider nor `models.prices` knows it; calls then cost 0 in usage reports. */
  price: Schema.NullOr(Price),
  /** True when the model reads image attachments; others get a text description of each image instead. */
  vision: Schema.optionalKey(Schema.Boolean),
  /** The reasoning efforts its provider sends for it, least first; absent when it sends none (the model decides). */
  efforts: Schema.optionalKey(Schema.Array(ReasoningEffort)),
  /** The model's context window, when the model catalog knows it (`models.limits`). */
  contextWindow: Schema.optionalKey(PositiveCount),
  /** The model's maximum output, when the model catalog lists one. */
  maxOutputTokens: Schema.optionalKey(PositiveCount),
  /** The variable its provider's key is conventionally read from (`ANTHROPIC_API_KEY`); absent when it needs none. */
  keyVariable: Schema.optionalKey(Schema.String),
  /**
   * Set on a row of a flat-price plan (OpenCode Go), where every model costs the account the same: `curated` for the
   * provider's own row, `catalog` for one the bundled catalog added. Absent for a model billed by the token.
   */
  plan: Schema.optionalKey(Schema.Literals(['curated', 'catalog'])),
  /** Set when its provider's list names every model it serves: a model missing from it is gone, not merely unlisted. */
  completeList: Schema.optionalKey(Schema.Boolean),
})
export type ModelInfo = typeof ModelInfo.Type

/**
 * One rendered line for `models.list`'s declared Formatter render. The CLI, the TUI and the MCP tool surface call it
 * wherever the call ran, so its human text is written once: the model rows, then the subscriptions that answer without
 * an API model, each named with its account and CLI. `models.list`'s own output stays the models a provider lists.
 */
export const modelsListRender = defineOperation({
  id: 'models.list.render',
  kind: 'query',
  description:
    'The human rendering of models.list: its model rows, then each signed-in subscription that answers a turn through its official CLI. Reads models.recommend too.',
  input: Schema.Struct({ operation: Schema.String, input: Schema.Json, output: Schema.Json }),
  output: RenderFormatterOutput,
})

export const modelsList = defineOperation({
  id: 'models.list',
  kind: 'query',
  exposure: ['ui'],
  description: 'Language models the installed providers offer, with prices and whether an account is configured for them.',
  input: Schema.Struct({
    provider: Schema.optionalKey(Schema.String),
    read: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Read each provider’s own model list.',
    }),
  }),
  output: Schema.Array(ModelInfo),
})

/**
 * Which configured account pays for a call. The default reads `models.accounts` from the settings (the pinned id, else
 * the first account for the provider); an account plugin (`@notrecode/ai-accounts`) contributes a stronger impl that
 * selects among several. Returns references only, never a key. An account that exists but cannot pay (spent, signed out,
 * turned off) fails with why, so a caller never reads it as no account configured.
 */
export const modelsAccount = defineOperation({
  id: 'models.account',
  kind: 'query',
  description: 'The account (id and secret reference, never the key) a model call to a provider runs as.',
  input: Schema.Struct({ provider: Schema.String, model: Schema.String, account: Schema.optionalKey(Schema.String) }),
  output: Schema.NullOr(Account),
  error: ModelError,
  matchKey: input => input.provider,
})

/** The providers that answer without an account or a network: never recommended while a real model is available. */
export const fallbackProviders = ['scripted', 'offline'] as const

/** One thing a new thread can start with, as a picker lists it: a subscription agent (its CLI's own model) or a model id. */
const StartChoice = /* @__PURE__ */ Schema.Struct({
  /** An agent id (`claude-code`: its CLI picks the model) or a model id (`mistral/ministral-8b-latest`: the native loop). */
  id: Schema.String,
  /** `Claude Code`, `mistral/ministral-8b-latest`. */
  name: Schema.String,
  /** Who pays for it: the accounts behind a subscription, or the provider of a model. */
  pitch: Schema.String,
})

export const ModelRecommendation = /* @__PURE__ */ Schema.Struct({
  /** The cheapest available model, else a loaded test fallback (scripted, offline); `null` when nothing can answer. */
  recommended: Schema.NullOr(Schema.String),
  /** `recommended` first, then the other available models cheapest first, then the fallbacks: what a picker offers. */
  choices: Schema.Array(Schema.String),
  /** True when no real model is available: `recommended` is a test fallback, or `null` until an account is added. */
  fallback: Schema.Boolean,
  /**
   * True when a turn can answer at all: a real or scripted model, or a signed-in subscription agent (`agents`). False on
   * a fresh install, where nothing answers until an account is added; setup never calls itself complete before it turns true.
   */
  usable: Schema.Boolean,
  /** Why this one, with the next step when it is a fallback. */
  reason: Schema.String,
  /**
   * One sentence per signed-in subscription that answers a turn through its official CLI
   * (`codex-default (codex) answers via the Codex CLI`), filled by an account plugin. `recommended` names a model and
   * stays `null` on a subscription-only installation, so a screen that prints only it would say nothing answers while
   * `notre -p` answers: this is the fact those screens read instead, as data, rather than repeating the sentence.
   */
  answering: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * Agents that run turns on a signed-in subscription through its official CLI (`codex`, `claude-code`), filled by an
   * account plugin when one is usable and is not the default agent yet. A subscription costs nothing per call, so it is
   * the cheapest usable route: with no default agent or model configured, a new turn starts on the first one, on its
   * CLI's own model. Absent without an account plugin.
   */
  agents: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Agents a signed-in subscription could run turns as once their runtime loads (`agent-runtimes`). */
  runtimesMissing: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * What a new thread can start with, one entry per connected route: each signed-in subscription's agent first (an account
   * plugin adds them; no cost per call), then each available model cheapest first. Setup's first task offers it as the
   * account that answers.
   */
  starts: Schema.optionalKey(Schema.Array(StartChoice)),
})
export type ModelRecommendation = typeof ModelRecommendation.Type

export const modelsRecommend = defineOperation({
  id: 'models.recommend',
  kind: 'query',
  exposure: ['default'],
  description:
    'A cheap default model from what is available (an account is configured for it): the lowest input plus output price, priced models first; with none available, a test fallback when one is loaded, else null and how to add an account. `vision: true` considers only models that read images. Reads models.list only.',
  input: Schema.Struct({
    vision: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Only models that read images (what `vision.look` runs on).' }),
  }),
  output: ModelRecommendation,
})

export const modelsReadiness = defineOperation({
  id: 'models.readiness',
  kind: 'query',
  exposure: ['default'],
  description:
    'Whether a turn can answer here, in words: `model` names what a turn would reach (a model, the subscriptions that answer, or that nothing does), and `verdict` is the one command that changes it, or null when a turn answers. Reads models.recommend and onboarding.status. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ model: Schema.String, verdict: Schema.NullOr(Schema.String) }),
})

export const modelsInvoke = defineOperation({
  id: 'models.invoke',
  kind: 'stream',
  description:
    'Call a language model and stream its text, reasoning and tool calls, ending with a Finish part carrying usage and cost. Spends money: runs only when the person or an agent turn asked for it.',
  seam: true,
  input: ModelRequest,
  output: ModelPart,
  error: ModelError,
  matchKey: input => providerOf(input.model),
})

export const modelsLimits = defineOperation({
  id: 'models.limits',
  kind: 'query',
  exposure: ['default'],
  description:
    'Context window and maximum output of a model from the model catalog (models.dev snapshot, or the last models.catalog.refresh). Null when the catalog does not know it.',
  input: Schema.Struct({ model: Schema.String }),
  output: Schema.NullOr(ModelLimits),
})

/** Fails the refresh, never a call: a catalog nothing could read leaves the previous one in place. */
export class CatalogRefreshFailed extends Schema.TaggedError<CatalogRefreshFailed>()('CatalogRefreshFailed', {
  message: Schema.String,
  /** What to change or do next. */
  hint: Schema.String,
}) {}

export const CatalogRefresh = /* @__PURE__ */ Schema.Struct({
  /** Models the fetched document listed for the known providers. */
  models: Count,
  /** Model entries the document carried that this catalog cannot read. */
  skipped: Count,
  /** When the document was read (epoch milliseconds). */
  fetchedAt: Schema.Int,
  /** Where the rows went: the SQLite database, or memory only without one. */
  source: Schema.String,
})
export type CatalogRefresh = typeof CatalogRefresh.Type

export const modelsCatalogRefresh = defineOperation({
  id: 'models.catalog.refresh',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Read the model catalog (models.dev JSON) and remember every context window, maximum output and price it lists, over the bundled snapshot. Fetches over the network; runs only when the person asked.',
  input: Schema.Struct({}),
  output: CatalogRefresh,
  error: CatalogRefreshFailed,
})

/** The model operations a CLI may call, in one list: what `notre ops list` shows for this plugin. */
export const operations = [modelsList, modelsListRender, modelsInvoke] as const
