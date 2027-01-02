import { PlanDrift } from '@notrecode/kernel/errors'
import { idempotencyKeyField } from '@notrecode/kernel/idempotency-key'
import { defineOperation } from '@notrecode/kernel/operation'
import { terminalRunStates } from '@notrecode/runtime-contracts/run-state'
import { Effect, Option, Schema, Stream } from 'effect'
import { ApprovalRemember } from './approval.ts'
import {
  CompensationState,
  PendingApproval,
  PendingWait,
  RunFailureAction,
  RunState,
  RunStateFilter,
  RunWaits,
  SlotPlace,
  StoppedBy,
  WaitReason,
} from './run-schemas.ts'

export { PendingApproval, PendingWait, RunState, RunWaits, StoppedBy, WaitReason }

/**
 * What the page starts with of the runs contract: reading a run, following it, answering what it waits for and trying it
 * again. A module of the page's first load comes whole, so the rest of the contract stays in `contracts.ts`, which hands
 * these on: server code and later screens import them from there.
 */

export class RunNotFound extends Schema.TaggedError<RunNotFound>()('RunNotFound', {
  runId: Schema.String,
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(Effect.succeed('Run `notre runs list` and pass the id it prints (a unique prefix of at least 8 characters works too).')),
  ),
}) {}

export class UnknownRunKind extends Schema.TaggedError<UnknownRunKind>()('UnknownRunKind', {
  kind: Schema.String,
  known: Schema.Array(Schema.String),
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(Effect.succeed('Use one of the kinds in `known` (runs.kinds), or enable the plugin that registers this kind.')),
  ),
}) {}

/** The run is not in a state that accepts the request (retry while running, approve with nothing pending, …). */
export class RunStateConflict extends Schema.TaggedError<RunStateConflict>()('RunStateConflict', {
  runId: Schema.String,
  state: RunState,
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(Effect.succeed('Read the run with `notre runs show <id>` and send a request its current state accepts.')),
  ),
}) {}

export class JournalError extends Schema.TaggedError<JournalError>()('JournalError', {
  operation: Schema.String,
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(
      Effect.succeed('Check that the runs database under NOTRECODE_HOME is writable; runs.recover resumes stranded runs from their journal.'),
    ),
  ),
}) {}

/** A driver whose claim was superseded (another process resumed the run) tried to write. Fencing, not a lease. */
export class StaleEpoch extends Schema.TaggedError<StaleEpoch>()('StaleEpoch', {
  runId: Schema.String,
  epoch: Schema.Number,
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(Effect.succeed('Another process resumed this run and drives it now; watch it with runs.watch instead of driving it here.')),
  ),
}) {}

export const RunError = Schema.Union([RunNotFound, UnknownRunKind, RunStateConflict, PlanDrift, JournalError, StaleEpoch])

/**
 * Multiplayer M6: the approve named the digest of a request the run no longer waits on (the call changed after the
 * person read it). Nothing was recorded; the person reads the new request and answers again.
 */
export class ApprovalChanged extends Schema.TaggedError<ApprovalChanged>()('ApprovalChanged', {
  runId: Schema.String,
  approval: Schema.String,
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(Effect.succeed('Changed, review again: read the call with `notre runs get <id>` (or on the card) and approve it once more.')),
  ),
}) {}

export const RunPin = Schema.Struct({ identity: Schema.String, plugins: Schema.Array(Schema.String) })

/**
 * A run no process here may drive as things stand: its project has other settings than the processes that could take it.
 * `why` says so for a person, and `command` runs it with the project's. `untrusted`: nobody trusts `project` yet, and trusting it has the run checked again. `needsYou`: it waits for that command; false while the check is made again by itself.
 */
export const HeldRun = Schema.Struct({
  needsYou: Schema.Boolean,
  why: Schema.String,
  command: Schema.String,
  project: Schema.NullOr(Schema.String),
  untrusted: Schema.Boolean,
})
export type HeldRun = typeof HeldRun.Type

export const RunSummary = Schema.Struct({
  runId: Schema.String,
  kind: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  state: RunState,
  reason: Schema.NullOr(Schema.String),
  /** The next step a failed run offers beside Retry (`RunFailureAction`); absent otherwise. */
  action: Schema.optionalKey(RunFailureAction),
  pendingApproval: Schema.NullOr(PendingApproval),
  /** The timer or event a `waiting` run waits for. */
  pendingWait: Schema.NullOr(PendingWait),
  /** For a turn that waits for a free slot (`runs.maxRunningTurns`): its place in the installation's line; absent otherwise. */
  place: Schema.optionalKey(SlotPlace),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
  /** When it last reported a step it had not reported before (its start until then); a re-drive leaves it. */
  lastActivityAt: Schema.optionalKey(Schema.Number),
  /** The run that started this one with `runChild`; absent for a top-level run. */
  parentRunId: Schema.optionalKey(Schema.String),
  /** The saga compensation of a failed, cancelled or explicitly compensated run; absent when none was decided. */
  compensation: Schema.optionalKey(Schema.Struct({ state: CompensationState, error: Schema.NullOr(Schema.String) })),
  /** The run's timeout; absent without one. */
  timeoutMillis: Schema.optionalKey(Schema.Number),
  /** Who cancelled or paused it: a person, an agent, its deadline, its parent or a service. Absent otherwise. */
  stoppedBy: Schema.optionalKey(StoppedBy),
  /**
   * The agent and model a turn ran, from its input's `agent` and `model` (else `selectedModel`): what a composer reopens a
   * thread on after a restart. Absent when the input names no agent; `model` null when it names none; `account` the
   * account the turn runs or ran on; until it says, its input's (`account`, else `sessionAccount`); absent when none is known.
   */
  agent: Schema.optionalKey(Schema.Struct({ id: Schema.String, model: Schema.NullOr(Schema.String), account: Schema.optionalKey(Schema.String) })),
  /** The fleet worker its input was bound to (`execution.workerId`); absent when it ran here. */
  host: Schema.optionalKey(Schema.String),
  /** For a background-work run (`*.background`): how many background tasks it waits on (`input.tasks`); absent otherwise. */
  backgroundTasks: Schema.optionalKey(Schema.Number),
  /** Set while the run is held back for its project's own settings; absent otherwise. */
  held: Schema.optionalKey(HeldRun),
})
export type RunSummary = typeof RunSummary.Type

export const RunDetail = Schema.Struct({
  ...RunSummary.fields,
  input: Schema.Json,
  output: Schema.NullOr(Schema.Json),
  pin: RunPin,
  activities: Schema.Array(Schema.Struct({ name: Schema.String, committedAt: Schema.Number })),
  /**
   * How many restart recoveries redrove this run: the count a redrive cap reads, held in the run's own row so it
   * survives the restart that would otherwise re-drive it forever.
   */
  redrives: Schema.Number,
})
export type RunDetail = typeof RunDetail.Type

export const RunEventBody = Schema.Union([
  Schema.TaggedStruct('Lifecycle', {
    state: RunState,
    reason: Schema.NullOr(Schema.String),
    pendingApproval: Schema.NullOr(PendingApproval),
    /** Optional: events journaled before durable waits existed have none. */
    pendingWait: Schema.optionalKey(Schema.NullOr(PendingWait)),
    /** On a `cancelled` or `paused` event: who stopped the run. */
    stoppedBy: Schema.optionalKey(StoppedBy),
    /** On the event an approval answer causes: its kind and the participant who answered, so every watcher can say who. */
    answered: Schema.optionalKey(Schema.Struct({ kind: Schema.Literals(['approve', 'reject']), by: Schema.String })),
    /** The run is held back in this state, for `reason`; the next event without it says the hold is over. */
    held: Schema.optionalKey(HeldRun),
    /** On a `failed` event: the next step it offers beside Retry, when the failing plugin declared one. */
    action: Schema.optionalKey(RunFailureAction),
  }),
  Schema.TaggedStruct('Activity', {
    name: Schema.String,
    idempotencyKey: Schema.String,
    /** `skipped`: committed from a `runs.skip` value instead of running. */
    status: Schema.Literals(['started', 'committed', 'failed', 'skipped']),
    error: Schema.NullOr(Schema.String),
    /** 1 for the first attempt; a `retry` schedule adds attempts. Absent on events journaled before retries existed. */
    attempt: Schema.optionalKey(Schema.Number),
    /** On `started`: this attempt's effect could safely run twice, as the plugin declared it then. */
    repeatable: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.TaggedStruct('Progress', {
    key: Schema.String,
    label: Schema.NullOr(Schema.String),
    phase: Schema.Literals(['started', 'succeeded', 'failed']),
    /** A started call that runs in the background: the hung-call watchdog never waits on it. */
    background: Schema.optionalKey(Schema.Boolean),
    /** A started call's own time limit: the hung-call watchdog waits at least this long. */
    timeoutMillis: Schema.optionalKey(Schema.Number),
  }),
  Schema.TaggedStruct('Compensation', { state: CompensationState, steps: Schema.Number, error: Schema.NullOr(Schema.String) }),
])
export type RunEventBody = typeof RunEventBody.Type

export const RunEvent = Schema.Struct({ cursor: Schema.Number, runId: Schema.String, at: Schema.Number, event: RunEventBody })
export type RunEvent = typeof RunEvent.Type

type TerminalRunState = (typeof terminalRunStates)[number]
type RestingRunState = TerminalRunState | 'waitingApproval' | 'waiting' | 'paused'

const restingStates: ReadonlyArray<RestingRunState> = ['waitingApproval', 'waiting', 'paused', ...terminalRunStates]
const terminalSet: ReadonlySet<string> = new Set(terminalRunStates)
const restingSet: ReadonlySet<string> = new Set(restingStates)

/**
 * The lifecycle classes every waiter reads. `terminal`: the run is over for good. `resting`: no driver advances it until
 * something outside answers (an approval, a signal, a resume) or it is over. One list, so a new state is classified once.
 */
export class RunStates {
  /** A parked turn still works. A separate background run only moves the row while waiting for its jobs. */
  static readonly activity = (state: string, held = false, background = false): 'working' | 'waiting' | null => {
    if (background) return state === 'waiting' ? 'waiting' : null
    if (held) return 'waiting'
    if (terminalSet.has(state)) return null
    return state === 'waitingApproval' || state === 'paused' || state === 'queued' ? 'waiting' : 'working'
  }

  static readonly terminal: ReadonlyArray<TerminalRunState> = terminalRunStates
  static readonly resting = restingStates
  static readonly isTerminal = (state: string): state is TerminalRunState => terminalSet.has(state)
  static readonly isResting = (state: string): state is RestingRunState => restingSet.has(state)

  /** The first `runs.watch` entry where the run rests (terminal, parked or paused); none when the stream ends first. */
  static readonly untilResting = <E, R>(stream: Stream.Stream<RunEvent, E, R>): Effect.Effect<Option.Option<RunEvent>, E, R> =>
    stream.pipe(
      Stream.filter(entry => entry.event._tag === 'Lifecycle' && restingSet.has(entry.event.state)),
      Stream.runHead,
    )
}

/** Who answered an approval wait, when: the winner's own answer or the decision the loser reads back. */
export const AnswerDecision = Schema.Struct({ kind: Schema.Literals(['approve', 'reject']), by: Schema.String, at: Schema.Number })

/** `decision` is null only when the wait was never answered (a settled run with no approval in it). */
const Answered = Schema.Struct({ recorded: Schema.Boolean, run: RunSummary, decision: Schema.NullOr(AnswerDecision) })

export { RunFailureAction } from './run-schemas.ts'

export const rePin = Schema.optionalKey(Schema.Boolean)

export const runsRetry = defineOperation({
  id: 'runs.retry',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Retries a failed run: committed activities are skipped, the failed one runs again, a rejection is asked again. Uses the current plugins; `rePin: false` keeps the pinned ones. Runs only when the person asked.',
  input: Schema.Struct({ runId: Schema.String, rePin }),
  output: RunSummary,
  error: RunError,
})

export const approvalKey = Schema.optionalKey(Schema.String).annotate({
  description: 'The pending approval key from runs.get; defaults to the one pending now.',
})

export const runsApprove = defineOperation({
  id: 'runs.approve',
  kind: 'mutation',
  personOnly: {
    step: 'approve it in the thread or with `notre runs approve`',
    undo: 'stop the run',
  },
  exposure: ['default', 'guest'],
  approval: true,
  description:
    'Approves the approval a run waits for and resumes it. Recorded once per wait: a repeat returns `recorded: false`. Without `runId`, answers the only run waiting for approval. `request` binds it to the call with that digest: another one is refused with ApprovalChanged, nothing recorded. The approver is the caller. Runs only when the person asked.',
  input: Schema.Struct({
    runId: Schema.optionalKey(Schema.String),
    approval: approvalKey,
    request: Schema.optionalKey(
      Schema.String.annotate({
        description: 'The digest of the call the person read (`pendingApproval.request.digest` from runs.get): the approval binds to it.',
      }),
    ),
    remember: Schema.optionalKey(
      ApprovalRemember.annotate({
        description:
          'thread: the same tool also runs unasked in this thread for the rest of the turns the same person starts ("Allow for this thread"). Absent: this call only.',
      }),
    ),
    idempotencyKey: idempotencyKeyField,
  }),
  output: Answered,
  error: Schema.Union([RunError, ApprovalChanged]),
  idempotencyKey: input => input.idempotencyKey,
})

export const runsReject = defineOperation({
  id: 'runs.reject',
  kind: 'mutation',
  personOnly: {
    step: 'reject it in the thread or with `notre runs reject`',
    undo: 'run it again',
  },
  exposure: ['default', 'guest'],
  description:
    'Rejects the approval a run waits for. A body that asked to handle rejections gets `{ _tag: "Rejected", by, reason? }` and continues; otherwise the run fails with the reason and runs.retry asks again. `request` binds it to the call with that digest: another one is refused with ApprovalChanged, nothing recorded. Idempotent. Runs only when the person asked.',
  input: Schema.Struct({
    runId: Schema.String,
    approval: approvalKey,
    request: Schema.optionalKey(
      Schema.String.annotate({
        description: 'The digest of the call the person read (`pendingApproval.request.digest` from runs.get): the rejection binds to it.',
      }),
    ),
    reason: Schema.optionalKey(Schema.String),
    idempotencyKey: idempotencyKeyField,
  }),
  output: Answered,
  error: Schema.Union([RunError, ApprovalChanged]),
  idempotencyKey: input => input.idempotencyKey,
})

export const runsGet = defineOperation({
  id: 'runs.get',
  kind: 'query',
  exposure: ['default', 'guest'],
  description: 'Run state, pending approval, input, output, pin and committed activities.',
  input: Schema.Struct({ runId: Schema.String }),
  output: RunDetail,
  error: RunError,
})

export const runsList = defineOperation({
  id: 'runs.list',
  kind: 'query',
  exposure: ['default', 'guest'],
  description: 'Runs, most recently updated first, filtered by state, kind, thread or project.',
  input: Schema.Struct({
    /** Repeatable; `parked` selects the runs waiting for approval or paused, the two states nothing drives on its own. */
    states: Schema.optionalKey(Schema.Array(RunStateFilter).annotate({ description: 'The states to include; `parked` means waitingApproval or paused.' })),
    kind: Schema.optionalKey(Schema.String),
    kinds: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(100)).annotate({ description: 'Only runs of these kinds.' })),
    threadId: Schema.optionalKey(Schema.String),
    threadIds: Schema.optionalKey(
      Schema.Array(Schema.String).check(Schema.isMaxLength(1000)).annotate({ description: 'Only the runs of these threads, by full thread id.' }),
    ),
    /** The absolute project path runs record at start; a run started before runs recorded it is left out. */
    project: Schema.optionalKey(Schema.String),
    runIds: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(1000))),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 }))),
    perThread: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })).annotate({
        description:
          "At most this many runs of each thread, its most recently updated ones among those the other filters keep (1: each thread's latest); runs with no thread are left out.",
      }),
    ),
  }),
  output: Schema.Array(RunSummary),
  error: RunError,
})

export const runsWatch = defineOperation({
  id: 'runs.watch',
  kind: 'subscription',
  exposure: ['default', 'guest'],
  description:
    'The events of one run, of one thread’s runs and the runs they started, or of all runs, oldest first, then live. Pass the last `cursor` you saw as `after` to resume without gaps or repeats.',
  input: Schema.Struct({
    runId: Schema.optionalKey(Schema.String),
    threadId: Schema.optionalKey(Schema.String).annotate({
      description: 'Only the runs of this thread and the runs they started (its subagents); ignored when `runId` is given.',
    }),
    after: Schema.optionalKey(Schema.Number),
    /** Without `after`: skip the journal's past and start with the next event. */
    fromNow: Schema.optionalKey(Schema.Boolean),
  }),
  output: RunEvent,
  error: RunError,
  // A page whose connection dropped continues after the last event it got: from its input alone, a `fromNow` watch would
  // skip the end of a run that finished meanwhile, and its thread would read working until a reload.
  resume: { cursor: event => String(event.cursor), from: (input, cursor) => ({ ...input, after: Number(cursor) }) },
})

export const SignalDelivery = Schema.Struct({ runId: Schema.String, key: Schema.String, recorded: Schema.Boolean, state: RunState })
export type SignalDelivery = typeof SignalDelivery.Type

export const runsSignal = defineOperation({
  id: 'runs.signal',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Delivers a named event to runs parked in awaitEvent(event): one run (`runId`) or every run waiting for it. Each wait takes one delivery, so a redelivery returns `recorded: false`. An open run named by `runId` that does not wait yet latches it (key `latched:<event>`, one per event) for its next wait; without `runId`, a run not waiting is skipped. Runs only when the person or a trigger asked.',
  input: Schema.Struct({
    event: Schema.NonEmptyString,
    runId: Schema.optionalKey(Schema.String),
    data: Schema.optionalKey(Schema.Json),
  }),
  output: Schema.Struct({ delivered: Schema.Array(SignalDelivery) }),
  error: RunError,
})
