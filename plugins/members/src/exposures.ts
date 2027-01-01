import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import {
  membersAccept,
  membersAdd,
  membersAdmit,
  membersCandidates,
  membersInvitations,
  membersInvite,
  membersJoinDecide,
  membersCode,
  membersPassphrase,
  membersLend,
  membersLent,
  membersJoins,
  membersList,
  membersMe,
  membersRemove,
  membersUninvite,
  membersUpdate,
  orgsBootstrap,
  orgsCreate,
  orgsGet,
  orgsList,
  orgsProjectsAdd,
  orgsProjectsRemove,
  orgsRemove,
  orgsRolesList,
  orgsRolesRemove,
  orgsRolesSet,
  orgsRulesList,
  orgsRulesRemove,
  orgsRulesSet,
  orgsTeamsForget,
  orgsTeamsRecord,
  threadsAccess,
  threadsApprovalsSet,
  threadsKeepPrivate,
  threadsRuleShared,
  threadsManagers,
  threadsShare,
  threadsUnshare,
} from './contracts.ts'

const orgs = { list: orgsList.id, rows: 'orgs' }
const access = [
  '{thread}: {visibility}[[ in {org}]]',
  // With no organization a shared thread reaches nobody new, so the next step is making one: QA 2026-11-26, C4.4 read
  // "shared in no organization" and had nothing to do next.
  '{org|missing:nobody else can see it, since there is no organization: `notre orgs create <id>` makes one, then `notre threads share <thread>` shares it with its members}',
  'your rights: {rights|join:, }',
  'agent changes in other people’s turns ask: {approvals}',
  { each: 'grants', lines: ['  {participant}: {rights|join:, } (by {grantedBy}[[, {via|map:project-rule=via project rule}]])'] },
]
const membership = '{participant} is {role} in {org}[[ (project {project})]][[, reports to {reportsTo}]]'

/** One declaration: agent tools, MCP tools, generated `notre orgs …` / `notre members …` / `notre threads share` commands and palette actions. */
export const exposures = exposeTools({
  name: 'members',
  entries: [
    {
      _tag: 'Tool',
      operation: orgsCreate.id,
      cli: { positional: ['id'], capabilities: [] },
      render: { _tag: 'Text', lines: ['organization {id} created; you are its owner{isDefault|yes: (the default organization)}'] },
    },
    {
      _tag: 'Tool',
      operation: orgsList.id,
      cli: { capabilities: [] },
      render: {
        _tag: 'Table',
        rows: 'orgs',
        columns: [
          { label: 'org', value: '{id}' },
          { label: 'name', value: '{name}' },
          { label: 'default', value: '{isDefault|yes:yes}{isDefault|no:}' },
          { label: 'created', value: '{createdAt|time}' },
        ],
        // What is empty, then the one command that fills it: the shape `presentation.emptyState` draws for hand-written
        // screens (a render template has no second line of its own, so the break lives in the string).
        empty: 'no organizations: membership is off, everyone may do everything\nnext: notre orgs create <id>',
      },
    },
    {
      _tag: 'Tool',
      operation: orgsGet.id,
      cli: { positional: ['org'], capabilities: [] },
      complete: { org: orgs },
      render: {
        _tag: 'Text',
        lines: [
          '{org.id} ({org.name})',
          { each: 'members', lines: ['  {participant}\t{role}[[\tproject {project}]]\t{source}[[\t→ {reportsTo}]]'] },
          'projects: {projects|join:, }',
          'roles: {roles|count}',
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: orgsRemove.id,
      destructive: true,
      cli: { positional: ['org'], capabilities: [] },
      complete: { org: orgs },
      render: { _tag: 'Text', lines: ['removed {org}; membership is {enforced|yes:still on}{enforced|no:off}'] },
    },
    {
      _tag: 'Tool',
      operation: orgsProjectsAdd.id,
      cli: { positional: ['org', 'project'], capabilities: [] },
      complete: { org: orgs },
      render: { _tag: 'Text', lines: ['project {project} is in {org}'] },
    },
    {
      _tag: 'Tool',
      operation: orgsProjectsRemove.id,
      destructive: true,
      cli: { positional: ['org', 'project'], capabilities: [] },
      complete: { org: orgs },
      render: { _tag: 'Text', lines: ['project {project} {removed|yes:left}{removed|no:was not in} {org}'] },
    },
    {
      _tag: 'Tool',
      operation: orgsRolesList.id,
      cli: { positional: ['org'], capabilities: [] },
      complete: { org: orgs },
      render: {
        _tag: 'Table',
        columns: [
          { label: 'role', value: '{name}' },
          { label: 'built-in', value: '{builtin|yes:yes}{builtin|no:}' },
          { label: 'operations', value: '{operations|join:, }' },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: orgsRolesSet.id,
      cli: { positional: ['org', 'name'], capabilities: [] },
      complete: { org: orgs },
      render: { _tag: 'Text', lines: ['role {name}: {operations|join:, }'] },
    },
    {
      _tag: 'Tool',
      operation: orgsRolesRemove.id,
      destructive: true,
      cli: { positional: ['org', 'name'], capabilities: [] },
      complete: { org: orgs },
      // `removed: false` is an answer, not a failure: the role a member still holds cannot go, and the line says so.
      render: { _tag: 'Text', lines: ['role {name} {removed|yes:removed from}{removed|no:still in} {org}'] },
    },
    {
      _tag: 'Tool',
      operation: membersList.id,
      cli: { positional: ['org'], capabilities: [] },
      complete: { org: orgs },
      render: {
        _tag: 'Table',
        columns: [
          // What the 80-column output audit asked for: who, what they may do, and since when. The id stays whole and a
          // display name rides beside it; the project scope belongs to the role it narrows, not to a column of its own.
          { label: 'MEMBER', value: '{participant}[[ ({name})]]' },
          { label: 'ROLE', value: '{role}[[ in {project}]][[ → {reportsTo}]]' },
          { label: 'JOINED', value: '{addedAt|time}' },
        ],
        empty: 'no members in {@input.org}\nnext: notre members add {@input.org} <participant> --role member',
      },
    },
    {
      _tag: 'Tool',
      operation: membersAdd.id,
      cli: { positional: ['org', 'participant'], capabilities: [] },
      complete: { org: orgs },
      render: { _tag: 'Text', lines: [membership] },
    },
    {
      _tag: 'Tool',
      operation: membersUpdate.id,
      cli: { positional: ['org', 'participant'], capabilities: [] },
      complete: { org: orgs },
      render: { _tag: 'Text', lines: [membership] },
    },
    {
      _tag: 'Tool',
      operation: membersRemove.id,
      destructive: true,
      cli: { positional: ['org', 'participant'], capabilities: [] },
      complete: { org: orgs },
      render: { _tag: 'Text', lines: ['{participant} {removed|yes:removed from}{removed|no:was not in} {org}'] },
    },
    {
      _tag: 'Tool',
      operation: membersInvite.id,
      cli: { positional: ['org'], capabilities: [] },
      complete: { org: orgs },
      render: {
        _tag: 'Text',
        lines: [
          'invitation to {invitation.org} as {invitation.role}, valid until {invitation.expiresAt|time}:',
          '{code}',
          '[[link for a browser: {link}]]',
          { status: 'The code and the link are shown once. The invitee opens the link, or runs: notre members accept <code>' },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: membersInvitations.id,
      cli: { positional: ['org'], capabilities: [] },
      complete: { org: orgs },
      render: {
        _tag: 'Table',
        columns: [
          { label: 'id', value: '{id}' },
          { label: 'role', value: '{role}' },
          { label: 'expires', value: '{expiresAt|time}' },
          { label: 'accepted by', value: '{acceptedBy|default:-}' },
          { label: 'revoked', value: '{revokedAt|time|default:-}' },
        ],
        empty: 'no invitations',
      },
    },
    {
      _tag: 'Tool',
      operation: membersUninvite.id,
      destructive: true,
      cli: { positional: ['id'], capabilities: [] },
      // The invitation comes back as it was, revocation included: what a reader needs is who it was for and that the code
      // is dead now, then the command that mints a new one.
      render: {
        _tag: 'Text',
        lines: [
          'revoked the invitation to {invitation.org} as {invitation.role}: {invitation.id}',
          'removed {removed} membership(s) that joined through it',
          { status: 'The code stops working now; `notre members invite <org>` mints a new one.' },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: membersJoins.id,
      cli: { capabilities: [] },
      render: {
        _tag: 'Table',
        columns: [
          { label: 'match words', value: '{matchCode}' },
          { label: 'invitation', value: '{invitation}' },
          { label: 'device', value: '{device|default:-}' },
          { label: 'expires', value: '{expiresAt|time}' },
        ],
        empty: 'nobody is waiting to join',
      },
    },
    {
      _tag: 'Tool',
      operation: membersJoinDecide.id,
      cli: { positional: ['code'], capabilities: [] },
      render: { _tag: 'Text', lines: ['{decision} the browser showing {join.matchCode} (invitation {join.invitation})'] },
    },
    {
      _tag: 'Tool',
      operation: membersCode.id,
      cli: { positional: ['id'], capabilities: [] },
      render: {
        _tag: 'Text',
        lines: [
          'one-time code for invitation {invitation}, valid until {expiresAt|time}:',
          '{code}',
          { status: 'Shown once. Whoever types it at <origin>/join joins at once: give it only to the person you mean.' },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: membersPassphrase.id,
      cli: { positional: ['id'], capabilities: [] },
      render: {
        _tag: 'Text',
        lines: [
          'passphrase for invitation {invitation}, valid until {expiresAt|time}:',
          '{passphrase}',
          'type it at {joinUrl}',
          '[[turned away {cancelled} browser(s) still waiting on the old one]]',
          { status: 'Shown once. Each browser that types it waits for you: `notre members joins`, then `notre members join-decide`.' },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: membersLend.id,
      cli: { positional: ['participant'], capabilities: [] },
      render: {
        _tag: 'Table',
        columns: [
          { label: 'person', value: '{participant}' },
          { label: 'account', value: '{account}' },
        ],
        empty: 'nothing lent: their agents run on no account of yours',
      },
    },
    {
      _tag: 'Tool',
      operation: membersLent.id,
      cli: { capabilities: [] },
      render: {
        _tag: 'Table',
        columns: [
          { label: 'person', value: '{participant}' },
          { label: 'account', value: '{account}' },
          { label: 'lent by', value: '{lentBy}' },
          { label: 'since', value: '{lentAt|time}' },
        ],
        empty: 'nothing lent: a friend\'s agents run on no account of yours\nnext: notre members lend <person> --accounts <account>',
      },
    },
    {
      _tag: 'Tool',
      operation: orgsBootstrap.id,
      cli: { capabilities: [] },
      render: {
        _tag: 'Text',
        lines: [
          '{created|yes:membership is on: created {org.name}}{created|no:nothing changed}',
          '[[{losing.length} known participant(s) lose access]]',
          { status: '{created|no:Run again with --confirm to turn membership on.}' },
        ],
      },
    },
    { _tag: 'Tool', operation: membersAccept.id, cli: { positional: ['code'], capabilities: [] }, render: { _tag: 'Text', lines: [membership] } },
    {
      _tag: 'Tool',
      operation: membersMe.id,
      cli: { capabilities: [] },
      render: {
        _tag: 'Text',
        lines: [
          'you are {participant}[[ (acting for {subject})]]',
          'membership is {enforced|yes:on}{enforced|no:off: no organization exists}',
          '{installationOwner|yes:you own this installation}',
          { each: 'memberships', lines: ['  {role} in {org}[[ (project {project})]]'] },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: membersCandidates.id,
      cli: { capabilities: [] },
      complete: { org: orgs },
      render: {
        _tag: 'Table',
        columns: [
          { label: 'participant', value: '{participant}' },
          { label: 'source', value: '{source}' },
          { label: 'name', value: '{name|default:-}' },
          { label: 'member', value: '{member|yes:yes}{member|no:}' },
        ],
        empty: 'no known identities',
      },
    },
    { _tag: 'Tool', operation: threadsAccess.id, cli: { positional: ['thread'], capabilities: [] }, render: { _tag: 'Text', lines: access } },
    {
      _tag: 'Tool',
      operation: threadsRuleShared.id,
      cli: { capabilities: [] },
      render: {
        _tag: 'Table',
        columns: [
          { label: 'thread', value: '{thread}' },
          { label: 'shared with', value: '{teams|join:, }' },
        ],
        empty: 'no thread is shared by a project rule',
      },
    },
    { _tag: 'Tool', operation: threadsShare.id, cli: { positional: ['thread'], capabilities: [] }, render: { _tag: 'Text', lines: access } },
    { _tag: 'Tool', operation: threadsUnshare.id, cli: { positional: ['thread'], capabilities: [] }, render: { _tag: 'Text', lines: access } },
    { _tag: 'Tool', operation: threadsApprovalsSet.id, cli: { positional: ['thread'], capabilities: [] }, render: { _tag: 'Text', lines: access } },
    {
      _tag: 'Tool',
      operation: orgsRulesList.id,
      cli: { capabilities: [] },
      render: {
        _tag: 'Table',
        rows: 'rules',
        columns: [
          { label: 'PROJECT', value: '{project}' },
          { label: 'SHARED WITH', value: '{org}' },
          { label: 'AS', value: '{role}' },
          { label: 'SET', value: '{setBy}, {setAt|time}' },
        ],
        empty: 'no project rules: new threads stay private\nnext: notre orgs rules set <org> <project> --role viewer',
      },
    },
    {
      _tag: 'Tool',
      // The `confirm` field makes the CLI ask first (`--yes` answers), and the question carries the description: new threads only.
      operation: orgsRulesSet.id,
      cli: { positional: ['org', 'project'], capabilities: [] },
      complete: { org: orgs },
      render: { _tag: 'Text', lines: ['new threads of {project} are shared with {org} as {role}; existing threads are not touched'] },
    },
    {
      _tag: 'Tool',
      operation: orgsRulesRemove.id,
      destructive: true,
      cli: { positional: ['org', 'project'], capabilities: [] },
      complete: { org: orgs },
      render: {
        _tag: 'Text',
        lines: [
          '{removed|yes:removed}{removed|no:there was no rule}: new threads of {project} are not shared with {org}',
          '{removed|yes:threads it already shared keep their grants}',
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: threadsKeepPrivate.id,
      cli: { positional: ['thread'], capabilities: [] },
      render: { _tag: 'Text', lines: ['{thread} is private; project rules will not share it again', ...access.slice(2)] },
    },
    // Plugin seams, never a tool: a person or an agent that could call them would add or drop an organization's
    // members by hand, past the team's signed roster, or list who manages a thread they may not see (PR #82 review,
    // must-fix 4: they had no entry at all, so nothing said they stay off every channel).
    {
      _tag: 'Internal',
      operation: membersAdmit.id,
      reason:
        'plugin seam: the web sign-in plugin admits a person the installation owner let in through an invitation link; a caller with it could spend an invitation for anyone',
    },
    {
      _tag: 'Internal',
      operation: orgsTeamsRecord.id,
      reason: "plugin seam: the team plugin records a team it created, joined or listed as an organization that follows the team's signed roster",
    },
    {
      _tag: 'Internal',
      operation: orgsTeamsForget.id,
      reason: 'plugin seam: the team plugin removes the organization of a team this installation left or ended',
    },
    {
      _tag: 'Internal',
      operation: threadsManagers.id,
      reason: "plugin seam: the invites plugin raises a phone's request to join a thread to whoever manages it; the list names people the caller may not see",
    },
  ],
})
