import { assert, describe, it } from '@effect/vitest'
import type { Message as ThreadMessage, MessagePart, ModelChange, ParticipantRef } from '../src/contracts.ts'
import { parseBlocks } from '@notrecode/runtime-contracts/markdown'
import { type AuthorName, CallGroups, type Item, timelineItems, timelinePage, windowItems, type TimelineInput } from '../src/ui/timeline.ts'

const message = (seq: number, author: ThreadMessage['author'], parts: ReadonlyArray<MessagePart>, chain?: ReadonlyArray<ParticipantRef>): ThreadMessage => {
  const base: ThreadMessage = {
    id: `m${seq}`,
    thread: 't1',
    seq,
    parts,
    author,
    onBehalfOf: chain?.at(0) ?? null,
    correlationId: `c${seq}`,
    at: seq,
  }
  return chain === undefined ? base : { ...base, chain }
}

const me = { id: 'web-dev', kind: 'human', installation: null } as const
const agent = { id: 'agent:default', kind: 'agent', installation: null } as const

const input = (overrides: Partial<TimelineInput>): TimelineInput => ({
  messages: [],
  live: { runId: '', step: 0, text: '', calls: [] },
  toolStatus: {},
  me: 'web-dev',
  defaultAuthor: 'agent:default',
  busy: false,
  ...overrides,
})

/** The rows without the time dividers: what each case below is about. */
const rows = (options: TimelineInput) => timelineItems(options).filter(item => item._tag !== 'Divider')

const stamped = (seq: number, runId: string, step: number, text: string) =>
  message(seq, agent, [
    { _tag: 'Text', text },
    { _tag: 'Extension', kind: 'agent.step', data: { runId, step, promptThrough: seq } },
  ])

/** Every call drawn, on its own row or inside a burst's group: a running call joins its burst. */
const calledIds = (items: ReadonlyArray<Item>) =>
  items.flatMap(item => (item._tag === 'Tool' ? [item.callId] : item._tag === 'Calls' ? item.calls.map(call => call.callId) : []))

describe('timeline', () => {
  // Owner 2026-12-13: three agent turns in a row (each started by a background task's report or another agent's message)
  // read as one continuous answer. Each such turn now opens with a row naming what started it.
  it('opens a turn the person did not start with a row naming what started it, before its answer', () => {
    const triggered = (seq: number, runId: string, text: string, trigger: { source: 'task' | 'agent'; text: string }) =>
      message(seq, agent, [
        { _tag: 'Extension', kind: 'agent.step', data: { runId, step: 1, promptThrough: seq } },
        { _tag: 'Extension', kind: 'agent.turn-trigger', data: trigger },
        { _tag: 'Text', text },
      ])
    const messages = [
      message(1, me, [{ _tag: 'Text', text: 'Start the helpers' }]),
      stamped(2, 'run-1', 1, 'Started.'),
      triggered(3, 'wake-a', 'The breadcrumb landed.', { source: 'task', text: 'Breadcrumb follow-ups finished' }),
      triggered(4, 'wake-b', 'My call: option (b).', { source: 'agent', text: 'vcs-phone: started' }),
    ]
    const drawn = rows(input({ messages }))
    assert.deepStrictEqual(
      drawn.map(item => (item._tag === 'Trigger' ? `Trigger:${item.label}` : item._tag)),
      ['User', 'Prose', 'TurnEnd', 'Trigger:Background task finished', 'Prose', 'TurnEnd', 'Trigger:Message from another agent', 'Prose', 'TurnEnd'],
    )
    const opened = rows(input({ messages, expanded: ['trigger:m4:1'] })).find(item => item._tag === 'Trigger' && item.open)
    assert.deepInclude(opened, { text: 'vcs-phone: started', runId: 'wake-b' })
  })

  // Owner 2026-12-11: a new thread's first message waited 5–10 s for the thread's workspace, and the page showed only a
  // bare "Working" with the words still in the composer.
  it('draws a message on its way as the last message, sending, with no bare Working line', () => {
    const drawn = rows(input({ busy: true, sending: { text: 'Fix the banner', files: [] } }))
    assert.deepStrictEqual(
      drawn.map(item => item._tag),
      ['User'],
    )
    assert.deepInclude(drawn[0], { text: 'Fix the banner', pending: true })
  })

  it('ends each finished agent turn with a footer row, not the one still running', () => {
    const messages = [
      message(1, me, [{ _tag: 'Text', text: 'One' }]),
      stamped(2, 'r1', 1, 'First step'),
      stamped(3, 'r1', 2, 'Second step'),
      message(4, me, [{ _tag: 'Text', text: 'Two' }]),
      stamped(5, 'r2', 1, 'Working'),
    ]
    const tags = (busy: boolean) =>
      rows(input({ messages, busy, live: { runId: busy ? 'r2' : '', step: 2, text: '', calls: [] } })).map(item =>
        item._tag === 'TurnEnd' ? `end:${item.runId}` : item._tag,
      )
    // A finished turn folds its interim steps above its answer; the one still running shows every step.
    assert.deepStrictEqual(tags(true), ['User', 'Fold', 'Prose', 'end:r1', 'User', 'Prose', 'Working'])
    assert.deepStrictEqual(tags(false), ['User', 'Fold', 'Prose', 'end:r1', 'User', 'Prose', 'end:r2'])
  })

  it('marks the footer of the newest finished turn as latest, never one a message or a running turn follows', () => {
    const messages = [
      message(1, me, [{ _tag: 'Text', text: 'One' }]),
      stamped(2, 'r1', 1, 'First'),
      message(3, me, [{ _tag: 'Text', text: 'Two' }]),
      stamped(4, 'r2', 1, 'Second'),
    ]
    const ends = (options: TimelineInput) => rows(options).flatMap(item => (item._tag === 'TurnEnd' ? [`${item.runId}:${item.latest}`] : []))
    assert.deepStrictEqual(ends(input({ messages })), ['r1:false', 'r2:true'])
    // A person just wrote again: the turn before it is no longer the end of the thread.
    assert.deepStrictEqual(ends(input({ messages: [...messages, message(5, me, [{ _tag: 'Text', text: 'Three' }])] })), ['r1:false', 'r2:false'])
    assert.deepStrictEqual(ends(input({ messages, busy: true, live: { runId: 'r3', step: 1, text: '', calls: [] } })), ['r1:false', 'r2:false'])
  })

  it('a human message inside a run (a steer, a request for changes) leaves that run one footer, after its last step', () => {
    const messages = [
      message(1, me, [{ _tag: 'Text', text: 'One' }]),
      stamped(2, 'r1', 1, 'Before the steer'),
      message(3, me, [{ _tag: 'Text', text: 'One more thing' }]),
      stamped(4, 'r1', 2, 'After the steer'),
    ]
    const tags = (busy: boolean) =>
      rows(input({ messages, busy, live: { runId: busy ? 'r1' : '', step: 3, text: '', calls: [] } })).map(item =>
        item._tag === 'TurnEnd' ? `end:${item.runId}` : item._tag,
      )
    assert.deepStrictEqual(tags(false), ['User', 'Fold', 'User', 'Prose', 'end:r1'], 'one footer, so one turn-footer slot')
    assert.deepStrictEqual(tags(true), ['User', 'Prose', 'User', 'Prose', 'Working'], 'no footer while the run goes on, and the working line')
  })

  it('a turn parked on an approval draws no Working line beside the card; a running call does (dogfood 2026-12-04 #6)', () => {
    const asked = message(1, me, [{ _tag: 'Text', text: 'Write a note' }])
    const live = { runId: 'r1', step: 1, text: '', calls: [{ callId: 'c1', operationId: 'demo.write', input: {} }] }
    const tags = (toolStatus: TimelineInput['toolStatus']) => rows(input({ messages: [asked], live, busy: true, toolStatus })).map(item => item._tag)
    assert.notInclude(tags({ c1: 'approval' }), 'Working')
    assert.include(tags({ c1: 'running' }), 'Working')
    assert.include(tags({ c0: 'running', c1: 'approval' }), 'Working', 'another call still runs')
  })

  it('draws the streamed step until its posted message arrives, then only the message', () => {
    const live = { runId: 'r1', step: 1, text: 'Hello', calls: [] }
    const asked = message(1, me, [{ _tag: 'Text', text: 'Say hi' }])
    const streaming = rows(input({ messages: [asked], live, busy: true }))
    assert.deepStrictEqual(
      streaming.map(item => item._tag === 'Prose' && item.live),
      [false, true, false],
    )

    const posted = message(2, agent, [
      { _tag: 'Extension', kind: 'agent.step', data: { runId: 'r1', step: 1, promptThrough: 1 } },
      { _tag: 'Text', text: 'Hello' },
    ])
    const settled = rows(input({ messages: [asked, posted], live, busy: true }))
    assert.deepStrictEqual(
      settled.map(item => item._tag),
      ['User', 'Prose', 'Working'],
    )
    assert.isTrue(settled.every(item => !(item._tag === 'Prose' && item.live)))
  })

  it('draws one row per call when a durable call without a step stamp posts while its call is still live', () => {
    const posted = message(2, agent, [
      { _tag: 'ToolCall', callId: 'c1', tool: 'demo.write', input: {} },
      { _tag: 'ToolResult', callId: 'c1', output: {}, isError: false },
    ])
    const items = rows(
      input({
        messages: [posted],
        busy: true,
        live: {
          runId: 'r1',
          step: 2,
          text: 'Still working',
          calls: [
            { callId: 'c1', operationId: 'demo.write', input: {} },
            { callId: 'c2', operationId: 'demo.read', input: {} },
          ],
        },
      }),
    )
    assert.deepStrictEqual(calledIds(items), ['c1', 'c2'])
    assert.isTrue(items.some(item => item._tag === 'Prose' && item.live))
  })

  it('does not hide a live call from a different run', () => {
    const posted = message(2, agent, [
      { _tag: 'Extension', kind: 'agent.step', data: { runId: 'other', step: 1 } },
      { _tag: 'ToolCall', callId: 'c1', tool: 'demo.write', input: {} },
    ])
    const items = rows(
      input({
        messages: [posted],
        busy: true,
        live: {
          runId: 'r1',
          step: 2,
          text: '',
          calls: [{ callId: 'c1', operationId: 'demo.write', input: {} }],
        },
      }),
    )
    assert.strictEqual(calledIds(items).length, 2)
  })

  it('folds a tool result into its call row and names only participants other than me and the default agent', () => {
    const items = rows(
      input({
        messages: [
          message(1, { id: 'alice', kind: 'human', installation: null }, [{ _tag: 'Text', text: 'Write it' }]),
          message(2, agent, [{ _tag: 'ToolCall', callId: 'c1', tool: 'demo.write', input: { text: 'hello' } }]),
          message(3, agent, [{ _tag: 'ToolResult', callId: 'c1', output: { written: 'hello' }, isError: false }]),
          message(4, { id: 'agent:reviewer', kind: 'agent', installation: null }, [{ _tag: 'Text', text: 'Looks fine.' }]),
        ],
      }),
    )
    assert.deepStrictEqual(
      items.map(item => [item._tag, item._tag === 'Tool' ? item.status : item._tag === 'User' || item._tag === 'Prose' ? (item.author ?? '') : '']),
      [
        ['User', 'alice'],
        ['Tool', 'done'],
        ['Prose', 'reviewer'],
      ],
    )
  })

  it('names who the author acts for, from the person at the root of its delegation chain', () => {
    const auditor = { id: 'agent:auditor', kind: 'agent', installation: null } as const
    const coordinator = { id: 'agent:coordinator', kind: 'agent', installation: null } as const
    const alice = { id: 'alice', kind: 'human', installation: null } as const
    const bob = { id: 'bob', kind: 'human', installation: null } as const
    const labels = (messages: ReadonlyArray<ThreadMessage>) =>
      rows(input({ messages })).map(item => (item._tag === 'Prose' || item._tag === 'User' ? (item.author ?? '') : item._tag))
    const said = [{ _tag: 'Text', text: 'Checked.' }] as const

    assert.deepStrictEqual(labels([message(1, auditor, said, [coordinator, alice])]), ['auditor for alice'], 'the root person names the chain')
    assert.deepStrictEqual(labels([message(1, bob, said, [alice])]), ['bob for alice'], 'a human acting for someone gets the same suffix')
    assert.deepStrictEqual(labels([message(1, auditor, said)]), ['auditor'], 'no chain, no suffix')
    assert.deepStrictEqual(
      labels([message(1, auditor, said, [coordinator, { id: 'web-dev', kind: 'human', installation: null }])]),
      ['auditor'],
      'never names me as who the author acts for',
    )
    assert.deepStrictEqual(labels([message(1, auditor, said, [bob])]), ['auditor for bob'], 'the nearest-to-principal hop is not the label')
  })

  it('draws the resolved display name instead of the id, and the same label when the two agree', () => {
    const librarian = { id: 'agent:librarian', kind: 'agent', installation: null } as const
    const names = new Map<string, AuthorName>([
      ['agent:librarian', { name: 'Librarian', kind: 'agent', initials: 'LI', color: 'cobalt' }],
      ['agent:reviewer', { name: 'reviewer', kind: 'agent', initials: 'RE', color: 'green' }],
    ])
    const items = (mapped: ReadonlyMap<string, AuthorName> | undefined) => {
      const base = input({ messages: [message(1, librarian, [{ _tag: 'Text', text: 'Reading.' }])] })
      return rows(mapped === undefined ? base : { ...base, names: mapped })
    }
    const label = (item: ReturnType<typeof items>[number]) => (item._tag === 'Prose' ? (item.author ?? '') : item._tag)
    const authorName = (item: ReturnType<typeof items>[number]) => (item._tag === 'Prose' || item._tag === 'User' ? item.authorName : undefined)

    assert.deepStrictEqual(items(undefined).map(label), ['librarian'], 'no map: the id the timeline always printed')
    assert.deepStrictEqual(items(names).map(label), ['Librarian'], 'a resolved name replaces it')
    assert.deepStrictEqual(
      items(new Map([['agent:librarian', { name: 'reviewer', kind: 'agent', initials: 'RE', color: 'green' } as const]])).map(label),
      ['reviewer'],
      'the map decides the label, not the id shape',
    )
    const [withoutNames] = items(undefined)
    assert.isTrue(withoutNames?._tag === 'Prose' && withoutNames.authorName === undefined, 'no map, no chip: the view keeps its text author line')
    assert.deepStrictEqual(
      authorName(items(names)[0] ?? withoutNames ?? { _tag: 'Notice', key: '', text: '' }),
      names.get('agent:librarian'),
      'the chip draws the resolved author',
    )
  })

  it('names the principal of a delegation chain too, so a chip shows the display name at both ends', () => {
    const auditor = { id: 'agent:auditor', kind: 'agent', installation: null } as const
    const alice = { id: 'alice', kind: 'human', installation: null } as const
    const names = new Map<string, AuthorName>([
      ['agent:auditor', { name: 'Auditor', kind: 'agent', initials: 'AU', color: 'cobalt' }],
      ['alice', { name: 'Alex', kind: 'human', initials: 'AL', color: 'ink' }],
    ])
    const [item] = rows(input({ messages: [message(1, auditor, [{ _tag: 'Text', text: 'Checked.' }], [alice])], names }))
    assert.strictEqual(item?._tag === 'Prose' ? item.author : undefined, 'Auditor for Alex')
  })

  it('marks the call a run waits on', () => {
    const items = rows(
      input({ messages: [message(1, agent, [{ _tag: 'ToolCall', callId: 'c1', tool: 'demo.write', input: {} }])], toolStatus: { c1: 'approval' }, busy: true }),
    )
    assert.strictEqual(items[0]?._tag === 'Tool' ? items[0].status : undefined, 'approval')
  })

  it('draws the last page of rows and counts the earlier ones it hides', () => {
    const many = Array.from({ length: 200 }, (_, index) => message(index + 1, me, [{ _tag: 'Text', text: `#${index + 1}` }]))
    const windowed = windowItems({ items: rows(input({ messages: many })), shown: timelinePage })
    assert.strictEqual(windowed.items.length, 80)
    assert.strictEqual(windowed.earlier, 120)
    assert.strictEqual(windowed.items.at(-1)?.key, 'm200', 'the newest row is the last one drawn')

    const short = windowItems({ items: rows(input({ messages: many.slice(0, 10) })), shown: timelinePage })
    assert.strictEqual(short.items.length, 10)
    assert.strictEqual(short.earlier, 0)
  })
})

describe('markdown', () => {
  it('splits paragraphs, lists and fenced code, and keeps an unclosed fence as code', () => {
    assert.deepStrictEqual(parseBlocks('Intro line\n\n- one\n- two\n\n```ts\nconst a = 1\n```\nAfter\n\n```sh\necho'), [
      { _tag: 'Paragraph', text: 'Intro line' },
      {
        _tag: 'List',
        ordered: false,
        items: [
          { text: 'one', nested: [] },
          { text: 'two', nested: [] },
        ],
      },
      { _tag: 'Code', language: 'ts', text: 'const a = 1' },
      { _tag: 'Paragraph', text: 'After' },
      { _tag: 'Code', language: 'sh', text: 'echo', open: true },
    ])
  })
})

describe('timeline model changes', () => {
  const change = (data: ModelChange): MessagePart => ({ _tag: 'Extension', kind: 'agent.model', data })
  const ref = (model: string, effort: string | null = null) => ({ model, provider: model.split('/')[0] ?? model, effort })

  it('draws the first model and each change as a notice inside the run, old → new with the reason', () => {
    const messages = [
      message(1, me, [{ _tag: 'Text', text: 'Hi' }]),
      message(2, agent, [
        { _tag: 'Extension', kind: 'agent.step', data: { runId: 'r1', step: 1, promptThrough: 1 } },
        change({ from: null, to: ref('scripted/default'), reason: 'initial', by: 'web-dev', detail: null, runId: 'r1' }),
        { _tag: 'Text', text: 'Hello' },
      ]),
      message(3, agent, [
        { _tag: 'Extension', kind: 'agent.step', data: { runId: 'r1', step: 2, promptThrough: 2 } },
        change({ from: ref('primary/m'), to: ref('backup/m', 'high'), reason: 'failover', by: null, detail: 'primary/m failed: rate-limited', runId: 'r1' }),
        { _tag: 'Text', text: 'Again' },
      ]),
    ]
    const tags = rows(input({ messages })).map(item => (item._tag === 'Notice' ? `notice:${item.text}` : item._tag))
    // The notices stay in view; the interim answer folds above the last one.
    assert.deepStrictEqual(tags, [
      'User',
      'notice:Model scripted/default',
      'Fold',
      'notice:Model primary/m → backup/m · high (failover: primary/m failed: rate-limited)',
      'Prose',
      'TurnEnd',
    ])
  })

  it('a first answer carries one receipt line under it: the machine, the account and the model that answered (owner round 37)', () => {
    const messages = [
      message(1, me, [{ _tag: 'Text', text: 'Explain this repo' }]),
      message(2, agent, [
        { _tag: 'Extension', kind: 'agent.step', data: { runId: 'r1', step: 1, promptThrough: 1 } },
        change({
          from: null,
          to: ref('anthropic/claude-opus-5-5'),
          reason: 'initial',
          by: 'web-dev',
          detail: null,
          runId: 'r1',
          via: { machine: 'mac-1', account: 'Work' },
        }),
        { _tag: 'Text', text: 'A CLI that greets people.' },
      ]),
    ]
    const tags = rows(input({ messages })).map(item => (item._tag === 'Notice' ? `${item.receipt === true ? 'receipt' : 'notice'}:${item.text}` : item._tag))
    assert.deepStrictEqual(tags, ['User', 'Prose', 'receipt:Answered on mac-1 · Work · anthropic/claude-opus-5-5', 'TurnEnd'])
  })

  it('reads a stop that came from another surface as that surface, never as "you"', () => {
    // The same person, from their terminal: the page they read it on did not stop anything, so it names the surface.
    const stopped = (by: { id: string; as: string; via?: string }) => [
      message(1, me, [{ _tag: 'Text', text: 'Hi' }]),
      message(2, agent, [
        { _tag: 'Extension', kind: 'agent.step', data: { runId: 'r1', step: 1, promptThrough: 1 } },
        { _tag: 'Text', text: 'Half an answer' },
      ]),
      message(3, agent, [{ _tag: 'Extension', kind: 'agent.interrupt', data: { runId: 'r1', state: 'cancelled', by, reason: null } }]),
    ]
    const text = (by: { id: string; as: string; via?: string }) =>
      rows(input({ messages: stopped(by) })).flatMap(item => (item._tag === 'Notice' ? [item.text] : []))
    assert.deepStrictEqual(text({ id: me.id, as: 'person', via: 'cli' }), ['Stopped from the CLI'])
    assert.deepStrictEqual(text({ id: me.id, as: 'person', via: 'tui' }), ['Stopped from the TUI'])
    assert.deepStrictEqual(text({ id: me.id, as: 'person', via: 'web' }), ['Stopped by you'], 'their own page did stop it')
    assert.deepStrictEqual(text({ id: 'alice', as: 'person', via: 'web' }), ['Stopped by alice'], 'another person is named, never "you"')
  })

  it('draws a stopped turn as a notice that names who stopped it, by display name', () => {
    const messages = [
      message(1, me, [{ _tag: 'Text', text: 'Hi' }]),
      message(2, agent, [
        { _tag: 'Extension', kind: 'agent.step', data: { runId: 'r1', step: 1, promptThrough: 1 } },
        { _tag: 'Text', text: 'Half an answer' },
      ]),
      message(3, agent, [
        {
          _tag: 'Extension',
          kind: 'agent.interrupt',
          data: { runId: 'r1', state: 'cancelled', by: { id: 'alice', as: 'person' }, reason: 'wrong branch' },
        },
      ]),
    ]
    const names = new Map([['alice', { name: 'Alice', kind: 'human' as const, initials: 'A', color: 'cobalt' as const }]])
    const tags = rows(input({ messages, names })).map(item => (item._tag === 'Notice' ? `notice:${item.text}` : item._tag))
    assert.deepStrictEqual(tags, ['User', 'Prose', 'TurnEnd', 'notice:Stopped by Alice: wrong branch'])
    // The reader's own stop reads "you", as Slack says "You" for your own action.
    const mine = [
      ...messages.slice(0, 2),
      message(3, agent, [
        { _tag: 'Extension', kind: 'agent.interrupt', data: { runId: 'r1', state: 'cancelled', by: { id: me.id, as: 'person' }, reason: null } },
      ]),
    ]
    assert.include(
      rows(input({ messages: mine })).flatMap(item => (item._tag === 'Notice' ? [item.text] : [])),
      'Stopped by you',
    )
  })

  // QA 2026-12-11 codex-b row C: after Stop, the `Run · sleep 91` row of the stopped Codex turn carried no stopped mark.
  it('marks a call its stopped turn cut off as Stopped, outside the fold, and leaves an answered call alone', () => {
    const messages = [
      message(1, me, [{ _tag: 'Text', text: 'Sleep' }]),
      message(2, agent, [
        { _tag: 'Extension', kind: 'agent.step', data: { runId: 'r1', step: 1, promptThrough: 1 } },
        { _tag: 'ToolCall', callId: 'c1', tool: 'shell.run', input: { command: 'ls' } },
        { _tag: 'ToolResult', callId: 'c1', output: 'a.txt', isError: false },
        { _tag: 'ToolCall', callId: 'c2', tool: 'shell.run', input: { command: 'sleep 91' } },
      ]),
      message(3, agent, [
        { _tag: 'Extension', kind: 'agent.interrupt', data: { runId: 'r1', state: 'cancelled', by: { id: me.id, as: 'person' }, reason: null } },
      ]),
    ]
    const drawn = rows(input({ messages, toolStatus: { c2: 'running' } }))
    const cut = drawn.find(item => item._tag === 'Tool' && item.callId === 'c2')
    assert.deepInclude(cut, { status: 'stopped' })
    assert.notInclude(
      drawn.flatMap(item => (item._tag === 'Tool' && item.callId === 'c1' ? [item.status] : [])),
      'stopped',
    )
  })

  // QA 2026-12-12 #2/#15: a stopped Claude turn read `1 failed` for the call Stop killed, then `Answered on …` as if it answered.
  it('a stopped turn reads its killed last call as Stopped and carries no Answered-on receipt; an earlier failure stays failed', () => {
    const messages = [
      message(1, me, [{ _tag: 'Text', text: 'Wait 44 s' }]),
      message(2, agent, [
        { _tag: 'Extension', kind: 'agent.step', data: { runId: 'r1', step: 1, promptThrough: 1 } },
        change({
          from: null,
          to: ref('claude-code/haiku'),
          reason: 'initial',
          by: 'web-dev',
          detail: null,
          runId: 'r1',
          via: { machine: 'mac-1', account: 'claude-r' },
        }),
        { _tag: 'ToolCall', callId: 'c1', tool: 'Bash', input: { command: 'false' } },
        { _tag: 'ToolResult', callId: 'c1', output: 'exit 1', isError: true },
        { _tag: 'ToolCall', callId: 'c2', tool: 'Bash', input: { command: 'node -e setTimeout' } },
        { _tag: 'ToolResult', callId: 'c2', output: 'Interrupted by user', isError: true },
      ]),
      message(3, agent, [
        { _tag: 'Extension', kind: 'agent.interrupt', data: { runId: 'r1', state: 'cancelled', by: { id: me.id, as: 'person' }, reason: null } },
      ]),
    ]
    const drawn = rows(input({ messages }))
    const rowsOf = drawn.flatMap(item =>
      item._tag === 'Fold'
        ? [`fold:${item.count} call, ${item.failed} failed`]
        : item._tag === 'Tool'
          ? [`${item.callId}:${item.status}`]
          : item._tag === 'Notice' && item.receipt === true
            ? ['receipt']
            : [],
    )
    assert.deepStrictEqual(rowsOf, ['fold:1 call, 1 failed', 'c2:stopped'])
  })

  it('draws a silent remote turn as a notice that names the worker and the next step', () => {
    const messages = [
      message(1, me, [{ _tag: 'Text', text: 'Hi' }]),
      message(2, agent, [{ _tag: 'Extension', kind: 'agent.remote-stall', data: { runId: 'r1', workerId: 'build-box', silentForMs: 60_000 } }]),
    ]
    assert.deepStrictEqual(
      rows(input({ messages })).flatMap(item => (item._tag === 'Notice' ? [item.text] : [])),
      [
        'No output from build-box for 1m: its CLI may be waiting on something, or the link to build-box stalled. Check the worker with `notre fleet workers`, or stop the turn.',
      ],
    )
  })

  it('draws "Since you left" above the first message someone else posted after the reader last read, once', () => {
    const messages = [
      message(1_000, me, [{ _tag: 'Text', text: 'Do it' }]),
      stamped(2_000, 'r1', 1, 'First answer.'),
      message(3_000, me, [{ _tag: 'Text', text: 'And then?' }]),
      stamped(4_000, 'r2', 1, 'Second answer.'),
      stamped(5_000, 'r2', 2, 'Still going.'),
    ]
    const seq = (index: number) => messages[index]?.seq ?? -1
    const tags = (seenThrough: number) => rows(input({ messages, seenThrough })).map(item => item._tag)
    assert.deepStrictEqual(tags(seq(2)), ['User', 'Prose', 'TurnEnd', 'User', 'Since', 'Fold', 'Prose', 'TurnEnd'])
    assert.notInclude(tags(0), 'Since', 'a thread never read draws none')
    assert.notInclude(tags(seq(4)), 'Since', 'read to the end, nothing is new')
  })

  it('keeps multiline answers around SendMessage calls and every reply after the final call', () => {
    const send = (seq: number, callId: string) => {
      const stamp = { _tag: 'Extension', kind: 'agent.step', data: { runId: 'r1', step: seq, promptThrough: 1 } } as const
      return [
        message(seq, agent, [{ _tag: 'ToolCall', callId, tool: 'SendMessage', input: {} }, stamp]),
        message(seq + 1, agent, [{ _tag: 'ToolResult', callId, output: {}, isError: false }, stamp]),
      ]
    }
    const findings = 'Two issues:\n1. Missing rows\n2. Loading flicker'
    const report = 'Rows fixed.\n\nChecks passed.'
    const messages = [
      message(1, me, [{ _tag: 'Text', text: 'Status?' }]),
      stamped(2, 'r1', 1, findings),
      ...send(3, 'c1'),
      stamped(6, 'r1', 6, report),
      ...send(7, 'c2'),
      stamped(9, 'r1', 9, 'Flicker assigned.'),
    ]
    const visible = () => rows(input({ messages })).map(item => (item._tag === 'Prose' ? item.text : item._tag === 'Fold' ? item.count : item._tag))
    assert.deepStrictEqual(visible(), ['User', findings, 2, report, 'Flicker assigned.', 'TurnEnd'])
    messages.splice(4, 0, stamped(5, 'r1', 5, 'Checking.'))
    messages.push(stamped(10, 'r1', 10, 'One more thing.'))
    assert.deepStrictEqual(visible(), ['User', findings, 2, report, 'Flicker assigned.', 'One more thing.', 'TurnEnd'])
  })

  it('folds a finished turn’s tools under one "Worked for" row, failed calls counted, and opens on request', () => {
    // A step's call and its result carry the same step stamp: that pair is one row.
    const call = (seq: number, callId: string, step: number) =>
      message(seq, agent, [
        { _tag: 'ToolCall', callId, tool: 'demo.write', input: {} },
        { _tag: 'Extension', kind: 'agent.step', data: { runId: 'r1', step, promptThrough: seq } },
      ])
    const result = (seq: number, callId: string, step: number, isError: boolean) =>
      message(seq, agent, [
        { _tag: 'ToolResult', callId, output: {}, isError },
        { _tag: 'Extension', kind: 'agent.step', data: { runId: 'r1', step, promptThrough: seq } },
      ])
    const messages = [
      message(1_000, me, [{ _tag: 'Text', text: 'Do it' }]),
      call(2_000, 'c1', 1),
      result(3_000, 'c1', 1, false),
      call(4_000, 'c2', 2),
      result(5_000, 'c2', 2, true),
      call(6_000, 'c3', 3),
      result(7_000, 'c3', 3, false),
      stamped(73_000, 'r1', 9, 'Done.'),
    ]
    const shut = rows(input({ messages }))
    assert.deepStrictEqual(
      shut.map(item =>
        item._tag === 'Fold'
          ? `fold:${item.count}:${item.ms}:${item.open}${item.failed === 0 ? '' : `:failed${item.failed}`}`
          : item._tag === 'Tool'
            ? `tool:${item.status}`
            : item._tag,
      ),
      ['User', 'fold:3:72000:false:failed1', 'Prose', 'TurnEnd'],
    )
    // Open, its three settled calls side by side are one group (`Calls`, DSH's "Ran 3 commands").
    const named = (item: Item) => {
      if (item._tag === 'Fold') return `fold:${item.open}`
      if (item._tag === 'Calls') return `calls:${item.calls.map(each => each.callId).join(',')}`
      return item._tag === 'Tool' ? item.callId : item._tag
    }
    const open = rows(input({ messages, expanded: ['fold:r1'] }))
    assert.deepStrictEqual(open.map(named), ['User', 'fold:true', 'calls:c1,c2,c3', 'Prose', 'TurnEnd'])
    // A call revealed by its raw id (`page.timeline.tool.reveal`, a turn's subagent row) opens its closed fold and group.
    const revealed = rows(input({ messages, expanded: ['c2'] }))
    assert.deepStrictEqual(revealed.map(named), ['User', 'fold:true', 'calls:c1,c2,c3', 'Prose', 'TurnEnd'])
    assert.isTrue(revealed.some(item => item._tag === 'Calls' && item.open))
    // `web.toolCalls: open`: the fold starts open, and the same toggle closes it.
    assert.deepStrictEqual(rows(input({ messages, foldsOpen: true })).map(named), ['User', 'fold:true', 'calls:c1,c2,c3', 'Prose', 'TurnEnd'])
    assert.deepStrictEqual(
      rows(input({ messages, foldsOpen: true, expanded: ['fold:r1'] })).map(item => (item._tag === 'Fold' ? `fold:${item.open}` : item._tag)),
      ['User', 'fold:false', 'Prose', 'TurnEnd'],
    )
    // A run still going folds nothing: its calls are the work the person is watching.
    assert.notInclude(
      rows(input({ messages, busy: true, live: { runId: 'r1', step: 10, text: '', calls: [] } })).map(item => item._tag),
      'Fold',
    )
  })

  it('does not count the previous turn while a new run is ahead of its prompt on another page', () => {
    const previous = [message(1_000, me, [{ _tag: 'Text', text: 'First' }]), stamped(2_000, 'r1', 1, 'Done')]
    const working = (messages: ReadonlyArray<ThreadMessage>) => rows(input({ busy: true, runId: 'r2', messages })).at(-1)
    assert.deepInclude(working(previous), { _tag: 'Working', since: 0 })
    const next = message(120_000, me, [{ _tag: 'Text', text: 'Next' }])
    assert.deepInclude(working([...previous, next]), { _tag: 'Working', since: next.at })
    assert.deepInclude(working([...previous, next, stamped(121_000, 'r2', 1, 'Started')]), { _tag: 'Working', since: next.at })
  })

  it('draws the working line with the newest thinking line while a turn runs, and a finished turn’s thought inside its fold', () => {
    const asked = message(1_000, me, [{ _tag: 'Text', text: 'Think' }])
    const working = rows(input({ messages: [asked], busy: true, live: { runId: 'r1', step: 1, text: '', reasoning: 'first\nsecond\n', calls: [] } }))
    assert.deepStrictEqual(working.at(-1), { _tag: 'Working', key: 'working', since: 1_000, thought: 'second', runId: 'r1' })
    // A page opened mid-step saw no StepStarted: the thread's running turn still owns the line, and gets no footer yet.
    const opened = rows(input({ messages: [asked, stamped(2, 'r1', 1, 'First step')], busy: true, runId: 'r1' }))
    assert.deepStrictEqual(opened.at(-1), { _tag: 'Working', key: 'working', since: 1_000, thought: '', runId: 'r1' })
    assert.notInclude(
      opened.map(item => item._tag),
      'TurnEnd',
    )
    const thought = message(2_000, agent, [
      { _tag: 'Extension', kind: 'agent.reasoning', data: { text: 'Plan the change' } },
      { _tag: 'Text', text: 'Done.' },
      { _tag: 'Extension', kind: 'agent.step', data: { runId: 'r1', step: 1, promptThrough: 1 } },
    ])
    const settled = rows(input({ messages: [asked, thought] }))
    assert.deepStrictEqual(
      settled.map(item => (item._tag === 'Thought' ? `thought:${item.open}` : item._tag)),
      ['User', 'Fold', 'Prose', 'TurnEnd'],
    )
  })

  it('puts a time divider above the first message, a new day and a person’s message after 30 quiet minutes, and pages without counting them', () => {
    const minute = 60_000
    const day = new Date(2026, 11, 1, 9, 0).getTime()
    const at = (seq: number, when: number, author: ThreadMessage['author'], text: string) => ({ ...message(seq, author, [{ _tag: 'Text', text }]), at: when })
    const messages = [
      at(1, day, me, 'Morning'),
      at(2, day + minute, agent, 'Hi'),
      at(3, day + 10 * minute, me, 'Soon after'),
      at(4, day + 50 * minute, me, 'After a break'),
      at(5, day + 24 * 60 * minute, me, 'Next day'),
    ]
    const items = timelineItems(input({ messages }))
    assert.deepStrictEqual(
      items.map(item => (item._tag === 'Divider' ? 'divider' : item._tag === 'User' || item._tag === 'Prose' ? item.text : item._tag)),
      ['divider', 'Morning', 'Hi', 'Soon after', 'divider', 'After a break', 'divider', 'Next day'],
    )
    // Two rows shown are two messages, each with its divider: a divider never takes a message's place in a page.
    const page = windowItems({ items, shown: 2 })
    assert.strictEqual(page.earlier, 3)
    assert.deepStrictEqual(
      page.items.map(item => item._tag),
      ['Divider', 'User', 'Divider', 'User'],
    )
  })

  describe('groups of tool calls', () => {
    // One running turn's step: its calls, each with a result unless `pending` names it.
    const step = (
      seq: number,
      calls: ReadonlyArray<{ readonly callId: string; readonly tool?: string; readonly isError?: boolean; readonly pending?: boolean }>,
    ) =>
      message(seq, agent, [
        ...calls.map((call): MessagePart => ({ _tag: 'ToolCall', callId: call.callId, tool: call.tool ?? 'shell.run', input: { command: call.callId } })),
        ...calls.flatMap((call): ReadonlyArray<MessagePart> =>
          call.pending === true ? [] : [{ _tag: 'ToolResult', callId: call.callId, output: {}, isError: call.isError === true }],
        ),
        { _tag: 'Extension', kind: 'agent.step', data: { runId: 'r1', step: seq, promptThrough: seq } },
      ])
    const asked = message(1, me, [{ _tag: 'Text', text: 'Run them' }])
    const live = { runId: 'r1', step: 99, text: '', calls: [] }
    const shape = (items: ReadonlyArray<Item>) =>
      items.map(item => {
        if (item._tag === 'Calls') return `calls(${item.open ? 'open' : 'shut'}):${item.calls.map(call => call.callId).join(',')}`
        return item._tag === 'Tool' ? `tool:${item.callId}` : item._tag
      })

    it('draws settled calls side by side as one closed group keyed by its first call, and a lone call as its row', () => {
      const messages = [
        asked,
        step(2, [{ callId: 'a' }, { callId: 'b' }]),
        step(3, [{ callId: 'c', isError: true }]),
        stamped(4, 'r1', 4, 'Between'),
        step(5, [{ callId: 'd' }]),
      ]
      const items = rows(input({ messages, busy: true, live }))
      assert.deepStrictEqual(shape(items), ['User', 'calls(shut):a,b,c', 'Prose', 'tool:d', 'Working'])
      const group = CallGroups.of(items, 'b')
      assert.strictEqual(group?.key, CallGroups.key('tool:r1:2:a'))
      assert.strictEqual(group?.calls[2]?.status, 'failed')
    })

    // Owner 2026-12-11: a running call drew its own row for half a second, then snapped into the group above it.
    it('takes a running call into its burst, so the burst is one row from its first call to its last', () => {
      const lone = [asked, step(2, [{ callId: 'a', pending: true }])]
      assert.deepStrictEqual(shape(rows(input({ messages: lone, busy: true, live }))), ['User', 'calls(shut):a', 'Working'])
      const growing = [asked, step(2, [{ callId: 'a' }, { callId: 'b', pending: true }])]
      const running = rows(input({ messages: growing, busy: true, live }))
      const settled = rows(input({ messages: [asked, step(2, [{ callId: 'a' }, { callId: 'b' }])], busy: true, live }))
      assert.deepStrictEqual(shape(running), ['User', 'calls(shut):a,b', 'Working'])
      assert.deepStrictEqual(shape(settled), ['User', 'calls(shut):a,b', 'Working'])
      // The same row: its key does not change when the running call settles.
      assert.strictEqual(running[1]?.key, settled[1]?.key)
    })

    it('keeps a call waiting on a person out of the group, which it ends', () => {
      const messages = [asked, step(2, [{ callId: 'a' }, { callId: 'b' }, { callId: 'c', pending: true }]), step(3, [{ callId: 'd' }, { callId: 'e' }])]
      assert.deepStrictEqual(shape(rows(input({ messages, busy: true, live }))), ['User', 'calls(shut):a,b,c,d,e', 'Working'])
      // Parked on the person, the turn draws no Working line: the approval card is the signal.
      assert.deepStrictEqual(shape(rows(input({ messages, busy: true, live, toolStatus: { c: 'approval' } }))), [
        'User',
        'calls(shut):a,b',
        'tool:c',
        'calls(shut):d,e',
      ])
    })

    it('leaves a call that carries a card out of the group', () => {
      const messages = [asked, step(2, [{ callId: 'a' }, { callId: 'q', tool: 'questions.ask' }, { callId: 'b' }])]
      assert.deepStrictEqual(shape(rows(input({ messages, busy: true, live, pinned: tool => tool === 'questions.ask' }))), [
        'User',
        'tool:a',
        'tool:q',
        'tool:b',
        'Working',
      ])
    })

    it('opens on its own key, and stays open while a call in it is open', () => {
      const messages = [asked, step(2, [{ callId: 'a' }, { callId: 'b' }])]
      const key = CallGroups.key('tool:r1:2:a')
      assert.deepStrictEqual(shape(rows(input({ messages, busy: true, live, expanded: [key] }))), ['User', 'calls(open):a,b', 'Working'])
      assert.deepStrictEqual(shape(rows(input({ messages, busy: true, live, expanded: ['b'] }))), ['User', 'calls(open):a,b', 'Working'])
    })

    // Owner round 52 (DSH's transcript): the Thought rows between a turn's calls collapse into the run of calls, so
    // "Ran 3 commands" stands for the calls and the thinking between them; one after the last call keeps its row.
    it('takes the thoughts before and between its calls into the group, in order, and leaves a trailing thought its row', () => {
      const thought = (seq: number, text: string) =>
        message(seq, agent, [
          { _tag: 'Extension', kind: 'agent.reasoning', data: { text } },
          { _tag: 'Extension', kind: 'agent.step', data: { runId: 'r1', step: seq, promptThrough: seq } },
        ])
      const messages = [
        asked,
        thought(2, 'Look first'),
        step(3, [{ callId: 'a' }]),
        thought(4, 'Then list'),
        step(5, [{ callId: 'b' }]),
        step(6, [{ callId: 'c' }]),
        thought(7, 'Wrap up'),
      ]
      const items = rows(input({ messages, busy: true, live }))
      assert.deepStrictEqual(shape(items), ['User', 'calls(shut):a,b,c', 'Thought', 'Working'])
      const group = items.find(item => item._tag === 'Calls')
      assert.deepStrictEqual(group?._tag === 'Calls' ? group.thoughts.map(each => [each.text, each.before]) : [], [
        ['Look first', 0],
        ['Then list', 1],
      ])
      // An open thought inside the group keeps the group open, as an open call does.
      const opened = rows(input({ messages, busy: true, live, expanded: [group?._tag === 'Calls' ? (group.thoughts[1]?.key ?? '') : ''] }))
      assert.deepStrictEqual(shape(opened), ['User', 'calls(open):a,b,c', 'Thought', 'Working'])
      // A lone call keeps its thought as a row of its own: nothing to collapse into.
      assert.deepStrictEqual(shape(rows(input({ messages: [asked, thought(2, 'Look'), step(3, [{ callId: 'a' }])], busy: true, live }))), [
        'User',
        'Thought',
        'tool:a',
        'Working',
      ])
    })
  })

  describe('a message part a plugin draws', () => {
    const report = message(5, { id: 'delegation:t1', kind: 'automation', installation: null }, [
      { _tag: 'Text', text: 'Subagent result (1 reported):\n\n### Parser — completed' },
      { _tag: 'Extension', kind: 'delegation.results', data: { children: [], resumed: [] } },
    ])

    it('stands for its message, whose text is left out', () => {
      const items = rows(input({ messages: [report], partViews: kind => kind === 'delegation.results' }))
      assert.deepStrictEqual(items, [
        { _tag: 'Part', key: 'part:m5:1', kind: 'delegation.results', messageId: 'm5', data: { children: [], resumed: [] }, at: 5 },
      ])
    })

    it('leaves the message as it was when no plugin draws the part', () => {
      assert.deepStrictEqual(
        rows(input({ messages: [report] })).map(item => item._tag),
        ['Prose'],
      )
    })
  })
})

/** An answer's copies of the files it names (`AttachmentRef.named`) and the reasons for the others, carried by its rows. */
describe('the pictures an answer names', () => {
  it('maps each named path to its copy, and each uncopied one to why', () => {
    const [prose] = rows(
      input({
        messages: [
          message(1, agent, [
            { _tag: 'Text', text: 'Shots: ![a](/tmp/a.png) ![b](/root/b.png)' },
            { _tag: 'AttachmentRef', uri: 'artifact:sha256:aa', mediaType: 'image/png', name: 'a.png', named: '/tmp/a.png' },
            { _tag: 'Extension', kind: 'artifacts.unshown-media', data: { items: [{ path: '/root/b.png', reason: 'outside' }] } },
          ]),
        ],
      }),
    )
    assert(prose?._tag === 'Prose')
    assert.deepStrictEqual(prose.media, { '/tmp/a.png': 'artifact:sha256:aa' })
    assert.deepStrictEqual(prose.unshown, { '/root/b.png': 'outside' })
  })
})

describe('a CLI turn’s tool rows', () => {
  // QA rerun 2026-12-12 N8: an external runtime posts one message per CLI line, so a call and its answer land in two
  // steps. The settled Agent row (`Subagent · …`, succeeded) told screen readers `Not run`.
  it('a call answered in a later step of its run reads as done, not as never run', () => {
    const step = (seq: number, n: number, part: MessagePart) =>
      message(seq, agent, [{ _tag: 'Extension', kind: 'agent.step', data: { runId: 'r1', step: n, promptThrough: 1 } }, part])
    const messages = [
      message(1, me, [{ _tag: 'Text', text: 'Start a subagent' }]),
      step(2, 1, { _tag: 'ToolCall', callId: 'toolu_1', tool: 'Agent', input: { description: 'Nested subagent reply test' } }),
      step(3, 2, { _tag: 'ToolResult', callId: 'toolu_1', output: { content: [{ type: 'text', text: 'NEST-1' }] }, isError: false }),
      step(4, 3, { _tag: 'Text', text: 'SUB-OK' }),
    ]
    const statuses = timelineItems(input({ messages, expanded: ['fold:r1'] })).flatMap(item =>
      item._tag === 'Tool' ? [item.status] : item._tag === 'Calls' ? item.calls.map(call => call.status) : [],
    )
    assert.deepStrictEqual(statuses, ['done'])
  })
})
