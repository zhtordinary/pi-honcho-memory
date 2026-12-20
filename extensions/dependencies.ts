import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";

const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
// Resolve from the package's own node_modules first (the published-install path),
// then fall back to the shared agent npm tree (the local shared-mode path).
// This keeps the SDK a private dependency of this package, never a separate Pi package.
const requireLocal = createRequire(import.meta.url);
const requireFromAgent = createRequire(join(agentDir, "npm", "package.json"));
const resolveSdk = (): typeof import("@honcho-ai/sdk") => {
  try {
    return requireLocal("@honcho-ai/sdk");
  } catch {
    return requireFromAgent("@honcho-ai/sdk");
  }
};

export const { Honcho } = resolveSdk() as typeof import("@honcho-ai/sdk");
export const { Type } = requireFromAgent("@sinclair/typebox") as typeof import("@sinclair/typebox");
