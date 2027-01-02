import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import { Button, RadioGroup } from '@effect/ui-kit'
import { Effect, Option, Schema, Stream } from 'effect'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { inlineError, phoneTargets } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { choiceMark } from '@notrecode/web-plugin/choice-mark'
import { LoginLink, linkMarkers } from './link-fragment.ts'
import { type AccessStatus, AccessStatus as AccessStatusSchema, AskedRole, LoginSession } from './session.ts'

/**
 * The sign-in screen of a served page, an Effect UI island of its own (`effect-ui/island.ts` shows the same mount): the
 * page has no transport yet, so it is the one view that reads nothing from the kernel. A one-use code from
 * `notre web sign-in` becomes a browser session here, or the visitor asks the owner for access and the page polls until the
 * owner approves it, then reloads into the app once the session is saved.
 *
 * Three ways in show it: no session yet (`signin`), a session the server refused (`expired`), and a server whose
 * `server.expose` lacks the `@ui` group the page needs (`exposure`) — the last one names the exact command that fixes it.
 * When the UI operations are unserved because the plugin serving them is turned off (`plugin-off`), it names
 * `notre plugins enable <plugin>` instead.
 *
 * Two outsider ways in share it: `<origin>/join` (`join`) takes the six-character code a sharer shows in person or an
 * invitation's passphrase, and a named person's link that bound this browser waits here for the sharer ("Waiting for Sam to let you in") with the two
 * words the sharer compares, then opens the one thread the guest session reaches.
 *
 * A visitor on a thread's own address (`/?thread=<id>`) asks the owner for that thread (multiplayer D91): View (the
 * default, least privilege), Comment, or Full access for the owner's own devices. The owner grants that or less.
 */
const LoginMode = Schema.Literals(['signin', 'expired', 'exposure', 'plugin-off', 'join'])

const LoginProps = Schema.Struct({
  mode: LoginMode,
  /** What went wrong before this screen appeared: a refused code, or the server's answer to the session. */
  error: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
  /** `plugin-off`: the turned-off plugin that serves the UI operations. */
  plugin: Schema.optionalKey(Schema.String),
})
type LoginProps = typeof LoginProps.Type

const RequestOutcome = Schema.Literals(['idle', 'waiting', 'denied', 'expired', 'used', 'failed'])
type RequestOutcome = typeof RequestOutcome.Type

const Model = Schema.Struct({
  code: Schema.String,
  name: Schema.String,
  error: Schema.String,
  hint: Schema.String,
  /** The browser's own request id, kept in this tab's session storage while the owner decides. */
  requestId: Schema.String,
  matchCode: Schema.String,
  host: Schema.String,
  expiresAt: Schema.Int,
  /** What the owner runs on the server (`notre approve <match code>`, never a path); empty until it answers. */
  approveCommand: Schema.String,
  /** The server runs on a non-default home: say so in words, since this unauthenticated page never shows the path. */
  otherHome: Schema.Boolean,
  copied: Schema.Boolean,
  outcome: RequestOutcome,
  /** A guest join: who shared the link and lets this browser in; empty for the owner's own access request. */
  sharer: Schema.String,
  /** A guest join: the one thread the session opens on. */
  thread: Schema.String,
  /** The thread this page's address names (`/?thread=<id>`), read once: what an access request asks for; empty: none. */
  pageThread: Schema.String,
  /** What the access request asks to become; View until the visitor picks more. */
  role: AskedRole,
})
type Model = typeof Model.Type

export const LoginMessage = UiSchema.TaggedEnum({
  TypedCode: { value: Schema.String },
  TypedName: { value: Schema.String },
  PickedRole: { role: AskedRole },
  Submitted: {},
  PressedPasskey: {},
  /** A sign-in link opened in this tab while it shows this screen: only its fragment changed, so the page did not reload. */
  LinkOpened: { code: Schema.String },
  PressedRequest: {},
  Requested: {
    requestId: Schema.String,
    matchCode: Schema.String,
    host: Schema.String,
    expiresAt: Schema.Int,
    approveCommand: Schema.String,
    otherHome: Schema.Boolean,
  },
  /** A named link pasted in the box bound this browser: it waits for the sharer like an opened link. */
  JoinWaiting: { requestId: Schema.String, matchCode: Schema.String, sharer: Schema.String, expiresAt: Schema.Int, thread: Schema.String },
  PressedCopy: {},
  CopyDone: { copied: Schema.Boolean },
  RequestFailed: { message: Schema.String, hint: Schema.String },
  Cancelled: {},
  Polled: { status: AccessStatusSchema },
  PollFailed: { message: Schema.String, hint: Schema.String },
  SignedIn: {},
  Failed: { message: Schema.String, hint: Schema.String },
})
type Message = typeof LoginMessage.Type

const freshLinkHint = 'Run `notre web sign-in` for a fresh link: a link works once, for ten minutes.'

/** The in-person code as typed: spaces and dashes dropped, upper case, the server's alphabet. */
const joinCodeOf = (text: string): string => text.replace(/[\s-]/g, '').toUpperCase()

/**
 * A pasted code, or a whole link pasted as text: the fragment carries the code, and a link with a query before it still
 * ends at `#login=` or `#join=` (`?thread=…#join=…`). Anything else (a passphrase of words) goes to the server as typed.
 */
const codeOf = (text: string): string => {
  const found = linkMarkers.map(marker => ({ marker, at: text.indexOf(marker) })).find(each => each.at !== -1)
  const code = (found === undefined ? text : text.slice(found.at + found.marker.length)).trim()
  return joinCodeOf(code).length === 6 ? joinCodeOf(code) : code
}

/** A guest session opens on its one thread; any other session reloads the address it signed in at. */
const enter = (thread: string | undefined): void => {
  if (thread === undefined || thread === '') return globalThis.location.reload()
  globalThis.location.assign(`/?thread=${encodeURIComponent(thread)}`)
}

const submit = (code: string) =>
  code === ''
    ? Effect.succeed(LoginMessage.Failed({ message: 'enter the code from the link', hint: freshLinkHint }))
    : LoginSession.signIn(code).pipe(
        Effect.tap(signed => Effect.sync(() => enter(signed.thread))),
        Effect.match({
          onSuccess: () => LoginMessage.SignedIn(),
          onFailure: (failure): Message =>
            failure._tag === 'LoginWaiting'
              ? Option.match(LoginSession.keptRequest(), {
                  onNone: () => LoginMessage.Failed({ message: 'this browser waits for the sharer', hint: 'Reload the page to see the wait.' }),
                  onSome: kept =>
                    LoginMessage.JoinWaiting({
                      requestId: kept.requestId,
                      matchCode: kept.matchCode,
                      sharer: kept.sharer ?? failure.sharer,
                      expiresAt: kept.expiresAt,
                      thread: kept.thread ?? '',
                    }),
                })
              : LoginMessage.Failed({ message: failure.message, hint: failure.hint }),
        }),
      )

export class SubmitCode extends Command.Service<SubmitCode>()('login/SubmitCode', {
  args: { code: Schema.String },
  success: LoginMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ code }: { readonly code: string }) => submit(code)))
}

/**
 * The thread the address names, as the page was opened; bounded like the server's field so a long query never asks.
 * None when this browser's own full sign-in just ended: the app keeps the open thread in the address, so an owner whose
 * phone signed out there asks to sign in again exactly as before, never to view their own thread.
 */
const threadOfPage = (): string => {
  if (LoginSession.endedSignedIn()) return ''
  const thread = new URLSearchParams(globalThis.location?.search ?? '').get('thread')?.trim() ?? ''
  return thread.length > 100 ? '' : thread
}

/** The picker's three answers, least first, in the words the waiting owner's screen uses too. */
const roleChoices: ReadonlyArray<{ readonly role: AskedRole; readonly label: string; readonly note: string }> = [
  { role: 'viewer', label: 'View', note: 'Read the thread and follow it live.' },
  { role: 'commenter', label: 'Comment', note: 'Read it and leave comments.' },
  { role: 'owner', label: 'Full access', note: 'Sign in as the owner. Only for the owner’s own devices.' },
]

/** "view this thread": what the waiting page says this browser asked for. */
const askedWords = (role: AskedRole): string =>
  role === 'viewer' ? 'You asked to view this thread.' : role === 'commenter' ? 'You asked to comment on this thread.' : 'You asked for full access.'

/** A paired phone signs back in with the passkey it saved; the page reloads into the app like a redeemed link. */
class RecoverWithPasskey extends Command.Service<RecoverWithPasskey>()('login/RecoverWithPasskey', {
  args: {},
  success: LoginMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(() =>
      LoginSession.recoverWithPasskey().pipe(
        Effect.tap(() => Effect.sync(() => globalThis.location.reload())),
        Effect.match({ onSuccess: () => LoginMessage.SignedIn(), onFailure: failure => LoginMessage.Failed({ message: failure.message, hint: failure.hint }) }),
      ),
    ),
  )
}

/** One request, then the subscription polls it: the id stays in this tab and never appears on any owner screen. */
const requestAccess = (input: { readonly name: string; readonly thread: string; readonly role: AskedRole }) =>
  // No thread on the page: an installation sign-in, sent with no role so the server reads it exactly as before.
  LoginSession.request(input.thread === '' ? { name: input.name } : input).pipe(
    Effect.tap(created => Effect.sync(() => LoginSession.rememberRequest(input.thread === '' ? created : { ...created, asked: input.role }))),
    Effect.match({
      onSuccess: (created): Message => LoginMessage.Requested(created),
      onFailure: failure => LoginMessage.RequestFailed({ message: failure.message, hint: failure.hint }),
    }),
  )

export class RequestAccessCommand extends Command.Service<RequestAccessCommand>()('login/RequestAccess', {
  args: { name: Schema.String, thread: Schema.String, role: AskedRole },
  success: LoginMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(Effect.succeed(requestAccess))
}

/** The approved session is saved, then the page reloads (a guest's opens its thread) and probes it like a redeemed link. */
export class AdoptSession extends Command.Service<AdoptSession>()('login/AdoptSession', {
  args: {
    token: Schema.String,
    /** Optional: an approved request from a server that answers no session id still signs the page in. */
    sessionId: Schema.optionalKey(Schema.String),
    participant: Schema.Struct({ id: Schema.String, kind: Schema.String }),
    expiresAt: Schema.Int,
    /** A guest session: the one thread the page opens. */
    thread: Schema.optionalKey(Schema.String),
  },
  success: LoginMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(
      (session: {
        readonly token: string
        readonly sessionId?: string | undefined
        readonly participant: { readonly id: string; readonly kind: string }
        readonly expiresAt: number
        readonly thread?: string | undefined
      }) =>
        Effect.sync(() => {
          LoginSession.forgetRequest()
          LoginSession.adopt(session)
          enter(session.thread)
          return LoginMessage.SignedIn()
        }),
    ),
  )
}

class CopyCommand extends Command.Service<CopyCommand>()('login/CopyCommand', {
  args: { text: Schema.String },
  success: LoginMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ text }: { readonly text: string }) => copyText(text).pipe(Effect.map(copied => LoginMessage.CopyDone({ copied })))),
  )
}

/** A polled answer, decoded once at this boundary; an unreadable one asks the browser to reload. */
const polled = (status: AccessStatus): Message => LoginMessage.Polled({ status })

const styles = {
  page: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    maxWidth: '26rem',
    marginInline: 'auto',
    paddingBlock: 6,
    paddingInline: 3,
    color: 'fg',
    backgroundColor: 'bg',
    phone: { paddingBlock: 4, paddingInline: 2 },
  }),
  // The join page holds one field: it sits a third of the way down, as a meeting or quiz join page does, not at the top
  // of an empty screen, and high enough that a phone keyboard leaves Join in sight.
  joinPage: css.class({
    minHeight: '100dvh',
    justifyContent: 'flex-start',
    '&::before': { content: '""', flexGrow: 1 },
    '&::after': { content: '""', flexGrow: 2 },
  }),
  /**
   * The join page's one field: two sizes up, so a code or passphrase copied by hand reads back as typed. Its hint is the
   * same size, so it sits on the same line as the text, and short enough to fit a phone.
   */
  joinInput: css.class({ height: 'tap', minHeight: '3.25rem', fontSize: 'xl', paddingInline: 2 }),
  /** Join before anything is typed: a flat grey button with quiet text, so it reads as not ready yet. */
  joinSubmit: css.class({
    _disabled: { backgroundColor: 'bg-hover', color: 'fg-muted', borderColor: 'transparent', opacity: 1, cursor: 'default' },
  }),
  title: css.class({ margin: 0, fontSize: 'lg', fontWeight: 'semibold' }),
  lead: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  command: css.class({
    margin: 0,
    paddingBlock: 1,
    paddingInline: 1.5,
    borderRadius: 'md',
    backgroundColor: 'bg-hover',
    fontFamily: 'mono',
    fontSize: 'sm',
    overflowX: 'auto',
    whiteSpace: 'pre',
  }),
  commandRow: css.class({ display: 'flex', alignItems: 'center', gap: 1, alignSelf: 'stretch' }),
  // A long NOTRECODE_HOME or a phone width wraps the command instead of hiding its tail behind a scroll.
  commandText: css.class({ flex: '1', minWidth: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
  field: css.class({ display: 'flex', flexDirection: 'column', gap: 1 }),
  label: css.class({ color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium' }),
  input: css.class({
    boxSizing: 'border-box',
    width: '100%',
    height: '36px',
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    font: 'none',
    fontSize: 'md',
    _focus: { borderColor: 'accent' },
    phone: { height: 'tap' },
  }),
  request: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    paddingBlock: 1.5,
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
  }),
  match: css.class({
    margin: 0,
    fontFamily: 'mono',
    fontSize: 'lg',
    fontWeight: 'semibold',
    letterSpacing: 'open',
    overflowWrap: 'anywhere',
  }),
  waiting: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 1,
    paddingBlock: 1.5,
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'accent',
    borderRadius: 'lg',
    backgroundColor: 'bg-hover',
  }),
  or: css.class({ display: 'flex', alignItems: 'center', gap: 1, color: 'fg-muted', fontSize: 'xs' }),
  /** One role row: the kit's radio mark beside its label and what it lets the person do; 44 px tall on a phone. */
  choice: css.class({
    display: 'flex',
    alignItems: 'flex-start',
    gap: 1.5,
    width: '100%',
    minHeight: '32px',
    paddingInline: 1,
    paddingBlock: 0.75,
    textAlign: 'left',
    font: 'inherit',
    color: 'inherit',
    cursor: 'pointer',
    borderRadius: 'md',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    backgroundColor: 'transparent',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
    '&[data-checked]': { borderColor: 'border' },
    phone: { minHeight: 'tap' },
  }),
  mark: css.class({ marginTop: 0.25 }),
  choiceBody: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0 }),
  choiceLabel: css.class({ fontSize: 'sm', color: 'fg' }),
  choiceNote: css.class({ fontSize: 'xs', color: 'fg-muted' }),
  rule: css.class({ flex: '1', borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' }),
}

const command = (h: Html.H<Message>, text: string) => h.pre.class(styles.command).children(h.el('code', text))

const exposureHint = (h: Html.H<Message>) =>
  h.div
    .class(styles.field)
    .children(
      h.p.class(styles.lead).children('The server does not serve the UI operations the page calls. Add "@ui" to server.expose:'),
      command(h, `notre config set server.expose '["@default","@ui"]'`),
      h.p.class(styles.lead).children('Then reload this page.'),
    )

const pluginOffHint = (h: Html.H<Message>, plugin: string) =>
  h.div
    .attr('id', 'login-plugin-off')
    .class(styles.field)
    .children(
      h.p.class(styles.lead).children(`The web UI needs the ${plugin} plugin, which is disabled. Enable it:`),
      command(h, `notre plugins enable ${plugin}`),
      h.p.class(styles.lead).children('Then reload this page.'),
    )

/**
 * View, Comment or Full access, as one kit radio group: View is picked until the visitor picks more, so a request that
 * never touches it asks for the least (D91). Each row is a 44 px target on a phone.
 */
const rolePicker = (h: Html.H<Message>, picked: AskedRole) =>
  RadioGroup(h, {
    key: 'login-role',
    props: { value: picked, items: roleChoices.map(choice => ({ value: choice.role })) },
    onEmit: { Picked: ({ value }) => LoginMessage.PickedRole({ role: value === 'commenter' || value === 'owner' ? value : 'viewer' }) },
    view: group =>
      group.root(h.div.attr('id', 'login-role').attr('aria-labelledby', 'login-role-label').class(styles.field)).children(
        h.span.attr('id', 'login-role-label').class(styles.label).children('What do you need?'),
        ...roleChoices.map(choice =>
          group
            .radio({
              element: h.button.key(choice.role).attr('type', 'button').attr('data-login-role', choice.role).class(styles.choice),
              value: choice.role,
            })
            .children(
              group.indicator({ element: h.span.class(`${choiceMark.radio} ${styles.mark}`), value: choice.role, keepMounted: true }),
              h.span
                .class(styles.choiceBody)
                .children(h.span.class(styles.choiceLabel).children(choice.label), h.span.class(styles.choiceNote).children(choice.note)),
            ),
        ),
      ),
  })

/** The page's heading: the in-person code page, a named link's join, a thread's own address, or the owner's sign-in. */
const pageTitle = (page: { readonly joining: boolean; readonly guest: boolean; readonly asking: boolean }): string => {
  if (page.joining) return 'Join with a code'
  if (page.guest) return 'Join a shared thread'
  if (page.asking) return 'Ask to join this thread'
  return 'Sign in to NOTREcode'
}

const LoginDef = Html.component({ name: 'Login', props: LoginProps, model: Model, message: LoginMessage })

/** The sign-in island. It is mounted in place of the app, so it owns `#app` until a session exists. */
export const LoginNoDeps = LoginDef.make({
  init: () =>
    Option.match(LoginSession.keptRequest(), {
      onNone: () => ({
        code: '',
        name: '',
        error: '',
        hint: '',
        requestId: '',
        matchCode: '',
        host: '',
        expiresAt: 0,
        approveCommand: '',
        otherHome: false,
        copied: false,
        outcome: 'idle' as const,
        sharer: '',
        thread: '',
        pageThread: threadOfPage(),
        role: threadOfPage() === '' ? ('owner' as const) : ('viewer' as const),
      }),
      onSome: kept => ({
        code: '',
        name: '',
        error: '',
        hint: '',
        requestId: kept.requestId,
        matchCode: kept.matchCode,
        host: kept.host,
        expiresAt: kept.expiresAt,
        approveCommand: kept.approveCommand ?? '',
        otherHome: kept.otherHome ?? false,
        copied: false,
        outcome: 'waiting' as const,
        sharer: kept.sharer ?? '',
        thread: kept.thread ?? '',
        pageThread: threadOfPage(),
        role: kept.asked ?? (threadOfPage() === '' ? ('owner' as const) : ('viewer' as const)),
      }),
    }),
  update: ($, message) =>
    LoginMessage.match(message, {
      TypedCode: ({ value }) => $.evolve({ code: value, error: '', hint: '' }),
      TypedName: ({ value }) => $.evolve({ name: value }),
      PickedRole: ({ role }) => $.evolve({ role }),
      Submitted: () => $.run(SubmitCode.make({ code: codeOf($.model.code) })),
      PressedPasskey: () => $.evolve({ error: '', hint: '' }).run(RecoverWithPasskey.make()),
      LinkOpened: ({ code }) => $.evolve({ code: '', error: '', hint: '' }).run(SubmitCode.make({ code })),
      PressedRequest: () => $.run(RequestAccessCommand.make({ name: $.model.name, thread: $.model.pageThread, role: $.model.role })),
      Requested: ({ requestId, matchCode, host, expiresAt, approveCommand, otherHome }) =>
        $.evolve({
          requestId,
          matchCode,
          host,
          expiresAt,
          approveCommand,
          otherHome,
          copied: false,
          outcome: 'waiting' as const,
          error: '',
          hint: '',
        }),
      JoinWaiting: ({ requestId, matchCode, sharer, expiresAt, thread }) =>
        $.evolve({ requestId, matchCode, sharer, expiresAt, thread, host: '', approveCommand: '', outcome: 'waiting' as const, error: '', hint: '' }),
      PressedCopy: () => $.run(CopyCommand.make({ text: $.model.approveCommand })),
      CopyDone: ({ copied }) =>
        copied ? $.evolve({ copied: true }) : $.evolve({ error: 'The clipboard is unavailable here.', hint: 'Select the command and copy it by hand.' }),
      RequestFailed: ({ message, hint }) => $.evolve({ outcome: 'failed' as const, error: message, hint }),
      Cancelled: () => {
        LoginSession.forgetRequest()
        return $.evolve({
          requestId: '',
          matchCode: '',
          host: '',
          expiresAt: 0,
          approveCommand: '',
          otherHome: false,
          copied: false,
          outcome: 'idle' as const,
          error: '',
          hint: '',
          sharer: '',
          thread: '',
        })
      },
      Polled: ({ status }) => {
        if (status._tag === 'Pending')
          return $.evolve({
            matchCode: status.matchCode,
            host: status.host,
            expiresAt: status.expiresAt,
            approveCommand: status.approveCommand,
            otherHome: status.otherHome,
          })
        if (status._tag === 'Approved') {
          const thread = status.thread ?? ($.model.thread === '' ? undefined : $.model.thread)
          const session = { token: status.token, participant: status.participant, expiresAt: status.expiresAt }
          return $.evolve({ outcome: 'waiting' as const }).run(
            AdoptSession.make({
              ...session,
              ...(status.sessionId === undefined ? {} : { sessionId: status.sessionId }),
              ...(thread === undefined ? {} : { thread }),
            }),
          )
        }
        LoginSession.forgetRequest()
        const sharer = 'sharer' in status && status.sharer !== undefined ? status.sharer : $.model.sharer
        if (sharer !== '' && status._tag === 'Denied')
          return $.evolve({
            outcome: 'denied' as const,
            requestId: '',
            sharer,
            error: `${sharer} did not let this browser in.`,
            hint: `Ask ${sharer} for a new link if this was a mistake.`,
          })
        if (sharer !== '' && status._tag === 'Expired')
          return $.evolve({
            outcome: 'expired' as const,
            requestId: '',
            sharer,
            error: `${sharer} did not answer within ten minutes.`,
            hint: `Ask ${sharer} for a new link.`,
          })
        if (status._tag === 'Denied')
          return $.evolve({
            outcome: 'denied' as const,
            requestId: '',
            error: 'The owner refused this request.',
            hint: 'Sign in with a link instead: ask the owner for `notre web sign-in`, or request access again.',
          })
        if (status._tag === 'Expired')
          return $.evolve({
            outcome: 'expired' as const,
            requestId: '',
            error: 'This request expired before the owner approved it.',
            hint: 'Request access again, or sign in with a link from `notre web sign-in`.',
          })
        return $.evolve({
          outcome: 'used' as const,
          requestId: '',
          error: 'This request already signed a browser in.',
          hint: 'Reload the page; if it is still signed out, request access again.',
        })
      },
      PollFailed: ({ message, hint }) => $.evolve({ outcome: 'failed' as const, error: message, hint }),
      SignedIn: () => $.evolve({ error: '' }),
      Failed: ({ message: error, hint }) => $.evolve({ error, hint }),
    }),
  subscriptions: ({ model }) => [
    Subscription.make('login-link', 'hashchange', () =>
      LoginLink.opened({ target: globalThis, page: LoginLink.current() }).pipe(Stream.map(code => LoginMessage.LinkOpened({ code }))),
    ),
    model.outcome === 'waiting' && model.requestId !== ''
      ? Subscription.make('access-request', model.requestId, requestId =>
          Stream.tick('2 seconds').pipe(
            Stream.mapEffect(() =>
              LoginSession.poll(requestId).pipe(
                Effect.match({
                  onSuccess: status => polled(status),
                  onFailure: failure => LoginMessage.PollFailed({ message: failure.message, hint: failure.hint }),
                }),
              ),
            ),
          ),
        )
      : false,
  ],
  view: (h, model) => {
    const error = model.error === '' ? (h.props.error ?? '') : model.error
    const hint = model.hint === '' ? (h.props.hint ?? '') : model.hint
    const waiting = model.outcome === 'waiting'
    const requestLabel = model.outcome === 'idle' ? 'Request access' : 'Request access again'
    // Neither a code nor an access request helps while the server serves no UI: those two screens say what does.
    const signingIn = h.props.mode !== 'exposure' && h.props.mode !== 'plugin-off'
    // An outsider: the in-person code page, or a named link waiting on its sharer. Neither asks the owner for access.
    const joining = h.props.mode === 'join'
    const guest = model.sharer !== ''
    const owner = !joining && !guest
    // A thread's own address: the visitor asks for that thread, with the role they pick.
    const asking = owner && model.pageThread !== ''
    return h.div
      .attr('id', 'login')
      .class(`${phoneTargets} ${styles.page}${joining ? ` ${styles.joinPage}` : ''}`)
      .children(
        h.h1.class(styles.title).children(pageTitle({ joining, guest, asking })),
        h.p
          .attr('id', 'login-host')
          .class(styles.lead)
          .children(joining ? `You are joining ${globalThis.location.host}` : globalThis.location.host),
        h.props.mode === 'expired' && h.p.class(styles.lead).children('This session ended. Sign in again.'),
        h.props.mode === 'exposure' && exposureHint(h),
        h.props.mode === 'plugin-off' && pluginOffHint(h, h.props.plugin ?? 'ui-host'),
        signingIn &&
          waiting &&
          guest &&
          h.div
            .attr('id', 'guest-waiting')
            .attr('data-access-request', model.requestId)
            .attr('aria-live', 'polite')
            .class(styles.waiting)
            .children(
              h.p.attr('id', 'guest-waiting-title').class(styles.lead).children(`Waiting for ${model.sharer} to let you in`),
              h.p.class(styles.match).attr('data-access-match', model.matchCode).children(model.matchCode),
              h.p.class(styles.lead).children(`${model.sharer} sees the same two words. Check they match before ${model.sharer} lets you in.`),
            ),
        signingIn &&
          waiting &&
          !guest &&
          h.div
            .attr('id', 'login-waiting')
            .attr('data-access-request', model.requestId)
            .class(styles.waiting)
            .children(
              h.p.class(styles.lead).children(`Waiting for the owner to approve on ${model.host}.`),
              asking && h.p.attr('id', 'login-asked').class(styles.lead).children(askedWords(model.role)),
              h.p.class(styles.match).attr('data-access-match', model.matchCode).children(model.matchCode),
              h.p.class(styles.lead).children('Compare this code where the owner sees it, then approve it on the server:'),
              model.approveCommand !== '' &&
                h.div.class(styles.commandRow).children(
                  h.pre.attr('id', 'login-approve-command').class(`${styles.command} ${styles.commandText}`).children(h.el('code', model.approveCommand)),
                  Button(h, { props: { type: 'button' }, onPress: LoginMessage.PressedCopy() })
                    .attr('id', 'login-copy-command')
                    .attr('aria-label', 'Copy the approve command')
                    .class(buttonClasses.secondarySm)
                    .children(model.copied ? 'Copied' : 'Copy'),
                ),
              // The owner may sit at another machine that paired this server: the page names that form with its own match
              // code, and never an alias it cannot know (QA remote #5: `notre approve <code>` failed with no `notre serve`).
              h.p
                .attr('id', 'login-paired-approve')
                .class(styles.lead)
                .children(
                  'On a paired installation, use ',
                  h.el('code', `notre approve ${model.matchCode} --server <name>`),
                  '. ',
                  h.el('code', 'notre servers list'),
                  ' shows the names.',
                ),
              model.approveCommand !== '' &&
                model.otherHome &&
                h.p
                  .attr('id', 'login-other-home')
                  .class(styles.lead)
                  .children('This server uses its own NOTREcode home: run the command as the operating-system user and home that run this server.'),
              Button(h, { props: { type: 'button' }, onPress: LoginMessage.Cancelled() })
                .attr('id', 'login-cancel')
                .class(buttonClasses.secondarySm)
                .children('Ask for a link instead'),
            ),
        signingIn &&
          !waiting &&
          // Only on the owner's own page: an invited guest or an in-person code signs in with neither a paired phone nor its passkey.
          owner &&
          LoginSession.passkeysOffered() &&
          Button(h, { props: { type: 'button' }, onPress: LoginMessage.PressedPasskey() })
            .attr('id', 'login-passkey')
            .class(buttonClasses.secondary)
            .children('Sign in with a passkey'),
        signingIn &&
          !waiting &&
          owner &&
          h.div.class(styles.request).children(
            h.div.class(styles.field).children(
              h.label.attr('for', 'login-name').class(styles.label).children('Your name (optional)'),
              h.input
                .attr('id', 'login-name')
                .attr('type', 'text')
                .attr('maxlength', '40')
                .attr('autocomplete', 'name')
                .class(styles.input)
                .value(model.name)
                .on('input', ({ value }) => LoginMessage.TypedName({ value })),
            ),
            asking && rolePicker(h, model.role),
            Button(h, { props: { type: 'button' }, onPress: LoginMessage.PressedRequest() })
              .attr('id', 'login-request')
              .class(buttonClasses.primary)
              .children(requestLabel),
          ),
        signingIn &&
          !waiting &&
          owner &&
          h.div.class(styles.or).children(h.span.class(styles.rule), h.span.children('or sign in with a link'), h.span.class(styles.rule)),
        signingIn && !waiting && joining && h.p.class(styles.lead).children('Type the code or the passphrase the person who invited you gave you.'),
        signingIn &&
          !waiting &&
          h.div.class(styles.field).children(
            h.label
              .attr('for', joining ? 'join-code' : 'login-code')
              .class(styles.label)
              .children(joining ? 'Code or passphrase' : 'Login link or code'),
            h.input
              .attr('id', joining ? 'join-code' : 'login-code')
              .attr('type', 'text')
              .attr('autocomplete', 'one-time-code')
              .attr('autocapitalize', 'off')
              .attr('maxlength', joining ? '200' : '400')
              // The join page has nothing else to do: the caret waits in its field.
              .attr('autofocus', joining ? '' : undefined)
              // The three shapes it takes: a six-character code, words, or digits like a PIN.
              .attr('placeholder', joining ? 'Code, words or digits' : undefined)
              .class(joining ? `${styles.input} ${styles.joinInput}` : styles.input)
              .value(model.code)
              .on('input', ({ value }) => LoginMessage.TypedCode({ value })),
          ),
        signingIn &&
          !waiting &&
          // Join stays quiet until something is typed; the owner's Sign in keeps its own rules.
          Button(h, { props: { type: 'button', disabled: joining && model.code.trim() === '' }, onPress: LoginMessage.Submitted() })
            .attr('id', joining ? 'join-submit' : 'login-submit')
            .class(joining ? `${buttonClasses.primary} ${styles.joinSubmit}` : buttonClasses.secondary)
            .children(joining ? 'Join' : 'Sign in'),
        error === '' ? h.p.attr('id', 'login-error') : h.p.attrs({ id: 'login-error', role: 'alert' }).class(inlineError).children(`${error} — ${hint}`),
      )
  },
})

const Login = LoginNoDeps.pipe(
  Component.provide(SubmitCode.layer),
  Component.provide(RecoverWithPasskey.layer),
  Component.provide(RequestAccessCommand.layer),
  Component.provide(AdoptSession.layer),
  Component.provide(CopyCommand.layer),
)

/** Mounts the sign-in screen in place of the app; it owns `#app` until a session exists and the page reloads. */
export const mountLogin = (container: HTMLElement, props: LoginProps): void => {
  // The mount's Scope is the page's: its finalizers unmount the root, so the fiber must outlive the first render.
  Effect.runFork(
    Effect.scoped(
      Effect.gen(function* () {
        yield* BrowserHost.mountEffect(Login, props, container, { head: false })
        yield* Effect.never
      }),
    ),
  )
}
