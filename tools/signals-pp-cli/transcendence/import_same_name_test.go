package cli

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// Tests for #582: a cohort re-import whose rows have nothing to match on must not create
// duplicates. A row nothing else matches but whose name an existing contact has is
// possible_duplicate (skipped unless --allow-possible-duplicates), and a row's own contactId
// forces the match. They drive the commands and read their JSON output only.

type sameNameRow struct {
	Row                 int      `json:"row"`
	Key                 string   `json:"key"`
	Name                string   `json:"name"`
	Outcome             string   `json:"outcome"`
	Action              string   `json:"action"`
	ContactID           string   `json:"contactId"`
	MatchedByContactID  bool     `json:"matchedByContactId"`
	NameMatches         []string `json:"nameMatches"`
	MergedIntoContactID string   `json:"mergedIntoContactId"`
	Reason              string   `json:"reason"`
	Error               string   `json:"error"`
	RejectedIdentities  []any    `json:"rejectedIdentities"`
}

type sameNameImport struct {
	Created            int           `json:"created"`
	Skipped            int           `json:"skipped"`
	Failed             int           `json:"failed"`
	Conflicts          int           `json:"conflicts"`
	PossibleDuplicates int           `json:"possibleDuplicates"`
	Notes              []string      `json:"notes"`
	Errors             []string      `json:"errors"`
	Rows               []sameNameRow `json:"rows"`
	Mapping            map[string]struct {
		ContactID *string `json:"contactId"`
		Outcome   string  `json:"outcome"`
		Action    string  `json:"action"`
	} `json:"mapping"`
}

type sameNameReconcile struct {
	WouldCreate        int           `json:"wouldCreate"`
	WouldSkip          int           `json:"wouldSkip"`
	WouldMatch         int           `json:"wouldMatch"`
	PossibleDuplicates int           `json:"possibleDuplicates"`
	Rows               []sameNameRow `json:"rows"`
}

func runSameNameImport(t *testing.T, f *fakeSignals, file string, args ...string) (sameNameImport, error) {
	t.Helper()
	pointCLIAt(t, fakeSignalsServer(t, f))
	cmd := newImportContactsCmd(&rootFlags{})
	cmd.SetArgs(append([]string{"--file", file}, args...))
	out, err := runCommandCapturingStdout(t, cmd.Execute)
	var summary sameNameImport
	if strings.TrimSpace(out) == "" {
		return summary, err
	}
	if decodeErr := json.Unmarshal([]byte(strings.TrimSpace(out)), &summary); decodeErr != nil {
		t.Fatalf("decode output %q: %v (command error %v)", out, decodeErr, err)
	}
	return summary, err
}

func rowShapes(rows []sameNameRow) []string {
	got := make([]string, 0, len(rows))
	for _, row := range rows {
		got = append(got, fmt.Sprintf("%s %s/%s %s %v", row.Name, row.Outcome, row.Action, row.ContactID, row.NameMatches))
	}
	return got
}

// cohort582 is the issue's re-import: 27 rows that all exist in Signals by name, none of which
// dedupe can match. 25 have no social identity, one has only an Instagram account the contact
// doesn't hold yet, and one has only junk identities (linkedin:LinkedIn, x:in), which import
// rejects. Two control rows: one matched by email and one genuinely new guest.
func cohort582(f *fakeSignals) []map[string]any {
	rows := []map[string]any{}
	for i := 1; i <= 25; i++ {
		name := fmt.Sprintf("Guest %02d", i)
		f.namedContact(name, fmt.Sprintf("contact-guest-%02d", i), false)
		// The file spells the name in a different case and spacing than Signals stores it.
		rows = append(rows, map[string]any{
			"key": fmt.Sprintf("luma-%02d", i), "name": strings.ToUpper(strings.Replace(name, " ", "  ", 1)),
			"tags": []string{"hackwithbay-4"},
		})
	}
	f.namedContact("Insta Guest", "contact-insta", false)
	rows = append(rows, map[string]any{
		"key": "luma-26", "name": "Insta Guest", "tags": []string{"hackwithbay-4"},
		"identities": []map[string]any{{"platform": "instagram", "handle": "insta.guest"}},
	})
	f.namedContact("Junk Guest", "contact-junk", false)
	rows = append(rows, map[string]any{
		"key": "luma-27", "name": "Junk Guest", "tags": []string{"hackwithbay-4"},
		"identities": []map[string]any{
			{"platform": "linkedin", "handle": "LinkedIn"},
			{"platform": "x", "handle": "in"},
		},
	})
	f.emails["known@example.com"] = []string{"contact-known"}
	f.namedContact("Known Guest", "contact-known", false)
	rows = append(rows,
		map[string]any{"key": "luma-28", "name": "Known Guest", "email": "known@example.com"},
		map[string]any{"key": "luma-29", "name": "Brand New Guest"},
	)
	return rows
}

func TestImportCohortRowsWithNothingToMatchOnAreFlaggedNotDuplicated(t *testing.T) {
	check := func(t *testing.T, mode string, summary sameNameImport, newContactID string) {
		t.Helper()
		if len(summary.Rows) != 29 {
			t.Fatalf("%s: %d rows", mode, len(summary.Rows))
		}
		for i, row := range summary.Rows[:27] {
			want := []string{"contact-guest-" + fmt.Sprintf("%02d", i+1)}
			if i == 25 {
				want = []string{"contact-insta"}
			}
			if i == 26 {
				want = []string{"contact-junk"}
				if len(row.RejectedIdentities) != 2 {
					t.Fatalf("%s: junk row rejected %v, want both identities", mode, row.RejectedIdentities)
				}
			}
			if row.Outcome != "possible_duplicate" || row.Action != "skip" || row.ContactID != "" ||
				!reflect.DeepEqual(row.NameMatches, want) {
				t.Fatalf("%s: row %d = %+v, want possible_duplicate/skip naming %v", mode, row.Row, row, want)
			}
			if !strings.Contains(row.Reason, "--allow-possible-duplicates") || !strings.Contains(row.Reason, "contactId") {
				t.Fatalf("%s: row %d reason %q doesn't say how to resolve it", mode, row.Row, row.Reason)
			}
			entry := summary.Mapping[row.Key]
			if entry.ContactID != nil || entry.Outcome != "possible_duplicate" || entry.Action != "skip" {
				t.Fatalf("%s: mapping[%s] = %+v, want a null contact", mode, row.Key, entry)
			}
		}
		if got := summary.Rows[27]; got.Outcome != "match" || got.ContactID != "contact-known" {
			t.Fatalf("%s: email row = %+v", mode, got)
		}
		if got := summary.Rows[28]; got.Outcome != "new" || got.Action != "create" || got.ContactID != newContactID {
			t.Fatalf("%s: new row = %+v, want new/create %s", mode, got, newContactID)
		}
		if summary.Created != 1 || summary.PossibleDuplicates != 27 || summary.Failed != 0 {
			t.Fatalf("%s: created %d, possibleDuplicates %d, failed %d", mode, summary.Created, summary.PossibleDuplicates, summary.Failed)
		}
	}

	t.Run("dry run", func(t *testing.T) {
		f := newFakeSignals(t)
		file := writeRowsFile(t, cohort582(f))
		summary, err := runSameNameImport(t, f, file, "--dedupe", "--dry-run")
		if err != nil {
			t.Fatalf("import --dry-run error = %v", err)
		}
		if len(f.writes) != 0 {
			t.Fatalf("dry run wrote %v", f.writes)
		}
		check(t, "dry run", summary, "row:29")
	})

	t.Run("real run", func(t *testing.T) {
		f := newFakeSignals(t)
		file := writeRowsFile(t, cohort582(f))
		summary, err := runSameNameImport(t, f, file, "--dedupe")
		if err != nil {
			t.Fatalf("import error = %v", err)
		}
		check(t, "real run", summary, "contact-new-1")
		if len(f.creates) != 1 || f.creates[0]["name"] != "Brand New Guest" {
			t.Fatalf("creates = %v, want only the new guest", f.creates)
		}
	})

	t.Run("allow possible duplicates", func(t *testing.T) {
		f := newFakeSignals(t)
		file := writeRowsFile(t, cohort582(f))
		summary, err := runSameNameImport(t, f, file, "--dedupe", "--allow-possible-duplicates")
		if err != nil {
			t.Fatalf("import error = %v", err)
		}
		if len(f.creates) != 28 || summary.Created != 28 || summary.PossibleDuplicates != 27 {
			t.Fatalf("creates = %d, created = %d, possibleDuplicates = %d; want 28, 28, 27",
				len(f.creates), summary.Created, summary.PossibleDuplicates)
		}
		if got := summary.Rows[0]; got.Outcome != "possible_duplicate" || got.Action != "create" || got.ContactID == "" {
			t.Fatalf("row 1 = %+v, want possible_duplicate/create with the new contact", got)
		}
	})
}

// Two rows with the same new name: the real run creates the first and then finds it by name, so
// the dry run must report the second the same way, against "row:1".
func TestImportSameNameRowsInOneFileMatchTheDryRun(t *testing.T) {
	rows := []map[string]any{{"name": "Twin Name"}, {"name": "twin  name"}}
	for _, mode := range []struct {
		name  string
		args  []string
		first string
	}{
		{"dry run", []string{"--dedupe", "--dry-run"}, "row:1"},
		{"real run", []string{"--dedupe"}, "contact-new-1"},
	} {
		t.Run(mode.name, func(t *testing.T) {
			f := newFakeSignals(t)
			summary, err := runSameNameImport(t, f, writeRowsFile(t, rows), mode.args...)
			if err != nil {
				t.Fatalf("import error = %v", err)
			}
			want := []string{
				"Twin Name new/create " + mode.first + " []",
				"twin  name possible_duplicate/skip  [" + mode.first + "]",
			}
			if got := rowShapes(summary.Rows); !reflect.DeepEqual(got, want) {
				t.Fatalf("rows = %v, want %v", got, want)
			}
		})
	}
}

func TestImportRowContactIDForcesTheMatch(t *testing.T) {
	setup := func(t *testing.T) (*fakeSignals, string) {
		f := newFakeSignals(t)
		f.namedContact("Old Name", "contact-7", false)
		f.namedContact("Gone Guest", "contact-9", true)
		f.contactClaim("x", "someone_else", "contact-8", false)
		f.namedContact("Same Name", "contact-other", false)
		file := writeRowsFile(t, []map[string]any{
			// Renamed since the first import, no identity: only contactId can match it.
			{"key": "a", "name": "New Name", "contactId": "contact-7", "tags": []string{"cohort-4"}},
			// contactId wins over a same-name contact elsewhere.
			{"key": "b", "name": "Same Name", "contact_id": "contact-7", "headline": "Founder"},
			{"key": "c", "name": "Gone Guest", "contactId": "contact-9"},
			{"key": "d", "name": "Clash", "contactId": "contact-7", "platform": "x", "platform_user_id": "someone_else"},
			{"key": "e", "name": "Missing", "contactId": "contact-404"},
		})
		return f, file
	}
	for _, mode := range []struct {
		name string
		args []string
	}{
		{"dry run", []string{"--dedupe", "--dry-run"}},
		{"real run", []string{"--dedupe"}},
	} {
		t.Run(mode.name, func(t *testing.T) {
			f, file := setup(t)
			summary, err := runSameNameImport(t, f, file, mode.args...)
			if err == nil {
				t.Fatalf("import succeeded; the missing contactId row should fail it")
			}
			want := []string{
				"New Name match/update contact-7 []",
				"Same Name match/update contact-7 []",
				"Gone Guest match/skip contact-9 []",
				"Clash conflict/skip  []",
				"Missing /failed  []",
			}
			if got := rowShapes(summary.Rows); !reflect.DeepEqual(got, want) {
				t.Fatalf("rows = %v, want %v", got, want)
			}
			for _, i := range []int{0, 1, 2} {
				if !summary.Rows[i].MatchedByContactID {
					t.Fatalf("row %d doesn't say contactId matched it: %+v", i+1, summary.Rows[i])
				}
			}
			if !strings.Contains(summary.Rows[2].Reason, "archived") {
				t.Fatalf("archived reason = %q", summary.Rows[2].Reason)
			}
			if r := summary.Rows[3].Reason; !strings.Contains(r, "contactId → contact contact-7") || !strings.Contains(r, "contact-8") {
				t.Fatalf("conflict reason = %q, want both contacts", r)
			}
			if e := summary.Rows[4].Error; !strings.Contains(e, "contact-404") || !strings.Contains(e, "names no contact") {
				t.Fatalf("missing contactId error = %q", e)
			}
			if summary.Created != 0 || len(f.creates) != 0 || summary.Failed != 1 {
				t.Fatalf("created %d (%d calls), failed %d; want nothing created and one failure",
					summary.Created, len(f.creates), summary.Failed)
			}
			if mode.name == "real run" {
				enriched := []string{}
				for _, input := range f.enriches {
					enriched = append(enriched, fmt.Sprint(input["contactId"]))
				}
				if !reflect.DeepEqual(enriched, []string{"contact-7", "contact-7"}) {
					t.Fatalf("enriched %v, want contact-7 twice", enriched)
				}
			}
		})
	}
}

// After the customer merges the duplicates, a re-import with the first run's mapping can name a
// merged-away contact. That contact is archived, but restoring it would bring the duplicate
// back, so the row is skipped and points at the contact it was merged into (#582).
func TestImportRowContactIDOfAMergedContactPointsAtTheSurvivor(t *testing.T) {
	for _, mode := range []struct {
		name string
		args []string
	}{
		{"dry run", []string{"--dedupe", "--dry-run"}},
		{"real run", []string{"--dedupe"}},
	} {
		t.Run(mode.name, func(t *testing.T) {
			f := newFakeSignals(t)
			f.namedContact("Merged Guest", "contact-survivor", false)
			f.namedContact("Merged Guest", "contact-merged", true)
			f.merged["contact-merged"] = "contact-survivor"
			// The merge moved the email to the survivor.
			f.emails["merged@example.com"] = []string{"contact-survivor"}
			file := writeRowsFile(t, []map[string]any{
				{"key": "a", "name": "Merged Guest", "email": "merged@example.com", "contactId": "contact-merged"},
			})
			summary, err := runSameNameImport(t, f, file, mode.args...)
			if err != nil {
				t.Fatalf("import: %v", err)
			}
			if got, want := rowShapes(summary.Rows), []string{"Merged Guest match/skip contact-merged []"}; !reflect.DeepEqual(got, want) {
				t.Fatalf("rows = %v, want %v", got, want)
			}
			reason := summary.Rows[0].Reason
			if !strings.Contains(reason, "contactId contact-merged was merged into contact-survivor") ||
				!strings.Contains(reason, "use contact-survivor") || strings.Contains(reason, "restore") {
				t.Fatalf("reason = %q, want it to point at the survivor and not say restore", reason)
			}
			if summary.Rows[0].MergedIntoContactID != "contact-survivor" {
				t.Fatalf("mergedIntoContactId = %q, want contact-survivor", summary.Rows[0].MergedIntoContactID)
			}
			if len(f.creates) != 0 || len(f.enriches) != 0 || summary.Created != 0 {
				t.Fatalf("created %d, enriched %d; want neither", len(f.creates), len(f.enriches))
			}
		})
	}
}

func TestImportContactIDUsageErrors(t *testing.T) {
	cases := []struct {
		name string
		row  map[string]any
		args []string
		want string
	}{
		{"needs --dedupe", map[string]any{"name": "A", "contactId": "contact-7"}, nil, "contactId needs --dedupe"},
		{"dry-run placeholder", map[string]any{"name": "A", "contactId": "row:3"}, []string{"--dedupe"}, "dry-run placeholder"},
		{"not a string", map[string]any{"name": "A", "contactId": 7}, []string{"--dedupe"}, "contactId must be a string"},
	}
	for _, tt := range cases {
		t.Run(tt.name, func(t *testing.T) {
			f := newFakeSignals(t)
			_, err := runSameNameImport(t, f, writeRowsFile(t, []map[string]any{tt.row}), tt.args...)
			if err == nil || !strings.Contains(err.Error(), tt.want) {
				t.Fatalf("error = %v, want %q", err, tt.want)
			}
			if len(f.calls) != 0 {
				t.Fatalf("calls = %v, want none before the usage error", f.calls)
			}
		})
	}
}

// A Signals without the #582 filters ignores name and contactId and lists contacts
// unfiltered. Neither may read as a match, and a new row must not be created unchecked.
func TestImportAgainstASignalsWithoutTheNameFilterFailsTheRowInsteadOfCreatingIt(t *testing.T) {
	f := newFakeSignals(t)
	f.legacyQueryContacts = true
	f.namedContact("Someone Else", "contact-1", false)
	summary, err := runSameNameImport(t, f, writeRowsFile(t, []map[string]any{
		{"name": "Fresh Guest"},
		{"name": "Mapped Guest", "contactId": "contact-7"},
	}), "--dedupe")
	if err == nil {
		t.Fatal("import succeeded against a Signals without the name filter")
	}
	if len(f.creates) != 0 || summary.Failed != 2 {
		t.Fatalf("creates = %v, failed = %d; want none and 2", f.creates, summary.Failed)
	}
	if e := summary.Rows[0].Error; !strings.Contains(e, "update Signals") {
		t.Fatalf("row 1 error = %q", e)
	}
	if e := summary.Rows[1].Error; !strings.Contains(e, "names no contact") {
		t.Fatalf("row 2 error = %q", e)
	}
}

func TestReconcileReportsPossibleDuplicatesAsImportWould(t *testing.T) {
	run := func(t *testing.T, args ...string) sameNameReconcile {
		f := newFakeSignals(t)
		file := writeRowsFile(t, cohort582(f))
		pointCLIAt(t, fakeSignalsServer(t, f))
		cmd := newReconcileCmd(&rootFlags{})
		cmd.SetArgs(append([]string{"--file", file}, args...))
		out, err := runCommandCapturingStdout(t, cmd.Execute)
		if err != nil {
			t.Fatalf("reconcile error = %v (output %s)", err, out)
		}
		if len(f.writes) != 0 {
			t.Fatalf("reconcile wrote %v", f.writes)
		}
		var summary sameNameReconcile
		if err := json.Unmarshal([]byte(strings.TrimSpace(out)), &summary); err != nil {
			t.Fatalf("decode %q: %v", out, err)
		}
		return summary
	}

	summary := run(t)
	if summary.PossibleDuplicates != 27 || summary.WouldCreate != 1 || summary.WouldSkip != 28 || summary.WouldMatch != 1 {
		t.Fatalf("summary = %+v", summary)
	}
	if got := summary.Rows[25]; got.Outcome != "possible_duplicate" || !reflect.DeepEqual(got.NameMatches, []string{"contact-insta"}) {
		t.Fatalf("instagram row = %+v", got)
	}

	allowed := run(t, "--allow-possible-duplicates")
	if allowed.PossibleDuplicates != 27 || allowed.WouldCreate != 28 {
		t.Fatalf("with --allow-possible-duplicates: %+v", allowed)
	}
}

// A CSV's contactId column forces the match like the JSON key does (#582). CSV headers are
// lowercased, so `contactId` arrives as `contactid`; every spelling of the column must count,
// or the row loses its forced match and, without --dedupe, is created again.
func TestImportCSVContactIDColumnForcesTheMatch(t *testing.T) {
	writeCSV := func(t *testing.T, header string) string {
		t.Helper()
		path := filepath.Join(t.TempDir(), "contacts.csv")
		body := "key,name," + header + "\na,New Name,contact-7\n"
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		return path
	}
	for _, header := range []string{"contactId", "ContactID", "contact_id", "Contact-Id"} {
		for _, mode := range []struct {
			name string
			args []string
		}{
			{"dry run", []string{"--dedupe", "--dry-run"}},
			{"real run", []string{"--dedupe"}},
		} {
			t.Run(header+"/"+mode.name, func(t *testing.T) {
				f := newFakeSignals(t)
				f.namedContact("Old Name", "contact-7", false)
				summary, err := runSameNameImport(t, f, writeCSV(t, header), mode.args...)
				if err != nil {
					t.Fatalf("import: %v", err)
				}
				if got, want := rowShapes(summary.Rows), []string{"New Name match/update contact-7 []"}; !reflect.DeepEqual(got, want) {
					t.Fatalf("rows = %v, want %v", got, want)
				}
				if !summary.Rows[0].MatchedByContactID {
					t.Fatalf("row doesn't say contactId matched it: %+v", summary.Rows[0])
				}
				if len(f.creates) != 0 || summary.Created != 0 {
					t.Fatalf("created %d (%d calls), want none", summary.Created, len(f.creates))
				}
			})
		}
		t.Run(header+"/without --dedupe", func(t *testing.T) {
			f := newFakeSignals(t)
			_, err := runSameNameImport(t, f, writeCSV(t, header))
			if err == nil || !strings.Contains(err.Error(), "contactId needs --dedupe") {
				t.Fatalf("error = %v, want contactId needs --dedupe", err)
			}
			if len(f.calls) != 0 {
				t.Fatalf("calls = %v, want none", f.calls)
			}
		})
	}
}

// A name shared by more contacts than one query_contacts page holds (100) lists them all, so the
// contact the operator needs to pick is never hidden (#588 review): 150 contacts need page 2.
func TestImportPossibleDuplicateListsEverySameNameContact(t *testing.T) {
	for _, mode := range []struct {
		name string
		args []string
	}{
		{"dry run", []string{"--dedupe", "--dry-run"}},
		{"real run", []string{"--dedupe"}},
	} {
		t.Run(mode.name, func(t *testing.T) {
			f := newFakeSignals(t)
			want := []string{}
			for i := 1; i <= 150; i++ {
				// Zero-padded, so the sorted nameMatches is the insertion order.
				id := fmt.Sprintf("contact-nguyen-%03d", i)
				f.namedContact("Nguyen Van An", id, false)
				want = append(want, id)
			}
			summary, err := runSameNameImport(t, f, writeRowsFile(t, []map[string]any{{"name": "Nguyen Van An"}}), mode.args...)
			if err != nil {
				t.Fatalf("import: %v", err)
			}
			row := summary.Rows[0]
			if row.Outcome != "possible_duplicate" || row.Action != "skip" {
				t.Fatalf("row = %+v, want possible_duplicate/skip", row)
			}
			if !reflect.DeepEqual(row.NameMatches, want) {
				t.Fatalf("nameMatches has %d contacts, want all 150 in order: %v", len(row.NameMatches), row.NameMatches)
			}
			if !reflect.DeepEqual(f.namePages, []int{1, 2}) {
				t.Fatalf("name query pages = %v, want [1 2]", f.namePages)
			}
			if len(f.creates) != 0 {
				t.Fatalf("created %d", len(f.creates))
			}
		})
	}
}

// The lookup stops at sameNameMaxPages pages: a name more contacts share fails the row rather
// than listing part of them, and a name that exactly fills the last page is listed in full. The
// cap is lowered to 2 pages (200 contacts) so the fixtures stay small; the boundary logic is the
// production code's.
func TestImportSameNameLookupCap(t *testing.T) {
	saved := sameNameMaxPages
	sameNameMaxPages = 2
	t.Cleanup(func() { sameNameMaxPages = saved })
	seed := func(f *fakeSignals, n int) {
		for i := 1; i <= n; i++ {
			f.namedContact("Tran Thi Mai", fmt.Sprintf("contact-tran-%03d", i), false)
		}
	}
	for _, mode := range []struct {
		name string
		args []string
	}{
		{"dry run", []string{"--dedupe", "--dry-run"}},
		{"real run", []string{"--dedupe"}},
	} {
		t.Run(mode.name+"/over the cap fails the row", func(t *testing.T) {
			f := newFakeSignals(t)
			seed(f, 201)
			summary, err := runSameNameImport(t, f, writeRowsFile(t, []map[string]any{{"name": "Tran Thi Mai"}}), mode.args...)
			if err == nil {
				t.Fatal("import succeeded; a name over the cap should fail its row")
			}
			row := summary.Rows[0]
			if row.Action != "failed" || !strings.Contains(row.Error, "more than 200 contacts share this name") {
				t.Fatalf("row = %+v, want failed with the cap error", row)
			}
			if summary.Failed != 1 || len(f.creates) != 0 || len(row.NameMatches) != 0 {
				t.Fatalf("failed %d, created %d, nameMatches %d; want 1, 0, 0", summary.Failed, len(f.creates), len(row.NameMatches))
			}
			if !reflect.DeepEqual(f.namePages, []int{1, 2}) {
				t.Fatalf("name query pages = %v, want [1 2]: stop at the cap", f.namePages)
			}
		})
		t.Run(mode.name+"/exactly at the cap is listed", func(t *testing.T) {
			f := newFakeSignals(t)
			seed(f, 200)
			summary, err := runSameNameImport(t, f, writeRowsFile(t, []map[string]any{{"name": "Tran Thi Mai"}}), mode.args...)
			if err != nil {
				t.Fatalf("import: %v", err)
			}
			if row := summary.Rows[0]; row.Outcome != "possible_duplicate" || len(row.NameMatches) != 200 {
				t.Fatalf("row = %s/%s with %d nameMatches, want possible_duplicate with 200", row.Outcome, row.Action, len(row.NameMatches))
			}
		})
	}
}

// --allow-possible-duplicates shapes the import preview; a merge of staged duplicate groups never
// reads it, so the combination is a usage error, as --min-confidence without --merge is.
func TestReconcileMergeRejectsAllowPossibleDuplicates(t *testing.T) {
	f := newFakeSignals(t)
	pointCLIAt(t, fakeSignalsServer(t, f))
	cmd := newReconcileCmd(&rootFlags{})
	cmd.SetArgs([]string{"--merge", "--file", writeRowsFile(t, []map[string]any{}), "--allow-possible-duplicates"})
	_, err := runCommandCapturingStdout(t, cmd.Execute)
	if err == nil || !strings.Contains(err.Error(), "--allow-possible-duplicates doesn't apply with --merge") {
		t.Fatalf("error = %v, want the usage error", err)
	}
	if len(f.calls) != 0 {
		t.Fatalf("calls = %v, want none", f.calls)
	}
}
