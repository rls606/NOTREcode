import { type Contribution, contribute } from '@notrecode/kernel/contribution'
import { KernelHandle, type KernelHandleShape } from '@notrecode/kernel/kernel-service'
import { type AnyOperation, defineOperation } from '@notrecode/kernel/operation'
import { Secrets } from '@notrecode/runtime-contracts/secrets'
import { McpServerAsks } from '@notrecode/runtime-contracts/mcp-server-asks'
import { Cause, type Duration, Effect, Exit, Option, Predicate, Queue, Record, Redacted, Schema, Scope, Semaphore } from 'effect'
import { McpClient, McpClientError, McpProtocol, McpSchema } from 'effect/ai'
import { FetchHttpClient } from 'effect/http'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { McpToolFailed, type ServerConfig, type ServerProblem, type ServerStatus } from './contracts/servers.ts'
import type { EventHub } from './events.ts'
import { type ConnectFailure, ServerProblems } from './server-problem.ts'
import { SecretBlanking } from './secret-blanking.ts'
import { versionOf } from './version.ts'
import { stdioTransport } from './stdio-transport.ts'

/** One MCP tool, registered as a kernel operation for one generation. */
interface ToolBinding {
  readonly operation: AnyOperation
  readonly contribution: Contribution
}

/** A client on its own transport scope, with the tools it declared; `Live` adds the scope and its borrowers. */
interface Connection {
  /** Absent on a connection started from a saved tool list: the server could not be reached yet. */
  readonly client: McpClient.McpClient | undefined
  tools: ReadonlyArray<McpSchema.Tool>
  alive: boolean
  error: string | null
  /** Why it is not connected, for a person (`ServerStatus.problem`); `null` while it is. */
  problem: ServerProblem | null
}

/**
 * One connected client generation. An expired HTTP session replaces it: the retired generation closes once the last
 * call borrowing it lets go, so a call already in flight keeps the transport it started on.
 */
interface Live extends Connection {
  readonly scope: Scope.Closeable
  /** The values this server was given as secrets (stored references, the address's sign-in): blanked in what a call answers. */
  readonly hidden: ReadonlyArray<Redacted.Redacted<string>>
  borrowers: number
  retired: boolean
  closed: boolean
}

/** What a bound tool needs from the pool: the generation to send on, how to hold it, and how to replace an expired one. */
interface Sessions {
  readonly current: (entry: Entry) => Effect.Effect<Live>
  readonly borrow: (live: Live) => Effect.Effect<Live, never, Scope.Scope>
  readonly reconnect: (entry: Entry, expired: Live) => Effect.Effect<Option.Option<Live>>
}

/** A connection shared by every generation that loads its server, closed when the last one lets go (make-before-break). */
interface Entry {
  readonly key: string
  readonly name: string
  readonly config: ServerConfig
  readonly handle: KernelHandleShape
  /** The generation calls go to; a confirmed session expiry replaces it. */
  live: Live
  refs: number
  /** Serializes reconnects, so every caller that saw the same expiry shares one handshake. */
  readonly lock: Semaphore.Semaphore
  /** A write confirmed the session expired: the next call reconnects before it sends anything. */
  stale: boolean
  /** Listed from its saved tools and never tried (`lease`'s `deferred`), until something needs its connection. */
  deferred: boolean
  /**
   * Reopens this server's connection with the services its setup ran with, so a reconnect at call time needs none of its
   * own: the spawner it may need and the secrets it resolves again (a refreshed token) are captured here.
   */
  readonly reopen: Effect.Effect<Option.Option<Live>>
}

export interface Lease {
  readonly status: ServerStatus
  readonly bindings: ReadonlyArray<ToolBinding>
  /** The tool list a connected server answered, encoded for storage, so the next start can list them before it connects. */
  readonly listed: string | undefined
}

const SavedTools = Schema.fromJsonString(Schema.Array(McpSchema.Tool))
const decodeSaved = Schema.decodeUnknownOption(SavedTools)
const encodeSaved = Schema.encodeOption(SavedTools)

const ToolOutput = Schema.Struct({
  /** The text blocks joined by blank lines: what a model reads. */
  text: Schema.String,
  content: Schema.Array(Schema.Json),
  structured: Schema.NullOr(Schema.Json),
})

const toJson = Schema.decodeUnknownOption(Schema.Json)

/** MCP tool names allow `A-Za-z0-9_-.`; anything else becomes `_` so the operation id stays a plain dotted path. */
const toolSegment = (name: string) => name.replace(/[^A-Za-z0-9_.-]/g, '_')

export const toolOperationId = (server: string, tool: string) => `mcp.${server}.${toolSegment(tool)}`

/** The remote JSON Schema, kept for `ops describe`, `tools.list` and agents; the server validates arguments itself. */
const remoteInput = (inputSchema: McpSchema.Tool['inputSchema']) => {
  const document = Option.getOrElse(toJson(inputSchema), () => ({ type: 'object' }))
  return Schema.Record(Schema.String, Schema.Json).check(Schema.makeFilter(() => true, { toJsonSchema: () => ({ ...Object(document) }) }))
}

const textOf = (content: ReadonlyArray<McpSchema.ContentBlock>) => content.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('\n\n')

const contentJson = (content: ReadonlyArray<McpSchema.ContentBlock>) => content.flatMap(block => Option.toArray(toJson(block)))

/** A server that assigned a session id let it expire: the one failure that proves the request never reached its work. */
const isExpiredSession = (error: McpClientError.McpClientError) =>
  McpClientError.isMcpClientError(error) && Schema.is(McpClientError.ClosedError)(error.reason) && error.reason.sessionExpired === true

/** The transport broke (the process exited, the socket dropped): the server may be fine, the connection is not. */
const isLostConnection = (error: McpClientError.McpClientError) =>
  McpClientError.isMcpClientError(error) && (Schema.is(McpClientError.TransportError)(error.reason) || Schema.is(McpClientError.ClosedError)(error.reason))

/** A reconnected server still offers the tool this operation was registered for, with the same input and read-only mark. */
const sameTool = (fresh: McpSchema.Tool | undefined, bound: McpSchema.Tool): fresh is McpSchema.Tool =>
  fresh !== undefined &&
  (fresh.annotations?.readOnlyHint === true) === (bound.annotations?.readOnlyHint === true) &&
  JSON.stringify(fresh.inputSchema) === JSON.stringify(bound.inputSchema)

const bindTool = (options: { readonly sessions: Sessions; readonly entry: Entry; readonly server: string; readonly tool: McpSchema.Tool }): ToolBinding => {
  const tool = options.tool
  const readOnly = tool.annotations?.readOnlyHint === true
  const summary = tool.description ?? tool.title ?? tool.name
  const operation = defineOperation({
    id: toolOperationId(options.server, tool.name),
    kind: readOnly ? 'query' : 'mutation',
    version: versionOf([JSON.stringify(tool.inputSchema), summary]),
    description: `${summary} (MCP tool \`${tool.name}\` on server \`${options.server}\`${readOnly ? '' : '; runs only when the person asked'})`,
    input: remoteInput(tool.inputSchema),
    output: ToolOutput,
    error: McpToolFailed,
  })
  const failed = (message: string, content: ReadonlyArray<Schema.Json> = []) => new McpToolFailed({ server: options.server, tool: tool.name, message, content })
  const unreachable = (message: string) => failed(`${message}; check the server with mcp.servers.list, or run mcp.servers.refresh`)
  /** Sends one call on the generation it borrowed: the descriptor comes from that generation, not from a stale snapshot. */
  const send = (live: Live, target: McpSchema.Tool, input: Record.ReadonlyRecord<string, Schema.Json>) =>
    Effect.scoped(
      options.sessions
        .borrow(live)
        .pipe(
          Effect.flatMap(held =>
            held.client === undefined
              ? Effect.fail(new McpClientError.McpClientError({ reason: new McpClientError.TransportError({ description: 'not connected' }) }))
              : held.client.callTool({ tool: held.tools.find(each => each.name === target.name) ?? target, arguments: input }),
          ),
        ),
    )
  /** A tool's own error text and content go back to its caller, so an agent can correct the call; secret values are blanked. */
  const answer = (live: Live, result: McpSchema.CallToolResult) => {
    if (result.isError !== true) return succeeded(result)
    const blank = SecretBlanking.blanker(live.hidden)
    return Effect.fail(failed(blank.text(textOf(result.content)) || 'the tool reported an error', contentJson(result.content).map(blank.json)))
  }
  const succeeded = (result: McpSchema.CallToolResult) =>
    Effect.succeed({
      text: textOf(result.content),
      content: contentJson(result.content),
      structured: result.structuredContent === undefined ? null : Option.getOrNull(toJson(result.structuredContent)),
    })
  const call = (input: Record.ReadonlyRecord<string, Schema.Json>) =>
    Effect.gen(function* () {
      const before = options.entry.live
      // A connection known to be down reconnects before anything is sent, so even a write is safe to send on the new one.
      const live = yield* options.sessions.current(options.entry)
      if (!live.alive)
        return yield* Effect.fail(
          failed(`the MCP server ${options.server} is disconnected and reconnecting failed (${live.error ?? 'closed'}); check it with mcp.servers.list`),
        )
      if (
        live !== before &&
        !sameTool(
          live.tools.find(each => each.name === tool.name),
          tool,
        )
      )
        return yield* Effect.fail(
          unreachable(`the MCP server ${options.server} reconnected but no longer lists ${tool.name} with the same input, so the call was not sent`),
        )
      const first = yield* Effect.result(send(live, tool, input))
      if (first._tag === 'Success') return yield* answer(live, first.success)
      if (!isExpiredSession(first.failure)) {
        // A refused token never reached the tool: the next call reconnects, which refreshes a signed-in server's token.
        if (isUnauthorized(first.failure)) {
          options.entry.stale = true
          return yield* Effect.fail(
            failed(`${options.server} refused the token; the next call refreshes it and reconnects, or run \`notre mcp sign-in ${options.server}\``),
          )
        }
        if (!isLostConnection(first.failure)) return yield* Effect.fail(unreachable(connectionMessage(first.failure)))
        options.entry.stale = true
        return yield* Effect.fail(
          failed(
            `the connection to ${options.server} was lost; the next call reconnects${readOnly ? '' : `, so check whether ${tool.name} ran before asking again`}`,
          ),
        )
      }
      // A write cannot be replayed: the server may have committed it before its session answer was lost.
      if (!readOnly) {
        options.entry.stale = true
        return yield* Effect.fail(
          failed(
            `the MCP session for ${options.server} expired, so ${tool.name} was not sent again; run mcp.servers.refresh, then check whether it ran before asking again`,
          ),
        )
      }
      const recovered = yield* options.sessions.reconnect(options.entry, live)
      if (Option.isNone(recovered))
        return yield* Effect.fail(unreachable(`the MCP session for ${options.server} expired and reconnecting failed (${live.error ?? 'no reason given'})`))
      const fresh = recovered.value.tools.find(each => each.name === tool.name)
      if (!sameTool(fresh, tool))
        return yield* Effect.fail(
          unreachable(
            `the MCP session for ${options.server} expired and the server no longer lists ${tool.name} with the same read-only input, so the call was not retried`,
          ),
        )
      const second = yield* Effect.result(send(recovered.value, fresh, input))
      return yield* second._tag === 'Success' ? answer(recovered.value, second.success) : Effect.fail(unreachable(connectionMessage(second.failure)))
    }).pipe(Effect.withSpan('mcp tool call', { attributes: { server: options.server, tool: tool.name } }))
  return {
    operation,
    contribution: contribute(operation).impl({ name: `tool-${operation.id}`, run: call }),
  }
}

const resolveValues = Effect.fn('values resolve')(function* (values: Record.ReadonlyRecord<string, string> | undefined) {
  const secrets = yield* Secrets
  const entries = yield* Effect.forEach(Object.entries(values ?? {}), ([key, value]) =>
    SecretBlanking.isSecretRef(value)
      ? Effect.map(secrets.resolve(value), resolved => [key, resolved] as const)
      : Effect.succeed([key, Redacted.make(value)] as const),
  )

  return Object.fromEntries(entries)
})

const targetOf = McpServerAsks.displayTarget

const transportName = (config: ServerConfig) => (config.transport._tag === 'Stdio' ? 'stdio' : 'http')

const connectionMessage = (cause: unknown) => {
  if (Predicate.isTagged(cause, 'TimeoutError')) return 'timed out'
  const message = Predicate.hasProperty(cause, 'message') ? String(cause.message) : ''
  if (/\bENOENT\b|command not found|no such file/i.test(message)) return 'command not found'
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ECONNRESET|request failed|fetch failed|socket hang up/i.test(message)) return 'request failed'
  return 'connection failed; start its command or open its address yourself to see the error'
}

export interface PoolOptions {
  readonly events: EventHub
  readonly connectTimeout: Duration.Input
  /** Refreshes a signed-in server's token after it answered 401; true when there is a new one to try. */
  readonly reauthorize?: (input: { readonly server: string; readonly handle: KernelHandleShape }) => Effect.Effect<boolean>
}

/** The server answered 401: its credentials are missing or expired, which a sign-in or a refresh fixes. */
const isUnauthorized = (cause: unknown) =>
  McpClientError.isMcpClientError(cause) && Schema.is(McpClientError.HttpError)(cause.reason) && cause.reason.status === 401

/**
 * Connections to configured MCP servers. They outlive plugin generations: each generation's setup leases the ones it
 * loads, and a connection closes only when no generation holds it, so a refresh never restarts a server process. An HTTP
 * server that expires the session it assigned answers 404 once; the tool call that saw it reconnects, and a call already
 * in flight finishes on the transport it started on.
 */
export const makeConnectionPool = (options: PoolOptions) => {
  const entries = new Map<string, Entry>()
  const failures = new Map<string, string>()
  /** The same failures in a person's words, with the fix each calls for (`ServerStatus.problem`). */
  const problems = new Map<string, ServerProblem>()
  /** The servers whose last attempt stopped at a secret nothing answered for. */
  const unresolved = new Set<string>()
  const fail = (config: ServerConfig, message: string, failure: ConnectFailure) => {
    failures.set(config.name, message)
    problems.set(config.name, ServerProblems.of({ transport: transportName(config), target: targetOf(config), failure }))
  }

  /** Resource updates and remote log messages carry only the source and type. */
  const publish = (server: string, notification: McpSchema.JsonRpcNotification) => {
    const hidden = notification.params?.['uri'] !== undefined || notification.method === 'notifications/message'
    return options.events.publish({
      source: `mcp:${server}`,
      type: notification.method,
      subject: undefined,
      data: hidden || notification.params === undefined ? undefined : Option.getOrUndefined(toJson(notification.params)),
    })
  }

  /** Re-lists tools on `tools/list_changed` and asks the kernel to re-register them; every notification becomes an event. */
  const watchNotifications = (
    name: string,
    live: Connection & { readonly client: McpClient.McpClient },
    notifications: Queue.Dequeue<McpSchema.JsonRpcNotification>,
    handle: KernelHandleShape,
  ) =>
    Queue.take(notifications).pipe(
      Effect.flatMap(notification =>
        Effect.gen(function* () {
          if (notification.method === 'notifications/tools/list_changed') {
            const tools = yield* live.client.listTools().pipe(Effect.option)
            if (Option.isSome(tools)) live.tools = tools.value
            yield* publish(name, notification)
            const kernel = yield* handle.ready
            yield* kernel
              .refresh()
              .pipe(
                Effect.catchTag('GenerationRejected', error =>
                  Effect.logWarning(
                    `MCP server ${name} changed its tools, but the new generation was rejected; run mcp.servers.refresh after fixing it`,
                    error._tag,
                  ),
                ),
              )
            return
          }
          yield* publish(name, notification)
        }),
      ),
      Effect.forever,
    )

  const connect = (config: ServerConfig, handle: KernelHandleShape, scope: Scope.Closeable, values: Record.ReadonlyRecord<string, Redacted.Redacted<string>>) =>
    Effect.gen(function* () {
      const transport = config.transport
      const identity = { name: 'notrecode', version: '0.0.0', timeout: options.connectTimeout }
      if (transport._tag === 'Stdio') {
        const command = ChildProcess.make(transport.command, [...(transport.args ?? [])], {
          cwd: transport.cwd,
          env: values,
          extendEnv: true,
        })
        const stdio = yield* stdioTransport({ command, protocol: McpProtocol.v2025_11_25 })
        const client = yield* McpClient.make(identity).pipe(Effect.provideService(McpClient.Transport, stdio.transport))
        const live: Live & { readonly client: McpClient.McpClient } = {
          client,
          tools: yield* client.listTools(),
          alive: true,
          error: null,
          problem: null,
          scope,
          hidden: SecretBlanking.hiddenValues(config, values),
          borrowers: 0,
          retired: false,
          closed: false,
        }
        const subscriptions = yield* Effect.forEach(config.subscribe ?? [], uri =>
          stdio.request('resources/subscribe', { uri }).pipe(Effect.map(response => 'error' in response)),
        )
        const declined = subscriptions.filter(Boolean).length
        if (declined > 0) yield* Effect.logWarning(ServerProblems.subscription(config.name, declined))
        yield* stdio.closed.pipe(
          Effect.flatMap(() =>
            Effect.sync(() => {
              live.alive = false
              live.error = 'connection closed; run mcp.servers.refresh'
            }),
          ),
          Effect.forkScoped,
        )
        yield* watchNotifications(config.name, live, stdio.notifications, handle).pipe(
          Effect.onExit(() =>
            Effect.sync(() => {
              live.alive = false
            }),
          ),
          Effect.forkScoped,
        )
        return live
      }
      const http = yield* McpClient.http({
        url: transport.url,
        protocol: McpProtocol.v2025_11_25,
        headers: Record.map(values, value => Redacted.value(value)),
      })
      const client = yield* McpClient.make(identity).pipe(Effect.provideService(McpClient.Transport, http))
      const listed = yield* client.listTools()

      return {
        client,
        tools: listed,
        alive: true,
        error: null,
        problem: null,
        scope,
        hidden: SecretBlanking.hiddenValues(config, values),
        borrowers: 0,
        retired: false,
        closed: false,
      } satisfies Live
    }).pipe(Effect.provide(FetchHttpClient.layer), Scope.provide(scope), Effect.withSpan('mcp server connect', { attributes: { server: config.name } }))

  /**
   * One connection attempt on its own scope, with the server's values resolved now: a token a sign-in or a refresh just
   * stored is the one it sends. A server that cannot connect is reported, not fatal.
   */
  const attempt = (config: ServerConfig, handle: KernelHandleShape) =>
    Effect.gen(function* () {
      // A secret this installation does not hold is this server's failure, like a command that will not start: the
      // generation still loads, and `mcp.servers.list` names what to fix.
      const resolved = yield* Effect.exit(resolveValues(config.transport._tag === 'Stdio' ? config.transport.env : config.transport.headers))
      if (Exit.isFailure(resolved)) {
        const values = config.transport._tag === 'Stdio' ? config.transport.env : config.transport.headers
        const references = Object.values(values ?? {}).filter(value => /^secret:[A-Za-z0-9_]+$/.test(value))
        const message = references.length === 0 ? 'a secret could not be resolved' : `check stored secrets: ${references.join(', ')}`
        fail(config, `${message}; check the command, URL and secrets, then run mcp.servers.refresh`, { _tag: 'MissingSecret', message })
        unresolved.add(config.name)
        return { opened: Option.none<Live>(), unauthorized: false }
      }
      unresolved.delete(config.name)
      const scope = yield* Scope.make()
      const exit = yield* Effect.exit(connect(config, handle, scope, resolved.value).pipe(Effect.timeout(options.connectTimeout))).pipe(
        Effect.onInterrupt(() => Scope.close(scope, Exit.void)),
      )
      if (Exit.isSuccess(exit)) return { opened: Option.some(exit.value), unauthorized: false }
      yield* Scope.close(scope, Exit.void)

      const cause = Cause.squash(exit.cause)
      const unauthorized = isUnauthorized(cause)
      const message = connectionMessage(cause)
      if (unauthorized)
        fail(config, `${config.name} refused the connection as unauthorized; sign in with \`notre mcp sign-in ${config.name}\``, { _tag: 'Unauthorized' })
      else fail(config, `${message}; check the command, URL and secrets, then run mcp.servers.refresh`, { _tag: 'Failed', message })
      return { opened: Option.none<Live>(), unauthorized }
    })

  /** Connects one generation; a server that refuses its token gets one refresh (`reauthorize`) and one more attempt. */
  const openGeneration = (config: ServerConfig, handle: KernelHandleShape) =>
    Effect.gen(function* () {
      const first = yield* attempt(config, handle)
      if (!first.unauthorized || options.reauthorize === undefined || !(yield* options.reauthorize({ server: config.name, handle }))) return first.opened

      return (yield* attempt(config, handle)).opened
    })

  /** Closes a retired generation once nothing borrows it, and only ever once. */
  const settle = (live: Live) =>
    Effect.suspend(() => {
      if (!live.retired || live.borrowers > 0 || live.closed) return Effect.void
      live.closed = true
      return Scope.close(live.scope, Exit.void)
    })

  const retire = (live: Live) =>
    Effect.suspend(() => {
      live.retired = true
      return settle(live)
    })

  /** Holds one generation for the length of a call: a retired one closes when its last borrower lets go. */
  const borrow = (live: Live) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        live.borrowers++
        return live
      }),
      () =>
        Effect.suspend(() => {
          live.borrowers--
          return settle(live)
        }),
    )

  /**
   * Replaces the generation a call saw expire, once: the lock makes concurrent callers share one handshake, and the
   * identity check keeps a late failure from replacing a generation another caller already opened.
   */
  const reconnect = (entry: Entry, expired: Live) =>
    entry.lock.withPermits(1)(
      Effect.suspend(() => {
        if (entry.live !== expired) return Effect.succeed(Option.some(entry.live))
        entry.deferred = false
        return Effect.gen(function* () {
          const opened = yield* entry.reopen
          if (Option.isNone(opened)) {
            expired.alive = false
            expired.error = failures.get(entry.name) ?? 'the reconnect failed'
            expired.problem = problems.get(entry.name) ?? ServerProblems.lost
            entry.stale = false
            return Option.none<Live>()
          }
          entry.live = opened.value
          entry.stale = false
          yield* retire(expired)

          return Option.some(opened.value)
        })
      }),
    )

  /**
   * The generation to send on: a connection that closed, or whose last call lost it or saw a write's session expire,
   * reconnects before the next call rides it (OpenCode 2.4.5: tools stay listed, the next call reconnects).
   */
  const current = (entry: Entry) =>
    Effect.suspend(() => {
      const live = entry.live
      return entry.stale || !live.alive ? Effect.map(reconnect(entry, live), () => entry.live) : Effect.succeed(live)
    })

  const sessions: Sessions = { current, borrow, reconnect }

  const releaseEntry = (entry: Entry) =>
    Effect.suspend(() => {
      entry.refs--
      if (entry.refs > 0) return Effect.void
      if (entries.get(entry.key) === entry) entries.delete(entry.key)
      return retire(entry.live)
    })

  const statusOf = (config: ServerConfig, entry: Entry | undefined, bindings: ReadonlyArray<ToolBinding>): ServerStatus => ({
    name: config.name,
    transport: transportName(config),
    target: targetOf(config),
    state: entry === undefined ? 'failed' : entry.live.alive ? 'connected' : 'disconnected',
    error: entry === undefined ? (failures.get(config.name) ?? 'not connected') : entry.live.error,
    problem: entry === undefined ? (problems.get(config.name) ?? ServerProblems.lost) : entry.live.alive ? null : (entry.live.problem ?? ServerProblems.lost),
    operations: bindings.map(binding => binding.operation.id),
    serverInfo: Option.getOrNull(Option.map(Option.fromNullishOr(entry?.live.client?.serverInfo), info => ({ name: info.name, version: info.version }))),
    enabled: true,
  })

  /** A connection that is down from the start: it lists the tools the server answered last time, and the first call connects. */
  const offline = (config: ServerConfig, tools: ReadonlyArray<McpSchema.Tool>) =>
    Effect.map(Scope.make(), (scope): Live => ({
      client: undefined,
      tools,
      alive: false,
      error: `${failures.get(config.name) ?? 'not connected'}; its saved tools stay listed and the next call reconnects`,
      problem: problems.get(config.name) ?? ServerProblems.lost,
      scope,
      hidden: [],
      borrowers: 0,
      retired: false,
      closed: false,
    }))

  /**
   * A setup runs before its own generation is live, and a server's first one loads no secret store: a token the keychain
   * holds reads as not set there, at every start. So a server that stopped at a secret tries once more when this setup's
   * generation is live. The kernel is refreshed only when that changes which tools there are.
   */
  const retryWhenLive = (config: ServerConfig, handle: KernelHandleShape, entry: Entry | undefined) =>
    Effect.gen(function* () {
      const kernel = yield* handle.ready
      if (entry === undefined) {
        const values = config.transport._tag === 'Stdio' ? config.transport.env : config.transport.headers
        if (Exit.isFailure(yield* Effect.exit(resolveValues(values)))) return
      } else {
        const listed = entry.live.tools
        const opened = yield* reconnect(entry, entry.live)
        if (Option.isNone(opened)) return
        if (Option.getOrUndefined(encodeSaved(opened.value.tools)) === Option.getOrUndefined(encodeSaved(listed))) return
      }
      yield* kernel
        .refresh()
        .pipe(
          Effect.catchTag('GenerationRejected', error =>
            Effect.logWarning(
              `the tools of MCP server ${config.name} could not be registered; run mcp.servers.refresh after fixing the reported plugin`,
              error._tag,
            ),
          ),
        )
    }).pipe(Effect.forkScoped)

  /**
   * Leases `config`'s connection for the calling generation's scope; a server that cannot connect is reported, not fatal.
   * `saved` is the tool list a previous start stored (`Lease.listed`): a server that cannot connect now still lists those
   * tools, and the first call to one reconnects (OpenCode 2.4.5). `deferred` lists a server with saved tools without trying
   * it: its first call, or `connectDeferred`, connects it.
   */
  const lease = (options: { readonly config: ServerConfig; readonly saved?: string | undefined; readonly deferred?: boolean | undefined }) =>
    Effect.gen(function* () {
      const config = options.config
      const handle = yield* KernelHandle
      const key = `${config.name}\n${JSON.stringify(config)}`
      let entry = entries.get(key)
      if (entry === undefined) {
        // A reconnect at call time runs with the services this setup had: the spawner it may need and the secrets it reads.
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const secrets = yield* Secrets
        const saved = Option.flatMap(Option.fromUndefinedOr(options.saved), decodeSaved)
        const waits = options.deferred === true && Option.isSome(saved)
        const connected = waits ? Option.none<Live>() : yield* openGeneration(config, handle)
        const opened = Option.isSome(connected) || Option.isNone(saved) ? connected : Option.some(yield* offline(config, saved.value))
        if (Option.isNone(opened)) {
          if (unresolved.has(config.name)) yield* retryWhenLive(config, handle, undefined)
          return { status: statusOf(config, undefined, []), bindings: [], listed: undefined } satisfies Lease
        }
        failures.delete(config.name)
        problems.delete(config.name)
        entry = {
          key,
          name: config.name,
          config,
          handle,
          live: opened.value,
          refs: 0,
          lock: yield* Semaphore.make(1),
          stale: false,
          deferred: waits,
          reopen: openGeneration(config, handle).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(Secrets, secrets),
          ),
        }
        entries.set(key, entry)
      }
      // oxlint-disable-next-line antislop/no-passthrough-variable -- `entry` is reassigned above; the finalizer and bindings need the narrowed value
      const held = entry
      held.refs++
      yield* Effect.addFinalizer(() => releaseEntry(held))
      if (!held.live.alive && unresolved.has(config.name)) yield* retryWhenLive(config, handle, held)

      const wanted = config.tools === undefined ? undefined : new Set(config.tools)
      const seen = new Set<string>()
      const bindings = held.live.tools
        .filter(tool => wanted === undefined || wanted.has(tool.name))
        .filter(tool => {
          const id = toolOperationId(config.name, tool.name)
          if (seen.has(id)) return false
          seen.add(id)
          return true
        })
        .map(tool => bindTool({ sessions, entry: held, server: config.name, tool }))
      return {
        get status() {
          return statusOf(config, held, bindings)
        },
        bindings,
        listed: held.live.client === undefined ? undefined : Option.getOrUndefined(encodeSaved(held.live.tools)),
      } satisfies Lease
    })

  /** The next lease of `name` (every server when omitted) opens a new connection; current holders keep theirs until they let go. */
  const invalidate = (name: string | undefined) =>
    Effect.sync(() => {
      for (const [key, entry] of entries) if (name === undefined || entry.name === name) entries.delete(key)
    })

  /**
   * Connects the servers `lease` only listed (`name`, or every one), for an answer about the connections themselves.
   * Answers whether one has other tools than it listed, so the caller refreshes the kernel only then.
   */
  const connectDeferred = (name: string | undefined) =>
    Effect.suspend(() =>
      Effect.forEach(
        [...entries.values()].filter(entry => entry.deferred && (name === undefined || entry.name === name)),
        entry => {
          const listed = Option.getOrUndefined(encodeSaved(entry.live.tools))
          return Effect.map(
            reconnect(entry, entry.live),
            Option.exists(opened => Option.getOrUndefined(encodeSaved(opened.tools)) !== listed),
          )
        },
        { concurrency: 'unbounded' },
      ),
    ).pipe(Effect.map(changed => changed.includes(true)))

  return { lease, invalidate, connectDeferred }
}

export type ConnectionPool = ReturnType<typeof makeConnectionPool>
