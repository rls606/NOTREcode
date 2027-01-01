import { Host } from '@notrecode/host'
import { Context, Effect, Exit, Layer, Option, Ref, Scope } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import type { InhibitorKind } from './contracts.ts'
import type { Text } from '@notrecode/runtime-contracts/texts'
import { keepAwakeTexts } from './texts.ts'

/** What one hold asks the OS: why the machine must stay awake, and which kinds of sleep to prevent. */
export interface InhibitorRequest {
  /** One line saying what is running (`a run is in flight`), passed as the reason where the tool takes one. */
  readonly reason: string
  /** Also keep the display awake. */
  readonly keepDisplayAwake: boolean
  /** macOS only: also prevent system sleep, which `caffeinate -s` applies on AC power. */
  readonly systemSleepOnAc: boolean
  /**
   * Hold on AC power only and leave a machine on battery as it is. macOS does it through `caffeinate -s` alone; the
   * Linux and Windows tools have no such hold, so they hold on battery too.
   */
  readonly onlyOnAc: boolean
}

/** One held assertion. `release` is idempotent and also happens when the plugin's scope closes. */
export interface InhibitorHandle {
  readonly release: Effect.Effect<void>
}

/**
 * Why a hold could not start, as `keepAwake.status` and `notre doctor` report it. A missing tool is never a warning on a
 * one-shot command's stderr: the work it was protecting still runs, and the person finds the fix here.
 */
export interface InhibitorUnavailable {
  /** What failed, as the platform said it: the tool and the error. */
  readonly summary: string
  /** What to change so a long run is not cut short by sleep. */
  readonly hint: string
  /** `summary` as a text, for a reader in another language. */
  readonly text: Text
  /** `hint` as a text. */
  readonly hintText: Text
}

/**
 * The OS sleep inhibitor, as a service so a test substitutes its own through a Layer: the plugin only ever asks for a
 * hold and releases it. The real implementation is `systemInhibitorLayer`.
 */
export interface SleepInhibitorShape {
  /** The tool this machine would hold, by name; `none` on a platform without one. */
  readonly kind: InhibitorKind
  /** Why the last hold could not start; `Option.none` when it worked or was never tried. */
  readonly unavailable: Effect.Effect<Option.Option<InhibitorUnavailable>>
  /**
   * Holds one assertion for as long as the returned handle lives. A missing tool never fails the call: it records what
   * went wrong for the status and `notre doctor`, and answers a handle that holds nothing, so the work it was protecting
   * still runs.
   */
  readonly hold: (request: InhibitorRequest) => Effect.Effect<InhibitorHandle>
}

export const SleepInhibitor = Context.Service<SleepInhibitorShape>('@notrecode/keep-awake/SleepInhibitor')

/** The programs to run instead of the ones on PATH, by platform. */
export interface InhibitorCommands {
  readonly caffeinate?: string | undefined
  readonly systemdInhibit?: string | undefined
  readonly powershell?: string | undefined
}

export interface InhibitorInvocation {
  readonly command: string
  readonly args: ReadonlyArray<string>
}

const hints = {
  caffeinate: keepAwakeTexts.hintCaffeinate,
  'systemd-inhibit': keepAwakeTexts.hintSystemd,
  powershell: keepAwakeTexts.hintPowershell,
  none: keepAwakeTexts.hintNone,
}

/** Why a hold could not start and the fix a person applies, as texts; `summary` and `hint` are their English. */
const unavailableOf = (kind: InhibitorKind, text: Text): InhibitorUnavailable => {
  const hintText = hints[kind]()
  return { summary: text.en, hint: hintText.en, text, hintText }
}

/** `--why` and the other one-line reason arguments: one line, bounded, with no control characters. */
const whyText = (reason: string): string => {
  const oneLine = reason.replaceAll(/\s+/gu, ' ').trim()
  return oneLine.length <= 200 ? oneLine : `${oneLine.slice(0, 199)}…`
}

const esContinuous = 0x8000_0000
const esSystemRequired = 0x0000_0001
const esDisplayRequired = 0x0000_0002

/**
 * The PowerShell child that calls SetThreadExecutionState and re-asserts it while notrecode runs: `ES_CONTINUOUS` keeps
 * the assertion until the child resets it or exits, and the loop ends as soon as notrecode's pid is gone, so a crashed
 * notrecode never leaves the machine awake.
 */
const powershellScript = (options: { readonly pid: number; readonly keepDisplayAwake: boolean }): string => {
  const flags = esContinuous | esSystemRequired | (options.keepDisplayAwake ? esDisplayRequired : 0)
  return [
    `Add-Type -Namespace Notrecode -Name Power -MemberDefinition '[DllImport("kernel32.dll", SetLastError = true)] public static extern uint SetThreadExecutionState(uint esFlags);'`,
    `$flags = ${String(flags)}`,
    `while (Get-Process -Id ${String(options.pid)} -ErrorAction SilentlyContinue) { [void][Notrecode.Power]::SetThreadExecutionState($flags); Start-Sleep -Milliseconds 30000 }`,
    `[void][Notrecode.Power]::SetThreadExecutionState(${String(esContinuous)})`,
  ].join('\n')
}

const caffeinateFlags = (request: InhibitorRequest): ReadonlyArray<string> => {
  if (request.onlyOnAc) return ['-s']
  return ['-i', ...(request.keepDisplayAwake ? ['-d'] : []), ...(request.systemSleepOnAc ? ['-s'] : [])]
}

/**
 * The argv that holds one assertion on `platform`, or `null` on a platform with no known tool. Arguments only, no shell
 * interpretation of the reason; every child also ends when `pid` exits, so an assertion never outlives notrecode:
 *
 * 1. macOS: `caffeinate -i -w <pid>`, plus `-d` for the display and `-s` for system sleep on AC power. A hold for AC
 *    power only is `caffeinate -s -w <pid>`: `-i` and `-d` act on battery too.
 * 2. Linux: `systemd-inhibit --what=idle:sleep --who=notrecode --mode=block`, holding a `sh` child that exits with `pid`.
 * 3. Windows: PowerShell, whose child calls `SetThreadExecutionState(ES_CONTINUOUS|ES_SYSTEM_REQUIRED)`.
 */
export const invocationOf = (options: {
  readonly platform: string
  readonly pid: number
  readonly request: InhibitorRequest
  readonly commands?: InhibitorCommands | undefined
}): InhibitorInvocation | null => {
  const why = whyText(options.request.reason)
  switch (options.platform) {
    case 'darwin':
      return {
        command: options.commands?.caffeinate ?? 'caffeinate',
        args: [...caffeinateFlags(options.request), '-w', String(options.pid)],
      }
    case 'linux':
      // `idle` already covers the display: the desktop session sees the inhibitor and stops dimming and blanking.
      return {
        command: options.commands?.systemdInhibit ?? 'systemd-inhibit',
        args: [
          '--what=idle:sleep',
          '--who=notrecode',
          `--why=${why}`,
          '--mode=block',
          'sh',
          '-c',
          'while kill -0 "$1" 2>/dev/null; do sleep 2; done',
          'notrecode',
          String(options.pid),
        ],
      }
    case 'win32':
      return {
        command: options.commands?.powershell ?? 'powershell',
        args: ['-NoProfile', '-NonInteractive', '-Command', powershellScript({ pid: options.pid, keepDisplayAwake: options.request.keepDisplayAwake })],
      }
    default:
      return null
  }
}

const kindOf = (platform: string): InhibitorKind => {
  switch (platform) {
    case 'darwin':
      return 'caffeinate'
    case 'linux':
      return 'systemd-inhibit'
    case 'win32':
      return 'powershell'
    default:
      return 'none'
  }
}

/** One held child: its own scope holds the process, so closing that scope kills it, and release closes that scope. */
const heldChild = Effect.fn('held child')(function* (options: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly invocation: InhibitorInvocation
  readonly lifetime: Scope.Scope
  readonly onUnavailable: (text: Text) => Effect.Effect<void>
}): Effect.fn.Return<InhibitorHandle> {
  const childScope = yield* Scope.make()
  // The generation's scope owns the child too, so an unload kills it even if a release never ran.
  yield* Scope.addFinalizer(options.lifetime, Scope.close(childScope, Exit.void))
  // It lives as long as the work, so it holds no project folder; a traced test that runs a turn also has no child that
  // could have read the checkout, and its stored pass outlives an unrelated edit.
  const command = ChildProcess.make(options.invocation.command, [...options.invocation.args], { stdin: 'ignore', cwd: '/' })
  const spawned = yield* options.spawner.spawn(command).pipe(
    Scope.provide(childScope),
    Effect.map(Option.some),
    Effect.catchTag('PlatformError', error =>
      Effect.as(options.onUnavailable(keepAwakeTexts.couldNotStart({ command: options.invocation.command, error: error.message })), Option.none()),
    ),
  )
  if (Option.isNone(spawned)) {
    yield* Scope.close(childScope, Exit.void)
    return { release: Effect.void }
  }
  // The child outlives this call: a fiber waits for it to exit, then closes its scope.
  yield* spawned.value.exitCode.pipe(Effect.ensuring(Scope.close(childScope, Exit.void)), Effect.forkIn(options.lifetime))

  return { release: Scope.close(childScope, Exit.void).pipe(Effect.asVoid) }
})

/** The real inhibitor, holding one child per assertion and killing it on release or when the plugin's scope closes. */
export const systemInhibitorLayer = (options: { readonly commands?: InhibitorCommands | undefined }) =>
  Layer.effect(
    SleepInhibitor,
    Effect.gen(function* () {
      const host = yield* Host
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      // The layer's own scope: every held child lives here and dies with the generation that loaded the plugin.
      const lifetime = yield* Scope.Scope
      const kind = kindOf(host.platform)
      // A platform with no tool cannot hold anything, and that is knowable before work starts: say so up front.
      const unavailable = yield* Ref.make<Option.Option<InhibitorUnavailable>>(
        kind === 'none' ? Option.some(unavailableOf(kind, keepAwakeTexts.noInhibitor({ platform: host.platform }))) : Option.none(),
      )

      /**
       * Keeps the reason in the status, and logs it below the default level: a command that answered its turn must not
       * print a warning about an optional tool. `notre doctor` and `keepAwake.status` report it with the fix.
       */
      const onUnavailable = (text: Text) =>
        Effect.gen(function* () {
          const failure = unavailableOf(kind, text)
          yield* Ref.set(unavailable, Option.some(failure))
          yield* Effect.logDebug(failure.summary, { hint: failure.hint })
        })

      const hold = (request: InhibitorRequest): Effect.Effect<InhibitorHandle> =>
        Effect.gen(function* () {
          const invocation = invocationOf({ platform: host.platform, pid: host.pid, request, commands: options.commands })
          if (invocation === null) {
            yield* onUnavailable(keepAwakeTexts.noInhibitor({ platform: host.platform }))
            return { release: Effect.void }
          }
          return yield* heldChild({ spawner, invocation, lifetime, onUnavailable })
        })

      return { kind, unavailable: Ref.get(unavailable), hold } satisfies SleepInhibitorShape
    }),
  )
