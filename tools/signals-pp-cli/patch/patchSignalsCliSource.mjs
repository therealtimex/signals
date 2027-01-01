import fs from "node:fs";
import path from "node:path";

const CLI_NAME = "signals-pp-cli";
const OLD_MODULE = "signals-pp-cli-pp-cli";
const NEW_MODULE = "signals-pp-cli";

export function replaceInFile(filePath, pattern, replacement) {
  if (!fs.existsSync(filePath)) return false;
  const contents = fs.readFileSync(filePath, "utf8");
  if (!pattern.test(contents)) return false;
  pattern.lastIndex = 0;
  const next = contents.replace(pattern, replacement);
  if (next !== contents) fs.writeFileSync(filePath, next);
  return true;
}

function requireReplace(filePath, pattern, replacement, label) {
  if (!replaceInFile(filePath, pattern, replacement)) {
    throw new Error(
      `patchSignalsCliSource: ${label} did not match Printing Press output in ${filePath}`
    );
  }
}

/**
 * Append generated-source helpers. Printing Press regenerates the tree on every build, so an
 * appended function has to be re-appended each time rather than committed into `source/`.
 */
function appendToFile(filePath, contents, label) {
  const current = fs.readFileSync(filePath, "utf8");
  if (current.includes(contents.trim().split("\n")[0])) {
    throw new Error(`patchSignalsCliSource: ${label} appears to be applied already in ${filePath}`);
  }
  fs.writeFileSync(filePath, `${current.replace(/\s*$/, "")}\n${contents}`);
}

export function replaceAllInTree(rootDir, replacer) {
  if (!fs.existsSync(rootDir)) return;
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      replaceAllInTree(fullPath, replacer);
      continue;
    }
    if (!entry.name.endsWith(".go") && !entry.name.endsWith(".mod")) continue;
    const contents = fs.readFileSync(fullPath, "utf8");
    const next = replacer(contents, fullPath);
    if (next !== contents) fs.writeFileSync(fullPath, next);
  }
}

/** The generated switch over an API error, with the answer's status and code instead of a search in its text. */
function readsRefusalCode(cases, filePath) {
  const byStatus = cases.replaceAll('strings.Contains(msg, "HTTP ', 'strings.Contains(client.StatusText(err), "HTTP ');
  const next = byStatus
    .replace('"HTTP 400") && cliutil', '"HTTP 400") && client.MayBeAboutToken(err) && cliutil')
    .replace('"HTTP 403"):', '"HTTP 403") && client.MayBeAboutToken(err):');
  if (next.split("client.StatusText(err)").length !== 7 || next.split("client.MayBeAboutToken(err)").length !== 3) {
    throw new Error(`patchSignalsCliSource: the cases of the error classification changed in ${filePath}`);
  }
  return next;
}

/**
 * Patch Printing Press output for Signals artifact distribution (#174).
 */
export function patchSignalsCliSource(sourceDir, version) {
  replaceAllInTree(sourceDir, (contents) =>
    contents
      .replaceAll(OLD_MODULE, NEW_MODULE)
      .replaceAll("signals-pp-cli-pp-cli", CLI_NAME)
      .replaceAll("SIGNALS_PP_CLI_BEARER_AUTH", "SIGNALS_AGENT_TOOL_TOKEN")
      .replaceAll("env:SIGNALS_PP_CLI_BEARER_AUTH", "env:SIGNALS_AGENT_TOOL_TOKEN")
      .replaceAll("SignalsPpCliBearerAuth", "SignalsAgentToolToken")
      .replaceAll("pp_cli_bearer_auth", "agent_tool_token")
  );

  const versionPatched = [
    path.join(sourceDir, "internal", "cli", "version.go"),
    path.join(sourceDir, "internal", "cli", "root.go"),
  ].some((filePath) =>
    replaceInFile(filePath, /var version = ".*?"/, `var version = "${version}"`)
  );
  if (!versionPatched) {
    throw new Error("Generated CLI version variable not found.");
  }

  replaceInFile(
    path.join(sourceDir, "internal", "client", "client.go"),
    /(req\.Header\.Set\("User-Agent",\s*)"[^"]+"/,
    `$1"${CLI_NAME}/${version}"`
  );

  const configPath = path.join(sourceDir, "internal", "config", "config.go");
  requireReplace(
    configPath,
    /if v := os\.Getenv\("SIGNALS_PP_CLI_BASE_URL"\); v != "" \{\n\t\tcfg\.BaseURL = v\n\t\}/,
    `if v := os.Getenv("SIGNALS_BASE_URL"); v != "" {\n\t\tcfg.BaseURL = v\n\t\tcfg.AuthSource = "env:SIGNALS_BASE_URL"\n\t} else if v := os.Getenv("SIGNALS_PP_CLI_BASE_URL"); v != "" {\n\t\tcfg.BaseURL = v\n\t}`,
    "SIGNALS_BASE_URL env override"
  );
  // Without a base URL the generated CLI falls back to a hardcoded 127.0.0.1:3000 and fails,
  // so every caller has had to export SIGNALS_BASE_URL by hand (#447). RealTimeX hosts the Local
  // App and knows where it is; resolve it instead of making the caller say.
  requireReplace(
    configPath,
    /\tif v := os\.Getenv\("SIGNALS_BASE_URL"\); v != "" \{\n\t\tcfg\.BaseURL = v\n\t\tcfg\.AuthSource = "env:SIGNALS_BASE_URL"\n\t\} else if v := os\.Getenv\("SIGNALS_PP_CLI_BASE_URL"\); v != "" \{\n\t\tcfg\.BaseURL = v\n\t\}/,
    `\tif v := os.Getenv("SIGNALS_BASE_URL"); v != "" {\n\t\tcfg.BaseURL = v\n\t\tcfg.AuthSource = "env:SIGNALS_BASE_URL"\n\t} else if v := os.Getenv("SIGNALS_PP_CLI_BASE_URL"); v != "" {\n\t\tcfg.BaseURL = v\n\t} else if resolved := resolveSignalsBaseURL(); resolved != "" {\n\t\tcfg.BaseURL = resolved\n\t\tcfg.AuthSource = "resolved:" + resolved\n\t}`,
    "Signals Local App base URL resolution"
  );

  requireReplace(
    configPath,
    /import \(\n\t"fmt"\n\t"os"\n/,
    `import (\n\t"encoding/json"\n\t"fmt"\n\t"io"\n\t"net/http"\n\t"os"\n`,
    "base URL resolution imports"
  );

  appendToFile(
    configPath,
    `

// signalsHealthProbeTimeout bounds each candidate so an unreachable port cannot stall a command.
const signalsHealthProbeTimeout = 2 * time.Second

// resolveSignalsBaseURL locates the Signals Local App when no base URL was supplied (#447).
//
// It probes rather than reading the Local App registry, because a single RealtimeX install can
// hold many Signals records — a live one plus stopped QA instances, several configured on the same
// port. The registry answers "which Signals apps exist", not "which one is answering now", and a
// Local App's own credential cannot enumerate its peers regardless.
//
// RTX_PORT and PORT come first: a process launched by the Local App runtime already knows its port.
func resolveSignalsBaseURL() string {
	candidates := make([]string, 0, 6)
	for _, key := range []string{"RTX_PORT", "PORT"} {
		if port := strings.TrimSpace(os.Getenv(key)); port != "" {
			candidates = append(candidates, "http://localhost:"+port)
		}
	}
	candidates = append(candidates,
		"http://localhost:3010",
		"http://localhost:3000",
		"http://127.0.0.1:3010",
		"http://127.0.0.1:3000",
	)

	client := &http.Client{Timeout: signalsHealthProbeTimeout}
	seen := make(map[string]bool, len(candidates))
	for _, base := range candidates {
		base = strings.TrimSuffix(base, "/")
		if seen[base] {
			continue
		}
		seen[base] = true
		if isSignalsHealthy(client, base) {
			return base
		}
	}
	return ""
}

// isSignalsHealthy accepts a candidate only when it identifies itself as Signals. Matching on a
// reachable port alone would hand the CLI whatever else happens to be listening on 3000.
func isSignalsHealthy(client *http.Client, base string) bool {
	resp, err := client.Get(base + "/api/health")
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return false
	}
	var payload struct {
		App string \`json:"app"\`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&payload); err != nil {
		return false
	}
	return payload.App == "signals"
}
`,
    "Signals base URL resolution helpers"
  );

  requireReplace(
    configPath,
    /if v := os\.Getenv\("SIGNALS_AGENT_TOOL_TOKEN"\); v != "" \{\n\t\tcfg\.SignalsAgentToolToken = v\n\t\tcfg\.AuthSource = "env:SIGNALS_AGENT_TOOL_TOKEN"\n\t\}/,
    `if v := os.Getenv("SIGNALS_AGENT_TOOL_TOKEN"); v != "" {\n\t\tcfg.SignalsAgentToolToken = v\n\t\tcfg.AuthSource = "env:SIGNALS_AGENT_TOOL_TOKEN"\n\t} else if v := os.Getenv("SIGNALS_PP_CLI_BEARER_AUTH"); v != "" {\n\t\tcfg.SignalsAgentToolToken = v\n\t\tcfg.AuthSource = "env:SIGNALS_PP_CLI_BEARER_AUTH"\n\t}`,
    "SIGNALS_AGENT_TOOL_TOKEN env override"
  );

  const rootPath = path.join(sourceDir, "internal", "cli", "root.go");
  requireReplace(
    rootPath,
    /rootCmd\.AddCommand\(newImportCmd\(flags\)\)\n/,
    `rootCmd.AddCommand(newSignalsImportCmd(flags))\n\trootCmd.AddCommand(newReconcileCmd(flags))\n\trootCmd.AddCommand(newTargetsCmd(flags))\n\trootCmd.AddCommand(newWorkflowsCmd(flags))\n\trootCmd.AddCommand(newNicheCmd(flags))\n`,
    "transcendence import/reconcile registration"
  );

  // "workflow" is one letter away from "workflows" (transcendence/workflows.go, #257): an unknown
  // word after it fails, instead of printing the help and exiting 0.
  const workflowPath = path.join(sourceDir, "internal", "cli", "channel_workflow.go");
  requireReplace(
    workflowPath,
    /(\tUse:\s+"workflow",\n(?:\t\t.*\n)*?\t\tRunE:\s+)parentNoSubcommandRunE\(flags\),\n/,
    `$1refuseUnknownSubcommand(flags),\n`,
    "workflow unknown subcommand"
  );
  requireReplace(
    workflowPath,
    /(\tcmd\.AddCommand\(newWorkflowStatusCmd\(flags\)\)\n)/,
    `$1\tcmd.AddCommand(newWorkflowCompleteHintCmd())\n`,
    "workflow complete hint"
  );

  // The client masks credentials in the errors it makes itself; workflows complete makes its own.
  appendToFile(
    path.join(sourceDir, "internal", "client", "client.go"),
    `
// MaskCredentials hides the configured credentials in text, as the client does in its own errors.
func (c *Client) MaskCredentials(text string) string {
	return c.maskCredentialText(text)
}
`,
    "MaskCredentials"
  );

  // doctor asks for a token only where Signals does (transcendence/doctor_auth.go, #734).
  const doctorPath = path.join(sourceDir, "internal", "cli", "doctor.go");
  requireReplace(
    doctorPath,
    /\t\t\t\tif header == "" \{\n(\t+report\["auth"\] = "not configured"\n)/,
    `\t\t\t\tif header == "" && signalsNeedsNoToken(cfg.BaseURL) {\n\t\t\t\t\treport["auth"] = "not required"\n\t\t\t\t} else if header == "" {\n$1`,
    "doctor auth for a local Signals"
  );
  requireReplace(
    doctorPath,
    /\t\t\t\} else \{\n(\t+authEnvRequiredMissing = append\(authEnvRequiredMissing, "SIGNALS_AGENT_TOOL_TOKEN"\)\n)/,
    `\t\t\t} else if cfg != nil && signalsNeedsNoToken(cfg.BaseURL) {\n\t\t\t\tauthEnvInfo = append(authEnvInfo, "SIGNALS_AGENT_TOOL_TOKEN not set; Signals on this computer needs no token")\n\t\t\t} else {\n$1`,
    "doctor token check for a local Signals"
  );

  // An error about a value isn't one about the token (#918): the answer's own status and `code` decide, not words
  // or numbers that stand in its text.
  const clientPath = path.join(sourceDir, "internal", "client", "client.go");
  requireReplace(
    clientPath,
    /(type APIError struct \{\n(?:\t\w+ +\w+\n)*?\tBody +string\n)\}/,
    `$1\t// Code is the \`code\` of an answer in the form of Signals' own refusals, otherwise "".\n\tCode string\n}`,
    "APIError code field"
  );
  requireReplace(
    clientPath,
    /(\t\t\tBody: +c\.maskCredentialText\(truncateBody\(respBody\), authHeader\),\n)/,
    `$1\t\t\tCode:       refusalCode(respBody),\n`,
    "APIError code"
  );
  appendToFile(
    clientPath,
    `
// refusalCode reads the code from {"success": false, "code": ...}, the form of Signals' own refusals.
func refusalCode(body []byte) string {
	var answer struct {
		Success *bool  \`json:"success"\`
		Code    string \`json:"code"\`
	}
	if json.Unmarshal(body, &answer) != nil || answer.Success == nil || *answer.Success {
		return ""
	}
	return answer.Code
}

// StatusText is "HTTP <status>" for an answer of the server, without its text, which can name another
// status; for any other error it is the error's text.
func StatusText(err error) string {
	var answer *APIError
	if errors.As(err, &answer) {
		return fmt.Sprintf("HTTP %d", answer.StatusCode)
	}
	return err.Error()
}

// MayBeAboutToken is false when the answer has a code of another reason. Signals refuses a missing or wrong token
// with UNAUTHORIZED or FORBIDDEN; without a code, only the text can tell.
func MayBeAboutToken(err error) bool {
	var answer *APIError
	if !errors.As(err, &answer) {
		return true
	}
	return answer.Code == "" || answer.Code == "UNAUTHORIZED" || answer.Code == "FORBIDDEN"
}
`,
    "refusal codes"
  );
  for (const [name, start] of [
    ["cli/helpers.go", /(func classifyAPIError\((?:.*\n)*?\tmsg := err\.Error\(\)\n)(\tswitch \{\n(?:.*\n)*?\t\}\n)/],
    ["mcp/tools.go", /(\t\t\tmsg := err\.Error\(\)\n)(\t\t\tswitch \{\n(?:.*\n)*?\t\t\t\}\n)/],
  ]) {
    const filePath = path.join(sourceDir, "internal", ...name.split("/"));
    requireReplace(filePath, start, (_, head, cases) => head + readsRefusalCode(cases, filePath), "error classification");
  }

  const mainPath = path.join(sourceDir, "cmd", `${CLI_NAME}-pp-cli`, "main.go");
  if (fs.existsSync(mainPath)) {
    const mainDir = path.dirname(mainPath);
    const newMainDir = path.join(sourceDir, "cmd", CLI_NAME);
    if (!fs.existsSync(newMainDir)) {
      fs.renameSync(mainDir, newMainDir);
    }
  }
}
