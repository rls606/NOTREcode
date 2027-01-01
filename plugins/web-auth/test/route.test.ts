import * as NodeHttpClient from '@effect/platform-node/NodeHttpClient'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { makeMembersPlugin } from '@notrecode/members'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { makeNodeHttpServer } from '@notrecode/transport'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { HttpClient, HttpClientRequest, HttpServer } from 'effect/http'
import { webAccessRequests, webApproveAccess, webGuestSignIn, webGuestRemove, webSignIn, webRevoke, webSessions } from '../src/contracts.ts'
import { threadsPlugin } from '@notrecode/threads'
import { webAuthPlugin } from '../src/plugin.ts'
import { webAuthRoute } from '../src/route.ts'

/** Alice mints the login link the browser redeems. */
const alice = human('alice')

interface Served {
  readonly kernel: KernelShape
  readonly url: string
  readonly client: HttpClient.HttpClient
}

const answer = (client: HttpClient.HttpClient, request: HttpClientRequest.HttpClientRequest) =>
  Effect.gen(function* () {
    const response = yield* client.execute(request)
    const body = yield* response.text

    return { status: response.status, headers: response.headers, body }
  })

const Redeemed = Schema.Struct({ token: Schema.String, sessionId: Schema.String, participant: Schema.Struct({ id: Schema.String }), expiresAt: Schema.Int })
const Refusal = Schema.Struct({ error: Schema.String, hint: Schema.String })
const decodeRedeemed = Schema.decodeUnknownEffect(Schema.fromJsonString(Redeemed))
const decodeRefusal = Schema.decodeUnknownEffect(Schema.fromJsonString(Refusal))

const codeOf = (link: string): string => {
  const found = /#(?:login|join)=/u.exec(link)
  return found === null ? '' : link.slice(found.index + found[0].length)
}

const loginRequest = (url: string, code: string, origin?: string, browser?: string) => {
  const withBody = HttpClientRequest.bodyJsonUnsafe(browser === undefined ? { code } : { code, browser })
  return origin === undefined
    ? HttpClientRequest.post(`${url}/web/login`).pipe(withBody)
    : HttpClientRequest.post(`${url}/web/login`).pipe(withBody, HttpClientRequest.setHeader('origin', origin))
}

const resumeRequest = (url: string, options: { readonly origin: string; readonly cookie?: string }) => {
  const request = HttpClientRequest.post(`${url}/web/resume`).pipe(HttpClientRequest.setHeader('origin', options.origin))
  return options.cookie === undefined ? request : request.pipe(HttpClientRequest.setHeader('cookie', options.cookie))
}

/** `name=value` of the session cookie a response set, as the browser would send it back. */
const sessionCookieOf = (setCookie: string | undefined): string => setCookie?.split(';')[0] ?? ''

const scenario = (title: string, body: (served: Served) => Effect.Effect<void, unknown>) =>
  it.effect(title, () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const database = path.join(yield* fs.makeTempDirectoryScoped(), 'web-auth.db')
        yield* Effect.gen(function* () {
          const kernel = yield* makeKernelWithBus([threadsPlugin, makeMembersPlugin({ owners: ['alice'] }), webAuthPlugin()])
          const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
          yield* server.serve(webAuthRoute({ kernel }))
          const client = yield* HttpClient.HttpClient
          yield* body({ kernel, url: HttpServer.formatAddress(server.address), client })
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: database })))
      }),
    ).pipe(Effect.provide([NodeServices.layer, NodeHttpClient.layerNodeHttp])),
  )

describe('web sign-in route', () => {
  scenario('a login redeems from the same origin once, and a cross-origin or replayed POST is refused', ({ client, url, kernel }) =>
    Effect.gen(function* () {
      const minted = yield* kernel.invoke(webSignIn, { origin: url }).pipe(withInvocation(alice))
      const code = codeOf(minted.link)
      assert.match(code, /^[A-Za-z0-9_-]{43}$/)

      const noOrigin = yield* answer(client, loginRequest(url, code))
      assert.strictEqual(noOrigin.status, 403, 'a POST without Origin is refused')

      const foreign = yield* answer(client, loginRequest(url, code, 'https://evil.example'))
      assert.strictEqual(foreign.status, 403, 'a POST from another origin is refused')

      const redeemed = yield* answer(client, loginRequest(url, code, url))
      assert.strictEqual(redeemed.status, 200)
      const body = yield* decodeRedeemed(redeemed.body)
      assert.match(body.token, /^mws_[A-Za-z0-9_-]{43}$/)
      assert.strictEqual(body.participant.id, 'alice', 'the session acts as the participant who minted the link')
      assert.isAbove(body.expiresAt, 0)
      // The page keeps the id of its own session, so Settings › Sessions ends this device and never another one.
      assert.strictEqual(body.sessionId.length, 22, 'the redeem answers the id of the row it minted')
      assert.strictEqual(redeemed.headers['cache-control'], 'no-store')

      const replayed = yield* answer(client, loginRequest(url, code, url))
      assert.strictEqual(replayed.status, 401, 'a code works once')
      const refused = yield* decodeRefusal(replayed.body)
      assert.include(refused.hint, 'notre web sign-in')
    }),
  )

  scenario('a login carries the page browser id, so a removed guest is refused on the same link from that browser', ({ client, url, kernel }) =>
    Effect.gen(function* () {
      const minted = yield* kernel
        .invoke(webGuestSignIn, { prefix: 'guest:inv_route', ceiling: '@guest', maxUses: 3, ttlSeconds: 300, thread: 'th_route', origin: url })
        .pipe(withInvocation(alice))
      const code = codeOf(minted.link)
      const browser = 'web-0123456789abcdef01234567'
      const first = yield* answer(client, loginRequest(url, code, url, browser))
      assert.strictEqual(first.status, 200)
      const guest = yield* decodeRedeemed(first.body)
      yield* kernel.invoke(webGuestRemove, { prefix: 'guest:inv_route', participant: guest.participant.id }).pipe(withInvocation(alice))

      const again = yield* answer(client, loginRequest(url, code, url, browser))
      assert.strictEqual(again.status, 401)
      assert.strictEqual((yield* decodeRefusal(again.body)).error, 'You were removed from this thread')
      const other = yield* answer(client, loginRequest(url, code, url, 'web-ffffffffffffffffffffffff'))
      assert.strictEqual(other.status, 200, 'another browser still joins with the live link')
    }),
  )

  scenario('a malformed login body is a 400, not a 500', ({ client, url }) =>
    Effect.gen(function* () {
      const notJson = yield* answer(
        client,
        HttpClientRequest.post(`${url}/web/login`).pipe(HttpClientRequest.setHeader('origin', url), HttpClientRequest.bodyText('code=oops')),
      )
      assert.strictEqual(notJson.status, 400)
      const noCode = yield* answer(client, loginRequest(url, '', url))
      assert.strictEqual(noCode.status, 400)
    }),
  )

  scenario('a access request is same-origin, shows its match code, and its status hands over one session', ({ client, url, kernel }) =>
    Effect.gen(function* () {
      const cross = yield* answer(client, HttpClientRequest.post(`${url}/web/request`).pipe(HttpClientRequest.bodyJsonUnsafe({ name: 'Mallory' })))
      assert.strictEqual(cross.status, 403, 'a request without Origin is refused')
      const foreign = yield* answer(
        client,
        HttpClientRequest.post(`${url}/web/request`).pipe(
          HttpClientRequest.bodyJsonUnsafe({ name: 'Mallory' }),
          HttpClientRequest.setHeader('origin', 'https://evil.example'),
        ),
      )
      assert.strictEqual(foreign.status, 403, 'a request from another origin is refused')

      const made = yield* answer(
        client,
        HttpClientRequest.post(`${url}/web/request`).pipe(HttpClientRequest.bodyJsonUnsafe({ name: 'Visitor' }), HttpClientRequest.setHeader('origin', url)),
      )
      assert.strictEqual(made.status, 200, made.body)
      const created = Schema.decodeUnknownSync(
        Schema.fromJsonString(Schema.Struct({ requestId: Schema.String, matchCode: Schema.String, host: Schema.String })),
      )(made.body)
      assert.match(created.matchCode, /^[a-z]+-[a-z]+$/u)

      const pending = yield* kernel.invoke(webAccessRequests, {}).pipe(withInvocation(alice))
      assert.strictEqual(pending.requests.length, 1)
      assert.strictEqual(pending.requests[0]?.matchCode, created.matchCode)
      assert.notInclude(JSON.stringify(pending), created.requestId, 'the owner never sees the browser’s request id')

      const status = (requestId: string) =>
        answer(
          client,
          HttpClientRequest.post(`${url}/web/request/status`).pipe(HttpClientRequest.bodyJsonUnsafe({ requestId }), HttpClientRequest.setHeader('origin', url)),
        )
      const waiting = yield* status(created.requestId)
      assert.include(waiting.body, '"Pending"')

      const unknown = yield* status('unknown-request-id')
      assert.strictEqual(unknown.status, 404, 'an unknown request id is a 404, never a status')

      yield* kernel.invoke(webApproveAccess, { id: pending.requests[0]?.id ?? '' }).pipe(withInvocation(alice))
      const approved = yield* status(created.requestId)
      const session = Schema.decodeUnknownSync(
        Schema.fromJsonString(
          Schema.Struct({
            _tag: Schema.Literal('Approved'),
            token: Schema.String,
            sessionId: Schema.String,
            participant: Schema.Struct({ id: Schema.String }),
          }),
        ),
      )(approved.body)
      assert.match(session.token, /^mws_/u)
      assert.strictEqual(session.participant.id, 'alice', 'the browser acts as the owner who approved')
      const listed = yield* kernel.invoke(webSessions, {}).pipe(withInvocation(alice))
      assert.include(
        listed.sessions.map(each => each.id),
        session.sessionId,
        'the approved page learns the id of its own session',
      )
      assert.include((yield* status(created.requestId)).body, '"Used"', 'one request yields one session')
    }),
  )

  scenario('a request from a thread page carries its thread and role; view without a thread is a 400', ({ client, url, kernel }) =>
    Effect.gen(function* () {
      const ask = (body: Record<string, string>) =>
        answer(client, HttpClientRequest.post(`${url}/web/request`).pipe(HttpClientRequest.bodyJsonUnsafe(body), HttpClientRequest.setHeader('origin', url)))
      const made = yield* ask({ name: 'Bea', thread: 'thr_review', role: 'commenter' })
      assert.strictEqual(made.status, 200, made.body)
      const viewing = yield* ask({ thread: 'thr_review' })
      assert.strictEqual(viewing.status, 200, viewing.body)

      const pending = yield* kernel.invoke(webAccessRequests, {}).pipe(withInvocation(alice))
      assert.deepStrictEqual(
        pending.requests.map(request => ({ role: request.role, thread: request.thread })),
        [
          { role: 'commenter', thread: 'thr_review' },
          { role: 'viewer', thread: 'thr_review' },
        ],
        'what the page asked, and view when it named no role',
      )

      const nowhere = yield* ask({ role: 'viewer' })
      assert.strictEqual(nowhere.status, 400, 'view needs a thread to view')
      assert.include((yield* decodeRefusal(nowhere.body)).hint, 'thread’s link')
      const unknownRole = yield* ask({ thread: 'thr_review', role: 'admin' })
      assert.strictEqual(unknownRole.status, 400, 'a role outside viewer, commenter and owner is refused')
    }),
  )

  scenario('a page whose storage was cleared signs back in from its HttpOnly cookie, on its own origin only', ({ client, url, kernel }) =>
    Effect.gen(function* () {
      const minted = yield* kernel.invoke(webSignIn, { origin: url, device: true }).pipe(withInvocation(alice))
      const redeemed = yield* answer(client, loginRequest(url, codeOf(minted.link), url))
      const setCookie = redeemed.headers['set-cookie']
      assert.match(setCookie ?? '', /^__Host-notrecode-session=mws_/, 'the login keeps the token in a __Host- cookie too')
      for (const attribute of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/']) assert.include(setCookie ?? '', attribute)
      assert.notInclude(setCookie ?? '', 'Domain', 'a __Host- cookie is never shared with another host')
      const cookie = sessionCookieOf(setCookie)
      const signedIn = yield* decodeRedeemed(redeemed.body)

      const resumed = yield* answer(client, resumeRequest(url, { origin: url, cookie }))
      assert.strictEqual(resumed.status, 200, resumed.body)
      assert.strictEqual(resumed.headers['cache-control'], 'no-store')
      const again = yield* decodeRedeemed(resumed.body)
      assert.deepStrictEqual(
        { token: again.token, sessionId: again.sessionId, participant: again.participant.id },
        { token: signedIn.token, sessionId: signedIn.sessionId, participant: 'alice' },
        'the cookie answers the same session the login minted',
      )

      const foreign = yield* answer(client, resumeRequest(url, { origin: 'https://evil.example', cookie }))
      assert.strictEqual(foreign.status, 403, 'a cross-site page cannot read the session back')
      const bare = yield* answer(client, resumeRequest(url, { origin: url }))
      assert.strictEqual(bare.status, 204, 'no cookie: nothing to resume, and no error for the browser to log')

      yield* kernel.invoke(webRevoke, { id: signedIn.sessionId, confirm: true }).pipe(withInvocation(alice))
      const revoked = yield* answer(client, resumeRequest(url, { origin: url, cookie }))
      assert.strictEqual(revoked.status, 401, 'a revoked session resumes nothing')
      assert.match(revoked.headers['set-cookie'] ?? '', /^__Host-notrecode-session=;.*Max-Age=0/, 'and the dead cookie is cleared')
    }),
  )
})
