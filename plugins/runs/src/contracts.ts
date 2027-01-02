import { OperationDenied, PlanDrift } from '@notrecode/kernel/errors'
import { idempotencyKeyField } from '@notrecode/kernel/idempotency-key'
import { type Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { RecoveryPass, RunLease } from '@notrecode/runtime-contracts/run-recovery'
import { Effect, Schema } from 'effect'
import { ApprovalRemember } from './approval.ts'
import { runsStop, runsKinds, runsPause, runsResume, runsStart } from './client-contracts.ts'
import {
  AnswerDecision,
  JournalError,
  RunError,
  RunEvent,
  RunNotFound,
  RunPin,
  RunStateConflict,
  RunStates,
  RunSummary,
  StaleEpoch,
  UnknownRunKind,
  approvalKey,
  rePin,
  runsApprove,
  runsGet,
  runsList,
  runsReject,
  runsRetry,
  runsSignal,
  runsWatch,
} from './follow-contracts.ts'
import { RunFailureAction, runMachineId, runMachineVersion, RunState } from './run-schemas.ts'

export {
  ApprovalChanged,
  HeldRun,
  JournalError,
  PendingApproval,
  PendingWait,
  RunDetail,
  RunError,
  RunEvent,
  RunEventBody,
  RunKindInfo,
  RunNotFound,
  RunState,
  RunStateConflict,
  RunStates,
  RunSummary,
  RunWaits,
  SignalDelivery,
  StaleEpoch,
  StoppedBy,
  UnknownRunKind,
  WaitReason,
  runsApprove,
  runsStop,
  runsGet,
  runsKinds,
  runsList,
  runsPause,
  runsReject,
  runsResume,
  runsRetry,
  runsSignal,
  runsStart,
  runsWatch,
} from './client-contracts.ts'
/** A run body failed outside the engine's control flow; the run moves to `failed` with this as its reason. */
export class RunBodyFailed extends Schema.TaggedError<RunBodyFailed>()('RunBodyFailed', {
  message: Schema.String,
  /** The next step the failed run offers beside Retry, when the failing plugin declared one. */
  action: Schema.optionalKey(RunFailureAction),
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(Effect.succeed('Read the reason with `notre runs show <id>`, fix the cause, then retry it with `notre runs retry <id>`.')),
  ),
}) {}

/**
 * Control flow inside a run body: the run parked (approval wait, pause, cancel) and its state is in the journal. The
 * engine catches it; the hint is for a caller that sees it anyway (a body invoked outside runs.drive).
 */
export class RunSuspended extends Schema.TaggedError<RunSuspended>()('RunSuspended', {
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(Effect.succeed('The run parked, it did not fail: runs.get shows why; runs.approve, runs.resume or runs.stop moves it on.')),
  ),
}) {}

/** One attempt of an activity ran past the `timeout` it declared; its `retry` schedule decides whether it runs again. */
export class ActivityTimedOut extends Schema.TaggedError<ActivityTimedOut>()('ActivityTimedOut', {
  activity: Schema.String,
  timeoutMillis: Schema.Number,
  attempt: Schema.Number,
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(
      Effect.succeed('Raise the activity timeout or give it a retry schedule, then runs.retry the run; runs.skip replaces its result by hand.'),
    ),
  ),
}) {}

/**
 * A child run a body awaited (`runChild`) could not be used: it ended failed or cancelled, or its own drive broke under
 * the parent (its row or claim moved, the kernel refused a pinned call). The parent fails with this unless the body
 * catches it.
 */
export class ChildRunFailed extends Schema.TaggedError<ChildRunFailed>()('ChildRunFailed', {
  childRunId: Schema.String,
  /** How the child ended; absent when it could not be driven to a state at all. */
  state: Schema.optionalKey(RunState),
  reason: Schema.NullOr(Schema.String),
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(Effect.succeed('Inspect the child with runs.get; runs.retry on the parent retries the failed child too.')),
  ),
}) {}

/** The value `runs.skip` gave does not decode with the skipped activity's output Schema; the run stays failed. */
export class SkipRejected extends Schema.TaggedError<SkipRejected>()('SkipRejected', {
  runId: Schema.String,
  activity: Schema.String,
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(Effect.succeed('Pass a `value` of the activity output type (runs.timeline shows the activity), then runs.skip again.')),
  ),
}) {}

export const runsLease = defineOperation({
  id: 'runs.lease',
  kind: 'query',
  description:
    'Who drives a run and under which epoch: the claim epoch, the owning process and its lease end. A plugin that keeps its own state for a run passes the epoch to runs.fence before each write. Read-only.',
  input: Schema.Struct({ runId: Schema.String }),
  output: RunLease,
  error: RunError,
})

export const runsFence = defineOperation({
  id: 'runs.fence',
  kind: 'mutation',
  description:
    'Checks that `epoch` (read with runs.lease) is still a run’s claim, in one conditional write: of two racing drives, only the holder gets `held: true`. A plugin keeping its own state for a run calls it before each write and writes only when true. Runs only when a run’s own drive calls it.',
  input: Schema.Struct({ runId: Schema.String, epoch: Schema.Int }),
  output: Schema.Struct({ held: Schema.Boolean }),
  error: RunError,
})

/** One item's answer in `runs.decideMany`: answered, or refused with the reason that item did not record. */
const BatchDecision = Schema.Union([
  Schema.TaggedStruct('Answered', {
    runId: Schema.String,
    kind: Schema.Literals(['approve', 'reject']),
    recorded: Schema.Boolean,
    decision: Schema.NullOr(AnswerDecision),
    run: RunSummary,
  }),
  Schema.TaggedStruct('Refused', { runId: Schema.String, tag: Schema.String, message: Schema.String }),
])
export type BatchDecision = typeof BatchDecision.Type

export const runsDecideMany = defineOperation({
  id: 'runs.decideMany',
  kind: 'mutation',
  personOnly: {
    step: 'answer them: `notre runs approve`, or the approvals in the threads',
    undo: 'stop the run: `notre runs stop <run>`',
  },
  exposure: ['default', 'guest'],
  approval: true,
  description:
    'Approves or rejects several pending approvals at once, answering each in order. Each item binds to the call the person read with `request` (the digest from runs.get): one that now asks for another call answers `Refused` (ApprovalChanged) and records nothing. Rejections take a `reason`; approvals take `remember`. Runs only when the person asked.',
  input: Schema.Struct({
    decisions: Schema.Array(
      Schema.Struct({
        runId: Schema.String,
        approval: approvalKey,
        kind: Schema.Literals(['approve', 'reject']),
        request: Schema.optionalKey(
          Schema.String.annotate({
            description: 'The digest of the call the person read (`pendingApproval.request.digest` from runs.get): the answer binds to it.',
          }),
        ),
        reason: Schema.optionalKey(Schema.String),
        remember: Schema.optionalKey(ApprovalRemember),
      }),
    ),
    idempotencyKey: idempotencyKeyField,
  }),
  output: Schema.Struct({ outcomes: Schema.Array(BatchDecision) }),
  error: RunError,
  idempotencyKey: input => input.idempotencyKey,
})

/** How a durable wait ended, journaled under its key so a replay returns it instead of waiting again. */
export const WaitOutcome = Schema.Union([
  Schema.TaggedStruct('Fired', { at: Schema.Number }),
  /** `person` when a person delivered it themselves: what the engine saw of the caller, never what the event's data claims. */
  Schema.TaggedStruct('Received', { at: Schema.Number, by: Schema.String, data: Schema.Json, person: Schema.optionalKey(Schema.Literal(true)) }),
  Schema.TaggedStruct('TimedOut', { at: Schema.Number }),
])
export type WaitOutcome = typeof WaitOutcome.Type

/** One recovery pass with each resumed run whole; a host reads the rest of it as `RecoveryPass`. */
export const RecoveryReport = Schema.Struct({ ...RecoveryPass.fields, resumed: Schema.Array(RunSummary) })
export type RecoveryReport = typeof RecoveryReport.Type

export const runsRecover = defineOperation({
  id: 'runs.recover',
  kind: 'mutation',
  description:
    "Resumes every run left in line or running by a crash or restart; the runtime calls it at boot. Each restart counts against the run's `maxRedrives` (default 3); past it the run fails with a reason naming `notre runs retry`. In a runtime scoped to a project it resumes only that project's runs; one whose thread belongs elsewhere stays parked and is reported. A run whose pinned generation this process never loaded continues on the current plugins, and fails with `runs.retry --re-pin` as its reason when a plugin it depends on is gone, unless its kind declares `repinOnDrift`. Runs only when the person asked.",
  input: Schema.Struct({ concurrency: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 }))) }),
  output: RecoveryReport,
  error: RunError,
})

/**
 * What a daemon asks before it closes an idle project runtime: the runs whose live lease this runtime holds. A run that
 * waits on an approval or a timer released its lease and is not listed, so it is not a reason to stay loaded on its own
 * (a run waiting on a question stays `running`, so it is).
 */
export const runsDriving = defineOperation({
  id: 'runs.driving',
  kind: 'query',
  description: 'Runs this runtime drives right now (holds a live lease on).',
  input: Schema.Struct({}),
  output: Schema.Struct({ runIds: Schema.Array(Schema.String) }),
  error: RunError,
})

/**
 * What one stranded run's reconciliation did: `resumed` drove it (to whatever it settled as), `settled` found it already
 * final, `leased` left it to the live driver holding its lease, and `capped` failed it because redrives ran out.
 */
const RunReconciliation = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal('resumed'), run: RunSummary }),
  Schema.Struct({ _tag: Schema.Literal('settled'), run: RunSummary }),
  Schema.Struct({ _tag: Schema.Literal('leased'), runId: Schema.String, owner: Schema.String, until: Schema.Number }),
  Schema.Struct({ _tag: Schema.Literal('capped'), run: RunSummary }),
])

/**
 * One stranded run, resumed — the queue's own recovery, and nothing else's.
 *
 * `runs.recover` sweeps a whole project's runs at boot; this reconciles exactly one, on the run's own thread and project,
 * and refuses a caller that is not the service which owns that run (today `service:integrations`). It respects a live
 * lease: a run another process drives is answered `leased` and left alone, never re-pinned, and it settles nothing itself
 * — the owner reads the run's terminal output and settles its own row. Bounded like recovery: each reconciliation counts
 * against the run's `maxRedrives`, so a landing that keeps dying cannot loop forever.
 */
export const runsReconcile = defineOperation({
  id: 'runs.reconcile',
  kind: 'mutation',
  description:
    'Internal to a queue: resumes one run it started and left stranded, on that run’s thread and project, respecting a live lease and the run’s redrive cap. Not exposed. Runs only when the person asked.',
  input: Schema.Struct({
    runId: Schema.String,
    /** The thread the owner recorded for the run: a mismatched one is refused, so a call never adopts another thread's run. */
    thread: Schema.NullOr(Schema.String),
    /** The project the owner recorded: a run of another project is refused. */
    project: Schema.String,
  }),
  output: RunReconciliation,
  /** `OperationDenied` is the refusal an unrelated caller (or another thread's run) gets, spelled out as its own tag. */
  error: Schema.Union([RunError, OperationDenied]),
})

export const runsCompensate = defineOperation({
  id: 'runs.compensate',
  kind: 'mutation',
  asksAs: 'undoes what a run did',
  exposure: ['default'],
  description:
    'Undoes a failed, stopped or completed run: replays its journal and runs the `compensate` effect of every committed activity, newest first, each journaled once (a repeat or a restart continues where it stopped). Completed child runs are compensated too. A compensated run cannot be retried. Requires `confirm: true`. Runs only when the person asked.',
  input: Schema.Struct({
    runId: Schema.String,
    rePin,
    confirm: Schema.Literal(true).annotate({
      description: 'Required: compensation undoes side effects (deploys, payments, writes) and cannot be retried afterwards.',
    }),
  }),
  output: RunSummary,
  error: RunError,
})

export const RunTreeEntry = Schema.Struct({ ...RunSummary.fields, depth: Schema.Number })
export type RunTreeEntry = typeof RunTreeEntry.Type

export const runsChildren = defineOperation({
  id: 'runs.children',
  kind: 'query',
  exposure: ['default'],
  description: 'The child runs a run started with runChild, and theirs, depth first in creation order (`depth` 1 is a direct child).',
  input: Schema.Struct({ runId: Schema.String }),
  output: Schema.Array(RunTreeEntry),
  error: RunError,
})

const runsSkipError = Schema.Union([RunNotFound, UnknownRunKind, RunStateConflict, PlanDrift, JournalError, StaleEpoch, SkipRejected])

export const runsSkip = defineOperation({
  id: 'runs.skip',
  kind: 'mutation',
  exposure: ['default'],
  description:
    "Skips the failed activity of a failed run: `value` becomes its committed result (decoded with the activity's output Schema; a mismatch is SkipRejected and the run stays failed) and the run continues after it. Runs only when the person asked.",
  input: Schema.Struct({
    runId: Schema.String,
    activity: Schema.String.annotate({ description: 'The failed activity name, as runs.timeline shows it.' }),
    value: Schema.Json.annotate({ description: "The replacement result, in the activity output's JSON encoding." }),
    rePin,
  }),
  output: RunSummary,
  error: runsSkipError,
})

export const TimelineEntry = Schema.Struct({
  kind: Schema.Literals(['state', 'activity', 'approval', 'wait', 'signal', 'compensation', 'child']),
  name: Schema.String,
  status: Schema.String,
  startedAt: Schema.Number,
  endedAt: Schema.NullOr(Schema.Number),
  /** Milliseconds since the run was created, and the entry's duration, both preformatted (`+1.2s`, `350ms`) for text views. */
  offset: Schema.String,
  duration: Schema.NullOr(Schema.String),
  durationMillis: Schema.NullOr(Schema.Number),
  attempts: Schema.Number,
  detail: Schema.NullOr(Schema.String),
  childRunId: Schema.NullOr(Schema.String),
})
export type TimelineEntry = typeof TimelineEntry.Type

/**
 * How a step failed: a non-zero exit code it named, nothing recorded at all (`missing-telemetry`), a refusal
 * (`permission-denied`), or any other message. The kinds are never folded together: an exit code and a silent failure of
 * the same step are two different failures whatever their counts.
 */
export const ToolFailureKind = Schema.Literals(['exit-code', 'missing-telemetry', 'permission-denied', 'reported'])
export type ToolFailureKind = typeof ToolFailureKind.Type

/** Consecutive failures of one activity for one reason, as `runs.timeline` groups them. */
export const ToolFailureGroup = Schema.Struct({
  kind: ToolFailureKind,
  /**
   * The activity the failures belong to, without the step an agent turn wraps around it and without the call's index
   * (`step:3:tool:0:fs.read` → `fs.read`); a journal older than that name reads `tool:0`, its only coordinates.
   */
  tool: Schema.String,
  /** The exit status the failure named, also when it is a denial the status wrapped; `null` when it named none. */
  exitCode: Schema.NullOr(Schema.Number),
  /** The failure's own message (its first line, whitespace collapsed and cut short), or `null` when it recorded none. */
  reason: Schema.NullOr(Schema.String),
  /** How many times it failed that way, one after the other. */
  count: Schema.Number,
  firstAt: Schema.Number,
  lastAt: Schema.Number,
})
export type ToolFailureGroup = typeof ToolFailureGroup.Type

export const RunTimeline = Schema.Struct({
  run: RunSummary,
  duration: Schema.String,
  /** Milliseconds the run spent walking: its total wall time minus the time it waited. */
  activeMs: Schema.Number,
  /** Milliseconds the run spent parked: approval and question waits, pauses, timer and event waits, queued before a driver took it. */
  waitingMs: Schema.Number,
  entries: Schema.Array(TimelineEntry),
  /** Each run of consecutive failures of the same step for the same reason; a retried denial is one group with a count. */
  failures: Schema.Array(ToolFailureGroup),
})
export type RunTimeline = typeof RunTimeline.Type

export const runsTimeline = defineOperation({
  id: 'runs.timeline',
  kind: 'query',
  exposure: ['default', 'guest'],
  description:
    'The inspector view of one run, oldest first: lifecycle states, activities (attempts, skips), approvals, timer/event/child waits, signals, compensations and child runs, each with start, end and duration. Repeated failures of one step for one reason are one entry with a count; `failures` groups them by kind (exit code, silent failure, denial).',
  input: Schema.Struct({ runId: Schema.String }),
  output: RunTimeline,
  error: RunError,
})

/** A loaded plugin as a run record keeps it: `hash` is the kernel's fingerprint of what it defines and contributes. */
export const RecordedPlugin = Schema.Struct({ id: Schema.String, version: Schema.String, hash: Schema.String })
export type RecordedPlugin = typeof RecordedPlugin.Type

/** What one step depended on, stored by the body (`recordStep`): for an agent turn, its model, prompt and tool definitions. */
export const RecordEntry = Schema.Struct({ name: Schema.String, at: Schema.Number, data: Schema.Json })
export type RecordEntry = typeof RecordEntry.Type

export const RunRecord = Schema.Struct({
  runId: Schema.String,
  kind: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  createdAt: Schema.Number,
  /** Fingerprint of the run's input. */
  inputHash: Schema.String,
  pin: RunPin,
  /** Every plugin loaded when the run started; empty when recording was off. */
  plugins: Schema.Array(RecordedPlugin),
  /** Per step, oldest first. */
  entries: Schema.Array(RecordEntry),
  /** False when the run started with records off (`runs.records: false`): only the pin and input are known. */
  recorded: Schema.Boolean,
})
export type RunRecord = typeof RunRecord.Type

export const RecordDifference = Schema.Struct({
  /** Where the records differ: `plugins.<id>`, `<step>.<field>…`, `kind`, `input`. */
  path: Schema.String,
  a: Schema.NullOr(Schema.Json),
  b: Schema.NullOr(Schema.Json),
  explanation: Schema.String,
})
export type RecordDifference = typeof RecordDifference.Type

export const RecordDiff = Schema.Struct({
  a: Schema.String,
  b: Schema.String,
  identical: Schema.Boolean,
  differences: Schema.Array(RecordDifference),
})
export type RecordDiff = typeof RecordDiff.Type

export const runsRecord = defineOperation({
  id: 'runs.record',
  kind: 'query',
  exposure: ['default'],
  description:
    'The reproducible record of a run: its plugins (version and content hash), pin and input fingerprint, and per step what it depended on (for an agent turn: model and parameters, system prompt hash and artifact, tool definition hashes, the tool each call resolved to, the workspace revision).',
  input: Schema.Struct({ runId: Schema.String }),
  output: RunRecord,
  error: RunError,
})

export const runsDiffRecords = defineOperation({
  id: 'runs.diffRecords',
  kind: 'query',
  exposure: ['default'],
  description:
    'Explains why two runs differ: plugins added, removed or changed (version or hash), a different kind or input, and per step the fields that differ (model, system prompt, a tool definition by name, workspace revision).',
  input: Schema.Struct({ a: Schema.String.annotate({ description: 'The first run id.' }), b: Schema.String.annotate({ description: 'The second run id.' }) }),
  output: RecordDiff,
  error: RunError,
})

export const ReplayDivergence = Schema.Struct({
  /**
   * `activity`: the replay asked for a step the journal did not commit at that position (a different tool call or
   * path). `inputs`: a step's recorded inputs (prompt, tool definitions, model) differ now. `unvisited`: the replay
   * finished before steps the journal has. `past-end`: a completed run's replay asked for more steps. `outcome`: the
   * replay ended differently (output, failure).
   */
  kind: Schema.Literals(['activity', 'inputs', 'unvisited', 'past-end', 'outcome']),
  /** Index in the journal's committed order (0-based) where it happened. */
  position: Schema.Int,
  /** The step the replay asked for (`null` when it asked for none). */
  activity: Schema.NullOr(Schema.String),
  /** The step the journal committed there (`null` past its end). */
  expected: Schema.NullOr(Schema.String),
  fields: Schema.Array(RecordDifference),
  message: Schema.String,
})
export type ReplayDivergence = typeof ReplayDivergence.Type

export const PlanDriftReport = Schema.Struct({
  pinned: Schema.String,
  current: Schema.String,
  added: Schema.Array(Schema.String),
  removed: Schema.Array(Schema.String),
  /** `id@version#hash → id@version#hash` for each plugin whose version or hash changed since the run's record. */
  changed: Schema.Array(Schema.String),
})
export type PlanDriftReport = typeof PlanDriftReport.Type

export const ReplayReport = Schema.Struct({
  runId: Schema.String,
  kind: Schema.String,
  /** The run's own state; a replay never changes it. */
  state: RunState,
  /**
   * `identical`: every step answered from the journal in order, the same inputs, the same end. `diverged`: see
   * `divergence`. `stopped`: `until` was reached first. `live-edge`: the run is not settled and the replay reached its
   * last committed step.
   */
  outcome: Schema.Literals(['identical', 'diverged', 'stopped', 'live-edge']),
  /** The steps answered from the journal, in order. */
  replayed: Schema.Array(Schema.String),
  /** Committed steps in the journal. */
  journaled: Schema.Int,
  /** The run's plugins against the current ones; `null` when the plan is the same. The replay runs on the current plugins. */
  planDrift: Schema.NullOr(PlanDriftReport),
  divergence: Schema.NullOr(ReplayDivergence),
  message: Schema.String,
})
export type ReplayReport = typeof ReplayReport.Type

export const runsReplay = defineOperation({
  id: 'runs.replay',
  kind: 'query',
  exposure: ['default'],
  description:
    "Replays a run from its journal on the current plugins without repeating any effect: every model call, tool call, approval and wait is answered from the journal, nothing is written. Reports the first divergence (a different step, a changed prompt, tool definition or model, a different end) and the plan drift since the run's record. `until` stops after that many steps. Read-only.",
  input: Schema.Struct({
    runId: Schema.String,
    until: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))).annotate({
      description: 'Stop after this many journaled steps (runs.timeline lists them).',
    }),
  }),
  output: ReplayReport,
  error: RunError,
})

export const RunForked = Schema.Struct({
  /** The new run: the kept steps replayed from the copied journal, the rest ran live. */
  run: RunSummary,
  from: Schema.String,
  through: Schema.Int,
  /** The thread the new run works in: a fork of the original thread for kinds that have one (an agent turn). */
  threadId: Schema.NullOr(Schema.String),
})
export type RunForked = typeof RunForked.Type

export const runsFork = defineOperation({
  id: 'runs.fork',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'A "what if" fork of a run: a new run on the current plugins that keeps the first `through` journaled steps (answered from a copy of the journal, not repeated) and runs the rest live. An agent turn continues in a fork of its thread (`threads.fork`, linked in `threads.tree`); the original is never touched. Runs only when the person asked.',
  input: Schema.Struct({
    runId: Schema.String,
    through: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description: 'How many journaled steps to keep (runs.replay lists them in order); the next one runs live.',
    }),
  }),
  output: RunForked,
  error: Schema.Union([RunNotFound, UnknownRunKind, RunStateConflict, PlanDrift, JournalError, StaleEpoch, RunBodyFailed]),
})

export const JournaledStep = Schema.Struct({ name: Schema.String, result: Schema.Json })
export type JournaledStep = typeof JournaledStep.Type

/** Internal registry: how a run kind forks its input (an agent turn forks its thread). Contribute with `runKind({ fork })`. */
export const runsForkInput = defineOperation({
  id: 'runs.forkInput',
  kind: 'mutation',
  description: 'Internal to the runs plugin: runs.fork asks the run kind for the forked run input. Runs only when the person asked.',
  seam: true,
  input: Schema.Struct({
    runId: Schema.String,
    kind: Schema.String,
    input: Schema.Json,
    threadId: Schema.NullOr(Schema.String),
    /** The steps the fork keeps, in journal order, each with its journaled result (`{ value }` for an activity). */
    kept: Schema.Array(JournaledStep),
    /** Every committed step of the source run, in journal order. */
    journal: Schema.Array(JournaledStep),
  }),
  output: Schema.Struct({ input: Schema.Json, threadId: Schema.NullOr(Schema.String) }),
  error: RunBodyFailed,
  matchKey: input => input.kind,
})

export const runsPrune = defineOperation({
  id: 'runs.prune',
  kind: 'mutation',
  asksAs: 'deletes runs for good',
  exposure: ['default'],
  description:
    'Deletes settled runs (completed, failed or stopped, no saga pending) with their journal, records and child runs: the runs named in `runIds`, or every one last updated more than `olderThanDays` ago except the `keepLatest` most recent settled ones. What only they held (a recorded system prompt) is deleted too. A file journal first writes each run’s rows to a verified zstd segment under `archive/runs` beside it and counts them in `runs_daily`; the runs leave every list. Cannot be undone from here: requires `confirm: true` and runs only when the person asked.',
  input: Schema.Struct({
    runIds: Schema.optionalKey(Schema.Array(Schema.String)),
    olderThanDays: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    /** Without `runIds`: the most recently updated settled top-level runs kept whatever their age. Default 0. */
    keepLatest: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    confirm: Schema.Literal(true).annotate({ description: 'Required: the runs, their journal and their records are deleted for good.' }),
  }),
  output: Schema.Struct({ pruned: Schema.Array(Schema.String) }),
  error: RunError,
})

export const RunStorage = Schema.Struct({
  /** Every run row, child runs included. */
  runs: Schema.Int,
  /** Settled top-level runs: what `runs.prune` can delete. */
  settled: Schema.Int,
  /** Artifacts held by run records (`run:<id>` holders) and their bytes; zero without the artifacts plugin. */
  heldArtifacts: Schema.Int,
  heldBytes: Schema.Int,
})
export type RunStorage = typeof RunStorage.Type

export const runsStorage = defineOperation({
  id: 'runs.storage',
  kind: 'query',
  exposure: ['default'],
  description:
    'How much the run journal holds: run rows, settled runs that `runs.prune` could delete, and the artifacts (recorded system prompts) that run records keep alive, with their bytes.',
  input: Schema.Struct({}),
  output: RunStorage,
  error: JournalError,
})

/** A server this installation pairs: the name it is known by, never its address and never its token reference. */
const ElsewhereServer = Schema.Struct({ name: Schema.String })

/** A machine this installation may coordinate (`harness.peers`): how it is reached here, and which machine it is. */
const ElsewhereMachine = Schema.Struct({
  peerId: Schema.String,
  kind: Schema.Literals(['worker', 'server']),
  machineId: Schema.String,
})

/** A connected fleet worker: the slots it holds, the requests it has not answered, and whether it is being released. */
const ElsewhereWorker = Schema.Struct({
  id: Schema.String,
  slots: Schema.Int,
  outstanding: Schema.Int,
  draining: Schema.Boolean,
})

/**
 * A thread that lives somewhere other than this machine, as its owner reported it: `owner` names the server, machine
 * or team the row came from. A `null` field of `ElsewhereReport` means nothing checked that place — never that nothing
 * runs there.
 */
const ElsewhereThread = Schema.Struct({
  owner: Schema.String,
  threadId: Schema.String,
  title: Schema.NullOr(Schema.String),
  state: Schema.NullOr(RunState),
  updatedAt: Schema.Number,
  /**
   * The hold the owner reported in the words this installation's own rows use: nobody trusts that project yet, so trusting
   * it is the whole wait (`runs.list`'s `held.untrusted`). Absent for a row whose owner said nothing of a hold, and for one
   * an older owner answered.
   */
  heldUntrusted: Schema.optionalKey(Schema.Boolean),
})

/**
 * The states a check asks an owner for: every state that means work is outstanding there, and nothing else. One list, so
 * the query a probe sends and the answer it accepts cannot drift apart — an answer outside it is not a verdict.
 *
 * `paused` belongs here (2026-12-10): a run a person paused is work waiting for that person, not an idle machine, and
 * leaving it out made a scan that asked for the other four read the peer as `idle` while its turn sat paused.
 */
export const elsewhereActiveStates = ['queued', 'running', 'waitingApproval', 'waiting', 'paused'] as const satisfies ReadonlyArray<RunState>

/**
 * One owner's answer to that bounded query, in the one field a check reads. Decoding with this rejects every state the
 * check did not ask for: a settled run, or one this installation's lifecycle does not have, is an answer the check cannot
 * read, so the place stays `unknown` instead of being claimed as `running`.
 */
export const ElsewhereListedRuns = Schema.Array(Schema.Struct({ state: Schema.Literals(elsewhereActiveStates) }))

/**
 * What one check of a place found: `running` or `idle` when its owner answered, and otherwise why nothing is claimed.
 * `pending` means the check stopped before that place answered, `refused` that its owner declined the read and
 * `unreachable` that it did not answer at all. A refusal or a stale read is never `idle`.
 */
const ElsewhereProbeState = Schema.Literals(['running', 'idle', 'pending', 'refused', 'unreachable', 'unknown'])

/** What one check found about one place, and what to do about it. `hint` never carries an address, a token or a raw failure. */
export const ElsewhereProbe = Schema.Struct({
  state: ElsewhereProbeState,
  hint: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
export type ElsewhereProbe = typeof ElsewhereProbe.Type

/** What runs elsewhere, and where it could run: one field per source, each `null` when that source does not answer. */
export const ElsewhereReport = Schema.Struct({
  /** The servers this installation pairs, by name: `null` when no config plugin answers here. */
  servers: Schema.NullOr(Schema.Array(ElsewhereServer)),
  /** The enrolled machines, from `harness.peers`: admin only, so a caller that is not the owner installation reads `null`. */
  machines: Schema.NullOr(Schema.Array(ElsewhereMachine)),
  /** Connected fleet workers; `null` when no coordinator answers here. */
  workers: Schema.NullOr(Schema.Array(ElsewhereWorker)),
  /** Threads another installation shared with this one, as the federation cache holds them. */
  shared: Schema.NullOr(Schema.Array(ElsewhereThread)),
  /** Teammates' threads, as the team cache holds them. */
  team: Schema.NullOr(Schema.Array(ElsewhereThread)),
  /** What a probe found running elsewhere: `null` until one asks, since "not checked" is not "nothing runs". */
  runs: Schema.NullOr(Schema.Array(ElsewhereThread)),
  /**
   * What one check found about a place, keyed by the `elsewherePlaces` row id it is about. Absent while nothing was
   * checked; a place present here is never read as idle unless the check said so.
   */
  probes: Schema.optionalKey(Schema.Record(Schema.String, ElsewhereProbe)),
  /** A peer that did not answer, with what to check: empty while nothing was probed. */
  unreachable: Schema.Array(Schema.Struct({ name: Schema.String, reason: Schema.String })),
})
export type ElsewhereReport = typeof ElsewhereReport.Type

/**
 * One row the federation cache holds, in the fields this report reads: the owner-keyed resource, its title, the run its
 * owner reported, and the team whose feed listed it. Structural, so the runs plugin reads the cache through the kernel
 * without depending on the federation package.
 */
export const ElsewhereCacheRow = Schema.Struct({
  resource: Schema.String,
  owner: Schema.String,
  title: Schema.String,
  fetchedAt: Schema.Number,
  run: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      status: Schema.String,
      /** Whether the owner reported that only its project's trust holds that turn back; absent when it said nothing. */
      heldUntrusted: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  team: Schema.NullOr(Schema.String),
  /**
   * The installation a signed host record names for this target, when this installation holds one: a did, never a url.
   * Only a probe target carries it; it is the private grouping key a scan serializes on and never reaches a report.
   */
  host: Schema.optionalKey(Schema.String),
})
export type ElsewhereCacheRow = typeof ElsewhereCacheRow.Type

/**
 * One check a composition supplies beside the ones this plugin can make: the row it answers for, the host group it is
 * scheduled in, and the deferred ask. The composition builds the jobs without dialing anything; `runs.elsewhere` runs
 * them on the one bounded host schedule, so a status screen never waits on a host that stopped answering.
 *
 * Every field is an input to the scheduler only: `rowId` is the `elsewherePlaces` row a client already draws, `group`
 * is private (two jobs with the same key share one host's window and run one at a time, never combined into one call)
 * and never reaches a report, and `check` runs only when the scheduler starts it.
 */
export interface ElsewhereProbeJob {
  /** The `elsewherePlaces` row id this check answers for (`server:<name>`, `machine:<peerId>`, `shared:<owner>:<resource>`). */
  readonly rowId: string
  /**
   * The private grouping key, prefixed by its transport: a signed host DID for a peer target (`peer:<did>`) or the exact
   * recorded normalized origin for an HTTP endpoint (`http:<origin>`). Equal keys share one host window and run one at a
   * time; two jobs never combine their grants or credentials into a single call.
   */
  readonly group: string
  /** The deferred check: what it answers is what the report shows for `rowId`. It runs inside the kernel a scan serves. */
  readonly check: Effect.Effect<ElsewhereProbe, never, Kernel>
}

/**
 * The jobs a composition supplies beside the ones this plugin can make: the runtime reads this installation's paired
 * servers and enrolled machines with their stored credentials and answers a state per `elsewherePlaces` row id. Absent,
 * a check covers only the shares this installation holds, and no stored bearer is spent. The list is an effect so a scan
 * sees the endpoints that exist when it starts, and it dials nothing by itself.
 */
export interface ElsewhereProbes {
  readonly jobs: Effect.Effect<ReadonlyArray<ElsewhereProbeJob>, never, Kernel>
}

/**
 * One place a client draws from an `ElsewhereReport`: the web panel and the TUI screen both read the operation's own
 * answer through this, so neither can drift into a shape the operation never returns. `state` says only what the report
 * knows: a place nothing probed is `unknown`, never `idle`.
 */
export interface ElsewherePlace {
  readonly kind: 'server' | 'machine' | 'worker' | 'thread' | 'team'
  /** Unique within one report: the source, then the name the source gives it. */
  readonly id: string
  readonly label: string
  readonly detail: string
  readonly state: 'running' | 'idle' | 'unknown' | 'unreachable'
  readonly hint: string | null
  /** The thread a row opens, `null` on a place nobody opens a thread on. */
  readonly thread: string | null
  /** How many runs the report counts there. */
  readonly runs: number
}

/**
 * A cached row's run is settled only when the lifecycle says so. `paused` is not: it is work waiting for a person, which
 * is why a paused row reads `running` here just as the live probe lists it (2026-12-10).
 */
const settledRunStates: ReadonlyArray<RunState> = [...RunStates.terminal]

const threadPlace = (kind: 'thread' | 'team', source: string, row: typeof ElsewhereThread.Type): ElsewherePlace => {
  const active = row.state !== null && !settledRunStates.includes(row.state)
  return {
    kind,
    id: `${source}:${row.owner}:${row.threadId}`,
    label: row.title ?? row.threadId,
    detail: row.owner,
    state: row.state === null ? 'unknown' : active ? 'running' : 'idle',
    hint: null,
    thread: row.threadId,
    runs: active ? 1 : 0,
  }
}

/** How a place's state is drawn: what the source knows, then what a check found about it, when one ran. */
const probePlace = (place: ElsewherePlace, probes: ElsewhereReport['probes']): ElsewherePlace => {
  const probe = probes?.[place.id]
  if (probe === undefined) return place
  // The report's own states carry only what a client can draw; the probe's `pending` and `refused` are "not idle".
  const state = probe.state === 'pending' ? 'unknown' : probe.state === 'refused' ? 'unreachable' : probe.state
  return { ...place, state, hint: probe.hint ?? place.hint, runs: probe.state === 'running' ? Math.max(place.runs, 1) : 0 }
}

/**
 * Every place an `ElsewhereReport` names, grouped by source in a fixed order: servers, machines, workers, then threads.
 * A thread appears once: a row a check found running joins the cached row that already named it.
 */
export const elsewherePlaces = (report: ElsewhereReport): ReadonlyArray<ElsewherePlace> => {
  const cached = new Set([...(report.shared ?? []), ...(report.team ?? [])].map(row => `${row.owner}\u0000${row.threadId}`))
  return [
    ...(report.servers ?? []).map((server): ElsewherePlace => ({
      kind: 'server',
      id: `server:${server.name}`,
      label: server.name,
      detail: 'paired server · notre servers list',
      state: 'unknown',
      hint: null,
      thread: null,
      runs: 0,
    })),
    ...(report.machines ?? []).map((machine): ElsewherePlace => ({
      kind: 'machine',
      id: `machine:${machine.peerId}`,
      label: machine.peerId,
      detail: `${machine.kind} · ${machine.machineId} · notre harness peers`,
      state: 'unknown',
      hint: null,
      thread: null,
      runs: 0,
    })),
    ...report.unreachable.map((peer): ElsewherePlace => ({
      kind: 'machine',
      id: `unreachable:${peer.name}`,
      label: peer.name,
      detail: 'did not answer',
      state: 'unreachable',
      hint: peer.reason,
      thread: null,
      runs: 0,
    })),
    ...(report.workers ?? []).map((worker): ElsewherePlace => ({
      kind: 'worker',
      id: `worker:${worker.id}`,
      label: worker.id,
      detail: `${worker.slots} ${worker.slots === 1 ? 'slot' : 'slots'}, ${worker.outstanding} outstanding${worker.draining ? ', draining' : ''} · notre fleet workers`,
      state: worker.outstanding > 0 ? 'running' : 'idle',
      hint: null,
      thread: null,
      runs: worker.outstanding,
    })),
    ...(report.shared ?? []).map(row => threadPlace('thread', 'shared', row)),
    ...(report.team ?? []).map(row => threadPlace('team', 'team', row)),
    // One row per thread: a probed row the cache already names keeps the cached row's place.
    ...(report.runs ?? []).filter(row => !cached.has(`${row.owner}\u0000${row.threadId}`)).map(row => threadPlace('thread', 'run', row)),
  ].map(place => probePlace(place, report.probes))
}

/** Whether the report asked any peer: until a probe answers, `runs` is `null` and every place is this installation's view. */
export const elsewhereProbed = (report: ElsewhereReport): boolean => report.runs !== null

export const runsElsewhere = defineOperation({
  id: 'runs.elsewhere',
  kind: 'query',
  exposure: ['default'],
  description:
    'What runs somewhere other than this machine: the servers it pairs (names only), the machines it may coordinate, the connected fleet workers, and the shared and team threads it holds. Without `probe` nothing touches the network and this installation’s own cache answers. With `probe` it asks each thread with a live grant, each paired server and each enrolled machine once: four at a time, two seconds per host, five in all; a row left unfinished says `pending`. `probes` says what each check found; `null` marks a place nothing checked — never that nothing runs.',
  input: Schema.Struct({
    probe: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Ask the peers, paired servers and enrolled machines what they run (one bounded scan: 4 hosts at a time, 2 s per host, 5 s in all).',
    }),
  }),
  output: ElsewhereReport,
})

/** The rows a status block prints, each naming the command that shows more: `notre status` draws them under its heading. */
const StatusLines = Schema.Struct({ lines: Schema.Array(Schema.String) })

export const runsStatusLines = defineOperation({
  id: 'runs.statusLines',
  kind: 'query',
  exposure: ['default'],
  description:
    'What runs on this machine, one row per thread (or per run that names no thread): the run that needs a person first, its state in words, its age and the command that attaches to it. The Activity rows of `notre status`. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({
    ...StatusLines.fields,
    working: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
      description: 'How many of those threads a run works in now; absent when none does.',
    }),
    inLine: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
      description: 'How many of those threads only wait in line for a free slot (`runs.maxRunningTurns`); absent when none does.',
    }),
  }),
})

/**
 * Defined apart from `runs.watch` so the SDK client, which bundles `runs.watch`'s contract, carries no filter field: what
 * `runs.watch` sends from now on, its `Lifecycle` events only.
 */
export const runsWatchLifecycle = defineOperation({
  id: 'runs.watchLifecycle',
  kind: 'subscription',
  exposure: ['default'],
  description: 'Each run that starts, parks or settles from now on: the `Lifecycle` events of runs.watch, for a view that re-reads runs on them.',
  input: Schema.Struct({}),
  output: RunEvent,
  error: RunError,
})

export const runsElsewhereLines = defineOperation({
  id: 'runs.elsewhereLines',
  kind: 'query',
  exposure: ['default'],
  description:
    'What `runs.elsewhere` reports, one row per server, machine, fleet worker and thread with the command that lists more, and how the check ended: the Elsewhere rows of `notre status`. `probe` asks the peers as `runs.elsewhere` does. Read-only.',
  input: Schema.Struct({ probe: Schema.optionalKey(Schema.Boolean) }),
  output: StatusLines,
})

/** Internal: drives a claimed run on its pin. Its version names the lifecycle machine, so a machine change is drift too. */
export const runsDrive = defineOperation({
  id: 'runs.drive',
  kind: 'mutation',
  openEnded: true,
  version: `${runMachineId}@${runMachineVersion}`,
  description: 'Internal to the runs plugin: runs.start, runs.resume and runs.retry call it on the run pin. Runs only when the person asked.',
  input: Schema.Struct({
    runId: Schema.String,
    epoch: Schema.Number,
    /** `compensate` replays the body to collect the committed activities' compensations, then runs them newest first. */
    mode: Schema.optionalKey(Schema.Literals(['forward', 'compensate'])),
  }),
  output: Schema.Struct({}),
  error: Schema.Union([RunNotFound, JournalError, StaleEpoch]),
})

/** Internal registry: each run kind is an `impl` matched on its kind. Contribute with `runKind`, not directly. */
export const runsBody = defineOperation({
  id: 'runs.body',
  kind: 'mutation',
  openEnded: true,
  outcomes: ['RunSuspended'],
  description: 'Internal to the runs plugin: the body of one run kind, called by runs.drive inside a run. Runs only when the person asked.',
  seam: true,
  input: Schema.Struct({ runId: Schema.String, kind: Schema.String, input: Schema.Json }),
  output: Schema.Json,
  error: Schema.Union([RunBodyFailed, RunSuspended, JournalError, StaleEpoch]),
  matchKey: input => input.kind,
})

/**
 * Internal seam: recovery is about to fail a run it will not drive again (past `maxRedrives`), so nothing else will end
 * what the run left running outside this process. The plugin of the run's kind stops it in a `finalize` and adds what it
 * did as a note, which the run's failure reason shows.
 */
export const runsRelease = defineOperation({
  id: 'runs.release',
  kind: 'mutation',
  description:
    'Internal to the runs plugin: stops what a run past its redrive cap left running outside the server, called before the run is failed. Runs only when the person asked.',
  seam: true,
  input: Schema.Struct({ runId: Schema.String, kind: Schema.String }),
  output: Schema.Struct({ notes: Schema.Array(Schema.String) }),
})

/**
 * Internal seam: a run that waits for its answer inside its own drive (`pendingApproval.live`) opened its request, or is
 * past it. `runs.start` has not returned by then, so whoever tells people that a run waits on them observes this. `state`
 * says which: `waitingApproval` while the request is open, anything else once it is gone. A run held back for its project's
 * settings is told the same way: `held` while it is, without it once the hold is over.
 */
export const runsAsked = defineOperation({
  id: 'runs.asked',
  kind: 'mutation',
  description:
    'Internal to the runs plugin: a run that keeps working while it asks opened its request, or had it answered, or a run was held back, or let go. Changes nothing itself. Runs only when the person asked.',
  seam: true,
  input: RunSummary,
  output: Schema.Struct({}),
})

/**
 * The runs operations a CLI or an agent may call, in one list: what `notre ops list` shows for this plugin. The run engine's
 * internal operations (`runs.driving`, `runs.compensate`, `runs.replay`, …) stay out of it.
 */
export const operations = [
  runsStart,
  runsResume,
  runsRetry,
  runsPause,
  runsStop,
  runsApprove,
  runsReject,
  runsDecideMany,
  runsGet,
  runsList,
  runsWatch,
  runsKinds,
  runsRecover,
  runsSignal,
] as const
