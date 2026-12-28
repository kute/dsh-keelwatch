<!-- Keep these links. Translations will automatically update with the README. -->
[Deutsch](https://zdoc.app/de/kute/dsh-keelwatch) | 
[Español](https://zdoc.app/es/kute/dsh-keelwatch) | 
[Français](https://zdoc.app/fr/kute/dsh-keelwatch) | 
[日本語](https://zdoc.app/ja/kute/dsh-keelwatch) | 
[한국어](https://zdoc.app/ko/kute/dsh-keelwatch) | 
[Português](https://zdoc.app/pt/kute/dsh-keelwatch) | 
[Русский](https://zdoc.app/ru/kute/dsh-keelwatch) | 
[中文](https://zdoc.app/zh/kute/dsh-keelwatch)

# dsh-keelwatch

![dashboard](https://kute.github.io/dsh-keelwatch/images/dashboard.png)

> The image above uses the dashboard's sample-data mode (`?demo=1`) to show the layout; a live page shows your own sessions.

Keelwatch helps you answer a practical question before upgrading DeepSeek Harness (DSH): **will the tools your sessions depend on still work?** Version 2 combines live plugin monitoring with a local CLI for inspection, upgrade rehearsals and recovery.

| Problem | What you see | What keelwatch does |
|:---|:---|:---|
| A plugin silently stops working | DSH starts fine, but a capability is gone | Reads every bundle's load result and reports the exact package that failed |
| A session loses a tool after an upgrade | A previously successful call disappears or changes shape | Compares prior direct calls with the tool names and input schemas in the latest request header |
| DSH cannot start | The GUI and chat report are unavailable | Inspects local manifests and patches, compares against a checkpoint, and can restore the managed Keelwatch configuration |
| Upstream moved, next reinstall breaks | Works today, breaks after an upgrade | Compares declared dependency ranges against the registry and grades the drift (major / minor / patch) |
| One broken tool gets retried forever | Tokens burn, turns get slow | Optionally applies a cooldown per session and tool. User cancellations and brake denials are excluded |
| Token cost is a mystery | Big bills, no attribution | Attributes surface tokens per source (`user` / `model` / `tool` / `plugin:xxx`) and lists the most expensive individual messages |

## First, what is a bundle?

A DSH **profile** (`~/.dsh/profiles/<name>/`) is a composition of plugins. The unit you install is a **bundle**: one npm package plus a config patch (`cordis.patch.yml`) that inserts several plugin *rows* into your profile. So "a plugin is broken" can mean the package failed to load, or one row is misconfigured. The `bundles:` line in the report is the package layer; `row` is the config layer.

## Install

```sh
# Choose one source. Use a separate profile for testing.
dsh plugin --profile keelwatch-verify add @kutebai/dsh-keelwatch

# Local tarball from npm pack or a release
dsh plugin --profile keelwatch-verify add ./kutebai-dsh-keelwatch-2.0.0.tgz

# Repository with prebuilt lib/
dsh plugin --profile keelwatch-verify add github:kute/dsh-keelwatch

# Local development (directory link; rebuild + restart after changes)
pnpm install --frozen-lockfile
pnpm build
dsh plugin --profile keelwatch-verify add "$PWD"
```

**In the DSH plugin market**: there is no central index — add this URL under Plugins → Discover → Add index source:

```
https://kute.github.io/dsh-keelwatch/index.json
```

Supported DSH range: `>=0.3.0-rc.2 <0.4.0-0 || >=0.4.0-rc.1 <0.5.0-0`. The package requires Node `>=22.19`. The DSH launchers used in CI require `^24.22.3 || >=26.13.1`. For DSH 0.2.x use Keelwatch 0.4.3.

## CLI: check an upgrade

From a checkout, substitute `node lib/cli.js` for `keelwatch` below. In an npm project with the package installed, use `./node_modules/.bin/keelwatch`. The default profile is `web`; pass `--profile` explicitly to work with another one. Output is JSON. `--out file.json` creates a new file and refuses to overwrite one.

```sh
keelwatch doctor --profile keelwatch-verify
keelwatch preflight --profile keelwatch-verify --target 0.4.0-rc.1 --candidate ./my-bundle
keelwatch sessions --profile keelwatch-verify
keelwatch incidents --profile keelwatch-verify
keelwatch impact --profile keelwatch-verify --bundle my-bundle
keelwatch simulate --profile keelwatch-verify --threshold 3
```

- `doctor` (alias `inspect`) and `preflight` inspect files without importing candidate code. A target check covers engine ranges, dependencies, patch rows and selected compatibility hints. `preflight` exits **0** for static checks with no findings, **1** for a blocking incompatibility, **2** for risks, insufficient evidence or invalid input. `doctor` also reports nonblocking findings in JSON with exit code 0.
- The other commands need a saved observation. `sessions --from-profile old --profile new` matches the same session pseudonym across profiles. `missing` and `changed` compare with earlier successful direct calls; `unknown` means current evidence is unavailable. Presence alone cannot prove execution. `impact` relies on observed presets and explicit `toolToBundle` mappings.
- `simulate` replays recorded results against the default policy with the given consecutive-error threshold (2–100). `successes` counts successful calls it would have blocked.

### Run a local rehearsal

```sh
keelwatch rehearse --allow-exec --bin "$OLD_DSH_BIN" --repeat 2 --out before.json
keelwatch rehearse --allow-exec --bin "$NEW_DSH_BIN" --baseline before.json --with ./my-bundle
keelwatch isolate --allow-exec --bin "$NEW_DSH_BIN" --with ./bundle-a --with ./bundle-b
```

Use absolute paths to trusted DSH `lib/bin.js` files and local bundles with dependencies installed. Each trial runs code in a temporary headless profile with a loopback mock model. **This provides no OS sandbox.** The model requests only `keelwatch_report` status. `--tool` checks a declaration; it never replays a captured tool call. `--profile` compares observed requirements with the headless header, which may differ from a Web preset. A baseline comparison flags removed or changed tools. `isolate` needs a passing base and a reproducible failing combination; it keeps declared dependencies together.

### Save a baseline and recover

```sh
keelwatch checkpoint --profile keelwatch-verify
keelwatch scenario --profile keelwatch-verify --tool read --out read.json
# After the change, exercise the tool in DSH and let observations flush.
keelwatch verify --profile keelwatch-verify --scenario read.json
keelwatch diff --profile keelwatch-verify
keelwatch recover --profile keelwatch-verify --dry-run
```

Create the checkpoint **before** making changes, after observing an active row and a successful direct call in this run. The profile has one checkpoint. `verify` checks the latest session or `--session <pseudonym>` for matching schemas and successful direct results since startup. It exits 1 if evidence is missing or a check fails.

Review `configChanges` and `canRestoreRow`. To apply the preview, run `keelwatch recover --profile keelwatch-verify --confirm <patch>` using the **current** `patch` identifier. Recovery backs up the patch and changes only Keelwatch's managed `config`. Package versions, other rows, and hand-written YAML stay untouched. Restart and verify again.

## Configuration

Choose how to manage the profile override:

1. **Web GUI** — Plugins → `@kutebai/dsh-keelwatch` → configuration. Saving validates the values and replaces the row's `config` with a single-line JSON mapping after creating a backup.
2. **YAML** — edit `~/.dsh/profiles/<profile>/cordis.patch.yml` directly. The GUI treats a hand-written block mapping as read-only.

```yaml
- id: keelwatch
  config:
    driftRadar:
      enabled: true
      checkIntervalHours: 24     # 0 = scan at startup only
      alertLevel: major          # major | minor | all
      whitelist: []
      registryUrl: ''            # empty = https://registry.npmjs.org
      requestTimeoutMs: 8000
    failureBrake:
      enabled: false             # enable with log to observe without blocking
      action: log                # log | brake
      maxConsecutiveErrors: 5
      thresholds: {}             # e.g. {read: 3}
      cooldownMinutes: 10
      windowSize: 0              # 0 = off; otherwise 5–200 results
      failurePercent: 80         # 10–100; applies to a full window
      maxBackoff: 1              # 1–32; failed probes double the cooldown up to this multiple
      tools: []
      exclude: []
      neverBrake: [ask_user_question]
    costAttribution:
      enabled: true
      captureRuntime: true       # session and incident timeline
      previews: false            # opt in to 100-character message excerpts
      retentionDays: 7
      topN: 10
      toolToBundle: {}
    dashboard:
      enabled: false        # opt-in: serves /keelwatch/dashboard
      refreshSeconds: 30    # 10-600
```

## Dashboard (opt-in, off by default)

Turn it on in the plugin config page, or in YAML:

```yaml
dashboard:
  enabled: true       # default false
  refreshSeconds: 30  # 10–600
```

Open **打开仪表盘 ↗** from the configuration page, or visit `/keelwatch/dashboard` on the same DSH origin. Use `?demo=1` for synthetic data or `?lang=en` for English.

The eight tabs cover capabilities, sessions, traces, usage, incidents, changes, protection, and upgrade/recovery. Filter by session or tool and export an incident summary with timestamps, counts, event types, codes and durations. Below the tabs are bundle health, drift, brake state, tool timings, token sources, expensive messages, a seven-day trend and recent history.

Keep DSH bound to loopback. The dashboard, status, configuration and history routes require the GUI token when the host advertises it. Otherwise they compare the host in `Origin` to `Host` when present; requests without `Origin` can pass. Turning the dashboard off removes the dashboard and status routes only.

## How detection runs

| Check | When |
|:---|:---|
| Bundle health (any failed load?) | 5 s after startup, then on the radar schedule when enabled |
| Dependency drift | At startup, then every `checkIntervalHours` |
| Failure brake | Real time: counted after each call, enforced before the next |
| Token / latency | Accumulated in real time, summarised on demand |

`checkIntervalHours` (default 24, `0` = startup only) sets periodic checks. Reports and dashboard requests share a short-lived scan cache and may trigger a fresh scan.

## How you get told

1. **Logs** — serious findings also go to `stderr` (e.g. `~/Library/Logs/dsh-web.err.log`), so they survive without opening a session.
2. **Plugin page** — a *recent detections* list with time, level, and a bilingual line per entry.
3. **Chat** — `keelwatch_report` for the full report plus a conclusion.

It never injects monitoring noise into your conversation: push costs context, pull is cleaner.

## Where the history lives

| Where | What |
|:---|:---|
| Plugin page → recent detections | Last 20 entries: time, level, ZH + EN |
| `$DSH_HOME/keelwatch/profiles/<profile>/history.jsonl` | Raw records (`kind`/`level`/`en`/`zh`/`detail`/`at`) |
| `GET /keelwatch/history?limit=50` | Same data over HTTP |

`DSH_HOME` defaults to `~/.dsh`. In 2.0 each profile has its own directory. Old shared history and brake files are ignored. History is compacted to 500 entries and `retentionDays` (default 7). `runtime.json` keeps up to 64 sessions and 512 recent events. Runtime and brake state (`brake.json`) flush every 30 seconds and on normal unload. An explicit `checkpoint.json` remains until replaced or deleted.

The recorder stores session and call pseudonyms, names, schema fingerprints, usage and outcomes. It omits prompts, tool arguments and results. Set `captureRuntime: false` to stop recording runtime snapshots; turning off cost attribution alone can leave recording active when radar or dashboard is enabled. Existing files remain. `previews: true` can expose message excerpts in live reports and the dashboard. Treat checkpoints, configuration backups and exports as private.

## The report

```
keelwatch_report                                    # status (default)
keelwatch_report action=capabilities                 # registry and row states
keelwatch_report action=sessions                     # recent session changes
keelwatch_report action=incidents                    # recent grouped errors
keelwatch_report action=impact bundle=<pkg name>     # affected rows, presets and sessions
keelwatch_report action=disable bundle=<pkg name>   # turn off a broken bundle
```

Every section carries an `EN:` and a `ZH:` reading, and the report ends with a single `Conclusion` that tells you whether to act:

```
[1] Bundles 插件包            29 tracked, no load errors
[2] Dependency drift 依赖漂移 19 scanned, 2 findings (minor)
[3] Failure brake 失败刹车    disabled in configuration
[4] Tool time 工具耗时        per tool: calls, errors, total, p95
[5] Tokens 上下文成本          surface / total per session, by source kind
[6] Conclusion 结论           incomplete if coverage is insufficient
Runtime 运行诊断              profile, DSH version, pending rows, changes, incidents
```

Notes on reading it:

- `bundles` is the package layer (including shipped-but-disabled bundles); `drift` scans packages whose `package.json` is actually on disk, so the counts differ.
- `no findings` with `alertLevel: major` only means nobody crossed a major boundary — set `all` to see minors.
- `unattributed` means the source was unavailable, for example because a message predates startup or its record expired.

## What it deliberately does not do

The host owns timeouts, cancellation and repeat-call reminders. Keelwatch leaves in-flight calls and plugin source code alone.

## Attribution accuracy

| Dimension | Accuracy |
|:---|:---|
| Session total, context pressure | Exact (host `ctx.tokenMeter`) |
| Tokens per message source kind | Exact for events observed after keelwatch loaded |
| Per-tool latency and error rate | Calls with matched execution and final result; p95 uses the last 200 samples per tool |
| Attribution to an npm package | Explicit tool mappings or plugin-provided source labels |

## Development

```sh
pnpm install --frozen-lockfile
pnpm build      # tsc -> lib/ ; browser half src/client/index.js -> lib/client.js
pnpm typecheck
pnpm test
pnpm market:check
pnpm verify:host "$OLD_DSH_BIN" "$NEW_DSH_BIN"
pnpm verify:web "$NEW_DSH_BIN"  # requires Google Chrome
pnpm measure                    # synthetic tools/result observer timings
```

Use pnpm 11 for development. `test/e2e-cordis.test.mjs` mounts the plugin with real Cordis. Only `tools` is statically injected. Timers resolve through `std:timer`, the legacy `timer` service, or a lifecycle-scoped Node timer.

Verification and rollback: [VERIFY.md](VERIFY.md), [scripts/rollback.sh](scripts/rollback.sh).

## License

[MITNC-1.1](LICENSE) (MIT + No Capture License) — source-available, not OSI open source.
