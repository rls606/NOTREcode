import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { KeyAnswer, KeyOverview, KeyRequest, KeyRequestRefused } from './holder/shapes.ts'

/**
 * Sharing a `secret:ALIAS` with another of the owner's machines, one run at a time. A grant is secret × machine ×
 * scope; a person approves it; a worker resolves it per run over the signed peer channel and gets an envelope only its
 * run key opens; every resolution leaves an audit row without the value. See `plans/work/secret-sharing-plan.md`.
 */

const Alias = Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/), Schema.isMaxLength(120))
const Id = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200))
/** The run kind a grant allows: `fleet`, `bridge`, `agent` or a plugin id. Matched exactly. */
const Scope = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9.-]*$/), Schema.isMaxLength(64))
const Note = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(500))
const Base64UrlText = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]+$/), Schema.isMaxLength(200))
const Millis = Schema.Int

const sharingFailureReasons = [
  'not-owner',
  'unknown-grant',
  'no-grant',
  'not-owner-rooted',
  'unknown-secret',
  'lease-ended',
  'owner-refused',
  'owner-unreachable',
  'invalid',
  'storage',
] as const

export class SharingFailure extends Schema.TaggedError<SharingFailure>()('SharingFailure', {
  reason: Schema.Literals(sharingFailureReasons),
  message: Schema.String,
  hint: Schema.String,
}) {}

export const GrantState = Schema.Literals(['proposed', 'active', 'revoked'])
export type GrantState = typeof GrantState.Type

export const Grant = Schema.Struct({
  id: Id,
  secret: Alias,
  /** The machine: its installation key (`did:key:…`) its signed peer requests carry, or `fleet:<worker>` for a fleet worker. */
  machine: Id,
  /** What a person calls the machine (`my-laptop`); the key is what is checked. */
  machineLabel: Schema.NullOr(Schema.String),
  scope: Scope,
  state: GrantState,
  note: Schema.NullOr(Schema.String),
  proposedBy: Schema.String,
  createdAt: Millis,
  approvedAt: Schema.NullOr(Millis),
  approvedBy: Schema.NullOr(Schema.String),
  revokedAt: Schema.NullOr(Millis),
  lastUsedAt: Schema.NullOr(Millis),
})
export type Grant = typeof Grant.Type

export const AuditEntry = Schema.Struct({
  id: Schema.Int,
  secret: Schema.String,
  machine: Schema.String,
  scope: Schema.String,
  run: Schema.String,
  lease: Schema.NullOr(Schema.String),
  outcome: Schema.Literals(['granted', 'refused']),
  reason: Schema.NullOr(Schema.String),
  at: Millis,
})
export type AuditEntry = typeof AuditEntry.Type

/** An envelope sealed to the run's own key: drop's sealing (X25519, HKDF-SHA-256, AES-256-GCM), header as AAD. */
export const SealedSecret = Schema.Struct({
  secret: Alias,
  envelope: Schema.Struct({
    v: Schema.Literal(1),
    ephemeral: Base64UrlText,
    salt: Base64UrlText,
    nonce: Base64UrlText,
    ciphertext: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]+$/), Schema.isMaxLength(20_000)),
    header: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]+$/), Schema.isMaxLength(1_000)),
  }),
})
export type SealedSecret = typeof SealedSecret.Type

export const secretsGrantsList = defineOperation({
  id: 'secrets.grants.list',
  kind: 'query',
  exposure: ['admin'],
  description:
    'Every secret grant this installation holds: which secret, which machine, which run kind (scope), whether it is proposed, active or revoked, who approved it and when it was last used. Never a value. Filter by `secret`, `machine` or `state`. Read-only.',
  input: Schema.Struct({
    secret: Schema.optionalKey(Alias),
    machine: Schema.optionalKey(Id),
    state: Schema.optionalKey(GrantState),
  }),
  output: Schema.Struct({ grants: Schema.Array(Grant) }),
  error: SharingFailure,
})

export const secretsGrantsPropose = defineOperation({
  id: 'secrets.grants.propose',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Propose sharing one `secret:ALIAS` with one machine (its installation key, `did:key:…`, or `fleet:<worker>` for a fleet worker) for one run kind (`scope`: `fleet`, `bridge`, `agent`, a plugin id). The grant waits as `proposed` until a person who owns this installation approves it (`secrets.grants.approve`); proposing the same grant twice answers the existing one. Runs only when the person asked.',
  input: Schema.Struct({
    secret: Alias,
    machine: Id,
    scope: Scope,
    machineLabel: Schema.optionalKey(Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(120))),
    note: Schema.optionalKey(Note),
  }),
  output: Schema.Struct({ grant: Grant }),
  error: SharingFailure,
})

export const secretsGrantsApprove = defineOperation({
  id: 'secrets.grants.approve',
  kind: 'mutation',
  exposure: ['admin'],
  personOnly: {
    step: 'approve it with `notre secrets grants approve <id>`',
    undo: 'revoke the grant with `notre secrets grants revoke <id> --confirm`',
    stays: 'leaves-machine',
    guests: 'refused',
  },
  description:
    'Approve a proposed secret grant, so that machine may resolve that secret for runs of that kind. Only a person decides it, also in full access, because it lets a secret leave this machine: an agent is refused with the command the person runs. Runs only when the person asked.',
  input: Schema.Struct({ id: Id }),
  output: Schema.Struct({ grant: Grant }),
  error: SharingFailure,
})

export const secretsGrantsRevoke = defineOperation({
  id: 'secrets.grants.revoke',
  kind: 'mutation',
  exposure: ['admin'],
  personOnly: {
    optIn: 'confirm',
    step: 'revoke it with `notre secrets grants revoke <id> --confirm`',
    undo: 'propose the grant again, then approve it',
    guests: 'refused',
  },
  description:
    'Revoke a secret grant: the machine can no longer resolve the secret, and the leases its running processes hold end, so those processes stop at their next lease check. Without `confirm: true` it answers what it would revoke and changes nothing. A person revokes it, or the owner’s own agent in full access, which tells the owner. Runs only when the person asked.',
  input: Schema.Struct({
    id: Id,
    confirm: Schema.optionalKey(
      Schema.Literal(true).annotate({ description: 'True revokes the grant; absent answers what it would stop and changes nothing.' }),
    ),
  }),
  output: Schema.Struct({ grant: Grant, leases: Schema.Int, applied: Schema.Boolean }),
  error: SharingFailure,
})

export const secretsAudit = defineOperation({
  id: 'secrets.audit',
  kind: 'query',
  exposure: ['admin'],
  description:
    'Every secret resolution another machine asked for, newest first: secret, machine, run kind, run, lease, granted or refused and why, and when. Never a value, its length or a hash. Read-only.',
  input: Schema.Struct({
    secret: Schema.optionalKey(Alias),
    machine: Schema.optionalKey(Id),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
  }),
  output: Schema.Struct({ entries: Schema.Array(AuditEntry) }),
  error: SharingFailure,
})

const RunIdentity = Schema.Struct({
  id: Id,
  /** The participant the run is rooted at, on the machine that runs it: what the owner-rooted check reads. */
  owner: Id,
})

export const secretsShareResolve = defineOperation({
  id: 'secrets.share.resolve',
  kind: 'mutation',
  description:
    'Peer-facing: another machine resolves secrets for one of its runs. Checks an active grant for each secret, the calling machine (from its signed request) and the run kind, and that the run is rooted at this installation’s owner; answers each value sealed to the run key in `key` and one lease, and records an audit row per secret. Internal: only the peer channel calls it. Runs only when a granted machine asks for one of its runs.',
  input: Schema.Struct({
    secrets: Schema.Array(Alias).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
    scope: Scope,
    run: RunIdentity,
    /** The run's ephemeral X25519 public key, base64url: only that run's process memory can open the answer. */
    key: Base64UrlText,
  }),
  output: Schema.Struct({ lease: Id, expiresAt: Millis, sealed: Schema.Array(SealedSecret) }),
  error: SharingFailure,
})

export const secretsShareLease = defineOperation({
  id: 'secrets.share.lease',
  kind: 'query',
  description:
    'Peer-facing: whether one lease the calling machine holds is still live. A revoked grant ends its leases, and the worker stops the process that holds one. Internal: only the peer channel calls it. Read-only.',
  input: Schema.Struct({ lease: Id }),
  output: Schema.Struct({ live: Schema.Boolean }),
  error: SharingFailure,
})

/** A machine a grant could name, as the share form's picker lists it. */
export const SecretMachine = Schema.Struct({
  /** The id a grant names: a peer's installation key (`did:key:…`), or `fleet:<worker>` for a worker its join credential vouches for. */
  id: Id,
  /** What a person calls it: a worker id, or the host a peer publishes. */
  name: Schema.String,
  kind: Schema.Literals(['worker', 'peer']),
  /** Connected now; null when nobody checked (a peer is not probed). */
  online: Schema.NullOr(Schema.Boolean),
})
export type SecretMachine = typeof SecretMachine.Type

export const secretsMachines = defineOperation({
  id: 'secrets.machines',
  kind: 'query',
  exposure: ['admin'],
  description:
    'The machines a secret could be shared with: the fleet workers this installation coordinates and the federation peers that shared something with it, each with its installation key when known, its name, its kind (worker or peer) and whether it is connected (null when unknown). Never this installation itself. Plugins add their machines; empty when none is loaded. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Array(SecretMachine),
  error: SharingFailure,
})

const SecretBinding = Schema.Struct({
  secret: Alias,
  /** The environment variable the process reads it from; the alias by default. */
  env: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/), Schema.isMaxLength(120))),
})

export const secretsRun = defineOperation({
  id: 'secrets.run',
  kind: 'mutation',
  asksAs: 'runs a program with shared secrets',
  exposure: ['admin'],
  description:
    'Run one program with secrets another machine shares with this one, as `op run` does: the values are resolved for this run from the owner installation at `owner` (its URL), held in memory, put in the program’s environment only, and masked in its stdout and stderr. Waits while the owner is unreachable (never a cached value); stops the program when its lease ends. Runs only when the person asked.',
  input: Schema.Struct({
    owner: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(500)),
    scope: Scope,
    secrets: Schema.Array(SecretBinding).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
    command: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
    cwd: Schema.optionalKey(Schema.String),
    /** How long to wait for an unreachable owner before giving up, in milliseconds. */
    waitMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 86_400_000 }))),
  }),
  output: Schema.Struct({
    exitCode: Schema.NullOr(Schema.Int),
    stdout: Schema.String,
    stderr: Schema.String,
    lease: Schema.String,
    /** How many times the owner could not be reached before it answered. */
    waited: Schema.Int,
    stoppedBy: Schema.NullOr(Schema.Literals(['lease-ended'])),
  }),
  error: SharingFailure,
})

export const secretsRequest = defineOperation({
  id: 'secrets.request',
  kind: 'mutation',
  description:
    'Send one HTTPS request with a key you never see: name the key and the address, and this machine’s key holder adds the key, sends the request and answers the status and the text with the key taken out. Works only for the host, paths and methods a person allowed for that key (`secrets.keys` lists them); anything else is refused and written down. A redirect is refused, never followed. Sends real requests: one that changes something runs only when the person asked.',
  input: KeyRequest,
  output: KeyAnswer,
  error: KeyRequestRefused,
})

export const secretsKeys = defineOperation({
  id: 'secrets.keys',
  kind: 'query',
  description:
    'The keys `secrets.request` can use on this machine: for each its name, host, methods, paths and rate, whether all use is stopped, and the latest uses and refusals, newest first. Never a value. Read-only.',
  input: Schema.Struct({ limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))) }),
  output: KeyOverview,
  error: KeyRequestRefused,
})

export const secretsStop = defineOperation({
  id: 'secrets.stop',
  kind: 'mutation',
  description:
    'Stop all use of keys on this machine at once. It stays stopped across restarts, and only a person can end it, with the key holder’s own `resume` command. A request already sent finishes. Runs only when the person asked.',
  input: Schema.Struct({}),
  output: Schema.Struct({ stopped: Schema.Literal(true) }),
  error: KeyRequestRefused,
})

export const sharingOperations = [
  secretsGrantsList,
  secretsGrantsPropose,
  secretsGrantsApprove,
  secretsGrantsRevoke,
  secretsAudit,
  secretsMachines,
  secretsShareResolve,
  secretsShareLease,
  secretsRun,
  secretsRequest,
  secretsKeys,
  secretsStop,
] as const
