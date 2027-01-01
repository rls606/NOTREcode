import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { withInvocation } from '@notrecode/kernel/invocation'
import { runsPlugin } from '@notrecode/runs'
import { personOnlyPlugin } from '@notrecode/runtime-contracts/person-only'
import { RuntimeServerAddress } from '@notrecode/runtime-contracts/services'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Fiber, type FileSystem, type Path, Result, type Scope } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import type { SqlClient } from 'effect/sql'
import { placeOf } from '../src/address.ts'
import { BrowserUse } from '../src/contracts.ts'
import { browserUsePlugin } from '../src/plugin.ts'
import { agentOf, chrome, database, exposureBase, owner, refusal, site, standIn } from './harness.ts'

/**
 * An agent in the owner's Chrome with the settings the plugin starts with: every website, no question before a page or a
 * button. Files, local addresses, protected fields and a lasting stop have their own rules.
 */
const t1 = { threadId: 't1' }
const byAgent = withInvocation(agentOf('t1'))

const test = (
  title: string,
  body: () => Effect.Effect<void, unknown, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | SqlClient.SqlClient | Scope.Scope>,
) => it.effect(title, () => body().pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)))

/** A thread with a page open: nobody was asked, or this would never return. */
const working = Effect.fn('working')(function* (options?: Parameters<typeof chrome>[0]) {
  const it = yield* chrome(options)
  const openAt = (url: string) => it.kernel.invoke(BrowserUse.open, { ...t1, url }).pipe(byAgent)
  yield* openAt(`${site}/cart`)
  const did = Effect.map(it.ran, calls => calls.map(({ name }) => name))

  return { ...it, openAt, did }
})

describe('an agent in the owner’s Chrome', () => {
  test('opens any website and uses its buttons without a question', () =>
    Effect.gen(function* () {
      const { kernel, openAt, ran, session } = yield* working()
      const [first] = yield* ran
      assert.deepInclude(first?.input, { action: 'new', url: `${site}/cart` })
      assert.notProperty(first?.input, 'allowedOrigins', 'Browse gets no list of sites')
      assert.deepStrictEqual(yield* session, { _tag: 'Acting', site: 'shop.example', note: '' })

      yield* kernel.invoke(BrowserUse.click, { ...t1, ref: 'e2' }).pipe(byAgent)
      yield* kernel.invoke(BrowserUse.press, { ...t1, key: 'Enter' }).pipe(byAgent)
      yield* kernel.invoke(BrowserUse.fill, { ...t1, ref: 'e3', value: 'one\ntwo' }).pipe(byAgent)
      yield* kernel.invoke(BrowserUse.choose, { ...t1, ref: 'e5', value: 'Pay now' }).pipe(byAgent)
      yield* openAt('https://news.example/today')
      assert.deepStrictEqual(yield* session, { _tag: 'Acting', site: 'news.example', note: '' })
      const acts = (yield* ran).filter(({ name }) => ['click', 'press', 'fill', 'select', 'navigate'].includes(name)).map(({ name }) => name)
      assert.deepStrictEqual(acts, ['click', 'press', 'fill', 'select', 'navigate'])
    }))

  test('says on the card, without a question, that the extension is another version than the one tried', () =>
    Effect.gen(function* () {
      const { session } = yield* working({ page: { extension: '0.6.1' } })
      const shown = yield* session
      assert.include(shown._tag === 'Acting' ? shown.note : '', 'is version 0.6.1, and this plugin was tried with 0.5.2')
    }))

  test('uses only the listed sites once the owner switches that on, and none while the list is empty', () =>
    Effect.gen(function* () {
      const listed = yield* working({ sites: [site], onlyListedSites: true })
      assert.deepInclude((yield* listed.ran)[0]?.input, { allowedOrigins: [site] })
      assert.strictEqual(yield* refusal(listed.openAt('https://news.example')), 'site-not-listed')

      const none = yield* chrome({ onlyListedSites: true })
      assert.strictEqual(yield* refusal(none.kernel.invoke(BrowserUse.open, { ...t1, url: site }).pipe(byAgent)), 'no-sites')
      assert.deepStrictEqual(yield* none.ran, [])
    }))
})

describe('what an agent never reaches in the owner’s Chrome', () => {
  test('a file, a page of Chrome or of an extension, by its address or after a click', () =>
    Effect.gen(function* () {
      const { kernel, openAt, now, did } = yield* working()
      for (const url of [
        'file:///etc/passwd',
        'chrome://settings',
        'chrome-extension://abc/page.html',
        'javascript:alert(1)',
        'data:text/html,x',
        'view-source:https://a.example',
        'about:blank',
        'nonsense',
      ])
        assert.strictEqual(yield* refusal(openAt(url)), 'closed-address', url)
      assert.notInclude(yield* did, 'navigate')

      yield* now({ url: 'file:///Users/owner/notes.txt' })
      const acts = [
        refusal(kernel.invoke(BrowserUse.read, t1).pipe(byAgent)),
        refusal(kernel.invoke(BrowserUse.picture, t1).pipe(byAgent)),
        refusal(kernel.invoke(BrowserUse.click, { ...t1, ref: 'e1' }).pipe(byAgent)),
        refusal(kernel.invoke(BrowserUse.scroll, { ...t1, by: 10 }).pipe(byAgent)),
        refusal(kernel.invoke(BrowserUse.wait, { ...t1, text: 'Orders' }).pipe(byAgent)),
      ]
      for (const act of acts) assert.strictEqual(yield* act, 'closed-address')
      for (const tool of ['snapshot', 'screenshot', 'click', 'scroll']) assert.notInclude(yield* did, tool)
    }))

  test('protects the configured listener without markup and refuses sign-in links before navigating', () =>
    Effect.gen(function* () {
      const sites = ['http://localhost:9000', 'http://127.0.0.1:9000', 'https://work.local:9000']
      const { kernel, openAt, now, did } = yield* working({ sites })
      assert.strictEqual(yield* refusal(openAt('https://paired.example/#login=example')), 'closed-address')
      // An installation invitation (`#join=`, plans/work/instance-invites.md IF9) opens a join request on load too.
      assert.strictEqual(yield* refusal(openAt('https://paired.example/#join=example')), 'closed-address')
      assert.strictEqual(yield* refusal(openAt('https://paired.example/mcp/oauth/callback?state=example')), 'closed-address')
      assert.notInclude(yield* did, 'navigate')
      for (const url of sites) {
        yield* now({ url })
        assert.strictEqual(yield* refusal(kernel.invoke(BrowserUse.press, { ...t1, key: 'Enter' }).pipe(byAgent)), 'closed-address', url)
      }
      assert.notInclude(yield* did, 'press')
    }).pipe(Effect.provideService(RuntimeServerAddress, { host: 'work.local', port: 9000 })))

  test('checks the served page before the workbench mounts after a redirect on any host', () =>
    Effect.gen(function* () {
      const sites = ['http://localhost:9000', 'http://127.0.0.1:9000', 'https://work.local', 'https://paired.example']
      const { kernel, now, did } = yield* working({ sites })
      for (const url of sites) {
        yield* now({ ownPage: 'loading', url })
        const click = kernel.invoke(BrowserUse.click, { ...t1, ref: 'e2' }).pipe(byAgent)
        assert.strictEqual(yield* refusal(click), 'closed-address', url)
      }
      assert.notInclude(yield* did, 'click')
    }))

  test('look only allows reading, scrolling and closing but no inputs on NOTREcode', () =>
    Effect.gen(function* () {
      const { kernel, now, did } = yield* working()
      yield* now({ ownPage: 'yes' })
      yield* kernel.invoke(BrowserUse.read, t1).pipe(byAgent)
      yield* kernel.invoke(BrowserUse.picture, t1).pipe(byAgent)
      yield* kernel.invoke(BrowserUse.scroll, { ...t1, by: 80 }).pipe(byAgent)
      for (const act of [
        kernel.invoke(BrowserUse.click, { ...t1, ref: 'e2' }),
        kernel.invoke(BrowserUse.press, { ...t1, key: 'Enter' }),
        kernel.invoke(BrowserUse.fill, { ...t1, ref: 'e3', value: 'yes' }),
        kernel.invoke(BrowserUse.choose, { ...t1, ref: 'e5', value: 'M' }),
      ])
        assert.strictEqual(yield* refusal(act.pipe(byAgent)), 'closed-address')
      yield* kernel.invoke(BrowserUse.stop, t1).pipe(byAgent)
      for (const tool of ['click', 'press', 'fill', 'select']) assert.notInclude(yield* did, tool)
    }))

  test('everything allows a button and key on NOTREcode and still rejects an unknown page', () =>
    Effect.gen(function* () {
      const { kernel, now, did } = yield* working({ ownPage: 'everything' })
      yield* now({ ownPage: 'yes' })
      yield* kernel.invoke(BrowserUse.click, { ...t1, ref: 'e2' }).pipe(byAgent)
      yield* kernel.invoke(BrowserUse.press, { ...t1, key: 'Enter' }).pipe(byAgent)
      assert.include(yield* did, 'click')
      assert.include(yield* did, 'press')
      yield* now({ ownPage: 'unknown' })
      assert.strictEqual(yield* refusal(kernel.invoke(BrowserUse.read, t1).pipe(byAgent)), 'closed-address')
    }))

  test('closed protects NOTREcode’s own page, and a page Browse cannot tell from it', () =>
    Effect.gen(function* () {
      const { kernel, now, did } = yield* working({ ownPage: 'closed' })
      for (const ownPage of ['yes', 'unknown'] as const) {
        yield* now({ ownPage })
        const acts = [
          refusal(kernel.invoke(BrowserUse.read, t1).pipe(byAgent)),
          refusal(kernel.invoke(BrowserUse.picture, t1).pipe(byAgent)),
          refusal(kernel.invoke(BrowserUse.click, { ...t1, ref: 'e2' }).pipe(byAgent)),
          refusal(kernel.invoke(BrowserUse.press, { ...t1, key: 'Enter' }).pipe(byAgent)),
          refusal(kernel.invoke(BrowserUse.fill, { ...t1, ref: 'e3', value: 'yes' }).pipe(byAgent)),
          refusal(kernel.invoke(BrowserUse.choose, { ...t1, ref: 'e5', value: 'M' }).pipe(byAgent)),
        ]
        for (const act of acts) assert.strictEqual(yield* act, 'closed-address', ownPage)
      }
      for (const tool of ['snapshot', 'screenshot', 'click', 'press', 'fill', 'select']) assert.notInclude(yield* did, tool)
    }))

  test('a password, code or card field, while the rest of that page stays open to it', () =>
    Effect.gen(function* () {
      const { kernel, now, ran } = yield* working()
      const fill = (ref: string) => refusal(kernel.invoke(BrowserUse.fill, { ...t1, ref, value: 'x' }).pipe(byAgent))
      assert.strictEqual(yield* fill('e4'), 'private-field', 'by its label, “Card number”')
      yield* now({ privateFields: 1 })
      assert.strictEqual(yield* fill('e3'), 'done', 'the one private field is the labelled one')
      yield* now({ privateFields: 2 })
      assert.strictEqual(yield* fill('e3'), 'private-field', 'another one has no label that says so: it may be this one')
      yield* now({ privateFields: 0, waitFails: 'The page is paused.' })
      assert.strictEqual(yield* fill('e3'), 'private-field', 'Browse cannot tell')
      yield* now({ privateFields: 2 })
      yield* kernel.invoke(BrowserUse.click, { ...t1, ref: 'e1' }).pipe(byAgent)
      assert.lengthOf(
        (yield* ran).filter(({ name }) => name === 'fill'),
        1,
      )
    }))
})

describe('an address of the owner’s own computer or network', () => {
  const router = 'http://192.168.1.1/admin'

  test('is asked about once for a thread, and a yes holds for that address alone', () =>
    Effect.gen(function* () {
      const { kernel, openAt, question, answer, asked, ran } = yield* working()
      const running = yield* Effect.forkChild(refusal(openAt(router)), { startImmediately: true })
      const shown = yield* question
      assert.strictEqual(shown.question, 'Let the agent open 192.168.1.1, on this computer or your own network?')
      assert.notInclude(
        (yield* ran).map(({ name }) => name),
        'navigate',
        'it opens after the yes',
      )
      yield* answer('yes')
      assert.strictEqual(yield* Fiber.join(running), 'done')
      yield* kernel.invoke(BrowserUse.read, t1).pipe(byAgent)
      yield* openAt('http://192.168.1.1/status')
      assert.isTrue(Result.isFailure(yield* asked(openAt('http://localhost:3000'), 'no')), 'another address is another question')
    }))

  test('stays closed after a no, without another question, while websites stay open', () =>
    Effect.gen(function* () {
      const { openAt, asked } = yield* working()
      assert.isTrue(Result.isFailure(yield* asked(openAt(router), 'no')))
      assert.strictEqual(yield* refusal(openAt(router)), 'refused')
      yield* openAt('https://news.example')
    }))

  test('is asked about too when a website leads there', () =>
    Effect.gen(function* () {
      const { kernel, now, asked } = yield* working()
      yield* now({ url: router })
      assert.isTrue(Result.isFailure(yield* asked(kernel.invoke(BrowserUse.click, { ...t1, ref: 'e2' }).pipe(byAgent), 'no')))
      assert.strictEqual(yield* refusal(kernel.invoke(BrowserUse.read, t1).pipe(byAgent)), 'refused')
    }))

  test('as the first page of a thread opens after a yes, and a no is no lasting stop', () =>
    Effect.gen(function* () {
      const { kernel, asked, session, ran } = yield* chrome()
      const open = kernel.invoke(BrowserUse.open, { ...t1, url: router }).pipe(byAgent)
      assert.isTrue(Result.isFailure(yield* asked(open, 'no')))
      assert.deepStrictEqual(yield* session, { _tag: 'None' })
      assert.deepStrictEqual(yield* ran, [])
      yield* kernel.invoke(BrowserUse.open, { ...t1, url: site }).pipe(byAgent)
      assert.strictEqual((yield* session)._tag, 'Acting')
    }))

  test('needs no question when the owner listed it', () =>
    Effect.gen(function* () {
      const { openAt } = yield* working({ sites: ['http://192.168.1.1'] })
      yield* openAt(router)
    }))

  test('a Tailscale name opens like a website by default, and is asked about once the owner switches that off', () =>
    Effect.gen(function* () {
      const tailnet = 'https://server.tail1234.ts.net:8444/'
      const { openAt } = yield* working()
      yield* openAt(tailnet)
      const strict = yield* working({ tailnetAsPublic: false })
      const running = yield* Effect.forkChild(refusal(strict.openAt(tailnet)), { startImmediately: true })
      assert.strictEqual((yield* strict.question).question, 'Let the agent open server.tail1234.ts.net:8444, on this computer or your own network?')
      yield* strict.answer('no')
      assert.strictEqual(yield* Fiber.join(running), 'refused')
    }))

  it.effect('with Tailscale names as websites, the rest of the owner’s network is still local', () =>
    Effect.gen(function* () {
      const asWeb = { tailnetAsPublic: true }
      assert.strictEqual(yield* placeOf('https://server.tail1234.ts.net', asWeb), 'web')
      assert.strictEqual(yield* placeOf('https://server.tail1234.ts.net.', asWeb), 'web')
      for (const address of [
        'http://localhost:7340',
        'http://127.0.0.1',
        'http://192.168.1.1',
        'http://100.64.0.1',
        'http://[fd00::1]',
        'http://nas.local',
        'http://router',
      ])
        assert.strictEqual(yield* placeOf(address, asWeb), 'local', address)
    }),
  )

  it.effect('is told from a website however it is written', () =>
    Effect.gen(function* () {
      const places = {
        web: ['https://shop.example', 'http://93.184.215.14/', 'https://localhost.example.com', 'https://[2606:2800:21f:cb07:6820:80da:af6b:8b2c]/'],
        local: [
          'http://localhost:7340',
          'http://localhost.:7340',
          'http://app.localhost',
          'http://127.0.0.1',
          'http://127.1',
          'http://2130706433',
          'http://0x7f.0.0.1',
          'http://0.0.0.0',
          'http://[::1]:7340',
          'http://[::ffff:127.0.0.1]',
          'http://10.0.0.5',
          'http://172.16.0.1',
          'http://169.254.169.254/latest/meta-data',
          'http://100.64.0.1',
          'http://[fd00::1]',
          'http://[fe80::1]',
          'http://router',
          'http://nas.local',
          'http://server.tail1234.ts.net',
        ],
        closed: ['file:///etc/passwd', 'chrome://version', 'ftp://shop.example', 'blob:https://shop.example/1', 'nonsense'],
        empty: ['', 'about:blank', 'chrome-error://chromewebdata/'],
      }
      for (const [place, addresses] of Object.entries(places)) for (const address of addresses) assert.strictEqual(yield* placeOf(address), place, address)
    }),
  )
})

describe('a stop by the owner', () => {
  const cancelled = "the user dismissed the browser's debugging bar"

  test('holds without any setting on: no page opens until they lift it, also after a restart', () =>
    Effect.gen(function* () {
      const browse = yield* standIn()
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { kernel, openAt } = yield* working({ browse })
          yield* browse.now({ gone: cancelled })
          assert.strictEqual(yield* refusal(kernel.invoke(BrowserUse.read, t1).pipe(byAgent)), 'stopped')
          yield* browse.now({ gone: null })
          assert.strictEqual(yield* refusal(openAt(site)), 'stopped')
        }),
      )
      const { kernel, session } = yield* chrome({ browse })
      const open = kernel.invoke(BrowserUse.open, { ...t1, url: site }).pipe(byAgent)
      assert.deepStrictEqual(yield* session, { _tag: 'Ended', reason: 'you pressed Cancel in Chrome' })
      assert.strictEqual(yield* refusal(open), 'stopped')
      yield* kernel.invoke(BrowserUse.goOn, t1).pipe(withInvocation(owner))
      yield* open
    }))

  test('holds after a restart too when they pressed Cancel and the agent did nothing since', () =>
    Effect.gen(function* () {
      const browse = yield* standIn()
      yield* Effect.scoped(Effect.andThen(working({ browse }), browse.now({ gone: cancelled })))
      const { session } = yield* chrome({ browse })
      assert.deepStrictEqual(yield* session, { _tag: 'Ended', reason: 'you pressed Cancel in Chrome' })
    }))

  test('leaves nothing behind when the agent stopped by itself', () =>
    Effect.gen(function* () {
      const browse = yield* standIn()
      yield* Effect.scoped(Effect.flatMap(working({ browse }), ({ kernel }) => kernel.invoke(BrowserUse.stop, t1).pipe(byAgent)))
      const { session } = yield* chrome({ browse })
      assert.deepStrictEqual(yield* session, { _tag: 'None' })
    }))

  test('holds for the threads its agent makes, and for no thread beside it', () =>
    Effect.gen(function* () {
      const { command } = yield* standIn()
      const kernel = yield* makeKernelWithBus([exposureBase, uiHostPlugin(), threadsPlugin, runsPlugin(), personOnlyPlugin, browserUsePlugin({ command })])
      const made = (title: string, parent?: string) =>
        Effect.map(kernel.invoke(threadsCreate, { title, ...(parent === undefined ? {} : { parent }) }).pipe(withInvocation(owner)), ({ id }) => id)
      const lead = yield* made('Order the parts')
      const helper = yield* made('Compare the prices', lead)
      const below = yield* made('Read one page', helper)
      const beside = yield* made('Plan the week')
      const openIn = (threadId: string) => Effect.result(kernel.invoke(BrowserUse.open, { threadId, url: site }).pipe(withInvocation(agentOf(threadId))))
      yield* kernel.invoke(BrowserUse.stop, { threadId: lead }).pipe(withInvocation(owner))

      for (const thread of [helper, below]) {
        const said = yield* openIn(thread)
        assert.include(Result.isFailure(said) ? String(said.failure.message) : '', 'they stopped it in “Order the parts”')
      }
      assert.isTrue(Result.isSuccess(yield* openIn(beside)))
      yield* kernel.invoke(BrowserUse.goOn, { threadId: lead }).pipe(withInvocation(owner))
      assert.isTrue(Result.isSuccess(yield* openIn(below)))
    }))
})
