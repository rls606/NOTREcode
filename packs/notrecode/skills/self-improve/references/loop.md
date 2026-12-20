# Self-improve loop: design notes

## Signal catalogue

| Kind                | Key                                        | Counts                                                                              | Blind spot                                                                    |
| ------------------- | ------------------------------------------ | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `failure`           | `failure:<op>:<error tag>`                 | a query/mutation that failed (not interrupted, not `ignoreErrors`)                  | a test that should fail looks like a broken tool; admit denials are invisible |
| `slow`              | `slow:<op>`                                | a success slower than `slowMs`                                                      | includes waits on a human (approvals inside a call)                           |
| `approval-rejected` | `approval-rejected:runs.reject:<run kind>` | a recorded `runs.reject`                                                            | a correct rejection of a bad plan is still friction, not a defect             |
| `run-retried`       | `run-retried:runs.retry:<run kind>`        | every `runs.retry`                                                                  | a deliberate retry after a fix                                                |
| `correction`        | `correction:messages.send:<theme>`         | a human message right after an agent message, lexical themes on the first 400 chars | lexical only: read every hit in context                                       |
| `reported`          | free-form                                  | `improve.record` from a human, an agent or another plugin                           | whatever the reporter decided                                                 |

`recurring`: ≥2 threads or ≥3 hits (default, configurable). Ranking is a triage queue, not an ordering of truth.

## Where it came from

| Source                                                                  | Idea                                                                | Verdict here                                                                                                      |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| dshfiles `.agents/skills/self-improve` + `scripts/self-improve*.ts`     | mine Session logs into ranked signals, ledger with verdicts         | **Adapted**: collectors record per call (notrecode owns the operations), proposals replace the JSONL ledger       |
| dshfiles correction-signal defects (injected text scored as pushback)   | origin from structure, not text; only messages after agent output   | **Adopted**: the author kind comes from the invocation; only human-after-agent is scored                          |
| dshfiles "no new evidence, no new attempt"                              | closed entries reopen only on new evidence                          | **Adopted**: a dismissed/applied key needs `recurring.hits` fresh events                                          |
| dshfiles `validate` (skill frontmatter, dead links, instruction budget) | deterministic harness checks                                        | **Adapted**: lives in `pnpm run audit` (the principles-audit skill), not here                                     |
| joelclaw "memory that watches itself"                                   | capture each turn as it ends, structured columns, rebuildable index | **Adopted** the capture-at-the-source shape; **rejected** embeddings and a search index (not needed at this size) |
| Harness² (via dshfiles)                                                 | k rollouts + LLM judge to claim measured improvement                | **Rejected**: no benchmark tasks, no counterfactual; verdicts stay `confounded` unless a test decides             |

## Why proposals, not auto-edits

A model that writes `AGENTS.md` on its own poisons every later turn when it is wrong. A proposal is reviewable data
(title, rationale, samples, optional patch); applying it is an explicit, confirmed, reversible user action, and only
guidance files may carry a model patch.
