import { Command, Component, Mount, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import {
  HarnessSkillSource,
  ImportableSkill,
  SkillDetail,
  SkillDiff,
  SkillHistory,
  SkillSummary,
  skillsDiff,
  skillsGet,
  skillsHistory,
  skillsImport,
  skillsImportable,
  skillsList,
  skillsRemove,
} from '../contracts.ts'
import { Effect, Layer, Schema, Stream } from 'effect'
import { classes, inlineError, phoneTargets, settingsNote } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { describeError } from '@notrecode/web-plugin/errors'
import { KernelClient } from '@notrecode/web-plugin/client'
import { PanelParts, panelClasses } from '@notrecode/web-plugin/panel'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { searchField } from '@notrecode/web-plugin/search-field'
import { closeGlyph, dialogClasses } from '@notrecode/web-plugin/dialog-chrome'

/**
 * The Skills panel (`plans/work/ui-parity.md` §4.5): the skills this installation and project offer (`skills.list`), one
 * skill's instructions (`skills.get`), the other harnesses' folders worth importing (`skills.importable` →
 * `skills.import`), and Remove (`skills.remove`) behind a confirmation. An Effect UI island (`effect-ui/island.ts`)
 * opened as the Skills panel; it reads and writes through the page's connection.
 */

/** The Skills panel's own URL state (`p.skills.q`, `.skill`): the search and the skill a link opens. */
export const skillsUrl = PanelUrl.make({ plugin: 'skills', fields: { q: Schema.String, skill: Schema.String }, defaults: { q: '', skill: '' } })

const openedByUrl = (values: typeof skillsUrl.defaults) => SkillsMessage.OpenedByUrl({ query: values.q, name: values.skill })

export const SkillsMessage = UiSchema.TaggedEnum({
  Loaded: { skills: Schema.Array(SkillSummary) },
  /** One skill's instructions: `detail.name` is the skill asked for, so an answer for another one is dropped. */
  LoadedDetail: { detail: SkillDetail },
  /** `skills.get` failed for `name`: shown only while that is still the skill the section waits on. */
  FailedDetail: { name: Schema.String, message: Schema.String },
  /** One skill's commits (`skills.history`): `history.name` is the skill asked for, so an answer for another one is dropped. */
  LoadedHistory: { history: SkillHistory },
  /** The history could not be read: shown as an unknown history with this reason, never as an empty one. */
  FailedHistory: { name: Schema.String, message: Schema.String },
  ClickedCommit: { name: Schema.String, commit: Schema.String },
  LoadedDiff: { diff: SkillDiff },
  FailedDiff: { name: Schema.String, commit: Schema.String, message: Schema.String },
  LoadedImportable: { importable: Schema.Array(ImportableSkill) },
  Imported: { skills: Schema.Array(SkillSummary) },
  Removed: { name: Schema.String, removed: Schema.Boolean },
  ClickedShow: { name: Schema.String },
  ClickedRemove: { name: Schema.String },
  /** A keystroke in the search: the list narrows, and the address bar carries the search a reload opens. */
  TypedSearch: { value: Schema.String },
  /** The address bar moved (Back or Forward): this search and this skill's instructions are what it names now. */
  OpenedByUrl: { query: Schema.String, name: Schema.String },
  /** The drawer closed (its Close, or Escape): no skill is open, and the address bar stops naming one. */
  ClosedDetail: {},
  ClickedFindImportable: {},
  ClickedImport: { source: HarnessSkillSource, name: Schema.String, replace: Schema.Boolean },
  Cancelled: {},
  Confirmed: { name: Schema.String },
  Failed: { message: Schema.String },
})

/** `skills.list`: the installed and project skills, name, description, origin and files. */
export class LoadSkills extends Command.Service<LoadSkills>()('skills-island/LoadSkills', {
  args: {},
  success: SkillsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(skillsList, {}).pipe(
          Effect.match({
            onSuccess: skills => SkillsMessage.Loaded({ skills }),
            onFailure: error => SkillsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `skills.get`: one skill's SKILL.md body, the instructions to follow; its files come from the list's row. */
export class LoadDetail extends Command.Service<LoadDetail>()('skills-island/LoadDetail', {
  args: { name: Schema.String },
  success: SkillsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ name }: { readonly name: string }) =>
        client.invoke(skillsGet, { name }).pipe(
          Effect.match({
            onSuccess: detail => SkillsMessage.LoadedDetail({ detail }),
            onFailure: error => SkillsMessage.FailedDetail({ name, message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `skills.history`: the commits that changed one skill. */
export class LoadHistory extends Command.Service<LoadHistory>()('skills-island/LoadHistory', {
  args: { name: Schema.String },
  success: SkillsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ name }: { readonly name: string }) =>
        client.invoke(skillsHistory, { name }).pipe(
          Effect.match({
            onSuccess: history => SkillsMessage.LoadedHistory({ history }),
            onFailure: error => SkillsMessage.FailedHistory({ name, message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `skills.diff`: what one commit changed in one skill. */
export class LoadDiff extends Command.Service<LoadDiff>()('skills-island/LoadDiff', {
  args: { name: Schema.String, commit: Schema.String },
  success: SkillsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ name, commit }: { readonly name: string; readonly commit: string }) =>
        client.invoke(skillsDiff, { name, commit }).pipe(
          Effect.match({
            onSuccess: diff => SkillsMessage.LoadedDiff({ diff }),
            onFailure: error => SkillsMessage.FailedDiff({ name, commit, message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `skills.importable`: the skills other harnesses keep, and whether importing one would add it, match it or differ. */
export class LoadImportable extends Command.Service<LoadImportable>()('skills-island/LoadImportable', {
  args: {},
  success: SkillsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(skillsImportable, {}).pipe(
          Effect.match({
            onSuccess: importable => SkillsMessage.LoadedImportable({ importable }),
            onFailure: error => SkillsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/**
 * `skills.import`: copy one other harness's skill into <home>/skills, or link a shared `~/.agents` one (Nix manages
 * that folder, so a copy would go stale), replacing a differing version only on the row's ask.
 */
export class ImportSkill extends Command.Service<ImportSkill>()('skills-island/ImportSkill', {
  args: { source: HarnessSkillSource, name: Schema.String, replace: Schema.Boolean },
  success: SkillsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ source, name, replace }: { readonly source: HarnessSkillSource; readonly name: string; readonly replace: boolean }) =>
        client.invoke(skillsImport, { source, names: [name], mode: source === 'agents' ? 'link' : 'copy', replace }).pipe(
          Effect.match({
            onSuccess: skills => SkillsMessage.Imported({ skills }),
            onFailure: error => SkillsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** Remove asks a person first, in the page dialog: the folder is deleted and the manager keeps no copy of it. */
export class AskRemoveSkill extends Command.Service<AskRemoveSkill>()('skills-island/AskRemoveSkill', {
  args: { name: Schema.String },
  success: SkillsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({ name }: { readonly name: string }) =>
        askPerson<typeof SkillsMessage.Type>(dialogs, {
          plugin: 'skills',
          title: 'Remove this skill?',
          body: `${name}: its folder is deleted from this installation.`,
          confirmLabel: 'Remove',
          tone: 'danger',
          yes: SkillsMessage.Confirmed({ name }),
          no: SkillsMessage.Cancelled(),
          busy: message => SkillsMessage.Failed({ message }),
        })
    }),
  )
}

/** `skills.remove`: delete one installed skill folder, confirmed first because the folder is gone afterwards. */
export class RemoveSkill extends Command.Service<RemoveSkill>()('skills-island/RemoveSkill', {
  args: { name: Schema.String },
  success: SkillsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ name }: { readonly name: string }) =>
        client.invoke(skillsRemove, { name, confirm: true }).pipe(
          Effect.match({
            onSuccess: removed => SkillsMessage.Removed({ name: removed.name, removed: removed.removed }),
            onFailure: error => SkillsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const pillBase = { paddingBlock: 0, $raw: { paddingInline: '7px' }, borderRadius: 'xs', fontSize: '2xs', fontWeight: 'medium' } as const

const pills = {
  installed: css.class(pillBase, { backgroundColor: 'accent-subtle', color: 'accent-ink' }),
  project: css.class(pillBase, { backgroundColor: 'bg-muted', color: 'fg-muted' }),
  new: css.class(pillBase, { backgroundColor: 'success-subtle', color: 'success-ink' }),
  differs: css.class(pillBase, { backgroundColor: 'warning-subtle', color: 'warning-ink' }),
  installedAlready: css.class(pillBase, { backgroundColor: 'bg-muted', color: 'fg-muted' }),
  invalid: css.class(pillBase, { backgroundColor: 'danger-subtle', color: 'danger-ink' }),
}

/** One pill per importable status: the row says what an import would add, match or differ from before its button. */
const importPills = {
  new: pills.new,
  differs: pills.differs,
  installed: pills.installedAlready,
  invalid: pills.invalid,
} satisfies Readonly<Record<ImportableSkill['status'], string>>

const styles = {
  search: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1.5 }),
  list: css.class({ margin: 0, padding: 0, borderWidth: '1px', borderStyle: 'solid', borderColor: 'border', borderRadius: 'lg', listStyle: 'none' }),
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 1.5,
    paddingBlock: 1.25,
    paddingInline: 1.75,
    flexWrap: 'wrap',
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  // Raycast's and VS Code's extension lists: one line per skill, the whole row the target that opens it.
  skillRow: css.class({ '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' } }),
  open: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.5,
    width: '100%',
    minHeight: '36px',
    paddingBlock: 0.75,
    paddingInline: 1.5,
    border: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    '&[aria-expanded="true"]': { backgroundColor: 'bg-muted' },
    phone: { minHeight: '44px', flexWrap: 'wrap', rowGap: 0.25 },
  }),
  name: css.class({ flex: 'none', fontWeight: 'medium', whiteSpace: 'nowrap' }),
  summary: css.class({
    flex: '1 1 0',
    minWidth: 0,
    color: 'fg-muted',
    fontSize: 'sm',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    phone: { flexBasis: '100%', order: 3 },
  }),
  // Linear's issue peek: a sheet over the right edge with the skill's facts and instructions, Escape or Close puts it away.
  drawer: css.class({
    position: 'fixed',
    zIndex: '30',
    top: 0,
    right: 0,
    bottom: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    boxSizing: 'border-box',
    width: 'min(480px, 100vw)',
    padding: 2,
    borderLeftWidth: '1px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'border',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    overflowY: 'auto',
  }),
  drawerHead: css.class({ display: 'flex', alignItems: 'center', gap: 1, fontSize: 'lg', fontWeight: 'semibold' }),
  drawerTitle: css.class({ flex: '1 1 auto', minWidth: 0, margin: 0, fontSize: 'lg', overflowWrap: 'anywhere' }),
  facts2: css.class({ display: 'grid', gridTemplateColumns: 'max-content minmax(0, 1fr)', columnGap: 1.5, rowGap: 0.5, margin: 0, fontSize: 'sm' }),
  factName: css.class({ color: 'fg-muted' }),
  factValue: css.class({ margin: 0, fontFamily: 'mono', fontSize: 'xs', overflowWrap: 'anywhere' }),
  rowText: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0, fontSize: 'md' }),
  head: css.class({ display: 'inline-flex', alignItems: 'center', gap: 1, fontWeight: 'medium', overflowWrap: 'anywhere' }),
  description: css.class({ color: 'fg-muted', fontSize: 'sm' }),
  facts: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere' }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1 }),
  detail: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    paddingBlock: 1.25,
    paddingInline: 1.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
  }),
  historyHead: css.class({ margin: 0, fontSize: 'md', fontWeight: 'medium' }),
  commits: css.class({ display: 'flex', flexDirection: 'column', margin: 0, padding: 0, listStyle: 'none' }),
  commit: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    gap: 1,
    width: '100%',
    textAlign: 'left',
    paddingBlock: 0.5,
    paddingInline: 0.75,
    borderRadius: 'sm',
    fontSize: 'sm',
    overflowWrap: 'anywhere',
  }),
  commitId: css.class({ fontFamily: 'mono', fontSize: 'xs', color: 'fg-muted' }),
  commitMeta: css.class({ color: 'fg-muted', fontSize: 'xs' }),
  instructions: css.class({
    margin: 0,
    padding: 1.25,
    backgroundColor: 'bg-muted',
    borderRadius: 'md',
    fontFamily: 'mono',
    fontSize: 'xs',
    lineHeight: 'code',
    maxHeight: '240px',
    overflow: 'auto',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  }),
}

const SkillsModel = Schema.Struct({
  skills: Schema.Array(SkillSummary),
  /** The search over the rows: the list it narrows, never the list itself. */
  query: Schema.String,
  /** The skill whose instructions the section asked for and still wants: `null` when it asks for none. */
  requested: Schema.NullOr(Schema.String),
  detail: Schema.NullOr(SkillDetail),
  /** The open skill's commits, `null` while they are read. */
  history: Schema.NullOr(SkillHistory),
  /** The commit whose patch is open, `null` when none is, and the patch once read. */
  commit: Schema.NullOr(Schema.String),
  diff: Schema.NullOr(SkillDiff),
  /** `null` until "Find skills to import" ran; the rows are that read's answer, kept until it runs again. */
  importable: Schema.NullOr(Schema.Array(ImportableSkill)),
  notice: Schema.String,
  error: Schema.String,
  busy: Schema.Boolean,
})

type SkillsModel = typeof SkillsModel.Type
type SkillRow = typeof SkillSummary.Type
type ImportableRow = typeof ImportableSkill.Type
type SkillDetailValue = typeof SkillDetail.Type
type SkillHistoryValue = typeof SkillHistory.Type

const SkillsDef = Html.component({ name: 'Skills', model: SkillsModel, message: SkillsMessage, events: IslandEvents })

/** Where a skill came from, in the words the row shows: an installed folder, or a folder in the project. */
const originText = (skill: SkillRow): string => (skill.origin === 'project' ? 'project' : (skill.pack ?? 'installed'))

/** What an importable row would do, named before the button that does it. */
const statusText = (row: ImportableRow): string => {
  if (row.status === 'new') return 'new'
  if (row.status === 'differs') return 'differs'
  return 'installed'
}

/** Whether a row survives the search: its name, its description, where it lives or the pack that put it there. */
const matches = (query: string, skill: SkillRow): boolean => {
  const needle = query.trim().toLowerCase()
  if (needle === '') return true
  return [skill.name, skill.description, skill.path, skill.pack ?? ''].some(field => field.toLowerCase().includes(needle))
}

const skillRowView = SkillsDef.fragment((h, model: SkillsModel, skill: SkillRow) =>
  h.li
    .attr('data-skill', skill.name)
    .class(styles.skillRow)
    .children(
      h.button
        .attr('type', 'button')
        .attr('data-skill-open', skill.name)
        .attr('aria-expanded', String(model.requested === skill.name))
        .attr('data-tip', skill.description)
        .class(styles.open)
        .on('click', () => SkillsMessage.ClickedShow({ name: skill.name }))
        .children(
          h.span.class(styles.name).children(skill.name),
          h.span
            .class(skill.origin === 'installed' ? pills.installed : pills.project)
            .attr('data-origin', skill.origin)
            .children(originText(skill)),
          h.span.class(styles.summary).children(skill.description),
        ),
    ),
)

/** What an import would add, match or differ from: the row says which before its button imports it. */
const importRowView = SkillsDef.fragment((h, model: SkillsModel, row: ImportableRow) =>
  h.li
    .attr('data-import', `${row.source}:${row.name}`)
    .class(styles.row)
    .children(
      h.div
        .class(styles.rowText)
        .children(
          h.span
            .class(styles.head)
            .children(
              row.name,
              h.span.class(styles.facts).children(row.source),
              h.span.class(importPills[row.status]).attr('data-import-status', row.status).children(statusText(row)),
            ),
          h.span.class(styles.description).children(row.description),
          h.span.class(styles.facts).children(row.reason === null ? row.path : `${row.path} — ${row.reason}`),
        ),
      h.div.class(styles.actions).children(
        Button(h, {
          // Importing cannot overwrite an installed copy, and the already-installed and invalid rows have nothing to add.
          props: { type: 'button', disabled: model.busy || row.status === 'installed' || row.status === 'invalid' },
          onPress: SkillsMessage.ClickedImport({ source: row.source, name: row.name, replace: row.status === 'differs' }),
        })
          .attr('data-import-action', 'import')
          .class(buttonClasses.secondarySm)
          .children('Import'),
      ),
    ),
)

/** The drawer takes the focus as it opens, so Escape and Tab work from the keyboard that opened it (ARIA dialog). */
export const FocusDrawer = Mount.make('SkillsFocusDrawer', { args: {} }, (element: Element) =>
  Effect.sync(() => {
    const close = element.querySelector('[data-skill-close]')
    if (close instanceof HTMLElement) close.focus()
  }),
)

/** Where the commits were read from, in the words the section shows. */
const sourceText = (source: SkillHistoryValue['source']): string =>
  source === 'checkout' ? 'Read from the checkout this skill lives in.' : "Read from the repository the skill's pack declares."

/** The commits that changed the open skill and, under the one picked, what it changed: `skills.history`, `skills.diff`. */
const historyView = SkillsDef.fragment((h, model: SkillsModel, name: string) => {
  const history = model.history
  return h.section
    .attr('data-skill-history', name)
    .attr('aria-label', 'History')
    .class(styles.detail)
    .children(
      h.h4.class(styles.historyHead).children('History'),
      ...(history === null
        ? [h.p.attr('data-skill-history-loading', '').attr('role', 'status').class(settingsNote).children('Reading the history…')]
        : history.source === 'unknown'
          ? [
              h.p
                .attr('data-skill-history-unknown', '')
                .class(settingsNote)
                .children(`History unknown. ${history.reason ?? ''}`),
            ]
          : [
              h.p.class(settingsNote).children(sourceText(history.source)),
              history.commits.length === 0
                ? h.p.attr('data-skill-history-empty', '').class(settingsNote).children('No commit has changed this skill yet.')
                : h.ul
                    .attr('data-skill-commits', '')
                    .class(styles.commits)
                    .children(
                      ...history.commits.map(commit =>
                        h.li.children(
                          Button(h, { props: { type: 'button' }, onPress: SkillsMessage.ClickedCommit({ name, commit: commit.commit }) })
                            .attr('data-skill-commit', commit.commit)
                            .attr('aria-expanded', String(model.commit === commit.commit))
                            .class(styles.commit)
                            .children(
                              h.span.class(styles.commitId).children(commit.commit.slice(0, 8)),
                              h.span.children(commit.title),
                              h.span.class(styles.commitMeta).children(`${commit.author}, ${new Date(commit.at).toISOString().slice(0, 10)}`),
                            ),
                        ),
                      ),
                    ),
              ...(model.commit === null
                ? []
                : model.diff === null
                  ? [h.p.attr('data-skill-diff-loading', '').attr('role', 'status').class(settingsNote).children('Reading the diff…')]
                  : [
                      h.pre
                        .attr('data-skill-diff', model.commit)
                        .class(styles.instructions)
                        .children(model.diff.patch === '' ? 'This commit changed none of its files.' : model.diff.patch),
                      ...(model.diff.truncated ? [h.p.class(settingsNote).children('The diff is cut: it is longer than what is shown here.')] : []),
                    ]),
            ]),
    )
})

/** One skill's drawer: what it is, where it lives, its files and the SKILL.md body, and Remove for an installed one. */
const drawerView = SkillsDef.fragment((h, model: SkillsModel, name: string, detail: SkillDetailValue | null) => {
  const row = model.skills.find(skill => skill.name === name)
  const installed = (detail?.origin ?? row?.origin) === 'installed'
  return h.aside
    .attr('data-skill-drawer', name)
    .attr('data-skill-detail', name)
    .attr('role', 'dialog')
    .attr('aria-label', name)
    .class(styles.drawer)
    .on('keydown', ({ key }) => (key === 'Escape' ? SkillsMessage.ClosedDetail() : undefined))
    .onMount(FocusDrawer({}).pipe(Mount.map(() => Component.noop)))
    .children(
      h.div.class(styles.drawerHead).children(
        h.h3.class(styles.drawerTitle).children(name),
        row === undefined ? [] : h.span.class(row.origin === 'installed' ? pills.installed : pills.project).children(originText(row)),
        Button(h, { props: { type: 'button' }, onPress: SkillsMessage.ClosedDetail() })
          .attr('data-skill-close', name)
          .attr('aria-label', 'Close')
          .class(dialogClasses.close)
          .children(closeGlyph(h)),
      ),
      detail === null
        ? h.p.attr('data-skill-loading', name).attr('role', 'status').class(settingsNote).children(`Reading ${name}…`)
        : [
            h.p.class(styles.description).children(detail.description),
            h.dl
              .class(styles.facts2)
              .children(
                h.dt.class(styles.factName).children('Folder'),
                h.dd.class(styles.factValue).children(detail.path),
                h.dt.class(styles.factName).children('Files'),
                h.dd.class(styles.factValue).children(detail.files.join(', ')),
              ),
            h.pre.class(styles.instructions).children(detail.instructions === '' ? 'Its SKILL.md has no instructions.' : detail.instructions),
            historyView(h, model, name),
          ],
      // A project skill is a file in the project: `skills.remove` leaves it, so its drawer offers no Remove.
      installed
        ? h.div.class(styles.actions).children(
            Button(h, { props: { type: 'button', disabled: model.busy }, onPress: SkillsMessage.ClickedRemove({ name }) })
              .attr('data-skill-action', 'remove')
              .class(buttonClasses.danger)
              .children('Remove'),
          )
        : [],
    )
})

export const SkillsNoDeps = SkillsDef.make({
  // A link may carry the search it narrows and the skill whose instructions it shows: `skills.get` loads with the list.
  init: $ =>
    $.set({
      skills: [],
      query: '',
      requested: null,
      detail: null,
      history: null,
      commit: null,
      diff: null,
      importable: null,
      notice: '',
      error: '',
      busy: false,
    }).run(LoadSkills.make(), skillsUrl.load(openedByUrl)),
  update: {
    Loaded: ($, { skills }) => $.evolve({ skills, busy: false, error: '' }),
    // `skills.get` answers one skill at a time: only the skill asked for last is drawn, so Back, a clear or a newer
    // Show makes an answer still in flight obsolete.
    LoadedDetail: ($, { detail }) => (detail.name === $.model.requested ? $.evolve({ detail, error: '' }).run(LoadHistory.make({ name: detail.name })) : $),
    LoadedHistory: ($, { history }) => (history.name === $.model.requested ? $.evolve({ history }) : $),
    FailedHistory: ($, { name, message }) =>
      name === $.model.requested ? $.evolve({ history: { name, source: 'unknown', commits: [], reason: `The history could not be read: ${message}` } }) : $,
    ClickedCommit: ($, { name, commit }) =>
      $.model.commit === commit ? $.evolve({ commit: null, diff: null }) : $.evolve({ commit, diff: null }).run(LoadDiff.make({ name, commit })),
    LoadedDiff: ($, { diff }) => (diff.name === $.model.requested && diff.commit === $.model.commit ? $.evolve({ diff }) : $),
    FailedDiff: ($, { name, commit, message }) => (name === $.model.requested && commit === $.model.commit ? $.evolve({ commit: null, error: message }) : $),
    FailedDetail: ($, { name, message }) => (name === $.model.requested ? $.evolve({ requested: null, error: message }) : $),
    LoadedImportable: ($, { importable }) => $.evolve({ importable, busy: false, error: '' }),
    Imported: ($, { skills }) =>
      $.evolve({ busy: false, notice: `Imported ${skills.map(skill => skill.name).join(', ')}.`, error: '' })
        .run(LoadSkills.make())
        // The imported skill's row is `installed` now, so the importable list is read again too.
        .run(LoadImportable.make()),
    Removed: ($, { name, removed }) => {
      const wasOpen = $.model.detail?.name === name || $.model.requested === name
      // The skill whose instructions were open is gone: its name leaves the address bar with it.
      return $.evolve({
        busy: false,
        notice: removed ? `Removed ${name}.` : `${name} was not there anymore.`,
        requested: wasOpen ? null : $.model.requested,
        detail: wasOpen ? null : $.model.detail,
        history: wasOpen ? null : $.model.history,
        commit: wasOpen ? null : $.model.commit,
        diff: wasOpen ? null : $.model.diff,
        error: '',
      }).run(...(wasOpen ? [skillsUrl.save({ skill: '' })] : []), LoadSkills.make())
    },
    ClickedShow: ($, { name }) => {
      // The open skill is what a link carries, so it is the address bar's along with `skills.get`.
      // The row says it is reading: the instructions it replaces go, with the failure the previous read left.
      return $.evolve({ requested: name, detail: null, history: null, commit: null, diff: null, error: '' }).run(
        skillsUrl.save({ skill: name }, 'push'),
        LoadDetail.make({ name }),
      )
    },
    /** A keystroke in the search refines the current history entry: a long search does not fill the history. */
    TypedSearch: ($, { value }) => $.evolve({ query: value }).run(skillsUrl.save({ q: value.trim() === '' ? '' : value })),
    /** The section opened, or the address bar moved (Back or Forward): the search and the open skill are the ones it names now. */
    OpenedByUrl: ($, { query, name }) => {
      // A skill the address bar no longer names is not asked for again, so its answer is obsolete without a new read.
      const next = $.evolve({ query, requested: name === '' ? null : name, detail: null, history: null, commit: null, diff: null, error: '' })
      return name === '' ? next : next.run(LoadDetail.make({ name }))
    },
    ClosedDetail: $ => $.evolve({ requested: null, detail: null, history: null, commit: null, diff: null }).run(skillsUrl.save({ skill: '' })),
    ClickedRemove: ($, { name }) => $.evolve({ notice: '' }).run(AskRemoveSkill.make({ name })),
    ClickedFindImportable: $ => $.evolve({ busy: true, notice: '', error: '' }).run(LoadImportable.make()),
    ClickedImport: ($, { source, name, replace }) => $.evolve({ busy: true, notice: '', error: '' }).run(ImportSkill.make({ source, name, replace })),
    Cancelled: $ => $.evolve({}),
    Confirmed: ($, { name }) => $.evolve({ busy: true, error: '' }).run(RemoveSkill.make({ name })),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
  },
  view: (h, model) => {
    /** The rows the search keeps: `skills` stays the list `skills.list` answered, and the search only narrows it. */
    const listed = model.skills.filter(skill => matches(model.query, skill))
    return h.section
      .attr('id', 'skills-panel')
      .attr('data-panel-page', '')
      .attr('aria-label', 'Skills')
      .attr('aria-busy', String(model.busy))
      .class(classes(panelClasses.pageLane, phoneTargets))
      .children(
        PanelParts.header(h, { title: 'Skills', count: model.skills.length === 0 ? undefined : model.skills.length }),
        model.error === '' ? h.p.attr('id', 'skills-error') : h.p.attrs({ id: 'skills-error', role: 'alert' }).class(inlineError).children(model.error),
        model.notice === '' ? [] : h.p.attr('id', 'skills-notice').attr('role', 'status').class(settingsNote).children(model.notice),
        h.div
          .attr('data-skills-search', '')
          .class(styles.search)
          .children(
            h.input
              .attr('id', 'skills-search')
              .attr('type', 'search')
              .attr('aria-label', 'Search skills')
              .attr('placeholder', 'Search skills')
              .class(searchField)
              .value(model.query)
              .on('input', ({ value }) => SkillsMessage.TypedSearch({ value })),
            Button(h, { props: { type: 'button', disabled: model.busy }, onPress: SkillsMessage.ClickedFindImportable() })
              .attr('data-action', 'find-importable')
              .class(buttonClasses.secondarySm)
              .children('Find skills to import'),
          ),
        // The other harnesses' skills show only once asked for, above the list they would join.
        model.importable === null
          ? []
          : h.div
              .attr('data-skills-import', '')
              .class(styles.detail)
              .children(
                model.importable.length === 0
                  ? h.p.attr('data-importable-empty', '').class(settingsNote).children('No skill found in Claude Code, Codex, opencode, pi or ~/.agents.')
                  : h.ul
                      .attr('data-importable-list', '')
                      .class(styles.list)
                      .children(...model.importable.map(row => importRowView(h, model, row))),
              ),
        model.skills.length === 0
          ? model.error === ''
            ? h.p.attr('data-skills-empty', '').class(settingsNote).children('No skill installed or in the project.')
            : []
          : listed.length === 0
            ? h.p.attr('data-skills-no-match', '').class(settingsNote).children(`No skill matches ${model.query.trim()}.`)
            : h.ul
                .attr('data-skill-list', '')
                .class(styles.list)
                .children(...listed.map(skill => skillRowView(h, model, skill))),
        // The drawer names the skill being read, so it never shows the previous skill's instructions meanwhile.
        model.requested === null ? [] : drawerView(h, model, model.requested, model.detail?.name === model.requested ? model.detail : null),
      )
  },
  subscriptions: () => [
    // The search and the open skill are what a link carries, so Back and Forward are that search and that skill again.
    Subscription.make('skillsUrl', skillsUrl.changes.pipe(Stream.map(openedByUrl))),
  ],
})

/** What the section tells the shell: nothing, an island's one event is its panels' (`effect-ui/island.ts`). */
export const SkillsEvents = IslandEvents

/** Skills on Effect UI: its Commands read and write through the page's connection, provided by the island. */
export const Skills = SkillsNoDeps.pipe(
  Component.provide([
    LoadSkills.layer,
    LoadDetail.layer,
    LoadHistory.layer,
    LoadDiff.layer,
    LoadImportable.layer,
    ImportSkill.layer,
    RemoveSkill.layer,
    AskRemoveSkill.layer.pipe(Layer.provide(PageDialog.layer)),
  ]),
)

export default { component: Skills, events: SkillsEvents } satisfies IslandModule
