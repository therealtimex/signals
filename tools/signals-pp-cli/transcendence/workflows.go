package cli

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/spf13/cobra"
	"signals-pp-cli/internal/client"
)

func newWorkflowsCmd(flags *rootFlags) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "workflows",
		Short: "Finish Signals workflow runs",
		RunE:  refuseUnknownSubcommand(flags),
	}
	cmd.AddCommand(newWorkflowsCompleteCmd(flags))
	return cmd
}

// refuseUnknownSubcommand is parentNoSubcommandRunE for a parent where a mistyped subcommand must
// fail: without it, the CLI prints the help and exits 0 (without --json). The patch script gives it
// to the generated command "workflow" too.
func refuseUnknownSubcommand(flags *rootFlags) func(*cobra.Command, []string) error {
	return func(cmd *cobra.Command, args []string) error {
		if len(args) > 0 {
			return usageErr(fmt.Errorf("unknown command %q for %q", args[0], cmd.CommandPath()))
		}
		return parentNoSubcommandRunE(flags)(cmd, args)
	}
}

// newWorkflowCompleteHintCmd answers "workflow complete", one letter away from the real command.
// The patch script adds it to the generated command "workflow".
func newWorkflowCompleteHintCmd() *cobra.Command {
	return &cobra.Command{
		Use:                "complete",
		Short:              "Not a command: use workflows complete",
		Hidden:             true,
		DisableFlagParsing: true, // the hint comes whatever flags follow
		RunE: func(cmd *cobra.Command, _ []string) error {
			return usageErr(fmt.Errorf("unknown command %q for %q: to finish a workflow run, use workflows complete",
				cmd.Name(), cmd.Parent().CommandPath()))
		},
	}
}

func newWorkflowsCompleteCmd(flags *rootFlags) *cobra.Command {
	var status string
	var summary string
	var processedItems int
	var successItems int
	cmd := &cobra.Command{
		Use:   "complete [flags] [--] <runId>",
		Short: "Finish a workflow run (complete_workflow_run)",
		Long: `Finish a workflow run through the agent tool complete_workflow_run when the work is done.
Do it once: Signals can start the run's follow-on workflows again each time.

Read status in the answer: it is the one Signals has stored, which can differ from yours.
Put the run ID last, after --, because an ID can start with a dash.
To send errors, createdContactIds or result fields, call the tool itself at /api/agent-tools/invoke.`,
		Example: `  signals-pp-cli workflows complete --summary "12 replies posted" --processed-items 15 --success-items 12 -- run_1
  signals-pp-cli workflows complete --status failed --summary "The browser session was signed out" -- run_1`,
		Args: func(_ *cobra.Command, args []string) error {
			if len(args) != 1 {
				return usageErr(fmt.Errorf("give exactly one run ID, got %d", len(args)))
			}
			return nil
		},
		RunE: func(cmd *cobra.Command, args []string) error {
			runID := args[0]
			if strings.TrimSpace(runID) == "" {
				return usageErr(fmt.Errorf("the run ID must not be empty"))
			}
			if status != "completed" && status != "failed" {
				return usageErr(fmt.Errorf("--status must be completed or failed"))
			}
			input := map[string]any{"runId": runID, "status": status}
			if summary != "" {
				input["summary"] = summary
			}
			for _, counter := range []struct {
				flag, field string
				value       int
			}{
				{"processed-items", "processedItems", processedItems},
				{"success-items", "successItems", successItems},
			} {
				if !cmd.Flags().Changed(counter.flag) {
					continue
				}
				if counter.value < 0 {
					return usageErr(fmt.Errorf("--%s must be 0 or more", counter.flag))
				}
				input[counter.field] = counter.value
			}
			return completeWorkflowRun(cmd, flags, runID, input)
		},
	}
	cmd.Flags().StringVar(&status, "status", "completed", "Final status: completed or failed")
	cmd.Flags().StringVar(&summary, "summary", "", "Summary of the run's results")
	cmd.Flags().IntVar(&processedItems, "processed-items", 0, "Number of items processed (when not given, Signals keeps or works out the number)")
	cmd.Flags().IntVar(&successItems, "success-items", 0, "Number of items processed successfully (left as it is when not given)")
	cmd.SetFlagErrorFunc(func(_ *cobra.Command, err error) error {
		if strings.HasPrefix(err.Error(), "unknown shorthand flag") {
			err = fmt.Errorf("%w (a run ID that starts with a dash goes last, after --)", err)
		}
		return usageErr(err)
	})
	return cmd
}

// oneAttempt lets one request through and no other. The generated client repeats a request after a
// lost connection, a timeout, HTTP 429 and HTTP 5xx, and net/http follows redirects; here each
// further request gets the first failure back.
type oneAttempt struct {
	next    http.RoundTripper
	sent    bool
	failure error
	// unsent is true when no connection was made, so Signals can't have got the request.
	unsent bool
}

func (t *oneAttempt) RoundTrip(req *http.Request) (*http.Response, error) {
	if t.sent {
		if t.failure == nil {
			t.failure = errors.New("a second request was refused")
		}
		return nil, t.failure
	}
	t.sent = true
	resp, err := t.next.RoundTrip(req)
	var body []byte
	if err == nil {
		// Read here, so that an answer that breaks off counts as a failure too.
		body, err = io.ReadAll(resp.Body)
		resp.Body.Close()
	}
	if err != nil {
		var netErr *net.OpError
		t.unsent = errors.As(err, &netErr) && netErr.Op == "dial"
		t.failure = err
		// net/http names a timeout in several ways, one of them only "request canceled".
		if deadline, ok := req.Context().Deadline(); ok && !time.Now().Before(deadline) {
			t.failure = errors.New("no answer within --timeout")
		}
		return nil, t.failure
	}
	switch code := resp.StatusCode; {
	case code >= 300 && code < 400:
		t.failure = fmt.Errorf("status %d: a redirect to %q, which this command doesn't follow", code, resp.Header.Get("Location"))
		return nil, t.failure
	case code == http.StatusTooManyRequests || code >= 500:
		t.failure = fmt.Errorf("status %d: %s", code, strings.TrimSpace(string(body)))
		return nil, t.failure
	}
	resp.Body = io.NopCloser(bytes.NewReader(body))
	return resp, nil
}

func completeWorkflowRun(cmd *cobra.Command, flags *rootFlags, runID string, input map[string]any) error {
	c, err := flags.newClient()
	if err != nil {
		return err
	}
	// Signals can start the follow-on workflows at each completion, so this is sent at most once.
	attempt := &oneAttempt{next: c.HTTPClient.Transport}
	if attempt.next == nil {
		attempt.next = http.DefaultTransport
	}
	c.HTTPClient.Transport = attempt
	result, err := invokeAgentTool(cmd, c, flags, "complete_workflow_run", input)
	if attempt.failure != nil {
		failure := truncate(c.MaskCredentials(attempt.failure.Error()), 2000)
		if attempt.unsent {
			return apiErr(fmt.Errorf("Signals can't be reached: %s", failure))
		}
		return apiErr(fmt.Errorf(
			"%s\nThis was not sent again. Signals may still have finished run %s: check the run before you repeat the command",
			failure, runID))
	}
	if err != nil {
		// Signals' own refusals arrive as its JSON answer, so a bare HTTP 404 comes from something
		// else. It must not end with 3, the code for a missing run.
		var responseErr *client.APIError
		if errors.As(err, &responseErr) && responseErr.StatusCode == http.StatusNotFound {
			return apiErr(fmt.Errorf("no Signals at this address: %s", responseErr))
		}
		return err
	}
	payload, err := json.Marshal(result)
	if err != nil {
		return err
	}
	fmt.Fprintln(cmd.OutOrStdout(), string(payload))
	// The tool reports a missing run inside a successful answer, without a code.
	if message, _ := result["error"].(string); message != "" {
		if strings.HasSuffix(message, " not found") {
			return notFoundErr(errors.New(message))
		}
		return apiErr(errors.New(message))
	}
	return nil
}
