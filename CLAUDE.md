# OAH (Orca Auto Hand-off)

## Installing a build to test it

Always install the dev/test build under the key `oah8-leh.oah`, never `local.…` and never as a development folder (`orca plugin dev load`). The key is `"publisher"` + `.` + `"id"` in `orca-plugin.json` (`oah8-leh` and `oah`); keep both. Orca puts the key in front of every notification title (`oah8-leh.oah: …`).

The repository is `github.com/oah8-leh/oah`. A GitHub install gets the same key, because for Git sources Orca takes the publisher from the repository owner (it ignores the manifest's `"publisher"`, which only names a folder install). An install made from the old address `ngoohebi/orca-auto-handoff` keeps the key `ngoohebi.oah`.

## Notifications

Orca shows `<plugin key>: <title>` and a body. The title is the service a notice is about (`Claude`, `Codex`, …), taken from the start of its text by `notice()` in `src/core/labels.ts`; a notice about no service gets `NOTICE_TITLE` from the same file. Write a notice as `Service: sentence` and leave the title to `notice()`.

Clean re-install, from the repo root:

```sh
./bin/oah daemon stop
orca plugin list | grep -i oah                # every copy listed here goes
orca plugin uninstall oah8-leh.oah            # and any older key left over (`oah.auto-handoff`, `ngoohebi.oah`, `local.oah`)
orca plugin dev unload .                      # only if a dev copy is listed
orca plugin install "$PWD" --json             # prints approval_required and a fingerprint
orca plugin install "$PWD" --approve ap1-…    # the fingerprint just printed
```

Then check all three: `orca plugin list` shows `oah8-leh.oah … running`, `./bin/oah daemon status` says `orca bridge: connected`, and `./bin/oah status` lists the accounts. A daemon that says `standalone (no Orca plugin bridge)` cannot resume sessions by ID, so hand-offs fail.

A folder install is a copy: after changing code, install again.

The daemon's settings, history and usage live in `~/.orca/oah` and survive a re-install.

## Checks before installing

```sh
npm run typecheck
npm run test:plugin    # the engine tests; they need `orca plugin test`, not plain `node --test`
npm run test:cli
npm run validate
orca plugin check . --json
```
