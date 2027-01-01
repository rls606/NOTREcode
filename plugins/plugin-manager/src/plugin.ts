import { SecretReferences } from '@notrecode/runtime-contracts/secret-reference'
import { pluginKvBinder, pluginKvTransfer } from '@notrecode/storage/plugin-kv'
import { ConfigStore, PluginControl } from '@notrecode/runtime-contracts/services'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { messagesSend } from '@notrecode/threads/contracts'
import { contribute, type Contribution, Verdict } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import type { RenderSpec } from '@notrecode/runtime-contracts/exposure-presentation'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { KeyIdentities } from '@notrecode/runtime-contracts/key-identity'
import { Context, Duration, Effect, type FileSystem, Layer, Option, Path, Ref, Schema, Semaphore, Stream, SubscriptionRef } from 'effect'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { PersonGate } from '@notrecode/runtime-contracts/person-only'
import { pluginsOutcomes } from '@notrecode/plugin-host/contracts'
import { announcePluginOutcome } from './notification.ts'
import { Kernel, KernelHandle, type KernelShape } from '@notrecode/kernel/kernel-service'
import { repeatWhileCurrent } from '@notrecode/kernel/repeat-while-current'
import { processState } from '@notrecode/kernel/process-state'
import { ToCompletion } from '@notrecode/kernel/command-to-completion'
import { HeavyRuns, Host } from '@notrecode/host'
import { SourcePin } from '@notrecode/host/source-revision'
import { reportHealth } from '@notrecode/runtime-contracts/health'
import { serveRestart } from '@notrecode/runtime-contracts/serve-restart'
import {
  type AutoRestart,
  type AutoRestartOn,
  autoRestartOnFor,
  followLand,
  LandingReading,
  watchLands,
  LandPolicy,
  type PendingLands,
  PendingRestart,
  restartWhenIdle,
  UpdateHold,
  type HeldSince,
} from './auto-restart.ts'
import * as Digest from 'effect/crypto/Digest'
import { Base64 } from 'effect/encoding'
import * as Signature from 'effect/crypto/Signature'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { FetchHttpClient, HttpClient } from 'effect/http'
import type { ChildProcessSpawner } from 'effect/process'
import {
  onboardingExplainRepo,
  onboardingPlace,
  onboardingRun,
  onboardingRunEnd,
  onboardingSkip,
  onboardingStatus,
  operations,
  packsExport,
  packsInstall,
  packsList,
  packsPreview,
  packsRemove,
  packsUpdate,
  presetsActive,
  presetsApply,
  presetsInstall,
  presetsInstallPreview,
  presetsLeave,
  presetsList,
  presetsPreview,
  pluginsConfigure,
  pluginsDisable,
  pluginsEnable,
  pluginsInfo,
  pluginsStorage,
  pluginsAnatomy,
  pluginsAsset,
  pluginsImpact,
  pluginsAllowNetwork,
  pluginsConformance,
  pluginsCreate,
  pluginsPublish,
  pluginsCatalog,
  pluginsSuggest,
  pluginsInstallSuggested,
  suggestionPartKind,
  PluginSuggestionRefused,
  pluginsCatalogAddSource,
  pluginsCatalogCheckSource,
  pluginsCatalogRemoveSource,
  pluginsCatalogSources,
  type CatalogSource,
  pluginsRecommended,
  pluginsApplyRecommended,
  pluginsWhatsNew,
  pluginsWhatsNewAck,
  installationFetchUpdates,
  installationUpdate,
  installationKeepLocalChanges,
  installationDropLocalChanges,
  type UpdateApplied,
  installationUpdates,
  installationWatch,
  installationVersion,
  pluginsInstall,
  pluginsIsolation,
  pluginsList,
  pluginsPermissions,
  pluginsRemove,
  pluginsSync,
  pluginsFollowRevert,
  pluginsEditApply,
  pluginsEditIncoming,
  pluginsEditStart,
  pluginsEditUndo,
  pluginsUpdate,
  PluginManagerError,
  PluginOperationFailed,
  sharingStart,
  sharingStatus,
  sharingStop,
  SharingStopRefused,
} from './contracts.ts'
import { CheckoutUpdate } from './checkout-update.ts'
import { CommandBundle } from './command-bundle.ts'
import { makeManager, managerId } from './manager.ts'
import { OutsideMoves } from './outside-moves.ts'
import { PersonalConfig } from './personal-config.ts'
import { scaffold } from './create.ts'
import { Marketplace } from './marketplace.ts'
import { matchesMarketQuery } from './market-match.ts'
import { PluginIndex } from './plugin-index.ts'
import { Recommended } from './recommended.ts'
import { Publish } from './publish.ts'
import { FirstTask } from './first-task.ts'
import { Grants } from './grants.ts'
import { Sources } from './sources.ts'
import { Store } from './store.ts'
import { catalogEntries as catalogRows, installationUpdatesRender } from './exposures.ts'
import {
  customizePanel,
  customizePluginsTab,
  customizeSidebarPlace,
  discoverPanel,
  suggestionCard,
  joinTeamCommand,
  joinTeamPanel,
  firstRunCard,
  firstVisit,
  packsPanel,
  pluginPanel,
  pluginRowKind,
  pluginsSettingsSection,
  setupSettingsSection,
  sharingSettingsSection,
  updateChip,
  shareEntry,
  shareThreadCommand,
  shareThreadMenuItem,
  shareThreadMenuItemAlways,
  sharingModeStatusItem,
  sharingStatusItem,
  updatePanel,
  whatsNewPanel,
  zenModeSettingsSection,
} from './ui-metadata.ts'
import { makeWhatsNew } from './whats-new.ts'

/** Deleting a plugin's stored data is a person's step, and the owner's own agent in full access takes it too. */
const removeDataStep = {
  operation: 'plugins.remove',
  step: 'remove it with its stored data deleted: `notre plugins remove <id> --yes`',
  undo: 'the deleted data is gone: reinstall the plugin, then restore its data from a backup if one exists',
} as const

const isManagerError = Schema.is(PluginManagerError)

/** Platform, crypto and apply failures reach callers as `PluginOperationFailed`, always with a recovery hint. */
const normalize = (error: { readonly message: string; readonly hint?: unknown }): PluginManagerError =>
  isManagerError(error)
    ? error
    : new PluginOperationFailed({
        message: error.message,
        hint: typeof error.hint === 'string' ? error.hint : 'Check the NOTREcode home folder (NOTRECODE_HOME) and its permissions, then retry.',
      })

/**
 * `notre sharing status` / `notre sharing start`: the first Share from a terminal, saying what it loads before it does,
 * and (M62) an opt-in plugin this machine would use that is off, with the command that turns it on.
 */
export const sharingStatusRender: RenderSpec = {
  _tag: 'Text',
  lines: [
    '{summary}',
    // The profile by name (M61): a solo home that selected none is on `minimal`, the solo set's name.
    { when: '{profile}', lines: ['profile: {profile}'] },
    { each: 'adds', lines: ['  + {name} ({id})'] },
    { when: '{adds|join:, }', lines: ['`notre sharing start` enables them, `notre sharing start --team` with presence and multiplayer'] },
    { each: 'holds', lines: ['  still shared: {label}'] },
    { each: 'optional', lines: ['  {name} ({id}) is off: {note}. Enable it: `{command}`'] },
    // Each mode's set (M55), with the switches the person wrote themselves, which neither mode overrides.
    {
      each: 'sets',
      where: { field: 'profile', equals: 'solo' },
      lines: ['solo (minimal) leaves off:', { each: 'plugins', lines: ['  {name} ({id}){yours|map:on= stays on by your own switch}'] }],
    },
    {
      each: 'sets',
      where: { field: 'profile', equals: 'team' },
      lines: ['team enables:', { each: 'plugins', lines: ['  {name} ({id}){yours|map:off= stays off by your own switch}'] }],
    },
  ],
}

/** Offered as tools to agents and MCP callers; the destructive ones carry the MCP warning and require `confirm: true`. */
const exposures = exposeTools({
  name: managerId,
  entries: [
    ...[
      pluginsList,
      pluginsStorage,
      pluginsInfo,
      pluginsAsset,
      pluginsPermissions,
      packsPreview,
      packsExport,
      presetsPreview,
      presetsInstallPreview,
      onboardingStatus,
    ].map(operation => ({
      _tag: 'Tool' as const,
      operation: operation.id,
    })),
    {
      _tag: 'Tool' as const,
      operation: pluginsAnatomy.id,
      cli: { positional: ['id'] },
      render: {
        _tag: 'Text' as const,
        lines: [
          '{name} ({id}) · {area} · {status}',
          { when: '{operations|join:, }', lines: ['serves: {operations|join:, }'] },
          { each: 'contributions', lines: ['  {phase|pad:8} {operation}'] },
          { each: 'ui', lines: ['  ui {kind|pad:16} {title}[[ in {slot}]]'] },
          { each: 'cli', lines: ['  {command} — {summary}'] },
          { when: '{settings|join:, }', lines: ['settings: {settings|join:, }'] },
          { each: 'requires', lines: ['needs {id}[[ {range}]]: {on|map:true=on,*=off}[[ {found}]]'] },
          { when: '{dependents.turnsOff|join:, }', lines: ['disables with it: {dependents.turnsOff|join:, }'] },
          { when: '{dependents.degrades|join:, }', lines: ['loses a feature: {dependents.degrades|join:, }'] },
          { when: '{source.directory|present:x}', lines: ['source: {source.directory}[[ · entry {source.entry}]]'] },
          { when: '{source.note|present:x}', lines: ['source: unknown — {source.note}'] },
          { when: '{guide|present:x}', lines: ['guide: {guide}'] },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: pluginsImpact.id,
      cli: { positional: ['id'] },
      render: {
        _tag: 'Text' as const,
        lines: [
          { when: '{core|yes:x}', lines: ['{id} is a core plugin: it cannot be disabled'] },
          {
            when: '{turnsOff|join:, }',
            lines: ['disables with it: {turnsOff|join:, }', '`notre plugins disable {id} --with-dependents` turns them off together'],
          },
          { when: '{degrades|join:, }', lines: ['loses a feature: {degrades|join:, }'] },
          { each: 'ui', empty: 'no UI disappears', lines: ['  ui {plugin}: {kind} {title}[[ in {slot}]]'] },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: pluginsIsolation.id,
      render: {
        _tag: 'Text' as const,
        lines: ['Network sandbox: {sandbox}', '{detail}', { when: '{refused|join:, }', lines: ['refused: {refused|join:, }'] }, '{hint}'],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: presetsList.id,
      cli: { path: ['presets', 'catalog'] },
      render: {
        _tag: 'Text' as const,
        lines: [
          {
            each: '',
            lines: ['{name} · {version} · {source} — {description}', { when: '{plugins|join:, }', lines: ['    plugins: {plugins|join:, }'] }],
          },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: presetsLeave.id,
      cli: { path: ['presets', 'leave'], positional: ['name'] },
      render: {
        _tag: 'Text' as const,
        lines: ['{pack}:', { each: 'items', lines: ['  {outcome|pad:8} {kind} {id}[[ ({reason})]]'] }, { each: 'files', lines: ['  {file}: {change}'] }],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: presetsActive.id,
      cli: { path: ['presets', 'active'] },
      render: { _tag: 'Text' as const, lines: [{ each: '', empty: 'no preset is on', lines: ['{.}'] }] },
    },
    {
      _tag: 'Tool' as const,
      operation: packsList.id,
      render: {
        _tag: 'Text' as const,
        lines: [
          {
            each: '',
            lines: [
              '{applied|map:true=●,false=○} {name}[[@{version}]]  ({origin})[[  installed {installed.at|time|head:10}]]  {description}',
              { when: '{contents.plugins|join:, }', lines: ['    plugins: {contents.plugins|join:, }'] },
              { when: '{contents.agents|join:, }', lines: ['    agents: {contents.agents|join:, }'] },
              { when: '{contents.skills|join:, }', lines: ['    skills: {contents.skills|join:, }'] },
              { when: '{contents.triggers|join:, }', lines: ['    triggers: {contents.triggers|join:, }'] },
              { when: '{contents.mcpServers|join:, }', lines: ['    mcp: {contents.mcpServers|join:, }'] },
              { when: '{contents.prompts|join:, }', lines: ['    prompts: {contents.prompts|join:, }'] },
            ],
          },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: pluginsEditStart.id,
      cli: { positional: ['plugin'] },
      render: {
        _tag: 'Text' as const,
        lines: [
          'a draft of {plugin} {version} is in {directory} (from {base|head:19}…)',
          { when: '{guide|present:x}', lines: ['read {guide} first, edit the files under {directory}, then apply it'] },
          { when: '{guide|missing:x}', lines: ['edit the files under {directory}, then apply it'] },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: pluginsEditApply.id,
      cli: { positional: ['plugin'] },
      render: {
        _tag: 'Text' as const,
        lines: ['{plugin} runs change {version}: {from|head:19}… → {to|head:19}…', '{summary}'],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: pluginsEditUndo.id,
      cli: { positional: ['plugin'] },
      render: {
        _tag: 'Text' as const,
        lines: ['{plugin} runs change {version}: {from|head:19}… → {to|head:19}…'],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: pluginsEditIncoming.id,
      cli: { positional: ['plugin'] },
      render: {
        _tag: 'Text' as const,
        lines: [
          '{message}',
          {
            when: '{update|present:x}',
            lines: [
              'version {update.version} ({update.integrity|head:19}…) merged onto {update.base|head:19}…',
              '{update.size.files} file(s): {update.size.added} added, {update.size.changed} changed, {update.size.removed} removed, {update.size.bytes} bytes coming in',
              { when: '{update.rights|join:, }', lines: ['asks for: {update.rights|join:, }'] },
              { each: 'update.dependencies', lines: ['needs {id}[[ {version}]]'] },
              { each: 'update.conflicts', lines: ['  conflict {kind|pad:12} {paths|join:, }'] },
              { each: 'update.files', lines: ['  {status|pad:16} {path}'] },
              { each: 'update.flagged', lines: ['  look at {path}: {reason}'] },
              { when: '{update.notes|present:x}', lines: ['the author writes:', '{update.notes}'] },
            ],
          },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: pluginsSync.id,
      render: {
        _tag: 'Text' as const,
        lines: [
          {
            each: '',
            lines: ['{id}: {fetched|map:true=fetched,false=present} {integrity|head:19}\u2026', { each: 'kept', lines: ['{change}'] }],
            empty: 'plugins.lock.json lists no plugins',
          },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: pluginsCreate.id,
      cli: { positional: ['id'] },
      render: {
        _tag: 'Text' as const,
        lines: [
          'created {id} in {directory} ({operation})',
          { when: '{tests|present:x}', lines: ['tests {tests.passed|map:true=passed,*=failed} (exit {tests.exitCode})'] },
          { when: '{tests.passed|no:x}', lines: ['{tests.output}'] },
          { when: '{activated|present:x}', lines: ['activated {activated.id} {activated.version} · generation {activated.generation.generation}'] },
          '{next}',
        ],
      },
    },
    ...[
      pluginsInstall,
      pluginsUpdate,
      pluginsEnable,
      pluginsDisable,
      pluginsConfigure,
      packsUpdate,
      presetsApply,
      presetsInstall,
      onboardingSkip,
      pluginsAllowNetwork,
    ].map(operation => ({
      _tag: 'Tool' as const,
      operation: operation.id,
    })),
    { _tag: 'Tool' as const, operation: sharingStatus.id, render: sharingStatusRender },
    {
      _tag: 'Tool' as const,
      operation: sharingStart.id,
      render: {
        _tag: 'Text' as const,
        lines: [
          { each: 'files', empty: 'Sharing was already on: nothing written', lines: ['wrote {file}: {change}'] },
          '{status.summary}',
          { when: '{status.profile}', lines: ['profile: {status.profile}'] },
        ],
      },
    },
    // `notre sharing stop`: back to solo, or the refusal with each thing still shared (the error's message and hint).
    {
      _tag: 'Tool' as const,
      operation: sharingStop.id,
      render: {
        _tag: 'Text' as const,
        lines: [
          { each: 'files', empty: 'Already solo: nothing written', lines: ['wrote {file}: {change}'] },
          { each: 'kept', lines: ['kept: {label}'] },
          '{status.summary}',
          // Back to the solo set, by its name (M61): `minimal` unless the person selected another profile.
          { when: '{status.profile}', lines: ['profile: {status.profile}'] },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: onboardingRun.id,
      render: {
        _tag: 'Text' as const,
        lines: ['{command} runs in {name}: watch it there, or press Check again on the card when it ends.'],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: onboardingRunEnd.id,
      render: {
        _tag: 'Text' as const,
        lines: ['{done|yes:the step is done now}{done|no:the command ended (exit code {exitCode}) and the step is still to do}'],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: onboardingPlace.id,
      render: {
        _tag: 'Text' as const,
        lines: [
          { when: '{screen}', lines: ['setup resumes at {screen}, on the web or with `notre setup`'] },
          { when: '{screen|missing:x}', lines: ['setup finished: the place is forgotten'] },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: onboardingExplainRepo.id,
      render: { _tag: 'Text' as const, lines: ['started {title} as thread {id} (run {runId}); follow it with `notre threads tail {id}`'] },
    },
    {
      _tag: 'Tool' as const,
      operation: pluginsConformance.id,
      cli: { positional: ['plugin'], verdict: { field: 'passed', fail: ['false'] } },
      render: {
        _tag: 'Text' as const,
        lines: [
          '{plugin} ({kind}): {passed|map:true=conforms,*=fails}',
          {
            each: 'reports',
            lines: [
              '{plugin}@{version} ({operations|count} operations)',
              {
                each: 'checks',
                lines: [
                  '  {status|map:pass=ok,fail=FAIL,*=skip|pad:4} {check}[[ — {note}]]',
                  { each: 'findings', lines: ['       {severity|map:error=✗,*=!} [[{operation}: ]]{message} → {fix}'] },
                ],
              },
            ],
          },
          { status: '{method}' },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: pluginsCatalog.id,
      cli: { positional: ['query'] },
      render: {
        _tag: 'Text' as const,
        lines: [
          {
            each: 'entries',
            empty: 'No plugin matches; try fewer words.',
            lines: ['{status|map:enabled=●,*=○} {name|pad:24} {description|brief:96}[[ · {features|count} features]]'],
          },
          { each: 'packs', lines: ['◍ {name|pad:24} {description|brief:96} · pack from {listedBy}'] },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: pluginsCatalogSources.id,
      cli: { positional: ['source'] },
      render: {
        _tag: 'Text' as const,
        lines: [
          {
            each: 'sources',
            empty: 'No catalog source: notre plugins catalog add-source <url>',
            lines: [
              '{state|map:fresh=●,stale=◐,*=○} {name|pad:20} {state|pad:12} {releases} plugins[[ +{new|map:0=} new]]  {url}',
              { when: '{shadowed|join:, }', lines: ['    shadowed by an earlier source: {shadowed|join:, }'] },
              { when: '{detail|present:x}', lines: ['    {detail}'] },
            ],
          },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: pluginsCatalogCheckSource.id,
      cli: { positional: ['url'] },
      render: {
        _tag: 'Text' as const,
        lines: [
          '{source.state|map:fresh=●,stale=◐,*=○} {source.state} {source.releases} plugins  {source.url}',
          { when: '{source.detail|present:x}', lines: ['    {source.detail}'] },
          { each: 'adds', empty: 'Nothing new: this installation has every plugin it lists.', lines: ['  + {name} ({id})'] },
          { each: 'shadowed', lines: ['  = {name} ({id}) already here or listed earlier'] },
          { status: 'notre plugins catalog add-source <url> adds it' },
        ],
      },
    },
    ...[
      { operation: pluginsCatalogAddSource, positional: 'url' },
      { operation: pluginsCatalogRemoveSource, positional: 'source' },
    ].map(each => ({
      _tag: 'Tool' as const,
      operation: each.operation.id,
      cli: { positional: [each.positional] },
      render: {
        _tag: 'Text' as const,
        lines: [
          { each: 'files', lines: ['wrote {file}'] },
          { each: 'sources', empty: 'Discover reads no catalog now.', lines: ['  {url}[[ ({name})]]'] },
          { status: '`notre plugins catalog sources` shows whether each one answers' },
        ],
      },
    })),
    {
      _tag: 'Tool' as const,
      operation: pluginsRecommended.id,
      render: {
        _tag: 'Text' as const,
        lines: [
          {
            each: 'choices',
            empty: 'Nothing left to recommend: every recommended plugin is on.',
            lines: ['{kind|map:index=+,*=○} {name|pad:24} {pitch|brief:96}'],
          },
          { status: '{decided|map:true=answered,*=not answered yet: notre setup}' },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: pluginsApplyRecommended.id,
      cli: { positional: ['ids'] },
      render: {
        _tag: 'Text' as const,
        lines: [
          { each: 'enabled', lines: ['on        {.}'] },
          { each: 'installed', lines: ['installed {.}'] },
          { each: 'pending', lines: ['left      {id}: {reason} → {command}'] },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: pluginsPublish.id,
      cli: { positional: ['path'] },
      render: {
        _tag: 'Text' as const,
        lines: [
          '{id} {version} → {source|default:no GitHub remote yet}',
          {
            when: '{index.file|present:x}',
            lines: [
              '  entry     {entry.source} {entry.integrity|head:19}…',
              '            manifest {entry.manifest}',
              '  index     {index.file} ({index.action}, {index.plugins} plugins)',
            ],
          },
          { each: 'checks', lines: ['  {ok|map:true=ok,*=--|pad:3} {check|pad:9} {detail}[[ → {fix}]]'] },
          '{next}',
        ],
      },
    },
    { _tag: 'Tool' as const, operation: pluginsRemove.id, destructive: true },
    { _tag: 'Tool' as const, operation: packsInstall.id, destructive: true },
    {
      _tag: 'Tool' as const,
      operation: packsRemove.id,
      destructive: true,
      cli: { positional: ['name'] },
      render: {
        _tag: 'Text' as const,
        lines: [
          'removed pack {pack}',
          { each: 'items', lines: ['  {outcome|pad:8} {kind} {id}[[ ({reason})]]'] },
          { each: 'files', lines: ['  {file}: {change}'] },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: pluginsWhatsNew.id,
      render: {
        _tag: 'Text' as const,
        lines: [
          { each: 'changes', empty: 'Nothing new.', lines: ['- {area}: {text}'] },
          { when: '{historyHint}', lines: ['{historyHint}'] },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: installationVersion.id,
      render: {
        _tag: 'Text' as const,
        lines: ['NOTREcode {version}[[ · {commit|head:12}]][[ · released {releasedAt}]]', { when: '{commitUrl|present:x}', lines: ['{commitUrl}'] }],
      },
    },
    ...[installationUpdates, installationFetchUpdates].map(operation => ({
      _tag: 'Tool' as const,
      operation: operation.id,
      render: installationUpdatesRender,
    })),
    {
      _tag: 'Tool' as const,
      operation: installationUpdate.id,
      render: {
        _tag: 'Text' as const,
        lines: ['updated {from} → {to} ({count} revisions)', 'next:', { each: 'next', lines: ['  {.}'] }],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: installationKeepLocalChanges.id,
      render: { _tag: 'Text' as const, lines: ['set aside {files|count} file(s) in {kept}', 'bring them back: {reapply}'] },
    },
    {
      _tag: 'Tool' as const,
      operation: installationDropLocalChanges.id,
      render: {
        _tag: 'Text' as const,
        lines: [
          '{applied|yes:dropped}{applied|no:would drop}:',
          { each: 'files', lines: ['  {.}'] },
          { when: '{applied|no:x}', lines: ['`notre installation drop-local-changes --confirm` drops them.'] },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: pluginsWhatsNewAck.id,
      cli: { path: ['plugins', 'whats-new', 'ack'], positional: ['through'] },
      render: {
        _tag: 'Text' as const,
        lines: [
          { each: 'changes', empty: 'Nothing unread.', lines: ['still unread: {area}: {text}'] },
          { when: '{historyHint}', lines: ['{historyHint}'] },
        ],
      },
    },
  ],
})

/** The config written back, as the JSON `plugins.configure` takes: undefined keys dropped. */
/** What `runs.driving` answers, read only when the runs plugin is loaded. */
const DrivingRuns = Schema.Struct({ runIds: Schema.Array(Schema.String) })

const configJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))

/** The lands each runtime of this process waits to restart for, whichever generation or copy of this module built them. */
const pendingLandsByRuntime = processState({
  key: '@notrecode/plugin-manager/plugin#pendingLands',
  make: () => new WeakMap<PluginControl['Service'], SubscriptionRef.SubscriptionRef<PendingLands | null>>(),
})

/** The restart is this server's own doing: left unnamed, the kernel records it as the person at this machine. */
const asAutomaticUpdater = <A, E, R>(restart: Effect.Effect<A, E, R>) =>
  Effect.flatMap(CurrentInvocation, invocation =>
    restart.pipe(withInvocation({ ...invocation, participant: { id: 'automatic-updater', kind: 'service' }, correlationId: 'automatic-updater' })),
  )

const pendingLandsOf = Effect.fn('pending lands of')(function* (runtime: PluginControl['Service']) {
  const known = pendingLandsByRuntime.get(runtime)
  if (known !== undefined) return known
  const made = yield* SubscriptionRef.make<PendingLands | null>(null)
  pendingLandsByRuntime.set(runtime, made)

  return made
})

/**
 * Plugin management as operations: list, info, install (local, git, npm) with a lockfile, update, sync, remove,
 * enable, disable, configure, packs and onboarding. Every change is written to the config files and applied as one
 * generation through the runtime's `PluginControl`, so the CLI, the web UI, agents and MCP callers all change plugins
 * the same way, and a rejected change leaves the files as they were.
 */
export const makePluginManagerPlugin = (options: {
  readonly updates: {
    readonly checkout?: string | undefined
    readonly remote?: string | undefined
    readonly branch?: string | undefined
    readonly autoRestart?: AutoRestart | undefined
    readonly autoRestartOn?: AutoRestartOn | undefined
    readonly coalesceMinutes?: number | undefined
    readonly batchSeconds?: number | undefined
    readonly minimumUptimeMinutes?: number | undefined
    readonly buildCommandLater?: boolean | undefined
  }
  readonly catalog: {
    readonly enabled?: boolean | undefined
    readonly sources?: ReadonlyArray<CatalogSource> | undefined
    readonly maxAgeHours?: number | undefined
  }
  /** The ids the first run offers and Discover marks recommended; absent, the catalog pages decide. */
  readonly recommended?: ReadonlyArray<string> | undefined
  /** Whether agents may suggest a plugin in a thread. Default on: a card spends nothing and installs nothing. */
  readonly suggestions?: { readonly enabled?: boolean | undefined } | undefined
  /** Where the thread's ⋯ offers Share…: on a phone only, or on every page. Absent: phone. */
  readonly shareInThreadMenu?: 'phone' | 'always' | undefined
}) =>
  definePlugin({
    id: managerId,
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const transfer = yield* pluginKvTransfer
      const bindStorage = yield* pluginKvBinder

      const control = yield* PluginControl
      const path = yield* Path.Path
      const services = PersonalConfig.unviewed(
        yield* Effect.context<FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | PluginControl | ConfigStore>(),
      )
      const digest = yield* Layer.build(Digest.layerWebCrypto)
      const manager = yield* makeManager({ cwd: control.project ?? path.resolve('.') })
      const active = yield* control.active
      const suggestionsEnabled = options.suggestions?.enabled !== false
      const run = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.mapError(normalize), Effect.provideContext(digest), Effect.provideContext(services))
      const runSuggestion = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.mapError(error => (Schema.is(PluginSuggestionRefused)(error) ? error : normalize(error))),
          Effect.provideContext(digest),
          Effect.provideContext(services),
        )
      // The checkout notrecode runs from, found once: a release binary or an npm install has none, and says so.
      const followedBranch = options.updates.branch ?? 'main'
      const runningCheckout = yield* CheckoutUpdate.running
      // The installed checkout is the one `updates.checkout` names, and only while this server runs from it.
      const installed =
        options.updates.checkout !== undefined && runningCheckout !== null && path.resolve(options.updates.checkout) === path.resolve(runningCheckout)
      const autoRestart = options.updates.autoRestart ?? 'idle'
      // This process's start is its last restart, not the config edit that rebuilt this generation; the oldest land
      // still waiting is cleared only by the restart, which ends this process.
      const pendingLands = yield* pendingLandsOf(control)
      const startedAt = globalThis.performance.timeOrigin
      const checkoutDirectory = options.updates.checkout ?? runningCheckout
      const hot = control.hotSources
      const pinned = SourcePin.revision()
      const ownCheckout = checkoutDirectory !== null && runningCheckout !== null && path.resolve(checkoutDirectory) === path.resolve(runningCheckout)
      // A server that runs the bundle needs it at its next start, and without the hot watcher nothing else builds the web page.
      const buildLater = options.updates.buildCommandLater === true && hot !== null && globalThis.NOTRE_SOURCE_COMMIT === undefined
      const checkoutUpdate = yield* CheckoutUpdate.make({
        checkout: checkoutDirectory,
        remote: options.updates.remote ?? 'origin',
        branch: followedBranch,
        buildLater,
        keepOldPackages: pinned !== undefined,
        startedOn: ownCheckout ? pinned?.commit : undefined,
        restartPlan: Effect.map(SubscriptionRef.get(pendingLands), pending =>
          LandPolicy.restartPlan({ mode: autoRestart, updates: options.updates, startedAt, pending }),
        ),
      }).pipe(Effect.provideContext(services))
      // The read cursor of a fresh installation starts where its lockfile left it: written once, and only when a plugin
      // has no cursor yet, so a plugin that appears later still shows its note. A failure here costs a repeated note, never
      // the manager: the first `plugins.whatsNew` that cannot read the cursor says so with its fix.
      const whatsNew = yield* makeWhatsNew({ home: control.home, history: checkoutUpdate.history, plugins: () => run(manager.list({})) }).pipe(
        Effect.provideContext(services),
      )
      yield* Effect.ignore(whatsNew.baseline().pipe(Effect.provideContext(services)))
      const handle = yield* KernelHandle
      // A revert happens in the plugin host, on a person's call or on its own when a new version kept throwing defects:
      // whoever owns the installation reads it in the Inbox once per revert, and `plugins.history` keeps every version.
      yield* Effect.forkScoped(
        Effect.gen(function* () {
          const kernel = yield* handle.ready
          // A one-shot read boots without the plugin host: nothing can be reverted there, so there is nothing to follow.
          if (!(yield* kernel.operations).some(operation => operation.id === pluginsOutcomes.id)) return
          yield* kernel.stream(pluginsOutcomes, {}).pipe(
            Stream.runForEach(event => announcePluginOutcome(event).pipe(Effect.provideService(Kernel, kernel))),
            Effect.catchCause(cause =>
              Effect.logWarning('plugin-manager: a revert could not be announced in the inbox; plugins.history still shows it', cause),
            ),
          )
        }),
      )
      // A config edit builds a new generation, and a run still pins the retired one open (make-before-break) with this
      // setup's loops and its old `autoRestart`: only the generation that serves follows lands and restarts.
      const ownGeneration = yield* Effect.cached(Effect.flatMap(handle.ready, kernel => Effect.map(kernel.generation, info => info.id)))
      yield* Effect.forkScoped(ownGeneration)
      // A built-in preset this build changed reaches the installations that applied it: once the kernel serves, a newer
      // version updates the keys that still hold what the earlier one set. The write builds the next generation, whose own
      // pass finds every record current and writes nothing; a failure leaves the earlier values and costs nothing else.
      yield* Effect.forkScoped(
        Effect.flatMap(handle.ready, kernel =>
          Effect.ignore(run(manager.presetsRefresh).pipe(Effect.provideService(Kernel, kernel), Effect.withSpan('presets refresh'))),
        ),
      )
      const servingGeneration = Effect.flatMap(ownGeneration, own =>
        Effect.flatMap(handle.ready, kernel => Effect.map(kernel.generation, info => info.id === own)),
      )
      // A server that handed its address to a successor keeps its kernel to drain its runs; with none left it looks idle,
      // so without this it would pull the next land and restart the successor (2026-12-19 06:50).
      const stillServes = Effect.zipWith(servingGeneration, control.holdsAddress, (serving, holds) => serving && holds)
      // A `--hot` server's watcher waits while the update rewrites its checkout: a plugin or web land is served in place as
      // soon as the checkout moved, anything else by the restart below, never by a takeover halfway through an install.
      const applyUpdate =
        hot === null
          ? run(checkoutUpdate.apply())
          : Effect.andThen(hot.hold, run(checkoutUpdate.apply({ moved: OutsideMoves.serveInPlace(hot) })).pipe(Effect.ensuring(hot.release({ reload: false }))))
      const scheduleRestart = (applied: Pick<UpdateApplied, 'from' | 'to' | 'files' | 'problem'>) =>
        Effect.gen(function* () {
          if (autoRestart === 'off') return
          const restart = yield* LandPolicy.restartsAfter({
            applied,
            hot: hot !== null,
            covers: files => (hot === null || checkoutDirectory === null ? Effect.succeed(false) : hot.covers({ root: checkoutDirectory, files })),
          })
          if (restart) yield* PendingRestart.landWaits(pendingLands, applied.to)
        })
      if (autoRestart !== 'off') {
        const restartFor = (kernel: KernelShape) =>
          PendingRestart.follow({
            pending: pendingLands,
            wait: ({ lands, claim }) =>
              restartWhenIdle({
                mode: autoRestart,
                ready: checkoutUpdate.readyToRestart,
                driving: Effect.option(kernel.operation('runs.driving')).pipe(
                  Effect.flatMap(found =>
                    Option.isNone(found)
                      ? Effect.succeed([])
                      : kernel.invokeEncoded('runs.driving', {}).pipe(
                          Effect.flatMap(Schema.decodeUnknownEffect(DrivingRuns)),
                          Effect.map(answer => answer.runIds),
                        ),
                  ),
                ),
                checkEvery: '5 seconds',
                ...LandPolicy.restartWindow({ ...LandPolicy.pacing(options.updates), startedAt, ...lands }),
                current: stillServes,
                restart: Effect.flatMap(claim, claimed =>
                  claimed
                    ? kernel.invoke(serveRestart, { reason: `the checkout moved to ${lands.to}` }).pipe(
                        asAutomaticUpdater,
                        Effect.asVoid,
                        Effect.catchCause(cause =>
                          Effect.logWarning('plugin-manager: the restart after an update did not start; `notre serve --restart` runs it', cause),
                        ),
                      )
                    : Effect.void,
                ),
              }),
          })
        yield* Effect.forkScoped(Effect.flatMap(handle.ready, restartFor))
      }
      if (pinned !== undefined && ownCheckout) {
        const waiting = processState({ key: '@notrecode/plugin-manager/plugin#outsideMoveWaits', make: () => Ref.makeUnsafe<HeldSince>(undefined) })
        const follow = (kernel: KernelShape) =>
          OutsideMoves.follow({
            checkout: checkoutUpdate,
            hot,
            current: stillServes,
            landed: scheduleRestart,
            every: '1 minute',
            held: UpdateHold.watch({
              since: waiting,
              // A whole install and a build of the command fit in it.
              after: '15 minutes',
              report: event =>
                reportHealth({
                  source: 'Update NOTREcode',
                  problem: 'an update from outside the server is not finished',
                  notifyEveryMillis: Duration.toMillis('1 day'),
                  ...(event.status === 'failed'
                    ? { hint: event.hold.action, error: event.hold.reason, status: event.status }
                    : { hint: 'Nothing to do: the server follows the checkout again.', status: event.status }),
                }).pipe(Effect.provideService(Kernel, kernel)),
            }),
          })
        yield* Effect.forkScoped(Effect.flatMap(handle.ready, follow))
      }
      if (autoRestart !== 'off' && autoRestartOnFor({ configured: options.updates.autoRestartOn, branch: followedBranch, installed }) === 'land') {
        // One look at a time: a pushed verdict and the fallback fetch landing together must not update the checkout twice.
        const oneLook = yield* Semaphore.make(1)
        // Survives a reload of this plugin: a config edit must not start the hour again.
        const heldSince = processState({ key: '@notrecode/plugin-manager/plugin#updateHeldSince', make: () => Ref.makeUnsafe<HeldSince>(undefined) })
        const held = UpdateHold.watch({
          since: heldSince,
          after: '1 hour',
          report: event =>
            reportHealth({
              source: 'Update NOTREcode',
              problem: 'no update for over an hour',
              notifyEveryMillis: Duration.toMillis('1 day'),
              ...(event.status === 'failed'
                ? { hint: event.hold.action, error: event.hold.reason, status: event.status }
                : { hint: 'Nothing to do: updates run again.', status: event.status }),
            }),
        })
        const look = Effect.flatMap(handle.ready, kernel =>
          Effect.provideService(
            oneLook.withPermits(1)(
              followLand({
                fetch: run(checkoutUpdate.fetch()),
                // Through the kernel: a call keeps this generation open until it answers, while a fiber of its own is cut
                // off when a web build or a plugin reload retires it, between the moved checkout and its install.
                apply: kernel.invoke(installationUpdate, { confirm: true }),
                current: stillServes,
                held,
              }),
            ),
            Kernel,
            kernel,
          ),
        )
        // Sleep first: a boot never pays for a fetch.
        yield* Effect.forkScoped(look.pipe(repeatWhileCurrent(handle, '3 minutes', { waitFirst: true })))
        const landingHistory = Effect.flatMap(handle.ready, kernel =>
          kernel.invokeEncoded('landing.history', { limit: 20 }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(LandingReading))),
        )
        yield* Effect.forkScoped(watchLands({ history: landingHistory, onLand: look, every: '30 seconds', handle }))
      }
      const { commandBundle } = checkoutUpdate
      if (buildLater && commandBundle !== null) {
        const batch = Duration.seconds(LandPolicy.pacing(options.updates).batchSeconds)
        const lookAtBundle = CommandBundle.look({
          waiting: CommandBundle.waiting,
          stale: commandBundle.stale,
          // A pending restart waits for this build.
          settle: Effect.succeed(batch),
          room: Effect.gen(function* () {
            if (!(yield* commandBundle.canBuild)) return false

            return CommandBundle.hasRoom(yield* HeavyRuns.read({ env: yield* (yield* Host).env }))
          }).pipe(Effect.provideContext(services)),
          build: commandBundle.build,
          report: event =>
            reportHealth({
              source: 'The notre command',
              problem: 'it could not be built after an update',
              ...(event.status === 'failed'
                ? {
                    hint: 'Nothing to do now: the server runs the new code, and the build is tried again after the next update. Update NOTREcode names the command to build it by hand.',
                    error: event.problem,
                    status: event.status,
                  }
                : { hint: 'Nothing to do: the command is built again.', status: event.status }),
            }),
        })
        // To its end, whichever generation started it: a reload in mid-build must not lose what the build answered.
        const lookOnce = Effect.flatMap(handle.ready, kernel =>
          Effect.flatMap(stillServes, serves => (serves ? ToCompletion.run(Effect.provideService(lookAtBundle, Kernel, kernel)) : Effect.void)),
        )
        yield* Effect.forkScoped(lookOnce.pipe(repeatWhileCurrent(handle, '1 minute', { waitFirst: true })))
      }
      const providedHttp = yield* Effect.serviceOption(HttpClient.HttpClient)
      const http = Option.isSome(providedHttp) ? providedHttp.value : Context.get(yield* Layer.build(FetchHttpClient.layer), HttpClient.HttpClient)
      const identities = Context.get(
        yield* Layer.build(KeyIdentities.layer.pipe(Layer.provide(Signature.layerWebCrypto), Layer.provide(SecureRandom.layerWebCrypto))),
        KeyIdentities,
      )
      const index = yield* PluginIndex.make({
        home: control.home,
        sources: options.catalog.enabled === false ? [] : (options.catalog.sources ?? PluginIndex.defaultSources),
        maxAge: Duration.hours(options.catalog.maxAgeHours ?? 6),
        timeout: Duration.seconds(5),
        http,
        identities,
      }).pipe(Effect.provideContext(services))
      // The "Updated" a card shows: the commit date of the last commit touching each plugin's own directory, read the
      // first time a catalog answers and kept for the run, so a boot that never opens Discover never runs git. A build
      // outside a checkout (a package, a release binary) has no history to read and shows no date.
      const updated = yield* Ref.make<Option.Option<ReadonlyMap<string, number>>>(Option.none())

      const updatedDates = Effect.gen(function* () {
        const cached = yield* Ref.get(updated)
        if (Option.isSome(cached)) return cached.value
        const dates = yield* run(
          Effect.gen(function* () {
            const root = yield* Marketplace.checkoutRoot(new URL(import.meta.url))
            const plugins = yield* manager.list({})
            return yield* Marketplace.updatedDates({ root, ids: plugins.map(plugin => plugin.id) })
          }),
        ).pipe(Effect.orElseSucceed(() => new Map<string, number>()))
        yield* Ref.set(updated, Option.some(dates))

        return dates
      })
      const catalogOf = (refresh: boolean) =>
        Effect.gen(function* () {
          const [plugins, lines, indexed, updated] = yield* Effect.all([manager.list({}), Marketplace.data, index.read({ refresh }), updatedDates], {
            concurrency: 'unbounded',
          })

          const entries = Marketplace.catalog({ plugins, lines, releases: indexed.releases, query: '', updated })
          const recommended = options.recommended
          return {
            entries: recommended === undefined ? entries : entries.map(entry => ({ ...entry, recommended: recommended.includes(entry.id) })),
            packs: Marketplace.packCatalog(indexed.packs),
            sources: indexed.sources,
          }
        })
      /** The catalog entry a suggestion names, or the refusal both suggestion operations give for an unknown id. */
      const suggestedEntry = (plugin: string) =>
        Effect.flatMap(catalogOf(false), whole => {
          const entry = whole.entries.find(each => each.id === plugin)
          return entry === undefined
            ? Effect.fail(
                new PluginSuggestionRefused({
                  plugin,
                  reason: 'not-in-catalog',
                  message: `${plugin} is not in this installation's plugin catalog`,
                  hint: 'Run `notre plugins discover` (or plugins.catalog) to see the plugins this installation can install.',
                }),
              )
            : Effect.succeed(entry)
        })
      // Writing the sources writes this plugin's whole config, so the keys this generation runs with are written back too.
      const configuredSources = options.catalog.sources ?? PluginIndex.defaultSources
      const writeSources = (sources: ReadonlyArray<CatalogSource>) =>
        Effect.gen(function* () {
          const catalog = { ...options.catalog, sources }
          // Undefined keys drop out of the JSON written.
          const config = { updates: options.updates, catalog, recommended: options.recommended }
          const result = yield* manager.configure({ id: managerId, config: configJson(JSON.stringify(config)) })

          return { id: result.id, files: result.files, generation: result.generation, sources }
        })
      const recommended = Recommended.make({ catalog: catalogOf(false), manager })
      const contributions: ReadonlyArray<Contribution> = [
        contribute(pluginsStorage).impl({
          name: 'manager',
          run: input =>
            Effect.gen(function* () {
              const store = yield* bindStorage(input.plugin)
              const page = yield* store.scan(input)

              return {
                ...page,
                entries: page.entries.map(({ key, value }) => ({
                  key,
                  value: SecretReferences.redact(value, `pluginData:${input.plugin}.${key}`, [], key),
                })),
              }
            }),
        }),
        contribute(pluginsList).impl({ name: 'manager', run: input => run(manager.list(input)) }),
        contribute(pluginsInfo).impl({ name: 'manager', run: input => PersonalConfig.viewed(run(manager.info(input)), PersonalConfig.info) }),
        contribute(pluginsAnatomy).impl({ name: 'manager', run: input => run(manager.anatomy(input)) }),
        contribute(pluginsImpact).impl({ name: 'manager', run: input => run(manager.impact(input)) }),
        contribute(pluginsAsset).impl({
          name: 'manager',
          run: input =>
            PluginIndex.isRemote(input.file)
              ? run(
                  index.screenshot(input).pipe(
                    Effect.map(shot => ({
                      id: input.id,
                      file: input.file,
                      mediaType: shot.mediaType,
                      base64: Base64.encode(shot.bytes),
                      size: shot.bytes.length,
                    })),
                  ),
                )
              : run(manager.asset(input)),
        }),
        contribute(pluginsPermissions).impl({ name: 'manager', run: input => run(manager.permissions(input)) }),
        contribute(pluginsInstall).impl({ name: 'manager', run: input => run(manager.install(input)) }),
        contribute(pluginsUpdate).impl({ name: 'manager', run: input => run(manager.update(input)) }),
        contribute(pluginsSync).impl({ name: 'manager', run: () => run(manager.sync) }),
        contribute(pluginsEditStart).impl({ name: 'manager', run: input => run(manager.editStart(input)) }),
        contribute(pluginsEditApply).admit({
          name: 'a-person-answers',
          guard: input => Effect.provideContext(manager.mayEditApply(input), services),
        }),
        contribute(pluginsEditApply).impl({ name: 'manager', run: input => run(manager.editApply(input)) }),
        contribute(pluginsEditUndo).impl({ name: 'manager', run: input => run(manager.editUndo(input)) }),
        contribute(pluginsEditIncoming).impl({ name: 'manager', run: input => run(manager.editIncoming(input)) }),
        contribute(pluginsFollowRevert).impl({ name: 'manager', run: input => run(manager.followRevert(input)) }),
        contribute(pluginsRemove).admit({
          name: 'delete-storage',
          guard: input =>
            Effect.map(PersonGate.allows(removeDataStep), allowed =>
              !allowed && input.confirm === true && input.deleteData === true
                ? Verdict.ask('Ask the person before deleting stored plugin data.')
                : Verdict.allow,
            ),
        }),
        contribute(pluginsRemove).impl({
          name: 'manager',
          run: input =>
            run(
              Effect.gen(function* () {
                const storage = yield* transfer.remove({ id: input.id })
                if (input.confirm !== true)
                  return {
                    id: input.id,
                    preview: true,
                    storage,
                    files: [],
                    generation: { generation: yield* ownGeneration, added: [], removed: [], changed: [] },
                  }
                if (input.deleteData === true && storage.count === null)
                  return yield* new PluginOperationFailed({ message: 'Plugin storage is unavailable.', hint: 'Retry with storage enabled.' })
                const change = yield* manager.remove(input)
                if (input.deleteData === true) yield* PersonGate.tell(removeDataStep)

                return { ...change, preview: false, storage: input.deleteData === true ? yield* transfer.remove(input) : storage }
              }),
            ),
        }),
        contribute(pluginsEnable).impl({ name: 'manager', run: input => run(manager.enable(input)) }),
        contribute(pluginsDisable).impl({ name: 'manager', run: input => run(manager.disable(input)) }),
        contribute(pluginsConfigure).admit({
          name: 'person-settings',
          guard: input => Effect.provideContext(manager.mayConfigure(input), services),
        }),
        contribute(pluginsConfigure).impl({ name: 'manager', run: input => run(manager.configure(input)) }),
        contribute(sharingStatus).impl({ name: 'manager', run: () => run(manager.sharingStatus) }),
        contribute(sharingStart).impl({ name: 'manager', run: input => run(manager.sharingStart(input)) }),
        // A refusal keeps its tag and its holds: Settings lists them, and normalizing would turn them into a bare message.
        contribute(sharingStop).impl({
          name: 'manager',
          run: () =>
            manager.sharingStop.pipe(
              Effect.mapError(error => (error instanceof SharingStopRefused ? error : normalize(error))),
              Effect.provideContext(digest),
              Effect.provideContext(services),
            ),
        }),
        contribute(pluginsWhatsNew).impl({ name: 'manager', run: input => run(whatsNew.read(input)) }),
        contribute(pluginsWhatsNewAck).impl({ name: 'manager', run: input => run(whatsNew.ack(input)) }),
        contribute(installationUpdates).impl({ name: 'manager', run: () => run(checkoutUpdate.status()) }),
        contribute(installationWatch).impl({ name: 'manager', run: () => checkoutUpdate.changes }),
        contribute(installationVersion).impl({ name: 'manager', run: () => checkoutUpdate.version() }),
        contribute(installationFetchUpdates).impl({ name: 'manager', run: () => run(checkoutUpdate.fetch()) }),
        contribute(installationUpdate).impl({ name: 'manager', run: () => applyUpdate }),
        contribute(installationUpdate).finalize({ name: 'auto-restart', map: applied => Effect.as(scheduleRestart(applied), applied) }),
        contribute(installationKeepLocalChanges).impl({ name: 'manager', run: () => run(checkoutUpdate.keep()) }),
        contribute(installationDropLocalChanges).impl({ name: 'manager', run: input => run(checkoutUpdate.drop(input)) }),
        contribute(packsList).impl({ name: 'manager', run: () => PersonalConfig.viewed(run(manager.packsList), PersonalConfig.summaries) }),
        contribute(packsPreview).impl({ name: 'manager', run: input => PersonalConfig.planned(run(manager.packsPreview(input))) }),
        contribute(packsInstall).impl({ name: 'manager', run: input => PersonalConfig.planned(run(manager.packsInstall(input))) }),
        contribute(packsRemove).impl({ name: 'manager', run: input => PersonalConfig.planned(run(manager.packsRemove(input))) }),
        contribute(packsUpdate).impl({ name: 'manager', run: input => PersonalConfig.planned(run(manager.packsUpdate(input))) }),
        contribute(packsExport).impl({ name: 'manager', run: input => PersonalConfig.viewed(run(manager.packsExport(input)), PersonalConfig.pack) }),
        contribute(presetsList).impl({ name: 'manager', run: () => run(manager.presetsList) }),
        contribute(presetsPreview).impl({ name: 'manager', run: input => run(manager.presetsPreview(input)) }),
        contribute(presetsApply).impl({ name: 'manager', run: input => run(manager.presetsApply(input)) }),
        contribute(presetsLeave).impl({ name: 'manager', run: input => run(manager.presetsLeave(input)) }),
        contribute(presetsActive).impl({ name: 'manager', run: input => run(manager.presetsActive(input)) }),
        contribute(presetsInstallPreview).impl({ name: 'manager', run: input => run(manager.presetsInstallPreview(input)) }),
        contribute(presetsInstall).impl({ name: 'manager', run: input => run(manager.presetsInstall(input)) }),
        contribute(onboardingStatus).impl({ name: 'manager', run: input => run(manager.onboarding(input)) }),
        contribute(onboardingRun).impl({ name: 'manager', run: input => run(manager.runStep(input)) }),
        contribute(onboardingRunEnd).impl({
          name: 'manager',
          run: input => manager.runEnd(input).pipe(Stream.mapError(normalize), Stream.provideContext(digest), Stream.provideContext(services)),
        }),
        contribute(onboardingSkip).impl({ name: 'manager', run: input => run(manager.skipStep(input)) }),
        contribute(onboardingPlace).impl({ name: 'manager', run: input => run(manager.placeSetup(input)) }),
        contribute(onboardingExplainRepo).impl({ name: 'manager', run: input => FirstTask.explainRepo(input) }),
        contribute(pluginsIsolation).impl({ name: 'manager', run: () => run(manager.isolation) }),
        contribute(pluginsAllowNetwork).impl({ name: 'manager', run: input => run(manager.allowNetwork(input)) }),
        contribute(pluginsConformance).impl({ name: 'manager', run: input => run(manager.conformance(input)) }),
        contribute(pluginsSuggest).impl({
          name: 'manager',
          run: input =>
            runSuggestion(
              Effect.gen(function* () {
                const kernel = yield* Kernel
                const entry = yield* suggestedEntry(input.plugin)
                if (entry.status !== 'available' && entry.status !== 'disabled')
                  return yield* new PluginSuggestionRefused({
                    plugin: input.plugin,
                    reason: 'enabled',
                    message: `${input.plugin} is already enabled`,
                    hint: `Open Settings › Plugins to see it, or run \`notre plugins info ${input.plugin}\`.`,
                  })
                const message = yield* kernel
                  .invoke(messagesSend, {
                    thread: input.thread,
                    parts: [{ _tag: 'Extension', kind: suggestionPartKind, data: { plugin: input.plugin, reason: input.reason } }],
                  })
                  .pipe(
                    Effect.mapError(
                      error =>
                        new PluginOperationFailed({
                          message: `plugins.suggest could not post the suggestion: ${'message' in error && typeof error.message === 'string' ? error.message : error._tag}`,
                          hint: 'Check that the thread exists and is not archived, then try again.',
                        }),
                    ),
                  )

                return { messageId: message.id, thread: input.thread, plugin: input.plugin }
              }),
            ),
        }),
        contribute(pluginsInstallSuggested).impl({
          name: 'manager',
          run: input =>
            runSuggestion(
              Effect.gen(function* () {
                const kernel = yield* Kernel
                const entry = yield* suggestedEntry(input.plugin)
                if (entry.status !== 'available' && entry.status !== 'disabled') return { id: input.plugin, installed: false }
                let installed = false
                if (entry.install !== null) {
                  yield* kernel
                    .invoke(pluginsInstall, {
                      source: entry.install,
                      ...(entry.path === null ? {} : { path: entry.path }),
                      ...(entry.integrity === null ? {} : { expectedIntegrity: entry.integrity }),
                      enable: false,
                    })
                    .pipe(Effect.mapError(normalize))
                  installed = true
                }
                yield* kernel.invoke(pluginsEnable, { id: input.plugin }).pipe(Effect.mapError(normalize))

                return { id: input.plugin, installed }
              }),
            ),
        }),
        contribute(pluginsCatalog).impl({
          name: 'manager',
          run: input =>
            run(
              Effect.gen(function* () {
                const whole = yield* catalogOf(input.refresh === true)

                return {
                  entries: whole.entries.filter(entry => matchesMarketQuery(entry, input.query ?? '')),
                  packs: whole.packs,
                  sources: whole.sources,
                }
              }),
            ),
        }),
        contribute(pluginsCatalogSources).impl({
          name: 'manager',
          run: input =>
            run(
              Effect.gen(function* () {
                // `source` refreshes one registry and leaves the others on their cached copies (registries.md S8).
                const only =
                  input.source === undefined
                    ? undefined
                    : configuredSources.find(each => each.url === input.source || PluginIndex.nameOf(each) === input.source)
                if (input.source !== undefined && only === undefined)
                  return yield* Store.failed(
                    `${input.source} is not a catalog source`,
                    `Pick one of ${configuredSources.map(PluginIndex.nameOf).join(', ') || 'none'} (\`notre plugins catalog sources\`).`,
                  )
                const read = yield* index.read({ refresh: input.refresh === true, only: only?.url })

                return { sources: read.sources }
              }),
            ),
        }),
        contribute(pluginsCatalogCheckSource).impl({
          name: 'manager',
          run: input =>
            run(
              Effect.gen(function* () {
                const probe = yield* index.probe({ url: input.url })
                const [installed, existing] = yield* Effect.all([manager.list({}), index.read({ refresh: false })], { concurrency: 'unbounded' })
                const known = new Set([...installed.map(plugin => plugin.id), ...existing.releases.map(release => release.release.id)])
                const named = (release: { readonly release: { readonly id: string; readonly name: string } }) => ({
                  id: release.release.id,
                  name: release.release.name,
                })

                return {
                  source: probe.status,
                  adds: probe.releases.filter(release => !known.has(release.release.id)).map(named),
                  shadowed: probe.releases.filter(release => known.has(release.release.id)).map(named),
                }
              }),
            ),
        }),
        contribute(pluginsCatalogAddSource).impl({
          name: 'manager',
          run: input =>
            run(
              Effect.gen(function* () {
                if (PluginIndex.resolveSource(input.url) === null)
                  return yield* Store.failed(
                    `${input.url} is not a catalog source`,
                    'Give an https URL of a notrecode.catalog.json, or github:owner/repo[#ref][:path].',
                  )
                const added: CatalogSource = input.name === undefined ? { url: input.url } : { url: input.url, name: input.name }
                const name = PluginIndex.nameOf(added)
                const clash = configuredSources.find(each => each.url === input.url || PluginIndex.nameOf(each) === name)
                if (clash !== undefined)
                  return yield* Store.failed(
                    `${clash.url === input.url ? input.url : `a source named ${name}`} is already a catalog source`,
                    'See them with `notre plugins catalog sources`; pass another --name to add the same host twice.',
                  )
                return yield* writeSources([...configuredSources, added])
              }),
            ),
        }),
        contribute(pluginsCatalogRemoveSource).impl({
          name: 'manager',
          run: input =>
            run(
              Effect.gen(function* () {
                const kept = configuredSources.filter(each => each.url !== input.source && PluginIndex.nameOf(each) !== input.source)
                if (kept.length === configuredSources.length)
                  return yield* Store.failed(
                    `${input.source} is not a catalog source`,
                    `Pick one of ${configuredSources.map(PluginIndex.nameOf).join(', ') || 'none'} (\`notre plugins catalog sources\`).`,
                  )
                return yield* writeSources(kept)
              }),
            ),
        }),
        contribute(pluginsRecommended).impl({ name: 'manager', run: () => run(recommended.list) }),
        contribute(pluginsApplyRecommended).impl({ name: 'manager', run: input => run(recommended.apply(input)) }),
        contribute(pluginsPublish).impl({
          name: 'manager',
          run: input =>
            run(
              Publish.plan({
                path: input.path,
                cwd: path.resolve('.'),
                push: input.push === true,
                index: input.index,
                write: input.write === true,
              }),
            ),
        }),
        contribute(pluginsCreate).impl({
          name: 'manager',
          run: input =>
            run(
              Effect.gen(function* () {
                const directory =
                  input.directory ??
                  (control.project === null ? path.join(control.home, 'plugin-src', input.id) : path.join(control.project, '.notrecode', 'plugins', input.id))
                const created = yield* scaffold({ input, directory, testTimeout: '120 seconds' })
                // Isolated with what the manifest declares unless the caller explicitly passes `trusted`.
                const grant = input.grant ?? Grants.requestedOf(yield* Sources.readManifest(created.directory))
                const install = ['notre plugins install', created.directory, ...grant.map(token => `--grant ${token}`)].join(' ')
                const testsPassed = created.tests?.passed === true || input.test === false
                const activated = input.activate === true && testsPassed ? yield* manager.install({ source: created.directory, grant }) : null

                const next =
                  activated !== null
                    ? `Live: try \`notre ops run ${created.operation} '{"name":"Ada"}'\`; after editing, \`notre plugins update ${input.id}\`.`
                    : created.tests !== null && !created.tests.passed
                      ? `Tests failed: fix the files under ${created.directory}, re-run them (\`${created.tests.command.join(' ')}\`), then activate with \`${install}\`.`
                      : `Edit the files, then activate with \`${install}\` (or call plugins.create again with activate: true for a new plugin).`
                return { ...created, id: input.id, activated, next }
              }),
            ),
        }),
      ]
      // `tools.exposed` belongs to the mcp built-in; marking without it would target an operation this generation lacks.
      const ui = contributeUi({
        plugin: managerId,
        entries: [
          pluginsSettingsSection,
          setupSettingsSection,
          sharingSettingsSection,
          zenModeSettingsSection,
          discoverPanel,
          customizePanel,
          customizePluginsTab,
          customizeSidebarPlace,
          packsPanel,
          suggestionCard,
          pluginPanel,
          whatsNewPanel,
          updatePanel,
          updateChip,
          shareEntry,
          shareThreadCommand,
          options.shareInThreadMenu === 'always' ? shareThreadMenuItemAlways : shareThreadMenuItem,
          joinTeamPanel,
          joinTeamCommand,
          sharingStatusItem,
          sharingModeStatusItem,
          pluginRowKind,
          firstRunCard,
          firstVisit,
        ],
      })
      const catalog = whenLoaded(exposeTools({ name: 'plugin-manager-catalog', defaults: true, entries: catalogRows }))
      const suggestTool = suggestionsEnabled
        ? exposeTools({
            name: 'plugin-manager-suggest',
            entries: [
              {
                _tag: 'Tool',
                operation: pluginsSuggest.id,
                render: { _tag: 'Text', lines: ['posted a card suggesting {plugin} in thread {thread}: a person installs it from there'] },
              },
            ],
          })
        : undefined
      return active.builtin.includes('mcp')
        ? [...contributions, exposures, ...(suggestTool === undefined ? [] : [suggestTool]), catalog, ui]
        : [...contributions, ui]
    }),
  })
