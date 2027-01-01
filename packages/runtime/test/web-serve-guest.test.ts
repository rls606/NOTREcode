import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { OperationDenied, WireError } from '@notrecode/kernel/errors'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { threadsShare } from '@notrecode/members/contracts'
import { type MessagePart, messagesFind, messagesList, messagesSend, threadsCreate, threadsGet } from '@notrecode/threads/contracts'
import { connect } from '@notrecode/transport/client'
import { webGuestSignIn, webSignIn, webRedeem } from '@notrecode/web-auth/contracts'
import { Effect, FileSystem, Layer, Option, Path, Result, Schema } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { Runtime, server } from '../src/index.ts'
import { environment, platform, scratch } from './harness.ts'

/**
 * The `@guest` ceiling the runtime wires for an invitation's browser sessions, over a real `notre serve` server profile in a
 * temp home: `plugins/web-auth/src/builtin.ts` hands the resolver its ceiling names, and `server.ts` keeps the ceiling a browser
 * session brought instead of replacing it with `server.expose`. Neither half alone is safe: without the first a guest
 * cannot sign in at all, and without the second the guest is widened to everything the installation serves.
 */

const aliceToken = 'alice-token-h4'
const ownerToken = 'owner-token-h4'
const alice = human('alice', { correlationId: 'corr-h4-alice' })
const owner = human('owner', { correlationId: 'corr-h4-owner' })
/** The person at this machine, who owns every installation: they share the thread and mint its link. */
const local = human('local', { correlationId: 'corr-h4-local' })

/** One invitation's guests, and the thread it shares: the members rule scopes the thread, the ceiling the operations. */
const guestPrefix = 'guest:inv_h4'

/** A served installation that exposes `@guest` beside the ordinary groups, so only the credential's own ceiling narrows it. */
const servedConfig = {
  server: {
    host: '127.0.0.1',
    port: 0,
    expose: ['@default', '@ui', '@guest'],
    tokens: [{ token: 'secret:ALICE', participant: { id: 'alice', kind: 'human' } }],
  },
}

const serverLayer = (home: string) =>
  server({ project: null, pluginLoad: 'off' }).pipe(Layer.provide(environment({ NOTRECODE_HOME: home, NOTRECODE_SECRET_ALICE: aliceToken })))

const post = (options: { readonly url: string; readonly body: string; readonly headers?: Readonly<Record<string, string>> | undefined }) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const request = HttpClientRequest.post(options.url).pipe(HttpClientRequest.bodyText(options.body, 'application/json'))
    const sent = Object.entries(options.headers ?? {}).reduce((each, [name, value]) => HttpClientRequest.setHeader(each, name, value), request)
    const response = yield* client.execute(sent)

    return { status: response.status, body: yield* response.text }
  }).pipe(Effect.orDie)

const postInvoke = (options: { readonly url: string; readonly operation: string; readonly token: string; readonly body?: unknown }) =>
  post({
    url: `${options.url}/invoke/${options.operation}`,
    body: JSON.stringify(options.body ?? {}),
    headers: { authorization: `Bearer ${options.token}` },
  })

/**
 * The code a browser sends back: it lives in the fragment, next to the thread the invitation names. A guest link reads
 * `#join=`, a person's own sign-in link `#login=`.
 */
const codeOf = (link: string, marker: '#join=' | '#login=' = '#join='): string => {
  const at = link.indexOf(marker)
  assert.notStrictEqual(at, -1, `the link carries its code in the fragment after ${marker}`)
  return link.slice(at + marker.length)
}

/** Redeems a code over the served origin: what the page does with the link the invite plugin handed out. */
const redeem = (options: { readonly url: string; readonly code: string }) =>
  post({
    url: `${options.url}/web/login`,
    body: JSON.stringify({ code: options.code }),
    headers: { origin: options.url, 'content-type': 'application/json' },
  }).pipe(
    Effect.map(answer => {
      assert.strictEqual(answer.status, 200, answer.body)
      return Schema.decodeUnknownSync(Schema.fromJsonString(webRedeem.output))(answer.body)
    }),
  )

/** `approvals.getMode`'s answer: the mode in effect and where it was set. */
const ModeRead = Schema.fromJsonString(Schema.Struct({ mode: Schema.String, source: Schema.String }))
const modeOf = (answer: { readonly body: string }) => Schema.decodeUnknownSync(ModeRead)(answer.body)

interface GuestFindStage {
  readonly url: string
  readonly token: string
  readonly invited: { readonly id: string }
  readonly other: { readonly id: string }
}

/** The guest's own served installation: one invited thread, one thread it was not invited to, and the guest's session token. */
const withGuestFind = <A, E, R>(use: (stage: GuestFindStage) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    yield* dirs.writeJson(dirs.installationFile, servedConfig)
    return yield* Effect.gen(function* () {
      const kernel = yield* Kernel
      const running = Option.getOrThrow((yield* Runtime).server)
      const { invited, minted } = yield* invitation({ origin: running.url })
      const other = yield* kernel.invoke(threadsCreate, { title: 'Elsewhere' }).pipe(withInvocation(local))
      const send = (thread: string, parts: ReadonlyArray<MessagePart>) => kernel.invoke(messagesSend, { thread, parts }).pipe(withInvocation(local))
      yield* send(invited.id, [{ _tag: 'Text', text: 'findme visible' }])
      yield* send(invited.id, [{ _tag: 'ToolCall', callId: 'c1', tool: 'shell.run', input: { command: 'toolcallword' } }])
      yield* send(invited.id, [{ _tag: 'ToolResult', callId: 'c1', output: { stdout: 'toolresultword' }, isError: false }])
      yield* send(invited.id, [{ _tag: 'Text', text: 'x' }])
      yield* send(invited.id, [{ _tag: 'Text', text: 'x'.repeat(600) }])
      yield* send(invited.id, [{ _tag: 'Text', text: 'originalword shown only elsewhere', redacted: 'shownword in the words shown' }])
      yield* send(other.id, [{ _tag: 'Text', text: 'findme secret in the other thread' }])
      const session = yield* redeem({ url: running.url, code: codeOf(minted.link) })

      return yield* use({ url: running.url, token: session.token, invited, other })
    }).pipe(Effect.provide(serverLayer(dirs.home)))
  })

const decodeWire = Schema.decodeUnknownSync(Schema.fromJsonString(WireError))
const decodeFind = Schema.decodeUnknownSync(Schema.fromJsonString(messagesFind.output))

/**
 * A thread shared with one invitation's guests, and the link it minted: the kernel is in process here because
 * `web.guestSignIn` is Internal, so only the `invites` plugin's own setup calls it in production.
 */
const invitation = (options: { readonly origin: string }) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const invited = yield* kernel.invoke(threadsCreate, { title: 'Invited' }).pipe(withInvocation(local))
    yield* kernel.invoke(threadsShare, { thread: invited.id, with: `${guestPrefix}:*`, rights: ['read', 'queue'] }).pipe(withInvocation(local))
    const minted = yield* kernel
      .invoke(webGuestSignIn, {
        prefix: guestPrefix,
        ceiling: '@guest',
        maxUses: 1,
        ttlSeconds: 300,
        thread: invited.id,
        origin: options.origin,
      })
      .pipe(withInvocation(local))

    return { invited, minted }
  })

describe('a browser guest on a real notre serve', () => {
  it.layer(Layer.mergeAll(NodeSocket.layerWebSocketConstructor, FetchHttpClient.layer, platform), { excludeTestServices: true })(it => {
    it.effect(
      'web.guestSignIn mints a link that redeems into a numbered guest session calling @guest operations on its thread',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          yield* dirs.writeJson(dirs.installationFile, servedConfig)
          yield* Effect.gen(function* () {
            const running = Option.getOrThrow((yield* Runtime).server)
            const { invited, minted } = yield* invitation({ origin: running.url })
            assert.isTrue(minted.link.startsWith(`${running.url}/?thread=${invited.id}#join=`), 'the link names this server and thread')
            const code = codeOf(minted.link)

            const session = yield* redeem({ url: running.url, code })
            assert.deepStrictEqual(session.participant, { id: `${guestPrefix}:1`, kind: 'human' }, 'the first use is guest number 1')
            const replay = yield* post({
              url: `${running.url}/web/login`,
              body: JSON.stringify({ code }),
              headers: { origin: running.url, 'content-type': 'application/json' },
            })
            assert.strictEqual(replay.status, 401, 'the link signs in one browser')

            yield* Effect.scoped(
              Effect.gen(function* () {
                const client = yield* connect(running.wsUrl, { token: session.token })
                assert.strictEqual(client.participant.id, `${guestPrefix}:1`)
                assert.strictEqual((yield* client.invoke(threadsGet, { thread: invited.id })).id, invited.id)
                const sent = yield* client.invoke(messagesSend, { thread: invited.id, parts: [{ _tag: 'Text', text: 'joined' }] })
                assert.strictEqual(sent.thread, invited.id)
              }),
            )
          }).pipe(Effect.provide(serverLayer(dirs.home)))
        }).pipe(Effect.scoped),
      // A full runtime boot, the members and web-app migrations, a bind, a login round trip and a WebSocket call.
      15_000,
    )

    it.effect(
      'a guest session is refused every operation outside @guest, and a thread its invitation never shared',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          yield* dirs.writeJson(dirs.installationFile, servedConfig)
          yield* Effect.gen(function* () {
            const kernel = yield* Kernel
            const running = Option.getOrThrow((yield* Runtime).server)
            const { invited, minted } = yield* invitation({ origin: running.url })
            const other = yield* kernel.invoke(threadsCreate, { title: 'Elsewhere' }).pipe(withInvocation(local))
            const session = yield* redeem({ url: running.url, code: codeOf(minted.link) })

            yield* Effect.scoped(
              Effect.gen(function* () {
                const client = yield* connect(running.wsUrl, { token: session.token })
                // The family the invitation names: reads and sends on its thread pass before any refusal below.
                yield* client.invoke(threadsGet, { thread: invited.id })

                const create = yield* Effect.result(client.invoke(threadsCreate, { title: 'Mine now' }))
                assert.isTrue(Result.isFailure(create), 'threads.create is outside @guest')
                if (Result.isFailure(create)) {
                  assert.instanceOf(create.failure, OperationDenied)
                  assert.include(create.failure.reason, 'not exposed')
                }

                // A query outside @guest that no members rule guards: without the session's ceiling the door serves it.
                const explain = yield* postInvoke({
                  url: running.url,
                  operation: 'operations.explain',
                  token: session.token,
                  body: { operation: 'threads.create' },
                })
                assert.strictEqual(explain.status, 403, 'operations.explain is outside @guest')

                const elsewhere = yield* Effect.result(client.invoke(messagesList, { thread: other.id }))
                assert.isTrue(Result.isFailure(elsewhere), 'the members rule scopes a guest to its invited thread')
                if (Result.isFailure(elsewhere)) {
                  assert.instanceOf(elsewhere.failure, OperationDenied)
                  assert.include(elsewhere.failure.reason, 'no read grant')
                }
              }),
            )
          }).pipe(Effect.provide(serverLayer(dirs.home)))
        }).pipe(Effect.scoped),
      15_000,
    )

    it.effect(
      'the invited guest calls messages.find over HTTP on its invited thread only, refused as messages.list is elsewhere',
      () =>
        withGuestFind(stage =>
          Effect.gen(function* () {
            const find = (body: Partial<typeof messagesFind.input.Type>) => postInvoke({ url: stage.url, operation: 'messages.find', token: stage.token, body })
            const listed = yield* postInvoke({ url: stage.url, operation: 'messages.list', token: stage.token, body: { thread: stage.invited.id } })
            assert.strictEqual(listed.status, 200, listed.body)
            assert.include(listed.body, 'findme visible', 'the guest reads the invited thread through messages.list')

            const answer = yield* find({ thread: stage.invited.id, query: 'findme', kinds: ['user', 'agent'] })
            assert.strictEqual(answer.status, 200, answer.body)
            const parsed = decodeFind(answer.body)
            assert.deepStrictEqual(
              parsed.found.map(hit => [hit.seq, hit.callId, hit.count]),
              [[1, '', 1]],
            )
            assert.strictEqual(parsed.newest, 6)
            assert.isNull(parsed.searchedTo)
            assert.isFalse(parsed.toolsHidden)

            const otherFind = yield* find({ thread: stage.other.id, query: 'findme', kinds: ['user', 'agent'] })
            const otherList = yield* postInvoke({ url: stage.url, operation: 'messages.list', token: stage.token, body: { thread: stage.other.id } })
            assert.strictEqual(otherFind.status, 403, otherFind.body)
            assert.strictEqual(otherList.status, 403, otherList.body)
            const denied = decodeWire(otherFind.body)
            const listDenied = decodeWire(otherList.body)
            assert.strictEqual(denied._tag, 'OperationDenied')
            assert.strictEqual(listDenied._tag, 'OperationDenied')
            if (denied._tag === 'OperationDenied' && listDenied._tag === 'OperationDenied') assert.strictEqual(denied.reason, listDenied.reason)

            const missingFind = yield* find({ thread: 'no-such-thread', query: 'findme', kinds: ['user', 'agent'] })
            assert.strictEqual(missingFind.status, 403, missingFind.body)
            assert.deepStrictEqual(JSON.parse(missingFind.body), JSON.parse(otherFind.body), 'a missing thread answers as another thread does')

            const resource = `notre://z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH/thread/${stage.other.id}`
            const resourceFind = yield* find({ thread: resource, query: 'findme', kinds: ['user', 'agent'] })
            assert.strictEqual(resourceFind.status, 403, resourceFind.body)
            assert.deepStrictEqual(JSON.parse(resourceFind.body), JSON.parse(otherFind.body), 'a notre:// address of another thread is refused alike')

            const undecoded = yield* find({ query: 'findme', kinds: ['user', 'agent'] })
            assert.strictEqual(undecoded.status, 400, undecoded.body)
            const invalid = decodeWire(undecoded.body)
            assert.strictEqual(invalid._tag, 'InvalidInput')
            assert.isFalse(undecoded.body.includes('"found"'), 'no thread means no answer and no search')
          }),
        ).pipe(Effect.scoped),
      15_000,
    )

    it.effect(
      'a guest without approve gets no tool-call word in messages.find, and the same answer as for a word nowhere in the thread',
      () =>
        withGuestFind(stage =>
          Effect.gen(function* () {
            const find = (query: string, kinds: ReadonlyArray<'user' | 'agent' | 'tools'>) =>
              postInvoke({ url: stage.url, operation: 'messages.find', token: stage.token, body: { thread: stage.invited.id, query, kinds } })
            const listed = yield* postInvoke({ url: stage.url, operation: 'messages.list', token: stage.token, body: { thread: stage.invited.id } })
            assert.strictEqual(listed.status, 200, listed.body)
            assert.include(listed.body, 'findme visible')
            assert.notInclude(listed.body, 'toolcallword', 'messages.list redacts the tool call input')
            assert.notInclude(listed.body, 'toolresultword', 'messages.list redacts the tool result')
            assert.notInclude(listed.body, 'originalword', 'messages.list shows the redacted words instead of the original text')
            assert.include(listed.body, 'shownword in the words shown')

            const kindSets: ReadonlyArray<ReadonlyArray<'user' | 'agent' | 'tools'>> = [['tools'], ['user', 'agent', 'tools'], ['user', 'agent']]
            for (const kinds of kindSets) {
              const expected = decodeFind((yield* find('nowhereword', kinds)).body)
              for (const word of ['toolcallword', 'toolresultword', 'originalword']) {
                const answer = yield* find(word, kinds)
                assert.strictEqual(answer.status, 200, answer.body)
                const parsed = decodeFind(answer.body)
                assert.deepStrictEqual(parsed, expected, `${word} answers as a word nowhere in the thread`)
                assert.deepStrictEqual(parsed.found, [])
                assert.strictEqual(parsed.toolsHidden, kinds.includes('tools'))
              }
            }
            const shownKinds: ReadonlyArray<ReadonlyArray<'user' | 'agent' | 'tools'>> = [
              ['user', 'agent'],
              ['user', 'agent', 'tools'],
            ]
            for (const kinds of shownKinds) {
              const answer = decodeFind((yield* find('shownword', kinds)).body)
              assert.deepStrictEqual(
                answer.found.map(hit => [hit.seq, hit.callId, hit.count]),
                [[6, '', 1]],
              )
              assert.strictEqual(answer.toolsHidden, kinds.includes('tools'))
            }
            assert.deepStrictEqual(decodeFind((yield* find('shownword', ['tools'])).body).found, [])
          }),
        ).pipe(Effect.scoped),
      15_000,
    )

    it.effect(
      'one messages.find call from a guest is bounded: a query over 500 characters is refused and 500 occurrences end the slice',
      () =>
        withGuestFind(stage =>
          Effect.gen(function* () {
            const find = (body: Partial<typeof messagesFind.input.Type>) => postInvoke({ url: stage.url, operation: 'messages.find', token: stage.token, body })
            const tooLong = yield* find({ thread: stage.invited.id, query: 'q'.repeat(501), kinds: ['user'] })
            assert.strictEqual(tooLong.status, 400, tooLong.body)
            assert.strictEqual(decodeWire(tooLong.body)._tag, 'InvalidInput')
            assert.isFalse(tooLong.body.includes('"found"'))

            const atLimit = yield* find({ thread: stage.invited.id, query: 'q'.repeat(500), kinds: ['user'] })
            assert.strictEqual(atLimit.status, 200, atLimit.body)
            assert.deepStrictEqual(decodeFind(atLimit.body).found, [])

            const answer = yield* find({ thread: stage.invited.id, query: 'x', kinds: ['user', 'agent'] })
            assert.strictEqual(answer.status, 200, answer.body)
            const parsed = decodeFind(answer.body)
            assert.deepStrictEqual(
              parsed.found.map(hit => [hit.seq, hit.callId, hit.count]),
              [[5, '', 600]],
              'the message that passed 500 occurrences comes whole, never cut at 500',
            )
            assert.strictEqual(parsed.searchedTo, 5)
            const older = yield* find({ thread: stage.invited.id, query: 'x', kinds: ['user', 'agent'], before: 5 })
            assert.deepStrictEqual(
              decodeFind(older.body).found.map(hit => [hit.seq, hit.callId, hit.count]),
              [[4, '', 1]],
            )
            assert.isNull(decodeFind(older.body).searchedTo)
          }),
        ).pipe(Effect.scoped),
      15_000,
    )

    it.effect(
      'a non-guest browser session keeps the exposure it had, while the owner keeps its zero-config widening',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          yield* dirs.writeJson(dirs.installationFile, servedConfig)
          yield* Effect.gen(function* () {
            const kernel = yield* Kernel
            const running = Option.getOrThrow((yield* Runtime).server)
            const aliceSession = yield* redeem({
              url: running.url,
              code: codeOf((yield* kernel.invoke(webSignIn, { origin: running.url }).pipe(withInvocation(alice))).link, '#login='),
            })
            assert.deepStrictEqual(aliceSession.participant, { id: 'alice', kind: 'human' })
            const created = yield* postInvoke({ url: running.url, operation: 'threads.create', token: aliceSession.token, body: { title: 'Alice’s own' } })
            assert.strictEqual(created.status, 200, `threads.create over an ordinary browser session: ${created.body}`)
            const thread = Schema.decodeUnknownSync(Schema.fromJsonString(threadsCreate.output))(created.body)
            const renamed = yield* postInvoke({
              url: running.url,
              operation: 'threads.rename',
              token: aliceSession.token,
              body: { thread: thread.id, title: 'Alice’s own, renamed' },
            })
            assert.strictEqual(renamed.status, 200, `threads.rename over an ordinary browser session: ${renamed.body}`)
          }).pipe(Effect.provide(serverLayer(dirs.home)))
        }).pipe(Effect.scoped),
      15_000,
    )

    it.effect(
      'the owner credential’s zero-config widening still reaches @ui, and its browser session inherits it',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          yield* dirs.writeJson(dirs.installationFile, {
            participant: { id: 'owner', kind: 'human' },
            server: {
              host: '127.0.0.1',
              port: 0,
              // No `expose`: the built-in `@default`, as `notre serve` leaves a fresh home.
              tokens: [
                { token: 'secret:SERVER_OWNER', participant: { id: 'owner', kind: 'human' } },
                { token: 'secret:ALICE', participant: { id: 'alice', kind: 'human' } },
              ],
            },
          })
          yield* fs.makeDirectory(path.join(dirs.home, 'secrets'), { recursive: true })
          yield* fs.writeFileString(path.join(dirs.home, 'secrets', 'SERVER_OWNER'), `${ownerToken}\n`)
          yield* Effect.gen(function* () {
            const kernel = yield* Kernel
            const running = Option.getOrThrow((yield* Runtime).server)
            assert.strictEqual((yield* postInvoke({ url: running.url, operation: 'ui.contributions', token: ownerToken })).status, 200)
            assert.strictEqual((yield* postInvoke({ url: running.url, operation: 'ui.contributions', token: aliceToken })).status, 403)

            const ownerSession = yield* redeem({
              url: running.url,
              code: codeOf((yield* kernel.invoke(webSignIn, { origin: running.url }).pipe(withInvocation(owner))).link, '#login='),
            })
            assert.strictEqual((yield* postInvoke({ url: running.url, operation: 'ui.contributions', token: ownerSession.token })).status, 200)
            assert.strictEqual((yield* postInvoke({ url: running.url, operation: 'threads.list', token: ownerSession.token })).status, 200)

            // Approval mode is the owner's own control: the two ids are in no static group, so only the minted owner's
            // grant serves them. One thread's mode must move without touching another's, and clearing it inherits again.
            const a = yield* kernel.invoke(threadsCreate, { title: 'A' }).pipe(withInvocation(owner))
            const b = yield* kernel.invoke(threadsCreate, { title: 'B' }).pipe(withInvocation(owner))
            const readMode = (thread: string, token: string, project?: string) =>
              postInvoke({ url: running.url, operation: 'approvals.getMode', token, body: { thread, ...(project === undefined ? {} : { project }) } })
            const writeMode = (target: { readonly level: 'thread' | 'project'; readonly id: string }, mode: 'auto-edit' | null, token: string) =>
              postInvoke({ url: running.url, operation: 'approvals.setMode', token, body: { ...target, mode } })
            const project = { level: 'project', id: '/work/b' } as const

            const opened = yield* readMode(b.id, ownerSession.token)
            assert.strictEqual(opened.status, 200, `approvals.getMode over the owner’s browser session: ${opened.body}`)
            assert.deepInclude(modeOf(opened), { mode: 'ask', source: 'default' }, 'a fresh thread inherits the default')

            const set = yield* writeMode(project, 'auto-edit', ownerSession.token)
            assert.strictEqual(set.status, 200, `approvals.setMode over the owner’s browser session: ${set.body}`)
            assert.deepStrictEqual(modeOf(yield* readMode(b.id, ownerSession.token, project.id)), { mode: 'auto-edit', source: 'project' })
            assert.deepStrictEqual(
              modeOf(yield* readMode(a.id, ownerSession.token, '/work/a')),
              { mode: 'ask', source: 'default' },
              'another project keeps its own mode',
            )

            assert.strictEqual((yield* writeMode(project, null, ownerSession.token)).status, 200, 'the owner clears it again')
            assert.deepStrictEqual(
              modeOf(yield* readMode(b.id, ownerSession.token, project.id)),
              { mode: 'ask', source: 'default' },
              'clearing inherits the default',
            )

            // A thread's own mode is one of its settings, and this server runs without the plugin that keeps them.
            const unsaved = yield* writeMode({ level: 'thread', id: b.id }, 'auto-edit', ownerSession.token)
            assert.strictEqual(unsaved.status, 422, unsaved.body)
            assert.include(unsaved.body, 'notre plugins enable config', unsaved.body)
            assert.deepStrictEqual(modeOf(yield* readMode(b.id, ownerSession.token)), { mode: 'ask', source: 'default' }, 'nothing changed')

            // A guest invited to one thread stays outside approval mode on it, and an ordinary browser token gets neither.
            const { invited, minted } = yield* invitation({ origin: running.url })
            const guestSession = yield* redeem({ url: running.url, code: codeOf(minted.link) })
            yield* Effect.scoped(
              Effect.gen(function* () {
                const guest = yield* connect(running.wsUrl, { token: guestSession.token })
                assert.strictEqual((yield* guest.invoke(threadsGet, { thread: invited.id })).id, invited.id)
              }),
            )
            for (const [name, answer] of [
              ['approvals.getMode', yield* readMode(invited.id, guestSession.token)],
              ['approvals.setMode', yield* writeMode({ level: 'thread', id: invited.id }, 'auto-edit', guestSession.token)],
            ] as const)
              assert.strictEqual(answer.status, 403, `${name} over a guest session: ${answer.body}`)
            for (const [name, answer] of [
              ['approvals.getMode', yield* readMode(b.id, aliceToken)],
              ['approvals.setMode', yield* writeMode({ level: 'thread', id: b.id }, 'auto-edit', aliceToken)],
            ] as const)
              assert.strictEqual(answer.status, 403, `${name} over an ordinary browser token: ${answer.body}`)
          }).pipe(
            // The approval policy is part of the boot: the landing queue ships on by default and requires `workspace`,
            // which requires `tools`, whose entry contributes the `approvals` plugin. Mounting `approvalsPlugin()` here
            // again would be two implementations of `approvals.getMode` (`ImplConflict`), not a stronger test.
            Effect.provide(
              server({ project: null, pluginLoad: 'off' }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home, NOTRECODE_SECRET_ALICE: aliceToken }))),
            ),
          )
        }).pipe(Effect.scoped),
      15_000,
    )
  })
})
