import { assert, describe, it } from '@effect/vitest'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { letGuestIn, openThreads, platform, servedBundle, setupLeft, stopSupervisorOnClose } from '@notrecode/web-plugin/testing'
import { standsForAPerson } from '@notrecode/web-testing'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * Two browsers, one thread, one real `notre serve` (plan invite-collab C8): the owner at 1280 px invites one person named
 * Bea from Share in the thread's header (name, role, Invite), and a second browser context at 390 px opens the link with no account and lands in
 * the same thread. Both composers bind to the thread's one shared draft, text typed in either field reaches the other
 * with a named caret, the guest's Send lands in the owner's timeline as Bea, the guest's `@guest` ceiling refuses an
 * owner-only operation on its own token, and the owner's revoke takes the guest's access away — the page says so and
 * offers the sign-in screen again.
 *
 * The two contexts share nothing (`localStorage` included), so this is the whole product path: the invite link, the
 * guest credential, the members rule and the shared composer, not a dev token handed to a second tab.
 *
 * The invitation's origin is a tailnet name, the only plain-http origin `invites.create` builds a browser link on
 * (`plugins/invites/src/plugin.ts` `reachableOrigin`), mapped to this machine's loopback for Chromium. The port comes
 * from a server this test binds and releases, so `publicUrl` names the port `notre serve` really serves.
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/invites/artifacts/invite-{desktop,phone}-0{1-invite,2-joined,3-typing,4-revoked}.png`.
 */

const ownerViewport = { width: 1280, height: 800 }
const guestViewport = { width: 390, height: 844 }

/** A tailnet name resolves to this machine, as a tailnet member's browser would resolve it. */
const tailnetHost = 'mates.tail1234.ts.net'
const browserArgs = [`--host-resolver-rules=MAP ${tailnetHost} 127.0.0.1`] as const

/** A loopback port the OS hands out and takes back again: `notre serve` then binds that exact port. */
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
 * `notre serve` from the run's shared bundle (`served-app.ts`), which carries the page in memory: a source `notre serve` reads
 * `apps/web/dist` once, on the first request, while other system files rebuild it (`emptyOutDir`), and a read that met an
 * emptied dist kept a blank page for the server's whole life. stdout carries its address; stderr is drained so the server
 * never blocks on a pipe.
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

/**
 * One call on the server's HTTP channel, as the token names: the page's own path, driven here so the test can act as the
 * owner (create the thread, mint a link) and as the guest (prove what its ceiling refuses) without a browser.
 */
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

const MintedLink = Schema.Struct({ link: Schema.String })
const CreatedThread = Schema.Struct({ id: Schema.String })
/** One refusal as the transport answers it: the operation it named and the recovery path it offers. */
const Refused = Schema.fromJsonString(Schema.Struct({ reason: Schema.String, hint: Schema.String }))

const connected = (page: Page) => Effect.promise(() => page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached', timeout: 0 }))

const screenshots = globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1'

const shoot = (page: Page, name: string) =>
  Effect.gen(function* () {
    if (!screenshots) return
    const path = yield* Path.Path
    const fs = yield* FileSystem.FileSystem
    const directory = path.resolve(import.meta.dirname, '..', 'artifacts')
    yield* fs.makeDirectory(directory, { recursive: true })
    yield* Effect.promise(() => page.screenshot({ path: path.join(directory, name), fullPage: true, animations: 'disabled' }))
  })

const waitFor = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().waitFor({ state: 'attached', timeout: 30_000 }))

/** Share's answer to Invite: the link it minted, or the refusal the sheet says instead. */
const mintedLink = (page: Page) =>
  Effect.promise(async () => {
    await page.locator('[data-share="minted"] input, [data-share="sheet"] [role="alert"]').first().waitFor({ state: 'attached', timeout: 30_000 })
    const link = page.locator('[data-share="minted"] input')
    if ((await link.count()) > 0) return link.inputValue()
    const alerts = await page.locator('[data-share="sheet"] [role="alert"]').allInnerTexts()
    throw new Error(`the invitation was refused: ${JSON.stringify(alerts)}`)
  })

/**
 * A predicate in the page, as a function: the served page ships a strict CSP (`script-src 'self' data:`), so a string
 * predicate — which Playwright evaluates with `eval` — is refused there, while `Runtime.callFunctionOn` is not. The
 * label names the condition, because Playwright's own timeout says only which helper timed out.
 */
const waitForText = (page: Page, label: string, predicate: (argument: string) => boolean, argument: string, drew?: () => Promise<string>) =>
  Effect.promise(() =>
    page.waitForFunction(predicate, argument, { timeout: 30_000 }).then(
      () => undefined,
      async (cause: unknown) => {
        const why = cause instanceof Error ? String(cause.message.split('\n')[0]) : String(cause)
        // What the region holds instead, read after the deadline: a missing label then says what the page drew.
        const instead =
          drew === undefined
            ? ''
            : await drew().then(
                text => ` — ${text}`,
                () => ' — the region is unreadable',
              )
        throw new Error(`waiting for ${label}: ${why}${instead}`)
      },
    ),
  )

/** The thread panel is open: its composer is on screen, signed in, on the thread the shell focused. */
const waitForComposer = (page: Page) => waitFor(page, '#message-draft')

/** The composer's field, as the shared document left it. */
const waitForField = (page: Page, value: string) =>
  waitForText(
    page,
    `#message-draft holding ${JSON.stringify(value)}`,
    (expected: string) => {
      const field = document.querySelector<HTMLTextAreaElement>('#message-draft')
      return field !== null && field.value === expected
    },
    value,
    () => page.locator('#message-draft').evaluate(node => JSON.stringify(['value' in node ? node.value : '', node.innerHTML])),
  )

/** The composer bound to the thread's shared draft (`data-shared="on"`). */
const waitForShared = (page: Page) =>
  Effect.promise(() =>
    page
      .waitForFunction(() => document.querySelector<HTMLTextAreaElement>('#message-draft')?.dataset['shared'] === 'on', undefined, { timeout: 30_000 })
      .then(
        () => undefined,
        (cause: unknown) => {
          throw new Error(`waiting for the composer bound to the shared draft: ${cause instanceof Error ? cause.message.split('\n')[0] : String(cause)}`)
        },
      ),
  )

/** The chip's own tip names the other person: `2 watching` carries every watcher's name in its tooltip. */
const waitForChipName = (page: Page, name: string) =>
  waitForText(
    page,
    `the presence chip naming ${name}`,
    (expected: string) => (document.querySelector('#presence-chip')?.getAttribute('data-tip') ?? '').includes(expected),
    name,
  )

/** Another person's named caret over this page's composer; a missing one says which carets the page drew instead. */
const waitForCaret = (page: Page, whose: string, selector: string) =>
  waitForText(
    page,
    `${whose} caret`,
    (expected: string) => document.querySelector(expected) !== null,
    selector,
    () =>
      page
        .locator('[data-cursor-participant]')
        .evaluateAll(carets => `the carets drawn: ${JSON.stringify(carets.map(caret => caret.getAttribute('data-cursor-participant')))}`),
  )

/** A line in the owner's timeline, as the transcript draws it. */
const waitForTimeline = (page: Page, text: string) =>
  waitForText(
    page,
    `the timeline containing ${JSON.stringify(text)}`,
    (expected: string) => (document.querySelector('#messages')?.textContent ?? '').includes(expected),
    text,
    () =>
      page
        .locator('#messages')
        .innerText()
        .then(drawn => `the transcript drew: ${drawn.replaceAll('\n', ' | ').slice(0, 1_500)}`),
  )

const sessionTokenOf = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const raw = globalThis.localStorage.getItem('notrecode.session') ?? ''
      const decoded: unknown = JSON.parse(raw)
      if (typeof decoded !== 'object' || decoded === null || !('token' in decoded) || typeof decoded.token !== 'string')
        throw new Error(`no session token in localStorage: ${raw}`)
      return decoded.token
    }),
  )

describe('web: two browsers, one invitation', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the owner invites Bea, both share the thread and its composer, the guest is capped, and a revoke ends its access',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-invite-collab-' })
          const serveHome = path.join(scratch, 'serve-home')
          const outside = path.join(scratch, 'outside')
          const scriptFile = path.join(scratch, 'turns.json')
          for (const directory of [serveHome, outside]) yield* fs.makeDirectory(directory, { recursive: true })
          yield* fs.writeFileString(scriptFile, JSON.stringify([{ text: ['Noted.'] }]))
          const ownerToken = `owner-${WallClock.randomId()}`
          // The bundle first: a build or a wait between releasing the port and binding it would leave the port to anyone.
          const bundle = path.join(yield* servedBundle, 'notre.mjs')
          // A failed step still stops the home's supervisor before its scratch directory is removed.
          yield* stopSupervisorOnClose({ home: serveHome })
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
                  // `@admin` mints the owner's login link over the transport; the guest never needs it: its own session
                  // carries `@guest` as its ceiling, whatever the server exposes.
                  expose: ['@default', '@ui', '@admin'],
                },
                // Presence is off in the shipped profile (fdd717fa76f6) and this proof shows its `2 watching`, so it is turned
                // on here. One second, so `2 watching` and the shared composer appear inside the test's own deadline. The
                // invitation link is built on the tailnet origin (`invites.create` refuses a loopback one), which
                // Chromium resolves to this machine.
                plugins: {
                  builtin: {
                    presence: { enabled: true, config: { heartbeatMillis: 1000 } },
                    'web-auth': { config: { publicUrl } },
                  },
                },
              }),
              null,
              2,
            )}\n`,
          )

          const serve = yield* Effect.acquireRelease(
            startServe({ bundle, home: serveHome, outside, env: { NOTRECODE_SECRET_OWNER: ownerToken, NOTRECODE_SCRIPTED_MODEL: scriptFile } }),
            ({ child }) => child.kill().pipe(Effect.ignore),
          )
          const browser = yield* Effect.acquireRelease(
            // Both pages stand for people (`standsForAPerson`, as `launchBrowser` does for every other test): a page a program
            // drives is nobody, so `presence.watch` takes no lease for it and the owner never sees Bea watching (040844b0eff).
            Effect.promise(async () => {
              const launched = await chromium.launch({ args: [...browserArgs] })
              return launched.on('context', context => context.addInitScript(standsForAPerson))
            }),
            (instance: Browser) => Effect.promise(() => instance.close()),
          )
          const pageErrors: Array<string> = []
          let stage = 'before the revoke,'
          const watching = (page: Page, label: string) => {
            page.on('pageerror', error => pageErrors.push(`${label}: ${error.message}`))
            page.on('console', message => {
              if (message.type() !== 'error') return
              // The path alone: a query or fragment may hold a one-use code.
              const from = URL.canParse(message.location().url) ? new URL(message.location().url).pathname : 'the page'
              pageErrors.push(`${stage} ${label}: ${message.text()} at ${from}`)
            })
          }

          // The thread the invitation names: created as the owner, by the same operation the shell's own button calls.
          const thread = Schema.decodeUnknownSync(Schema.fromJsonString(CreatedThread))(
            yield* callOk({ url: serve.url, token: ownerToken, operation: 'threads.create', body: { title: 'pairing' } }),
          )

          const ownerContext: BrowserContext = yield* Effect.acquireRelease(
            Effect.promise(() => browser.newContext({ viewport: ownerViewport, reducedMotion: 'reduce' })),
            (instance: BrowserContext) => Effect.promise(() => instance.close()),
          )
          const owner = yield* Effect.acquireRelease(
            Effect.promise(() => ownerContext.newPage()),
            (current: Page) => Effect.promise(() => current.close()),
          )
          watching(owner, 'owner')
          const ownerLink = Schema.decodeUnknownSync(Schema.fromJsonString(MintedLink))(
            yield* callOk({ url: serve.url, token: ownerToken, operation: 'web.signIn', body: {} }),
          )
          yield* Effect.promise(() => owner.goto(ownerLink.link))
          yield* connected(owner)
          yield* waitFor(owner, '#threads li[data-thread], #threads [data-extra-group="drafts"]')
          // Nothing was sent in the thread yet, so the list files it in the closed Empty drafts group: open the group.
          yield* Effect.promise(() => owner.locator('#threads [data-extra-group="drafts"] button[aria-expanded="false"]').click())
          yield* waitFor(owner, '#threads li[data-thread]')
          assert.include(yield* Effect.promise(() => owner.locator('#threads li[data-thread]').innerText()), 'pairing')
          yield* Effect.promise(() => owner.locator('#threads li[data-thread]').first().locator('button').first().click())
          yield* waitForComposer(owner)

          // Share: one member for one named person, then the link its guest opens.
          yield* Effect.promise(() => owner.locator('[data-share="open"]').click())
          yield* waitFor(owner, '[data-share="sheet"]')
          yield* Effect.promise(() => owner.fill('[data-share="invite-name"]', 'Bea'))
          yield* Effect.promise(() => owner.locator('[data-select-field="share-invite-role"]').click())
          yield* Effect.promise(() => owner.locator('[data-select-option="share-invite-role"][data-value="member"]').click())
          yield* Effect.promise(() => owner.locator('[data-share="invite"]').click())
          const inviteLink = yield* mintedLink(owner)
          assert.match(
            inviteLink,
            new RegExp(`^${publicUrl.replaceAll('.', '\\.')}/?\\?thread=${thread.id}#join=[A-Za-z0-9_-]{43}$`, 'u'),
            `the link names the thread and the origin a guest's browser reaches: ${inviteLink}`,
          )
          yield* shoot(owner, 'invite-desktop-01-invite.png')
          // The sheet is a modal over the whole page, so a person closes it once the link is copied.
          yield* Effect.promise(() => owner.locator('[data-share="close"]').click())

          // A second context holds nothing of the owner's: its own storage, its own credential.
          const guestContext: BrowserContext = yield* Effect.acquireRelease(
            Effect.promise(() => browser.newContext({ viewport: guestViewport, reducedMotion: 'reduce', hasTouch: true, isMobile: true })),
            (instance: BrowserContext) => Effect.promise(() => instance.close()),
          )
          const guest = yield* Effect.acquireRelease(
            Effect.promise(() => guestContext.newPage()),
            (current: Page) => Effect.promise(() => current.close()),
          )
          watching(guest, 'guest')
          yield* Effect.promise(() => guest.goto(inviteLink))
          // The named link binds to this browser, which waits for the owner to compare the two words and let it in.
          yield* letGuestIn(guest, code => callOk({ url: serve.url, token: ownerToken, operation: 'invites.approve', body: { code } }))
          yield* connected(guest)
          // The fragment is a one-use credential: it never stays in the address bar.
          assert.notInclude(yield* Effect.sync(() => guest.url()), '#join=', 'the guest link’s code leaves the address bar')
          assert.strictEqual(yield* Effect.promise(() => guest.locator('#login').count()), 0, 'the guest link signs in without a code field')
          // The link names the thread, so the guest lands in it, and the guest's whole thread list is that one row.
          yield* waitForComposer(guest)
          yield* openThreads(guest, { name: 'guest', ...guestViewport })
          yield* waitFor(guest, '#threads li[data-thread]')
          const guestRows = yield* Effect.promise(() => guest.locator('#threads li[data-thread]').count())
          assert.strictEqual(guestRows, 1, 'the guest’s thread list has exactly the invited thread')
          assert.include(yield* Effect.promise(() => guest.locator('#threads li[data-thread]').innerText()), 'pairing')
          yield* shoot(guest, 'invite-phone-01-invite.png')
          yield* Effect.promise(() => guest.locator('#threads li[data-thread]').first().locator('button').first().click())
          yield* waitForComposer(guest)

          // Presence names the guest on the owner's chip, and both composers bind to the thread's one shared draft.
          yield* waitFor(owner, '[data-presence="watching"]')
          yield* waitForChipName(owner, 'Bea')
          yield* Effect.promise(() => owner.locator('#presence-chip').click())
          yield* waitFor(owner, 'ul[aria-label="Watching this thread"]')
          assert.include(yield* Effect.promise(() => owner.locator('ul[aria-label="Watching this thread"]').innerText()), 'Bea')
          // A press opens the list with focus on its first row once the open settles: Escape before that reached no
          // popover, and the late focus then left the composer the owner had typed in, so its caret went away.
          yield* waitForText(
            owner,
            'focus in the watching list',
            (list: string) => document.getElementById(list)?.contains(document.activeElement) === true,
            'presence-list',
          )
          yield* Effect.promise(() => owner.keyboard.press('Escape'))
          yield* waitFor(owner, '#presence-chip[aria-expanded="false"]')
          yield* Effect.all([waitForShared(owner), waitForShared(guest)], { concurrency: 'unbounded' })
          yield* shoot(owner, 'invite-desktop-02-joined.png')
          yield* shoot(guest, 'invite-phone-02-joined.png')

          // One document: the owner's text reaches the guest, then the guest's reaches the owner.
          yield* Effect.promise(() => owner.fill('#message-draft', 'hello '))
          yield* waitForField(guest, 'hello ')
          yield* Effect.promise(() => guest.press('#message-draft', 'End'))
          yield* Effect.promise(() => guest.keyboard.type('world', { delay: 20 }))
          yield* Effect.all([waitForField(owner, 'hello world'), waitForField(guest, 'hello world')], {
            concurrency: 'unbounded',
          })
          // Each page draws the other's caret under its name, beside its own.
          yield* waitForCaret(owner, 'the guest’s', '[data-cursor-participant^="guest:"]')
          yield* waitForCaret(guest, 'the owner’s', '[data-cursor-participant="owner"]')
          yield* shoot(owner, 'invite-desktop-03-typing.png')
          yield* shoot(guest, 'invite-phone-03-typing.png')

          // Whoever presses Send sends as themselves: the guest's message is Bea's in the owner's timeline, and the
          // cleared field reaches the owner too.
          yield* Effect.promise(() => guest.press('#message-draft', 'Enter'))
          yield* Effect.all([waitForField(owner, ''), waitForField(guest, '')], { concurrency: 'unbounded' })
          yield* waitFor(owner, '#messages')
          yield* waitForTimeline(owner, 'hello world')
          yield* waitForTimeline(owner, 'Bea')

          // The guest's own ceiling: the credential its page holds reaches its thread, never the installation. The session is
          // bound to the origin the link opened, so its calls name that `Host`, as its page's do; Node's `fetch` cannot, and a
          // refusal fetched in the page would count as a page error.
          const guestToken = yield* sessionTokenOf(guest)
          const callAsGuest = (operation: string, body: typeof Schema.Json.Type) =>
            Effect.promise(async () => {
              const response = await guestContext.request.post(`${serve.url}/invoke/${operation}`, {
                headers: { host: new URL(publicUrl).host, authorization: `Bearer ${guestToken}`, 'content-type': 'application/json' },
                data: JSON.stringify(body),
              })
              return { status: response.status(), body: await response.text() }
            })
          const own = yield* callAsGuest('threads.get', { thread: thread.id })
          assert.strictEqual(own.status, 200, `the guest reads its own thread (HTTP ${own.status}: ${own.body})`)
          for (const operation of ['threads.create', 'config.get', 'drafts.list']) {
            const denied = yield* callAsGuest(operation, operation === 'threads.create' ? { title: 'x' } : {})
            assert.strictEqual(denied.status, 403, `the guest’s ${operation} is refused (HTTP ${denied.status}: ${denied.body})`)
            const refused = Schema.decodeUnknownSync(Refused)(denied.body)
            assert.include(refused.reason, 'not exposed', 'a guest sees the unexposed refusal, never a probe of what exists')
            assert.isTrue(refused.hint.length > 0, `the ${operation} refusal names a recovery path`)
          }
          // Copied to another origin, the same token signs nobody in, not even for the thread it reads on its own.
          const copied = yield* call({ url: serve.url, token: guestToken, operation: 'threads.get', body: { thread: thread.id } })
          assert.strictEqual(copied.status, 401, `the guest token is no sign-in on another origin (HTTP ${copied.status}: ${copied.body})`)
          // The same calls as the owner, so the refusal above is the ceiling and not an unexposed operation.
          for (const operation of ['config.get', 'drafts.list']) {
            const allowed = yield* call({ url: serve.url, token: ownerToken, operation, body: {} })
            assert.strictEqual(allowed.status, 200, `the owner’s ${operation} succeeds (HTTP ${allowed.status}: ${allowed.body})`)
          }

          // Remove access in Share revokes the invitation: the grant goes first on the server, and the guest's page says so
          // and offers the sign-in screen.
          yield* Effect.promise(() => owner.locator('[data-share="open"]').click())
          const beaRow = owner.locator('[data-share-invite]', { hasText: 'Bea' })
          yield* Effect.promise(() => beaRow.locator('[data-share="revoke-access"]').click())
          yield* waitFor(owner, '#page-dialog')
          stage = 'after the revoke,'
          yield* Effect.promise(() => owner.locator('#page-dialog-confirm').click())
          yield* waitFor(owner, '[data-share="notice"]')
          yield* shoot(owner, 'invite-desktop-04-revoked.png')
          yield* waitFor(guest, '#login')
          yield* shoot(guest, 'invite-phone-04-revoked.png')
          // On the guest's own origin, where the same call answered 200 before: this 401 is the revoke, not the origin.
          const guestAfter = yield* callAsGuest('threads.get', { thread: thread.id })
          assert.strictEqual(guestAfter.status, 401, `the revoked guest token reaches nothing (HTTP ${guestAfter.status}: ${guestAfter.body})`)
          assert.strictEqual(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ _tag: Schema.String })))(guestAfter.body)._tag, 'Unauthenticated')

          // The phone shows one view at a time without scrolling sideways.
          const overflow = yield* Effect.promise(() =>
            guest.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth })),
          )
          assert.strictEqual(overflow.scroll, overflow.client, 'the guest page does not scroll sideways at 390 px')

          // Signed out, the guest's page tries the two ways back in that need no link, its cookie and a listed tailnet login
          // (`served-boot.ts`). Over plain http the browser keeps no `Secure` session cookie, so `/web/resume` answers "no
          // session" with a 204 that logs nothing (923d300bb2d); the tailnet login is refused, or the revoke would not hold.
          // Nothing else failed on either page.
          assert.deepStrictEqual(
            pageErrors,
            ['after the revoke, guest: Failed to load resource: the server responded with a status of 403 (Forbidden) at /web/tailnet'],
            'no page error but the tailnet sign-in refused to the revoked guest',
          )
        }).pipe(Effect.scoped),
      // Justified: the run's shared bundle (built here or awaited), a real `notre serve`, two Chromium contexts and the presence heartbeat before the
      // share binds; the work is cross-process and the machine may be loaded.
      240_000,
    )
  })
})
