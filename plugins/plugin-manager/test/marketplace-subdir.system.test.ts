import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { AgentLoopSettings } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { builtin } from '@notrecode/runtime'
import { Effect, FileSystem, Path } from 'effect'
import { type PackPlan, packsPreview } from '../src/contracts.ts'
import { Sources } from '../src/sources.ts'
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

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  Sources.runCommand({
    command: 'git',
    args: ['-c', 'user.name=notrecode', '-c', 'user.email=notrecode@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    cwd,
    hint: 'git is required for this test',
  })

const actions = (plan: { readonly items: PackPlan['items'] }) => plan.items.map(item => `${item.action} ${item.kind} ${item.id}`)

/** A Claude Code plugin in a repository subdirectory: one command, one agent and one skill. */
const writePlugin = (options: { readonly directory: string; readonly version?: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const write = (file: string, text: string) =>
      Effect.gen(function* () {
        yield* fs.makeDirectory(path.dirname(path.join(options.directory, file)), { recursive: true })
        yield* fs.writeFileString(path.join(options.directory, file), text)
      })
    // `JSON.stringify` drops an undefined `version`, so a plugin.json without one is written without the key.
    const manifest = { name: 'review-kit', description: 'Review helpers, kept in a repository subdirectory.', version: options.version }
    yield* write('.claude-plugin/plugin.json', JSON.stringify(manifest, null, 2))
    // The mapped command runs a file from the plugin folder, so the folder is copied on install.
    yield* write('.mcp.json', JSON.stringify({ linter: { command: '${CLAUDE_PLUGIN_ROOT}/scripts/lint.sh' } }, null, 2))
    yield* write('scripts/lint.sh', '#!/bin/sh\necho lint\n')
    yield* write('commands/review.md', '---\ndescription: Review the current diff\n---\n\nReview the current diff.\n')
    yield* write('agents/reviewer.md', '---\nname: Reviewer\ndescription: Reviews diffs for bugs and missing tests.\n---\n\nReport bugs with file and line.\n')
    yield* write('skills/release-notes/SKILL.md', '---\nname: release-notes\ndescription: Writes a release-notes entry.\n---\n\nWrite one entry.\n')
  })

describe('plugin manager, marketplace git-subdir entries', () => {
  it.live(
    'previews the plugin a marketplace points at in a git subdirectory, at the version the entry names',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const fs = yield* FileSystem.FileSystem
        // One repository holds the marketplace at its root and the plugin below `packs/`, as a monorepo does.
        const repository = path.join(dirs.sources, 'market-repo')
        yield* writePlugin({ directory: path.join(repository, 'packs', 'review-kit'), version: '1.2.0' })
        yield* fs.makeDirectory(path.join(repository, '.claude-plugin'), { recursive: true })
        yield* fs.writeFileString(
          path.join(repository, '.claude-plugin', 'marketplace.json'),
          JSON.stringify(
            {
              name: 'dogfood-market',
              owner: { name: 'notrecode tests' },
              plugins: [
                {
                  name: 'review-kit',
                  source: { source: 'git-subdir', url: repository, path: 'packs/review-kit', ref: 'main' },
                  // The marketplace entry is where a person picks a version: it wins over plugin.json.
                  version: '2.1.0',
                  description: 'Review helpers.',
                },
              ],
            },
            null,
            2,
          ),
        )
        yield* git(repository, 'init', '--quiet', '--initial-branch=main')
        yield* git(repository, 'add', '.')
        yield* git(repository, 'commit', '--quiet', '-m', 'the marketplace and its one plugin')

        const plan = yield* session({
          home: dirs.home,
          profile,
          use: Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(packsPreview, { source: repository, plugin: 'review-kit' })),
        })

        assert.strictEqual(plan.origin, 'claude-code')
        assert.strictEqual(plan.pack, 'review-kit')
        assert.strictEqual(plan.version, '2.1.0', 'the marketplace entry names the version a person installs')
        assert.include(plan.source ?? '', 'dogfood-market/review-kit')
        // The plan names where it came from: the repository at the ref the entry pins, and the subdirectory.
        assert.include(plan.source ?? '', `${repository}#main (packs/review-kit)`)
        // The plugin below the subdirectory contributes what its files map to.
        assert.includeMembers(actions(plan), [
          'add files review-kit',
          'change plugin prompt-stash',
          'add mcp linter',
          'add agent reviewer',
          'add skill release-notes',
          'add prompt /review — Review the current diff',
        ])

        // A second preview of the same source is the same plan: nothing else is read, nothing is written.
        const again = yield* session({
          home: path.join(dirs.root, 'home-2'),
          profile,
          use: Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(packsPreview, { source: repository, plugin: 'review-kit' })),
        })
        assert.deepStrictEqual(actions(again).sort(), actions(plan).sort())
        assert.strictEqual(again.version, '2.1.0')
      }).pipe(Effect.provide(NodeServices.layer)),
    // Two clones, two runtime boots and a git clone of a local repository per preview.
    20_000,
  )
})
