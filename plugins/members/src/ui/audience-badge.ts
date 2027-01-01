import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Effect, Schema, Stream } from 'effect'
import { type Audience, audienceLabel, RuleShare } from '../audience.ts'
import { threadsAccess, threadsRuleShared } from '../contracts.ts'
import { accessShared, ownThreadChanges } from '@notrecode/web-plugin/audience-signal'

/**
 * A thread's audience as a small chip (multiplayer D74): "Backend · via project rule" in its header, only "via project
 * rule" on its row in the list. Both stay quiet unless a rule shared the thread: "Private" and "Organization" are the
 * header's reach chip and Share's own icon (owner 2026-12-20: "Organization 2 fois et share, ça multiplie trop"), so the
 * header says who reaches the thread once. The words come from `audienceLabel`. Read when drawn and again when this page changes the thread's audience (Keep private):
 * nothing polls, and with no organization nothing is drawn. The rows of a list ask one question together (`threads.ruleShared`), not one per row.
 */

const Badge = Schema.Struct({
  kind: Schema.Literals(['rule', 'private', 'organization', 'local']),
  label: Schema.String,
  row: Schema.String,
  detail: Schema.String,
})

export const AudienceBadgeMessage = UiSchema.TaggedEnum({ Loaded: { badge: Schema.NullOr(Badge) }, Changed: {} })

export class LoadBadge extends Command.Service<LoadBadge>()('members-audience-badge/Load', { args: {}, success: AudienceBadgeMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const thread = (yield* IslandParams).threadId ?? ''

      return () =>
        thread === ''
          ? Effect.succeed(AudienceBadgeMessage.Loaded({ badge: null }))
          : client.invoke(threadsAccess, { thread }, accessShared).pipe(
              Effect.map(access => AudienceBadgeMessage.Loaded({ badge: badgeOf(audienceLabel(access)) })),
              Effect.orElseSucceed(() => AudienceBadgeMessage.Loaded({ badge: null })),
            )
    }),
  )

  /** A row's mark. The rows drawn together send identical reads, which the page's client joins into one. */
  static readonly rowLayer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const thread = (yield* IslandParams).threadId ?? ''
      const audience = onPairedServer(thread)
        ? client.invoke(threadsAccess, { thread }).pipe(Effect.map(audienceLabel))
        : client.invoke(threadsRuleShared, {}).pipe(
            Effect.map(shared => {
              const teams = shared.find(row => row.thread === thread)?.teams
              return teams === undefined ? null : RuleShare.audience(teams)
            }),
          )

      return () =>
        audience.pipe(
          Effect.map(found => AudienceBadgeMessage.Loaded({ badge: found === null ? null : badgeOf(found) })),
          Effect.orElseSucceed(() => AudienceBadgeMessage.Loaded({ badge: null })),
        )
    }),
  )
}

const badgeOf = ({ kind, label, row, detail }: Audience): typeof Badge.Type => ({ kind, label, row, detail })

/** A thread of a paired server (`server:<name>/<id>`): that server answers for it, one thread at a time. */
const onPairedServer = (thread: string) => thread.startsWith('server:')

const styles = {
  row: css.class({ display: 'inline-flex', flex: 'none', alignItems: 'center', gap: 0.25, color: 'fg-muted', fontSize: '2xs', whiteSpace: 'nowrap' }),
  // A desktop row is narrow and its title comes first: the icon stays, the words go to its tip and to screen readers. A
  // phone's row is the full width, so it reads "via project rule".
  rowText: css.class({
    position: 'absolute',
    width: '1px',
    height: '1px',
    overflow: 'hidden',
    clipPath: 'inset(50%)',
    phone: { position: 'static', width: 'auto', height: 'auto', overflow: 'visible', clipPath: 'none' },
  }),
  label: css.class({ maxWidth: '220px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', phone: { maxWidth: '120px' } }),
  rowIcon: css.class({ width: '12px', height: '12px' }),
}

const Model = Schema.Struct({ badge: Schema.NullOr(Badge) })

const make = (place: 'header' | 'row') =>
  Html.component({ name: place === 'header' ? 'HeaderAudience' : 'RowAudience', model: Model, message: AudienceBadgeMessage, events: IslandEvents }).make({
    init: $ => $.set({ badge: null }).run(LoadBadge.make()),
    subscriptions: () => [Subscription.make('audience', ownThreadChanges.pipe(Stream.map(() => AudienceBadgeMessage.Changed())))],
    update: { Loaded: ($, { badge }) => $.evolve({ badge }), Changed: $ => $.run(LoadBadge.make()) },
    view: (h, model) => {
      const badge = model.badge
      const text = badge === null ? '' : place === 'header' ? (badge.kind === 'rule' ? badge.label : '') : badge.row
      if (badge === null || text === '') return h.span.attr('data-audience', 'none').attr('hidden', '')
      const icon = badge.kind === 'private' ? iconMasks.eyeOff : iconMasks.users
      return place === 'header'
        ? h.span
            .attr('data-audience', badge.kind)
            .attr('role', 'note')
            .attr('aria-label', `Audience: ${text}`)
            .attr('data-tip', badge.detail)
            .attr('data-tip-side', 'bottom')
            .class(headerChip.chip)
            .children(h.span.class(headerChip.icon, icon).attr('aria-hidden', 'true'), h.span.class(headerChip.label, styles.label).children(text))
        : h.span
            .attr('data-audience', badge.kind)
            .attr('data-tip', `${text}: ${badge.detail}`)
            .class(styles.row)
            .children(h.span.class(icon, styles.rowIcon).attr('aria-hidden', 'true'), h.span.class(styles.rowText).children(text))
    },
  })

export const HeaderAudienceNoDeps = make('header')
export const RowAudienceNoDeps = make('row')

/** Each header and each row reads its own thread (`local`). */
export const HeaderAudience = HeaderAudienceNoDeps.pipe(Component.provide([LoadBadge.layer], { local: true }))
export const RowAudience = RowAudienceNoDeps.pipe(Component.provide([LoadBadge.rowLayer], { local: true }))
