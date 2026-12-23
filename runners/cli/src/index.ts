import { readFileSync } from "node:fs";
import { config as loadDotenv } from "dotenv";
import { Command, CommanderError } from "commander";
import { registerSetupCommand } from "./commands/setup.js";
import { registerRunCommand } from "./commands/run.js";
import { registerHuntCommand } from "./commands/hunt.js";
import { registerVerifyEvidenceCommand } from "./commands/verifyEvidence.js";
import { exitCodeForError } from "./lib/exitCodes.js";

loadDotenv();

function readVersion(): string {
  const pkgUrl = new URL("../package.json", import.meta.url);
  const pkg = JSON.parse(readFileSync(pkgUrl, "utf8")) as { version?: string };
  return pkg.version ?? "0.0.0";
}

const program = new Command();

program
  .name("opfor")
  .description("Opfor — security testing for AI agents and MCP servers")
  .version(readVersion(), "-v, --version", "Print version");

// Make commander throw instead of calling process.exit(1), so parse errors map
// to the usage exit code below. Set before the subcommands are registered
// because subcommands inherit the setting when they are created.
program.exitOverride();

registerSetupCommand(program);
registerRunCommand(program);
registerHuntCommand(program);
registerVerifyEvidenceCommand(program);

main().catch((err: unknown) => {
  const code = exitCodeForError(err);
  if (err instanceof Error && err.name === "ExitPromptError") {
    // Wizard cancelled (Ctrl+C) or no TTY available. Not a clean run.
    console.error("Interactive prompt aborted. No assessment was run.");
    process.exit(code);
  }
  // commander already printed its own message for parse errors, help, and version.
  if (!(err instanceof CommanderError)) {
    const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
    console.error(message);
  }
  process.exitCode = code;
});

async function main(): Promise<void> {
  await program.parseAsync(process.argv);
}
