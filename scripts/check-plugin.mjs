#!/usr/bin/env node
// Checks plugins/estevao (the package sent to Claude's plugin directory) for text the directory's
// automated review rejects: install and shell commands, package manager names, variables,
// names of settings or credentials files, hook and agent-file names, character codes, and web
// or email addresses outside the places where they are allowed (the plugin README and the link
// fields of the manifests). The review matches words, so this is deliberately strict: when it
// flags harmless text, reword the text rather than loosening the pattern.
//
// No dependencies, so it runs with plain `node` before `npm ci`.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = "plugins/estevao";

/** Patterns that are never allowed in any text file of the package. */
const ALWAYS = [
  [/\b(npm|npx|pnpm|yarn|pip|brew|curl|wget|bunx?)\b/i, "package manager or download command"],
  [/(^|\s)\/plugin\s+(install|marketplace)/i, "install command"],
  [/\b(codex|claude|gemini)\s+mcp\s+(add|login)\b/i, "install command"],
  [/\$\{?[A-Za-z_][A-Za-z0-9_]*\}?/, "shell variable or option placeholder"],
  [/\.mcp\.json|plugin\.json|settings(\.local)?\.json|\.env\b/, "settings or credentials file name"],
  [/\b(CLAUDE|AGENTS)\.md\b/, "agent file name"],
  [/\b(SessionStart|PreToolUse|PostToolUse|UserPromptSubmit|Stop)\b/, "hook name"],
  [/\bhooks?\b/i, "the word hook"],
  [/--allowedTools|--dangerously/i, "Claude Code option"],
  [/&#\d+;|&[a-z]+;|\\[nrt](?![a-z])/, "character code or escape sequence"],
  [/window\.(top|location|open)/, "code that looks like an address"],
  [/\]\([^)]*\s[^)]*\)/, "link whose target has a space"],
  [/\bX-API-Key\b|\bapi[_ ]?key\b|ESTEVAO_API_KEY/i, "credential name"],
];

/** Addresses, allowed only in the README and in link fields of the manifests. */
const ADDRESS = [/https?:\/\//i, /\bwww\./i, /[\w.+-]+@[\w-]+\.[\w.]+/, /\b[\w-]+\.(com|br|dev|app|org|net|io)\b/i];
const LINK_FIELDS = new Set(["homepage", "url", "repository", "documentationUrl", "supportUrl", "privacyPolicyUrl", "websiteURL"]);

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

const problems = [];
for (const path of walk(ROOT)) {
  if (!/\.(md|json|txt)$/i.test(path)) continue;
  const rel = relative(ROOT, path);
  const isReadme = rel === "README.md";
  const isJson = path.endsWith(".json");
  readFileSync(path, "utf8")
    .split("\n")
    .forEach((line, i) => {
      for (const [re, what] of ALWAYS) {
        if (re.test(line)) problems.push(`${rel}:${i + 1}: ${what}: ${line.trim()}`);
      }
      if (isReadme) return;
      if (isJson) {
        const key = line.match(/^\s*"([^"]+)"\s*:/)?.[1];
        if (key && LINK_FIELDS.has(key)) return;
      }
      if (ADDRESS.some((re) => re.test(line))) problems.push(`${rel}:${i + 1}: web or email address: ${line.trim()}`);
    });
}

if (problems.length) {
  console.error(`plugins/estevao has ${problems.length} line(s) the plugin directory review may reject:\n`);
  for (const p of problems) console.error(`  ${p}`);
  process.exit(1);
}
console.log("plugins/estevao: no flagged text found.");
