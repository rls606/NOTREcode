import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { distributionBuiltins } from '../../../packages/runtime/src/builtins.ts'
import { pluginLoaders } from '../../../packages/runtime/src/plugin-loaders.gen.ts'
import { distributionProfile, UserProfileFile } from '../../../packages/runtime/src/config.ts'
import { readDistribution, surfaceNames } from '../distribution.ts'
import { CompositionImports, type ImportKind, type PluginPackage } from '../imports.ts'
import { CompositionWorkspace } from '../workspace.ts'

/** The distribution's built-in entries, the runtime's and those its plugin packages carry. */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))

/**
 * The distribution's shipped plugin packages as written, so a name listed twice shows. Its surfaces (the core, the
 * default profile) are profile documents `readDistribution` reads.
 */
const DistributionFile = Schema.Struct({
  format: Schema.Literal('notrecode.distribution'),
  version: Schema.Literal(1),
  packages: Schema.Array(Schema.String),
})

/** One package manifest of the workspace, as this check needs it: the name its imports and declarations are written with. */
const WorkspaceManifest = Schema.fromJsonString(Schema.Struct({ name: Schema.String }))

/**
 * Every package the workspace holds — `apps/*`, `packages/*` and `plugins/*` — by manifest name. A distribution names its
 * core from this set, and libaries of it (`@notrecode/cli-plugin`) are as legitimate a core entry as a plugin.
 */
const workspacePackageNames = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const names: Array<string> = []
    for (const group of ['apps', 'packages', 'plugins']) {
      for (const directory of yield* fs.readDirectory(path.join(root, group))) {
        const file = path.join(root, group, directory, 'package.json')
        if (!(yield* fs.exists(file))) continue
        names.push((yield* fs.readFileString(file).pipe(Effect.flatMap(Schema.decodeUnknownEffect(WorkspaceManifest)))).name)
      }
    }

    return new Set(names)
  })

const plugin = (directory: string, name: string): PluginPackage => ({ directory, name })

/** Two plugins and one test kit: enough for every kind, and no workspace read in the fixture tests. */
const context = {
  plugins: [plugin('plugins/threads', '@notrecode/threads'), plugin('plugins/drop', '@notrecode/drop')],
  testKits: new Set(['@notrecode/kernel-test']),
}

/** The kinds of one fixture file, one per line, so the fixture reads like the table it asserts. */
const kindsOf = (text: string): ReadonlyArray<ImportKind> =>
  CompositionImports.classified({ file: { path: 'apps/cli/src/fixture.ts', text }, context }).map(entry => entry.kind)

/**
 * The plugin sets `packages/runtime/distribution.json` carried inline before each surface became its own profile
 * document. Moving them must not change what any surface boots or ships.
 */
const inlineSets = {
  core: 'agent-loop checkpoints cli-repl config federation inbox memory plugin-manager processes tui web-auth',
  bootstrap: 'config doctor mcp plugin-manager toolchain',
  offline:
    'agent-loop cli-repl decisions health inbox instructions leftovers memory models paired-servers processes runs terminal threads tools-core tracing ui-kit usage web-app web-auth web-preferences',
}

/** The default profile's built-in switches as they were, in order; `:off` marks one it names but turns off. */
const inlineDefaultBuiltins =
  'threads runs inbox notification-routing mcp usage decisions tracing health budgets triggers delegation goals decide plans handoff host-open project-scripts host-monitor branch-map guards advisor reviews code-viewer pairing relay replay carrier-lan carrier-iroh backlog best-of evals workflows swarm agent-browser device-cockpit browser-use browser-cdp integration-queue agent-mail thread-notify thread-titles title-local:off vision:off bubblify:off workstream workstream-github pull-requests-github approved-command:off fleet:off compute:off compute-local:off compute-ssh:off compute-hetzner:off compute-microvm:off federation:off task-collab skills skill-bench prompt-stash whiteboard ui-kit assist launcher web-tools artifacts share-links shared-work portals team chat-bridge chat-discord chat-slack backup doctor toolchain secrets secret-stores secret-vaults secret-sharing pr-steward pr-cockpit:off pr-cockpit-github:off pools federation-discovery drafts shared-panels spaces members presence:off participants server-clients ui-host docklayout webmcp tui-mcp web web-app paired-servers web-auth notification-os invites multiplayer:off drop tweet-context fabric cloud-sessions compositions external-hooks policies references agent-plan project-checks self-improve agent-presets agents agent-toolkit timestamps diagrams notreui fork-sync inspect annotations acp cli-chat cli-headless cli-repl comments keep-awake texts projects starters side-chat leftovers activity catch-up themes tailscale tunnel:off disk models:off tools:off instructions:off memory:off checkpoints:off processes:off processes-supervisor:off terminal:off codex-resets:off code-intel:off agent-loop:off codemode watchtower:off sessions:off ai-accounts:off agent-runtimes:off workspace:off'

const packagesOf = (names: string) => names.split(' ').map(name => `@notrecode/${name}`)

// What the sources import is judged over the one reading of the tree: tooling/tree-rules/composition-verdicts.ts.
describe('composition boundary', () => {
  it('classifies a type clause, a contract subpath, a plugin entry, a test kit and a built-in registry', () => {
    const text = [
      "import { a } from '@notrecode/threads'",
      "import type { B } from '@notrecode/threads'",
      "import { type C } from '@notrecode/threads/contracts'",
      "import { D } from '@notrecode/threads/contracts'",
      "import { E } from '@notrecode/drop/settings'",
      "import type { F } from '@notrecode/drop'",
      "import { G } from '@notrecode/plugin-manager/builtin'",
      "import { H } from '@notrecode/kernel-test'",
      "export { I } from '@notrecode/threads'",
      "export type { J } from '@notrecode/threads/contracts'",
      "const k = await import('@notrecode/threads')",
      "import { l } from '@notrecode/kernel'",
    ].join('\n')
    assert.deepStrictEqual(kindsOf(text), [
      'runtime',
      'type-only',
      'type-only',
      'contract',
      'contract',
      'type-only',
      'built-in registry',
      'test-kit',
      'runtime',
      'type-only',
      'runtime',
      'contract',
    ])
  })

  it('reads a dynamic import, and neither a comment nor a plain string', () => {
    const text = [
      "// import { a } from '@notrecode/threads'",
      "const b = '@notrecode/threads/cli/threads'",
      "const c = await import('@notrecode/threads/cli/threads')",
    ].join('\n')
    const found = CompositionImports.of({ path: 'apps/cli/src/fixture.ts', text })
    assert.deepStrictEqual(
      found.map(entry => `${entry.line}:${entry.specifier}:${entry.dynamic}`),
      ['3:@notrecode/threads/cli/threads:true'],
    )
  })

  it('reports only a plugin’s runtime code as a crossing, and an exact specifier or a whole file reviews it', () => {
    const text = [
      "import { a } from '@notrecode/threads/contracts'",
      "import { b } from '@notrecode/threads'",
      "const c = await import('@notrecode/threads')",
    ].join('\n')
    const crossings = CompositionImports.cross({ files: [{ path: 'apps/cli/src/fixture.ts', text }], context })
    assert.deepStrictEqual(crossings.map(CompositionImports.describe), [
      'apps/cli/src/fixture.ts:2 imports @notrecode/threads (plugins/threads runtime code)',
      'apps/cli/src/fixture.ts:3 imports @notrecode/threads (plugins/threads runtime code, dynamically)',
    ])
    assert.isFalse(CompositionImports.allowed(crossings[0]!, []))
    assert.isTrue(
      CompositionImports.allowed(crossings[0]!, [{ file: 'apps/cli/src/fixture.ts', specifier: '@notrecode/threads', reason: 'fixture' }]),
      'an exact pair matches',
    )
    assert.isTrue(
      CompositionImports.allowed(crossings[0]!, [{ file: 'apps/cli/src/fixture.ts', reason: 'fixture' }]),
      'a file entry covers every specifier it writes',
    )
    assert.isFalse(
      CompositionImports.allowed(crossings[1]!, [{ file: 'apps/cli/src/other.ts', specifier: '@notrecode/threads', reason: 'fixture' }]),
      'another file does not gain the same import',
    )
  })

  // reason: reads the workspace manifests and imports the runtime's registry (every built-in entry module) once
  it.effect(
    'the distribution names the shipped plugin packages, and the registry reads its built-in set from its default profile',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = path.resolve(yield* path.fromFileUrl(new URL('../../../', import.meta.url)))
        const allow = yield* CompositionWorkspace.allowlist(root)
        const context = yield* CompositionWorkspace.context(root)
        const distribution = yield* fs
          .readFileString(path.join(root, allow.manifest))
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(DistributionFile))))
        const surfaces = yield* readDistribution({ root })
        // The defaults a distribution ships are a profile: the same document a person writes, not a format of our own.
        const profile = yield* Schema.decodeUnknownEffect(UserProfileFile)(surfaces.profile)
        const ids = Object.keys(profile.config?.plugins?.builtin ?? {})
        assert.isAbove(ids.length, 40, 'the default profile names the built-in set the release ships')
        assert.strictEqual(new Set(ids).size, ids.length, 'a built-in id appears once')
        // The registry reads that profile: the same ids and no entry the profile does not name. `requires` orders them.
        assert.deepStrictEqual(builtinPlugins.map(entry => entry.id).toSorted(), ids.toSorted())
        // The plugin packages a build ships: a minimal list of names, each a plugin of this workspace, none twice.
        const plugins = new Set(context.plugins.map(plugin => plugin.name))
        assert.isAbove(distribution.packages.length, 40, 'the distribution lists the plugin packages a release ships')
        assert.strictEqual(new Set(distribution.packages).size, distribution.packages.length, 'a package appears once')
        assert.deepStrictEqual(
          distribution.packages.filter(name => !plugins.has(name)),
          [],
          'every shipped package is a workspace plugin',
        )
        // The core: the plugin packages the `notre` core still names itself (`packages/runtime/profiles/core.json`). It is
        // required and non-empty, each name is a package this workspace holds, and a plugin among them is one the release ships —
        // otherwise the client would name a package the distribution does not install.
        const workspace = yield* workspacePackageNames(root)
        assert.isNotEmpty(surfaces.core, 'a release that names no core ships a client whose own boot cannot run')
        assert.strictEqual(new Set(surfaces.core).size, surfaces.core.length, 'a core package appears once')
        assert.deepStrictEqual(
          surfaces.core.filter(name => !workspace.has(name)),
          [],
          'the core names packages this workspace holds',
        )
        assert.deepStrictEqual(
          surfaces.core.filter(name => plugins.has(name) && !distribution.packages.includes(name)),
          [],
          'a plugin the core names is one the distribution ships',
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )

  // reason: imports the generated loader table once
  it.effect(
    'the generated loader table names only packages the distribution ships',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = path.resolve(yield* path.fromFileUrl(new URL('../../../', import.meta.url)))
        const allow = yield* CompositionWorkspace.allowlist(root)
        // The table is generated from that manifest: it can only name a package the distribution ships.
        const distribution = yield* fs
          .readFileString(path.join(root, allow.manifest))
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(DistributionFile))))
        const listed = Object.keys(pluginLoaders)
        assert.isAbove(listed.length, 0, 'the core loads the built-in plugins by name')
        assert.deepStrictEqual(
          listed.filter(name => !distribution.packages.includes(name)),
          [],
          'a package the distribution does not ship cannot be in the loader table',
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )
})

describe('one profile document per surface', () => {
  // reason: reads the distribution and its four profile documents once
  it.effect(
    'each surface keeps the plugin set the distribution carried inline',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const root = path.resolve(yield* path.fromFileUrl(new URL('../../../', import.meta.url)))
        const distribution = yield* readDistribution({ root })
        assert.deepStrictEqual(distribution.core, packagesOf(inlineSets.core))
        assert.deepStrictEqual(distribution.bootstrap, packagesOf(inlineSets.bootstrap))
        assert.deepStrictEqual(distribution.offline, packagesOf(inlineSets.offline))
        assert.deepStrictEqual(
          distribution.surfaces.get('minimal-distribution'),
          [...new Set([...distribution.core, ...distribution.bootstrap])].sort(),
          'minimal-distribution is core ∪ bootstrap',
        )
        const profile = yield* Schema.decodeUnknownEffect(UserProfileFile)(distribution.profile)
        const builtins = Object.entries(profile.config?.plugins?.builtin ?? {})
        assert.strictEqual(builtins.map(([id, entry]) => (entry.enabled === false ? `${id}:off` : id)).join(' '), inlineDefaultBuiltins)
        assert.deepStrictEqual(distributionProfile.document, profile, 'the runtime boots the default profile the distribution points at')
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.effect('each surface profile is a profile document the loader reads on its own', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = path.resolve(yield* path.fromFileUrl(new URL('../../../', import.meta.url)))
      for (const surface of surfaceNames) {
        const file = path.join(root, 'packages/runtime/profiles', `${surface === 'default' ? 'standard' : surface}.json`)
        const document = yield* fs.readFileString(file).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(UserProfileFile))))
        assert.strictEqual(`${document.name}.json`, path.basename(file), 'a profile document is named after its file')
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
