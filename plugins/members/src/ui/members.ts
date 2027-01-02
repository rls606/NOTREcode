import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { accountsList } from '@notrecode/ai-accounts/contracts'
import {
  builtinRoles,
  Invitation,
  LentAccount,
  MemberJoin,
  Membership,
  membersAdd,
  membersInvitations,
  membersInvite,
  membersCode,
  membersJoinDecide,
  membersJoins,
  membersLend,
  membersLent,
  membersPassphrase,
  membersRemove,
  membersUninvite,
  membersUpdate,
  OperationPattern,
  Org,
  orgsCreate,
  orgsGet,
  orgsList,
  orgsProjectsAdd,
  orgsProjectsRemove,
  orgsRolesRemove,
  orgsRolesSet,
  orgsRulesList,
  orgsRulesRemove,
  orgsRulesSet,
  ProjectRule,
  Role,
  RoleName,
  RuleRole,
} from '../contracts.ts'
import { Clock, Effect, Layer, Option, Schema } from 'effect'
import { classes, inlineError, phoneTargets, settingsNote, settingsPanel } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { describeError } from '@notrecode/web-plugin/errors'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { pageCode } from '@notrecode/web-plugin/page-part'
import { QrCode, qrView } from '@notrecode/web-plugin/qr'
import { searchField } from '@notrecode/web-plugin/search-field'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { projectName, projectNames } from '@notrecode/threads/project-names'

/**
 * Settings › Members: who belongs to this installation's organizations, their role and where the member came from, the
 * one-time invitation code, and the empty state that turns membership on by creating the first organization. An empty
 * roster means two different things there, an installation with no organization and a read that was refused, so the
 * model records which one it is (`loaded`) and a refused read offers Check again instead of the create form. An Effect
 * UI island (`effect-ui/island.ts`) reading and writing `orgs.*` / `members.*` on the page's connection, with the app's
 * shared buttons; it replaces the sandboxed frame that rendered raw controls and never left "Loading…" under the served
 * page's CSP. An organization's projects, its roles with what each may call, and the invitations still open are drawn
 * here too (M47): a browser walk of Settings found them reachable only from the CLI. An owner or admin defines, changes
 * and deletes the organization's custom roles here as well (M52, VISION §6 item 8), under the rules `orgs.roles.set`
 * applies, checked before anything is sent.
 */

/**
 * One AI account as the lending picker shows it. Only an API key may be lent: a subscription's terms keep it to its
 * holder (plans/09 "Lending an account to another person"), so it is drawn with that reason and cannot be picked.
 */
const LendableAccount = Schema.Struct({ id: Schema.String, name: Schema.String, subscription: Schema.Boolean })

export const MembersMessage = UiSchema.TaggedEnum({
  Loaded: {
    enforced: Schema.Boolean,
    orgs: Schema.Array(Org),
    org: Schema.String,
    members: Schema.Array(Membership),
    roles: Schema.Array(Role),
    /** The selected organization's projects: what a project rule is offered for. */
    projects: Schema.optionalKey(Schema.Array(Schema.String)),
    /**
     * The selected organization's invitations, newest first, when the caller may read them (owners and admins). Absent
     * means the read was refused: the section then shows no invitations list rather than an empty one that would lie.
     */
    invitations: Schema.optionalKey(Schema.Array(Invitation)),
    /**
     * When the invitations were read, from the island's clock (M55): the model has none, and an invitation past its
     * expiry then is closed, since the server refuses it on accept. Sent with the invitations.
     */
    now: Schema.optionalKey(Schema.Number),
    /** Browsers waiting at an invitation link, read with the invitations; a refused read (not the installation owner) is none. */
    joins: Schema.optionalKey(Schema.Array(MemberJoin)),
  },
  /** Project rules (D70): every rule the caller may see, read on its own so the roster never waits on it. */
  RulesLoaded: { rules: Schema.Array(ProjectRule) },
  TypedRuleProject: { value: Schema.String },
  TypedRuleOrg: { value: Schema.String },
  TypedRuleRole: { value: Schema.String },
  ClickedAddRule: {},
  ClickedRemoveRule: { org: Schema.String, project: Schema.String },
  RulesChanged: {},
  SelectedOrg: { org: Schema.String },
  TypedParticipant: { value: Schema.String },
  TypedNewOrg: { value: Schema.String },
  TypedRole: { value: Schema.String },
  TypedInviteRole: { value: Schema.String },
  TypedNewProject: { value: Schema.String },
  ClickedAddProject: {},
  ClickedRemoveProject: { project: Schema.String },
  ClickedRevoke: { id: Schema.String },
  ClickedAdd: {},
  ClickedCreate: {},
  ClickedInvite: {},
  /** The invitation form (plans/instance-invites S1): the projects a friend sees, how many people, how long the link and their access last. */
  ToggledInviteProject: { project: Schema.String },
  /** The filter over a long project list, as Linear's and Raycast's pickers narrow theirs while typing. */
  TypedInviteProjectQuery: { value: Schema.String },
  PickedInviteUses: { value: Schema.String },
  PickedInviteTtl: { value: Schema.String },
  PickedAccessTtl: { value: Schema.String },
  ClickedCopyLink: {},
  ClickedCopyOneTimeCode: {},
  /** Whether the copy of the link or of the one-time code landed; the button says Copied only then. */
  Copied: { what: Schema.Literals(['link', 'one-time-code']), copied: Schema.Boolean },
  ClickedShowQr: {},
  QrReady: { qr: QrCode },
  /** The browsers waiting on an invitation link, read when the roster loads and on Check again; empty for anyone but the installation owner. */
  ClickedCheckJoins: {},
  ClickedJoin: { code: Schema.String, decision: Schema.Literals(['approve', 'deny']) },
  JoinDecided: { matchCode: Schema.String, decision: Schema.Literals(['approve', 'deny']) },
  ClickedRemove: { participant: Schema.String },
  RemoveConfirmed: { org: Schema.String, participant: Schema.String },
  Cancelled: {},
  UpdateRole: { org: Schema.String, participant: Schema.String, role: Schema.String },
  Invited: { invitation: Schema.String, code: Schema.String, link: Schema.optionalKey(Schema.String) },
  /** How the friend gets in (IF8): the installation owner approves each browser, or hands over a one-time code. */
  ClickedPassphrase: {},
  PickedPassphraseFormat: { value: Schema.String },
  PassphraseMade: { passphrase: Schema.String, joinUrl: Schema.String, expiresAt: Schema.Number, cancelled: Schema.Int },
  ClickedPrintCard: {},
  CardPrinted: { printed: Schema.Boolean },
  ClickedOneTimeCode: {},
  OneTimeCodeMade: { code: Schema.String, expiresAt: Schema.Number },
  /**
   * The AI accounts a friend's agents may run on (IF13): every account, when the accounts plugin answers, and what is lent
   * to whom. Only the installation owner reads the loans; anyone else gets no message and no section.
   */
  LendingLoaded: { accounts: Schema.optionalKey(Schema.Array(LendableAccount)), lent: Schema.optionalKey(Schema.Array(LentAccount)) },
  ToggledLent: { participant: Schema.String, account: Schema.String },
  LentChanged: { participant: Schema.String, count: Schema.Int },
  Changed: {},
  ClickedCheckAgain: {},
  TypedRoleName: { value: Schema.String },
  TypedRoleOperations: { value: Schema.String },
  /** Loads a custom role into the form: saving the same name replaces what it may call. */
  ClickedEditRole: { name: Schema.String },
  ClickedSaveRole: {},
  ClickedRemoveRole: { name: Schema.String },
  RoleSaved: { name: Schema.String },
  RoleRemoved: { name: Schema.String },
  Failed: { message: Schema.String },
})

type MembersMessage = typeof MembersMessage.Type

type LendableAccount = typeof LendableAccount.Type

const loaded = (input: {
  readonly enforced: boolean
  readonly orgs: ReadonlyArray<Org>
  readonly org: string
  readonly members: ReadonlyArray<Membership>
  readonly roles: ReadonlyArray<Role>
  readonly projects?: ReadonlyArray<string>
  readonly invitations?: ReadonlyArray<Invitation>
  readonly now?: number
}) =>
  MembersMessage.Loaded({
    ...input,
    orgs: [...input.orgs],
    members: [...input.members],
    roles: [...input.roles],
    ...(input.projects === undefined ? {} : { projects: [...input.projects] }),
    ...(input.invitations === undefined ? {} : { invitations: [...input.invitations] }),
  })

/**
 * `orgs.list`, then `orgs.get` for the selected organization (the first one when none is named), and its invitations.
 * Only owners and admins may read those, and a team's come from its roster, so a refused or skipped read is just absent:
 * the roster still loads for everyone else.
 */
export class LoadMembers extends Command.Service<LoadMembers>()('members-island/LoadMembers', {
  args: { org: Schema.String },
  success: MembersMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ org }: { readonly org: string }) =>
        client.invoke(orgsList, {}).pipe(
          Effect.flatMap(listed => {
            const selected = org !== '' ? org : (listed.orgs[0]?.id ?? '')
            if (selected === '') return Effect.succeed(loaded({ enforced: listed.enforced, orgs: listed.orgs, org: '', members: [], roles: [] }))
            const team = listed.orgs.some(found => found.id === selected && found.team !== undefined)
            const invitations = team ? Effect.succeedNone : Effect.option(client.invoke(membersInvitations, { org: selected }))
            const joins = team ? Effect.succeedNone : Effect.option(client.invoke(membersJoins, {}))
            return Effect.all([client.invoke(orgsGet, { org: selected }), invitations, joins, Clock.currentTimeMillis], { concurrency: 'unbounded' }).pipe(
              Effect.map(([detail, open, waiting, now]) =>
                loaded({
                  enforced: listed.enforced,
                  orgs: listed.orgs,
                  org: selected,
                  members: detail.members,
                  roles: detail.roles,
                  projects: detail.projects,
                  ...(Option.isSome(open) ? { invitations: open.value, now } : {}),
                  ...(Option.isSome(waiting) ? { joins: waiting.value } : {}),
                }),
              ),
            )
          }),
          Effect.match({ onSuccess: message => message, onFailure: error => MembersMessage.Failed({ message: describeError(error) }) }),
        )
    }),
  )
}

/** `orgs.create`: the first one turns membership on and makes the caller its owner. */
export class CreateOrg extends Command.Service<CreateOrg>()('members-island/CreateOrg', {
  args: { id: Schema.String },
  success: MembersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client
          .invoke(orgsCreate, { id })
          .pipe(Effect.match({ onSuccess: () => MembersMessage.Changed(), onFailure: error => MembersMessage.Failed({ message: describeError(error) }) }))
    }),
  )
}

/** `members.add`: an installation participant joins the selected organization with one role. */
class AddMember extends Command.Service<AddMember>()('members-island/AddMember', {
  args: { org: Schema.String, participant: Schema.String, role: Schema.String },
  success: MembersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ org, participant, role }: { readonly org: string; readonly participant: string; readonly role: string }) =>
        client
          .invoke(membersAdd, { org, participant, role })
          .pipe(Effect.match({ onSuccess: () => MembersMessage.Changed(), onFailure: error => MembersMessage.Failed({ message: describeError(error) }) }))
    }),
  )
}

/** `members.update`: the role a member holds in the selected organization. */
class SetMemberRole extends Command.Service<SetMemberRole>()('members-island/SetMemberRole', {
  args: { org: Schema.String, participant: Schema.String, role: Schema.String },
  success: MembersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ org, participant, role }: { readonly org: string; readonly participant: string; readonly role: string }) =>
        client
          .invoke(membersUpdate, { org, participant, role })
          .pipe(Effect.match({ onSuccess: () => MembersMessage.Changed(), onFailure: error => MembersMessage.Failed({ message: describeError(error) }) }))
    }),
  )
}

/** Asks before `members.remove`, saying what the person loses: their browsers and passkeys go with their last membership. */
export class AskRemoveMember extends Command.Service<AskRemoveMember>()('members-island/AskRemoveMember', {
  args: { org: Schema.String, participant: Schema.String },
  success: MembersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({ org, participant }: { readonly org: string; readonly participant: string }) =>
        askPerson<MembersMessage>(dialogs, {
          plugin: 'members',
          title: `Remove ${participant} from ${org}?`,
          body: `Unless ${participant} still belongs to another organization or project, every browser they signed in with is signed out, and they can no longer sign in with their passkeys.`,
          confirmLabel: 'Remove',
          tone: 'danger',
          yes: MembersMessage.RemoveConfirmed({ org, participant }),
          no: MembersMessage.Cancelled(),
          busy: message => MembersMessage.Failed({ message }),
        })
    }),
  )
}

/** `members.remove`, once the person confirmed; the member's live subscriptions end at once. */
export class RemoveMember extends Command.Service<RemoveMember>()('members-island/RemoveMember', {
  args: { org: Schema.String, participant: Schema.String },
  success: MembersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ org, participant }: { readonly org: string; readonly participant: string }) =>
        client
          .invoke(membersRemove, { org, participant, confirm: true })
          .pipe(Effect.match({ onSuccess: () => MembersMessage.Changed(), onFailure: error => MembersMessage.Failed({ message: describeError(error) }) }))
    }),
  )
}

const InviteArgs = {
  org: Schema.String,
  role: Schema.String,
  projects: Schema.Array(Schema.String),
  maxUses: Schema.Int,
  ttlMs: Schema.Int,
  accessTtlMs: Schema.NullOr(Schema.Literals([86_400_000, 604_800_000, 2_592_000_000])),
}

/**
 * `members.invite`: a code shown once and stored hashed, and with web sign-in on a browser link to it (the same code's
 * door), which a friend opens and waits at until the installation owner approves the two words it shows.
 */
export class InviteMember extends Command.Service<InviteMember>()('members-island/InviteMember', {
  args: InviteArgs,
  success: MembersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (input: Schema.Struct.Type<typeof InviteArgs>) =>
        client
          .invoke(membersInvite, {
            org: input.org,
            role: input.role,
            maxUses: input.maxUses,
            ttlMs: input.ttlMs,
            ...(input.projects.length === 0 ? {} : { projects: [...input.projects] }),
            ...(input.accessTtlMs === null ? {} : { accessTtlMs: input.accessTtlMs }),
          })
          .pipe(
            Effect.match({
              onSuccess: invited =>
                MembersMessage.Invited({
                  invitation: invited.invitation.id,
                  code: invited.code,
                  ...(invited.link === undefined ? {} : { link: invited.link }),
                }),
              onFailure: error => MembersMessage.Failed({ message: describeError(error) }),
            }),
          )
    }),
  )
}

/** `members.joinDecide`: Approve or Deny is the person's own click, by the words the waiting page shows. */
export class DecideMemberJoin extends Command.Service<DecideMemberJoin>()('members-island/DecideMemberJoin', {
  args: { code: Schema.String, decision: Schema.Literals(['approve', 'deny']) },
  success: MembersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ code, decision }: { readonly code: string; readonly decision: 'approve' | 'deny' }) =>
        client.invoke(membersJoinDecide, { code, decision }).pipe(
          Effect.match({
            onSuccess: decided => MembersMessage.JoinDecided({ matchCode: decided.join.matchCode, decision }),
            onFailure: error => MembersMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** Copy link and Copy code: the button says Copied only once the copy landed. */
export class CopyInviteText extends Command.Service<CopyInviteText>()('members-island/CopyInviteText', {
  args: { text: Schema.String, what: Schema.Literals(['link', 'one-time-code']) },
  success: MembersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ text, what }: { readonly text: string; readonly what: 'link' | 'one-time-code' }) =>
      copyText(text).pipe(Effect.map(copied => MembersMessage.Copied({ what, copied }))),
    ),
  )
}

/** The link as the kit's QR code, its encoder loaded with the first one. */
export class MakeInviteQr extends Command.Service<MakeInviteQr>()('members-island/MakeInviteQr', { args: { link: Schema.String }, success: MembersMessage }) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ link }: { readonly link: string }) =>
      pageCode(() => import('@notrecode/web-plugin/qr-encode')).pipe(Effect.map(qr => MembersMessage.QrReady({ qr: qr.encodeQr(link) }))),
    ),
  )
}

/** The passphrase formats the Members view offers: list words, or digits like a PIN (at least ten, see `PassphraseFormat`). */
const passphraseFormats = [
  { value: 'words-6', label: '6 words', format: { kind: 'words', length: 6 } },
  { value: 'words-4', label: '4 words', format: { kind: 'words', length: 4 } },
  { value: 'words-8', label: '8 words', format: { kind: 'words', length: 8 } },
  { value: 'digits-10', label: '10 digits', format: { kind: 'digits', length: 10 } },
  { value: 'digits-12', label: '12 digits', format: { kind: 'digits', length: 12 } },
] as const
const defaultPassphraseFormat = 'words-6'
const passphraseFormatOf = (value: string) => passphraseFormats.find(option => option.value === value)?.format

/**
 * `members.passphrase`: words or digits for the invitation just made, shown once. Typed at `/join` they only ask to join,
 * and a new one replaces the old and turns away the browsers still waiting on it, which the notice then counts.
 */
export class MakePassphrase extends Command.Service<MakePassphrase>()('members-island/MakePassphrase', {
  args: { invitation: Schema.String, format: Schema.String },
  success: MembersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ invitation, format }: { readonly invitation: string; readonly format: string }) =>
        client.invoke(membersPassphrase, { id: invitation, format: passphraseFormatOf(format) ?? passphraseFormats[0].format }).pipe(
          Effect.match({
            onSuccess: made =>
              MembersMessage.PassphraseMade({ passphrase: made.passphrase, joinUrl: made.joinUrl, expiresAt: made.expiresAt, cancelled: made.cancelled }),
            onFailure: error => MembersMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `members.code`: a six-character code that joins the person who types it at once, once, for fifteen minutes. */
export class MakeOneTimeCode extends Command.Service<MakeOneTimeCode>()('members-island/MakeOneTimeCode', {
  args: { invitation: Schema.String },
  success: MembersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ invitation }: { readonly invitation: string }) =>
        client.invoke(membersCode, { id: invitation }).pipe(
          Effect.match({
            onSuccess: made => MembersMessage.OneTimeCodeMade({ code: made.code, expiresAt: made.expiresAt }),
            onFailure: error => MembersMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const CardArgs = { title: Schema.String, address: Schema.String, passphrase: Schema.String, until: Schema.String, link: Schema.String }

/**
 * The printable card (IF9), like the Wi-Fi card a guest room has: the installation's name, where to go, the passphrase
 * and the QR code of the link, alone on a page the browser prints. The QR code is an image there, since a printer drops
 * the page's masks and backgrounds. `false` when the browser blocked the card's window.
 */
export class PrintInviteCard extends Command.Service<PrintInviteCard>()('members-island/PrintInviteCard', {
  args: CardArgs,
  success: MembersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed((input: Schema.Struct.Type<typeof CardArgs>) =>
      pageCode(() => import('@notrecode/web-plugin/qr-encode')).pipe(
        Effect.flatMap(qr => {
          // Digits read as digits on the card, as a PIN letter says "your PIN"; words keep the word passphrase.
          const what = /^[\d ]+$/u.test(input.passphrase) ? { noun: 'the digits', verb: 'work' } : { noun: 'the passphrase', verb: 'works' }
          const image = qr
            .encodeQr(input.link)
            .mask.replace(/^url\("/u, '')
            .replace(/"\)$/u, '')
          return Effect.sync(() => {
            const card = globalThis.open('', '_blank', 'popup,width=480,height=680')
            if (card === null) return false
            const page = card.document
            page.title = input.title
            const line = (tag: string, text: string, style: Partial<CSSStyleDeclaration>) => {
              const node = page.createElement(tag)
              node.textContent = text
              Object.assign(node.style, style)
              return node
            }
            const code = page.createElement('img')
            code.src = image
            code.alt = 'QR code of the invitation link'
            Object.assign(code.style, { width: '72mm', height: '72mm', margin: '2mm auto 4mm', display: 'block' })
            Object.assign(page.body.style, { fontFamily: 'system-ui, sans-serif', textAlign: 'center', color: '#000', padding: '10mm' })
            page.body.append(
              line('h1', input.title, { fontSize: '22pt', margin: '0 0 4mm' }),
              line('p', 'Go to', { fontSize: '13pt', margin: '0' }),
              line('p', input.address, { fontSize: '14pt', fontFamily: 'ui-monospace, monospace', margin: '1mm 0 5mm', overflowWrap: 'anywhere' }),
              line('p', `and type ${what.noun}`, { fontSize: '13pt', margin: '0' }),
              line('p', input.passphrase, { fontSize: '18pt', fontWeight: '600', margin: '1mm 0 0', lineHeight: '1.4' }),
              // The second way in reads before its code, as on a Wi-Fi card, so the code is not taken for a logo.
              line('p', 'or scan this code with a phone camera', { fontSize: '13pt', margin: '5mm 0 0' }),
              code,
              line('p', 'The person who invited you still approves you.', { fontSize: '13pt', margin: '0' }),
              line('p', `${what.noun === 'the digits' ? 'The digits' : 'The passphrase'} ${what.verb} until ${input.until}.`, {
                fontSize: '13pt',
                margin: '3mm 0 0',
              }),
            )
            card.addEventListener('afterprint', () => card.close())
            card.focus()
            card.print()
            return true
          })
        }),
        Effect.map(printed => MembersMessage.CardPrinted({ printed })),
      ),
    ),
  )
}

/**
 * `accounts.list` and `members.lent`, for the lending picker. Only the installation owner reads the loans, so a refused
 * read draws no section; without the accounts plugin the section says so instead of offering nothing to pick.
 */
export class LoadLending extends Command.Service<LoadLending>()('members-island/LoadLending', { args: {}, success: MembersMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        Effect.all([client.invoke(membersLent, {}), Effect.option(client.invoke(accountsList, {}))], { concurrency: 'unbounded' }).pipe(
          Effect.map(([lent, accounts]) =>
            MembersMessage.LendingLoaded({
              lent: [...lent],
              ...(Option.isSome(accounts)
                ? {
                    accounts: accounts.value.map(view => ({
                      id: view.account.id,
                      name: view.account.displayName,
                      subscription: view.account.kind !== 'api',
                    })),
                  }
                : {}),
            }),
          ),
          // Not the installation owner: no loans read, so no section, and nothing to report.
          Effect.orElseSucceed(() => MembersMessage.LendingLoaded({})),
        )
    }),
  )
}

/** `members.lend`: the accounts picked for one person replace what was lent before; an empty list takes every loan back. */
export class LendAccounts extends Command.Service<LendAccounts>()('members-island/LendAccounts', {
  args: { participant: Schema.String, accounts: Schema.Array(Schema.String) },
  success: MembersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ participant, accounts }: { readonly participant: string; readonly accounts: ReadonlyArray<string> }) =>
        client.invoke(membersLend, { participant, accounts: [...accounts] }).pipe(
          Effect.match({
            onSuccess: lent => MembersMessage.LentChanged({ participant, count: lent.length }),
            onFailure: error => MembersMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `members.uninvite`: the Revoke button is the confirmation; an accepted invitation is refused by the server. */
export class RevokeInvitation extends Command.Service<RevokeInvitation>()('members-island/RevokeInvitation', {
  args: { id: Schema.String },
  success: MembersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client
          .invoke(membersUninvite, { id, confirm: true })
          .pipe(Effect.match({ onSuccess: () => MembersMessage.Changed(), onFailure: error => MembersMessage.Failed({ message: describeError(error) }) }))
    }),
  )
}

/** `orgs.projects.add`: a project's threads follow this organization's members and roles from then on. */
export class AddProject extends Command.Service<AddProject>()('members-island/AddProject', {
  args: { org: Schema.String, project: Schema.String },
  success: MembersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ org, project }: { readonly org: string; readonly project: string }) =>
        client
          .invoke(orgsProjectsAdd, { org, project })
          .pipe(Effect.match({ onSuccess: () => MembersMessage.Changed(), onFailure: error => MembersMessage.Failed({ message: describeError(error) }) }))
    }),
  )
}

/** `orgs.projects.remove`: reversible, its threads fall back to the default organization. */
export class RemoveProject extends Command.Service<RemoveProject>()('members-island/RemoveProject', {
  args: { org: Schema.String, project: Schema.String },
  success: MembersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ org, project }: { readonly org: string; readonly project: string }) =>
        client
          .invoke(orgsProjectsRemove, { org, project, confirm: true })
          .pipe(Effect.match({ onSuccess: () => MembersMessage.Changed(), onFailure: error => MembersMessage.Failed({ message: describeError(error) }) }))
    }),
  )
}

/** `orgs.rules.list`: the project rules the caller may see. A refused read leaves the list empty; the roster says why. */
export class LoadRules extends Command.Service<LoadRules>()('members-island/LoadRules', { args: {}, success: MembersMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(orgsRulesList, {}).pipe(
          Effect.match({
            onSuccess: listed => MembersMessage.RulesLoaded({ rules: [...listed.rules] }),
            onFailure: () => MembersMessage.RulesLoaded({ rules: [] }),
          }),
        )
    }),
  )
}

/** `orgs.rules.set`: the Add button is the confirmation, beside the note that it applies to new threads only. */
export class AddRule extends Command.Service<AddRule>()('members-island/AddRule', {
  args: { org: Schema.String, project: Schema.String, role: RuleRole },
  success: MembersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ org, project, role }: { readonly org: string; readonly project: string; readonly role: RuleRole }) =>
        client
          .invoke(orgsRulesSet, { org, project, role, confirm: true })
          .pipe(Effect.match({ onSuccess: () => MembersMessage.RulesChanged(), onFailure: error => MembersMessage.Failed({ message: describeError(error) }) }))
    }),
  )
}

/** `orgs.rules.remove`: new threads stop being shared; threads it already shared keep their grants. */
export class RemoveRule extends Command.Service<RemoveRule>()('members-island/RemoveRule', {
  args: { org: Schema.String, project: Schema.String },
  success: MembersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ org, project }: { readonly org: string; readonly project: string }) =>
        client
          .invoke(orgsRulesRemove, { org, project, confirm: true })
          .pipe(Effect.match({ onSuccess: () => MembersMessage.RulesChanged(), onFailure: error => MembersMessage.Failed({ message: describeError(error) }) }))
    }),
  )
}

/** `orgs.roles.set`: defines a custom role, or replaces what one may call; the server refuses a non-admin. */
export class SaveRole extends Command.Service<SaveRole>()('members-island/SaveRole', {
  args: { org: Schema.String, name: Schema.String, operations: Schema.Array(Schema.String) },
  success: MembersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ org, name, operations }: { readonly org: string; readonly name: string; readonly operations: ReadonlyArray<string> }) =>
        client.invoke(orgsRolesSet, { org, name, operations: [...operations] }).pipe(
          Effect.match({
            onSuccess: role => MembersMessage.RoleSaved({ name: role.name }),
            onFailure: error => MembersMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/**
 * `orgs.roles.remove`: the Delete button is the confirmation, offered only while no member holds the role and no open
 * invitation grants it; one given or invited meanwhile makes the server refuse, and that refusal is shown as it came.
 */
export class RemoveRole extends Command.Service<RemoveRole>()('members-island/RemoveRole', {
  args: { org: Schema.String, name: Schema.String },
  success: MembersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ org, name }: { readonly org: string; readonly name: string }) =>
        client.invoke(orgsRolesRemove, { org, name, confirm: true }).pipe(
          Effect.match({
            onSuccess: () => MembersMessage.RoleRemoved({ name }),
            onFailure: error => MembersMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** What the role form holds: nothing typed yet, something `orgs.roles.set` would refuse (and why), or a role to send. */
export type RoleDraft =
  | { readonly _tag: 'Empty' }
  | { readonly _tag: 'Invalid'; readonly problem: string }
  | { readonly _tag: 'Ready'; readonly name: string; readonly operations: ReadonlyArray<string> }

const isRoleName = Schema.is(RoleName)
const isOperationPattern = Schema.is(OperationPattern)

/**
 * The role form checked against the rules `orgs.roles.set` applies (its input schema and its built-in refusal), so the
 * reader learns what is wrong while typing instead of from a refusal after Save. Patterns are split on commas, spaces
 * or new lines and deduplicated, the way someone pastes a list.
 */
const roleDraft = (input: { readonly name: string; readonly operations: string; readonly roles: ReadonlyArray<Role> }): RoleDraft => {
  const name = input.name.trim()
  const operations = [...new Set(input.operations.split(/[\s,]+/u).filter(pattern => pattern !== ''))]
  if (name === '' && input.operations.trim() === '') return { _tag: 'Empty' }
  if (!isRoleName(name)) return { _tag: 'Invalid', problem: 'A role name is 1 to 40 lowercase letters, digits or dashes, starting with a letter.' }
  const builtin = builtinRoles.some(role => role === name) || input.roles.some(role => role.builtin && role.name === name)
  if (builtin) return { _tag: 'Invalid', problem: `${name} is a built-in role and cannot be changed: pick another name.` }
  if (operations.length === 0) return { _tag: 'Invalid', problem: 'List at least one operation pattern, such as messages.list or runs.*' }
  const wrong = operations.filter(pattern => !isOperationPattern(pattern))
  if (wrong.length > 0)
    return {
      _tag: 'Invalid',
      problem: `Not an operation pattern: ${wrong.join(', ')}. Write an operation id (messages.list), a prefix (runs.*) or * for every operation.`,
    }
  return { _tag: 'Ready', name, operations }
}

const ruleRoles: ReadonlyArray<{ readonly value: RuleRole; readonly label: string }> = [
  { value: 'viewer', label: 'Can view' },
  { value: 'commenter', label: 'Can comment' },
]

const ruleRoleOf = (value: string): RuleRole => (value === 'commenter' ? 'commenter' : 'viewer')

const styles = {
  panel: css.class({ containerType: 'inline-size', minWidth: 0 }),
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }),
  field: css.class({
    fontFamily: 'sans',
    fontSize: 'md',
    minHeight: '36px',
    minWidth: 0,
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
  }),
  // A 400 px sidebar on a desktop needs the same labels and stacking as a phone.
  table: css.class({ width: '100%', borderCollapse: 'collapse', fontSize: 'sm', paneNarrow: { display: 'block' } }),
  head: css.class({ paneNarrow: { display: 'none' } }),
  body: css.class({ paneNarrow: { display: 'block' } }),
  row: css.class({
    paneNarrow: {
      display: 'grid',
      gridTemplateColumns: 'minmax(0, 1fr)',
      paddingBlock: 1,
      borderTopWidth: '1px',
      borderTopStyle: 'solid',
      borderTopColor: 'border',
    },
  }),
  label: css.class({ display: 'none', paneNarrow: { display: 'inline', color: 'fg-muted', fontSize: 'xs', marginRight: 1 } }),
  th: css.class({ color: 'fg-subtle', fontWeight: 'medium', textAlign: 'left', padding: 1 }),
  td: css.class({
    textAlign: 'left',
    padding: 1,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    overflowWrap: 'anywhere',
    paneNarrow: { display: 'block', minWidth: 0, borderTopWidth: 0, paddingBlock: 0.5 },
  }),
  /** Keep short role names whole in columns. A stacked name may use the full line. */
  word: css.class({
    textAlign: 'left',
    padding: 1,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    overflowWrap: 'break-word',
    paneNarrow: { display: 'block', minWidth: 0, borderTopWidth: 0, paddingBlock: 0.5, overflowWrap: 'anywhere' },
  }),
  form: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }),
  /** The projects a friend sees: its name, then one checkbox a project, on one wrapping line. */
  picks: css.class({
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fill, minmax(9rem, 1fr))',
    columnGap: 2,
    margin: 0,
    padding: 0,
    listStyle: 'none',
    maxHeight: '12rem',
    overflowY: 'auto',
  }),
  /** One project's row: checkbox and name, the whole row a target (44 px on a phone). */
  pick: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minHeight: '28px',
    paddingInline: 0.5,
    borderRadius: 'sm',
    fontSize: 'sm',
    color: 'fg',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-muted' },
    phone: { minHeight: 'tap' },
  }),
  /** A name wraps rather than cut: a lent account's `· subscription` is the reason it cannot be picked. */
  pickName: css.class({ minWidth: 0, overflowWrap: 'anywhere' }),
  /** An account that cannot be lent: drawn, muted, and not a target. */
  pickOff: css.class({ color: 'fg-muted', cursor: 'default', _hover: { backgroundColor: 'transparent' } }),
  /** A passphrase or a one-time code: large enough to read aloud or copy by hand. */
  secret: css.class({ fontSize: 'lg', margin: 0, paddingBlock: 1 }),
  filter: css.class({ maxWidth: '20rem' }),
  /** The link just made: tight, one block under the form. */
  result: css.class({ display: 'flex', flexDirection: 'column', gap: 1 }),
  /** The invitation just made: its head, then the ways to share it as rows between quiet rules. */
  share: css.class({ display: 'flex', flexDirection: 'column', gap: 0, minWidth: 0, '& > :first-child': { paddingBottom: 2 } }),
  /**
   * One way to share: its name, its value and its button on one row, all three rows alike. On a phone the name and the
   * button share the first line and the value takes the whole second one.
   */
  way: css.class({
    display: 'grid',
    gridTemplateColumns: '6.5rem minmax(0, 1fr) auto',
    gridTemplateAreas: '"name value actions"',
    alignItems: 'center',
    columnGap: 2,
    rowGap: 1,
    minHeight: '44px',
    paddingBlock: 1,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    phone: { gridTemplateColumns: 'minmax(0, 1fr) auto', gridTemplateAreas: '"name actions" "value value"' },
  }),
  wayName: css.class({ gridArea: 'name', fontSize: 'sm', fontWeight: 'medium', color: 'fg' }),
  wayValue: css.class({ gridArea: 'value', minWidth: 0, margin: 0 }),
  wayActions: css.class({ gridArea: 'actions', display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'flex-end', gap: 1 }),
  /** The passphrase format picker: as wide as its longest choice, not the whole row. */
  formatPick: css.class({ display: 'flex', alignItems: 'center', gap: 1 }),
  /** A one-time code said aloud: large, spaced, as wide as itself, its Copy button beside it, where and until when under them. */
  codeRow: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 2 }),
  /** Where and until when the code is typed: body text, since the person says it along with the code. */
  codeWhere: css.class({ order: 1, flexBasis: '100%', margin: 0, fontSize: 'sm', color: 'fg', overflowWrap: 'anywhere' }),
  bigCode: css.class({
    margin: 0,
    fontFamily: 'mono',
    fontSize: 'xl',
    fontWeight: 'semibold',
    letterSpacing: 'open',
    paddingInline: 2,
    paddingBlock: 1,
    backgroundColor: 'bg-muted',
    borderRadius: 'sm',
  }),
  /** The way in that skips approval, set apart from the three that keep it. */
  apart: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    marginTop: 2,
    paddingTop: 2,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
  }),
  /** What the link grants and that it is shown once, as one quiet line. */
  meta: css.class({ display: 'flex', flexWrap: 'wrap', columnGap: 2, rowGap: 0.5, margin: 0, fontSize: 'sm', color: 'fg-muted' }),
  qrRow: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 2, '& > p': { flex: '1 1 12rem', margin: 0 } }),
  /** A heading with its one action at the end of the line. */
  headRow: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1 }),
  heading: css.class({ margin: 0, fontSize: 'md', fontWeight: 'semibold', color: 'fg' }),
  /** A labelled form control: its visible name above it, as a form field (not a filter bar) reads. */
  labelled: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }),
  /** The invite's four choices as equal columns, two a row on a phone. */
  fields: css.class({ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(7.5rem, 1fr))', gap: 1 }),
  /** The one warning of the result: the link is not shown again. */
  warn: css.class({ fontWeight: 'medium', color: 'warning-ink' }),
  fieldName: css.class({ fontSize: 'sm', fontWeight: 'medium', color: 'fg' }),
  /** A long link on one line: Copy and the QR code carry the whole value. */
  oneLine: css.class({ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', overflowWrap: 'normal' }),
  /** A list a phone reads as wrapped words, not a table it would scroll sideways. */
  /** Room for a few patterns on a line; it grows to the width a phone gives it. */
  patterns: css.class({ flexGrow: 1, flexBasis: '16rem', minHeight: '44px', paddingBlock: 1, resize: 'vertical' }),
  chips: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1, margin: 0, padding: 0, listStyle: 'none' }),
  chip: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 1,
    minWidth: 0,
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    overflowWrap: 'anywhere',
  }),
  code: css.class({
    fontFamily: 'mono',
    fontSize: 'sm',
    paddingInline: 1,
    paddingBlock: 0.5,
    backgroundColor: 'bg-muted',
    borderRadius: 'sm',
    overflowWrap: 'anywhere',
  }),
} as const

const hour = 3_600_000
const day_ = 24 * hour
const week = 7 * day_

/** People: how many may join through one link (members.invite allows 1 to 10). */
const usesOptions = [1, 2, 3, 5, 10].map(uses => ({ value: String(uses), label: uses === 1 ? '1 person' : `${uses} people` }))
/** Link works for: the invitation's own life, 1 hour to 30 days (IF6). */
const ttlOptions = [
  { value: String(hour), label: '1 hour' },
  { value: String(day_), label: '1 day' },
  { value: String(week), label: '7 days' },
  { value: String(30 * day_), label: '30 days' },
]
/** Their access: how long each membership lasts, never by default (IF7). */
const accessOptions = [
  { value: 'never', label: 'Never ends' },
  { value: String(day_), label: 'Ends after 1 day' },
  { value: String(week), label: 'Ends after 7 days' },
  { value: String(30 * day_), label: 'Ends after 30 days' },
]
const labelOf = (options: ReadonlyArray<{ readonly value: string; readonly label: string }>, value: string) =>
  options.find(option => option.value === value)?.label ?? value
/** An account as the lending picker names it: a subscription says so, once, since that is why it cannot be picked. */
const lendingName = (account: { readonly name: string; readonly subscription: boolean }): string =>
  account.subscription && !/subscription/iu.test(account.name) ? `${account.name} · subscription` : account.name
/** Projects by their folder names, the way the thread list names them; a namesake grows the parents that tell it apart. */
const projectsLabel = (projects: ReadonlyArray<string>, among: ReadonlyArray<string> = projects): string => {
  const names = projectNames(among)
  return projects
    .map(project => {
      const named = names.get(project) ?? projectName(project)
      return named.suffix === '' ? named.name : `${named.name} (${named.suffix})`
    })
    .join(', ')
}
/** What a link grants, in one line, read when it is made: the form may change afterwards, the link does not. */
const grantsOf = (role: string, projects: ReadonlyArray<string>, uses: number, ttl: number, access: string) =>
  [
    projects.length === 0 ? roleLabel(role) : `${roleLabel(role)} on ${projectsLabel(projects)}`,
    labelOf(usesOptions, String(uses)),
    `link works ${labelOf(ttlOptions, String(ttl))}`,
    `access ${labelOf(accessOptions, access).toLowerCase()}`,
  ].join(' · ')
const accessTtlOf = (value: string): 86_400_000 | 604_800_000 | 2_592_000_000 | null => {
  switch (value) {
    case '86400000':
      return 86_400_000
    case '604800000':
      return 604_800_000
    case '2592000000':
      return 2_592_000_000
    default:
      return null
  }
}

const MembersModel = Schema.Struct({
  enforced: Schema.Boolean,
  orgs: Schema.Array(Org),
  org: Schema.String,
  members: Schema.Array(Membership),
  roles: Schema.Array(Role),
  participant: Schema.String,
  role: Schema.String,
  inviteRole: Schema.String,
  inviteProjects: Schema.Array(Schema.String),
  inviteProjectQuery: Schema.String,
  inviteUses: Schema.Int,
  inviteTtl: Schema.Int,
  /** Their access: 'never' or a lifetime in ms the server accepts. */
  accessTtl: Schema.String,
  newOrg: Schema.String,
  code: Schema.String,
  /** The browser link of the invitation just made: shown once, like its code. */
  link: Schema.String,
  /** What the link just made grants (role, projects, people, expiry), shown above it. */
  linkGrants: Schema.String,
  linkCopied: Schema.Boolean,
  oneTimeCodeCopied: Schema.Boolean,
  qr: Schema.NullOr(QrCode),
  qrOpen: Schema.Boolean,
  joins: Schema.Array(MemberJoin),
  notice: Schema.String,
  error: Schema.String,
  busy: Schema.Boolean,
  /** Whether a roster read has ever answered: until it has, an empty `orgs` says nothing about membership. */
  loaded: Schema.Boolean,
  projects: Schema.Array(Schema.String),
  rules: Schema.Array(ProjectRule),
  /** `undefined` while the caller may not read them: no list is drawn, so nobody reads "none open" into a refusal. */
  invitations: Schema.optional(Schema.Array(Invitation)),
  /** When `invitations` were read (the island's clock): what an invitation's expiry is compared with. */
  now: Schema.Number,
  newProject: Schema.String,
  ruleProject: Schema.String,
  ruleOrg: Schema.String,
  ruleRole: Schema.String,
  /** The role form (M52): a custom role's name and its operation patterns as typed. */
  roleName: Schema.String,
  roleOperations: Schema.String,
  /** The invitation just made: what a passphrase or a one-time code is made for. */
  invitation: Schema.String,
  /** The passphrase just made, shown once like the link, with where to type it and until when it works. */
  passphrase: Schema.String,
  joinUrl: Schema.String,
  passphraseUntil: Schema.Number,
  /** How the next passphrase is made, as a `passphraseFormats` value: six words unless the person picks another. */
  passphraseFormat: Schema.String,
  /** The one-time code just made, and when it stops working. */
  oneTimeCode: Schema.String,
  oneTimeCodeUntil: Schema.Number,
  /** Every AI account, when the accounts plugin answered; `undefined` without it. */
  accounts: Schema.optional(Schema.Array(LendableAccount)),
  /** What is lent to whom; `undefined` while the caller may not read it (anyone but the installation owner). */
  lent: Schema.optional(Schema.Array(LentAccount)),
})

type MembersModel = typeof MembersModel.Type

const MembersDef = Html.component({ name: 'Members', model: MembersModel, message: MembersMessage, events: IslandEvents })

const cellLabel = (h: Html.H<MembersMessage>, label: string) => h.span.class(styles.label).attr('data-member-label', label).children(label)

const roleNames = (roles: ReadonlyArray<Role>): ReadonlyArray<string> => roles.map(role => role.name)

/** A role name as a label reads it: sentence case (`friend` → `Friend`); the name itself stays the identifier. */
const roleLabel = (name: string) => name.charAt(0).toUpperCase() + name.slice(1)

const roleOptions = (roles: ReadonlyArray<Role>) => roles.map(role => ({ value: role.name, label: roleLabel(role.name) }))

/** The role a form picks when the model's own choice is no longer offered. */
const chosenRole = (roles: ReadonlyArray<Role>, wanted: string): string =>
  roleNames(roles).includes(wanted) ? wanted : roles.some(role => role.name === 'member') ? 'member' : (roles[0]?.name ?? 'member')

/**
 * What a role may call, in one short phrase: `*` is every operation, a handful of patterns reads as itself, and a long
 * built-in list (a viewer's every read) is counted, since the names would push a phone's table sideways.
 */
const operationsLabel = (operations: ReadonlyArray<string>): string => {
  if (operations.includes('*')) return 'Every operation'
  if (operations.length === 0) return 'No operation'
  if (operations.length <= 3) return operations.join(', ')
  return `${operations.length} operations`
}

/**
 * An invitation someone could still use at `now`: not accepted, not revoked, not past its expiry. The server refuses an
 * expired one on accept, so listing it as open (or letting it keep its role from being deleted) promised a door that no
 * longer opens (M55).
 */
const isOpen = (now: number) => (invitation: Invitation) => invitation.uses < invitation.maxUses && invitation.revokedAt === null && invitation.expiresAt > now

const day = (at: number) => new Date(at).toISOString().slice(0, 10)
/** A day as a printed card says it, with its month spelled out (1 January 1970), so nobody reads 03-04 the wrong way. */
/** The time of day a fifteen-minute code stops working, in the reader's own clock. */
const clockTime = (at: number) => new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
const dayInWords = (at: number) => new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })

/** The organization's projects: threads with one of these `project`s follow its members and roles. */
const projectsView = MembersDef.fragment((h, model: MembersModel) =>
  h.div
    .attr('data-members-projects', String(model.projects.length))
    .class(styles.section)
    .children(
      h.h3.class(styles.heading).children('Projects'),
      model.projects.length === 0
        ? h.p.class(settingsNote).children('No project yet: every thread goes to the default organization until you add one here.')
        : h.ul.class(styles.chips).children(
            ...model.projects.map(project =>
              h.li
                .key(project)
                .attr('data-members-project', project)
                .class(styles.chip)
                .children(
                  h.span.attr('data-tip', project).children(projectsLabel([project], model.projects)),
                  isTeam(model)
                    ? []
                    : Button(h, { props: { type: 'button', disabled: model.busy }, onPress: MembersMessage.ClickedRemoveProject({ project }) })
                        .attr('data-members-action', 'remove-project')
                        .attr('aria-label', `Take ${project} out of ${model.org}`)
                        .class(buttonClasses.dangerGhost)
                        .children('Remove'),
                ),
            ),
          ),
      isTeam(model)
        ? []
        : h.div.class(styles.form).children(
            h.input
              .attr('type', 'text')
              .attr('aria-label', 'New project')
              .attr('placeholder', 'Project')
              .value(model.newProject)
              .on('input', ({ value }) => MembersMessage.TypedNewProject({ value }))
              .class(styles.field),
            Button(h, { props: { type: 'button', disabled: model.busy || model.newProject.trim() === '' }, onPress: MembersMessage.ClickedAddProject() })
              .attr('data-members-action', 'add-project')
              .class(buttonClasses.secondarySm)
              .children('Add project'),
          ),
    ),
)

/**
 * Whether the caller manages this organization: only owners and admins may read its invitations, so a read that answered
 * says so without another call. A team's roles follow its roster, never this section.
 */
const managesRoles = (model: MembersModel) => model.invitations !== undefined && !isTeam(model)

/** How many members hold a role: a held role cannot be deleted, and the Delete button says who must change first. */
const holders = (model: MembersModel, role: string) => model.members.filter(member => member.role === role).length

/**
 * Why Delete is off for a custom role, or `undefined` while it may go: a member holds it, or an open invitation promises
 * it (`orgs.roles.remove` refuses both, M52 review). The open invitations are the ones the list below draws, so the tip
 * points at a row the reader can revoke.
 */
const keepsRole = (model: MembersModel, role: string): string | undefined => {
  const held = holders(model, role)
  if (held > 0) return `${held} ${held === 1 ? 'member holds' : 'members hold'} ${role}: give them another role first.`
  const promised = (model.invitations ?? []).filter(invitation => invitation.role === role && isOpen(model.now)(invitation))
  const [first] = promised
  if (first === undefined) return undefined
  return promised.length === 1
    ? `An open invitation made by ${first.createdBy} grants ${role}: revoke it under Open invitations first.`
    : `${promised.length} open invitations grant ${role}: revoke them under Open invitations first.`
}

/** Edit and Delete for a custom role, for an owner or admin; Delete waits until nobody holds it and no invitation promises it. */
const roleActions = MembersDef.fragment((h, model: MembersModel, role: Role) => {
  const kept = keepsRole(model, role.name)
  const remove = Button(h, {
    props: { type: 'button', disabled: model.busy || kept !== undefined },
    onPress: MembersMessage.ClickedRemoveRole({ name: role.name }),
  })
    .attr('data-members-action', 'remove-role')
    .attr('aria-label', `Delete role ${role.name}`)
    .class(buttonClasses.dangerGhost)
    .children('Delete')
  return h.div.class(styles.form).children(
    Button(h, { props: { type: 'button', disabled: model.busy }, onPress: MembersMessage.ClickedEditRole({ name: role.name }) })
      .attr('data-members-action', 'edit-role')
      .attr('aria-label', `Edit role ${role.name}`)
      .class(buttonClasses.secondarySm)
      .children('Edit'),
    kept === undefined ? remove : remove.attr('data-tip', kept),
  )
})

/**
 * What Save does to a custom role that already exists under the typed name: it replaces what the role may call, for
 * every member who holds it. `orgs.roles.set` defines or replaces alike, so a name typed for a new role that happens to
 * be taken changed the rights of the people holding the old one without a word (M52 review); the form says so first.
 */
const replacesLine = (model: MembersModel, draft: RoleDraft): string | undefined => {
  if (draft._tag !== 'Ready') return undefined
  const existing = model.roles.find(role => !role.builtin && role.name === draft.name)
  if (existing === undefined) return undefined
  const held = holders(model, existing.name)
  const who = held === 0 ? 'nobody holds it yet' : `${held} ${held === 1 ? 'member holds' : 'members hold'} it`
  return `${existing.name} already exists (${operationsLabel(existing.operations)}; ${who}): Save replaces what it may call.`
}

/**
 * The role form: a name and the operations it may call, checked as typed against what `orgs.roles.set` would refuse.
 * Saving an existing custom role's name replaces its operations, which is how Edit changes one, and the form says so.
 */
const roleForm = MembersDef.fragment((h, model: MembersModel) => {
  const draft = roleDraft({ name: model.roleName, operations: model.roleOperations, roles: model.roles })
  const replaces = replacesLine(model, draft)
  return h.div
    .attr('data-members-role-form', '')
    .class(styles.section)
    .children(
      h.p.class(settingsNote).children('A custom role: a name and the operations its members may call, one pattern per line or separated by commas.'),
      h.div.class(styles.form).children(
        h.input
          .attr('type', 'text')
          .attr('aria-label', 'Role name')
          .attr('placeholder', 'Role name')
          .attr('aria-describedby', 'members-role-problem members-role-replaces')
          .value(model.roleName)
          .on('input', ({ value }) => MembersMessage.TypedRoleName({ value }))
          .class(styles.field),
        h.textarea
          .attr('aria-label', 'Allowed operations')
          .attr('placeholder', 'messages.list, runs.*')
          .attr('rows', '2')
          .attr('aria-describedby', 'members-role-problem members-role-replaces')
          .value(model.roleOperations)
          .on('input', ({ value }) => MembersMessage.TypedRoleOperations({ value }))
          .class(classes(styles.field, styles.patterns)),
        Button(h, { props: { type: 'button', disabled: model.busy || draft._tag !== 'Ready' }, onPress: MembersMessage.ClickedSaveRole() })
          .attr('data-members-action', 'save-role')
          .class(buttonClasses.primarySm)
          .children('Save role'),
      ),
      draft._tag === 'Invalid' ? h.p.attr('id', 'members-role-problem').class(inlineError).children(draft.problem) : [],
      replaces === undefined ? [] : h.p.attr('id', 'members-role-replaces').class(settingsNote).children(replaces),
    )
})

/** The roles a member can hold here: built in or this organization's own, and what each may call on shared threads. */
const rolesView = MembersDef.fragment((h, model: MembersModel) =>
  h.div
    .attr('data-members-roles', String(model.roles.length))
    .class(styles.section)
    .children(
      h.h3.class(styles.heading).children('Roles'),
      h.table.class(styles.table).children(
        h.thead
          .class(styles.head)
          .children(
            h.tr.children(
              h.th.class(styles.th).children('Role'),
              h.th.class(styles.th).children('Kind'),
              h.th.class(styles.th).children('May call'),
              managesRoles(model) ? h.th.children() : [],
            ),
          ),
        h.tbody.class(styles.body).children(
          ...model.roles.map(role =>
            h.tr
              .class(styles.row)
              .key(role.name)
              .attr('data-members-role', role.name)
              .children(
                h.td.class(styles.word).children(role.name),
                h.td.class(styles.word).children(cellLabel(h, 'Kind'), role.builtin ? 'Built-in' : 'Custom'),
                h.td.class(styles.td).children(cellLabel(h, 'May call'), operationsLabel(role.operations)),
                managesRoles(model) ? h.td.class(styles.td).children(role.builtin ? [] : roleActions(h, model, role)) : [],
              ),
          ),
        ),
      ),
      managesRoles(model) ? roleForm(h, model) : [],
    ),
)

/** Invitations nobody used yet, without their codes (the server keeps only a hash); Revoke closes one. */
const invitationsView = MembersDef.fragment((h, model: MembersModel, invitations: ReadonlyArray<Invitation>) => {
  const open = invitations.filter(isOpen(model.now))
  return h.div
    .attr('data-members-invitations', String(open.length))
    .class(styles.section)
    .children(
      h.h3.class(styles.heading).children('Open invitations'),
      open.length === 0
        ? h.p.class(settingsNote).children('No open invitation.')
        : h.table.class(styles.table).children(
            h.thead
              .class(styles.head)
              .children(
                h.tr.children(
                  h.th.class(styles.th).children('Role'),
                  h.th.class(styles.th).children('Made by'),
                  h.th.class(styles.th).children('Expires'),
                  h.th.children(),
                ),
              ),
            h.tbody.class(styles.body).children(
              ...open.map(invitation =>
                h.tr
                  .class(styles.row)
                  .key(invitation.id)
                  .attr('data-members-invitation', invitation.id)
                  .children(
                    h.td
                      .class(styles.td)
                      .children(
                        invitation.projects.length === 0 ? roleLabel(invitation.role) : `${roleLabel(invitation.role)} · ${projectsLabel(invitation.projects)}`,
                      ),
                    h.td.class(styles.td).children(cellLabel(h, 'Made by'), invitation.createdBy),
                    h.td.class(styles.td).children(cellLabel(h, 'Expires'), day(invitation.expiresAt)),
                    h.td.class(styles.td).children(
                      Button(h, { props: { type: 'button', disabled: model.busy }, onPress: MembersMessage.ClickedRevoke({ id: invitation.id }) })
                        .attr('data-members-action', 'revoke-invitation')
                        .attr('aria-label', `Revoke the ${invitation.role} invitation made by ${invitation.createdBy}`)
                        .class(buttonClasses.danger)
                        .children('Revoke'),
                    ),
                  ),
              ),
            ),
          ),
    )
})

/** The empty state: membership is off until the first organization exists, so the one action names that. */
const emptyView = MembersDef.fragment((h, model: MembersModel) =>
  h.div
    .attr('data-members-empty', '')
    .class(styles.section)
    .children(
      h.p.class(settingsNote).children('No organization yet: membership is off, so everyone may do everything.'),
      h.p.class(settingsNote).children('Create one to share threads with people, devices and peers, and to give each a role.'),
      createForm(h, model),
    ),
)

/**
 * The first organization's form. A team's organization (M39) never turns membership on, so a home that only joined
 * teams still offers it below them.
 */
const createForm = MembersDef.fragment((h, model: MembersModel) =>
  h.div.class(styles.form).children(
    h.input
      .attr('type', 'text')
      .attr('aria-label', 'New organization id')
      .attr('placeholder', 'New organization id')
      .value(model.newOrg)
      .on('input', ({ value }) => MembersMessage.TypedNewOrg({ value }))
      .class(styles.field),
    Button(h, { props: { type: 'button', disabled: model.busy || model.newOrg.trim() === '' }, onPress: MembersMessage.ClickedCreate() })
      .attr('data-members-action', 'create-organization')
      .class(buttonClasses.primarySm)
      .children('Create organization'),
  ),
)

/** A team's organization (M39, D104): its members follow the signed roster, so the section shows them and edits nothing. */
const isTeam = (model: MembersModel) => model.orgs.some(org => org.id === model.org && org.team !== undefined)

/** How an organization reads in the picker: a team says so, since its members are the roster's, not this section's. */
const orgLabel = (org: Org) => (org.team === undefined ? org.id : `${org.name === '' ? org.id : org.name} · team`)

/** The members island's pure readings: the role form's check and the labels its tables and pickers show. */
export class MembersView {
  static readonly roleDraft = roleDraft
  static readonly operationsLabel = operationsLabel
  static readonly orgLabel = orgLabel
}

/** A read that never answered: nothing here can say whether membership is on, so the one action asks it again. */
const checkAgain = MembersDef.fragment(h =>
  Button(h, { props: { type: 'button' }, onPress: MembersMessage.ClickedCheckAgain() })
    .attr('data-members-action', 'check-again')
    .class(buttonClasses.secondarySm)
    .children('Check again'),
)

/** One member: their name and id, their role as a select, where they came from, and Remove (asks first). */
const memberRow = MembersDef.fragment((h, model: MembersModel, member: Membership) =>
  h.tr
    .class(styles.row)
    .key(member.participant)
    .attr('data-member', member.participant)
    .children(
      h.td.class(styles.td).children(member.name === null ? member.participant : `${member.name} (${member.participant})`),
      h.td.class(styles.td).children(
        cellLabel(h, 'Role'),
        isTeam(model)
          ? member.role
          : SelectField(h, {
              key: `role-${member.participant}`,
              props: { id: `member-role-${member.participant}`, label: `Role of ${member.participant}`, value: member.role, options: roleOptions(model.roles) },
              onEmit: ({ value }) => MembersMessage.UpdateRole({ org: model.org, participant: member.participant, role: value }),
            }),
      ),
      h.td.class(styles.td).children(cellLabel(h, 'Source'), member.source),
      h.td.class(styles.td).children(
        isTeam(model)
          ? []
          : Button(h, { props: { type: 'button', disabled: model.busy }, onPress: MembersMessage.ClickedRemove({ participant: member.participant }) })
              .attr('data-members-action', 'remove')
              .attr('aria-label', `Remove ${member.participant}`)
              .class(buttonClasses.danger)
              .children('Remove'),
      ),
    ),
)

/** The team a new rule shares with: the model's pick while it still exists, else the first organization. */
const chosenRuleOrg = (model: MembersModel) => (model.orgs.some(org => org.id === model.ruleOrg) ? model.ruleOrg : (model.orgs[0]?.id ?? ''))

const orgName = (model: MembersModel, id: string) => model.orgs.find(org => org.id === id)?.name ?? id

/**
 * Project rules (multiplayer D70, D71): "share every new thread of this project with that team", as viewer or commenter.
 * Only an owner or admin of the project's organization may add or remove one; the server says so when someone else tries.
 */
const rulesView = MembersDef.fragment((h, model: MembersModel) =>
  h.div
    .attr('data-members-rules', String(model.rules.length))
    .class(styles.section)
    .children(
      h.h3.class(styles.heading).children('Project rules'),
      h.p.class(settingsNote).children('Share every new thread of a project with a team. Applies to new threads only.'),
      model.rules.length === 0
        ? h.p.attr('data-members-rules-empty', '').class(settingsNote).children('No rules: new threads stay with their organization.')
        : h.table.class(styles.table).children(
            h.thead
              .class(styles.head)
              .children(
                h.tr.children(
                  h.th.class(styles.th).children('Project'),
                  h.th.class(styles.th).children('Shared with'),
                  h.th.class(styles.th).children('As'),
                  h.th.children(),
                ),
              ),
            h.tbody.class(styles.body).children(
              ...model.rules.map(rule =>
                h.tr
                  .class(styles.row)
                  .key(`${rule.org}:${rule.project}`)
                  .attr('data-members-rule', `${rule.org}:${rule.project}`)
                  .children(
                    h.td.class(styles.td).children(rule.project),
                    h.td.class(styles.td).children(cellLabel(h, 'Shared with'), orgName(model, rule.org)),
                    h.td.class(styles.td).children(cellLabel(h, 'As'), rule.role === 'commenter' ? 'Can comment' : 'Can view'),
                    h.td.class(styles.td).children(
                      Button(h, {
                        props: { type: 'button', disabled: model.busy },
                        onPress: MembersMessage.ClickedRemoveRule({ org: rule.org, project: rule.project }),
                      })
                        .attr('data-members-action', 'remove-rule')
                        .attr('aria-label', `Stop sharing new threads of ${rule.project} with ${orgName(model, rule.org)}`)
                        .class(buttonClasses.danger)
                        .children('Remove'),
                    ),
                  ),
              ),
            ),
          ),
      h.div.class(styles.form).children(
        h.input
          .attr('type', 'text')
          .attr('aria-label', 'Project')
          .attr('placeholder', 'Project')
          .attr('list', 'members-rule-projects')
          .value(model.ruleProject)
          .on('input', ({ value }) => MembersMessage.TypedRuleProject({ value }))
          .class(styles.field),
        h.datalist.attr('id', 'members-rule-projects').children(...model.projects.map(project => h.option.key(project).attr('value', project))),
        SelectField(h, {
          key: 'rule-org',
          props: {
            id: 'members-rule-org',
            label: 'Team',
            value: chosenRuleOrg(model),
            options: model.orgs.map(org => ({ value: org.id, label: org.name === '' ? org.id : org.name })),
          },
          onEmit: ({ value }) => MembersMessage.TypedRuleOrg({ value }),
        }),
        SelectField(h, {
          key: 'rule-role',
          props: { id: 'members-rule-role', label: 'Rule role', value: ruleRoleOf(model.ruleRole), options: [...ruleRoles] },
          onEmit: ({ value }) => MembersMessage.TypedRuleRole({ value }),
        }),
        Button(h, { props: { type: 'button', disabled: model.busy || model.ruleProject.trim() === '' }, onPress: MembersMessage.ClickedAddRule() })
          .attr('data-members-action', 'add-rule')
          .class(buttonClasses.secondarySm)
          .children('Add rule'),
      ),
    ),
)

/** An organization exists: pick one, add a participant, invite, and manage the roster. */
const orgView = MembersDef.fragment((h, model: MembersModel) =>
  h.div
    .attr('data-members-org', model.org)
    .class(styles.section)
    .children(
      h.label.class(styles.form).children(
        h.span.class(settingsNote).children('Organization'),
        SelectField(h, {
          key: 'org',
          props: { id: 'members-org', label: 'Organization', value: model.org, options: model.orgs.map(org => ({ value: org.id, label: orgLabel(org) })) },
          onEmit: ({ value }) => MembersMessage.SelectedOrg({ org: value }),
        }),
      ),
      h.table
        .class(styles.table)
        .children(
          h.thead
            .class(styles.head)
            .children(
              h.tr.children(
                h.th.class(styles.th).children('Participant'),
                h.th.class(styles.th).children('Role'),
                h.th.class(styles.th).children('Source'),
                h.th.children(),
              ),
            ),
          h.tbody.class(styles.body).children(...model.members.map(member => memberRow(h, model, member))),
        ),
      isTeam(model)
        ? h.p
            .attr('data-members-team-note', '')
            .class(settingsNote)
            .children("A team: its members follow the team's signed roster. Invite, promote or remove them in the Team panel or with notre team.")
        : orgForms(h, model),
      model.invitations === undefined ? [] : invitationsView(h, model, model.invitations),
      lendingView(h, model),
      projectsView(h, model),
      rolesView(h, model),
      rulesView(h, model),
      model.enforced ? [] : createForm(h, model),
    ),
)

/** Add a participant and create an invitation: an organization people made, never a team's. */
const orgForms = MembersDef.fragment((h, model: MembersModel) => [
  h.div.class(styles.form).children(
    h.input
      .attr('type', 'text')
      .attr('aria-label', 'Participant id')
      .attr('placeholder', 'Participant id')
      .value(model.participant)
      .on('input', ({ value }) => MembersMessage.TypedParticipant({ value }))
      .class(styles.field),
    SelectField(h, {
      key: 'role',
      props: { id: 'members-role', label: 'Role', value: chosenRole(model.roles, model.role), options: roleOptions(model.roles) },
      onEmit: ({ value }) => MembersMessage.TypedRole({ value }),
    }),
    Button(h, { props: { type: 'button', disabled: model.busy || model.participant.trim() === '' }, onPress: MembersMessage.ClickedAdd() })
      .attr('data-members-action', 'add')
      .class(buttonClasses.primarySm)
      .children('Add'),
  ),
  inviteForm(h, model),
])

/**
 * Invite a friend (plans/instance-invites S1, IF4–IF7): the role, the projects they see, how many people, how long the link
 * works and how long their access lasts; then the link shown once with Copy and its QR code, and the browsers waiting at
 * it. Borrowed from Discord's invite dialog (expire after, max uses, copy), Tailscale's share (link with its QR code) and
 * the Wi-Fi sharing sheet of iOS and Android (a code a phone scans).
 */
const inviteForm = MembersDef.fragment((h, model: MembersModel) => {
  const role = chosenRole(model.roles, model.inviteRole)
  const needsProject = role === 'friend' && model.inviteProjects.length === 0
  const createRow = h.div.class(styles.form).children(
    Button(h, { props: { type: 'button', disabled: model.busy || needsProject }, onPress: MembersMessage.ClickedInvite() })
      .attr('data-members-action', 'invite')
      .class(buttonClasses.primarySm)
      .children('Create invitation'),
    needsProject ? h.span.class(settingsNote).children('Pick at least one project for a friend.') : [],
  )
  return h.div
    .attr('data-members-invite', '')
    .class(styles.section)
    .children(
      h.h3.class(styles.heading).children('Invite a friend'),
      h.p
        .class(settingsNote)
        .children('They join as their own person and see only the projects you pick. You approve each one by the two words their page shows.'),
      h.div.class(styles.fields).children(
        h.div.class(styles.labelled).children(
          h.span.class(styles.fieldName).children('Invited role'),
          SelectField(h, {
            key: 'invite-role',
            props: { id: 'members-invite-role', label: 'Invited role', value: role, options: roleOptions(model.roles), wide: true },
            onEmit: ({ value }) => MembersMessage.TypedInviteRole({ value }),
          }),
        ),
        h.div.class(styles.labelled).children(
          h.span.class(styles.fieldName).children('People'),
          SelectField(h, {
            key: 'invite-uses',
            props: { id: 'members-invite-uses', label: 'People', value: String(model.inviteUses), options: usesOptions, wide: true },
            onEmit: ({ value }) => MembersMessage.PickedInviteUses({ value }),
          }),
        ),
        h.div.class(styles.labelled).children(
          h.span.class(styles.fieldName).children('Link works for'),
          SelectField(h, {
            key: 'invite-ttl',
            props: { id: 'members-invite-ttl', label: 'Link works for', value: String(model.inviteTtl), options: ttlOptions, wide: true },
            onEmit: ({ value }) => MembersMessage.PickedInviteTtl({ value }),
          }),
        ),
        h.div.class(styles.labelled).children(
          h.span.class(styles.fieldName).children('Their access'),
          SelectField(h, {
            key: 'invite-access',
            props: { id: 'members-invite-access', label: 'Their access', value: model.accessTtl, options: accessOptions, wide: true },
            onEmit: ({ value }) => MembersMessage.PickedAccessTtl({ value }),
          }),
        ),
      ),
      projectPicks(h, model),
      // Before a link exists its button ends the form; once made, Create another sits in the share block's head.
      model.link === '' ? createRow : [],
      inviteResult(h, model),
      joinsView(h, model),
    )
})

/** A filter shows above the projects once there are more than fit a glance. */
const projectFilterFrom = 7

/**
 * The projects a friend sees, as Linear's project picker and Raycast's list draw a multi-pick: one compact row a project
 * (checkbox and name) in as many columns as fit, the picked count beside the name, and a filter once the list is long.
 */
const projectPicks = MembersDef.fragment((h, model: MembersModel) => {
  const query = model.inviteProjectQuery.trim().toLowerCase()
  const shown = query === '' ? model.projects : model.projects.filter(project => project.toLowerCase().includes(query))
  return h.div
    .attr('role', 'group')
    .attr('aria-label', 'Projects they see')
    .class(styles.labelled)
    .children(
      h.span
        .class(styles.fieldName)
        .children(model.inviteProjects.length === 0 ? 'Projects they see' : `Projects they see · ${model.inviteProjects.length} picked`),
      model.projects.length === 0
        ? h.span.class(settingsNote).children('None yet: add one under Projects.')
        : [
            ...(model.projects.length < projectFilterFrom
              ? []
              : [
                  h.input
                    .attr('type', 'search')
                    .attr('aria-label', 'Filter projects')
                    .attr('placeholder', 'Filter projects')
                    .attr('data-members-invite-filter', '')
                    .value(model.inviteProjectQuery)
                    .on('input', ({ value }) => MembersMessage.TypedInviteProjectQuery({ value }))
                    .class(classes(searchField, styles.filter)),
                ]),
            shown.length === 0
              ? h.p.class(settingsNote).children(`No project matches “${model.inviteProjectQuery.trim()}”.`)
              : h.ul.class(styles.picks).children(
                  ...shown.map(project =>
                    h.li.key(project).children(
                      h.label
                        .class(styles.pick)
                        .attr('data-tip', project)
                        .children(
                          h.input
                            .attr('type', 'checkbox')
                            .attr('data-members-invite-project', project)
                            .checked(model.inviteProjects.includes(project))
                            .on('change', () => MembersMessage.ToggledInviteProject({ project })),
                          h.span.class(styles.pickName).children(projectsLabel([project], model.projects)),
                        ),
                    ),
                  ),
                ),
          ],
    )
})

/**
 * The invitation just made, as one block, the way Slack's, Notion's and Discord's share sheets hand a link over: what it
 * grants and that it is shown once, then three equal ways to give it, one row each with its name, its value and its
 * button: the link with Copy, its QR code, and a passphrase typed at the join page or printed on a card. All three still
 * ask for your approval. Under them, apart, the one way that skips it: a one-time code said aloud in person, as Signal
 * and WhatsApp link a device.
 */
const inviteResult = MembersDef.fragment((h, model: MembersModel) => {
  if (model.link === '') return model.code === '' ? [] : h.p.attr('data-members-code', model.code).class(styles.code).children(`Shown once: ${model.code}`)
  return h.div
    .attr('data-members-link', '')
    .class(styles.share)
    .children(
      h.div.class(styles.result).children(
        h.div.class(styles.headRow).children(
          h.h4.class(styles.heading).children('Share the invitation'),
          Button(h, { props: { type: 'button', disabled: model.busy }, onPress: MembersMessage.ClickedInvite() })
            .attr('data-members-action', 'invite')
            .class(buttonClasses.secondarySm)
            .children('Create another'),
        ),
        h.p
          .class(styles.meta)
          .children(
            model.linkGrants === '' ? [] : h.span.attr('data-members-grants', '').children(model.linkGrants),
            h.span.attr('data-members-once', '').class(styles.warn).children('Shown once: copy it now.'),
          ),
      ),
      h.div
        .attr('data-members-way', 'link')
        .class(styles.way)
        .children(
          h.span.class(styles.wayName).children('Link'),
          h.p
            .attr('data-members-code', model.code)
            .attr('data-tip', model.link)
            .class(classes(styles.code, styles.oneLine, styles.wayValue))
            .children(model.link),
          h.div.class(styles.wayActions).children(
            Button(h, { props: { type: 'button' }, onPress: MembersMessage.ClickedCopyLink() })
              .attr('data-members-action', 'copy-link')
              .class(buttonClasses.primarySm)
              .children(model.linkCopied ? 'Copied' : 'Copy link'),
          ),
        ),
      h.div
        .attr('data-members-way', 'qr')
        .class(styles.way)
        .children(
          h.span.class(styles.wayName).children('QR code'),
          h.p.class(classes(settingsNote, styles.wayValue)).children('Your friend scans it with a phone camera.'),
          h.div.class(styles.wayActions).children(
            Button(h, { props: { type: 'button' }, onPress: MembersMessage.ClickedShowQr() })
              .attr('data-members-action', 'show-qr')
              .attr('aria-expanded', String(model.qrOpen))
              .class(buttonClasses.secondarySm)
              .children(model.qrOpen ? 'Hide QR code' : 'Show QR code'),
          ),
        ),
      model.qrOpen && model.qr !== null
        ? h.div
            .class(styles.qrRow)
            .children(
              qrView(h, { code: model.qr, label: 'QR code of the invitation link' }).attr('data-members-qr', ''),
              h.p.class(settingsNote).children(`Without a browser: notre members accept ${model.code}`),
            )
        : [],
      model.invitation === '' ? [] : passphraseWay(h, model),
      model.invitation === '' ? [] : oneTimeCodeView(h, model),
    )
})

/** Where a passphrase or a code is typed: `/join` on the link's own address. */
const joinPageOf = (model: MembersModel): string => {
  if (model.joinUrl !== '') return model.joinUrl
  return URL.canParse(model.link) ? `${new URL(model.link).origin}/join` : '/join'
}

/** What the picked format means for the person typing it and for a guesser, in one line. */
const passphraseNote = (model: MembersModel): string => {
  const format = passphraseFormatOf(model.passphraseFormat) ?? passphraseFormats[0].format
  const at = joinPageOf(model)
  if (format.kind === 'digits')
    return `${format.length} digits your friend types at ${at}, like a PIN: quick on a phone, and never fewer than ten because digits are easier to guess than words.`
  return format.length < 6
    ? `${format.length} words your friend types at ${at}: quicker to type, easier to guess.`
    : `${format.length} words your friend types at ${at}: easy to say aloud, hard to guess.`
}

/**
 * The third way (IF9): words or digits made on request, typed at `/join` or printed on a card like the Wi-Fi card of a
 * guest room; they only ask to join, so you still approve the two words their page shows. Before one is made, the
 * person picks its format, and the note says what that format means.
 */
const passphraseWay = MembersDef.fragment((h, model: MembersModel) =>
  h.div
    .attr('data-members-way', 'passphrase')
    .attr('data-members-passphrase', model.passphrase === '' ? 'none' : 'shown')
    .class(styles.way)
    .children(
      h.span.class(styles.wayName).children('Passphrase'),
      model.passphrase === ''
        ? h.p.attr('data-members-passphrase-note', model.passphraseFormat).class(classes(settingsNote, styles.wayValue)).children(passphraseNote(model))
        : h.div
            .class(classes(styles.result, styles.wayValue))
            .children(
              h.p.class(classes(styles.code, styles.secret)).children(model.passphrase),
              h.p
                .class(styles.meta)
                .children(
                  h.span.children(`Type it at ${joinPageOf(model)} · works until ${day(model.passphraseUntil)}`),
                  h.span.class(styles.warn).children('Shown once: print or write it down now.'),
                ),
            ),
      h.div.class(styles.wayActions).children(
        model.passphrase === ''
          ? h.div.class(styles.formatPick).children(
              SelectField(h, {
                key: 'passphrase-format',
                props: {
                  id: 'members-passphrase-format',
                  label: 'Passphrase format',
                  value: model.passphraseFormat,
                  options: passphraseFormats.map(({ value, label }) => ({ value, label })),
                },
                onEmit: ({ value }) => MembersMessage.PickedPassphraseFormat({ value }),
              }),
            )
          : [],
        Button(h, { props: { type: 'button', disabled: model.busy }, onPress: MembersMessage.ClickedPassphrase() })
          .attr('data-members-action', 'make-passphrase')
          .attr('data-tip', model.passphrase === '' ? undefined : 'Replaces this passphrase and turns away the browsers still waiting on it.')
          .class(model.passphrase === '' ? buttonClasses.secondarySm : buttonClasses.ghostSm)
          .children(model.passphrase === '' ? 'Make a passphrase' : 'New passphrase'),
        model.passphrase === ''
          ? []
          : Button(h, { props: { type: 'button' }, onPress: MembersMessage.ClickedPrintCard() })
              .attr('data-members-action', 'print-card')
              .class(buttonClasses.secondarySm)
              .children('Print card…'),
      ),
    ),
)

/**
 * The one way in without your approval (IF8): a six-character code made on request, said aloud or shown in person,
 * good once for fifteen minutes. It sits apart from the three ways above because it skips the approval they keep.
 */
const oneTimeCodeView = MembersDef.fragment((h, model: MembersModel) =>
  h.div
    .attr('data-members-one-time-code', model.oneTimeCode === '' ? 'none' : 'shown')
    .class(styles.apart)
    .children(
      h.div.class(styles.headRow).children(
        h.span.class(styles.fieldName).children('In person, without approval'),
        Button(h, { props: { type: 'button', disabled: model.busy }, onPress: MembersMessage.ClickedOneTimeCode() })
          .attr('data-members-action', 'make-one-time-code')
          .attr('data-tip', model.oneTimeCode === '' ? undefined : 'Replaces this code.')
          .class(buttonClasses.secondarySm)
          .children(model.oneTimeCode === '' ? 'Show a one-time code' : 'New code'),
      ),
      h.p.class(settingsNote).children('Whoever types this code at the join page joins at once. It works once, for fifteen minutes.'),
      model.oneTimeCode === ''
        ? []
        : [
            h.div.class(styles.codeRow).children(
              h.p.attr('data-members-one-time-value', model.oneTimeCode).class(styles.bigCode).children(readAloud(model.oneTimeCode)),
              h.p
                .attr('data-members-one-time-until', String(model.oneTimeCodeUntil))
                .class(styles.codeWhere)
                .children(`Type it at ${joinPageOf(model)} · works until ${clockTime(model.oneTimeCodeUntil)}`),
              Button(h, { props: { type: 'button' }, onPress: MembersMessage.ClickedCopyOneTimeCode() })
                .attr('data-members-action', 'copy-one-time-code')
                .class(buttonClasses.secondarySm)
                .children(model.oneTimeCodeCopied ? 'Copied' : 'Copy code'),
            ),
          ],
    ),
)

/** A six-character code read aloud in two halves, as a phone's verification codes are; the join page ignores the space. */
const readAloud = (code: string): string => (code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code)

/** The accounts lent to one person. */
const lentTo = (model: MembersModel, participant: string): ReadonlyArray<string> =>
  (model.lent ?? []).filter(loan => loan.participant === participant).map(loan => loan.account)

/** Why the lending section has nothing to pick, or undefined when it has accounts and friends. */
const lendingEmptyNote = (accounts: MembersModel['accounts'], friendCount: number): string | undefined => {
  if (accounts === undefined) return 'No AI accounts plugin answers here: turn it on under Settings › Plugins to lend an account.'
  if (accounts.length === 0) return 'No AI account yet: add an API key under Settings › Accounts, then lend it here.'
  if (friendCount === 0) return 'No friend in this organization yet: invite one below.'
  return undefined
}

/**
 * Lent accounts (IF13): for each friend of this organization, the AI accounts their agents may run on, one checkbox an
 * account; nothing is lent until the installation owner picks. A subscription is drawn but cannot be picked, with the
 * reason in one line. Borrowed from 1Password's vault access (pick what one person may use, one row a vault) and
 * GitHub's repository access picker (only what may be granted can be checked).
 */
const lendingView = MembersDef.fragment((h, model: MembersModel) => {
  if (model.lent === undefined || isTeam(model)) return []
  const friends = model.members.filter(member => member.role === 'friend')
  const accounts = model.accounts
  const subscriptions = (accounts ?? []).some(account => account.subscription)
  const empty = lendingEmptyNote(accounts, friends.length)
  const body =
    accounts === undefined || empty !== undefined
      ? h.p.class(settingsNote).children(empty ?? '')
      : [
          ...friends.map(friend => {
            const lent = lentTo(model, friend.participant)
            const name = friend.name ?? friend.participant
            return h.div
              .key(friend.participant)
              .attr('role', 'group')
              .attr('aria-label', `Accounts lent to ${name}`)
              .attr('data-members-lent', friend.participant)
              .class(styles.labelled)
              .children(
                h.span.class(styles.fieldName).children(lent.length === 0 ? `${name} · nothing lent` : `${name} · ${lent.length} lent`),
                h.ul.class(styles.picks).children(
                  ...accounts.map(account =>
                    h.li.key(account.id).children(
                      h.label.class(classes(styles.pick, account.subscription && styles.pickOff)).children(
                        h.input
                          .attr('type', 'checkbox')
                          .attr('data-members-lend-account', account.id)
                          .disabled(account.subscription || model.busy)
                          .checked(!account.subscription && lent.includes(account.id))
                          .on('change', () => MembersMessage.ToggledLent({ participant: friend.participant, account: account.id })),
                        h.span.class(styles.pickName).children(lendingName(account)),
                      ),
                    ),
                  ),
                ),
              )
          }),
          ...(subscriptions ? [h.p.class(settingsNote).children('A subscription stays yours: its terms do not allow lending it, or were not checked.')] : []),
        ]
  return h.div
    .attr('data-members-lending', String(friends.length))
    .class(styles.section)
    .children(
      h.h3.class(styles.heading).children('Lent accounts'),
      h.p.class(settingsNote).children("A friend's agents run only on the accounts you lend them. Nothing is lent until you pick."),
      body,
    )
})

/** Browsers waiting at an invitation link: the words each page shows, and Approve or Deny. */
const joinsView = MembersDef.fragment((h, model: MembersModel) => {
  if (model.joins.length === 0 && model.link === '') return []
  return h.div
    .attr('data-members-joins', String(model.joins.length))
    .class(styles.section)
    .children(
      h.div.class(styles.headRow).children(
        h.h3.class(styles.heading).children('Waiting to join'),
        Button(h, { props: { type: 'button' }, onPress: MembersMessage.ClickedCheckJoins() })
          .attr('data-members-action', 'check-joins')
          .class(buttonClasses.secondarySm)
          .children('Check again'),
      ),
      model.joins.length === 0
        ? h.p.class(settingsNote).children('Nobody yet. When your friend opens the link, their page shows two words: approve them here.')
        : h.table.class(styles.table).children(
            h.thead.children(h.tr.children(h.th.class(styles.th).children('Their words'), h.th.class(styles.th).children('Device'), h.th.children())),
            h.tbody.children(
              ...model.joins.map(join =>
                h.tr
                  .key(join.id)
                  .attr('data-members-join', join.matchCode)
                  .children(
                    h.td.class(styles.td).children(h.strong.children(join.matchCode)),
                    h.td.class(styles.td).children(join.device ?? 'unknown device'),
                    h.td.class(styles.td).children(
                      h.div.class(styles.form).children(
                        Button(h, {
                          props: { type: 'button', disabled: model.busy },
                          onPress: MembersMessage.ClickedJoin({ code: join.matchCode, decision: 'approve' }),
                        })
                          .attr('data-members-action', 'approve-join')
                          .attr('aria-label', `Approve the browser showing ${join.matchCode}`)
                          .class(buttonClasses.primarySm)
                          .children('Approve'),
                        Button(h, {
                          props: { type: 'button', disabled: model.busy },
                          onPress: MembersMessage.ClickedJoin({ code: join.matchCode, decision: 'deny' }),
                        })
                          .attr('data-members-action', 'deny-join')
                          .attr('aria-label', `Deny the browser showing ${join.matchCode}`)
                          .class(buttonClasses.secondarySm)
                          .children('Deny'),
                      ),
                    ),
                  ),
              ),
            ),
          ),
    )
})

export const MembersNoDeps = MembersDef.make({
  init: $ =>
    $.set({
      enforced: false,
      orgs: [],
      org: '',
      members: [],
      roles: [],
      participant: '',
      role: '',
      inviteRole: '',
      inviteProjects: [],
      inviteProjectQuery: '',
      inviteUses: 1,
      inviteTtl: week,
      accessTtl: 'never',
      newOrg: '',
      code: '',
      link: '',
      linkGrants: '',
      linkCopied: false,
      oneTimeCodeCopied: false,
      qr: null,
      qrOpen: false,
      joins: [],
      notice: '',
      error: '',
      busy: true,
      loaded: false,
      now: 0,
      projects: [],
      rules: [],
      newProject: '',
      ruleProject: '',
      ruleOrg: '',
      ruleRole: 'viewer',
      roleName: '',
      roleOperations: '',
      invitation: '',
      passphrase: '',
      joinUrl: '',
      passphraseUntil: 0,
      passphraseFormat: defaultPassphraseFormat,
      oneTimeCode: '',
      oneTimeCodeUntil: 0,
    }).run(LoadMembers.make({ org: '' }), LoadLending.make()),
  update: {
    Loaded: ($, { enforced, orgs, org, members, roles, projects, invitations, now, joins }) =>
      $.evolve({
        enforced,
        orgs,
        org,
        members,
        roles,
        projects: projects ?? [],
        invitations,
        joins: joins ?? [],
        now: now ?? $.model.now,
        role: chosenRole(roles, $.model.role),
        inviteRole: chosenRole(roles, $.model.inviteRole),
        busy: false,
        error: '',
        loaded: true,
        inviteProjects: $.model.inviteProjects.filter(project => (projects ?? []).includes(project)),
      }).run(...(orgs.length === 0 ? [] : [LoadRules.make()])),
    RulesLoaded: ($, { rules }) => $.evolve({ rules }),
    TypedRuleProject: ($, { value }) => $.evolve({ ruleProject: value }),
    TypedRuleOrg: ($, { value }) => $.evolve({ ruleOrg: value }),
    TypedRuleRole: ($, { value }) => $.evolve({ ruleRole: value }),
    ClickedAddRule: $ =>
      $.evolve({ busy: true, notice: '', error: '' }).run(
        AddRule.make({ org: chosenRuleOrg($.model), project: $.model.ruleProject.trim(), role: ruleRoleOf($.model.ruleRole) }),
      ),
    ClickedRemoveRule: ($, { org, project }) => $.evolve({ busy: true, notice: '', error: '' }).run(RemoveRule.make({ org, project })),
    RulesChanged: $ =>
      $.evolve({ busy: false, ruleProject: '', notice: 'Project rules saved: they apply to new threads only.', error: '' }).run(LoadRules.make()),
    // The role form is the previous organization's draft: kept, one Save defined it in this one (M52 review).
    SelectedOrg: ($, { org }) =>
      $.evolve({
        org,
        members: [],
        invitations: undefined,
        busy: true,
        code: '',
        link: '',
        qr: null,
        qrOpen: false,
        invitation: '',
        passphrase: '',
        joinUrl: '',
        oneTimeCode: '',
        roleName: '',
        roleOperations: '',
        error: '',
      }).run(LoadMembers.make({ org })),
    TypedParticipant: ($, { value }) => $.evolve({ participant: value }),
    TypedNewOrg: ($, { value }) => $.evolve({ newOrg: value }),
    TypedRole: ($, { value }) => $.evolve({ role: value }),
    TypedInviteRole: ($, { value }) => $.evolve({ inviteRole: value }),
    TypedNewProject: ($, { value }) => $.evolve({ newProject: value }),
    ClickedAddProject: $ => $.evolve({ busy: true, notice: '', error: '' }).run(AddProject.make({ org: $.model.org, project: $.model.newProject.trim() })),
    ClickedRemoveProject: ($, { project }) => $.evolve({ busy: true, notice: '', error: '' }).run(RemoveProject.make({ org: $.model.org, project })),
    ClickedRevoke: ($, { id }) => $.evolve({ busy: true, notice: '', error: '', code: '' }).run(RevokeInvitation.make({ id })),
    ClickedAdd: $ =>
      $.evolve({ busy: true, notice: '', error: '' }).run(
        AddMember.make({ org: $.model.org, participant: $.model.participant, role: chosenRole($.model.roles, $.model.role) }),
      ),
    ClickedCreate: $ => $.evolve({ busy: true, notice: '', error: '' }).run(CreateOrg.make({ id: $.model.newOrg.trim() })),
    ClickedInvite: $ =>
      $.evolve({
        busy: true,
        notice: '',
        error: '',
        code: '',
        link: '',
        linkGrants: grantsOf(chosenRole($.model.roles, $.model.inviteRole), $.model.inviteProjects, $.model.inviteUses, $.model.inviteTtl, $.model.accessTtl),
        linkCopied: false,
        qr: null,
        qrOpen: false,
        invitation: '',
        passphrase: '',
        joinUrl: '',
        oneTimeCode: '',
      }).run(
        InviteMember.make({
          org: $.model.org,
          role: chosenRole($.model.roles, $.model.inviteRole),
          projects: $.model.inviteProjects,
          maxUses: $.model.inviteUses,
          ttlMs: $.model.inviteTtl,
          accessTtlMs: accessTtlOf($.model.accessTtl),
        }),
      ),
    ToggledInviteProject: ($, { project }) =>
      $.evolve({
        inviteProjects: $.model.inviteProjects.includes(project)
          ? $.model.inviteProjects.filter(picked => picked !== project)
          : [...$.model.inviteProjects, project],
      }),
    TypedInviteProjectQuery: ($, { value }) => $.evolve({ inviteProjectQuery: value }),
    PickedInviteUses: ($, { value }) => $.evolve({ inviteUses: usesOptions.some(option => option.value === value) ? Number(value) : 1 }),
    PickedInviteTtl: ($, { value }) => $.evolve({ inviteTtl: ttlOptions.some(option => option.value === value) ? Number(value) : week }),
    PickedAccessTtl: ($, { value }) => $.evolve({ accessTtl: accessOptions.some(option => option.value === value) ? value : 'never' }),
    ClickedCopyLink: $ => $.run(CopyInviteText.make({ text: $.model.link, what: 'link' })),
    ClickedCopyOneTimeCode: $ => $.run(CopyInviteText.make({ text: $.model.oneTimeCode, what: 'one-time-code' })),
    Copied: ($, { what, copied }) =>
      what === 'link'
        ? $.evolve({ linkCopied: copied, ...(copied ? {} : { error: 'The link could not be copied: select it and copy it by hand.' }) })
        : $.evolve({ oneTimeCodeCopied: copied, ...(copied ? {} : { error: 'The code could not be copied: select it and copy it by hand.' }) }),
    ClickedShowQr: $ =>
      $.model.qrOpen
        ? $.evolve({ qrOpen: false })
        : $.evolve({ qrOpen: true }).run(...($.model.qr === null ? [MakeInviteQr.make({ link: $.model.link })] : [])),
    QrReady: ($, { qr }) => $.evolve({ qr }),
    ClickedCheckJoins: $ => $.evolve({ busy: true, error: '' }).run(LoadMembers.make({ org: $.model.org })),
    ClickedJoin: ($, { code, decision }) => $.evolve({ busy: true, notice: '', error: '' }).run(DecideMemberJoin.make({ code, decision })),
    JoinDecided: ($, { matchCode, decision }) =>
      $.evolve({
        busy: true,
        notice: decision === 'approve' ? `Approved ${matchCode}: they join as soon as their page checks again.` : `Denied ${matchCode}: their page says so.`,
        error: '',
      }).run(LoadMembers.make({ org: $.model.org })),
    UpdateRole: ($, { org, participant, role }) => $.evolve({ busy: true, notice: '', error: '' }).run(SetMemberRole.make({ org, participant, role })),
    ClickedRemove: ($, { participant }) => $.evolve({ busy: true, notice: '', error: '' }).run(AskRemoveMember.make({ org: $.model.org, participant })),
    RemoveConfirmed: ($, { org, participant }) => $.evolve({ busy: true }).run(RemoveMember.make({ org, participant })),
    Cancelled: $ => $.evolve({ busy: false }),
    // Read again so the new invitation joins the open list; the code stays on screen, since it is never shown again.
    Invited: ($, { invitation, code, link }) =>
      $.evolve({
        busy: true,
        invitation,
        code,
        link: link ?? '',
        notice: link === undefined ? 'Invitation created: share the code once.' : 'Invitation created: send the link once.',
        error: '',
      }).run(LoadMembers.make({ org: $.model.org })),
    Changed: $ =>
      $.evolve({
        busy: true,
        notice: '',
        error: '',
        code: '',
        link: '',
        qr: null,
        qrOpen: false,
        participant: '',
        newProject: '',
        invitation: '',
        passphrase: '',
        joinUrl: '',
        oneTimeCode: '',
      }).run(LoadMembers.make({ org: $.model.org })),
    ClickedCheckAgain: $ => $.evolve({ busy: true, error: '' }).run(LoadMembers.make({ org: '' })),
    TypedRoleName: ($, { value }) => $.evolve({ roleName: value }),
    TypedRoleOperations: ($, { value }) => $.evolve({ roleOperations: value }),
    ClickedEditRole: ($, { name }) =>
      $.evolve({ roleName: name, roleOperations: ($.model.roles.find(role => role.name === name)?.operations ?? []).join(', '), notice: '', error: '' }),
    ClickedSaveRole: $ => {
      const draft = roleDraft({ name: $.model.roleName, operations: $.model.roleOperations, roles: $.model.roles })
      return draft._tag === 'Ready'
        ? $.evolve({ busy: true, notice: '', error: '' }).run(SaveRole.make({ org: $.model.org, name: draft.name, operations: draft.operations }))
        : $.evolve({})
    },
    ClickedRemoveRole: ($, { name }) => $.evolve({ busy: true, notice: '', error: '' }).run(RemoveRole.make({ org: $.model.org, name })),
    // Read again so the table shows what the server stored; the form empties for the next role.
    RoleSaved: ($, { name }) =>
      $.evolve({ busy: true, roleName: '', roleOperations: '', notice: `Role ${name} saved: members who hold it may call what it lists.`, error: '' }).run(
        LoadMembers.make({ org: $.model.org }),
      ),
    RoleRemoved: ($, { name }) =>
      $.evolve({
        busy: true,
        notice: `Role ${name} deleted.`,
        error: '',
        ...($.model.roleName.trim() === name ? { roleName: '', roleOperations: '' } : {}),
      }).run(LoadMembers.make({ org: $.model.org })),
    ClickedPassphrase: $ =>
      $.evolve({ busy: true, notice: '', error: '' }).run(MakePassphrase.make({ invitation: $.model.invitation, format: $.model.passphraseFormat })),
    PickedPassphraseFormat: ($, { value }) => $.evolve({ passphraseFormat: passphraseFormatOf(value) === undefined ? defaultPassphraseFormat : value }),
    // The card carries the link's QR code too, so it is made with the passphrase if nobody opened it yet.
    PassphraseMade: ($, { passphrase, joinUrl, expiresAt, cancelled }) =>
      $.evolve({
        busy: false,
        passphrase,
        joinUrl,
        passphraseUntil: expiresAt,
        notice:
          cancelled === 0
            ? 'Passphrase made: it only asks to join, and you approve each browser.'
            : `Passphrase made: the old one stopped working and ${cancelled} waiting ${cancelled === 1 ? 'browser was' : 'browsers were'} turned away.`,
        error: '',
      }).run(...($.model.qr === null && $.model.link !== '' ? [MakeInviteQr.make({ link: $.model.link })] : [])),
    ClickedPrintCard: $ =>
      $.run(
        PrintInviteCard.make({
          title: `Join ${orgName($.model, $.model.org)}`,
          address: $.model.joinUrl,
          passphrase: $.model.passphrase,
          until: dayInWords($.model.passphraseUntil),
          link: $.model.link,
        }),
      ),
    CardPrinted: ($, { printed }) =>
      printed ? $.evolve({}) : $.evolve({ error: 'The browser blocked the card: allow pop-ups for this page, or write the passphrase down.' }),
    ClickedOneTimeCode: $ => $.evolve({ busy: true, notice: '', error: '' }).run(MakeOneTimeCode.make({ invitation: $.model.invitation })),
    OneTimeCodeMade: ($, { code, expiresAt }) =>
      $.evolve({
        busy: false,
        oneTimeCode: code,
        oneTimeCodeUntil: expiresAt,
        oneTimeCodeCopied: false,
        notice: 'One-time code made: it joins whoever types it first.',
        error: '',
      }),
    LendingLoaded: ($, { accounts, lent }) => $.evolve({ accounts, lent }),
    ToggledLent: ($, { participant, account }) => {
      const current = lentTo($.model, participant)
      const next = current.includes(account) ? current.filter(picked => picked !== account) : [...current, account]
      return $.evolve({ busy: true, notice: '', error: '' }).run(LendAccounts.make({ participant, accounts: next }))
    },
    LentChanged: ($, { participant, count }) =>
      $.evolve({
        busy: false,
        notice:
          count === 0
            ? `Nothing lent to ${participant}: their agents cannot start.`
            : `${participant} may run agents on ${count} ${count === 1 ? 'account' : 'accounts'}.`,
        error: '',
      }).run(LoadLending.make()),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
  },
  view: (h, model) =>
    h.section
      .attr('id', 'members-panel')
      .attr('aria-busy', String(model.busy))
      .class(classes(settingsPanel, phoneTargets, styles.panel))
      .children(
        model.error === '' ? h.p.attr('id', 'members-error') : h.p.attr('id', 'members-error').attr('role', 'alert').class(inlineError).children(model.error),
        model.notice === '' ? [] : h.p.attr('id', 'members-notice').attr('role', 'status').class(settingsNote).children(model.notice),
        model.busy && model.orgs.length === 0
          ? PanelParts.loading(h, { label: 'Reading the organisations…', rows: 2, marker: 'data-members-orgs-loading' })
          : [],
        model.orgs.length === 0 ? (model.busy ? [] : model.loaded ? emptyView(h, model) : checkAgain(h)) : orgView(h, model),
      ),
})

/** The section with the kernel calls it makes: the island's component (`effect-ui/island-loaders.ts`). */
export const Members = MembersNoDeps.pipe(
  Component.provide([
    LoadMembers.layer,
    CreateOrg.layer,
    AddMember.layer,
    SetMemberRole.layer,
    AskRemoveMember.layer.pipe(Layer.provide(PageDialog.layer)),
    RemoveMember.layer,
    InviteMember.layer,
    DecideMemberJoin.layer,
    CopyInviteText.layer,
    MakeInviteQr.layer,
    MakePassphrase.layer,
    MakeOneTimeCode.layer,
    PrintInviteCard.layer,
    LoadLending.layer,
    LendAccounts.layer,
    LoadRules.layer,
    AddRule.layer,
    RemoveRule.layer,
    RevokeInvitation.layer,
    AddProject.layer,
    RemoveProject.layer,
    SaveRole.layer,
    RemoveRole.layer,
  ]),
)

/** What the section tells the shell: the one upward event an island has. */
export const MembersEvents = IslandEvents

export default { component: Members, events: MembersEvents } satisfies IslandModule
