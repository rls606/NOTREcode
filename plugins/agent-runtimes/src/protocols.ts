import { Context, Effect, Layer, Option, Schema } from 'effect'
import type { ExternalRateLimitWindow } from '@notrecode/agent-runtime-contracts/accounts'
import type { ExternalEvent } from '@notrecode/agent-runtime-contracts/events'
import {
  claudeCodeAgentId,
  claudeCodeProtocolId,
  codexAgentId,
  codexProtocolId,
  copilotAgentId,
  opencodeAgentId,
  vibeAgentId,
} from '@notrecode/agent-runtime-contracts/ids'
import type {
  ExternalImage,
  ExternalPermissionPrompt,
  ExternalProtocol,
  ExternalProtocolArgs,
  McpGatewayServer,
} from '@notrecode/agent-runtime-contracts/protocol'
import { codexAppServerProtocol } from './protocol-codex-app-server.ts'
import { codexConfigArgs } from './codex-config.ts'
import { copilotProtocol } from './protocol-copilot.ts'
import { opencodeProtocol } from './protocol-opencode.ts'
import { piProtocol } from './protocol-pi.ts'
import { vibeProtocol } from './protocol-vibe.ts'
import { codexFailureMessage } from './codex-failure.ts'
import { jsonOf, short } from './protocol-lines.ts'
import { cliActivity, codexToolViews } from './tool-views.ts'

export { copilotProtocol, opencodeProtocol, piProtocol, vibeProtocol }

const claudeTextBlock = Schema.Struct({ type: Schema.Literal('text'), text: Schema.String })
const claudeThinkingBlock = Schema.Struct({ type: Schema.Literal('thinking'), thinking: Schema.String })
const claudeToolUseBlock = Schema.Struct({ type: Schema.Literal('tool_use'), id: Schema.String, name: Schema.String, input: Schema.Json })
const claudeToolResultBlock = Schema.Struct({
  type: Schema.Literal('tool_result'),
  tool_use_id: Schema.String,
  content: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.Json)])),
  is_error: Schema.optionalKey(Schema.Boolean),
})
/** Encrypted thinking (the Messages API's `redacted_thinking`): known, with nothing to show. */
const claudeRedactedThinkingBlock = Schema.Struct({ type: Schema.Literal('redacted_thinking') })
const ClaudeBlock = Schema.Union([claudeTextBlock, claudeThinkingBlock, claudeRedactedThinkingBlock, claudeToolUseBlock, claudeToolResultBlock])
const decodeClaudeBlock = Schema.decodeUnknownOption(ClaudeBlock)
const decodeBlockType = Schema.decodeUnknownOption(Schema.Struct({ type: Schema.String }))
/** A block this protocol cannot read, named by its type: a newer CLI's addition must not take its line's answer with it. */
const unhandledBlock = (raw: Schema.Json): ExternalEvent => ({
  _tag: 'Unhandled',
  part: Option.match(decodeBlockType(raw), { onNone: () => 'a block with no type', onSome: block => block.type }),
})
/** The `Agent` call's own answer when its subagent runs in the background (claude 2.1.314 and 2.1.332, recorded). */
const decodeAsyncLaunch = Schema.decodeUnknownOption(Schema.Struct({ isAsync: Schema.Literal(true) }))

const ClaudeUnifiedWindow = Schema.Struct({ utilization: Schema.optionalKey(Schema.Number), resetsAt: Schema.optionalKey(Schema.Number) })

/** Utilization is a 0–1 fraction and `resetsAt` epoch seconds; `rateLimitType` names the window that binds now. */
const ClaudeRateLimitInfo = Schema.Struct({
  status: Schema.String,
  rateLimitType: Schema.optionalKey(Schema.String),
  utilization: Schema.optionalKey(Schema.Number),
  resetsAt: Schema.optionalKey(Schema.Number),
  unifiedWindows: Schema.optionalKey(Schema.Record(Schema.String, ClaudeUnifiedWindow)),
})

/** Set on the lines a subagent (Claude Code's `Agent` tool) writes: the id of the `Agent` call that started it. */
const parentToolUseId = Schema.optionalKey(Schema.NullOr(Schema.String))

/** One model's line of the process-wide ledger a result carries (`modelUsage`), subagents included. */
const ClaudeModelUsage = Schema.Struct({
  inputTokens: Schema.Number,
  outputTokens: Schema.Number,
  cacheReadInputTokens: Schema.optionalKey(Schema.Number),
  cacheCreationInputTokens: Schema.optionalKey(Schema.Number),
  costUSD: Schema.optionalKey(Schema.Number),
})

/** A message another session sent this one, as Claude Code hands it to the model: `<cross-session-message from="…">…`. */
const crossSessionPattern = /^\s*<cross-session-message\b[^>]*>([\s\S]*?)(?:<\/cross-session-message>\s*)?$/u

/** The text of a user line that is another session's message; undefined for the person's own words or a tool result. */
const crossSessionText = (content: string | ReadonlyArray<Schema.Json>): string | undefined => {
  const texts =
    typeof content === 'string'
      ? [content]
      : content.flatMap(raw => {
          const block = decodeClaudeBlock(raw)
          return Option.isSome(block) && block.value.type === 'text' ? [block.value.text] : []
        })
  for (const text of texts) {
    const match = crossSessionPattern.exec(text)
    if (match !== null) return (match[1] ?? '').trim()
  }
  return undefined
}

const ClaudeLine = Schema.Union([
  Schema.Struct({ type: Schema.Literal('rate_limit_event'), rate_limit_info: ClaudeRateLimitInfo }),
  // A background subagent finished: its outcome is the answer of the `Agent` call that started it.
  Schema.Struct({
    type: Schema.Literal('system'),
    subtype: Schema.Literal('task_notification'),
    tool_use_id: Schema.String,
    status: Schema.String,
    summary: Schema.optionalKey(Schema.String),
  }),
  // A subagent (`local_agent`) started for the `Agent` call `tool_use_id`, in the background or not.
  Schema.Struct({
    type: Schema.Literal('system'),
    subtype: Schema.Literal('task_started'),
    tool_use_id: Schema.String,
    task_type: Schema.Literal('local_agent'),
    is_backgrounded: Schema.optionalKey(Schema.Boolean),
  }),
  // A subagent's own background command (`Bash` with `run_in_background`), started by its call `tool_use_id`: until its
  // `task_notification` answers that call, the subagent is waiting on it, even after it reported back for now.
  Schema.Struct({
    type: Schema.Literal('system'),
    subtype: Schema.Literal('task_started'),
    tool_use_id: Schema.String,
    task_type: Schema.Literal('local_bash'),
    owned_by_subagent: Schema.Literal(true),
    is_backgrounded: Schema.Literal(true),
  }),
  Schema.Struct({
    type: Schema.Literal('system'),
    subtype: Schema.String,
    session_id: Schema.String,
    model: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal('assistant'),
    session_id: Schema.String,
    parent_tool_use_id: parentToolUseId,
    // Each block is decoded on its own (`decodeClaudeBlock`), so one the protocol does not know leaves the others.
    message: Schema.Struct({ content: Schema.Array(Schema.Json) }),
  }),
  Schema.Struct({
    type: Schema.Literal('user'),
    session_id: Schema.String,
    parent_tool_use_id: parentToolUseId,
    tool_use_result: Schema.optionalKey(Schema.Json),
    message: Schema.Struct({ content: Schema.Union([Schema.String, Schema.Array(Schema.Json)]) }),
  }),
  Schema.Struct({
    type: Schema.Literal('result'),
    subtype: Schema.String,
    is_error: Schema.Boolean,
    /** Why the turn ended (claude 2.1.332): `completed`, or `aborted_tools` / `aborted_streaming` after an interrupt. */
    terminal_reason: Schema.optionalKey(Schema.String),
    result: Schema.optionalKey(Schema.String),
    session_id: Schema.String,
    total_cost_usd: Schema.optionalKey(Schema.Number),
    modelUsage: Schema.optionalKey(Schema.Record(Schema.String, ClaudeModelUsage)),
    /** The same ledger since the previous result of this process (claude 2.1.332): a warm CLI answers many turns. */
    model_usage_since_last_result: Schema.optionalKey(Schema.Record(Schema.String, ClaudeModelUsage)),
    usage: Schema.optionalKey(
      Schema.Struct({
        input_tokens: Schema.Number,
        output_tokens: Schema.Number,
        cache_read_input_tokens: Schema.optionalKey(Schema.Number),
        cache_creation_input_tokens: Schema.optionalKey(Schema.Number),
      }),
    ),
  }),
])
const decodeClaudeLine = Schema.decodeUnknownOption(ClaudeLine)
/**
 * The transport around a turn (claude 2.1.314 and 2.1.332, recorded): a message's queued/started/completed, a control
 * request's answer or withdrawal. The warm session and the permission prompt read them from the raw line; as events they
 * say nothing, and counting them as unhandled would hide a newer CLI's real drift among them.
 */
const decodeTransportLine = Schema.decodeUnknownOption(
  Schema.Struct({ type: Schema.Literals(['command_lifecycle', 'control_request', 'control_response', 'control_cancel_request']) }),
)

const decodeClaudeTextBlock = Schema.decodeUnknownOption(claudeTextBlock)

/**
 * Claude Code frames a subagent's report on its `Agent` call for the model (2.1.314, real-nested-agent.ndjson): the tools
 * it used, a hand-back note, the report indented two spaces, then its agent id and usage at column zero. A person reads
 * the report alone; text without the frame is kept as it came.
 */
const handBackReport = (text: string): string => {
  const note = text.indexOf('[Subagent hand-back]')
  const follows = note < 0 ? -1 : text.indexOf('\n', text.indexOf('The report follows:', note))
  if (follows < 0) return text
  const lines = text.slice(follows + 1).split('\n')
  const end = lines.findIndex(line => line !== '' && !line.startsWith('  '))
  return (end < 0 ? lines : lines.slice(0, end))
    .map(line => line.slice(2))
    .join('\n')
    .trim()
}

const claudeToolOutput = (content: string | ReadonlyArray<Schema.Json> | undefined): Schema.Json => {
  if (content === undefined) return null
  if (typeof content === 'string') return { text: handBackReport(content) }
  return {
    content: content.map(block =>
      Option.match(decodeClaudeTextBlock(block), { onNone: () => block, onSome: text => ({ type: 'text', text: handBackReport(text.text) }) }),
    ),
  }
}

const percentOf = (fraction: number | undefined) =>
  fraction === undefined || !Number.isFinite(fraction) ? null : Math.min(100, Math.max(0, Math.round(fraction * 10_000) / 100))
const millisOf = (seconds: number | undefined) => (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0 ? null : Math.round(seconds * 1000))
const rateLimitStatus = (status: string): ExternalRateLimitWindow['status'] =>
  status === 'rejected' ? 'rejected' : status.startsWith('allowed_warning') ? 'warning' : 'allowed'

/** Every window the event names: the unified ones it lists, and the binding one with the event's own status. */
const claudeRateLimitWindows = (info: typeof ClaudeRateLimitInfo.Type) => {
  const binding = info.rateLimitType
  const windows: Array<ExternalRateLimitWindow> = Object.entries(info.unifiedWindows ?? {}).map(([id, window]) => ({
    id,
    usedPercent: percentOf(window.utilization),
    resetsAt: millisOf(window.resetsAt),
    status: id === binding ? rateLimitStatus(info.status) : 'allowed',
  }))
  if (binding !== undefined && !windows.some(window => window.id === binding))
    windows.push({ id: binding, usedPercent: percentOf(info.utilization), resetsAt: millisOf(info.resetsAt), status: rateLimitStatus(info.status) })
  return windows
}

/** Claude Code's subagent tools: `Agent`, and `Task` on CLIs older than its rename. */
const claudeSubagentTools: ReadonlySet<string> = new Set(['Agent', 'Task'])

const ClaudeAgentInput = Schema.Struct({
  description: Schema.optionalKey(Schema.String),
  prompt: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  run_in_background: Schema.optionalKey(Schema.Boolean),
})
const decodeClaudeAgentInput = Schema.decodeUnknownOption(ClaudeAgentInput)

/**
 * The subagent an `Agent` call starts, posted with the call itself (top level or inside another subagent), so a reader
 * knows it from the runtime rather than from the tool's name. Its `task_started` follows and marks a background one.
 */
const claudeSubagentStart = (block: { readonly id: string; readonly name: string; readonly input: Schema.Json }): ReadonlyArray<ExternalEvent> => {
  if (!claudeSubagentTools.has(block.name)) return []
  const input = Option.getOrNull(decodeClaudeAgentInput(block.input))
  return [
    {
      _tag: 'Subagent',
      parent: block.id,
      activity: {
        _tag: 'Started',
        background: input?.run_in_background ?? false,
        name: input?.description ?? null,
        task: input?.prompt ?? null,
        model: input?.model ?? null,
      },
    },
  ]
}

const claudeEvents = (line: string): Option.Option<ReadonlyArray<ExternalEvent>> => {
  const parsed = jsonOf(line)
  if (Option.isNone(parsed)) return Option.none()
  if (Option.isSome(decodeTransportLine(parsed.value))) return Option.some([])
  const decoded = decodeClaudeLine(parsed.value)
  if (Option.isNone(decoded)) return Option.none()
  const value = decoded.value
  if (value.type === 'rate_limit_event') {
    const windows = claudeRateLimitWindows(value.rate_limit_info)
    return Option.some(windows.length === 0 ? [] : [{ _tag: 'RateLimits', windows }])
  }
  if (value.type === 'system' && 'task_type' in value)
    return Option.some([
      {
        _tag: 'Subagent',
        parent: value.tool_use_id,
        activity:
          value.task_type === 'local_bash'
            ? { _tag: 'Backgrounded' }
            : { _tag: 'Started', background: value.is_backgrounded ?? false, name: null, task: null, model: null },
      },
    ])
  if (value.type === 'system' && 'tool_use_id' in value)
    return Option.some([
      {
        _tag: 'ToolResult',
        callId: value.tool_use_id,
        output: { status: value.status, summary: value.summary ?? null },
        isError: value.status !== 'completed',
      },
      // A warm session's next turn starts from this report when it arrives after the turn that launched the task.
      ...(value.subtype === 'task_notification' ? [{ _tag: 'Trigger' as const, source: 'task' as const, text: value.summary ?? value.status }] : []),
    ])
  if (value.type === 'system') {
    const events: Array<ExternalEvent> = [{ _tag: 'Session', sessionId: value.session_id }]
    if (value.model !== undefined) events.push({ _tag: 'Model', model: value.model })
    return Option.some(events)
  }
  if (value.type === 'assistant') {
    // A subagent's work is not the agent's answer (what it found comes back on its `Agent` call): it is kept apart, under
    // that call, as its own transcript. Its thinking is left out, as the CLI prints it redacted.
    const parent = value.parent_tool_use_id ?? null
    const events: Array<ExternalEvent> = []
    for (const raw of value.message.content) {
      const decodedBlock = decodeClaudeBlock(raw)
      if (Option.isNone(decodedBlock)) {
        events.push(unhandledBlock(raw))
        continue
      }
      const block = decodedBlock.value
      if (parent !== null) {
        if (block.type === 'text' && block.text.trim() !== '') events.push({ _tag: 'Subagent', parent, activity: { _tag: 'Text', text: block.text } })
        if (block.type === 'tool_use')
          events.push(
            { _tag: 'Subagent', parent, activity: { _tag: 'ToolCall', callId: block.id, tool: block.name, input: block.input } },
            ...claudeSubagentStart(block),
          )
        continue
      }
      if (block.type === 'text') events.push({ _tag: 'Text', text: block.text })
      if (block.type === 'thinking') events.push({ _tag: 'Reasoning', text: block.thinking })
      if (block.type === 'tool_use') events.push({ _tag: 'ToolCall', callId: block.id, tool: block.name, input: block.input }, ...claudeSubagentStart(block))
    }
    return Option.some(events)
  }
  if (value.type === 'user') {
    const sent = crossSessionText(value.message.content)
    if (sent !== undefined) return Option.some([{ _tag: 'Trigger', source: 'agent', text: sent }])
    if (typeof value.message.content === 'string') return Option.some([])
    const parent = value.parent_tool_use_id ?? null
    // A background subagent's launch answers its `Agent` call with metadata the CLI asks never to quote; the call's real
    // answer is the `task_notification` that follows.
    const launched = value.tool_use_result !== undefined && Option.isSome(decodeAsyncLaunch(value.tool_use_result))
    const events: Array<ExternalEvent> = []
    for (const raw of value.message.content) {
      const decodedBlock = decodeClaudeBlock(raw)
      if (Option.isNone(decodedBlock)) {
        events.push(unhandledBlock(raw))
        continue
      }
      const block = decodedBlock.value
      if (block.type !== 'tool_result' || launched) continue
      const result: Extract<ExternalEvent, { readonly _tag: 'ToolResult' }> = {
        _tag: 'ToolResult',
        callId: block.tool_use_id,
        output: claudeToolOutput(block.content),
        isError: block.is_error ?? false,
      }
      events.push(parent === null ? result : { _tag: 'Subagent', parent, activity: result })
    }
    return Option.some(events)
  }
  // `result`: `is_error` carries the CLI's own failure text. The result text itself duplicates the assistant messages,
  // which are already in the thread, so it is not posted again.
  const events: Array<ExternalEvent> = []
  const cost = value.total_cost_usd ?? 0
  const costMicros = Number.isFinite(cost) ? Math.max(0, Math.round(cost * 1_000_000)) : 0
  const sinceLast = Object.values(value.model_usage_since_last_result ?? {})
  const ledger = Object.values(value.modelUsage ?? {})
  // A result's `usage` is its own segment only, and a turn with a background subagent prints two of them, while
  // `modelUsage` and `total_cost_usd` are the process's running totals, the subagent's work included (t3code reads the
  // same ledger): the turn records that total once.
  // A CLI that names what changed since its previous result is read by that: the running totals of a warm CLI span every
  // turn it answered, and the deltas of one turn's results add up to the same total as its process ledger.
  if (sinceLast.length > 0) {
    const cached = sinceLast.reduce((sum, entry) => sum + Math.trunc(entry.cacheReadInputTokens ?? 0), 0)
    const spent = sinceLast.reduce((sum, entry) => sum + (entry.costUSD ?? 0), 0)
    events.push({
      _tag: 'Usage',
      provider: claudeCodeProtocolId,
      model: null,
      inputTokens: sinceLast.reduce((sum, entry) => sum + Math.trunc(entry.inputTokens) + Math.trunc(entry.cacheCreationInputTokens ?? 0), cached),
      outputTokens: sinceLast.reduce((sum, entry) => sum + Math.trunc(entry.outputTokens), 0),
      cachedTokens: cached,
      costMicros: Number.isFinite(spent) ? Math.max(0, Math.round(spent * 1_000_000)) : 0,
    })
  } else if (ledger.length > 0) {
    const cached = ledger.reduce((sum, entry) => sum + Math.trunc(entry.cacheReadInputTokens ?? 0), 0)
    events.push({
      _tag: 'Usage',
      provider: claudeCodeProtocolId,
      model: null,
      inputTokens: ledger.reduce((sum, entry) => sum + Math.trunc(entry.inputTokens) + Math.trunc(entry.cacheCreationInputTokens ?? 0), cached),
      outputTokens: ledger.reduce((sum, entry) => sum + Math.trunc(entry.outputTokens), 0),
      cachedTokens: cached,
      costMicros,
      ledger: 'process',
    })
  } else if (value.usage !== undefined) {
    const cached = Math.trunc(value.usage.cache_read_input_tokens ?? 0)
    // Claude Code reports `input_tokens` as the uncached part of the prompt, its cache reads and writes beside it.
    // Every usage row counts the whole prompt in `inputTokens` (the models providers do the same), so that a cache hit
    // rate is hits over the prompt and a cost per million tokens divides the right number.
    const input = Math.trunc(value.usage.input_tokens) + cached + Math.trunc(value.usage.cache_creation_input_tokens ?? 0)
    events.push({
      _tag: 'Usage',
      provider: claudeCodeProtocolId,
      model: null,
      inputTokens: input,
      outputTokens: Math.trunc(value.usage.output_tokens),
      cachedTokens: cached,
      costMicros,
    })
  }
  // A turn interrupted on request (a `now` steer, an interrupt control request) ends `aborted_tools` / `aborted_streaming`
  // (claude 2.1.332, recorded): what was asked for, not a failure of the turn that goes on with the next message.
  const interrupted = value.terminal_reason?.startsWith('aborted') === true
  if (value.is_error && !interrupted) events.push({ _tag: 'Failure', message: short(value.result ?? 'the Claude Code result reported an error', 2_000) })
  return Option.some(events)
}

const codexUsage = Schema.Struct({
  input_tokens: Schema.Number,
  cached_input_tokens: Schema.optionalKey(Schema.Number),
  output_tokens: Schema.Number,
  reasoning_output_tokens: Schema.optionalKey(Schema.Number),
})

const codexItem = Schema.Union([
  Schema.Struct({ id: Schema.String, type: Schema.Literal('agent_message'), text: Schema.String }),
  Schema.Struct({ id: Schema.String, type: Schema.Literal('reasoning'), text: Schema.String }),
  Schema.Struct({
    id: Schema.String,
    type: Schema.Literal('command_execution'),
    command: Schema.String,
    aggregated_output: Schema.optionalKey(Schema.NullOr(Schema.String)),
    exit_code: Schema.optionalKey(Schema.NullOr(Schema.Number)),
    status: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
  Schema.Struct({
    id: Schema.String,
    type: Schema.Literal('file_change'),
    changes: Schema.Json,
    status: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
  Schema.Struct({
    id: Schema.String,
    type: Schema.Literal('mcp_tool_call'),
    server: Schema.String,
    tool: Schema.String,
    arguments: Schema.optionalKey(Schema.Json),
    result: Schema.optionalKey(Schema.Json),
    error: Schema.optionalKey(Schema.Json),
    status: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
  Schema.Struct({
    id: Schema.String,
    type: Schema.Literal('web_search'),
    query: Schema.optionalKey(Schema.String),
  }),
])

const CodexLine = Schema.Union([
  Schema.Struct({ type: Schema.Literal('thread.started'), thread_id: Schema.String }),
  Schema.Struct({ type: Schema.Literal('turn.completed'), usage: codexUsage }),
  Schema.Struct({ type: Schema.Literal('turn.failed'), error: Schema.Struct({ message: Schema.String }) }),
  Schema.Struct({ type: Schema.Literal('error'), message: Schema.String }),
  Schema.Struct({
    type: Schema.Literal('item.completed'),
    item: codexItem,
  }),
])
const decodeCodexLine = Schema.decodeUnknownOption(CodexLine)

const codexEvents = (line: string): Option.Option<ReadonlyArray<ExternalEvent>> => {
  const parsed = jsonOf(line)
  if (Option.isNone(parsed)) return Option.none()
  const decoded = decodeCodexLine(parsed.value)
  if (Option.isNone(decoded)) return Option.none()
  const value = decoded.value
  if (value.type === 'thread.started') return Option.some([{ _tag: 'Session', sessionId: value.thread_id }])
  if (value.type === 'turn.failed') return Option.some([{ _tag: 'Failure', message: short(codexFailureMessage(value.error.message), 2_000) }])
  if (value.type === 'error') return Option.some([{ _tag: 'Failure', message: short(codexFailureMessage(value.message), 2_000) }])
  // The session's spend so far, not this turn's: `codex exec resume` reports the earlier turns again (recorded, 0.174).
  if (value.type === 'turn.completed')
    return Option.some([
      {
        _tag: 'Usage',
        provider: codexProtocolId,
        model: null,
        inputTokens: Math.trunc(value.usage.input_tokens),
        outputTokens: Math.trunc(value.usage.output_tokens),
        cachedTokens: Math.trunc(value.usage.cached_input_tokens ?? 0),
        costMicros: 0,
        ledger: 'session',
      },
    ])
  // Only completed items become messages: started/updated would duplicate the call and the result.
  const item = value.item
  if (item.type === 'agent_message') return Option.some([{ _tag: 'Text', text: item.text }])
  if (item.type === 'reasoning') return Option.some([{ _tag: 'Reasoning', text: item.text }])
  if (item.type === 'command_execution')
    return Option.some([
      { _tag: 'ToolCall', callId: item.id, tool: 'shell', input: { command: item.command } },
      {
        _tag: 'ToolResult',
        callId: item.id,
        output: {
          output: item.aggregated_output ?? null,
          exitCode: item.exit_code ?? null,
          status: item.status ?? null,
        },
        isError: item.exit_code !== undefined && item.exit_code !== null && item.exit_code !== 0,
      },
    ])
  if (item.type === 'file_change')
    return Option.some([
      { _tag: 'ToolCall', callId: item.id, tool: 'file_change', input: { changes: item.changes } },
      { _tag: 'ToolResult', callId: item.id, output: { status: item.status ?? null }, isError: item.status === 'failed' },
    ])
  if (item.type === 'mcp_tool_call')
    return Option.some([
      {
        _tag: 'ToolCall',
        callId: item.id,
        tool: `${item.server}/${item.tool}`,
        input: item.arguments ?? null,
      },
      {
        _tag: 'ToolResult',
        callId: item.id,
        output: { result: item.result ?? null, error: item.error ?? null, status: item.status ?? null },
        // Codex writes `"error": null` on every call that succeeded.
        isError: (item.error !== undefined && item.error !== null) || item.status === 'failed',
      },
    ])
  if (item.type === 'web_search') return Option.some([{ _tag: 'ToolCall', callId: item.id, tool: 'web_search', input: { query: item.query ?? null } }])
  return Option.some([])
}

/** The built-ins whose CLI takes one of its provider's own model ids, never a `provider/model` pair (OpenCode's does). */
const nativeModelAgents: ReadonlySet<string> = new Set([claudeCodeAgentId, codexAgentId, copilotAgentId, vibeAgentId])

/**
 * The model id a runtime's CLI takes, from the id `agent.run` was asked for: a picker names a model by its runtime
 * (`claude-code/claude-opus-4-1`), and only that runtime's own namespace is removed. OpenCode's CLI takes a
 * `provider/model` pair whole, `#variant` included, so nothing is removed there; a runtime whose CLI takes one of its
 * provider's own ids refuses another provider's model (`None`) instead of running a different one than the one asked for.
 */
export const cliModel = (agent: string, model: string): Option.Option<string> => {
  if (agent === opencodeAgentId) return Option.some(model)
  const own = `${agent}/`
  const rest = model.startsWith(own) ? model.slice(own.length) : model
  return nativeModelAgents.has(agent) && rest.includes('/') ? Option.none() : Option.some(rest)
}

/**
 * Claude Code's `--mcp-config` (a JSON string is accepted beside a file) and its allow rule for that server's tools: a
 * headless turn cannot ask, and the kernel's own guards decide what an MCP caller may change.
 */
const claudeGatewayArgs = (gateway: McpGatewayServer | null | undefined) =>
  gateway == null
    ? []
    : [
        '--mcp-config',
        JSON.stringify({ mcpServers: { [gateway.name]: { type: 'stdio', command: gateway.command, args: gateway.args, env: gateway.env } } }),
        '--allowedTools',
        `mcp__${gateway.name}`,
      ]

/**
 * Claude Code's own permission mode: `bypassPermissions` on a full-access thread; when the person answers its asks
 * (`asks`), the mode that asks (`default`, or `acceptEdits` when file edits run unasked); else `dontAsk`, which runs the
 * read tools and refuses every call that would prompt. Without a mode the CLI refused every write even on a full-access
 * thread (daily-drive 2026-12-06 B1).
 */
const askingModes = { all: 'default', commands: 'acceptEdits' } as const
const claudePermissionMode = (fullAccess: boolean, asks: 'all' | 'commands' | null | undefined) =>
  fullAccess ? 'bypassPermissions' : asks == null ? 'dontAsk' : askingModes[asks]

/**
 * The folders a person added to NOTREcode, as Claude Code's own read scope: its tools start confined to the thread's working
 * directory, so a sibling project the person added was refused even for a read (`claude --help`: "Additional directories
 * to allow tool use"). One flag, because `--add-dir` takes the whole list after it (`<directories...>`). Only in a mode
 * where an edit still asks (`default`) or is refused (`dontAsk`): with `acceptEdits`, `bypassPermissions` or an auto-edit
 * thread the added folders would also be written unasked.
 */
const claudeDirectories = (input: ExternalProtocolArgs) =>
  input.directories === undefined || input.directories.length === 0 || input.fullAccess || input.asks === 'commands' || input.editsAllowed === true
    ? []
    : ['--add-dir', ...input.directories]

const claudeArgs = (input: ExternalProtocolArgs) => [
  '-p',
  '--output-format',
  'stream-json',
  '--input-format',
  'stream-json',
  '--verbose',
  // A subagent's own subagents (depth 2 and deeper) stream only with this flag, keyed by the inner `Agent` call.
  '--forward-subagent-text',
  '--permission-mode',
  claudePermissionMode(input.fullAccess, input.asks),
  ...(input.fullAccess || input.asks == null ? [] : ['--permission-prompt-tool', 'stdio']),
  ...claudeDirectories(input),
  ...claudeGatewayArgs(input.mcpGateway),
  ...(input.effort == null ? [] : ['--effort', input.effort]),
  // The brief of the role the turn carries (the composer's agent select), after Claude Code's own system prompt.
  ...(input.instructions == null || input.instructions === '' ? [] : ['--append-system-prompt', input.instructions]),
  ...(input.model == null ? [] : ['--model', input.model]),
  ...(input.sessionId === null ? [] : ['--resume', input.sessionId]),
]

/**
 * The stream-json user message: the prompt, then each picture as an image block (base64), as the Messages API takes it.
 * `uuid` names it, so a warm CLI's result says which message it answered (`user_message_uuids`).
 */
const claudeStdin = (prompt: string, images: ReadonlyArray<ExternalImage> = [], uuid?: string) => {
  const message = {
    role: 'user',
    content: [
      { type: 'text', text: prompt },
      ...images.map(image => ({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.base64 } })),
    ],
  }
  const line = uuid === undefined ? { type: 'user', message } : { type: 'user', message, uuid, session_id: '', parent_tool_use_id: null }
  return `${JSON.stringify(line)}\n`
}

/** A permission ask Claude Code writes with `--permission-prompt-tool stdio` (recorded, claude 2.1.314). */
const ClaudePermissionAsk = Schema.Struct({
  type: Schema.Literal('control_request'),
  request_id: Schema.String,
  request: Schema.Struct({
    subtype: Schema.Literal('can_use_tool'),
    tool_name: Schema.String,
    input: Schema.Json,
    tool_use_id: Schema.optionalKey(Schema.String),
  }),
})
const decodeClaudePermissionAsk = Schema.decodeUnknownOption(ClaudePermissionAsk)

/** The lines that move a turn's end: a result, and the background subagents still running when it came. */
const ClaudeTurnLine = Schema.Struct({ type: Schema.String, subtype: Schema.optionalKey(Schema.String) })
const decodeClaudeTurnLine = Schema.decodeUnknownOption(ClaudeTurnLine)

/**
 * Asks over stdin (the Agent SDK's `canUseTool`): each `can_use_tool` request is answered with `allow` and the input it
 * asked about, or `deny`. The turn ends at a result with no background subagent left: one still running makes the CLI
 * print another result once it is done.
 */
const claudePermissionPrompt: ExternalPermissionPrompt = {
  request: line =>
    Option.map(Option.flatMap(jsonOf(line), decodeClaudePermissionAsk), asked => ({
      id: asked.request_id,
      callId: asked.request.tool_use_id ?? asked.request_id,
      tool: asked.request.tool_name,
      input: asked.request.input,
    })),
  answer: (asked, allowed) =>
    `${JSON.stringify({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: asked.id,
        response: allowed ? { behavior: 'allow', updatedInput: asked.input } : { behavior: 'deny', message: 'The person declined this call in notrecode.' },
      },
    })}\n`,
  turnEnds: () => {
    let running = 0
    return line => {
      const decoded = Option.flatMap(jsonOf(line), decodeClaudeTurnLine)
      if (Option.isNone(decoded)) return false
      if (decoded.value.type === 'system' && decoded.value.subtype === 'task_started') running += 1
      if (decoded.value.type === 'system' && decoded.value.subtype === 'task_notification') running = Math.max(0, running - 1)
      return decoded.value.type === 'result' && running === 0
    }
  },
}

/** `claude -p --output-format stream-json --input-format stream-json --verbose [--model <id>] [--resume <s>]`, prompt on stdin. */
export const claudeCodeProtocol: ExternalProtocol = {
  id: claudeCodeProtocolId,
  binary: 'claude',
  // The versions of the recorded sessions in test/fixtures/claude-live (claude-live-captures.test.ts keeps them equal).
  testedVersions: ['2.1.314', '2.1.332'],
  defaultModel: 'claude-code',
  args: claudeArgs,
  stdin: claudeStdin,
  images: true,
  parseLine: claudeEvents,
  permissionPrompt: claudePermissionPrompt,
  // A result is the line that reports a turn's answer, whether or not a background subagent of the same CLI still runs.
  resultLine: line => Option.exists(Option.flatMap(jsonOf(line), decodeClaudeTurnLine), decoded => decoded.type === 'result'),
  // Claude Code's tool names and inputs (claude 2.1.314).
  toolViews: [
    { tool: 'Read', label: 'Read', summary: ['{input.file_path}'], activity: cliActivity.read },
    { tool: 'Write', label: 'Write', summary: ['{input.file_path}'], activity: cliActivity.wrote },
    { tool: 'Edit', label: 'Edit', summary: ['{input.file_path}'], activity: cliActivity.edited },
    { tool: 'MultiEdit', label: 'Edit', summary: ['{input.file_path}'], activity: cliActivity.edited },
    { tool: 'NotebookEdit', label: 'Edit', summary: ['{input.notebook_path}'], activity: cliActivity.edited },
    { tool: 'Bash', label: 'Run', summary: ['{input.command}'], activity: cliActivity.ran },
    { tool: 'Glob', label: 'Glob', summary: ['{input.pattern} in {input.path}', '{input.pattern}'], activity: cliActivity.searched },
    { tool: 'Grep', label: 'Grep', summary: ['{input.pattern} in {input.path}', '{input.pattern}'], activity: cliActivity.searched },
    { tool: 'WebFetch', label: 'Fetch', summary: ['{input.url}'] },
    { tool: 'WebSearch', label: 'Search the web', summary: ['{input.query}'], activity: cliActivity.searched },
    { tool: 'Agent', label: 'Subagent', summary: ['{input.description}'], result: ['{output.status}'] },
    { tool: 'Task', label: 'Subagent', summary: ['{input.description}'] },
    { tool: 'TodoWrite', label: 'Plan' },
  ],
  // A headless claude whose stdin closed stops its background agents and commands 10 min after its last result and exits
  // 0 (claude 2.1.332: "Background tasks still running 10m after the last turn … stopping them", recorded in
  // test/fixtures/claude-live/background-agent-stdin-closed-long.ndjson; the owner's subagents died this way). The turn
  // waits for them instead, as `turnEnds` does, up to 4 h (t3code's background pin): an agent.interrupt still stops it.
  environment: { CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: String(4 * 60 * 60 * 1000) },
  // `--setting-sources project,local` still reads `~/.claude/CLAUDE.md` (claude 2.1.314, measured): this switch drops every
  // CLAUDE.md, the project's included, and keeps the OAuth login that `--bare` would refuse.
  withoutGlobalInstructions: () => ({ CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1' }),
}

/**
 * The sandbox flags a `codex exec` turn runs under. Codex asks to escalate a write its sandbox refuses, and a headless
 * turn cannot answer that ask (`approval request failed`, owner r119): so only the mode that asks for nothing gets a
 * writable sandbox, and it gets the flag that drops approvals and the sandbox together (`-s danger-full-access` alone
 * keeps the escalation). `auto-edit` writes inside the workspace, plus the store its workspace keeps outside it.
 * `read-only` stays every mode that would ask: this CLI cannot park a guarded write for a person.
 */
const codexSandboxArgs = (input: ExternalProtocolArgs): ReadonlyArray<string> => {
  if (input.fullAccess) return ['--dangerously-bypass-approvals-and-sandbox']
  if (input.editsAllowed === true) return ['--sandbox', 'workspace-write', ...(input.writableDirs ?? []).flatMap(dir => ['--add-dir', dir])]
  return ['--sandbox', 'read-only']
}

const codexArgs = (input: ExternalProtocolArgs) => [
  'exec',
  '--json',
  '--skip-git-repo-check',
  ...codexSandboxArgs(input),
  ...codexConfigArgs({ gateway: input.mcpGateway, effort: input.effort, instructions: input.instructions }),
  // `codex exec` takes its model before the `resume` subcommand and the prompt, which are the turn's positionals.
  ...(input.model == null ? [] : ['--model', input.model]),
  ...(input.sessionId === null ? [] : ['resume', input.sessionId]),
  // `-i` takes several values and would swallow the prompt: one `--image=<file>` each, after `resume`, which has its own.
  ...(input.images ?? []).map(image => `--image=${image.path}`),
  input.prompt,
]

/**
 * `codex exec --json --skip-git-repo-check [--sandbox read-only | --sandbox workspace-write --add-dir <store> |
 * --dangerously-bypass-approvals-and-sandbox] [--model <id>] [resume <s>] [--image=<file>…] <prompt>`, no stdin.
 */
export const codexProtocol: ExternalProtocol = {
  id: codexProtocolId,
  binary: 'codex',
  defaultModel: 'codex',
  args: codexArgs,
  stdin: () => null,
  images: true,
  parseLine: codexEvents,
  // A turn's answer is its `turn.completed` line: a CLI that exits cleanly before it lost the turn.
  resultLine: line => Option.exists(Option.flatMap(jsonOf(line), decodeCodexLine), decoded => decoded.type === 'turn.completed'),
  toolViews: codexToolViews,
  // An ask-mode turn of this runtime runs on the app-server, which asks its questions on the thread.
  asksQuestions: true,
}

/** The protocol adapters this package ships; a distribution registers its own beside them. */
export const builtinProtocols: ReadonlyArray<ExternalProtocol> = [
  claudeCodeProtocol,
  codexProtocol,
  codexAppServerProtocol,
  opencodeProtocol,
  copilotProtocol,
  vibeProtocol,
  piProtocol,
]

/**
 * The Codex app-server's per-thread runner, beside the descriptor `builtinProtocols` carries: a turn of this protocol
 * runs on one process per thread (`codexAppServerThread`), while `runExternalProcess` drives one process per turn and
 * waits for its exit, which an app-server never gives. A profile selects the protocol by naming `codex-app-server`.
 */
export { codexAppServerProtocol }
export { codexAppServerThread, interruptGraceMs, killAfterMs, type CodexAppServerOptions, type CodexAppServerSession } from './protocol-codex-app-server.ts'
export type { PermissionRequest } from './process.ts'

/**
 * The protocols a boot resolves, which `externalAgentPlugin` reads here instead of holding a list of its own. A
 * `Context.Reference` whose default is the built-in adapters, so a runtime loaded from a plugin file needs no new service
 * and a provider adds its own with a layer over this one (the same shape as `Host` in `@notrecode/host`): forgetting the
 * layer still resolves the built-ins, never an empty registry.
 */
export const Protocols = Context.Reference<ReadonlyArray<ExternalProtocol>>('@notrecode/agent-runtimes/Protocols', {
  defaultValue: () => builtinProtocols,
})

/** The built-in adapters as a layer, named where a boot assembles its runtimes; a distribution provides its own instead. */
export const protocolsLayer: Layer.Layer<never> = Layer.succeed(Protocols, builtinProtocols)

/**
 * Adds `extra` to the boot's protocols: `Layer.mergeAll(platform, withProtocols([mine]))`. Without a layer over it, the
 * base is the default above, so a provider that supplies only its own protocol keeps the built-ins as well.
 */
export const withProtocols = (extra: ReadonlyArray<ExternalProtocol>): Layer.Layer<never> =>
  Layer.effect(
    Protocols,
    Effect.gen(function* () {
      const protocols = yield* Protocols

      return [...protocols, ...extra]
    }),
  )
