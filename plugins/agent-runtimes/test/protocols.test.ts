import { EventBus, EventBuses } from '@notrecode/events-bus'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { harnessVersionTargets } from '@notrecode/agent-runtime-contracts/version-targets'
import { fakeProtocol } from '@notrecode/agent-runtime-contracts/testing'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { Effect, Layer, Option, Schema } from 'effect'
import { claudeCodeProtocol, codexProtocol, externalAgentPlugin, McpGatewayServers, withProtocols } from '../src/index.ts'
import { cliModel } from '../src/protocols.ts'
import { scratch, session, spawns } from './harness.ts'

const eventsOf = (protocol: typeof claudeCodeProtocol, line: typeof Schema.Json.Type) => {
  const parsed = protocol.parseLine(JSON.stringify(line))
  assert.isTrue(Option.isSome(parsed), `expected ${JSON.stringify(line)} to be recognized`)
  return Option.isSome(parsed) ? parsed.value : []
}

describe('claude code stream-json', () => {
  it('decodes the init session and model', () => {
    const events = eventsOf(claudeCodeProtocol, { type: 'system', subtype: 'init', session_id: 's1', model: 'claude-sonnet-4-5' })
    assert.deepStrictEqual(events, [
      { _tag: 'Session', sessionId: 's1' },
      { _tag: 'Model', model: 'claude-sonnet-4-5' },
    ])
  })

  it('turns an assistant message into text, reasoning and tool calls', () => {
    const events = eventsOf(claudeCodeProtocol, {
      type: 'assistant',
      session_id: 's1',
      message: {
        content: [
          { type: 'thinking', thinking: 'considering' },
          { type: 'text', text: 'reading' },
          { type: 'tool_use', id: 't1', name: 'Read', input: { path: 'a.ts' } },
        ],
      },
    })
    assert.deepStrictEqual(events, [
      { _tag: 'Reasoning', text: 'considering' },
      { _tag: 'Text', text: 'reading' },
      { _tag: 'ToolCall', callId: 't1', tool: 'Read', input: { path: 'a.ts' } },
    ])
  })

  it('turns a user tool_result into a ToolResult and keeps the error flag', () => {
    const events = eventsOf(claudeCodeProtocol, {
      type: 'user',
      session_id: 's1',
      message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'boom', is_error: true }] },
    })
    assert.deepStrictEqual(events, [{ _tag: 'ToolResult', callId: 't1', output: { text: 'boom' }, isError: true }])
  })

  it('turns a rate_limit_event into the windows it names (recorded shape, claude 2.1.x)', () => {
    const events = eventsOf(claudeCodeProtocol, {
      type: 'rate_limit_event',
      rate_limit_info: {
        status: 'allowed_warning',
        resetsAt: 1792833000,
        rateLimitType: 'seven_day',
        utilization: 0.85,
        overageStatus: 'rejected',
        isUsingOverage: false,
        unifiedWindows: { five_hour: { utilization: 0.05, resetsAt: 1792195800 } },
      },
      uuid: 'u1',
      session_id: 's1',
    })
    assert.deepStrictEqual(events, [
      {
        _tag: 'RateLimits',
        windows: [
          { id: 'five_hour', usedPercent: 5, resetsAt: 1_792_195_800_000, status: 'allowed' },
          { id: 'seven_day', usedPercent: 85, resetsAt: 1_792_833_000_000, status: 'warning' },
        ],
      },
    ])
    const rejected = eventsOf(claudeCodeProtocol, {
      type: 'rate_limit_event',
      rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1792195800 },
    })
    assert.deepStrictEqual(rejected, [
      { _tag: 'RateLimits', windows: [{ id: 'five_hour', usedPercent: null, resetsAt: 1_792_195_800_000, status: 'rejected' }] },
    ])
  })

  it('reports the result usage and cost with the cache reads counted in the prompt, and the result text is not posted twice', () => {
    const events = eventsOf(claudeCodeProtocol, {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'answer',
      session_id: 's1',
      total_cost_usd: 0.012,
      usage: { input_tokens: 120, cache_read_input_tokens: 20, output_tokens: 30 },
    })
    // Claude Code's `input_tokens` is the uncached part: 120 in with 20 served from the cache is a 140-token prompt, so
    // `notre usage` and the context inspector divide hits by the whole prompt instead of by a remainder.
    assert.deepStrictEqual(events, [
      { _tag: 'Usage', provider: 'claude-code', model: null, inputTokens: 140, outputTokens: 30, cachedTokens: 20, costMicros: 12_000 },
    ])
    const written = eventsOf(claudeCodeProtocol, {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'answer',
      session_id: 's1',
      total_cost_usd: 0,
      usage: { input_tokens: 2, cache_read_input_tokens: 11_854, cache_creation_input_tokens: 100, output_tokens: 186 },
    })
    assert.deepInclude(written[0] ?? {}, { _tag: 'Usage', inputTokens: 11_956, cachedTokens: 11_854 })
  })

  // Recorded from claude 2.1.314 (2026-12-07): an `Agent` subagent runs in the background; its own lines carry
  // `parent_tool_use_id`, the call answers at once with metadata the CLI says never to quote, and the outcome comes later.
  describe('a background subagent', () => {
    const parent = 'toolu_016MpnVwbwdC95f1fzrjTniB'
    it('keeps the subagent’s narration, tool calls and their answers apart, under its Agent call, never as the agent’s answer', () => {
      const line = (content: ReadonlyArray<Schema.Json>) => ({ type: 'assistant', session_id: 's', parent_tool_use_id: parent, message: { content } })
      assert.deepStrictEqual(eventsOf(claudeCodeProtocol, line([{ type: 'text', text: 'I could not list the files.' }])), [
        { _tag: 'Subagent', parent, activity: { _tag: 'Text', text: 'I could not list the files.' } },
      ])
      assert.deepStrictEqual(eventsOf(claudeCodeProtocol, line([{ type: 'thinking', thinking: 'hmm' }])), [], 'the CLI prints its thinking redacted')
      assert.deepStrictEqual(eventsOf(claudeCodeProtocol, line([{ type: 'tool_use', id: 'toolu_b', name: 'Bash', input: { command: 'find .' } }])), [
        { _tag: 'Subagent', parent, activity: { _tag: 'ToolCall', callId: 'toolu_b', tool: 'Bash', input: { command: 'find .' } } },
      ])
      const answered = {
        type: 'user',
        session_id: 's',
        parent_tool_use_id: parent,
        message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_b', content: 'a.ts' }] },
      }
      assert.deepStrictEqual(eventsOf(claudeCodeProtocol, answered), [
        { _tag: 'Subagent', parent, activity: { _tag: 'ToolResult', callId: 'toolu_b', output: { text: 'a.ts' }, isError: false } },
      ])
      const started = {
        type: 'system',
        subtype: 'task_started',
        task_id: 'a1',
        tool_use_id: parent,
        task_type: 'local_agent',
        is_backgrounded: true,
        session_id: 's',
      }
      assert.deepStrictEqual(eventsOf(claudeCodeProtocol, started), [
        { _tag: 'Subagent', parent, activity: { _tag: 'Started', background: true, name: null, task: null, model: null } },
      ])
      // A shell task the main agent started is not a subagent.
      assert.deepStrictEqual(eventsOf(claudeCodeProtocol, { ...started, task_type: 'local_bash' }), [{ _tag: 'Session', sessionId: 's' }])
      // A subagent's own background command (recorded 2026-12-11, a fork waiting on its check): the subagent waits on it,
      // and it is no subagent of its own.
      const command = {
        type: 'system',
        subtype: 'task_started',
        task_id: 'b7mpba04t',
        run_id: '0mxjh6jdv-31a14823',
        owned_by_subagent: true,
        tool_use_id: 'toolu_01Erd3MosobubjX3W8bq59FL',
        is_backgrounded: true,
        parent_task_id: 'a9410c1bda6c62774',
        task_type: 'local_bash',
        session_id: 's',
      }
      assert.deepStrictEqual(eventsOf(claudeCodeProtocol, command), [
        { _tag: 'Subagent', parent: 'toolu_01Erd3MosobubjX3W8bq59FL', activity: { _tag: 'Backgrounded' } },
      ])
      // The main agent's own lines say `parent_tool_use_id: null` and stay its answer.
      assert.deepStrictEqual(
        eventsOf(claudeCodeProtocol, { type: 'assistant', session_id: 's', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'done' }] } }),
        [{ _tag: 'Text', text: 'done' }],
      )
    })

    it('answers the Agent call with the subagent’s outcome instead of the launch metadata', () => {
      const launched = {
        type: 'user',
        session_id: 's',
        parent_tool_use_id: null,
        // Recorded on 2.1.314 and 2.1.332 (claude-live `real-background-agent`, `background-agent-late`).
        tool_use_result: { isAsync: true, status: 'async_launched', agentId: 'a1' },
        message: {
          content: [
            {
              tool_use_id: parent,
              type: 'tool_result',
              content: [{ type: 'text', text: 'Async agent launched successfully. (This tool result is internal metadata — never quote it.)\nagentId: a1' }],
            },
          ],
        },
      }
      assert.deepStrictEqual(eventsOf(claudeCodeProtocol, launched), [])
      const notification = {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'a1',
        tool_use_id: parent,
        status: 'completed',
        summary: 'I could not list the files.',
        session_id: 's',
      }
      assert.deepStrictEqual(eventsOf(claudeCodeProtocol, notification), [
        { _tag: 'ToolResult', callId: parent, output: { status: 'completed', summary: 'I could not list the files.' }, isError: false },
        // Owner 2026-12-13: a turn the report started read as part of the one before it; it now says what started it.
        { _tag: 'Trigger', source: 'task', text: 'I could not list the files.' },
      ])
      assert.deepInclude(eventsOf(claudeCodeProtocol, { ...notification, status: 'failed' })[0] ?? {}, { isError: true })
    })

    it("reads another session's message as what started the turn, and a person's own words as nothing of the kind", () => {
      const sent = {
        type: 'user',
        session_id: 's',
        parent_tool_use_id: null,
        message: {
          role: 'user',
          content: [{ type: 'text', text: '<cross-session-message from="lead">vcs-phone: started (ws agent-web-ux-vcs-phone).</cross-session-message>' }],
        },
      }
      assert.deepStrictEqual(eventsOf(claudeCodeProtocol, sent), [
        { _tag: 'Trigger', source: 'agent', text: 'vcs-phone: started (ws agent-web-ux-vcs-phone).' },
      ])
      assert.deepStrictEqual(eventsOf(claudeCodeProtocol, { ...sent, message: { role: 'user', content: 'just a person typing' } }), [])
    })

    it('reads the background launch from the line’s tool_use_result, not from the wording of its metadata', () => {
      const launched = {
        type: 'user',
        session_id: 's',
        parent_tool_use_id: null,
        tool_use_result: { isAsync: true, status: 'async_launched', agentId: 'a1' },
        message: { content: [{ tool_use_id: parent, type: 'tool_result', content: [{ type: 'text', text: 'Agent a1 is running in the background.' }] }] },
      }
      assert.deepStrictEqual(eventsOf(claudeCodeProtocol, launched), [])
      // An answer that merely quotes the old wording is still the tool's answer.
      const quoted = {
        type: 'user',
        session_id: 's',
        parent_tool_use_id: null,
        message: { content: [{ tool_use_id: 'toolu_c', type: 'tool_result', content: 'Async agent launched successfully.' }] },
      }
      assert.deepStrictEqual(eventsOf(claudeCodeProtocol, quoted), [
        { _tag: 'ToolResult', callId: 'toolu_c', output: { text: 'Async agent launched successfully.' }, isError: false },
      ])
    })
  })

  // A newer CLI can add a content block this protocol does not know (CLI drift, plans/work/runtime-hardening.md R1):
  // the line's other blocks are still the answer, and the block it could not read is named, never dropped in silence.
  it('keeps the text of an assistant line that also carries redacted thinking and a block of a newer CLI', () => {
    const events = eventsOf(claudeCodeProtocol, {
      type: 'assistant',
      session_id: 's1',
      message: {
        content: [
          { type: 'redacted_thinking', data: 'EuYBCkQYAiJA' },
          { type: 'citations_delta_v9', id: 'x1', payload: { a: 1 } },
          { type: 'text', text: 'still the answer' },
          { type: 'tool_use', id: 't1', name: 'Read', input: { path: 'a.ts' } },
        ],
      },
    })
    assert.deepStrictEqual(events, [
      { _tag: 'Unhandled', part: 'citations_delta_v9' },
      { _tag: 'Text', text: 'still the answer' },
      { _tag: 'ToolCall', callId: 't1', tool: 'Read', input: { path: 'a.ts' } },
    ])
  })

  it('keeps the tool results of a user line that also carries a block of a newer CLI', () => {
    const events = eventsOf(claudeCodeProtocol, {
      type: 'user',
      session_id: 's1',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 't1', content: 'ok' },
          { type: 'tool_reference_v9', name: 'x' },
        ],
      },
    })
    assert.deepStrictEqual(events, [
      { _tag: 'ToolResult', callId: 't1', output: { text: 'ok' }, isError: false },
      { _tag: 'Unhandled', part: 'tool_reference_v9' },
    ])
  })

  it('does not fail the turn on an API retry system message', () => {
    const events = eventsOf(claudeCodeProtocol, { type: 'system', subtype: 'api_retry', session_id: 's1', attempt: 1 })
    assert.deepStrictEqual(events, [{ _tag: 'Session', sessionId: 's1' }])
  })

  it('turns an error result into a Failure', () => {
    const events = eventsOf(claudeCodeProtocol, { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'no auth', session_id: 's1' })
    assert.deepStrictEqual(events, [{ _tag: 'Failure', message: 'no auth' }])
  })

  it('ignores lines that are not JSON or not an event this protocol knows', () => {
    assert.isTrue(Option.isNone(claudeCodeProtocol.parseLine('Warning: something')))
    assert.isTrue(Option.isNone(claudeCodeProtocol.parseLine('{"type":"stream_event","event":{}}')))
    assert.isTrue(Option.isNone(claudeCodeProtocol.parseLine('')))
  })

  it('hands the added projects over only in a mode where every edit still asks or is refused', () => {
    const base = { prompt: 'hi', sessionId: null, fullAccess: false, directories: ['/projects/sibling'] }
    const addDir = (args: Parameters<typeof claudeCodeProtocol.args>[0]) => claudeCodeProtocol.args(args).includes('--add-dir')
    assert.isTrue(addDir({ ...base, asks: 'all' }), 'default mode asks before an edit in an added folder')
    assert.isTrue(addDir(base), 'dontAsk refuses an edit in an added folder')
    // acceptEdits, bypassPermissions and an auto-edit thread write unasked: an added folder would widen what they write.
    assert.isFalse(addDir({ ...base, asks: 'commands' }))
    assert.isFalse(addDir({ ...base, fullAccess: true }))
    assert.isFalse(addDir({ ...base, editsAllowed: true }))
  })
})

describe('codex exec --json', () => {
  it('reads the thread id from thread.started', () => {
    assert.deepStrictEqual(eventsOf(codexProtocol, { type: 'thread.started', thread_id: 'thr-1' }), [{ _tag: 'Session', sessionId: 'thr-1' }])
  })

  it('turns a completed command into a tool call and its result', () => {
    const events = eventsOf(codexProtocol, {
      type: 'item.completed',
      item: { id: 'item-1', type: 'command_execution', command: 'ls', aggregated_output: 'a.ts', exit_code: 0, status: 'completed' },
    })
    assert.deepStrictEqual(events, [
      { _tag: 'ToolCall', callId: 'item-1', tool: 'shell', input: { command: 'ls' } },
      { _tag: 'ToolResult', callId: 'item-1', output: { output: 'a.ts', exitCode: 0, status: 'completed' }, isError: false },
    ])
  })

  it('keeps a failed command as an error result', () => {
    const events = eventsOf(codexProtocol, {
      type: 'item.completed',
      item: { id: 'item-1', type: 'command_execution', command: 'false', exit_code: 1, status: 'failed' },
    })
    assert.deepInclude(events[1] ?? {}, { _tag: 'ToolResult', isError: true })
  })

  it('keeps an MCP call that reported `error: null` as a success, and one with an error as a failure (codex 0.174, recorded)', () => {
    const item = { id: 'item_1', type: 'mcp_tool_call', server: 'notrecode', tool: 'tools.search', arguments: { query: 'vision' } }
    const ok = eventsOf(codexProtocol, { type: 'item.completed', item: { ...item, result: { content: [] }, error: null, status: 'completed' } })
    assert.deepInclude(ok[1] ?? {}, { _tag: 'ToolResult', isError: false })
    const failed = eventsOf(codexProtocol, { type: 'item.completed', item: { ...item, result: null, error: { message: 'boom' }, status: 'failed' } })
    assert.deepInclude(failed[1] ?? {}, { _tag: 'ToolResult', isError: true })
  })

  it('passes the reasoning effort as a model_reasoning_effort override before `resume`, and nothing when none was asked', () => {
    const args = codexProtocol.args({ prompt: 'hi', sessionId: 's1', fullAccess: false, effort: 'low' })
    const at = args.indexOf('model_reasoning_effort="low"')
    assert.isAbove(at, 0)
    assert.strictEqual(args[at - 1], '-c')
    assert.isBelow(at, args.indexOf('resume'))
    assert.notInclude(codexProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false }).join(' '), 'model_reasoning_effort')
  })

  it('does not post agent messages from item.started twice', () => {
    assert.isTrue(Option.isNone(codexProtocol.parseLine(JSON.stringify({ type: 'item.started', item: { id: 'x', type: 'agent_message', text: 'partial' } }))))
  })

  it('reports usage and failures', () => {
    assert.deepStrictEqual(eventsOf(codexProtocol, { type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 10, output_tokens: 25 } }), [
      // The session's total so far (recorded, codex-cli 0.174 `exec resume`): the turn records its growth.
      { _tag: 'Usage', provider: 'codex', model: null, inputTokens: 100, outputTokens: 25, cachedTokens: 10, costMicros: 0, ledger: 'session' },
    ])
    assert.deepStrictEqual(eventsOf(codexProtocol, { type: 'turn.failed', error: { message: 'quota' } }), [{ _tag: 'Failure', message: 'quota' }])
  })

  it('names the CLI version as the next step when the server refuses a model it does not list', () => {
    // The server filters each CLI's catalog by its version: codex 0.159.2 is refused gpt-6.2-sol that 0.174.0 lists.
    const [event] = eventsOf(codexProtocol, { type: 'error', message: 'model_not_in_accessible_catalog: gpt-6.2-sol' })
    assert.strictEqual(event?._tag, 'Failure')
    assert.match(event?._tag === 'Failure' ? event.message : '', /^model_not_in_accessible_catalog: gpt-6\.2-sol\. .*codex --version.*update Codex/)
  })

  it('recommends its protocol arguments', () => {
    // Read-only: this CLI cannot park a guarded write, so only a full-access thread gets a writable sandbox.
    assert.deepStrictEqual(codexProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false }), [
      'exec',
      '--json',
      '--skip-git-repo-check',
      '--sandbox',
      'read-only',
      'hi',
    ])
    assert.deepStrictEqual(codexProtocol.args({ prompt: 'hi', sessionId: 'thr-1', fullAccess: false }).slice(-3), ['resume', 'thr-1', 'hi'])
    assert.notInclude(codexProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false }), '--model')
    // The model is an option of `codex exec`, so it comes before the `resume` subcommand and the prompt.
    assert.deepStrictEqual(codexProtocol.args({ prompt: 'hi', sessionId: 'thr-1', fullAccess: false, model: 'gpt-5-codex' }).slice(-5), [
      '--model',
      'gpt-5-codex',
      'resume',
      'thr-1',
      'hi',
    ])
    assert.isNull(codexProtocol.stdin('hi'))
  })
})

describe('the model ids a runtime hands its CLI', () => {
  it('removes only the runtime’s own namespace, and takes a provider/model pair whole for OpenCode', () => {
    assert.deepStrictEqual(cliModel('claude-code', 'claude-code/claude-opus-4-1'), Option.some('claude-opus-4-1'))
    assert.deepStrictEqual(cliModel('codex', 'gpt-5-codex'), Option.some('gpt-5-codex'))
    assert.deepStrictEqual(cliModel('vibe', 'vibe/deepseek-v4-1-flash-1017'), Option.some('deepseek-v4-1-flash-1017'))
    // OpenCode's CLI is the one that wants `provider/model`: its prefix, the Go provider's, and the variant all stay.
    assert.deepStrictEqual(cliModel('opencode', 'opencode-go/kimi-k2#fast'), Option.some('opencode-go/kimi-k2#fast'))
    assert.deepStrictEqual(cliModel('opencode', 'opencode/gpt-5.1-codex'), Option.some('opencode/gpt-5.1-codex'))
  })

  it('refuses a built-in its provider cannot run instead of silently running another model', () => {
    assert.isTrue(Option.isNone(cliModel('claude-code', 'opencode-go/kimi-k2#fast')))
    assert.isTrue(Option.isNone(cliModel('codex', 'claude-code/claude-opus-4-1')))
    assert.isTrue(Option.isNone(cliModel('vibe', 'copilot/gpt-5')))
  })
})

describe('claude code arguments', () => {
  it('names the model the thread selected, before the session it resumes', () => {
    assert.deepStrictEqual(claudeCodeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false, model: 'claude-opus-4-1' }).slice(-2), [
      '--model',
      'claude-opus-4-1',
    ])
    // A resume keeps the model switch: Claude Code takes a new model on a resumed conversation.
    assert.deepStrictEqual(claudeCodeProtocol.args({ prompt: 'hi', sessionId: 's1', fullAccess: false, model: 'claude-opus-4-1' }).slice(-4), [
      '--model',
      'claude-opus-4-1',
      '--resume',
      's1',
    ])
    assert.notInclude(claudeCodeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false }), '--model')
  })

  it("appends the brief of the turn's agent profile to Claude Code's system prompt, and nothing without one", () => {
    const args = claudeCodeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false, instructions: 'Review the diff.' })
    assert.deepStrictEqual(args.slice(args.indexOf('--append-system-prompt'), args.indexOf('--append-system-prompt') + 2), [
      '--append-system-prompt',
      'Review the diff.',
    ])
    assert.notInclude(claudeCodeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false }), '--append-system-prompt')
  })

  it('passes the reasoning effort the turn asked for as `--effort`, and nothing when it asked for none', () => {
    const args = claudeCodeProtocol.args({ prompt: 'hi', sessionId: 's1', fullAccess: false, model: 'claude-opus-4-1', effort: 'high' })
    assert.deepStrictEqual(args.slice(args.indexOf('--effort'), args.indexOf('--effort') + 2), ['--effort', 'high'])
    assert.deepStrictEqual(args.slice(-2), ['--resume', 's1'])
    assert.notInclude(claudeCodeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false, effort: null }), '--effort')
  })

  // Recorded from claude 2.1.314 (2026-12-07) with `--permission-prompt-tool stdio`.
  describe('asking the person mid-turn', () => {
    const recorded = {
      type: 'control_request',
      request_id: 'b87da9d9-948d-4128-98d6-cf6a255379b3',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Write',
        display_name: 'Write',
        input: { file_path: '/work/probe.txt', content: 'hi' },
        description: 'probe.txt',
        tool_use_id: 'toolu_01D1rvcdXEE3B4zuKTqMrhtG',
      },
    }
    const prompt = claudeCodeProtocol.permissionPrompt

    it('runs in the mode that asks, through stdio, instead of the one that refuses', () => {
      const modeAndTool = (asks: 'all' | 'commands' | null) => {
        const args = claudeCodeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false, asks })
        return [
          args[args.indexOf('--permission-mode') + 1],
          args.includes('--permission-prompt-tool') ? args[args.indexOf('--permission-prompt-tool') + 1] : null,
        ]
      }
      assert.deepStrictEqual(modeAndTool('all'), ['default', 'stdio'])
      assert.deepStrictEqual(modeAndTool('commands'), ['acceptEdits', 'stdio'])
      assert.deepStrictEqual(modeAndTool(null), ['dontAsk', null])
    })

    it('reads the ask and answers it on stdin, allowing with the input it asked about or denying', () => {
      const asked = Option.getOrThrow(prompt?.request(JSON.stringify(recorded)) ?? Option.none())
      assert.deepStrictEqual(asked, {
        id: 'b87da9d9-948d-4128-98d6-cf6a255379b3',
        callId: 'toolu_01D1rvcdXEE3B4zuKTqMrhtG',
        tool: 'Write',
        input: { file_path: '/work/probe.txt', content: 'hi' },
      })
      assert.deepStrictEqual(JSON.parse(prompt?.answer(asked, true) ?? 'null'), {
        type: 'control_response',
        response: { subtype: 'success', request_id: asked.id, response: { behavior: 'allow', updatedInput: asked.input } },
      })
      assert.include(JSON.parse(prompt?.answer(asked, false) ?? 'null').response.response, { behavior: 'deny' })
      const notAsked = prompt?.request(JSON.stringify({ type: 'assistant', session_id: 's', message: { content: [] } }))
      assert.isTrue(notAsked !== undefined && Option.isNone(notAsked))
    })

    it('ends the turn on the result line, but not while a background subagent still runs', () => {
      const ended = prompt?.turnEnds() ?? (() => false)
      const result = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 's' })
      assert.isFalse(ended(JSON.stringify({ type: 'system', subtype: 'task_started', task_id: 'a1', tool_use_id: 't' })))
      assert.isFalse(ended(result), 'the subagent still runs: the CLI prints another result once it is done')
      assert.isFalse(ended(JSON.stringify({ type: 'system', subtype: 'task_notification', task_id: 'a1', tool_use_id: 't', status: 'completed' })))
      assert.isTrue(ended(result))
    })
  })

  it('uses stream-json on both sides and resumes when given a session', () => {
    assert.deepStrictEqual(claudeCodeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false }), [
      '-p',
      '--output-format',
      'stream-json',
      '--input-format',
      'stream-json',
      '--verbose',
      // A subagent's own subagents stream only with it (claude-code CHANGELOG: nested forwarding, keyed by the inner Agent call).
      '--forward-subagent-text',
      '--permission-mode',
      'dontAsk',
    ])
    assert.deepStrictEqual(claudeCodeProtocol.args({ prompt: 'hi', sessionId: 's1', fullAccess: false }).slice(-2), ['--resume', 's1'])
    assert.include(claudeCodeProtocol.stdin('hi') ?? '', '"type":"user"')
    assert.include(claudeCodeProtocol.stdin('hi') ?? '', '"text":"hi"')
  })

  // daily-drive 2026-12-06 B1: with no mode the headless CLI refused every write on a full-access thread.
  it("passes Claude Code's own bypass mode on a full-access thread, and the mode that runs reads and refuses the rest otherwise", () => {
    const modeOf = (fullAccess: boolean) => {
      const args = claudeCodeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess })
      return args[args.indexOf('--permission-mode') + 1]
    }
    assert.strictEqual(modeOf(true), 'bypassPermissions')
    assert.strictEqual(modeOf(false), 'dontAsk')
  })
})

describe('the MCP gateway a CLI turn is handed', () => {
  const gateway = McpGatewayServers.for({ home: '/tmp/a home/.notrecode', host: { execPath: '/opt/notre/bin/notre', script: undefined } })

  it('is notrecode on stdio against this installation, serving a native agent’s catalog without the administration', () => {
    assert.deepStrictEqual(gateway, {
      name: 'notrecode',
      command: '/opt/notre/bin/notre',
      args: ['mcp', 'serve', '--expose', 'mcp.*', '--exclude', 'mcp.servers.*', '--exclude', 'mcp.approvals.*'],
      env: { NOTRECODE_HOME: '/tmp/a home/.notrecode' },
    })
  })

  it('runs the very CLI that serves the turn, never whichever `notre` is first on PATH', () => {
    // A source or bundle run is `node <entry>`: the PATH `notre` was another build in the 2026-12-07 quality session (no vision.look).
    const fromScript = McpGatewayServers.for({ home: '/h', host: { execPath: '/nix/node', script: '/repo/apps/cli/dist/main.mjs' } })
    assert.strictEqual(fromScript.command, '/nix/node')
    assert.deepStrictEqual(fromScript.args.slice(0, 3), ['/repo/apps/cli/dist/main.mjs', 'mcp', 'serve'])
  })

  it('goes in Claude Code’s --mcp-config, with its tools allowed, before the model and the session', () => {
    const args = claudeCodeProtocol.args({ prompt: 'hi', sessionId: 's1', fullAccess: false, model: 'claude-opus-4-1', mcpGateway: gateway })
    const at = args.indexOf('--mcp-config')
    assert.deepStrictEqual(JSON.parse(args[at + 1] ?? 'null'), {
      mcpServers: { notrecode: { type: 'stdio', command: gateway.command, args: gateway.args, env: gateway.env } },
    })
    assert.deepStrictEqual(args.slice(at + 2, at + 4), ['--allowedTools', 'mcp__notrecode'])
    assert.deepStrictEqual(args.slice(-4), ['--model', 'claude-opus-4-1', '--resume', 's1'])
  })

  it('goes in Codex’s -c mcp_servers overrides as TOML, before the model and the prompt', () => {
    const args = codexProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false, model: 'gpt-5-codex', mcpGateway: gateway })
    assert.deepStrictEqual(args.slice(5, -3), [
      '-c',
      'mcp_servers.notrecode.command="/opt/notre/bin/notre"',
      '-c',
      'mcp_servers.notrecode.args=["mcp","serve","--expose","mcp.*","--exclude","mcp.servers.*","--exclude","mcp.approvals.*"]',
      '-c',
      'mcp_servers.notrecode.env={ NOTRECODE_HOME = "/tmp/a home/.notrecode" }',
    ])
    assert.deepStrictEqual(args.slice(-3), ['--model', 'gpt-5-codex', 'hi'])
  })

  it('adds nothing when the gateway is off or the turn runs on a worker', () => {
    assert.notInclude(claudeCodeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false, mcpGateway: null }), '--mcp-config')
    assert.notInclude(codexProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false }), '-c')
  })
})

/** Provides a plugin's services from the test entry point, as an entry point does at boot. */
const withServices = <R, Provided>(plugin: Plugin<R>, services: Layer.Layer<Provided>): Plugin<Exclude<R, Provided>> =>
  definePlugin({
    id: plugin.id,
    version: plugin.version,
    operations: plugin.operations ?? [],
    setup: Effect.flatMap(Layer.build(services), context => Effect.provide(plugin.setup, context)),
  })

/** Registers the operation the runtimes append to; `@notrecode/ai-accounts` does this in a real installation. */
const versionTargetsPlugin = definePlugin({
  id: 'test-version-targets',
  version: '1',
  operations: [harnessVersionTargets],
  setup: Effect.succeed([contribute(harnessVersionTargets).impl({ name: 'targets', run: () => Effect.succeed([]) })]),
})

const isUnknownProtocol = (
  value: unknown,
): value is { readonly _tag: 'UnknownProtocol'; readonly protocol: string; readonly known: ReadonlyArray<string>; readonly hint: string } =>
  typeof value === 'object' && value !== null && '_tag' in value && value._tag === 'UnknownProtocol'

describe('the protocols a boot resolves', () => {
  it.effect(
    'a provider adds a protocol through the layer, and an unknown id still fails by name',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const runtime = externalAgentPlugin({ id: 'fake-cli', description: 'A CLI this repository does not ship.', protocol: 'fake-cli' })
        const targets = yield* session(
          {
            ...dirs,
            mode: 'claude',
            plugins: [withServices(runtime, Layer.merge(NodeServices.layer, withProtocols([fakeProtocol]))), versionTargetsPlugin],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            return yield* kernel.invoke(harnessVersionTargets, {})
          }),
        )
        assert.deepStrictEqual(
          targets.find(target => target.agent === 'fake-cli'),
          {
            agent: 'fake-cli',
            protocol: 'fake-cli',
            binary: 'fake-cli',
            args: [],
          },
        )
        // Only the one protocol came through the layer: the built-ins the provider never mentioned still resolve.
        assert.isTrue(targets.some(target => target.agent === 'claude-code'))

        const unknown = externalAgentPlugin({ id: 'nope-cli', description: 'Names a protocol no boot resolves.', protocol: 'nope' })
        const failure = yield* Effect.flip(Effect.scoped(unknown.setup).pipe(Effect.provideServiceEffect(EventBus, EventBuses.inProcess())))
        assert.isTrue(isUnknownProtocol(failure), `expected an UnknownProtocol, got ${String(failure)}`)
        if (!isUnknownProtocol(failure)) return
        assert.strictEqual(failure.protocol, 'nope')
        // The alternatives it names are the built-ins, so a provider that adds none keeps today's ids and its hint.
        assert.deepStrictEqual(failure.known, ['claude-code', 'codex', 'codex-app-server', 'opencode', 'copilot', 'vibe', 'pi'])
        assert.include(failure.hint, 'claude-code')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // It boots a whole kernel and its SQLite database: 4.6 s on build-box at load 24 (2026-12-09), past the 5 s unit
    // default under any more load, so it takes the harness's boot budget, not a hang's.
    spawns(0),
  )
})
