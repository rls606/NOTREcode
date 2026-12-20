import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { CommandSpec } from 'effect/cli'
import { ConfigProvider, Effect, FileSystem, Layer, Option, Path, Schema, Stdio } from 'effect'
import { commandTable } from '../src/command-table.ts'
import { cliTree } from '../src/cli.ts'
import { builtinOperations } from '../src/exposed/builtin-operations.gen.ts'
import { generatedFor, needsCurrent } from '../src/exposed/load.ts'
import type { ExposedOperation } from '../src/exposed/manifest.ts'
import { ContentHash } from '@notrecode/kernel/hash'
import { exposedPlan } from '../src/exposed/plan.ts'
import { bufferedOutput } from '../src/output.ts'
import { generatedInput } from '../src/exposed/call.ts'
import { fieldsOf } from '@notrecode/runtime-contracts/schema-fields'
import { type CliResult, recordOutput, runCliIn, runMainIn, scratch, type Scratch } from './harness.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

const exposed = (operation: string, inputSchema: Schema.Json, extra: Partial<ExposedOperation> = {}): ExposedOperation => ({
  operation,
  kind: 'mutation',
  description: `${operation} does it.`,
  readOnly: false,
  destructive: false,
  inputSchema,
  ...extra,
})

describe('input schema → flags', () => {
  it('scalars, enums, nullable, repeated arrays, dotted nested objects, JSON for the rest, and the confirm opt-in', () => {
    const fields = fieldsOf({
      type: 'object',
      required: ['title', 'confirm'],
      properties: {
        title: { type: 'string', description: 'The title.' },
        limit: { type: 'integer', minimum: 1, maximum: 500 },
        ratio: { type: 'number' },
        archived: { type: 'boolean' },
        order: { type: 'string', enum: ['asc', 'desc'] },
        mode: { anyOf: [{ $ref: '#/$defs/Mode' }, { type: 'null' }] },
        tags: { type: 'array', items: { type: 'string' } },
        scope: {
          type: 'object',
          required: ['operations'],
          properties: { operations: { type: 'array', items: { type: 'string' } }, maxCalls: { type: 'integer' } },
        },
        action: {
          anyOf: [
            { type: 'object', properties: { _tag: { type: 'string', enum: ['Wake'] } } },
            { type: 'object', properties: { _tag: { type: 'string', enum: ['Run'] } } },
          ],
        },
        confirm: { type: 'boolean', enum: [true] },
      },
      $defs: { Mode: { type: 'string', enum: ['ask', 'auto'] } },
    })
    const byFlag = new Map(fields.map(field => [field.flag, field]))
    assert.deepStrictEqual(
      fields.map(field => field.flag),
      ['title', 'limit', 'ratio', 'archived', 'order', 'mode', 'tags', 'scope.operations', 'scope.max-calls', 'action', 'confirm'],
    )
    assert.include(byFlag.get('title'), { type: 'string', required: true, description: 'The title.' })
    assert.include(byFlag.get('limit'), { type: 'integer', required: false, description: '(1–500)' })
    assert.strictEqual(byFlag.get('ratio')?.type, 'number')
    assert.strictEqual(byFlag.get('archived')?.type, 'boolean')
    assert.deepStrictEqual(byFlag.get('order')?.choices, ['asc', 'desc'])
    assert.deepStrictEqual(byFlag.get('mode')?.choices, ['ask', 'auto'])
    assert.include(byFlag.get('tags'), { type: 'string', repeated: true })
    assert.deepStrictEqual(byFlag.get('scope.operations')?.key, ['scope', 'operations'])
    // A child is required only when its parent is.
    assert.isFalse(byFlag.get('scope.operations')?.required)
    assert.strictEqual(byFlag.get('action')?.type, 'json')
    assert.isTrue(byFlag.get('confirm')?.confirm)
  })

  it('a non-object input yields no flags (the whole value goes through --input)', () => {
    assert.deepStrictEqual(fieldsOf({ type: 'string' }), [])
    assert.deepStrictEqual(fieldsOf('nope'), [])
  })

  it('an array positional keeps its own words: there is no flag to repeat (`config search` takes words)', () => {
    const schema = { type: 'object', properties: { words: { type: 'array', items: { type: 'string' }, description: 'Words to find.' } } }
    assert.include(fieldsOf(schema, 'argument')[0], { repeated: true, description: 'Words to find.' })
    // A flag keeps the sentence: a reader types the flag once per value.
    assert.include(fieldsOf(schema)[0], { repeated: true, description: 'Words to find. Repeat the flag for each value.' })
  })
})

describe('planning commands from exposure', () => {
  const operations = [
    exposed('notes.add', { type: 'object', properties: { text: { type: 'string' }, json: { type: 'string' } }, required: ['text'] }),
    exposed('notes.list', { type: 'object', properties: {} }, { kind: 'query', readOnly: true }),
    exposed('notes.get', { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }),
    exposed('notes.tag', { type: 'object', properties: { noteId: { type: 'string' }, threadId: { type: 'string' } }, required: ['noteId'] }),
    exposed('notes.remove', {
      type: 'object',
      properties: { id: { type: 'string' }, confirm: { type: 'boolean', enum: [true] } },
      required: ['id', 'confirm'],
    }),
    exposed('threads.tail', { type: 'object', properties: {} }),
    exposed('wake.me', { type: 'object', properties: {} }),
    exposed('single', { type: 'object', properties: {} }),
  ]

  it('one command per exposed operation; a hand-written path or `replaces` overrides it explicitly', () => {
    const plan = exposedPlan.commands({ operations })
    assert.deepStrictEqual(
      plan.map(command => command.path.join(' ')),
      ['notes add', 'notes list', 'notes get', 'notes tag', 'notes remove'],
    )
    // `threads tail` is hand-written at the same path; `wake` replaces wake.me; `single` has no group.
    const custom = exposedPlan.commands({ operations, handWritten: { paths: new Set(['notes list']), replaces: new Set(['notes.get']) } })
    assert.deepStrictEqual(
      custom.map(command => command.path.join(' ')),
      ['notes add', 'notes tag', 'notes remove', 'threads tail', 'wake me'],
    )
  })

  describe('clash policy', () => {
    const empty = { type: 'object', properties: {} }
    const hot = (plugin: string) => ({ origin: { plugin, kind: 'hot' as const } })
    const paths = (operations: ReadonlyArray<ExposedOperation>) => exposedPlan.commands({ operations }).map(command => command.path.join(' '))
    const drops = (operations: ReadonlyArray<ExposedOperation>) =>
      exposedPlan.dropped({ operations }).map(each => [each.operation, each.path, each.alias, each.fallback] as const)

    it('1: a hand-written command at the path wins; the operation is overridden, not dropped', () => {
      const operations = [exposed('threads.tail', empty)]
      assert.deepStrictEqual(paths(operations), [])
      assert.deepStrictEqual(drops(operations), [])
      assert.deepStrictEqual(exposedPlan.overrides({ operations }), [{ operation: 'threads.tail', by: 'threads tail' }])
    })

    it('2: a primary path beats an alias, and two aliases on one path are both dropped', () => {
      const operations = [
        exposed('notes.list', empty),
        exposed('notes.find', empty, {
          cli: {
            aliases: [
              ['notes', 'list'],
              ['notes', 'seek'],
            ],
          },
        }),
        exposed('notes.search', empty, {
          cli: {
            aliases: [
              ['notes', 'seek'],
              ['threads', 'tail'],
            ],
          },
        }),
      ]
      const plan = new Map(exposedPlan.commands({ operations }).map(command => [command.exposed.operation, command]))
      assert.deepStrictEqual([...plan.keys()], ['notes.list', 'notes.find', 'notes.search'])
      assert.deepStrictEqual(plan.get('notes.find')?.aliases, [])
      assert.deepStrictEqual(plan.get('notes.search')?.aliases, [])
      assert.deepStrictEqual(drops(operations), [
        ['notes.find', 'notes list', true, 'notre notes find'],
        ['notes.find', 'notes seek', true, 'notre notes find'],
        ['notes.search', 'notes seek', true, 'notre notes search'],
        ['notes.search', 'threads tail', true, 'notre notes search'],
      ])
    })

    it('3: two primaries on one path: neither gets it, both run with notre tool <id>, and neither counts as overridden', () => {
      const operations = [
        exposed('notes.show', empty),
        exposed('acme.show', empty, { ...hot('acme'), cli: { path: ['acme', 'show'] } }),
        exposed('acme.display', empty, { ...hot('acme'), cli: { path: ['acme', 'show'] } }),
      ]
      assert.deepStrictEqual(paths(operations), ['notes show'])
      assert.deepStrictEqual(drops(operations), [
        ['acme.show', 'acme show', false, 'notre tool acme.show'],
        ['acme.display', 'acme show', false, 'notre tool acme.display'],
      ])
      assert.include(exposedPlan.dropped({ operations })[0]?.reason ?? '', 'acme.display')
      assert.deepStrictEqual(exposedPlan.overrides({ operations }), [])
    })

    it('4: a third-party plugin generates commands only under its own group, never a built-in group or a reserved word', () => {
      const operations = [
        exposed('acme.run', empty, hot('acme')),
        exposed('acme.steal', empty, { ...hot('acme'), cli: { path: ['threads', 'steal'] } }),
        exposed('acme.short', empty, { ...hot('acme'), cli: { path: ['acme', 'short'], aliases: [['short'], ['acme', 's']] } }),
        exposed('threads.extra', empty, hot('acme')),
        exposed('chat.extra', empty, hot('acme')),
        exposed('backlog.list', empty),
        exposed('backlog.more', empty, hot('acme')),
        // Built in: may name a top-level command outside its group.
        exposed('processes.list', empty, { origin: { plugin: 'processes', kind: 'builtin' }, cli: { path: ['plist'], aliases: [['pk']] } }),
        // Refused for leaving its group, so it never counts against the built-in `pk` alias.
        exposed('acme.peek', empty, { ...hot('acme'), cli: { aliases: [['pk']] } }),
      ]
      assert.deepStrictEqual(paths(operations), ['acme run', 'acme short', 'backlog list', 'plist', 'acme peek'])
      assert.deepStrictEqual(exposedPlan.commands({ operations }).find(command => command.path[0] === 'plist')?.aliases, [['pk']])
      const reasons = new Map(exposedPlan.dropped({ operations }).map(each => [`${each.operation} ${each.path}`, each]))
      assert.include(reasons.get('acme.steal threads steal')?.reason, 'own group `notre acme`')
      assert.include(reasons.get('acme.short short')?.reason, 'own group `notre acme`')
      assert.strictEqual(reasons.get('acme.short short')?.fallback, 'notre acme short')
      assert.include(reasons.get('threads.extra threads extra')?.reason, '`threads` is a built-in command name')
      assert.include(reasons.get('chat.extra chat extra')?.reason, '`chat` is a built-in command name')
      assert.include(reasons.get('backlog.more backlog more')?.reason, '`backlog` is a built-in command name')
      assert.strictEqual(reasons.get('threads.extra threads extra')?.plugin, 'acme')
      assert.strictEqual(reasons.get('threads.extra threads extra')?.fallback, 'notre tool threads.extra')
      assert.deepStrictEqual(exposedPlan.commands({ operations }).find(command => command.exposed.operation === 'acme.short')?.aliases, [['acme', 's']])
    })

    it('5: the parsed tree has one command per kept path, so help and completion never pick between clashing ones', () => {
      const operations = [exposed('notes.show', empty, { cli: { aliases: [['notes', 'peek']] } }), exposed('notes.peek', empty)]
      const cli = cliTree.make({ commands: exposedPlan.commands({ operations }) })
      const notes = Option.getOrUndefined(CommandSpec.resolve(cli, ['notre', 'notes']))
      assert.deepStrictEqual(notes?.subcommands.map(sub => sub.name).sort(), ['peek', 'show'])
      assert.include(Option.getOrUndefined(CommandSpec.resolve(cli, ['notre', 'notes', 'peek']))?.description ?? '', 'Calls notes.peek')
    })
  })

  it('planning one group keeps exactly the commands with a path or alias under it, as the whole plan does', () => {
    const empty = { type: 'object', properties: {} }
    const fixture = [
      ...operations,
      exposed('notes.find', empty, { cli: { aliases: [['tasks', 'find']] } }),
      exposed('backlog.list', empty),
      exposed('acme.show', empty, { origin: { plugin: 'acme', kind: 'hot' } }),
      exposed('acme.display', empty, { origin: { plugin: 'acme', kind: 'hot' }, cli: { path: ['acme', 'show'] } }),
      // Both primaries at `extra item` are dropped, so `jobs` keeps no alias of theirs.
      exposed('extra.item', empty, { cli: { aliases: [['jobs', 'item']] } }),
      exposed('other.item', empty, { cli: { path: ['extra', 'item'] } }),
      exposed('jobs.list', { type: 'object', properties: { threadId: { type: 'string' } }, required: ['threadId'] }),
      exposed('threads.list', empty),
    ]
    const whole = exposedPlan.commands({ operations: fixture })
    // The `cli.aliases` entries that are paths; a string entry is a one-letter shortcut instead.
    const words = new Set(
      fixture.flatMap(each => [
        (each.cli?.path ?? exposedPlan.pathOf(each.operation))[0] ?? '',
        ...(each.cli?.aliases ?? []).flatMap(alias => (typeof alias === 'string' ? [alias] : [alias[0] ?? ''])),
      ]),
    )
    for (const group of words) {
      const under = (path: ReadonlyArray<string>) => path[0] === group
      assert.deepStrictEqual(
        exposedPlan.commands({ operations: fixture, group }),
        whole.filter(command => under(command.path) || command.aliases.some(under)),
        group,
      )
    }
  })

  it("ops exposed names the hand-written command at an exposure's cli.path, not only at the id-derived path", () => {
    // `agents show` hand-written while agents.get is spelled `agents show`: the planner skips the operation, and the
    // report must name the command that took its place (it looked up `agents get` and found nothing).
    const renamed = exposed('agents.get', { type: 'object', properties: {} }, { cli: { path: ['agents', 'show'] } })
    const table = [{ path: 'agents show', summary: 'Show an agent.', target: { kind: 'operations' as const, operations: ['agents.get'] }, json: 'Agent' }]
    assert.deepStrictEqual(exposedPlan.overrides({ operations: [renamed], table }), [{ operation: 'agents.get', by: 'agents show' }])
    assert.deepStrictEqual(exposedPlan.overrides({ operations: [renamed], table: [] }), [])
  })

  it('global flag names are not shadowed, ids become the first argument and complete from the matching list', () => {
    const plan = new Map(exposedPlan.commands({ operations }).map(command => [command.exposed.operation, command]))
    assert.deepStrictEqual(
      plan.get('notes.add')?.fields.map(field => field.flag),
      ['text', 'json-value'],
    )
    assert.strictEqual(plan.get('notes.get')?.positional?.flag, 'id')
    assert.deepStrictEqual(plan.get('notes.get')?.idLists, { id: 'notes.list' })
    // `noteId` → `notes.list`; `threadId` would complete from `threads.list`, which is not exposed here.
    assert.deepStrictEqual(plan.get('notes.tag')?.idLists, { 'note-id': 'notes.list' })
    assert.isTrue(plan.get('notes.remove')?.destructive)
    assert.strictEqual(plan.get('notes.remove')?.confirmKey, 'confirm')
    assert.notInclude(plan.get('notes.remove')?.fields.map(field => field.flag) ?? [], 'confirm')
    assert.isFalse(plan.get('notes.remove')?.previewFirst)
  })

  it('an optional opt-in (hosting.export) is still filled by --yes, and the command previews first', () => {
    const [command] = exposedPlan.commands({
      operations: [
        exposed('hosting.export', {
          type: 'object',
          properties: { resource: { type: 'string' }, confirm: { type: 'boolean', enum: [true] } },
          required: ['resource'],
        }),
      ],
    })
    assert.strictEqual(command?.confirmKey, 'confirm')
    assert.isTrue(command?.previewFirst)
    assert.isTrue(command?.destructive)
    assert.deepStrictEqual(
      command?.fields.map(field => field.flag),
      ['resource'],
    )
  })

  it('the parsed tree holds every generated command next to the hand-written ones, and the table rows agree', () => {
    const plan = exposedPlan.commands({ operations: [...operations, exposed('tools.search', { type: 'object', properties: { query: { type: 'string' } } })] })
    const cli = cliTree.make({ commands: plan })
    for (const command of plan) {
      const spec = Option.getOrUndefined(CommandSpec.resolve(cli, ['notre', ...command.path]))
      assert.isDefined(spec, `notre ${command.path.join(' ')} parses`)
    }
    // `tools` is a hand-written group: its own `list` verb (the word people type for the page) comes first, then the
    // generated `tools search`, and `notre tools` still runs.
    const tools = Option.getOrUndefined(CommandSpec.resolve(cli, ['notre', 'tools']))
    assert.deepStrictEqual(
      tools?.subcommands.map(sub => sub.name),
      ['list', 'search'],
    )
    assert.deepStrictEqual(
      exposedPlan.entries(plan).map(entry => entry.path),
      plan.map(command => command.path.join(' ')),
    )
  })

  it('only completion and paths the hand-written tree does not know need a current manifest', () => {
    // `--help` reads the cached table instead: help never boots a runtime, so it never writes the installation home.
    assert.isFalse(needsCurrent(['--help']))
    assert.isFalse(needsCurrent(['threads', 'list', '--help']))
    assert.isTrue(needsCurrent(['__complete', '--', 'notes', '']))
    assert.isTrue(needsCurrent(['__complete', '--', '']))
    assert.isTrue(needsCurrent(['__complete', '--', 'notes', 'get', '']))
    // Completing a hand-written command's arguments or flags lists nothing generated: no boot.
    assert.isFalse(needsCurrent(['__complete', '--', 'threads', 'show', '']))
    assert.isFalse(needsCurrent(['__complete', '--', '-p', '--resume', 'ab']))
    assert.isTrue(needsCurrent(['notes', 'add', '--text', 'x']))
    assert.isTrue(needsCurrent(['--json', 'triggers', 'create']))
    assert.isFalse(needsCurrent(['threads', 'show', '--json']))
    assert.isFalse(needsCurrent(['status']))
    // A leaf command's positional is its argument, never a generated verb: `notre completions zsh` waited 12 min on a
    // starting server inside notre-update, booting a runtime to refresh a table it never reads.
    assert.isFalse(needsCurrent(['completions', 'zsh']))
    assert.isFalse(needsCurrent(['-p', 'hello']))
    assert.isFalse(needsCurrent(['fix the failing test']))
    assert.isFalse(needsCurrent([]))
  })

  it.effect('a hand-written command reads no manifest', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* fs.makeTempDirectoryScoped()
      const project = path.join(home, 'project')
      // Output: a generated argv may boot the runtime to refresh the manifest; these two never do.
      const env = Layer.merge(
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: home, NOTRECODE_HOME: home, NOTRECODE_PROJECT: project } })),
        (yield* bufferedOutput).layer,
      )
      // The file `exposedManifest` locates for this project (FNV-1a of the project path).
      const hash = ContentHash.short(project)
      const directory = path.join(home, 'cache', 'cli-commands')
      yield* fs.makeDirectory(directory, { recursive: true })
      // The format a build writes today: any other one reads as stale, and a stale manifest is refreshed or skipped.
      const manifest = { format: 10, key: 'x', generation: 'g', operations: [exposed('notes.add', { type: 'object', properties: {} })] }
      yield* fs.writeFileString(path.join(directory, `${hash}.json`), JSON.stringify(manifest))
      const handWritten = yield* generatedFor.args(['threads', 'show', 'x']).pipe(Effect.provide(env))
      assert.strictEqual(handWritten.commands.length, 0)
      // Completing an argument still reads the cached list as is (`idLists`); a generated path would boot to refresh it.
      const completing = yield* generatedFor.args(['__complete', '--', 'threads', 'show', '']).pipe(Effect.provide(env))
      assert.strictEqual(completing.commands.length, 1)
      // Help lists the same cached commands without refreshing them (a stale or missing manifest stays untouched).
      const helping = yield* generatedFor.args(['--help']).pipe(Effect.provide(env))
      assert.strictEqual(helping.commands.length, 1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it('the exposure names the command: path, unlisted aliases, renamed flags with aliases, ordered and variadic arguments', () => {
    const named = exposed(
      'reviews.get',
      {
        type: 'object',
        properties: {
          reviewId: { type: 'string' },
          includeRevoked: { type: 'boolean' },
          message: { type: 'string' },
          paths: { type: 'array', items: { type: 'string' } },
        },
        required: ['reviewId'],
      },
      {
        cli: {
          path: ['review', 'show'],
          aliases: [
            ['reviews', 'get'],
            ['threads', 'tail'],
          ],
          flags: { includeRevoked: 'all', message: { name: 'message', aliases: ['m'] } },
          positional: [{ field: 'reviewId', env: 'NOTRE_REVIEW_ID' }, 'paths', 'missing'],
        },
      },
    )
    const [command] = exposedPlan.commands({ operations: [named] })
    assert.deepStrictEqual(command?.path, ['review', 'show'])
    // An alias that a hand-written command holds is dropped: the hand-written command keeps it.
    assert.deepStrictEqual(command?.aliases, [['reviews', 'get']])
    assert.deepStrictEqual(
      command?.fields.map(field => field.flag),
      ['review-id', 'all', 'message', 'paths'],
    )
    assert.deepStrictEqual(command?.flagAliases, { message: ['m'] })
    // Unknown fields are skipped; the array field takes every remaining argument.
    assert.deepStrictEqual(
      command?.positionals.map(each => [each.field.flag, each.env, each.variadic]),
      [
        ['review-id', 'NOTRE_REVIEW_ID', false],
        ['paths', undefined, true],
      ],
    )
    const cli = cliTree.make({ commands: command === undefined ? [] : [command] })
    const shown = Option.getOrUndefined(CommandSpec.resolve(cli, ['notre', 'review', 'show']))
    assert.deepStrictEqual(shown?.flags.find(flag => flag.name === 'message')?.aliases, ['m'])
    // The alias parses to the same command, and stays out of help and completion.
    const group = Option.getOrUndefined(CommandSpec.resolve(cli, ['notre', 'reviews']))
    assert.isDefined(Option.getOrUndefined(CommandSpec.resolve(cli, ['notre', 'reviews', 'get'])))
    assert.isTrue(group?.subcommands.find(sub => sub.name === 'get')?.unlisted)
    // A one-word path is a top-level command (`notre ps` for processes.list).
    const [top] = exposedPlan.commands({ operations: [exposed('processes.list', { type: 'object', properties: {} }, { cli: { path: ['plist'] } })] })
    assert.deepStrictEqual(top?.path, ['plist'])
  })
})

/**
 * WO-1 (#11): `thread.pullRequest.open`, `thread.pullRequest.list` and `workspaces.forgeInspection` shipped with a
 * README, a feature entry and a VISION line but no exposure entry, so no channel reached them (golden rule 3). The
 * snapshot below is what `notre --help`, the MCP server, the agent tools and the web palette all read.
 */
describe('the pull request family reaches every channel', () => {
  const builtin = (operation: string) => {
    const found = builtinOperations.find(candidate => candidate.operation === operation)
    assert.isDefined(found, `${operation} is exposed on no channel: add its Tool entry beside the operation`)
    return found
  }

  it('offers thread.pullRequest.open as a destructive `notre workspaces pr open` taking --confirm', () => {
    const open = builtin('thread.pullRequest.open')
    assert.isFalse(open.readOnly)
    assert.isTrue(open.destructive, 'opening a pull request is visible to everyone with repository access')
    assert.deepStrictEqual(open.cli?.path, ['workspaces', 'pr', 'open'])
    assert.deepStrictEqual(
      fieldsOf(open.inputSchema)
        .filter(field => field.confirm)
        .map(field => field.flag),
      ['confirm'],
    )
  })

  it('offers thread.pullRequest.list and workspaces.forgeInspection as read-only commands', () => {
    const list = builtin('thread.pullRequest.list')
    assert.isTrue(list.readOnly)
    assert.isFalse(list.destructive)
    assert.deepStrictEqual(list.cli?.path, ['workspaces', 'pr', 'list'])
    const inspection = builtin('workspaces.forgeInspection')
    assert.isTrue(inspection.readOnly)
    assert.deepStrictEqual(inspection.cli?.path, ['workspaces', 'forge'])
  })

  it('parses each command, taking the thread as an argument that falls back to $NOTRE_THREAD_ID', () => {
    const operations = ['thread.pullRequest.open', 'thread.pullRequest.list', 'workspaces.forgeInspection'].map(builtin)
    const plan = new Map(exposedPlan.commands({ operations }).map(command => [command.path.join(' '), command] as const))
    const cli = cliTree.make({ commands: [...plan.values()] })
    for (const words of [
      ['workspaces', 'pr', 'open'],
      ['workspaces', 'pr', 'list'],
      ['workspaces', 'forge'],
    ]) {
      const command = plan.get(words.join(' '))
      assert.isDefined(command, `notre ${words.join(' ')} is not planned`)
      assert.deepStrictEqual(
        command.positionals.map(argument => [argument.field.flag, argument.env]),
        [['thread', 'NOTRE_THREAD_ID']],
      )
      assert.isDefined(Option.getOrUndefined(CommandSpec.resolve(cli, ['notre', ...words])), `notre ${words.join(' ')} does not parse`)
    }
    // The flags are the input fields, with the thread among them; the confirm opt-in is `--yes`, never a flag of its own.
    const open = plan.get('workspaces pr open')
    assert.deepStrictEqual(
      open?.fields.map(field => field.flag),
      ['thread', 'repository', 'title', 'body', 'head', 'base'],
    )
    assert.strictEqual(open?.confirmKey, 'confirm')
  })
})

describe('positional arguments follow the input schema', () => {
  const watch = exposed(
    'pr-steward.watch',
    {
      type: 'object',
      properties: { repo: { type: 'string' }, number: { type: 'integer' }, ratio: { type: 'number' }, ids: { type: 'array', items: { type: 'integer' } } },
      required: ['repo', 'number'],
    },
    { cli: { path: ['pr-steward', 'watch'], positional: ['repo', 'number', 'ratio', 'ids'] } },
  )
  const [command] = exposedPlan.commands({ operations: [watch] })
  const inputOf = (positionals: ReadonlyArray<string | ReadonlyArray<string> | undefined>) =>
    command === undefined
      ? Effect.die('no command')
      : generatedInput({ command, values: command.fields.map(() => undefined), positionals, input: undefined }).pipe(Effect.provide(Stdio.layerTest({})))

  it.effect('integer and number arguments become numbers; a variadic integer list too', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* inputOf(['acme/app', '42', '0.5', ['1', '2']]), { repo: 'acme/app', number: 42, ratio: 0.5, ids: [1, 2] })
    }),
  )

  it.effect('a non-number is refused before any call, naming the argument', () =>
    Effect.gen(function* () {
      for (const [positionals, expected] of [
        [['acme/app', 'twelve'], '<number> must be a whole number, not "twelve"'],
        [['acme/app', '1.5'], '<number> must be a whole number, not "1.5"'],
        [['acme/app', '1', 'lots'], '<ratio> must be a number, not "lots"'],
      ] as const) {
        const refused = yield* Effect.flip(inputOf(positionals))
        assert.strictEqual(refused.message, expected)
        assert.strictEqual(refused.code, 'invalid_value')
      }
    }),
  )
})

/** A third-party plugin the CLI has never heard of: four operations, all exposed with `exposeTools`. */
const notesFiles = {
  'notrecode.plugin.json': JSON.stringify({
    id: 'notes',
    name: 'Notes',
    description: 'Keeps notes.',
    version: '1.0.0',
    entry: 'src/notes.ts',
    capabilities: { operations: ['notes.*'] },
  }),
  'src/notes.ts': `import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { Effect, Schema } from 'effect'
const Note = Schema.Struct({ id: Schema.String, text: Schema.String, tags: Schema.Array(Schema.String), priority: Schema.Literals(['low', 'high']) })
const add = defineOperation({
  id: 'notes.add',
  kind: 'mutation',
  description: 'Adds a note. Runs only when the user asked.',
  input: Schema.Struct({
    text: Schema.String.annotate({ description: 'What to remember.' }),
    tags: Schema.optionalKey(Schema.Array(Schema.String)),
    priority: Schema.optionalKey(Schema.Literals(['low', 'high'])),
    due: Schema.optionalKey(Schema.Struct({ day: Schema.Int, month: Schema.Int })),
  }),
  output: Note,
})
const list = defineOperation({ id: 'notes.list', kind: 'query', description: 'Every note.', input: Schema.Struct({}), output: Schema.Struct({ notes: Schema.Array(Note) }) })
const get = defineOperation({ id: 'notes.get', kind: 'query', description: 'One note.', input: Schema.Struct({ id: Schema.String }), output: Note })
const remove = defineOperation({
  id: 'notes.remove',
  kind: 'mutation',
  description: 'Deletes a note for good. Requires confirm: true.',
  input: Schema.Struct({ id: Schema.String, confirm: Schema.Literal(true) }),
  output: Schema.Struct({ removed: Schema.String, confirmed: Schema.Boolean }),
})
const stored = [
  { id: 'n1', text: 'first', tags: [], priority: 'low' as const },
  { id: 'n2', text: 'second', tags: ['x'], priority: 'high' as const },
]
export default definePlugin({
  id: 'notes',
  version: '1.0.0',
  operations: [add, list, get, remove],
  setup: Effect.succeed([
    contribute(add).impl({ name: 'notes', run: input => Effect.succeed({ id: 'n3', text: input.text, tags: input.tags ?? [], priority: input.priority ?? 'low' }) }),
    contribute(list).impl({ name: 'notes', run: () => Effect.succeed({ notes: stored }) }),
    contribute(get).impl({ name: 'notes', run: input => Effect.succeed(stored.find(note => note.id === input.id) ?? { id: input.id, text: '?', tags: [], priority: 'low' as const }) }),
    contribute(remove).impl({ name: 'notes', run: input => Effect.succeed({ removed: input.id, confirmed: input.confirm }) }),
    exposeTools({
      name: 'notes',
      entries: [
        { _tag: 'Tool', operation: 'notes.add' },
        // \`notre ps\` is built in: a plugin's alias outside its own group is dropped and reported.
        { _tag: 'Tool', operation: 'notes.list', cli: { aliases: [['ps']] } },
        { _tag: 'Tool', operation: 'notes.get' },
        { _tag: 'Tool', operation: 'notes.remove', destructive: true },
      ],
    }),
  ]),
})
`,
}

/** What a failed command printed, plus the failure the terminal would have rendered: the buffer alone can be empty. */
const failed = (result: CliResult) =>
  result.failure === undefined ? result.output : `${result.output}error: ${result.failure.message}\nhint: ${result.failure.hint}\n[exit ${result.exitCode}]\n`

const Envelope = Schema.fromJsonString(Schema.Struct({ ok: Schema.Literal(false), error: Schema.Struct({ code: Schema.String, hint: Schema.String }) }))

describe('a third-party plugin appears in notre with no CLI edit', () => {
  it.live(
    'install → generated help, flags, positional id, --json, missing flag, destructive --yes, completion, and gone after disable',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // Inside the package, so the installed plugin resolves @notrecode/kernel, @notrecode/mcp and effect from its node_modules.
        const root = path.join(import.meta.dirname, '..', '.runtime', `generated-${WallClock.randomId()}`)
        yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(root, { recursive: true })))
        const home = path.join(root, 'home')
        const project = path.join(root, 'project')
        const source = path.join(root, 'notes')
        for (const [name, text] of Object.entries(notesFiles)) {
          yield* fs.makeDirectory(path.dirname(path.join(source, name)), { recursive: true })
          yield* fs.writeFileString(path.join(source, name), text)
        }
        yield* fs.makeDirectory(project, { recursive: true })
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home, project, args })
        const record = (name: string, args: ReadonlyArray<string>, result: CliResult) =>
          recordOutput({
            name,
            command: `notre ${args.map(arg => (/[\s"]/u.test(arg) ? `'${arg}'` : arg)).join(' ')}`,
            text: `${result.output}${result.failure === undefined ? '' : `error: ${result.failure.message}\nhint: ${result.failure.hint}\n[exit ${result.exitCode}]\n`}`,
            replace: [[root, '<tmp>']],
          })
        const cacheDirectory = path.join(home, 'cache', 'cli-commands')

        // A hand-written command never needs the generated table: no boot to rebuild it, so no manifest is written.
        const listed = yield* notre('status', '--json')
        assert.isTrue(listed.success, listed.output)
        assert.isFalse(yield* fs.exists(cacheDirectory))

        // Trusted, as the other CLI suites install their fixtures: the plugin runs in process, so the test does not
        // depend on the host being able to start an isolated child. A GitHub runner cannot create the network namespace
        // `unshare` needs (unprivileged user namespaces are restricted there), and an untrusted install cannot start its
        // child, so it fails there while passing on a laptop. Generated commands are what this test is about; the
        // isolation tier has its own tests.
        const installed = yield* notre('plugins', 'install', source, '--grant', 'trusted')
        // Printed in full: the buffered output is empty when the install fails before rendering, and the rendered failure
        // is the only text that says why (a plugin API shim that never got written, an isolated child that never started).
        assert.strictEqual(installed.exitCode, 0, failed(installed))
        // The shims beside the installed plugin are what resolve its imports to this process's copies. Without them the
        // plugin loads only because notrecode's packages happen to resolve from a node_modules above it, which a CI
        // runner's install does not provide (the install then fails on an import error, not on the plugin itself).
        const shims = path.join(home, 'plugins', 'notes', 'node_modules', '@notrecode', 'kernel', 'package.json')
        assert.isTrue(yield* fs.exists(shims), `install writes the plugin API shims beside the plugin: ${shims}`)

        // The installed plugin's group reaches the full tree (`--all`); the tiered screen keeps to declared everyday ones.
        const help = yield* notre('--help', '--all')
        assert.isTrue(help.success, help.output)
        assert.match(help.stdout, /GENERATED \(exposed operations\):[\s\S]*\bnotes\b/u)
        assert.lengthOf(yield* fs.readDirectory(cacheDirectory), 1)

        const groupHelpArgs = ['notes', 'add', '--help']
        const groupHelp = yield* notre(...groupHelpArgs)
        assert.include(groupHelp.stdout, '--text string')
        assert.include(groupHelp.stdout, '(required) What to remember.')
        assert.include(groupHelp.stdout, '--tags string')
        assert.include(groupHelp.stdout, '(choices: low, high)')
        assert.include(groupHelp.stdout, '--due.day integer')
        assert.include(groupHelp.stdout, "--json: the operation's encoded output (`notre ops describe notes.add` has its schema)")
        yield* record('generated-help', groupHelpArgs, groupHelp)

        const addArgs = ['notes', 'add', '--text', 'buy milk', '--tags', 'home', '--tags', 'today', '--priority', 'high', '--due.day', '3', '--due.month', '12']
        const added = yield* notre(...addArgs)
        assert.isTrue(added.success, added.output)
        yield* record('generated-command', addArgs, added)
        const addedJson = yield* notre(...addArgs, '--json')
        assert.deepStrictEqual(JSON.parse(addedJson.stdout), { id: 'n3', text: 'buy milk', tags: ['home', 'today'], priority: 'high' })
        // --input carries the whole object; a flag set on top of it wins.
        const merged = yield* runCliIn({
          home,
          project,
          args: ['notes', 'add', '--input', '-', '--priority', 'low', '--json'],
          stdin: '{"text":"from stdin","priority":"high"}',
        })
        assert.deepStrictEqual(JSON.parse(merged.stdout), { id: 'n3', text: 'from stdin', tags: [], priority: 'low' })

        const got = yield* notre('notes', 'get', 'n2', '--json')
        assert.strictEqual(JSON.parse(got.stdout).text, 'second')
        // The REPL runs a generated command as a slash command, and lists it in /help.
        const repl = yield* runCliIn({ home, project, args: ['repl'], lines: ['/help', '/notes get n2', '/exit'] })
        assert.isTrue(repl.success, repl.output)
        assert.include(repl.stdout, '/notes get')
        assert.include(repl.stdout, '"text": "second"')

        const missing = yield* runMainIn({ home, project, args: ['notes', 'add', '--json'] })
        assert.strictEqual(missing.exitCode, 2)
        const envelope = Schema.decodeUnknownSync(Envelope)(missing.stderr.trim())
        assert.strictEqual(envelope.error.code, 'missing_required')
        assert.include(envelope.error.hint, '--text')

        const refused = yield* runMainIn({ home, project, args: ['notes', 'remove', 'n1'] })
        assert.strictEqual(refused.exitCode, 1)
        assert.match(refused.stderr, /needs a confirmation/u)
        assert.match(refused.stderr, /--yes/u)
        yield* recordOutput({
          name: 'generated-destructive',
          command: 'notre notes remove n1',
          text: `${refused.output}[exit ${refused.exitCode}]\n`,
          replace: [[root, '<tmp>']],
        })
        const removed = yield* notre('notes', 'remove', 'n1', '--yes', '--json')
        assert.deepStrictEqual(JSON.parse(removed.stdout), { removed: 'n1', confirmed: true })

        const verbs = yield* notre('__complete', '--', 'notes', '')
        // Each verb with the letter it answers to (`notes l` is `notes list`): the alias parses, so it completes.
        assert.deepStrictEqual(verbs.stdout.trim().split('\n'), ['add', 'a', 'get', 'g', 'list', 'l', 'remove', 'r'])
        const priorities = yield* notre('__complete', '--', 'notes', 'add', '--priority', '')
        assert.deepStrictEqual(priorities.stdout.trim().split('\n'), ['low', 'high'])
        const ids = yield* notre('__complete', '--', 'notes', 'get', '')
        assert.deepStrictEqual(ids.stdout.trim().split('\n'), ['n1', 'n2'])

        const exposedReport = yield* notre('ops', 'exposed', '--json')
        const report = Schema.decodeUnknownSync(
          Schema.fromJsonString(
            Schema.Struct({
              fresh: Schema.Boolean,
              commands: Schema.Array(Schema.Struct({ path: Schema.String, operation: Schema.String })),
              overridden: Schema.Array(Schema.Struct({ operation: Schema.String, by: Schema.NullOr(Schema.String) })),
              dropped: Schema.Array(
                Schema.Struct({ operation: Schema.String, path: Schema.String, alias: Schema.Boolean, plugin: Schema.NullOr(Schema.String) }),
              ),
            }),
          ),
        )(exposedReport.stdout)
        assert.isTrue(report.fresh)
        assert.include(
          report.commands.map(command => command.path),
          'notes add',
        )
        assert.deepInclude(report.commands, { path: 'presets list', operation: 'agentPresets.list' })
        assert.deepInclude(report.commands, { path: 'presets catalog', operation: 'presets.list' })
        assert.deepInclude(report.overridden, { operation: 'wake.me', by: 'wake' })
        // The clash policy's drops are reported, with the plugin, here and in `notre plugins info`.
        assert.deepStrictEqual(report.dropped, [{ operation: 'notes.list', path: 'ps', alias: true, plugin: 'notes' }])
        const info = yield* notre('plugins', 'info', 'notes')
        assert.include(
          info.stdout,
          "! notre ps (notes.list, alias) dropped: a plugin's commands stay under its own group `notre notes`; run it with notre notes list",
        )
        // Every exposed operation is a command: generated, or overridden by a hand-written one that names it.
        for (const each of report.overridden) {
          const entry = commandTable.find(candidate => candidate.path === each.by)
          assert.isDefined(entry, `${each.operation} has a command`)
          const named = entry?.target.kind === 'operations' && entry.target.operations.includes(each.operation)
          assert.isTrue(named || (entry?.replaces ?? []).includes(each.operation), `notre ${each.by} overrides ${each.operation} and names it`)
        }

        // Disabling the plugin changes config.json: the manifest is stale, the next --help rebuilds it without `notes`.
        const disabled = yield* notre('plugins', 'disable', 'notes')
        assert.isTrue(disabled.success, disabled.output)
        const after = yield* notre('--help')
        assert.notMatch(after.stdout, /^\s+notes\s/mu)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Each command boots the full runtime with the plugin host importing the plugin from disk (about twenty boots).
    120_000,
  )
})

/**
 * A plugin whose exposure renders through another operation: the `Formatter` spec (`packages/runtime-contracts/src/render.ts`) end to
 * end. A template cannot say everything a person wants to read, so the entry names an operation instead: the channels
 * call it with `{ operation, input, output }` and print what it answers.
 */
const journalFiles = {
  'notrecode.plugin.json': JSON.stringify({
    id: 'journal',
    name: 'Journal',
    description: 'Keeps a journal.',
    version: '1.0.0',
    entry: 'src/journal.ts',
    capabilities: { operations: ['journal.*'] },
  }),
  'src/journal.ts': `import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { Effect, Schema } from 'effect'

const Entry = Schema.Struct({ id: Schema.String, text: Schema.String, words: Schema.Array(Schema.String) })
const Lines = Schema.Struct({ lines: Schema.Array(Schema.Struct({ status: Schema.Boolean, text: Schema.String })) })
const RenderInput = Schema.Struct({ operation: Schema.String, input: Schema.Json, output: Schema.Json })

const entries = [
  { id: 'e1', text: 'a first entry', words: ['a', 'first', 'entry'] },
  { id: 'e2', text: 'a second entry', words: ['a', 'second', 'entry'] },
]
const entryOf = (id: string) => entries.find(entry => entry.id === id) ?? { id, text: 'nothing written', words: [] }

const show = defineOperation({ id: 'journal.show', kind: 'query', description: 'One entry.', input: Schema.Struct({ id: Schema.String }), output: Entry })
const render = defineOperation({
  id: 'journal.render',
  kind: 'query',
  description: 'Renders an entry as one line of text and a status line counting its words.',
  input: RenderInput,
  output: Lines,
})

export default definePlugin({
  id: 'journal',
  version: '1.0.0',
  operations: [show, render],
  setup: Effect.succeed([
    contribute(show).impl({ name: 'journal', run: input => Effect.succeed(entryOf(input.id)) }),
    contribute(render).impl({
      name: 'journal',
      run: input =>
        Effect.map(Schema.decodeUnknownEffect(Entry)(input.output), entry => ({
          lines: [
            { status: false, text: entry.id + ': ' + entry.text },
            { status: true, text: String(entry.words.length) + ' words in ' + input.operation },
          ],
        })),
    }),
    exposeTools({
      name: 'journal',
      entries: [
        { _tag: 'Tool', operation: 'journal.show', render: { _tag: 'Formatter', operation: 'journal.render' } },
        { _tag: 'Internal', operation: 'journal.render', reason: 'Renders journal.show where an exposure declares a Formatter.' },
      ],
    }),
  ]),
})
`,
} as const

const notre = (dirs: Scratch, args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

/** The journal plugin's source directory, written from `journalFiles`. */
const writeJournal = (source: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    for (const [name, text] of Object.entries(journalFiles)) {
      yield* fs.makeDirectory(path.dirname(path.join(source, name)), { recursive: true })
      yield* fs.writeFileString(path.join(source, name), text)
    }
  })

describe('a Formatter render spec renders through its operation', () => {
  it.live(
    'the generated command prints the formatter lines, status to stderr, and --json keeps the encoded output',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const source = path.join(dirs.root, 'journal-source')
        yield* writeJournal(source)
        // Trusted, as the other CLI fixtures install: the plugin then runs in this process, so the test does not depend
        // on the host starting an isolated child.
        const installed = yield* notre(dirs, ['plugins', 'install', source, '--grant', 'trusted'])
        assert.isTrue(installed.success, installed.output)

        // The exposure names `journal.render`: the command prints the lines that operation answered, not the entry JSON.
        const shown = yield* notre(dirs, ['journal', 'show', 'e1'])
        assert.isTrue(shown.success, shown.output)
        assert.strictEqual(shown.stdout.trim(), 'e1: a first entry')
        // A status line is not the result: it goes to stderr, as every rendered status line does. The formatter also saw
        // the contract it is called with: the operation it renders for, the call's input and its encoded output.
        assert.include(shown.stderr, '3 words in journal.show')

        // `--json` is the encoded output itself: a formatter never runs for a script.
        const json = yield* notre(dirs, ['journal', 'show', 'e1', '--json'])
        assert.isTrue(json.success, json.output)
        assert.deepStrictEqual(JSON.parse(json.stdout), { id: 'e1', text: 'a first entry', words: ['a', 'first', 'entry'] })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Each command boots the runtime with the plugin host importing the plugin from disk.
    120_000,
  )
})

/**
 * A plugin whose exposure declares a `Table` render and a `Formatter` one: what a channel draws from the operation's
 * structure instead of pretty JSON. The one row carries a long, non-ASCII title, and the table carries a footer — the two
 * things a terminal layout must not lose.
 */
const ledgerTitle = '家計簿: ' + 'とても長い題名、'.repeat(6) + 'and the last line of the ledger'

const ledgerFiles = {
  'notrecode.plugin.json': JSON.stringify({
    id: 'ledger',
    name: 'Ledger',
    description: 'Keeps a ledger.',
    version: '1.0.0',
    entry: 'src/ledger.ts',
    capabilities: { operations: ['ledger.*'] },
  }),
  'src/ledger.ts': `import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { Effect, Schema } from 'effect'

const Entry = Schema.Struct({ id: Schema.String, title: Schema.String })
const Lines = Schema.Struct({ lines: Schema.Array(Schema.Struct({ status: Schema.Boolean, text: Schema.String })) })
const RenderInput = Schema.Struct({ operation: Schema.String, input: Schema.Json, output: Schema.Json })

const title = ${JSON.stringify(ledgerTitle)}
const entries = [{ id: 'ledger-1', title }]

const list = defineOperation({ id: 'ledger.list', kind: 'query', description: 'Every entry.', input: Schema.Struct({}), output: Schema.Struct({ entries: Schema.Array(Entry) }) })
const show = defineOperation({ id: 'ledger.show', kind: 'query', description: 'One entry.', input: Schema.Struct({ id: Schema.String }), output: Entry })
const check = defineOperation({ id: 'ledger.check', kind: 'query', description: 'Checks the ledger.', input: Schema.Struct({}), output: Schema.Struct({ worst: Schema.String, entries: Schema.Array(Entry) }) })
const explain = defineOperation({ id: 'ledger.explain', kind: 'query', description: 'Renders an entry as one line.', input: RenderInput, output: Lines })

const columns = [
  { label: 'id', value: '{id}' },
  { label: 'title', value: '{title}' },
]

export default definePlugin({
  id: 'ledger',
  version: '1.0.0',
  operations: [list, show, check, explain],
  setup: Effect.succeed([
    contribute(list).impl({ name: 'ledger', run: () => Effect.succeed({ entries }) }),
    contribute(show).impl({ name: 'ledger', run: input => Effect.succeed(entries.find(entry => entry.id === input.id) ?? { id: input.id, title: '(nothing written)' }) }),
    contribute(check).impl({ name: 'ledger', run: () => Effect.succeed({ worst: 'fail', entries }) }),
    // A formatter that must not run: the command fails wherever the channel calls it.
    contribute(explain).impl({ name: 'ledger', run: () => Effect.die(new Error('the ledger formatter must not run')) }),
    exposeTools({
      name: 'ledger',
      entries: [
        {
          _tag: 'Tool',
          operation: 'ledger.list',
          render: { _tag: 'Table', rows: 'entries', columns, after: ['{@count} in this ledger; \`notre ledger show <id>\` shows one'] },
          brief: { _tag: 'Text', lines: [{ each: 'entries', lines: ['{id} {title|head:3}'] }] },
        },
        { _tag: 'Tool', operation: 'ledger.show', cli: { positional: ['id'] }, render: { _tag: 'Formatter', operation: 'ledger.explain' } },
        {
          _tag: 'Tool',
          operation: 'ledger.check',
          cli: { verdict: { field: 'worst', fail: ['fail'] } },
          render: { _tag: 'Table', rows: 'entries', columns, after: ['worst: {worst}'] },
        },
        { _tag: 'Internal', operation: 'ledger.explain', reason: 'Renders ledger.show where an exposure declares a Formatter.' },
      ],
    }),
  ]),
})
`,
} as const

/** The fixture's source directory, written from `ledgerFiles`. */
const writeLedger = (source: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    for (const [name, text] of Object.entries(ledgerFiles)) {
      yield* fs.makeDirectory(path.dirname(path.join(source, name)), { recursive: true })
      yield* fs.writeFileString(path.join(source, name), text)
    }
  })

/** Terminal columns a line takes: the fixture's CJK characters are two columns each, everything else one. */
const columnsOf = (line: string) => [...line].reduce((sum, char) => sum + ((char.codePointAt(0) ?? 0) >= 0x2e80 ? 2 : 1), 0)

describe('a generated table reads as a table, not as raw JSON', () => {
  it.live(
    'fits 80 columns with its footer, --json is the operation, --quiet never calls the formatter, and a failed verdict still reports',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const source = path.join(dirs.root, 'ledger-source')
        yield* writeLedger(source)
        const installed = yield* notre(dirs, ['plugins', 'install', source, '--grant', 'trusted'])
        assert.isTrue(installed.success, installed.output)

        // One row whose title is longer than a terminal, and a footer: the layout cuts the cell, alone, and keeps it.
        const listed = yield* notre(dirs, ['ledger', 'list'])
        assert.isTrue(listed.success, listed.output)
        const lines = listed.stdout.trimEnd().split('\n')
        for (const line of lines) assert.isAtMost(columnsOf(line), 80, `too wide: ${line}`)
        assert.match(lines[0] ?? '', /^id\s+title$/u)
        assert.include(listed.stdout, '…', 'the long title is cut, and the cut is marked')
        assert.include(lines.at(-1) ?? '', '1 in this ledger')
        assert.include(lines.at(-1) ?? '', 'notre ledger show <id>')
        assert.strictEqual(listed.stderr, '')

        // A script gets the operation's encoded output, never the layout and never the footer.
        const json = yield* notre(dirs, ['ledger', 'list', '--json'])
        assert.deepStrictEqual(JSON.parse(json.stdout), { entries: [{ id: 'ledger-1', title: ledgerTitle }] })

        // `--brief` prints the exposure's one-line-per-row render instead of the table; `--json` still wins.
        const brief = yield* notre(dirs, ['ledger', 'list', '--brief'])
        assert.isTrue(brief.success, brief.output)
        assert.strictEqual(brief.stdout, `ledger-1 ${ledgerTitle.slice(0, 3)}\n`)
        const briefJson = yield* notre(dirs, ['ledger', 'list', '--brief', '--json'])
        assert.deepStrictEqual(JSON.parse(briefJson.stdout), { entries: [{ id: 'ledger-1', title: ledgerTitle }] })
        // A command whose exposure declares no brief render has no such flag.
        const noBrief = yield* notre(dirs, ['ledger', 'check', '--brief'])
        assert.isFalse(noBrief.success, noBrief.output)

        // `--quiet` hides human success, so there is nothing to format: a formatter that dies proves it never ran.
        const quiet = yield* notre(dirs, ['ledger', 'show', 'ledger-1', '--quiet'])
        assert.isTrue(quiet.success, quiet.output)
        assert.strictEqual(quiet.stdout, '')
        assert.strictEqual(quiet.stderr, '')
        const shown = yield* notre(dirs, ['ledger', 'show', 'ledger-1', '--json'])
        assert.deepStrictEqual(JSON.parse(shown.stdout), { id: 'ledger-1', title: ledgerTitle })
        // The probe is wired: the same command without --json or --quiet calls it, and fails on purpose.
        const probe = yield* notre(dirs, ['ledger', 'show', 'ledger-1'])
        assert.isFalse(probe.success, probe.output)
        assert.include(failed(probe), 'the ledger formatter must not run')

        // A failed verdict keeps its report on stdout and its exit code, laid out like any other generated result.
        const failedCheck = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['ledger', 'check'] })
        assert.strictEqual(failedCheck.exitCode, 1)
        assert.include(failedCheck.stdout, 'worst: fail')
        assert.include(failedCheck.stderr, 'notre ledger check reported worst fail')
        for (const line of failedCheck.stdout.trimEnd().split('\n')) assert.isAtMost(columnsOf(line), 80, `too wide: ${line}`)
        const failedJson = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['ledger', 'check', '--json'] })
        assert.strictEqual(failedJson.exitCode, 1)
        assert.include(failedJson.stdout, '"worst": "fail"')
        assert.include(failedJson.stderr, '"ok":false')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Each command boots the runtime with the plugin host importing the plugin from disk.
    120_000,
  )
})

/** Golden rule 3: renaming an account was a web-only write; the same operation is `notre accounts update`. */
describe('accounts.update reaches every channel', () => {
  it('offers accounts.update as `notre accounts update <account>`', () => {
    const update = builtinOperations.find(candidate => candidate.operation === 'accounts.update')
    assert.isDefined(update, 'accounts.update is exposed on no channel: add its Tool entry beside the operation')
    assert.isFalse(update?.readOnly)
    const planned = exposedPlan.commands({ operations: builtinOperations }).find(command => command.exposed.operation === 'accounts.update')
    assert.deepStrictEqual(planned?.path, ['accounts', 'update'])
  })
})
