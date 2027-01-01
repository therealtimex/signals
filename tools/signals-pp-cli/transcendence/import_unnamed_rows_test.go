package cli

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// importReport is the output as a script reads it: every row that isn't there is a nil map.
type importReport struct {
	Success         bool                      `json:"success"`
	Created         int                       `json:"created"`
	Skipped         int                       `json:"skipped"`
	Failed          int                       `json:"failed"`
	Total           int                       `json:"total"`
	WouldCreate     int                       `json:"wouldCreate"`
	WouldSkip       int                       `json:"wouldSkip"`
	RowsWithoutName int                       `json:"rowsWithoutName"`
	Notes           []string                  `json:"notes"`
	Errors          []string                  `json:"errors"`
	Rows            []map[string]any          `json:"rows"`
	Mapping         map[string]map[string]any `json:"mapping"`
}

// line is one row in short: number, name, outcome, action and the line in the file.
func (r importReport) line(index int) string {
	row := r.Rows[index]
	return fmt.Sprintf("%v %v %v %v line %v", row["row"], row["name"], row["outcome"], row["action"], row["line"])
}

func (r importReport) lines() []string {
	out := []string{}
	for index := range r.Rows {
		out = append(out, r.line(index))
	}
	return out
}

func runOnFile(t *testing.T, f *fakeSignals, file string, args ...string) (importReport, error) {
	t.Helper()
	return runOnFileWith(t, f.invoke, file, args...)
}

func runOnFileWith(t *testing.T, invoke agentToolInvoker, file string, args ...string) (importReport, error) {
	t.Helper()
	pointCLIAt(t, fakeSignalsServerFor(t, invoke))
	cmd := newImportContactsCmd(&rootFlags{})
	if len(args) > 0 && args[0] == "reconcile" {
		cmd, args = newReconcileCmd(&rootFlags{}), args[1:]
	}
	cmd.SetArgs(append([]string{"--file", file}, args...))
	out, runErr := runCommandCapturingStdout(t, cmd.Execute)
	report := importReport{}
	if text := strings.TrimSpace(out); text != "" {
		if err := json.Unmarshal([]byte(text), &report); err != nil {
			t.Fatalf("decode %q: %v", out, err)
		}
	}
	return report, runErr
}

func writeImportFile(t *testing.T, name, text string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func wantStrings(t *testing.T, what string, got, want []string) {
	t.Helper()
	if !slices.Equal(got, want) {
		t.Fatalf("%s =\n%s\nwant\n%s", what, strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
}

var importModes = []struct {
	name, outcome string
	args          []string
}{
	{"import", "unchecked", nil},
	{"import with dedupe", "new", []string{"--dedupe"}},
	{"dry run", "unchecked", []string{"--dry-run"}},
	{"dry run with dedupe", "new", []string{"--dedupe", "--dry-run"}},
}

const unnamedCSV = "key,name,email\n" +
	"a,Ann Hill,\n" +
	"b,,nobody@example.com\n" +
	"\n" +
	",Bob Reed,\n" +
	",  ,not an address\n" +
	",,\n" +
	",Cleo Park,\n"

// The numbers of the rows with a name are those they had when the others were left out, so mapping
// still names the same people.
func TestImportCSVReportsEveryRowWithoutANameAndKeepsTheNumbers(t *testing.T) {
	for _, mode := range importModes {
		t.Run(mode.name, func(t *testing.T) {
			f := newFakeSignals(t)
			report, err := runOnFile(t, f, writeImportFile(t, "contacts.csv", unnamedCSV), mode.args...)
			if err != nil {
				t.Fatal(err)
			}
			wantStrings(t, "rows", report.lines(), []string{
				"1 Ann Hill " + mode.outcome + " create line 2",
				"2 Bob Reed " + mode.outcome + " create line 5",
				"3 Cleo Park " + mode.outcome + " create line 8",
				"4  no_name skip line 3",
				"5  no_name skip line 6",
			})
			if !report.Success || report.Created != 3 || report.Skipped != 0 || report.Failed != 0 || report.RowsWithoutName != 2 {
				t.Fatalf("report = %+v", report)
			}
			wantStrings(t, "notes", report.Notes, []string{"2 rows have no name and aren't imported: lines 3, 6"})
			if reason := report.Rows[3]["reason"]; reason != "the row has no name" {
				t.Fatalf("reason = %v", reason)
			}
			if len(report.Mapping) != 5 {
				t.Fatalf("mapping = %v", report.Mapping)
			}
			for key, index := range map[string]int{"a": 0, "2": 1, "3": 2, "b": 3, "5": 4} {
				if entry := report.Mapping[key]; entry["contactId"] != report.Rows[index]["contactId"] || entry["outcome"] != report.Rows[index]["outcome"] {
					t.Fatalf("mapping[%s] = %v, row = %v", key, entry, report.Rows[index])
				}
			}
			if id, isThere := report.Mapping["b"]["contactId"]; id != nil || !isThere {
				t.Fatalf("mapping[b] = %v", report.Mapping["b"])
			}
			for _, create := range f.creates {
				if create["name"] == "" {
					t.Fatalf("a row without a name was sent: %v", create)
				}
			}
		})
	}
}

// In a JSON file the number is the place in the array, so a script that counts the entries itself
// finds nobody at the place of a row without a name, and never the next person.
func TestImportJSONReportsARowWithoutANameAtItsPlace(t *testing.T) {
	text := `[{"name": "Ann Hill"}, {"key": "b", "name": " ", "email": "no address", "platform": "github"}, null, {"name": 7}, {"name": "Bob Reed"}]`
	for _, mode := range importModes {
		t.Run(mode.name, func(t *testing.T) {
			f := newFakeSignals(t)
			report, err := runOnFile(t, f, writeImportFile(t, "contacts.json", text), mode.args...)
			if err != nil {
				t.Fatal(err)
			}
			wantStrings(t, "rows", report.lines(), []string{
				"1 Ann Hill " + mode.outcome + " create line <nil>",
				"2  no_name skip line <nil>",
				"3  no_name skip line <nil>",
				"4  no_name skip line <nil>",
				"5 Bob Reed " + mode.outcome + " create line <nil>",
			})
			if report.Rows[3]["reason"] != "the row's name isn't text" {
				t.Fatalf("reason = %v", report.Rows[3]["reason"])
			}
			wantStrings(t, "notes", report.Notes, []string{"3 rows have no name and aren't imported: rows 2, 3, 4"})
			if entry := report.Mapping["5"]; entry["contactId"] == nil || entry["contactId"] != report.Rows[4]["contactId"] {
				t.Fatalf("mapping = %v", report.Mapping)
			}
			for _, key := range []string{"b", "3", "4"} {
				if entry := report.Mapping[key]; entry["outcome"] != "no_name" || entry["contactId"] != nil {
					t.Fatalf("mapping[%s] = %v", key, entry)
				}
			}
			if report.Created != 2 || report.RowsWithoutName != 3 {
				t.Fatalf("report = %+v", report)
			}
		})
	}
}

// A row without a name never takes the place of a person in mapping, and never refuses the file.
func TestImportRowWithoutANameLeavesTheKeyToTheRowWithOne(t *testing.T) {
	for name, text := range map[string]string{
		"contacts.csv":  "key,name,email\nb,,\n4,Ann Hill,\nb,Bob Reed,\n,,x@example.com\nx,,\n",
		"contacts.json": `[{"key": "4"}, {"key": "1", "name": "Ann Hill"}, {"key": "b", "name": "Bob Reed"}, {"key": "b"}, {}]`,
	} {
		t.Run(name, func(t *testing.T) {
			report, err := runOnFile(t, newFakeSignals(t), writeImportFile(t, name, text), "--dedupe")
			if err != nil {
				t.Fatal(err)
			}
			people := 0
			for _, row := range report.Rows {
				if row["name"] == "" {
					continue
				}
				people++
				if entry := report.Mapping[row["key"].(string)]; entry["contactId"] == nil || entry["contactId"] != row["contactId"] {
					t.Fatalf("mapping = %v, row = %v", report.Mapping, row)
				}
			}
			if people != 2 || report.Created != 2 || report.RowsWithoutName != len(report.Rows)-2 {
				t.Fatalf("report = %+v", report)
			}
		})
	}
}

func TestImportFileInWhichNoRowHasAName(t *testing.T) {
	report, err := runOnFile(t, newFakeSignals(t), writeImportFile(t, "contacts.csv", "Full Name,email\nAnn Hill,ann@example.com\n"))
	if err != nil || report.RowsWithoutName != 1 || report.Created != 0 {
		t.Fatalf("report = %+v, error = %v", report, err)
	}
	reason := `the file has no column "name"`
	if report.Rows[0]["reason"] != reason {
		t.Fatalf("reason = %v", report.Rows[0]["reason"])
	}
	wantStrings(t, "notes", report.Notes, []string{"1 row has no name and isn't imported: line 2; " + reason + "; its columns: Full Name, email"})

	wide := "h1,h2,,h3,h4,h5,h6,h7,h8,h9,h10,h11,h12\nx,,,,,,,,,,,,\ny,,,,,,,,,,,,\n"
	report, err = runOnFile(t, newFakeSignals(t), writeImportFile(t, "contacts.csv", wide))
	if err != nil {
		t.Fatal(err)
	}
	wantStrings(t, "notes of a wide file", report.Notes, []string{
		`2 rows have no name and aren't imported: lines 2, 3; the file has no column "name"; its columns: h1, h2, h3, h4, h5, h6, h7, h8, h9, h10 and 2 more`,
	})

	for header, want := range map[string]string{
		"\"Full\n Name\",email": reason + "; its columns: Full Name, email",
		"\" \",":                reason,
	} {
		report, err = runOnFile(t, newFakeSignals(t), writeImportFile(t, "contacts.csv", header+"\nAnn Hill,x\n"))
		if err != nil || len(report.Notes) != 1 || !strings.HasSuffix(report.Notes[0], "; "+want) {
			t.Fatalf("%q: notes = %q, error = %v", header, report.Notes, err)
		}
	}

	f := newFakeSignals(t)
	_, err = runOnFile(t, f, writeImportFile(t, "contacts.json", `[{"fullName": "Ann Hill"}, {"fullName": "Bob Reed"}]`))
	if err == nil || ExitCode(err) != 2 || !strings.Contains(err.Error(), "each contact requires name") || len(f.calls) != 0 {
		t.Fatalf("error = %v, calls = %v", err, f.calls)
	}
}

// The limit is for the rows with a name, as before: the others never refuse a file.
func TestImportLimitCountsOnlyTheRowsWithAName(t *testing.T) {
	text := "name,email\n,x@example.com\nAnn Hill,\n\" \",\" \"\nBob Reed,\n,y@example.com\n"
	rows, err := readContactCSV(writeImportFile(t, "contacts.csv", text), 2, io.Discard)
	if err != nil || len(rows) != 4 {
		t.Fatalf("rows = %+v, error = %v; want two with a name and two without", rows, err)
	}
}

// A value that can't be read in a row with a name still refuses the file before any call. The message says where it is.
func TestImportRefusalSaysWhichRow(t *testing.T) {
	for _, tt := range []struct{ file, text, want string }{
		{"contacts.csv", "name,email\nAnn Hill,\n,\n\nBob Reed,nowhere\n", `line 5: invalid email "nowhere"`},
		{"contacts.json", `[{"name": "Ann Hill"}, {}, {"name": "Bob Reed", "tags": 7}]`, "row 3: tags must be an array of strings"},
	} {
		for _, command := range [][]string{{"--dedupe"}, {"reconcile"}} {
			f := newFakeSignals(t)
			_, err := runOnFile(t, f, writeImportFile(t, tt.file, tt.text), command...)
			if err == nil || ExitCode(err) != 2 || err.Error() != tt.want || len(f.calls) != 0 {
				t.Fatalf("%s %v: error = %v, calls = %v, want %s", tt.file, command, err, f.calls, tt.want)
			}
		}
	}
}

func TestImportNamesTheLineBehindOtherTextAndOnlyTwenty(t *testing.T) {
	linkedIn := "Notes:\n\"Some addresses\nare missing.\"\n\nFirst Name,Last Name,URL,Email Address,Company,Position,Connected On\n" +
		"Ann,Hill,,,\"Acme\nLabs\",,01 Jan 2026\n,,,,,,02 Jan 2026\n"
	report, err := runOnFile(t, newFakeSignals(t), writeImportFile(t, "Connections.csv", linkedIn), "--dedupe")
	if err != nil {
		t.Fatal(err)
	}
	wantStrings(t, "LinkedIn rows", report.lines(), []string{"1 Ann Hill new create line 6", "2  no_name skip line 8"})
	// Such a file has the name in two other columns.
	if reason := report.Rows[1]["reason"]; reason != "the row has no name" {
		t.Fatalf("reason = %v", reason)
	}

	report, err = runOnFile(t, newFakeSignals(t), writeImportFile(t, "contacts.csv", "Notes: mine,name\n\"two\nlines\",Ann Hill\ncall,\n"))
	if err != nil {
		t.Fatal(err)
	}
	wantStrings(t, "rows below a header with Notes", report.lines(), []string{"1 Ann Hill unchecked create line 2", "2  no_name skip line 4"})

	many := "name,email\nAnn Hill,\n" + strings.Repeat(",x@example.com\n", 23)
	report, err = runOnFile(t, newFakeSignals(t), writeImportFile(t, "contacts.csv", many))
	if err != nil || report.RowsWithoutName != 23 {
		t.Fatalf("report = %+v, error = %v", report, err)
	}
	if len(report.Notes) != 1 || !strings.HasSuffix(report.Notes[0], ", 21, 22 and 3 more") {
		t.Fatalf("notes = %v", report.Notes)
	}
}

func TestReconcileReportsRowsWithoutANameBesideItsCounts(t *testing.T) {
	report, err := runOnFile(t, newFakeSignals(t), writeImportFile(t, "contacts.csv", unnamedCSV), "reconcile")
	if err != nil {
		t.Fatal(err)
	}
	if report.Total != 3 || report.WouldCreate != 3 || report.WouldSkip != 0 || report.RowsWithoutName != 2 {
		t.Fatalf("report = %+v", report)
	}
	if len(report.Rows) != 5 || report.line(4) != "5  no_name skip line 6" {
		t.Fatalf("rows = %v", report.lines())
	}
	wantStrings(t, "notes", report.Notes, []string{"2 rows have no name and aren't imported: lines 3, 6"})
}

// When Signals can't store who belongs to the run, the import stops. The rows behind are in the report.
func TestImportThatStopsReportsTheRowsItDidNotReach(t *testing.T) {
	f := newFakeSignals(t)
	recorded := 0
	report, err := runOnFileWith(t, func(tool string, input map[string]any) (map[string]any, error) {
		if tool == "record_workflow_run_contacts" {
			if recorded++; recorded == 2 {
				return nil, apiErr(fmt.Errorf("the run is gone"))
			}
		}
		return f.invoke(tool, input)
	}, writeImportFile(t, "contacts.csv", "name,email\nAnn Hill,\n,x@example.com\nBob Reed,\nCleo Park,\n"),
		"--batch-size", "1", "--workflow-run-id", "run-1")
	if err == nil || ExitCode(err) != 5 {
		t.Fatalf("error = %v", err)
	}
	wantStrings(t, "rows", report.lines(), []string{
		"1 Ann Hill unchecked create line 2",
		"2 Bob Reed not_reached skip line 4",
		"3 Cleo Park not_reached skip line 5",
		"4  no_name skip line 3",
	})
	if report.Success || report.Created != 1 || report.Skipped != 0 || len(f.creates) != 1 || report.RowsWithoutName != 1 {
		t.Fatalf("report = %+v", report)
	}
	if entry, isThere := report.Mapping["2"]; !isThere || entry["contactId"] != nil || entry["outcome"] != "not_reached" {
		t.Fatalf("mapping = %v", report.Mapping)
	}
}

// The rows of the chunk at work say what happened to them, although the run doesn't get its contacts.
func TestImportThatStopsReportsTheChunkAtWork(t *testing.T) {
	f := newFakeSignals(t)
	recorded := 0
	report, err := runOnFileWith(t, func(tool string, input map[string]any) (map[string]any, error) {
		if ids, _ := input["contactIds"].([]any); tool == "record_workflow_run_contacts" && len(ids) > 0 {
			if recorded++; recorded == 2 {
				return nil, apiErr(fmt.Errorf("the run is gone"))
			}
		}
		if tool == "create_contact" && input["name"] == "Eli Moss" {
			return nil, apiErr(fmt.Errorf("refused"))
		}
		return f.invoke(tool, input)
	}, writeImportFile(t, "contacts.json", `[{"name": "Ann Hill"}, {}, {"name": "Bob Reed"},
		{"name": "Cleo Park"}, {}, {"name": "Eli Moss"}, {"name": "Fay Lind"}, {}]`),
		"--batch-size", "3", "--workflow-run-id", "run-1")
	if err == nil || ExitCode(err) != 5 {
		t.Fatalf("error = %v", err)
	}
	wantStrings(t, "rows", report.lines(), []string{
		"1 Ann Hill unchecked create line <nil>", "2  no_name skip line <nil>", "3 Bob Reed unchecked create line <nil>",
		"4 Cleo Park unchecked create line <nil>", "5  no_name skip line <nil>", "6 Eli Moss unchecked failed line <nil>",
		"7 Fay Lind not_reached skip line <nil>", "8  no_name skip line <nil>",
	})
	if report.Created != 3 || report.Failed != 1 || report.RowsWithoutName != 3 || len(f.creates) != 3 {
		t.Fatalf("report = %+v", report)
	}
	if id, _ := report.Mapping["4"]["contactId"].(string); id == "" {
		t.Fatalf("mapping = %v", report.Mapping)
	}
}
