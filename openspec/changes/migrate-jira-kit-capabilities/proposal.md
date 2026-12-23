## Why

The original `jira-kit` skill covers ten operational subcommands (worklog query/add/delete/restore, issue clone/acc/transition, runs, holidays, doctor). The shipped plugin only implements worklog add/adjust, so operators still have to fall back to the CLI for routine work such as logging a month of hours, deleting or restoring a batch, copying an issue, checking acceptance criteria, or closing an issue. Real use is conversational: the operator mentions the assistant and asks in natural language; they do not pick a command or a role per action.

The previous review also found engine defects that block safe extension: the approval prompt hides the actual rows, the daily 8-hour and duplicate checks stop at the batch scope, the write lock only guards reconciliation, timestamps are compared as strings, and a crash while approving or after the last readback can strand a batch. Every new write capability would duplicate these defects unless the engine is fixed first.

## What Changes

- Extend the single plugin with the remaining `jira-kit` capabilities: worklog query/report/export, worklog delete and restore with snapshots, issue clone/create with profile-driven fields, ACC checklist writes, transition chains with a terminal ACC gate, runs, holidays and doctor.
- Keep the five existing conversational tools and their parameters, results and the owner-only settings page unchanged; add new tools and a generic commit/reconcile/receipt that reuse the same frozen-plan, native-approval, at-most-once execution model.
- Add a local-only profile store for instance and project metadata (custom fields, field types, option mappings, clone copy fields, workflow status chain, required fields, ACC field, worklog defaults). Real identifiers stay in a local ignored file; the repository only carries sample values.
- Add a bundled, versioned PRC calendar with explicit coverage and fail-closed behavior; a range expansion that lacks verified coverage is refused unless the operator explicitly accepts weekday-only fallback.
- Fix the engine defects found in review: approval text carries kind, counts, digest and first/last rows; daily total and duplicate checks use a global JQL search when the account profile enables it; a per-account write lock covers commit-time rechecks; timestamps compare as instants; post-approval expiry is rechecked; `approving` and final `executing` states are recoverable.
- Keep the knowledge-workflow rules as declared policy: the rules page is rendered from the same evaluator that decides enforcement, so it only claims what is actually enforced.
- Out of scope: XLSX export (needs a new dependency), one-off scripts under `scripts/`, and closing 3.A.2 credential isolation. Real Jira writes remain unverified without an authorized test target.

## Capabilities

### New Capabilities
- `jira-kit-parity`: conversational access to all ten original subcommands with frozen plans, approval, at-most-once writes, receipts and read-only reconciliation.

### Modified Capabilities
- `jira-worklog-assistant`: extended via the new `jira-kit-parity` capability; the existing five tool names, parameters and results are unchanged.

> Delta files for this change are consolidated under `specs/jira-kit-parity/`.

## Impact

- Code: `src/worklog-service.mjs` (delete/restore/range/global checks/query/runs), `src/jira-rest.mjs` (search, issue fields, create/update/transition/delete), new `src/profiles.mjs`, `src/calendar-cn.mjs`, `src/selectors.mjs`, `src/issue-service.mjs`, `src/batch-store.mjs`, `data/cn-holidays.json`.
- Package: version bump, `files` list, README and rules tab text.
- Tests: new synthetic-transport suites for each new operation; existing 225 tests stay green.
- Local-only data: profiles file at `%USERPROFILE%\.dsh\jira-assistant.profiles.json` by default; exports under `%USERPROFILE%\.dsh\jira-assistant-exports\`.
- Unchanged: owner-only route, write-only DPAPI token store, offline packaging, no restart of the running DSH web process.
