import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { SessionsStorageFailure } from './contracts.ts'

/**
 * Importing another harness's settings: MCP servers, deny rules, the approval mode and the default model become
 * notrecode operations (`mcp.servers.add`, `policies.save`, `config.set`). Ids live under `sessions.` so the existing
 * `sessions` capability loads them; nothing here imports another plugin, so one that is missing degrades to an
 * `unavailable` item instead of failing the preview.
 *
 * A preview never changes anything and never shows a value: MCP environment and header values become `secret:ALIAS`
 * references listed in `secrets`, and every other item shows its native name and what importing it would do.
 */

export const HarnessSource = Schema.Literals(['claude', 'codex', 'opencode', 'pi'])
export type HarnessSource = typeof HarnessSource.Type

const ImportKind = Schema.Literals(['mcp-server', 'deny-rule', 'approval-mode', 'default-model'])

export const ImportStatus = Schema.Literals(['new', 'same', 'differs', 'loosens', 'unsupported', 'unavailable'])
export type ImportStatus = typeof ImportStatus.Type

export const ImportItem = Schema.Struct({
  /** `${kind}:${name}`; `sessions.settings.apply` takes these. */
  id: Schema.String,
  kind: ImportKind,
  /** The item's own name (an MCP server name, a rule's name, the harness). Never a secret value. */
  name: Schema.String,
  status: ImportStatus,
  /** One line: what it is and what importing it does. Never a credential value. */
  summary: Schema.String,
  /** The operation `sessions.settings.apply` calls, or null when the item cannot be imported. */
  operation: Schema.NullOr(Schema.String),
  /** That operation's input, with every environment or header value a `secret:ALIAS` reference. */
  input: Schema.NullOr(Schema.Json),
  /** Secret aliases the user has to set (`notre secrets set <alias>`) before the imported items connect. */
  secrets: Schema.Array(Schema.String),
  /** Why the status is not `new`: a difference, a looser mode, an unsupported native rule, a missing plugin. */
  reason: Schema.NullOr(Schema.String),
})
export type ImportItem = typeof ImportItem.Type

const SettingsFileStatus = Schema.Literals(['read', 'missing', 'invalid'])

export const SettingsFile = Schema.Struct({
  path: Schema.String,
  status: SettingsFileStatus,
  /** For `invalid`: the decoder message, never the file's content. */
  reason: Schema.NullOr(Schema.String),
})
export type SettingsFile = typeof SettingsFile.Type

export const sessionsSettingsPreview = defineOperation({
  id: 'sessions.settings.preview',
  kind: 'query',
  // Compares with what mcp, policies, config and models hold, and leaves out the part of one that is not loaded.
  callsOthersById: ['config.get', 'mcp.servers.config', 'models.list', 'policies.list'],
  description:
    "Reads another agent CLI's settings (MCP servers, deny policies, approval mode, model) and shows what importing them would change. Changes nothing; every environment or header value is a `secret:ALIAS` reference listed in `secrets`.",
  input: Schema.Struct({ source: HarnessSource, project: Schema.optionalKey(Schema.String) }),
  output: Schema.Struct({ source: HarnessSource, files: Schema.Array(SettingsFile), items: Schema.Array(ImportItem) }),
  error: SessionsStorageFailure,
})

const AppliedItem = Schema.Struct({ id: Schema.String, ok: Schema.Boolean, error: Schema.NullOr(Schema.String) })

const SkippedItem = Schema.Struct({ id: Schema.String, reason: Schema.String })

export const sessionsSettingsApply = defineOperation({
  id: 'sessions.settings.apply',
  kind: 'mutation',
  asksAs: 'imports the settings of another agent CLI',
  // `true`: it runs other plugins' writes, and no contract names what those call in turn. A write must not stop half-way.
  callsOthersById: true,
  description:
    "Imports another agent CLI's settings through `mcp.servers.add`, `policies.save` and `config.set`, recomputing the preview first (client items are never trusted). Default applies only `new` items; `differs` and `loosens` items apply only when named in `items`. Each item reports its own outcome, so one failure never aborts the batch. Runs only when the person asked.",
  input: Schema.Struct({
    source: HarnessSource,
    project: Schema.optionalKey(Schema.String),
    /** Item ids from `sessions.settings.preview`; omitted applies the `new` ones only. */
    items: Schema.optionalKey(Schema.Array(Schema.String)),
    confirm: Schema.Literal(true),
  }),
  output: Schema.Struct({ applied: Schema.Array(AppliedItem), skipped: Schema.Array(SkippedItem) }),
  error: SessionsStorageFailure,
})

export const operations = [sessionsSettingsPreview, sessionsSettingsApply] as const
