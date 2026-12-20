# Skill history and diffs

Status: `DECIDED` 2026-12-20 (owner: "ouais jsuis d'accord avec le cas checkout", then "un pack peut fournir une url de repo permettant d'avoir de l'historique"; "je te laisse mettre en place un arbre de séquence et paralléliser").

The skill manager shows, per skill, its recent commits and the diff of one commit, so an update to instructions an agent follows is reviewed before it is applied.

## Decisions

| #   | Item                                                                                                                                         | Status  |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| 1   | History is read, never stored: a checkout answers through `vcs.log` and `vcs.diff`; `skills` imports no VCS                                    | DECIDED |
| 2   | `vcs.log` gains `paths` (only revisions touching them), the one missing seam                                                                  | DECIDED |
| 3   | A pack may declare `repository: { url, path? }`; an install records the commit it installed                                                  | DECIDED |
| 4   | A pack with no checkout and no `repository` answers "history unknown" (`?`), never "none"                                                     | DECIDED |
| 5   | A remote source is a partial clone (`--filter=blob:none`) in a scratch cache, `https` or `ssh` only, no hooks, the URL being untrusted input | DECIDED |
| 6   | Forge APIs (GitHub, GitLab) as a faster remote source; installed or imported skills snapshots; a changelog embedded in the standalone binary | DEFERRED |

## Sequence (Resume here: update preview in `packs.update`)

```
T1 workspace: vcs.log `paths`        T2 plugin-manager: pack `repository` + installed commit
        \                                  /
         T3 skills: skills.history / skills.diff over a checkout (needs T1)
                         |
         T4 skills: remote source from `repository` (needs T2, T3)
                         |
         T5 integrate: regen SDK and CLI gens, CLI/palette exposure, README, features.json, checks
```

| Task | Owner dir            | Status |
| ---- | -------------------- | ------ |
| T1   | plugins/workspace    | ✓      |
| T2   | plugins/plugin-manager | ✓    |
| T3   | plugins/skills       | ✓ (`notre skills history <name>`, `skills diff <name> <commit>`) |
| T4   | plugins/skills       | ✓ (remote partial clone, drawer History section) |
| T5   | root                 | ✓ regen, SDK, README, features, checks |
