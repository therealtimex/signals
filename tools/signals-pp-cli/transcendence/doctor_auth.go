package cli

import "net/url"

// signalsNeedsNoToken says whether the Signals at baseURL takes agent-tool calls without a token.
// It mirrors authorizeAgentToolRequest in src/lib/agent-tools/auth.ts, which compares the Host
// header with exactly these two names. doctor reported the missing token as an error for every
// Signals, so `doctor --fail-on error` failed on a healthy one on the same computer (#734).
func signalsNeedsNoToken(baseURL string) bool {
	parsed, err := url.Parse(baseURL)
	if err != nil {
		return false
	}
	host := parsed.Hostname()
	return host == "localhost" || host == "127.0.0.1"
}
