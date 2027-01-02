import { defineOperation } from '@notrecode/kernel/operation'
import { Process, ProcessesError } from '@notrecode/processes/contracts'
import { Schema } from 'effect'
import { ProjectScript } from './settings.ts'

/**
 * `projectScripts.*`: the run actions a project declares (t3code's project scripts) as operations, so the thread header's
 * ▶ menu, the palette, the CLI (`notre scripts run dev`) and an agent run the same thing. A run is a `processes.start` named
 * `script:<id>`, idempotent by name: pressing Dev twice keeps one dev server.
 */

/** A script id no declaration names: the answer lists the ones that exist, so the next try works. */
export class ScriptNotFound extends Schema.TaggedError<ScriptNotFound>()('ScriptNotFound', {
  id: Schema.String,
  declared: Schema.Array(Schema.String),
  message: Schema.String,
  hint: Schema.String,
}) {}

export const projectScriptsList = defineOperation({
  id: 'projectScripts.list',
  kind: 'query',
  description:
    "The run actions this project declares (Dev, Test, Storybook): each script's id, name, command and preview address, with the process name its run uses. Read-only: it starts nothing.",
  input: Schema.Struct({}),
  output: Schema.Struct({ scripts: Schema.Array(Schema.Struct({ ...ProjectScript.fields, process: Schema.String })) }),
})

export const projectScriptsRun = defineOperation({
  id: 'projectScripts.run',
  kind: 'mutation',
  description:
    "Runs one of the project's scripts under the process supervisor (`processes.start`), in the thread's workspace when a thread is named. Idempotent: while it runs, the running process is returned instead of a second one. Its output is in `processes.logs`. Runs only when the person asked.",
  input: Schema.Struct({
    id: Schema.String.annotate({ description: 'The script, as `notre scripts list` names it (`dev`).' }),
    thread: Schema.optionalKey(Schema.String.annotate({ description: 'The thread whose workspace it runs in; default the calling thread.' })),
  }),
  output: Schema.Struct({ process: Process, previewUrl: Schema.NullOr(Schema.String) }),
  error: Schema.Union([ScriptNotFound, ProcessesError]),
})

export const projectScriptsStop = defineOperation({
  id: 'projectScripts.stop',
  kind: 'mutation',
  description:
    "Stops one of the project's scripts (`processes.stop`), keeping its log. A script that is not running is returned as it is. Runs only when the person asked.",
  input: Schema.Struct({ id: Schema.String.annotate({ description: 'The script, as `notre scripts list` names it (`dev`).' }) }),
  output: Schema.Struct({ process: Process }),
  error: Schema.Union([ScriptNotFound, ProcessesError]),
})
