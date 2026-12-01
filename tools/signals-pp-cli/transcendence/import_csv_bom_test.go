package cli

import (
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Excel's "CSV UTF-8" starts the file with a byte-order mark. encoding/csv keeps it, so the first
// header read as "\ufeffname", never matched "name", and every row was skipped as nameless.
func bomCSV(t *testing.T, eol string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "contacts.csv")
	body := "\ufeff" + strings.Join([]string{
		"name,email,platform,platform_user_id",
		"Linh Nguyễn,linh.bom@example.com,x,linh_bom",
		`"Grace Hopper","grace.bom@example.com",x,grace_bom`,
	}, eol) + eol
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

var bomLineEndings = []struct{ name, eol string }{{"LF", "\n"}, {"CRLF", "\r\n"}}

func TestReadContactCSVReadsTheFirstColumnAfterABOM(t *testing.T) {
	for _, tc := range bomLineEndings {
		t.Run(tc.name, func(t *testing.T) {
			rows, err := readContactCSV(bomCSV(t, tc.eol), 10, io.Discard)
			if err != nil {
				t.Fatalf("readContactCSV: %v", err)
			}
			var names []string
			for _, row := range rows {
				names = append(names, row.Name)
			}
			if strings.Join(names, "|") != "Linh Nguyễn|Grace Hopper" {
				t.Fatalf("names = %q, want both rows", names)
			}
			if rows[0].Email != "linh.bom@example.com" || rows[1].PlatformUserID != "grace_bom" {
				t.Fatalf("rows = %+v", rows)
			}
		})
	}
}

func TestImportContactsCommandReadsABOMPrefixedCSV(t *testing.T) {
	for _, tc := range bomLineEndings {
		t.Run(tc.name, func(t *testing.T) {
			f := newFakeSignals(t)
			pointCLIAt(t, fakeSignalsServer(t, f))
			cmd := newImportContactsCmd(&rootFlags{})
			cmd.SetArgs([]string{"--file", bomCSV(t, tc.eol), "--dedupe"})
			out, err := runCommandCapturingStdout(t, cmd.Execute)
			if err != nil {
				t.Fatalf("import error = %v (output %s)", err, out)
			}
			if len(f.creates) != 2 {
				t.Fatalf("create_contact calls = %v, want 2 (output %s)", f.creates, out)
			}
			if f.creates[0]["name"] != "Linh Nguyễn" || f.creates[1]["name"] != "Grace Hopper" {
				t.Fatalf("creates = %v", f.creates)
			}
		})
	}
}

func TestReconcileCommandReadsABOMPrefixedCSV(t *testing.T) {
	for _, tc := range bomLineEndings {
		t.Run(tc.name, func(t *testing.T) {
			f := newFakeSignals(t)
			pointCLIAt(t, fakeSignalsServer(t, f))
			cmd := newReconcileCmd(&rootFlags{})
			cmd.SetArgs([]string{"--file", bomCSV(t, tc.eol)})
			out, err := runCommandCapturingStdout(t, cmd.Execute)
			if err != nil {
				t.Fatalf("reconcile error = %v (output %s)", err, out)
			}
			var summary reconcileSummary
			if err := json.Unmarshal([]byte(strings.TrimSpace(out)), &summary); err != nil {
				t.Fatalf("decode output %q: %v", out, err)
			}
			if summary.Total != 2 || summary.WouldCreate != 2 {
				t.Fatalf("summary = %+v, want both rows to be created", summary)
			}
			if summary.Rows[0].Name != "Linh Nguyễn" || summary.Rows[1].Name != "Grace Hopper" {
				t.Fatalf("rows = %+v", summary.Rows)
			}
		})
	}
}
