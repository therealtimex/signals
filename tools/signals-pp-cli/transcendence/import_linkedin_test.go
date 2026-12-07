package cli

import (
	"io"
	"os"
	"path/filepath"
	"testing"
)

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
