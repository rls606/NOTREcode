import { assert, describe, it } from '@effect/vitest'
import { desktop, openThreads, phone, platform, servedSession, shootInto, type Viewport } from '@notrecode/web-plugin/testing'
import type { Page } from '@playwright/test'
import { Effect, Path, Schema } from 'effect'

/**
 * Multiplayer D86–D87 on the real app: Sam opens a thread to anyone with the link, Ana and Bo join through it on their
 * phones. Share lists each of them as a guest row; Sam removes Ana alone. Her page gives way to the sign-in screen, and
 * opening the same link again in her browser reads "You were removed from this thread"; Bo keeps the thread and the link
 * stays live. `NOTRECODE_SCREENSHOTS=1` writes
 * `plugins/invites/artifacts/remove-guest/{desktop,phone}-{comment,approval,link,created,waiting}.webp and {desktop-01-guests,phone-02-removed}.webp`.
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
const Invites = Schema.fromJsonString(
  Schema.Struct({
    invites: Schema.Array(Schema.Struct({ id: Schema.String, target: Schema.String, status: Schema.String, stopped: Schema.optionalKey(Schema.Boolean) })),
  }),
)
const KeptLink = Schema.fromJsonString(Schema.Struct({ link: Schema.NullOr(Schema.String) }))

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

describe('web: removing one guest of a link for anyone', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'Sam removes Ana alone: her page signs out and the same link refuses her browser, Bo keeps the thread',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { call, loginLink, open, pageErrors } = yield* servedSession()
          const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', 'artifacts', 'remove-guest') })

          yield* call('owner', 'participants.set', { name: 'Sam' })
          const title = 'Drop in'
          const thread = Schema.decodeUnknownSync(CreatedThread)(yield* call('owner', 'threads.create', { title })).id
          yield* call('owner', 'messages.send', { thread, parts: [{ _tag: 'Text', text: 'Anyone with the link can read along.' }] })

          const sam = yield* open(desktop, 'sam desktop')
          const samLink = yield* loginLink('owner')
          yield* Effect.promise(() => sam.goto(samLink))
          yield* connected(sam)
          yield* openThread(sam, desktop, title, thread)

          // General access: anyone with the link.
          yield* Effect.promise(() => sam.locator('[data-share="open"]').click())
          const pick = (field: string, value: string) =>
            Effect.promise(async () => {
              await sam.locator(`[data-select-field="${field}"]`).click()
              await sam.locator(`[data-select-option="${field}"][data-value="${value}"]`).click()
              // Leave every trigger at rest for the screenshot.
              await sam.mouse.move(0, 0)
            })
          const resizeSheet = (viewport: Viewport) =>
            Effect.promise(async () => {
              await sam.keyboard.press('Escape')
              await sam.locator('[data-share="sheet"]').waitFor({ state: 'detached' })
              await sam.setViewportSize({ width: viewport.width, height: viewport.height })
              // On a phone the header's Share chip is hidden: a person opens Share from the thread's ⋯ menu.
              if (viewport === phone) {
                await sam.locator('#thread-menu').click()
                await sam.locator('[data-tab-menu-item="plugin:plugin-manager/share-thread"]').click()
              } else {
                await sam.locator('[data-share="open"]:visible').first().click()
              }
            })
          for (const size of ['desktop', 'phone'] as const) {
            if (size === 'phone') yield* resizeSheet(phone)
            yield* pick('share-general', 'anyone')
            yield* visible(sam, '[data-select-field="draft-role"]', 'Comment')
            yield* shoot(sam, `${size}-comment.png`)
            yield* pick('draft-role', 'member')
            yield* visible(sam, '[data-select-field="admission"]', 'After I let each person in')
            yield* shoot(sam, `${size}-approval.png`)
            yield* pick('admission', 'now')
            yield* visible(sam, '[data-share="warning"]', 'your machine and accounts')
            const dimensions = yield* Effect.promise(() =>
              sam.locator('[data-share="general"]').evaluate(row => ({
                edges: Array.from(row.querySelectorAll('[data-select-field]')).map(button => button.getBoundingClientRect().right),
                overflow: row.scrollWidth - row.clientWidth,
                targets: Array.from(row.querySelectorAll('button')).map(button => button.getBoundingClientRect().height),
              })),
            )
            assert.lengthOf(dimensions.edges, 5)
            assert.isAtMost(Math.max(...dimensions.edges) - Math.min(...dimensions.edges), 1)
            assert.isAtMost(dimensions.overflow, 1)
            if (size === 'phone')
              assert.isTrue(
                dimensions.targets.every(height => height >= 44),
                String(dimensions.targets),
              )
            yield* shoot(sam, `${size}-link.png`)
          }
          yield* pick('admission', 'wait')
          const createLink = Effect.gen(function* () {
            yield* Effect.promise(() => sam.locator('[data-share="create-link"]').press('Enter'))
            yield* visible(sam, '[data-share="general"][data-access="anyone"]')
            const listed = Schema.decodeUnknownSync(Invites)(yield* call('owner', 'invites.list', { thread }))
            const anyone = listed.invites.find(invite => invite.target === 'anyone' && invite.status === 'pending' && !invite.stopped)
            assert.isDefined(anyone, 'a live link for anyone')
            const link = Schema.decodeUnknownSync(KeptLink)(yield* call('owner', 'invites.newLink', { id: anyone?.id ?? '' })).link ?? ''
            assert.match(link, /#join=/u)

            return link
          })
          const promptLink = yield* createLink
          // The sheet that made the link holds it (Copy link); reopened, it holds none, since the server keeps no link,
          // and offers New link instead.
          const active = (size: string, foot: 'copy-link' | 'new-link') =>
            Effect.gen(function* () {
              yield* visible(sam, '[data-share="stop-link"]')
              yield* visible(sam, `[data-share="${foot}"]`, foot === 'copy-link' ? 'Copy link' : 'New link')
              yield* shoot(sam, `${size}-created.png`)
            })
          yield* active('phone', 'copy-link')
          yield* resizeSheet(desktop)
          yield* active('desktop', 'new-link')
          const guest = yield* open(phone, 'waiting browser')
          yield* Effect.promise(() => guest.goto(promptLink))
          yield* visible(guest, '#guest-waiting')
          const words = yield* Effect.promise(() => guest.locator('#guest-waiting [data-access-match]').first().getAttribute('data-access-match'))
          assert.match(words ?? '', /^[a-z]+-[a-z]+$/u)
          const request = sam.locator(`[data-share-waiting="${words}"]`)
          yield* Effect.promise(() => request.waitFor({ state: 'visible' }))
          yield* visible(sam, '[data-share="general"]', '1 of 10 used')
          yield* shoot(sam, 'desktop-waiting.png')
          yield* resizeSheet(phone)
          yield* Effect.promise(() => request.waitFor({ state: 'visible' }))
          yield* shoot(sam, 'phone-waiting.png')
          yield* Effect.promise(() => sam.locator('[data-share="stop-link"]').click())
          yield* Effect.promise(() => sam.locator('#page-dialog-confirm').click())
          yield* visible(sam, '[data-share="general"][data-access="restricted"]')
          yield* Effect.promise(() => request.waitFor({ state: 'detached' }))
          yield* resizeSheet(desktop)
          yield* pick('share-general', 'anyone')
          const link = yield* createLink
          yield* Effect.promise(() => sam.keyboard.press('Escape'))

          // Ana and Bo join the new comment link.
          const ana = yield* open(phone, 'ana phone')
          yield* Effect.promise(() => ana.goto(link))
          yield* connected(ana)
          yield* Effect.promise(() => ana.locator(`[data-thread-panel="${thread}"]`).waitFor({ state: 'attached', timeout: 30_000 }))
          const bo = yield* open(phone, 'bo phone')
          yield* Effect.promise(() => bo.goto(link))
          yield* connected(bo)
          yield* Effect.promise(() => bo.locator(`[data-thread-panel="${thread}"]`).waitFor({ state: 'attached', timeout: 30_000 }))

          // Share lists both as guest rows; Sam removes Ana (Guest 1) after confirming.
          yield* Effect.promise(() => sam.locator('[data-share="open"]').click())
          const guests = sam.locator('[data-share-guest]')
          yield* Effect.promise(() => guests.nth(1).waitFor({ state: 'visible', timeout: 30_000 }))
          assert.strictEqual(yield* Effect.promise(() => guests.count()), 2, 'one row per guest of the link')
          yield* shoot(sam, 'desktop-01-guests.png')
          yield* Effect.promise(() => sam.locator('[data-share="remove-guest"][aria-label="Remove Guest 1"]').click())
          yield* Effect.promise(() => sam.locator('#page-dialog-confirm').click())
          yield* visible(sam, '[data-share="notice"]', 'Removed Guest 1. The link still works for everyone else.')
          yield* Effect.promise(() => guests.nth(1).waitFor({ state: 'detached', timeout: 30_000 }))
          assert.strictEqual(yield* Effect.promise(() => guests.count()), 1, 'Bo is still listed')
          yield* visible(sam, '[data-share="general"][data-access="anyone"]')

          // Ana's session is over, and her browser cannot rejoin with the same link.
          yield* Effect.promise(() => ana.locator('#login').waitFor({ state: 'visible', timeout: 30_000 }))
          yield* Effect.promise(() => ana.goto(link))
          yield* visible(ana, '#login-error', 'You were removed from this thread')
          assert.strictEqual(yield* Effect.promise(() => ana.locator(`[data-thread-panel="${thread}"]`).count()), 0, 'the thread stays closed')
          yield* shoot(ana, 'phone-02-removed.png')

          // Bo still reads the thread, live.
          yield* Effect.promise(() => bo.reload())
          yield* connected(bo)
          yield* Effect.promise(() => bo.locator(`[data-thread-panel="${thread}"]`).waitFor({ state: 'attached', timeout: 30_000 }))

          assert.deepStrictEqual(pageErrors, [], 'no page errors on any page')
        }).pipe(Effect.scoped),
      // A whole web build, a real `notre serve` and four Chromium contexts.
      300_000,
    )
  })
})
