import { makeCatalogue, type Reader, type TextsCarrier, textsDefinition } from '@notrecode/runtime-contracts/texts'
import { encodedOperation } from '@notrecode/transport/client'
import { Effect, Option, Schema, Stream } from 'effect'
import { KernelClient } from './client.ts'
import { followRead } from './followed-reads.ts'

/**
 * A view's words in its reader's language (`plans/work/i18n.md`, T1d): the `texts` plugin names the language
 * (`texts.reader`, the person's own choice, else the installation's, else the browser's languages) and one plugin's merged
 * messages in it (`texts.catalogue`). Both are kept for the page until a `texts.*` setting changes or a generation swaps
 * (`followRead`), so a redraw asks nothing. Without the `texts` plugin every view reads the English in its code.
 */

/** What a model keeps of its reader: the language and, unless English, one plugin's messages. Plain data. */
export const ReaderTexts = Schema.Struct({ lang: Schema.String, entries: Schema.Record(Schema.String, Schema.String) })
export type ReaderTexts = typeof ReaderTexts.Type

/** The English in the code: before the first answer, and for good when the `texts` plugin is off. */
export const englishTexts: ReaderTexts = { lang: 'en', entries: {} }

const ReaderAnswer = Schema.Struct({ lang: Schema.String })
const CatalogueAnswer = Schema.Struct({ entries: Schema.Record(Schema.String, Schema.String) })

const changes = encodedOperation('config.changes', 'subscription')
const settingChange = Schema.decodeUnknownOption(Schema.Struct({ key: Schema.String }))
const textsChange = (event: Schema.Json) => Option.exists(settingChange(event), ({ key }) => key.startsWith('texts.'))
// Every setting change drops them, with no filter: a view's own `config.changes` stream then drops them before its next
// read (`followReads`), so the read after a `texts.*` event is never the kept one. Settings change rarely.
const follows = ['texts.reader', 'texts.catalogue'].map(read => ({ read, changes: changes.id, writes: 'texts.' }))

/** The browser's languages, first choice first; none outside a browser. */
const browserLanguages = (): ReadonlyArray<string> => globalThis.navigator?.languages ?? []

const readTexts = (plugin: string) =>
  Effect.gen(function* () {
    const client = yield* KernelClient
    yield* Effect.forEach(follows, follow => followRead({ client, follow }), { discard: true })
    const reader = yield* client.invokeById('texts.reader', { locale: [...browserLanguages()] }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(ReaderAnswer)))
    if (reader.lang === 'en') return englishTexts
    const catalogue = yield* client
      .invokeById('texts.catalogue', { plugin, lang: reader.lang })
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(CatalogueAnswer)))

    return { lang: reader.lang, entries: catalogue.entries }
  }).pipe(Effect.orElseSucceed(() => englishTexts))

/** The reader's texts for `texts`'s plugin now, then again after each change of a `texts.*` setting: a live switch. */
export const followTexts = (texts: TextsCarrier): Stream.Stream<ReaderTexts, never, KernelClient> =>
  Stream.unwrap(
    KernelClient.use(client =>
      Effect.succeed(
        Stream.concat(
          Stream.make(undefined),
          client.stream(changes, {}).pipe(
            Stream.filter(textsChange),
            Stream.catchCause(() => Stream.empty),
          ),
        ),
      ),
    ),
  ).pipe(
    Stream.switchMap(() => Stream.fromEffect(readTexts(texts[textsDefinition].plugin))),
    Stream.changesWith((a, b) => a.lang === b.lang && JSON.stringify(a.entries) === JSON.stringify(b.entries)),
  )

const readers = new WeakMap<ReaderTexts, Reader>()

/** The `Reader` a view renders with, built once per kept answer. */
export const readerOf = (texts: TextsCarrier, kept: ReaderTexts): Reader => {
  const known = readers.get(kept)
  if (known !== undefined) return known
  const reader: Reader =
    kept.lang === 'en'
      ? { lang: 'en' }
      : { lang: kept.lang, catalogue: makeCatalogue([texts[textsDefinition]], [{ name: 'server', lang: kept.lang, entries: kept.entries }]) }
  readers.set(kept, reader)

  return reader
}
