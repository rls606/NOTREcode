import type { SkillHistory } from '../src/contracts.ts'

/** The history `skills.history` answers for a skill nobody can look up: what the drawer shows when there is no repository. */
export const noHistory = (name: string): SkillHistory => ({
  name,
  source: 'unknown',
  commits: [],
  reason: 'No repository known for this skill. Add a repository to its pack.',
})
