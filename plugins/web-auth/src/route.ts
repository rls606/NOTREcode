import { type InvokeError } from '@notrecode/kernel/errors'
import { CurrentInvocation, type Invocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { Effect, Option, Schema } from 'effect'
import { type HttpServerError, HttpServerRequest, HttpServerResponse } from 'effect/http'
import {
  AccessRequestRole,
  AccessRequestThread,
  PhonePinCode,
  PhonePinMinutes,
  webPinActivity,
  webPinClear,
  webPinSave,
  webPinStatus,
  webPinUnlock,
  webRedeem,
  webRequestAccess,
  webRequestStatus,
  webResume,
  webTailnet,
  PasskeyAssertion,
  PasskeyAttestation,
  webPasskeyChallenge,
  webPasskeyRecover,
  webPasskeyRecoverChallenge,
  webPasskeySave,
} from './contracts.ts'
import { tailnetLogin } from './tailnet-identity.ts'
import { clientAddress } from './client-address.ts'

/**
 * The sign-in endpoints of the served page: `POST /web/login` trades a one-time code for a browser session token,
 * `POST /web/request` asks the owner to sign this browser in, and `POST /web/request/status` polls that request and
 * receives the session token once the owner approves. The route is transport only: the logic is `web.redeem`,
 * `web.requestAccess` and `web.requestStatus`, invoked as services. `POST /web/resume` hands a page whose storage was
 * cleared its session back from the HttpOnly cookie the sign-in set.
 */

/** An answer carrying a credential is never cached, framed or sent on as a `Referer`. */
const noStore = {
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
} as const

const loginBody = Schema.Struct({
  code: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  /** The page's browser id (`notrecode.device`), so a guest removed from a link is known there again. */
  browser: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
})
const requestBody = Schema.Struct({
  name: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(40))),
  /** The thread the page was opened on, and what the person asks to do there (D91). */
  thread: Schema.optionalKey(AccessRequestThread),
  role: Schema.optionalKey(AccessRequestRole),
})
const statusBody = Schema.Struct({ requestId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)) })
const maxLoginBodyBytes = 1024
const serviceInvocation: Invocation = { participant: { id: 'web-login', kind: 'service' }, scope: {}, correlationId: 'web-login' }

const json = (status: number, body: Schema.Json): HttpServerResponse.HttpServerResponse => HttpServerResponse.jsonUnsafe(body, { status, headers: noStore })

/**
 * The session token again, out of reach of the page's script and of Safari's 7-day eviction of script-writable storage.
 * `__Host-` pins it to this exact host over https; only `/web/resume` reads it, behind the same-origin check, so no
 * other request ever acts on it. The server decides how long the session lasts; the cookie only has to outlive it.
 */
const sessionCookie = '__Host-notrecode-session'
const cookieOptions = { path: '/', secure: true, httpOnly: true, sameSite: 'strict', maxAge: '400 days' } as const
const keepSession = (token: string) => (response: HttpServerResponse.HttpServerResponse) =>
  HttpServerResponse.setCookieUnsafe(response, sessionCookie, token, cookieOptions)
const forgetSession = (response: HttpServerResponse.HttpServerResponse) =>
  HttpServerResponse.expireCookieUnsafe(response, sessionCookie, { path: '/', secure: true, httpOnly: true, sameSite: 'strict' })

/** The `Origin` must be this server's own: a cross-site page must not redeem a code it somehow learned. */
const sameOrigin = (request: HttpServerRequest.HttpServerRequest): boolean => {
  const origin = request.headers['origin']
  const host = request.headers['host']
  if (origin === undefined || host === undefined) return false
  return origin === `http://${host}` || origin === `https://${host}`
}

interface RouteOptions {
  readonly kernel: KernelShape
  /** `plugins.builtin.web-auth.config.trustedProxies`: whose `X-Forwarded-For` names the client. */
  readonly trustedProxies?: ReadonlyArray<string> | undefined
}

/** The client's address for the throttles, believing `X-Forwarded-For` only from a trusted proxy. */
const addressOf = (request: HttpServerRequest.HttpServerRequest, options: RouteOptions): string | null =>
  clientAddress({
    remote: Option.getOrNull(request.remoteAddress),
    forwardedFor: request.headers['x-forwarded-for'],
    trustedProxies: options.trustedProxies ?? [],
  })

/** What the route hands `web.redeem`: the code plus whatever the transport knows about the caller. */
interface RedeemInput {
  code: string
  userAgent?: string
  address?: string
  browser?: string
  host?: string
}

const login = Effect.fn('web-auth login')(function* (options: RouteOptions) {
  const request = yield* HttpServerRequest.HttpServerRequest
  if (!sameOrigin(request))
    return json(403, {
      error: 'a sign-in must come from the served page itself',
      hint: 'Open the link with the whole fragment, from the same origin the page is served on; a cross-site POST is refused.',
    })
  const body = yield* request.text
  if (new TextEncoder().encode(body).byteLength > maxLoginBodyBytes)
    return json(400, {
      error: `the sign-in body is larger than ${String(maxLoginBodyBytes)} bytes`,
      hint: 'Send only {"code": "<the #login= or #join= value>"}.',
    })
  const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(loginBody))(body)
  if (Option.isNone(decoded))
    return json(400, {
      error: 'the sign-in body is not {"code": "<the #login= or #join= value>"}',
      hint: 'Copy the whole link; the page sends its fragment back as `code`.',
    })
  const input: RedeemInput = { code: decoded.value.code }
  if (decoded.value.browser !== undefined) input.browser = decoded.value.browser
  const userAgent = request.headers['user-agent']
  if (userAgent !== undefined) input.userAgent = userAgent
  const address = addressOf(request, options)
  if (address !== null) input.address = address
  // `sameOrigin` above already matched it against `Origin`, so it is the origin the browser keeps the token in.
  const host = request.headers['host']
  if (host !== undefined) input.host = host
  return yield* options.kernel.invoke(webRedeem, input).pipe(
    Effect.provideService(CurrentInvocation, serviceInvocation),
    Effect.map(redeemed => keepSession(redeemed.token)(json(200, redeemed))),
    // A named link's first browser: no session yet, it waits for the sharer and polls /web/request/status.
    Effect.catchTag('GuestWaiting', waiting =>
      Effect.succeed(
        json(202, {
          _tag: 'GuestWaiting',
          requestId: waiting.requestId,
          matchCode: waiting.matchCode,
          sharer: waiting.sharer,
          expiresAt: waiting.expiresAt,
          thread: waiting.thread,
          hint: waiting.hint,
        }),
      ),
    ),
    Effect.catchTag('WebRateLimited', limited => Effect.succeed(json(429, { error: limited.message, hint: limited.hint }))),
    Effect.catchTag('WebFailure', failure => Effect.succeed(json(401, { error: failure.message, hint: failure.hint }))),
    Effect.withSpan('web login exchange'),
  )
})

/** What the route hands `web.requestAccess`: the body's name, thread and role plus what the transport knows about the caller. */
interface AccessRequestInput {
  name?: string
  thread?: string
  role?: AccessRequestRole
  userAgent?: string
  address?: string
  host?: string
}

/** Every pre-auth POST is same-origin, so a cross-site page can neither ask nor poll. */
const crossOriginRefusal = () =>
  json(403, {
    error: 'this access request must come from the served page itself',
    hint: 'Open / on the server and ask from that page; a cross-site POST is refused.',
  })

const bodyTooLarge = () =>
  json(400, {
    error: `the request body is larger than ${String(maxLoginBodyBytes)} bytes`,
    hint: 'Send only what the form holds, like {"name": "<your name>"}.',
  })

const accessRequestBody = (body: string): Option.Option<{ readonly name?: string; readonly thread?: string; readonly role?: AccessRequestRole }> =>
  Option.map(Schema.decodeUnknownOption(Schema.fromJsonString(requestBody))(body), decoded => ({
    ...(decoded.name === undefined ? {} : { name: decoded.name }),
    ...(decoded.thread === undefined ? {} : { thread: decoded.thread }),
    ...(decoded.role === undefined ? {} : { role: decoded.role }),
  }))

/** `POST /web/request`: create one pending request, or tell the browser why it may not. */
const askAccess = Effect.fn('ask access')(function* (options: RouteOptions) {
  const request = yield* HttpServerRequest.HttpServerRequest
  if (!sameOrigin(request)) return crossOriginRefusal()
  const body = yield* request.text
  if (new TextEncoder().encode(body).byteLength > maxLoginBodyBytes) return bodyTooLarge()
  const decoded = accessRequestBody(body)
  if (Option.isNone(decoded))
    return json(400, {
      error: 'the request body is not {"name": "<your name>", "thread": "<thread id>", "role": "viewer"}',
      hint: 'Leave the name field empty or send at most 40 characters; role is viewer, commenter or owner.',
    })
  const input: AccessRequestInput = { ...decoded.value }
  const userAgent = request.headers['user-agent']
  if (userAgent !== undefined) input.userAgent = userAgent
  const address = addressOf(request, options)
  if (address !== null) input.address = address
  const host = request.headers['host']
  if (host !== undefined && host.trim() !== '') input.host = host.trim().slice(0, 200)
  return yield* options.kernel.invoke(webRequestAccess, input).pipe(
    Effect.provideService(CurrentInvocation, serviceInvocation),
    Effect.map(created => json(200, created)),
    Effect.catchTag('WebRateLimited', limited => Effect.succeed(json(429, { error: limited.message, hint: limited.hint }))),
    Effect.catchTag('WebFailure', failure => Effect.succeed(json(400, { error: failure.message, hint: failure.hint }))),
    Effect.withSpan('web access request route'),
  )
})

/** `POST /web/request/status`: the browser's poll; an approved request answers its one session token. */
const pollAccess = Effect.fn('access poll')(function* (options: { readonly kernel: KernelShape }) {
  const request = yield* HttpServerRequest.HttpServerRequest
  if (!sameOrigin(request)) return crossOriginRefusal()
  const body = yield* request.text
  if (new TextEncoder().encode(body).byteLength > maxLoginBodyBytes) return bodyTooLarge()
  const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(statusBody))(body)
  if (Option.isNone(decoded))
    return json(400, {
      error: 'the status body is not {"requestId": "<the id this browser holds>"}',
      hint: 'Reload the page and ask again: the id never leaves this browser.',
    })
  return yield* options.kernel.invoke(webRequestStatus, { requestId: decoded.value.requestId }).pipe(
    Effect.provideService(CurrentInvocation, serviceInvocation),
    Effect.map(status => (status._tag === 'Approved' ? keepSession(status.token)(json(200, status)) : json(200, status))),
    Effect.catchTag('WebFailure', failure => Effect.succeed(json(404, { error: failure.message, hint: failure.hint }))),
    Effect.withSpan('web access status route'),
  )
})

/**
 * `POST /web/resume`: the session this page's cookie names. The cookie is HttpOnly, so every page without a stored
 * session has to ask; no cookie is an ordinary answer (204), not a refusal the browser logs as an error. A cookie the
 * server no longer accepts is refused (401) and cleared.
 */
const resume = Effect.fn('web resume route')(function* (options: { readonly kernel: KernelShape }) {
  const request = yield* HttpServerRequest.HttpServerRequest
  if (!sameOrigin(request)) return crossOriginRefusal()
  const token = request.cookies[sessionCookie]
  if (token === undefined || token === '') return HttpServerResponse.empty({ status: 204, headers: noStore })
  if (token.length > 100) return forgetSession(json(401, { error: 'this browser holds no session', hint: 'Sign in with a link from `notre web sign-in`.' }))
  const host = request.headers['host']
  return yield* options.kernel.invoke(webResume, host === undefined ? { token } : { token, host }).pipe(
    Effect.provideService(CurrentInvocation, serviceInvocation),
    Effect.map(resumed => json(200, resumed)),
    Effect.catchTag('WebFailure', failure => Effect.succeed(forgetSession(json(401, { error: failure.message, hint: failure.hint })))),
    Effect.withSpan('web resume exchange'),
  )
})

/** `POST /web/tailnet`: a tailnet login the owner listed, when tailscaled carried the request, signs in with no link. */
const tailnet = Effect.fn('web tailnet route')(function* (options: { readonly kernel: KernelShape }) {
  const request = yield* HttpServerRequest.HttpServerRequest
  if (!sameOrigin(request)) return crossOriginRefusal()
  const login = tailnetLogin({ address: Option.getOrNull(request.remoteAddress), headers: request.headers })
  const host = request.headers['host']
  if (Option.isNone(login) || host === undefined)
    return json(403, { error: 'this request did not come through tailscale serve', hint: 'Sign in with a link from `notre web sign-in`.' })
  const userAgent = request.headers['user-agent']
  const address = request.headers['x-forwarded-for']?.split(',')[0]?.trim()
  return yield* options.kernel
    .invoke(webTailnet, {
      login: login.value,
      host,
      ...(userAgent === undefined ? {} : { userAgent: userAgent.slice(0, 200) }),
      ...(address === undefined || address === '' ? {} : { address: address.slice(0, 100) }),
    })
    .pipe(
      Effect.provideService(CurrentInvocation, serviceInvocation),
      Effect.map(signedIn => keepSession(signedIn.token)(json(200, signedIn))),
      Effect.catchTag('WebFailure', failure => Effect.succeed(json(403, { error: failure.message, hint: failure.hint }))),
      Effect.withSpan('web tailnet exchange'),
    )
})

const maxPasskeyBodyBytes = 32 * 1024
const saveBody = Schema.Struct({ credential: PasskeyAttestation })
const recoverBody = Schema.Struct({ credential: PasskeyAssertion })

/** The page's own session: the bearer token it holds, or the cookie the sign-in set when its storage was cleared. */
const presentedToken = (request: HttpServerRequest.HttpServerRequest): string | undefined => {
  const bearer = /^Bearer (\S{1,100})$/u.exec(request.headers['authorization'] ?? '')?.[1]
  const token = bearer ?? request.cookies[sessionCookie]
  return token === undefined || token === '' || token.length > 100 ? undefined : token
}

const passkeyBody = <A>(request: HttpServerRequest.HttpServerRequest, schema: Schema.Codec<A, unknown>) =>
  Effect.map(request.text, body =>
    new TextEncoder().encode(body).byteLength > maxPasskeyBodyBytes ? Option.none<A>() : Schema.decodeUnknownOption(Schema.fromJsonString(schema))(body),
  )

const badPasskeyBody = () => json(400, { error: 'the body is not the passkey the browser answered', hint: 'Try the passkey again from the page.' })

/**
 * `POST /web/passkey/challenge` and `/web/passkey/save`: a signed-in paired phone saves a passkey for itself. `POST
 * /web/passkey/recover/challenge` and `/web/passkey/recover`: a signed-out phone answers with it and is signed in again.
 */
const passkey = Effect.fn('web passkey route')(function* (options: RouteOptions & { readonly path: string }) {
  const request = yield* HttpServerRequest.HttpServerRequest
  if (!sameOrigin(request)) return crossOriginRefusal()
  // `sameOrigin` matched both against each other, so they are present and name this server.
  const host = request.headers['host'] ?? ''
  const origin = request.headers['origin'] ?? ''
  const address = addressOf(request, options) ?? undefined
  const userAgent = request.headers['user-agent']
  const asService = Effect.provideService(CurrentInvocation, serviceInvocation)
  const refusedWith = (status: number) => (failure: { readonly message: string; readonly hint: string }) =>
    Effect.succeed(json(status, { error: failure.message, hint: failure.hint }))

  if (options.path === '/web/passkey/recover/challenge')
    return yield* options.kernel.invoke(webPasskeyRecoverChallenge, address === undefined ? { host } : { host, address }).pipe(
      asService,
      Effect.map(answer => json(200, answer)),
      Effect.catchTag('WebRateLimited', refusedWith(429)),
      Effect.catchTag('WebFailure', refusedWith(400)),
    )
  if (options.path === '/web/passkey/recover') {
    const body = yield* passkeyBody(request, recoverBody)
    if (Option.isNone(body)) return badPasskeyBody()
    return yield* options.kernel
      .invoke(webPasskeyRecover, {
        host,
        origin,
        credential: body.value.credential,
        ...(address === undefined ? {} : { address: address.slice(0, 100) }),
        ...(userAgent === undefined ? {} : { userAgent: userAgent.slice(0, 200) }),
      })
      .pipe(
        asService,
        Effect.map(signedIn => keepSession(signedIn.token)(json(200, signedIn))),
        Effect.catchTag('WebRateLimited', refusedWith(429)),
        Effect.catchTag('WebFailure', refusedWith(401)),
      )
  }
  const token = presentedToken(request)
  if (token === undefined) return json(401, { error: 'this browser holds no session', hint: 'Sign in first, then save a passkey.' })
  if (options.path === '/web/passkey/challenge')
    return yield* options.kernel.invoke(webPasskeyChallenge, { token, host }).pipe(
      asService,
      Effect.map(answer => json(200, answer)),
      Effect.catchTag('WebFailure', refusedWith(401)),
    )
  const body = yield* passkeyBody(request, saveBody)
  if (Option.isNone(body)) return badPasskeyBody()
  return yield* options.kernel.invoke(webPasskeySave, { token, host, origin, credential: body.value.credential }).pipe(
    asService,
    Effect.map(answer => json(200, answer)),
    Effect.catchTag('WebFailure', refusedWith(401)),
  )
})

const passkeyPaths = new Set(['/web/passkey/challenge', '/web/passkey/save', '/web/passkey/recover/challenge', '/web/passkey/recover'])

/** The body of every `/web/pin/*` step; each reads the fields its operation takes. */
const pinBody = Schema.Struct({
  touch: Schema.optionalKey(Schema.Boolean),
  pin: Schema.optionalKey(PhonePinCode),
  current: Schema.optionalKey(PhonePinCode),
  afterMinutes: Schema.optionalKey(PhonePinMinutes),
  idleMillis: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 60_000 }))),
  lock: Schema.optionalKey(Schema.Boolean),
})

/** One fixed text: a refused body may hold a PIN, so nothing of it is echoed. */
const badPinBody = () => json(400, { error: 'the phone lock takes a PIN of exactly four digits and 1 to 1440 minutes', hint: 'Check both and retry.' })

/**
 * `POST /web/pin/status`, `/save`, `/clear`, `/unlock` and `/activity`: the phone lock, for the session this page holds. They
 * are the only calls a locked phone may make, so they stand beside the sign-in and never go through the resolver.
 */
const phonePin = Effect.fn('web phone pin route')(function* (options: { readonly kernel: KernelShape; readonly step: string }) {
  const request = yield* HttpServerRequest.HttpServerRequest
  if (!sameOrigin(request)) return crossOriginRefusal()
  const token = presentedToken(request)
  if (token === undefined) return json(401, { error: 'this browser holds no session', hint: 'Sign in with a link from `notre web sign-in`.' })
  const text = yield* request.text
  if (new TextEncoder().encode(text).byteLength > maxLoginBodyBytes) return badPinBody()
  const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(pinBody))(text)
  if (Option.isNone(decoded)) return badPinBody()
  const { touch, pin, current, afterMinutes, idleMillis, lock } = decoded.value
  const device = { token, host: request.headers['host'] ?? '' }
  const { kernel } = options
  const answered = () => {
    if (options.step === 'status') return kernel.invoke(webPinStatus, { ...device, ...(touch === undefined ? {} : { touch }) })
    if (options.step === 'save')
      return kernel.invoke(webPinSave, {
        ...device,
        ...(pin === undefined ? {} : { pin }),
        ...(current === undefined ? {} : { current }),
        ...(afterMinutes === undefined ? {} : { afterMinutes }),
      })
    if (options.step === 'clear') return kernel.invoke(webPinClear, { ...device, ...(current === undefined ? {} : { current }) })
    if (options.step === 'unlock') return pin === undefined ? undefined : kernel.invoke(webPinUnlock, { ...device, pin })
    return kernel.invoke(webPinActivity, { ...device, ...(idleMillis === undefined ? {} : { idleMillis }), ...(lock === undefined ? {} : { lock }) })
  }
  const call = answered()
  if (call === undefined) return badPinBody()
  return yield* call.pipe(
    Effect.provideService(CurrentInvocation, serviceInvocation),
    Effect.map(status => json(200, status)),
    Effect.catchTag('PhonePinRefused', refusal =>
      Effect.succeed(json(refusal.retryInMillis > 0 ? 429 : 403, { error: refusal.message, hint: refusal.hint, retryInMillis: refusal.retryInMillis })),
    ),
    Effect.catchTag('WebFailure', failure => Effect.succeed(json(401, { error: failure.message, hint: failure.hint }))),
  )
})

const pinPath = /^\/web\/pin\/(status|save|clear|unlock|activity)$/u

export const webAuthRoute = Effect.fn('web auth route')(function* (
  options: RouteOptions,
): Effect.fn.Return<HttpServerResponse.HttpServerResponse, HttpServerError.HttpServerError | InvokeError, HttpServerRequest.HttpServerRequest> {
  const request = yield* HttpServerRequest.HttpServerRequest
  const [path = '/'] = request.url.split('?')
  if (path === '/web/login') return yield* login(options)
  if (path === '/web/request') return yield* askAccess(options)
  if (path === '/web/request/status') return yield* pollAccess(options)
  if (path === '/web/resume') return yield* resume(options)
  if (passkeyPaths.has(path)) return yield* passkey({ ...options, path })
  if (path === '/web/tailnet') return yield* tailnet(options)
  const pinStep = pinPath.exec(path)?.[1]
  if (pinStep !== undefined) return yield* phonePin({ kernel: options.kernel, step: pinStep })

  return json(404, {
    error: `${path} is not a sign-in endpoint`,
    hint: 'POST /web/login with a code, /web/request to ask the owner, or /web/request/status to poll a request.',
  })
})
