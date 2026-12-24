// GoClaw port: a deleted agent whose files were kept must not stop the gateway from starting.
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  beginAgentDeletionJournal,
  completeAgentDeletionJournal,
} from "../state/agent-deletion-journal.js";
import { closeOpenClawAgentDatabasesForTest } from "../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { runStartupSessionMigration } from "./server-startup-session-migration.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

afterEach(() => {
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
});

it("starts with the kept files of a deleted agent and still maintains the others", async () => {
  const stateDir = path.join(tempDirs.make("openclaw-deleted-agent-startup-"), "state");
  const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
  const cfg: OpenClawConfig = { agents: { list: [{ id: "main", default: true }] } };
  const agentDirs = (id: string) => ({
    agentDir: path.join(stateDir, "agents", id, "agent"),
    sessionsDir: path.join(stateDir, "agents", id, "sessions"),
    workspaceDir: path.join(stateDir, `workspace-${id}`),
  });
  for (const agentId of ["main", "ventas"]) {
    await replaceSessionEntry(
      {
        agentId,
        env,
        sessionKey: `agent:${agentId}:chat`,
        storePath: path.join(agentDirs(agentId).sessionsDir, "sessions.json"),
      },
      { sessionId: `session-${agentId}`, updatedAt: 1 },
    );
  }
  closeOpenClawAgentDatabasesForTest();
  beginAgentDeletionJournal(
    { agentId: "ventas", operationId: "op-1", deleteFiles: false, ...agentDirs("ventas") },
    { env },
  );
  completeAgentDeletionJournal("ventas", "op-1", { env });

  const reconcile = vi.fn(async () => ({ reconciledSessions: 0 }));
  await runStartupSessionMigration({
    cfg,
    env,
    log: { info: vi.fn(), warn: vi.fn() },
    deps: { reconcileSessionTranscriptIndexes: reconcile as never },
  });

  expect(
    reconcile.mock.calls.map(([database]: unknown[]) => (database as { agentId: string }).agentId),
  ).toEqual(["main"]);
  await expect(
    runStartupSessionMigration({ cfg, env, log: { info: vi.fn(), warn: vi.fn() } }),
  ).resolves.toBeUndefined();
});
