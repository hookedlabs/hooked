# Extensions

An extension is a feature of hooked that lives in a folder of its own and can be switched off as a
whole in Settings → Extensions. Switched off, it is gone from the navigation (web, desktop,
Android), its background work stops, its API answers 404 `extension_off`, and new sessions no
longer get its agent tools.

An extension following the full contract is **loaded at runtime**: installing, updating or removing
one needs no rebuild and no restart, so no driven session is cut.

| Extension | Folder | Kind | What it brings |
|---|---|---|---|
| Stats | `extensions/stats` | full contract | The Stats page (cost, sessions, tokens by day, model, project; account limits) |
| Memory | `extensions/memory` | full contract | The Memory page (Claude Code's per-project memories) |
| Skills | `extensions/skills` | full contract | The Skills page (every skill the agents can load) |
| Prompts | `extensions/prompts` | full contract | The Prompts page (the library the New session page offers) |
| Cron | `extensions/cron` | full contract | Scheduled sessions: a prompt launched on a five-field cron schedule |
| Trace | `extensions/trace` | full contract | The Trace lens of a session (tool calls as a timed waterfall) |
| Panels | `extensions/panels` | full contract | `show_panel`: JavaScript panels in the desktop app (while the `showPanels` flag is on) |
| Auto-tags | `extensions/auto-tags` | full contract | Tags new sessions from their content; Suggest in Edit tags |
| 5-hour window | `extensions/warmup` | full contract | Opens Claude's 5 h window before you start, keeps one open: tick, settings section |
| Auto-pull | `extensions/auto-pull` | full contract | Fast-forwards the main checkouts every 10 min: loop, settings section |
| Worktree cleanup | `extensions/worktree-cleanup` | full contract | Removes hooked's worktrees once archived or idle: loop, settings section |
| Side quests | `extensions/side-quests` | full contract | `suggest_session`: an off-task finding offered as a session to start, above the composer (off by default) |
| Learning | `extensions/learning` | full contract | Driven sessions review themselves into a skill library of hooked's own (off by default) |
| Hide tests | `extensions/hide-tests` | full contract | A Hide tests button in the Review lens's toolbar |
| Client builds | `extensions/client-builds` | full contract | Builds the desktop app from the service's checkout on demand and serves it: `/api/client-builds`, the desktop app's Builds → This service (off by default) |
| OIDC sign-in | `extensions/oidc` | full contract | A "Sign in with …" button on the browser's sign-in screen, through an OpenID Connect provider such as Dex (off by default) |

Everything else is the core: see "What stays in the core" below. Each extension's README holds its
own rules and traps.

In their own repositories, installed from the store: incident.io
(hookedlabs/hooked-ext-incident-io), the PR approval gate (hookedlabs/hooked-ext-pr-gate: the
`request_pr_approval` tool and its instructions; the wait stays in the core, below) and Universal
Artifacts (hookedlabs/hooked-ext-universal-artifacts; its session lens is native code of the
desktop app, shown while the extension with that id is on), Artifacts
(hookedlabs/hooked-ext-artifacts; its session lens is native code of the desktop app too) and Grafana views
(hookedlabs/hooked-ext-grafana; its floating window and View chips are native code of the apps).
Desk panel (hookedlabs/hooked-ext-desk-panel) pushes the agents' state to hooked panel tablets.
PDF (hookedlabs/hooked-ext-pdf) is a web lens (below): the desktop app draws it from the
extension's routes, with no code of its own.
Digest (hookedlabs/hooked-ext-digest), GitHub (hookedlabs/hooked-ext-github) and Flows
(hookedlabs/hooked-ext-flows) keep their native pages and settings sections in the desktop and
Android apps, shown while the extension with that id is on; `/api/pr-watch` still forwards to
GitHub's route (below). Show your work (hookedlabs/hooked-ext-show-work) brings the `show_*` tools,
at their historical place; the media cards of their calls stay core (`toolShowWork`, the
`/api/user-file` allowlist), so a conversation keeps them whatever is installed. Remote control
(hookedlabs/hooked-ext-remote-control) runs the `claude remote-control` daemons; the core still hides
their sessions (`HOOKED_RC`). Machines (hookedlabs/hooked-ext-hub) and Node
(hookedlabs/hooked-ext-node) fill the multi-machine plumbing that stays in the core (below); the
node side's enrolment, `mise run hub-join`, is hooked's own (`scripts/hub/`), so a machine joins
before the extension is installed. The container image bakes both in at a release (`Dockerfile`),
for a hub in Kubernetes and the Eclipse Che workspaces it creates. Show your work and Remote control
were on by default when bundled: installed, they still are.
Browser (hookedlabs/hooked-ext-browser) gives agents the `browser_*` tools. Its session lens is a
native web view of the macOS desktop app (`desktop/src/browser.rs`, `desktop/src/webview.rs`): the
extension sends each step as a `browserCommand` event on `/api/stream` (`{ id, session, op, url?,
js? }`, `op` one of navigate, info, eval, back, reload, screenshot), and the app answers at
`POST /api/browser/result`. Each session has its own view, closed once the session is archived.
Only a macOS app with the extension on answers.

## Where they live

| Root | What | Wins on a duplicate id |
|---|---|---|
| `<checkout>/extensions/<id>/` | bundled, versioned with hooked | yes |
| `$HOOKED_EXTENSIONS_DIR/<id>/` (default `~/.claude/hooked/extensions/<id>/`) | installed from git, by the service or the launcher | no, listed as rejected |

Folders starting with `.` or ending in `.next` / `.prev` are ignored (the staging of an install).

| Data | Where |
|---|---|
| On/off switch | `settings.json` → `extensions` (`{ id: bool }`, missing = the manifest's `default`) |
| Settings (keys of its `settings.json`) | hooked's `settings.json`, at the keys it declares |
| Extension data | `ctx.dataDir` = `~/.claude/hooked/extension-data/<id>/` |
| Loaded copies | `~/.claude/hooked/extension-cache/<id>/` |

## The contract (`api: 1`)

```text
<id>/
  extension.json     id (= folder), label, version, api, description, icon, default,
                     page { key, order, tint, defaultNav }, desktop { view },
                     requiresCapability, toolsWhen, contributes { sessionMenu: [...],
                     settingsSection: { title, order, requiresCapability }, lens: { key, label, icon, kbd, items },
                     window: {}, toolChip: [...], codeBlock: [...], reviewFilter: [...],
                     tags: [...] }
  README.md          rules and traps of the extension
  settings.json      the keys it adds to hooked's settings: { "<key>": { type, default, … } }
  server/index.js    export default { start(ctx), stop(), applySettings(values), available(), on: { … },
                     afterResume(ctx), instructions(settings), suggestTags(sessionId), plugins(ctx) }
  api.js             export default (ctx) => ({ '<rest>': { GET?, POST?, … } })   → /api/<id>/<rest>
                     a key ending in `/*` is a prefix route: handler(request, ctx, { path })
  lib/               pure code shared by the server files and the tests
  tools.cjs          module.exports = (h) => ({ tools: [{ name, description, inputSchema, run, after? }] })
  test/              vitest files (vitest picks up extensions/*/test/**/*.test.mjs)
```

- **No web UI.** The apps render an extension's page natively or from its declarative view
  (`desktop.view`, below); the other UI slots are manifest data (below). A `ui/` folder (Svelte
  pages compiled at runtime, from before the web dashboard became the desktop app's web build) is
  ignored: neither checked nor loaded, so an extension that still ships one loads without it.
- **Imports.** Server code, `api.js` and `tools.cjs` import only `node:*` built-ins and files of the
  folder. Everything from the core comes through `ctx` (`server/ext/context.js`) on the server and
  through `h` in `tools.cjs`. A folder that breaks a rule is rejected with its error, never loaded.
  This check guards the contract against an accidental import; it is not isolation: server code
  has `node:*`, so it can read and run anything.
- **`api`** is the version of this contract. An extension whose `api` differs from hooked's
  `EXTENSION_API` is rejected. Adding to the contract keeps the number; renaming, removing or
  changing a signature bumps it and fixes the bundled extensions in the same PR.
  `test/extensions.test.mjs` pins the names of `ctx`.
- **`page.key`** must not be a core page (`src/lib/nav.js`, plus `settings`, `session`, `new`,
  `api`…) nor the page of an extension already loaded. Tool names follow the same rule: a
  tool named like a core tool or another extension's gets the extension rejected. `order` places the tab among the core pages (Sessions 10) and the other extensions (Stats 20, Digest 30,
  Memory 40, GitHub 50, Skills 70, Cron 80, Flows 90, Prompts 100, Machines 110), `tint` colours
  it when active. `defaultNav: true` puts the tab in the navigation of a fresh install (`navTabs`
  unset; Stats and Memory, plus Digest and GitHub once installed), so the core's defaults name no
  extension page.
- **`stop()` undoes `start()`.** The registry drops routes and listeners itself; timers, watchers and
  child processes are the extension's job. A hot update runs the new version right after.
- **Core events** (`on`): `session:start`, `turn:end`, `session:end`, `session:archived`,
  `settings:changed`. Called later, never awaited, with ids only; a listener that throws only logs.
  `turn:end` carries `{ sessionId, project, usage, engine, toolIters, waiting, isError, ephemeral,
  closing, compact, noop }` (`compact`: hooked's own `/compact`, not a turn of the user's; `noop`:
  a pi session settled after an extension command, with no model turn).
  Session events cover sessions driven by hooked. On a non-Claude engine, `session:end` comes from a
  kill or restart by hooked, not from the agent exiting on its own.
- **`requiresCapability: '<capability>'`**: the extension needs a provider capability
  (`docs/providers.md`), e.g. `'account'` for the Claude account (Memory, the 5-hour window, Remote
  control): its page and settings section have no use where no enabled provider has it (a pi-only
  install). `settingsSection.requiresCapability` concerns the section only. `claudeAccount: true`,
  the older spelling, still reads as `'account'`; `GET /api/extensions` sends `requiresCapability`.
- **UI slots** (`contributes.settingsSection`, `lens`, `window`, `toolChip`, `codeBlock`,
  `reviewFilter`): manifest data, validated at load and listed as is by `GET /api/extensions`,
  which the apps may read. No file goes with them, and the server applies none of them: the apps
  draw the bundled features natively (Trace's lens, Grafana's window, the settings sections of the
  extensions that have one), each hidden while its extension is off (`extension_on`). Review
  filters are the generic one: the desktop app applies those of every active extension.
  - **Settings section** (`{ title, order, requiresCapability }`): a card of Settings for what the
    automatic form cannot render (below), placed by `order` (Auto-tags 5, Show your work 6, Remote
    control 10, Digest 20, 5-hour window 30, PR approval gate 40, GitHub 45, Worktree cleanup 50,
    Auto-pull 60, Panels 70).
  - **Session lens** (`{ key, label, icon, kbd, items }`): a tab of the session workspace after the core's
    Converse (1), Review (3) and MCP (4). `key` and `kbd` (a digit 2-9) may not be a core lens's.
    Trace is one. Without `items`, the apps draw it natively (Trace; the Artifacts, Universal
    Artifacts and Browser lenses, keyed by their extension's id). A digit the desktop app gives one
    of those (Trace 5, Artifacts 6, Universal Artifacts 7, Browser 8) opens it while its extension
    is on, and an extension's web lens claiming the same digit only otherwise.
  - **Web lens** (a lens with `items`, a route of the extension): the desktop app draws it with no
    code of its own. It asks `GET /api/<id>/<items>?id=<session>` each time the session moves, which
    answers `{ items: [{ id, name, detail?, url }] }`, oldest first, and shows the tab once the list
    is not empty. An item that appears while the session is open opens the tab; a menu picks among
    several. The macOS app lays the item's page over the lens's body in a native web view; elsewhere
    (the web build, Windows, Linux) it offers the browser. `url` is a path on the service
    (`/api/<id>/…`, resolved against the service the session runs on) or an absolute `http(s)` URL.
    The page is a top-level page of hooked's origin: it can call hooked's API as the user, so it
    must never run what an agent wrote (serve it with a strict CSP, as PDF's viewer does). `icon`
    names one of the app's icons (`icon_named` in `desktop/src/extensions.rs`). PDF
    (hookedlabs/hooked-ext-pdf) is one.
  - **Window** (`{ title }`): one floating window, opened with `props` by a tool chip, a code block,
    or the server: `ctx.openWindow(props, { session })` sends the `extensionWindow` event on the
    live stream, and `session` lets a client in incognito skip a window about a session it hides.
  - **Tool chip** (`[{ match, label, icon, title, needsResult }]`, needs `window`): a button on the
    chip of a tool call whose name matches the regular expression `match`, which opens the window
    with `{ session, agent, id, name }`. `needsResult`: only once the call has a result.
  - **Code block** (`[{ lang, label, icon, title, needsMeta, disabledTitle }]`, needs `window`): a
    button on a fenced block whose language matches `lang`, which opens the window with
    `{ lang, meta, code }`. `needsMeta`: a key of the info-string without which it is disabled.
  - **Review filter** (`[{ id, label, title, match }]`): a toggle in the Review lens's toolbar that
    takes the changed files whose path matches `match` (a regular expression, or a list of them:
    any one hides) out of the diff, tested on the path inside the session's project. The desktop
    app (native and web build) draws it, with the number of files it matches, only when the diff
    has some (`desktop/src/review_filter.rs`); Android does not read it. The patterns run in Rust's
    `regex-lite`, so lookaround and backreferences are refused at load. Hide tests is one.
- **Tool place** (`after` on a tool of `tools.cjs`: a tool name, or a list, the first offered wins):
  the tool is served right after that tool, inside the core list, instead of after it. It is how
  a tool that left the core keeps its place, and the prompt prefix its bytes (`mergeTools`,
  `mcp/extensionTools.cjs`; same for MCP and pi). `after` is never served.
- **`toolsWhen`** (manifest): a key of hooked's settings (dotted path) that must be `true` at
  launch for the tools to be offered (`showWork`, `featureFlags.showPanels`).
- **Instructions** (lifecycle `instructions(settings)` → text or nothing): appended to the MCP
  server's instructions for the sessions launched afterwards, by id (`HOOKED_EXTENSION_INSTRUCTIONS`).
  Part of the prompt prefix: the PR approval gate's text is byte-identical to the core's before.
- **`afterResume(ctx)`** (lifecycle): runs once the boot resumed the driven sessions (or, in a bare
  `npm run live`, once the extensions loaded), and at the start of an extension switched on later:
  where work that needs the sessions back is adopted (Flows' runs).
- **`plugins(ctx)`** (lifecycle → `[{ type: 'local', path }]`): Claude Code plugins every driven
  Claude session loads, decided at its launch like the tools (Learning's library). A pi session
  loads the plugin's `skills/` folder through `--skill`, also decided at launch.
- **Tags** (`contributes.tags`): status tags the extension owns (GitHub's `pr-approved`…); tag
  suggestions leave them out (`ctx.reservedTags()`, with the core's `incognito`).
- **`suggestTags(sessionId)`** (lifecycle): the core's Suggest (`POST /api/tags { suggest }`) asks
  the first active extension that has it; without one it answers `extension_off`.
- **Session menu actions** (`contributes.sessionMenu`, `when`: `any`, `driven` or `live`): a click
  posts `{ sessionId }` to `/api/<id>/<post>`; the answer may carry `flash`, `error` or `open`
  (`{ session }` or `{ page, rest }`).
- **Desktop page** (`desktop.view`): `GET /api/<id>/<view>?path=` returns a view tree that the app
  renders natively (`desktop/src/extview.rs`). Nodes: `column` (`refresh`; `wide` on the root lifts
  the page's 1000 pt width cap), `row`, `section`, `text`, `badge`, `empty`, `list`, `board`
  (`columns: [{ key, label, tone }]`, `lanes: [{ key, title, subtitle, badges, action, cards }]`,
  each card `{ key, column, title, subtitle, text, badges, actions }`: a kanban of equal columns,
  each listing the lanes that have a card in it, under the lane's title; the title runs `action`
  when clicked), `form` (fields `text`, `textarea`, `number`, `bool`, `select`, optional `preview`
  route), `button`. Actions: `{ post, body, confirm }`, `{ view }`, `{ open: { session } }`,
  `{ open: { url } }`. A `post` answers `{ flash, error, errors, view }` (`view`: the path to show
  next). An unknown node renders as a notice.
- **Selectable list**: a `list` with `select: { id, hint?, actions }` gets a checkbox per item, a
  "select all" box and a bar with `actions` (buttons). A button of the bar posts its body plus
  `selected`, the keys of the picked items in the order they were picked. A bar button with
  `min: n` stays off until n items are picked (1 by default). An item with `selectable: false`
  has no checkbox. Items that leave the list leave the selection, and a successful post clears it.
- **Sign-in methods** (`ctx.registerLoginMethod({ label, start, finish })`, from `start()` while
  the extension runs; `server/loginMethods.js`): a button on the browser's sign-in screen, under
  the password, at most one per extension, under its id. The core owns everything that decides who
  gets in: the routes `/api/auth/external/<id>/start` and `/callback` (open without a principal in
  `login` mode, whatever the id: for a method that is not registered they send the browser back to
  the sign-in screen), a single-use `state` bound to the browser (`hooked_login_tx`, SameSite=Lax,
  10 minutes), an attempt limit of their own (10 refusals per client per 15 minutes, counted only
  after a valid transaction, apart from the password's both ways, so that a page firing forged
  callbacks cannot lock the password out), and the session cookie. `start({ state, callbackPath, request })` answers `{ url, data }`: where to send
  the browser (the URL carries `state`), and what to hand back to `finish({ params, data, request })`,
  which answers `{ ok: true }` or `{ ok: false, reason: 'denied' | 'failed' }`. The extension never
  creates a session. The method goes when the extension stops (the registry drops it on
  deactivate, whatever `stop()` does), and a sign-in that comes back after that lands on the
  sign-in screen as `unavailable`. The
  screen reads `GET /api/auth/methods` (public: ids and labels only) and shows a refusal from the
  word in `/?signin_error=`. OIDC is one.
  The native apps use the same two routes with `?app=1[&name=<device>]` on `start`, opened in a
  system browser they own: there is no session to leave in a browser they throw away, so a
  successful sign-in ends on a pairing link (`hooked://connect?host=…&code=ABCD-EFGH`) that the app
  redeems for a device token with `POST /api/auth/pair`, and a refused one on
  `hooked://connect?error=<word>`. The extension sees no difference, and the provider needs no
  second redirect URI: the callback is the same. Whether a sign-in is an app's is remembered in the
  transaction, never read from the callback.
- **Badge and notifications.** `ctx.setBadge({ count })` shows a count next to the extension's page
  in the navigation (and on the More menu when the page sits there); `{ count: 0 }` or `null` hides
  it, and a stop clears it. `GET /api/extensions` lists it as `badge`. `ctx.notify({ key, title,
  body, open })` sends a system notification to the apps that have notifications on: a click opens
  `open`, which is `{ view }` (a path of the extension's page, the page itself by default),
  `{ session }` or `{ url }` (http or https). A notification replaces an earlier one with the same
  `key`. Both are meant for background work in `start()`: a poll that finds something new.

## Settings (`settings.json`)

An extension that adds settings declares them in its folder's `settings.json`: each key with its
default and its validation. The core reads the `settings.json` of every loaded extension
(`server/settingsSchema.js`, registered by `server/extensions.js` into `server/settings.js`) and
builds hooked's defaults and validation from those of the extensions **switched on**. Nothing in
the core's settings code names an extension.

```json
{
  "digest": {
    "type": "object",
    "properties": {
      "auto": { "type": "bool", "default": true },
      "hour": { "type": "integer", "min": 0, "max": 23, "default": 7 },
      "model": { "type": "string", "format": "model", "allowEmpty": true, "default": "" }
    }
  }
}
```

- **Keys.** `name`, or `parent.name` inside an object: the core's (`worktrees.cleanup`,
  `featureFlags.showPanels`: they stay where they always were on disk) or the extension's own (the
  fixture `hello` stores `hello.loud` and `hello.name` under `hello`; name a new extension's keys
  after its id). A key of the core, inside a core map (`providers`, `extensions`, `modules`), or
  overlapping another extension's gets the extension rejected, like a page or a tool name.
- **Types** (a value that does not pass becomes the default; an invalid list item is dropped):
  - `bool`: anything is read as true or false (`!!v`); missing → `default`. `strict`: only a
    boolean, anything else → `default`.
  - `integer`, `number`: `min`, `max` (outside → `default`), `clampMax` (above → lowered to it).
  - `string`: `trim` (stored trimmed), `notBlank`, `pattern` (a regular expression), `format`
    (`model`: a `--model` argument, `isValidModelArg`), `allowEmpty` (`''` passes the pattern and
    format), `maxLength` (truncated).
  - `select`: `options`, a list of values or `{ value, label }`.
  - `list`: `items` (an entry), `dedupe`, `sort`, `maxItems` (truncated), `nonEmpty` (empty →
    `default`). Not a list → `default`.
  - `tuple`: `items` (one entry per position, extra elements dropped), `increasing`.
  - `object`: `properties` (entries; their defaults make the object's). A property marked
    `required` makes the whole object invalid when it fails: a list drops such an item
    (`promptLibrary`).
  - A top-level entry needs a `default` (an object's comes from its properties) that passes its own rules.
- **Automatic form.** An entry with a `label` (types `bool`, `integer`, `number`, `string`, `select`,
  `list` of strings; plus `placeholder`, `hint`) is rendered by the extension's detail view (Extensions page) in the desktop
  app (native and web builds), which checks it strictly (`must be true or false`…) before saving it. Anything else
  is edited by a settings section of the apps, through `POST /api/settings`.
- **Reading.** `GET /api/settings`, `readSettings()` and `ctx.hookedSettings()` carry the keys of
  the extensions that are on, with their defaults. `ctx.settings()` returns the extension's own keys
  as declared (`{ 'worktrees.cleanup': {…} }`). `applySettings(values)` (same shape) is called
  whenever a write changes them, whoever wrote it (web, form, desktop, Android).
- **Writing.** `POST /api/settings` validates a patch (shallow, as before). `ctx.writeHookedSettings`
  takes the extension's own keys as declared; any other key throws. A patch of a core object that
  omits an extension's key inside it (`worktrees` without `cleanup`, from a client holding a view
  from before the extension was on) keeps that key's value.
- **Off, not loaded, uninstalled.** The keys are absent from the settings and **kept on disk,
  untouched**: `writeSettings` writes the keys it owns and leaves every other top-level key, and
  every unknown key inside a core object, as the file has it. `POST /api/settings` ignores a key
  nobody owns (no write, listed in the response's `ignored`). Switched on again, the extension gets
  its values back. Values never move: the desktop app, Android, `mcp/server.cjs` and the pi package
  read the same keys at the same place.
- **`navTabs`** is written only once set: unset, its default follows the extensions loaded
  (`page.defaultNav`).
- `contributes.settings` and `extension-settings/<id>.json` are gone: a manifest that still has
  `contributes.settings` is rejected with a pointer here.

## The facade (`ctx`)

`ctx` (`server/ext/context.js`) grows with the features that need it; adding a name keeps `api: 1`,
and `test/extensions.test.mjs` pins the list.

- `ctx`: places (`hookedDir`, `home`, `projectsDir`, `dataDir`); settings
  (`settings` (its own keys), `hookedSettings`, `writeHookedSettings` (its own keys only), `LAUNCH_PERMISSION_MODES`,
  `isValidModelArg`); sessions (`launchSession`, `killSession`, `deliverReply`,
  `interruptSession`, `agentAlive`, `agentBusy`, `agentPendingAsk`, `agentLastProse`,
  `liveSessionCwds`, `liveSessionIds`, `agentSession` (`{ engine, cwd, sideFork }` or null; `sideFork`: the engine can fork it), `sideFork` (Claude and pi),
  `extensionActive`, `sessionIdForLaunchKey`, `findSessionAny`, `scanAllSessions`,
  `sessionTranscriptPath`, `agentTranscriptPath`, `buildConversation`, `engineOf`,
  `engineForSession`, `sessionCapabilities(s)` (its provider's capabilities), `skillRoots(provider, cwds)` (the skill folders each engine reads)); tags and groups (`readTags`, `setTags`, `reservedTags`, `readSessionMeta`,
  `setSessionMeta`, `renameGroup`); worktrees and git (`createWorktree`, `attachWorktreeSession`,
  `autoNameBranch`, `readWorktreeRegistry`, `removeWorktree`, `isInsidePath`, `findGitConfig`,
  `worktreeOf`, `sweepStaleTmpPacks`); GitHub through the core's request policy (`ghRest`,
  `ghGraphql`, `parseItemUrl`, `ghViewMany`, `headChecks`); utility calls (`oneShot(prompt, { purpose,
  json, model, timeout })` → `{ ok, text, error, provider, json? }`, on whichever provider can run it,
  leaving no session; `model: 'small'` for a cheap one) and the parsers of a model's JSON
  (`resultEnvelope`, `modelJson`, `objFromBraces`); kept for api 1 extensions, not for new code:
  `resolveClaudeBin`, `loginEnv`, `runClaude`, `runPiHeadless`, `piAgentDir`; usage
  (`currentUtilization`, `accountLimit`, `buildStats`, `DIGEST_PROMPT_PREFIX`); HTTP and events
  (`json`, `ok`, `fail`, `err400`, `readJson`, `toPromise`, `broadcast`, `openWindow`); the apps
  (`setBadge`, `notify`, see "Badge and notifications"); `log`;
  this hooked (`port`, `hookedVersion`); the caller of a route as the core's guard authenticated it
  (`principalOf`, `requestAddress`, `requestRateKey`, `isOwner`, `publicOrigin`); authentication
  (`authMode`, `registerTokenVerifier`, `unregisterTokenVerifier`, `internalToken`,
  `registerLoginMethod`, `unregisterLoginMethod` (see "Sign-in methods"), `verifyJwt` (a JWT checked
  against a public key: signature, issuer, audience, expiry), `resolveSecretMap` (`{ fromEnv }` /
  `{ file }` secret references, `server/secretValues.js`)); other machines'
  sessions (`registerSessionSource`, `unregisterSessionSource`, `listSessionSources`,
  `notifySourceTick`) and the relay policy (`DROP_REQUEST_HEADERS`, `DROP_RESPONSE_HEADERS`,
  `MACHINE_PRIVATE_PATH`, `forwardRequestHeaders`, `relayResponse`); one-time codes and attempt
  limits (`createCodeStore`, `createAttemptLimiter`).

## What stays in the core

Not every feature can be switched off, and some cannot move yet. The reasons:

| Feature | Why it stays |
|---|---|
| Sessions and their driving, providers and engines, list and conversation, Review, the dock, worktree creation, search, the MCP lens, tags, groups, incognito, trash, fork, accounts and usage gauges, auto-compact | the product itself (spec of the extensions) |
| Settings and the extension registry | the infrastructure (the keys of an extension come from its `settings.json`) |
| Authentication and access (`server/auth.js`, pairing codes, the guard in `src/hooks.server.js`, the sign-in methods' routes, transaction and session in `server/loginMethods.js`) | it decides who reaches every route, extensions' included; an extension that is off must not open or close the door. An extension may only add a way to sign in (a sign-in method, a token verifier) while it runs: the core checks the transaction and creates the session, the password stays, and switching to `login` still needs it |
| Other machines' sessions: the session sources, the routing of a request naming one, `/n/<node>/api/…` (`server/sessionSources.js`, `remoteRoute.js`, `machineProxy.js`) | they sit in the core's request path (the session list, every per-session route); the hub extension fills them through `ctx` |
| Terminal (the drawer, `!!cmd`) | its PTY layer also runs the composer's `!!cmd` (an interactive command in the conversation, core), it needs `node-pty`, a native npm module an extension may not import, and the drawer is not a lens |
| Git sync of hooked's own checkout, Claude Code updates | they update hooked and its CLI; switching them off by mistake blocks updates |
| The rendering of past tool calls (show_* media cards, PR links…) | the conversation is core: a transcript keeps its cards whatever is switched |

## No legacy extension any more

GitHub and Flows used to be "legacy" (compiled into the build, `#server/*` imports,
route shims). They follow the contract now, and the registry rejects a manifest that still says
`legacy`. Nothing of an extension is compiled into hooked's build. Their native desktop pages stay
native code of the app, mapped to their extension (`NATIVE_PAGES`), like Stats'.

## Compatibility forwards

`callExtensionRoute(id, rest, { method, body, search })` (`server/extensions.js`) calls an
extension's route from the core, for a client that still uses a core URL: `/api/worktrees`'s
`cleanup` / `autoPull` and `action` (Android) → Worktree cleanup and Auto-pull; `/api/query-result`
→ `/api/grafana/result`; `/api/session/trace` → `/api/trace`; `/api/panel` → `/api/panels`
(desktop app); `/api/pr-watch` → `/api/github/pr-watch` (sessions launched before the move).
An extension that is off answers `extension_off` there too. Drop a forward once its client moves.

One feature of an extension keeps its routes in the core instead of forwarding:
`/api/pr-approval` (and `/changes`), the wait behind the PR approval gate's `request_pr_approval`
tool. It holds the session's pending-ask slot in the agent registry (`server/prApprovals.js`), like a
permission or a question, and shows as the core's `PrApproval` card and the desktop app's PR window;
the contract gives an extension no access to that slot, and a forward would lose the request's
abort signal (the tool call going away). The routes answer 404 `extension_off` while `pr-gate` is not installed or
off (`extensionOffResponse`), and the tool and instructions are the extension's.

## How it runs (`server/extensions.js`)

- **Load** = scan both roots, validate, hash the folder, copy it to
  `extension-cache/<id>/<hash>/src`, and `import()` from there. The copy gives every version new
  module URLs: Node never unloads an ES module, and an import with `?v=` would refresh only the entry
  file, not its relative imports. A version loaded again in the same process (uninstalled, then
  reinstalled) gets a fresh copy, so it does not inherit its first instance's state.
- **Reload** = `POST /api/extensions/reload { id }`: loads the new version before stopping the old
  one. Boot loads every folder; `npm run live` watches both roots and reloads the
  extension whose folder changed.
- **Switch** = `POST /api/extensions { id, enabled }`, which writes `settings.extensions[id]`. A
  settings file from before extensions is migrated on read (`modules` → `extensions`), and
  `settings.modules` stays as a read-only mirror for Android, as does `GET /api/modules` (an alias
  of `GET /api/extensions`). Both go away with the Android PR.
- **Dispatcher** = `src/routes/api/[ext]/[...rest]/+server.js`: 404 `extension_off` while the
  extension is off, 404 / 405 for an unknown route or method, 500 for a handler that throws.
- **Cache** = `extension-cache/<id>/<hash>/`, one copy per version. At the end of a boot, what the
  loaded version does not use goes once a week old (another hooked on the same data dir may run
  another version).
- **`GET /api/extensions`** lists `extensions` (with `source`, `legacy` (always false, kept for older clients), `origin` from the
  launcher's `.origin.json`, `enabled`, `available`, `active`, `tools`, `errors`), `rejected`
  (folders that failed a check) and `pending` (disk and memory disagree), with each extension's
  manifest data (`page`, `requiresCapability`, `desktop`, `settings`, `sessionMenu` and the UI
  slots above). The desktop app, Android (`GET /api/modules`) and the launcher read it; it is pushed
  again on the `extensionsChanged` SSE event.

## Agent tools and the prompt cache

`HOOKED_EXTENSION_TOOLS` lists the `tools.cjs` of every active extension, decided when a session is
launched or resumed: a switch, an install or an update applies to new sessions (and to a session
after its restart). The order is **per engine**, each engine's historical one, so the prompt prefix
of sessions does not move:

- the MCP server (Claude, ACP) serves them after the core tools, **sorted by id**;
- hooked's pi package registers them as `hooked_<name>`, after its own, in **navigation order**
  (`page.order`, then id), the order its former per-module packages loaded in;
- a tool with `after` (above) is served inside the core list instead, at its historical place, in
  both engines: `get_stats`, `get_digest`, `show_image/video/audio`, `show_query`, `show_panel`,
  `request_pr_approval`.

`test/extensionTools.test.mjs` pins both lists, names, descriptions and schemas, byte for byte,
against fixtures captured before the move (with `showWork` and `showPanels` off, as they were
captured). `test/extensionToolsHistory.test.mjs` compares the lists with every setting on, and the
MCP instructions with the PR gate on, against a frozen copy of the core's `mcp/` from before those
tools moved (`test/fixtures/extension-tools/history/`), with the `sessionSchedules` flag off and on.
Neither is ever recaptured. A server registered by hand (no `HOOKED_EXTENSION_TOOLS`) serves the
extensions on disk that `settings.json` switches on, by id.

## Installing, updating, removing

The Extensions page (Settings → Extensions, or the plug in the top bar) installs an extension from
any git repository, with no restart: Install from git, top right, asks for the repository, and
optionally a version (a tag or a branch) and the folder of the extension in it. Check lists the
repository's versions (`POST /api/extensions/versions { repo }`, `git ls-remote`: its tags newest
version first, its branches and its default branch), picks the latest release when no version is
typed (the newest `vX.Y.Z` tag that is not a pre-release, else the default branch), and shows what
that version adds (a page, tools, settings, background work) and its commit, before anything is
installed. The other versions are buttons that check another one. Install then installs the
version checked; `.origin.json` keeps it as `ref`. The page's detail view of an extension installed
from git shows its version and offers "Update to vX.Y.Z" when a newer release is out (an
extension that follows a branch is updated on that branch).

An extension releases a version as a tag `vX.Y.Z`, with the same version in its `extension.json`.

The service checks for updates a minute after it starts, then every six hours: it reads the
repository of every extension installed from git (`git ls-remote`). An extension installed from a
version tag can move to the latest release when it is newer (a pre-release is never offered); one
installed from a branch, to the newest commit of that branch. `GET /api/extensions` lists it as
`update` (`{ kind: 'release' | 'branch', to, commit }`, or `{ error }` when the repository did not
answer) and gives `updatesCheckedAt`. `POST /api/extensions/updates` with `{}` checks again now;
with `{ apply: [ids] }` it moves those extensions to their update, one after the other (`[]`: all
of those that have one), and answers `results`. The Extensions page shows the updates waiting
above its list, with Check for updates and Update all, an "Update to vX.Y.Z" button on each row
and an Updates filter; the rail's Extensions entry shows how many are waiting.

### Store

The Store tab of the Extensions page lists the extensions published in the store, an index in
[hookedlabs/hooked-extensions](https://github.com/hookedlabs/hooked-extensions) (`index.json`: each
entry with its id, label, description, icon, https repository, publisher, tags, and `verified` for
the repositories of hookedlabs). `GET /api/extensions/store` reads it at most once an hour, only
when the app asks (`?refresh` reads it now), and gives each entry what this hooked has of it:
`bundled` (that id ships with hooked) or `installed` (`{ version, ref, fromStore, enabled, update }`).
A failed read keeps the last good list and says why in `error`. Install opens the install dialog
filled with the entry's repository and checks its latest release, so the user sees what it adds
before anything is installed; an installed one links to its detail, with its update.
`HOOKED_EXTENSION_STORE_URL` points at another index (https, or `file://` to try a change). The
store accepts https repositories only. To list an extension, open a pull request on the index: its
README says what is checked.

The app calls `POST /api/extensions/install` with `{ repo, ref, path }` (`id` too, to update that
extension; `dryRun: true` for the check, which answers `{ state: 'preview', preview }` and places
nothing). The service clones the ref, checks the manifest (a valid `id`, `api: 1`, not
the id of a bundled extension), stages the folder as `<id>.next` with an `.origin.json`, swaps it
with the live folder and reloads it. If the new version does not load, the service removes it and
puts the previous one back. The answer names the id and the commit.

- An extension runs inside hooked, with access to every session and to the disk. Install only what
  you trust.
- The route refuses a request that another site's page sent (its `Origin` or `Referer` must be
  hooked). With authentication on, only the signed-in owner or a device token with the `admin`
  scope may install, never hooked's internal token.
- An extension with a native desktop page (`desktop.rust: true`) needs a rebuild of the desktop app:
  the service refuses it, install it with the launcher.
- The repository is cloned without a prompt (`GIT_TERMINAL_PROMPT=0`): a private repository needs
  credentials that git already has, an SSH key or a credential helper.

The launcher ([hookedlabs/hooked-launcher](https://github.com/hookedlabs/hooked-launcher),
EXTENSIONS section) also lists the extensions, switches them, and updates or uninstalls an
installed one. An extension can still be installed by hand: place its folder in
`~/.claude/hooked/extensions` (`HOOKED_EXTENSIONS_DIR`), then call `POST /api/extensions/reload`.
On an update, the launcher stages the folder as `<id>.next` with an `.origin.json` (repo, ref, path, commit),
shows the source and commit for confirmation, moves it in place, calls
`POST /api/extensions/reload`, checks `GET /api/extensions`, and puts the previous folder back on
any failure. It never restarts the service. Uninstalling keeps the extension's data and its
values in `settings.json`.

## Adding a bundled extension

1. Create `extensions/<id>/` with `extension.json` (`id` = folder name, `api: 1`) and `README.md`.
2. Then whatever it contributes: `settings.json`, `server/index.js`, `api.js`, `tools.cjs`,
   `test/`. Nothing else to register: the desktop app (navigation, declarative view, settings,
   session menu), the MCP server and pi find it. A page needs a declarative view (`desktop.view`)
   or native code in the apps (`NATIVE_PAGES` in `desktop/src/extensions.rs`); without either, the
   desktop app says it has no page yet.
3. Android lists pages natively: an extension page it should show needs native code there, until
   Android renders declarative views. Its top bar hides a tab whose key is switched off in the
   `settings.modules` mirror, so give the page the extension's id as its key.

To stop using an extension without touching the code, switch it off in Settings → Extensions.
