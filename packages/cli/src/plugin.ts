import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { run } from "./cli.js";

/**
 * Entry for the Claude Code plugin's bundled CLI (`integrations/claude-code/scripts/overreach.mjs`).
 * Runs the CLI when executed directly.
 */
const self = process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : "";
if (import.meta.url === self) process.exitCode = await run(process.argv.slice(2));
