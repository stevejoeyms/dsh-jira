## 1. OpenSpec

- [x] 1.1 Proposal, design, tasks and spec delta for the full jira-kit migration.
- [x] 1.2 Manual strict check of required sections and scenarios (no OpenSpec CLI in this environment).

## 2. Platform

- [x] 2.1 Local profile store (`src/profiles.mjs`) with validation and safe defaults.
- [x] 2.2 Bundled PRC calendar (`src/calendar-cn.mjs`, `data/cn-holidays.json`) with explicit coverage and fail-closed lookup.
- [x] 2.3 Scope selectors (`src/selectors.mjs`): keys, epic tree, JQL, project/status.
- [x] 2.4 Jira REST adapter extensions: search with pagination and scope enforcement, issue fields, create/update/transition/delete worklog, empty-comment restore.
- [x] 2.5 Engine fixes: approval text with digest and rows, post-approval expiry, `approving`/`executing` recovery, instant timestamp compare, per-account write lock, plan token/identity cache.
- [x] 2.6 Rules text states enforced vs advisory scope and matches the profile accessors used by preflight.

## 3. Worklog parity

- [x] 3.1 Worklog query with selectors, author/date filters, by-issue/by-author/by-entry views and JSON/CSV export.
- [x] 3.2 Worklog delete preview/commit/readback with full snapshot in the ledger; estimate stays `leave`.
- [x] 3.3 Restore preview from a delete batch, skip already-restored rows, preserve original time/comment.
- [x] 3.4 Range add rows auto-skip calendar holidays with `actuals` map; explicit weekday fallback only.
- [x] 3.5 Global monthly duplicate and 8h check (JQL search, complete results required, fail closed) when profile enables it.
- [x] 3.6 `jira_runs`, `jira_holidays`, `jira_doctor` read-only tools.
- [x] 3.7 XLSX multi-sheet export (`src/xlsx.mjs`, zero-dependency writer) matching the original workbook: monthly/issue/author summaries, author×month and author×epic pivots with totals, detail with comments, metadata sheet; h/d unit.

## 4. Issue parity

- [x] 4.1 Issue clone preview with profile copy whitelist, `NEVER_COPY`, field-type encoding, subtask parent requirement and A.3 required-field gate.
- [x] 4.2 Issue clone commit with native approval, dispatch intent, readback and reconcile pause.
- [x] 4.3 ACC preview/commit with whole-batch and per-row equality, skipped-row readback and `accepted` requirement.
- [x] 4.4 Transition preview/commit with chain skipping, screen-field filtering, default terminal resolution and ACC gate.

## 5. Conversational surface

- [x] 5.1 Register new tools after the five legacy tools; keep legacy names, parameters and result shapes.
- [x] 5.2 Extend `jira_query_issue` with status, summary and resolution; description maps natural language intents.
- [x] 5.3 Rules tab and README reflect the migrated capabilities and enforcement levels.

## 6. Verification and closure

- [x] 6.1 New synthetic test suites for profiles, calendar, selectors, worklog query/delete/restore/range/global check/export, runs/holidays/doctor.
- [x] 6.2 New synthetic test suites for clone, ACC and transition, including failure and reconcile paths.
- [x] 6.3 Run the full test suite: all previous tests plus new tests green.
- [x] 6.4 Package preview.17 and install offline into the web profile after a backup; do not restart the running DSH web process.
- [x] 6.5 Update README, verification notes and report verified vs unverified items.
- [x] 6.6 Package preview.18 (XLSX export) and install offline into the web profile after a backup; update verification notes.

## 7. Parity gap closure (preview.19)

- [x] 7.1 Multi-row issue batches: clone `count` (1–20) and `sources` array; ACC `items` array; transition `issues` array and resolved scope (keys/epics/project/JQL), one approval per frozen batch.
- [x] 7.2 Multi-step status-chain walk in transition: direct single-step preserved when reachable; otherwise walk chain at apply time, skip passed/unavailable intermediate steps, per-step screen-field filtering, ACC gate before terminal step, final status+resolution readback, pause on uncertain step.
- [x] 7.3 Wire `profiles.optionId` into `id_value_fields` encoding (display→option id, `OPTION_VALUE_UNMAPPED` with candidates); `picker_fields` `key:` prefix convention; add `epicLinkField()` accessor and pass it into `resolveScope` (query + transition).
- [x] 7.4 Clone copies `timetracking.originalEstimate` (unit-less gets `h`); `estimate` override; extend `NEVER_COPY` with resolutiondate/workratio/aggregateprogress/lastViewed.
- [x] 7.5 Relax self-only gate: delete/adjust of other authors' worklogs via acting enabled account; approval text names target author; adjust preserves original author; global monthly check keyed by target author; restore re-adds under original author's account (`RESTORE_AUTHOR_ACCOUNT_UNAVAILABLE` when absent). Add stays ownership/assignee-gated.
- [x] 7.6 Minor query parity: author filter accepts displayName; by=issue view adds estimate/relation/epic/type/status/assignee/summary/has-worklog; maxTotal 500→1000; calendar refresh documented via `calendarPath` override (no network fetch).
- [x] 7.7 Update obsolete self-only tests and add synthetic coverage for all new paths (270 tests green); align spec.md/design.md/README/rules tab with implemented behavior.
- [x] 7.8 Package preview.19, verify file/hash, back up and install offline into the portable web-home profile, dump-config validation, verification.md entry, conclusion-first report. Do not restart the running DSH web process.
