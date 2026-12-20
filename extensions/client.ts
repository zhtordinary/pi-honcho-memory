import type { Honcho as HonchoClient, Peer, Session } from "@honcho-ai/sdk";
import { Honcho } from "./dependencies.js";
import type { HonchoConfig } from "./config.js";
import { readConfigFile } from "./config.js";
import { deriveSessionKey } from "./session.js";

export interface LinkedHostHandle {
  name: string;
  honcho: HonchoClient;
  userPeer: Peer;
  aiPeer: Peer;
}

export interface HonchoHandles {
  honcho: HonchoClient;
  userPeer: Peer;
  aiPeer: Peer;
  session: Session | null;
  sessionKey: string;
  baseSessionKey: string;
  cwd?: string;
  config: HonchoConfig;
  linked: LinkedHostHandle[];
}

const sessionPromises = new WeakMap<HonchoHandles, { key: string; promise: Promise<Session> }>();

const initSession = async (handles: HonchoHandles, key: string): Promise<Session> => {
  const initialKey = handles.sessionKey;
  const session = await handles.honcho.session(key);
  await session.addPeers([
    [handles.userPeer, { observeMe: handles.config.observeMe, observeOthers: handles.config.observeOthers }],
    [handles.aiPeer, { observeMe: handles.config.aiObserveMe, observeOthers: handles.config.aiObserveOthers }],
  ]);
  // A session switch may complete while the network call is in flight. A late
  // result may be returned to its caller, but it must not overwrite the active key.
  if (handles.sessionKey === initialKey) {
    handles.sessionKey = key;
    handles.session = session;
  }
  return session;
};

export const setActiveSessionKey = (handles: HonchoHandles, key: string): void => {
  if (handles.sessionKey === key) return;
  handles.sessionKey = key;
  handles.session = null;
};

export const selectSession = async (handles: HonchoHandles, key: string): Promise<Session> => {
  let targetKey = key;
  while (true) {
    if (handles.session && handles.sessionKey === targetKey) return handles.session;
    const pending = sessionPromises.get(handles);
    const promise = pending?.key === targetKey
      ? pending.promise
      : initSession(handles, targetKey).finally(() => {
        if (sessionPromises.get(handles)?.promise === promise) sessionPromises.delete(handles);
      });
    if (!pending || pending.key !== targetKey) sessionPromises.set(handles, { key: targetKey, promise });
    const session = await promise;
    if (handles.sessionKey === targetKey) return session;
    // The requested session became stale while it was being initialized. Follow
    // the active key instead of returning a session that would write elsewhere.
    targetKey = handles.sessionKey;
  }
};

export const ensureSession = async (handles: HonchoHandles): Promise<Session> =>
  selectSession(handles, handles.sessionKey);

export const bootstrap = async (config: HonchoConfig, cwd: string): Promise<HonchoHandles> => {
  const honcho = new Honcho({
    apiKey: config.apiKey,
    baseURL: config.baseURL,
    workspaceId: config.workspace,
    environment: config.environment,
    maxRetries: 0,
  });
  const sessionKey = await deriveSessionKey(cwd, config.sessionStrategy, config);
  const [userPeer, aiPeer] = await Promise.all([
    honcho.peer(config.peerName),
    honcho.peer(config.aiPeer),
  ]);

  // Bootstrap linked host clients (read-only cross-workspace access)
  const linked: LinkedHostHandle[] = [];
  if (config.linkedHosts.length > 0) {
    const file = await readConfigFile();
    const allHosts = file?.hosts ?? {};
    const settled = await Promise.allSettled(
      config.linkedHosts.map(async (hostName): Promise<LinkedHostHandle | null> => {
        const hc = allHosts[hostName];
        if (!hc?.workspace || !hc?.aiPeer) return null;
        const h = new Honcho({
          apiKey: config.apiKey,
          baseURL: config.baseURL,
          workspaceId: hc.workspace,
          environment: config.environment,
          maxRetries: 0,
        });
        const [up, ap] = await Promise.all([h.peer(config.peerName), h.peer(hc.aiPeer)]);
        return { name: hostName, honcho: h, userPeer: up, aiPeer: ap };
      }),
    );
    for (const result of settled) {
      if (result.status === "fulfilled" && result.value) linked.push(result.value);
      else if (result.status === "rejected" && config.logging) {
        console.error("[honcho-memory] linked host bootstrap failed:", result.reason);
      }
    }
  }

  return {
    honcho,
    userPeer,
    aiPeer,
    session: null,
    sessionKey,
    baseSessionKey: sessionKey,
    cwd,
    config,
    linked,
  };
};
