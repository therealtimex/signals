package cli

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// The notes of a row for a contact that is there already (#119). These tests run the commands
// and read their JSON output only.

type notesReport struct {
	Failed         int      `json:"failed"`
	NotesNotStored int      `json:"notesNotStored"`
	Notes          []string `json:"notes"`
	Rows           []struct {
		Action string `json:"action"`
		Notes  string `json:"notes"`
	} `json:"rows"`
}

// notesServer is a Signals whose enrich_contact answers with the given result for notes, or, when
// it is "", one from before the field.
func notesServer(t *testing.T, outcome string, manifestReads *int) (*httptest.Server, *fakeSignals) {
	t.Helper()
	f := newFakeSignals(t)
	f.contactClaim("x", "ada_example", "ada", false)
	inner := fakeSignalsServerFor(t, func(tool string, input map[string]any) (map[string]any, error) {
		result, err := f.invoke(tool, input)
		if tool == "enrich_contact" && input["notes"] != nil && outcome != "" {
			result["fields"] = []any{map[string]any{"field": "company", "outcome": "written"}, map[string]any{"field": "notes", "outcome": outcome}}
		}
		return result, err
	})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/api/agent-tools" {
			inner.Config.Handler.ServeHTTP(w, r)
			return
		}
		*manifestReads++
		properties := map[string]any{"contactId": map[string]any{}}
		if outcome != "" {
			properties["notes"] = map[string]any{"type": "string"}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "tools": []any{
			map[string]any{"name": "create_contact", "parameters": map[string]any{"properties": map[string]any{"notes": map[string]any{}}}},
			map[string]any{"name": "enrich_contact", "parameters": map[string]any{"properties": properties}},
		}})
	}))
	t.Cleanup(server.Close)
	return server, f
}

func notesRows(t *testing.T) string {
	t.Helper()
	return writeRowsFile(t, []map[string]any{
		{"name": "Ada Example", "platform": "x", "platform_user_id": "ada_example", "notes": "Likes tea"},
		{"name": "Ada Example", "platform": "x", "platform_user_id": "ada_example", "notes": "Likes coffee"},
		{"name": "Ada Example", "platform": "x", "platform_user_id": "ada_example"},
		{"name": "New One", "notes": "First"},
	})
}

func runNotesCommand(t *testing.T, mode, file string) notesReport {
	t.Helper()
	command := newImportContactsCmd(&rootFlags{})
	args := []string{"--file", file}
	switch mode {
	case "import":
		args = append(args, "--dedupe")
	case "dry run":
		args = append(args, "--dedupe", "--dry-run")
	default:
		command = newReconcileCmd(&rootFlags{})
	}
	command.SetArgs(args)
	out, err := runCommandCapturingStdout(t, command.Execute)
	var report notesReport
	if err != nil || json.Unmarshal([]byte(out), &report) != nil {
		t.Fatalf("%v: %s", err, out)
	}
	return report
}

func TestTheReportSaysWhetherTheNotesOfARowAreStored(t *testing.T) {
	for _, test := range []struct {
		name, outcome, known string
		notStored            int
		says                 string
	}{
		{"stored", "written", "stored", 0, ""},
		{"an older Signals", "", "not_stored", 2, "2 row(s) with notes"},
	} {
		for _, mode := range []string{"import", "dry run", "reconcile"} {
			t.Run(test.name+", "+mode, func(t *testing.T) {
				manifestReads := 0
				server, f := notesServer(t, test.outcome, &manifestReads)
				pointCLIAt(t, server)
				report := runNotesCommand(t, mode, notesRows(t))
				got := []string{}
				for _, row := range report.Rows {
					got = append(got, row.Action+" "+row.Notes)
				}
				want := "update " + test.known + ", update " + test.known + ", update , create stored"
				if strings.Join(got, ", ") != want || report.NotesNotStored != test.notStored || report.Failed != 0 {
					t.Errorf("rows = %q, notesNotStored %d, failed %d; want %q and %d", got, report.NotesNotStored, report.Failed, want, test.notStored)
				}
				if said := strings.Join(report.Notes, "\n"); mode != "reconcile" && (said == "") != (test.says == "") || mode != "reconcile" && !strings.Contains(said, test.says) {
					t.Errorf("notes = %q, want %q", said, test.says)
				}
				if reads := map[string]int{"import": 0, "dry run": 1, "reconcile": 1}[mode]; manifestReads != reads {
					t.Errorf("read the parameters %d times, want %d", manifestReads, reads)
				}
				if mode != "import" && len(f.writes) != 0 {
					t.Errorf("a preview wrote %v", f.writes)
				}
			})
		}
	}
}

func TestAContactWithoutAPlaceForNotesIsNamed(t *testing.T) {
	manifestReads := 0
	server, _ := notesServer(t, "refused", &manifestReads)
	pointCLIAt(t, server)
	command := newImportContactsCmd(&rootFlags{})
	command.SetArgs([]string{"--dedupe", "--file", writeRowsFile(t, []map[string]any{{"name": "Ada Example", "platform": "x", "platform_user_id": "ada_example", "notes": "Likes tea"}})})
	out, err := runCommandCapturingStdout(t, command.Execute)
	var report notesReport
	if err != nil || json.Unmarshal([]byte(out), &report) != nil {
		t.Fatalf("%v: %s", err, out)
	}
	if report.NotesNotStored != 1 || report.Rows[0].Notes != "not_stored" || len(report.Notes) != 1 || !strings.HasPrefix(report.Notes[0], "Ada Example: ") {
		t.Fatalf("report = %s", out)
	}
}

func TestAPreviewWithoutNotesForAKnownContactReadsNoParameters(t *testing.T) {
	manifestReads := 0
	server, _ := notesServer(t, "written", &manifestReads)
	pointCLIAt(t, server)
	file := writeRowsFile(t, []map[string]any{{"name": "Ada Example", "platform": "x", "platform_user_id": "ada_example"}, {"name": "New One", "notes": "First"}})
	command := newImportContactsCmd(&rootFlags{})
	command.SetArgs([]string{"--dedupe", "--dry-run", "--file", file})
	if out, err := runCommandCapturingStdout(t, command.Execute); err != nil || manifestReads != 0 {
		t.Fatalf("%v, read the parameters %d times: %s", err, manifestReads, out)
	}
}

func TestASkippedRowSaysNothingAboutItsNotes(t *testing.T) {
	for _, mode := range []string{"import", "dry run", "reconcile"} {
		t.Run(mode, func(t *testing.T) {
			manifestReads := 0
			server, f := notesServer(t, "written", &manifestReads)
			f.contactClaim("x", "gone_example", "gone", true)
			pointCLIAt(t, server)
			report := runNotesCommand(t, mode, writeRowsFile(t, []map[string]any{{"name": "Gone Example", "platform": "x", "platform_user_id": "gone_example", "notes": "Likes tea"}}))
			if len(report.Rows) != 1 || report.Rows[0].Action != "skip" || report.Rows[0].Notes != "" || report.NotesNotStored != 0 || manifestReads != 0 {
				t.Fatalf("report = %+v, read the parameters %d times", report, manifestReads)
			}
		})
	}
}

func TestAPreviewGoesOnWhenTheListOfToolsCantBeRead(t *testing.T) {
	for name, answer := range map[string]http.HandlerFunc{
		"404":      http.NotFound,
		"not JSON": func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("<p>Hello</p>")) },
	} {
		for _, mode := range []string{"dry run", "reconcile"} {
			t.Run(name+", "+mode, func(t *testing.T) {
				manifestReads := 0
				inner, _ := notesServer(t, "written", &manifestReads)
				asked := 0
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if r.Method == http.MethodGet && r.URL.Path == "/api/agent-tools" {
						asked++
						answer(w, r)
						return
					}
					inner.Config.Handler.ServeHTTP(w, r)
				}))
				t.Cleanup(server.Close)
				pointCLIAt(t, server)
				report := runNotesCommand(t, mode, notesRows(t))
				got := []string{}
				for _, row := range report.Rows {
					got = append(got, row.Action+" "+row.Notes)
				}
				if want := "update , update , update , create stored"; strings.Join(got, ", ") != want || report.Failed != 0 || report.NotesNotStored != 0 {
					t.Errorf("rows = %q, want %q; report %+v", got, want, report)
				}
				if asked != 1 || len(report.Notes) != 1 || !strings.HasPrefix(report.Notes[0], "2 row(s) with notes") {
					t.Errorf("asked %d times, notes %q", asked, report.Notes)
				}
			})
		}
	}
}
