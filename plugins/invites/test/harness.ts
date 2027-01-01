import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { type Plugin } from '@notrecode/kernel/plugin'
import { temporaryDatabase } from '@notrecode/storage-test/database'
import { makeMembersPlugin } from '@notrecode/members'
import { makeParticipantsPlugin } from '@notrecode/participants'
import { threadsPlugin } from '@notrecode/threads'
import { type MessagePart, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { webAuthPlugin } from '@notrecode/web-auth'
import { webRedeem, webRequestStatus } from '@notrecode/web-auth/contracts'
import { Effect, Exit, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'
import { type InvitesPluginOptions, invitesApprove, invitesCreate, invitesList, invitesRemoveGuest, invitesRevoke, makeInvitesPlugin } from '../src/index.ts'

/**
 * A real database, real threads, members, participants and web-auth: the plugins an invitation actually composes. The
 * origin is passed explicitly (a tailnet name), because no config or serving plugin is booted here: the tests decide who
 * may invite, what a redeemed guest reaches, and what a revoke removes, against the same code the runtime loads.
 */

/** A fresh SQLite file per test. */
export const database = temporaryDatabase('invites.db')

export const as = (id: string): Invocation => ({ participant: { id, kind: 'human' }, scope: {}, correlationId: `corr-${id}` })

/** `root` owns the installation (the configured local participant); `mac` reaches it with a server token. */
export const root = as('root')
export const mac = as('mac')
export const alice = as('alice')

const text = (value: string): MessagePart => ({ _tag: 'Text', text: value })

export const origin = 'https://mates.tail1234.ts.net:7340'

/** The plugins an invitation needs: threads, the member rule, guest profiles and the browser link, then invites. */
export const invitesKernel = (options: InvitesPluginOptions = {}, extra: ReadonlyArray<Plugin> = []) =>
  makeKernelWithBus([
    threadsPlugin,
    makeParticipantsPlugin(),
    makeMembersPlugin({ owners: ['root'] }),
    webAuthPlugin(),
    makeInvitesPlugin({ ttlSeconds: 3_600, auditEvents: 50, ...options }),
    ...extra,
  ])

export const invitesKernelWithoutParticipants = () =>
  makeKernelWithBus([threadsPlugin, makeMembersPlugin({ owners: ['root'] }), webAuthPlugin(), makeInvitesPlugin({ ttlSeconds: 3_600 })])

/** The same installation without web-auth: the row and the grant exist, minting and ending sessions cannot. */
export const invitesKernelWithoutWebApp = () =>
  makeKernelWithBus([threadsPlugin, makeParticipantsPlugin(), makeMembersPlugin({ owners: ['root'] }), makeInvitesPlugin({ ttlSeconds: 3_600 })])

/** The same installation without members: nothing can grant or check an invitation. */
export const invitesKernelWithoutMembers = () =>
  makeKernelWithBus([threadsPlugin, makeParticipantsPlugin(), webAuthPlugin(), makeInvitesPlugin({ ttlSeconds: 3_600 })])

export const createThread = (kernel: KernelShape, who: Invocation, title = 'Fix login') => kernel.invoke(threadsCreate, { title }).pipe(withInvocation(who))

export const send = (kernel: KernelShape, thread: string, who: Invocation, value = 'hello') =>
  kernel.invoke(messagesSend, { thread, parts: [text(value)] }).pipe(withInvocation(who))

/** The request an `invites.create` call carries, mutable so the optional fields are added only when the test sets them. */
type InviteRequest = { -readonly [K in keyof typeof invitesCreate.input.Type]: (typeof invitesCreate.input.Type)[K] }

export interface CreateInviteInput {
  readonly thread: string
  readonly role?: 'viewer' | 'commenter' | 'member'
  readonly target?: 'person' | 'anyone'
  readonly name?: string
  readonly maxUses?: number
  readonly ttlSeconds?: number
  readonly approve?: boolean
  readonly origin?: string
}

export const createInvite = (kernel: KernelShape, who: Invocation, input: CreateInviteInput, withOrigin = true) => {
  const request: InviteRequest = {
    thread: input.thread,
    // Fixtures use a viewer for direct sign-in and a member for personal links unless specified.
    role: input.role ?? (input.target === 'anyone' ? 'viewer' : 'member'),
    target: input.target ?? 'person',
  }
  if (input.name !== undefined) request.name = input.name
  if (input.maxUses !== undefined) request.maxUses = input.maxUses
  if (input.ttlSeconds !== undefined) request.ttlSeconds = input.ttlSeconds
  if (input.approve !== undefined) request.approve = input.approve
  if (input.origin !== undefined) request.origin = input.origin
  else if (withOrigin) request.origin = origin
  return kernel.invoke(invitesCreate, request).pipe(withInvocation(who))
}

export const listInvites = (kernel: KernelShape, who: Invocation, thread: string) => kernel.invoke(invitesList, { thread }).pipe(withInvocation(who))

export const revokeInvite = (kernel: KernelShape, who: Invocation, id: string) => kernel.invoke(invitesRevoke, { id, confirm: true }).pipe(withInvocation(who))

export const removeGuest = (kernel: KernelShape, who: Invocation, id: string, guest: string) =>
  kernel.invoke(invitesRemoveGuest, { id, guest, confirm: true }).pipe(withInvocation(who))

/** The code a browser sends back: it lives in the fragment, next to the thread the invitation names. */
const codeOf = (link: string): string => {
  const found = /#(?:login|join)=/u.exec(link)
  return found === null ? '' : link.slice(found.index + found[0].length)
}

/** The browser's first answer: signed in, or waiting for the person who shared the link. */
export const open = (kernel: KernelShape, link: string, userAgent = 'test-browser') =>
  kernel.invoke(webRedeem, { code: codeOf(link), address: '203.0.113.9', userAgent })

/** One named browser opening the link: the page sends its own browser id, as the served sign-in does (D87). */
export const openFrom = (kernel: KernelShape, link: string, browser: string) =>
  kernel.invoke(webRedeem, { code: codeOf(link), address: '203.0.113.9', userAgent: 'test-browser', browser })

/**
 * A browser that opens the link and is let in: a personal or gated prompt link waits, so the sharer (`root`, who made every
 * invitation here) approves its two words and the page's poll picks up the session. Any other refusal is passed through.
 */
export const redeem = (kernel: KernelShape, link: string) =>
  open(kernel, link).pipe(
    Effect.catchTag('GuestWaiting', waiting =>
      Effect.gen(function* () {
        yield* kernel.invoke(invitesApprove, { code: waiting.matchCode }).pipe(withInvocation(root), Effect.orDie)
        const status = yield* kernel.invoke(webRequestStatus, { requestId: waiting.requestId }).pipe(Effect.orDie)
        if (status._tag !== 'Approved') return yield* Effect.die(new Error(`expected Approved, got ${status._tag}`))

        return { token: status.token, sessionId: status.sessionId, participant: status.participant, expiresAt: status.expiresAt, thread: status.thread }
      }),
    ),
  )

/** This plugin's internal reads, called as the owner so the transport exposure does not enter the test. */
export const guestSessions = (kernel: KernelShape, id: string) =>
  kernel.invokeEncoded('web.guestSessions', { prefix: `guest:${id}` }).pipe(
    withInvocation(root),
    Effect.flatMap(
      Schema.decodeUnknownEffect(
        Schema.Struct({
          sessions: Schema.Array(
            Schema.Struct({
              participant: Schema.Struct({ id: Schema.String }),
              createdAt: Schema.Number,
              revokedAt: Schema.NullOr(Schema.Number),
              removedAt: Schema.NullOr(Schema.Number),
            }),
          ),
        }),
      ),
    ),
  )

/** The grant patterns a thread holds: what `threads.share` left behind, and what `threads.unshare` removed. */
export const grants = (kernel: KernelShape, who: Invocation, thread: string) =>
  kernel
    .invokeEncoded('threads.access', { thread })
    .pipe(
      withInvocation(who),
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ grants: Schema.Array(Schema.Struct({ participant: Schema.String })) }))),
    )

/** The failure behind an `Exit`, as text, for asserting the reason and the hint the user sees. */
export const failureText = (exit: Exit.Exit<unknown, unknown>): string => {
  if (Exit.isSuccess(exit)) throw new Error('expected a refusal, the call succeeded')
  return JSON.stringify(exit.cause)
}

export const reasonOf = (text: string): string => {
  const match = /"reason":"([^"]+)"/u.exec(text)
  return match?.[1] ?? ''
}

export const tables = (sql: SqlClient.SqlClient) =>
  Effect.map(sql<{ readonly name: string }>`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`, rows => rows.map(row => row.name))

/** Rows in one table; the table must exist (web-auth migrates at setup, invites on its first call). */
export const countOf = (sql: SqlClient.SqlClient, table: string) =>
  Effect.map(sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM ${sql.literal(table)}`, rows => rows[0]?.n ?? -1)
