package cli

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
)

// completeServer answers /api/agent-tools/invoke with body and records the requests it got.
func completeServer(t *testing.T, status int, body string) (*httptest.Server, *[]map[string]any) {
	t.Helper()
	requests := &[]map[string]any{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/agent-tools/invoke" {
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
		}
		var request map[string]any
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Errorf("decode request: %v", err)
		}
		*requests = append(*requests, request)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(server.Close)
	return server, requests
}

func runWorkflowsComplete(t *testing.T, args ...string) (string, error) {
	t.Helper()
	return runCommandCapturingStdout(t, func() error {
		root := RootCmd()
		root.SetArgs(append([]string{"workflows", "complete"}, args...))
		return root.Execute()
	})
}

const completedBody = `{"success":true,"tool":"complete_workflow_run","result":{"success":true,"runId":"run-1","status":"completed","processedItems":3}}`

func TestWorkflowsCompleteSendsTheTool(t *testing.T) {
	for _, tc := range []struct {
		name string
		args []string
		want map[string]any
	}{
		{"only the run", []string{"run-1"}, map[string]any{"runId": "run-1", "status": "completed"}},
		{
			"everything",
			[]string{"run-1", "--status", "failed", "--summary", "Đã xong 3/5", "--processed-items", "5", "--success-items", "3", "--agent"},
			map[string]any{"runId": "run-1", "status": "failed", "summary": "Đã xong 3/5", "processedItems": 5.0, "successItems": 3.0},
		},
		{
			"a zero that was given is sent",
			[]string{"run-1", "--processed-items", "0", "--success-items=0"},
			map[string]any{"runId": "run-1", "status": "completed", "processedItems": 0.0, "successItems": 0.0},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server, requests := completeServer(t, http.StatusOK, completedBody)
			pointCLIAt(t, server)
			out, err := runWorkflowsComplete(t, tc.args...)
			if err != nil {
				t.Fatalf("workflows complete: %v\n%s", err, out)
			}
			want := []map[string]any{{"tool": "complete_workflow_run", "input": tc.want}}
			if !reflect.DeepEqual(*requests, want) {
				t.Fatalf("requests = %v, want %v", *requests, want)
			}
			var result map[string]any
			if err := json.Unmarshal([]byte(out), &result); err != nil {
				t.Fatalf("decode output %q: %v", out, err)
			}
			if result["runId"] != "run-1" || result["status"] != "completed" || result["processedItems"] != 3.0 {
				t.Fatalf("output = %v, want the tool's own result", result)
			}
		})
	}
}

func TestWorkflowsCompleteDryRunSendsNothing(t *testing.T) {
	server, requests := completeServer(t, http.StatusOK, completedBody)
	pointCLIAt(t, server)
	out, err := runWorkflowsComplete(t, "run-1", "--summary", "done", "--dry-run", "--agent")
	if err != nil {
		t.Fatalf("workflows complete --dry-run: %v\n%s", err, out)
	}
	if len(*requests) != 0 {
		t.Fatalf("dry run sent %v", *requests)
	}
	var result map[string]any
	if err := json.Unmarshal([]byte(out), &result); err != nil {
		t.Fatalf("decode output %q: %v", out, err)
	}
	if result["dryRun"] != true || result["tool"] != "complete_workflow_run" {
		t.Fatalf("output = %v", result)
	}
}

func TestWorkflowsCompleteRefusesWrongUseBeforeSending(t *testing.T) {
	for _, tc := range []struct {
		name  string
		args  []string
		error string
	}{
		{"unknown status", []string{"run-1", "--status", "done"}, "--status must be completed or failed"},
		{"empty status", []string{"run-1", "--status", ""}, "--status must be completed or failed"},
		{"blank run", []string{" "}, "run ID"},
		{"no run", nil, "exactly one run ID"},
		{"two runs", []string{"run-1", "run-2"}, "exactly one run ID"},
		{"negative processed", []string{"run-1", "--processed-items", "-1"}, "--processed-items"},
		{"negative success", []string{"run-1", "--success-items", "-1"}, "--success-items"},
		{"dry run checks too", []string{"run-1", "--status", "done", "--dry-run"}, "--status must be completed or failed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server, requests := completeServer(t, http.StatusOK, completedBody)
			pointCLIAt(t, server)
			out, err := runWorkflowsComplete(t, tc.args...)
			if err == nil || ExitCode(err) != 2 || !strings.Contains(err.Error(), tc.error) {
				t.Fatalf("error = %v, want exit code 2 and %q\n%s", err, tc.error, out)
			}
			if len(*requests) != 0 {
				t.Fatalf("sent %v", *requests)
			}
		})
	}
}

func TestWorkflowsCompleteExitCodes(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status int
		body   string
		code   int
		error  string
	}{
		{
			// The tool reports a missing run inside a successful answer.
			"missing run", http.StatusOK,
			`{"success":true,"tool":"complete_workflow_run","result":{"success":false,"error":"Workflow run run-1 not found"}}`,
			3, "Workflow run run-1 not found",
		},
		{
			"other refusal in the result", http.StatusOK,
			`{"success":true,"tool":"complete_workflow_run","result":{"success":false,"error":"Something else"}}`,
			5, "Something else",
		},
		{
			"input refused by Signals", http.StatusBadRequest,
			`{"success":false,"error":"Invalid tool input","code":"VALIDATION_ERROR"}`,
			2, "Invalid tool input",
		},
		{
			"conflict", http.StatusConflict,
			`{"success":false,"error":"Not now","code":"CONFLICT"}`,
			5, "CONFLICT",
		},
		{"404 page of another server", http.StatusNotFound, `<html><body>Not Found</body></html>`, 5, "no Signals at"},
		{"404 JSON of another server", http.StatusNotFound, `{"message":"no such route"}`, 5, "no Signals at"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server, requests := completeServer(t, tc.status, tc.body)
			pointCLIAt(t, server)
			out, err := runWorkflowsComplete(t, "run-1")
			if err == nil || ExitCode(err) != tc.code || !strings.Contains(err.Error(), tc.error) {
				t.Fatalf("error = %v, want exit code %d and %q\n%s", err, tc.code, tc.error, out)
			}
			if len(*requests) != 1 {
				t.Fatalf("sent %d requests, want 1", len(*requests))
			}
		})
	}
}

// Signals can start the follow-on workflows at each completion, and the generated client repeats a
// request after each of these failures.
func TestWorkflowsCompleteIsSentOnce(t *testing.T) {
	closed := httptest.NewServer(http.NotFoundHandler())
	closed.Close()
	redirect := func(status int, location string) func(http.ResponseWriter, <-chan struct{}) {
		return func(w http.ResponseWriter, _ <-chan struct{}) {
			w.Header().Set("Location", location)
			w.WriteHeader(status)
		}
	}
	for _, tc := range []struct {
		name   string
		answer func(w http.ResponseWriter, release <-chan struct{})
		error  string
	}{
		{"no answer in time", func(_ http.ResponseWriter, release <-chan struct{}) { <-release }, "no answer within --timeout"},
		{"connection lost", func(http.ResponseWriter, <-chan struct{}) { panic(http.ErrAbortHandler) }, "EOF"},
		{"answer breaks off", func(w http.ResponseWriter, _ <-chan struct{}) {
			w.Header().Set("Content-Length", "1000")
			_, _ = w.Write([]byte(`{"success":true`))
			w.(http.Flusher).Flush()
			panic(http.ErrAbortHandler)
		}, "unexpected EOF"},
		{"answer stops in the middle", func(w http.ResponseWriter, release <-chan struct{}) {
			_, _ = w.Write([]byte(`{"success":true`))
			w.(http.Flusher).Flush()
			<-release
		}, "no answer within --timeout"},
		{"server error", func(w http.ResponseWriter, _ <-chan struct{}) {
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"success":false,"error":"database is locked","code":"EXECUTION_ERROR"}`))
		}, "database is locked"},
		{"too many requests", func(w http.ResponseWriter, _ <-chan struct{}) {
			w.WriteHeader(http.StatusTooManyRequests)
		}, "status 429"},
		{"redirect to itself", redirect(http.StatusTemporaryRedirect, "/api/agent-tools/invoke"), "status 307"},
		{"redirect to a server that is down", redirect(http.StatusSeeOther, closed.URL), "status 303"},
		{"redirect to an unreadable address", redirect(http.StatusFound, "http://[::1"), "status 302"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var count atomic.Int32
			release := make(chan struct{})
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				count.Add(1)
				tc.answer(w, release)
			}))
			defer server.Close()
			defer close(release)
			pointCLIAt(t, server)

			_, err := runWorkflowsComplete(t, "run-1", "--timeout", "500ms")
			if err == nil || ExitCode(err) != 5 || !strings.Contains(err.Error(), tc.error) ||
				!strings.Contains(err.Error(), "check the run before you repeat") {
				t.Errorf("error = %v, want exit code 5, %q and a hint to check the run", err, tc.error)
			}
			if got := count.Load(); got != 1 {
				t.Errorf("sent %d requests, want 1", got)
			}
		})
	}
}

func TestOneAttemptRefusesASecondRequestAfterAnAnswer(t *testing.T) {
	server, requests := completeServer(t, http.StatusOK, completedBody)
	attempt := &oneAttempt{next: http.DefaultTransport}
	post := func() error {
		req, err := http.NewRequest(http.MethodPost, server.URL+"/api/agent-tools/invoke", strings.NewReader(`{}`))
		if err != nil {
			t.Fatal(err)
		}
		_, err = attempt.RoundTrip(req)
		return err
	}
	if err := post(); err != nil {
		t.Fatal(err)
	}
	if err := post(); err == nil {
		t.Error("the second request was not refused")
	}
	if len(*requests) != 1 {
		t.Errorf("sent %d requests, want 1", len(*requests))
	}
}

func TestWorkflowsCompleteMasksTheTokenInAServerError(t *testing.T) {
	const token = "agent-tool-token-0123456789"
	server, _ := completeServer(t, http.StatusInternalServerError, `{"error":"refused Bearer `+token+`"}`)
	pointCLIAt(t, server)
	t.Setenv("SIGNALS_AGENT_TOOL_TOKEN", token)
	_, err := runWorkflowsComplete(t, "run-1")
	if err == nil || ExitCode(err) != 5 || !strings.Contains(err.Error(), "status 500: ") ||
		strings.Contains(err.Error(), token) {
		t.Fatalf("error = %v, want the answer without the token", err)
	}
}

func TestWorkflowsCompleteKeepsAPasswordInTheAddressToItself(t *testing.T) {
	server, _ := completeServer(t, http.StatusNotFound, `<html><body>Not Found</body></html>`)
	pointCLIAt(t, server)
	t.Setenv("SIGNALS_BASE_URL", strings.Replace(server.URL, "://", "://someone:pass-0123456789@", 1))
	_, err := runWorkflowsComplete(t, "run-1")
	if err == nil || ExitCode(err) != 5 || !strings.Contains(err.Error(), "no Signals at") ||
		strings.Contains(err.Error(), "pass-0123456789") {
		t.Fatalf("error = %v, want exit code 5 without the password", err)
	}
}

func TestWorkflowsCompleteSaysWhenNothingWasSent(t *testing.T) {
	server := httptest.NewServer(http.NotFoundHandler())
	pointCLIAt(t, server)
	server.Close()
	_, err := runWorkflowsComplete(t, "run-1")
	if err == nil || ExitCode(err) != 5 || !strings.Contains(err.Error(), "Signals can't be reached") ||
		strings.Contains(err.Error(), "may still have finished") {
		t.Fatalf("error = %v, want exit code 5 and no hint that the run may be finished", err)
	}
}

// Signals makes run IDs with nanoid, whose alphabet has a dash.
func TestWorkflowsCompleteTakesARunIDWithALeadingDash(t *testing.T) {
	server, requests := completeServer(t, http.StatusOK, completedBody)
	pointCLIAt(t, server)
	if out, err := runWorkflowsComplete(t, "--status", "failed", "--", "-Xy1"); err != nil {
		t.Fatalf("workflows complete: %v\n%s", err, out)
	}
	want := []map[string]any{{"tool": "complete_workflow_run", "input": map[string]any{"runId": "-Xy1", "status": "failed"}}}
	if !reflect.DeepEqual(*requests, want) {
		t.Fatalf("requests = %v, want %v", *requests, want)
	}

	_, err := runWorkflowsComplete(t, "-Xy1")
	if err == nil || ExitCode(err) != 2 || !strings.Contains(err.Error(), "goes last, after --") {
		t.Fatalf("error = %v, want exit code 2 and the way to pass such an ID", err)
	}
	// The CLI's "did you mean" reads the end of this message.
	_, err = runWorkflowsComplete(t, "--sumary", "done", "run-1")
	if err == nil || ExitCode(err) != 2 || !strings.HasSuffix(err.Error(), "unknown flag: --sumary") {
		t.Fatalf("error = %v, want exit code 2 and pflag's own message", err)
	}
	if len(*requests) != 1 {
		t.Fatalf("sent %v", *requests)
	}
}

func TestWorkflowsCompleteDeliversTheResult(t *testing.T) {
	server, _ := completeServer(t, http.StatusOK, completedBody)
	pointCLIAt(t, server)
	flags := &rootFlags{}
	cmd := newWorkflowsCompleteCmd(flags)
	var delivered bytes.Buffer
	cmd.SetOut(&delivered) // what --deliver does in the root command
	cmd.SetArgs([]string{"run-1"})
	if err := cmd.Execute(); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(delivered.String(), `"runId":"run-1"`) {
		t.Fatalf("delivered %q", delivered.String())
	}
}

func TestWorkflowsRefusesAnUnknownSubcommand(t *testing.T) {
	_, err := runCommandCapturingStdout(t, func() error {
		root := RootCmd()
		root.SetArgs([]string{"workflows", "compleet", "run-1"})
		return root.Execute()
	})
	if err == nil || ExitCode(err) != 2 || !strings.Contains(err.Error(), "compleet") {
		t.Fatalf("error = %v, want exit code 2 and the unknown word", err)
	}
}

// The generated command "workflow" is one letter away from "workflows".
func TestWorkflowRefusesAnUnknownSubcommand(t *testing.T) {
	for _, tc := range []struct {
		name  string
		args  []string
		error string
	}{
		{"complete", []string{"workflow", "complete", "--", "run-1"}, "workflows complete"},
		{"complete alone", []string{"workflow", "complete"}, "workflows complete"},
		{"complete with its flags", []string{"workflow", "complete", "--status", "failed", "--", "run-1"}, "workflows complete"},
		{"complete for an agent", []string{"workflow", "complete", "run-1", "--agent"}, "workflows complete"},
		{"complete after --agent", []string{"--agent", "workflow", "complete", "run-1"}, "workflows complete"},
		{"another word", []string{"workflow", "finish", "run-1"}, `"finish"`},
		{"another word for an agent", []string{"workflow", "finish", "--agent"}, `"finish"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server, requests := completeServer(t, http.StatusOK, completedBody)
			pointCLIAt(t, server)
			out, err := runCommandCapturingStdout(t, func() error {
				root := RootCmd()
				root.SetArgs(tc.args)
				return root.Execute()
			})
			if err == nil || ExitCode(err) != 2 || !strings.Contains(err.Error(), tc.error) {
				t.Errorf("error = %v, want exit code 2 and %q\n%s", err, tc.error, out)
			}
			if len(*requests) != 0 {
				t.Errorf("sent %v", *requests)
			}
		})
	}

	// On its own it still prints its help, with the generated subcommands and no other.
	out, err := runCommandCapturingStdout(t, func() error {
		root := RootCmd()
		root.SetArgs([]string{"workflow"})
		return root.Execute()
	})
	if err != nil || !strings.Contains(out, "archive") || !strings.Contains(out, "status") || strings.Contains(out, "complete") {
		t.Fatalf("workflow alone: error = %v\n%s", err, out)
	}
}
