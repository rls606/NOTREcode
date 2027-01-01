import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { AskToEdit } from '@notrecode/web-plugin/shared-panel'
import { Effect, Schema } from 'effect'
import { threadsAccess, threadsRequest } from '../contracts.ts'
import { accessShared } from '@notrecode/web-plugin/audience-signal'

/**
 * The thread's one "View only" line, with its one Ask to edit (owner, 30 Dec: "we shouldnt have that 10 times on the
 * screen … maybe just have it in a banner"): it stands in the core reader's line, the eye, "View only", what that means
 * for the thread's cards and pages, and Ask to edit on the right, in one row (Google Docs' View only bar with Request
 * edit access, Figma's "Can view"). The cards and pages then draw no notice of their own. A person who may edit them, or
 * a server that enforces no rights, reads the plain "View only" the core draws.
 */

/** What "View only" means here, long where there is room and short on a phone, so the row never wraps. */
export const lookOnlyWords = { wide: "changes on cards aren't saved", narrow: "edits aren't saved" } as const
export const askedWords = { wide: 'Asked to edit, the people who can share are told', narrow: 'Asked to edit' } as const

export const EditAskBannerMessage = UiSchema.TaggedEnum({
  /** `lookOnly`: the person may read the thread and not edit its shared panels. */
  Loaded: { lookOnly: Schema.Boolean },
  Ask: {},
  Asked: {},
  Failed: { message: Schema.String },
})

export class LoadLookOnly extends Command.Service<LoadLookOnly>()('members-edit-ask/Load', { args: {}, success: EditAskBannerMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const thread = (yield* IslandParams).threadId ?? ''

      return () =>
        thread === ''
          ? Effect.succeed(EditAskBannerMessage.Loaded({ lookOnly: false }))
          : client.invoke(threadsAccess, { thread }, accessShared).pipe(
              Effect.map(access => EditAskBannerMessage.Loaded({ lookOnly: access.enforced && !access.rights.includes('edit') })),
              // A refused read draws the plain "View only" rather than a guess.
              Effect.orElseSucceed(() => EditAskBannerMessage.Loaded({ lookOnly: false })),
            )
    }),
  )
}

export class AskEdit extends Command.Service<AskEdit>()('members-edit-ask/Ask', { args: {}, success: EditAskBannerMessage, mode: 'queue' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const thread = (yield* IslandParams).threadId ?? ''

      return () =>
        client.invoke(threadsRequest, { thread, kind: 'write' }).pipe(
          Effect.tap(() => AskToEdit.sent(thread)),
          Effect.match({
            onSuccess: () => EditAskBannerMessage.Asked(),
            onFailure: error => EditAskBannerMessage.Failed({ message: `${describeError(error)}.` }),
          }),
        )
    }),
  )
}

const styles = {
  root: css.class({ display: 'grid', gap: 0.5 }),
  /** The core reader's line: the composer card's height and inset, quiet words, no field. */
  line: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minHeight: '44px',
    margin: 0,
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'xl',
    color: 'fg-muted',
    fontSize: 'sm',
    // On a phone Ask to edit is a 44 px tap target: the board line's inset keeps it off the borders (orchestrator, 30 Dec).
    phone: { paddingBlock: 0.5 },
  }),
  words: css.class({ flex: '1', minWidth: 0, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }),
  wide: css.class({ phone: { display: 'none' } }),
  narrow: css.class({ display: 'none', phone: { display: 'inline' } }),
  error: css.class({ margin: 0, paddingInline: 1.5, color: 'danger-ink', fontSize: 'xs' }),
}

const meaning = <M>(h: Html.H<M>, words: { readonly wide: string; readonly narrow: string }) => [
  ' · ',
  h.span.attr('data-edit-ask-words', 'wide').class(styles.wide).children(words.wide),
  h.span.attr('data-edit-ask-words', 'narrow').class(styles.narrow).children(words.narrow),
]

const Model = Schema.Struct({
  lookOnly: Schema.Boolean,
  status: Schema.Literals(['idle', 'asking', 'asked', 'failed']),
  error: Schema.String,
})

const Def = Html.component({ name: 'EditAskBanner', model: Model, message: EditAskBannerMessage, events: IslandEvents })

export const EditAskBannerNoDeps = Def.make({
  init: $ => $.set({ lookOnly: false, status: 'idle', error: '' }).run(LoadLookOnly.make()),
  update: {
    Loaded: ($, { lookOnly }) => $.evolve({ lookOnly }),
    Ask: $ => ($.model.status === 'asking' || $.model.status === 'asked' ? $ : $.evolve({ status: 'asking', error: '' }).run(AskEdit.make())),
    Asked: $ => $.evolve({ status: 'asked', error: '' }),
    Failed: ($, { message }) => $.evolve({ status: 'failed', error: message }),
  },
  view: (h, model) =>
    h.div.class(styles.root).children(
      h.div
        .attr('data-part', 'view-only')
        .attr('data-edit-ask', model.lookOnly ? model.status : 'none')
        .attr('role', 'status')
        .class(styles.line)
        .children(
          h.span.class(iconMasks.eye).attr('aria-hidden', 'true'),
          h.span.class(styles.words).children('View only', ...(!model.lookOnly ? [] : meaning(h, model.status === 'asked' ? askedWords : lookOnlyWords))),
          !model.lookOnly || model.status === 'asked'
            ? []
            : Button(h, { props: { type: 'button', disabled: model.status === 'asking' }, onPress: EditAskBannerMessage.Ask() })
                .attr('data-edit-ask-action', '')
                .attr('aria-busy', model.status === 'asking' ? 'true' : undefined)
                .class(buttonClasses.secondarySm)
                .children(model.status === 'asking' ? AskToEdit.busy : AskToEdit.label),
        ),
      model.error === '' ? [] : h.p.attr('role', 'alert').attr('data-edit-ask-error', '').class(styles.error).children(model.error),
    ),
})

/** Each thread panel reads its own thread (`local`). */
export const EditAskBanner = EditAskBannerNoDeps.pipe(Component.provide([LoadLookOnly.layer, AskEdit.layer], { local: true }))

export default { component: EditAskBanner, events: IslandEvents } satisfies IslandModule
