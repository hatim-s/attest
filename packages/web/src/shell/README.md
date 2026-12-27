# Compact shell integration

`CompactShell` imports `base.css` (the element reset), `tokens.css` and `shell.css`
explicitly. `EmptyState` and each page import their own scoped styles. Render these
components inside the shell. `routes/frame/dashboard-frame.tsx` is the integration owner.

`source` is the active host; `sources` contains only real available hosts including it.
For reports use `kind: 'report', capabilities: { control: false }`. Local and cloud
capabilities use the existing `ApiCapabilities` contract. Source IDs must be stable,
non-secret and account/workspace scoped when applicable. Never use a token or credential
in an identity. `projects` carries `{ sourceId, state: NavigationData<ShellProject> }`,
reusing `ProjectRecord.key/name`. Data from a different source is hidden while the active
source loads. The owner must come from the query that produced the data.
`evals` carries `{ sourceId, projectKey, state: NavigationData<ShellEval> }` for the
expanded project, or `null` on the project index. The owner must come from the query that
produced the data. The shell ignores mismatched owners during project or source changes.
Both data states use `{ status: 'loading' }`, `{ status: 'error', message, retry? }`,
`{ status: 'unavailable', message }` or `{ status: 'ready', items }`.
An empty ready list means no records. Supply an honest capability/error message and only
provide retry when supported. Terminal states stop the loading announcement. On the
project index, pass `null`; collapsed projects need no eval request.

`current` is the committed router location adapted to `ShellTarget`. Object memoization is optional.
`hrefFor(target)` supplies a real destination URL for each target. `onNavigate(target)` handles ordinary primary activation; modified and middle clicks use native anchors.
`onSourceChange(id)` switches the real client and navigates to a valid destination for it.
Replace source, breadcrumbs and current together. Project/eval query owners are checked
before rendering; ancestry and recent links never use a different active source.
There is no combined-source view.
`breadcrumbs` supplies named ancestors and ends with the current page.

`loaded` turns true once the current page has its data. A page joins Recent only then, so a
missing run or case is never recorded.

`resolveRecent(target)` returns `{ label, context }` from data the integration already owns,
or `undefined` for a deleted, unavailable or unauthorized target. Do not fetch per recent
row. Context belongs in the tooltip/accessibility name, e.g. eval name and run identity.
A recent is scoped by source, project and eval where selected, excludes the open page,
and distinguishes every run/case combination. Storage retains at most twenty identities
across all contexts under `tasdiq-recents`. Context and availability filtering precede the four-row display cap. Names, URLs, timestamps, payloads and auth never
enter this store. Each read bounds the outer payload and isolates malformed entries, preserving valid ones.
Recording merges fresh storage with session history before promoting the current target.
Blocked storage retains session history. This reduces stale-tab overwrites; localStorage
provides no atomic transaction for simultaneous cross-tab writes.

The appearance menu and site share `src/appearance/`. The dashboard stores the palette in
`tasdiq-theme` and typeface in `tasdiq-font`. The default is Night with Georgia.
System, Light and Dark remain available alongside the porcelain palettes.
The document-level `t` shortcut works with body focus and skips editors/modifiers/composition and repeats.
Mobile navigation uses native `dialog.showModal()` for focus trapping/background isolation,
Escape, close and backdrop dismissal, scroll locking and opener focus restoration.
At widths above 960px, the drawer closes and focus moves to the visible sidebar wordmark. Normal dismissal restores the opener. No external fonts or network requests are used.

## Chart tokens

Charts are SVG styled with these tokens from CSS inside **`.tasdiq-compact`**, so they follow the
shell theme, including the OS media query in system mode. No root token mutation is included.

Approved tokens include `--bg`, `--text`, `--ink`, `--muted`, `--line`, `--line-2`, `--panel`,
`--fail`, `--fail-text`, `--fail-bg`, `--fail-soft`, `--grid`, `--area`, `--skip`, `--queued`,
`--span`, `--span-run`, `--sans`, `--tight` and `--mono`. Orange remains reserved for
failures/errors.

`EmptyState` takes a title, explanation, optional caller-authored CLI command and optional
supported action. For example, distinguish no runs from no cases before the first run;
only offer New run when host control and authored cases permit it. No endpoint is invented.

## Target and loading contracts

Eval targets (`runs`, `cases`, `run`, `case`, `run-case`) always carry a nonempty eval ID.
Project-wide and multi-eval runs use `project-runs`, `project-run` or `project-run-case`.
`project-run-case` requires the real `evalId` plus `runId` and `caseId`: cases are identified
by suite and case, even inside a project-wide run. Its navigation context stays project-wide,
so the All runs branch stays selected and recents can include sibling evals. Eval-scoped
contexts exclude project-wide targets. Never invent an eval ID for a project-wide run.
`hrefFor` must encode all of these identities for project-run-case destinations;
`resolveRecent` must resolve through the real suite/case pair, matching `RunSource.getCase`.
Empty, whitespace-only and over-256-character IDs are rejected.

The shell owns its `main`; route content must not add another main landmark. The header is
sticky and uses the approved 14px base with 13px breadcrumbs. At narrow widths only the
last ancestor and current crumb remain. Headings and the wordmark use the selected face.
Controls and data use Geist or Space Grotesk. Code uses the local monospace font.
The built dashboard embeds the Latin webfonts and their license.

The integration owner scopes chart theme observation to the shell and system media query,
and owns router hrefs and DTO adapters. Keep these responsibilities out of the foundation
components. EmptyState styles only its built-in title, description, command and
action; arbitrary children, including primary and danger Buttons, retain caller styles.
