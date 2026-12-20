import { Schema } from 'effect'
import { SkillSource } from './contracts.ts'

/** Written next to an installed skill's files: which pack added it, and the repository that pack declared. */
export const markerFile = '.notrecode-skill.json'
export const Marker = Schema.fromJsonString(Schema.Struct({ pack: Schema.NullOr(Schema.String), source: Schema.optionalKey(SkillSource) }))
