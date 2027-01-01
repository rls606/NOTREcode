import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, IslandParams, type IslandModule } from '@notrecode/web-plugin'
import { pageUrl } from '@notrecode/web-plugin/page-url'
import { type Prefill, readPrefill } from '@notrecode/web-plugin/prefill-link'
import { Effect, Schema } from 'effect'

/**
 * The prefill card above the new-thread composer (`thread.composer.dock`), drawn only when `threads.prefillLinks` is on
 * (off by default). A link such as `?q=Fix%20the%20login&repo=~/app` fills the draft through the page's own commands
 * (`composer.type`, `composer.folder`, `composer.clone`, `composer.where`, `composer.host`), never `composer.send`, and
 * its parameters leave the address bar at once (a draft stays out of URLs). The card then says the draft came from a
 * link, so a person reads it before sending, and offers what the link only asks for: its model through the picker and
 * its mode (Ask or Auto-edit only: `readPrefill` never reads full access) as a draft for the thread the first message
 * creates. Borrowed: the Claude app's `?q=` links, which prefill and wait for the person's Send.
 */

const Content = Schema.Struct({
  filled: Schema.Array(Schema.String),
  model: Schema.String,
  mode: Schema.String,
})
type Content = typeof Content.Type

export const PrefillCardMessage = UiSchema.TaggedEnum({
  /** What the link filled, read once as the card mounts; `null` when the page has no link or is not a new thread. */
  Read: {
    content: Schema.NullOr(Content),
    fills: Schema.Array(Schema.Struct({ command: Schema.NonEmptyString, input: Schema.Record(Schema.String, Schema.String) })),
  },
  PressedModel: {},
  PressedMode: {},
  PressedUndoMode: {},
  PressedStartClean: {},
})
type PrefillCardMessage = typeof PrefillCardMessage.Type

/** A mode in the words the approval chip uses. */
const modeWord = (mode: string) => (mode === 'auto-edit' ? 'Auto-edit' : mode === 'ask' ? 'Ask' : mode)

/** What the card draws for one link and the words of each line. */
export class PrefillLines {
  /** The content for one link, or `null` for a page that has no prefill link or already shows a thread. */
  static content(prefill: Prefill | undefined, threadId: string): Content | null {
    return prefill === undefined || threadId !== '' ? null : { filled: prefill.filled, model: prefill.asked.model ?? '', mode: prefill.asked.mode ?? '' }
  }

  /** The first line: where the draft came from. Links are not signed, so it names no sender, only the link. */
  static origin(content: Content): string {
    return content.filled.length === 0 ? 'A link opened this page.' : 'This draft came from a link.'
  }

  /** The model line: what the link suggests; the picker stays the person's. */
  static model(content: Content): string {
    return content.model === '' ? '' : `Suggested model: ${content.model}.`
  }

  /** The mode line: what the link suggests with what it does, or what is in use once the person took it. */
  static mode(content: Content, modePicked: boolean): string {
    if (content.mode === '') return ''
    const mode = modeWord(content.mode)
    const effect = content.mode === 'auto-edit' ? 'edits files without asking' : 'asks before every edit'
    return modePicked ? `Using ${mode} (${effect}).` : `Suggested mode: ${mode} (${effect}).`
  }
}

export class ReadLink extends Command.Service<ReadLink>()('threads/PrefillReadLink', { args: {}, success: PrefillCardMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () =>
        Effect.sync(() => {
          const threadId = params['threadId'] ?? ''
          const prefill = readPrefill(pageUrl.of().search())
          const content = PrefillLines.content(prefill, threadId)
          // The link leaves the address bar before anything fills: a reload or a shared URL never fills twice.
          if (content !== null && prefill !== undefined) pageUrl.of().write(prefill.strip, 'replace')
          return PrefillCardMessage.Read({ content, fills: content === null || prefill === undefined ? [] : prefill.fills })
        })
    }),
  )
}

const Model = Schema.Struct({ content: Schema.NullOr(Content), modePicked: Schema.Boolean })

// No box, no icon, no filled buttons: two quiet lines of text above the box, with plain text actions (owner review
// 2027-01-02, "weird"; megacook round 2 in both seats). The lines wrap, never truncate, on a phone too.
const styles = {
  host: css.class({ display: 'contents' }),
  lines: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, paddingInline: 1.5, paddingBlockEnd: 0.75 }),
  // One row per line: the sentence takes the room and wraps, the action sits at the right edge so the actions line
  // up; a finger gets a 44 px row.
  line: css.class({
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    columnGap: 1.5,
    color: 'fg-muted',
    fontSize: 'sm',
    lineHeight: 'normal',
    phone: { minHeight: 'tap', alignItems: 'center' },
    touch: { minHeight: 'tap', alignItems: 'center' },
  }),
  // A text action: underlined so it reads as one, no box, no side padding so every row starts at the same edge; a
  // finger gets a 44 px target from an invisible layer.
  action: css.class({
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    fontFamily: 'sans',
    fontSize: 'sm',
    fontWeight: 'medium',
    lineHeight: 'normal',
    textDecoration: 'underline',
    textDecorationColor: 'border-strong',
    textUnderlineOffset: '3px',
    cursor: 'pointer',
    flexShrink: 0,
    whiteSpace: 'nowrap',
    position: 'relative',
    _hover: { textDecorationColor: 'fg' },
    '&::before': { content: '""', position: 'absolute', insetInline: '-6px', top: '50%', height: 'tap', transform: 'translateY(-50%)' },
  }),
}

const Def = Html.component({ name: 'PrefillCard', model: Model, message: PrefillCardMessage, events: IslandEvents })

export const PrefillCardNoDeps = Def.make({
  init: $ => $.set({ content: null, modePicked: false }).run(ReadLink.make({})),
  update: {
    Read: ($, { content, fills }) =>
      fills.reduce((next, fill) => next.emit(IslandEvents.RunCommand({ command: fill.command, input: fill.input })), $.evolve({ content })),
    // The choice stays the person's: the picker opens, nothing is picked for them.
    PressedModel: $ => $.evolve({}).emit(IslandEvents.RunCommand({ command: 'picker.open', input: {} })),
    // Kept as a draft for the thread the first message creates, as the composer's mode chip keeps its own pick.
    PressedMode: $ =>
      $.model.content === null || $.model.content.mode === ''
        ? $.evolve({})
        : $.evolve({ modePicked: true }).emit(IslandEvents.ThreadSettingDrafted({ key: 'approvals.mode', value: $.model.content.mode })),
    PressedUndoMode: $ => $.evolve({ modePicked: false }).emit(IslandEvents.ThreadSettingDrafted({ key: 'approvals.mode', value: null })),
    // Start clean: the draft and a taken mode go, and the lines with them; the folder and machine the link picked stay in
    // their own pickers, where the person sees and changes them.
    PressedStartClean: $ => {
      const cleared = $.evolve({ content: null, modePicked: false }).emit(IslandEvents.RunCommand({ command: 'composer.type', input: { text: '' } }))
      return $.model.modePicked ? cleared.emit(IslandEvents.ThreadSettingDrafted({ key: 'approvals.mode', value: null })) : cleared
    },
  },
  view: (h, model) => {
    const content = model.content
        const action = (key: string, label: string, message: PrefillCardMessage) =>
      h.button.key(key).attr('type', 'button').attr('data-prefill', key).class(styles.action).on('click', message).children(label)
    return h.div
      .class(styles.host)
      .attr('data-prefill', 'host')
      .children(
        content !== null &&
          h.div
            .key('card')
            .class(styles.lines)
            .attr('data-prefill', 'card')
            .attr('role', 'status')
            .children(
              h.div.class(styles.line).children(
                h.span.attr('data-prefill', 'origin').children(PrefillLines.origin(content)),
                action('start-clean', 'Start clean', PrefillCardMessage.PressedStartClean()),
              ),
              content.model !== '' &&
                h.div.key('model-line').class(styles.line).children(
                  h.span.attr('data-prefill', 'model-line').children(PrefillLines.model(content)),
                  action('model', 'Choose model', PrefillCardMessage.PressedModel()),
                ),
              content.mode !== '' &&
                h.div.key('mode-line').class(styles.line).children(
                  h.span.attr('data-prefill', 'mode-line').children(PrefillLines.mode(content, model.modePicked)),
                  model.modePicked
                    ? action('undo-mode', `Undo`, PrefillCardMessage.PressedUndoMode())
                    : action('mode', `Use ${modeWord(content.mode)}`, PrefillCardMessage.PressedMode()),
                ),
            ),
      )
  },
})

export const PrefillCard = PrefillCardNoDeps.pipe(Component.provide([ReadLink.layer], { local: true }))

export default { component: PrefillCard, events: IslandEvents } satisfies IslandModule
