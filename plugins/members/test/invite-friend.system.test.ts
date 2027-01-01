import { assert, describe, it } from '@effect/vitest'
import { desktop, phone, pickOption, platform, servedSession, shootInto, type Viewport, waitStep } from '@notrecode/web-plugin/testing'
import type { Page } from '@playwright/test'
import { Effect, Path } from 'effect'

/**
 * Invite a friend onto the installation (plans/instance-invites S1 line 3; asks rjp0k459, gcrhdd5q, dm7j5sz5), walked on a
 * real `notre serve` at 1280 px and at 390 px. The owner opens Settings › Members, picks the friend role and one project,
 * three people and a link that works for a day, creates the invitation and sees its link once, with Copy and its QR code.
 * The friend opens the link in another browser and waits on two words; the owner checks who waits, approves those words,
 * and the friend's page connects. `NOTRECODE_SCREENSHOTS=1` writes
 * `plugins/members/artifacts/invite-friend-{desktop-01-link,desktop-02-waiting,phone-01-link}.webp`.
 */

const connected = (page: Page) =>
  waitStep({ page, step: 'a connected page', locator: page.locator('#connection[data-status="connected"]'), state: 'attached', timeout: 60_000 })

const openMembers = (page: Page) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.goto(`${new URL(page.url()).origin}/?settings=plugin:members`))
    yield* connected(page)
    yield* Effect.promise(async () => {
      const section = page.locator('#settings-sections-island').getByRole('tab', { name: 'Members', exact: true })
      const org = page.locator('[data-members-org]')
      await org.or(section).first().waitFor({ state: 'visible', timeout: 30_000 })
      if ((await org.count()) === 0) await section.click()
    })
    yield* waitStep({ page, step: 'the organization', locator: page.locator('[data-members-org="acme"]'), state: 'visible', timeout: 30_000 })
  })

/** The friend invitation from the form: role, one project, three people, a day; returns the link shown once. */
const inviteFriend = (page: Page, viewport: Viewport) =>
  Effect.gen(function* () {
    yield* pickOption(page, 'members-invite-role', 'friend')
    const invite = page.locator('[data-members-action="invite"]')
    assert.isTrue(yield* Effect.promise(() => invite.isDisabled()), `${viewport.name}: a friend with no project cannot be invited`)
    yield* Effect.promise(() => page.locator('[data-members-invite-project="api"]').click())
    yield* pickOption(page, 'members-invite-uses', '3')
    yield* pickOption(page, 'members-invite-ttl', '86400000')
    yield* Effect.promise(() => invite.click())
    const shown = page.locator('[data-members-link] [data-members-code]')
    yield* waitStep({ page, step: 'the link, shown once', locator: shown, state: 'visible', timeout: 30_000 })
    const link = yield* Effect.promise(() => shown.innerText())
    assert.include(link, '#join=', `${viewport.name}: a browser link`)
    yield* Effect.promise(() => page.locator('[data-members-action="show-qr"]').click())
    yield* waitStep({ page, step: 'its QR code', locator: page.locator('[data-members-qr]'), state: 'visible', timeout: 30_000 })
    // Each picture starts just under the settings page's sticky search bar, so its first line is not hidden: a desktop's
    // at Invite a friend (the form, then the link), a phone's at the link and its QR code.
    const target = viewport.name === phone.name ? '[data-members-link]' : '[data-members-invite]'
    yield* Effect.promise(() => page.locator(target).evaluate(underStickyBar))

    return link
  })

/** Scrolls an element to the top of its scroller, then back by the height of the bars pinned over the top of the screen. */
const underStickyBar = (element: Element) => {
  element.scrollIntoView({ block: 'start' })
  const top = element.getBoundingClientRect().top
  let covered = 0
  for (const other of document.querySelectorAll('*')) {
    const position = getComputedStyle(other).position
    if (position !== 'sticky' && position !== 'fixed') continue
    const box = other.getBoundingClientRect()
    const pinnedOnTop = box.height > 0 && box.top < window.innerHeight / 3 && box.height < window.innerHeight / 2
    if (pinnedOnTop && box.bottom > covered && !other.contains(element)) covered = box.bottom
  }
  let scroller = element.parentElement
  while (scroller !== null && scroller.scrollHeight <= scroller.clientHeight) scroller = scroller.parentElement
  const by = covered - top + 8
  if (scroller === null) window.scrollBy(0, -by)
  else scroller.scrollTop -= by
}

describe('web: inviting a friend onto the installation, at desktop and phone widths', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the owner invites a friend with a link and its QR code, and approves the words the friend’s page shows',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { call, loginLink, open, pageErrors } = yield* servedSession({ mintedOwner: true })
          const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', 'artifacts') })
          yield* call('owner', 'orgs.create', { id: 'acme', name: 'Acme' })
          yield* call('owner', 'orgs.projects.add', { org: 'acme', project: 'api' })
          yield* call('owner', 'orgs.projects.add', { org: 'acme', project: 'web' })

          // 1. The owner at 1280 px: the form, then the link shown once with its QR code.
          const owner = yield* open(desktop, 'owner desktop')
          yield* Effect.promise(async () => owner.goto(await Effect.runPromise(loginLink('owner'))))
          yield* connected(owner)
          yield* openMembers(owner)
          const link = yield* inviteFriend(owner, desktop)
          yield* shoot(owner, 'invite-friend-desktop-01-link.png')

          // 2. The friend opens the link on a phone and waits on two words.
          const friend = yield* open(phone, 'friend phone')
          yield* Effect.promise(() => friend.goto(link))
          const words = friend.locator('[data-access-match]').first()
          yield* waitStep({ page: friend, step: 'the two words', locator: words, state: 'visible', timeout: 30_000 })
          const match = (yield* Effect.promise(() => words.getAttribute('data-access-match'))) ?? ''
          assert.isAbove(match.length, 2)

          // 3. The owner checks who waits, sees the same words, and approves them.
          yield* Effect.promise(() => owner.locator('[data-members-action="check-joins"]').click())
          const waiting = owner.locator(`[data-members-join="${match}"]`)
          yield* waitStep({ page: owner, step: 'the friend waiting', locator: waiting, state: 'visible', timeout: 30_000 })
          yield* Effect.promise(() => owner.locator('[data-members-joins]').evaluate(element => element.scrollIntoView({ block: 'start' })))
          yield* shoot(owner, 'invite-friend-desktop-02-waiting.png')
          yield* Effect.promise(() => owner.getByRole('button', { name: `Approve the browser showing ${match}`, exact: true }).click())
          yield* waitStep({ page: owner, step: 'nobody waiting', locator: waiting, state: 'detached', timeout: 30_000 })
          yield* connected(friend)

          // 4. The owner on a phone: the same form, no sideways scroll.
          const ownerPhone = yield* open(phone, 'owner phone')
          yield* Effect.promise(async () => ownerPhone.goto(await Effect.runPromise(loginLink('owner'))))
          yield* connected(ownerPhone)
          yield* openMembers(ownerPhone)
          yield* inviteFriend(ownerPhone, phone)
          const scroll = yield* Effect.promise(() =>
            ownerPhone.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth })),
          )
          assert.strictEqual(scroll.scroll, scroll.client, 'the invite form does not scroll sideways at 390 px')
          yield* shoot(ownerPhone, 'invite-friend-phone-01-link.png')

          // 5. The server agrees: the friend is a person of their own in acme, on the api project.
          const members = yield* call('owner', 'orgs.get', { org: 'acme' })
          assert.match(members, /"participant":"person:[0-9a-f]{24}"[^}]*"role":"friend"/u, 'the friend joined as their own person')
          assert.deepStrictEqual(pageErrors, [], 'no page errors on any page')
        }).pipe(Effect.scoped),
      // A real `notre serve` and three Chromium contexts, on a loaded machine.
      300_000,
    )
  })
})
