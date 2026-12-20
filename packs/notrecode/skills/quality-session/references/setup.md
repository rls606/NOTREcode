# Setup: isolated homes, ports and hosts

Nothing here may read or write the real installation. Verify that at the start and again at the end.

```sh
# live state, before and after
ls -la ~/.notrecode | head -3; pgrep -af 'notre.mjs serve' | head
```

## Every session

1. A jj workspace at a pinned revision: `jj -R <thread> workspace add --name q-<surface> --revision main@origin <path>`,
   then `pnpm install --frozen-lockfile` and `node apps/cli/build.ts --no-binaries` (the bundle is `apps/cli/dist/notre.mjs`).
   Build once per revision under test; a rebuild between findings changes what you are testing.
2. `export NOTRECODE_HOME=$(mktemp -d -t qa-<surface>)`, a scratch project (`mktemp -d -t qa-proj`), and `HOME` pointed at
   the scratch tree when a finding depends on first-run state: the setup walk otherwise adopts this Mac's signed-in CLIs.
3. A model account is not the thing under test: pass `--model offline/default` on every turn. Its answers are the
   documented offline fallback, so a first-run finding stays about the app, not about a missing key.
4. Ports: pick 7396–7399 and check first (`lsof -nP -iTCP:7398 -sTCP:LISTEN`). Never 7340 — that is the live server.
5. Everything the app writes lands in the scratch home, except the macOS keychain: a non-default home gets its own
   service, `notrecode-<hash>`, so the default `notrecode` item is never touched. Delete leftovers in step "Clean up".

## Hosts

| Host                     | Reach it                                     | Notes                                                                                                                                |
| ------------------------ | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| macOS                    | this machine                                 | `/usr/bin/time -p` for timings; Playwright chromium is already installed                                                             |
| Linux, ssh               | `ssh user@worker-a.example`                  | **`/tmp` is a small tmpfs**: keep worktrees, scratch homes and `node_modules` under `$HOME` (`mktemp -d -p "$HOME" qa-fresh.XXXXXX`) |
| Linux, DSH remote thread | a DSH agent thread running on that box       | how the Linux session ran: it needs neither the Mac's disk nor a tunnel, and hands back the report                                   |
| Mac → Linux server       | Tailscale (`ssh` + `http://100.64.0.5:7397`) | both ends on the same commit; the server binds its tailnet address                                                                   |

On Linux the checkout is git: `git -C ~/dev/maocode worktree add ~/qa-wt origin/main`, then the same
`pnpm install --frozen-lockfile` and build. `/usr/bin/time` does not exist there; time a spawn in Python reading
`/proc/<pid>/status` (`VmHWM` for peak RSS) and say so in the report.

The Linux box also runs the repo's remote test harness (`node --run test:remote -- system`, worker `worker-a`), which is
the fastest way to tell whether a Linux-only failure is the product or your scratch state.

## The remote pair

1. Server, in tmux, from its own worktree and its own scratch home:
   `NOTRECODE_HOME=~/scratch-server node apps/cli/dist/notre.mjs serve --host <tailnet-ip> --port 7397`.
   It mints an owner token on first start and prints the web login link.
2. Client: `notre servers add <name> '<#login= link>'` — the pairing stores the token in the secret store, so every later
   command takes `--server <name>` with no URL.
3. Prove the client really uses the pair: `notre servers list`, then `notre threads list --server <name>` (must fail fast when
   the server is down, ~0.6 s, with a hint about the _paired_ server).
4. Keep the two homes apart in your notes: a request lives in the server's scratch home, so its approval command needs
   `NOTRECODE_HOME=<server scratch>` — that mismatch is itself a finding class.
5. On Linux the token may live in the Secret Service instead of a keychain: `secret-tool` reads its aliases from stderr.

## Clean up

```sh
tmux kill-session -t qa-<surface>            # only sessions you started
kill <pid>                                   # the pid `notre serve` printed, plus `pgrep -af "$NOTRECODE_HOME"` for a
                                             # `server run` daemon it left behind
rm -rf "$NOTRECODE_HOME" <scratch project>     # and the worktree: jj workspace forget <name>
security delete-generic-password -s <the scratch home's service>   # `notre doctor` names it: `notrecode-<hash>`, never `notrecode`
git -C ~/dev/maocode worktree remove --force ~/qa-wt # Linux side
```

Then confirm the live installation again: `notre status` on `~/.notrecode` unchanged, `pgrep -af 'notre.mjs serve'` still only
the 7340 one. A cleanup that guessed is worse than a scratch dir left behind.
