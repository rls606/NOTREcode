import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { AgentLoopSettings } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { mcpServersAdd, mcpServersConfig } from '@notrecode/mcp/contracts'
import { promptsList, promptsSave } from '@notrecode/prompt-stash/contracts'
import { builtin } from '@notrecode/runtime'
import { skillsAdd, skillsGet, skillsList } from '@notrecode/skills/contracts'
import { triggersCreate, triggersGet, triggersList } from '@notrecode/triggers/contracts'
import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import {
  type PackDocument,
  packsExport,
  packsInstall,
  packsList,
  packsPreview,
  packsRemove,
  packsUpdate,
  pluginsConfigure,
  pluginsEnable,
  pluginsInfo,
  type PackPlan,
} from '../src/contracts.ts'
import { managerBuiltins, scratch, session } from './harness.ts'

/** The agent loop as configuration only: packs write its `agents`; no model is needed to check them. */
const agentLoop = builtin({
  id: 'agent-loop',
  description: 'Agents (config only, for tests).',
  enabledByDefault: true,
  config: AgentLoopSettings,
  plugins: () => [],
})
const profile = { builtins: () => [...managerBuiltins, agentLoop] }

const fixtures = (path: Path.Path) => path.join(import.meta.dirname, 'fixtures', 'claude-marketplace')

const actions = (plan: { readonly items: PackPlan['items'] }) => plan.items.map(item => `${item.action} ${item.kind} ${item.id}`)

const agentsOf = Effect.gen(function* () {
  const kernel = yield* Kernel
  const config = (yield* kernel.invoke(pluginsInfo, { id: 'agent-loop' })).config

  const agents = Schema.decodeUnknownOption(Schema.Struct({ agents: Schema.Array(Schema.Json) }))(config)
  return Option.match(agents, { onNone: () => [], onSome: each => each.agents })
})

const trigger = {
  name: 'nightly digest',
  source: { type: 'cron', config: { expression: '0 3 * * *' } },
  action: { _tag: 'Invoke' as const, operation: 'threads.list', input: {} },
}

/** Real plugins from the reference checkouts (`~/.references`); the test using them is skipped on a machine without them. */
const realPlugins = await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const references = path.join(globalThis.process.env['HOME'] ?? '', '.references')
    const joelclaw = path.join(references, 'joelclaw', 'prototypes', 'agent-comms-gateway', 'claude-plugin')
    const paperclip = path.join(references, 'paperclip', 'integrations', 'assistant-plugins', 'claude', 'paperclip')
    const privacy = path.join(references, 'claude-code', 'mods', 'privacy')
    const found = yield* Effect.forEach([joelclaw, paperclip, privacy], each => fs.exists(each).pipe(Effect.orElseSucceed(() => false)))

    return { joelclaw, paperclip, privacy, present: found.every(Boolean) }
  }).pipe(Effect.provide(NodeServices.layer)),
)

describe('packs schema 2', () => {
  it.live(
    'export → install on a fresh home reproduces agents, skills, triggers, MCP servers and prompts; preview lists each; remove reverts each',
    () =>
      Effect.gen(function* () {
        const source = yield* scratch
        const target = yield* scratch
        const document = yield* session({
          home: source.home,
          profile,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* kernel.invoke(pluginsConfigure, {
              id: 'agent-loop',
              config: { agents: [{ id: 'reviewer', description: 'Reviews.', systemPrompt: 'Review it.', tools: ['fs.read'] }] },
            })
            yield* kernel.invoke(pluginsEnable, { id: 'prompt-stash' })
            yield* kernel.invoke(skillsAdd, {
              name: 'release-notes',
              files: { 'SKILL.md': '---\ndescription: Changelogs.\n---\nWrite one.\n', 'entry.md': '## x\n' },
            })
            yield* kernel.invoke(triggersCreate, trigger)
            yield* kernel.invoke(mcpServersAdd, {
              server: {
                name: 'docs',
                transport: {
                  _tag: 'Http',
                  url: 'http://127.0.0.1:9/mcp',
                  headers: { Authorization: 'secret:DOCS_TOKEN', 'X-Team': 'core', 'X-Api-Key': 'a-literal-key' },
                },
              },
            })
            yield* kernel.invoke(promptsSave, { title: 'Weekly review', text: 'Review what shipped this week.', expectedRevision: null })
            return yield* kernel.invoke(packsExport, { name: 'team', version: '1.0.0', readme: '# Team setup\n' })
          }),
        })
        // The installation migration gave the model-less agent a model when the configuration loaded again, so it exports with it.
        assert.deepStrictEqual(document.agents, [
          { id: 'reviewer', description: 'Reviews.', model: 'opencode-go/deepseek-v4.1-flash', systemPrompt: 'Review it.', tools: ['fs.read'] },
        ])
        assert.deepStrictEqual(
          document.skills?.map(skill => skill.name),
          ['release-notes'],
        )
        assert.deepStrictEqual(document.mcpServers, [
          {
            name: 'docs',
            transport: {
              _tag: 'Http',
              url: 'http://127.0.0.1:9/mcp',
              headers: { Authorization: 'secret:DOCS_TOKEN', 'X-Team': 'core', 'X-Api-Key': 'secret:X_API_KEY' },
            },
          },
        ])
        assert.deepStrictEqual(
          document.triggers?.map(each => each.name),
          ['nightly digest'],
        )
        assert.deepStrictEqual(document.prompts, [{ title: 'Weekly review', text: 'Review what shipped this week.' }])
        assert.notInclude(
          JSON.stringify(document.plugins?.find(plugin => plugin.id === 'agent-loop') ?? {}),
          'reviewer',
          'agents travel in `agents`, not twice',
        )

        yield* session({
          home: target.home,
          profile,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const plan = yield* kernel.invoke(packsPreview, { pack: document })
            assert.isFalse(plan.installed)
            assert.includeMembers(actions(plan), [
              'change plugin prompt-stash',
              'add agent reviewer',
              'add skill release-notes',
              'add mcp docs',
              'add trigger pack.team.nightly-digest',
              'add prompt Weekly review',
            ])
            assert.strictEqual(plan.items.find(item => item.kind === 'trigger')?.operation, 'triggers.create')
            assert.strictEqual(plan.readme, '# Team setup\n')
            assert.deepStrictEqual(yield* kernel.invoke(triggersList, {}), [], 'preview changes nothing')

            const installed = yield* kernel.invoke(packsInstall, { pack: document, confirm: true })
            assert.match(installed.record, /packs\/installed\/team\.json$/)
            // Owner 2026-12-15: an agent runs only on a model, so the pack's model-less agent installs on the migration's.
            assert.deepStrictEqual(yield* agentsOf, [
              { id: 'reviewer', description: 'Reviews.', model: 'opencode-go/deepseek-v4.1-flash', systemPrompt: 'Review it.', tools: ['fs.read'] },
            ])
            assert.deepInclude(yield* kernel.invoke(skillsGet, { name: 'release-notes' }), { origin: 'installed', pack: 'team', instructions: 'Write one.' })
            assert.deepInclude(yield* kernel.invoke(triggersGet, { id: 'pack.team.nightly-digest' }), { name: 'nightly digest', enabled: true })
            assert.deepStrictEqual(
              (yield* kernel.invoke(mcpServersConfig, {})).map(each => each.server),
              document.mcpServers,
            )
            assert.deepStrictEqual(
              (yield* kernel.invoke(promptsList, {})).prompts.map(prompt => prompt.title),
              ['Weekly review'],
            )
            assert.deepInclude(
              (yield* kernel.invoke(packsList, {})).find(pack => pack.name === 'team'),
              {
                origin: 'installed',
                version: '1.0.0',
                contents: {
                  plugins: document.plugins?.map(plugin => plugin.id) ?? [],
                  agents: ['reviewer'],
                  skills: ['release-notes'],
                  triggers: ['nightly digest'],
                  mcpServers: ['docs'],
                  prompts: ['Weekly review'],
                },
              },
            )
            // A second preview is a diff against the installation: nothing left to do.
            const again = yield* kernel.invoke(packsPreview, { pack: document })
            assert.isTrue(again.installed)
            assert.deepStrictEqual(
              again.items.filter(item => item.action !== 'unchanged').map(item => item.id),
              [],
            )

            const removed = yield* kernel.invoke(packsRemove, { name: 'team', confirm: true })
            assert.includeMembers(
              removed.items.map(item => `${item.outcome} ${item.kind} ${item.id}`),
              [
                'removed prompt Weekly review',
                'removed trigger pack.team.nightly-digest',
                'removed mcp docs',
                'removed skill release-notes',
                'removed agent reviewer',
                'restored plugin prompt-stash',
              ],
            )
            assert.deepStrictEqual(yield* agentsOf, [])
            assert.deepStrictEqual(
              (yield* kernel.invoke(skillsList, {})).filter(skill => skill.pack !== 'notrecode'),
              [],
            )
            assert.deepStrictEqual(yield* kernel.invoke(triggersList, {}), [])
            assert.deepStrictEqual(yield* kernel.invoke(mcpServersConfig, {}), [])
            assert.strictEqual((yield* kernel.invoke(pluginsInfo, { id: 'prompt-stash' })).status, 'disabled', 'prompt-stash is back off')
            assert.isUndefined(
              (yield* kernel.invoke(packsList, {})).find(pack => pack.name === 'team'),
              'the record is gone',
            )
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    // Two runtime boots, several generations and SQLite stores on two homes.
    10_000,
  )

  it.live(
    'a Claude Code plugin folder maps commands, agents, skills, MCP servers and hooks, and reports what has no equivalent',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const fs = yield* FileSystem.FileSystem
        const folder = path.join(fixtures(path), 'plugins', 'review-kit')
        yield* session({
          home: dirs.home,
          profile,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const plan = yield* kernel.invoke(packsPreview, { source: folder })
            assert.strictEqual(plan.origin, 'claude-code')
            assert.strictEqual(plan.pack, 'review-kit')
            assert.strictEqual(plan.version, '1.2.0')
            assert.deepStrictEqual(actions(plan), [
              'add files review-kit',
              'change plugin prompt-stash',
              'change plugin external-hooks',
              'add agent reviewer',
              'add agent scribe',
              'add skill release-notes',
              'add mcp linter',
              'add mcp docs',
              'add trigger pack.review-kit.review-kit-posttooluse-hook-1-fs-edit',
              'add trigger pack.review-kit.review-kit-posttooluse-hook-1-fs-write',
              'add trigger pack.review-kit.review-kit-stop-hook-1',
              'add prompt /git:summary — Summarize recent commits',
              'add prompt /review — Review the current diff',
            ])
            assert.deepStrictEqual(
              plan.unmapped.map(each => each.part),
              [
                '.claude-plugin/plugin.json userConfig',
                'commands/review.md allowed-tools',
                'agents/reviewer.md tools: WebFetch',
                'agents/reviewer.md model: sonnet',
                'skills/release-notes/logo.png',
                '.mcp.json linter API_KEY',
                '.mcp.json docs Authorization',
                '.mcp.json events',
                'hooks/hooks.json SessionStart',
              ],
            )
            // PreToolUse has no trigger equivalent: it runs unmodified through external-hooks once a person approves it.
            assert.isTrue(plan.warnings.some(warning => warning.includes('external-hooks plugin') && warning.includes('notre hooks approve')))
            assert.include(plan.unmapped.find(each => each.part.endsWith('API_KEY'))?.reason ?? '', 'literal credential')
            assert.isTrue(plan.warnings.some(warning => warning.includes('disabled triggers')))

            const result = yield* kernel.invoke(packsInstall, { source: folder, confirm: true })
            assert.strictEqual(result.unmapped.length, 9)
            const filesRoot = path.join(dirs.home, 'packs', 'files', 'review-kit')
            assert.isTrue(yield* fs.exists(path.join(filesRoot, 'scripts', 'lint.sh')), 'the plugin folder is copied for ${CLAUDE_PLUGIN_ROOT}')
            const agents = yield* agentsOf
            assert.deepStrictEqual(agents, [
              {
                id: 'reviewer',
                description: 'Reviews diffs for bugs and missing tests.',
                model: 'opencode-go/deepseek-v4.1-flash',
                systemPrompt: 'You are a careful code reviewer. Report bugs with file and line, then missing tests.',
                tools: ['fs.read', 'fs.grep', 'fs.glob', 'shell.run', 'mcp.linter.lint'],
              },
              {
                id: 'scribe',
                description: 'Writes release notes.',
                model: 'anthropic/claude-haiku-4-5',
                systemPrompt: 'Write concise release notes from the diff.',
              },
            ])
            assert.deepStrictEqual((yield* kernel.invoke(skillsGet, { name: 'release-notes' })).files, ['SKILL.md', 'templates/entry.md'])
            const servers = (yield* kernel.invoke(mcpServersConfig, {})).map(each => each.server)
            assert.deepStrictEqual(
              servers.find(server => server.name === 'linter'),
              {
                name: 'linter',
                transport: {
                  _tag: 'Stdio',
                  command: path.join(filesRoot, 'scripts', 'lint-server.sh'),
                  args: ['--stdio'],
                  env: { LINT_TOKEN: 'secret:LINT_TOKEN', LOG_LEVEL: 'info' },
                },
              },
            )
            const lint = yield* kernel.invoke(triggersGet, { id: 'pack.review-kit.review-kit-posttooluse-hook-1-fs-edit' })
            assert.deepInclude(lint, { enabled: false, source: { type: 'operation', config: { operation: 'fs.edit', outcome: 'succeeded' } } })
            assert.deepStrictEqual(lint.action, {
              _tag: 'Invoke',
              operation: 'shell.run',
              input: { command: path.join(filesRoot, 'scripts', 'lint.sh'), timeoutMs: 20_000 },
            })
            assert.deepInclude((yield* kernel.invoke(triggersGet, { id: 'pack.review-kit.review-kit-stop-hook-1' })).source, {
              type: 'run',
              config: { kind: 'agent.turn' },
            })
            assert.deepStrictEqual((yield* kernel.invoke(promptsList, {})).prompts.map(prompt => prompt.text).sort(), [
              'Review the current diff with focus on $ARGUMENTS. List bugs first, then style.',
              'Summarize the last ten commits in three bullet points.',
            ])

            yield* kernel.invoke(packsRemove, { name: 'review-kit', confirm: true })
            assert.isFalse(yield* fs.exists(filesRoot))
            assert.deepStrictEqual(yield* agentsOf, [])
            assert.deepStrictEqual(yield* kernel.invoke(triggersList, {}), [])
            assert.deepStrictEqual(yield* kernel.invoke(mcpServersConfig, {}), [])
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    // Connecting the two MCP servers fails (nothing listens), each through a spawn or a refused socket.
    10_000,
  )

  it.live('a marketplace entry is read from the marketplace, and a marketplace with several plugins asks which one', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const path = yield* Path.Path
      yield* session({
        home: dirs.home,
        profile,
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          const ambiguous = yield* Effect.flip(kernel.invoke(packsPreview, { source: fixtures(path) }))
          assert.include(ambiguous.message, 'lists 2 plugins')
          assert.include(ambiguous.hint, 'review-kit, elsewhere')
          const plan = yield* kernel.invoke(packsPreview, { source: fixtures(path), plugin: 'review-kit' })
          assert.strictEqual(plan.source, 'fixture-market/review-kit')
          assert.strictEqual(plan.pack, 'review-kit')
        }),
      })
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live(
    'update diffs against the installation: changed, added and dropped items; remove after update restores what was there before',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const first: PackDocument = {
          format: 'notrecode.pack',
          schema: 2,
          name: 'ops',
          description: 'Ops.',
          version: '1.0.0',
          agents: [{ id: 'oncall', systemPrompt: 'Watch the pager.' }],
          triggers: [trigger],
        }
        const second: PackDocument = {
          ...first,
          version: '2.0.0',
          agents: [{ id: 'oncall', systemPrompt: 'Watch the pager and the dashboards.' }],
          triggers: [],
          skills: [{ name: 'runbook', files: { 'SKILL.md': 'Follow the runbook.\n' } }],
        }
        yield* session({
          home: dirs.home,
          profile,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            // An agent the user had before: the pack replaces it, and removing the pack brings it back.
            yield* kernel.invoke(pluginsConfigure, { id: 'agent-loop', config: { agents: [{ id: 'oncall', systemPrompt: 'Mine.' }] } })
            yield* kernel.invoke(packsInstall, { pack: first, confirm: true })
            const plan = yield* kernel.invoke(packsPreview, { pack: second })
            assert.deepStrictEqual(actions(plan), ['change agent oncall', 'add skill runbook', 'remove trigger pack.ops.nightly-digest'])
            const updated = yield* kernel.invoke(packsUpdate, { name: 'ops', pack: second, confirm: true })
            assert.deepStrictEqual(actions(updated), actions(plan))
            assert.deepStrictEqual(yield* agentsOf, [
              { id: 'oncall', systemPrompt: 'Watch the pager and the dashboards.', model: 'opencode-go/deepseek-v4.1-flash' },
            ])
            assert.deepStrictEqual(yield* kernel.invoke(triggersList, {}), [])
            assert.strictEqual((yield* kernel.invoke(packsList, {})).find(pack => pack.name === 'ops')?.version, '2.0.0')
            // Without a new document, update reads the recorded one again: nothing changes.
            const same = yield* kernel.invoke(packsUpdate, { name: 'ops', confirm: true })
            assert.deepStrictEqual(
              same.items.filter(item => item.action !== 'unchanged'),
              [],
            )
            yield* kernel.invoke(packsRemove, { name: 'ops', confirm: true })
            assert.deepStrictEqual(yield* agentsOf, [{ id: 'oncall', systemPrompt: 'Mine.', model: 'opencode-go/deepseek-v4.1-flash' }])
            assert.deepStrictEqual(
              (yield* kernel.invoke(skillsList, {})).filter(skill => skill.pack !== 'notrecode'),
              [],
            )
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    // One boot and five generations.
    6_000,
  )

  it.live('an unknown pack schema fails as a whole; a failed item puts back what the install already applied', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session({
        home: dirs.home,
        profile,
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          const unknown = yield* Effect.flip(
            kernel.invokeEncoded('packs.preview', { pack: { format: 'notrecode.pack', schema: 3, name: 'future', description: 'x', plugins: [] } }),
          )
          assert.include(JSON.stringify(unknown), 'schema')
          const broken: PackDocument = {
            format: 'notrecode.pack',
            schema: 2,
            name: 'broken',
            description: 'A valid agent, then a trigger whose source config is wrong.',
            agents: [{ id: 'helper', systemPrompt: 'Help.' }],
            triggers: [{ name: 'bad', source: { type: 'cron', config: { expression: 'not a cron' } }, action: trigger.action }],
          }
          const failure = yield* Effect.flip(kernel.invoke(packsInstall, { pack: broken, confirm: true }))
          assert.include(failure.message, 'triggers.create failed')
          assert.deepStrictEqual(yield* agentsOf, [], 'the agent the install had added is gone again')
          assert.isTrue(Option.isNone(Option.fromNullishOr((yield* kernel.invoke(packsList, {})).find(pack => pack.name === 'broken'))))
        }),
      })
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live.skipIf(!realPlugins.present)('real Claude Code plugins: agents, skills and MCP map; session hooks and host-loaded hook modules are reported', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session({
        home: dirs.home,
        profile,
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          const gateway = yield* kernel.invoke(packsPreview, { source: realPlugins.joelclaw })
          assert.deepStrictEqual(
            gateway.items.filter(item => item.kind !== 'files').map(item => `${item.action} ${item.kind} ${item.id}`),
            ['change plugin external-hooks', 'add agent joelclaw-gateway', 'add mcp gateway'],
          )
          assert.includeMembers(
            gateway.unmapped.map(each => each.part),
            ['hooks/hooks.json PostCompact (manual|auto)', 'agents/joelclaw-gateway.md model: sonnet'],
          )
          assert.isTrue(
            gateway.items.some(item => item.kind === 'files'),
            'its MCP server runs ${CLAUDE_PLUGIN_ROOT}/server/index.mjs',
          )

          const team = yield* kernel.invoke(packsPreview, { source: realPlugins.paperclip })
          assert.deepStrictEqual(
            team.items.map(item => `${item.action} ${item.kind} ${item.id}`),
            ['add skill delegate-work', 'add skill follow-up-results', 'add skill review-my-team', 'add mcp paperclip'],
          )
          assert.deepStrictEqual(team.unmapped, [])

          const guard = yield* kernel.invoke(packsPreview, { source: realPlugins.privacy })
          assert.deepStrictEqual(guard.items, [])
          assert.deepStrictEqual(
            guard.unmapped.map(each => each.part),
            ['.claude-plugin/plugin.json userConfig', 'hooks/hooks.json'],
          )
          assert.include(guard.unmapped[1]?.hint ?? '', 'notrecode plugin')
        }),
      })
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
