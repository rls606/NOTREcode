import { defineOperation } from '@notrecode/kernel/operation'
import { participantKinds } from '@notrecode/kernel/vocabulary'
import { Schema } from 'effect'
import { SharePublicPages, ShareLinksOptions } from './config.ts'

/**
 * Read-only public links to a thread (VISION §5.13), adapted from `@dshfiles/thread-share` (MIT): the README's behavior
 * spec without the tunnel. A link is one token, optionally passphrase-protected and expiring; the page is plain
 * server-rendered HTML, text only, with credentials and home paths redacted, served behind a strict CSP.
 */

const Millis = Schema.Int
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** A link either reads the thread when it is opened (`live`) or the messages kept when it was created (`snapshot`). */
export const ShareLinkMode = Schema.Literals(['live', 'snapshot'])
export type ShareLinkMode = typeof ShareLinkMode.Type

/** `text` shares only message text; `text-and-tool-names` adds one `used tool <name>` line, never the call's input. */
export const ShareLinkInclude = Schema.Literals(['text', 'text-and-tool-names'])
export type ShareLinkInclude = typeof ShareLinkInclude.Type

/** Who created the link: the id and kind, never its delegation chain or installation. */
export const ShareCreator = Schema.Struct({ id: Schema.String, kind: Schema.Literals(participantKinds) })
export type ShareCreator = typeof ShareCreator.Type

const Seq = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

/**
 * What a page publishes (multiplayer M23): the whole thread (its newest `maxMessages`), the messages `fromSeq` to `toSeq`
 * inclusive, or a summary the creator wrote or edited. The summary's text is redacted again on the server.
 */
export const ShareScope = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('whole') }),
  Schema.Struct({ kind: Schema.Literal('range'), fromSeq: Seq, toSeq: Seq }),
  Schema.Struct({ kind: Schema.Literal('summary'), text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(20_000)) }),
])
export type ShareScope = typeof ShareScope.Type

/** The scope a link was made with, as `shareLinks.list` shows it: never the summary's text. */
export const ShareLinkScope = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('whole') }),
  Schema.Struct({ kind: Schema.Literal('range'), fromSeq: Seq, toSeq: Seq }),
  Schema.Struct({ kind: Schema.Literal('summary') }),
])
export type ShareLinkScope = typeof ShareLinkScope.Type

/** Messages left off a page, by seq: the per-message Hide in the Publish tab. */
const HiddenSeqs = Schema.Array(Seq).check(Schema.isMaxLength(500))

/** The selection fields create, preview, summarize and download share. */
const scopeFields = {
  thread: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  /** Default `{ kind: 'whole' }`. */
  scope: Schema.optionalKey(ShareScope),
  /** Seqs left off the page. */
  hidden: Schema.optionalKey(HiddenSeqs),
  /** `text` (default) shares message text only; `text-and-tool-names` also names the tools a message called. */
  include: Schema.optionalKey(ShareLinkInclude),
}

/** What a link is made from, shared by preview, summarize, download and create so they always agree. */
export const ShareSelection = Schema.Struct(scopeFields)
export type ShareSelection = typeof ShareSelection.Type

/** What a caller may see of a link. Never the token, never its hash, never the passphrase hash. */
export const ShareLink = Schema.Struct({
  id: Schema.String,
  thread: Schema.String,
  mode: ShareLinkMode,
  include: ShareLinkInclude,
  /** A passphrase is required before the page renders. */
  protected: Schema.Boolean,
  createdBy: ShareCreator,
  createdAt: Millis,
  expiresAt: Schema.NullOr(Millis),
  revokedAt: Schema.NullOr(Millis),
  /** Pages served: a live page's own refreshes are not views. */
  views: Count,
  lastViewedAt: Schema.NullOr(Millis),
  /** What the page publishes; a link made before scopes existed reads as `whole`. */
  scope: ShareLinkScope,
})
export type ShareLink = typeof ShareLink.Type

/** Why a share-links call failed; the page itself answers 404 for every unavailable link. */
const ShareLinksReason = Schema.Literals(['not-found', 'forbidden', 'invalid', 'storage', 'model'])
type ShareLinksReason = typeof ShareLinksReason.Type

export class ShareLinksFailure extends Schema.TaggedError<ShareLinksFailure>()('ShareLinksFailure', {
  reason: ShareLinksReason,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** Hours until the link stops opening; without it, `defaultExpiryDays`. */
const ExpiresInHours = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8760 })).annotate({
  description: 'Hours until the link stops opening; without it, the Public page expiry (defaultExpiryDays).',
})

/**
 * No expiry at all, only when `shareLinks.preview`'s `policy.never` is true. A boolean, not an optional `true`: every
 * generated command reads an optional `true` as its confirm opt-in, so `--yes` (or a terminal's "yes") set it, and a page
 * made with `notre share-links create` never expired (multiplayer M67, D160).
 */
const NeverExpires = Schema.Boolean.annotate({
  description: 'The link never expires: the installation owner’s, or anyone’s when defaultExpiryDays is 0. Refused beside --expires-in-hours.',
})

export const shareLinksCreate = defineOperation({
  id: 'shareLinks.create',
  kind: 'mutation',
  asksAs: 'makes a thread public by a link',
  exposure: ['ui'],
  description:
    "Create a read-only public link to a thread's messages: text only, credentials and home paths redacted, optionally protected by a passphrase and an expiry. `scope` publishes the whole thread, a range of messages or an edited summary, and `hidden` leaves messages off (both need `mode: snapshot`). Without `expiresInHours` the link expires after `defaultExpiryDays`; `neverExpires` is the owner's, or anyone's when that default is 0. Refused when `publicPages` does not let the caller publish. The link is shown once. Runs only when the person asked.",
  input: Schema.Struct({
    ...scopeFields,
    /** `live` (default) reads the thread each time the page opens; `snapshot` freezes the latest messages now. */
    mode: Schema.optionalKey(ShareLinkMode),
    /** At least 8 characters; hashed with PBKDF2-SHA256 and never stored or logged in the clear. */
    passphrase: Schema.optionalKey(Schema.String.check(Schema.isMinLength(8), Schema.isMaxLength(256))),
    expiresInHours: Schema.optionalKey(ExpiresInHours),
    neverExpires: Schema.optionalKey(NeverExpires),
  }),
  output: Schema.Struct({ share: ShareLink, token: Schema.String, path: Schema.String }),
  error: ShareLinksFailure,
})

export const shareLinksList = defineOperation({
  id: 'shareLinks.list',
  kind: 'query',
  exposure: ['ui'],
  description:
    "A thread's share links, or every link when `thread` is omitted; revoked and expired ones are left out unless `includeInactive` is true. Never returns a token. Read-only.",
  input: Schema.Struct({
    thread: Schema.optionalKey(Schema.String),
    includeInactive: Schema.optionalKey(Schema.Boolean),
  }),
  output: Schema.Array(ShareLink),
  error: ShareLinksFailure,
})

export const shareLinksRevoke = defineOperation({
  id: 'shareLinks.revoke',
  kind: 'mutation',
  exposure: ['ui'],
  description: 'Turns the link off at once for every viewer and deletes its snapshot; cannot be undone (create a new link). Runs only when the person asked.',
  input: Schema.Struct({ id: Schema.String.check(Schema.isMinLength(1)), confirm: Schema.Literal(true) }),
  output: ShareLink,
  error: ShareLinksFailure,
})

/**
 * Reset (multiplayer M61, D149): the same link with a new token, so whoever holds the old one gets the 404 an unknown link
 * gets, and a new expiry. The id, the snapshot, the passphrase and the view count stay; only a revoked link cannot be
 * reset, since its snapshot is gone.
 */
export const shareLinksReset = defineOperation({
  id: 'shareLinks.reset',
  kind: 'mutation',
  asksAs: 'makes a new public link',
  exposure: ['ui'],
  description:
    'Mint a new link for a share and revoke the old one at once: same page, snapshot, passphrase and views, a new token shown once. The expiry restarts from now: `expiresInHours`, else `defaultExpiryDays`; `neverExpires` is the owner’s, or anyone’s when that default is 0. Refused for a revoked link. Runs only when the person asked.',
  input: Schema.Struct({
    id: Schema.String.check(Schema.isMinLength(1)),
    confirm: Schema.Literal(true),
    expiresInHours: Schema.optionalKey(ExpiresInHours),
    neverExpires: Schema.optionalKey(NeverExpires),
  }),
  output: Schema.Struct({ share: ShareLink, token: Schema.String, path: Schema.String }),
  error: ShareLinksFailure,
})

/** The HTTP status a viewer sees; 303 is the passphrase grant redirect, 429 a rate limit. */
const ShareOpenStatus = Schema.Literals([200, 303, 401, 404, 429])
type ShareOpenStatus = typeof ShareOpenStatus.Type

export const ShareOpenResult = Schema.Struct({
  status: ShareOpenStatus,
  /** The full HTML page for 200, 401, 404 and 429; empty for 303. */
  html: Schema.String,
  /** The new passphrase grant, only on a 303; never stored server-side beyond the share's own record. */
  grant: Schema.NullOr(Schema.String),
  /** How long the grant lasts, for the `Set-Cookie` the route writes. */
  grantMaxAgeSeconds: Count,
  /** Seconds to wait before trying again, only on a 429. */
  retryAfterSeconds: Schema.NullOr(Count),
})
export type ShareOpenResult = typeof ShareOpenResult.Type

export const shareLinksOpen = defineOperation({
  id: 'shareLinks.open',
  kind: 'mutation',
  description:
    'Render one page of a share link: the thread read as its creator, redacted, or the passphrase form, or the same 404 for unknown, expired and revoked links. Runs only when a viewer opens a share link (the /share/ route).',
  input: Schema.Struct({
    token: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
    /** The viewer's address, for the per-minute view limit; `unknown` when the transport has none. */
    client: Schema.String,
    passphrase: Schema.optionalKey(Schema.String),
    /** The `notre_share` cookie's grant, from an earlier 303. */
    grant: Schema.optionalKey(Schema.String),
    /** The live page's own meta refresh: rendered, never counted as a view. */
    refresh: Schema.optionalKey(Schema.Boolean),
  }),
  output: ShareOpenResult,
  error: ShareLinksFailure,
})

/** One entry the page would serve: `seq` names the message it came from (absent on a summary). */
export const SharePreviewEntry = Schema.Struct({
  seq: Schema.optionalKey(Seq),
  author: Schema.String,
  at: Millis,
  lines: Schema.Array(Schema.String),
})

/** Where redaction replaced something in the served text: entry index, line index and the replacement's offsets. */
export const ShareRedactionSpan = Schema.Struct({
  entry: Count,
  line: Count,
  start: Count,
  end: Count,
  kind: Schema.Literals(['secret', 'path']),
})
export type ShareRedactionSpan = typeof ShareRedactionSpan.Type

/** Whether the caller may publish here, and the expiries it may pick: what the Publish tab draws before anything is created. */
export const SharePolicy = Schema.Struct({
  /** `allowed`; `admins-only` (publicPages: admins and the caller is not the owner); `off` (publicPages: off). */
  publish: Schema.Literals(['allowed', 'admins-only', 'off']),
  /** A link without expiry may be created by this caller. */
  never: Schema.Boolean,
  /** The expiry a link gets when none is asked for; 0 means none. */
  defaultExpiryDays: Count,
})
export type SharePolicy = typeof SharePolicy.Type

/** One message of the thread as a range picker lists it: its first words, already redacted. */
const ShareOutlineEntry = Schema.Struct({ seq: Seq, id: Schema.String, author: Schema.String, at: Millis, excerpt: Schema.String })

export const SharePreview = Schema.Struct({
  /** Exactly what the page would serve, after redaction and clipping. */
  entries: Schema.Array(SharePreviewEntry),
  /** Credentials `redactText` replaced, and home paths turned into `~`, in `entries`. */
  secrets: Count,
  paths: Count,
  spans: Schema.Array(ShareRedactionSpan),
  /** The meta line a summary page carries (`AI summary, edited by <name>`); null for messages. */
  label: Schema.NullOr(Schema.String),
  /** The thread's newest `maxMessages`, oldest first, for the range pickers and the per-message Hide. */
  outline: Schema.Array(ShareOutlineEntry),
  policy: SharePolicy,
})
export type SharePreview = typeof SharePreview.Type

export const shareLinksPreview = defineOperation({
  id: 'shareLinks.preview',
  kind: 'query',
  exposure: ['ui'],
  description:
    "What a public page of this thread would serve, read as the caller: the redacted entries for the scope minus `hidden`, how many secrets and home paths redaction replaced and where, the thread's outline, and whether the caller may publish (`policy`). Creates nothing. Read-only.",
  input: ShareSelection,
  output: SharePreview,
  error: ShareLinksFailure,
})

export const shareLinksSummarize = defineOperation({
  id: 'shareLinks.summarize',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Draft a summary of the selected messages for a public page: the messages are redacted first, then one model call writes the draft, which is redacted again and returned for the person to edit. Nothing is stored or published. Spends money: runs only when the person pressed Generate.',
  input: Schema.Struct({
    ...scopeFields,
    /** A model id; default the `summaryModel` option, else the cheapest available model. */
    model: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
  }),
  output: Schema.Struct({ text: Schema.String, model: Schema.String }),
  error: ShareLinksFailure,
})

export const shareLinksDownload = defineOperation({
  id: 'shareLinks.download',
  kind: 'query',
  exposure: ['ui'],
  description:
    'The same static page `shareLinks.create` would publish (no script, inline style, redacted), as a file name and its HTML, for the person to save. A saved file cannot be revoked. Refused when `publicPages` does not let the caller publish. Read-only: creates nothing.',
  input: ShareSelection,
  output: Schema.Struct({ filename: Schema.String, html: Schema.String }),
  error: ShareLinksFailure,
})

export const operations = [
  shareLinksCreate,
  shareLinksList,
  shareLinksRevoke,
  shareLinksReset,
  shareLinksOpen,
  shareLinksPreview,
  shareLinksSummarize,
  shareLinksDownload,
] as const

export { ShareLinksOptions } from './config.ts'

const shareLinksDefaults = {
  passphraseIterations: 600_000,
  maxMessages: 200,
  maxChars: 8_000,
  viewsPerMinute: 120,
  wrongPassphrasesPer15Minutes: 5,
  publicPages: 'everyone',
  defaultExpiryDays: 7,
} as const

export interface ResolvedShareLinksOptions {
  readonly passphraseIterations: number
  readonly maxMessages: number
  readonly maxChars: number
  readonly viewsPerMinute: number
  readonly wrongPassphrasesPer15Minutes: number
  readonly publicPages: SharePublicPages
  readonly defaultExpiryDays: number
  readonly summaryModel: string | undefined
}

export const resolveShareLinksOptions = (options: ShareLinksOptions): ResolvedShareLinksOptions => ({
  passphraseIterations: options.passphraseIterations ?? shareLinksDefaults.passphraseIterations,
  maxMessages: options.maxMessages ?? shareLinksDefaults.maxMessages,
  maxChars: options.maxChars ?? shareLinksDefaults.maxChars,
  viewsPerMinute: options.viewsPerMinute ?? shareLinksDefaults.viewsPerMinute,
  wrongPassphrasesPer15Minutes: options.wrongPassphrasesPer15Minutes ?? shareLinksDefaults.wrongPassphrasesPer15Minutes,
  publicPages: options.publicPages ?? shareLinksDefaults.publicPages,
  defaultExpiryDays: options.defaultExpiryDays ?? shareLinksDefaults.defaultExpiryDays,
  summaryModel: options.summaryModel,
})
