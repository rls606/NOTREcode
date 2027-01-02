import { defineOperation } from '@notrecode/kernel/operation'
import { StatusRows } from '@notrecode/runtime-contracts/status-rows'
import { Schema } from 'effect'
import { SpawnLimits } from './limits.ts'

const mutates = 'Mutates running processes: runs only when the person asked for this change.'

/** A process the supervisor owns. `orphaned` means a supervisor restart found the pid alive but lost its output pipes; `lost` means it vanished without an exit code; `unknown` means the fleet machine it was last seen running on does not answer. */
export const processStatuses = ['running', 'exited', 'failed', 'stopped', 'orphaned', 'lost', 'unknown'] as const

/** What the supervisor does when the process exits: nothing, only on a nonzero exit, or always. */
const restartPolicies = ['never', 'on-failure', 'always'] as const

export const ProcessName = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(200))
/** Named ports are exported to the process as `NOTRECODE_PORT_<NAME>`; `workspaces.recipe` allocates them per workspace. */
export const Ports = Schema.Record(
  Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_]*$/u)),
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })),
)

/** A terminal's size in character cells. */
export const TerminalSize = Schema.Struct({
  cols: Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 1000 })),
  rows: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 })),
})
export type TerminalSize = typeof TerminalSize.Type

export const RestartPolicy = Schema.Struct({
  policy: Schema.Literals(restartPolicies),
  /** Automatic restarts allowed before the supervisor gives up. Default 3. */
  maxRestarts: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
})
export type RestartPolicy = typeof RestartPolicy.Type

export const Process = Schema.Struct({
  /** The unique, idempotent key: starting a name that already runs returns the running process. */
  name: Schema.String,
  command: Schema.String,
  cwd: Schema.String,
  /** The thread whose call started it (the caller's scope); null when a person's CLI or an installation-wide caller started it. */
  thread: Schema.NullOr(Schema.String),
  /** Environment the caller set. The supervisor's own environment is inherited underneath. */
  env: Schema.Record(Schema.String, Schema.String),
  ports: Ports,
  restart: RestartPolicy,
  status: Schema.Literals(processStatuses),
  pid: Schema.NullOr(Schema.Int),
  /** Exit code of the last run; `null` while running or when a signal ended it before any code. */
  exitCode: Schema.NullOr(Schema.Int),
  /** Automatic restarts done so far. */
  restarts: Schema.Int,
  startedAt: Schema.Int,
  updatedAt: Schema.Int,
  /** Absolute path of the append-only output log that `processes.logs` and `processes.follow` read. */
  log: Schema.String,
  /** Why it is not running, when it is not. */
  note: Schema.NullOr(Schema.String),
  /** It runs on a pseudo-terminal: `processes.input` types into it and `processes.resize` sizes it. */
  terminal: Schema.Boolean,
  /**
   * The fleet worker whose own supervisor runs it (`processes.start { placement }`); absent for a process on this
   * machine. `log` and `cwd` are paths on that worker.
   */
  worker: Schema.optionalKey(Schema.String),
})
export type Process = typeof Process.Type

/** Where `processes.start` runs a process instead of this machine: a named fleet worker, or any one carrying every label. */
export const ProcessPlacement = Schema.Struct({
  workerId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))).annotate({
    description: 'The worker id, as `fleet.workers` lists it.',
  }),
  labels: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))).check(Schema.isMaxLength(32))).annotate({
    description: 'Any connected worker carrying every one of these labels (`gpu`, `region=eu`).',
  }),
})
export type ProcessPlacement = typeof ProcessPlacement.Type

export class ProcessNotFound extends Schema.TaggedError<ProcessNotFound>()('ProcessNotFound', {
  name: Schema.String,
  hint: Schema.String,
}) {}

/** The command could not be started at all: missing shell, cwd or executable. */
export class ProcessStartFailed extends Schema.TaggedError<ProcessStartFailed>()('ProcessStartFailed', {
  name: Schema.String,
  command: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** Killing the process group failed (permissions, or the group is gone between the check and the signal). */
export class ProcessSignalFailed extends Schema.TaggedError<ProcessSignalFailed>()('ProcessSignalFailed', {
  name: Schema.String,
  pid: Schema.NullOr(Schema.Int),
  message: Schema.String,
  hint: Schema.String,
}) {}

export class ProcessStorageFailure extends Schema.TaggedError<ProcessStorageFailure>()('ProcessStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The supervisor did not answer a request in time, answered garbage, or lost the response file. */
export class ProcessControlFailure extends Schema.TaggedError<ProcessControlFailure>()('ProcessControlFailure', {
  operation: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** No supervisor is reachable for this installation and it could not be started. */
export class SupervisorUnavailable extends Schema.TaggedError<SupervisorUnavailable>()('SupervisorUnavailable', {
  home: Schema.String,
  message: Schema.String,
  hint: Schema.String,
  /**
   * Set when an older build's supervisor still holds this home and was not stopped automatically because it runs
   * processes (`running`) or does not answer (`null`): `processes.shutdown` replaces it, which a page offers as one button.
   * `build` is the one it recorded, `null` when it predates recorded builds.
   */
  outdated: Schema.optionalKey(
    Schema.Struct({ pid: Schema.Int, protocol: Schema.Int, build: Schema.NullOr(Schema.String), running: Schema.NullOr(Schema.Int) }),
  ),
}) {}

/** A request the supervisor could not decode: a version mismatch between the plugin and the supervisor it found. */
export class ProcessRequestInvalid extends Schema.TaggedError<ProcessRequestInvalid>()('ProcessRequestInvalid', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** Starting this command would exceed a configured per-command limit: the surplus spawn is refused (or its queue wait ran out). */
export class ProcessLimitReached extends Schema.TaggedError<ProcessLimitReached>()('ProcessLimitReached', {
  name: Schema.String,
  command: Schema.String,
  limit: Schema.String,
  max: Schema.Int,
  running: Schema.Int,
  reason: Schema.Literals(['limit', 'wait-timeout']),
  message: Schema.String,
  hint: Schema.String,
}) {}

/** Why a move refused to park, restore or restart a process: every reason names the one next step. */
export const ScratchBlockReason = Schema.Literals([
  'undeclared',
  'not-restartable',
  'no-recipe',
  'readiness-failed',
  'start-failed',
  'manifest-mismatch',
  'path-refused',
  'port-missing',
  'too-large',
])
export type ScratchBlockReason = typeof ScratchBlockReason.Type

/** Why a move refused to park, restore or restart a process, with the one next step that unblocks it. */
export class ScratchBlocked extends Schema.TaggedError<ScratchBlocked>()('ScratchBlocked', {
  name: Schema.String,
  reason: ScratchBlockReason,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A move epoch older than the one this installation holds: a stale source, or a retry that names a finished move. */
export class ScratchStale extends Schema.TaggedError<ScratchStale>()('ScratchStale', {
  name: Schema.String,
  epoch: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** What the supervisor may report; every tag has a `hint`, so a failure reaches the caller with a recovery path. */
export const DaemonError = Schema.Union([ProcessNotFound, ProcessStartFailed, ProcessSignalFailed, ProcessStorageFailure, ProcessRequestInvalid])
export type DaemonError = typeof DaemonError.Type

/**
 * Every operation reports the same error channel: which failure is possible depends on the call, and a caller that
 * branches on `_tag` should not have to know which subset its contract declared.
 */
export const ProcessesError = Schema.Union([
  ProcessNotFound,
  ProcessStartFailed,
  ProcessSignalFailed,
  ProcessStorageFailure,
  ProcessRequestInvalid,
  ProcessControlFailure,
  SupervisorUnavailable,
  ScratchBlocked,
  ScratchStale,
  ProcessLimitReached,
])
export type ProcessesError = typeof ProcessesError.Type

export const processesStart = defineOperation({
  id: 'processes.start',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Starts a long-running command (dev server, watcher) under this installation's detached supervisor, so it survives harness restarts and plugin hot reloads. Idempotent by \`name\`: while a process with that name runs, the running one is returned instead of a duplicate. Its output goes to a log that \`processes.logs\` reads. ${mutates}`,
  input: Schema.Struct({
    name: ProcessName,
    command: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(4000)).annotate({
      description: 'Shell command line, run with `/bin/sh -c` in `cwd`.',
    }),
    cwd: Schema.optionalKey(Schema.String).annotate({
      description: 'Working folder. Defaults to the workspace root of `thread`, else of the calling thread.',
    }),
    env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)).annotate({
      description: "Extra environment. The supervisor's environment is inherited underneath.",
    }),
    ports: Schema.optionalKey(Ports).annotate({
      description: 'Named ports exported as `NOTRECODE_PORT_<NAME>`; pass the `workspaces.recipe` ports of the workspace.',
    }),
    thread: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))).annotate({
      description: "The thread the process belongs to: it lists under that thread and its ports show in the thread's top bar. Defaults to the calling thread.",
    }),
    restart: Schema.optionalKey(
      Schema.Struct({
        policy: Schema.optionalKey(Schema.Literals(restartPolicies)),
        maxRestarts: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 }))),
      }),
    ).annotate({ description: 'Restart on exit. Default `never`; `on-failure` retries a nonzero exit, `always` retries any exit.' }),
    terminal: Schema.optionalKey(TerminalSize).annotate({
      description: 'Run it on a pseudo-terminal of this size (an interactive shell) instead of pipes; `processes.input` types into it.',
    }),
    placement: Schema.optionalKey(ProcessPlacement).annotate({
      description:
        "Run it on a fleet worker under that worker's own supervisor instead of here (needs the fleet plugin). `cwd` is then a path on the worker, its home by default; `processes.logs`, `follow`, `stop` and `restart` reach it by name, and `fleet.tunnel` or a portal reach its port.",
    }),
  }),
  output: Process,
  error: ProcessesError,
})

export const processesPrepare = defineOperation({
  id: 'processes.prepare',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Makes the background process that holds terminals ready, so the next one opens at once. Starts no command, never touches what runs, and is safe to call again. Runs only when somebody is about to open a terminal.',
  input: Schema.Struct({}),
  output: Schema.Struct({}),
  error: ProcessesError,
})

export const processesInput = defineOperation({
  id: 'processes.input',
  kind: 'mutation',
  asksAs: 'types into a process',
  exposure: ['admin'],
  description: `Types into a process started with \`terminal\`: \`data\` is what the keyboard sends, escape sequences and control characters included (\`\\r\` is Enter, \`\\u0003\` is Ctrl+C). ${mutates}`,
  input: Schema.Struct({
    name: ProcessName.annotate({ description: 'The process started with `terminal`, as `processes.list` names it.' }),
    data: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(65_536)).annotate({ description: 'The keys, as a terminal sends them.' }),
  }),
  output: Schema.Struct({}),
  error: ProcessesError,
})

export const processesResize = defineOperation({
  id: 'processes.resize',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Sets the size of a process's terminal in character cells, as a terminal window's resize does; the shell redraws for it. ${mutates}`,
  input: Schema.Struct({
    name: ProcessName.annotate({ description: 'The process started with `terminal`, as `processes.list` names it.' }),
    size: TerminalSize,
  }),
  output: Schema.Struct({}),
  error: ProcessesError,
})

export const processesList = defineOperation({
  id: 'processes.list',
  kind: 'query',
  exposure: ['default'],
  description:
    'Every process this installation has started, running ones first, then by name; `thread` keeps only the ones that thread started. One that was running on a fleet machine that no longer answers has the status `unknown`; one on a machine that is slow to answer is as last read, and its `note` says how old that is. Read-only.',
  input: Schema.Struct({
    thread: Schema.optionalKey(Schema.String).annotate({ description: 'Only the processes this thread started.' }),
  }),
  output: Schema.Array(Process),
  error: ProcessesError,
})

export const FrameProbe = Schema.Struct({
  /** The address as the probe read it: a bare `localhost:5173` becomes `http://localhost:5173/`. */
  url: Schema.String,
  verdict: Schema.Literals(['open', 'refused', 'unreachable']),
  /** The HTTP status, or null when nothing answered. */
  status: Schema.NullOr(Schema.Int),
  /** The header that refused framing (`X-Frame-Options: deny`), or `''`. */
  detail: Schema.String,
  /**
   * Why the asked host answered nothing although the server's own loopback answers the same port (a dev server bound to
   * 127.0.0.1 only), with what to change; absent otherwise.
   */
  hint: Schema.optionalKey(Schema.String),
})
export type FrameProbe = typeof FrameProbe.Type

export const processesProbe = defineOperation({
  id: 'processes.probe',
  kind: 'query',
  exposure: ['default'],
  description:
    'Whether a web address answers and lets a page at `origin` show it in a frame: `open`, `refused` (the X-Frame-Options or CSP frame-ancestors header that refuses it is in `detail`) or `unreachable`, with `hint` when the server reaches the same port on loopback only. One GET from the server, headers only, 3 s, no cookies. The preview panel asks before every address it frames. Read-only.',
  input: Schema.Struct({
    url: Schema.String.annotate({ description: 'The address: `http://localhost:5173/`, or a bare `localhost:5173`.' }),
    origin: Schema.optionalKey(Schema.String).annotate({
      description: "The framing page's origin (`http://192.168.1.44:7340`); without it only a page that allows any origin is `open`.",
    }),
  }),
  output: FrameProbe,
  error: ProcessesError,
})

export const processesCount = defineOperation({
  id: 'processes.count',
  kind: 'query',
  exposure: ['default'],
  description: 'How many processes run now and how many failed: the count the Processes panel wears on its rail item and tab. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ running: Schema.Int, failed: Schema.Int }),
  error: ProcessesError,
})

/** How many jobs of one thread run now. */
const ThreadRunning = Schema.Struct({ thread: Schema.String, running: Schema.Int })
export type ThreadRunning = typeof ThreadRunning.Type

export const processesRunning = defineOperation({
  id: 'processes.running',
  kind: 'query',
  description:
    'Internal to the thread list: how many jobs run now for each thread that has one (terminals left out), without the processes themselves. Never waits for another machine: its last known jobs count. Not exposed. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ threads: Schema.Array(ThreadRunning) }),
  error: ProcessesError,
})

export const processesReplaceIdle = defineOperation({
  id: 'processes.replaceIdle',
  kind: 'subscription',
  // It runs once at server start and ends, so a plugin change lets it finish and never interrupts a replacement.
  onGenerationChange: 'keep',
  description:
    'Internal housekeeping at server start: replaces a supervisor of another build that runs nothing with one of this build, emits one item and ends. Never replaces one that runs something, does not answer, or is too old to check. Not exposed.',
  input: Schema.Struct({}),
  output: Schema.Struct({ replaced: Schema.Boolean }),
  error: ProcessesError,
})

export const processesWatch = defineOperation({
  id: 'processes.watch',
  kind: 'subscription',
  exposure: ['default'],
  description:
    'Each time the supervisor records a change to its processes (one started, stopped, restarted, exited or failed, from any client or on its own), with when it was seen: what a live view follows to read `processes.count` or `processes.list` again. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ at: Schema.Number }),
  error: ProcessesError,
})

export const processesLogs = defineOperation({
  id: 'processes.logs',
  kind: 'query',
  exposure: ['admin'],
  description: 'The last `tail` lines of a process log plus its current status. Read-only; works for a stopped process too.',
  input: Schema.Struct({
    name: ProcessName,
    tail: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 }))).annotate({ description: 'Lines from the end. Default 200.' }),
  }),
  output: Schema.Struct({
    process: Process,
    text: Schema.String,
    /** Byte offset after `text`: pass it as `from` to `processes.follow` to continue without replaying it. */
    cursor: Schema.Int,
    /** The log is longer than the window that was read, so older output is not in `text`. */
    truncated: Schema.Boolean,
  }),
  error: ProcessesError,
})

export const ProcessLogEvent = Schema.Union([
  Schema.TaggedStruct('Snapshot', {
    process: Process,
    /** The tail the caller asked for when it subscribed; empty when it resumed from `from`. */
    text: Schema.String,
    cursor: Schema.Int,
  }),
  Schema.TaggedStruct('Append', { process: Process, text: Schema.String, cursor: Schema.Int }),
  Schema.TaggedStruct('Status', { process: Process }),
])
export type ProcessLogEvent = typeof ProcessLogEvent.Type

export const processesFollow = defineOperation({
  id: 'processes.follow',
  kind: 'subscription',
  exposure: ['admin'],
  description:
    'Follows a process log: a `Snapshot` of the requested tail, then an `Append` per new output and a `Status` whenever its status changes. Ends once the process stopped and its output is drained. Pass `from` with a previous cursor to continue a follow without replaying it.',
  input: Schema.Struct({
    name: ProcessName,
    tail: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4096 }))).annotate({ description: 'Snapshot lines. Default 200.' }),
    from: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
      description: 'Byte offset to continue after (a previous `cursor`), so a new follow does not replay output.',
    }),
  }),
  output: ProcessLogEvent,
  error: ProcessesError,
})

export const processesStop = defineOperation({
  id: 'processes.stop',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Stops a process and its whole process group (SIGTERM, then SIGKILL after a grace period) and keeps its record and log. An already stopped process is returned unchanged. ${mutates}`,
  input: Schema.Struct({
    name: ProcessName,
    /** Grace period between SIGTERM and SIGKILL. Default 5 s. */
    timeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 60_000 }))),
  }),
  output: Process,
  error: ProcessesError,
})

export const processesRestart = defineOperation({
  id: 'processes.restart',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Stops a process if it runs and starts it again with the same command, cwd, environment and ports. Log output is appended. ${mutates}`,
  input: Schema.Struct({ name: ProcessName, timeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 60_000 }))) }),
  output: Process,
  error: ProcessesError,
})

export const processesShutdown = defineOperation({
  id: 'processes.shutdown',
  kind: 'mutation',
  asksAs: 'stops every process',
  exposure: ['admin'],
  description: `Stops every process and the supervisor itself, and answers once that supervisor is gone. Requires \`confirm: true\`: running dev servers and watchers stop. The next \`processes.start\` starts a fresh supervisor. ${mutates}`,
  input: Schema.Struct({
    confirm: Schema.Literal(true).annotate({ description: 'Must be true: this stops every managed process on the installation.' }),
  }),
  output: Schema.Struct({ stopped: Schema.Array(Schema.String) }),
  error: ProcessesError,
})

/**
 * How a managed process's own state follows it to another machine, or why it cannot be moved at all. `restartable` is
 * declared with a recipe and its data paths, and is started again from that recipe only; `discardable` is stopped and
 * thrown away on purpose (its paths are shown, never copied); `blocking` — the default for anything undeclared — needs
 * the service to finish or a verified adapter before anything moves.
 */
const scratchKinds = ['restartable', 'discardable', 'blocking'] as const

const ScratchKind = Schema.Literals(scratchKinds)
type ScratchKind = typeof ScratchKind.Type

/** How a restored service says it is up: the named port it answers on, and how long a restore waits for it. */
const ScratchReadiness = Schema.Struct({
  /** The key in the `ports` a restore allocates; the service must accept a TCP connection on it. */
  port: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  /** How long a restore waits. Default 20 s. */
  withinMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 120_000 }))),
})

/**
 * How to start the service again on another machine: the only thing a move is allowed to run. It is deliberately
 * narrow — a command, a relative cwd, an environment and one readiness port — so a restore never executes a
 * setup script or a shell the descriptor did not name.
 */
const ScratchRecipe = Schema.Struct({
  command: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(4000)),
  /** The cwd inside the restored root. Default the root itself. */
  cwd: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(400))),
  /** Environment for the restored service, merged over the supervisor's. */
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  readiness: ScratchReadiness,
})

/**
 * What one managed process declares about its own state. A relative path is resolved against the workspace the process
 * ran in; an absolute path, a `..` segment or a symlink out of it is refused, so a declaration can never copy the home
 * directory.
 */
export const ScratchDescriptor = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  kind: ScratchKind,
  /** The app's own durable data: saved with the checkpoint and restored beside the service. */
  data: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMaxLength(1024)))),
  /** What a move throws away on purpose: shown by a park, never copied. */
  discard: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMaxLength(1024)))),
  /** How to start it again: only a `restartable` descriptor with one may be restored. */
  recipe: Schema.optionalKey(ScratchRecipe),
})
export type ScratchDescriptor = typeof ScratchDescriptor.Type

/** A parked process: its group is gone on the source and its declared data is saved off it, hash by hash. */
const ScratchPark = Schema.Struct({
  name: Schema.String,
  epoch: Schema.String,
  /** Bumped by every park, so a later restore or route can fence an earlier one. */
  generation: Schema.Int,
  kind: ScratchKind,
  /** The process group is gone: nothing of it runs on the source any more. */
  stopped: Schema.Boolean,
  /** Where the saved data lives on this installation. */
  checkpoint: Schema.String,
  files: Schema.Int,
  bytes: Schema.Int,
  /** Declared paths a move leaves behind, and the ones it never copies. */
  excluded: Schema.Array(Schema.String),
})

/** A verified restore: the data matched its manifest byte for byte and the declared recipe answered on its port. */
const ScratchRestore = Schema.Struct({
  name: Schema.String,
  epoch: Schema.String,
  generation: Schema.Int,
  /** The root the service runs in on the target. */
  root: Schema.String,
  /** The port the readiness probe first answered on. */
  port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })),
  files: Schema.Int,
  /** When readiness first answered. */
  readyAt: Schema.Int,
})

/** One process's declaration and where it stands: the record a route is allowed to trust. */
export const ScratchEntry = Schema.Struct({
  descriptor: ScratchDescriptor,
  /** The workspace the declared paths are relative to. */
  base: Schema.String,
  /** The move epoch in flight, and the generation that fences it. */
  epoch: Schema.NullOr(Schema.String),
  generation: Schema.Int,
  park: Schema.NullOr(ScratchPark),
  restore: Schema.NullOr(ScratchRestore),
})
export type ScratchEntry = typeof ScratchEntry.Type

export const processesScratchDeclare = defineOperation({
  id: 'processes.scratchDeclare',
  kind: 'mutation',
  description: `Declares how a managed process's own state follows it to another machine: \`restartable\` with the data paths to save and the recipe that starts it again, \`discardable\` with what a move throws away, or \`blocking\` when its state cannot be carried at all. Refuses an absolute path, a \`..\` segment and a path reached through a symlink out of the workspace. ${mutates}`,
  input: ScratchDescriptor,
  output: ScratchEntry,
  error: ProcessesError,
})

export const processesScratchPark = defineOperation({
  id: 'processes.scratchPark',
  kind: 'mutation',
  description: `Parks a process before it moves: stops its whole group, waits until nothing of it runs, then saves its declared data under this installation's checkpoints with one sha256 per file and a manifest. An undeclared or \`blocking\` process is refused rather than stopped: it must finish or supply a verified adapter first. ${mutates}`,
  input: Schema.Struct({
    name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    /** The move epoch this park belongs to; a second park of the same process needs a new one. */
    epoch: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    /** Grace period for the group to stop. Default 5 s. */
    timeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 60_000 }))),
  }),
  output: ScratchPark,
  error: ProcessesError,
})

export const processesScratchRestore = defineOperation({
  id: 'processes.scratchRestore',
  kind: 'mutation',
  description: `Restores a parked process into a new root: writes its saved data, checks every sha256 against the manifest, starts it from its declared recipe under the same move epoch and waits until its readiness port answers. Nothing runs that the descriptor did not name, and a mismatch or an unanswered readiness port stops it again instead of reporting a move. ${mutates}`,
  input: Schema.Struct({
    name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    /** The epoch of the park this restores: an older or newer one is refused. */
    epoch: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    /** The absolute root the service runs in on the target. */
    root: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
    /** The ports allocated on the target; the recipe's readiness port names one of them. */
    ports: Ports,
  }),
  output: ScratchRestore,
  error: ProcessesError,
})

export const processesScratchList = defineOperation({
  id: 'processes.scratchList',
  kind: 'query',
  description:
    "Every declared process's scratch: its kind, data and discard paths, recipe, and the park and restore it went through, with the generation that fences an older move. Read-only; this is what a portal move trusts before it changes a route.",
  input: Schema.Struct({}),
  output: Schema.Array(ScratchEntry),
  error: ProcessesError,
})

export const processesLimits = defineOperation({
  id: 'processes.limits',
  kind: 'query',
  exposure: ['default'],
  description:
    'The per-command spawn limits this installation enforces: how many matching processes may run, whether a spawn past the limit is refused or queued, and how long it waits. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ limits: Schema.Array(SpawnLimits.ResolvedCommandLimit) }),
  error: ProcessesError,
})

export const processesGuardAcquire = defineOperation({
  id: 'processes.guardAcquire',
  kind: 'mutation',
  description:
    'Internal spawn-guard seam: claims one slot for a command line before it is spawned, refusing or waiting according to the configured per-command limit. Called by shell, code-intel and supervised starts; no agent tool. Runs only when one of them is about to spawn a command.',
  input: SpawnLimits.GuardAcquireInput,
  output: SpawnLimits.GuardAcquireResult,
  error: ProcessesError,
})

export const processesGuardRelease = defineOperation({
  id: 'processes.guardRelease',
  kind: 'mutation',
  description:
    'Internal spawn-guard seam: releases the slot a ticket (or a supervised process name) holds. Idempotent: an unknown ticket answers released: false. Runs only when a guarded command ends or did not start.',
  input: SpawnLimits.GuardReleaseInput,
  output: Schema.Struct({ released: Schema.Boolean }),
  error: ProcessesError,
})

export const processesStatusLines = defineOperation({
  id: 'processes.statusLines',
  kind: 'query',
  exposure: ['default'],
  description:
    'One row per running process: its name, its state, how long ago it started and the command that shows more. The Activity rows of `notre status`. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({
    lines: Schema.Array(Schema.String),
    /** The count in words: `1 process`, `4 processes`. */
    words: Schema.String,
  }),
  error: ProcessesError,
})

export const processesStatusRows = defineOperation({
  id: 'processes.statusRows',
  kind: 'query',
  exposure: ['default'],
  description:
    "The running processes behind the status bar's Processes list, grouped by the thread that started them. `processes.list` is the full read. Read-only.",
  input: Schema.Struct({}),
  output: StatusRows,
  error: ProcessesError,
})

export const processOperations = [
  processesStart,
  processesPrepare,
  processesInput,
  processesResize,
  processesList,
  processesProbe,
  processesCount,
  processesRunning,
  processesReplaceIdle,
  processesWatch,
  processesLogs,
  processesFollow,
  processesStop,
  processesRestart,
  processesScratchDeclare,
  processesScratchPark,
  processesScratchRestore,
  processesScratchList,
  processesLimits,
  processesGuardAcquire,
  processesGuardRelease,
  processesStatusLines,
  processesStatusRows,
] as const

/** What the `processes-supervisor` plugin owns, so the supervisor can be stopped while the `processes` plugin is disabled. */
export const supervisorOperations = [processesShutdown] as const
