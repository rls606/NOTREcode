import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import { fill, notreCli, openSession, platform, press, seeText, type Viewport } from '@notrecode/web-testing'

/**
 * Owner 2026-12-13: three agent turns in a row, each started by a background task's report or another agent's message,
 * read as one continuous answer. Each such turn now opens with a row naming what started it (dshfiles' "Message from
 * another agent"), in the real app at 1280 and 390 px.
 *
 * Screenshots under `apps/web/artifacts/turn-triggers/` with `NOTRECODE_SCREENSHOTS=1`.
 */

/** The parts of an exported thread this test reads and writes back; the rest of each message is kept as it came. */
const ExportedMessage = Schema.StructWithRest(
  Schema.Struct({
    id: Schema.String,
    seq: Schema.Number,
    at: Schema.Number,
    correlationId: Schema.String,
    author: Schema.StructWithRest(Schema.Struct({ kind: Schema.String }), [Schema.Record(Schema.String, Schema.Json)]),
  }),
  [Schema.Record(Schema.String, Schema.Json)],
)
const decodeExport = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.StructWithRest(Schema.Struct({ messages: Schema.Array(ExportedMessage) }), [Schema.Record(Schema.String, Schema.Json)])),
)

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

describe('web: turns a person did not start', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'each opens with a row naming what started it, which opens to what it said',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const project = path.resolve(import.meta.dirname, '..')
          const script = JSON.stringify(viewports.map(viewport => ({ match: `Start on ${viewport.name}`, text: ['Started two helpers.'] })))
          yield* fs.makeDirectory(path.join(project, 'artifacts', 'turn-triggers'), { recursive: true })
          const { open, paths, pageErrors, home } = yield* openSession(script, { devArgs: ['--project', project] })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* fill(page, '#message-draft', `Start on ${viewport.name}`)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#messages', 'Started two helpers.')
            const threadId = new URL(page.url()).searchParams.get('thread') ?? ''
            // What a warm Claude Code session's wake turns post, as the agent: the thread is exported, the two turns are
            // added with the agent's own provenance (copied from its answer), and the copy is imported and opened.
            const exported = yield* notreCli(home, ['ops', 'run', 'threads.export', JSON.stringify({ threadId }), '--json'])
            const document = decodeExport(exported.trim())
            assert.isTrue(Option.isSome(document), `the thread exports: ${exported.slice(0, 200)}`)
            if (Option.isNone(document)) return
            const answer = document.value.messages.findLast(message => message.author.kind === 'agent')
            assert.isDefined(answer, 'the scripted turn answered')
            if (answer === undefined) return
            const last = document.value.messages.at(-1)
            const triggered = (offset: number, runId: string, trigger: { readonly source: 'task' | 'agent'; readonly text: string }, text: string) => ({
              ...answer,
              id: `${answer.id}-${String(offset)}`,
              seq: (last?.seq ?? 0) + offset,
              correlationId: `${answer.correlationId}-${String(offset)}`,
              at: (last?.at ?? 0) + offset * 60_000,
              parts: [
                { _tag: 'Extension', kind: 'agent.step', data: { runId, step: 1, promptThrough: 0 } },
                { _tag: 'Extension', kind: 'agent.turn-trigger', data: trigger },
                { _tag: 'Text', text },
              ],
            })
            const withTurns = {
              ...document.value,
              messages: [
                ...document.value.messages,
                triggered(1, 'wake-a', { source: 'task', text: 'Breadcrumb follow-ups finished: landed as entry 813.' }, 'The breadcrumb follow-ups landed.'),
                triggered(2, 'wake-b', { source: 'agent', text: 'vcs-phone: started. Going with (a) unless you say b.' }, 'My call to vcs-phone: option (b).'),
              ],
            }
            const imported = yield* notreCli(home, ['ops', 'run', 'threads.import', JSON.stringify({ document: withTurns, asNew: true }), '--json'])
            const copy = /"id":\s*"([^"]+)"/u.exec(imported)?.[1] ?? ''
            assert.notStrictEqual(copy, '', `the copy is imported: ${imported.slice(0, 200)}`)
            const target = new URL(page.url())
            target.searchParams.set('thread', copy)
            yield* Effect.promise(() => page.goto(target.toString()))
            yield* seeText(page, '#messages', 'option (b)')
            yield* paths.shoot(page, `turn-triggers/${viewport.name}-01-rows.png`)
            const heads = yield* Effect.promise(() => page.locator('[data-part="trigger-head"]').allInnerTexts())
            assert.deepStrictEqual(
              heads.map(text => text.split('\n')[0]?.trim() ?? ''),
              ['Background task finished', 'Message from another agent'],
              `one trigger row per turn: ${heads.join(' | ')}`,
            )
            yield* Effect.promise(() => page.locator('[data-part="trigger-head"]').nth(1).click())
            yield* seeText(page, '[data-part="trigger-body"]', 'Going with (a) unless you say b.')
            yield* paths.shoot(page, `turn-triggers/${viewport.name}-02-open.png`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      240_000,
    )
  })
})
