import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const files = ["server.mjs", ...["src", "test", "scripts"].flatMap(dir =>
  readdirSync(join(root, dir)).filter(name => name.endsWith(".mjs")).map(name => join(dir, name)))];
// `node --check src/*.mjs` checks only the first expanded file: remaining argv are
// script arguments, not additional syntax-check inputs. Check each file explicitly.
for (const file of files) execFileSync(process.execPath, ["--check", join(root, file)], { stdio: "inherit" });
console.log(`syntax check: pass (${files.length} modules)`);
