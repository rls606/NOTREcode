---
name: fleet-machine-change
description: Change a tool version or service on the fleet hosts (the lander, a Linux CI box, a WSL box) safely — through the owner's nixfiles with a prebuilt release, one host at a time, with the land queue idle, the previous generation kept, the login and version checked, and main pushed fast-forward only. Use when a fleet host has an outdated CLI (pnpm, codex…), needs a new service (a CI runner), or a host-specific failure points at the machine rather than the code.
---

# Fleet machine change

Learned on 2026-12-05: the lander refused a batch because its pnpm was older than the repo's pin, the planner
template looked broken because the hosts' Codex CLI was too old to be offered gpt-6.2-sol, and the release needed
a self-hosted runner because hosted CI was blocked.

## Diagnose first

1. A failure on one host only: compare the tool version there (`ssh <host>` with a login shell) with the repo pin
   or the working machine.
2. Make the test hermetic anyway (a stub binary on a fixture PATH): a unit test must not read the machine's
   toolchain.

## Change

1. Only through nixfiles (`~/.config/nixfiles`, in its own jj workspace). Never a global install.
2. Binary first: an official prebuilt release with hashes checked against the published digests, following the
   existing `packages/<tool>/default.nix` pattern.
3. Commit in nixfiles with `jj describe -m`.

## Apply, one host at a time

1. Guards right before each host:
   1. The lander: `land-remote.txt` is empty and no `land-git.sh` runs there.
   2. No process of the tool being replaced runs there (ignore unrelated matches such as browser extensions).
   3. Never restart the `notre-live` tmux on the Linux lander.
   4. Never apply on the owner's Mac unless he asks; his next `nixapply` picks up main. Leave the spare box alone.
2. Push the commit as a branch into the host's nixfiles clone, then `nh home switch <clone>?rev=<commit> -c
   <config>` (`<linux-host> -c <linux-config>`, `<mac-host> -b <mac-config>`). The Linux host is Arch with standalone Home Manager,
   not NixOS: services are Home Manager user units.
3. Note the previous generation; on failure roll back to it and stop.
4. Verify the version in a login shell, and that existing logins still work (`codex login status`) without
   re-auth. Never print tokens.

## Publish

1. Push nixfiles `main` fast-forward only, no force. If origin moved in a conflicting way, stop and ask.
2. Report versions before and after per host, generation numbers and the login check.

## Services

Same rules for a service such as a GitHub runner: a Home Manager or NixOS module, the registration token in a file
outside the repo, never printed. Blocked hosted CI is not a reason to stop: move the job to a self-hosted runner.
