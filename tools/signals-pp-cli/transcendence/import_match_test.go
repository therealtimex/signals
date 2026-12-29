package cli

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
)

// fakeSignals is an in-memory Signals for dedupe tests: contacts by email, and platform
// claims keyed exactly as resolve_platform_claim resolves them.
type fakeSignals struct {
	t        *testing.T
	emails   map[string][]string
	claims   map[string]map[string]any
	calls    []string
	writes   []string
	upserts  []map[string]any
	creates  []map[string]any
	enriches []map[string]any
	niches   map[string]bool
	events   map[string]bool
	// privateEvents are the events query_events reports as local_only.
	privateEvents map[string]bool
	// edgeScopes records the scope each event edge was written with ("" when none was sent).
	edgeScopes map[string]string
	edges      map[string]int // "contactId->nicheId" → upsert_edge calls
	nextID     int
	// names are contacts by fakeNameKey (#582); archived holds every known contact ID and
	// whether it is archived, for the contactId filter.
	names    map[string][]string
	archived map[string]bool
	// merged maps a merged-away contact ID to the contact it was merged into, as
	// query_contacts reports it (mergedIntoContactId).
	merged map[string]string
	// legacyQueryContacts answers query_contacts as a Signals without the #582 filters does:
	// it drops the unknown name and contactId keys, lists contacts unfiltered, and sends no
	// nameKey.
	legacyQueryContacts bool
	// namePages records the page of each query_contacts name call, to check paging.
	namePages []int
}

func newFakeSignals(t *testing.T) *fakeSignals {
	return &fakeSignals{
		t: t, emails: map[string][]string{}, claims: map[string]map[string]any{},
		niches: map[string]bool{}, events: map[string]bool{}, privateEvents: map[string]bool{}, edgeScopes: map[string]string{}, edges: map[string]int{},
		names: map[string][]string{}, archived: map[string]bool{}, merged: map[string]string{},
	}
}

// fakeNameKey stands in for the server's exactPersonNameKey: case and spacing only.
func fakeNameKey(name string) string {
	return strings.ToLower(strings.Join(strings.Fields(name), " "))
}

// namedContact records an existing contact by name, as the query_contacts name filter sees it.
func (f *fakeSignals) namedContact(name, contactID string, archived bool) {
	f.names[fakeNameKey(name)] = append(f.names[fakeNameKey(name)], contactID)
	f.archived[contactID] = archived
}

// emptyNameLookup answers a query_contacts name lookup with no same-name contact, as a
// server with the #582 filter does. Fakes that don't model names use it.
func emptyNameLookup(input map[string]any) (map[string]any, bool) {
	name, ok := input["name"].(string)
	if !ok {
		return nil, false
	}
	return map[string]any{"nameKey": fakeNameKey(name), "contacts": []any{}}, true
}

func claimKey(platform, platformUserID string) string {
	return platform + "\x00" + platformUserID
}

func (f *fakeSignals) contactClaim(platform, platformUserID, contactID string, archived bool) {
	f.claims[claimKey(platform, platformUserID)] = map[string]any{
		"kind": "contact", "contactId": contactID, "identityId": "identity-" + platformUserID, "archived": archived,
	}
}

func (f *fakeSignals) orgClaim(platform, platformUserID, orgID string) {
	f.claims[claimKey(platform, platformUserID)] = map[string]any{
		"kind": "org", "orgId": orgID, "identityId": "org-identity-" + platformUserID,
	}
}

func (f *fakeSignals) invoke(tool string, input map[string]any) (map[string]any, error) {
	f.calls = append(f.calls, tool)
	if _, readOnly := readOnlyImportTools[tool]; !readOnly {
		f.writes = append(f.writes, tool)
	}
	switch tool {
	case "query_contacts":
		if _, email := input["email"]; f.legacyQueryContacts && !email {
			contacts := []any{}
			for id, archived := range f.archived {
				if !archived {
					contacts = append(contacts, map[string]any{"id": id})
				}
			}
			return map[string]any{"contacts": contacts}, nil
		}
		if name, ok := input["name"].(string); ok {
			matches := []any{}
			for _, id := range f.names[fakeNameKey(name)] {
				if !f.archived[id] {
					matches = append(matches, map[string]any{"id": id})
				}
			}
			// Paged as the server pages: pageSize (default 20) from page (default 1), with total.
			page, pageSize := fakeIntInput(input["page"], 1), fakeIntInput(input["pageSize"], 20)
			f.namePages = append(f.namePages, page)
			start := min((page-1)*pageSize, len(matches))
			end := min(start+pageSize, len(matches))
			return map[string]any{"nameKey": fakeNameKey(name), "total": len(matches), "contacts": matches[start:end]}, nil
		}
		if id, ok := input["contactId"].(string); ok {
			contacts := []any{}
			if archived, known := f.archived[id]; known {
				contact := map[string]any{"id": id, "archived": archived}
				if into, ok := f.merged[id]; ok {
					contact["mergedIntoContactId"] = into
				}
				contacts = append(contacts, contact)
			}
			return map[string]any{"contacts": contacts}, nil
		}
		email, _ := input["email"].(string)
		contacts := []any{}
		for _, id := range f.emails[email] {
			contacts = append(contacts, map[string]any{"id": id})
		}
		return map[string]any{"contacts": contacts}, nil
	case "resolve_platform_claim":
		platform, _ := input["platform"].(string)
		key, _ := input["platformUserId"].(string)
		if claimant, ok := f.claims[claimKey(platform, key)]; ok {
			return map[string]any{"claimed": true, "claimant": claimant}, nil
		}
		return map[string]any{"claimed": false}, nil
	case "create_contact":
		f.creates = append(f.creates, input)
		f.nextID++
		id := fmt.Sprintf("contact-new-%d", f.nextID)
		name, _ := input["name"].(string)
		f.namedContact(name, id, false)
		if platform, ok := input["platform"].(string); ok {
			key, _ := input["platformUserId"].(string)
			f.contactClaim(platform, key, id, false)
		}
		// In-process callers pass []map[string]any; over HTTP (fakeSignalsServer) the same
		// channels decode as []any. Record the email either way.
		var channels []map[string]any
		switch raw := input["channels"].(type) {
		case []map[string]any:
			channels = raw
		case []any:
			for _, item := range raw {
				if channel, ok := item.(map[string]any); ok {
					channels = append(channels, channel)
				}
			}
		}
		for _, channel := range channels {
			if channel["channelType"] == "email" {
				email, _ := channel["value"].(string)
				f.emails[email] = append(f.emails[email], id)
			}
		}
		return map[string]any{"id": id}, nil
	case "upsert_contact_identity":
		platform, _ := input["platform"].(string)
		key, _ := input["platformUserId"].(string)
		if _, hasEvidence := input["identityEvidenceToken"]; key == "" && !hasEvidence {
			// The server's rule (handleUpsertContactIdentity).
			return nil, usageErr(fmt.Errorf(
				"upsert_contact_identity: platform and platformUserId, or identityEvidenceToken, are required when creating a new identity",
			))
		}
		f.upserts = append(f.upserts, input)
		contactID, _ := input["contactId"].(string)
		if claimant, ok := f.claims[claimKey(platform, key)]; ok && claimant["contactId"] != contactID {
			return nil, apiErr(fmt.Errorf("upsert_contact_identity (CONFLICT): already claimed"))
		}
		f.contactClaim(platform, key, contactID, false)
		return map[string]any{}, nil
	case "query_niches":
		id, _ := input["id"].(string)
		niches := []any{}
		if f.niches[id] {
			niches = append(niches, map[string]any{"id": id, "name": "Niche " + id})
		}
		return map[string]any{"total": float64(len(niches)), "niches": niches}, nil
	case "query_events":
		id, _ := input["id"].(string)
		events := []any{}
		// As the real query_events: a local_only event is hidden unless includeLocalOnly is true.
		if f.events[id] && (!f.privateEvents[id] || input["includeLocalOnly"] == true) {
			scope := "shared"
			if f.privateEvents[id] {
				scope = "local_only"
			}
			events = append(events, map[string]any{"id": id, "name": "Event " + id, "scope": scope})
		}
		return map[string]any{"total": float64(len(events)), "events": events}, nil
	case "upsert_edge":
		switch {
		case input["edgeType"] == "belongs_to_niche" && input["srcType"] == "contact" && input["dstType"] == "niche":
			f.edges[fmt.Sprintf("%v->%v", input["srcId"], input["dstId"])]++
		case input["srcType"] == "contact" && input["dstType"] == "event":
			// As the real handler: a contact holds only the contact roles at an event.
			role, _ := input["edgeType"].(string)
			if !slices.Contains(eventContactRoles, role) {
				return nil, apiErr(fmt.Errorf("upsert_edge (VALIDATION_ERROR): A contact → event edge must be one of %s, not %q", strings.Join(eventContactRoles, ", "), role))
			}
			key := fmt.Sprintf("%v-%v->%v", input["srcId"], role, input["dstId"])
			f.edges[key]++
			scope, _ := input["scope"].(string)
			f.edgeScopes[key] = scope
		default:
			f.t.Fatalf("unexpected edge %#v", input)
		}
		return map[string]any{"id": "edge"}, nil
	case "enrich_contact":
		f.enriches = append(f.enriches, input)
		return map[string]any{}, nil
	case "record_workflow_run_contacts":
		return map[string]any{"runId": "run-1", "cohortSize": float64(0)}, nil
	default:
		f.t.Fatalf("unexpected tool call %q", tool)
		return nil, nil
	}
}

// dryRunInvoker mirrors newImportInvoker under --dry-run: lookups reach Signals, every other
// call is short-circuited by the client exactly as invokeAgentTool does with c.DryRun.
func dryRunInvoker(read agentToolInvoker, shortCircuited *[]string) agentToolInvoker {
	return func(tool string, input map[string]any) (map[string]any, error) {
		if _, readOnly := readOnlyImportTools[tool]; readOnly {
			return read(tool, input)
		}
		*shortCircuited = append(*shortCircuited, tool)
		return map[string]any{"dryRun": true, "tool": tool}, nil
	}
}

func newSummary() importContactsSummary {
	return importContactsSummary{Success: true, Errors: []string{}, Notes: []string{}}
}

// The issue's data (#568): the existing contact holds LinkedIn trungdangle and, as a secondary
// identity, X trung_rta. The Luma row carries LinkedIn trung-le-rta (unknown) plus X trung_rta.
func issue568Store(t *testing.T) *fakeSignals {
	f := newFakeSignals(t)
	f.contactClaim("linkedin", "trungdangle", "UlrgYWF3", false)
	f.contactClaim("x", "trung_rta", "UlrgYWF3", false)
	return f
}

func issue568Row() contactRow {
	return contactRow{
		Name:           "Trung Le",
		Platform:       "linkedin",
		PlatformUserID: "trung-le-rta",
		ProfileURL:     "https://www.linkedin.com/in/trung-le-rta",
		Provenance:     &identityProvenance{Kind: "self_declared", SourceURL: "https://lu.ma/user/trung"},
		SecondaryIdentities: []rowIdentity{
			{Platform: "x", PlatformHandle: "@trung_rta"},
		},
	}
}

func TestImportMatchesRowBySecondaryIdentityInsteadOfCreating(t *testing.T) {
	f := issue568Store(t)
	summary := newSummary()
	if err := importContactChunkWithInvoker([]contactRow{issue568Row()}, true, false, &summary, f.invoke); err != nil {
		t.Fatalf("import error = %v", err)
	}

	if len(f.creates) != 0 || summary.Created != 0 {
		t.Fatalf("created a duplicate: creates = %#v, summary = %+v", f.creates, summary)
	}
	if summary.Failed != 0 || summary.Conflicts != 0 || summary.Enriched != 1 {
		t.Fatalf("summary = %+v", summary)
	}
	// The match is asked once whether it gets the row's name.
	wantCalls := []string{"resolve_platform_claim", "resolve_platform_claim", "query_contacts", "upsert_contact_identity"}
	if !reflect.DeepEqual(f.calls, wantCalls) {
		t.Fatalf("calls = %#v, want %#v", f.calls, wantCalls)
	}

	// The row's primary identity is attached to the matched contact, provenance unchanged.
	upsert := f.upserts[0]
	if upsert["contactId"] != "UlrgYWF3" || upsert["platform"] != "linkedin" || upsert["platformUserId"] != "trung-le-rta" {
		t.Fatalf("upsert = %#v", upsert)
	}
	wantProvenance := map[string]any{"kind": "self_declared", "sourceUrl": "https://lu.ma/user/trung"}
	if !reflect.DeepEqual(upsert["provenance"], wantProvenance) {
		t.Fatalf("provenance = %#v, want %#v", upsert["provenance"], wantProvenance)
	}

	want := []rowReport{{
		Row:       1,
		Name:      "Trung Le",
		Outcome:   rowOutcomeMatch,
		Action:    rowActionUpdate,
		ContactID: "UlrgYWF3",
		MatchedBy: []identityClaim{{
			Platform: "x", PlatformUserID: "trung_rta", Primary: false,
			ClaimantKind: "contact", ContactID: "UlrgYWF3",
		}},
	}}
	if !reflect.DeepEqual(summary.Rows, want) {
		t.Fatalf("rows = %+v, want %+v", summary.Rows, want)
	}
}

func TestImportNeverCreatesConflictingRows(t *testing.T) {
	tests := []struct {
		name      string
		setup     func(f *fakeSignals)
		row       contactRow
		wantNote  string
		wantMatch []identityClaim
		wantEmail []string
	}{
		{
			name: "identities claimed by two different contacts",
			setup: func(f *fakeSignals) {
				f.contactClaim("linkedin", "jane-doe", "contact-a", false)
				f.contactClaim("x", "jane_x", "contact-b", false)
			},
			row: contactRow{
				Name: "Jane Doe", Platform: "linkedin", PlatformUserID: "jane-doe",
				SecondaryIdentities: []rowIdentity{{Platform: "x", PlatformUserID: "jane_x"}},
			},
			wantNote: "Jane Doe: matches disagree: linkedin/jane-doe → contact contact-a; x/jane_x → contact contact-b; merge or disambiguate these records before importing this row",
			wantMatch: []identityClaim{
				{Platform: "linkedin", PlatformUserID: "jane-doe", Primary: true, ClaimantKind: "contact", ContactID: "contact-a"},
				{Platform: "x", PlatformUserID: "jane_x", ClaimantKind: "contact", ContactID: "contact-b"},
			},
		},
		{
			name: "email matches one contact, a secondary identity another",
			setup: func(f *fakeSignals) {
				f.emails["jane@example.com"] = []string{"contact-a"}
				f.contactClaim("x", "jane_x", "contact-b", false)
			},
			row: contactRow{
				Name: "Jane Doe", Email: "jane@example.com", Platform: "linkedin", PlatformUserID: "jane-new",
				SecondaryIdentities: []rowIdentity{{Platform: "x", PlatformUserID: "jane_x"}},
			},
			wantNote:  "Jane Doe: matches disagree: x/jane_x → contact contact-b; email jane@example.com → contact contact-a; merge or disambiguate these records before importing this row",
			wantMatch: []identityClaim{{Platform: "x", PlatformUserID: "jane_x", ClaimantKind: "contact", ContactID: "contact-b"}},
			wantEmail: []string{"contact-a"},
		},
		{
			name: "email matches one contact, the primary identity another (single-identity row)",
			setup: func(f *fakeSignals) {
				f.emails["jane@example.com"] = []string{"contact-a"}
				f.contactClaim("linkedin", "jane-doe", "contact-b", false)
			},
			row: contactRow{
				Name: "Jane Doe", Email: "jane@example.com", Platform: "linkedin", PlatformUserID: "jane-doe",
			},
			wantNote:  "Jane Doe: matches disagree: linkedin/jane-doe → contact contact-b; email jane@example.com → contact contact-a; merge or disambiguate these records before importing this row",
			wantMatch: []identityClaim{{Platform: "linkedin", PlatformUserID: "jane-doe", Primary: true, ClaimantKind: "contact", ContactID: "contact-b"}},
			wantEmail: []string{"contact-a"},
		},
		{
			name: "an org holds one identity and a contact another",
			setup: func(f *fakeSignals) {
				f.contactClaim("linkedin", "jane-doe", "contact-a", false)
				f.orgClaim("x", "acme", "org-1")
			},
			row: contactRow{
				Name: "Jane Doe", Platform: "linkedin", PlatformUserID: "jane-doe",
				SecondaryIdentities: []rowIdentity{{Platform: "x", PlatformUserID: "acme"}},
			},
			wantNote: "Jane Doe: matches disagree: linkedin/jane-doe → contact contact-a; x/acme → org org-1; merge or disambiguate these records before importing this row",
			wantMatch: []identityClaim{
				{Platform: "linkedin", PlatformUserID: "jane-doe", Primary: true, ClaimantKind: "contact", ContactID: "contact-a"},
				{Platform: "x", PlatformUserID: "acme", ClaimantKind: "org", OrgID: "org-1"},
			},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			f := newFakeSignals(t)
			tt.setup(f)
			summary := newSummary()
			if err := importContactChunkWithInvoker([]contactRow{tt.row}, true, false, &summary, f.invoke); err != nil {
				t.Fatalf("import error = %v", err)
			}
			if len(f.writes) != 0 {
				t.Fatalf("conflict wrote %v", f.writes)
			}
			if summary.Created != 0 || summary.Skipped != 1 || summary.Conflicts != 1 || summary.Failed != 0 || !summary.Success {
				t.Fatalf("summary = %+v", summary)
			}
			if !reflect.DeepEqual(summary.Notes, []string{tt.wantNote}) {
				t.Fatalf("notes = %#v, want %q", summary.Notes, tt.wantNote)
			}
			row := summary.Rows[0]
			if row.Outcome != rowOutcomeConflict || row.Action != rowActionSkip || row.ContactID != "" {
				t.Fatalf("row = %+v", row)
			}
			if !reflect.DeepEqual(row.MatchedBy, tt.wantMatch) || !reflect.DeepEqual(row.EmailMatches, tt.wantEmail) {
				t.Fatalf("matchedBy = %+v, emailMatches = %v", row.MatchedBy, row.EmailMatches)
			}
		})
	}
}

func TestImportSkipsArchivedOwnerFoundBySecondaryIdentity(t *testing.T) {
	f := newFakeSignals(t)
	f.contactClaim("x", "trung_rta", "contact-archived", true)
	row := issue568Row()
	summary := newSummary()
	if err := importContactChunkWithInvoker([]contactRow{row}, true, false, &summary, f.invoke); err != nil {
		t.Fatalf("import error = %v", err)
	}
	if len(f.writes) != 0 || summary.Skipped != 1 || summary.Conflicts != 0 {
		t.Fatalf("writes = %v, summary = %+v", f.writes, summary)
	}
	want := "Trung Le: x/trung_rta is already claimed by archived contact contact-archived; restore it to import this row"
	if !reflect.DeepEqual(summary.Notes, []string{want}) {
		t.Fatalf("notes = %#v", summary.Notes)
	}
	if got := summary.Rows[0]; got.Outcome != rowOutcomeMatch || got.Action != rowActionSkip || got.ContactID != "contact-archived" {
		t.Fatalf("row = %+v", got)
	}
}

// parityRows covers every classification: new, a match by primary identity, the #568 match by
// secondary identity, a match by email, a conflict, an archived owner and an org-held account,
// then rows whose outcome depends on an earlier row in the same file: a repeated identity and a
// repeated email (matching the contact row 1 creates), and an identity a match attached.
func parityStore(t *testing.T) *fakeSignals {
	f := issue568Store(t)
	f.contactClaim("linkedin", "known", "contact-known", false)
	f.emails["mail@example.com"] = []string{"contact-mail"}
	f.contactClaim("linkedin", "jane-doe", "contact-a", false)
	f.contactClaim("x", "jane_x", "contact-b", false)
	f.contactClaim("x", "gone", "contact-gone", true)
	f.orgClaim("x", "acme", "org-1")
	return f
}

func parityRows() []contactRow {
	return []contactRow{
		{Name: "Brand New", Email: "new@example.com", Platform: "x", PlatformUserID: "brand_new", Title: "CEO"},
		{Name: "Known", Platform: "linkedin", PlatformUserID: "known", Title: "CTO"},
		issue568Row(),
		{Name: "Mail Match", Email: "mail@example.com", Title: "VP"},
		{Name: "Jane Doe", Platform: "linkedin", PlatformUserID: "jane-doe",
			SecondaryIdentities: []rowIdentity{{Platform: "x", PlatformUserID: "jane_x"}}},
		{Name: "Gone", Platform: "x", PlatformUserID: "gone"},
		{Name: "Acme", Platform: "x", PlatformUserID: "acme"},
		{Name: "Brand New Again", Platform: "x", PlatformUserID: "brand_new"},
		{Name: "Brand New Mail", Email: "new@example.com"},
		{Name: "Mail Attach", Email: "mail@example.com", Platform: "linkedin", PlatformUserID: "attach-me"},
		{Name: "Attached Later", Platform: "linkedin", PlatformUserID: "attach-me"},
		// Secondary identities written earlier in the file (verifier finding 3, WP5 r1): one a
		// created row carries, one a matched row attaches. A dry-run plan that recorded only
		// primaries would call rows 13 and 15 new.
		{Name: "Secondary Creator", Platform: "x", PlatformUserID: "sec_creator",
			SecondaryIdentities: []rowIdentity{{Platform: "linkedin", PlatformUserID: "sec-shared"}}},
		{Name: "Secondary Repeat", Platform: "linkedin", PlatformUserID: "sec-shared"},
		{Name: "Known Plus", Platform: "linkedin", PlatformUserID: "known",
			SecondaryIdentities: []rowIdentity{{Platform: "x", PlatformHandle: "@known_x"}}},
		{Name: "Known X", Platform: "x", PlatformUserID: "known_x"},
	}
}

func TestImportDryRunReportsTheSameClassificationAsARealRun(t *testing.T) {
	dryStore := parityStore(t)
	var shortCircuited []string
	drySummary := newSummary()
	if err := importContactChunkWithInvoker(
		parityRows(), true, true, &drySummary, dryRunInvoker(dryStore.invoke, &shortCircuited),
	); err != nil {
		t.Fatalf("dry run error = %v", err)
	}
	if len(dryStore.writes) != 0 {
		t.Fatalf("dry run reached Signals with writes %v", dryStore.writes)
	}
	if len(shortCircuited) == 0 {
		t.Fatal("dry run planned no writes at all")
	}

	realStore := parityStore(t)
	realSummary := newSummary()
	if err := importContactChunkWithInvoker(parityRows(), true, false, &realSummary, realStore.invoke); err != nil {
		t.Fatalf("real run error = %v", err)
	}

	type counts struct{ Created, Skipped, Enriched, Failed, Conflicts int }
	dryCounts := counts{drySummary.Created, drySummary.Skipped, drySummary.Enriched, drySummary.Failed, drySummary.Conflicts}
	realCounts := counts{realSummary.Created, realSummary.Skipped, realSummary.Enriched, realSummary.Failed, realSummary.Conflicts}
	if dryCounts != realCounts {
		t.Fatalf("dry run counts %+v, real run counts %+v", dryCounts, realCounts)
	}
	if want := (counts{Created: 2, Skipped: 4, Enriched: 11, Conflicts: 2}); realCounts != want {
		t.Fatalf("real run counts %+v, want %+v", realCounts, want)
	}
	if !reflect.DeepEqual(drySummary.Notes, realSummary.Notes) {
		t.Fatalf("dry notes %#v, real notes %#v", drySummary.Notes, realSummary.Notes)
	}

	if len(drySummary.Rows) != len(realSummary.Rows) {
		t.Fatalf("row counts differ: %d vs %d", len(drySummary.Rows), len(realSummary.Rows))
	}
	wantOutcomes := []string{
		rowOutcomeNew, rowOutcomeMatch, rowOutcomeMatch, rowOutcomeMatch,
		rowOutcomeConflict, rowOutcomeMatch, rowOutcomeConflict,
		rowOutcomeMatch, rowOutcomeMatch, rowOutcomeMatch, rowOutcomeMatch,
		rowOutcomeNew, rowOutcomeMatch, rowOutcomeMatch, rowOutcomeMatch,
	}
	wantContacts := []string{
		"contact-new-1", "contact-known", "UlrgYWF3", "contact-mail",
		"", "contact-gone", "",
		"contact-new-1", "contact-new-1", "contact-mail", "contact-mail",
		"contact-new-2", "contact-new-2", "contact-known", "contact-known",
	}
	// A dry run names a contact the file will create after the row creating it ("row:1"); the
	// real run has its ID. Map one onto the other, and nothing else may differ.
	plannedIDs := map[string]string{}
	for i, row := range realSummary.Rows {
		if row.Action == rowActionCreate {
			plannedIDs[plannedRowOwner(i+1)] = row.ContactID
		}
	}
	for i := range realSummary.Rows {
		dry, real := drySummary.Rows[i], realSummary.Rows[i]
		if real.Outcome != wantOutcomes[i] || real.ContactID != wantContacts[i] {
			t.Fatalf("row %d = %s/%q, want %s/%q", i+1, real.Outcome, real.ContactID, wantOutcomes[i], wantContacts[i])
		}
		if real.Action == rowActionCreate && dry.ContactID != plannedRowOwner(i+1) {
			// Only a real run knows the new contact's ID; a dry run names the planned one.
			t.Fatalf("dry create row %d has contactId %q, want %q", i+1, dry.ContactID, plannedRowOwner(i+1))
		}
		if id, planned := plannedIDs[dry.ContactID]; planned {
			dry.ContactID = id
		}
		if len(dry.MatchedBy) > 0 {
			dry.MatchedBy = append([]identityClaim(nil), dry.MatchedBy...)
		}
		for j := range dry.MatchedBy {
			if id, planned := plannedIDs[dry.MatchedBy[j].ContactID]; planned {
				dry.MatchedBy[j].ContactID = id
			}
		}
		if len(dry.EmailMatches) > 0 {
			dry.EmailMatches = append([]string(nil), dry.EmailMatches...)
		}
		for j := range dry.EmailMatches {
			if id, planned := plannedIDs[dry.EmailMatches[j]]; planned {
				dry.EmailMatches[j] = id
			}
		}
		if !reflect.DeepEqual(dry, real) {
			t.Fatalf("row %d differs:\n dry  %+v\n real %+v", i+1, dry, real)
		}
	}
	if got := drySummary.Rows[7].ContactID; got != "row:1" {
		t.Fatalf("dry run names the repeated row's match %q, want row:1", got)
	}
	if got := drySummary.Rows[12].ContactID; got != "row:12" {
		t.Fatalf("dry run names the repeated secondary identity's match %q, want row:12", got)
	}
}

func TestClassifyContactRowOnlyUsesReadOnlyTools(t *testing.T) {
	f := parityStore(t)
	for _, row := range parityRows() {
		if _, err := classifyContactRow(row, f.invoke); err != nil {
			t.Fatalf("classify %s: %v", row.Name, err)
		}
	}
	if len(f.writes) != 0 {
		t.Fatalf("classification called non-read tools %v", f.writes)
	}
	for tool := range readOnlyImportTools {
		if _, covered := contactImportTools[tool]; !covered {
			t.Fatalf("read-only tool %q is not a validated contact-import tool", tool)
		}
	}
}

func TestContactRowIdentitiesPrimaryFirstWithoutRepeats(t *testing.T) {
	row := contactRow{
		Platform: "linkedin", PlatformUserID: "jane",
		SecondaryIdentities: []rowIdentity{
			{Platform: "linkedin", PlatformHandle: "@jane"},
			{Platform: "x", PlatformHandle: "@jane_x"},
			{Platform: "x", PlatformUserID: ""},
			{Platform: "", PlatformUserID: "orphan"},
		},
	}
	got := row.identities()
	want := []rowIdentity{
		{Platform: "linkedin", PlatformUserID: "jane", primary: true},
		{Platform: "x", PlatformHandle: "@jane_x"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("identities = %+v, want %+v", got, want)
	}
	if got[1].claimKey() != "jane_x" {
		t.Fatalf("claimKey = %q", got[1].claimKey())
	}
}

// fakeSignalsServer serves /api/agent-tools/invoke from a fakeSignals, so the real cobra
// commands, client and --dry-run short-circuit run end to end.
func fakeSignalsServer(t *testing.T, f *fakeSignals) *httptest.Server {
	return fakeSignalsServerFor(t, f.invoke)
}

func fakeSignalsServerFor(t *testing.T, invoke agentToolInvoker) *httptest.Server {
	var mu sync.Mutex
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/agent-tools/invoke" {
			http.NotFound(w, r)
			return
		}
		var body struct {
			Tool  string         `json:"tool"`
			Input map[string]any `json:"input"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("decode request: %v", err)
			return
		}
		mu.Lock()
		result, err := invoke(body.Tool, body.Input)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		if err != nil {
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(map[string]any{"success": false, "code": "CONFLICT", "error": err.Error()})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "tool": body.Tool, "result": result})
	}))
	t.Cleanup(server.Close)
	return server
}

func runCommandCapturingStdout(t *testing.T, run func() error) (string, error) {
	t.Helper()
	original := os.Stdout
	reader, writer, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	os.Stdout = writer
	// Drain while the command runs: an output larger than the pipe buffer would otherwise
	// block its fmt.Println forever.
	captured := make(chan []byte, 1)
	go func() {
		out, _ := io.ReadAll(reader)
		captured <- out
	}()
	runErr := run()
	writer.Close()
	os.Stdout = original
	return string(<-captured), runErr
}

func writeRowsFile(t *testing.T, rows []map[string]any) string {
	t.Helper()
	data, err := json.Marshal(rows)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "contacts.json")
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func pointCLIAt(t *testing.T, server *httptest.Server) {
	t.Setenv("SIGNALS_BASE_URL", server.URL)
	t.Setenv("SIGNALS_PP_CLI_CONFIG", filepath.Join(t.TempDir(), "absent.toml"))
	t.Setenv("SIGNALS_AGENT_TOOL_TOKEN", "test-token")
}

// Before #568 a --dry-run import short-circuited the dedupe lookups too, so every row read
// as "created". Now the lookups run, nothing is written, and the rows are classified.
func TestImportContactsDryRunCommandClassifiesAgainstSignalsAndWritesNothing(t *testing.T) {
	f := newFakeSignals(t)
	f.contactClaim("x", "trung_rta", "UlrgYWF3", false)
	f.emails["jane@example.com"] = []string{"contact-a"}
	f.contactClaim("linkedin", "jane-doe", "contact-b", false)
	pointCLIAt(t, fakeSignalsServer(t, f))
	file := writeRowsFile(t, []map[string]any{
		{"name": "Trung Le", "platform": "x", "platform_user_id": "trung_rta", "provenance_kind": "self_declared"},
		{"name": "Jane Doe", "email": "jane@example.com", "platform": "linkedin", "platform_user_id": "jane-doe"},
		{"name": "Brand New", "platform": "x", "platform_user_id": "brand_new"},
	})

	cmd := newImportContactsCmd(&rootFlags{})
	cmd.SetArgs([]string{"--file", file, "--dedupe", "--dry-run"})
	out, err := runCommandCapturingStdout(t, cmd.Execute)
	if err != nil {
		t.Fatalf("import --dry-run error = %v (output %s)", err, out)
	}
	if len(f.writes) != 0 {
		t.Fatalf("dry run wrote %v", f.writes)
	}
	var summary importContactsSummary
	if err := json.Unmarshal([]byte(strings.TrimSpace(out)), &summary); err != nil {
		t.Fatalf("decode output %q: %v", out, err)
	}
	if summary.Created != 1 || summary.Conflicts != 1 || summary.Skipped != 1 || summary.Failed != 0 {
		t.Fatalf("summary = %+v", summary)
	}
	got := []string{}
	for _, row := range summary.Rows {
		got = append(got, row.Outcome+"/"+row.Action+"/"+row.ContactID)
	}
	want := []string{"match/update/UlrgYWF3", "conflict/skip/", "new/create/row:3"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("rows = %v, want %v", got, want)
	}
}

func TestReconcileCommandReportsPerRowClassification(t *testing.T) {
	f := newFakeSignals(t)
	f.contactClaim("x", "trung_rta", "UlrgYWF3", false)
	f.emails["jane@example.com"] = []string{"contact-a"}
	f.contactClaim("linkedin", "jane-doe", "contact-b", false)
	pointCLIAt(t, fakeSignalsServer(t, f))
	file := writeRowsFile(t, []map[string]any{
		{"name": "Trung Le", "platform": "x", "platform_user_id": "trung_rta"},
		{"name": "Jane Doe", "email": "jane@example.com", "platform": "linkedin", "platform_user_id": "jane-doe"},
		{"name": "Brand New", "platform": "x", "platform_user_id": "brand_new"},
		{"name": "Brand New Again", "platform": "x", "platform_user_id": "brand_new"},
	})

	// The global --dry-run must not stop reconcile's read-only lookups.
	cmd := newReconcileCmd(&rootFlags{dryRun: true})
	cmd.SetArgs([]string{"--file", file})
	out, err := runCommandCapturingStdout(t, cmd.Execute)
	if err != nil {
		t.Fatalf("reconcile error = %v (output %s)", err, out)
	}
	if len(f.writes) != 0 {
		t.Fatalf("reconcile wrote %v", f.writes)
	}
	var summary reconcileSummary
	if err := json.Unmarshal([]byte(strings.TrimSpace(out)), &summary); err != nil {
		t.Fatalf("decode output %q: %v", out, err)
	}
	// Row 4 repeats row 3's identity: a real import would match the contact row 3 creates.
	if summary.Total != 4 || summary.WouldCreate != 1 || summary.WouldSkip != 3 || summary.WouldMatch != 2 || summary.Conflicts != 1 {
		t.Fatalf("summary = %+v", summary)
	}
	if got := summary.Rows[3]; got.Outcome != rowOutcomeMatch || got.ContactID != "row:3" {
		t.Fatalf("repeated row = %+v, want match on row:3", got)
	}
	if summary.Rows[0].ContactID != "UlrgYWF3" || summary.Rows[1].Outcome != rowOutcomeConflict ||
		!reflect.DeepEqual(summary.Rows[1].EmailMatches, []string{"contact-a"}) {
		t.Fatalf("rows = %+v", summary.Rows)
	}
}

// PR #574 C15: an end-to-end import over HTTP must record create_contact's email side effect,
// so a rerun dedupes the email-only row instead of creating a second contact.
func TestImportContactsCommandRerunDedupesAnEmailOnlyRowOverHTTP(t *testing.T) {
	f := newFakeSignals(t)
	pointCLIAt(t, fakeSignalsServer(t, f))
	file := writeRowsFile(t, []map[string]any{
		{"name": "Email Only", "email": "email.only@example.com"},
	})

	for run := 1; run <= 2; run++ {
		cmd := newImportContactsCmd(&rootFlags{})
		cmd.SetArgs([]string{"--file", file, "--dedupe"})
		out, err := runCommandCapturingStdout(t, cmd.Execute)
		if err != nil {
			t.Fatalf("run %d: import error = %v (output %s)", run, err, out)
		}
	}
	if len(f.creates) != 1 {
		t.Fatalf("create_contact calls = %d, want 1 (the rerun matches by email)", len(f.creates))
	}
	if got := f.emails["email.only@example.com"]; len(got) != 1 {
		t.Fatalf("contacts holding the email = %v, want one", got)
	}
}

// PR #574 C21: an email that matches several contacts is still a conflict, but every identity
// is looked up first, so the report lists the identity claimants as well.
func TestClassifyAmbiguousEmailRowStillReportsEveryIdentityClaimant(t *testing.T) {
	f := newFakeSignals(t)
	f.emails["shared@example.com"] = []string{"contact-a", "contact-z"}
	f.contactClaim("x", "shared_x", "contact-b", false)
	f.orgClaim("linkedin", "shared-li", "org-1")
	row := contactRow{
		Name: "Shared", Email: "shared@example.com", Platform: "x", PlatformUserID: "shared_x",
		SecondaryIdentities: []rowIdentity{{Platform: "linkedin", PlatformUserID: "shared-li"}},
	}

	match, err := classifyContactRow(row, f.invoke)
	if err != nil {
		t.Fatal(err)
	}
	if match.Outcome != rowOutcomeConflict || len(f.writes) != 0 {
		t.Fatalf("outcome = %s, writes = %v", match.Outcome, f.writes)
	}
	if !reflect.DeepEqual(match.EmailMatches, []string{"contact-a", "contact-z"}) || len(match.Claims) != 2 {
		t.Fatalf("email matches = %v, claims = %+v", match.EmailMatches, match.Claims)
	}
	for _, want := range []string{"contact-a, contact-z", "x/shared_x → contact contact-b", "linkedin/shared-li → org org-1"} {
		if !strings.Contains(match.Reason, want) {
			t.Errorf("reason %q is missing %q", match.Reason, want)
		}
	}
}

// fakeIntInput reads a JSON number input (float64 over HTTP, int in-process), or def.
func fakeIntInput(v any, def int) int {
	switch n := v.(type) {
	case float64:
		return int(n)
	case int:
		return n
	}
	return def
}
