import { existsSync, cpSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
const managedDependencies = join(agentDir, "npm", "node_modules");
const localDependencies = join(root, "node_modules");
const dependencies = existsSync(join(managedDependencies, "typescript", "bin", "tsc"))
  ? managedDependencies
  : localDependencies;
const tsc = join(dependencies, "typescript", "bin", "tsc");
if (!existsSync(tsc)) throw new Error(`TypeScript is not installed at ${tsc}`);

const temporary = mkdtempSync(join(tmpdir(), "honcho-typecheck-"));
try {
  const work = join(temporary, "source");
  cpSync(root, work, { recursive: true, filter: path => !["node_modules", ".git", "__pycache__", ".DS_Store"].includes(basename(path)) && !basename(path).startsWith(".env") });
  symlinkSync(dependencies, join(work, "node_modules"), "dir");
  const result = spawnSync(process.execPath, [tsc, "-p", join(work, "tsconfig.json")], { stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
