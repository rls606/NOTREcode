/**
 * Burst — the checked-in workflow template (v1).
 *
 * Runs the slices a `node --run burst:plan -- --manifest <file> --json` validated, one wave at a time within the
 * session's live-child cap, one cheap executor per slice, and returns the ordered list one strong integrator reads.
 * Pin this file's revision, never a model id: the routes change, the contract does not.
 *
 * Input (`args.plan`): exactly the JSON `burst:plan --json` printed — `id`, `title`, `base`, `liveChildCap`, `waves`
 * (slice ids per wave) and `slices` (each with `id`, `title`, `touchset`, `acceptance`, `precheck`). The plan refused a
 * manifest whose touchsets overlap, so this script never re-implements that rule; it only checks its own input is
 * coherent, because `args` is data a caller can edit.
 *
 * Output: `{ burst, base, ordered, blocked }`; `ordered` holds one `{ slice, commit, paths, receipt }` per started slice,
 * in wave then manifest order, and `blocked` names the slices whose child returned nothing. The integrator dedupes,
 * rebases on trunk, reads each receipt, fixes, runs the pooled checks and queues the one stack.
 */

const plan = args.plan
if (plan === undefined || plan === null) throw new Error('args.plan is required: pass the JSON `node --run burst:plan --manifest <file> --json` printed.')

if (plan.refusal !== null && plan.refusal !== undefined) {
  throw new Error(`the plan was refused, so nothing starts: ${plan.refusal.message} — ${plan.refusal.hint}`)
}

const slices = plan.slices ?? []
const waves = plan.waves ?? []
const cap = plan.liveChildCap ?? 12

if (slices.length === 0) throw new Error('the plan holds no slice: write the manifest, plan it, then run this template.')
if (waves.length === 0) throw new Error('the plan holds no wave: re-run `node --run burst:plan` and pass its JSON.')

const known = new Set(slices.map(slice => slice.id))
const seen = new Set()
for (const wave of waves) {
  if (wave.length > cap) throw new Error(`a wave holds ${wave.length} slices, over the live-child cap of ${cap}: raise the cap in the plan, not here.`)
  for (const id of wave) {
    if (!known.has(id)) throw new Error(`wave names ${id}, which the plan's slices do not hold.`)
    if (seen.has(id)) throw new Error(`slice ${id} appears in two waves: a slice runs once.`)
    seen.add(id)
  }
}
for (const slice of slices) if (!seen.has(slice.id)) throw new Error(`slice ${slice.id} is in no wave: re-plan the manifest.`)

/** The one shape a child returns: its one commit, the files it actually touched, and its precheck receipt. */
const result = {
  type: 'object',
  properties: {
    slice: { type: 'string' },
    commit: { type: 'string' },
    paths: { type: 'array', items: { type: 'string' } },
    receipt: { type: 'string' },
  },
  required: ['slice', 'commit', 'paths', 'receipt'],
  additionalProperties: false,
}

const base = plan.base ?? 'main@origin'

const promptOf = slice =>
  [
    `You are one executor in a burst. Slice ${slice.id}: ${slice.title}.`,
    `Work in your own jj workspace, created from ${base} (never in another agent's):`,
    `  jj workspace add ../agent-burst-${slice.id} --name agent-burst-${slice.id} -r ${base} -m wip`,
    'Install the workspace dependencies with the repository setup script if it needs them, then do the work there.',
    '',
    `Write only these files (your touchset, exact): ${slice.touchset.join(', ')}.`,
    'A file outside it fails the slice: the integrator cannot tell your change from another slice.',
    '',
    `Acceptance: ${slice.acceptance}`,
    '',
    'One commit, no push, no queue, no bookmarks:',
    `1. Describe first: jj describe -m "${slice.title}".`,
    `2. Run the one precheck command and let it pass: ${slice.precheck}`,
    '   It runs format + lint on your files and the tests your change must run, and writes a JSON receipt. Do not edit the receipt by hand.',
    '3. jj new, then reply with your commit id and the receipt path.',
    '',
    'If the slice cannot be done inside its touchset, stop and say why instead of widening it.',
  ].join('\n')

const ordered = []
const blocked = []

for (const [index, wave] of waves.entries()) {
  phase(`wave ${index + 1}/${waves.length}`)
  log(`burst ${plan.id}: starting ${wave.length} slice(s): ${wave.join(', ')}`)
  const results = await parallel(
    wave.map(id => () => {
      const slice = slices.find(candidate => candidate.id === id)
      return agent(promptOf(slice), { label: id, phase: `wave ${index + 1}`, schema: result })
    }),
  )
  wave.forEach((id, position) => {
    const answer = results[position]
    if (answer === null || answer === undefined) {
      blocked.push({ slice: id, note: 'the child returned nothing: read its thread before rerunning the slice' })
      return
    }
    ordered.push({ slice: id, commit: answer.commit, paths: answer.paths, receipt: answer.receipt })
  })
}

log(`burst ${plan.id}: ${ordered.length} slice(s) ready for the integrator, ${blocked.length} blocked`)
return { burst: plan.id, base, ordered, blocked }
