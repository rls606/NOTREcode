import { assert, describe, it } from '@effect/vitest'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { openSession, openSettings, openThreads, pickOption, platform, servedBundle, settingsTab, setupLeft, type Viewport } from '@notrecode/web-testing'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * Two proofs on the real app (plans/17 MB1 and NF3).
 *
 * MB1: the Members section is the members plugin’s Settings section (`plugins/members/src/ui/members.ts`). With membership off it draws the
 * empty state that creates the first organization; then one participant is added, their role changed, an invitation
 * minted and the member removed, at 1280 and 390 px with the phone's controls measured at the 44 px touch target.
 * `NOTRECODE_SCREENSHOTS=1` writes `apps/web/artifacts/members-{desktop,phone}-0{1-empty,2-roster,3-invited}.png`.
 *
 * NF3: a viewer invitation's browser session. One real `notre serve` (a scratch home, the run's shared bundle) is
 * invited twice as `role: viewer`, so two browser contexts — desktop and phone — hold read-only guest credentials. Each
 * one lists the thread, reads its timeline and the run parked on its approval, and is offered only reading (multiplayer
 * M4, guest-clean): View only where the composer was, the approval waiting with no Approve or Reject, and no refusal on
 * the page. `NOTRECODE_SCREENSHOTS=1` writes `apps/web/artifacts/members-viewer-{desktop,phone}-01-reading.png`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const screenshots = globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1'

/**
 * The page is signed in and live. Bounded, and a miss says what the page drew instead: an unbounded wait here ran into the
 * test's own 240 s deadline on CI and named no step.
 */
const connected = (page: Page) =>
  Effect.promise(() =>
    page
      .locator('#connection[data-status="connected"]')
      .waitFor({ state: 'attached', timeout: 60_000 })
      .catch(async (cause: unknown) => {
        const status = await page
          .locator('#connection')
          .getAttribute('data-status', { timeout: 1_000 })
          .catch(() => 'no dot')
        const drew = await page
          .locator('body')
          .innerText({ timeout: 1_000 })
          .catch(() => 'unreadable')
        throw new Error(
          `waiting for a connected page: ${cause instanceof Error ? cause.message.split('\n')[0] : String(cause)} — at ${page.url()}, dot ${status}, page drew: ${drew.replaceAll('\n', ' | ').slice(0, 600)}`,
        )
      }),
  )

/** A phone lifts every control to the 44 px touch target (`button-classes.ts`, `press.phone`). */
const seeTouchTarget = (page: Page, selector: string) =>
  Effect.gen(function* () {
    const box = yield* Effect.promise(() => page.locator(selector).first().boundingBox())
    assert.isNotNull(box, `${selector} is drawn before it is measured`)
    assert.isAtLeast(box.height, 44, `${selector} keeps a 44 px target on a phone (height ${box.height})`)
    assert.isAtLeast(box.width, 44, `${selector} keeps a 44 px target on a phone (width ${box.width})`)
  })

const fill = (page: Page, selector: string, value: string) => Effect.promise(() => page.fill(selector, value))

/** A one-use code or invitation the members island shows: the page's own line, never the server's answer. */
const membersCode = (page: Page) => Effect.promise(() => page.locator('[data-members-code]').innerText())

/**
 * A selector the page must draw within the deadline. `seeAttached` waits forever (other tests bound it with their own
 * timeout), so a section that never arrives would hide behind the test's 240 s: this one names what the Settings dialog
 * drew instead.
 */
const seeDrawn = (page: Page, selector: string) =>
  Effect.promise(() =>
    page
      .locator(selector)
      .first()
      .waitFor({ state: 'attached', timeout: 30_000 })
      .then(
        () => undefined,
        async cause => {
          const dialog = await page
            .getByRole('dialog')
            .innerText()
            .catch(() => 'no Settings dialog')
          throw new Error(`waiting for ${selector}: ${String(cause.message).split('\n')[0]} — the dialog drew: ${dialog.replaceAll('\n', ' | ').slice(0, 800)}`)
        },
      ),
  )

/**
 * One viewport's whole section, on its own installation: the empty state exists only until the first organization, so
 * the phone cannot start from the desktop's home.
 */
const membersAt = (viewport: Viewport) =>
  Effect.gen(function* () {
    const script = JSON.stringify([{ text: ['Nothing to run here.'] }])
    const { paths, open, pageErrors } = yield* openSession(script, { env: { NOTRECODE_WEB_ENABLE: 'members' } })
    const page = yield* open(viewport)
    const shoot = (name: string) => paths.shoot(page, `members-${viewport.name}-${name}.png`)

    yield* openSettings(page, viewport)
    yield* settingsTab(page, 'Members')
    // Membership is off until the first organization exists, and the section says so.
    yield* seeDrawn(page, '[data-members-empty]')
    yield* shoot('01-empty')

    yield* fill(page, '[aria-label="New organization id"]', 'acme')
    if (viewport.touch === true) yield* seeTouchTarget(page, '[data-members-action="create-organization"]')
    yield* Effect.promise(() => page.locator('[data-members-action="create-organization"]').click())
    yield* seeDrawn(page, '[data-members-org="acme"]')

    // Add: one participant with a role, which the roster then draws with where they came from.
    yield* fill(page, '[aria-label="Participant id"]', 'bea')
    yield* pickOption(page, 'members-role', 'member')
    yield* Effect.promise(() => page.locator('[data-members-action="add"]').click())
    yield* seeDrawn(page, '[data-member="bea"]')
    const added = yield* Effect.promise(() => page.locator('[data-member="bea"]').innerText())
    assert.include(added, 'Member', 'the added participant carries the role the form named, as its label')
    assert.include(added, 'token', 'the roster names where the member came from')
    yield* shoot('02-roster')

    // Change the role: the island writes `members.update` and reloads the roster it drew. The picker is the page's own
    // select, drawn above the roster.
    if (viewport.touch === true) yield* seeTouchTarget(page, '#member-role-bea')
    yield* Effect.promise(() => page.locator('#member-role-bea').click())
    yield* Effect.promise(() => page.locator('[data-select-option="member-role-bea"][data-value="viewer"]').waitFor({ state: 'visible', timeout: 5_000 }))
    // The popup opens against its trigger, not in a corner of the page: their columns overlap once it is placed.
    yield* Effect.promise(() =>
      page.waitForFunction(
        () => {
          const trigger = document.getElementById('member-role-bea')?.getBoundingClientRect()
          const option = document.querySelector('[data-select-option="member-role-bea"]')?.getBoundingClientRect()
          return trigger !== undefined && option !== undefined && option.left < trigger.right && option.right > trigger.left
        },
        undefined,
        { timeout: 5_000 },
      ),
    )
    yield* shoot('02b-role-picker')
    yield* Effect.promise(() => page.locator('[data-select-option="member-role-bea"][data-value="viewer"]').click())
    yield* Effect.promise(() => page.locator('#member-role-bea', { hasText: 'viewer' }).waitFor({ state: 'visible', timeout: 30_000 }))

    // Invite: a `#join=` link, shown once, for the role the invitation names.
    yield* pickOption(page, 'members-invite-role', 'viewer')
    if (viewport.touch === true) yield* seeTouchTarget(page, '[data-members-action="invite"]')
    yield* Effect.promise(() => page.locator('[data-members-action="invite"]').click())
    yield* seeDrawn(page, '[data-members-code]')
    const link = yield* membersCode(page)
    assert.isTrue(/\/#join=[A-Za-z0-9_-]{43}$/u.test(link), 'the invitation is drawn as a #join= link')
    assert.strictEqual(
      yield* Effect.promise(() => page.locator('[data-members-once]').innerText()),
      'Shown once: copy it now.',
      'the link says it is shown once',
    )
    yield* shoot('03-invited')

    // Remove: the row is gone from the roster the island reloads.
    if (viewport.touch === true) yield* seeTouchTarget(page, '[data-member="bea"] [data-members-action="remove"]')
    yield* Effect.promise(() => page.locator('[data-member="bea"] [data-members-action="remove"]').click())
    yield* Effect.promise(() => page.getByRole('alertdialog').getByRole('button', { name: 'Remove', exact: true }).click())
    yield* Effect.promise(() => page.waitForFunction(() => document.querySelector('[data-member="bea"]') === null, undefined, { timeout: 30_000 }))
    assert.strictEqual(yield* Effect.promise(() => page.locator('[data-member="bea"]').count()), 0, 'Remove takes the member out of the roster')

    if (viewport.width === 390) {
      const overflow = yield* Effect.promise(() =>
        page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth })),
      )
      assert.strictEqual(overflow.scroll, overflow.client, 'the page does not scroll sideways at 390 px')
    }
    assert.deepStrictEqual(pageErrors, [], 'no page errors')
  }).pipe(Effect.scoped)

describe('web: the Members section', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'creates the first organization, then adds, re-roles, invites and removes a member at 1280 and 390 px',
      () => Effect.forEach(viewports, membersAt, { discard: true }),
      // Two whole dev sessions (Vite plus the runtime), one per viewport; the work is cross-process.
      240_000,
    )
  })
})

/**
 * A loopback port the OS hands out and takes back again: `notre serve` then binds that exact port, so the invitation link
 * (`invites.create` refuses a loopback origin) names the address `notre serve` really answers on.
 */
const tailnetHost = 'mates.tail1234.ts.net'
const browserArgs = [`--host-resolver-rules=MAP ${tailnetHost} 127.0.0.1`] as const

const reservePort: Effect.Effect<number> = Effect.scoped(
  NodeSocketServer.make({ host: '127.0.0.1', port: 0 }).pipe(Effect.map(server => (server.address._tag === 'InetAddressV4' ? server.address.port : 0))),
).pipe(Effect.orDie)

const spawn = (options: { readonly args: ReadonlyArray<string>; readonly cwd: string; readonly env: Readonly<Record<string, string>> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* spawner.spawn(
      ChildProcess.make(globalThis.process.execPath, options.args, {
        cwd: options.cwd,
        env: { ...options.env, NOTRECODE_TEST_OWNER_PID: globalThis.process.env['NOTRECODE_TEST_OWNER_PID'] ?? '' },
        extendEnv: false,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      }),
    )
  })

/**
 * `notre serve` from the run's shared bundle (`served-app.ts`), which carries the page in memory. A source `notre serve`
 * reads `apps/web/dist` once, on the first request, and other system files rebuild that directory in parallel
 * (`emptyOutDir`): a read that met an emptied or half-written dist kept a page with no `index.html` or no scripts for the
 * server's whole life, and the viewer's browser drew nothing. It binds the config's port, so the invitation's origin is
 * the address it answers on; stdout carries its address, and stderr is drained so it never blocks on a pipe.
 */
const startServe = (options: { readonly bundle: string; readonly home: string; readonly outside: string; readonly env: Readonly<Record<string, string>> }) =>
  Effect.gen(function* () {
    const child = yield* spawn({
      args: [options.bundle, 'serve'],
      cwd: options.outside,
      env: {
        ...options.env,
        PATH: globalThis.process.env['PATH'] ?? '',
        HOME: options.home,
        NOTRECODE_HOME: options.home,
        NOTRECODE_PROJECT: options.outside,
        NOTRECODE_OPEN: '0',
        NOTRECODE_COMPILE_CACHE: 'off',
      },
    })
    yield* child.stderr.pipe(Stream.decodeText, Stream.runDrain, Effect.forkScoped)
    const line = yield* child.stdout.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.filter(candidate => candidate.startsWith('http://')),
      Stream.runHead,
    )
    if (Option.isNone(line)) return yield* Effect.die(new Error(`notre serve exited ${yield* child.exitCode} before printing its address`))

    return { child, url: line.value }
  })

/** One call on the server's HTTP channel, as the token names: the owner prepares the fixture without a browser. */
const call = (options: { readonly url: string; readonly token: string; readonly operation: string; readonly body: unknown }) =>
  Effect.map(
    Effect.gen(function* () {
      const response = yield* Effect.tryPromise(() =>
        fetch(`${options.url}/invoke/${options.operation}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json' },
          body: JSON.stringify(options.body),
        }),
      )

      return { status: response.status, body: yield* Effect.tryPromise(() => response.text()) }
    }),
    answered => ({ ...answered, ok: answered.status === 200 }),
  )

/** A call that must succeed: its JSON text, decoded at the call site with that contract's own Schema. */
const callOk = (options: { readonly url: string; readonly token: string; readonly operation: string; readonly body: unknown }) =>
  Effect.gen(function* () {
    const answered = yield* call(options)
    if (!answered.ok) return yield* Effect.die(new Error(`${options.operation} answered ${answered.status}: ${answered.body}`))

    return answered.body
  })

const CreatedThread = Schema.Struct({ id: Schema.String })
const MintedLink = Schema.Struct({ link: Schema.String })

/**
 * Opens the thread the fixture names. The panel, not the header title, is the signal: a wide screen clips the title to
 * one pixel for screen readers, so its `innerText` is empty whatever the thread is.
 */
const openThread = (page: Page, viewport: Viewport, title: string, threadId: string) =>
  Effect.gen(function* () {
    if (viewport.touch === true) yield* openThreads(page, viewport)
    yield* Effect.promise(async () => {
      const row = page.locator('#threads li[data-thread]', { hasText: title })
      // Nothing was sent in it yet, so the list files it in the closed "Empty drafts" group: one press opens the group.
      const folded = page.locator('#threads [data-extra-group="drafts"] button[aria-expanded="false"]')
      await row.or(folded).first().waitFor({ state: 'attached', timeout: 30_000 })
      if ((await row.count()) === 0) await folded.click()
      await row.waitFor({ state: 'attached', timeout: 30_000 })
      await row.locator('button').first().click()
      await page.locator(`[data-thread-panel="${threadId}"]`).waitFor({ state: 'attached', timeout: 30_000 })
    })
  })

describe('web: a viewer session', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'reads the thread and its run, offered View only and no answer to the approval, with no refusal on the page, at 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-members-viewer-' })
          const serveHome = path.join(scratch, 'serve-home')
          const outside = path.join(scratch, 'outside')
          const scriptFile = path.join(scratch, 'turns.json')
          for (const directory of [serveHome, outside]) yield* fs.makeDirectory(directory, { recursive: true })
          // The owner's one turn asks for a file write: a mutation, so the run parks on an approval the viewer may see
          // and may not answer.
          yield* fs.writeFileString(scriptFile, JSON.stringify([{ toolCalls: [{ name: 'fs_write', params: { path: 'notes.txt', content: 'hello\n' } }] }]))
          const ownerToken = `owner-${WallClock.randomId()}`
          const port = yield* reservePort
          assert.isAbove(port, 0, 'the OS named a free port for the served page')
          const publicUrl = `http://${tailnetHost}:${String(port)}`
          yield* fs.writeFileString(
            path.join(serveHome, 'config.json'),
            `${JSON.stringify(
              setupLeft({
                participant: { id: 'owner', kind: 'human' },
                // Only the owner signs in until a guest joins by an invitation: the people plugins load anyway (multiplayer M34).
                sharing: true,
                server: {
                  host: '127.0.0.1',
                  port,
                  tokens: [{ token: 'secret:OWNER', participant: { id: 'owner', kind: 'human' } }],
                  // `@admin` mints the owner's login link; a viewer's own session carries `@guest` as its ceiling.
                  expose: ['@default', '@ui', '@admin'],
                },
                // The invitation link is built on the tailnet origin (`invites.create` refuses a loopback one), which
                // Chromium resolves to this machine.
                plugins: {
                  builtin: {
                    'web-auth': { config: { publicUrl } },
                    // `ask` makes the loop hold every mutation for a person, so the viewer has an approval to be
                    // refused at.
                    'agent-loop': { config: { agents: [{ id: 'default', model: 'scripted/default', approvalMode: 'ask' }] } },
                  },
                },
              }),
              null,
              2,
            )}\n`,
          )

          const bundle = path.join(yield* servedBundle, 'notre.mjs')
          const serve = yield* Effect.acquireRelease(
            startServe({ bundle, home: serveHome, outside, env: { NOTRECODE_SECRET_OWNER: ownerToken, NOTRECODE_SCRIPTED_MODEL: scriptFile } }),
            ({ child }) => child.kill().pipe(Effect.ignore),
          )
          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => chromium.launch({ args: [...browserArgs] })),
            (instance: Browser) => Effect.promise(() => instance.close()),
          )
          const pageErrors: Array<string> = []
          const watching = (page: Page, label: string) => {
            page.on('pageerror', error => pageErrors.push(`${label}: ${error.message}`))
            page.on('console', message => {
              if (message.type() === 'error') pageErrors.push(`${label}: ${message.text()}`)
            })
          }
          const shoot = (page: Page, name: string) =>
            Effect.gen(function* () {
              if (!screenshots) return
              const directory = path.resolve(import.meta.dirname, '..', 'artifacts')
              yield* fs.makeDirectory(directory, { recursive: true })
              yield* Effect.promise(() => page.screenshot({ path: path.join(directory, name), fullPage: true, animations: 'disabled' }))
            })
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
              const page = yield* Effect.acquireRelease(
                Effect.promise(() => context.newPage()),
                (current: Page) => Effect.promise(() => current.close()),
              )

              watching(page, label)
              // Every click, fill and press is bounded too, so a stuck step fails with its own locator, not the test's deadline.
              page.setDefaultTimeout(60_000)
              return page
            })

          // The thread and the invitation, as the owner: a viewer link anyone may redeem twice, one per browser.
          const title = 'Pairing'
          const thread = Schema.decodeUnknownSync(Schema.fromJsonString(CreatedThread))(
            yield* callOk({ url: serve.url, token: ownerToken, operation: 'threads.create', body: { title } }),
          )
          const invitation = Schema.decodeUnknownSync(Schema.fromJsonString(MintedLink))(
            yield* callOk({
              url: serve.url,
              token: ownerToken,
              operation: 'invites.create',
              body: { thread: thread.id, role: 'viewer', target: 'anyone', maxUses: 2 },
            }),
          )
          assert.match(
            invitation.link,
            new RegExp(`^${publicUrl.replaceAll('.', '\\.')}/?\\?thread=${thread.id}#join=[A-Za-z0-9_-]{43}$`, 'u'),
            `the viewer link names the thread and the origin a guest's browser reaches: ${invitation.link}`,
          )

          // The owner's turn: it parks on the write, so the thread has one approval for the viewer to be refused at.
          const owner = yield* open({ name: 'owner', width: 1280, height: 800 }, 'owner')
          const ownerLink = Schema.decodeUnknownSync(Schema.fromJsonString(MintedLink))(
            yield* callOk({ url: serve.url, token: ownerToken, operation: 'web.signIn', body: {} }),
          )
          yield* Effect.promise(() => owner.goto(ownerLink.link))
          yield* connected(owner)
          yield* openThread(owner, { name: 'owner', width: 1280, height: 800 }, title, thread.id)
          yield* Effect.promise(() => owner.locator('#message-draft').waitFor({ state: 'attached', timeout: 30_000 }))
          yield* fill(owner, '#message-draft', 'Write the notes')
          yield* Effect.promise(() => owner.locator('#send').click())
          yield* Effect.promise(() =>
            owner
              .locator('#approve')
              .waitFor({ state: 'attached', timeout: 30_000 })
              .catch(async cause => {
                const drew = await owner
                  .locator('#thread-panel, [data-thread-panel]')
                  .first()
                  .innerText()
                  .catch(() => 'no panel')
                const state = await owner
                  .locator('#run-state')
                  .getAttribute('data-state')
                  .catch(() => 'no run state')
                const error = await owner
                  .locator('#thread-error')
                  .innerText()
                  .catch(() => 'no error line')
                throw new Error(
                  `${String(cause.message).split('\n')[0]} — run state ${state}, error ${error}, panel drew: ${drew.replaceAll('\n', ' | ').slice(0, 600)}`,
                )
              }),
          )

          for (const viewport of viewports) {
            const label = `viewer ${viewport.name}`
            const page = yield* open(viewport, label)
            yield* Effect.promise(() => page.goto(invitation.link))
            yield* connected(page)
            assert.notInclude(yield* Effect.sync(() => page.url()), '#join=', 'the invitation code leaves the address bar')
            // Read: the one thread the invitation granted, its title, its timeline and the run parked on its approval.
            yield* openThread(page, viewport, title, thread.id)
            yield* Effect.promise(() =>
              page.waitForFunction(() => (document.querySelector('#messages')?.textContent ?? '').includes('Write the notes'), undefined, { timeout: 30_000 }),
            )
            // M4 guest-clean: the page reads the invitation's rights (`threads.access`), so the viewer is offered what it
            // may do — reading — and nothing the server would refuse: View only where the composer was, the parked call
            // waiting without Approve or Reject, and no red line for a read its credential may not make.
            yield* Effect.promise(() => page.locator('[data-part="view-only"]').waitFor({ state: 'visible', timeout: 30_000 }))
            yield* Effect.promise(() => page.locator('#approval-waiting').waitFor({ state: 'visible', timeout: 30_000 }))
            assert.strictEqual(yield* Effect.promise(() => page.locator('#message-draft').count()), 0, 'a viewer is handed no composer')
            assert.strictEqual(yield* Effect.promise(() => page.locator('#approve, #reject').count()), 0, 'a viewer is offered no answer to the approval')
            const alerts = yield* Effect.promise(() => page.locator('[role="alert"]').allInnerTexts())
            assert.deepStrictEqual(
              alerts.filter(text => text.trim() !== ''),
              [],
              `a guest reads no refusal: nothing it may not do is offered, and an unexposed read draws nothing; drew ${alerts.join(' | ')}`,
            )
            yield* shoot(page, `members-viewer-${viewport.name}-01-reading.png`)

            if (viewport.width === 390) {
              const overflow = yield* Effect.promise(() =>
                page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth })),
              )
              assert.strictEqual(overflow.scroll, overflow.client, 'the viewer page does not scroll sideways at 390 px')
            }
          }

          assert.deepStrictEqual(pageErrors, [], 'no page errors on any page')
        }).pipe(Effect.scoped),
      // A whole web build, a real `notre serve`, three Chromium contexts and a scripted turn parking on its approval; the
      // work is cross-process and the machine may be loaded.
      240_000,
    )
  })
})
