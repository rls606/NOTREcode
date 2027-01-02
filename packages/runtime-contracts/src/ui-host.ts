import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { CallerGrant, CurrentInvocation } from '@notrecode/kernel/invocation'
import type { AnyOperation } from '@notrecode/kernel/operation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { Cause, Clock, Context, Deferred, Effect, Exit, FileSystem, Layer, Option, Path, Schema, Stream } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { ContextCards } from './context-cards.ts'
import { exposeTools } from './exposure.ts'
import { StatusItems, type StatusWords } from './status-items.ts'
import { textsCatalogue, textsReader } from './texts-reads.ts'
import { uiContextCards, uiContextCardsChanges, uiContextCardsLate } from './context-cards.ts'
import { uiStatusItems } from './status-items.ts'
import { ThreadBands, uiThreadBands, uiThreadBandsChanges } from './thread-bands.ts'
import { uiModule, UiModuleUnavailable, uiOperations } from './ui.ts'
import { UiContribution, uiContributions } from './ui-contribution.ts'
import type { UiHostOptions } from './ui-host-builtin.ts'
import { embeddedUi } from './ui-host-embedded.ts'

/**
 * The UI host: the base of `ui.contributions` (plugins append with `contributeUi`), `ui.statusItems`,
 * `ui.contextCards`, `ui.threadBands` and `ui.module`, which serves a plugin's prebuilt UI files. A plugin of its own, so the
 * contributions every surface reads stay up when the dock layout is switched off.
 */

const uiPath = /^ui\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.(js|mjs|css|html)$/
const contentTypes = { js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', html: 'text/html' } as const

const unavailable = (plugin: string, path: string, reason: string) =>
  new UiModuleUnavailable({
    message: `the UI file ${path} of plugin ${plugin} cannot be served: ${reason}`,
    hint: "Ship the file under the plugin's ui/ folder (a .js, .mjs, .css or .html path relative to the plugin), and check that the plugin is installed.",
  })

const contentTypeOf = (extension: string): (typeof contentTypes)[keyof typeof contentTypes] =>
  contentTypes[extension === 'mjs' || extension === 'css' || extension === 'html' ? extension : 'js']

/** What a built binary carries for `ui/<rest>` of a plugin; `undefined` in a source checkout, which reads the disk. */
const embeddedSource = (plugin: string, path: string): string | undefined => embeddedUi?.[`${plugin}/${path.slice('ui/'.length)}`]

/**
 * Reads a request for `ui/<rest>` of a plugin from `folder`, the folder the host serves for it: only `.js`, `.mjs`,
 * `.css`, `.html`, symlinks resolved and refused when they leave it. The embedded map answers first, so a compiled
 * `notre` serves the UI files it carries instead of failing on a folder inside its own bundle. The services are
 * captured once, so the reader runs inside any contribution.
 */
const makeUiReader = Effect.gen(function* () {
  // Optional: a host without a filesystem (a Worker, a Durable Object) still serves the embedded modules.
  const fs = yield* Effect.serviceOption(FileSystem.FileSystem)
  const path = yield* Effect.serviceOption(Path.Path)
  const digest = Context.get(yield* Layer.build(Digest.layerWebCrypto), Digest.Digest)

  return Effect.fn('ui module read')(function* (folder: string | undefined, input: { readonly plugin: string; readonly path: string }) {
    const match = uiPath.exec(input.path)
    if (match === null || input.path.split('/').some(segment => segment === '..'))
      return yield* unavailable(input.plugin, input.path, 'only files under ui/ ending in .js, .mjs, .css or .html are served')
    const embedded = embeddedSource(input.plugin, input.path)
    if (embedded !== undefined) {
      const bytes = new TextEncoder().encode(embedded)
      return { source: embedded, sha256: yield* digest.digestHex(Digest.sha256, bytes), contentType: contentTypeOf(match[1] ?? 'js') }
    }
    if (folder === undefined) return yield* unavailable(input.plugin, input.path, 'the plugin ships no UI folder')
    if (Option.isNone(fs) || Option.isNone(path))
      return yield* unavailable(input.plugin, input.path, "this host has no filesystem, so only the plugin's embedded UI is served")
    yield* fs.value.stat(folder).pipe(Effect.mapError(() => unavailable(input.plugin, input.path, 'the plugin has no UI folder')))
    const relative = input.path.slice('ui/'.length).split('/')
    const realFolder = yield* fs.value.realPath(folder).pipe(Effect.option)
    const bytes = yield* Option.match(realFolder, {
      // The ordinary case: resolve both ends and require the file to stay under the folder.
      onSome: real =>
        Effect.gen(function* () {
          const file = yield* fs.value
            .realPath(path.value.join(real, ...relative))
            .pipe(Effect.mapError(() => unavailable(input.plugin, input.path, 'no such file')))
          if (!file.startsWith(real + path.value.sep)) return yield* unavailable(input.plugin, input.path, 'the path leaves the UI folder')

          return yield* fs.value.readFile(file).pipe(Effect.mapError(error => unavailable(input.plugin, input.path, error.message)))
        }),
      // An isolated child's permission-limited process can be refused `realPath` while `stat` and `readFile` on the same
      // tree are allowed. Walk the components and refuse any symlink, so no link can lead outside the folder.
      onNone: () =>
        Effect.gen(function* () {
          const folderLink = yield* fs.value.readLink(folder).pipe(Effect.option)
          if (Option.isSome(folderLink)) return yield* unavailable(input.plugin, input.path, 'the path leaves the UI folder')
          let file = folder
          for (const segment of relative) {
            file = path.value.join(file, segment)
            const link = yield* fs.value.readLink(file).pipe(Effect.option)
            if (Option.isSome(link)) return yield* unavailable(input.plugin, input.path, 'the path leaves the UI folder')
          }
          yield* fs.value.stat(file).pipe(Effect.mapError(() => unavailable(input.plugin, input.path, 'no such file')))

          return yield* fs.value.readFile(file).pipe(Effect.mapError(error => unavailable(input.plugin, input.path, error.message)))
        }),
    })

    return { source: new TextDecoder().decode(bytes), sha256: yield* digest.digestHex(Digest.sha256, bytes), contentType: contentTypeOf(match[1] ?? 'js') }
  })
})

/**
 * Serves a plugin's own `ui/` folder through `ui.module`, from the plugin's setup:
 * `yield* serveUiFolder({ plugin: 'hello-panel', root: path.dirname(…) })`. An `around` contribution that answers for
 * this plugin and passes every other request on, so no host config lists the folder. `root` (the plugin's folder) may be
 * `undefined` in a compiled binary: the embedded map still answers. Skipped (guarded by `whenLoaded`) when the UI host is
 * off.
 */
export const serveUiFolder = Effect.fn('ui folder serve')(function* (options: { readonly plugin: string; readonly root: string | undefined }) {
  const read = yield* makeUiReader
  const path = yield* Effect.serviceOption(Path.Path)
  const root = options.root
  const folder = root === undefined || Option.isNone(path) ? undefined : path.value.join(root, 'ui')

  return whenLoaded(
    contribute(uiModule).around({
      name: `ui-folder-${options.plugin}`,
      wrap: next => input => (input.plugin === options.plugin ? read(folder, input) : next(input)),
    }),
  )
})

/**
 * A card query that runs past the read's budget keeps running instead of being interrupted, and a read asking the same
 * caller's same query meanwhile waits on that run. A query that fills its cache only when it finishes (the Where card's
 * editor detection, the Changes card's `jj log`) then answers the next read warm instead of starting cold on each one.
 *
 * An answer that came after a reader gave up is kept for that reader's next read, at most `lateAnswerMillis`: dropped, a
 * query slower than the budget was asked again on every read and never shown (2026-12-25: six `leftovers.list` per thread
 * opened, 4.9 s each). While it runs or is kept, no second run of the same query starts, so it is never older than one
 * another read already got; a run that starts after it replaces it.
 */
const lateAnswerMillis = 30_000

interface SharedRun {
  readonly done: Deferred.Deferred<unknown, unknown>
  /** The readers that gave up on it and have not come back for the answer. */
  owed: number
  /** When it answered, once it did. */
  answeredAt: number | undefined
}

const shareRuns = () => {
  const running = new Map<string, SharedRun>()

  return <E>(invoke: (operation: string, payload: Schema.Json) => Effect.Effect<unknown, E>) =>
    (operation: string, payload: Schema.Json): Effect.Effect<unknown, unknown> =>
      Effect.gen(function* () {
        const grant = yield* CallerGrant
        const key = JSON.stringify([(yield* CurrentInvocation).participant, grant === undefined ? null : [...grant].toSorted(), operation, payload])
        const now = yield* Clock.currentTimeMillis
        for (const [other, run] of running) if (run.answeredAt !== undefined && now - run.answeredAt >= lateAnswerMillis) running.delete(other)
        const known = running.get(key)
        if (known !== undefined) {
          // A retry can join before completion. It receives the answer directly, so it consumes
          // its place now. An interrupted retry adds it back below.
          if (known.owed > 0) known.owed--
          if (known.answeredAt !== undefined && known.owed === 0) running.delete(key)
          return known
        }
        const run: SharedRun = { done: yield* Deferred.make<unknown, unknown>(), owed: 0, answeredAt: undefined }
        running.set(key, run)
        yield* Effect.forkDetach(
          invoke(operation, payload).pipe(
            Effect.exit,
            Effect.flatMap(exit =>
              Effect.gen(function* () {
                // A failure is asked again; only an answer somebody is still owed is worth keeping.
                if (exit._tag === 'Success' && run.owed > 0) run.answeredAt = yield* Clock.currentTimeMillis
                else running.delete(key)
                yield* Deferred.done(run.done, exit)
              }),
            ),
          ),
        )

        return run
      }).pipe(
        Effect.uninterruptible,
        Effect.flatMap(run =>
          Deferred.await(run.done).pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                if (run.answeredAt === undefined) run.owed++
              }),
            ),
          ),
        ),
      )
}

/** True while the UI host reads the declarations for what it draws itself: nothing of that read is sent as it is. */
const DrawnHere = Context.Reference<boolean>('notrecode/ui-host/DrawnHere', { defaultValue: () => false })

/** The entries the host reads to draw cards, bands and status items itself, with no check of the other kinds. */
const declarations = (kernel: KernelShape) => kernel.invoke(uiContributions, {}).pipe(Effect.provideService(DrawnHere, true))

/** What an entry encodes to, read once through the schema the wire form is. */
type Json = typeof Schema.Json.Type
const decodeJson = Schema.decodeUnknownOption(Schema.Json)

/**
 * Every string an entry carries, at any depth. No kind says which of its fields names an operation, and the ones that do
 * sit levels deep in nested declarations (`SlotItem.requires`, a badge's `operation`, a page command's `run.operation`),
 * so a page's ids are collected by their shape rather than by a table that would go stale with the next kind.
 */
const stringsOf = (value: Json | undefined, into: Array<string>): Array<string> => {
  // Read once as JSON at the top, then walked as it is, with no decode at each level.
  if (typeof value === 'string') into.push(value)
  else if (Array.isArray(value)) for (const item of value) stringsOf(item, into)
  else if (typeof value === 'object' && value !== null) for (const item of Object.values(value)) stringsOf(item, into)

  return into
}

/**
 * Whether the caller that asked can reach `operation`, as far as a page reads it: a client audience serves it
 * (`exposure`: a server offers it on a wire, `docs/guide/channels.md` calls an operation that declares none Internal), a
 * declaration of the page names its id (the page draws that item or reads that badge by id, whatever its audience), or
 * the credential was granted the id itself (`CallerGrant`: a token, a paired device, a guest's ceiling). Every other
 * operation of the generation is served in-process only, so a page is told no id it could not call.
 */
const reachable = (options: { readonly operation: AnyOperation; readonly named: ReadonlySet<string>; readonly grant: ReadonlySet<string> | undefined }) =>
  (options.operation.exposure?.length ?? 0) > 0 || options.named.has(options.operation.id) || options.grant?.has(options.operation.id) === true

/**
 * How the cards, the bands and the status items read an operation by id. What every plugin declares is taken as it is:
 * each of them decodes the few entries of its own kind, so writing all of them as JSON first (360 entries, 150 KB with the
 * built-ins) was a third of what one read of the cards cost, on every read of every open thread.
 */
const readBy = (kernel: KernelShape) => (operation: string, payload: Schema.Json) =>
  operation === uiContributions.id ? declarations(kernel) : kernel.invokeEncoded(operation, payload)

const ReaderAnswer = Schema.Struct({ lang: Schema.String })
const CatalogueAnswer = Schema.Struct({ lang: Schema.String, entries: Schema.Record(Schema.String, Schema.String) })

/**
 * The status items' words in the caller's language: `texts.reader` names it once per read (the person's choice, the
 * installation's, then `locale`, the caller's `LANG` or browser languages), and each plugin that words its items is asked
 * for its `texts.catalogue` once. A runtime without the `texts` plugin, or a failed read, keeps the labels, so a
 * paired CLI or TUI reads its person's language from the server with no catalogue of its own.
 */
const statusWords = Effect.fnUntraced(function* (read: ReturnType<typeof readBy>, locale: ReadonlyArray<string> | undefined) {
  const reader = yield* Effect.cached(
    read(textsReader.id, locale === undefined ? {} : { locale: [...locale] }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ReaderAnswer)),
      Effect.map(answer => answer.lang),
      Effect.orElseSucceed(() => 'en'),
    ),
  )
  const kept = new Map<string, Effect.Effect<StatusWords | undefined>>()
  // English too: its catalogue holds the installation's English overrides.
  const fetch = (plugin: string) =>
    Effect.flatMap(reader, lang =>
      read(textsCatalogue.id, { plugin, lang }).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(CatalogueAnswer)),
        Effect.orElseSucceed(() => undefined),
      ),
    )

  return (plugin: string): Effect.Effect<StatusWords | undefined> =>
    Effect.suspend(() => {
      const known = kept.get(plugin)
      if (known !== undefined) return known
      return Effect.flatten(Effect.tap(Effect.cached(fetch(plugin)), once => Effect.sync(() => kept.set(plugin, once))))
    })
})

/** Each entry's verdict, once: `null` when it encodes, else why not. The entries a plugin declares are the same objects on every read. */
const verdicts = new WeakMap<UiContribution, string | null>()
const encodeEntry = Schema.encodeUnknownExit(UiContribution)

/** Each entry's strings, once, as `verdicts` keeps its verdict: encoding every entry on each read was the cost. */
const namedBy = new WeakMap<UiContribution, ReadonlyArray<string>>()

/** The ids a page's own declarations read by id; an entry the page could not be sent names none. */
const idsNamedBy = (entries: ReadonlyArray<UiContribution>) => {
  const named = new Set<string>()
  for (const entry of entries) {
    let strings = namedBy.get(entry)
    if (strings === undefined) {
      const encoded = encodeEntry(entry)
      strings = Exit.isSuccess(encoded) ? stringsOf(Option.getOrUndefined(decodeJson(encoded.value)), []) : []
      namedBy.set(entry, strings)
    }
    for (const value of strings) named.add(value)
  }

  return named
}

/**
 * Leaves out the entries a page could not decode, so one wrong entry of one plugin (a panel's `instanceKey` that is not
 * one of its params) does not fail the whole answer and keep the page from opening. Each one is named once in the log.
 */
const keepSendable = Effect.fnUntraced(function* (entries: ReadonlyArray<UiContribution>) {
  // A read for the host's own cards and bands encodes nothing it does not send (context-card.test.ts).
  if (yield* DrawnHere) return entries
  const refused: Array<string> = []
  const kept = entries.filter(entry => {
    const known = verdicts.get(entry)
    if (known !== undefined) return known === null
    const encoded = encodeEntry(entry)
    if (Exit.isSuccess(encoded)) {
      verdicts.set(entry, null)
      return true
    }
    const failure = Cause.squash(encoded.cause)
    const reason = failure instanceof Error ? failure.message : String(failure)
    verdicts.set(entry, reason)
    refused.push(
      `the ${entry._tag} ${entry.plugin}/${entry.id} is left out of the page: ${reason}. Fix it in the plugin ${entry.plugin}; notre plugins disable ${entry.plugin} turns it off meanwhile.`,
    )
    return false
  })
  yield* Effect.forEach(refused, message => Effect.logWarning(message), { discard: true })

  return kept
})

const uiHostOperations = [
  uiContributions,
  uiOperations,
  uiStatusItems,
  uiContextCards,
  uiContextCardsChanges,
  uiContextCardsLate,
  uiThreadBands,
  uiThreadBandsChanges,
  uiModule,
] as const

const exposures = exposeTools({
  name: 'ui-host',
  entries: [
    { _tag: 'Tool', operation: uiContributions.id, cli: { path: ['ui', 'contributions'] } },
    {
      _tag: 'Tool',
      operation: uiStatusItems.id,
      cli: { path: ['ui', 'status-items'] },
      render: { _tag: 'Text', lines: [{ each: '', lines: ['{text}'], empty: 'no status item has a text now' }] },
    },
    {
      _tag: 'Tool',
      operation: uiContextCards.id,
      cli: { path: ['ui', 'context-cards'] },
      render: {
        _tag: 'Text',
        lines: [
          {
            each: '',
            empty: 'no context card has anything to say for this thread now',
            lines: [
              '{title}[[: {summary}]][[ · {delta}]]',
              { when: '{needs}', lines: ['  needs you: {needs}'] },
              { each: 'rows', lines: ['  {label}[[ — {value}]]'] },
            ],
          },
        ],
      },
    },
    {
      _tag: 'Internal',
      operation: uiContextCardsLate.id,
      reason: 'the page follows unfinished cards together. The CLI reads them with `notre ui context-cards`',
    },
    {
      _tag: 'Internal',
      operation: uiContextCardsChanges.id,
      reason: 'wakes a page’s context column when a card’s watched data changes; `notre ui context-cards` reads the cards themselves',
    },
    {
      _tag: 'Tool',
      operation: uiThreadBands.id,
      cli: { path: ['ui', 'thread-bands'], capabilities: [] },
      render: { _tag: 'Text', lines: [{ each: '', lines: ['{title}: {text} ({state})'], empty: 'no band has anything to say for this thread now' }] },
    },
    {
      _tag: 'Internal',
      operation: uiThreadBandsChanges.id,
      reason: 'wakes a page’s one line above the composer when a band’s watched data changes; `notre ui thread-bands` reads the bands themselves',
    },
    { _tag: 'Internal', operation: uiModule.id, reason: 'serves plugin UI files to a page; not a tool an agent or a person calls directly' },
    { _tag: 'Internal', operation: uiOperations.id, reason: 'serves the loaded operation ids a page reads to decide which slot items draw' },
  ],
})

export const uiHostPlugin = (options: UiHostOptions = {}) =>
  definePlugin({
    id: 'ui-host',
    version: '0.1.0',
    operations: uiHostOperations,
    setup: Effect.gen(function* () {
      const folders = options.folders ?? {}
      const read = yield* makeUiReader
      const shared = shareRuns()

      return [
        // Exposure marks apply only when the mcp plugin (tools.exposed) is loaded.
        whenLoaded(exposures),
        contribute(uiContributions).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) }),
        contribute(uiContributions).finalize({ name: 'sendable', band: 'outermost', map: keepSendable }),
        contribute(uiOperations).impl({
          name: 'served',
          strength: 'default',
          run: () =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const grant = yield* CallerGrant
              const named = idsNamedBy(yield* declarations(kernel))
              const listed = (yield* kernel.operations).filter(operation => reachable({ operation, named, grant }))

              return {
                queries: listed.filter(operation => operation.kind === 'query').map(operation => operation.id),
                others: listed.filter(operation => operation.kind !== 'query').map(operation => operation.id),
              }
            }),
        }),
        // Each item's and card's query is read through the kernel by operation id, so the host knows no plugin's query.
        contribute(uiStatusItems).impl({
          name: 'status-items',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const read = readBy(kernel)
              return yield* StatusItems.read(read, {
                threadId: input.threadId,
                probe: input.probe === true,
                includeHidden: input.includeHidden === true,
                timeoutMillis: input.timeoutMillis,
                words: yield* statusWords(read, input.locale),
              })
            }),
        }),
        contribute(uiContextCards).impl({
          name: 'context-cards',
          strength: 'default',
          run: input =>
            Effect.flatMap(Kernel, kernel =>
              ContextCards.read(shared(readBy(kernel)), {
                threadId: input.threadId,
                since: input.since ?? null,
                timeoutMillis: input.timeoutMillis,
                cards: input.cards,
              }),
            ),
        }),
        contribute(uiContextCardsLate).impl({
          name: 'context-cards',
          strength: 'default',
          run: input =>
            Stream.unwrap(
              Effect.map(Kernel, kernel =>
                ContextCards.late(shared(readBy(kernel)), { threadId: input.threadId, since: input.since ?? null, cards: input.cards }),
              ),
            ),
        }),
        contribute(uiContextCardsChanges).impl({
          name: 'context-cards',
          strength: 'default',
          run: input =>
            Stream.unwrap(
              Effect.flatMap(Kernel, kernel =>
                declarations(kernel).pipe(
                  Effect.map(answer =>
                    ContextCards.changes((operation, payload) => kernel.streamEncoded(operation, payload), ContextCards.of(answer), input.threadId),
                  ),
                  Effect.catchCause(() => Effect.succeed(Stream.empty)),
                ),
              ),
            ),
        }),
        contribute(uiThreadBands).impl({
          name: 'thread-bands',
          strength: 'default',
          run: input => Effect.flatMap(Kernel, kernel => ThreadBands.read(shared(readBy(kernel)), input.threadId, input.part)),
        }),
        contribute(uiThreadBandsChanges).impl({
          name: 'thread-bands',
          strength: 'default',
          run: input =>
            Stream.unwrap(
              Effect.flatMap(Kernel, kernel =>
                declarations(kernel).pipe(
                  Effect.map(answer =>
                    ThreadBands.changes((operation, payload) => kernel.streamEncoded(operation, payload), ThreadBands.of(answer), input.threadId),
                  ),
                  Effect.catchCause(() => Effect.succeed(Stream.empty)),
                ),
              ),
            ),
        }),
        contribute(uiModule).impl({ name: 'plugin-folder', strength: 'default', run: input => read(folders[input.plugin], input) }),
      ]
    }),
  })
