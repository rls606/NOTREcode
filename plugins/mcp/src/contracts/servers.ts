import { defineOperation } from '@notrecode/kernel/operation'
import { Effect, Schema } from 'effect'

/** MCP server management and standing approvals: the admin contracts. */

/** A header value or environment variable: literal text, or `secret:ALIAS` resolved on the server when connecting. */
const ConfigValue = Schema.String

export const StdioServer = Schema.TaggedStruct('Stdio', {
  command: Schema.NonEmptyString,
  args: Schema.optionalKey(Schema.Array(Schema.String)),
  env: Schema.optionalKey(Schema.Record(Schema.String, ConfigValue)),
  cwd: Schema.optionalKey(Schema.String),
})

export const HttpServer = Schema.TaggedStruct('Http', {
  url: Schema.NonEmptyString,
  headers: Schema.optionalKey(Schema.Record(Schema.String, ConfigValue)),
})

export const ServerTransport = Schema.Union([StdioServer, HttpServer])
export type ServerTransport = typeof ServerTransport.Type

export const ServerName = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,31}$/))

export const ServerConfig = Schema.Struct({
  name: ServerName,
  transport: ServerTransport,
  /** Resource URIs to subscribe to after connecting; their `resources/updated` notifications become events. */
  subscribe: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Tool names to register; omitted registers every tool the server lists. */
  tools: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type ServerConfig = typeof ServerConfig.Type

/**
 * Why a server is not connected, for a person (owner round 38 item 8): what went wrong in plain words, never a command or
 * an operation id, and the one action that fixes it. `error` keeps the raw message for agents and the CLI.
 */
export const ServerProblem = Schema.Struct({
  summary: Schema.String.annotate({ description: 'What went wrong, in plain words: "Can’t reach example.com", "Needs you to sign in".' }),
  fix: Schema.Literals(['retry', 'sign-in', 'edit']).annotate({
    description:
      'The action that fixes it: reconnect (mcp.servers.refresh), sign in (mcp.servers.signIn), or change the command, address or secrets (mcp.servers.add with replace).',
  }),
  detail: Schema.String.annotate({ description: 'The connection\u2019s own message, without advice: what a person opens under Technical details.' }),
})
export type ServerProblem = typeof ServerProblem.Type

export const ServerStatus = Schema.Struct({
  name: Schema.String,
  transport: Schema.Literals(['stdio', 'http']),
  /** The command (stdio) or URL (http); never header or environment values. */
  target: Schema.String,
  state: Schema.Literals(['connected', 'failed', 'disconnected']),
  error: Schema.NullOr(Schema.String),
  /** Why it is not connected, for a person; `null` while it is connected or switched off. */
  problem: Schema.NullOr(ServerProblem),
  /** Operation ids registered for this server's tools. */
  operations: Schema.Array(Schema.String),
  serverInfo: Schema.NullOr(Schema.Struct({ name: Schema.String, version: Schema.String })),
  /** `false`: switched off with mcp.servers.disable: kept configured, never connected, no tools until mcp.servers.enable. */
  enabled: Schema.Boolean,
})
export type ServerStatus = typeof ServerStatus.Type

export class McpServerNotFound extends Schema.TaggedError<McpServerNotFound>()('McpServerNotFound', {
  name: Schema.String,
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(Effect.succeed('List the configured servers with mcp.servers.list, or add this one with mcp.servers.add.')),
  ),
}) {}

export class McpServerConflict extends Schema.TaggedError<McpServerConflict>()('McpServerConflict', {
  name: Schema.String,
  message: Schema.String,
  hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('Pick another name, or remove the existing server first with mcp.servers.remove.'))),
}) {}

export class McpStorageFailure extends Schema.TaggedError<McpStorageFailure>()('McpStorageFailure', {
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(
      Effect.succeed('Check that the SQLite database under NOTRECODE_HOME is writable and not locked by another process, then retry.'),
    ),
  ),
}) {}

/**
 * A standing approval: one MCP client may run the mutations an operation pattern selects without asking each time.
 * `client` is the caller's participant id (`mcp:<the name the client reports>`), so a row never widens to another caller.
 */
export const StandingApproval = Schema.Struct({
  id: Schema.String,
  client: Schema.String,
  operations: Schema.String,
  grantedBy: Schema.String,
  grantedAt: Schema.Number,
})
export type StandingApproval = typeof StandingApproval.Type

export class McpApprovalInvalid extends Schema.TaggedError<McpApprovalInvalid>()('McpApprovalInvalid', {
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(Effect.succeed('Pass an operation id (threads.create) or a prefix pattern (threads.*); notre ops list shows the ids.')),
  ),
}) {}

export class McpToolFailed extends Schema.TaggedError<McpToolFailed>()('McpToolFailed', {
  server: Schema.String,
  tool: Schema.String,
  message: Schema.String,
  /** The tool's content blocks (text, images) when the server reported the error as a result. */
  content: Schema.Array(Schema.Json),
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(
      Effect.succeed("Read `content` for the server's explanation; fix the arguments or the server's settings, then call the tool again."),
    ),
  ),
}) {}

export const ServersError = Schema.Union([McpServerNotFound, McpServerConflict, McpStorageFailure])

/** A remote server's OAuth sign-in could not start or finish: discovery, registration or the token exchange refused. */
export class McpLoginFailed extends Schema.TaggedError<McpLoginFailed>()('McpLoginFailed', {
  name: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

export const LoginError = Schema.Union([McpServerNotFound, McpStorageFailure, McpLoginFailed])

/**
 * Where a browser sign-in comes back on this server, under the mcp plugin's mount (`notrecode.mounts`): the web page's
 * Sign in passes it as `redirectUri`, and the route finishes the sign-in with mcp.servers.signInComplete, as the CLI's
 * loopback listener does.
 */
export const mcpSignInCallbackPath = '/mcp/oauth/callback'

/** The channel the callback page tells the page that started the sign-in on, when both share an origin. */
export const mcpSignInChannel = 'notrecode-mcp-sign-in'

/** What the callback page posts on `mcpSignInChannel`: which sign-in finished, and what went wrong when one did. */
export const McpSignInAnswer = Schema.Struct({ state: Schema.String, name: Schema.String, failure: Schema.NullOr(Schema.String) })

export const mcpServersSignIn = defineOperation({
  id: 'mcp.servers.signIn',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Start the OAuth sign-in of a remote (HTTP) MCP server: discovers its authorization server, registers notrecode as a client when it allows that, and answers the URL a person opens in a browser; the browser comes back to `redirectUri` with a code for mcp.servers.signInComplete. `notre mcp sign-in <name>` runs both steps with a loopback redirect. Person-only; runs only when the person asked.',
  input: Schema.Struct({
    name: Schema.String.annotate({ description: 'The remote MCP server to sign in to, as `notre mcp list` names it.' }),
    redirectUri: Schema.String.annotate({ description: 'Where the browser returns with the code: a loopback URL the caller listens on.' }),
    clientId: Schema.optionalKey(
      Schema.String.annotate({ description: "A client id registered with the server's provider; omitted, notrecode registers itself." }),
    ),
  }),
  output: Schema.Struct({ name: Schema.String, authorizationUrl: Schema.String, state: Schema.String }),
  error: LoginError,
})

export const mcpServersSignInComplete = defineOperation({
  id: 'mcp.servers.signInComplete',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    "Finish an OAuth sign-in mcp.servers.signIn started: exchanges the browser's code for tokens, stores them as secret references (never answered, logged or traced), points the server's Authorization header at them and reconnects. The access token is refreshed on its own when the server refuses it. Person-only; runs only when the person asked.",
  input: Schema.Struct({
    state: Schema.String.annotate({ description: 'The `state` mcp.servers.signIn answered, which the browser hands back unchanged.' }),
    code: Schema.String.annotate({ description: 'The code the browser came back with to the redirect URI.' }),
  }),
  output: ServerStatus,
  error: LoginError,
})

export const mcpServersSignOut = defineOperation({
  id: 'mcp.servers.signOut',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Sign out of a remote MCP server: deletes the tokens mcp.servers.signInComplete stored and drops the Authorization header that used them; mcp.servers.signIn signs in again. Needs an explicit `confirm: true`. Person-only; runs only when the person asked.',
  input: Schema.Struct({
    name: Schema.String.annotate({ description: 'The remote MCP server to sign out of, as `notre mcp list` names it.' }),
    confirm: Schema.Literal(true),
  }),
  output: Schema.Struct({ name: Schema.String, signedOut: Schema.Boolean }),
  error: LoginError,
})

export const mcpServersAdd = defineOperation({
  id: 'mcp.servers.add',
  kind: 'mutation',
  asksAs: 'adds an MCP server and its tools',
  exposure: ['admin'],
  description:
    'Register an MCP server (stdio command or HTTP URL) and expose its tools as `mcp.<name>.<tool>` operations. Header and environment values may be `secret:ALIAS`. Runs only when the person asked; `mcp.servers.remove` reverses it.',
  input: Schema.Struct({
    server: ServerConfig,
    replace: Schema.optionalKey(Schema.Boolean),
    expectedRevision: Schema.optionalKey(Schema.NonEmptyString).annotate({
      description:
        'With `replace`: the revision of the stored server this change was reviewed against, as `mcp.servers.config` with `includeRevision` shows it; refused when the server changed since.',
    }),
    keep: Schema.optionalKey(Schema.Boolean).annotate({
      description:
        'With `replace`: keep the settings this change replaces, so `mcp.servers.restore` can put them back. A pack sets it for the servers it changes; the kept settings are never answered.',
    }),
  }),
  output: ServerStatus,
  error: ServersError,
})

export const mcpServersRestore = defineOperation({
  id: 'mcp.servers.restore',
  kind: 'mutation',
  asksAs: 'puts back the earlier settings of an MCP server',
  exposure: ['admin'],
  description:
    "Revert the settings an MCP server had before a change made with `keep` (a pack does that), and forget the kept copy. Refused when the server changed again since. Only the settings come back: a server switched off stays off. Without `confirm: true` it answers what would change and changes nothing; it never answers a setting's value. Runs only when the person asked.",
  input: Schema.Struct({
    name: Schema.String.annotate({ description: 'The MCP server, as `notre mcp list` names it.' }),
    confirm: Schema.optionalKey(Schema.Literal(true)),
  }),
  output: Schema.Struct({
    name: Schema.String,
    restored: Schema.Boolean,
    /** The parts of the settings that change back, by name (`command`, `arguments`, `tools`…), never their values. */
    changes: Schema.Array(Schema.String),
  }),
  error: ServersError,
})

export const mcpServersList = defineOperation({
  id: 'mcp.servers.list',
  kind: 'query',
  exposure: ['ui'],
  description: 'Configured MCP servers: connection state, the operations their tools registered, and the last connection error.',
  input: Schema.Struct({}),
  output: Schema.Array(ServerStatus),
  error: ServersError,
})

export const mcpServersRemove = defineOperation({
  id: 'mcp.servers.remove',
  kind: 'mutation',
  asksAs: 'removes an MCP server',
  exposure: ['admin'],
  description:
    "Remove an MCP server: disconnects it and unregisters its tools' operations. Runs only when the person asked: needs an explicit `confirm: true`; add it again to undo.",
  input: Schema.Struct({ name: Schema.String, confirm: Schema.Literal(true) }),
  output: Schema.Struct({ name: Schema.String, removed: Schema.Boolean }),
  error: ServersError,
})

const SwitchInput = Schema.Struct({ name: Schema.String.annotate({ description: 'The MCP server, as `notre mcp list` names it.' }) })

export const mcpServersDisable = defineOperation({
  id: 'mcp.servers.disable',
  kind: 'mutation',
  asksAs: 'disables an MCP server',
  exposure: ['admin'],
  description:
    'Disable an MCP server: it disconnects and its tools leave every agent, but its settings stay, and saving it again keeps it disabled. Runs only when the person asked; `mcp.servers.enable` enables it again.',
  input: SwitchInput,
  output: ServerStatus,
  error: ServersError,
})

export const mcpServersEnable = defineOperation({
  id: 'mcp.servers.enable',
  kind: 'mutation',
  asksAs: 'enables an MCP server',
  exposure: ['admin'],
  description: 'Enable an MCP server: it connects and registers its tools again. Runs only when the person asked; `mcp.servers.disable` reverses it.',
  input: SwitchInput,
  output: ServerStatus,
  error: ServersError,
})

export const ServerConfigReport = Schema.Struct({
  revision: Schema.optionalKey(Schema.String),
  /** The stored configuration with every credential-looking literal (by name or shape) replaced by a `secret:<KEY>` reference. */
  server: ServerConfig,
  /** `<header or env name>` values that were literals and are shown as references instead. */
  redacted: Schema.Array(Schema.String),
})
export type ServerConfigReport = typeof ServerConfigReport.Type

export const mcpServersConfig = defineOperation({
  id: 'mcp.servers.config',
  kind: 'query',
  exposure: ['admin'],
  description:
    'The stored settings of MCP servers (all, or `name`): transport, command or URL, arguments, tool filter. A header or environment value that looks like a credential (its name, or a token shape) is only ever shown as a `secret:ALIAS` reference: a literal one becomes `secret:<KEY>` and is listed in `redacted`, so the result is safe to export or share.',
  input: Schema.Struct({
    name: Schema.optionalKey(Schema.String),
    includeRevision: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Also answer each server’s stored revision, which `mcp.servers.add` with `replace` takes as `expectedRevision`.',
    }),
  }),
  output: Schema.Array(ServerConfigReport),
  error: ServersError,
})

export const mcpServersRefresh = defineOperation({
  id: 'mcp.servers.refresh',
  kind: 'mutation',
  asksAs: 'connects MCP servers again',
  exposure: ['admin'],
  description: "Reconnect failed MCP servers and list every server's tools again, re-registering their operations. Runs only when the person asked.",
  input: Schema.Struct({ name: Schema.optionalKey(Schema.String) }),
  output: Schema.Array(ServerStatus),
  error: ServersError,
})

export const mcpApprovalsGrant = defineOperation({
  id: 'mcp.approvals.grant',
  kind: 'mutation',
  personOnly: {
    step: 'run `notre mcp approvals grant`',
    undo: '`notre mcp approvals revoke <id>`',
  },
  description:
    'Let one MCP client run the mutations matching a pattern without asking each time, until revoked. Destructive operations still ask. A person grants it, or the owner’s own agent in full access, which tells the owner; runs only when the person asked; mcp.approvals.revoke reverses it.',
  input: Schema.Struct({
    client: Schema.String.annotate({
      description:
        'The name the MCP client reports (`clientInfo.name`), as `notre mcp approvals` prints it: exact, without the `mcp:` prefix of its participant id.',
    }),
    operations: Schema.String.annotate({
      description: 'An operation id (`threads.create`, as `notre ops list` prints it), or a pattern ending in `.*` (`threads.*`).',
    }),
  }),
  output: StandingApproval,
  error: Schema.Union([McpApprovalInvalid, McpStorageFailure]),
})

export const mcpApprovalsList = defineOperation({
  id: 'mcp.approvals.list',
  kind: 'query',
  description: 'Standing approvals MCP clients hold: which client, which operations, who granted them and when.',
  input: Schema.Struct({
    client: Schema.optionalKey(Schema.String).annotate({
      description: 'Only the standing approvals this client holds. Default: every client.',
    }),
  }),
  output: Schema.Array(StandingApproval),
  error: McpStorageFailure,
})

export const mcpApprovalsRevoke = defineOperation({
  id: 'mcp.approvals.revoke',
  kind: 'mutation',
  description: 'Withdraw a standing approval: that MCP client asks again before those mutations. Runs only when the person asked.',
  input: Schema.Struct({
    id: Schema.String.annotate({ description: 'The approval id `notre mcp approvals` prints.' }),
  }),
  output: Schema.Struct({ id: Schema.String, revoked: Schema.Boolean }),
  error: McpStorageFailure,
})
