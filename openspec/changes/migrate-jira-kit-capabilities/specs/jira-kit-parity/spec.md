## ADDED Requirements

### Requirement: Conversational single-plugin surface
The system SHALL expose all migrated Jira capabilities through one plugin addressed by mention in conversation, with no role selection or command syntax. Operator requests such as logging work, viewing task status, adjusting or deleting worklogs, restoring a deletion, copying an issue, checking acceptance criteria or transitioning an issue SHALL be served by intent-level tools. The five existing tool names, parameters and result shapes SHALL remain unchanged.

#### Scenario: Natural language request maps to one intent
- **WHEN** the operator mentions the assistant and asks to record time for an issue on a range of days
- **THEN** the model calls the worklog preview tool, shows the frozen plan, and commits only after the operator agrees

#### Scenario: View current task state without any approval
- **WHEN** the operator asks for the status of an issue
- **THEN** the read-only query returns key, summary, type, status, resolution and assignee and makes zero write calls

### Requirement: Local-only profile store
The system SHALL read Jira instance and project metadata from a local profile file outside the repository: custom field ids, field types, option mappings, clone copy fields, workflow status chain, required fields, ACC field and worklog defaults. Absent or invalid profile metadata SHALL disable only the capabilities that require it and SHALL NOT prevent worklog query or add/adjust. Example values SHALL be the only ones stored in the repository.

#### Scenario: Missing profile
- **WHEN** an operator requests an issue clone, ACC or transition while no valid project profile exists
- **THEN** the tool refuses with a profile-not-configured error and makes no Jira write

### Requirement: Worklog query and export
The system SHALL resolve a selection from issue keys, an epic tree, a project with optional status, or JQL, expanding epic children via the profile's configured epic-link custom field when present (falling back to parent), and SHALL report worklogs filtered by author (matching user key, login name or display name) and business date. It SHALL return a conclusion-first summary (issue count, total hours, issues without worklog), per-issue or per-author views, and SHALL support JSON, CSV and XLSX export to a local export directory. The per-issue view SHALL include estimate, relation, epic key, issue type, status, assignee, summary and a has-worklog flag alongside totals. XLSX export SHALL produce one multi-sheet workbook (monthly summary, author-by-month pivot, per-issue summary with estimate and has-worklog flags, per-author summary, author-by-epic pivot, entry detail with comments, and a metadata sheet) using hours and person-days (1 day = 8 hours), with pivot unit selectable as h or d. Query SHALL be read-only.

#### Scenario: Epic query highlights missing worklogs
- **WHEN** the operator queries an epic whose tree contains issues with and without worklogs
- **THEN** the result lists every issue, the total hours, and the issues without worklogs first

#### Scenario: Export without overwriting
- **WHEN** the operator requests CSV or JSON export
- **THEN** the system writes a uniquely named file under the local export directory and returns its path

#### Scenario: XLSX workbook for monthly review
- **WHEN** the operator requests XLSX export of an epic-tree query spanning two months
- **THEN** the workbook contains the monthly summary, both pivots with total rows, the per-issue sheet flagging issues without worklogs, the detail sheet with comments, and the metadata sheet, and opens in a standard spreadsheet application

### Requirement: Worklog delete, adjust and restore
The system SHALL freeze a delete or adjust plan containing the full worklog snapshot before dispatch, SHALL verify the current worklog still equals that snapshot before dispatch, and SHALL confirm the outcome by readback before marking the row verified. Delete and adjust SHALL be permitted on worklogs authored by another user through the acting enabled account (Jira enforces the underlying permission server-side); the approval text SHALL explicitly name the target author(s), and adjust SHALL preserve the original author through readback. The global monthly daily-total and duplicate checks SHALL be keyed by the target worklog's author for adjust/delete, not by the acting account. Add SHALL remain authored by the acting account and SHALL still enforce subtask-assignee matching. Restore SHALL build a plan only from verified deleted rows of the source batch, SHALL exclude rows already restored, SHALL re-add under an enabled account whose Jira user key matches the original author (reporting `RESTORE_AUTHOR_ACCOUNT_UNAVAILABLE` when none exists), and SHALL preserve the original started time, seconds and comment (including an empty comment) without applying new-add rules. Estimate handling SHALL remain `leave` for delete and adjust.

#### Scenario: Delete then restore
- **WHEN** an operator approves a delete batch and later requests restore of that batch
- **THEN** the restored worklog keeps the original time, duration and comment under the original author

#### Scenario: Adjust another author's worklog
- **WHEN** an operator approves an adjust of a worklog authored by someone else
- **THEN** the approval text names that author, the duration changes, and readback confirms the original author is preserved

#### Scenario: Already restored
- **WHEN** a delete batch has already been restored and a new restore preview is requested
- **THEN** already restored rows are excluded from the new plan

### Requirement: Calendar-checked range expansion
The system SHALL expand a worklog add row that specifies a start and end date into one row per China workday using the bundled versioned calendar, SHALL skip non-workdays, SHALL require a per-day actual comment for each expanded day, and SHALL refuse dates outside the calendar coverage unless the request explicitly allows weekday-only fallback. Missing calendar coverage SHALL NOT be treated as "no holiday".

#### Scenario: Range covers a holiday
- **WHEN** a range request spans a statutory holiday inside calendar coverage
- **THEN** the holiday is skipped and reported in the preview's skipped list

#### Scenario: Coverage missing
- **WHEN** a range request spans a year not present in the bundled calendar and weekday fallback is not allowed
- **THEN** the preview is refused before any write

### Requirement: Global monthly duplicate and eight-hour check
When the profile enables global checks, the system SHALL query all issues of the account's allowed projects for the acting author over the complete months touched by the plan, using worklog author and worklog date filters, SHALL require complete search results within the request budget, and SHALL fail closed when completeness cannot be proven. Daily totals and duplicate signatures SHALL include those existing worklogs; an adjusted row SHALL remove its old value before totals are recomputed. The check SHALL run at preview and again inside the commit recheck.

#### Scenario: Duplicate on another issue
- **WHEN** the plan adds a worklog whose issue/date/duration/comment signature already exists on another visible project issue
- **THEN** the preview is refused with a duplicate reason

#### Scenario: Search incomplete
- **WHEN** the global monthly search cannot be completed within row, page or byte budgets
- **THEN** the plan is refused with a global-check-incomplete reason and no write occurs

### Requirement: Issue clone with profile-driven fields
The system SHALL build issue clone plans from one or more source issues using the project's copy whitelist, supporting a single source repeated `count` times (1–20) or an explicit `sources` array (up to the batch row limit), with one frozen row per copy and a ` (n)` summary suffix only when an explicit summary override is given. It SHALL never copy system or incorrect fields (status, resolution, resolutiondate, workratio, aggregateprogress, lastViewed, log, timestamps, worklog, comment, parent, project, issuetype), SHALL normalize values to id/key/name/value identifiers, and SHALL copy `timetracking.originalEstimate` from the source, appending an `h` unit when the value carries none. Logical overrides SHALL be encoded by field type: `id_value_fields` map a display name to its option id via the profile mappings and fail with `OPTION_VALUE_UNMAPPED` plus the candidate option names when unmappable; `picker_fields` emit the skill's raw `key:` prefix convention for hyphenated keys. It SHALL require a parent when the source is a subtask, and SHALL refuse Story/Task creation when required profile fields are missing or their mappings are unconfigured. Commit SHALL write each payload behind native approval, persist dispatch intent, and verify the created issue by readback.

#### Scenario: Missing required field
- **WHEN** a Story/Task clone payload lacks a required field declared in the project profile
- **THEN** the preview lists the missing fields and refuses to create the plan

#### Scenario: Multiple copies in one batch
- **WHEN** the operator asks to clone a source three times with a summary override
- **THEN** the plan freezes three rows with suffixed summaries and one approval covers the whole batch

#### Scenario: Unmappable option value
- **WHEN** an `id_value_fields` override names a display value absent from the profile mappings
- **THEN** the preview refuses with the unmappable-option code and lists the candidate option names

#### Scenario: Clone succeeds and is read back
- **WHEN** the operator approves a valid clone plan
- **THEN** the system creates each issue, records the new key, and reads it back to verify summary and frozen fields

### Requirement: ACC checklist and transition gate
The system SHALL preview ACC writes only for Story/Task issues using the verified checklist format (name, boolean checked, boolean isHeader), SHALL only change non-header items to checked, and SHALL refuse empty, header-only or unrecognized values. ACC SHALL accept multiple items (`items` array) in one frozen batch. Commit SHALL require explicit human acceptance, SHALL verify the whole batch equals the frozen before-state before the first write and each row again before writing, and SHALL read back every row including already-checked ones. Transition SHALL accept a single issue, an `issues` array, or a resolved selection scope (keys/epics/project/JQL) in one batch. Terminal transition targets (Resolved/Closed/Done by name) SHALL require fully checked ACC before the step and after the final state. Transitions SHALL resolve by name or destination name; when a direct transition to the target exists it SHALL be used as a single frozen step, otherwise the system SHALL walk the profile status chain step by step at apply time, skipping passed or unavailable intermediate steps in chain mode, sending only screen fields present on each step, defaulting terminal resolution to Done, gating ACC before any terminal step, and verifying final status and resolution. An uncertain step outcome SHALL pause the batch without automatic resend.

#### Scenario: ACC not checked before close
- **WHEN** a transition to a terminal status is previewed for a Story/Task whose ACC is not fully checked
- **THEN** the plan is refused before any transition write

#### Scenario: Multi-step chain walk
- **WHEN** the target status is several chain steps ahead and no direct transition exists
- **THEN** one approval covers the whole walk, each step is dispatched and read back in turn, and unavailable intermediate steps are skipped

#### Scenario: ACC changed after preview
- **WHEN** the ACC value changes between preview and commit
- **THEN** the commit refuses before the first write and requires a new preview

### Requirement: Runs, holidays and doctor
The system SHALL list recent batches with kind, counts, status and scope; SHALL report calendar coverage and source; and SHALL report local environment checks (config, accounts, token store readability, ledger availability, profile validity, calendar coverage) without contacting Jira unless an explicit ping is requested. Ping SHALL perform at most the read-only identity check per enabled account.

#### Scenario: Doctor without ping
- **WHEN** the operator runs doctor without ping
- **THEN** no network request is made and each local check is reported as pass or fail

### Requirement: Enforced vs advisory rules
The rules tab SHALL state which rules are enforced and their scope, and which rules depend on local profile configuration or are advisory only. The rules text SHALL match the profile accessors used by preflight and SHALL NOT claim enforcement that is not implemented. Delete and adjust of another author's worklog SHALL be described as permitted through the acting account with the target author named in the approval, not as blocked by ownership; add routing ownership SHALL be described as advisory by default and only blocking when the profile sets `ownership.mode=enforce`.

#### Scenario: Ownership advisory only
- **WHEN** no ownership policy is configured in the profile
- **THEN** the rules tab states that add-routing ownership is advisory by default and previews warn rather than block, while delete/adjust of others' worklogs is allowed with the author named in the approval

### Requirement: Preservation of approval and at-most-once guarantees
Every new write capability SHALL use the existing guarantees: frozen plan with SHA-256 digest, native DSH approval with `allowed-once` only, approval text carrying kind, counts, digest prefix and row summary, commit-time recheck, durable dispatch intent before the write, independent readback, pause on uncertain outcome, read-only reconciliation, no automatic retry, and a per-account write lock across recheck and writes.

#### Scenario: Approval text shows what is approved
- **WHEN** an operator is asked to approve any plan
- **THEN** the approval prompt states the operation kind, row count, digest prefix and first and last rows

#### Scenario: Uncertain write
- **WHEN** a write outcome cannot be verified for any operation kind
- **THEN** the batch pauses, remaining rows are not executed, and reconciliation only reads Jira