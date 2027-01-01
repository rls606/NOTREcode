// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { afterEach, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { AdoptSession, LoginMessage, LoginNoDeps, SubmitCode } from '../src/web/login-page.ts'
import { LoginSession } from '../src/web/session.ts'

/**
 * The outsider's side of a shared thread (multiplayer D65–D69). A named person's link binds to the first browser that
 * opens it: that page waits for the sharer with the two words the sharer compares, then opens the one thread on Approve,
 * or says the sharer said no or never answered. `<origin>/join` takes the in-person code instead.
 */

const byId = (id: string) => Locator.attr('id', id)
/** A fixed instant far past any clock this test runs under, so a remembered request never reads expired. */
const farFuture = Date.UTC(2100, 0, 1)

const waitFor = (over: { readonly expiresAt?: number } = {}) =>
  LoginSession.rememberRequest({
    requestId: 'r-secret',
    matchCode: 'amber-otter',
    host: 'localhost',
    expiresAt: over.expiresAt ?? farFuture,
    sharer: 'Sam',
    thread: 't1',
  })

const pollKey = (keys: ReadonlyArray<string>) => keys.find(key => key.startsWith('access-request')) ?? 'access-request'

describe('the guest waiting page', () => {
  afterEach(() => LoginSession.forgetRequest())

  it.effect('shows "Waiting for Sam to let you in" with the two words, and opens the thread when Sam approves', () =>
    Effect.gen(function* () {
      waitFor()
      const s = yield* HtmlScene.make(LoginNoDeps, { mode: 'signin' })
      s.expect(byId('guest-waiting-title')).toHaveText('Waiting for Sam to let you in')
      s.expect(Locator.attr('data-access-match', 'amber-otter')).toHaveText('amber-otter')
      s.expect(byId('guest-waiting')).toHaveText(/Sam sees the same two words/)
      // An outsider never asks the owner for access, and the page never prints the request id.
      s.expect(byId('login-request')).toBeAbsent()
      s.expect(byId('login-waiting')).toBeAbsent()
      s.expect(Locator.text('r-secret')).toBeAbsent()

      const participant = { id: 'guest:inv1:1', kind: 'guest' }
      const expiresAt = farFuture + 3_600_000
      // Sam approved: the session reaches thread t1 alone, and the page opens it.
      s.subscription(
        pollKey(s.subscriptions),
        LoginMessage.Polled({ status: { _tag: 'Approved', token: 'tok', sessionId: 's1', participant, expiresAt, thread: 't1' } }),
      )
      s.expectHas(AdoptSession.make({ token: 'tok', sessionId: 's1', participant, expiresAt, thread: 't1' }))
      s.resolve(AdoptSession, LoginMessage.SignedIn())
    }),
  )

  it.effect('says Sam did not let this browser in on Deny, and that Sam never answered after ten minutes', () =>
    Effect.gen(function* () {
      waitFor()
      const denied = yield* HtmlScene.make(LoginNoDeps, { mode: 'signin' })
      denied.subscription(pollKey(denied.subscriptions), LoginMessage.Polled({ status: { _tag: 'Denied', sharer: 'Sam' } }))
      denied.expect(byId('guest-waiting')).toBeAbsent()
      denied.expect(byId('login-error')).toHaveText(/Sam did not let this browser in\. — Ask Sam for a new link/)
      denied.expect(byId('login-request')).toBeAbsent()

      waitFor()
      const expired = yield* HtmlScene.make(LoginNoDeps, { mode: 'signin' })
      expired.subscription(pollKey(expired.subscriptions), LoginMessage.Polled({ status: { _tag: 'Expired', sharer: 'Sam' } }))
      expired.expect(byId('login-error')).toHaveText(/Sam did not answer within ten minutes\. — Ask Sam for a new link\./)
    }),
  )

  it.effect('a second browser on a used link reads the refusal that names the sharer', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(LoginNoDeps, {
        mode: 'signin',
        error: 'This link was already used — ask Sam for a new one',
        hint: 'A named link lets one browser in.',
      })
      s.expect(byId('login-error')).toHaveText(/This link was already used — ask Sam for a new one/)
      s.expect(byId('guest-waiting')).toBeAbsent()
    }),
  )
})

describe('the join page', () => {
  it.effect('takes the six-character code as typed, upper-cased with spaces dropped, and asks nobody for access', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(LoginNoDeps, { mode: 'join' })
      s.expect(Locator.tag('h1')).toHaveText('Join with a code')
      s.expect(byId('login-request')).toBeAbsent()
      s.type(byId('join-code'), 'k7m 2qx')
      s.click(byId('join-submit'))
      s.expectHas(SubmitCode.make({ code: 'K7M2QX' }))
      s.resolve(SubmitCode, LoginMessage.SignedIn())
    }),
  )

  /** The printable card sends a friend here with six words: the field holds them as typed, and the page names both ways in. */
  it.effect('takes the passphrase a printed card names, whole and as typed', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(LoginNoDeps, { mode: 'join' })
      s.expect(Locator.text('Type the code or the passphrase the person who invited you gave you.')).toExist()
      s.expect(byId('join-code')).toHaveAttribute('maxlength', '200')
      s.expect(byId('join-code')).toHaveAttribute('autocapitalize', 'off')
      s.type(byId('join-code'), 'dawn police autumn nest spare shield')
      s.click(byId('join-submit'))
      s.expectHas(SubmitCode.make({ code: 'dawn police autumn nest spare shield' }))
      s.resolve(SubmitCode, LoginMessage.SignedIn())
    }),
  )

  /** Council 2027-01-01: the page waits in its one field, says where it joins, and Join stays quiet until something is typed. */
  it.effect('focuses its field, names the address it joins and keeps Join off until a code is typed', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(LoginNoDeps, { mode: 'join' })
      s.expect(byId('join-code')).toHaveAttribute('autofocus', '')
      s.expect(byId('join-code')).toHaveAttribute('placeholder', '6-character code, words or digits')
      s.expect(byId('login-host')).toHaveText(/^You are joining /)
      s.expect(byId('join-submit')).toBeDisabled()
      s.type(byId('join-code'), '   ')
      s.expect(byId('join-submit')).toBeDisabled()
      s.type(byId('join-code'), 'k7m 2qx')
      s.expect(byId('join-submit')).toBeDisabled(false)
    }),
  )
})
