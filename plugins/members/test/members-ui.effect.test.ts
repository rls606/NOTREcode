import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { encodeQr } from '@notrecode/web-plugin/qr-encode'
import { SelectField, SelectFieldEvents } from '@notrecode/web-plugin/select-field'
import {
  AddProject,
  AddRule,
  CopyInviteText,
  CreateOrg,
  DecideMemberJoin,
  InviteMember,
  LendAccounts,
  LoadLending,
  LoadMembers,
  MakeOneTimeCode,
  MakePassphrase,
  PrintInviteCard,
  LoadRules,
  MakeInviteQr,
  MembersMessage,
  MembersNoDeps,
  MembersView,
  RemoveProject,
  RemoveRole,
  RemoveRule,
  RevokeInvitation,
  SaveRole,
  AskRemoveMember,
  RemoveMember,
} from '../src/ui/members.ts'
import Island, { Members } from '../src/ui/members.ts'
import { membersSettingsSection } from '../src/ui-metadata.ts'

/**
 * Settings › Members (work order Q52): the section draws the same "no organization yet" state for two different facts,
 * membership is off because the installation has no organization, and the read that would have said so was refused.
 * Only the first offers the create form; a refused read says what went wrong and offers Check again, so a policy refusal
 * can never be mistaken for a fresh installation.
 */

const refused = (message: string) => MembersMessage.Failed({ message })

const createOrganization = Locator.attr('data-members-action', 'create-organization')
const checkAgain = Locator.attr('data-members-action', 'check-again')

describe('Settings › Members: a refused read is not an empty installation', () => {
  it.effect('scene: a refused first read shows the alert and Check again, never the create form', () =>
    Effect.gen(function* () {
      const message = 'PolicyRefused: orgs.list needs a member of this installation.'
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      s.resolve(LoadMembers, refused(message))

      // The section read nothing, so it cannot claim membership is off and offer to create the first organization.
      s.expect(Locator.attr('data-members-empty', '')).toBeAbsent()
      s.expect(createOrganization).toBeAbsent()
      s.expect(HtmlLocator.role('alert')).toHaveText(message)

      // The one next step is to ask the same read again; a second refusal changes neither fact.
      s.expect(checkAgain).toExist()
      s.click(checkAgain)
      s.expectExact(LoadMembers.make({ org: '' }))
      s.resolve(LoadMembers, refused(message))
      s.expect(Locator.attr('data-members-empty', '')).toBeAbsent()
      s.expect(createOrganization).toBeAbsent()
      s.expect(checkAgain).toExist()
    }),
  )

  it.effect('scene: a successful empty read takes the real empty path', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      s.resolve(LoadMembers, MembersMessage.Loaded({ enforced: false, orgs: [], org: '', members: [], roles: [] }))

      s.expect(Locator.attr('data-members-empty', '')).toExist()
      s.expect(createOrganization).toExist()
      s.expect(checkAgain).toBeAbsent()
    }),
  )

  it.effect('scene: a refused create after an empty read keeps the create form', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      s.resolve(LoadMembers, MembersMessage.Loaded({ enforced: false, orgs: [], org: '', members: [], roles: [] }))

      s.type(Locator.attr('aria-label', 'New organization id'), 'acme')
      s.click(createOrganization)
      s.resolve(CreateOrg, refused('scene'))

      // The create itself failed: the installation is still only empty, so the form stays and the user can retry it.
      s.expect(Locator.attr('data-members-empty', '')).toExist()
      s.expect(createOrganization).toExist()
      s.expect(HtmlLocator.role('alert')).toHaveText('scene')
    }),
  )
})

describe('Settings › Members: removing someone asks first', () => {
  const alice = {
    org: 'acme',
    participant: 'alice',
    name: null,
    source: 'token' as const,
    role: 'member',
    project: null,
    reportsTo: null,
    addedBy: 'local',
    addedAt: 1,
  }
  const acme = { id: 'acme', name: 'Acme', isDefault: true, createdBy: 'local', createdAt: 1 }
  const removeAlice = Locator.attr('aria-label', 'Remove alice')

  it.effect('scene: Remove asks, and only a yes removes; Cancel leaves the roster usable', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      s.resolve(LoadMembers, MembersMessage.Loaded({ enforced: true, orgs: [acme], org: 'acme', members: [alice], roles: [] }))
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))

      s.click(removeAlice)
      s.expectExact(AskRemoveMember.make({ org: 'acme', participant: 'alice' }))
      s.resolve(AskRemoveMember, MembersMessage.Cancelled())

      s.click(removeAlice)
      s.expectExact(AskRemoveMember.make({ org: 'acme', participant: 'alice' }))
      s.resolve(AskRemoveMember, MembersMessage.RemoveConfirmed({ org: 'acme', participant: 'alice' }))
      s.expectExact(RemoveMember.make({ org: 'acme', participant: 'alice' }))
      s.resolve(RemoveMember, MembersMessage.Changed())
      s.expectExact(LoadMembers.make({ org: 'acme' }))
      s.resolve(LoadMembers, MembersMessage.Loaded({ enforced: true, orgs: [acme], org: 'acme', members: [], roles: [] }))
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
    }),
  )
})

describe('Settings › Members is the members plugin’s own Settings section', () => {
  it('is listed by the plugin and drawn by its island', () => {
    assert.deepInclude(membersSettingsSection, { plugin: 'members', id: 'members', group: 'harness' })
    assert.deepStrictEqual(membersSettingsSection.source, { _tag: 'Island', module: '@notrecode/members/ui/members' })
    assert.strictEqual(Island.component, Members)
  })

  // Writing-plugins rule 7: the Settings dialog and a Settings tab are two instances; each keeps its own read.
  it.effect('two instances keep their own state: a failed read in one leaves the other’s answer alone', () =>
    Effect.gen(function* () {
      const first = yield* HtmlScene.make(MembersNoDeps, {})
      first.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      const second = yield* HtmlScene.make(MembersNoDeps, {})
      second.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      first.resolve(LoadMembers, MembersMessage.Failed({ message: 'boom' }))
      second.resolve(LoadMembers, MembersMessage.Loaded({ enforced: false, orgs: [], org: '', members: [], roles: [] }))
      first.expect(HtmlLocator.role('alert')).toExist().expect(Locator.attr('data-members-empty', '')).toBeAbsent()
      second.expect(Locator.attr('data-members-empty', '')).toExist().expect(HtmlLocator.role('alert')).toBeAbsent()
    }),
  )
})

describe('Settings › Members › Project rules', () => {
  const acme = { id: 'acme', name: 'Acme', isDefault: true, createdBy: 'root', createdAt: 1 }
  const backend = { id: 'backend', name: 'Backend', isDefault: false, createdBy: 'root', createdAt: 2 }
  const rule = { org: 'backend', project: 'api', role: 'commenter' as const, setBy: 'root', setAt: 3 }

  it.effect('scene: lists the rules, adds one for new threads only, and removes one', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      s.resolve(LoadMembers, MembersMessage.Loaded({ enforced: true, orgs: [acme, backend], org: 'acme', members: [], roles: [], projects: ['api'] }))
      s.expectExact(LoadRules.make())
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      s.expect(Locator.attr('data-members-rules-empty', '')).toExist()
      s.expect(Locator.attr('data-members-rules', '0')).toHaveText(/Applies to new threads only\./)

      s.type(Locator.attr('aria-label', 'Project'), 'api')
      s.click(Locator.attr('data-members-action', 'add-rule'))
      // The team defaults to the first organization; the role to the least, Can view.
      s.expectExact(AddRule.make({ org: 'acme', project: 'api', role: 'viewer' }))
      s.resolve(AddRule, MembersMessage.RulesChanged())
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [rule] }))

      s.expect(Locator.attr('data-members-rule', 'backend:api')).toHaveText(/api.*Backend.*Can comment/)
      s.click(Locator.attr('data-members-action', 'remove-rule'))
      s.expectExact(RemoveRule.make({ org: 'backend', project: 'api' }))
      s.resolve(RemoveRule, MembersMessage.RulesChanged())
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      s.expect(Locator.attr('data-members-rule', 'backend:api')).toBeAbsent()
    }),
  )

  it.effect('scene: a refused rule says why and keeps the form', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      s.resolve(LoadMembers, MembersMessage.Loaded({ enforced: true, orgs: [acme], org: 'acme', members: [], roles: [] }))
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      s.type(Locator.attr('aria-label', 'Project'), 'api')
      s.click(Locator.attr('data-members-action', 'add-rule'))
      s.resolve(AddRule, MembersMessage.Failed({ message: 'MembersFailure: alice is not an owner or admin of acme' }))
      s.expect(HtmlLocator.role('alert')).toHaveText('MembersFailure: alice is not an owner or admin of acme')
      s.expect(Locator.attr('data-members-action', 'add-rule')).toExist()
    }),
  )
})

describe('Settings › Members lists the teams this installation joined (M39, D104)', () => {
  const alpha = { id: 'team-alpha', name: 'Alpha', isDefault: false, createdBy: 'local', createdAt: 1, team: 'notre://did:key:zOwner/team/alpha' }
  const member = {
    org: 'team-alpha',
    participant: 'local',
    name: null,
    source: 'local' as const,
    role: 'owner',
    project: null,
    reportsTo: null,
    addedBy: 'local',
    addedAt: 1,
  }
  const builtin = (name: string) => ({ name, builtin: true, operations: [] })

  it.effect('scene: a team reads as a team, its members follow the roster, and an organization can still be made', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      s.resolve(
        LoadMembers,
        MembersMessage.Loaded({ enforced: false, orgs: [alpha], org: 'team-alpha', members: [member], roles: [builtin('owner'), builtin('member')] }),
      )
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))

      s.expect(Locator.attr('data-members-org', 'team-alpha')).toExist()
      s.expect(Locator.attr('data-members-team-note', '')).toHaveText(/signed roster/)
      // The roster decides who is in a team: nothing here adds, invites or removes.
      s.expect(Locator.attr('data-members-action', 'add')).toBeAbsent()
      s.expect(Locator.attr('data-members-action', 'invite')).toBeAbsent()
      s.expect(Locator.attr('data-members-action', 'remove')).toBeAbsent()
      // A team never turns membership on, so the first organization is still one press away.
      s.expect(createOrganization).toExist()
    }),
  )

  it('the organization picker says which one is a team', () => {
    assert.strictEqual(MembersView.orgLabel(alpha), 'Alpha · team')
    assert.strictEqual(
      MembersView.orgLabel({ id: 'acme', name: 'Acme', isDefault: alpha.isDefault, createdBy: alpha.createdBy, createdAt: alpha.createdAt }),
      'acme',
    )
  })
})

/**
 * VISION §6 item 8 (M47): the section answered "who is in it" but not the rest of what an organization is. Its projects,
 * the roles a member can be given (and what each may call) and the invitations still waiting were only reachable from
 * the CLI, so the browser walk of Settings found nothing to look at for three of its five parts.
 */
describe('Settings › Members shows an organization’s projects, roles and open invitations (M47)', () => {
  const acme = { id: 'acme', name: 'Acme', isDefault: true, createdBy: 'root', createdAt: 1 }
  const roles = [
    { name: 'owner', builtin: true, operations: ['*'] },
    { name: 'viewer', builtin: true, operations: ['threads.get', 'threads.list', 'messages.list', 'runs.get', 'runs.list'] },
    { name: 'reviewer', builtin: false, operations: ['reviews.*', 'threads.get'] },
  ]
  const invitation = (id: string, extra: Partial<{ acceptedBy: string; revokedAt: number; expiresAt: number }> = {}) => ({
    id,
    org: 'acme',
    role: 'reviewer',
    projects: [],
    maxUses: 1,
    uses: extra.acceptedBy === undefined ? 0 : 1,
    accessTtlMs: null,
    createdBy: 'root',
    createdAt: 10,
    expiresAt: extra.expiresAt ?? 4_000_000_000_000,
    acceptedBy: extra.acceptedBy ?? null,
    acceptedAt: extra.acceptedBy === undefined ? null : 11,
    revokedAt: extra.revokedAt ?? null,
  })
  const acmeLoaded = (input: { projects: ReadonlyArray<string>; invitations?: ReadonlyArray<ReturnType<typeof invitation>>; now?: number }) =>
    MembersMessage.Loaded({
      enforced: true,
      orgs: [acme],
      org: 'acme',
      members: [],
      roles,
      projects: [...input.projects],
      ...(input.invitations === undefined ? {} : { invitations: [...input.invitations], now: input.now ?? 1_000 }),
    })

  it.effect('scene: lists the projects, adds one and takes one out', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      s.resolve(LoadMembers, acmeLoaded({ projects: ['api'] }))
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))

      s.expect(Locator.attr('data-members-projects', '1')).toHaveText(/Projects/)
      s.expect(Locator.attr('data-members-project', 'api')).toHaveText(/api/)
      s.type(Locator.attr('aria-label', 'New project'), ' web ')
      s.click(Locator.attr('data-members-action', 'add-project'))
      s.expectExact(AddProject.make({ org: 'acme', project: 'web' }))
      s.resolve(AddProject, MembersMessage.Changed())
      s.resolve(LoadMembers, acmeLoaded({ projects: ['api', 'web'] }))
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      s.expect(Locator.attr('data-members-project', 'web')).toExist()

      s.click(Locator.attr('aria-label', 'Take api out of acme'))
      s.expectExact(RemoveProject.make({ org: 'acme', project: 'api' }))
      s.resolve(RemoveProject, MembersMessage.Changed())
      s.resolve(LoadMembers, acmeLoaded({ projects: ['web'] }))
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      s.expect(Locator.attr('data-members-project', 'api')).toBeAbsent()
    }),
  )

  it.effect('scene: an organization without projects says what that means', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      s.resolve(LoadMembers, acmeLoaded({ projects: [] }))
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      s.expect(Locator.attr('data-members-projects', '0')).toHaveText(/No project yet/)
    }),
  )

  it.effect('scene: the roles say whether they are built in and what they may call', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      s.resolve(LoadMembers, acmeLoaded({ projects: [] }))
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))

      s.expect(Locator.attr('data-members-roles', '3')).toExist()
      s.expect(Locator.attr('data-members-role', 'owner')).toHaveText(/owner.*Built-in.*Every operation/)
      s.expect(Locator.attr('data-members-role', 'viewer')).toHaveText(/viewer.*Built-in.*5 operations/)
      s.expect(Locator.attr('data-members-role', 'reviewer')).toHaveText(/reviewer.*Custom.*reviews\.\*, threads\.get/)
    }),
  )

  it('a role’s operations read as one short phrase', () => {
    assert.strictEqual(MembersView.operationsLabel(['*']), 'Every operation')
    assert.strictEqual(MembersView.operationsLabel([]), 'No operation')
    assert.strictEqual(MembersView.operationsLabel(['reviews.*', 'threads.get']), 'reviews.*, threads.get')
    assert.strictEqual(MembersView.operationsLabel(['a', 'b', 'c', 'd']), '4 operations')
  })

  it.effect('scene: open invitations are listed without their codes, and Revoke takes one back', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      const open = invitation('inv_open')
      s.resolve(
        LoadMembers,
        acmeLoaded({ projects: [], invitations: [open, invitation('inv_used', { acceptedBy: 'bob' }), invitation('inv_gone', { revokedAt: 12 })] }),
      )
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))

      // Only an invitation someone could still use is open: an accepted or revoked one is history, not a pending door.
      s.expect(Locator.attr('data-members-invitations', '1')).toHaveText(/Open invitations/)
      s.expect(Locator.attr('data-members-invitation', 'inv_open')).toHaveText(/Reviewer/)
      s.expect(Locator.attr('data-members-invitation', 'inv_used')).toBeAbsent()
      s.expect(Locator.attr('data-members-invitation', 'inv_gone')).toBeAbsent()

      s.click(Locator.attr('data-members-action', 'revoke-invitation'))
      s.expectExact(RevokeInvitation.make({ id: 'inv_open' }))
      s.resolve(RevokeInvitation, MembersMessage.Changed())
      s.resolve(LoadMembers, acmeLoaded({ projects: [], invitations: [invitation('inv_open', { revokedAt: 13 })] }))
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      s.expect(Locator.attr('data-members-invitations', '0')).toHaveText(/No open invitation/)
    }),
  )

  // M55: the server refuses an expired invitation on accept, so listing it as open promised a door that no longer opens.
  // The model has no clock: the island stamps when it read the invitations and the filter compares with that.
  it.effect('scene: an expired invitation is not open, and it no longer keeps its role from being deleted', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      s.resolve(
        LoadMembers,
        acmeLoaded({ projects: [], now: 5_000, invitations: [invitation('inv_live', { expiresAt: 9_000 }), invitation('inv_old', { expiresAt: 4_000 })] }),
      )
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      s.expect(Locator.attr('data-members-invitations', '1')).toHaveText(/Open invitations/)
      s.expect(Locator.attr('data-members-invitation', 'inv_live')).toExist()
      s.expect(Locator.attr('data-members-invitation', 'inv_old')).toBeAbsent()
      s.expect(Locator.attr('aria-label', 'Delete role reviewer')).toBeDisabled()

      // Read again once its expiry passed, the last one is closed too, and the role it promised may go.
      const later = yield* HtmlScene.make(MembersNoDeps, {})
      later.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      later.resolve(LoadMembers, acmeLoaded({ projects: [], now: 10_000, invitations: [invitation('inv_live', { expiresAt: 9_000 })] }))
      later.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      later.expect(Locator.attr('data-members-invitations', '0')).toHaveText(/No open invitation/)
      later.expect(Locator.attr('aria-label', 'Delete role reviewer')).toBeDisabled(false)
    }),
  )

  it.effect('scene: a caller who may not read invitations sees no invitations list at all', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      s.resolve(LoadMembers, acmeLoaded({ projects: [] }))
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      s.expect(Locator.attr('data-members-invitations', '0')).toBeAbsent()
    }),
  )

  it.effect('scene: a new invitation shows its code once and joins the open list', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      s.resolve(LoadMembers, acmeLoaded({ projects: [], invitations: [] }))
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      s.click(Locator.attr('data-members-action', 'invite'))
      s.resolve(InviteMember, MembersMessage.Invited({ invitation: 'inv_new', code: 'CODE-1' }))
      s.resolve(LoadMembers, acmeLoaded({ projects: [], invitations: [invitation('inv_new')] }))
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      s.expect(Locator.attr('data-members-code', 'CODE-1')).toExist()
      s.expect(Locator.attr('data-members-invitation', 'inv_new')).toExist()
    }),
  )

  /** A long project list gets a filter, as Linear's picker has: typing narrows the rows, a picked project stays picked. */
  it.effect('scene: seven projects or more get a filter that narrows the picks and keeps what is picked', () =>
    Effect.gen(function* () {
      const projects = ['api', 'web', 'docs', 'infra', 'mobile', 'design', 'billing']
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      s.resolve(
        LoadMembers,
        MembersMessage.Loaded({ enforced: true, orgs: [acme], org: 'acme', members: [], roles: [...roles], projects, invitations: [], now: 1_000, joins: [] }),
      )
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      s.expect(Locator.attr('data-members-invite-project')).toHaveCount(7)
      s.fire(Locator.attr('data-members-invite-project', 'web'), 'change')
      s.expect(Locator.text('Projects they see · 1 picked')).toExist()
      s.fire(Locator.attr('data-members-invite-filter', ''), 'input', { value: 'in' })
      s.expect(Locator.attr('data-members-invite-project')).toHaveCount(2)
      s.expect(Locator.attr('data-members-invite-project', 'web')).toBeAbsent()
      s.fire(Locator.attr('data-members-invite-filter', ''), 'input', { value: 'zzz' })
      s.expect(Locator.text('No project matches “zzz”.')).toExist()
      s.expect(Locator.text('Projects they see · 1 picked')).toExist()
    }),
  )

  /** A project is a folder path: the picker names it as the thread list does, by its folder, a namesake with its parent. */
  it.effect('scene: the invite picker names a project by its folder, and a namesake by its parent as well', () =>
    Effect.gen(function* () {
      const projects = ['/home/ann/work/acme-billing', '/home/ann/a/site', '/home/ann/b/site']
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      s.resolve(
        LoadMembers,
        MembersMessage.Loaded({ enforced: true, orgs: [acme], org: 'acme', members: [], roles: [...roles], projects, invitations: [], now: 1_000, joins: [] }),
      )
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      s.expect(Locator.text('acme-billing')).toExist()
      s.expect(Locator.text('site (a)')).toExist()
      s.expect(Locator.text('site (b)')).toExist()
      s.expect(Locator.text('/home/ann/work/acme-billing')).toBeAbsent()
    }),
  )

  /**
   * Invite a friend (plans/instance-invites S1 line 3, asks rjp0k459, gcrhdd5q, dm7j5sz5): the form sends the people, the
   * link's life, their access and the projects a friend sees; the link is shown once with Copy and its QR code, and a
   * browser waiting at it is approved by the words its page shows.
   */
  it.effect('scene: a friend invitation sends its limits, shows its link once with a QR code, and approves the waiting browser', () =>
    Effect.gen(function* () {
      const friend = { name: 'friend', builtin: true, operations: ['threads.get'] }
      const loaded = (
        joins: ReadonlyArray<{ id: string; invitation: string; matchCode: string; device: string | null; createdAt: number; expiresAt: number }>,
      ) =>
        MembersMessage.Loaded({
          enforced: true,
          orgs: [acme],
          org: 'acme',
          members: [],
          roles: [...roles, friend],
          projects: ['web', 'docs'],
          invitations: [],
          now: 1_000,
          joins: [...joins],
        })
      const invite = Locator.attr('data-members-action', 'invite')
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      s.resolve(LoadMembers, loaded([]))
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))

      // A friend sees only the projects picked: with none, Create invitation stays off and says why.
      s.childEmit(SelectField, 'invite-role', SelectFieldEvents.Changed({ value: 'friend' }))
      s.expect(invite).toBeDisabled()
      s.expect(Locator.text('Pick at least one project for a friend.')).toExist()
      s.fire(Locator.attr('data-members-invite-project', 'web'), 'change')
      s.expect(invite).toBeDisabled(false)

      s.childEmit(SelectField, 'invite-uses', SelectFieldEvents.Changed({ value: '3' }))
      s.childEmit(SelectField, 'invite-ttl', SelectFieldEvents.Changed({ value: String(86_400_000) }))
      s.childEmit(SelectField, 'invite-access', SelectFieldEvents.Changed({ value: String(604_800_000) }))
      s.click(invite)
      s.expectExact(InviteMember.make({ org: 'acme', role: 'friend', projects: ['web'], maxUses: 3, ttlMs: 86_400_000, accessTtlMs: 604_800_000 }))
      const link = 'https://box.example/#join=member:ABC'
      s.resolve(InviteMember, MembersMessage.Invited({ invitation: 'inv_new', code: 'CODE-2', link }))
      s.resolve(LoadMembers, loaded([]))
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))

      // The link is shown once, in one block with three equal ways to hand it over: the link, its QR code, a passphrase.
      s.expect(Locator.attr('data-members-link', '')).toExist()
      s.expect(Locator.attr('data-members-code', 'CODE-2')).toHaveText(link)
      for (const way of ['link', 'qr', 'passphrase']) s.expect(Locator.attr('data-members-way', way)).toExist()
      // What the link grants, read when it was made, sits above it so the owner checks it before sending.
      s.childEmit(SelectField, 'invite-uses', SelectFieldEvents.Changed({ value: '1' }))
      s.expect(Locator.attr('data-members-grants', '')).toHaveText('Friend on web · 3 people · link works 1 day · access ends after 7 days')
      // A second invitation is the quieter choice once one is made.
      s.expect(invite).toHaveText('Create another')
      s.expect(Locator.attr('data-members-once', '')).toHaveText('Shown once: copy it now.')
      s.click(Locator.attr('data-members-action', 'copy-link'))
      s.expectExact(CopyInviteText.make({ text: link, what: 'link' }))
      s.resolve(CopyInviteText, MembersMessage.Copied({ what: 'link', copied: true }))
      s.expect(Locator.attr('data-members-action', 'copy-link')).toHaveText('Copied')
      s.expect(Locator.attr('data-members-action', 'show-qr')).toHaveText('Show QR code')
      s.click(Locator.attr('data-members-action', 'show-qr'))
      s.expectExact(MakeInviteQr.make({ link }))
      s.resolve(MakeInviteQr, MembersMessage.QrReady({ qr: encodeQr(link) }))
      s.expect(Locator.attr('data-members-qr', '')).toExist()
      s.expect(Locator.text('Without a browser: notre members accept CODE-2')).toExist()
      s.expect(Locator.attr('data-members-action', 'show-qr')).toHaveText('Hide QR code')
      s.click(Locator.attr('data-members-action', 'show-qr'))
      s.expect(Locator.attr('data-members-qr', '')).toBeAbsent()

      // Nobody waits yet; Check again reads the list, and the browser it finds is approved by its words.
      s.expect(Locator.attr('data-members-joins', '0')).toExist()
      s.click(Locator.attr('data-members-action', 'check-joins'))
      s.expectExact(LoadMembers.make({ org: 'acme' }))
      s.resolve(LoadMembers, loaded([{ id: 'j1', invitation: 'inv_new', matchCode: 'amber-fox', device: 'Safari on iPhone', createdAt: 1, expiresAt: 2 }]))
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      s.expect(Locator.attr('data-members-join', 'amber-fox')).toExist()
      s.click(Locator.attr('aria-label', 'Approve the browser showing amber-fox'))
      s.expectExact(DecideMemberJoin.make({ code: 'amber-fox', decision: 'approve' }))
      s.resolve(DecideMemberJoin, MembersMessage.JoinDecided({ matchCode: 'amber-fox', decision: 'approve' }))
      s.resolve(LoadMembers, loaded([]))
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      s.expect(Locator.attr('data-members-join', 'amber-fox')).toBeAbsent()
    }),
  )
})

/**
 * How a friend gets in and what their agents run on (plans/work/instance-invites.md IF8, IF9, IF13; lines ^vb9hsa3e and
 * ^ce6dzf5y): in the block of the link just made, the passphrase row makes a passphrase on request and prints its card,
 * and the one-time code set apart below shows a code on request; reading the section never makes either. Lent accounts lists each
 * friend with the accounts that may be lent; a subscription is drawn but cannot be picked.
 */
describe('Settings › Members: passphrase, one-time code and lent accounts', () => {
  const acme = { id: 'acme', name: 'Acme', isDefault: true, createdBy: 'root', createdAt: 1 }
  const roles = [
    { name: 'owner', builtin: true, operations: ['*'] },
    { name: 'friend', builtin: true, operations: ['threads.get'] },
  ]
  const friendRow = {
    org: 'acme',
    participant: 'person:ada',
    name: 'Ada',
    source: 'token' as const,
    role: 'friend',
    project: null,
    reportsTo: null,
    addedBy: 'root',
    addedAt: 1,
  }
  const loaded = MembersMessage.Loaded({
    enforced: true,
    orgs: [acme],
    org: 'acme',
    members: [friendRow],
    roles: [...roles],
    projects: ['web'],
    invitations: [],
    now: 1_000,
    joins: [],
  })
  const link = 'https://box.example/#join=member:ABC'

  it.effect('scene: the passphrase and the code are made only on request, and the card prints the passphrase', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      s.resolve(LoadMembers, loaded)
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      s.expect(Locator.attr('data-members-passphrase')).toBeAbsent()
      s.click(Locator.attr('data-members-action', 'invite'))
      s.resolve(InviteMember, MembersMessage.Invited({ invitation: 'inv_new', code: 'CODE-3', link }))
      s.resolve(LoadMembers, loaded)
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))

      // The passphrase is the third way to share; nothing is made until asked.
      s.expect(Locator.attr('data-members-passphrase', 'none')).toExist()
      // Six words unless the person picks another format; the note says what the picked one means.
      s.expect(Locator.attr('data-members-passphrase-note', 'words-6')).toHaveText(
        '6 words your friend types at https://box.example/join: easy to say aloud, hard to guess.',
      )
      s.childEmit(SelectField, 'passphrase-format', SelectFieldEvents.Changed({ value: 'digits-10' }))
      s.expect(Locator.attr('data-members-passphrase-note', 'digits-10')).toHaveText(
        '10 digits your friend types at https://box.example/join, like a PIN: quick on a phone, and never fewer than ten because digits are easier to guess than words.',
      )
      s.childEmit(SelectField, 'passphrase-format', SelectFieldEvents.Changed({ value: 'digits-4' }))
      s.expect(Locator.attr('data-members-passphrase-note', 'words-6')).toExist()
      s.childEmit(SelectField, 'passphrase-format', SelectFieldEvents.Changed({ value: 'digits-10' }))
      s.click(Locator.attr('data-members-action', 'make-passphrase'))
      s.expectExact(MakePassphrase.make({ invitation: 'inv_new', format: 'digits-10' }))
      s.resolve(
        MakePassphrase,
        MembersMessage.PassphraseMade({ passphrase: 'amber fox lamp river stone tulip', joinUrl: 'https://box.example/join', expiresAt: 2_000, cancelled: 0 }),
      )
      s.expect(Locator.attr('data-members-passphrase', 'shown')).toExist()
      s.expect(Locator.text('amber fox lamp river stone tulip')).toExist()
      s.expect(Locator.attr('data-members-action', 'make-passphrase')).toHaveText('New passphrase')
      s.resolve(MakeInviteQr, MembersMessage.QrReady({ qr: encodeQr(link) }))
      s.click(Locator.attr('data-members-action', 'print-card'))
      s.expectExact(
        PrintInviteCard.make({
          title: 'Join Acme',
          address: 'https://box.example/join',
          passphrase: 'amber fox lamp river stone tulip',
          until: '1 January 1970',
          link,
        }),
      )
      s.resolve(PrintInviteCard, MembersMessage.CardPrinted({ printed: false }))
      s.expect(HtmlLocator.role('alert')).toHaveText('The browser blocked the card: allow pop-ups for this page, or write the passphrase down.')

      // Apart from the three ways: a one-time code that skips approval, shown on request, typed at the same join page.
      s.expect(Locator.attr('data-members-one-time-code', 'none')).toExist()
      s.click(Locator.attr('data-members-action', 'make-one-time-code'))
      s.expectExact(MakeOneTimeCode.make({ invitation: 'inv_new' }))
      s.resolve(MakeOneTimeCode, MembersMessage.OneTimeCodeMade({ code: '7K3M9Q', expiresAt: 3_000 }))
      s.expect(Locator.attr('data-members-one-time-value', '7K3M9Q')).toHaveText('7K3 M9Q')
      // Until when it works, in the reader's clock, and a Copy button beside it for a code sent in a message.
      const until = new Date(3_000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
      s.expect(Locator.attr('data-members-one-time-until', '3000')).toHaveText(`Type it at https://box.example/join · works until ${until}`)
      s.click(Locator.attr('data-members-action', 'copy-one-time-code'))
      s.expectExact(CopyInviteText.make({ text: '7K3M9Q', what: 'one-time-code' }))
      s.resolve(CopyInviteText, MembersMessage.Copied({ what: 'one-time-code', copied: true }))
      s.expect(Locator.attr('data-members-action', 'copy-one-time-code')).toHaveText('Copied')
    }),
  )

  it.effect('scene: a friend gets the API key picked; a subscription cannot be picked and says why', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadMembers, loaded)
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      s.resolve(
        LoadLending,
        MembersMessage.LendingLoaded({
          accounts: [
            { id: 'key-a', name: 'Team key', subscription: false },
            { id: 'claude-max', name: 'Claude Max', subscription: true },
            { id: 'my-sub', name: 'My Claude subscription', subscription: true },
          ],
          lent: [],
        }),
      )
      s.expect(Locator.attr('data-members-lending', '1')).toExist()
      // A subscription says so once: a name that already says it gets no second "subscription".
      s.expect(Locator.text('Claude Max · subscription')).toExist()
      s.expect(Locator.text('My Claude subscription')).toExist()
      s.expect(Locator.text('My Claude subscription · subscription')).toBeAbsent()
      s.expect(Locator.text('Ada · nothing lent')).toExist()
      s.expect(Locator.attr('data-members-lend-account', 'claude-max')).toBeDisabled()
      s.expect(Locator.text('A subscription stays yours: its terms do not allow lending it, or were not checked.')).toExist()
      s.fire(Locator.attr('data-members-lend-account', 'key-a'), 'change')
      s.expectExact(LendAccounts.make({ participant: 'person:ada', accounts: ['key-a'] }))
      s.resolve(LendAccounts, MembersMessage.LentChanged({ participant: 'person:ada', count: 1 }))
      s.resolve(
        LoadLending,
        MembersMessage.LendingLoaded({
          accounts: [{ id: 'key-a', name: 'Team key', subscription: false }],
          lent: [{ participant: 'person:ada', account: 'key-a', lentBy: 'root', lentAt: 1 }],
        }),
      )
      s.expect(Locator.text('Ada · 1 lent')).toExist()
    }),
  )

  it.effect('scene: anyone but the installation owner sees no lent accounts', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadMembers, loaded)
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      s.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      s.expect(Locator.attr('data-members-lending')).toBeAbsent()
    }),
  )
})

/**
 * VISION §6 item 8 (M52): the roles table listed an organization's custom roles, but defining one, changing what it may
 * call or deleting it still took `notre orgs roles set`. An owner or admin now does all three here, under the rules the
 * operation applies: a lowercase name that is not a built-in, at least one operation pattern, and a role deleted only
 * once no member holds it. Anyone else, and a team's organization, sees the table without the editor.
 */
describe('Settings › Members creates, edits and deletes custom roles (M52)', () => {
  const acme = { id: 'acme', name: 'Acme', isDefault: true, createdBy: 'root', createdAt: 1 }
  const roles = [
    { name: 'owner', builtin: true, operations: ['*'] },
    { name: 'member', builtin: true, operations: ['*'] },
    { name: 'reviewer', builtin: false, operations: ['reviews.*', 'threads.get'] },
  ]
  const holder = (role: string) => ({
    org: 'acme',
    participant: 'alice',
    name: null,
    source: 'local' as const,
    role,
    project: null,
    reportsTo: null,
    addedBy: 'root',
    addedAt: 1,
  })
  const invitation = (id: string, extra: Partial<{ createdBy: string; revokedAt: number }> = {}) => ({
    id,
    org: 'acme',
    role: 'reviewer',
    projects: [],
    maxUses: 1,
    uses: 0,
    accessTtlMs: null,
    createdBy: extra.createdBy ?? 'root',
    createdAt: 10,
    expiresAt: 4_000_000_000_000,
    acceptedBy: null,
    acceptedAt: null,
    revokedAt: extra.revokedAt ?? null,
  })
  /** `invitations` present: the caller read them, which only an owner or admin may. */
  const loadedAs = (input: { admin: boolean; roles?: typeof roles; holds?: string; invitations?: ReadonlyArray<ReturnType<typeof invitation>> }) =>
    MembersMessage.Loaded({
      enforced: true,
      orgs: [acme],
      org: 'acme',
      members: input.holds === undefined ? [] : [holder(input.holds)],
      roles: [...(input.roles ?? roles)],
      projects: [],
      ...(input.admin ? { invitations: [...(input.invitations ?? [])] } : {}),
    })
  const roleName = Locator.attr('aria-label', 'Role name')
  const roleOperations = Locator.attr('aria-label', 'Allowed operations')
  const saveRole = Locator.attr('data-members-action', 'save-role')

  it.effect('keeps the narrow panel labels and actions in the same member, role, invitation and project rows', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      s.resolve(LoadMembers, loadedAs({ admin: true, holds: 'owner', invitations: [invitation('pending')] }))
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [{ org: 'acme', project: 'api', role: 'viewer', setBy: 'root', setAt: 3 }] }))
      const member = Locator.attr('data-member', 'alice')
      s.expect(Locator.inside(member, Locator.attr('data-member-label', 'Role'))).toHaveText('Role')
      s.expect(Locator.inside(member, Locator.attr('data-members-action', 'remove'))).toHaveCount(1)
      s.expect(member).toHaveText(/alice.*Source.*local/)
      s.expect(Locator.attr('data-members-role', 'reviewer')).toHaveText(/reviewer.*Kind.*Custom.*May call.*reviews/)
      s.expect(Locator.attr('data-members-invitation', 'pending')).toHaveText(/Reviewer.*Made by.*root.*Expires.*Revoke/)
      s.expect(Locator.attr('data-members-rule', 'acme:api')).toHaveText(/api.*Shared with.*Acme.*As.*Can view.*Remove/)
    }),
  )

  it.effect('scene: an admin creates a custom role and it joins the table', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      s.resolve(LoadMembers, loadedAs({ admin: true }))
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))

      s.expect(saveRole).toBeDisabled()
      s.type(roleName, 'triager')
      s.type(roleOperations, 'threads.get, runs.*\nmessages.list')
      s.click(saveRole)
      s.expectExact(SaveRole.make({ org: 'acme', name: 'triager', operations: ['threads.get', 'runs.*', 'messages.list'] }))
      s.resolve(SaveRole, MembersMessage.RoleSaved({ name: 'triager' }))
      s.expectExact(LoadMembers.make({ org: 'acme' }))
      s.resolve(
        LoadMembers,
        loadedAs({ admin: true, roles: [...roles, { name: 'triager', builtin: false, operations: ['threads.get', 'runs.*', 'messages.list'] }] }),
      )
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      s.expect(Locator.attr('data-members-role', 'triager')).toHaveText(/triager.*Custom.*threads\.get, runs\.\*, messages\.list/)
      s.expect(HtmlLocator.role('status')).toHaveText('Role triager saved: members who hold it may call what it lists.')
      s.expect(roleName).toHaveValue('')
    }),
  )

  it.effect('scene: the form says what `orgs.roles.set` would refuse before anything is sent', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      s.resolve(LoadMembers, loadedAs({ admin: true }))
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      const problem = Locator.attr('id', 'members-role-problem')

      s.type(roleName, 'Triage Team')
      s.type(roleOperations, 'threads.get')
      s.expect(problem).toHaveText(/lowercase letters, digits or dashes/)
      s.expect(saveRole).toBeDisabled()

      s.type(roleName, 'owner')
      s.expect(problem).toHaveText(/owner is a built-in role/)
      s.expect(saveRole).toBeDisabled()

      s.type(roleName, 'triager')
      s.type(roleOperations, 'Threads.get, runs.*, *.list')
      s.expect(problem).toHaveText(
        'Not an operation pattern: Threads.get, *.list. Write an operation id (messages.list), a prefix (runs.*) or * for every operation.',
      )
      s.expect(saveRole).toBeDisabled()

      s.type(roleOperations, ' , ')
      s.expect(problem).toHaveText(/at least one operation pattern/)
      s.expect(saveRole).toBeDisabled()

      s.type(roleOperations, 'runs.*')
      s.expect(problem).toBeAbsent()
      s.expect(saveRole).toBeDisabled(false)
    }),
  )

  it.effect('scene: Edit loads a custom role into the form, and Save replaces what it may call', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      s.resolve(LoadMembers, loadedAs({ admin: true }))
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))

      // Built-in roles cannot be changed, so only the custom row offers Edit and Delete.
      s.expect(Locator.attr('aria-label', 'Edit role owner')).toBeAbsent()
      s.click(Locator.attr('aria-label', 'Edit role reviewer'))
      s.expect(roleName).toHaveValue('reviewer')
      s.expect(roleOperations).toHaveValue('reviews.*, threads.get')
      s.type(roleOperations, 'reviews.*, threads.get, threads.list')
      s.click(saveRole)
      s.expectExact(SaveRole.make({ org: 'acme', name: 'reviewer', operations: ['reviews.*', 'threads.get', 'threads.list'] }))
      // The server keeps the last word (an admin demoted meanwhile): its refusal shows, and the form keeps what was typed.
      s.resolve(SaveRole, MembersMessage.Failed({ message: 'MembersFailure: only owners and admins of acme define roles' }))
      s.expect(HtmlLocator.role('alert')).toHaveText('MembersFailure: only owners and admins of acme define roles')
      s.expect(roleOperations).toHaveValue('reviews.*, threads.get, threads.list')
    }),
  )

  // `orgs.roles.set` defines or replaces alike: a name typed for a new role that is already taken would silently change
  // what its holders may call. The form says so before Save (M52 review).
  it.effect('scene: a name that is already a custom role says Save replaces it, and for how many members', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      s.resolve(LoadMembers, loadedAs({ admin: true, holds: 'reviewer' }))
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      const replaces = Locator.attr('id', 'members-role-replaces')

      s.type(roleName, 'triager')
      s.type(roleOperations, '*')
      s.expect(replaces).toBeAbsent()
      s.type(roleName, 'reviewer')
      s.expect(replaces).toHaveText('reviewer already exists (reviews.*, threads.get; 1 member holds it): Save replaces what it may call.')
      s.expect(saveRole).toBeDisabled(false)
    }),
  )

  it.effect('scene: Delete removes a role nobody holds; a held one says who must change first', () =>
    Effect.gen(function* () {
      const held = yield* HtmlScene.make(MembersNoDeps, {})
      held.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      held.resolve(LoadMembers, loadedAs({ admin: true, holds: 'reviewer' }))
      held.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      const deleteHeld = Locator.attr('aria-label', 'Delete role reviewer')
      held.expect(deleteHeld).toBeDisabled()
      held.expect(deleteHeld).toHaveAttribute('data-tip', '1 member holds reviewer: give them another role first.')

      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      s.resolve(LoadMembers, loadedAs({ admin: true }))
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      s.click(Locator.attr('aria-label', 'Delete role reviewer'))
      s.expectExact(RemoveRole.make({ org: 'acme', name: 'reviewer' }))
      // A member given the role meanwhile: the server's refusal is shown as it said it.
      s.resolve(RemoveRole, MembersMessage.Failed({ message: 'MembersFailure: 1 member(s) of acme hold role reviewer' }))
      s.expect(HtmlLocator.role('alert')).toHaveText('MembersFailure: 1 member(s) of acme hold role reviewer')
      s.click(Locator.attr('aria-label', 'Delete role reviewer'))
      s.resolve(RemoveRole, MembersMessage.RoleRemoved({ name: 'reviewer' }))
      s.resolve(LoadMembers, loadedAs({ admin: true, roles: roles.filter(role => role.name !== 'reviewer') }))
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      s.expect(Locator.attr('data-members-role', 'reviewer')).toBeAbsent()
      s.expect(HtmlLocator.role('status')).toHaveText('Role reviewer deleted.')
    }),
  )

  // M52 review: an open invitation promises its role, and the server now refuses to delete a role one grants. The button
  // says so first, naming who made the invitation, instead of offering a Delete the server would refuse.
  it.effect('scene: a role an open invitation grants keeps Delete off, and the tip says which invitation to revoke', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      s.resolve(
        LoadMembers,
        loadedAs({ admin: true, invitations: [invitation('inv_open', { createdBy: 'josselin' }), invitation('inv_gone', { revokedAt: 12 })] }),
      )
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      const remove = Locator.attr('aria-label', 'Delete role reviewer')
      s.expect(remove).toBeDisabled()
      s.expect(remove).toHaveAttribute('data-tip', 'An open invitation made by josselin grants reviewer: revoke it under Open invitations first.')

      const two = yield* HtmlScene.make(MembersNoDeps, {})
      two.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      two.resolve(LoadMembers, loadedAs({ admin: true, invitations: [invitation('inv_a'), invitation('inv_b')] }))
      two.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      two.expect(remove).toHaveAttribute('data-tip', '2 open invitations grant reviewer: revoke them under Open invitations first.')

      // Revoked, it holds the role no longer: Delete is back.
      s.click(Locator.attr('data-members-action', 'revoke-invitation'))
      s.expectExact(RevokeInvitation.make({ id: 'inv_open' }))
      s.resolve(RevokeInvitation, MembersMessage.Changed())
      s.resolve(LoadMembers, loadedAs({ admin: true, invitations: [invitation('inv_open', { revokedAt: 13 })] }))
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      s.expect(remove).toBeDisabled(false)
      s.expect(remove).toHaveAttribute('data-tip', false)
    }),
  )

  // M52 review: the role form is one organization's draft. Carried across a switch in the organization picker, a role
  // typed for acme was one Save away from being defined in beta, and Edit's "replaces" line spoke of the wrong roster.
  it.effect('scene: switching organization clears the role form, so a draft is never saved into the other one', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      const beta = { id: 'beta', name: 'Beta', isDefault: false, createdBy: 'root', createdAt: 2 }
      s.resolve(LoadMembers, MembersMessage.Loaded({ ...loadedAs({ admin: true }), orgs: [acme, beta] }))
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      s.type(roleName, 'triager')
      s.type(roleOperations, 'threads.get')
      s.expect(saveRole).toBeDisabled(false)

      s.childEmit(SelectField, 'org', SelectFieldEvents.Changed({ value: 'beta' }))
      s.expectExact(LoadMembers.make({ org: 'beta' }))
      s.resolve(LoadMembers, MembersMessage.Loaded({ ...loadedAs({ admin: true }), orgs: [acme, beta], org: 'beta' }))
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      s.expect(roleName).toHaveValue('')
      s.expect(roleOperations).toHaveValue('')
      s.expect(saveRole).toBeDisabled()
    }),
  )

  it.effect('scene: someone who is not an owner or admin, or a team, gets the table without the editor', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      s.resolve(LoadMembers, loadedAs({ admin: false }))
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      s.expect(Locator.attr('data-members-role', 'reviewer')).toExist()
      s.expect(roleName).toBeAbsent()
      s.expect(Locator.attr('aria-label', 'Edit role reviewer')).toBeAbsent()
      s.expect(Locator.attr('aria-label', 'Delete role reviewer')).toBeAbsent()

      const team = yield* HtmlScene.make(MembersNoDeps, {})
      team.resolve(LoadLending, MembersMessage.LendingLoaded({}))
      team.resolve(
        LoadMembers,
        MembersMessage.Loaded({
          enforced: false,
          orgs: [{ ...acme, team: 'notre://did:key:zOwner/team/acme' }],
          org: 'acme',
          members: [],
          roles: [...roles],
          projects: [],
          invitations: [],
        }),
      )
      team.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      team.expect(roleName).toBeAbsent()
    }),
  )

  it('a draft follows the rules orgs.roles.set applies', () => {
    assert.deepStrictEqual(MembersView.roleDraft({ name: ' triager ', operations: 'runs.*, runs.* threads.get', roles }), {
      _tag: 'Ready',
      name: 'triager',
      operations: ['runs.*', 'threads.get'],
    })
    assert.strictEqual(MembersView.roleDraft({ name: '', operations: '', roles })._tag, 'Empty')
    assert.strictEqual(MembersView.roleDraft({ name: 'x'.repeat(41), operations: 'runs.*', roles })._tag, 'Invalid')
    assert.strictEqual(MembersView.roleDraft({ name: 'member', operations: 'runs.*', roles })._tag, 'Invalid')
    assert.strictEqual(MembersView.roleDraft({ name: 'ok', operations: '*', roles })._tag, 'Ready')
  })
})
