package cli

import (
	"encoding/json"
	"fmt"

	"github.com/spf13/cobra"

	"signals-pp-cli/internal/client"
)

// The notes of a row (#119). create_contact stores them on a new contact, and enrich_contact adds
// them to one that is there. Signals answers "written" also when the contact had the note before,
// so the report says only whether the contact has it now. An older enrich_contact has no notes:
// it leaves them out, and fields has no entry for them.

const (
	rowNotesStored    = "stored"
	rowNotesNotStored = "not_stored"
)

// notesInAnswer is what enrich_contact says about the notes: stored, not stored, or "" for nothing.
func notesInAnswer(answer map[string]any) string {
	fields, _ := answer["fields"].([]any)
	for _, item := range fields {
		if field, ok := item.(map[string]any); ok && field["field"] == "notes" {
			if field["outcome"] == "written" {
				return rowNotesStored
			}
			return rowNotesNotStored
		}
	}
	return ""
}

// notesOfImportedRow is what a real import reports; answered is notesInAnswer.
func notesOfImportedRow(row contactRow, action, answered string) string {
	switch {
	case row.Notes == "":
		return ""
	case answered != "":
		return answered
	case action == rowActionCreate:
		return rowNotesStored
	default:
		return rowNotesNotStored
	}
}

// notesCheck tells a preview whether enrich_contact of this Signals has the parameter notes. It
// asks at most once, and only about a contact that is there.
type notesCheck struct {
	read    func() (bool, error)
	isAsked bool
	takes   bool
	err     error
	// unknown counts the rows for which the answer couldn't be read.
	unknown int
}

// preview is what a preview reports about a row's notes: "" when the row has none, creates or
// updates no contact, or when nobody can tell.
func (check *notesCheck) preview(row contactRow, action string) string {
	if row.Notes == "" || (action != rowActionCreate && action != rowActionUpdate) {
		return ""
	}
	if action == rowActionCreate || check == nil {
		return rowNotesStored
	}
	if !check.isAsked {
		check.isAsked = true
		check.takes, check.err = check.read()
	}
	switch {
	case check.err != nil:
		check.unknown++
		return ""
	case check.takes:
		return rowNotesStored
	default:
		return rowNotesNotStored
	}
}

// addReason says once why rows with notes have no entry for them.
func (check *notesCheck) addReason(notes []string) []string {
	if check == nil || check.unknown == 0 {
		return notes
	}
	return append(notes, fmt.Sprintf("%d row(s) with notes for a contact that is there already: this preview can't tell whether they will be stored, because the list of agent tools can't be read: %v", check.unknown, check.err))
}

func newNotesCheck(cmd *cobra.Command, c *client.Client, flags *rootFlags) *notesCheck {
	return &notesCheck{read: func() (bool, error) {
		// Not from the response cache: Signals can have been updated since.
		data, err := c.GetNoCache(cmd.Context(), "/api/agent-tools", nil)
		if err != nil {
			return false, classifyAPIError(err, flags)
		}
		var manifest struct {
			Tools []struct {
				Name       string `json:"name"`
				Parameters struct {
					Properties map[string]any `json:"properties"`
				} `json:"parameters"`
			} `json:"tools"`
		}
		if err := json.Unmarshal(data, &manifest); err != nil {
			return false, fmt.Errorf("decoding it: %w", err)
		}
		for _, tool := range manifest.Tools {
			if tool.Name == "enrich_contact" {
				_, takes := tool.Parameters.Properties["notes"]
				return takes, nil
			}
		}
		return false, nil
	}}
}

// addNotes puts what became of the row's notes into the report and the summary. isOlder: this
// Signals can't store notes on a contact that is there.
func (summary *importContactsSummary) addNotes(report *rowReport, notes string, isOlder bool) {
	report.Notes = notes
	if notes != rowNotesNotStored {
		return
	}
	summary.NotesNotStored++
	if isOlder {
		summary.notesOnOlder++
		return
	}
	summary.Notes = append(summary.Notes, fmt.Sprintf("%s: the notes weren't stored: what contact %s has as its notes isn't text, or its metadata can't be read", report.Name, report.ContactID))
}
