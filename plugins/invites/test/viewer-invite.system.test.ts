import { assert, describe, it } from '@effect/vitest'
import { desktop, openThreads, phone, platform, servedSession, shootInto, type Viewport } from '@notrecode/web-plugin/testing'
import type { Page } from '@playwright/test'
import { Effect, Path, Schema } from 'effect'

/**
 * Multiplayer M40 (roadmap proof C8, D106) on the real app: a viewer from outside the team. The installation has a team
 * (organization Acme, Alice a member) with a thread and a file of its own. Sam at 1280 px opens Share on the Review
 * thread and invites Vi as View. Vi, in no organization, opens the link at 390 px in a browser of her own; Sam approves
 * the two words. Vi's page opens Review read-only ("View only", no composer, no comment bar) and follows Sam's next
 * message live. With her page's session the server refuses a send, and every read of the team's thread or its file,
 * and lists Review alone. Sam's Share lists her as View; Revoke ends her live view.
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/invites/artifacts/viewer-invite/{desktop-01-invite,phone-02-waiting,phone-03-viewing,desktop-04-share,phone-05-revoked}.webp`.
 */

const connected = (page: Page) => Effect.promise(() => page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached', timeout: 60_000 }))

const visible = (page: Page, selector: string, hasText?: string) =>
  Effect.promise(() =>
    page
      .locator(selector, hasText === undefined ? {} : { hasText })
      .first()
      .waitFor({ state: 'visible', timeout: 30_000 }),
  )

const CreatedThread = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))
const PutArtifact = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))
const Invites = Schema.fromJsonString(
  Schema.Struct({ invites: Schema.Array(Schema.Struct({ id: Schema.String, role: Schema.String, target: Schema.String, status: Schema.String })) }),
)
const Listed = Schema.decodeUnknownSync(Schema.Struct({ threads: Schema.Array(Schema.Struct({ id: Schema.String })) }))

const openThread = (page: Page, viewport: Viewport, title: string, threadId: string) =>
  Effect.gen(function* () {
    yield* openThreads(page, viewport)
    yield* Effect.promise(async () => {
      const row = page.locator('#threads li[data-thread]', { hasText: title })
      await row.waitFor({ state: 'attached', timeout: 30_000 })
      await row.locator('button').first().click()
      await page.locator(`[data-thread-panel="${threadId}"]`).waitFor({ state: 'attached', timeout: 30_000 })
    })
  })

/** What the page keeps under `notrecode.session`, of which this test sends the token. */
const KeptSession = Schema.fromJsonString(Schema.Struct({ token: Schema.optionalKey(Schema.String) }))

/** An operation with the session this page holds, straight to the server: an answer or a refusal is the server's own. */
const invokeWithPageSession = (page: Page, operation: string, body: Schema.Json) =>
  Effect.gen(function* () {
    const kept = yield* Effect.promise(() => page.evaluate(() => globalThis.localStorage.getItem('notrecode.session') ?? '{}'))
    const token = (yield* Schema.decodeUnknownEffect(KeptSession)(kept)).token ?? ''
    const answer = yield* Effect.promise(() =>
      page.evaluate(
        async ({ operation, body, token }) => {
          const response = await fetch(`/invoke/${operation}`, {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify(body),
          })
          return { status: response.status, text: await response.text() }
        },
        { operation, body, token },
      ),
    )

    return { ...answer, held: token !== '' }
  })

describe('web: a View invitation for someone outside the team (C8)', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'Sam invites Vi as View from Share; she reads the one thread live with no composer, every write and every other read is refused, and Revoke ends her view',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { call, loginLink, open, pageErrors } = yield* servedSession({ guests: ['alice'] })
          const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', 'artifacts', 'viewer-invite') })

          // The team: Acme, Alice a member, a thread and a file only the team reads.
          yield* call('owner', 'participants.set', { name: 'Sam' })
          yield* call('alice', 'participants.set', { name: 'Alice' })
          yield* call('owner', 'orgs.create', { id: 'acme', name: 'Acme' })
          yield* call('owner', 'members.add', { org: 'acme', participant: 'alice', role: 'member' })
          const teamThread = Schema.decodeUnknownSync(CreatedThread)(yield* call('owner', 'threads.create', { title: 'Pricing' })).id
          yield* call('owner', 'messages.send', { thread: teamThread, parts: [{ _tag: 'Text', text: 'The team only: prices move in March.' }] })
          const teamFile = Schema.decodeUnknownSync(PutArtifact)(
            yield* call('owner', 'artifacts.put', { text: 'the team plan', name: 'plan.md', thread: teamThread }),
          ).id

          // The thread Vi is invited to view, with a file of its own.
          const title = 'Review'
          const thread = Schema.decodeUnknownSync(CreatedThread)(yield* call('owner', 'threads.create', { title })).id
          yield* call('owner', 'messages.send', { thread, parts: [{ _tag: 'Text', text: 'The plan so far: retries capped at three.' }] })
          const reviewFile = Schema.decodeUnknownSync(PutArtifact)(
            yield* call('owner', 'artifacts.put', { text: 'the review notes', name: 'notes.md', thread }),
          ).id

          const sam = yield* open(desktop, 'sam desktop')
          const samLink = yield* loginLink('owner')
          yield* Effect.promise(() => sam.goto(samLink))
          yield* connected(sam)
          yield* openThread(sam, desktop, title, thread)

          // Sam invites Vi from Share, View picked in the invite row.
          yield* Effect.promise(() => sam.locator('[data-share="open"]').click())
          yield* visible(sam, '[data-share="sheet"]')
          yield* Effect.promise(() => sam.locator('[data-share="invite-name"]').fill('Vi'))
          yield* Effect.promise(() => sam.locator('[data-select-field="share-invite-role"]').click())
          yield* Effect.promise(() => sam.locator('[data-select-option="share-invite-role"][data-value="viewer"]').click())
          yield* Effect.promise(() => sam.locator('[data-share="invite"]').click())
          const minted = sam.locator('[data-share="minted"] input')
          yield* Effect.promise(() => minted.waitFor({ state: 'visible', timeout: 30_000 }))
          const link = yield* Effect.promise(() => minted.inputValue())
          assert.match(link, new RegExp(`\\?thread=${thread}#join=`, 'u'), `the link names the thread: ${link}`)
          yield* shoot(sam, 'desktop-01-invite.png')
          yield* Effect.promise(() => sam.keyboard.press('Escape'))

          // Vi opens it in a browser of her own, on her phone: it waits for Sam with two words.
          const vi = yield* open(phone, 'vi phone')
          // Keep the guest browser summary deterministic across macOS and Linux hosts (avoids leaking macOS hostnames).
          yield* Effect.promise(() =>
            vi.setExtraHTTPHeaders({ 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36' }),
          )
          yield* Effect.promise(() => vi.goto(link))
          yield* visible(vi, '#guest-waiting')
          const match = (yield* Effect.promise(() => vi.locator('#guest-waiting [data-access-match]').first().getAttribute('data-access-match'))) ?? ''
          assert.match(match, /^[a-z]+-[a-z]+$/u, `two words: ${match}`)
          yield* shoot(vi, 'phone-02-waiting.png')

          yield* Effect.promise(() => sam.locator('[data-share="open"]').click())
          const waiting = sam.locator(`[data-share-waiting="${match}"]`)
          yield* Effect.promise(() => waiting.waitFor({ state: 'visible', timeout: 30_000 }))
          yield* Effect.promise(() => waiting.locator('[data-share="approve"]').click())
          yield* visible(sam, '[data-share="notice"]', 'Vi is in.')
          yield* Effect.promise(() => sam.keyboard.press('Escape'))

          // Her page opens the one thread, read only.
          yield* connected(vi)
          yield* Effect.promise(() => vi.locator(`[data-thread-panel="${thread}"]`).waitFor({ state: 'attached', timeout: 30_000 }))
          yield* visible(vi, '[data-part="view-only"]', 'View only')
          yield* visible(vi, `[data-thread-panel="${thread}"]`, 'The plan so far: retries capped at three.')
          assert.strictEqual(yield* Effect.promise(() => vi.locator('#message-draft').count()), 0, 'a viewer never gets the composer')
          assert.strictEqual(yield* Effect.promise(() => vi.locator('[data-comment-bar="field"]').count()), 0, 'nor the comment bar')

          // Live: Sam's next message reaches her page.
          yield* call('owner', 'messages.send', { thread, parts: [{ _tag: 'Text', text: 'Vi, the lock version is next.' }] })
          yield* visible(vi, `[data-thread-panel="${thread}"]`, 'Vi, the lock version is next.')
          yield* shoot(vi, 'phone-03-viewing.png')

          // The server, with her session: no write, and nothing of the team's beyond the one thread.
          const write = yield* invokeWithPageSession(vi, 'messages.send', { thread, parts: [{ _tag: 'Text', text: 'let me write' }] })
          assert.isTrue(write.held, 'the page holds a session')
          assert.notStrictEqual(write.status, 200, 'a viewer’s send is refused')
          const listed = yield* invokeWithPageSession(vi, 'threads.list', {})
          assert.strictEqual(listed.status, 200, listed.text)
          assert.deepStrictEqual(
            Listed(JSON.parse(listed.text)).threads.map(row => row.id),
            [thread],
            'her list names the invited thread alone',
          )
          const own = yield* invokeWithPageSession(vi, 'artifacts.get', { id: reviewFile, include: 'text' })
          assert.strictEqual(own.status, 200, `the invited thread’s file opens: ${own.text}`)
          const elsewhere: ReadonlyArray<readonly [string, Schema.Json]> = [
            ['threads.get', { thread: teamThread }],
            ['messages.list', { thread: teamThread }],
            ['comments.list', { thread: teamThread }],
            ['artifacts.get', { id: teamFile, include: 'text' }],
            ['members.list', { org: 'acme' }],
          ]
          for (const [operation, body] of elsewhere) {
            const read = yield* invokeWithPageSession(vi, operation, body)
            assert.notStrictEqual(read.status, 200, `${operation} of the team’s is refused: ${read.text.slice(0, 200)}`)
            assert.notInclude(read.text, 'March', `${operation} leaks nothing of the team thread`)
            assert.notInclude(read.text, 'the team plan', `${operation} leaks nothing of the team file`)
          }

          // Share lists her as View with Revoke; Revoke ends her live view.
          const [invite] = Schema.decodeUnknownSync(Invites)(yield* call('owner', 'invites.list', { thread })).invites
          assert.deepStrictEqual({ role: invite?.role, target: invite?.target, status: invite?.status }, { role: 'viewer', target: 'person', status: 'joined' })
          const inviteId = invite?.id ?? ''
          yield* Effect.promise(() => sam.locator('[data-share="open"]').click())
          // The sheet draws what it last read, then the fresh read: wait for the row that says she joined.
          yield* visible(sam, `[data-share-invite="${inviteId}"]`, 'Guest ·')
          assert.include(yield* Effect.promise(() => sam.locator(`[data-share-invite="${inviteId}"]`).innerText()), 'Vi')
          yield* shoot(sam, 'desktop-04-share.png')
          yield* Effect.promise(() => sam.locator(`[data-share-invite="${inviteId}"] [data-share="revoke-access"]`).click())
          yield* Effect.promise(() => sam.locator('#page-dialog-confirm').click())
          yield* Effect.promise(() => vi.locator('#login').waitFor({ state: 'visible', timeout: 30_000 }))
          assert.strictEqual(yield* Effect.promise(() => vi.locator(`[data-thread-panel="${thread}"]`).count()), 0, 'the thread is closed to her')
          yield* shoot(vi, 'phone-05-revoked.png')

          assert.deepStrictEqual(pageErrors, [], 'no page errors on any page')
        }).pipe(Effect.scoped),
      // A whole web build, a real `notre serve` and two Chromium contexts.
      300_000,
    )
  })
})
