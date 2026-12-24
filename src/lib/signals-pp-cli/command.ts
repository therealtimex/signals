/**
 * The skill launcher, as an agent runs it from its RealTimeX workspace folder. It finds the CLI that
 * came with the running Signals; the bare name `signals-pp-cli` is on PATH only where a user
 * installed it. `bash` in front, because RealTimeX installs skill files without execute permission.
 */
const LAUNCHER = "bash .claude/skills/realtimex-signals/scripts/run-signals-pp-cli.sh";

/**
 * The shell command that runs the Signals CLI with `args`, for prompts and briefs. Every text that
 * tells an agent to run the CLI takes it from here (command.test.ts fails on the bare name).
 * `baseUrl` pins the call to one Signals, for a prompt that doesn't export SIGNALS_BASE_URL.
 */
export function signalsCliCommand(args: string, options: { baseUrl?: string } = {}): string {
  const command = `${LAUNCHER} ${args}`;
  return options.baseUrl ? `SIGNALS_BASE_URL="${options.baseUrl}" ${command}` : command;
}
