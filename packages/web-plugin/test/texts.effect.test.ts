import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { following } from '@notrecode/kernel/following'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { defineTexts, render } from '@notrecode/runtime-contracts/texts'
import { connect } from '@notrecode/transport/client'
import { layerStaticTokens, serve } from '@notrecode/transport'
import { Effect, Fiber, PubSub, Queue, Ref, Schedule, Schema, Stream } from 'effect'
import { KernelClient } from '../src/client.ts'
import { followReads } from '../src/followed-reads.ts'
import { followTexts, readerOf } from '../src/texts.ts'

/**
 * A view's words in its reader's language (`@notrecode/web-plugin/texts`): the language and one plugin's messages are read
 * once for the page, kept while nothing changes, and read again when a `texts.*` setting changes, so an open view
 * switches language with no reload. A real kernel and server answer with the `texts` plugin's shapes.
 */

const weather = defineTexts('weather', { rain: 'Rain in {city}' })

const reader = defineOperation({
  id: 'texts.reader',
  kind: 'query',
  input: Schema.Struct({ locale: Schema.optionalKey(Schema.Array(Schema.String)) }),
  output: Schema.Struct({ lang: Schema.String, source: Schema.String }),
})
const catalogue = defineOperation({
  id: 'texts.catalogue',
  kind: 'query',
  input: Schema.Struct({ plugin: Schema.String, lang: Schema.String }),
  output: Schema.Struct({ plugin: Schema.String, lang: Schema.String, hash: Schema.String, entries: Schema.Record(Schema.String, Schema.String) }),
})
const ConfigChange = Schema.Struct({ key: Schema.String, scope: Schema.String, value: Schema.NullOr(Schema.Json) })
const changes = defineOperation({ id: 'config.changes', kind: 'subscription', input: Schema.Struct({}), output: ConfigChange })

const start = Effect.fnUntraced(function* () {
  const lang = yield* Ref.make('en')
  const reads = yield* Ref.make(0)
  const written = yield* PubSub.unbounded<typeof ConfigChange.Type>()
  const plugin = definePlugin({
    id: 'texts',
    version: '1.0.0',
    operations: [reader, catalogue, changes],
    setup: Effect.succeed([
      contribute(reader).impl({
        name: 'impl',
        run: () => Effect.map(Ref.get(lang), chosen => ({ lang: chosen, source: 'person' })),
      }),
      contribute(catalogue).impl({
        name: 'impl',
        run: input =>
          Effect.as(
            Ref.update(reads, count => count + 1),
            {
              plugin: input.plugin,
              lang: input.lang,
              hash: input.lang,
              entries: input.lang === 'fr' ? { 'weather.rain': 'Pluie à {city}' } : {},
            },
          ),
      }),
      contribute(changes).impl({
        name: 'impl',
        run: () =>
          Stream.unwrap(
            Effect.gen(function* () {
              const subscription = yield* PubSub.subscribe(written)
              yield* following(changes)

              return Stream.fromSubscription(subscription)
            }),
          ),
      }),
    ]),
  })
  const kernel = yield* makeKernel([plugin])
  const server = yield* serve({ expose: ['texts.reader', 'texts.catalogue', 'config.changes'], port: 0 }).pipe(
    Effect.provideService(Kernel, kernel),
    Effect.provide(layerStaticTokens(new Map([['owner-token', { participant: { id: 'owner', kind: 'human' }, scope: {} }]]))),
  )
  const client = yield* followReads(yield* connect(server.wsUrl, { token: 'owner-token', reconnect: Schedule.spaced('10 millis') }))

  return { client, lang, reads, written }
})

const rain = (texts: Parameters<typeof readerOf>[1]) => render(weather.rain({ city: 'Lyon' }), readerOf(weather, texts))

describe('a view reads its words in the reader’s language', () => {
  it.layer(NodeSocket.layerWebSocketConstructor, { excludeTestServices: true })(it => {
    it.effect('switches at once when a texts setting changes, and asks nothing while none does', () =>
      Effect.gen(function* () {
        const t = yield* start()
        yield* Ref.set(t.lang, 'fr')
        const seen = yield* Queue.unbounded<string>()
        const first = yield* followTexts(weather).pipe(
          Stream.runForEach(texts => Queue.offer(seen, rain(texts))),
          Effect.provideService(KernelClient, t.client),
          Effect.forkScoped,
        )
        assert.strictEqual(yield* Queue.take(seen), 'Pluie à Lyon', 'the person’s French')

        // A second view of the same plugin reads the kept answers: the server was asked once.
        const second = yield* followTexts(weather).pipe(Stream.take(1), Stream.runCollect, Effect.provideService(KernelClient, t.client))
        assert.strictEqual(rain(second[0] ?? { lang: 'en', entries: {} }), 'Pluie à Lyon')
        assert.strictEqual(yield* Ref.get(t.reads), 1, 'two views, one catalogue read')

        // Another setting changes: the words stay; the person goes back to English: the open view follows.
        yield* PubSub.publish(t.written, { key: 'web.clockStyle', scope: 'installation', value: '24h' })
        yield* Ref.set(t.lang, 'en')
        yield* PubSub.publish(t.written, { key: 'texts.people', scope: 'installation', value: { local: {} } })
        assert.strictEqual(yield* Queue.take(seen), 'Rain in Lyon', 'the English in the code, no reload')
        yield* Fiber.interrupt(first)
      }).pipe(Effect.scoped),
    )
  })
})
