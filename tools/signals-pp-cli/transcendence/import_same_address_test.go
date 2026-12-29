package cli

import (
	"encoding/json"
	"fmt"
	"io"
	"reflect"
	"slices"
	"strings"
	"testing"
)

// peopleStore is a fakeSignals that compares names, as Signals does since #766: whoever has an
// address counts for a row only when the name fits. Here a name fits when it is equal, or when
// either is the last name alone, and "Unknown" or an address fits everybody. Of several equal
// names, only the newest counts. The real rule is tested in Signals.
type peopleStore struct {
	*fakeSignals
	names   map[string]string
	holders map[string][]string // address → contact IDs
	// older answers without comparing, like a Signals before #766.
	older   bool
	persons []map[string]any
}

func newPeopleStore(t *testing.T) *peopleStore {
	return &peopleStore{fakeSignals: newFakeSignals(t), names: map[string]string{}, holders: map[string][]string{}}
}

func (s *peopleStore) add(id, name, address string, isAccount bool) {
	s.namedContact(name, id, false)
	s.names[id] = name
	s.holders[address] = append(s.holders[address], id)
	if _, taken := s.claims[claimKey("gmail", address)]; isAccount && !taken {
		s.contactClaim("gmail", address, id, false)
	} else if !isAccount {
		s.emails[address] = append(s.emails[address], id)
	}
}

func (s *peopleStore) invoke(tool string, input map[string]any) (map[string]any, error) {
	if tool == "upsert_contact_identity" && input["platform"] == "gmail" {
		// A second person can have the address: Signals stores it with the contact's ID behind it.
		address, _ := input["platformUserId"].(string)
		if id := input["contactId"].(string); !slices.Contains(s.holders[address], id) {
			s.holders[address] = append(s.holders[address], id)
		}
		if claimant, taken := s.claims[claimKey("gmail", address)]; taken && claimant["contactId"] != input["contactId"] {
			s.calls = append(s.calls, tool)
			s.upserts = append(s.upserts, input)
			return map[string]any{}, nil
		}
	}
	result, err := s.fakeSignals.invoke(tool, input)
	if err != nil {
		return result, err
	}
	if tool == "create_contact" {
		id, name := result["id"].(string), input["name"].(string)
		s.names[id] = name
		if handle, ok := input["platformHandle"].(string); ok && input["platform"] == "gmail" {
			s.holders[handle] = append(s.holders[handle], id)
			if _, taken := s.claims[claimKey("gmail", handle)]; !taken {
				s.contactClaim("gmail", handle, id, false)
			}
		}
		for address, ids := range s.emails {
			for _, one := range ids {
				if one == id {
					s.holders[address] = append(s.holders[address], id)
				}
			}
		}
	}
	person, asked := input["person"].(map[string]any)
	if !asked {
		return result, nil
	}
	s.persons = append(s.persons, person)
	if s.older {
		return result, nil
	}
	address, isEmail := input["email"].(string)
	if !isEmail {
		address, _ = input["platformUserId"].(string)
	}
	people := []map[string]any{}
	for _, id := range s.holders[address] {
		people = append(people, map[string]any{"id": id, "name": s.names[id]})
	}
	switch planned := person["planned"].(type) {
	case []map[string]any:
		people = append(people, planned...)
	case []any: // over HTTP
		for _, one := range planned {
			people = append(people, one.(map[string]any))
		}
	}
	found, equal := []any{}, []any{}
	for _, one := range people {
		name, isNew := one["name"].(string)
		if !isNew {
			name = s.names[one["id"].(string)]
		}
		sent := person["name"].(string)
		if name == sent {
			equal = []any{one["id"]}
		}
		if name == sent || sent == "Unknown" || strings.Contains(sent, "@") || strings.HasSuffix(name, " "+sent) || strings.HasSuffix(sent, " "+name) {
			found = append(found, one["id"])
		}
	}
	if len(equal) > 0 {
		found = equal
	}
	result["person"] = map[string]any{"isAccount": strings.HasPrefix(address, "c1"), "contactIds": found}
	return result, nil
}

const homeAddress = "home@example.com"

// addressRows are one row in each way to name the address.
func addressRows(name string) map[string]contactRow {
	return map[string]contactRow{
		"email":  {Name: name, Email: homeAddress},
		"handle": {Name: name, Platform: "gmail", PlatformHandle: homeAddress},
		"id":     {Name: name, Platform: "gmail", PlatformUserID: homeAddress},
		"second": {Name: name, Platform: "x", PlatformUserID: "x_" + strings.ReplaceAll(name, " ", ""), SecondaryIdentities: []rowIdentity{{Platform: "gmail", PlatformHandle: homeAddress}}},
	}
}

func classified(t *testing.T, store *peopleStore, row contactRow) rowMatch {
	t.Helper()
	match, err := classifyContactRow(row, store.invoke)
	if err != nil {
		t.Fatal(err)
	}
	return match
}

func TestAnAddressOnlyMatchesAContactWhoseNameFits(t *testing.T) {
	for way := range addressRows("") {
		store := newPeopleStore(t)
		store.add("alice", "Alice Hill", homeAddress, way != "email")

		if match := classified(t, store, addressRows("Bob Hill")[way]); match.Outcome != rowOutcomeNew || len(match.Claims)+len(match.EmailMatches) > 0 {
			t.Errorf("%s: another name = %+v, want new", way, match)
		}
		match := classified(t, store, addressRows("Alice Hill")[way])
		if match.Outcome != rowOutcomeMatch || match.ContactID != "alice" || match.Reason != "the address and the name fit contact alice" {
			t.Errorf("%s: the same name = %+v, want a match on alice that names the reason", way, match)
		}
		store.add("bob", "Bob Hill", homeAddress, way != "email")
		if match := classified(t, store, addressRows("Bob Hill")[way]); match.Outcome != rowOutcomeMatch || match.ContactID != "bob" {
			t.Errorf("%s: the second person = %+v, want a match on bob", way, match)
		}
		if match := classified(t, store, addressRows("Hill")[way]); match.Outcome != rowOutcomeConflict || !strings.Contains(match.Reason, "alice") || !strings.Contains(match.Reason, "bob") {
			t.Errorf("%s: a name that fits both = %+v, want a conflict that names both", way, match)
		}

		own := addressRows("Bob Hill")[way]
		own.ContactID = "bob"
		if match := classified(t, store, own); match.Outcome != rowOutcomeMatch || match.ContactID != "bob" || match.Reason != "" {
			t.Errorf("%s: own contactId = %+v, want bob", way, match)
		}
		own.Name = "Hill"
		if match := classified(t, store, own); match.Outcome != rowOutcomeMatch || match.ContactID != "bob" {
			t.Errorf("%s: own contactId, a name that fits both = %+v, want bob", way, match)
		}
		own.Name = "Alice Hill"
		if match := classified(t, store, own); match.Outcome != rowOutcomeConflict {
			t.Errorf("%s: own contactId, the name of another = %+v, want a conflict", way, match)
		}
		store.add("bob-2", "Bob Hill", homeAddress, way != "email")
		own.Name = "Bob Hill"
		if match := classified(t, store, own); match.Outcome != rowOutcomeConflict || !strings.Contains(match.Reason, "bob-2") {
			t.Errorf("%s: own contactId, Signals names somebody else = %+v, want a conflict with bob-2", way, match)
		}
	}
}

func TestAnAccountIDAndAHiddenHolderCountWhateverTheName(t *testing.T) {
	store := newPeopleStore(t)
	store.contactClaim("gmail", "c101", "alice", false)
	store.contactClaim("gmail", "old@example.com", "gone", true)
	store.orgClaim("gmail", "office@example.com", "org-1")
	for id, want := range map[string]string{"c101": rowOutcomeMatch, "old@example.com": rowOutcomeMatch, "office@example.com": rowOutcomeConflict} {
		match := classified(t, store, contactRow{Name: "Bob Hill", Platform: "gmail", PlatformUserID: id})
		if match.Outcome != want || match.Archived != (id == "old@example.com") || strings.Contains(match.Reason, "name") {
			t.Errorf("%s = %+v, want %s", id, match, want)
		}
	}
	store.add("dora", "Dora Reed", "office@example.com", false)
	if match := classified(t, store, contactRow{Name: "Dora Reed", Platform: "gmail", PlatformUserID: "office@example.com"}); match.Outcome != rowOutcomeConflict {
		t.Errorf("found by name, the account of an org = %+v, want a conflict", match)
	}
	// Somebody found by the name comes before the archived holder of the plain address.
	store.add("bob", "Bob Hill", "old@example.com", true)
	if match := classified(t, store, contactRow{Name: "Bob Hill", Platform: "gmail", PlatformUserID: "old@example.com"}); match.ContactID != "bob" || match.Archived {
		t.Errorf("found by name = %+v, want bob", match)
	}
}

func TestTheRowsNameAndAccountGoToSignalsAsTheyAre(t *testing.T) {
	store := newPeopleStore(t)
	row := contactRow{Name: "Bob Hill", Email: homeAddress, Platform: "gmail", PlatformUserID: "c102", PlatformHandle: "@bob"}
	classified(t, store, row)
	want := []map[string]any{{"name": "Bob Hill"}, {"name": "Bob Hill", "platformUserId": "c102", "platformHandle": "@bob"}}
	if !reflect.DeepEqual(store.persons, want) {
		t.Fatalf("persons = %v, want %v", store.persons, want)
	}
	store.persons = nil
	classified(t, store, contactRow{Name: "Bob Hill", Platform: "x", PlatformUserID: "bob"})
	if len(store.persons) > 0 {
		t.Fatalf("on another platform asked %v; want no name sent", store.persons)
	}
}

func TestARowNamedByAnAddressOrUnknownGoesByTheAddress(t *testing.T) {
	file := writeRowsFile(t, []map[string]any{{"name": "Unknown", "email": homeAddress}, {"name": homeAddress, "platform": "gmail", "platform_handle": homeAddress}})
	rows, err := readContactRows(file, 10, io.Discard)
	if err != nil || len(rows) != 2 {
		t.Fatalf("rows = %v, %v", rows, err)
	}
	store := newPeopleStore(t)
	store.add("alice", "Alice Hill", homeAddress, true)
	for _, row := range rows {
		if match := classified(t, store, row); match.Outcome != rowOutcomeMatch || match.ContactID != "alice" {
			t.Errorf("%s = %+v, want the only contact with the address", row.Name, match)
		}
	}
	store.add("bob", "Bob Hill", homeAddress, true)
	for _, row := range rows {
		if match := classified(t, store, row); match.Outcome != rowOutcomeConflict {
			t.Errorf("%s, two people = %+v, want a conflict", row.Name, match)
		}
	}
}

func TestAContactFoundByItsEmailGetsTheAccountOfTheRow(t *testing.T) {
	store := familyStore(t)
	store.add("known", "Known Moss", homeAddress, false)
	row := contactRow{Name: "Known Moss", Platform: "x", PlatformUserID: "known", SecondaryIdentities: []rowIdentity{{Platform: "gmail", PlatformHandle: homeAddress}}}
	summary := newSummary()
	if err := importContactChunkWithInvoker([]contactRow{row}, true, false, &summary, store.invoke); err != nil || summary.Failed > 0 {
		t.Fatalf("import = %v, %v", err, summary.Errors)
	}
	if !slices.ContainsFunc(store.upserts, func(one map[string]any) bool { return one["platform"] == "gmail" && one["contactId"] == "known" }) {
		t.Fatalf("upserts = %v, want the gmail account on known", store.upserts)
	}
}

func familyRows() []contactRow {
	return []contactRow{
		{Name: "Alice Hill", Email: homeAddress, Title: "CEO"},
		{Name: "Bob Hill", Email: homeAddress, Title: "CTO"},
		{Name: "Alice Hill", Email: homeAddress, Company: "Acme"},
		{Name: "Bob Hill", Platform: "gmail", PlatformHandle: homeAddress},
		{Name: "Hill", Email: homeAddress},
		{Name: "Known Moss", Platform: "x", PlatformUserID: "known", SecondaryIdentities: []rowIdentity{{Platform: "gmail", PlatformHandle: "moss"}}},
		{Name: "Carl Moss", Platform: "gmail", PlatformHandle: "moss"},
		{Name: "Known Moss", Platform: "gmail", PlatformHandle: "moss"},
		{Name: "Dora Reed", Platform: "gmail", PlatformUserID: "c109"},
		{Name: "D. Reed", Platform: "gmail", PlatformUserID: "c109"},
	}
}

func importFamily(t *testing.T, store *peopleStore, dryRun bool) importContactsSummary {
	t.Helper()
	summary := newSummary()
	invoke := store.invoke
	var planned []string
	if dryRun {
		invoke = dryRunInvoker(store.invoke, &planned)
	}
	if err := importContactChunkWithInvoker(familyRows(), true, dryRun, &summary, invoke); err != nil {
		t.Fatal(err)
	}
	return summary
}

func familyStore(t *testing.T) *peopleStore {
	store := newPeopleStore(t)
	store.contactClaim("x", "known", "known", false)
	store.namedContact("Known Moss", "known", false)
	store.names["known"] = "Known Moss"
	return store
}

func outcomes(rows []rowReport) []string {
	out := []string{}
	for _, row := range rows {
		out = append(out, fmt.Sprintf("%s %s %s", row.Outcome, row.Action, row.ContactID))
	}
	return out
}

func TestADryRunKeepsTwoPeopleWithOneAddressApartAsARealRunDoes(t *testing.T) {
	want := []string{
		"new create row:1", "new create row:2", "match update row:1", "match update row:2", "conflict skip ",
		"match update known", "new create row:7", "match update known", "new create row:9", "match update row:9",
	}
	dryStore := familyStore(t)
	dry := importFamily(t, dryStore, true)
	if got := outcomes(dry.Rows); !reflect.DeepEqual(got, want) || len(dryStore.writes) > 0 {
		t.Fatalf("dry run = %q, writes %v; want %q", got, dryStore.writes, want)
	}
	realStore := familyStore(t)
	real := importFamily(t, realStore, false)
	got := outcomes(real.Rows)
	for from, to := range map[string]string{"contact-new-1": "row:1", "contact-new-2": "row:2", "contact-new-3": "row:7", "contact-new-4": "row:9"} {
		for index := range got {
			got[index] = strings.ReplaceAll(got[index], from, to)
		}
	}
	if !reflect.DeepEqual(got, want) || real.Failed > 0 {
		t.Fatalf("real run = %q, errors %v; want %q", got, real.Errors, want)
	}
	for _, input := range realStore.enriches {
		if input["contactId"] == "contact-new-1" && input["title"] == "CTO" {
			t.Fatal("the second person's title went to the first contact")
		}
	}

	pointCLIAt(t, fakeSignalsServerFor(t, familyStore(t).invoke))
	rows := []map[string]any{}
	for _, row := range familyRows() {
		line := map[string]any{"name": row.Name, "email": row.Email, "title": row.Title, "company": row.Company, "platform": row.Platform, "platform_user_id": row.PlatformUserID, "platform_handle": row.PlatformHandle}
		for _, identity := range row.SecondaryIdentities {
			line["identities"] = []map[string]any{{"platform": identity.Platform, "handle": identity.PlatformHandle}}
		}
		rows = append(rows, line)
	}
	var preview reconcileSummary
	runReconcileFile(t, writeRowsFile(t, rows), &preview)
	for index, row := range preview.Rows {
		if have := fmt.Sprintf("%s %s", row.Outcome, row.Action); !strings.HasPrefix(want[index], have) {
			t.Errorf("reconcile row %d = %q, want %q", index+1, have, want[index])
		}
	}
}

func TestAnOlderSignalsDecidesByTheAddressAndTheReportSaysSo(t *testing.T) {
	store := newPeopleStore(t)
	store.older = true
	store.add("alice", "Alice Hill", homeAddress, false)
	summary := newSummary()
	rows := []contactRow{{Name: "Bob Hill", Email: homeAddress}, {Name: "Carl Moss", Platform: "x", PlatformUserID: "carl"}}
	if err := importContactChunkWithInvoker(rows, true, false, &summary, store.invoke); err != nil {
		t.Fatal(err)
	}
	if got := outcomes(summary.Rows); got[0] != "match update alice" || summary.Rows[0].Reason != "" || summary.NamesNotCompared != 1 {
		t.Fatalf("rows = %q, reason %q, not compared %d", got, summary.Rows[0].Reason, summary.NamesNotCompared)
	}

	pointCLIAt(t, fakeSignalsServerFor(t, store.invoke))
	file := writeRowsFile(t, []map[string]any{{"name": "Bob Hill", "email": homeAddress}})
	var preview reconcileSummary
	runReconcileFile(t, file, &preview)
	if preview.NamesNotCompared != 1 {
		t.Fatalf("reconcile namesNotCompared = %d, want 1", preview.NamesNotCompared)
	}
	command := newImportContactsCmd(&rootFlags{})
	command.SetArgs([]string{"--file", file, "--dedupe"})
	out, err := runCommandCapturingStdout(t, command.Execute)
	var report importContactsSummary
	if err != nil || json.Unmarshal([]byte(out), &report) != nil {
		t.Fatalf("import = %v, %s", err, out)
	}
	if report.NamesNotCompared != 1 || len(report.Notes) != 1 || !strings.Contains(report.Notes[0], "didn't compare the name") {
		t.Fatalf("report = %s", out)
	}
}

func TestAPreviewNamesEachPlannedPersonOnce(t *testing.T) {
	plan := newDryRunPlan()
	for index, name := range []string{"Alice Hill", "Bob Hill"} {
		email := []string{"", homeAddress}[index] // the first one has the address only next to an ID
		row := contactRow{Name: name, Email: email, Platform: "gmail", PlatformUserID: "c10" + fmt.Sprint(index), PlatformHandle: "@" + homeAddress}
		plan.record(index+1, row, rowMatch{Outcome: rowOutcomeNew}, rowActionCreate)
	}
	plan.record(3, contactRow{Email: homeAddress, Platform: "gmail", PlatformHandle: homeAddress}, rowMatch{Outcome: rowOutcomeMatch, ContactID: "carl"}, rowActionUpdate)
	input := map[string]any{"platformUserId": homeAddress, "person": map[string]any{"name": "Hill", "platformHandle": homeAddress}}
	person := plan.withPlanned(input)["person"].(map[string]any)
	want := []map[string]any{{"id": "carl"}, {"id": "row:1", "name": "Alice Hill"}, {"id": "row:2", "name": "Bob Hill"}}
	planned, _ := person["planned"].([]map[string]any)
	slices.SortFunc(planned, func(a, b map[string]any) int { return strings.Compare(a["id"].(string), b["id"].(string)) })
	if !reflect.DeepEqual(planned, want) || input["person"].(map[string]any)["planned"] != nil {
		t.Fatalf("planned = %v, input %v; want %v and the input as it was", planned, input, want)
	}
}

func runReconcileFile(t *testing.T, file string, into *reconcileSummary) {
	t.Helper()
	command := newReconcileCmd(&rootFlags{})
	command.SetArgs([]string{"--file", file})
	out, err := runCommandCapturingStdout(t, command.Execute)
	if err != nil || json.Unmarshal([]byte(out), into) != nil {
		t.Fatalf("reconcile = %v, %s", err, out)
	}
}

func TestAContactGetsTheNameOfTheRowAndThePreviewRemembersIt(t *testing.T) {
	rows := []contactRow{{Name: "Alice Hill", Email: homeAddress}, {Name: "Carl Moss", Platform: "gmail", PlatformHandle: "hills"}, {Name: "Hill"}, {Name: "Alice Hill"}}
	person := map[string]any{"name": "Alice Hill", "byAddress": true}
	for _, dryRun := range []bool{true, false} {
		store := newPeopleStore(t)
		store.add("hill", "Hill", homeAddress, false)
		var planned []string
		invoke := func(tool string, input map[string]any) (map[string]any, error) {
			if sent, _ := input["person"].(map[string]any); input["contactId"] != nil && tool == "query_contacts" && sent["name"] == "Alice Hill" {
				return map[string]any{"contacts": []any{}, "person": map[string]any{"takesName": map[string]any{
					"name": "Alice Hill", "nameKey": "alice hill", "emails": []any{homeAddress}, "handles": []any{"hills"},
				}}}, nil
			}
			return store.invoke(tool, input)
		}
		if dryRun {
			invoke = dryRunInvoker(invoke, &planned)
		}
		summary := newSummary()
		if err := importContactChunkWithInvoker(rows, true, dryRun, &summary, invoke); err != nil || summary.Failed > 0 {
			t.Fatalf("import = %v, %v", err, summary.Errors)
		}
		if want := `the address and the name fit contact hill, which gets the name "Alice Hill"`; summary.Rows[0].Reason != want {
			t.Errorf("reason = %q, want %q", summary.Rows[0].Reason, want)
		}
		if !dryRun {
			if len(store.enriches) == 0 || !reflect.DeepEqual(store.enriches[0]["person"], person) {
				t.Errorf("enrich_contact = %v, want the person %v", store.enriches, person)
			}
			continue
		}
		want := []map[string]any{{"id": "hill", "takes": []map[string]any{person}}}
		if got := store.persons[1]["planned"]; !reflect.DeepEqual(got, want) {
			t.Errorf("planned at the other address = %v, want %v", got, want)
		}
		if got := outcomes(summary.Rows)[2:]; got[0] != "new create row:3" || got[1] != "possible_duplicate skip " {
			t.Errorf("by the name alone = %q, want nobody called Hill any more, and Alice Hill known", got)
		}
	}
}
