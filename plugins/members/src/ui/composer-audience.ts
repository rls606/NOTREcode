import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { messagesList } from '@notrecode/threads/contracts'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { describeError } from '@notrecode/web-plugin/errors'
import { Effect, Schema } from 'effect'
import { audienceLabel } from '../audience.ts'
import { type ThreadAccess, threadsAccess, threadsKeepPrivate } from '../contracts.ts'
import { accessShared, audienceChanged } from '@notrecode/web-plugin/audience-signal'

/**
 * Who a new thread reaches, above the composer before its first message (multiplayer D71, D74): "Shared with Backend ·
 * Keep private" when a project rule shared it, else "Private" or the organization it is open to. Keep private takes the
 * rule's grants away for good, and tells the thread's header and row on this page to read again. Read once when the
 * composer opens: nothing polls, and a thread with a message, or an installation with no organization, draws nothing.
 */

export const Shown = Schema.Struct({
  kind: Schema.Literals(['rule', 'private', 'organization', 'local']),
  composer: Schema.String,
  detail: Schema.String,
  /** The caller decides who reaches the thread, so Keep private is theirs to press. */
  manages: Schema.Boolean,
})
export type Shown = typeof Shown.Type

export const shownOf = (access: ThreadAccess): Shown => {
  const audience = audienceLabel(access)
  return { kind: audience.kind, composer: audience.composer, detail: audience.detail, manages: access.rights.includes('manage') }
}

export const ComposerAudienceMessage = UiSchema.TaggedEnum({
  /** `shown` is null when the chip has nothing to say: the thread has a message, or no organization exists. */
  Loaded: { shown: Schema.NullOr(Shown) },
  KeepPrivate: {},
  Kept: { shown: Shown },
  Failed: { message: Schema.String },
})

export class LoadAudience extends Command.Service<LoadAudience>()('members-composer-audience/Load', { args: {}, success: ComposerAudienceMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const thread = (yield* IslandParams).threadId ?? ''

      return () =>
        thread === ''
          ? Effect.succeed(ComposerAudienceMessage.Loaded({ shown: null }))
          : Effect.all([client.invoke(messagesList, { thread, limit: 1 }), client.invoke(threadsAccess, { thread }, accessShared)]).pipe(
              Effect.map(([page, access]) => ComposerAudienceMessage.Loaded({ shown: page.messages.length > 0 || !access.enforced ? null : shownOf(access) })),
              // The audience is a hint above the composer: a refused read draws nothing rather than a guess.
              Effect.orElseSucceed(() => ComposerAudienceMessage.Loaded({ shown: null })),
            )
    }),
  )
}

export class KeepPrivate extends Command.Service<KeepPrivate>()('members-composer-audience/KeepPrivate', { args: {}, success: ComposerAudienceMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const thread = (yield* IslandParams).threadId ?? ''

      return () =>
        client.invoke(threadsKeepPrivate, { thread }).pipe(
          // The header and row chips of this thread read it again.
          Effect.tap(() => audienceChanged(thread)),
          Effect.match({
            onSuccess: access => ComposerAudienceMessage.Kept({ shown: shownOf(access) }),
            onFailure: error => ComposerAudienceMessage.Failed({ message: `Could not keep this thread private (${describeError(error)}).` }),
          }),
        )
    }),
  )
}

const styles = {
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 0.75,
    marginInline: 1,
    paddingInline: 1.5,
    minHeight: '32px',
    color: 'fg-muted',
    fontSize: 'sm',
    phone: { marginInline: 0, paddingInline: 1, minHeight: 'tap' },
  }),
  glyph: css.class({ color: 'fg-subtle' }),
  label: css.class({ color: 'fg' }),
  keep: css.class({
    minHeight: '28px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    touch: { minHeight: 'tap' },
  }),
  error: css.class({ color: 'danger-ink', fontSize: 'xs' }),
}

const Model = Schema.Struct({ shown: Schema.NullOr(Shown), busy: Schema.Boolean, error: Schema.NullOr(Schema.String) })

const Def = Html.component({ name: 'ComposerAudience', model: Model, message: ComposerAudienceMessage, events: IslandEvents })

export const ComposerAudienceNoDeps = Def.make({
  init: $ => $.set({ shown: null, busy: false, error: null }).run(LoadAudience.make()),
  update: {
    Loaded: ($, { shown }) => $.evolve({ shown }),
    KeepPrivate: $ => $.evolve({ busy: true, error: null }).run(KeepPrivate.make()),
    Kept: ($, { shown }) => $.evolve({ shown, busy: false }),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
  },
  view: (h, model) => {
    const shown = model.shown
    if (shown === null || shown.kind === 'local') return h.span.attr('data-composer-audience', 'none').attr('hidden', '')
    return (
      h.div
        .attr('data-composer-audience', shown.kind)
        // The composer's stack hides an item with no control and no role (`dock` in `thread-panel-part.ts`).
        .attr('role', 'note')
        .attr('data-tip', shown.detail)
        .class(styles.row)
        .children(
          h.span.class(shown.kind === 'private' ? iconMasks.eyeOff : iconMasks.users, styles.glyph).attr('aria-hidden', 'true'),
          h.span.class(styles.label).attr('data-part', 'audience-label').children(shown.composer),
          ...(shown.kind === 'rule' && shown.manages
            ? [
                h.span.attr('aria-hidden', 'true').children('·'),
                h.button
                  .attr('type', 'button')
                  .attr('data-members-action', 'keep-private')
                  .attr('aria-label', `Keep private: stop sharing this thread with ${shown.composer.replace(/^Shared with /, '')}`)
                  .attr('disabled', model.busy ? '' : undefined)
                  .class(styles.keep)
                  .on('click', ComposerAudienceMessage.KeepPrivate())
                  .children('Keep private'),
              ]
            : []),
          ...(model.error === null ? [] : [h.span.attr('role', 'alert').class(styles.error).children(model.error)]),
        )
    )
  },
})

/** Each composer reads its own thread (`local`). */
export const ComposerAudience = ComposerAudienceNoDeps.pipe(Component.provide([LoadAudience.layer, KeepPrivate.layer], { local: true }))

export default { component: ComposerAudience, events: IslandEvents } satisfies IslandModule
