import type { Participant } from '@notrecode/kernel/invocation'
import { type NotificationAction, NotificationKinds, type ProducedNotificationKind } from '@notrecode/runtime-contracts/notifications'
import { Schema } from 'effect'
import { webApproveAccess, webDenyAccess, webMemberDecide } from './contracts.ts'

/** The producer identity a access request is published under; the center accepts the kind from this owner only. */
export const webAccessProducer: Participant = { id: 'web-auth', kind: 'service' }

const decisions = [
  NotificationKinds.action({
    descriptor: { id: 'approve', label: 'Approve', fields: [], style: 'primary' },
    target: webApproveAccess,
    // No `as`: Approve grants exactly what was asked (D91), so a View request never becomes an owner session from here.
    fixed: subject => ({ id: subject.id }),
    outcome: 'resolve',
  }),
  NotificationKinds.action({
    descriptor: { id: 'deny', label: 'Deny', fields: [], style: 'danger' },
    target: webDenyAccess,
    fixed: subject => ({ id: subject.id }),
    outcome: 'resolve',
  }),
]

/**
 * A browser waits for the owner to approve it. The payload is what an owner screen shows next to the buttons: the match
 * code to compare, the host and the name the browser gave. Never the browser's request id, a token or a path.
 */
export const webAccessRequestKind = NotificationKinds.define({
  id: 'web.access-request',
  title: 'Someone asks to sign in',
  version: 1,
  producer: 'web-auth',
  actions: decisions,
  severity: 'blocking',
  payload: Schema.Struct({ matchCode: Schema.String, host: Schema.String, name: Schema.NullOr(Schema.String) }),
})

/**
 * Approve and Deny run `web.approveAccess` / `web.denyAccess` with the request's owner-facing id (the subject), under
 * whoever clicks: the operation re-checks the caller's exposure and that the request is still pending when it runs.
 */
export const webAccessActions: ReadonlyArray<NotificationAction> = decisions.map(action => action.descriptor)

const memberDecisions = [
  NotificationKinds.action({
    descriptor: { id: 'approve', label: 'Approve', fields: [], style: 'primary' },
    target: webMemberDecide,
    fixed: subject => ({ id: subject.id, decision: 'approve' as const }),
    outcome: 'resolve',
  }),
  NotificationKinds.action({
    descriptor: { id: 'deny', label: 'Deny', fields: [], style: 'danger' },
    target: webMemberDecide,
    fixed: subject => ({ id: subject.id, decision: 'deny' as const }),
    outcome: 'resolve',
  }),
]

/**
 * A browser opened an installation invitation (`#join=`, a passphrase) and waits for the installation owner: the two
 * match words and the browser on its device, with Approve and Deny (plans/work/instance-invites.md, line mj5wq8rt).
 * `web.memberDecide` answers only a person who owns the installation, so an agent clicking it is refused. Never the
 * browser's request id, a code or an address.
 */
export const webMemberJoinKind = NotificationKinds.define({
  id: 'web.member-join',
  title: 'Someone asks to join this installation',
  version: 1,
  producer: 'web-auth',
  actions: memberDecisions,
  severity: 'blocking',
  payload: Schema.Struct({
    matchCode: Schema.String.check(Schema.isMaxLength(100)),
    device: Schema.NullOr(Schema.String.check(Schema.isMaxLength(100))),
    host: Schema.String.check(Schema.isMaxLength(200)),
  }),
})

export const webMemberJoinActions: ReadonlyArray<NotificationAction> = memberDecisions.map(action => action.descriptor)

/** One waiting browser is one notification: approving, denying, revoking or expiring it closes the same row. */
export const webMemberJoinDedupeKey = (joinId: string): string => `web.member-join:${joinId}`

/** The kinds the center accepts from this producer, declared on the `web-auth` entry. */
export const webAccessNotificationKinds: ReadonlyArray<ProducedNotificationKind> = [
  { kind: webAccessRequestKind, owner: { ...webAccessProducer, installation: null } },
  { kind: webMemberJoinKind, owner: { ...webAccessProducer, installation: null } },
]

/** One request is one notification: approving, denying or expiring it closes the same row. */
export const webAccessDedupeKey = (accessId: string): string => `web.access-request:${accessId}`
