package cli_test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mark3labs/mcp-go/server"
	"signals-pp-cli/internal/cli"
	"signals-pp-cli/internal/mcp"
)

// An error about a value isn't an error about the token (#918): the status and the code of the answer decide, for
// the command and for the MCP server. The exit codes are read by scripts.
func TestOnlyARefusedTokenCountsAsAnAuthError(t *testing.T) {
	long := strings.Repeat("a", 5000)
	tests := []struct {
		name     string
		status   int
		body     string
		exitCode int
	}{
		{"unknown key", 400, `{"success":false,"error":"Invalid tool input","code":"VALIDATION_ERROR","details":{"formErrors":["Unrecognized key(s) in object: 'contactId'"]}}`, 5},
		{"wrong evidence token", 400, `{"success":false,"error":"The evidence token is used up; authenticate the profile again","code":"VALIDATION_ERROR"}`, 5},
		{"code behind a long text", 400, `{"success":false,"error":"token ` + long + `","code":"VALIDATION_ERROR"}`, 5},
		{"missing capability", 400, `{"success":false,"error":"No credential for this target","code":"CAPABILITY_UNSUPPORTED"}`, 5},
		{"dev instance", 403, `{"success":false,"code":"DEV_INSTANCE_GUARD","error":"This Signals instance is a Dev app"}`, 5},
		{"host not allowed", 403, `{"success":false,"code":"HOST_NOT_ALLOWED","error":"Signals only answers on localhost"}`, 5},
		{"a refused token in the text", 404, `{"message":"No key: the pages returned HTTP 400, HTTP 401 and HTTP 403"}`, 3},
		{"other statuses in the text", 400, `{"success":false,"error":"HTTP 404, HTTP 409 and HTTP 429","code":"VALIDATION_ERROR"}`, 5},
		{"already exists", 409, `{"success":false,"error":"The contact exists already","code":"CONFLICT"}`, 0},
		{"no token set", 403, `{"success":false,"error":"Agent tool API is restricted to localhost unless SIGNALS_AGENT_TOOL_TOKEN is set","code":"FORBIDDEN"}`, 4},
		{"wrong token", 401, `{"success":false,"error":"Unauthorized","code":"UNAUTHORIZED"}`, 4},
		{"wrong token, another status", 400, `{"success":false,"error":"Unauthorized","code":"UNAUTHORIZED"}`, 4},
		{"a server in front, 400", 400, `{"message":"Missing API key"}`, 4},
		{"a server in front, its own code", 400, `{"code":"invalid_token","message":"The token has expired"}`, 4},
		{"a server in front, 403", 403, `<html>Forbidden</html>`, 4},
		{"a server in front, no word of a token", 400, `<html>Bad Request</html>`, 5},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			answerWith(t, tt.status, tt.body)

			command := cli.RootCmd()
			command.SetArgs([]string{"agent-tools", "invoke", "--idempotent", "--body-json", getContact})
			command.SetOut(io.Discard)
			command.SetErr(io.Discard)
			err := command.Execute()
			exitCode := 0
			if err != nil {
				exitCode = cli.ExitCode(err)
			}
			if exitCode != tt.exitCode {
				t.Fatalf("exit code %d, want %d: %v", exitCode, tt.exitCode, err)
			}
			checkHint(t, fmt.Sprint(err), tt.exitCode == 4)

			answer := askMCPServer(t)
			checkHint(t, answer, tt.exitCode == 4)
			for text, want := range map[string]bool{
				`"isError":true`:                  tt.exitCode != 0,
				`"text":"already exists (no-op)"`: tt.exitCode == 0,
				`"text":"not found: `:             tt.exitCode == 3,
				`"text":"rate limited: `:          false,
			} {
				if strings.Contains(answer, text) != want {
					t.Errorf("the MCP server's answer has %s: want %v: %s", text, want, answer)
				}
			}
		})
	}
}

// The client asks again three times, one second apart, so this takes three seconds.
func TestMCPServerNamesARateLimit(t *testing.T) {
	answerWith(t, 429, `{"success":false,"error":"Too many calls"}`)
	if answer := askMCPServer(t); !strings.Contains(answer, `"text":"rate limited: `) {
		t.Errorf("the MCP server names another kind of error: %s", answer)
	}
}

const getContact = `{"tool":"get_contact","input":{"contactId":"c1"}}`

// answerWith lets the tool talk to a server that gives this answer to every call.
func answerWith(t *testing.T, status int, body string) {
	t.Helper()
	signals := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Retry-After", "1")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	}))
	t.Cleanup(signals.Close)
	t.Setenv("HOME", t.TempDir())
	t.Setenv("SIGNALS_BASE_URL", signals.URL)
	t.Setenv("SIGNALS_PP_CLI_CONFIG", filepath.Join(t.TempDir(), "absent.toml"))
	t.Setenv("SIGNALS_AGENT_TOOL_TOKEN", "")
}

func askMCPServer(t *testing.T) string {
	t.Helper()
	tools := server.NewMCPServer("signals", "test")
	mcp.RegisterTools(tools)
	arguments, _ := json.Marshal(map[string]string{"body_json": getContact})
	answer, _ := json.Marshal(tools.HandleMessage(context.Background(), []byte(
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"agent-tools_invoke","arguments":`+string(arguments)+`}}`)))
	return string(answer)
}

func checkHint(t *testing.T, text string, want bool) {
	t.Helper()
	if strings.Contains(text, "export SIGNALS_AGENT_TOOL_TOKEN") != want {
		t.Errorf("hint about the token: want %v: %s", want, text)
	}
}
