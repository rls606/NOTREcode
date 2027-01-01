import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, type Scope } from 'effect'
import { runCliIn, runMainIn } from '@notrecode/cli-testing'
import { scratch, withScript } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** Read, edit, answer: the turn changes notes.txt after the checkpoint its start recorded. */
const editScript = JSON.stringify([
  { text: ['Reading.'], toolCalls: [{ name: 'fs_read', params: { path: 'notes.txt' } }] },
  { toolCalls: [{ name: 'fs_edit', params: { path: 'notes.txt', edits: [{ old: 'hello', new: 'goodbye' }] } }] },
  { text: ['Done.'] },
])

const parse = <A>(text: string): A => JSON.parse(text)

describe.concurrent('W1 wiring', () => {
  live(
    'the full profile loads the W1 built-ins in order and the default agent gains their tools',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const info = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['ops', 'run', 'runtime.info'] })
        assert.isTrue(info.success, info.output)
        // The shipped `standard` profile's set, in its order. A built-in this list does not name is let through, so a new
        // plugin does not break the CLI's wiring test: `packages/runtime/test/builtins.test.ts` pins the exact set.
        const shipped = [
          'threads',
          'runs',
          'inbox',
          'notification-routing',
          'mcp',
          'usage',
          'decisions',
          'health',
          'triggers',
          'delegation',
          'goals',
          'models',
          'decide',
          'plans',
          'handoff',
          'host-open',
          'project-scripts',
          'host-monitor',
          'branch-map',
          'guards',
          'reviews',
          'code-viewer',
          'agent-loop',
          'replay',
          'tools',
          'workspace',
          'workflows',
          'integration-queue',
          'agent-mail',
          'thread-notify',
          'artifacts',
          'workstream',
          'skills',
          'launcher',
          'web-tools',
          'shared-work',
          'backup',
          'doctor',
          'toolchain',
          'secrets',
          'secret-stores',
          'drafts',
          'shared-panels',
          'participants',
          'server-clients',
          'ui-host',
          'docklayout',
          'tui-mcp',
          'web',
          'web-app',
          'paired-servers',
          'web-auth',
          'compositions',
          'agent-plan',
          'self-improve',
          'agent-presets',
          'agents',
          'agent-toolkit',
          'timestamps',
          'diagrams',
          'fork-sync',
          'annotations',
          'cli-repl',
          'keep-awake',
          'texts',
          'projects',
          'side-chat',
          'leftovers',
          'activity',
          'catch-up',
          'themes',
          'disk',
          'instructions',
          'memory',
          'checkpoints',
          'processes',
          'processes-supervisor',
          'terminal',
          'code-intel',
          'watchtower',
          'sessions',
          'ai-accounts',
          'plugin-manager',
          'config',
        ]
        const loaded = parse<{ plugins: { builtin: ReadonlyArray<string> } }>(info.stdout).plugins.builtin
        assert.deepStrictEqual(
          loaded.filter(id => shipped.includes(id)),
          shipped,
        )
        // Tunnel and vision stay off, and a solo home leaves the people plugins off until the first Share.
        assert.deepStrictEqual(
          loaded.filter(id => ['tunnel', 'vision', 'members', 'presence', 'invites', 'comments'].includes(id)),
          [],
        )
        const agent = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['ops', 'run', 'agents.get', '{"id":"default"}'] })
        assert.isTrue(agent.success, agent.output)
        const tools = parse<{ tools: ReadonlyArray<{ operationId: string; available: boolean }> }>(agent.stdout).tools
        for (const id of ['sharedWork.invite', 'sharedWork.join'])
          assert.isFalse(
            tools.some(tool => tool.operationId === id),
            id,
          )
        for (const id of ['code.diagnostics', 'code.symbols', 'processes.start', 'processes.list', 'processes.logs', 'processes.stop', 'checkpoints.list'])
          assert.isTrue(
            tools.some(tool => tool.operationId === id && tool.available),
            `${id} in the default agent's tools`,
          )

        // processes.start/stop sit behind the same approval guard as shell.run.
        for (const id of ['processes.start', 'processes.stop']) {
          const plan = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['ops', 'explain', id] })
          assert.isTrue(plan.success, plan.output)
          assert.include(plan.stdout, `mode:${id}`)
        }

        // A capability can be switched off in the installation file.
        yield* dirs.writeFile(
          `${dirs.home}/config.json`,
          JSON.stringify({ plugins: { builtin: { checkpoints: { enabled: false }, inbox: { enabled: false } } } }),
        )
        const off = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['ops', 'run', 'runtime.info'] })
        const builtins = parse<{ plugins: { builtin: ReadonlyArray<string> } }>(off.stdout).plugins.builtin
        assert.notInclude(builtins, 'checkpoints')
        assert.notInclude(builtins, 'inbox')
        const status = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['status', '--json'] })
        assert.isFalse(
          parse<{ statusItems: ReadonlyArray<{ id: string }> }>(status.stdout).statusItems.some(item => item.id.startsWith('inbox.')),
          'status reports no inbox when it is off',
        )
      }),
    30_000,
  )

  live(
    'trust: an untrusted project never has its config read; `notre trust` asks, --yes grants, revoke forgets',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        yield* fs.makeDirectory(`${dirs.project}/.notrecode`, { recursive: true })
        // Broken on purpose: reading it fails the command, so success proves it was skipped.
        yield* dirs.write('.notrecode/config.json', '{ not json')
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

        const listed = yield* run(['threads', 'list'])
        assert.isTrue(listed.success, `an untrusted project's config is not read by a one-shot command: ${listed.output}`)

        const status = yield* run(['trust', 'status', '--json'])
        assert.isTrue(status.success, status.output)
        assert.deepInclude(parse<{ status: string; source: string }>(status.stdout), { status: 'untrusted', source: 'none' })
        const summary = yield* run(['status', '--json'])
        assert.strictEqual(parse<{ trust: { status: string } }>(summary.stdout).trust.status, 'untrusted')
        // Trust reads as the word and the command that settles it, in the block's own key column.
        assert.match((yield* run(['status'])).stdout, /^ {2}trust +untrusted — Run `notre trust` to load \.notrecode\/ from this project\.$/mu)

        const unattended = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['trust'] })
        assert.strictEqual(unattended.exitCode, 1)
        assert.include(unattended.stderr, 'notre trust --yes')
        assert.include(unattended.stderr, 'config.json', 'the preview names what would load')
        assert.strictEqual(parse<{ status: string }>((yield* run(['trust', 'status', '--json'])).stdout).status, 'untrusted', 'nothing was granted')

        const granted = yield* run(['trust', '--yes', '--json'])
        assert.isTrue(granted.success, granted.output)
        assert.deepInclude(parse<{ status: string; source: string }>(granted.stdout), { status: 'trusted', source: 'store' })

        // Trusted now: the project file is read, so its breakage surfaces with the file named.
        const broken = yield* run(['threads', 'list'])
        assert.isFalse(broken.success)
        assert.include(broken.failure?.message ?? '', '.notrecode/config.json')

        // Fixing the file changes the fingerprint: the grant no longer covers it until a human grants again.
        yield* dirs.write('.notrecode/config.json', '{}')
        assert.strictEqual(parse<{ status: string }>((yield* run(['trust', 'status', '--json'])).stdout).status, 'changed')
        assert.isTrue((yield* run(['trust', '--yes'])).success)
        assert.include((yield* run(['trust'])).stdout, 'already trusted')

        const revoked = yield* run(['trust', 'revoke', '--yes', '--json'])
        assert.strictEqual(parse<{ status: string }>(revoked.stdout).status, 'untrusted')
        assert.isTrue((yield* run(['threads', 'list'])).success)
      }),
    30_000,
  )

  live(
    'inbox: a notification shows in `notre inbox` and `notre status`, and `inbox read` marks it read',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const sent = yield* run([
          'ops',
          'run',
          'notifications.send',
          JSON.stringify({ participant: { id: 'local', kind: 'human', installation: null }, title: 'Build done', body: 'All green' }),
        ])
        assert.isTrue(sent.success, sent.output)
        const listed = yield* run(['inbox', '--json'])
        const items = parse<{ items: ReadonlyArray<{ id: string; title: string; status: string }> }>(listed.stdout).items
        assert.deepStrictEqual(
          items.map(item => [item.title, item.status]),
          [['Build done', 'unread']],
        )
        assert.include((yield* run(['inbox'])).stdout, 'Build done')
        // A plain notice asks the person nothing: by default (`inbox.badge` `for-you`) the status line leaves it out, and
        // `everything` counts it.
        const quiet = yield* run(['status'])
        assert.isTrue(quiet.success, quiet.output)
        assert.notMatch(quiet.stdout, /^ {2}inbox /mu)
        const everything = yield* run(['config', 'set', 'inbox.badge', 'everything'])
        assert.isTrue(everything.success, everything.output)
        assert.match((yield* run(['status'])).stdout, /^ {2}inbox 1 unread · notre inbox$/mu)
        const { statusItems } = parse<{ statusItems: ReadonlyArray<{ id: string; text: string }> }>((yield* run(['status', '--json'])).stdout)
        assert.strictEqual(statusItems.find(item => item.id === 'inbox.unread')?.text, 'inbox 1 unread · notre inbox')

        const neither = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['inbox', 'read'] })
        assert.strictEqual(neither.exitCode, 2)
        assert.include(neither.stderr, 'notre inbox read needs <ids…>')

        const marked = yield* run(['inbox', 'read', items[0]?.id ?? '', '--json'])
        assert.deepStrictEqual(parse(marked.stdout), { marked: 1 })
        assert.include((yield* run(['inbox'])).stdout, 'nothing unread')
        assert.include((yield* run(['inbox', '--status', 'all'])).stdout, 'Build done')
        assert.deepStrictEqual(parse((yield* run(['inbox', 'read-all', '--json'])).stdout), { marked: 0 })
      }),
    30_000,
  )

  live(
    'checkpoints: a turn records one, diff shows its edit, rewind restores the file and forks the conversation',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('notes.txt', 'hello world\n')
        const scripted = yield* withScript(dirs, editScript)
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const chat = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['chat', 'new', 'rename hello', '--yes', '--json'],
          env: scripted,
        })
        assert.isTrue(chat.success, chat.output)
        assert.strictEqual(yield* dirs.read('notes.txt'), 'goodbye world\n')
        const { threadId, runId } = parse<{ threadId: string; runId: string }>(chat.stdout)
        // The one-shot command closed right after the turn: the inbox still recorded it, and said nothing on stderr.
        assert.notInclude(chat.stderr, 'inbox: could not')
        const inbox = parse<{ items: ReadonlyArray<{ kind: string; runId: string | null }> }>((yield* run(['inbox', '--json'])).stdout).items
        assert.deepStrictEqual(
          inbox.map(item => [item.kind, item.runId]),
          [['finished', runId]],
        )

        const listed = yield* run(['checkpoints', 'list', threadId, '--json'])
        assert.isTrue(listed.success, listed.output)
        const checkpoints = parse<ReadonlyArray<{ id: string; kind: string; messageSeq: number }>>(listed.stdout)
        assert.lengthOf(checkpoints, 1, 'one checkpoint at the turn start')
        const checkpoint = checkpoints[0]?.id ?? ''
        assert.strictEqual(checkpoints[0]?.kind, 'blobs', 'no JJ workspace: the content-addressed fallback')

        const diff = yield* run(['checkpoints', 'diff', '--checkpoint', checkpoint])
        assert.include(diff.stdout, 'modified notes.txt')

        const unattended = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['checkpoints', 'rewind', checkpoint] })
        assert.strictEqual(unattended.exitCode, 1)
        assert.include(unattended.stderr, '--yes')
        assert.strictEqual(yield* dirs.read('notes.txt'), 'goodbye world\n', 'nothing rewound without confirmation')

        const rewound = yield* run(['checkpoints', 'rewind', checkpoint, '--yes', '--json'])
        assert.isTrue(rewound.success, rewound.output)
        const result = parse<{ files: { restored: number }; conversation: { sourceThreadId: string; threadId: string } }>(rewound.stdout)
        assert.strictEqual(result.files.restored, 1)
        assert.strictEqual(result.conversation.sourceThreadId, threadId)
        assert.notStrictEqual(result.conversation.threadId, threadId)
        assert.strictEqual(yield* dirs.read('notes.txt'), 'hello world\n')
      }),
    30_000,
  )

  live(
    'REPL /rewind <id> restores and continues in the fork, and bare /rewind names the id it needs',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const env = yield* withScript(dirs, [{ text: ['Hi.'] }])
        const first = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['repl'], lines: ['say hi', '/exit'], env })
        assert.isTrue(first.success, first.output)
        const threadId = /\[thread ([0-9a-f-]{36})\]/u.exec(first.output)?.[1] ?? ''
        const checkpoints = parse<ReadonlyArray<{ id: string }>>(
          (yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['checkpoints', 'list', threadId, '--json'] })).stdout,
        )
        const checkpoint = checkpoints[0]?.id ?? ''
        assert.notStrictEqual(checkpoint, '')

        const second = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['repl', '--resume', threadId],
          lines: ['/rewind', `/rewind ${checkpoint}`, '/status', '/exit'],
          env,
        })
        assert.isTrue(second.success, second.output)
        // `/rewind` is the checkpoints plugin's `/` command: bare, it says which id `notre checkpoints rewind` needs.
        assert.include(second.output, 'needs <checkpoint-id>')
        assert.include(second.output, checkpoint)
        const forked = /\[now in ([0-9a-f-]{36})/u.exec(second.output)?.[1] ?? ''
        assert.notStrictEqual(forked, '', second.output)
        assert.include(second.output, `thread  ${forked}`, '/status shows the session moved to the fork')
      }),
    30_000,
  )

  live(
    'code diagnostics: a file no server handles is reported unchecked; no path is a usage error',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('notes.md', '# notes\n')
        const checked = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['code', 'diagnostics', 'notes.md', '--json'] })
        assert.isTrue(checked.success, checked.output)
        const result = parse<{ diagnostics: ReadonlyArray<unknown>; unchecked: ReadonlyArray<{ file: string }> }>(checked.stdout)
        assert.lengthOf(result.diagnostics, 0)
        assert.deepStrictEqual(
          result.unchecked.map(entry => entry.file),
          ['notes.md'],
        )
        const missing = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['code', 'diagnostics'] })
        assert.strictEqual(missing.exitCode, 2)
        assert.include(missing.stderr, 'notre code diagnostics <file')
      }),
    30_000,
  )
})
