import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { following } from '@notrecode/kernel/following'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { defineTexts, render } from '@notrecode/runtime-contracts/texts'
import { textsCatalogue, textsChanges, textsReader } from '@notrecode/runtime-contracts/texts-reads'
import { connect } from '@notrecode/transport/client'
import { layerStaticTokens, serve } from '@notrecode/transport'
import { Effect, Fiber, PubSub, Queue, Ref, Schedule, Schema, Stream } from 'effect'
import { KernelClient } from '../src/client.ts'
import { followReads } from '../src/followed-reads.ts'
import { followTexts, readerOf } from '../src/texts.ts'

/**
 * A view's words in its reader's language (`@notrecode/web-plugin/texts`): the language and one plugin's messages are read
 * once for the page, kept while nothing changes, and read again when `texts.changes` says a `texts.*` setting changed, so an open view
 * switches language with no reload. A real kernel and server answer with the `texts` plugin's shapes.
 */

const weather = defineTexts('weather', { rain: 'Rain in {city}' })

const TextsChange = Schema.Struct({ key: Schema.String })

const start = Effect.fnUntraced(function* () {
  const lang = yield* Ref.make('en')
  const reads = yield* Ref.make(0)
  const written = yield* PubSub.unbounded<typeof TextsChange.Type>()
  const plugin = definePlugin({
    id: 'texts',
    version: '1.0.0',
    operations: [textsReader, textsCatalogue, textsChanges],
    setup: Effect.succeed([
      contribute(textsReader).impl({
        name: 'impl',
        run: () => Effect.map(Ref.get(lang), chosen => ({ lang: chosen, source: 'person' as const })),
      }),
      contribute(textsCatalogue).impl({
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
      contribute(textsChanges).impl({
        name: 'impl',
        run: () =>
          Stream.unwrap(
            Effect.gen(function* () {
              const subscription = yield* PubSub.subscribe(written)
              yield* following(textsChanges)

              return Stream.fromSubscription(subscription)
            }),
          ),
      }),
    ]),
  })
  const kernel = yield* makeKernel([plugin])
  const server = yield* serve({ expose: [textsReader.id, textsCatalogue.id, textsChanges.id], port: 0 }).pipe(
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

        // The person goes back to English: `texts.changes` says so and the open view follows.
        yield* Ref.set(t.lang, 'en')
        yield* PubSub.publish(t.written, { key: 'texts.people' })
        assert.strictEqual(yield* Queue.take(seen), 'Rain in Lyon', 'the English in the code, no reload')
        yield* Fiber.interrupt(first)
      }).pipe(Effect.scoped),
    )
  })
})
