## ADDED Requirements

### Requirement: Uniform accounts and scoped read/validation
The system SHALL use one uniform account model per colleague that may both read and write (no separate read-only or worklog kinds), and SHALL verify the authenticated identity and allowed project access separately for each account. Queries SHALL be scoped by the account's allowed projects without write approval.

#### Scenario: Read and validate without writes
- **WHEN** an operator validates a configured account and queries an authorized project
- **THEN** the system returns only scoped read results and makes zero write calls

#### Scenario: Identity or project not authorized
- **WHEN** a UF does not match the authenticated identity or a project is outside the account's approved scope
- **THEN** access is denied without substituting credentials

### Requirement: Single trusted approval for immutable ledger
The system SHALL render a complete ledger from a frozen server-side batch and SHALL require a trusted human decision bound to batch, digest, instance, operator, session, configuration version and expiry. It SHALL execute only after the native DSH approval returns allowed-once, consume consent atomically at most once and refuse model, untrusted and unavailable approval sources.

#### Scenario: Multi-account ledger reviewed once
- **WHEN** an authorized human approves the exact current batch in the trusted interface
- **THEN** the system processes only its listed operations under their listed accounts and verifies each row by readback

#### Scenario: Rejection, replay, expiry or changed binding
- **WHEN** the decision is rejected, replayed, untrusted, expired, or mismatched against the snapshot or its binding
- **THEN** the decision causes no additional Jira write

### Requirement: Enforced worklog rules and limited writes
The system SHALL permit only worklog additions and in-place duration adjustments by Worklog ID. It SHALL enforce verified BA/DA Epic and other-role assigned Sub-task rules, complete cross-project daily totals, and duplicate checks before writing. Adjustments SHALL preserve the ID, author, date and comment and SHALL NOT modify remaining estimate.

#### Scenario: Out-of-scope, duplicate or above limit
- **WHEN** a row has incorrect ownership, duplicates an existing row, lacks complete rule data, or would exceed 8 hours per person per day
- **THEN** it does not execute

#### Scenario: Old value changes before execution
- **WHEN** the current worklog no longer matches the approved old value
- **THEN** the system stops remaining writes and requires a new preview

### Requirement: Durable receipts and reconciliation
The system SHALL persist row outcomes and SHALL NOT automatically retry, resume or roll back ambiguous writes.

#### Scenario: Timeout or crash after dispatch
- **WHEN** a write outcome cannot be verified or the host is interrupted during execution
- **THEN** the system preserves known results, flags uncertainty, stops remaining writes and requires reconciliation before any overlapping batch

### Requirement: Target rollout fails closed
The system SHALL refuse real writes whenever the human approval is unavailable, rejected or not allowed-once, and without verified credential isolation and tested target Jira behavior it SHALL NOT claim real-target verification. It SHALL NOT read, modify, migrate or package existing ENV.

#### Scenario: Target assurance missing
- **WHEN** approval is unavailable or target assurance is missing
- **THEN** the system makes no Jira write and reports the batch as unavailable

### Requirement: Account settings in the sidebar panel
The system SHALL expose Jira account configuration from an independent sidebar entry 「Jira 助手」 at the same level as Plugins and 自动化任务, opening a full page with account and rules tabs, not global Settings and not a plugin-detail form. The operator SHALL edit the Jira HTTPS address, the project scope and every account (UF, allowed projects, enabled state, write-only token) inline in one flat table, including adding, editing, disabling, enabling and removing accounts, and SHALL NOT need to edit any file. The page SHALL NOT show the configuration file path or account kinds.

#### Scenario: Configure without touching a file
- **WHEN** the operator adds an account with its allowed projects in the page and saves
- **THEN** the page sends address, scope and account metadata to the Host, the Host validates and stores them, and the page shows the saved state

#### Scenario: Jira is hosted under a deployment path
- **WHEN** the operator saves an HTTPS Jira base address with a deployment path such as `/jira`
- **THEN** the Host stores the path in the address, preserves its case, and appends the REST API path to that exact base for verification
- **AND** the Host rejects noncanonical or ambiguous addresses, including userinfo, query, fragment, and dot segments

#### Scenario: Invalid draft
- **WHEN** a draft has a non-HTTPS address, a malformed project key, a duplicate UF, an account without an allowed project, an over-long or whitespace-containing token, or a project outside the scope
- **THEN** nothing is stored and the page explains the problem beside the table

#### Scenario: No writes on the configuration page
- **WHEN** the operator has configured and verified accounts
- **THEN** the configuration page offers no Jira write or approval control; writes happen only in conversation tools behind the native approval

### Requirement: Write-only tokens stored outside the configuration file
The panel SHALL accept a token only through a write-only password input sent to the Host over the same-origin route. The Host SHALL store tokens encrypted for the current OS user in a store separated from the configuration file, which keeps only credential references. Tokens and credential references SHALL NOT be returned to the page, agents, logs, tool results or ENV, and a token that cannot be protected SHALL NOT be saved.

#### Scenario: Token saved and never echoed
- **WHEN** the operator saves an account with a token
- **THEN** the token is stored in encrypted form, the configuration file contains only a credential reference, and no response, page text or log contains the token

#### Scenario: Replace a token or keep it unchanged
- **WHEN** the operator saves an existing account with a new token or leaves the field blank
- **THEN** a new token replaces only that account's stored token and invalidates its verification; a blank field retains the stored token

#### Scenario: Protection unavailable
- **WHEN** protection for the current OS user is unavailable
- **THEN** the save is refused, the configuration file is unchanged and the page reports that the token could not be protected

#### Scenario: Account removed
- **WHEN** an account is removed
- **THEN** its stored token and verification result are deleted

### Requirement: Read-only account verification with honest status
The system SHALL verify an account only with read-only calls: the authenticated identity SHALL match the account UF and be active, and each allowed project SHALL be probed for Browse permission. It SHALL show per account whether a token is set and whether it is verified, when, and which projects are accessible; a failed or unreachable verification SHALL be reported as such. A changed token, Jira address or allowed project list SHALL invalidate the earlier verification.

#### Scenario: Verified with a project denied
- **WHEN** the identity matches but one allowed project is not browsable
- **THEN** the account is shown as verified with that project marked as inaccessible

#### Scenario: Token belongs to another account
- **WHEN** the authenticated identity differs from the account UF or is inactive
- **THEN** the account is shown as failed with that reason and no write capability is implied
- **AND** a later authentication scheme returning HTTP 401/403 does not overwrite the identity mismatch; the fallback can verify the account only if it passes the same exact identity and active-state checks

#### Scenario: Jira unreachable or credentials rejected
- **WHEN** the Jira address cannot be reached or the token is rejected
- **THEN** the account is shown as not verified with the corresponding reason

#### Scenario: Verification endpoint returns HTTP 404
- **WHEN** Jira's identity endpoint at the configured base address replies with HTTP 404
- **THEN** the page asks the operator to check the base address and its deployment path rather than reporting a network or credential error
- **AND** the Host neither guesses another address nor retries with a different credential scheme

### Requirement: Concurrent edits and request origin
Every change SHALL be based on the configuration digest currently shown; a change based on an outdated digest SHALL be refused and the page SHALL reload. Because a save replaces the whole account list, the page SHALL discard a stale draft instead of replaying it. The Host SHALL accept changes only from same-origin browser requests authenticated by the gateway. Token storage runs under the same OS user as DSH, so isolation from other tools of that user remains an open target-assurance item and SHALL NOT be claimed by this change.

#### Scenario: Stale page
- **WHEN** the page saves with a digest that no longer matches the file
- **THEN** the Host refuses the change, the page reloads the newer configuration, discards the stale draft and reports that the settings changed elsewhere

### Requirement: First-run configuration template
When the underlying configuration file does not exist, the system SHALL create it from a template on first read so the panel can explain what to fill in. The template SHALL contain a placeholder instance, no accounts and therefore no access. The system SHALL never replace an existing file, and a browser write request SHALL NOT create one.

#### Scenario: Configuration file missing on first open
- **WHEN** the operator opens the account tab and the configuration file does not exist
- **THEN** the system creates the template file, shows the placeholder address and an empty account list, and explains how to add accounts

#### Scenario: Existing file is invalid
- **WHEN** the configuration file exists but is unreadable or invalid
- **THEN** the system leaves the file unchanged and reports that it could not be read

### Requirement: Read-only worklog rules in the sidebar panel
The system SHALL provide a separate read-only rules tab beside the account tab in the Jira assistant sidebar page, with no rule editor and no display preferences. It SHALL explain the approval, ownership, duration, duplicate, scheduling, adjustment and postflight rules.

#### Scenario: Review the current rules without changing settings
- **WHEN** the operator opens the rules tab from the Jira assistant sidebar page
- **THEN** the system displays the fixed rules without edit or save controls and switching back keeps the account view

### Requirement: Verify business calendar and review committed worklogs
The system SHALL require actual daily comments, use a stable evening default or explicit start time, and exclude holidays from ranges using a verified calendar. The system SHALL report request usage and review affected visible months as well as each dispatched row; failed review SHALL NOT be reported as completed.

#### Scenario: Partial completion followed by failed month review
- **WHEN** one row has been read back but a later row stops the batch and the earlier row's month review fails
- **THEN** the receipt distinguishes the dispatch failure from the monthly review failure and no row is automatically dispatched again
