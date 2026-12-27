// GoClaw port: erases what an ordinary session deletion keeps on disk.
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
} from "../../infra/kysely-sync.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import {
  getSessionKysely,
  resolveSqliteStoreScope,
  resolveSqliteTranscriptArchiveDirectory,
  runExclusiveSqliteSessionWrite,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";

/** Databases of older bots may not have the archive table yet. */
function hasTranscriptArchives(database: DatabaseSync): boolean {
  return Boolean(
    executeSqliteQueryTakeFirstSync(
      database,
      getSessionKysely(database)
        .selectFrom("sqlite_schema")
        .select("name")
        .where("type", "=", "table")
        .where("name", "=", "session_transcript_archives"),
    ),
  );
}

/**
 * Removes the pre-SQLite JSONL files of these sessions: the ones still beside the store
 * and the originals that the import kept in session-sqlite-import-archive. Also covers the
 * ids the session had before a rollover. Runs before the entry is deleted, because
 * afterwards nothing links those files to the session.
 */
export function removeLegacySessionTranscriptFiles(params: {
  agentId?: string;
  sessionId: string | undefined;
  sessionKeys: readonly string[];
  storePath: string;
}): void {
  const scope = resolveSqliteStoreScope(params.storePath, { agentId: params.agentId });
  const database = openOpenClawAgentDatabase(toDatabaseOptions(scope));
  const db = getSessionKysely(database.db);
  const sessionKeys = [...new Set(params.sessionKeys)];
  const known = [
    params.sessionId,
    ...(hasTranscriptArchives(database.db)
      ? (["session_windows", "session_transcript_archives"] as const)
      : (["session_windows"] as const)
    ).flatMap((table) =>
      executeSqliteQuerySync(
        database.db,
        db.selectFrom(table).select("session_id").where("session_key", "in", sessionKeys),
      ).rows.map((row) => row.session_id),
    ),
  ];
  // Short or odd ids could match the files of another session.
  const ids = [...new Set(known)].filter((id): id is string => /^[\w-]{8,}$/.test(id ?? ""));
  if (ids.length === 0) {
    return;
  }
  const owned = new RegExp(`(?:^|\\.)(?:${ids.join("|")})(?:\\.|-topic-)`);
  const sessionsDir = path.dirname(path.resolve(params.storePath));
  for (const directory of [
    sessionsDir,
    path.join(path.dirname(sessionsDir), "session-sqlite-import-archive"),
  ]) {
    if (!fs.existsSync(directory)) {
      continue;
    }
    for (const file of fs.readdirSync(directory, { withFileTypes: true })) {
      if (file.isFile() && owned.test(file.name)) {
        fs.rmSync(path.join(directory, file.name), { force: true });
      }
    }
  }
}

/**
 * Removes every archived transcript (file and canonical row) owned by these session
 * keys, then the deleted text left in the full-text index and in the WAL. Works for
 * sessions that no longer exist, so earlier deletions can be completed and a failed
 * purge can be retried. Throws when anything could not be removed.
 */
export async function purgeSessionTranscriptArchives(params: {
  agentId?: string;
  sessionKeys: readonly string[];
  storePath: string;
}): Promise<number> {
  const scope = resolveSqliteStoreScope(params.storePath, { agentId: params.agentId });
  const databaseOptions = toDatabaseOptions(scope);
  const sessionKeys = [...new Set(params.sessionKeys)];
  return await runExclusiveSqliteSessionWrite(scope, async () => {
    const database = openOpenClawAgentDatabase(databaseOptions);
    const db = getSessionKysely(database.db);
    const archives =
      hasTranscriptArchives(database.db) && sessionKeys.length > 0
        ? executeSqliteQuerySync(
            database.db,
            db
              .selectFrom("session_transcript_archives")
              .select(["archive_name", "generation", "session_id"])
              .where("session_key", "in", sessionKeys),
          ).rows
        : [];
    const directory = path.resolve(resolveSqliteTranscriptArchiveDirectory(scope));
    for (const archive of archives) {
      const archivePath = path.resolve(directory, archive.archive_name);
      if (
        path.dirname(archivePath) !== directory ||
        path.basename(archivePath) !== archive.archive_name
      ) {
        throw new Error(`Invalid canonical session archive name for ${archive.session_id}`);
      }
      // The row is the recovery copy: it goes only after its file is gone.
      fs.rmSync(archivePath, { force: true });
    }
    runOpenClawAgentWriteTransaction((transactionDb) => {
      const transactionKysely = getSessionKysely(transactionDb.db);
      for (const archive of archives) {
        executeSqliteQuerySync(
          transactionDb.db,
          transactionKysely
            .deleteFrom("session_transcript_archives")
            .where("session_id", "=", archive.session_id)
            .where("generation", "=", archive.generation),
        );
      }
      // FTS5 keeps deleted terms in old segments until they are merged.
      // sqlite-allow-raw -- FTS5 command.
      transactionDb.db.exec(
        "INSERT INTO session_transcript_fts(session_transcript_fts) VALUES('optimize');",
      );
    }, databaseOptions);
    // secure_delete zeroes the freed pages; the WAL still holds their previous content.
    const checkpoint = database.db.prepare("PRAGMA wal_checkpoint(TRUNCATE);").get() as // sqlite-allow-raw -- Checkpoint pragma.
      | { busy?: unknown }
      | undefined;
    if (Number(checkpoint?.busy ?? 0) !== 0) {
      throw new Error("Deleted session text is still in the SQLite WAL; retry the deletion.");
    }
    return archives.length;
  });
}
