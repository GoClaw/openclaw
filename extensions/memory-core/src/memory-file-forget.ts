// GoClaw port: erases the derived copies of a memory file the operator rewrote or cleared.
import fs from "node:fs";
import { resolveAgentWorkspaceDir } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import { loadSqliteVecExtension } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import {
  listAgentIds,
  type MemoryPluginRuntime,
} from "openclaw/plugin-sdk/memory-core-host-runtime-core";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  resolveOpenClawAgentSqlitePath,
  runSqliteImmediateTransactionSync,
  tableExists,
} from "openclaw/plugin-sdk/sqlite-runtime";
import {
  clearMemoryCoreWorkspaceNamespace,
  deleteMemoryCoreWorkspaceEntry,
  DREAMING_MEMORY_BACKUP_NAMESPACE,
  memoryCoreWorkspaceStateKey,
  readMemoryCoreWorkspaceEntries,
  SHORT_TERM_RECALL_NAMESPACE,
} from "./dreaming-state.js";
import { withMemoryWorkspaceLock } from "./memory-workspace-lock.js";
import { closeMemoryDatabase, openMemoryDatabaseAtPath } from "./memory/manager-db.js";
import type { ShortTermRecallEntry } from "./short-term-promotion-types.js";
import { normalizeMemoryPath } from "./short-term-promotion-utils.js";

type ForgetWorkspaceMemoryFile = NonNullable<MemoryPluginRuntime["forgetWorkspaceMemoryFile"]>;

type MemoryIndexDatabase = {
  memory_index_sources: { path: string; source: string };
  memory_index_chunks: { id: string; path: string; source: string; hash: string };
  memory_index_chunks_fts: { path: string; source: string };
  memory_index_chunks_vec: { id: string };
  memory_embedding_cache: { hash: string };
  memory_index_state: { id: number; revision: number };
};

async function forgetIndexedFile(agentId: string, relativePath: string): Promise<void> {
  const databasePath = resolveOpenClawAgentSqlitePath({ agentId });
  if (!fs.existsSync(databasePath)) {
    return;
  }
  const db = openMemoryDatabaseAtPath(databasePath, true, agentId);
  try {
    const kysely = getNodeSqliteKysely<MemoryIndexDatabase>(db);
    const chunks = executeSqliteQuerySync(
      db,
      kysely
        .selectFrom("memory_index_chunks")
        .select(["id", "hash"])
        .where("path", "=", relativePath)
        .where("source", "=", "memory"),
    ).rows;
    const hasVectors = chunks.length > 0 && tableExists(db, "memory_index_chunks_vec");
    if (hasVectors) {
      const loaded = await loadSqliteVecExtension({ db });
      if (!loaded.ok) {
        throw new Error(`cannot clear the memory vector index: ${loaded.error ?? "load failed"}`);
      }
    }
    runSqliteImmediateTransactionSync(db, () => {
      for (const { id, hash } of chunks) {
        if (hasVectors) {
          executeSqliteQuerySync(
            db,
            kysely.deleteFrom("memory_index_chunks_vec").where("id", "=", id),
          );
        }
        executeSqliteQuerySync(
          db,
          kysely.deleteFrom("memory_embedding_cache").where("hash", "=", hash),
        );
      }
      if (tableExists(db, "memory_index_chunks_fts")) {
        executeSqliteQuerySync(
          db,
          kysely
            .deleteFrom("memory_index_chunks_fts")
            .where("path", "=", relativePath)
            .where("source", "=", "memory"),
        );
        // FTS5 keeps deleted terms in old segments until they are merged.
        db.exec("INSERT INTO memory_index_chunks_fts(memory_index_chunks_fts) VALUES('optimize');"); // sqlite-allow-raw -- FTS5 command.
      }
      executeSqliteQuerySync(
        db,
        kysely
          .deleteFrom("memory_index_chunks")
          .where("path", "=", relativePath)
          .where("source", "=", "memory"),
      );
      executeSqliteQuerySync(
        db,
        kysely
          .deleteFrom("memory_index_sources")
          .where("path", "=", relativePath)
          .where("source", "=", "memory"),
      );
      // Rejects a shadow reindex that read the previous content and has not published yet.
      executeSqliteQuerySync(
        db,
        kysely
          .updateTable("memory_index_state")
          .set((expression) => ({ revision: expression("revision", "+", 1) }))
          .where("id", "=", 1),
      );
    });
    // secure_delete zeroes the freed pages; the WAL still holds their previous content.
    const checkpoint = db.prepare("PRAGMA wal_checkpoint(TRUNCATE);").get() as // sqlite-allow-raw -- Checkpoint pragma.
      | { busy?: unknown }
      | undefined;
    if (Number(checkpoint?.busy ?? 0) !== 0) {
      throw new Error("the previous memory text is still in the SQLite WAL; retry");
    }
  } finally {
    closeMemoryDatabase(db);
  }
}

/**
 * Call after the file has its new content. Index writers compare the file with what they
 * read while holding the same lock, so none can bring the previous text back afterwards.
 * Safe to repeat; throws when any copy could not be removed.
 */
export const forgetWorkspaceMemoryFile: ForgetWorkspaceMemoryFile = async (params) => {
  const relativePath = normalizeMemoryPath(params.relativePath);
  await withMemoryWorkspaceLock(params.workspaceDir, async () => {
    const recalls = await readMemoryCoreWorkspaceEntries<ShortTermRecallEntry>({
      namespace: SHORT_TERM_RECALL_NAMESPACE,
      workspaceDir: params.workspaceDir,
    });
    for (const { key, value } of recalls) {
      if (normalizeMemoryPath(value.path) === relativePath) {
        await deleteMemoryCoreWorkspaceEntry({
          namespace: SHORT_TERM_RECALL_NAMESPACE,
          workspaceDir: params.workspaceDir,
          key,
        });
      }
    }
    if (params.cleared && relativePath === "MEMORY.md") {
      await clearMemoryCoreWorkspaceNamespace({
        namespace: DREAMING_MEMORY_BACKUP_NAMESPACE,
        workspaceDir: params.workspaceDir,
      });
    }
    // Agents that share the workspace index the same file in their own database.
    const workspaceKey = memoryCoreWorkspaceStateKey(params.workspaceDir);
    const agentIds = new Set([
      params.agentId,
      ...listAgentIds(params.cfg).filter(
        (agentId) =>
          memoryCoreWorkspaceStateKey(resolveAgentWorkspaceDir(params.cfg, agentId)) ===
          workspaceKey,
      ),
    ]);
    for (const agentId of agentIds) {
      await forgetIndexedFile(agentId, relativePath);
    }
  });
};
