import { Schema } from 'effect'

/**
 * Who must approve an agent's workspace change in a turn someone other than the thread's sharer started (multiplayer
 * D48). The sharer (the thread's creator, or the installation owner) keeps full access, as locally. `everyone` (default,
 * D39: approval required for everyone but the owner): every other person's turn asks; `by-role`: a turn asks unless its
 * person holds `approve` on the thread, since they could approve it themselves; `nobody`: every turn runs as the
 * sharer's would.
 */
export const ApprovalPolicy = Schema.Literals(['everyone', 'by-role', 'nobody'])
export type ApprovalPolicy = typeof ApprovalPolicy.Type
export const defaultApprovalPolicy: ApprovalPolicy = 'everyone'

/** `plugins.builtin.members.config`: decoded once at boot, read by `makeMembersPlugin`. */
export const MembersOptions = Schema.Struct({
  /**
   * Participant ids that own every organization and every thread on this installation, also before any organization
   * exists. The runtime adds the configured `participant` (default `local`), so the person at the keyboard keeps today's
   * behavior with zero config.
   */
  owners: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)).annotate({
    description:
      'Participant ids that own every organization and every thread on this installation, also before any organization exists. The runtime adds the configured `participant` (default `local`), so the person at the keyboard owns everything with no setup.',
  }),
  /** What a new thread is when nobody shared or unshared it: `shared` (default, every member of its organization by role) or `private`. */
  defaultVisibility: Schema.optionalKey(Schema.Literals(['shared', 'private'])).annotate({
    description: 'What a new thread is when nobody shared or unshared it: `shared` (default, every member of its organization by role) or `private`.',
  }),
  /** Who needs approval in a thread nobody chose for (D39): `everyone` (default), `by-role` or `nobody`. Share sets one thread's. */
  defaultApprovals: Schema.optionalKey(ApprovalPolicy).annotate({
    description:
      "Whose agent changes wait for the owner in a thread nobody chose for: `everyone` (default: anyone else's turn asks), `by-role` (it asks unless that person may approve) or `nobody`. A thread's own choice is set from its Share dialog.",
  }),
  /** How long the membership snapshot a guard decides on is trusted before it is read again (changes made in this process apply at once). Default 1000. */
  cacheMillis: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3_600_000 }))).annotate({
    description:
      'How long the membership snapshot a guard decides on is trusted before it is read again (changes made in this process apply at once). Default 1000.',
  }),
  /** How long an invitation code stays valid when `members.invite` names no `ttlMs`. Default 7 days. */
  invitationTtlMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 60_000, maximum: 31_536_000_000 }))).annotate({
    description: 'How long an invitation code stays valid when `members.invite` names no `ttlMs`. Default 7 days.',
  }),
  /** Whether a friend (role friend) may start and steer agents. Off by default: a friend reads and comments only, and no account of this installation runs for them. */
  friendAgents: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'Whether a friend (role friend) may start and steer agents. Off by default: a friend reads and comments only, and no account of this installation runs for them. On, it takes effect only once the OS sandbox keeps a shell away from this installation’s home, tokens and provider sign-ins: today’s `tools.sandbox` enforce mode lets a shell read them, so a friend still reads and comments only, and a refused agent call says why.',
  }),
})
export type MembersOptions = typeof MembersOptions.Type
