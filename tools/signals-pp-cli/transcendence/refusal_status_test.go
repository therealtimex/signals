package cli

import (
	"testing"

	"signals-pp-cli/internal/client"
)

// Called directly, because the client repeats a call three times before it reports a 429.
func TestARateLimitKeepsItsExitCode(t *testing.T) {
	err := &client.APIError{Method: "POST", Path: "/api/agent-tools/invoke", StatusCode: 429, Body: `{"error":"Too many calls"}`}
	if code := ExitCode(classifyAPIError(err, &rootFlags{})); code != 7 {
		t.Errorf("exit code %d, want 7", code)
	}
}
