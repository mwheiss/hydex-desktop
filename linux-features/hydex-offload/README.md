# Hydex Offload Control

This opt-in feature adds a compact `Hydex auto`, `Hydex on`, `Hydex full`, and `Hydex off`
selector next to the local model picker. It applies the selection to Hydex's
`modelOffloadOverride` app-server setting. The adjacent **Offload model** dropdown
sets the target for requests that route through offload.

The control is attached only to the local app-server composer used by Codex
and local ChatGPT Work tasks. It is not added to Chat or cloud Work, which use
the separate ChatGPT model picker and transport.

The feature also changes the visible Electron product name, sidebar product-mode
option, and selected-mode wordmark from `Codex` to `Hydex`, including every
bundled locale catalog. Internal Codex executable names, profile paths, message
identifiers, protocols, and service contracts remain unchanged.

**Settings → General → Show ChatGPT chats and projects in Hydex** is off by
default. In Hydex mode, the sidebar shows Codex threads and local projects.
Local projects linked to ChatGPT projects appear under their local identity
with their Codex threads. Turn the setting on to use the upstream mixed
sidebar when available. The preference takes effect immediately and is saved
across restarts.

## Requirements

This feature changes the desktop UI and app-server requests and replaces the
official Codex executable staged at `resources/codex` with a corresponding
Hydex release binary. The backend must also support the Hydex offload model
app-server methods. This is the same integration shape used by the Hydex VS
Code patch: the host continues launching its ordinary bundled `codex` path,
but that path contains Hydex.

Set `HYDEX_CLI_BINARY` while building. The binary must be executable, statically
linked for the target architecture, expose `--offload` and `--no-offload`, and
report the exact same `codex-cli` version as the official desktop bundle. For
example:

```bash
HYDEX_CLI_BINARY=/absolute/path/to/hydex/codex make install-native
```

The latest official desktop and Hydex versions can advance independently. A
version mismatch rejects the candidate without replacing the installed app.

## Enable

Add the feature id to the ignored `linux-features/features.json` file:

```json
{
  "enabled": [
    "hydex-offload"
  ]
}
```

Then rebuild and install the app with the matching Hydex binary:

```bash
HYDEX_CLI_BINARY=/absolute/path/to/hydex/codex make install-native
```

## Behavior

The selector stores its desktop-wide preference in
`localStorage["hydex.offloadOverride"]`:

| Selection | App-server value | Behavior |
|---|---|---|
| `Hydex auto` | `null` | Clear the runtime override and follow Hydex config. |
| `Hydex on` | `"force_on"` | Force eligible inference through the local offload provider. |
| **Hydex full** | `"force_full"` | Keep model inference, review, memory, and compaction local with no primary inference fallback. |
| `Hydex off` | `"force_off"` | Force eligible inference through the primary provider. |

Full lets the local composer submit at zero hosted credits. It preserves actual
account balances, image-generation notices, remote/cloud admission rules, and
approval decisions. Auto also permits local submission when the local backend's
configuration explicitly enables `mode = "full"`. Selecting On or Off overrides
that configured Full mode. Changes propagate immediately between the control
and the credit-admission hook through an external-store subscription.

The composer adapter's quota condition is patched before it contributes to the
actual Send button's disabled state. This covers new and existing local threads.
For signed Desktop 26.1103.60933, the patch verifies the quota flag's complete
path through the usage-limit reason, filtered reason array, joined string and
rendered `submitDisabledReasons` prop. A disconnected or ambiguous path rejects
the build.
Other submission conditions, including pending setup, policy review and approvals,
remain active. Search and other tool results retain their normal delivery path.

Full initializes new local threads with Full mode before startup helpers run.
It does not turn hosted-only services into local services. An unavailable local
provider fails locally rather than using charged inference.

Auto removes the local-storage key but deliberately sends a JSON `null`.
Omitting the field would retain a thread's previous sticky override instead of
returning to configured behavior.

The request bridge injects the selection into `turn/start` so a new task's
first turn is routed correctly. It also injects it into
`thread/settings/update`. Before local `thread/queue/add`, `thread/queue/update`,
or `thread/queue/start` requests, it applies the selection through
`thread/settings/update` and waits for the response. Queue add can immediately
start an idle thread, so a rejected routing update stops the queue request.
Queue payloads do not accept an offload override themselves. On an existing
task, changing the selector calls the desktop's normal next-turn settings path
immediately.

The selector subscribes to same-window and cross-window preference changes so
its visible mode matches the value used by the request bridge.

The desktop-wide selector is authoritative for subsequent local app-server
requests. It does not attempt to infer or display which provider handled a
previous turn.

The selector opens an app-rendered popover using the same elevated surface,
selection-row, hover, and selected-state tokens as the model picker. Do not
replace it with a native HTML `select`: Chromium's native X11 popup can ignore
the webview's dark theme and render unreadable light-background options.

## Failure behavior

Desktop and CLI share the model selection under `CODEX_HOME`. **Configured
provider** uses `[model_offload]`. SwissAI choices run on the listed SwissAI
backend and require the serving API key in `~/.codex/swissai-api-key` (or the
equivalent path under a custom `CODEX_HOME`). `codex offload-model key-file`
creates the file if needed. The app server applies an accepted choice to
subsequent turns, including in existing local threads.

Hydex rejects `force_on` and `force_full` when no valid local offload provider is configured.
The desktop preserves that error; it does not silently fall back to the primary
provider.

A vanilla Codex app-server does not implement this contract. The build hook
therefore validates and injects Hydex before the candidate can be installed.

Native packages retain the validated Hydex executable in their update-builder
payload. Automatic rebuilds can reuse it while the official package still
bundles the same Codex version. If the official version advances first, the
update fails closed until the desktop package is rebuilt with a corresponding
Hydex binary.

All patch descriptors are required when this feature is enabled. The
current official rspack bundle splits the model picker, its next-turn updater,
and the submit adapters into separate chunks. Every duplicated updater and
submit adapter is validated and patched before any copy is written. Localized
product labels are discovered in both entry and lazy-loaded catalogs.

The injected selector captures React and JSX imports in a separate closure.
Minified upstream import names must not be shadowed by selector state, refs, or
event-handler variables. Render tests exercise the current signed bundle's short
import names and each helper-local name, including mode changes and cleanup.

If an owner is missing, ambiguous, or would produce invalid JavaScript,
candidate acceptance rejects the build. A second pass must preserve the
patched app byte-for-byte.

## Test

Run the focused tests with:

```bash
node --test linux-features/hydex-offload/test.js
```
