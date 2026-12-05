# magpie-cliproxyapi-plugin

[中文](README.md)

A Magpie provider plugin for CLIProxyAPI (CPA). **This plugin focuses on Claude via CLIProxyAPI**: Claude inference uses CPA's Anthropic-compatible API and identified Codex models use native Responses, and with a management key the plugin also reads the Claude credential's five-hour and weekly usage, its **reset cards** (the free resets in Claude Settings > Usage) and model reasoning levels. No extra shim is required. CPA handles OAuth sign-in, token refresh and upstream credential selection.

Other providers' models served by CPA are still discovered and forwarded. Codex quota is a community contribution; Codex protocol, reasoning levels, reset cards and model routing are verified only with an isolated host and mock CPA. Other non-Claude capabilities are unverified. If you need another provider, contributions and forks are welcome; see [Scope, contributing and forks](#scope-contributing-and-forks).

The Claude path has been verified with Magpie 0.1.2790 / 0.1.2826 and CPA 8.0.51. Reset-card display has only been tested with mocks so far.

The plugin bundles the [router-for-me](https://github.com/router-for-me) organization avatar as its shared icon, resized to 128×128 and embedded in metadata so displaying it needs no extra network request.

## Install and sign in

You need a working CPA backend, a business API key, and Magpie with provider plugin support. Magpie prepares Bun; the plugin has no external runtime dependencies.

```sh
magpie plugin add https://github.com/zhdsmy/magpie-cliproxyapi-plugin
magpie plugin login cpa
```

Distributed through GitHub only, with no npm package. For development, use `magpie plugin add /absolute/path/to/magpie-cliproxyapi-plugin` to install a local directory.

After signing in while Magpie is running, run `magpie plugin on <installed package or path>` (for local development, `magpie plugin on /absolute/path/to/magpie-cliproxyapi-plugin`), or restart Magpie, to activate the new account.

| Field | Meaning |
| --- | --- |
| CPA Base URL | Required, e.g. `https://cpa.example.invalid`. A trailing `/v1` is removed. URL userinfo, query strings and fragments are rejected. |
| Business API key | Required password input for the CPA business key, used for model discovery and inference. The plugin trims surrounding whitespace and returns it to Magpie. |
| Management key | Optional password input for quota and Claude / Codex reasoning levels. Inference works without it; the plugin makes no management requests and shows no reasoning levels. |
| Management URL | Optional **complete management endpoint**, e.g. `http://127.0.0.1:8317/v8/management`. Defaults to `<CPA Base URL>/v8/management`. |
| CPA credential | Optional exact CPA credential `name` or `auth_index`. |
| Model quota routing | Disabled by default. Enable only after confirming that no config API keys, openai-compatibility sources or plugins serve the same model IDs. |
| Model filter | Optional comma-separated wildcard rules (`*` matches any characters, `!pattern` excludes, case-insensitive), e.g. `claude-*,gpt-*,!*-legacy` (up to 500 characters, no control characters). Affects discovered models only, stacks with built-in exclusions, and does not alter quota windows. |
| Quota query mode | Defaults to `Auto` (passive signals first with active fallback); optional `Passive only` (uses only CPA passive signals and never sends `/requests/api-call` upstream requests). |
| Check business endpoint | Defaults to `Skip` (no network requests during sign-in); optional `Check now` (runs one `GET <CPA Base URL>/v1/models` probe with the business key, rejects redirects, never touches the management API, and is not saved to metadata). |

The plugin's sign-in prompts collect the business key. Newer Magpie (source checked at v0.1.4139) does not ask for a separate key. Older versions (source checked at v0.1.2738 and v0.1.3431) may ask again; the key collected by the plugin takes precedence.

Business and management keys are used separately but stored together in Magpie's `plugin-auth.json`, with mode 0600. The plugin does not read CPA OAuth files.

The plugin's returned metadata does not contain the business key. Older hosts also copy sign-in answers into `metadata.businessKey` in the same file; newer hosts do not copy password answers.

Models are named `cpa/<CPA model ID>`, such as `cpa/claude-sonnet-4-6`. Upstream IDs are preserved. The plugin forwards Messages, SSE, tool round trips and count_tokens through CPA's Anthropic-compatible API. Discovery reads original IDs from the OpenAI-format list and names from the Anthropic-format list in parallel, regardless of the credential mix. If the name list fails with anything other than 401/403, IDs serve as names. An OpenAI-list failure remains fatal, and 401/403 from either list marks sign-in expired. By default it excludes only cloaking-encoded IDs starting with `claude-fable-5-dd-` (when a management key is configured and an account is confirmed as Claude Pro without Fable, Fable models are also omitted for that account; see [Claude plans and model-scoped windows](#claude-plans-and-model-scoped-windows)). Magpie's model selection and allowlist control actual exposure. Models with `owned_by === "openai"` in the OpenAI-format list whose IDs do not start with `claude-` use CPA `/v1/responses`, with the business key as Bearer. CPA forces `store:false`; Magpie sends the full conversation each time. Other models retain the default Anthropic protocol. When multiple providers register the same ID, CPA takes `owned_by` from the last registration, so it cannot identify all backends for that ID. Check your pool configuration.

When `Model filter` is set, comma-separated wildcard rules apply during model discovery: if any include rule is present, a model ID must match at least one of them, and any matching `!` exclusion rule removes it (exclusions take precedence, case-insensitive, e.g. `claude-*,!*-legacy` or `!*haiku*`). Built-in `claude-fable-5-dd-` prefix exclusion and per-account Fable exclusion still stack on top without replacing each other; filtering does not affect quota windows.

If a custom provider already owns `cpa`, Magpie changes the plugin's **effective ID** to `cpa-plugin`, producing `cpa-plugin/<ID>`. Check `magpie providers`, `magpie models`, or the gateway model catalog. `magpie plugin --json` may still show the self-reported ID `cpa`.

## Management access and quotas

The management key grants **full CPA management access, not read-only quota access**. The plugin sends it only as a Bearer header to the configured management endpoint and rejects redirects. It is never sent to business endpoints or directly to Anthropic / ChatGPT. Use only trusted endpoints and transport.

CPA considers only client addresses `127.0.0.1` and `::1` local. Normally Magpie and CPA must share a network namespace and use loopback. Otherwise, enable CPA `allow-remote` yourself. We recommend restricting sources with a firewall, tunnel or private network. Different Docker containers on one host, private addresses and Tailscale addresses normally count as remote. The plugin does not change these settings. **Exposing management to the public internet is discouraged.**

Quota belongs to the selected upstream **credential account**, rather than a model or the entire CPA credential pool. Adapters are selected by the credential's `provider` field. Both `claude` and `codex` are supported. Claude keeps `5 hours` / `7 days`; Codex names windows by duration, such as `5 hours` / `7 days` / `30 days`. Windows report used percentages, spans and reset times, without monetary values or emails. The management API also supplies model reasoning levels for the Claude / Codex channels; models with non-empty definitions are marked as reasoning and expose those levels. The level request is `GET <management base>/routing/model-definitions/claude` and `GET <management base>/routing/model-definitions/codex`. If a reverse-proxy allowlist fronts the management API, allow both paths or levels will not appear. If the management API is unreachable, returns an error or no management key is configured, model discovery still succeeds without levels. Discovery alone does not imply quota or reasoning-level support.

The following table describes the default with model quota routing disabled.

| Credential selection | Behavior |
| --- | --- |
| Unspecified, no enabled supported credential | An unsupported-quota or no-enabled-credential error; no windows. |
| Unspecified, exactly one enabled supported credential | Automatically selected. Windows participate in routing only if it is the sole enabled credential overall; otherwise they are display-only. |
| Unspecified, several enabled supported credentials | Show every supported credential, all marked `aside`; the same rule applies to pure Claude, pure Codex and mixed pools. |
| Explicit, uniquely matched supported credential | Query that account. With several enabled credentials, all windows are labeled and marked `aside`: **display only, excluded from routing**. |
| Explicit credential whose provider has no adapter | Only an unsupported-quota error. No upstream quota call and no fallback to Claude. |
| Missing, disabled or ambiguous selection | Error; no fallback to another credential. |

The total enabled count includes providers without quota support. Even when only one can be queried, CPA may use a different credential for inference, so a multi-credential pool remains display-only.

### Model quota routing (disabled by default)

Only explicitly choosing Enabled for `Model quota routing` at sign-in saves `metadata.modelRouting: "enabled"`. Enable it only if CPA has no config API keys, openai-compatibility sources or plugins serving the same model IDs. Those sources do not appear in `/credentials`, so the plugin cannot prove they are absent.

When enabled without an explicit credential selection, the plugin reads `GET <management base>/credentials/models?name=<name or ID>` for each enabled supported credential. Membership shares the credential list's 15-second cache and the same limit of two concurrent reads per management scope. A model appearing in exactly one list adds `models: [exclusive IDs]` to that credential's windows without `aside`. Exhaustion affects quota routing only for those models, rather than the whole CPA account. Magpie may still try its sole remaining candidate; a window is not a hard request limit. Shared models, credentials with no exclusive IDs and failed rows remain `aside`. Any failed list, or an unsupported enabled credential, leaves the entire pool `aside`. Management 401/403 still stops the scope. The sole enabled credential and explicit-selection rules stay the same.

Risk: registrations can change between reads; the lists are not an atomic snapshot. Enabling this with unseen sources can misapply a credential's quota to routing. Keep the default disabled to retain the original display rules. A reverse-proxy allowlist must also allow this read-only path; no secret-bearing or write endpoints are needed.

Multi-credential window names are `<window> (<Claude|Codex> <label>)`, sorted by provider and label. Use `label` when present; if empty or containing `@` or control characters, use the first 8 characters of the opaque `auth_index`. Never use `name`, which often contains an email. Explicit selections use the same labels.

At most two credential reads run concurrently for one management endpoint and key, within each call's shared 15-second budget. A failed credential gets a labeled text-only `aside` row while the others remain visible; only total failure returns an overall error. Management 401/403 always stops the whole read. Already-started parallel requests may finish, but queued requests do not start. Reading multiple credentials never shows or combines reset cards; their `plan`s are summarized together: `<plan> x N` when every credential in the pool shares the same provider and plan (such as `Max x 3`, with Codex prefixed like `ChatGPT Plus x 2` so it never reads as Claude's Pro), `Mixed (N)` when plans or providers differ or only some credentials have a known plan (`N` is the number of displayed credentials), and omitted when none has a known plan. Reading just one credential, including an explicit selection in a pool, returns its `resets`, `plan` and `until` regardless of `aside`.

Use `magpie quota --json` to inspect readings. Magpie omits `aside` from report JSON; its absence does not mean multi-credential windows participate in routing.

### Codex quota

Active reads send `GET https://chatgpt.com/backend-api/wham/usage` through CPA's management `api-call`, with `$TOKEN$` as the credential placeholder. When `/credentials` returns `id_token.chatgpt_account_id`, send it as `Chatgpt-Account-Id`; otherwise omit it without guessing the workspace.

Only `rate_limit.primary_window` / `secondary_window` are parsed. Invalid windows are skipped; no valid window is an error. When reading just one credential, an allowlisted plan type is returned in usage `plan`, never in window names. Active reads prefer `reset_at`; when missing, add `reset_after_seconds` to the read time. If both are absent, keep the window without `resetsAt`. Complete, unexpired primary and secondary `x-codex-*` signals observed by CPA within 5 minutes supply the windows without an active usage request. Passive relative resets start at CPA's observation time. Both active and passive paths have only been tested with mocks here.

Reset cards prefer `rate_limit_reset_credits` from usage. When absent, the plugin sends `GET https://chatgpt.com/backend-api/wham/rate-limit-reset-credits` through `api-call`. It only displays `resets`, never calls `consume` and never spends a card. Inventory is cached per credential for 30 minutes. Inventory failures, including 400/403/404, hide cards while keeping windows, with no retry for 30 minutes. Fresh passive windows need only an expired inventory read. The account header follows the usage rule; details add the management center's Accept, OpenAI-Beta and Originator headers. Per-card expiries appear only when their count matches the total. Multi-credential views omit cards.

`additional_rate_limits`, wallet credits and subscription expiry are omitted. Real CPA / ChatGPT remain unverified.

### Claude reset cards

The quota request is `GET https://api.anthropic.com/api/oauth/usage?cedar_ember=1`, sent through CPA's management `api-call`. One response carries both the windows and the `cedar_ember` reset-card inventory, so no request is added. The result uses Magpie's native `resets` field: the account card shows "↺ N resets", with the soonest and per-card expiry on hover. No extra setup is needed.

- The plugin is **read-only**. It never calls `POST /api/organizations/{org}/reset_rate_limits` or CPA's cooldown reset, so it never spends a card. Magpie offers "Use a reset" only for its built-in Codex accounts; a plugin account's cards are display-only. Spend them from the Claude quota card in the CPA management center.
- The count is the sum of each grant's `resets_left`, skipping expired grants. `type` `session` / `weekly` is shown as a five-hour / weekly reset. Grants that cannot be used now (`eligible: false`, paused, or requiring a hit limit) still count as held; the CPA management center decides whether one can be spent.
- As in the CPA management center, one malformed grant hides the whole block, so a partial list is never shown as the full count. Windows are unaffected. Grant IDs and labels are not returned to the host.
- If upstream answers the query with 400/403, the plain usage request is read once instead, showing windows only. For the next 24 hours that credential sends the plain request directly instead of paying two requests each time. Other statuses are not retried.
- Eligibility is decided by Anthropic and may depend on the request UA (fixed `claude-cli/2.1.321`); Anthropic changes may require a plugin update.

### Claude plans and model-scoped windows

- **Plan**: once a day per credential the plugin reads `GET https://api.anthropic.com/api/oauth/profile` through `api-call` (up to 3 seconds each, within the 15-second read budget), takes only `organization_type` and `rate_limit_tier`, and returns usage `plan`: `claude_pro` is `Pro`; `claude_max` is `Ultra` when the tier contains `20x`, otherwise `Max` (the current names of the former Max 20x / 5x); `claude_team` / `claude_enterprise` are `Team` / `Enterprise`; other values give no plan, and raw strings are never passed on. Names, emails and IDs in the profile are neither kept nor returned. A 401/403/404 profile response keeps any previously cached plan and is not asked again for 24 hours; other failures also keep the last plan and retry on the next active read after 30 minutes (or a longer `Retry-After`, up to 24 hours), without waking a passive-only credential that has no extra windows early; a profile failure never affects that credential's quota windows. A future `claude_code_trial_ends_at` is returned as `until`. In `Auto` mode, when `profile` does not yield a plan, the plugin falls back to CPA ≥ v8.1.12's top-level `organization_type` and `rate_limit_tier` fields in `/credentials` for display (using the same mapping, updated from the current credential list without changing profile scheduling, trial `until`, or per-account Fable filtering).
- **Model-scoped weekly windows**: `weekly_scoped` entries in usage `limits` are written as Magpie's built-in Claude writes them, such as `7 days · Fable` with `model: "fable"` (`Fable 5.1` gives `fable-5-1`). Magpie counts only models whose ID contains that word against the window, and a used-up window stops only those models.
- **Pro accounts without Fable (text-only display + per-account model filtering)**: Fable is granted per account (Max has it, Pro now and then), and an account that has it carries Fable's own week in `limits`. Only when the profile confirmed `Pro`, `limits` has a `session` or `weekly_all` entry, and no raw `weekly_scoped` entry mentions Fable does the plugin emit a text-only `aside` window `{ name: "7 days · Fable", display: "Not in plan", aside: true }` (with no `used`, `span`, or `model`; in multi-credential pools it never receives `models`, even with model quota routing enabled). Magpie treats it as a display-only text window: shown on the account card, excluded from routing, and excluded from Magpie's summary row.
- **Per-account Fable routing avoidance**: when `provider.models` discovers any model ID containing `fable` and a management key is configured, it reuses the same shared, single-flight, cached and backoff-aware usage/profile read (waiting at most 5 seconds and failing open on timeout or any error, so model discovery is never blocked or failed by quota reads). Fable model IDs are omitted for that account only when every enabled credential on that CPA is covered by the selection and confirmed as Claude `Pro` without Fable; any read failure, timeout, unknown plan, missing `limits`, mixed credentials (such as Pro + Max, Pro + Codex, an unsupported sibling, or an explicit single-credential selection inside a multi-credential CPA), or absent management key keeps Fable models intact. Magpie uses each account's returned model list to filter eligible accounts during routing, avoiding Pro accounts without Fable whenever another account serves it. Per Magpie 0.1.4924 code inspection, Magpie refreshes plugin model lists about 60 seconds after gateway startup and every 1 hour thereafter (retrying after 5 minutes on error), as well as on plugin enable/reload, account changes, manual model-list refresh, or a cold-cache first usage/inference lookup; once a Pro account gains Fable, it recovers after the next active reading and model-list refresh.
- **Summary row and single-account plans**: per Magpie 0.1.4924 code inspection, the summary row averages percentage-only windows across **at least 2 accounts on the same plan** and skips text-only windows. Therefore, when only 1 account has a given plan (e.g., 1 Max alongside 2 Pro accounts), the summary row aggregates only the two Pro accounts' `5 hours` / `7 days` windows (no longer showing `7 days · Fable · Pro` at 0%), while the lone Max account is omitted from the summary row by Magpie's native design and shown on its own card below.
- **Extra usage**: while `extra_usage.is_enabled` is true, a display-only `Usage credits` window is added; it never affects routing.
- CPA's passive signals carry only the 5-hour and 7-day windows; while they are used, the other windows above (including the text-only `"Not in plan"` row) keep the last active reading (dropping any whose reset time has passed) and still refresh every 30 minutes even when `cedar_ember` is refused, lagging by at most 30 minutes.
- **Verification scope**: profile reads and the Pro / Max mapping were checked read-only against a real CPA; Magpie's summary-row aggregation rules, text-only window skipping, per-account model-list routing filter, and model-list refresh timing are inferred from Magpie 0.1.4924 code and have not yet been verified end-to-end in a live Magpie GUI / real CPA with this plugin change; the Ultra tier value and "a Pro account with Fable carries a Fable week in `limits`" are not yet observed; everything else is covered by mock tests.

### Fewer Anthropic requests

Anthropic rate-limits `oauth/usage` hard. The plugin keeps requests down as follows:

- **Cached and shared per upstream credential.** Readings are cached for 300 seconds per CPA credential (`auth_index`). Magpie accounts that select the same credential (left blank, by name or by `auth_index`) share one reading, one in-flight request and one backoff. Accounts on the same CPA that refresh together share one `/credentials` list for 15 seconds.
- **CPA's own data first.** CPA records the `anthropic-ratelimit-unified-*` headers of each real inference response in the credential's `quota.signals`, which the `/credentials` list the plugin already reads returns. When that record is at most 5 minutes old and has complete, unexpired `5h` and `7d` utilization and reset values, the plugin shows the windows from it without asking Anthropic. The reset-card inventory is then re-read only every 30 minutes, and cards that expire in between are dropped at display time; after a card is spent in the CPA management center, the count can lag by up to 30 minutes. Even without reset cards or extra windows, the daily profile expiry still triggers one active read. A CPA version without this field, or a credential with no recent inference, is read as before. This path follows the CPA source and is so far covered by mock tests only.
- **Idle backoff and staggered refreshes.** In `Auto` mode (for both Claude and Codex), when a credential's CPA `/credentials` request counters (`success + failed`) have not changed since the last active read, no window has passed its reset time, and neither the daily profile nor the 30-minute extra-window/reset-card refresh is due, the plugin reuses the last reading for up to 30 minutes instead of querying upstream every 5 minutes. Each credential's 30-minute idle-reuse and inventory/extra-window refresh interval is deterministically staggered between 27 and 30 minutes from its management scope and `auth_index` so multiple accounts do not refresh at the same second. Any counter change (including reset after a CPA restart) or missing counters on older CPA versions falls back to the normal refresh path. The trade-off is that usage outside CPA (such as using Claude Code or claude.ai directly) can lag by up to 30 minutes while the credential is idle on CPA.
- **Upstream rate limits respected.** An inner 429 with `Retry-After` waits that long; repeated failures back off from 300 seconds, doubling up to one hour. No Anthropic request is sent during backoff; recent CPA records still supply the windows.
- **Sign-in recovery and aligned rechecks.** In `Auto` mode (for both Claude and Codex), when CPA flags a credential as requiring sign-in (`requires_sign_in: true`) and its `access_token_expires_at` is expired (missing, unparseable, or not in the future), the plugin stops sending upstream `/requests/api-call` quota requests and does not accumulate backoff, polling only the local CPA `/credentials` list every 60 seconds; once signed in again in CPA, the card recovers in about 1 minute (other healthy credentials in a multi-credential pool stay on their normal cache or idle reuse without extra upstream calls). During an upstream 401 backoff, if CPA reports that the credential has changed (`requires_sign_in`, `adopted_at`, or `access_token_expires_at` changed), the plugin immediately clears the 401 backoff and performs an upstream read; backoff for 429 rate limits, 5xx, network/timeout, and other errors is unchanged. In addition, quota cards align their recheck time to the credential's upstream backoff expiry instead of waiting up to an extra 5 minutes (non-upstream failures such as credential-list errors and temporary management errors still keep their fixed 300-second backoff).
- **Passive-only mode (`Passive only`).** When `Quota query mode` is set to `Passive only` at sign-in, the plugin sends zero `/requests/api-call` upstream requests from quota reads, Fable checks, or model discovery; CPA's own management endpoints (`/credentials`, `/credentials/models`, `/routing/model-definitions/*`) continue as usual. Only recent passive signal windows already present on CPA credentials are shown (along with Codex's passive `x-codex-plan-type` header when present, and the Claude plan when CPA ≥ v8.1.12 includes `organization_type` / `rate_limit_tier` in `/credentials`—existing credentials need one refresh after upgrading CPA before those fields appear). Upstream-only details—trial `until`, model-scoped weekly windows, `Usage credits`, reset cards, Fable `"Not in plan"`, and the Claude plan when CPA does not provide those fields—remain omitted, and per-account Fable filtering always allows Fable models through. Credentials without recent passive signals follow existing error or unavailable-row behavior and never substitute `0%`; switching modes on re-login never reuses cached readings from the other mode.

## Authentication failures and recovery

CPA bans a source IP for 30 minutes after five management authentication failures, including loopback. After management HTTP 401/403 (including the reasoning-level read during model discovery), the plugin stops automatic requests for that endpoint and key. Changing only the credential selection does not unblock it. Quota errors do not invalidate business inference or the account's sign-in state.

Fix the management key and remote access settings first. Then sign in with a different management key or endpoint, or restart the Magpie plugin host after fixing the configuration. **Fixing CPA settings and signing in again with the same key and endpoint does not clear the running process's blocked state.** The state lives only in the plugin process; a new CLI process or restart can try again, so avoid repeatedly starting queries with a bad key.

Temporary management failures back off for 300 seconds; upstream backoff is described above. Successful readings are cached for 300 seconds and concurrent calls share one read. The plugin reuses readings for at most 900 seconds and never substitutes zero for missing or erroneous quota. The complete management read has a 15-second deadline.

## Host behavior and limits

- The plugin adds no inference retries. Magpie retries ordinary 429 responses on the same CPA account: about **8 attempts over 37 seconds** in isolated testing. Behavior depends on the host version and response.
- Magpie 0.1.2738 sends business User-Agent `magpie/0.1.2738` to CPA. The host treats the plugin as an account: the official `magpie provider set cpa user-agent=agent` command is rejected and the GUI does not offer the option. No client UA forwarding method is verified for this version. CPA treats it as a non-Claude-Code client and may rewrite requests according to the credential's cloak configuration. If pass-through behavior is required, explicitly configure and verify the credential's cloak mode using CPA documentation. The plugin neither changes it automatically nor spoofs the Claude CLI UA.
- The Claude OAuth usage request inside management api-call uses fixed UA `claude-cli/2.1.321 (external, cli)` and a beta header. Anthropic changes may require a plugin update.
- Magpie caches quota cards for about one minute. Repeated immediate reads may not call the plugin; the GUI card refresh button forces a new read.
- Magpie saves good readings to disk and may show them again during temporary errors, labeled `asOf`, including after a restart. **The plugin's 900-second limit does not bound host retention.** Check the reading time.
- Quota adapters support Claude and Codex. Claude exposes `weekly_scoped` model windows from `limits` (legacy `seven_day_opus`/`seven_day_sonnet` fields are not parsed), and one credential's quota is not treated as pool quota by default.
- Tools, thinking, prompt caching and token counting for non-Claude models depend on CPA's conversion and the actual backend. Verify them yourself; successful discovery does not validate these capabilities.
- There is no OAuth sign-in, token refresh, model rewriting or custom failover. Same-model count_tokens failover and recovery depend on the host and have not been accepted.
- In Magpie 0.1.2790, plugin accounts did not produce `last` / `lastServedAt` in quota reports. External tools should not use these fields to identify the current account.

## Change settings and uninstall

Run `magpie plugin login cpa` again to change addresses or keys. Magpie identifies accounts by `cpa@host:port`: only one account is kept per host:port, even for different URL paths. Signing in again replaces it.

These commands were checked against the Magpie 0.1.2738 CLI:

```sh
magpie plugin logout cpa       # Forget the plugin sign-in
magpie plugin                 # Find the installed plugin name
magpie plugin rm '<installed-plugin-name>'
```

Update clients and model groups that use `cpa/` or `cpa-plugin/` before removal. Signing out or removing the plugin does not revoke keys at CPA.

## Scope, contributing and forks

The maintainer primarily uses and verifies Claude via CLIProxyAPI. Codex quota is a community contribution, and Codex extensions are covered only by isolated-host and mock-CPA tests here; other provider features still depend on community contributions. Issues and pull requests are welcome, and so are forks that take the plugin in another direction under the MIT license.

Pull requests should keep the plugin's rules:

- No runtime dependencies. The management key goes only to the management endpoint; no emails or ChatGPT account IDs are returned to the host; display labels follow the rules above.
- No added retries, sign-in or OAuth refresh. Missing or invalid readings are errors, never zero.
- Cover new behavior with mock tests using fictional keys and responses (`npm test`), and state what was verified against a real CPA.

To add a quota adapter for another provider:

1. Add an entry to `usageAdapters` in `src/usage.ts`, keyed by the exact `files[].provider` value from CPA `/credentials`.
2. Implement `read(apiCall, credential, { now, memo })`. `memo` is an object kept per credential for long-lived upstream state. Each `apiCall({ method, url, header })` sends one inner request through CPA's management api-call; use `$TOKEN$` for the upstream credential, which CPA substitutes. The shared flow adds `auth_index`, and non-200 inner statuses throw.
3. Return `{ windows, resets?, plan?, until? }` in Magpie's usage shape, e.g. `{ name: "5 hours", used: 25, span: 18000, resetsAt: "2026-11-04T00:00:00.000Z" }`, where `used` is the percentage used and `span` is in seconds. Throw when no valid reading exists. Optionally implement `passive(credential, now)`, which derives `{ windows, observedAt }` from credential data CPA already returned, without an upstream request, and returns `undefined` when no reliable data exists. Adapters without reset inventories can return `inventory: false` so complete passive signals skip the active read. Adapters may also implement `plan(credential)` to derive a display-only fallback plan from the live `/credentials` entry (never cached in upstream readings; shown with passive signals in `Passive only`, and used in `Auto` only when upstream/profile returns no plan).
4. Shared management authentication, the 15-second budget, size limits, rejection blocking, per-credential shared caching, single-flight reads, backoff and multi-credential `aside` labels apply automatically.

An unspecified selection reads all enabled supported credentials. A new adapter adds windows to mixed pools. With model quota routing disabled, only a sole enabled credential participates in routing; see above for the enabled behavior.

## Development and acknowledgment

The source is TypeScript (`index.ts` entry point and modules under `src/`), using erasable syntax only with no build step: Magpie runs it directly with Bun, and local tests run directly on Node >= 22.18 (native type stripping) or Bun without installing dependencies.

```sh
npm test                  # Run the full suite on Node >= 22.18
npm run test:bun          # Run the full suite under Bun
npm run test:clock        # Node regression with clock shifted +400 days (override via CLOCK_SHIFT_DAYS)
npm run test:bun:clock    # Bun regression with clock shifted +400 days
npm ci && npm run typecheck  # Install devDependencies (typescript / @types/node) for type checking only
```

Tests use fictional keys and local mocks; no real account is required, and runtime dependencies remain zero. Isolated official-host integration is separate evidence and does not replace real CPA acceptance.

Before releasing, verify that the User-Agent strings match the defaults in the latest CPA release.

The MIT project [sub2api-magpie-plugin](https://github.com/FischelChern/sub2api-magpie-plugin) informed the Magpie integration approach. This plugin's runtime was implemented independently without copying its code. See [LICENSE](LICENSE) for the MIT license.
