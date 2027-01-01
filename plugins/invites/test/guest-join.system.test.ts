import { assert, describe, it } from '@effect/vitest'
import { desktop, openThreads, phone, platform, servedSession, shootInto, type Viewport } from '@notrecode/web-plugin/testing'
import type { Page } from '@playwright/test'
import { Effect, Path, Schema } from 'effect'

/**
 * Multiplayer D65–D69 on the real app: an outsider signs in with no email. Sam at 1280 px invites Ana as Comment from
 * Share. Ana opens the link at 390 px: the link binds to her browser, which waits with "Waiting for Sam to let you in"
 * and two words. Sam's Share lists "Ana is waiting" with the same two words; Approve lets her in, she lands on the one
 * thread and comments. A second browser on the same link reads "This link was already used — ask Sam for a new one".
 * In person, Sam shows a six-character code for Bo, who types it on `/join` and is in with no separate approval.
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/invites/artifacts/guest-join/{desktop-01-invited,phone-02-waiting,desktop-03-waiting-row,phone-04-commented,phone-05-used,desktop-06-code,phone-07-joined}.webp`.
 */

const connected = (page: Page) =>
  Effect.promise(() =>
    page
      .locator('#connection[data-status="connected"]')
      .waitFor({ state: 'attached', timeout: 60_000 })
      .catch(async (cause: unknown) => {
        const drew = await page
          .locator('body')
          .innerText({ timeout: 1_000 })
          .catch(() => 'unreadable')
        throw new Error(
          `waiting for a connected page: ${cause instanceof Error ? cause.message.split('\n')[0] : String(cause)} — at ${page.url()}, page drew: ${drew.replaceAll('\n', ' | ').slice(0, 600)}`,
        )
      }),
  )

const visible = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().waitFor({ state: 'visible', timeout: 30_000 }))
const textOf = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().innerText())

const CreatedThread = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))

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

describe('web: an outsider signs in with a code', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'Sam approves the browser Ana opened his link in; she comments; a second browser on that link is refused; Bo joins with a code on /join',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { call, loginLink, open, pageErrors } = yield* servedSession()
          const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', 'artifacts', 'guest-join') })

          yield* call('owner', 'participants.set', { name: 'Sam' })
          const title = 'Retries'
          const thread = Schema.decodeUnknownSync(CreatedThread)(yield* call('owner', 'threads.create', { title })).id
          yield* call('owner', 'messages.send', { thread, parts: [{ _tag: 'Text', text: 'Use a queue for the retries, capped at three.' }] })

          const sam = yield* open(desktop, 'sam desktop')
          const samLink = yield* loginLink('owner')
          yield* Effect.promise(() => sam.goto(samLink))
          yield* connected(sam)
          yield* openThread(sam, desktop, title, thread)

          // Sam invites Ana as Comment (the default for one person).
          yield* Effect.promise(() => sam.locator('[data-share="open"]').click())
          yield* visible(sam, '[data-share="sheet"]')
          yield* Effect.promise(() => sam.locator('[data-share="invite-name"]').fill('Ana'))
          yield* Effect.promise(() => sam.locator('[data-share="invite"]').click())
          const minted = sam.locator('[data-share="minted"] input')
          yield* Effect.promise(() => minted.waitFor({ state: 'visible', timeout: 30_000 }))
          const link = yield* Effect.promise(() => minted.inputValue())
          assert.match(link, new RegExp(`\\?thread=${thread}#join=`, 'u'), `the link names the thread: ${link}`)
          yield* shoot(sam, 'desktop-01-invited.png')
          yield* Effect.promise(() => sam.keyboard.press('Escape'))

          // Ana opens it on her phone: the link binds to this browser, which waits for Sam with two words.
          const ana = yield* open(phone, 'ana phone')
          yield* Effect.promise(() => ana.goto(link))
          yield* visible(ana, '#guest-waiting')
          assert.strictEqual(yield* textOf(ana, '#guest-waiting-title'), 'Waiting for Sam to let you in')
          const match = (yield* Effect.promise(() => ana.locator('#guest-waiting [data-access-match]').first().getAttribute('data-access-match'))) ?? ''
          assert.match(match, /^[a-z]+-[a-z]+$/u, `two words: ${match}`)
          assert.strictEqual(yield* Effect.promise(() => ana.locator('#login-request').count()), 0, 'an outsider never asks the owner for access')
          yield* shoot(ana, 'phone-02-waiting.png')

          // Sam's Share lists her as waiting, with the same two words; Approve lets that browser in.
          yield* Effect.promise(() => sam.locator('[data-share="open"]').click())
          const row = sam.locator(`[data-share-waiting="${match}"]`)
          yield* Effect.promise(() => row.waitFor({ state: 'visible', timeout: 30_000 }))
          const rowText = yield* Effect.promise(() => row.innerText())
          assert.include(rowText, 'Ana is waiting')
          assert.include(rowText, match)
          yield* shoot(sam, 'desktop-03-waiting-row.png')
          yield* Effect.promise(() => row.locator('[data-share="approve"]').click())
          yield* Effect.promise(() => sam.locator('[data-share="notice"]', { hasText: 'Ana is in.' }).waitFor({ state: 'visible', timeout: 30_000 }))

          // Ana's page opens the one thread, as a commenter.
          yield* connected(ana)
          yield* Effect.promise(() => ana.locator(`[data-thread-panel="${thread}"]`).waitFor({ state: 'attached', timeout: 30_000 }))
          const bar = ana.locator('[data-comment-bar] [data-comment-bar="field"]')
          yield* Effect.promise(() => bar.waitFor({ state: 'visible', timeout: 30_000 }))
          assert.strictEqual(yield* Effect.promise(() => ana.locator('#message-draft').count()), 0, 'a commenter never gets the composer')
          yield* Effect.promise(() => bar.fill('Is a lock simpler here?'))
          yield* Effect.promise(() => ana.locator('[data-comment-bar="send"]').click())
          yield* visible(ana, '[data-comments="open"][data-open-count="1"]')
          yield* shoot(ana, 'phone-04-commented.png')
          yield* visible(sam, '[data-comments="open"][data-open-count="1"]')

          // A second browser on the same link: refused, naming Sam.
          const other = yield* open(phone, 'second browser')
          yield* Effect.promise(() => other.goto(link))
          yield* Effect.promise(() =>
            other.locator('#login-error', { hasText: 'This link was already used — ask Sam for a new one' }).waitFor({ state: 'visible', timeout: 30_000 }),
          )
          assert.strictEqual(yield* Effect.promise(() => other.locator('#guest-waiting').count()), 0, 'no waiting page for a used link')
          assert.strictEqual(yield* Effect.promise(() => other.locator(`[data-thread-panel="${thread}"]`).count()), 0, 'the thread stays closed')
          yield* shoot(other, 'phone-05-used.png')

          // In person: Sam invites Bo and shows a code; Bo types it on /join and is in, no approval asked.
          yield* Effect.promise(() => sam.locator('[data-share="invite-name"]').fill('Bo'))
          yield* Effect.promise(() => sam.locator('[data-share="invite"]').click())
          const boRow = sam.locator('[data-share-invite]', { hasText: 'Bo' })
          yield* Effect.promise(() => boRow.waitFor({ state: 'visible', timeout: 30_000 }))
          yield* Effect.promise(() => boRow.locator('[data-share="show-code"]').click())
          yield* visible(sam, '[data-share="code-text"]')
          const code = yield* textOf(sam, '[data-share="code-text"]')
          assert.match(code, /^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{6}$/u, `six characters: ${code}`)
          assert.strictEqual(yield* textOf(sam, '[data-share="code-warning"]'), 'Send the code by a different channel than the link.')
          yield* Effect.promise(() => sam.locator('[data-share="join-code"]').scrollIntoViewIfNeeded())
          yield* shoot(sam, 'desktop-06-code.png')

          const bo = yield* open(phone, 'bo phone')
          yield* Effect.promise(() => bo.goto(`${new URL(link).origin}/join`))
          yield* visible(bo, '#join-code')
          yield* Effect.promise(() => bo.locator('#join-code').fill(`${code.slice(0, 3).toLowerCase()} ${code.slice(3)}`))
          yield* Effect.promise(() => bo.locator('#join-submit').click())
          yield* connected(bo)
          yield* Effect.promise(() => bo.locator(`[data-thread-panel="${thread}"]`).waitFor({ state: 'attached', timeout: 30_000 }))
          // The code carries the invitation's role: Comment, the same bar Ana has.
          yield* visible(bo, '[data-comment-bar] [data-comment-bar="field"]')
          yield* visible(bo, '[data-comments="open"][data-open-count="1"]')
          yield* shoot(bo, 'phone-07-joined.png')

          assert.deepStrictEqual(pageErrors, [], 'no page errors on any page')
        }).pipe(Effect.scoped),
      // A whole web build, a real `notre serve` and four Chromium contexts.
      300_000,
    )
  })
})
