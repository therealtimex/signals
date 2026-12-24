package cli

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func TestSignalsNeedsNoToken(t *testing.T) {
	for baseURL, want := range map[string]bool{
		"http://localhost:3010":           true,
		"http://127.0.0.1:3010/":          true,
		"http://localhost":                true,
		"http://LOCALHOST:3010":           false, // the server compares the name as sent
		"http://localhost.example:3010":   false,
		"http://localhost@192.0.2.1:3010": false,
		"http://[::1]:3010":               false,
		"http://192.0.2.1:3010":           false,
		"":                                false,
		"http://%zz":                      false,
	} {
		if got := signalsNeedsNoToken(baseURL); got != want {
			t.Errorf("signalsNeedsNoToken(%q) = %v, want %v", baseURL, got, want)
		}
	}
}

func runDoctor(t *testing.T, baseURL, token string, args ...string) (string, error) {
	t.Helper()
	t.Setenv("SIGNALS_BASE_URL", baseURL)
	t.Setenv("SIGNALS_PP_CLI_CONFIG", filepath.Join(t.TempDir(), "absent.toml"))
	t.Setenv("SIGNALS_AGENT_TOOL_TOKEN", token)
	t.Setenv("SIGNALS_PP_CLI_BEARER_AUTH", "")
	return runCommandCapturingStdout(t, func() error {
		root := RootCmd()
		root.SetArgs(append([]string{"doctor"}, args...))
		return root.Execute()
	})
}

func TestDoctorAsksForATokenOnlyWhereSignalsDoes(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("{}"))
	}))
	defer server.Close()
	// The same server under a name that Signals asks a token for.
	other := strings.Replace(server.URL, "127.0.0.1", "LOCALHOST", 1)

	for _, tc := range []struct {
		name, baseURL, token, auth, envVars string
		fails                               bool
	}{
		{"local, no token", server.URL, "", "not required", "INFO ", false},
		{"local, token", server.URL, "secret", "configured", "OK ", false},
		{"elsewhere, no token", other, "", "not configured", "ERROR ", true},
		{"elsewhere, token", other, "secret", "configured", "OK ", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			out, err := runDoctor(t, tc.baseURL, tc.token, "--json", "--fail-on", "error")
			if (err != nil) != tc.fails {
				t.Errorf("--fail-on error returned %v, want a failure: %v\n%s", err, tc.fails, out)
			}
			var report map[string]any
			if jsonErr := json.Unmarshal([]byte(out), &report); jsonErr != nil {
				t.Fatalf("doctor --json: %v\n%s", jsonErr, out)
			}
			if report["auth"] != tc.auth {
				t.Errorf("auth = %v, want %q", report["auth"], tc.auth)
			}
			if envVars, _ := report["env_vars"].(string); !strings.HasPrefix(envVars, tc.envVars) {
				t.Errorf("env_vars = %q, want prefix %q", envVars, tc.envVars)
			}
			if _, hint := report["auth_hint"]; hint != tc.fails {
				t.Errorf("auth_hint present = %v, want %v", hint, tc.fails)
			}
		})
	}

	human, err := runDoctor(t, server.URL, "", "--fail-on", "error")
	if err != nil || strings.Contains(human, "FAIL") {
		t.Errorf("doctor against a local Signals: %v\n%s", err, human)
	}
}
