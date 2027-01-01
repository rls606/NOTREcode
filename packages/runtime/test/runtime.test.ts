import { assert, describe, it } from '@effect/vitest'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { runsKinds, runsStart } from '@notrecode/runs'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Deferred, Effect, Fiber, FileSystem, Layer, Option, Path, Ref, Schema } from 'effect'
import { local, operationsContracts, operationsExplain, type ProfileOptions, Runtime, runtimeInfo } from '../src/index.ts'
import { environment, fixtureStep, platform, scratch, shoutPlugin } from './harness.ts'
import { expand } from './distributed-operations.ts'

/** One process lifetime on `home`, as an entry point runs it: `use` runs inside the runtime layer, closed when it ends. */
const session = <A, E>(options: { readonly home: string; readonly profile?: ProfileOptions; readonly use: Effect.Effect<A, E, Kernel | Runtime> }) =>
  options.use.pipe(Effect.provide(local(options.profile).pipe(Layer.provide(environment({ NOTRECODE_HOME: options.home })))))

const noHold = { hold: Effect.void, executed: () => Effect.void }

/** `operations.list` as an encoded client sees it, decoded once with a local contract. */
const decodeListing = Schema.decodeUnknownSync(
  Schema.Struct({
    generation: Schema.Number,
    operations: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        kind: Schema.String,
        implementedBy: Schema.NullOr(Schema.String),
        contributions: Schema.Int,
        direct: Schema.Boolean,
        unresolved: Schema.NullOr(Schema.String),
        seam: Schema.Boolean,
      }),
    ),
  }),
)

/** An operation nobody implements: `operations.list` lists it with the reason instead of failing. */
const orphan = defineOperation({
  id: 'orphan.nothing',
  kind: 'query',
  description: 'Advertised, never contributed.',
  input: Schema.Struct({}),
  output: Schema.String,
})

/** A seam only a provider plugin implements: with none enabled it is unprovided, which is not an error. */
const providerSeam = defineOperation({
  id: 'orphan.seam',
  kind: 'query',
  description: 'Internal seam: the state one provider kind holds. Providers contribute an impl matched on the kind.',
  seam: true,
  input: Schema.Struct({ kind: Schema.String }),
  output: Schema.String,
  matchKey: input => input.kind,
})

const noImplementations = definePlugin({ id: 'orphan', version: '1.0.0', operations: [orphan, providerSeam], setup: Effect.succeed([]) })

const denyShout = definePlugin({
  id: 'deny-shout',
  version: '1.0.0',
  setup: Effect.succeed([
    contribute(fixtureStep).admit({
      name: 'no-secrets',
      guard: input => Effect.succeed(input.text === 'secret' ? Verdict.deny('not allowed') : Verdict.allow),
    }),
  ]),
})

describe('local profile', () => {
  it.live('boots on a temp home: threads, a registered run kind end to end, and guard refusals in decisions.recent', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session({
        home: dirs.home,
        profile: { project: dirs.project, pluginLoad: 'off', plugins: [shoutPlugin(noHold), denyShout] },
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          const runtime = yield* Runtime
          // Await the boot recovery before starting any work: otherwise this test's own run could be listed as stranded.
          assert.deepStrictEqual(
            yield* runtime.recovery,
            Option.some({ resumed: [], drifted: [], failed: [], leased: [], parked: [] }),
            'recovery ran at boot, with nothing to resume',
          )
          const info = yield* kernel.invoke(runtimeInfo, {})
          assert.deepInclude(info, {
            profile: 'local',
            home: dirs.home,
            project: dirs.project,
            participant: { id: 'local', kind: 'human' },
            sqlite: `${dirs.home}/data/notrecode.sqlite`,
            approvals: 'ask',
            server: null,
          })
          // A fresh home is solo (multiplayer M34): members, invitations and comments wait for the first Share; drafts stays.
          assert.deepStrictEqual(info.plugins, {
            load: 'off',
            sources: [],
            builtin: [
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
              // The landing queue ships on by default and requires `workspace`, which requires `tools`: a requirement
              // turns a shipped-off entry on, so the file and shell tools and the workspace operations load here too.
              'tools',
              'workspace',
              'workflows',
              'integration-queue',
              'agent-mail',
              'thread-notify',
              'thread-titles',
              'artifacts',
              'workstream',
              'skills',
              'assist',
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
              'notreui',
              'fork-sync',
              'annotations',
              'acp',
              'cli-chat',
              'cli-headless',
              'cli-repl',
              'keep-awake',
              'texts',
              'projects',
              'starters',
              'side-chat',
              'leftovers',
              'activity',
              'catch-up',
              'themes',
              // Distributed last: it reads thread titles and publishes the low-space notice, so it loads once every plugin
              // it reads is up.
              'disk',
              'codemode',
            ],
          })
          assert.isNumber(info.bootMillis)

          const thread = yield* kernel.invoke(threadsCreate, { title: 'boot' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'hello' }] })
          assert.lengthOf((yield* kernel.invoke(messagesList, { thread: thread.id })).messages, 1)

          assert.include(
            (yield* kernel.invoke(runsKinds, {})).map(kind => kind.kind),
            'fixture.shout',
          )
          const run = yield* kernel.invoke(runsStart, { kind: 'fixture.shout', input: { words: ['a', 'b'] }, threadId: thread.id })
          assert.deepInclude(run, { state: 'completed' })

          const denied = yield* Effect.flip(kernel.invoke(fixtureStep, { text: 'secret' }))
          assert.strictEqual(denied._tag, 'OperationDenied')
          const DecisionList = Schema.Struct({ entries: Schema.Array(Schema.Struct({ operationId: Schema.String, contribution: Schema.String })) })
          const decisions = Schema.decodeUnknownSync(DecisionList)(yield* kernel.invokeEncoded('decisions.recent', {}))
          assert.deepStrictEqual(
            decisions.entries.map(entry => [entry.operationId, entry.contribution]),
            [['fixture.step', 'deny-shout/no-secrets']],
            'the root provides the decision ring as the kernel DecisionLog',
          )
        }),
      })
    }).pipe(Effect.provide(platform)),
  )

  it.live('a restart on the same home recovers a run the previous process left running, skipping committed activities', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const executed = yield* Ref.make<ReadonlyArray<string>>([])
      const record = (word: string) => Ref.update(executed, words => [...words, word])
      const reached = yield* Deferred.make<void>()
      const crashed = shoutPlugin({ hold: Effect.andThen(Deferred.succeed(reached, undefined), Effect.never), executed: record })
      yield* session({
        home: dirs.home,
        profile: { project: null, pluginLoad: 'off', plugins: [crashed] },
        use: Effect.gen(function* () {
          const run = yield* Effect.forkChild(
            (yield* Kernel).invoke(runsStart, { kind: 'fixture.shout', input: { words: ['a', 'hold', 'c'] }, runId: 'run-1' }),
          )
          yield* Deferred.await(reached)
          // The process "dies" with the run mid-flight: its state stays `running` in the journal.
          yield* Fiber.interrupt(run)
        }),
      })
      assert.deepStrictEqual(yield* Ref.get(executed), ['a'])

      const report = yield* session({
        home: dirs.home,
        profile: { project: null, pluginLoad: 'off', plugins: [shoutPlugin({ hold: Effect.void, executed: record })] },
        use: Effect.flatMap(Effect.service(Runtime), runtime => runtime.recovery),
      })
      assert.deepStrictEqual(
        Option.map(report, value => value.resumed.map(run => [run.runId, run.state])),
        Option.some([['run-1', 'completed']]),
      )
      assert.deepStrictEqual(yield* Ref.get(executed), ['a', 'hold', 'c'], 'the committed step ran once')
    }).pipe(Effect.provide(platform)),
  )

  it.live('the configured participant is the identity local calls and boot recovery run as', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* dirs.writeJson(dirs.installationFile, { participant: { id: 'me', kind: 'human' } })
      const seen = yield* Ref.make<ReadonlyArray<{ readonly word: string; readonly id: string; readonly project: string | undefined }>>([])
      const record = (invocation: Invocation, word: string) =>
        Ref.update(seen, entries => [...entries, { word, id: invocation.participant.id, project: invocation.scope.project }])
      const reached = yield* Deferred.make<void>()
      const crashed = shoutPlugin({ hold: Effect.andThen(Deferred.succeed(reached, undefined), Effect.never), executed: () => Effect.void, capture: record })
      yield* session({
        home: dirs.home,
        profile: { project: dirs.project, pluginLoad: 'off', plugins: [crashed] },
        use: Effect.gen(function* () {
          // As the CLI starts it: scoped to the project, so the run records where it belongs and its own project recovers it.
          const run = yield* Effect.forkChild(
            (yield* Kernel)
              .invoke(runsStart, { kind: 'fixture.shout', input: { words: ['a', 'hold', 'c'] }, runId: 'run-1' })
              .pipe(withInvocation(human('me', { scope: { project: dirs.project }, correlationId: 'test-crash' }))),
          )
          yield* Deferred.await(reached)
          yield* Fiber.interrupt(run)
        }),
      })
      // Only the recovering process's steps are interesting here.
      yield* Ref.set(seen, [])

      yield* session({
        home: dirs.home,
        profile: { project: dirs.project, pluginLoad: 'off', plugins: [shoutPlugin({ hold: Effect.void, executed: () => Effect.void, capture: record })] },
        use: Effect.gen(function* () {
          const runtime = yield* Runtime
          const kernel = yield* Kernel
          const info = yield* kernel.invoke(runtimeInfo, {})
          assert.deepStrictEqual(info.participant, { id: 'me', kind: 'human' })
          const resumed = Option.map(yield* runtime.recovery, report => report.resumed.map(run => run.runId))
          assert.deepStrictEqual(resumed, Option.some(['run-1']))
        }),
      })
      assert.deepStrictEqual(
        yield* Ref.get(seen),
        [
          { word: 'hold', id: 'me', project: dirs.project },
          { word: 'c', id: 'me', project: dirs.project },
        ],
        'boot recovery ran as the configured participant, scoped to the project',
      )
    }).pipe(Effect.provide(platform)),
  )

  it.live('plugin files in the installation directory load at boot; with pluginLoad off the host is never started', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      // Inside the package, so the plugin file's imports resolve from this package's node_modules.
      const runtimeDirectory = path.join(import.meta.dirname, '..', '.runtime')
      yield* fs.makeDirectory(runtimeDirectory, { recursive: true })
      const home = yield* fs.makeTempDirectoryScoped({ directory: runtimeDirectory })
      yield* fs.makeDirectory(path.join(home, 'plugins'), { recursive: true })
      yield* fs.writeFileString(
        path.join(home, 'plugins', 'hello.plugin.ts'),
        `import { contribute } from '@notrecode/kernel/contribution'
        import { defineOperation } from '@notrecode/kernel/operation'
        import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Schema } from 'effect'
const hello = defineOperation({ id: 'hello.say', kind: 'query', description: 'Says hello.', input: Schema.Struct({}), output: Schema.String })
export default definePlugin({ id: 'hello', version: '1.0.0', operations: [hello], setup: Effect.succeed([contribute(hello).impl({ name: 'hi', run: () => Effect.succeed('hi') })]) })
`,
      )
      const ids = (load: 'once' | 'off') =>
        session({
          home,
          profile: { project: null, pluginLoad: load },
          use: Effect.flatMap(Effect.service(Kernel), kernel => Effect.map(kernel.operations, operations => operations.map(operation => operation.id))),
        })
      const loaded = yield* ids('once')
      assert.includeMembers(loaded, ['hello.say', 'plugins.history', 'plugins.revert'])
      const off = yield* ids('off')
      assert.notInclude(off, 'hello.say')
      assert.notInclude(off, 'plugins.history')
    }).pipe(Effect.provide(platform)),
  )

  it.live('operations.explain is an operation: the plan of any operation for the caller, reachable by encoded clients', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session({
        home: dirs.home,
        profile: { project: dirs.project, pluginLoad: 'off', plugins: [shoutPlugin(noHold), denyShout] },
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          const plan = yield* kernel.invoke(operationsExplain, { operation: 'fixture.step' })
          assert.strictEqual(plan.operationId, 'fixture.step')
          assert.strictEqual(plan.impl.winner, 'fixture-shout/upper')
          assert.isTrue(plan.steps.some(step => step.phase === 'admit' && step.plugin === 'deny-shout'))
          // `threads.list` is guarded by the members built-in (on by default), so it has a contribution; explain
          // one operation nothing extends to keep asserting the direct path.
          const encoded = yield* kernel.invokeEncoded('operations.explain', { operation: 'runtime.info' })
          assert.deepInclude(encoded, { operationId: 'runtime.info', direct: true })
          const unknown = yield* Effect.flip(kernel.invokeEncoded('operations.explain', { operation: 'nope.nothing' }))
          assert.strictEqual(unknown._tag, 'ResolutionError')
          assert.include(expand(['@default']), 'operations.explain')
        }),
      })
    }).pipe(Effect.provide(platform)),
  )

  it.live(
    'operations.list reads the live registry: winner, contribution count, direct and unresolved',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session({
          home: dirs.home,
          profile: { project: dirs.project, pluginLoad: 'off', plugins: [shoutPlugin(noHold), noImplementations] },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const listed = decodeListing(yield* kernel.invokeEncoded('operations.list', {}))
            assert.isNumber(listed.generation)
            const ids = listed.operations.map(row => row.id)
            assert.includeMembers(ids, ['operations.explain', 'fixture.step', 'threads.list'])
            assert.deepStrictEqual(
              ids,
              [...ids].sort((left, right) => left.localeCompare(right)),
              'rows come sorted by id',
            )
            assert.deepInclude(
              listed.operations.find(row => row.id === 'operations.explain'),
              {
                implementedBy: 'runtime/runtime',
                direct: true,
                contributions: 1,
                unresolved: null,
              },
            )
            assert.deepInclude(
              listed.operations.find(row => row.id === 'fixture.step'),
              {
                implementedBy: 'fixture-shout/upper',
                unresolved: null,
              },
            )
            // An advertised operation with no implementation is listed, with why: that is what an operator looks for.
            const orphanRow = listed.operations.find(row => row.id === 'orphan.nothing')
            assert.strictEqual(orphanRow?.implementedBy, null)
            assert.strictEqual(orphanRow?.contributions, 0)
            assert.isFalse(orphanRow?.direct)
            assert.include(orphanRow?.unresolved ?? '', 'orphan.nothing')
            assert.isFalse(orphanRow?.seam, 'an ordinary operation is no seam')
            // A seam is listed the same way, but marked: with no provider enabled nothing is broken.
            const seamRow = listed.operations.find(row => row.id === 'orphan.seam')
            assert.isTrue(seamRow?.seam, 'its descriptor marks it a seam')
            assert.strictEqual(seamRow?.implementedBy, null)
            assert.isTrue(listed.operations.find(row => row.id === 'runs.body')?.seam, 'a real seam states so: each run kind implements runs.body')

            const threads = decodeListing(yield* kernel.invokeEncoded('operations.list', { prefix: 'threads.' }))
            assert.isAbove(threads.operations.length, 0)
            assert.isTrue(threads.operations.every(row => row.id.startsWith('threads.')))
            const subscriptions = decodeListing(yield* kernel.invokeEncoded('operations.list', { kind: 'subscription' }))
            assert.include(
              subscriptions.operations.map(row => row.id),
              'threads.watch',
            )
            assert.isTrue(subscriptions.operations.every(row => row.kind === 'subscription'))
          }),
        })
      }).pipe(Effect.provide(platform)),
    // Boots the local runtime and explains every live operation: ~0.3 s idle, over 2 s at load 30.
    10_000,
  )

  it.live(
    'operations.contracts serves the JSON Schema contracts of live operations, fingerprinted, to encoded clients',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session({
          home: dirs.home,
          profile: { project: dirs.project, pluginLoad: 'off', plugins: [shoutPlugin(noHold)] },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const all = yield* kernel.invoke(operationsContracts, {})
            const ids = all.operations.map(contract => contract.id)
            assert.includeMembers(ids, ['fixture.step', 'threads.list', 'operations.contracts'])
            assert.deepStrictEqual(
              ids,
              [...ids].sort((left, right) => left.localeCompare(right)),
            )
            const encoded = yield* kernel.invokeEncoded('operations.contracts', { ids: ['fixture.step'] })
            // What an encoded client decodes, through the operation's own declared output.
            const manifest = Schema.decodeUnknownSync(operationsContracts.output)(encoded)
            const step = all.operations.find(contract => contract.id === 'fixture.step')
            assert.deepStrictEqual(
              manifest.operations,
              all.operations.filter(contract => contract.id === 'fixture.step'),
              'the encoded client sees the typed manifest, filtered to the ids it asked for',
            )
            assert.deepStrictEqual([manifest.manifestVersion, manifest.encoding], [1, 'effect-canonical-json'])
            assert.match(step?.fingerprint ?? '', /^[0-9a-f]{16}$/u)
            assert.strictEqual(step?.input.$schema, 'https://json-schema.org/draft/2020-12/schema')
            const unknown = yield* Effect.flip(kernel.invokeEncoded('operations.contracts', { ids: ['nope.nothing'] }))
            assert.strictEqual(unknown._tag, 'ResolutionError')
            assert.include(expand(['@default']), 'operations.contracts')
          }),
        })
      }).pipe(Effect.provide(platform)),
    // Boots the full local runtime and exports the JSON Schema of every live operation: ~0.4 s idle, over 2 s at load 30.
    10_000,
  )
})
