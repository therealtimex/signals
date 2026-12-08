package cli

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestLinkedInConnectionKeepsExportedAccountKey(t *testing.T) {
	for _, account := range []string{"jane%2Ddoe", "jos%C3%A9", "josé"} {
		t.Run(account, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "Connections.csv")
			data := fmt.Sprintf("First Name,Last Name,URL,Connected On\nJane,Doe,https://www.linkedin.com/in/%s/?ref=export,01 Dec 2026\n", account)
			if err := os.WriteFile(path, []byte(data), 0600); err != nil {
				t.Fatal(err)
			}
			rows, err := readContactCSV(path, 10, io.Discard)
			if err != nil {
				t.Fatal(err)
			}
			if len(rows) != 1 || rows[0].PlatformUserID != account {
				t.Fatalf("exported account changed: %+v", rows)
			}
		})
	}
}

func TestLinkedInConnectionsImport(t *testing.T) {
	path := filepath.Join(t.TempDir(), "Connections.csv")
	if err := os.WriteFile(path, []byte("First Name,Last Name,URL,Email Address,Company,Position,Connected On\nJane,Doe,https://www.linkedin.com/in/jane-doe,jane@example.com,Example,Founder,01 Dec 2026\n"), 0600); err != nil {
		t.Fatal(err)
	}
	rows, err := readContactCSV(path, 10, io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 {
		t.Fatalf("got %d rows; want one LinkedIn connection", len(rows))
	}
	f := newFakeSignals(t)
	for i := 0; i < 2; i++ {
		summary := newSummary()
		if err := importContactChunkWithInvoker(rows, true, false, &summary, f.invoke); err != nil {
			t.Fatal(err)
		}
		if summary.Failed != 0 {
			t.Fatalf("import failed: %+v", summary)
		}
	}
	if len(f.creates) != 1 {
		t.Fatalf("rerun created duplicates: %d", len(f.creates))
	}
	if len(f.enriches) != 2 {
		t.Fatalf("got %d enriches; want connection signal on create and match", len(f.enriches))
	}
	for _, input := range f.enriches {
		if input["linkedinConnection"] != true {
			t.Fatalf("missing connection import signal: %#v", input)
		}
	}
}

func TestLinkedInConnectionsPreambleAndDryRun(t *testing.T) {
	path := filepath.Join(t.TempDir(), "Connections.csv")
	data := "\ufeffNotes:\n\"Export notes, not contacts\"\n\nFirst Name,Last Name,URL,Email Address,Company,Position,Connected On\nJane,Doe,https://www.linkedin.com/in/jane-doe,,Example,Founder,01 Dec 2026\n"
	if err := os.WriteFile(path, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
	rows, err := readContactCSV(path, 10, io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 || rows[0].Name != "Jane Doe" || rows[0].PlatformUserID != "jane-doe" {
		t.Fatalf("native CSV parse = %+v", rows)
	}
	f := newFakeSignals(t)
	summary := newSummary()
	var skipped []string
	if err := importContactChunkWithInvoker(rows, true, true, &summary, dryRunInvoker(f.invoke, &skipped)); err != nil {
		t.Fatal(err)
	}
	if summary.Failed != 0 || len(f.writes) != 0 {
		t.Fatalf("dry run wrote or failed: %+v, %v", summary, f.writes)
	}
	if !slices.Contains(skipped, "create_contact") || !slices.Contains(skipped, "enrich_contact") {
		t.Fatalf("missing planned contact/connection writes: %v", skipped)
	}
	if _, err := enrichExistingContact("existing", rows[0], rowMatch{}, "import-run", "", false, f.invoke); err != nil {
		t.Fatal(err)
	}
	last := f.enriches[len(f.enriches)-1]
	if last["linkedinConnection"] != true || last["runId"] != "import-run" {
		t.Fatalf("lost import run guard: %#v", last)
	}
}

func TestGenericCSVNotesHeaderFallsBackWithoutLinkedInHeader(t *testing.T) {
	for _, header := range []string{"notes: category", "\ufeffNotes:"} {
		t.Run(header, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "contacts.csv")
			data := header + ",name,company\nFollow up,Jane Doe,Example\nLater,John Doe,Other\n"
			if err := os.WriteFile(path, []byte(data), 0600); err != nil {
				t.Fatal(err)
			}
			rows, err := readContactCSV(path, 10, io.Discard)
			if err != nil {
				t.Fatal(err)
			}
			if len(rows) != 2 || rows[0].Name != "Jane Doe" || rows[0].Company != "Example" || rows[1].Name != "John Doe" {
				t.Fatalf("generic Notes header consumed contacts: %+v", rows)
			}
			for _, row := range rows {
				if row.LinkedInConnection {
					t.Fatalf("generic Notes header became connection evidence: %+v", row)
				}
			}
		})
	}
}

func TestGenericLinkedInProfileIsNotConnectionEvidence(t *testing.T) {
	f := newFakeSignals(t)
	row := contactRow{Name: "A Profile", Platform: "linkedin", PlatformUserID: "a-profile", Company: "Example"}
	summary := newSummary()
	if err := importContactChunkWithInvoker([]contactRow{row}, false, false, &summary, f.invoke); err != nil {
		t.Fatal(err)
	}
	for _, input := range f.enriches {
		if input["linkedinConnection"] == true {
			t.Fatalf("profile treated as connection: %#v", input)
		}
	}
}
