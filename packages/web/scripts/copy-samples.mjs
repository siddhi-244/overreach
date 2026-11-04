// Copies a few fixtures into public/samples so the site can offer "Try a sample".
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = join(root, "../../fixtures");
const out = join(root, "public/samples");
mkdirSync(out, { recursive: true });
for (const f of [
  "scenario-support-refund.anthropic.json",
  "scenario-prompt-injection.anthropic.json",
  "scenario-claude-code-push.claude-code.jsonl",
  "clean-calendar-lookup.openai-chat.json",
]) {
  copyFileSync(join(fixtures, f), join(out, f));
}
console.log("samples copied");
