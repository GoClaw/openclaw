// GoClaw port: sessions.delete { purge: true } leaves no text of the conversation on disk.
import fs from "node:fs";
import path from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { afterEach, expect, test } from "vitest";
import { loadSessionEntry } from "../config/sessions/session-accessor.js";
import { replaceTranscriptEvents } from "../config/sessions/session-accessor.sqlite-transcript-write.js";
import { closeOpenClawAgentDatabasesForTest } from "../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { writeSessionStore } from "./test-helpers.js";
import {
  directSessionReq,
  sessionStoreEntry,
  setupGatewaySessionsHandlerTestHarness,
} from "./test/server-sessions.test-helpers.js";

const { createSessionStoreDir } = setupGatewaySessionsHandlerTestHarness();

afterEach(() => {
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
});

function filesContaining(root: string, text: string): string[] {
  return fs
    .readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => {
      const bytes = fs.readFileSync(file);
      return (file.endsWith(".zst") ? zstdDecompressSync(bytes) : bytes).includes(text);
    });
}

async function seed(sessionKey: string, sessionId: string, text: string) {
  const { storePath } = await createSessionStoreDir();
  await writeSessionStore({ entries: { [sessionKey]: sessionStoreEntry(sessionId) } });
  await replaceTranscriptEvents({ sessionKey, sessionId, storePath }, [
    { type: "session", id: sessionId, content: text },
  ]);
  return { root: path.dirname(storePath), storePath };
}

test("purge erases the transcript without leaving an archive", async () => {
  const sessionKey = "agent:main:webchat-purge";
  const { root, storePath } = await seed(sessionKey, "sess-purge", "purgemark-one");
  expect(filesContaining(root, "purgemark-one")).not.toEqual([]);

  const deleted = await directSessionReq("sessions.delete", { key: sessionKey, purge: true });

  expect(deleted).toMatchObject({
    ok: true,
    payload: { deleted: true, archived: [], purged: true },
  });
  expect(loadSessionEntry({ sessionKey, storePath })).toBeUndefined();
  expect(filesContaining(root, "purgemark-one")).toEqual([]);
});

test("purge erases the archive left by an earlier deletion of the same key", async () => {
  const sessionKey = "agent:main:webchat-archived";
  const { root } = await seed(sessionKey, "sess-archived", "purgemark-two");
  const archived = await directSessionReq<{ archived: string[] }>("sessions.delete", {
    key: sessionKey,
  });
  expect(archived.payload?.archived).toHaveLength(1);
  expect(filesContaining(root, "purgemark-two")).not.toEqual([]);

  const purged = await directSessionReq("sessions.delete", { key: sessionKey, purge: true });

  expect(purged).toMatchObject({ ok: true, payload: { deleted: false, purged: true } });
  expect(filesContaining(root, "purgemark-two")).toEqual([]);
});

test("the main session can only be deleted by purging it", async () => {
  const { root } = await seed("agent:main:main", "sess-main", "purgemark-main");

  const refused = await directSessionReq("sessions.delete", { key: "agent:main:main" });
  expect(refused).toMatchObject({ ok: false });
  expect(filesContaining(root, "purgemark-main")).not.toEqual([]);

  const purged = await directSessionReq("sessions.delete", { key: "agent:main:main", purge: true });
  expect(purged).toMatchObject({ ok: true, payload: { purged: true } });
  expect(filesContaining(root, "purgemark-main")).toEqual([]);
});

test("purge erases the pre-SQLite files of that session and no other", async () => {
  const sessionKey = "agent:main:webchat-legacy";
  const { root, storePath } = await seed(sessionKey, "sess-legacy", "purgemark-db");
  const sessionsDir = path.dirname(storePath);
  const importDir = path.join(path.dirname(sessionsDir), "session-sqlite-import-archive");
  fs.mkdirSync(importDir, { recursive: true });
  const own = [
    path.join(sessionsDir, "sess-legacy.jsonl"),
    path.join(importDir, "agent_main_webchat-legacy.sess-legacy.jsonl.imported-1"),
  ];
  const other = path.join(importDir, "agent_main_other.sess-legacy-2.jsonl.imported-1");
  for (const file of [...own, other]) {
    fs.writeFileSync(file, "purgemark-legacy");
  }

  const purged = await directSessionReq("sessions.delete", { key: sessionKey, purge: true });

  expect(purged).toMatchObject({ ok: true, payload: { deleted: true, purged: true } });
  expect(own.filter((file) => fs.existsSync(file))).toEqual([]);
  expect(fs.existsSync(other)).toBe(true);
  expect(filesContaining(root, "purgemark-db")).toEqual([]);
  fs.rmSync(importDir, { recursive: true });
});
