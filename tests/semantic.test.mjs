import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { isEphemeralTestEnvironment, mergeConfigFiles, resolveConfig } from "../extensions/config.ts";
import { classifyProject, projectSessionKey } from "../extensions/projects.ts";
import { canonicalPath, directorySessionKey, findManualSession, isGeneratedDirectorySessionKey, legacySessionKeysFor } from "../extensions/session.ts";

const projects = [
  { id: "honcho-memory", name: "Honcho", aliases: ["memory plugin"] },
  { id: "api-relays", name: "API Relays", aliases: ["Sub2API"] },
];

test("shared policy overrides local values but keeps device-local connection and paths", () => {
  const merged = mergeConfigFiles(
    {
      apiKey: "local-key",
      baseUrl: "http://127.0.0.1:8000",
      sessions: { "/home/zht/project": "local-project" },
      hosts: {
        pi: {
          contextTokens: 1800,
          searchLimit: 8,
          endpoint: "http://127.0.0.1:8000",
          linkedHosts: ["local-host"],
        },
      },
    },
    {
      hosts: {
        pi: {
          contextTokens: 800,
          searchLimit: 4,
          recallMode: "hybrid",
        },
      },
    },
  );

  assert.equal(merged?.hosts?.pi?.contextTokens, 800);
  assert.equal(merged?.hosts?.pi?.searchLimit, 4);
  assert.equal(merged?.hosts?.pi?.recallMode, "hybrid");
  assert.equal(merged?.hosts?.pi?.endpoint, "http://127.0.0.1:8000");
  assert.deepEqual(merged?.hosts?.pi?.linkedHosts, ["local-host"]);
  assert.deepEqual(merged?.sessions, { "/home/zht/project": "local-project" });
  assert.equal(merged?.apiKey, "local-key");
  assert.equal(merged?.baseUrl, "http://127.0.0.1:8000");
});

test("merges sessionAliases across shared and local configs and resolves unique legacy read keys", () => {
  const merged = mergeConfigFiles(
    {
      sessionAliases: {
        "pi-web-reader": ["haitao_dir_pi-web-reader_local"],
      },
    },
    {
      sessionAliases: {
        "pi-web-reader": ["haitao_dir_pi-web-reader_29023473"],
        "workspace-ops": ["haitao_dir_________76629f58", "haitao_dir_________acfba7d3"],
      },
    },
  );
  assert.deepEqual(merged?.sessionAliases?.["pi-web-reader"], [
    "haitao_dir_pi-web-reader_29023473",
    "haitao_dir_pi-web-reader_local",
  ]);
  const cwd = "/test-only/pi-web-reader";
  assert.deepEqual(
    legacySessionKeysFor("haitao_pi-web-reader", "haitao_pi-web-reader", cwd, {
      peerName: "haitao",
      sessionPeerPrefix: true,
      sessionAliases: merged?.sessionAliases ?? {},
      sessions: { [cwd]: "pi-web-reader" },
      projectWorkspace: false,
    }),
    ["haitao_dir_pi-web-reader_29023473", "haitao_dir_pi-web-reader_local", directorySessionKey(cwd, "haitao", true)],
  );
  assert.deepEqual(
    legacySessionKeysFor("haitao_pi-web-reader", "haitao_pi-web-reader", cwd, {
      peerName: "haitao",
      sessionPeerPrefix: true,
      sessionAliases: merged?.sessionAliases ?? {},
      sessions: { [cwd]: "pi-web-reader" },
      projectWorkspace: true,
    }),
    [],
  );
});

test("subagent process environment forces enabled and saveMessages off in resolved config", async () => {
  const prevChild = process.env.PI_SUBAGENT_CHILD;
  const prevSave = process.env.HONCHO_SAVE_MESSAGES;
  const prevEnabled = process.env.HONCHO_ENABLED;
  process.env.PI_SUBAGENT_CHILD = "1";
  process.env.HONCHO_SAVE_MESSAGES = "true";
  process.env.HONCHO_ENABLED = "true";
  try {
    const config = await resolveConfig();
    assert.equal(config.saveMessages, false);
    assert.equal(config.enabled, false);
  } finally {
    if (prevChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = prevChild;
    if (prevSave === undefined) delete process.env.HONCHO_SAVE_MESSAGES;
    else process.env.HONCHO_SAVE_MESSAGES = prevSave;
    if (prevEnabled === undefined) delete process.env.HONCHO_ENABLED;
    else process.env.HONCHO_ENABLED = prevEnabled;
  }
});

test("ephemeral test directories and test flags force Honcho disabled without affecting real worktrees", async () => {
  const readerLogs = join(homedir(), ".local", "share", "pi-web-reader", "logs", "side-probe-1");
  const readerBuild = join(homedir(), ".local", "share", "pi-web-reader", "build", "run-1");
  for (const cwd of [
    "/tmp/probe-run",
    "/private/tmp/reader-side-ask-preview.Lev2A4a7",
    "/var/folders/xx/yy/T/ping_123",
    tmpdir(),
    readerLogs,
    readerBuild,
    "/Users/zibuyu/Projects/pi-web-reader/.worktrees/side-boundary/.pi/reader-cache-probe-20261124-v4",
    "/Users/zibuyu/Projects/pi-web-reader/.worktrees/side-boundary/.pi-reader-cache-probe-20261124",
  ]) {
    assert.equal(isEphemeralTestEnvironment(cwd, {}, ["node", "pi"]), true, `should disable for ${cwd}`);
  }
  assert.equal(isEphemeralTestEnvironment("/Users/zibuyu/Projects/AI Hub", { NODE_ENV: "test" }, ["node", "pi"]), true);
  assert.equal(isEphemeralTestEnvironment("/Users/zibuyu/Projects/AI Hub", { VITEST: "true" }, ["node", "pi"]), true);
  assert.equal(isEphemeralTestEnvironment("/Users/zibuyu/Projects/AI Hub", { PI_HONCHO_DISABLE: "1" }, ["node", "pi"]), true);
  assert.equal(isEphemeralTestEnvironment("/Users/zibuyu/Projects/AI Hub", {}, ["node", "pi", "--no-session"]), true);

  for (const realCwd of [
    "/Users/zibuyu/Projects/AI Hub",
    "/Users/zibuyu/Projects/AI Hub/.worktrees/session-list-cleanup",
    "/Users/zibuyu/Projects/pi-web-reader",
  ]) {
    assert.equal(isEphemeralTestEnvironment(realCwd, {}, ["node", "pi"]), false, `should stay enabled for ${realCwd}`);
  }

  const prevEnabled = process.env.HONCHO_ENABLED;
  const prevSave = process.env.HONCHO_SAVE_MESSAGES;
  process.env.HONCHO_ENABLED = "true";
  process.env.HONCHO_SAVE_MESSAGES = "true";
  try {
    const cfg = await resolveConfig({ cwd: "/tmp/honcho-ephemeral-resolve-test" });
    assert.equal(cfg.enabled, false);
    assert.equal(cfg.saveMessages, false);
  } finally {
    if (prevEnabled === undefined) delete process.env.HONCHO_ENABLED;
    else process.env.HONCHO_ENABLED = prevEnabled;
    if (prevSave === undefined) delete process.env.HONCHO_SAVE_MESSAGES;
    else process.env.HONCHO_SAVE_MESSAGES = prevSave;
  }
});

test("classifies prompts into stable semantic projects", () => {
  assert.equal(classifyProject("检查 Honcho 插件", projects)?.id, "honcho-memory");
  assert.equal(classifyProject("检查 Sub2API 账号池", projects)?.id, "api-relays");
  assert.equal(classifyProject("普通问题", projects), null);
  assert.equal(projectSessionKey(projects[0], "haitao", true), "haitao_honcho-memory");
  assert.throws(() => projectSessionKey({ id: "global", name: "Global" }, "haitao", false), /Reserved/);
  assert.throws(() => projectSessionKey({ id: "curated_global", name: "Curated" }, "haitao", false), /Reserved/);
});

test("only generated directory sessions require human project enrollment", () => {
  assert.equal(isGeneratedDirectorySessionKey("haitao_dir_AI_Hub_e954acb5", "haitao", true), true);
  assert.equal(isGeneratedDirectorySessionKey("dir________876b3d1d", "haitao", true), true);
  assert.equal(isGeneratedDirectorySessionKey("haitao_ai-hub", "haitao", true), false);
  assert.equal(isGeneratedDirectorySessionKey("haitao_dir_AI_Hub_e954acb5", "other", true), false);
});

test("symlink aliases share manual mappings and directory session keys", async t => {
  const root = await mkdtemp(join(tmpdir(), "honcho-path-"));
  const physical = join(root, "physical-project");
  const alias = join(root, "alias-project");
  await mkdir(physical);
  await symlink(physical, alias, "dir");
  t.after(() => rm(root, { recursive: true, force: true }));

  assert.equal(canonicalPath(alias), canonicalPath(physical));
  assert.equal(findManualSession(alias, { [physical]: "workspace-ops" }), "workspace-ops");
  assert.equal(findManualSession(physical, { [alias]: "workspace-ops" }), "workspace-ops");
  assert.equal(directorySessionKey(alias, "haitao", true), directorySessionKey(physical, "haitao", true));
  const legacyKeys = legacySessionKeysFor("haitao_workspace-ops", "haitao_workspace-ops", alias, {
    peerName: "haitao",
    sessionPeerPrefix: true,
    sessions: { [alias]: "workspace-ops" },
    projectWorkspace: false,
  });
  assert.equal(legacyKeys[0], directorySessionKey(alias, "haitao", true));
  assert.equal(legacyKeys.length, 2);
  assert.notEqual(legacyKeys[0], legacyKeys[1]);
});
