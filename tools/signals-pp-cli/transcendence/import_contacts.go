package cli

import (
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"

	"github.com/spf13/cobra"
	"signals-pp-cli/internal/client"
)

const (
	defaultImportBatchSize = 50
	maxImportBatchSize     = 50
	// maxImportRows bounds one invocation. It is a CLI guardrail only (the server has no
	// matching limit); rows still go to Signals in --batch-size chunks. 5,000 covers a full
	// event cohort (HackwithBay 4.0 is 603 rows) in one call (#567).
	maxImportRows = 5000
)

var contactImportTools = map[string]struct{}{
	"query_contacts":               {},
	"resolve_platform_claim":       {},
	"create_contact":               {},
	"enrich_contact":               {},
	"upsert_contact_identity":      {},
	"record_workflow_run_contacts": {},
	"query_niches":                 {},
	"query_events":                 {},
	"upsert_edge":                  {},
}

// eventContactRoles are the roles a contact can hold at an event (#564); --event-role takes one.
var eventContactRoles = []string{"registered_for", "attended", "spoke_at", "judged"}

type contactRow struct {
	// Key is the row's own `key` field; RowKey is Key or, without one, the 1-based row number.
	// The import result's mapping is keyed by RowKey.
	Key    string
	RowKey string
	// Line is where the row starts in a CSV file; 0 in a JSON file.
	Line int
	// WithoutName says why the row names nobody. Such a row is only reported (import_unnamed_rows.go).
	WithoutName string
	// FileColumns names columns of a CSV file that has none called name, for the note.
	FileColumns string
	// ContactID, when the row carries one (e.g. from an earlier run's mapping), forces the
	// match to that contact (#582).
	ContactID             string
	Name                  string
	Company               string
	Title                 string
	Email                 string
	Platform              string
	PlatformUserID        string
	PlatformHandle        string
	ProfileURL            string
	AvatarURL             string
	IdentityEvidenceToken string
	Notes                 string
	Bio                   string
	Headline              string
	Website               string
	Location              string
	// Tags are merged additively into the contact's JSON tag array.
	Tags []string
	// Provenance of the row's platform identity (#571). Nil when the row carries none.
	Provenance *identityProvenance
	// SecondaryIdentities are the row's further platform identities, from `identities[]`
	// (#567). Dedupe checks every one of them (#568), and they are written to the created or
	// matched contact with upsert_contact_identity.
	SecondaryIdentities []rowIdentity
	// RejectedIdentities are the identities dropped because the server would reject their
	// values (#569); see dropInvalidRowIdentities.
	RejectedIdentities []identityViolation
	// AllowUnusualHandle forwards --allow-unusual-handles to the identity writes.
	AllowUnusualHandle bool
	// Set only by the native LinkedIn Connections CSV reader, never inferred from a profile.
	LinkedInConnection bool
}

// identityProvenance mirrors the agent-tools `provenance` input: kind is required, sourceUrl
// and observedAt (unix seconds) are optional. The server owns the downgrade rule.
type identityProvenance struct {
	Kind       string
	SourceURL  string
	ObservedAt int64
}

var identityProvenanceKinds = map[string]struct{}{
	"self_declared":  {},
	"agent_verified": {},
	"inferred":       {},
}

func (p *identityProvenance) payload() map[string]any {
	out := map[string]any{"kind": p.Kind}
	if p.SourceURL != "" {
		out["sourceUrl"] = p.SourceURL
	}
	if p.ObservedAt > 0 {
		out["observedAt"] = p.ObservedAt
	}
	return out
}

type importContactsSummary struct {
	Success  bool     `json:"success"`
	Created  int      `json:"created"`
	Skipped  int      `json:"skipped"`
	Enriched int      `json:"enriched"`
	Failed   int      `json:"failed"`
	Errors   []string `json:"errors"`
	// Notes carries non-failure explanations (e.g. a row skipped because an
	// archived contact already holds the platform claim). Kept separate from
	// Errors so it never affects Success or the exit code.
	Notes []string `json:"notes"`
	// Conflicts counts rows skipped because their matches disagree (#568). They are a subset
	// of Skipped and are never created.
	Conflicts int `json:"conflicts"`
	// RowsWithoutName counts the rows that name nobody. They aren't among Skipped.
	RowsWithoutName int `json:"rowsWithoutName,omitempty"`
	// IdentitiesRejected counts identities dropped from rows because the server would reject
	// their values (#569). Each also has a note and sits on its row's rejectedIdentities.
	IdentitiesRejected int `json:"identitiesRejected,omitempty"`
	// Rows has one line per row, in file order, for real and dry runs alike; in a CSV file the rows
	// without a name come last. Without --dedupe, the rows with a name have the outcome "unchecked",
	// unless the import stopped before them.
	Rows []rowReport `json:"rows,omitempty"`
	// Mapping has one entry per row, keyed by rowKey (the row's `key`, else its row number):
	// the contact it created or matched, or null when the row was skipped or failed (#567).
	Mapping     map[string]rowMapping     `json:"mapping"`
	Attribution *importAttributionSummary `json:"attribution,omitempty"`
	// plan carries a dry run's planned writes across chunks (see dryRunPlan).
	plan *dryRunPlan
	// NicheMembers counts the rows attached to --niche (each created or matched contact).
	NicheMembers int `json:"nicheMembers,omitempty"`
	// nicheID, when set, gets a belongs_to_niche edge from every created or matched contact.
	nicheID string
	// EventMembers counts the rows linked to --event (each created or matched contact).
	EventMembers int `json:"eventMembers,omitempty"`
	// eventID, when set, gets an eventRole edge from every created or matched contact.
	eventID   string
	eventRole string
	// eventScope is the event's own scope from the preflight; a local_only event gets
	// local_only role edges so the membership is as private as the event.
	eventScope string
	// NamesNotCompared counts rows whose email address or "gmail" account an older Signals
	// looked up without comparing the name (#766).
	NamesNotCompared int `json:"namesNotCompared,omitempty"`
	// NotesNotStored counts rows whose notes the contact doesn't get (#119); notesOnOlder are
	// those that an older Signals leaves out.
	NotesNotStored int `json:"notesNotStored,omitempty"`
	notesOnOlder   int
	// takesNotes tells a dry run whether enrich_contact takes notes.
	takesNotes *notesCheck
	// PossibleDuplicates counts rows whose name matches an existing contact when nothing else
	// does (#582). They are a subset of Skipped unless --allow-possible-duplicates created them.
	PossibleDuplicates int `json:"possibleDuplicates"`
	// allowPossibleDuplicates is --allow-possible-duplicates.
	allowPossibleDuplicates bool
}

// rowMapping is one entry of the import result's rowKey → contactId mapping. ContactID is
// "row:<n>" in a dry run when the contact is the one row n would create.
type rowMapping struct {
	ContactID *string `json:"contactId"`
	Outcome   string  `json:"outcome"`
	Action    string  `json:"action"`
}

type importAttributionSummary struct {
	WorkflowRunID string  `json:"workflowRunId"`
	TemplateID    *string `json:"templateId"`
	Attributed    int     `json:"attributed"`
	CohortSize    int     `json:"cohortSize"`
}

type importAttributionState struct {
	summary *importAttributionSummary
	seen    map[string]struct{}
}

func newImportAttributionState(workflowRunID, templateID string) *importAttributionState {
	var templateIDValue *string
	if templateID != "" {
		templateIDValue = &templateID
	}
	return &importAttributionState{
		summary: &importAttributionSummary{
			WorkflowRunID: workflowRunID,
			TemplateID:    templateIDValue,
		},
		seen: map[string]struct{}{},
	}
}

func (state *importAttributionState) applyResult(result map[string]any) {
	if templateID, ok := nonEmptyString(result["templateId"]); ok {
		state.summary.TemplateID = &templateID
	}
	if cohortSize, ok := result["cohortSize"].(float64); ok {
		state.summary.CohortSize = int(cohortSize)
	}
}

func (state *importAttributionState) add(ids []string) {
	for _, id := range ids {
		if id == "" {
			continue
		}
		state.seen[id] = struct{}{}
	}
	state.summary.Attributed = len(state.seen)
}

// contactMatch is the result of a dedupe lookup.
//
// Archived matters because the claim guard behind upsert_contact_identity does not
// filter archived contacts, so an archived owner still blocks the identity we would
// attach. OrgID matters because a platform account can be claimed by an org identity
// as well, which blocks a contact identity just as hard.
type contactMatch struct {
	ID           string
	Archived     bool
	OrgID        string
	CandidateIDs []string
	// notHeld: see identityClaim.
	notHeld bool
}

// matched reports whether the row resolved to an existing owner of any kind.
// Every consumer deciding "create or not" must branch on this rather than on ID
// alone, or a new claimant kind silently reverts to creating a duplicate — which
// is what happened to reconcile when org claims were added.
func (m contactMatch) matched() bool {
	return m.ID != "" || m.OrgID != "" || len(m.CandidateIDs) > 0
}

func (m contactMatch) ambiguous() bool {
	return len(m.CandidateIDs) > 1
}

type agentToolInvoker func(tool string, input map[string]any) (map[string]any, error)

func newImportContactsCmd(flags *rootFlags) *cobra.Command {
	var filePath string
	var dedupe bool
	var dryRun bool
	var batchSize int
	var limit int
	var workflowRunID string
	var templateID string
	var nicheID string
	var eventID string
	var eventRole string
	var allowUnusualHandles bool
	var allowPossibleDuplicates bool

	cmd := &cobra.Command{
		Use:   "contacts",
		Short: "Import contacts from staged CSV or JSON",
		Long: `Read workflow-runs/<runId>/contacts.csv or contacts.json, dedupe, and
create or enrich contacts via agent-tools invoke.

With --dedupe, every platform identity on a row and its email are checked
against existing contacts. A row is a match (one existing contact, which
is updated), a conflict (the matches point at different contacts, or an org
holds the account; skipped, never created) or new (created). The "rows"
output lists each row's outcome, the matched contact and the identity that
matched.

Two people can share an email address, so an email, and a gmail account
named by an address or by a handle without an ID, normally only match a
contact whose name fits. A matched contact without a name normally gets the
row's, and a short name such as "Hill" is normally completed when the name
fits, also when an account or the row's contactId found the contact. The
next person with the address is then normally somebody else. "reason" says
so. A full name stays. Digits, c with digits and takeout:… are IDs of one
person's account, whatever the name. Signals compares the names. An older
Signals doesn't: then an address counts whatever the name, and
"namesNotCompared" counts the rows with an email address or a gmail account
whose name it didn't compare. A row whose name is only an address or
"Unknown" goes by the address.

--dry-run runs the same read-only lookups and reports the same
classification, writing nothing; a row that belongs to the person of an
earlier row matches that row, named "row:<n>", as the real run would match
the contact it creates. Conflicts are skipped, not failed: they do not
change the exit code, so read "conflicts".

A row nothing above matches, but whose name is the same as an existing
contact's (case, accents, punctuation, honorifics and suffixes ignored), is
a possible_duplicate (#582): skipped and counted in "possibleDuplicates",
with the contacts it shares the name with in "nameMatches". Pass
--allow-possible-duplicates to create such rows anyway. A row may carry
contactId (JSON key or CSV column, e.g. from an earlier run's mapping):
it then matches that contact, archived or not, and is never created; a
contactId that names no contact fails the row. One that names a contact
merged into another is skipped, with that contact in "mergedIntoContactId":
use it instead. contactId needs --dedupe.

Rows may carry several identities, profile fields and tags (#567): JSON keys
(or CSV columns) key, bio, headline, website, location, tags and
identities. identities is an array of {platform, platformUserId | handle,
url, provenance}; in CSV the identities cell is that JSON array and the
tags cell a JSON array or a ";"-separated list. The legacy platform /
platform_user_id / platform_handle columns are the primary identity and
identities adds to it; without them identities[0] is the primary. Each
further identity is attached with upsert_contact_identity; one already held
by another contact makes the row a conflict.

notes are stored on a new contact. On one that is there they are added below
the notes it has, once. A row's "notes" says stored or not_stored. Update
Signals before you import a file with notes. No page of Signals shows notes,
and get_contact doesn't return them.

--niche <id> adds every created or matched contact to that niche
(belongs_to_niche; rerunning is a no-op). A niche that does not exist stops
the import before any row is written.

--event <id> links every created or matched contact to that event with
--event-role (registered_for, attended, spoke_at or judged; default
registered_for). Rerunning is a no-op, and an event that does not exist stops
the import before any row is written. Run it once per role.

The result's "mapping" has one entry per row, keyed by the row's key (else
its row number): the contact it created or matched, or null when skipped.

A row without a name isn't imported and normally doesn't stop the others: "rows" has
it with the outcome no_name and a reason, and "rowsWithoutName" counts these
rows. When another row already has its key or number, it has no entry of its
own in "mapping". In a CSV file these rows come behind the others, which keep
their numbers, and "line" says where each row starts in the file. Empty lines
and rows with only empty cells don't count. A JSON file with rows, but none
with a name, is refused.

If the import stops halfway because the run can't record its contacts, the
rows with a name after that have the outcome not_reached.

One invocation takes up to 5000 rows and sends them in --batch-size chunks.

An identity whose account value Signals would reject (a LinkedIn URL in the
X field, invalid syntax, "in", "hi", "notwitter") is dropped from its row
before dedupe and listed in the row's rejectedIdentities; the rest of the row
is imported. --allow-unusual-handles keeps very short and placeholder-looking
values. URLs from another platform and invalid syntax are always dropped.

Optional identity provenance per row: CSV columns provenance_kind
(self_declared | agent_verified | inferred), provenance_source_url and
provenance_observed_at (unix seconds), or a JSON "provenance" object with
kind, sourceUrl and observedAt. A weaker kind never replaces a stronger one
already stored on the identity.

CSV headers are case-insensitive, and the camelCase spellings JSON rows use
(platformUserId, platformHandle, profileUrl, avatarUrl,
identityEvidenceToken, provenanceKind, ...) are read as the snake_case
columns. When a CSV has both spellings of a column, the snake_case column
is used and a warning on stderr names the ignored header.`,
		Example: `  signals-pp-cli import contacts --file workflow-runs/run_1/contacts.csv --dedupe
  signals-pp-cli import contacts --file cohort.json --dedupe --niche <nicheId> --dry-run
  signals-pp-cli import contacts --file attendees.csv --dedupe --event <eventId> --event-role attended`,
		RunE: func(cmd *cobra.Command, args []string) error {
			if filePath == "" {
				return usageErr(fmt.Errorf("required flag \"file\" not set"))
			}
			if err := validateImportAttributionFlags(workflowRunID, templateID); err != nil {
				return err
			}
			nicheID = strings.TrimSpace(nicheID)
			if cmd.Flags().Changed("niche") && nicheID == "" {
				return usageErr(fmt.Errorf("--niche needs a niche ID"))
			}
			eventID = strings.TrimSpace(eventID)
			eventRole = strings.TrimSpace(eventRole)
			if cmd.Flags().Changed("event") && eventID == "" {
				return usageErr(fmt.Errorf("--event needs an event ID"))
			}
			if cmd.Flags().Changed("event-role") && eventID == "" {
				return usageErr(fmt.Errorf("--event-role needs --event"))
			}
			if err := validateEventRole(eventRole); err != nil {
				return err
			}
			if batchSize <= 0 {
				batchSize = defaultImportBatchSize
			}
			if batchSize > maxImportBatchSize {
				return usageErr(fmt.Errorf("--batch-size max is %d", maxImportBatchSize))
			}
			if limit < 0 {
				return usageErr(fmt.Errorf("--limit must be >= 0"))
			}
			if limit == 0 {
				limit = maxImportRows
			}
			if limit > maxImportRows {
				return usageErr(fmt.Errorf("--limit max is %d rows per invocation", maxImportRows))
			}

			rows, err := readContactRows(filePath, limit, cmd.ErrOrStderr())
			if err != nil {
				if os.IsNotExist(err) {
					return notFoundErr(fmt.Errorf("file not found: %s", filePath))
				}
				return usageErr(err)
			}
			dropInvalidRowIdentities(rows, allowUnusualHandles)
			if !dedupe {
				if err := rejectForcedContactIDs(rows); err != nil {
					return err
				}
			}

			c, err := flags.newClient()
			if err != nil {
				return err
			}
			c.DryRun = dryRun || flags.dryRun
			invoke, err := newImportInvoker(cmd, flags, c)
			if err != nil {
				return err
			}

			summary := importContactsSummary{
				Success:   true,
				Errors:    []string{},
				Notes:     []string{},
				nicheID:   nicheID,
				eventID:   eventID,
				eventRole: eventRole,

				allowPossibleDuplicates: allowPossibleDuplicates,
			}
			if c.DryRun {
				readClient, err := flags.newClient()
				if err != nil {
					return err
				}
				readClient.DryRun = false
				summary.takesNotes = newNotesCheck(cmd, readClient, flags)
			}
			preflightFailed, terminalErr := runContactImportWithInvoker(
				rows,
				batchSize,
				dedupe,
				c.DryRun,
				workflowRunID,
				templateID,
				&summary,
				invoke,
			)
			if preflightFailed {
				return terminalErr
			}

			if summary.Failed > 0 {
				summary.Success = false
			}
			if summary.NamesNotCompared > 0 {
				summary.Notes = append(summary.Notes, fmt.Sprintf(
					"%d row(s) with an email address or Gmail account: this Signals didn't compare the name, so an address counted whatever the name; update Signals to have names compared",
					summary.NamesNotCompared,
				))
			}
			if summary.notesOnOlder > 0 {
				summary.Notes = append(summary.Notes, fmt.Sprintf(
					"%d row(s) with notes for a contact that is there already: not stored; update Signals before you import a file with notes, then import this one again",
					summary.notesOnOlder,
				))
			}

			summary.Notes = summary.takesNotes.addReason(summary.Notes)
			summary.Notes = addWithoutNameNote(summary.Notes, rows)

			payload, err := json.Marshal(summary)
			if err != nil {
				return err
			}
			fmt.Println(string(payload))
			if terminalErr != nil {
				return terminalErr
			}
			if summary.Failed > 0 {
				return apiErr(fmt.Errorf("%d row(s) failed", summary.Failed))
			}
			return nil
		},
	}

	cmd.Flags().StringVar(&filePath, "file", "", "Path to contacts.csv or contacts.json")
	cmd.Flags().BoolVar(&dedupe, "dedupe", false, "Match rows to existing contacts by email and name, and by every platform identity; skip conflicts")
	cmd.Flags().BoolVar(&dryRun, "dry-run", false, "Preview without mutating Signals (dedupe lookups still run)")
	cmd.Flags().IntVar(&batchSize, "batch-size", defaultImportBatchSize, "Rows per invoke chunk (max 50)")
	cmd.Flags().IntVar(&limit, "limit", 0, fmt.Sprintf("Max rows to process (default and hard cap %d)", maxImportRows))
	cmd.Flags().StringVar(&nicheID, "niche", "", "Add every created or matched contact to this niche (belongs_to_niche)")
	cmd.Flags().StringVar(&eventID, "event", "", "Link every created or matched contact to this event with --event-role")
	cmd.Flags().StringVar(&eventRole, "event-role", "registered_for", "Role for --event: registered_for, attended, spoke_at or judged")
	cmd.Flags().BoolVar(&allowUnusualHandles, "allow-unusual-handles", false, "Keep very short and placeholder-looking handles (x, hi, none) instead of dropping them; URLs from another platform and invalid syntax are still dropped")
	cmd.Flags().BoolVar(&allowPossibleDuplicates, "allow-possible-duplicates", false, "With --dedupe, create rows whose name matches an existing contact when no email or identity does (possible_duplicate); by default they are skipped")
	cmd.Flags().StringVar(&workflowRunID, "workflow-run-id", "", "Attribute imported contacts to this workflow run")
	cmd.Flags().StringVar(&templateID, "template-id", "", "Template for --workflow-run-id")

	return cmd
}

func validateImportAttributionFlags(workflowRunID, templateID string) error {
	if templateID != "" && workflowRunID == "" {
		return usageErr(fmt.Errorf("--template-id requires --workflow-run-id"))
	}
	return nil
}

func runContactImportWithInvoker(
	rows []contactRow,
	batchSize int,
	dedupe bool,
	dryRun bool,
	workflowRunID string,
	templateID string,
	summary *importContactsSummary,
	invoke agentToolInvoker,
) (preflightFailed bool, terminalErr error) {
	if summary.nicheID != "" {
		// Fail fast: a missing niche must stop the import before any row is written.
		if err := assertNicheExists(summary.nicheID, invoke); err != nil {
			return true, err
		}
	}
	if summary.eventID != "" {
		// Fail fast, as for --niche: a missing event stops the import before any row is written.
		if err := assertEventExists(summary, invoke); err != nil {
			return true, err
		}
	}
	var attribution *importAttributionState
	if workflowRunID != "" {
		attribution = newImportAttributionState(workflowRunID, templateID)
		summary.Attribution = attribution.summary
		if !dryRun {
			result, err := recordWorkflowRunContacts(workflowRunID, templateID, nil, invoke)
			if err != nil {
				return true, err
			}
			attribution.applyResult(result)
		}
	}

	for start := 0; start < len(rows); start += batchSize {
		end := start + batchSize
		if end > len(rows) {
			end = len(rows)
		}
		if err := importAttributedContactChunkWithInvoker(
			rows[start:end],
			dedupe,
			dryRun,
			workflowRunID,
			templateID,
			attribution,
			summary,
			invoke,
		); err != nil {
			for _, row := range rows[end:] {
				summary.leaveOut(row, rowOutcomeNotReached, "the import stopped before this row")
			}
			return false, err
		}
	}

	return false, nil
}

// readContactRows reads the --file rows. Warnings about the file (a CSV column read twice) go to
// warn, one per line.
func readContactRows(filePath string, limit int, warn io.Writer) ([]contactRow, error) {
	path := filePath
	if !filepath.IsAbs(path) {
		if cwd, err := os.Getwd(); err == nil {
			path = filepath.Join(cwd, filePath)
		}
	}

	var rows []contactRow
	var err error
	ext := strings.ToLower(filepath.Ext(path))
	switch ext {
	case ".json":
		rows, err = readContactJSON(path, limit)
	case ".csv":
		rows, err = readContactCSV(path, limit, warn)
	default:
		return nil, fmt.Errorf("unsupported file type %q (use .csv or .json)", ext)
	}
	if err != nil {
		return nil, err
	}
	if err := assignRowKeys(rows); err != nil {
		return nil, err
	}
	return rows, nil
}

func readContactJSON(path string, limit int) ([]contactRow, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var raw []map[string]any
	if err := json.Unmarshal(data, &raw); err != nil {
		return nil, fmt.Errorf("parsing JSON: %w", err)
	}
	if len(raw) > limit {
		return nil, usageErr(fmt.Errorf("file has %d rows; max %d per invocation", len(raw), limit))
	}
	rows := make([]contactRow, 0, len(raw))
	named := 0
	for index, item := range raw {
		if rowNameOf(item) == "" {
			rows = append(rows, rowWithoutName(item))
			continue
		}
		row, err := mapContactRow(item)
		if err != nil {
			return nil, fmt.Errorf("row %d: %w", index+1, err)
		}
		rows = append(rows, row)
		named++
	}
	// Nearly always the name is in a field that is called otherwise.
	if len(rows) > 0 && named == 0 {
		return nil, usageErr(fmt.Errorf("each contact requires name, and no row has one"))
	}
	return rows, nil
}

func readContactCSV(path string, limit int, warn io.Writer) ([]contactRow, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	reader := csv.NewReader(f)
	reader.TrimLeadingSpace = true
	// A LinkedIn Notes preamble has a different width from the actual table.
	reader.FieldsPerRecord = -1
	header, err := reader.Read()
	if err != nil {
		return nil, fmt.Errorf("reading CSV header: %w", err)
	}
	// Excel's "CSV UTF-8" starts the file with a byte-order mark, which encoding/csv keeps in the
	// first header cell; left there, that column never matches, and with name first every row is
	// skipped as nameless.
	if len(header) > 0 {
		header[0] = strings.TrimPrefix(header[0], "\ufeff")
	}
	if len(header) > 0 && strings.HasPrefix(strings.ToLower(strings.TrimSpace(header[0])), "notes:") {
		for {
			candidate, scanErr := reader.Read()
			if scanErr != nil {
				// A generic CSV may have a Notes: column too. Restore its original
				// header and re-read the data if no LinkedIn header was found. From the start,
				// so that the reader still counts the lines of the file.
				if _, err := f.Seek(0, io.SeekStart); err != nil {
					return nil, fmt.Errorf("restoring CSV after Notes header scan: %w", err)
				}
				reader = csv.NewReader(f)
				reader.TrimLeadingSpace = true
				if _, err := reader.Read(); err != nil {
					return nil, fmt.Errorf("reading CSV header: %w", err)
				}
				break
			}
			if isLinkedInConnectionsHeader(candidate) {
				header = candidate
				break
			}
		}
	}
	linkedinConnections := isLinkedInConnectionsHeader(header)
	// Keep the existing table-width validation after the optional preamble.
	reader.FieldsPerRecord = len(header)
	colIndex, ignored := csvColumnIndex(header)
	for _, alias := range ignored {
		fmt.Fprintf(warn, "warning: CSV header %q ignored: the file also has the %s column, which is used\n", alias.header, alias.column)
	}

	_, hasNameColumn := colIndex["name"]
	columnsForNote := firstColumns(header)
	var rows, withoutName []contactRow
	for {
		record, err := reader.Read()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("reading CSV row: %w", err)
		}
		if strings.TrimSpace(strings.Join(record, "")) == "" {
			continue // like an empty line; Excel writes such rows behind the last one
		}
		line, _ := reader.FieldPos(0)
		item := map[string]any{}
		for key, idx := range colIndex {
			if idx < len(record) {
				item[key] = strings.TrimSpace(record[idx])
			}
		}
		if linkedinConnections {
			item["name"] = strings.TrimSpace(fmt.Sprint(item["first name"]) + " " + fmt.Sprint(item["last name"]))
			item["email"] = item["email address"]
			item["title"] = item["position"]
			profileURL, _ := item["url"].(string)
			parsed, parseErr := url.Parse(profileURL)
			if parseErr == nil && (parsed.Scheme == "https" || parsed.Scheme == "http") &&
				(parsed.Hostname() == "linkedin.com" || strings.HasSuffix(parsed.Hostname(), ".linkedin.com")) {
				// Keep the exported spelling, as the dashboard CSV importer does. Path is
				// decoded by net/url; using it would change an encoded vanity account key.
				rawPath := strings.TrimPrefix(profileURL, parsed.Scheme+"://"+parsed.Host)
				account := ""
				if strings.HasPrefix(rawPath, "/in/") {
					account = pathSplit.Split(strings.TrimPrefix(rawPath, "/in/"), 2)[0]
				}
				if account != "" {
					item["platform"] = "linkedin"
					item["platform_user_id"] = account
					item["profile_url"] = profileURL
				}
			}
		}
		if rowNameOf(item) == "" {
			row := rowWithoutName(item)
			row.Line = line
			if !hasNameColumn && !linkedinConnections {
				row.WithoutName, row.FileColumns = noNameColumn, columnsForNote
			}
			withoutName = append(withoutName, row)
			continue
		}
		row, err := mapContactRow(item)
		if err != nil {
			return nil, fmt.Errorf("line %d: %w", line, err)
		}
		row.Line = line
		row.LinkedInConnection = linkedinConnections
		if len(rows) >= limit {
			return nil, usageErr(fmt.Errorf("file exceeds %d rows; split the import", limit))
		}
		rows = append(rows, row)
	}
	// Behind the others, so that these keep the numbers they have without them.
	return append(rows, withoutName...), nil
}

func isLinkedInConnectionsHeader(header []string) bool {
	columns := map[string]bool{}
	for _, name := range header {
		columns[csvHeaderKey(name)] = true
	}
	return columns["first name"] && columns["last name"] && columns["connected on"]
}

// ignoredCSVAlias is a camelCase header the reader skipped because the snake_case column is there too.
type ignoredCSVAlias struct{ header, column string }

// csvColumnIndex maps each column the row reader looks up to its position in the header. A
// camelCase alias (platformUserId) is read as its snake_case column, except when the header also
// has that snake_case column: then the snake_case column wins wherever it sits, as it did before
// the aliases existed (an alias was an unknown column), and the alias is returned as ignored. Two
// headers for the same column otherwise keep the old rule: the later one wins.
func csvColumnIndex(header []string) (map[string]int, []ignoredCSVAlias) {
	colIndex := map[string]int{}
	aliasHeader := map[string]string{} // column -> the alias header it is currently read from
	var ignored []ignoredCSVAlias
	for i, name := range header {
		column := normalizeColumn(name)
		if column != csvHeaderKey(name) { // a camelCase alias
			if _, seen := colIndex[column]; seen && aliasHeader[column] == "" {
				ignored = append(ignored, ignoredCSVAlias{header: strings.TrimSpace(name), column: column})
				continue
			}
			colIndex[column] = i
			aliasHeader[column] = strings.TrimSpace(name)
			continue
		}
		if alias := aliasHeader[column]; alias != "" {
			ignored = append(ignored, ignoredCSVAlias{header: alias, column: column})
			delete(aliasHeader, column)
		}
		colIndex[column] = i
	}
	return colIndex, ignored
}

// csvHeaderKey is a header as the reader compares it: trimmed, lowercased, - read as _.
func csvHeaderKey(name string) string {
	return strings.ReplaceAll(strings.ToLower(strings.TrimSpace(name)), "-", "_")
}

func normalizeColumn(name string) string {
	key := csvHeaderKey(name)
	if snake, ok := csvCamelCaseColumns[key]; ok {
		return snake
	}
	return key
}

// csvCamelCaseColumns maps a lowercased camelCase header (platformUserId arrives as
// platformuserid) to the snake_case column the row reader looks up, so a CSV can use the
// spellings a JSON row uses. The snake_case headers are unchanged.
var csvCamelCaseColumns = func() map[string]string {
	aliases := map[string]string{}
	for _, snake := range []string{
		"platform_user_id", "platform_handle", "profile_url", "avatar_url", "identity_evidence_token",
		"provenance_kind", "provenance_source_url", "provenance_observed_at",
	} {
		aliases[strings.ReplaceAll(snake, "_", "")] = snake
	}
	return aliases
}()

func mapContactRow(item map[string]any) (contactRow, error) {
	get := func(keys ...string) string {
		for _, key := range keys {
			if v, ok := item[key]; ok {
				if s, ok := v.(string); ok {
					return strings.TrimSpace(s)
				}
			}
		}
		return ""
	}
	row := contactRow{
		Name:                  get("name"),
		Company:               get("company"),
		Title:                 get("title"),
		Email:                 normalizeEmail(get("email")),
		Platform:              strings.ToLower(get("platform")),
		PlatformUserID:        get("platform_user_id", "platformUserId"),
		PlatformHandle:        get("platform_handle", "platformHandle"),
		ProfileURL:            get("profile_url", "profileUrl"),
		AvatarURL:             get("avatar_url", "avatarUrl"),
		IdentityEvidenceToken: get("identity_evidence_token", "identityEvidenceToken"),
		Notes:                 get("notes"),
		Bio:                   get("bio"),
		Headline:              get("headline"),
		Website:               get("website"),
		Location:              get("location"),
	}
	var err error
	if row.ContactID, err = readRowContactID(item); err != nil {
		return contactRow{}, err
	}
	if row.Email != "" && !strings.Contains(row.Email, "@") {
		return contactRow{}, usageErr(fmt.Errorf("invalid email %q", row.Email))
	}
	if row.Platform != "" && !isSignalsPlatform(row.Platform) {
		return contactRow{}, unsupportedPlatformErr(row.Name, "platform", row.Platform)
	}
	provenance, err := mapRowProvenance(item, get)
	if err != nil {
		return contactRow{}, err
	}
	row.Provenance = provenance
	if row.Key, err = readRowKey(item); err != nil {
		return contactRow{}, err
	}
	if row.Tags, err = readRowTags(item); err != nil {
		return contactRow{}, err
	}
	identities, err := readRowIdentities(item)
	if err != nil {
		return contactRow{}, err
	}
	if err := applyRowIdentities(&row, identities); err != nil {
		return contactRow{}, err
	}
	return row, nil
}

// mapRowProvenance reads either a nested JSON "provenance" object or flat
// provenance_* columns. Returns nil when the row has no provenance at all.
func mapRowProvenance(item map[string]any, get func(keys ...string) string) (*identityProvenance, error) {
	kind := get("provenance_kind", "provenanceKind")
	sourceURL := get("provenance_source_url", "provenanceSourceUrl")
	observedAt := item["provenance_observed_at"]
	if observedAt == nil {
		observedAt = item["provenanceObservedAt"]
	}
	// A malformed provenance value is a usage error, never silently dropped: the row would
	// import without the provenance it supplied.
	var nested map[string]any
	switch v := item["provenance"].(type) {
	case nil:
	case map[string]any:
		nested = v
	case string:
		if strings.TrimSpace(v) != "" {
			return nil, usageErr(fmt.Errorf("provenance must be a JSON object with kind, sourceUrl and observedAt (in CSV, use the provenance_* columns)"))
		}
	default:
		return nil, usageErr(fmt.Errorf("provenance must be a JSON object with kind, sourceUrl and observedAt, not %s", jsonQuote(fmt.Sprint(v))))
	}
	if nested != nil {
		nestedGet := func(keys ...string) (string, error) {
			for _, key := range keys {
				raw, present := nested[key]
				if !present || raw == nil {
					continue
				}
				s, ok := raw.(string)
				if !ok {
					return "", usageErr(fmt.Errorf("provenance.%s must be a string", key))
				}
				return strings.TrimSpace(s), nil
			}
			return "", nil
		}
		v, err := nestedGet("kind")
		if err != nil {
			return nil, err
		}
		if v != "" {
			kind = v
		}
		if v, err = nestedGet("sourceUrl", "source_url"); err != nil {
			return nil, err
		}
		if v != "" {
			sourceURL = v
		}
		if v, ok := nested["observedAt"]; ok {
			observedAt = v
		} else if v, ok := nested["observed_at"]; ok {
			observedAt = v
		}
	}

	observed, err := parseObservedAt(observedAt)
	if err != nil {
		return nil, err
	}
	if kind == "" {
		if sourceURL != "" || observed != 0 {
			return nil, usageErr(fmt.Errorf("provenance source URL or observed-at given without provenance_kind"))
		}
		return nil, nil
	}
	if _, ok := identityProvenanceKinds[kind]; !ok {
		return nil, usageErr(fmt.Errorf(
			"invalid provenance_kind %q (use self_declared, agent_verified or inferred)", kind,
		))
	}
	if err := checkProvenanceSourceURL(sourceURL); err != nil {
		return nil, err
	}
	return &identityProvenance{Kind: kind, SourceURL: sourceURL, ObservedAt: observed}, nil
}

// Mirrors the server's identityProvenanceInputSchema (src/lib/agent-tools/schemas.ts) so a row it
// would reject fails the whole import up front instead of failing that row's write midway.
const (
	provenanceSourceURLMaxLength = 2048
	provenanceObservedAtMax      = 9_999_999_999
)

func checkProvenanceSourceURL(sourceURL string) error {
	if sourceURL == "" {
		return nil
	}
	if len(utf16.Encode([]rune(sourceURL))) > provenanceSourceURLMaxLength {
		return usageErr(fmt.Errorf("provenance source URL is longer than %d characters", provenanceSourceURLMaxLength))
	}
	parsed, err := url.Parse(sourceURL)
	if err != nil || parsed.Host == "" || (!strings.EqualFold(parsed.Scheme, "http") && !strings.EqualFold(parsed.Scheme, "https")) {
		return usageErr(fmt.Errorf("invalid provenance source URL %q (an http(s) URL)", sourceURL))
	}
	return nil
}

func parseObservedAt(value any) (int64, error) {
	switch v := value.(type) {
	case nil:
		return 0, nil
	case string:
		trimmed := strings.TrimSpace(v)
		if trimmed == "" {
			return 0, nil
		}
		parsed, err := strconv.ParseInt(trimmed, 10, 64)
		if err != nil || parsed <= 0 || parsed > provenanceObservedAtMax {
			return 0, usageErr(fmt.Errorf("invalid provenance_observed_at %q (unix seconds, not milliseconds)", v))
		}
		return parsed, nil
	case float64:
		if v <= 0 || v != math.Trunc(v) || v > provenanceObservedAtMax {
			return 0, usageErr(fmt.Errorf("invalid provenance observedAt %v (unix seconds, not milliseconds)", v))
		}
		return int64(v), nil
	default:
		return 0, usageErr(fmt.Errorf("invalid provenance observedAt %v (unix seconds)", v))
	}
}

func importContactChunk(
	cmd *cobra.Command,
	c *client.Client,
	flags *rootFlags,
	rows []contactRow,
	dedupe bool,
	workflowRunID string,
	templateID string,
	attribution *importAttributionState,
	summary *importContactsSummary,
) error {
	return importAttributedContactChunkWithInvoker(rows, dedupe, c.DryRun, workflowRunID, templateID, attribution, summary, func(tool string, input map[string]any) (map[string]any, error) {
		return invokeAgentTool(cmd, c, flags, tool, input)
	})
}

func importContactChunkWithInvoker(
	rows []contactRow,
	dedupe bool,
	dryRun bool,
	summary *importContactsSummary,
	invoke agentToolInvoker,
) error {
	return importAttributedContactChunkWithInvoker(rows, dedupe, dryRun, "", "", nil, summary, invoke)
}

func importAttributedContactChunkWithInvoker(
	rows []contactRow,
	dedupe bool,
	dryRun bool,
	workflowRunID string,
	templateID string,
	attribution *importAttributionState,
	summary *importContactsSummary,
	invoke agentToolInvoker,
) error {
	chunkContactIDs := make([]string, 0, len(rows))
	chunkSeen := map[string]struct{}{}
	attribute := func(contactID string) {
		if dryRun || workflowRunID == "" || contactID == "" {
			return
		}
		if _, exists := chunkSeen[contactID]; exists {
			return
		}
		chunkSeen[contactID] = struct{}{}
		chunkContactIDs = append(chunkContactIDs, contactID)
	}

	lookup := invoke
	if dryRun && dedupe {
		if summary.plan == nil {
			summary.plan = newDryRunPlan()
		}
		lookup = summary.plan.invoker(invoke)
	}

	for _, row := range rows {
		if row.WithoutName != "" {
			summary.leaveOut(row, rowOutcomeNoName, row.WithoutName)
			continue
		}
		index := len(summary.Rows) + 1
		report := importRow(index, row, dedupe, dryRun, workflowRunID, templateID, summary, attribute, lookup, invoke)
		for _, rejected := range row.RejectedIdentities {
			summary.IdentitiesRejected++
			summary.Notes = append(summary.Notes, rejectedIdentityNote(row, rejected))
		}
		summary.Rows = append(summary.Rows, report)
		summary.addMapping(row, report)
	}

	if len(chunkContactIDs) > 0 {
		if attribution != nil {
			attribution.add(chunkContactIDs)
		}
		result, err := recordWorkflowRunContacts(workflowRunID, templateID, chunkContactIDs, invoke)
		if err != nil {
			summary.Success = false
			summary.Errors = append(summary.Errors, fmt.Sprintf("workflow attribution: %v", err))
			return apiErr(fmt.Errorf("recording workflow attribution: %w", err))
		}
		if attribution != nil {
			attribution.applyResult(result)
		}
	}
	return nil
}

// importRow classifies one row (with --dedupe), carries out its planned action and reports it.
// lookup answers the dedupe reads (with a dry run's planned writes layered on); invoke makes
// every call, writes included.
func importRow(
	index int,
	row contactRow,
	dedupe bool,
	dryRun bool,
	workflowRunID string,
	templateID string,
	summary *importContactsSummary,
	attribute func(contactID string),
	lookup agentToolInvoker,
	invoke agentToolInvoker,
) rowReport {
	match := rowMatch{Outcome: rowOutcomeUnchecked}
	action := rowActionCreate
	if dedupe {
		classified, err := classifyContactRow(row, lookup)
		if err != nil {
			// A failed lookup fails the row in a dry run too: counting it as a create would
			// promise something the real run might refuse.
			summary.Failed++
			summary.Errors = append(summary.Errors, err.Error())
			report := newRowReport(index, row, rowMatch{}, rowActionFailed)
			report.Error = err.Error()
			return report
		}
		match = classified
		action = plannedRowAction(match, summary.allowPossibleDuplicates)
	}
	if match.Outcome == rowOutcomePossibleDuplicate {
		summary.PossibleDuplicates++
	}
	if match.NamesNotCompared {
		summary.NamesNotCompared++
	}
	report := newRowReport(index, row, match, action)
	if dryRun {
		summary.addNotes(&report, summary.takesNotes.preview(row, action), true)
	}
	if summary.plan != nil {
		summary.plan.record(index, row, match, action)
	}
	fail := func(contactID string, err error) rowReport {
		summary.Failed++
		summary.Errors = append(summary.Errors, err.Error())
		report.Action = rowActionFailed
		report.ContactID = contactID
		report.Error = err.Error()
		return report
	}

	switch action {
	case rowActionSkip:
		// A conflict, an org-held account, or an archived owner. Never create:
		// upsert_contact_identity would reject the claim right after.
		summary.Skipped++
		if match.Outcome == rowOutcomeConflict {
			summary.Conflicts++
		}
		summary.Notes = append(summary.Notes, fmt.Sprintf("%s: %s", row.Name, match.Reason))
		// rows[] still names an archived owner; the mapping entry is null (see addMapping).
		return report
	case rowActionUpdate:
		contactID := match.ContactID
		result, err := enrichExistingContact(contactID, row, match, workflowRunID, templateID, true, invoke)
		if row.IdentityEvidenceToken == "" || result.IdentityCommitted {
			attribute(contactID)
		}
		if err != nil {
			return fail(contactID, err)
		}
		if result.Enriched {
			summary.Enriched++
		} else {
			summary.Skipped++
		}
		if !dryRun {
			summary.addNotes(&report, notesOfImportedRow(row, action, result.Notes), result.Notes == "")
		}
		if err := attachToNiche(contactID, summary, invoke); err != nil {
			return fail(contactID, err)
		}
		if err := attachToEvent(contactID, summary, invoke); err != nil {
			return fail(contactID, err)
		}
		return report
	default:
		contactID, err := createContactFromRow(row, dryRun, workflowRunID, templateID, invoke)
		if err != nil {
			return fail("", err)
		}
		if dryRun {
			contactID = plannedRowOwner(index)
		}
		summary.Created++
		attribute(contactID)
		report.ContactID = contactID
		result, err := enrichExistingContact(contactID, row, match, workflowRunID, templateID, false, invoke)
		if err != nil {
			// The contact exists; report it with the failure so a rerun can match it.
			return fail(contactID, err)
		}
		if result.Enriched {
			summary.Enriched++
		}
		if !dryRun {
			summary.addNotes(&report, notesOfImportedRow(row, action, result.Notes), false)
		}
		if err := attachToNiche(contactID, summary, invoke); err != nil {
			return fail(contactID, err)
		}
		if err := attachToEvent(contactID, summary, invoke); err != nil {
			return fail(contactID, err)
		}
		return report
	}
}

// addMapping records the row's rowKey → contactId entry: the contact it created or matched, or
// null when it was skipped or failed before reaching a contact.
func (summary *importContactsSummary) addMapping(row contactRow, report rowReport) {
	if summary.Mapping == nil {
		summary.Mapping = map[string]rowMapping{}
	}
	entry := rowMapping{Outcome: report.Outcome, Action: report.Action}
	if report.ContactID != "" && report.Action != rowActionSkip {
		contactID := report.ContactID
		entry.ContactID = &contactID
	}
	key := row.RowKey
	if key == "" && row.WithoutName != "" {
		return // another row has the key
	}
	if key == "" {
		key = fmt.Sprintf("%d", report.Row)
	}
	summary.Mapping[key] = entry
}

// assertNicheExists stops the import before any row when --niche names no niche.
func assertNicheExists(nicheID string, invoke agentToolInvoker) error {
	result, err := invoke("query_niches", map[string]any{
		"id":               nicheID,
		"includeLocalOnly": true,
		"pageSize":         1,
	})
	if err != nil {
		return err
	}
	niches, _ := result["niches"].([]any)
	for _, item := range niches {
		if niche, ok := item.(map[string]any); ok && niche["id"] == nicheID {
			return nil
		}
	}
	return notFoundErr(fmt.Errorf("niche %s not found; create it (upsert_niche) or fix --niche before importing", nicheID))
}

// attachToNiche adds the contact to --niche. upsert_edge updates an existing edge in place, so
// a rerun adds nothing.
func attachToNiche(contactID string, summary *importContactsSummary, invoke agentToolInvoker) error {
	if summary.nicheID == "" || contactID == "" {
		return nil
	}
	if _, err := invoke("upsert_edge", map[string]any{
		"srcType":  "contact",
		"srcId":    contactID,
		"dstType":  "niche",
		"dstId":    summary.nicheID,
		"edgeType": "belongs_to_niche",
		"source":   "import",
	}); err != nil {
		return err
	}
	summary.NicheMembers++
	return nil
}

func recordWorkflowRunContacts(
	workflowRunID string,
	templateID string,
	contactIDs []string,
	invoke agentToolInvoker,
) (map[string]any, error) {
	input := map[string]any{"runId": workflowRunID}
	if templateID != "" {
		input["templateId"] = templateID
	}
	if contactIDs != nil {
		input["contactIds"] = contactIDs
	}
	return invoke("record_workflow_run_contacts", input)
}

func invokeAgentTool(
	cmd *cobra.Command,
	c *client.Client,
	flags *rootFlags,
	tool string,
	input map[string]any,
) (map[string]any, error) {
	body := map[string]any{
		"tool":  tool,
		"input": input,
	}
	data, _, err := c.PostWithParams(cmd.Context(), "/api/agent-tools/invoke", nil, body)
	if err != nil {
		var responseErr *client.APIError
		if errors.As(err, &responseErr) {
			var envelope map[string]any
			if json.Unmarshal([]byte(responseErr.Body), &envelope) == nil {
				if success, ok := envelope["success"].(bool); ok && !success {
					_, envelopeErr := parseAgentToolEnvelope(tool, []byte(responseErr.Body))
					return nil, envelopeErr
				}
			}
		}
		return nil, classifyAPIError(err, flags)
	}
	if c.DryRun {
		return map[string]any{"dryRun": true, "tool": tool}, nil
	}
	return parseAgentToolEnvelope(tool, data)
}

func parseAgentToolEnvelope(tool string, data []byte) (map[string]any, error) {
	var envelope map[string]any
	if err := json.Unmarshal(data, &envelope); err != nil {
		return nil, apiErr(fmt.Errorf("decoding %s invoke response: %w", tool, err))
	}

	rawSuccess, exists := envelope["success"]
	if !exists {
		return nil, apiErr(fmt.Errorf("%s invoke response missing boolean success", tool))
	}
	success, ok := rawSuccess.(bool)
	if !ok {
		return nil, apiErr(fmt.Errorf("%s invoke response has non-boolean success", tool))
	}

	if !success {
		code, codeOK := nonEmptyString(envelope["code"])
		message, messageOK := nonEmptyString(envelope["error"])
		if !codeOK || !messageOK {
			return nil, apiErr(fmt.Errorf(
				"%s invoke failure missing usable code or error message",
				tool,
			))
		}
		if code == "VALIDATION_ERROR" {
			return nil, usageErr(fmt.Errorf("%s: %s", tool, message))
		}
		return nil, apiErr(fmt.Errorf("%s (%s): %s", tool, code, message))
	}

	rawResult, exists := envelope["result"]
	if !exists {
		return nil, apiErr(fmt.Errorf("%s invoke success response missing result object", tool))
	}
	result, ok := rawResult.(map[string]any)
	if !ok {
		return nil, apiErr(fmt.Errorf("%s invoke success response has non-object result", tool))
	}

	if _, covered := contactImportTools[tool]; covered {
		if legacyError, exists := result["error"]; exists {
			message, _ := nonEmptyString(legacyError)
			if message == "" {
				message = "legacy error result"
			}
			return nil, apiErr(fmt.Errorf(
				"%s returned %s inside a successful invoke response",
				tool,
				message,
			))
		}
	}

	if err := validateContactImportResult(tool, result); err != nil {
		return nil, err
	}
	return result, nil
}

func nonEmptyString(value any) (string, bool) {
	text, ok := value.(string)
	if !ok {
		return "", false
	}
	text = strings.TrimSpace(text)
	return text, text != ""
}

func validateContactImportResult(tool string, result map[string]any) error {
	switch tool {
	case "query_contacts":
		_, err := distinctContactIDs(result)
		return err
	case "resolve_platform_claim":
		_, err := platformClaimMatch(result)
		return err
	case "create_contact":
		if _, ok := nonEmptyString(result["id"]); !ok {
			return apiErr(fmt.Errorf("create_contact result missing non-empty string id"))
		}
	case "record_workflow_run_contacts":
		if _, ok := nonEmptyString(result["runId"]); !ok {
			return apiErr(fmt.Errorf("record_workflow_run_contacts result missing non-empty string runId"))
		}
		if _, ok := result["cohortSize"].(float64); !ok {
			return apiErr(fmt.Errorf("record_workflow_run_contacts result missing numeric cohortSize"))
		}
	}
	return nil
}

func normalizeEmail(email string) string {
	return strings.ToLower(strings.TrimSpace(email))
}

// distinctContactIDs returns every contact ID from an exact-filter query. The
// response is strict because a missing or mistyped ID changes dedupe behavior.
func distinctContactIDs(result map[string]any) ([]string, error) {
	contacts, ok := result["contacts"].([]any)
	if !ok {
		return nil, apiErr(fmt.Errorf("query_contacts result missing contacts array"))
	}
	seen := make(map[string]struct{}, len(contacts))
	for index, item := range contacts {
		contact, ok := item.(map[string]any)
		if !ok {
			return nil, apiErr(fmt.Errorf("query_contacts contacts[%d] is not an object", index))
		}
		id, ok := nonEmptyString(contact["id"])
		if !ok {
			return nil, apiErr(fmt.Errorf(
				"query_contacts contacts[%d] missing non-empty string id",
				index,
			))
		}
		seen[id] = struct{}{}
	}
	ids := make([]string, 0, len(seen))
	for id := range seen {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids, nil
}

func platformClaimMatch(result map[string]any) (contactMatch, error) {
	claimed, ok := result["claimed"].(bool)
	if !ok {
		return contactMatch{}, apiErr(fmt.Errorf(
			"resolve_platform_claim result missing boolean claimed",
		))
	}
	if !claimed {
		return contactMatch{}, nil
	}
	claimant, ok := result["claimant"].(map[string]any)
	if !ok {
		return contactMatch{}, apiErr(fmt.Errorf(
			"resolve_platform_claim claimed result missing claimant object",
		))
	}
	kind, ok := nonEmptyString(claimant["kind"])
	if !ok {
		return contactMatch{}, apiErr(fmt.Errorf(
			"resolve_platform_claim claimant missing non-empty string kind",
		))
	}
	switch kind {
	case "org":
		orgID, ok := nonEmptyString(claimant["orgId"])
		if !ok {
			return contactMatch{}, apiErr(fmt.Errorf(
				"resolve_platform_claim org claimant missing non-empty string orgId",
			))
		}
		return contactMatch{OrgID: orgID}, nil
	case "contact":
		contactID, ok := nonEmptyString(claimant["contactId"])
		if !ok {
			return contactMatch{}, apiErr(fmt.Errorf(
				"resolve_platform_claim contact claimant missing non-empty string contactId",
			))
		}
		archived, ok := claimant["archived"].(bool)
		if !ok {
			return contactMatch{}, apiErr(fmt.Errorf(
				"resolve_platform_claim contact claimant missing boolean archived",
			))
		}
		return contactMatch{
			ID:       contactID,
			Archived: archived,
		}, nil
	default:
		return contactMatch{}, apiErr(fmt.Errorf(
			"resolve_platform_claim claimant has unsupported kind %q",
			kind,
		))
	}
}

// isLikelyAvatarURL mirrors the server's AVATAR_LIKE_URL (src/lib/agent-tools/handlers.ts): an
// image extension may be followed by a query string, as in "…/photo.jpg?w=200".
func isLikelyAvatarURL(url string) bool {
	lower := strings.ToLower(url)
	if strings.Contains(lower, "pbs.twimg.com") ||
		strings.Contains(lower, "media.licdn.com") ||
		strings.Contains(lower, "avatars.githubusercontent.com") {
		return true
	}
	if query := strings.Index(lower, "?"); query >= 0 {
		lower = lower[:query]
	}
	return strings.HasSuffix(lower, ".jpg") ||
		strings.HasSuffix(lower, ".jpeg") ||
		strings.HasSuffix(lower, ".png") ||
		strings.HasSuffix(lower, ".webp") ||
		strings.HasSuffix(lower, ".gif")
}

func createContactFromRow(
	row contactRow,
	dryRun bool,
	workflowRunID string,
	templateID string,
	invoke agentToolInvoker,
) (string, error) {
	input := map[string]any{
		"name": row.Name,
	}
	if row.Company != "" {
		input["company"] = row.Company
	}
	if row.Title != "" {
		input["title"] = row.Title
	}
	if row.Email != "" {
		input["channels"] = []map[string]any{
			{
				"channelType": "email",
				"value":       row.Email,
				"isPrimary":   true,
			},
		}
	}
	if row.Platform != "" {
		input["platform"] = row.Platform
	}
	if row.PlatformUserID != "" {
		input["platformUserId"] = row.PlatformUserID
	}
	if row.PlatformHandle != "" {
		input["platformHandle"] = row.PlatformHandle
	}
	profileURL := row.ProfileURL
	avatarURL := row.AvatarURL
	if isLikelyAvatarURL(profileURL) {
		if avatarURL == "" {
			avatarURL = profileURL
		}
		profileURL = ""
	}
	if profileURL != "" {
		input["platformUrl"] = profileURL
	}
	if avatarURL != "" {
		input["avatarUrl"] = avatarURL
	}
	if row.Notes != "" {
		input["notes"] = row.Notes
	}
	for field, value := range map[string]string{
		"bio": row.Bio, "headline": row.Headline, "website": row.Website, "location": row.Location,
	} {
		if value != "" {
			input[field] = value
		}
	}
	if row.IdentityEvidenceToken != "" {
		input["identityEvidenceToken"] = row.IdentityEvidenceToken
	}
	if row.Provenance != nil && row.Platform != "" {
		input["provenance"] = row.Provenance.payload()
	}
	if row.AllowUnusualHandle && row.Platform != "" {
		input["allowUnusualHandle"] = true
	}
	if workflowRunID != "" {
		input["workflowRunId"] = workflowRunID
	}
	if templateID != "" {
		input["templateId"] = templateID
	}

	result, err := invoke("create_contact", input)
	if err != nil {
		return "", err
	}
	if dryRun {
		return "dry-run", nil
	}
	contactID, _ := result["id"].(string)
	if contactID == "" {
		return "", apiErr(fmt.Errorf("create_contact returned no id"))
	}
	return contactID, nil
}

type existingContactEnrichmentResult struct {
	Enriched          bool
	IdentityCommitted bool
	// Notes is what Signals said about the row's notes (notesInAnswer).
	Notes string
}

func enrichExistingContact(
	contactID string,
	row contactRow,
	match rowMatch,
	workflowRunID string,
	templateID string,
	includeIdentity bool,
	invoke agentToolInvoker,
) (existingContactEnrichmentResult, error) {
	result := existingContactEnrichmentResult{}
	// Validate and persist the evidence-gated identity before changing any other field on an
	// existing contact. A rejected Snowball row must leave the matched contact untouched.
	if includeIdentity && row.Platform != "" && (row.PlatformUserID != "" || row.PlatformHandle != "" || row.IdentityEvidenceToken != "") {
		identity := map[string]any{
			"contactId": contactID,
			"platform":  row.Platform,
		}
		if row.PlatformUserID != "" {
			identity["platformUserId"] = row.PlatformUserID
		} else if row.IdentityEvidenceToken == "" && row.PlatformHandle != "" {
			// upsert_contact_identity needs platformUserId to attach a new identity. Derive it
			// from the handle the way create_contact and dedupe do (trimmed, no "@"), or a
			// handle-only row fails on every match. Snowball evidence rows are unchanged: the
			// server takes the account from the evidence.
			identity["platformUserId"] = strings.TrimPrefix(strings.TrimSpace(row.PlatformHandle), "@")
		}
		if row.PlatformHandle != "" {
			identity["platformHandle"] = row.PlatformHandle
		}
		if row.AllowUnusualHandle {
			identity["allowUnusualHandle"] = true
		}
		profileURL := row.ProfileURL
		avatarURL := row.AvatarURL
		if isLikelyAvatarURL(profileURL) {
			if avatarURL == "" {
				avatarURL = profileURL
			}
			profileURL = ""
		}
		if profileURL != "" {
			identity["platformUrl"] = profileURL
		}
		if avatarURL != "" {
			identity["avatarUrl"] = avatarURL
		}
		if workflowRunID != "" {
			identity["workflowRunId"] = workflowRunID
		}
		if templateID != "" {
			identity["templateId"] = templateID
		}
		if row.Provenance != nil {
			identity["provenance"] = row.Provenance.payload()
		}
		if row.IdentityEvidenceToken != "" {
			identity["identityEvidenceToken"] = row.IdentityEvidenceToken
			if row.Company != "" {
				identity["candidateCompany"] = row.Company
			}
			if row.Title != "" {
				identity["candidateTitle"] = row.Title
			}
		}
		if _, err := invoke("upsert_contact_identity", identity); err != nil {
			return result, err
		}
		result.Enriched = true
		result.IdentityCommitted = true
	}

	// Then the row's further identities (#567), still before any other field changes.
	written, err := writeSecondaryIdentities(contactID, row, match, workflowRunID, templateID, invoke)
	if written {
		result.Enriched = true
	}
	if err != nil {
		return result, err
	}

	enrichInput := map[string]any{
		"contactId": contactID,
	}
	if row.LinkedInConnection {
		enrichInput["linkedinConnection"] = true
		if workflowRunID != "" {
			enrichInput["runId"] = workflowRunID
		}
	}
	if row.Company != "" {
		enrichInput["company"] = row.Company
	}
	if row.Title != "" {
		enrichInput["title"] = row.Title
	}
	if row.Notes != "" {
		enrichInput["notes"] = row.Notes
	}
	// Profile fields fill only empty ones (enrich_contact never overwrites them); tags are
	// merged into the contact's JSON tag array.
	for field, value := range map[string]string{
		"bio": row.Bio, "headline": row.Headline, "website": row.Website, "location": row.Location,
	} {
		if value != "" {
			enrichInput[field] = value
		}
	}
	if len(row.Tags) > 0 {
		enrichInput["tags"] = row.Tags
	}
	if match.Takes != nil {
		enrichInput["person"] = match.Takes.person
	}
	if len(enrichInput) > 1 {
		answer, err := invoke("enrich_contact", enrichInput)
		if err != nil {
			return result, err
		}
		result.Enriched = true
		result.Notes = notesInAnswer(answer)
	}
	return result, nil
}

// writeSecondaryIdentities attaches the row's further identities to the contact with
// upsert_contact_identity, forwarding each identity's own provenance (the server applies part
// A's downgrade rule). One the contact already holds is left alone unless the row brings
// provenance for it, so a rerun makes no calls. One held by another contact or an org never
// gets here: classification made the row a conflict and skipped it before any write.
func writeSecondaryIdentities(
	contactID string,
	row contactRow,
	match rowMatch,
	workflowRunID string,
	templateID string,
	invoke agentToolInvoker,
) (bool, error) {
	held := map[string]struct{}{}
	for _, claim := range match.Claims {
		if claim.ContactID == contactID && !claim.notHeld {
			held[strings.ToLower(claim.Platform)+"\x00"+claim.PlatformUserID] = struct{}{}
		}
	}
	written := false
	for _, identity := range row.identities() {
		if identity.primary {
			continue
		}
		key := identity.claimKey()
		if _, alreadyHeld := held[strings.ToLower(identity.Platform)+"\x00"+key]; alreadyHeld && identity.Provenance == nil {
			continue
		}
		input := map[string]any{
			"contactId":      contactID,
			"platform":       identity.Platform,
			"platformUserId": key,
		}
		if identity.PlatformHandle != "" {
			input["platformHandle"] = identity.PlatformHandle
		}
		if identity.ProfileURL != "" && !isLikelyAvatarURL(identity.ProfileURL) {
			input["platformUrl"] = identity.ProfileURL
		}
		if identity.Provenance != nil {
			input["provenance"] = identity.Provenance.payload()
		}
		if row.AllowUnusualHandle {
			input["allowUnusualHandle"] = true
		}
		if workflowRunID != "" {
			input["workflowRunId"] = workflowRunID
		}
		if templateID != "" {
			input["templateId"] = templateID
		}
		if _, err := invoke("upsert_contact_identity", input); err != nil {
			return written, fmt.Errorf("%s: attaching %s/%s: %w", row.Name, identity.Platform, key, err)
		}
		written = true
	}
	return written, nil
}

// validateEventRole accepts the contact roles only; org roles (sponsored, organized) don't apply to
// a contact import.
func validateEventRole(role string) error {
	for _, allowed := range eventContactRoles {
		if role == allowed {
			return nil
		}
	}
	if role == "sponsored" || role == "organized" {
		return usageErr(fmt.Errorf("--event-role %q is not a contact role; use one of %s (orgs sponsor or organize via upsert_edge)", role, strings.Join(eventContactRoles, ", ")))
	}
	return usageErr(fmt.Errorf("--event-role %q: use one of %s", role, strings.Join(eventContactRoles, ", ")))
}

// assertEventExists stops the import before any row when --event names no event.
func assertEventExists(summary *importContactsSummary, invoke agentToolInvoker) error {
	eventID := summary.eventID
	result, err := invoke("query_events", map[string]any{
		"id":               eventID,
		"includeLocalOnly": true,
		"pageSize":         1,
	})
	if err != nil {
		return err
	}
	events, _ := result["events"].([]any)
	for _, item := range events {
		if event, ok := item.(map[string]any); ok && event["id"] == eventID {
			summary.eventScope, _ = event["scope"].(string)
			return nil
		}
	}
	return notFoundErr(fmt.Errorf("event %s not found; create it (upsert_event) or fix --event before importing", eventID))
}

// attachToEvent links the contact to --event with --event-role. upsert_edge updates an existing
// edge in place, so a rerun adds nothing.
func attachToEvent(contactID string, summary *importContactsSummary, invoke agentToolInvoker) error {
	if summary.eventID == "" || contactID == "" {
		return nil
	}
	role := summary.eventRole
	if role == "" {
		role = "registered_for"
	}
	edge := map[string]any{
		"srcType":  "contact",
		"srcId":    contactID,
		"dstType":  "event",
		"dstId":    summary.eventID,
		"edgeType": role,
		"source":   "import",
	}
	if summary.eventScope == "local_only" {
		edge["scope"] = "local_only"
	}
	if _, err := invoke("upsert_edge", edge); err != nil {
		return err
	}
	summary.EventMembers++
	return nil
}
