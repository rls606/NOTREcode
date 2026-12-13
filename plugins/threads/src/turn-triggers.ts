import { Option, Schema } from 'effect'

/**
 * The message extension a turn the person did not start carries in its first message: what started it. Every channel
 * draws it before the turn (dshfiles' "Message from another agent"), so turns in a row read as turns, not one answer.
 */
export const turnTriggerPartKind = 'agent.turn-trigger'

export const TurnTrigger = Schema.Struct({
  /** `task`: a background task or subagent reported; `agent`: another agent or session sent this one a message. */
  source: Schema.Literals(['task', 'agent']),
  /** What it said: the task's summary, or the other agent's message. */
  text: Schema.String,
})
export type TurnTrigger = typeof TurnTrigger.Type

const decodeTrigger = Schema.decodeUnknownOption(TurnTrigger)

/** An `agent.turn-trigger` part's data; undefined when it does not decode. */
const decode = (data: unknown): TurnTrigger | undefined => Option.getOrUndefined(decodeTrigger(data))

const labels = { task: 'Background task finished', agent: 'Message from another agent' } satisfies Record<TurnTrigger['source'], string>

/** The row's words: what kind of event started the turn. */
const label = (trigger: TurnTrigger): string => labels[trigger.source]

export class TurnTriggers {
  static readonly decode = decode
  static readonly label = label
}
