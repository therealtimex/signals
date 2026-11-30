package cli

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestMapContactRow(t *testing.T) {
	item := map[string]any{
		"name":                    "David Founder",
		"company":                 "AuraBid",
		"title":                   "CEO",
		"email":                   "david@example.com",
		"platform":                "x",
		"platform_handle":         "chhddavid",
		"profile_url":             "https://x.com/chhddavid",
		"avatar_url":              "https://pbs.twimg.com/profile_images/123/avatar.jpg",
		"identity_evidence_token": "run.evidence.secret",
		"notes":                   "Top bidder",
	}

	row, err := mapContactRow(item)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	if row.Name != "David Founder" {
		t.Errorf("expected Name 'David Founder', got %q", row.Name)
	}
	if row.ProfileURL != "https://x.com/chhddavid" {
		t.Errorf("expected ProfileURL 'https://x.com/chhddavid', got %q", row.ProfileURL)
	}
	if row.AvatarURL != "https://pbs.twimg.com/profile_images/123/avatar.jpg" {
		t.Errorf("expected AvatarURL 'https://pbs.twimg.com/profile_images/123/avatar.jpg', got %q", row.AvatarURL)
	}
	if row.IdentityEvidenceToken != "run.evidence.secret" {
		t.Errorf("expected IdentityEvidenceToken to be mapped, got %q", row.IdentityEvidenceToken)
	}
}

func TestReadContactCSVWithAvatarURL(t *testing.T) {
	tmpDir := t.TempDir()
	csvPath := filepath.Join(tmpDir, "contacts.csv")

	csvContent := `name,company,title,email,platform,platform_handle,profile_url,avatar_url,identity_evidence_token,notes
Miguel Peixoto,bidwall.app,Founder,miguel@example.com,x,mcpeixoto457,https://x.com/mcpeixoto457,https://pbs.twimg.com/profile_images/456/miguel.jpg,run.evidence.secret,Met on X
`
	if err := os.WriteFile(csvPath, []byte(csvContent), 0o600); err != nil {
		t.Fatalf("failed to write test csv: %v", err)
	}

	rows, err := readContactCSV(csvPath, 10, io.Discard)
	if err != nil {
		t.Fatalf("unexpected readContactCSV error: %v", err)
	}

	if len(rows) != 1 {
		t.Fatalf("expected 1 row, got %d", len(rows))
	}

	row := rows[0]
	if row.Name != "Miguel Peixoto" {
		t.Errorf("expected Name 'Miguel Peixoto', got %q", row.Name)
	}
	if row.PlatformHandle != "mcpeixoto457" {
		t.Errorf("expected PlatformHandle 'mcpeixoto457', got %q", row.PlatformHandle)
	}
	if row.ProfileURL != "https://x.com/mcpeixoto457" {
		t.Errorf("expected ProfileURL 'https://x.com/mcpeixoto457', got %q", row.ProfileURL)
	}
	if row.AvatarURL != "https://pbs.twimg.com/profile_images/456/miguel.jpg" {
		t.Errorf("expected AvatarURL 'https://pbs.twimg.com/profile_images/456/miguel.jpg', got %q", row.AvatarURL)
	}
	if row.IdentityEvidenceToken != "run.evidence.secret" {
		t.Errorf("expected IdentityEvidenceToken to be parsed, got %q", row.IdentityEvidenceToken)
	}
}

func TestDistinctContactIDs(t *testing.T) {
	tests := []struct {
		name   string
		result map[string]any
		want   []string
	}{
		{name: "zero", result: map[string]any{"contacts": []any{}}, want: []string{}},
		{
			name: "one",
			result: map[string]any{"contacts": []any{
				map[string]any{"id": "contact-2"},
			}},
			want: []string{"contact-2"},
		},
		{
			name: "duplicate ID",
			result: map[string]any{"contacts": []any{
				map[string]any{"id": "contact-2"},
				map[string]any{"id": "contact-2"},
			}},
			want: []string{"contact-2"},
		},
		{
			name: "multiple IDs are sorted",
			result: map[string]any{"contacts": []any{
				map[string]any{"id": "contact-9"},
				map[string]any{"id": "contact-2"},
			}},
			want: []string{"contact-2", "contact-9"},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := distinctContactIDs(tt.result)
			if err != nil {
				t.Fatalf("distinctContactIDs() error = %v", err)
			}
			if !reflect.DeepEqual(got, tt.want) {
				t.Fatalf("distinctContactIDs() = %#v, want %#v", got, tt.want)
			}
		})
	}
}

func TestDistinctContactIDsRejectsMalformedContacts(t *testing.T) {
	tests := []struct {
		name   string
		result map[string]any
	}{
		{name: "missing contacts", result: map[string]any{}},
		{name: "contacts not array", result: map[string]any{"contacts": map[string]any{}}},
		{name: "contact not object", result: map[string]any{"contacts": []any{"not a contact"}}},
		{name: "id not string", result: map[string]any{"contacts": []any{map[string]any{"id": 42}}}},
		{name: "id missing", result: map[string]any{"contacts": []any{map[string]any{"name": "missing id"}}}},
		{name: "id empty", result: map[string]any{"contacts": []any{map[string]any{"id": ""}}}},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if _, err := distinctContactIDs(tt.result); err == nil || ExitCode(err) != 5 {
				t.Fatalf("distinctContactIDs() error = %v, want API error", err)
			}
		})
	}
}

func TestParseAgentToolEnvelopeRecordedContracts(t *testing.T) {
	t.Run("query success exposes every consumed key", func(t *testing.T) {
		result, err := parseAgentToolEnvelope("query_contacts", []byte(
			`{"success":true,"tool":"query_contacts","result":{"total":1,"contacts":[{"id":"contact-1"}]}}`,
		))
		if err != nil {
			t.Fatalf("parseAgentToolEnvelope() error = %v", err)
		}
		ids, err := distinctContactIDs(result)
		if err != nil || !reflect.DeepEqual(ids, []string{"contact-1"}) {
			t.Fatalf("distinctContactIDs() = %#v, %v", ids, err)
		}
	})

	t.Run("query no-match remains a successful typed outcome", func(t *testing.T) {
		result, err := parseAgentToolEnvelope("query_contacts", []byte(
			`{"success":true,"tool":"query_contacts","result":{"total":0,"contacts":[]}}`,
		))
		if err != nil {
			t.Fatalf("parseAgentToolEnvelope() error = %v", err)
		}
		ids, err := distinctContactIDs(result)
		if err != nil || len(ids) != 0 {
			t.Fatalf("distinctContactIDs() = %#v, %v", ids, err)
		}
	})

	t.Run("unclaimed platform remains a successful typed outcome", func(t *testing.T) {
		result, err := parseAgentToolEnvelope("resolve_platform_claim", []byte(
			`{"success":true,"tool":"resolve_platform_claim","result":{"claimed":false}}`,
		))
		if err != nil {
			t.Fatalf("parseAgentToolEnvelope() error = %v", err)
		}
		match, err := platformClaimMatch(result)
		if err != nil || match.matched() {
			t.Fatalf("platformClaimMatch() = %+v, %v", match, err)
		}
	})

	t.Run("claimed contact exposes kind contactId and archived", func(t *testing.T) {
		result, err := parseAgentToolEnvelope("resolve_platform_claim", []byte(
			`{"success":true,"tool":"resolve_platform_claim","result":{"claimed":true,"claimant":{"kind":"contact","contactId":"contact-2","identityId":"identity-2","archived":true}}}`,
		))
		if err != nil {
			t.Fatalf("parseAgentToolEnvelope() error = %v", err)
		}
		match, err := platformClaimMatch(result)
		if err != nil || match.ID != "contact-2" || !match.Archived {
			t.Fatalf("platformClaimMatch() = %+v, %v", match, err)
		}
	})

	t.Run("create success requires the consumed id", func(t *testing.T) {
		result, err := parseAgentToolEnvelope("create_contact", []byte(
			`{"success":true,"tool":"create_contact","result":{"id":"contact-created","name":"Created"}}`,
		))
		if err != nil {
			t.Fatalf("parseAgentToolEnvelope() error = %v", err)
		}
		if result["id"] != "contact-created" {
			t.Fatalf("create id = %#v", result["id"])
		}
	})

	t.Run("workflow attribution requires run id and cohort size", func(t *testing.T) {
		result, err := parseAgentToolEnvelope("record_workflow_run_contacts", []byte(
			`{"success":true,"tool":"record_workflow_run_contacts","result":{"runId":"run-1","templateId":"tpl-1","cohortSize":2,"addedContactIds":[],"alreadyRecorded":2,"processedItems":2}}`,
		))
		if err != nil {
			t.Fatalf("parseAgentToolEnvelope() error = %v", err)
		}
		if result["cohortSize"] != float64(2) {
			t.Fatalf("cohortSize = %#v", result["cohortSize"])
		}
	})

	t.Run("validation failure maps to usage error", func(t *testing.T) {
		_, err := parseAgentToolEnvelope("create_contact", []byte(
			`{"success":false,"code":"VALIDATION_ERROR","error":"Invalid tool input"}`,
		))
		if err == nil || ExitCode(err) != 2 || !strings.Contains(err.Error(), "Invalid tool input") {
			t.Fatalf("parseAgentToolEnvelope() error = %v, want usage error", err)
		}
	})

	t.Run("claim conflict maps to API error", func(t *testing.T) {
		_, err := parseAgentToolEnvelope("upsert_contact_identity", []byte(
			`{"success":false,"code":"CONFLICT","error":"Platform account is already claimed","details":{"claimant":{"kind":"org","orgId":"org-1"}}}`,
		))
		if err == nil || ExitCode(err) != 5 || !strings.Contains(err.Error(), "CONFLICT") {
			t.Fatalf("parseAgentToolEnvelope() error = %v, want API conflict", err)
		}
	})
}

func TestParseAgentToolEnvelopeRejectsMalformedResponses(t *testing.T) {
	tests := []struct {
		name string
		tool string
		body string
	}{
		{name: "invalid JSON", tool: "query_contacts", body: `{`},
		{name: "missing success", tool: "query_contacts", body: `{"result":{"contacts":[]}}`},
		{name: "non-boolean success", tool: "query_contacts", body: `{"success":"true","result":{"contacts":[]}}`},
		{name: "failure missing code", tool: "create_contact", body: `{"success":false,"error":"bad"}`},
		{name: "failure missing message", tool: "create_contact", body: `{"success":false,"code":"CONFLICT"}`},
		{name: "success missing result", tool: "create_contact", body: `{"success":true}`},
		{name: "success result not object", tool: "create_contact", body: `{"success":true,"result":[]}`},
		{name: "query missing contacts", tool: "query_contacts", body: `{"success":true,"result":{}}`},
		{name: "query contact missing id", tool: "query_contacts", body: `{"success":true,"result":{"contacts":[{}]}}`},
		{name: "claim missing claimed", tool: "resolve_platform_claim", body: `{"success":true,"result":{}}`},
		{name: "contact claim missing archived", tool: "resolve_platform_claim", body: `{"success":true,"result":{"claimed":true,"claimant":{"kind":"contact","contactId":"contact-1"}}}`},
		{name: "create missing id", tool: "create_contact", body: `{"success":true,"result":{"name":"Created"}}`},
		{name: "attribution missing run id", tool: "record_workflow_run_contacts", body: `{"success":true,"result":{"cohortSize":1}}`},
		{name: "attribution missing cohort size", tool: "record_workflow_run_contacts", body: `{"success":true,"result":{"runId":"run-1"}}`},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if _, err := parseAgentToolEnvelope(tt.tool, []byte(tt.body)); err == nil || ExitCode(err) != 5 {
				t.Fatalf("parseAgentToolEnvelope() error = %v, want API error", err)
			}
		})
	}
}

func TestValidateImportAttributionFlags(t *testing.T) {
	if err := validateImportAttributionFlags("", "tpl-1"); err == nil || ExitCode(err) != 2 {
		t.Fatalf("validateImportAttributionFlags() error = %v, want usage error", err)
	}
	if err := validateImportAttributionFlags("run-1", ""); err != nil {
		t.Fatalf("workflow run without template should be valid: %v", err)
	}
}

func TestRunContactImportPreflightFailureStopsBeforeMutations(t *testing.T) {
	tests := []struct {
		name     string
		failure  error
		exitCode int
	}{
		{name: "validation", failure: usageErr(fmt.Errorf("template mismatch")), exitCode: 2},
		{name: "not found", failure: apiErr(fmt.Errorf("workflow run missing")), exitCode: 5},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var calls []string
			invoke := func(tool string, _ map[string]any) (map[string]any, error) {
				calls = append(calls, tool)
				if tool != "record_workflow_run_contacts" {
					t.Fatalf("contact mutation ran before preflight completed: %q", tool)
				}
				return nil, tt.failure
			}

			summary := importContactsSummary{Success: true, Errors: []string{}, Notes: []string{}}
			preflightFailed, err := runContactImportWithInvoker(
				[]contactRow{{Name: "Must Not Mutate"}},
				1,
				false,
				false,
				"run-1",
				"tpl-1",
				&summary,
				invoke,
			)

			if !preflightFailed || err == nil || ExitCode(err) != tt.exitCode {
				t.Fatalf("preflightFailed = %v, error = %v, want exit %d", preflightFailed, err, tt.exitCode)
			}
			if !reflect.DeepEqual(calls, []string{"record_workflow_run_contacts"}) {
				t.Fatalf("calls = %#v, want preflight only", calls)
			}
			if summary.Created != 0 || summary.Enriched != 0 || summary.Skipped != 0 || summary.Failed != 0 {
				t.Fatalf("preflight failure changed row counts: %+v", summary)
			}
		})
	}
}

func TestImportContactChunkAttributesCreatedAndMatchedContacts(t *testing.T) {
	var calls []string
	var createInput map[string]any
	var enrichInputs []map[string]any
	var recordInput map[string]any
	invoke := func(tool string, input map[string]any) (map[string]any, error) {
		calls = append(calls, tool)
		switch tool {
		case "query_contacts":
			if result, ok := emptyNameLookup(input); ok {
				return result, nil
			}
			if input["email"] == "existing@example.com" {
				return map[string]any{"contacts": []any{map[string]any{"id": "contact-existing"}}}, nil
			}
			return map[string]any{"contacts": []any{}}, nil
		case "create_contact":
			createInput = input
			return map[string]any{"id": "contact-new"}, nil
		case "enrich_contact":
			enrichInputs = append(enrichInputs, input)
			return map[string]any{}, nil
		case "record_workflow_run_contacts":
			recordInput = input
			return map[string]any{"runId": "run-1", "templateId": "tpl-1", "cohortSize": float64(2)}, nil
		default:
			t.Fatalf("unexpected tool call %q", tool)
			return nil, nil
		}
	}

	attribution := newImportAttributionState("run-1", "tpl-1")
	summary := importContactsSummary{Success: true, Errors: []string{}, Notes: []string{}, Attribution: attribution.summary}
	err := importAttributedContactChunkWithInvoker([]contactRow{
		{Name: "New", Email: "new@example.com", Title: "Founder"},
		{Name: "Existing", Email: "existing@example.com", Title: "CEO"},
	}, true, false, "run-1", "tpl-1", attribution, &summary, invoke)
	if err != nil {
		t.Fatalf("importAttributedContactChunkWithInvoker() error = %v", err)
	}

	if createInput["workflowRunId"] != "run-1" || createInput["templateId"] != "tpl-1" {
		t.Fatalf("create input provenance = %#v", createInput)
	}
	for _, input := range enrichInputs {
		if _, exists := input["workflowRunId"]; exists {
			t.Fatalf("enrich input rewrote workflow provenance: %#v", input)
		}
		if _, exists := input["templateId"]; exists {
			t.Fatalf("enrich input rewrote template provenance: %#v", input)
		}
	}
	if got := recordInput["contactIds"]; !reflect.DeepEqual(got, []string{"contact-new", "contact-existing"}) {
		t.Fatalf("record contactIds = %#v", got)
	}
	if summary.Attribution == nil || summary.Attribution.Attributed != 2 || summary.Attribution.CohortSize != 2 {
		t.Fatalf("attribution summary = %+v", summary.Attribution)
	}
	wantCalls := []string{
		// A new row is looked up by name too (#582) before it is created.
		"query_contacts", "query_contacts", "create_contact", "enrich_contact",
		"query_contacts", "enrich_contact", "record_workflow_run_contacts",
	}
	if !reflect.DeepEqual(calls, wantCalls) {
		t.Fatalf("calls = %#v, want %#v", calls, wantCalls)
	}
}

func TestImportContactChunkForwardsSnowballIdentityEvidenceExactlyOnce(t *testing.T) {
	var createInput map[string]any
	var upsertCalls int
	invoke := func(tool string, input map[string]any) (map[string]any, error) {
		switch tool {
		case "create_contact":
			createInput = input
			return map[string]any{"id": "contact-new"}, nil
		case "upsert_contact_identity":
			upsertCalls++
			return map[string]any{}, nil
		case "record_workflow_run_contacts":
			return map[string]any{"runId": "run-1", "templateId": "tpl-1", "cohortSize": float64(1)}, nil
		default:
			t.Fatalf("unexpected tool call %q", tool)
			return nil, nil
		}
	}

	attribution := newImportAttributionState("run-1", "tpl-1")
	summary := importContactsSummary{Success: true, Errors: []string{}, Notes: []string{}, Attribution: attribution.summary}
	err := importAttributedContactChunkWithInvoker([]contactRow{{
		Name:                  "Jane Doe",
		Platform:              "linkedin",
		PlatformUserID:        "jane-doe",
		ProfileURL:            "https://www.linkedin.com/in/jane-doe/",
		IdentityEvidenceToken: "run-1.evidence.secret",
	}}, false, false, "run-1", "tpl-1", attribution, &summary, invoke)
	if err != nil {
		t.Fatalf("importAttributedContactChunkWithInvoker() error = %v", err)
	}
	if createInput["identityEvidenceToken"] != "run-1.evidence.secret" {
		t.Fatalf("create evidence token = %#v", createInput["identityEvidenceToken"])
	}
	if upsertCalls != 0 {
		t.Fatalf("new contact replayed one-use evidence through %d extra upsert(s)", upsertCalls)
	}
}

func TestImportContactChunkForwardsSnowballEvidenceToExistingIdentityUpsert(t *testing.T) {
	var upsertInput map[string]any
	var calls []string
	invoke := func(tool string, input map[string]any) (map[string]any, error) {
		calls = append(calls, tool)
		switch tool {
		case "query_contacts":
			return map[string]any{"contacts": []any{map[string]any{"id": "contact-existing"}}}, nil
		case "resolve_platform_claim":
			return map[string]any{"claimed": false}, nil
		case "upsert_contact_identity":
			upsertInput = input
			return map[string]any{}, nil
		case "enrich_contact":
			return map[string]any{}, nil
		case "record_workflow_run_contacts":
			return map[string]any{"runId": "run-1", "templateId": "tpl-1", "cohortSize": float64(1)}, nil
		default:
			t.Fatalf("unexpected tool call %q", tool)
			return nil, nil
		}
	}

	attribution := newImportAttributionState("run-1", "tpl-1")
	summary := importContactsSummary{Success: true, Errors: []string{}, Notes: []string{}, Attribution: attribution.summary}
	err := importAttributedContactChunkWithInvoker([]contactRow{{
		Name:                  "Jane Doe",
		Company:               "Acme Inc.",
		Title:                 "Founder",
		Email:                 "jane@example.com",
		Platform:              "linkedin",
		PlatformUserID:        "jane-doe",
		IdentityEvidenceToken: "run-1.evidence.secret",
	}}, true, false, "run-1", "tpl-1", attribution, &summary, invoke)
	if err != nil {
		t.Fatalf("importAttributedContactChunkWithInvoker() error = %v", err)
	}
	if upsertInput["identityEvidenceToken"] != "run-1.evidence.secret" ||
		upsertInput["workflowRunId"] != "run-1" || upsertInput["templateId"] != "tpl-1" {
		t.Fatalf("upsert evidence context = %#v", upsertInput)
	}
	if upsertInput["candidateCompany"] != "Acme Inc." || upsertInput["candidateTitle"] != "Founder" {
		t.Fatalf("upsert candidate context = %#v", upsertInput)
	}
	// Both lookups run first (#568: every identity is checked even after an email match);
	// the evidence-gated identity write still precedes any other mutation.
	wantCalls := []string{
		"query_contacts", "resolve_platform_claim", "upsert_contact_identity", "enrich_contact", "record_workflow_run_contacts",
	}
	if !reflect.DeepEqual(calls, wantCalls) {
		t.Fatalf("calls = %#v, want evidence validation first %#v", calls, wantCalls)
	}
}

func TestImportContactChunkEvidenceBackedRerunIsIdempotent(t *testing.T) {
	contactExists := false
	identityBound := false
	acceptanceCalls := 0
	var calls []string
	invoke := func(tool string, input map[string]any) (map[string]any, error) {
		calls = append(calls, tool)
		switch tool {
		case "query_contacts":
			if result, ok := emptyNameLookup(input); ok {
				return result, nil
			}
			if !contactExists {
				return map[string]any{"contacts": []any{}}, nil
			}
			return map[string]any{"contacts": []any{map[string]any{"id": "contact-jane"}}}, nil
		case "resolve_platform_claim":
			if !identityBound {
				return map[string]any{"claimed": false}, nil
			}
			return map[string]any{
				"claimed": true,
				"claimant": map[string]any{
					"kind": "contact", "contactId": "contact-jane", "identityId": "identity-jane", "archived": false,
				},
			}, nil
		case "create_contact":
			if input["identityEvidenceToken"] != "run-1.evidence.secret" {
				t.Fatalf("create evidence token = %#v", input["identityEvidenceToken"])
			}
			acceptanceCalls++
			contactExists = true
			identityBound = true
			return map[string]any{"id": "contact-jane"}, nil
		case "upsert_contact_identity":
			acceptanceCalls++
			return map[string]any{"identityEvidenceReplay": true}, nil
		case "enrich_contact":
			return map[string]any{}, nil
		case "record_workflow_run_contacts":
			return map[string]any{"runId": "run-1", "templateId": "tpl-1", "cohortSize": float64(1)}, nil
		default:
			t.Fatalf("unexpected tool call %q", tool)
			return nil, nil
		}
	}

	row := contactRow{
		Name:                  "Jane Doe",
		Company:               "Acme Inc.",
		Title:                 "Founder",
		Email:                 "jane@example.com",
		Platform:              "linkedin",
		PlatformUserID:        "jane-doe",
		IdentityEvidenceToken: "run-1.evidence.secret",
	}
	for pass := 1; pass <= 2; pass++ {
		attribution := newImportAttributionState("run-1", "tpl-1")
		summary := importContactsSummary{Success: true, Errors: []string{}, Notes: []string{}, Attribution: attribution.summary}
		if err := importAttributedContactChunkWithInvoker(
			[]contactRow{row}, true, false, "run-1", "tpl-1", attribution, &summary, invoke,
		); err != nil {
			t.Fatalf("pass %d import error = %v", pass, err)
		}
		if summary.Failed != 0 {
			t.Fatalf("pass %d summary = %+v", pass, summary)
		}
	}

	if acceptanceCalls != 2 {
		t.Fatalf("server identity acceptance calls = %d, want create plus idempotent replay", acceptanceCalls)
	}
	wantCalls := []string{
		"query_contacts", "resolve_platform_claim", "query_contacts", "create_contact", "enrich_contact", "record_workflow_run_contacts",
		"query_contacts", "resolve_platform_claim", "upsert_contact_identity", "enrich_contact", "record_workflow_run_contacts",
	}
	if !reflect.DeepEqual(calls, wantCalls) {
		t.Fatalf("calls = %#v, want second pass to skip identity write %#v", calls, wantCalls)
	}
}

func TestImportContactChunkRejectsSnowballEvidenceBeforeExistingContactMutation(t *testing.T) {
	var calls []string
	mutated := false
	invoke := func(tool string, _ map[string]any) (map[string]any, error) {
		calls = append(calls, tool)
		switch tool {
		case "query_contacts":
			return map[string]any{"contacts": []any{map[string]any{"id": "contact-existing"}}}, nil
		case "resolve_platform_claim":
			// Unclaimed, so the row matches contact-existing by email and the server rejects
			// the expired evidence. (A claim by another contact is a conflict now, caught
			// before any write: see TestImportContactChunkSkipsEmailIdentityDisagreement.)
			return map[string]any{"claimed": false}, nil
		case "upsert_contact_identity":
			return nil, usageErr(fmt.Errorf("identity evidence expired"))
		case "enrich_contact":
			mutated = true
			return map[string]any{}, nil
		case "record_workflow_run_contacts":
			return map[string]any{"runId": "run-1", "templateId": "tpl-1", "cohortSize": float64(1)}, nil
		default:
			t.Fatalf("unexpected tool call %q", tool)
			return nil, nil
		}
	}

	attribution := newImportAttributionState("run-1", "tpl-1")
	summary := importContactsSummary{Success: true, Errors: []string{}, Notes: []string{}, Attribution: attribution.summary}
	err := importAttributedContactChunkWithInvoker([]contactRow{{
		Name:                  "Jane Doe",
		Company:               "Acme Inc.",
		Title:                 "Founder",
		Email:                 "jane@example.com",
		Platform:              "linkedin",
		PlatformUserID:        "jane-doe",
		IdentityEvidenceToken: "run-1.expired.secret",
	}}, true, false, "run-1", "tpl-1", attribution, &summary, invoke)
	if err != nil {
		t.Fatalf("importAttributedContactChunkWithInvoker() error = %v", err)
	}
	if mutated {
		t.Fatal("rejected identity evidence mutated the existing contact")
	}
	if summary.Failed != 1 || summary.Enriched != 0 {
		t.Fatalf("summary = %+v", summary)
	}
	wantCalls := []string{
		"query_contacts", "resolve_platform_claim", "upsert_contact_identity",
	}
	if !reflect.DeepEqual(calls, wantCalls) {
		t.Fatalf("calls = %#v, want no contact mutation %#v", calls, wantCalls)
	}
}

func TestImportContactChunkAttributesMatchEvenWhenEnrichmentFails(t *testing.T) {
	var recorded []string
	invoke := func(tool string, input map[string]any) (map[string]any, error) {
		switch tool {
		case "query_contacts":
			return map[string]any{"contacts": []any{map[string]any{"id": "contact-existing"}}}, nil
		case "enrich_contact":
			return nil, apiErr(fmt.Errorf("enrichment rejected"))
		case "record_workflow_run_contacts":
			recorded, _ = input["contactIds"].([]string)
			return map[string]any{"runId": "run-1", "cohortSize": float64(1)}, nil
		default:
			t.Fatalf("unexpected tool call %q", tool)
			return nil, nil
		}
	}

	attribution := newImportAttributionState("run-1", "")
	summary := importContactsSummary{Success: true, Errors: []string{}, Notes: []string{}, Attribution: attribution.summary}
	err := importAttributedContactChunkWithInvoker(
		[]contactRow{{Name: "Existing", Email: "existing@example.com", Title: "CEO"}},
		true,
		false,
		"run-1",
		"",
		attribution,
		&summary,
		invoke,
	)
	if err != nil {
		t.Fatalf("importAttributedContactChunkWithInvoker() error = %v", err)
	}
	if !reflect.DeepEqual(recorded, []string{"contact-existing"}) || summary.Failed != 1 {
		t.Fatalf("recorded = %#v, summary = %+v", recorded, summary)
	}
}

func TestImportContactChunkExcludesRowsWithoutConcreteActiveContactIDs(t *testing.T) {
	tests := []struct {
		name   string
		row    contactRow
		dedupe bool
		invoke agentToolInvoker
	}{
		{
			name:   "ambiguous email",
			row:    contactRow{Name: "Ambiguous", Email: "shared@example.com"},
			dedupe: true,
			invoke: func(tool string, _ map[string]any) (map[string]any, error) {
				if tool != "query_contacts" {
					t.Fatalf("unexpected tool call %q", tool)
				}
				return map[string]any{"contacts": []any{
					map[string]any{"id": "contact-a"},
					map[string]any{"id": "contact-b"},
				}}, nil
			},
		},
		{
			name: "org-held claim",
			row: contactRow{
				Name: "Org Held", Platform: "x", PlatformUserID: "org-held",
			},
			dedupe: true,
			invoke: func(tool string, _ map[string]any) (map[string]any, error) {
				if tool != "resolve_platform_claim" {
					t.Fatalf("unexpected tool call %q", tool)
				}
				return map[string]any{
					"claimed":  true,
					"claimant": map[string]any{"kind": "org", "orgId": "org-1"},
				}, nil
			},
		},
		{
			name: "archived contact claim",
			row: contactRow{
				Name: "Archived", Platform: "x", PlatformUserID: "archived",
			},
			dedupe: true,
			invoke: func(tool string, _ map[string]any) (map[string]any, error) {
				if tool != "resolve_platform_claim" {
					t.Fatalf("unexpected tool call %q", tool)
				}
				return map[string]any{
					"claimed": true,
					"claimant": map[string]any{
						"kind": "contact", "contactId": "contact-archived", "archived": true,
					},
				}, nil
			},
		},
		{
			name:   "failed create",
			row:    contactRow{Name: "Rejected"},
			dedupe: false,
			invoke: func(tool string, _ map[string]any) (map[string]any, error) {
				if tool != "create_contact" {
					t.Fatalf("unexpected tool call %q", tool)
				}
				return nil, apiErr(fmt.Errorf("create rejected"))
			},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			attribution := newImportAttributionState("run-1", "")
			summary := importContactsSummary{Success: true, Errors: []string{}, Notes: []string{}, Attribution: attribution.summary}
			if err := importAttributedContactChunkWithInvoker(
				[]contactRow{tt.row}, tt.dedupe, false, "run-1", "", attribution, &summary, tt.invoke,
			); err != nil {
				t.Fatalf("importAttributedContactChunkWithInvoker() error = %v", err)
			}
			if summary.Attribution.Attributed != 0 || summary.Attribution.CohortSize != 0 {
				t.Fatalf("unresolved row was attributed: %+v", summary.Attribution)
			}
		})
	}
}

func TestImportContactChunkDeduplicatesAttributionWithinChunk(t *testing.T) {
	var recorded []string
	invoke := func(tool string, input map[string]any) (map[string]any, error) {
		switch tool {
		case "create_contact":
			return map[string]any{"id": "contact-shared"}, nil
		case "record_workflow_run_contacts":
			recorded, _ = input["contactIds"].([]string)
			return map[string]any{"runId": "run-1", "cohortSize": float64(1)}, nil
		default:
			t.Fatalf("unexpected tool call %q", tool)
			return nil, nil
		}
	}

	attribution := newImportAttributionState("run-1", "")
	summary := importContactsSummary{Success: true, Errors: []string{}, Notes: []string{}, Attribution: attribution.summary}
	if err := importAttributedContactChunkWithInvoker(
		[]contactRow{{Name: "First"}, {Name: "Duplicate"}},
		false,
		false,
		"run-1",
		"",
		attribution,
		&summary,
		invoke,
	); err != nil {
		t.Fatalf("importAttributedContactChunkWithInvoker() error = %v", err)
	}
	if !reflect.DeepEqual(recorded, []string{"contact-shared"}) || summary.Attribution.Attributed != 1 {
		t.Fatalf("recorded = %#v, attribution = %+v", recorded, summary.Attribution)
	}
}

func TestImportContactChunkStopsOnAttributionFailure(t *testing.T) {
	invoke := func(tool string, _ map[string]any) (map[string]any, error) {
		switch tool {
		case "create_contact":
			return map[string]any{"id": "contact-new"}, nil
		case "record_workflow_run_contacts":
			return nil, usageErr(fmt.Errorf("template mismatch"))
		default:
			return map[string]any{}, nil
		}
	}

	attribution := newImportAttributionState("run-1", "tpl-1")
	summary := importContactsSummary{Success: true, Errors: []string{}, Notes: []string{}, Attribution: attribution.summary}
	err := importAttributedContactChunkWithInvoker(
		[]contactRow{{Name: "New"}}, false, false, "run-1", "tpl-1", attribution, &summary, invoke,
	)
	if err == nil || ExitCode(err) != 5 {
		t.Fatalf("error = %v, want API exit 5", err)
	}
	if summary.Success || len(summary.Errors) != 1 || !strings.Contains(summary.Errors[0], "template mismatch") {
		t.Fatalf("summary = %+v", summary)
	}
}

func TestRunContactImportStopsAfterChunkAttributionFailure(t *testing.T) {
	var calls []string
	recordCalls := 0
	invoke := func(tool string, _ map[string]any) (map[string]any, error) {
		calls = append(calls, tool)
		switch tool {
		case "record_workflow_run_contacts":
			recordCalls++
			if recordCalls == 1 {
				return map[string]any{"runId": "run-1", "cohortSize": float64(0)}, nil
			}
			return nil, apiErr(fmt.Errorf("cohort write rejected"))
		case "create_contact":
			return map[string]any{"id": fmt.Sprintf("contact-%d", len(calls))}, nil
		default:
			t.Fatalf("unexpected tool call %q", tool)
			return nil, nil
		}
	}

	summary := importContactsSummary{Success: true, Errors: []string{}, Notes: []string{}}
	preflightFailed, err := runContactImportWithInvoker(
		[]contactRow{{Name: "First"}, {Name: "Must Not Run"}},
		1,
		false,
		false,
		"run-1",
		"",
		&summary,
		invoke,
	)
	if preflightFailed || err == nil || ExitCode(err) != 5 {
		t.Fatalf("preflightFailed = %v, error = %v, want chunk API failure", preflightFailed, err)
	}
	wantCalls := []string{
		"record_workflow_run_contacts",
		"create_contact",
		"record_workflow_run_contacts",
	}
	if !reflect.DeepEqual(calls, wantCalls) {
		t.Fatalf("calls = %#v, want %#v", calls, wantCalls)
	}
}

func TestParseAgentToolEnvelopeRejectsLegacyImportToolErrors(t *testing.T) {
	for tool := range contactImportTools {
		t.Run(tool, func(t *testing.T) {
			body := `{"success":true,"result":{"error":"legacy failure"}}`
			if _, err := parseAgentToolEnvelope(tool, []byte(body)); err == nil || ExitCode(err) != 5 {
				t.Fatalf("parseAgentToolEnvelope() error = %v, want API error", err)
			}
		})
	}
}

func TestImportContactChunkPreservesZeroAndSingleMatchBehavior(t *testing.T) {
	tests := []struct {
		name         string
		queryResult  map[string]any
		wantCalls    []string
		wantCreated  int
		wantEnriched int
	}{
		{
			name:         "zero IDs creates and enriches",
			queryResult:  map[string]any{"contacts": []any{}},
			wantCalls:    []string{"query_contacts", "query_contacts", "create_contact", "enrich_contact"},
			wantCreated:  1,
			wantEnriched: 1,
		},
		{
			name: "one ID enriches",
			queryResult: map[string]any{"contacts": []any{
				map[string]any{"id": "contact-2"},
			}},
			wantCalls:    []string{"query_contacts", "enrich_contact"},
			wantEnriched: 1,
		},
		{
			name: "duplicate rows for one ID enrich",
			queryResult: map[string]any{"contacts": []any{
				map[string]any{"id": "contact-2"},
				map[string]any{"id": "contact-2"},
			}},
			wantCalls:    []string{"query_contacts", "enrich_contact"},
			wantEnriched: 1,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var calls []string
			invoke := func(tool string, input map[string]any) (map[string]any, error) {
				calls = append(calls, tool)
				switch tool {
				case "query_contacts":
					if result, ok := emptyNameLookup(input); ok {
						return result, nil
					}
					return tt.queryResult, nil
				case "create_contact":
					return map[string]any{"id": "contact-created"}, nil
				case "enrich_contact":
					return map[string]any{}, nil
				default:
					t.Fatalf("unexpected tool call %q", tool)
					return nil, nil
				}
			}

			summary := importContactsSummary{Success: true, Errors: []string{}, Notes: []string{}}
			err := importContactChunkWithInvoker([]contactRow{{
				Name:  "Existing Behavior",
				Email: "person@example.com",
				Title: "CEO",
			}}, true, false, &summary, invoke)
			if err != nil {
				t.Fatalf("importContactChunkWithInvoker() error = %v", err)
			}

			if !reflect.DeepEqual(calls, tt.wantCalls) {
				t.Fatalf("tool calls = %#v, want %#v", calls, tt.wantCalls)
			}
			if summary.Created != tt.wantCreated || summary.Enriched != tt.wantEnriched || summary.Skipped != 0 || summary.Failed != 0 {
				t.Fatalf("unexpected summary counts: %+v", summary)
			}
		})
	}
}

func TestImportContactChunkDoesNotCountRejectedWrites(t *testing.T) {
	tests := []struct {
		name        string
		row         contactRow
		failureTool string
	}{
		{
			name:        "rejected create",
			row:         contactRow{Name: "Create Failure", Email: "create@example.com"},
			failureTool: "create_contact",
		},
		{
			name:        "rejected enrich",
			row:         contactRow{Name: "Enrich Failure", Email: "enrich@example.com", Title: "CEO"},
			failureTool: "enrich_contact",
		},
		{
			name: "rejected identity upsert",
			row: contactRow{
				Name:           "Identity Failure",
				Email:          "identity@example.com",
				Platform:       "x",
				PlatformUserID: "identity-failure",
			},
			failureTool: "upsert_contact_identity",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			invoke := func(tool string, input map[string]any) (map[string]any, error) {
				if tool == tt.failureTool {
					return nil, apiErr(fmt.Errorf("%s rejected", tool))
				}
				switch tool {
				case "query_contacts":
					if result, ok := emptyNameLookup(input); ok {
						return result, nil
					}
					if tt.failureTool == "create_contact" {
						return map[string]any{"contacts": []any{}}, nil
					}
					return map[string]any{
						"contacts": []any{map[string]any{"id": "contact-existing"}},
					}, nil
				case "resolve_platform_claim":
					return map[string]any{"claimed": false}, nil
				case "create_contact":
					return map[string]any{"id": "contact-created"}, nil
				case "enrich_contact", "upsert_contact_identity":
					return map[string]any{}, nil
				default:
					t.Fatalf("unexpected tool call %q", tool)
					return nil, nil
				}
			}

			summary := importContactsSummary{Success: true, Errors: []string{}, Notes: []string{}}
			if err := importContactChunkWithInvoker(
				[]contactRow{tt.row},
				true,
				false,
				&summary,
				invoke,
			); err != nil {
				t.Fatalf("importContactChunkWithInvoker() error = %v", err)
			}

			if summary.Created != 0 || summary.Enriched != 0 || summary.Failed != 1 {
				t.Fatalf("unexpected summary counts: %+v", summary)
			}
			if len(summary.Errors) != 1 || !strings.Contains(summary.Errors[0], tt.failureTool) {
				t.Fatalf("summary errors = %#v", summary.Errors)
			}
		})
	}
}

func TestImportContactChunkSkipsAmbiguousEmailWithoutMutations(t *testing.T) {
	var calls []string
	var queryInput map[string]any
	invoke := func(tool string, input map[string]any) (map[string]any, error) {
		calls = append(calls, tool)
		if tool == "resolve_platform_claim" {
			return map[string]any{"claimed": false}, nil
		}
		if tool != "query_contacts" {
			t.Fatalf("unexpected mutation tool call %q", tool)
		}
		queryInput = input
		return map[string]any{"contacts": []any{
			map[string]any{"id": "contact-z"},
			map[string]any{"id": "contact-a"},
			map[string]any{"id": "contact-z"},
		}}, nil
	}

	summary := importContactsSummary{Success: true, Errors: []string{}, Notes: []string{}}
	err := importContactChunkWithInvoker([]contactRow{{
		Name:           "Shared Email",
		Email:          " Shared@Example.COM ",
		Title:          "CEO",
		Platform:       "x",
		PlatformUserID: "shared-handle",
	}}, true, false, &summary, invoke)
	if err != nil {
		t.Fatalf("importContactChunkWithInvoker() error = %v", err)
	}

	// Read-only lookups only: the email and then the row's identity (PR #574 C21).
	if !reflect.DeepEqual(calls, []string{"query_contacts", "resolve_platform_claim"}) {
		t.Fatalf("tool calls = %#v, want the email and identity lookups only", calls)
	}
	if got := queryInput["email"]; got != "shared@example.com" {
		t.Fatalf("query email = %#v, want normalized email", got)
	}
	if summary.Created != 0 || summary.Enriched != 0 || summary.Failed != 0 || summary.Skipped != 1 {
		t.Fatalf("unexpected summary counts: %+v", summary)
	}
	if !summary.Success {
		t.Fatal("ambiguous skip must keep the summary successful")
	}
	wantNotes := []string{
		"Shared Email: email shared@example.com matches multiple contacts; candidate contact IDs: contact-a, contact-z; merge or disambiguate them before importing this row",
	}
	if !reflect.DeepEqual(summary.Notes, wantNotes) {
		t.Fatalf("notes = %#v, want %#v", summary.Notes, wantNotes)
	}
}

func TestMapContactRowProvenance(t *testing.T) {
	flat, err := mapContactRow(map[string]any{
		"name":                   "Sas P",
		"platform":               "linkedin",
		"platform_user_id":       "sasmita-s",
		"provenance_kind":        "self_declared",
		"provenance_source_url":  "https://lu.ma/user/sas-p",
		"provenance_observed_at": "1732400000",
	})
	if err != nil {
		t.Fatalf("flat columns: unexpected error: %v", err)
	}
	want := &identityProvenance{Kind: "self_declared", SourceURL: "https://lu.ma/user/sas-p", ObservedAt: 1732400000}
	if !reflect.DeepEqual(flat.Provenance, want) {
		t.Fatalf("flat provenance = %#v, want %#v", flat.Provenance, want)
	}

	nested, err := mapContactRow(map[string]any{
		"name":     "Sas P",
		"platform": "linkedin",
		"provenance": map[string]any{
			"kind":       "agent_verified",
			"sourceUrl":  "https://example.com/team",
			"observedAt": float64(1732400001),
		},
	})
	if err != nil {
		t.Fatalf("nested object: unexpected error: %v", err)
	}
	if !reflect.DeepEqual(nested.Provenance, &identityProvenance{
		Kind: "agent_verified", SourceURL: "https://example.com/team", ObservedAt: 1732400001,
	}) {
		t.Fatalf("nested provenance = %#v", nested.Provenance)
	}

	none, err := mapContactRow(map[string]any{"name": "No Provenance", "provenance_kind": ""})
	if err != nil || none.Provenance != nil {
		t.Fatalf("empty provenance = %#v, err %v; want nil, nil", none.Provenance, err)
	}
}

func TestMapContactRowRejectsInvalidProvenance(t *testing.T) {
	cases := map[string]map[string]any{
		"unknown kind":          {"name": "A", "provenance_kind": "verified"},
		"url without kind":      {"name": "A", "provenance_source_url": "https://lu.ma/user/a"},
		"observed without kind": {"name": "A", "provenance_observed_at": "1732400000"},
		"non-numeric observed":  {"name": "A", "provenance_kind": "inferred", "provenance_observed_at": "yesterday"},
		"fractional observed":   {"name": "A", "provenance": map[string]any{"kind": "inferred", "observedAt": 1.5}},
		"negative observed":     {"name": "A", "provenance_kind": "inferred", "provenance_observed_at": "-5"},
		// PR #574 C12: the server's bounds, checked before any write.
		"milliseconds observed": {"name": "A", "provenance_kind": "inferred", "provenance_observed_at": "1732400000000"},
		"milliseconds nested":   {"name": "A", "provenance": map[string]any{"kind": "inferred", "observedAt": float64(1732400000000)}},
		"ftp source url":        {"name": "A", "provenance_kind": "inferred", "provenance_source_url": "ftp://lu.ma/user/a"},
		"schemeless source url": {"name": "A", "provenance_kind": "inferred", "provenance_source_url": "lu.ma/user/a"},
		"overlong source url":   {"name": "A", "provenance_kind": "inferred", "provenance_source_url": "https://lu.ma/" + strings.Repeat("a", 2040)},
		// PR #574 C13: a malformed provenance value is rejected, not treated as absent.
		"string provenance":     {"name": "A", "provenance": "self_declared"},
		"array provenance":      {"name": "A", "provenance": []any{"self_declared"}},
		"non-string kind":       {"name": "A", "provenance": map[string]any{"kind": float64(1)}},
		"non-string source url": {"name": "A", "provenance": map[string]any{"kind": "inferred", "sourceUrl": true}},
		"non-string flat kind":  {"name": "A", "provenance_kind": "inferred", "provenance": map[string]any{"kind": []any{}}},
		// PR #574 C17: the same on a secondary identity.
		"secondary string provenance": {"name": "A", "identities": []any{
			map[string]any{"platform": "x", "handle": "trung_rta"},
			map[string]any{"platform": "linkedin", "handle": "trung-le-rta", "provenance": "self_declared"},
		}},
		"secondary non-string kind": {"name": "A", "identities": []any{
			map[string]any{"platform": "x", "handle": "trung_rta"},
			map[string]any{"platform": "linkedin", "handle": "trung-le-rta", "provenance": map[string]any{"kind": float64(2)}},
		}},
		"secondary bad source url": {"name": "A", "identities": []any{
			map[string]any{"platform": "x", "handle": "trung_rta"},
			map[string]any{"platform": "linkedin", "handle": "trung-le-rta", "provenance": map[string]any{"kind": "inferred", "sourceUrl": "javascript:alert(1)"}},
		}},
	}
	for label, item := range cases {
		if _, err := mapContactRow(item); err == nil {
			t.Errorf("%s: expected a usage error", label)
		}
	}
}

func TestMapContactRowAcceptsProvenanceAtTheServerBounds(t *testing.T) {
	cases := map[string]map[string]any{
		"max observed":       {"name": "A", "provenance_kind": "inferred", "provenance_observed_at": "9999999999"},
		"max-length url":     {"name": "A", "provenance_kind": "inferred", "provenance_source_url": "https://lu.ma/" + strings.Repeat("a", 2048-len("https://lu.ma/"))},
		"uppercase scheme":   {"name": "A", "provenance_kind": "inferred", "provenance_source_url": "HTTPS://lu.ma/user/a"},
		"blank csv cell":     {"name": "A", "provenance_kind": "inferred", "provenance": ""},
		"null nested fields": {"name": "A", "provenance": map[string]any{"kind": "inferred", "sourceUrl": nil}},
	}
	for label, item := range cases {
		row, err := mapContactRow(item)
		if err != nil || row.Provenance == nil || row.Provenance.Kind != "inferred" {
			t.Errorf("%s: provenance = %#v, err %v; want kind inferred", label, row.Provenance, err)
		}
	}
}

func TestReadContactCSVWithProvenanceColumns(t *testing.T) {
	csvPath := filepath.Join(t.TempDir(), "contacts.csv")
	csvContent := `name,platform,platform_user_id,profile_url,provenance_kind,provenance_source_url,provenance_observed_at
Sas P,linkedin,sasmita-s,https://www.linkedin.com/in/sasmita-s,self_declared,https://lu.ma/user/sas-p,1732400000
No Provenance,linkedin,no-prov,,,,
`
	if err := os.WriteFile(csvPath, []byte(csvContent), 0o600); err != nil {
		t.Fatalf("failed to write test csv: %v", err)
	}
	rows, err := readContactCSV(csvPath, 10, io.Discard)
	if err != nil {
		t.Fatalf("unexpected readContactCSV error: %v", err)
	}
	if len(rows) != 2 {
		t.Fatalf("expected 2 rows, got %d", len(rows))
	}
	if rows[0].Provenance == nil || rows[0].Provenance.Kind != "self_declared" ||
		rows[0].Provenance.SourceURL != "https://lu.ma/user/sas-p" || rows[0].Provenance.ObservedAt != 1732400000 {
		t.Fatalf("row 0 provenance = %#v", rows[0].Provenance)
	}
	if rows[1].Provenance != nil {
		t.Fatalf("row 1 provenance = %#v, want nil", rows[1].Provenance)
	}
}

func TestImportContactChunkForwardsProvenanceToCreateAndExistingUpsert(t *testing.T) {
	provenance := &identityProvenance{Kind: "self_declared", SourceURL: "https://lu.ma/user/sas-p", ObservedAt: 1732400000}
	wantPayload := map[string]any{
		"kind":       "self_declared",
		"sourceUrl":  "https://lu.ma/user/sas-p",
		"observedAt": int64(1732400000),
	}

	t.Run("new contact", func(t *testing.T) {
		var createInput map[string]any
		invoke := func(tool string, input map[string]any) (map[string]any, error) {
			switch tool {
			case "create_contact":
				createInput = input
				return map[string]any{"id": "contact-new"}, nil
			default:
				t.Fatalf("unexpected tool call %q", tool)
				return nil, nil
			}
		}
		summary := importContactsSummary{Success: true, Errors: []string{}, Notes: []string{}}
		err := importAttributedContactChunkWithInvoker([]contactRow{{
			Name: "Sas P", Platform: "linkedin", PlatformUserID: "sasmita-s", Provenance: provenance,
		}}, false, false, "", "", nil, &summary, invoke)
		if err != nil {
			t.Fatalf("import error = %v", err)
		}
		if !reflect.DeepEqual(createInput["provenance"], wantPayload) {
			t.Fatalf("create_contact provenance = %#v, want %#v", createInput["provenance"], wantPayload)
		}
	})

	t.Run("matched contact", func(t *testing.T) {
		var upsertInput map[string]any
		invoke := func(tool string, input map[string]any) (map[string]any, error) {
			switch tool {
			case "resolve_platform_claim":
				return map[string]any{
					"claimed":  true,
					"claimant": map[string]any{"kind": "contact", "contactId": "contact-existing", "archived": false},
				}, nil
			case "upsert_contact_identity":
				upsertInput = input
				return map[string]any{"provenanceWrite": "applied"}, nil
			case "query_contacts":
				return map[string]any{"contacts": []any{map[string]any{"id": "contact-existing"}}}, nil
			default:
				t.Fatalf("unexpected tool call %q", tool)
				return nil, nil
			}
		}
		summary := importContactsSummary{Success: true, Errors: []string{}, Notes: []string{}}
		err := importAttributedContactChunkWithInvoker([]contactRow{{
			Name: "Sas P", Platform: "linkedin", PlatformUserID: "sasmita-s", Provenance: provenance,
		}}, true, false, "", "", nil, &summary, invoke)
		if err != nil {
			t.Fatalf("import error = %v", err)
		}
		if !reflect.DeepEqual(upsertInput["provenance"], wantPayload) {
			t.Fatalf("upsert_contact_identity provenance = %#v, want %#v", upsertInput["provenance"], wantPayload)
		}
	})

	t.Run("rows without provenance send none", func(t *testing.T) {
		var createInput map[string]any
		invoke := func(tool string, input map[string]any) (map[string]any, error) {
			createInput = input
			return map[string]any{"id": "contact-new"}, nil
		}
		summary := importContactsSummary{Success: true, Errors: []string{}, Notes: []string{}}
		if err := importAttributedContactChunkWithInvoker([]contactRow{{
			Name: "Plain", Platform: "linkedin", PlatformUserID: "plain",
		}}, false, false, "", "", nil, &summary, invoke); err != nil {
			t.Fatalf("import error = %v", err)
		}
		if _, ok := createInput["provenance"]; ok {
			t.Fatalf("create_contact got provenance %#v for a row without one", createInput["provenance"])
		}
	})
}

// CSV headers are lowercased, so the camelCase spellings JSON rows use (platformUserId, ...)
// used to arrive as platformuserid and match nothing. They are aliases of the snake_case forms.
func TestReadContactCSVAcceptsCamelCaseHeaders(t *testing.T) {
	for _, header := range []string{
		"name,platform,platformUserId,platformHandle,profileUrl,avatarUrl,identityEvidenceToken,provenanceKind,provenanceSourceUrl,provenanceObservedAt",
		"name,platform,platform_user_id,platform_handle,profile_url,avatar_url,identity_evidence_token,provenance_kind,provenance_source_url,provenance_observed_at",
		"Name,Platform,Platform-User-Id,PLATFORM_HANDLE,Profile_URL,AvatarURL,IdentityEvidenceToken,ProvenanceKind,ProvenanceSourceURL,ProvenanceObservedAt",
	} {
		t.Run(header, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "contacts.csv")
			body := header + "\nAn Nguyen,x,12345,annguyen,https://x.com/annguyen,https://pbs.twimg.com/a.jpg,run.evidence.secret,self_declared,https://x.com/annguyen,1700000000\n"
			if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
				t.Fatal(err)
			}
			rows, err := readContactCSV(path, 10, io.Discard)
			if err != nil {
				t.Fatalf("readContactCSV: %v", err)
			}
			if len(rows) != 1 {
				t.Fatalf("rows = %d, want 1", len(rows))
			}
			row := rows[0]
			got := []string{row.PlatformUserID, row.PlatformHandle, row.ProfileURL, row.AvatarURL, row.IdentityEvidenceToken}
			want := []string{"12345", "annguyen", "https://x.com/annguyen", "https://pbs.twimg.com/a.jpg", "run.evidence.secret"}
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("identity fields = %q, want %q", got, want)
			}
			if row.Provenance == nil || *row.Provenance != (identityProvenance{Kind: "self_declared", SourceURL: "https://x.com/annguyen", ObservedAt: 1700000000}) {
				t.Fatalf("provenance = %+v, want self_declared from the CSV columns", row.Provenance)
			}
		})
	}
}

// A CSV can carry a column twice: once snake_case and once as its camelCase alias. The snake_case
// column wins wherever it sits, as it did before the aliases existed (the alias was then an unknown
// column), and the ignored alias is named in one warning (PR #597 review).
func TestReadContactCSVPrefersSnakeCaseColumnOverItsAlias(t *testing.T) {
	for _, tc := range []struct{ header, row string }{
		{"name,platform,platform_user_id,platformUserId", "An Nguyen,x,snake-id,camel-id"},
		{"name,platform,platformUserId,platform_user_id", "An Nguyen,x,camel-id,snake-id"},
	} {
		t.Run(tc.header, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "contacts.csv")
			if err := os.WriteFile(path, []byte(tc.header+"\n"+tc.row+"\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			var warnings bytes.Buffer
			rows, err := readContactCSV(path, 10, &warnings)
			if err != nil {
				t.Fatalf("readContactCSV: %v", err)
			}
			if len(rows) != 1 || rows[0].PlatformUserID != "snake-id" {
				t.Fatalf("rows = %+v, want one row with platform_user_id's value snake-id", rows)
			}
			lines := strings.Split(strings.TrimSpace(warnings.String()), "\n")
			if len(lines) != 1 || !strings.Contains(lines[0], `"platformUserId"`) || !strings.Contains(lines[0], "platform_user_id") {
				t.Fatalf("warnings = %q, want one line naming the ignored platformUserId and platform_user_id", warnings.String())
			}
		})
	}
}

// Two headers that are the same column keep the rule from before the aliases: the later one wins,
// with no warning.
func TestReadContactCSVRepeatedColumnLaterWins(t *testing.T) {
	path := filepath.Join(t.TempDir(), "contacts.csv")
	body := "name,platform,platform_user_id,Platform-User-Id\nAn Nguyen,x,first-id,second-id\n"
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	var warnings bytes.Buffer
	rows, err := readContactCSV(path, 10, &warnings)
	if err != nil {
		t.Fatalf("readContactCSV: %v", err)
	}
	if len(rows) != 1 || rows[0].PlatformUserID != "second-id" {
		t.Fatalf("rows = %+v, want the later column's value second-id", rows)
	}
	if warnings.Len() != 0 {
		t.Fatalf("warnings = %q, want none", warnings.String())
	}
}
