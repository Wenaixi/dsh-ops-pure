# Running the whole gate on a host (and reading what it says)

`node scripts/verify-gate.mjs` **is** the release gate: `.github/workflows/ci.yml` invokes this
exact script on every platform, so what you run locally is what gates a merge. It runs the steps in
order — native worker unit tests, build and stage, the suite set, the staged closure, and the packed
artifact — and then **asserts instead of printing**: the manifest floor, the suite inventory on
disk, and the set of suites allowed to skip on this platform. Three properties are the reason it
exists:

- **A skip is never a pass.** `test/run.mjs` already counts skips apart from passes,
  but a host that silently skips a suite still exits 0. This script knows which suites
  may skip on this platform, names any other one, and fails on it.
- **A registered exclusion is neither a skip nor a pass.** Two alpha.3 dialect suites are
  outside the supported host surface, so the release gate does not execute them. They stay
  on disk with their assertions, the runner reports them as skipped and never as passed, and
  the gate fails if one is deleted, renamed or executed. See [the rc.1 gate criterion](TASK-0143-rc.1发布门禁口径.md).
- **The artifact, not just the build.** `npm pack` honours `files`, so a package that silently drops
  `runtime/` installs fine and only fails inside the user's profile. The gate therefore packs,
  unpacks and runs the closure check against the unpacked package.
- **The inventory is derived, not copied.** The suite total is counted from `test/*.test.mjs` by
  `test/run.mjs` and checked against the discovered inventory; the manifest validator's count is
  asserted against a floor (`59`), so its current count is whatever the command prints. The
  per-platform skip set is asserted here, so a newly guarded suite is a failure rather than a quiet
  drift.

```bash
node scripts/verify-gate.mjs                 # this host, full gate
node scripts/verify-gate.mjs --skip-install  # node_modules is already current
node scripts/verify-gate.mjs --json          # machine-readable summary
node scripts/verify-gate.mjs --keep-going    # run every step, report all failures
```

Exit codes are part of the contract: `0` every step passed, `1` a step failed, `2` the
host cannot answer this gate (a `--target` that is not the host, a missing toolchain).
There is no exit code for "green with a surprise in it" — that is `1`.

## The pull request run (CI, not this host)

Feature-branch targets also run CI. Applying and proving repository enforcement is a separate [administrator task](required-ci-admin.md); a local gate never configures GitHub rulesets.

Every pull request must show one `Cross-platform validation` run triggered by its own
`pull_request` event, and paste the `CI required` run URL into the PR template. A local
`verify-gate` run — however green — is not that run: it proves the checkout, not the merge
request. Confirm it with:

```console
gh run list --branch <branch> --workflow ci.yml --event pull_request --limit 1
gh run view <run-id> --json url,event,conclusion --jq '"\(.url) \(.event) \(.conclusion)"'
```

Fork contributors have two verifiable paths (open the PR upstream, or open a PR inside the
fork); see [CONTRIBUTING.md](CONTRIBUTING.md#one-ci-run-per-pull-request). A hand-dispatched
`workflow_dispatch` run, or a `push` run on a release branch, does not count.

## What each step proves

| Step | Command | What it settles |
| --- | --- | --- |
| versions | `node --version`, `cargo --version` | The toolchain is the pinned one, before anything else can be blamed |
| install | `npm ci --ignore-scripts --registry=https://registry.npmjs.org` | Locked dependencies, and no install-time script runs. Shell payloads travel inside the main runtime tree rather than optional dependencies, so POSIX installs do not drop them; `bin/check-release.mjs` refuses legacy optional payload declarations |
| worker unit tests | `cargo test --workspace --locked --manifest-path native/Cargo.toml` | The Rust worker in isolation |
| stage | `npm run build:ptc` | Builds the worker **and stages it with its provenance receipt** into `runtime/<platform>-<arch>/`. Skipping this is the most common way to get a misleading failure — see the traps below |
| Bash fixture | `node bin/dsh-ops.mjs provision-shells --bash --pin <pin.json>` (Windows) | Acquires the explicit legacy Bash fixture; `DSH_OPS_TEST_BASH` can name a verified offline copy |
| platform payloads | `npm run build:bash-ipc` (Windows) | The Windows IPC proxies |
| manifest | `npm run validate:manifest` | The declaration layers agree; the validator count is checked against a floor of `59` (the current count is printed by the command) |
| suites | `node scripts/verify-gate.mjs` | Every suite on this host except the two registered exclusions below (reported as skipped, never passed). `DSH_OPS_REQUIRE_RUNTIME=1` turns a runtime-absence skip into a failure, and `DSH_HOME` must be a temporary directory or `test/lib/harness.mjs` refuses to run. `npm test` and `npm run verify` share the runner's default registered exclusions; `DSH_OPS_EXCLUDE_SUITES=` (empty) overrides them for a full audit |
| closure | `node bin/native-runtime.mjs check --platform <target>` | The staged runtime is complete and its receipt matches the worker byte for byte |

## The tools trial (separate, not part of the gate)

`DSH_HOME=$(mktemp -d) node scripts/tools-trial.mjs` boots a real host, mounts the plugin, and
**calls every tool this build publishes** against real files in a temporary workspace, printing a
table (`tools-trial-report.md`). Tools the build does not publish, and published tools without a
scenario yet, are reported as `skipped` with the reason, never silently.

It is not a suite on purpose: `test/*.test.mjs` is the inventory the gate asserts was collected, and
this trial is not a suite. It is a gate: CI runs it in its own `tools-trial` job, and a published tool
that breaks blocks the merge until it is fixed or reverted.

## Expected suites and registered skips

The suite total is derived from `test/*.test.mjs`; the command output is the current count. The
two suites `alpha3-tools-compat` and `alpha3-publication-compat` pin the pre-0.3 host dialect,
outside the supported host surface. They are registered exclusions: their files still count
toward the discovered inventory, but the default runner (`test/run.mjs`, and therefore `npm test`
and `npm run verify`) and `scripts/verify-gate.mjs` do not execute them. They are reported as
skipped and never as passed; setting `DSH_OPS_EXCLUDE_SUITES=` (empty) overrides the default to
audit every suite. See [the rc.1 gate criterion](TASK-0143-rc.1发布门禁口径.md).

`DSH_OPS_REQUIRE_RUNTIME=1` turns any runtime-absence skip into a failure and is set by
`scripts/verify-gate.mjs` on every platform, including Windows. A platform may exempt only the
suites registered for it: on Windows those names are passed through `DSH_OPS_ALLOW_SKIPS`, and
any skip outside the allowed set fails. On POSIX the optional checkout suites `tui-host` and
`tui-native` need `DSH_OPS_TUI_ROOT` (plus `DSH_OPS_TUI_WORKER` for the native one), and `mount`
may skip only when no native worker can be resolved. The suites that would expose a missing
worker (`permissions`, `ptc`) are never in the allowed set.

**A note on what "green" cost.** Historically, `5bf33d4` was red on Linux and macOS in `test/bin.test.mjs`
(2 of 19 checks) because the ladder's worker stand-in was a non-executable text file and the
ladder report had started going through the resolver's POSIX execute-bit check. The scripts
here are what surfaced it — the gate reports a red host rather than smoothing over it, which is
also why it names the failing step and the failing suite count when a host is red.

## Traps that produce a wrong verdict

- **A stale staged runtime.** `test/permissions.test.mjs` and friends drive the worker
  the resolver picks, which is the **staged** copy under `runtime/`, not
  `native/target/release`. Rebuild after switching branches (`npm run build:ptc`) or the
  suites fail against an old binary — the giveaway is a worker-side
  `unknown field ...` from a request the current code sends.
- **Checking the package out under `/tmp` on Linux.** The sandbox provider runs `bwrap`
  with `--tmpfs /tmp`, which hides the checkout, so the package can never exec its own
  worker. Sandbox-dependent suites then fail as `SANDBOX_UNAVAILABLE`.
- **Running a suite file directly.** Always `node test/run.mjs <name>` (or the gate):
  the harness requires `DSH_HOME` to point inside a temporary directory and exits 77 for
  a skip, which only the runner interprets.
- **A non-ASCII `CARGO_HOME` or target directory on Windows.** mingw's `gcc` driver drops
  non-ASCII paths, so the build fails somewhere that looks unrelated.
- **Reading a skip as a pass.** If a suite's subject does not exist on this host, the
  suite has to say so. `DSH_OPS_REQUIRE_RUNTIME=1` is set by the gate precisely so that
  the two runtimes cannot go missing quietly.

## What this gate cannot answer

The security-descriptor half of `replace` on Windows (W1a–W1e) and the two
concurrency windows (W1g/W1h) need a host where DACLs are measurable and where one
process can hold a lock while another is mid-call. A DSH agent sandbox cannot do either:
under `workspace-write` Node cannot spawn the worker at all (`spawn EPERM`), and under
`danger-full-access` the worker's own atomic create is refused. That half stays a manual
checklist — `docs/windows-verification.md` §W1 and §W3, tracked in **#119** — and a hosted
`windows-latest` runner can run it without a human, because a runner is not an agent
sandbox (the repository already measures DACLs in hosted tests).
