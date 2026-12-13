import { Schema } from 'effect'
import { ExternalRateLimitWindow } from './accounts.ts'
import { Count } from './count.ts'

const UsageFields = {
  provider: Schema.String,
  model: Schema.NullOr(Schema.String),
  inputTokens: Count,
  outputTokens: Count,
  cachedTokens: Count,
  costMicros: Count,
}

/**
 * What a CLI's own subagent did (Claude Code's `Agent` call, Codex's `spawnAgent`, OpenCode's `subagent`): it started
 * (in the background or not), wrote, called a tool, got a tool's answer, or ended. Its work is not the agent's answer, so
 * it is kept apart under the call that started it. The runtime adapter says which call started a subagent (`Started`);
 * `Ended` is for a runtime whose start call answers before its subagent does. `Backgrounded` marks one of a subagent's
 * own commands that runs on in the background, which is not a subagent.
 */
const SubagentActivity = Schema.Union([
  Schema.TaggedStruct('Started', {
    background: Schema.Boolean,
    /** False when the CLI waits for background work but never streams a separate wake result. */
    outlivesTurn: Schema.optionalKey(Schema.Boolean),
    /** Its short label (Claude's `description`); null leaves the reader to the start call's input. */
    name: Schema.NullOr(Schema.String),
    /** What it was asked; null leaves the reader to the start call's input. */
    task: Schema.NullOr(Schema.String),
    /** The model it runs on, when the runtime knows it. */
    model: Schema.NullOr(Schema.String),
  }),
  Schema.TaggedStruct('Ended', { state: Schema.Literals(['finished', 'failed', 'cancelled']), text: Schema.NullOr(Schema.String) }),
  Schema.TaggedStruct('Backgrounded', {}),
  Schema.TaggedStruct('Text', { text: Schema.String }),
  Schema.TaggedStruct('ToolCall', { callId: Schema.String, tool: Schema.String, input: Schema.Json }),
  Schema.TaggedStruct('ToolResult', { callId: Schema.String, output: Schema.Json, isError: Schema.Boolean }),
])

/**
 * One thing a CLI's JSON event stream said, normalized across CLIs. A line can carry several: an assistant line has
 * text and tool calls, a tool-result line has results, a result line has usage.
 */
export const ExternalEvent = Schema.Union([
  Schema.TaggedStruct('Subagent', { parent: Schema.String, activity: SubagentActivity }),
  Schema.TaggedStruct('Session', { sessionId: Schema.String }),
  Schema.TaggedStruct('Model', { model: Schema.String }),
  Schema.TaggedStruct('Text', { text: Schema.String }),
  Schema.TaggedStruct('Reasoning', { text: Schema.String }),
  Schema.TaggedStruct('ToolCall', { callId: Schema.String, tool: Schema.String, input: Schema.Json }),
  Schema.TaggedStruct('ToolResult', { callId: Schema.String, output: Schema.Json, isError: Schema.Boolean }),
  Schema.TaggedStruct('Usage', {
    ...UsageFields,
    /**
     * A running total rather than one segment's spend: the turn records only what it grew by. `process`: the CLI
     * process's total, from zero each process (Claude Code's `modelUsage` and `total_cost_usd`); `session`: the CLI
     * session's total across the turns that resumed it (`codex exec`'s `turn.completed`), whose previous value the thread
     * keeps (`sessionSpentKind`).
     */
    ledger: Schema.optionalKey(Schema.Literals(['process', 'session'])),
  }),
  Schema.TaggedStruct('Failure', { message: Schema.String }),
  /**
   * What started a turn the person did not: a background task that reported (`task`, its summary) or a message another
   * agent or session sent this one (`agent`, its text). A turn a person's message started carries none.
   */
  Schema.TaggedStruct('Trigger', { source: Schema.Literals(['task', 'agent']), text: Schema.String }),
  Schema.TaggedStruct('RateLimits', { windows: Schema.Array(ExternalRateLimitWindow) }),
  /**
   * A part of a line this protocol cannot read (a content block a newer CLI added): the line's other parts still count,
   * and the process reader counts this one in `unhandledLines` instead of handing it on.
   */
  Schema.TaggedStruct('Unhandled', { part: Schema.String }),
])
export type ExternalEvent = typeof ExternalEvent.Type
