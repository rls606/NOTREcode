import { assert, describe, it } from '@effect/vitest'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { letGuestIn, openThreads, platform, servedBundle, type Viewport } from '@notrecode/web-plugin/testing'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * Multiplayer M8 on the real app (plans/work/multiplayer.md §9), and owner round 38's "invite in two clicks": Sam at 1280
 * px opens Share, types Lee and presses Invite — the link is on his clipboard and on the sheet — and Lee opens it at 390 px
 * and lands on the thread as a commenter (D17's default for one person). Lee's page has
 * the Comment bar where a composer would be, and no New thread, `+` or blank New thread tab: a guest cannot start a
 * thread. Lee comments from the bar and Sam's message counts it. Sam opens Share in the thread header, reads Lee as a
 * commenter, removes her, and Lee's page gives way to the sign-in screen: her session is over.
 * After a reload Share still copies the link for anyone the server keeps, and Reset link ends Mia's session (D43).
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/comments/artifacts/{desktop-00-invited,phone-01-comment-bar,desktop-00-comment-bar,desktop-01-share,phone-01-share,desktop-02-removed,phone-02-removed,desktop-03-kept-link,phone-03-kept-link,phone-03-reset}.png`.
 */

const screenshots = globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1'

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

/** The page is signed in and live; a miss says what the page drew instead. */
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
          `waiting for a connected page: ${cause instanceof Error ? cause.message.split('\n')[0] : String(cause)} — page drew: ${drew.slice(0, 600)}`,
        )
      }),
  )

/** The invitation link must name the address `notre serve` answers on, and `invites.create` refuses a loopback origin. */
const tailnetHost = 'mates.tail1234.ts.net'
const browserArgs = [`--host-resolver-rules=MAP ${tailnetHost} 127.0.0.1`] as const

const reservePort: Effect.Effect<number> = Effect.scoped(
  NodeSocketServer.make({ host: '127.0.0.1', port: 0 }).pipe(Effect.map(server => (server.address._tag === 'InetAddressV4' ? server.address.port : 0))),
).pipe(Effect.orDie)

/** `notre serve` from the run's shared bundle (`served-app.ts`); stdout carries its address, stderr is kept for a refusal. */
const startServe = (options: { readonly bundle: string; readonly home: string; readonly outside: string; readonly env: Readonly<Record<string, string>> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(
      ChildProcess.make(globalThis.process.execPath, [options.bundle, 'serve'], {
        cwd: options.outside,
        env: {
          NOTRECODE_TEST_OWNER_PID: globalThis.process.env['NOTRECODE_TEST_OWNER_PID'] ?? '',
          ...options.env,
          PATH: globalThis.process.env['PATH'] ?? '',
          HOME: options.home,
          NOTRECODE_HOME: options.home,
          NOTRECODE_PROJECT: options.outside,
          NOTRECODE_OPEN: '0',
          NOTRECODE_COMPILE_CACHE: 'off',
        },
        extendEnv: false,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      }),
    )
    const said: Array<string> = []
    yield* child.stderr.pipe(
      Stream.decodeText,
      Stream.runForEach(text => Effect.sync(() => said.push(text))),
      Effect.forkScoped,
    )
    const line = yield* child.stdout.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.filter(candidate => candidate.startsWith('http://')),
      Stream.runHead,
    )
    if (Option.isNone(line))
      return yield* Effect.die(new Error(`notre serve exited ${yield* child.exitCode} before printing its address: ${said.join('').slice(-1500)}`))

    return { child, url: line.value }
  })

/** One call on the server's HTTP channel as the owner's token: the fixture is prepared without a browser. */
const callOk = (options: { readonly url: string; readonly token: string; readonly operation: string; readonly body: typeof Schema.Json.Type }) =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise(() =>
      fetch(`${options.url}/invoke/${options.operation}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(options.body),
      }),
    )
    const body = yield* Effect.tryPromise(() => response.text())
    if (response.status !== 200) return yield* Effect.die(new Error(`${options.operation} answered ${response.status}: ${body}`))

    return body
  })

const Created = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))
const MintedLink = Schema.fromJsonString(Schema.Struct({ link: Schema.String }))
const Invites = Schema.fromJsonString(
  Schema.Struct({ invites: Schema.Array(Schema.Struct({ id: Schema.String, target: Schema.String, status: Schema.String })) }),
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

describe('web: the commenter role and Share', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a commenter guest comments from the Comment bar with no way to start a thread; Sam removes her from Share and her session ends',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-share-system-' })
          const serveHome = path.join(scratch, 'serve-home')
          const outside = path.join(scratch, 'outside')
          for (const directory of [serveHome, outside]) yield* fs.makeDirectory(directory, { recursive: true })
          const ownerToken = `owner-${WallClock.randomId()}`
          const port = yield* reservePort
          yield* fs.writeFileString(
            path.join(serveHome, 'config.json'),
            `${JSON.stringify(
              {
                participant: { id: 'owner', kind: 'human' },
                // Only the owner signs in until a guest joins by an invitation: the people plugins load anyway (multiplayer M34).
                sharing: true,
                server: {
                  host: '127.0.0.1',
                  port,
                  tokens: [{ token: 'secret:OWNER', participant: { id: 'owner', kind: 'human' } }],
                  expose: ['@default', '@ui', '@admin'],
                },
                plugins: { builtin: { 'web-auth': { config: { publicUrl: `http://${tailnetHost}:${String(port)}` } } } },
              },
              null,
              2,
            )}\n`,
          )
          const serve = yield* Effect.acquireRelease(
            startServe({ bundle: path.join(yield* servedBundle, 'notre.mjs'), home: serveHome, outside, env: { NOTRECODE_SECRET_OWNER: ownerToken } }),
            ({ child }) => child.kill().pipe(Effect.ignore),
          )
          const owner = (operation: string, body: typeof Schema.Json.Type) => callOk({ url: serve.url, token: ownerToken, operation, body })

          yield* owner('participants.set', { name: 'Sam' })
          const title = 'Retries'
          const thread = Schema.decodeUnknownSync(Created)(yield* owner('threads.create', { title })).id
          yield* owner('messages.send', { thread, parts: [{ _tag: 'Text', text: 'Use a queue for the retries, capped at three.' }] })

          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => chromium.launch({ args: [...browserArgs] })),
            (instance: Browser) => Effect.promise(() => instance.close()),
          )
          const pageErrors: Array<string> = []
          const open = (viewport: Viewport, label: string) =>
            Effect.gen(function* () {
              const context: BrowserContext = yield* Effect.acquireRelease(
                Effect.promise(() =>
                  browser.newContext({
                    viewport: { width: viewport.width, height: viewport.height },
                    reducedMotion: 'reduce',
                    hasTouch: viewport.touch ?? false,
                    isMobile: viewport.touch ?? false,
                  }),
                ),
                (instance: BrowserContext) => Effect.promise(() => instance.close()),
              )
              const page = yield* Effect.promise(() => context.newPage())

              page.on('pageerror', error => pageErrors.push(`${label}: ${error.message}`))
              page.setDefaultTimeout(60_000)
              return page
            })
          const shoot = (page: Page, name: string) =>
            Effect.gen(function* () {
              if (!screenshots) return
              const directory = path.resolve(import.meta.dirname, '..', 'artifacts')
              yield* fs.makeDirectory(directory, { recursive: true })
              yield* Effect.promise(() => page.screenshot({ path: path.join(directory, name), animations: 'disabled' }))
            })
          const count = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).count())

          const sam = yield* open(desktop, 'sam desktop')
          const samLink = Schema.decodeUnknownSync(MintedLink)(yield* owner('web.signIn', {})).link
          yield* Effect.promise(() => sam.goto(samLink))
          yield* connected(sam)
          yield* openThread(sam, desktop, title, thread)

          // Two clicks: Share, then Invite after the name. The link goes onto the clipboard and stays on the sheet.
          yield* Effect.promise(() => sam.locator('[data-share="open"]').click())
          // Owner round 44: no dialog. The panel hangs under its button (Figma, Linear), the page behind it stays undimmed
          // and live, Escape closes it, and the name typed is still there on the next open.
          const panel = sam.locator('[data-share="sheet"]')
          yield* Effect.promise(() => panel.waitFor({ state: 'visible', timeout: 30_000 }))
          // The kit places the popup once it has measured it: wait for that, then read where it landed.
          const placement = Effect.promise(() =>
            sam
              .waitForFunction(
                () => {
                  const button = document.querySelector('[data-share="open"]')?.getBoundingClientRect()
                  const popup = document.querySelector('[data-share="sheet"]')?.getBoundingClientRect()
                  return button !== undefined && popup !== undefined && popup.top >= button.bottom - 1
                },
                undefined,
                { timeout: 10_000 },
              )
              .catch(() => undefined)
              .then(() =>
                sam.evaluate(() => {
                  const button = document.querySelector('[data-share="open"]')?.getBoundingClientRect()
                  const popup = document.querySelector('[data-share="sheet"]')?.getBoundingClientRect()
                  return {
                    below: button !== undefined && popup !== undefined && popup.top >= button.bottom - 1,
                    rightAligned: button !== undefined && popup !== undefined && Math.abs(popup.right - button.right) < 24,
                    modal: document.querySelector('[data-share="sheet"]')?.closest('[aria-modal="true"]') !== null,
                    dimmed: [...document.querySelectorAll('dialog *')].some(element => {
                      const box = element.getBoundingClientRect()
                      return (
                        box.width >= window.innerWidth && box.height >= window.innerHeight && getComputedStyle(element).backgroundColor !== 'rgba(0, 0, 0, 0)'
                      )
                    }),
                  }
                }),
              ),
          )
          const placed = yield* placement
          assert.isTrue(placed.below, 'the panel opens under the Share button')
          assert.isTrue(placed.rightAligned, 'the panel lines up with the Share button’s right edge')
          assert.isFalse(placed.modal, 'Share is not a modal dialog')
          assert.isFalse(placed.dimmed, 'nothing dims the page behind it')
          yield* Effect.promise(() => sam.locator('[data-share="invite-name"]').fill('Lee'))
          yield* Effect.promise(() => sam.keyboard.press('Escape'))
          yield* Effect.promise(() => panel.waitFor({ state: 'detached', timeout: 30_000 }))
          yield* Effect.promise(() => sam.locator('[data-share="open"]').click())
          assert.strictEqual(yield* Effect.promise(() => sam.locator('[data-share="invite-name"]').inputValue()), 'Lee', 'the name typed survives a reopen')
          yield* Effect.promise(() => sam.locator('[data-share="invite"]').click())
          const minted = sam.locator('[data-share="minted"] input')
          yield* Effect.promise(() => minted.waitFor({ state: 'visible', timeout: 30_000 }))
          const invitation = { link: yield* Effect.promise(() => minted.inputValue()) }
          assert.match(invitation.link, new RegExp(`\\?thread=${thread}#join=`, 'u'), `the link names the thread: ${invitation.link}`)
          // The QR waits behind its button: the kit's crisp code a phone camera reads (owner round 40).
          yield* Effect.promise(() => sam.locator('[data-share="qr"]').click())
          yield* Effect.promise(() => sam.locator('[data-share="qr-code"]').waitFor({ state: 'visible', timeout: 30_000 }))
          yield* shoot(sam, 'desktop-00-invited.png')
          yield* Effect.promise(() => sam.locator('[data-share="close"]').click())

          // Lee's invitation opens on its thread, in the tab a New thread page would take.
          const lee = yield* open(phone, 'lee phone')
          yield* Effect.promise(() => lee.goto(invitation.link))
          // The named link binds to Lee's browser, which waits for Sam to compare the two words and let it in.
          yield* letGuestIn(lee, code => owner('invites.approve', { code }))
          yield* connected(lee)
          yield* Effect.promise(() => lee.locator(`[data-thread-panel="${thread}"]`).waitFor({ state: 'attached', timeout: 30_000 }))

          // A commenter: the Comment bar where the composer would be, never the composer or View only.
          const bar = lee.locator('[data-comment-bar] [data-comment-bar="field"]')
          yield* Effect.promise(() => bar.waitFor({ state: 'visible', timeout: 30_000 }))
          assert.strictEqual(yield* count(lee, '#message-draft'), 0, 'a commenter never gets the composer')
          assert.strictEqual(yield* count(lee, '[data-part="view-only"]'), 0, 'the Comment bar stands in for View only')
          assert.isAtLeast((yield* Effect.promise(() => bar.boundingBox()))?.height ?? 0, 44, 'the field is a 44 px target on a phone')
          // A guest cannot start a thread: no `+`, no New thread button, no blank New thread tab.
          assert.strictEqual(yield* count(lee, '[data-wb-new-tab]'), 0, 'no + on any tab strip')
          assert.strictEqual(yield* count(lee, '#sidebar-new-thread, #main-new-thread, #phone-nav-new'), 0, 'no New thread button')
          assert.strictEqual(yield* count(lee, '[data-thread-panel=""]'), 0, 'no blank New thread tab')
          assert.strictEqual(yield* count(lee, '#new-thread, [data-project-new], [data-add-project]'), 0, 'no New thread or Add project in the thread list')

          yield* Effect.promise(() => bar.fill('Is a lock simpler here?'))
          yield* Effect.promise(() => lee.locator('[data-comment-bar="send"]').click())
          yield* Effect.promise(() => lee.locator('[data-comments="open"][data-open-count="1"]').first().waitFor({ state: 'visible', timeout: 30_000 }))
          assert.strictEqual(yield* Effect.promise(() => bar.inputValue()), '', 'the bar clears once the comment is in')
          yield* shoot(lee, 'phone-01-comment-bar.png')
          // The same bar on a desktop width, for the pair of pictures the feature keeps.
          if (screenshots) {
            yield* Effect.promise(() => lee.setViewportSize({ width: desktop.width, height: desktop.height }))
            yield* Effect.promise(() => bar.waitFor({ state: 'visible' }))
            yield* Effect.promise(() => lee.locator('[data-comments="open"][data-open-count="1"]').first().waitFor({ state: 'visible', timeout: 30_000 }))
            yield* Effect.promise(() => lee.locator('#threads li[data-thread]').first().waitFor({ state: 'visible', timeout: 30_000 }))
            yield* shoot(lee, 'desktop-00-comment-bar.png')
            yield* Effect.promise(() => lee.setViewportSize({ width: phone.width, height: phone.height }))
          }

          // Sam: the comment counts on his message; Share lists Lee as a commenter.
          yield* Effect.promise(() => sam.locator('[data-comments="open"][data-open-count="1"]').first().waitFor({ state: 'visible', timeout: 30_000 }))
          yield* Effect.promise(() => sam.locator('[data-share="open"]').click())
          const sheet = sam.locator('[data-share="sheet"]')
          // The sheet reads who has access again when it opens: Lee has joined by now.
          const leeRow = sheet.locator('[data-share-invite]', { hasText: 'Lee', hasNotText: 'not joined yet' })
          yield* Effect.promise(() => leeRow.waitFor({ state: 'visible', timeout: 30_000 }))
          assert.include(yield* Effect.promise(() => leeRow.innerText()), 'Comment')
          assert.match(yield* Effect.promise(() => sheet.locator('[data-share-person="owner"]').innerText()), /Sam\s*Owner$/u, 'the owner by name')
          const again = yield* placement
          assert.isTrue(again.below && again.rightAligned, 'the panel opens under the Share button again after the header refits')
          yield* shoot(sam, 'desktop-01-share.png')
          // A phone: the same panel as a bottom sheet over the page, every row a 44 px target.
          yield* Effect.promise(() => sam.keyboard.press('Escape'))
          yield* Effect.promise(() => sheet.waitFor({ state: 'detached', timeout: 30_000 }))
          yield* Effect.promise(() => sam.setViewportSize({ width: phone.width, height: phone.height }))
          // The phone header draws no Share button: the thread's ⋯ has its row.
          yield* Effect.promise(() => sam.locator('#thread-menu').click())
          yield* Effect.promise(() => sam.locator('[data-tab-menu-item="plugin:plugin-manager/share-thread"]').click())
          yield* Effect.promise(() => leeRow.waitFor({ state: 'visible', timeout: 30_000 }))
          const sheetBox = yield* Effect.promise(() => sheet.boundingBox())
          assert.closeTo(Math.round((sheetBox?.y ?? 0) + (sheetBox?.height ?? 0)), phone.height, 2, 'a phone draws Share as a bottom sheet')
          yield* shoot(sam, 'phone-01-share.png')
          yield* Effect.promise(() => sam.keyboard.press('Escape'))
          yield* Effect.promise(() => sheet.waitFor({ state: 'detached', timeout: 30_000 }))
          yield* Effect.promise(() => sam.setViewportSize({ width: desktop.width, height: desktop.height }))
          yield* Effect.promise(() => sam.locator('[data-share="open"]').click())
          yield* Effect.promise(() => leeRow.waitFor({ state: 'visible', timeout: 30_000 }))

          // Remove access is the last choice of her role select (Docs).
          yield* Effect.promise(() => leeRow.locator('[data-select-field^="share-role-"]').click())
          yield* Effect.promise(() => sam.locator('[data-select-option^="share-role-"][data-value="remove"]').click())
          yield* Effect.promise(() => sam.locator('#page-dialog-confirm').click())
          yield* Effect.promise(() => sheet.locator('[data-share="notice"]', { hasText: 'Removed Lee.' }).waitFor({ state: 'visible', timeout: 30_000 }))
          // The notice lands before the sheet reads who has access again: wait for her row to go, then count.
          yield* Effect.promise(() => leeRow.waitFor({ state: 'detached', timeout: 30_000 }))
          assert.strictEqual(yield* Effect.promise(() => leeRow.count()), 0, 'Lee is gone from the sheet')
          yield* shoot(sam, 'desktop-02-removed.png')

          // Lee's session is over: her page gives way to the sign-in screen.
          yield* Effect.promise(() => lee.locator('#login').waitFor({ state: 'visible', timeout: 30_000 }))
          assert.strictEqual(yield* count(lee, `[data-thread-panel="${thread}"]`), 0, 'the thread is gone from her page')
          yield* shoot(lee, 'phone-02-removed.png')

          // In two browsers: Sam opens the thread to anyone with the link and Mia joins through it; after a reload the
          // server keeps no link, so Share offers New link (IF9) and copies the new one; Reset link ends Mia's session.
          yield* Effect.promise(() => sam.keyboard.press('Escape'))
          yield* Effect.promise(() => sam.locator('[data-share="open"]').click())
          yield* Effect.promise(() => sam.locator('[data-select-field="share-general"]').click())
          yield* Effect.promise(() => sam.locator('[data-select-option="share-general"][data-value="anyone"]').click())
          yield* Effect.promise(() => sam.locator('[data-share="create-link"]').click())
          yield* Effect.promise(() => sam.locator('[data-share="general"][data-access="anyone"]').waitFor({ state: 'visible', timeout: 30_000 }))
          const keptLink = Effect.gen(function* () {
            const listed = Schema.decodeUnknownSync(Invites)(yield* owner('invites.list', { thread }))

            const anyone = listed.invites.find(invite => invite.target === 'anyone' && (invite.status === 'pending' || invite.status === 'joined'))
            assert.isDefined(anyone, 'a live link for anyone')
            return Schema.decodeUnknownSync(KeptLink)(yield* owner('invites.newLink', { id: anyone?.id ?? '' })).link ?? ''
          })
          const anyoneLink = yield* keptLink
          assert.match(anyoneLink, /#join=/u)
          const mia = yield* open(phone, 'mia phone')
          yield* Effect.promise(() => mia.goto(anyoneLink))
          yield* connected(mia)
          yield* Effect.promise(() => mia.locator(`[data-thread-panel="${thread}"]`).waitFor({ state: 'attached', timeout: 30_000 }))

          yield* Effect.promise(() => sam.reload())
          yield* connected(sam)
          // Plain HTTP on the tailnet has no async clipboard: the page copies through a selected textarea, which the copy
          // event names.
          yield* Effect.promise(() =>
            sam.evaluate(() =>
              document.addEventListener(
                'copy',
                event => document.documentElement.setAttribute('data-test-copied', event.target instanceof HTMLTextAreaElement ? event.target.value : ''),
                { capture: true },
              ),
            ),
          )
          yield* Effect.promise(() => sam.locator('[data-share="open"]').click())
          yield* Effect.promise(() => sam.locator('[data-share="general"][data-access="anyone"]').waitFor({ state: 'visible', timeout: 30_000 }))
          yield* Effect.promise(() => sam.locator('[data-share="new-link"]').click())
          yield* Effect.promise(() => sam.locator('[data-share="copy-link"]').click())
          yield* Effect.promise(() => sam.locator('[data-share="copy-link"]', { hasText: 'Copied' }).waitFor({ state: 'visible', timeout: 30_000 }))
          const copied = yield* Effect.promise(() => sam.evaluate(() => document.documentElement.getAttribute('data-test-copied')))
          assert.match(copied ?? '', /#join=/u, 'after a reload, New link then Copy link copies a new link')
          assert.notStrictEqual(copied, anyoneLink, 'New link changed the code')
          yield* shoot(sam, 'desktop-03-kept-link.png')
          if (screenshots) {
            yield* Effect.promise(() => sam.keyboard.press('Escape'))
            yield* Effect.promise(() => sam.setViewportSize({ width: phone.width, height: phone.height }))
            yield* Effect.promise(() => sam.locator('#thread-menu').click())
            yield* Effect.promise(() => sam.locator('[data-tab-menu-item="plugin:plugin-manager/share-thread"]').click())
            yield* Effect.promise(() => sam.locator('[data-share="reset-link"]').waitFor({ state: 'visible', timeout: 30_000 }))
            yield* shoot(sam, 'phone-03-kept-link.png')
            yield* Effect.promise(() => sam.keyboard.press('Escape'))
            yield* Effect.promise(() => sam.setViewportSize({ width: desktop.width, height: desktop.height }))
            yield* Effect.promise(() => sam.locator('[data-share="open"]').click())
          }

          yield* Effect.promise(() => sam.locator('[data-share="reset-link"]').click())
          yield* Effect.promise(() => sam.locator('#page-dialog-confirm').click())
          yield* Effect.promise(() => sam.locator('[data-share="notice"]', { hasText: 'Link reset' }).waitFor({ state: 'visible', timeout: 30_000 }))
          // Mia joined through the old link: her session is over, and that link signs nobody in any more.
          yield* Effect.promise(() => mia.locator('#login').waitFor({ state: 'visible', timeout: 30_000 }))
          const fresh = yield* keptLink
          assert.notStrictEqual(fresh, anyoneLink, 'Reset link made a new link')
          yield* shoot(mia, 'phone-03-reset.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors on any page')
        }).pipe(Effect.scoped),
      // A whole web build, a real `notre serve` and two Chromium contexts.
      240_000,
    )
  })
})
