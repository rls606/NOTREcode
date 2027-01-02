import { defineOperation } from '@notrecode/kernel/operation'
import { ModelRequest, TokenUsage } from '@notrecode/models/contracts'
import { Schema } from 'effect'

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Positive = Schema.Int.check(Schema.isGreaterThan(0))

/** A pool's local name. Peers address it by its resource id, `notre://<coordinator key>/pool/<id>`. */
const PoolName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9._-]{0,63}$/, { message: 'a pool id is lowercase letters, digits, ".", "_" or "-", at most 64 characters' }),
)

/** A pool id or its `notre://…/pool/<id>` resource id: every operation taking a pool accepts both. */
const PoolRef = Schema.NonEmptyString

/** Which offer a lease picks among those that match: one `pools.rank` impl per policy, plugins add more. */
const PolicyName = Schema.NonEmptyString

/**
 * Reciprocity, the default admit guard on `pools.lease`: a member may take at most `k × given + grace` normalized
 * units. `k: 0` turns it off (nobody may take more than the grace); omit the field to not check at all.
 */
export const Reciprocity = Schema.Struct({
  k: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1_000 })),
  grace: Count,
})
export type Reciprocity = typeof Reciprocity.Type

/**
 * How much of the lender's capacity a borrower may spend: an amount once, a share of the lender's plan window
 * (`accounts.quota`), or an amount that comes back every period. Every spend is recorded against the grant it counted
 * against, so a share never eats the lender's own window and an allowance never leaks into the next period.
 */
export const CapacityGrant = Schema.Union([
  Schema.TaggedStruct('Fixed', { amount: Positive }),
  Schema.TaggedStruct('Percent', {
    /** The lender's plan window: its size is the 100% the `percent` is taken from. */
    of: Schema.Literal('window'),
    percent: Schema.Number.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
  }),
  Schema.TaggedStruct('Recurring', {
    amount: Positive,
    /** The period the amount resets on: UTC days, weeks starting on Monday, and calendar months. */
    every: Schema.Literals(['day', 'week', 'month']),
  }),
])
export type CapacityGrant = typeof CapacityGrant.Type

export const Pool = Schema.Struct({
  id: PoolName,
  /** `notre://<coordinator key>/pool/<id>`; `null` when the installation has no key (no SQL, a bare kernel). */
  resource: Schema.NullOr(Schema.String),
  name: Schema.String,
  /** The installation that keeps this pool's members, offers, leases and ledger (the single writer). */
  coordinator: Schema.String,
  /** The participant that created it: it alone invites peers. */
  owner: Schema.String,
  /** The coordinator's own participant (a did:key): owners grant it `pools.execute` on their offers. `null` without federation. */
  agent: Schema.NullOr(Schema.String),
  policy: PolicyName,
  reciprocity: Schema.NullOr(Reciprocity),
  /** Longest lease, also the default `ttlMs`. */
  maxLeaseMs: Positive,
  createdAt: Count,
})
export type Pool = typeof Pool.Type

export const Member = Schema.Struct({
  pool: PoolName,
  /** A participant id: a `did:key` for a peer's participant, a local id otherwise. */
  member: Schema.String,
  /** The installation the member's offers run on; `null` for a participant of the coordinator itself. */
  installation: Schema.NullOr(Schema.String),
  joinedAt: Count,
})
export type Member = typeof Member.Type

/** Compute capacity: worker labels a command may require and how many may run at once. */
const ComputeCapacity = Schema.TaggedStruct('Compute', {
  labels: Schema.Array(Schema.NonEmptyString),
  slots: Positive,
})

/** A plan window the owner keeps for themselves: no call runs once the account's `window` reading passes `maxPercent`. */
const QuotaLimit = Schema.Struct({
  /** A window id (`five_hour`) or kind (`session`, `weekly`, `monthly`); `*` for the fullest plan window. */
  window: Schema.NonEmptyString,
  maxPercent: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
})
type QuotaLimit = typeof QuotaLimit.Type

/**
 * Model capacity: calls to `model` (or every model of the provider for `provider/*`) on the owner's account. The call
 * runs on the owner's installation through `models.invoke` with the account pinned; only the result comes back.
 */
const ModelCapacity = Schema.TaggedStruct('Model', {
  provider: Schema.NonEmptyString,
  model: Schema.NonEmptyString,
  /** The owner's `models.account` / ai-accounts id; omitted: whatever the owner's routing picks. Never leaves the owner. */
  account: Schema.optionalKey(Schema.NonEmptyString),
  /** `subscription` accounts (a consumer plan) need `acceptTermsRisk: true`: pooling them may break the provider's terms. */
  billing: Schema.Literals(['api', 'subscription']),
  quota: Schema.optionalKey(Schema.Array(QuotaLimit)),
})

export const Capacity = Schema.Union([ComputeCapacity, ModelCapacity])
export type Capacity = typeof Capacity.Type

export const OfferInput = Schema.Struct({
  capacity: Capacity,
  /** How many leases may hold it at once (the semaphore). Default: the compute slots, 1 for a model. */
  concurrency: Schema.optionalKey(Positive),
  /** Multiplier on the units a use costs the taker and credits the giver; `cheapest` ranks by it. Default 1. */
  price: Schema.optionalKey(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1_000 }))),
  /** Required for `billing: subscription`; no default. */
  acceptTermsRisk: Schema.optionalKey(Schema.Boolean),
})

/**
 * Set by a member's installation when it forwards its offer to a remote coordinator: the offer's resource id
 * (`notre://<owner>/pool-offer/<id>`) and the invitation granting the coordinator's participant `pools.execute` on it.
 */
const OfferDelegate = Schema.Struct({ offer: Schema.NonEmptyString, invitation: Schema.Json })
export type OfferInput = typeof OfferInput.Type

export const Offer = Schema.Struct({
  id: Schema.String,
  pool: PoolName,
  /** The member who gives it (and is credited). */
  owner: Schema.String,
  /** The installation that runs it. */
  installation: Schema.String,
  capacity: Capacity,
  concurrency: Positive,
  price: Schema.Number,
  /** Leases holding it now. */
  active: Count,
  state: Schema.Literals(['open', 'withdrawn']),
  /** Shown for subscription capacity: what the owner accepted. */
  warning: Schema.NullOr(Schema.String),
  offeredAt: Count,
})
export type Offer = typeof Offer.Type

export const LeaseLimits = Schema.Struct({
  /** Normalized units (tokens for a model, slot-seconds × 1000 for compute, times the offer's price). */
  units: Schema.optionalKey(Positive),
  calls: Schema.optionalKey(Positive),
})
export type LeaseLimits = typeof LeaseLimits.Type

export const LeaseUsed = Schema.Struct({ units: Count, calls: Count })
export type LeaseUsed = typeof LeaseUsed.Type

/** What the coordinator signs: the owner's installation checks it before it runs anything under the lease. */
export const LeaseGrant = Schema.Struct({
  id: Schema.String,
  pool: PoolName,
  /** The pool resource id, so the owner can check the signer is the pool's coordinator. */
  resource: Schema.NullOr(Schema.String),
  offer: Schema.String,
  holder: Schema.String,
  issuedAt: Count,
  expiresAt: Count,
  limits: LeaseLimits,
})
export type LeaseGrant = typeof LeaseGrant.Type

export const Lease = Schema.Struct({
  ...LeaseGrant.fields,
  used: LeaseUsed,
  state: Schema.Literals(['active', 'released', 'expired', 'exhausted']),
  /** The coordinator installation's did:key signature over the grant; `null` without a key. */
  signature: Schema.NullOr(Schema.String),
})
export type Lease = typeof Lease.Type

/** Where a receipt's numbers come from: a `usage.record` the model call wrote, its `Finish` part, or `fleet.run`'s duration. */
const MeasuredBy = Schema.Literals(['usage.record', 'finish', 'fleet.run'])

export const ReceiptBody = Schema.Struct({
  id: Schema.String,
  pool: PoolName,
  lease: Schema.String,
  offer: Schema.String,
  /** The member who gave the capacity. */
  giver: Schema.String,
  /** The lease holder who took it. */
  taker: Schema.String,
  resource: Schema.Literals(['compute', 'model']),
  measuredBy: MeasuredBy,
  /** False when the provider reported no usage (an estimate or an opaque subscription quota). */
  measured: Schema.Boolean,
  tokens: Count,
  costMicros: Count,
  slotMillis: Count,
  units: Count,
  at: Count,
  /** The installation that ran it and signs the receipt. */
  signer: Schema.String,
})
export type ReceiptBody = typeof ReceiptBody.Type

export const Receipt = Schema.Struct({ ...ReceiptBody.fields, signature: Schema.NullOr(Schema.String), verified: Schema.Boolean })
export type Receipt = typeof Receipt.Type

export const LedgerRow = Schema.Struct({
  member: Schema.String,
  given: Count,
  taken: Count,
  /** given − taken. */
  balance: Schema.Int,
  /** What `pools.lease` still admits under the reciprocity policy; `null` without one. */
  allowance: Schema.NullOr(Count),
})
export type LedgerRow = typeof LedgerRow.Type

/** What a model call through a lease returns: the collected answer, never the stream or the owner's account. */
export const ModelResult = Schema.Struct({
  text: Schema.String,
  toolCalls: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, params: Schema.Json })),
  model: Schema.String,
  usage: TokenUsage,
  measured: Schema.Boolean,
})
export type ModelResult = typeof ModelResult.Type

const CommandOutcome = Schema.Struct({
  exitCode: Schema.NullOr(Schema.Number),
  status: Schema.String,
  stdout: Schema.String,
  stderr: Schema.String,
  durationMs: Count,
})

/** A use of a lease. `Model` runs `models.invoke`; `Command` runs `fleet.run` on a worker with the offer's labels. */
export const Use = Schema.Union([
  Schema.TaggedStruct('Model', { request: ModelRequest }),
  Schema.TaggedStruct('Command', { command: Schema.NonEmptyString, timeoutMs: Schema.optionalKey(Positive) }),
])
export type Use = typeof Use.Type

export const UseOutput = Schema.Union([Schema.TaggedStruct('Model', { result: ModelResult }), Schema.TaggedStruct('Command', { result: CommandOutcome })])
export type UseOutput = typeof UseOutput.Type

const UseResult = Schema.Struct({ output: UseOutput, receipt: Receipt, lease: Lease })
type UseResult = typeof UseResult.Type

export class PoolNotFound extends Schema.TaggedError<PoolNotFound>()('PoolNotFound', { pool: Schema.String, hint: Schema.String }) {}

/** A refusal with its recovery path: not a member, a lease that ran out, reciprocity, terms. */
export class PoolRefused extends Schema.TaggedError<PoolRefused>()('PoolRefused', {
  reason: Schema.Literals([
    'not-member',
    'not-owner',
    'no-capacity',
    'reciprocity',
    'expired',
    'exhausted',
    'released',
    'terms',
    'quota',
    'invalid',
    'unknown-lease',
  ]),
  message: Schema.String,
  hint: Schema.String,
}) {}

export class PoolsFailure extends Schema.TaggedError<PoolsFailure>()('PoolsFailure', { message: Schema.String, hint: Schema.String }) {}

export const PoolsError = Schema.Union([PoolNotFound, PoolRefused, PoolsFailure])

export const poolsCreate = defineOperation({
  id: 'pools.create',
  kind: 'mutation',
  description:
    'Creates a resource pool on this installation (its coordinator) and joins the caller to it. Members contribute compute or model capacity with pools.offer and take it with pools.lease. Runs only when the person asked.',
  input: Schema.Struct({
    id: PoolName,
    name: Schema.optionalKey(Schema.String),
    policy: Schema.optionalKey(PolicyName),
    reciprocity: Schema.optionalKey(Reciprocity),
    maxLeaseMs: Schema.optionalKey(Positive),
  }),
  output: Pool,
  error: PoolsError,
})

export const poolsJoin = defineOperation({
  id: 'pools.join',
  kind: 'mutation',
  description:
    "Joins a pool: a local id, or a peer's `notre://…/pool/<id>` after accepting its invitation (capabilities.accept). Runs only when the person asked.",
  input: Schema.Struct({ pool: PoolRef }),
  output: Schema.Struct({ pool: Pool, member: Member }),
  error: PoolsError,
})

export const poolsLeave = defineOperation({
  id: 'pools.leave',
  kind: 'mutation',
  description:
    "Leaves a pool: the caller's offers are withdrawn and its leases released; the ledger keeps its history. Requires confirm: true. Runs only when the person asked.",
  input: Schema.Struct({ pool: PoolRef, confirm: Schema.Literal(true) }),
  output: Schema.Struct({ pool: PoolName, withdrawn: Count, released: Count }),
  error: PoolsError,
})

export const poolsInvite = defineOperation({
  id: 'pools.invite',
  kind: 'mutation',
  asksAs: 'invites someone to a pool',
  description:
    "Invites a peer's participant (a did:key) into a pool this installation coordinates: signs a federation capability over the pool's resource for the pool operations. Hand the invitation over; the peer runs capabilities.accept then pools.join. Runs only when the person asked.",
  input: Schema.Struct({
    pool: PoolRef,
    grantee: Schema.String.check(Schema.isPattern(/^did:key:z/, { message: 'a peer participant is a did:key (identities.ensure on its installation)' })),
    ttlMs: Schema.optionalKey(Positive),
  }),
  output: Schema.Struct({ resource: Schema.String, invitation: Schema.Json }),
  error: PoolsError,
})

export const poolsList = defineOperation({
  id: 'pools.list',
  kind: 'query',
  description: 'Pools this installation coordinates or has joined, with their members.',
  input: Schema.Struct({}),
  output: Schema.Array(Schema.Struct({ pool: Pool, members: Schema.Array(Member), remote: Schema.Boolean })),
  error: PoolsError,
})

export const poolsOffer = defineOperation({
  id: 'pools.offer',
  kind: 'mutation',
  asksAs: 'offers this machine or an account to a pool',
  description:
    "Contributes capacity to a pool: compute (worker labels, slots) or a model on the caller's own account, which stays on this installation. Runs only when the person asked.",
  input: Schema.Struct({ pool: PoolRef, offer: OfferInput, delegate: Schema.optionalKey(OfferDelegate) }),
  output: Offer,
  error: PoolsError,
})

export const poolsWithdraw = defineOperation({
  id: 'pools.withdraw',
  kind: 'mutation',
  description:
    'Withdraws an offer: no new lease picks it; leases already holding it run until they end. Requires confirm: true. Runs only when the person asked.',
  input: Schema.Struct({ pool: PoolRef, offer: Schema.NonEmptyString, confirm: Schema.Literal(true) }),
  output: Offer,
  error: PoolsError,
})

export const poolsOffers = defineOperation({
  id: 'pools.offers',
  kind: 'query',
  description: "A pool's offers with how many leases hold each.",
  input: Schema.Struct({ pool: PoolRef }),
  output: Schema.Array(Offer),
  error: PoolsError,
})

export const LeaseNeed = Schema.Union([
  Schema.TaggedStruct('Compute', { labels: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)) }),
  Schema.TaggedStruct('Model', { model: Schema.NonEmptyString }),
])
export type LeaseNeed = typeof LeaseNeed.Type

export const poolsLease = defineOperation({
  id: 'pools.lease',
  kind: 'mutation',
  description:
    "Takes capacity from a pool: picks an open offer matching the need by the pool's policy, checks reciprocity, and issues a signed lease until ttlMs with optional limits. Runs only when the person asked.",
  input: Schema.Struct({
    pool: PoolRef,
    need: LeaseNeed,
    ttlMs: Schema.optionalKey(Positive),
    limits: Schema.optionalKey(LeaseLimits),
    /** Estimated units, checked against reciprocity before the lease is issued. Default: limits.units, else 0. */
    estimate: Schema.optionalKey(Count),
  }),
  output: Lease,
  error: PoolsError,
})

export const poolsLeases = defineOperation({
  id: 'pools.leases',
  kind: 'query',
  description: "A pool's leases (active first), with what each used.",
  input: Schema.Struct({ pool: PoolRef, holder: Schema.optionalKey(Schema.String) }),
  output: Schema.Array(Lease),
  error: PoolsError,
})

export const poolsRelease = defineOperation({
  id: 'pools.release',
  kind: 'mutation',
  description: 'Ends a lease before it expires, freeing its offer. Runs only when the person asked.',
  input: Schema.Struct({ pool: PoolRef, lease: Schema.NonEmptyString }),
  output: Lease,
  error: PoolsError,
})

export const poolsUse = defineOperation({
  id: 'pools.use',
  kind: 'mutation',
  asksAs: 'uses a model or runs a command on another installation',
  description:
    "Uses a lease: a model call or a command runs on the offer owner's installation (only the result comes back), is bounded by the lease, and returns a signed receipt. Spends the owner's capacity: runs only when the person or an agent turn asked.",
  input: Schema.Struct({ pool: PoolRef, lease: Schema.NonEmptyString, use: Use }),
  output: UseResult,
  error: PoolsError,
})

/** Coordinator → owner: run one use under a lease the coordinator signed. Not exposed: pools.use calls it. */
export const poolsExecute = defineOperation({
  id: 'pools.execute',
  kind: 'mutation',
  description:
    "Runs one use of a lease on this installation (the offer's owner) and signs the receipt. Called by a pool's coordinator through pools.use. Runs only when the person asked.",
  input: Schema.Struct({ pool: PoolRef, offer: Schema.NonEmptyString, lease: Lease, use: Use }),
  output: Schema.Struct({ output: UseOutput, receipt: Receipt }),
  error: PoolsError,
})

export const poolsReceipts = defineOperation({
  id: 'pools.receipts',
  kind: 'query',
  description: "A pool's signed receipts, newest first, each verified against its signer's did:key.",
  input: Schema.Struct({ pool: PoolRef, lease: Schema.optionalKey(Schema.String), limit: Schema.optionalKey(Positive) }),
  output: Schema.Array(Receipt),
  error: PoolsError,
})

export const poolsLedger = defineOperation({
  id: 'pools.ledger',
  kind: 'query',
  description: 'Per member: normalized units given and taken in a pool, the balance, and what reciprocity still admits.',
  input: Schema.Struct({ pool: PoolRef }),
  output: Schema.Struct({ pool: PoolName, reciprocity: Schema.NullOr(Reciprocity), rows: Schema.Array(LedgerRow) }),
  error: PoolsError,
})

const RankCandidate = Schema.Struct({ offer: Offer, load: Schema.Number })

/** The scheduling seam: one impl per policy name (`matchKey`); returns offer ids best first. */
export const poolsRank = defineOperation({
  id: 'pools.rank',
  kind: 'query',
  description:
    'Orders candidate offers for a lease by a policy (cheapest, least-loaded, owner-first, fair-share). Plugins add policies with another matched impl.',
  input: Schema.Struct({
    policy: PolicyName,
    holder: Schema.String,
    candidates: Schema.Array(RankCandidate),
    given: Schema.Record(Schema.String, Count).annotate({
      description: 'Normalized units each member has given in this pool so far (pools.ledger), keyed by member.',
    }),
  }),
  output: Schema.Array(Schema.String),
  matchKey: input => input.policy,
})

export const operations = [
  poolsCreate,
  poolsJoin,
  poolsInvite,
  poolsLeave,
  poolsList,
  poolsOffer,
  poolsWithdraw,
  poolsOffers,
  poolsLease,
  poolsLeases,
  poolsRelease,
  poolsUse,
  poolsExecute,
  poolsReceipts,
  poolsLedger,
  poolsRank,
] as const

/** What a peer may call on a coordinator (resource field `pool`) or on an offer's owner (`pools.execute`). */
export const peerOperations = [
  poolsJoin.id,
  poolsLeave.id,
  poolsOffer.id,
  poolsWithdraw.id,
  poolsOffers.id,
  poolsLease.id,
  poolsLeases.id,
  poolsRelease.id,
  poolsUse.id,
  poolsReceipts.id,
  poolsLedger.id,
] as const
