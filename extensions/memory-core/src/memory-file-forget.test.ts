// GoClaw port: a cleared memory file leaves no derived copy that search or disk can return.
import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import {
  loadSqliteVecExtension,
  MEMORY_INDEX_FTS_TABLE,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import {
  openOpenClawAgentDatabase,
  resolveOpenClawAgentSqlitePath,
} from "openclaw/plugin-sdk/sqlite-runtime";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DREAMING_MEMORY_BACKUP_NAMESPACE,
  readMemoryCoreWorkspaceEntries,
  SHORT_TERM_RECALL_NAMESPACE,
  writeMemoryCoreWorkspaceEntries,
} from "./dreaming-state.js";
import { forgetWorkspaceMemoryFile } from "./memory-file-forget.js";
import {
  closeMemoryForgetFixture,
  createMemoryForgetFixture,
} from "./memory-forget.test-helpers.js";
import { closeMemoryDatabase, openMemoryDatabaseAtPath } from "./memory/manager-db.js";

const DAILY = "memory/2026-12-24.md";
const SECRET = "zanahoriaprivada";
const KEPT = "calabazaconservada";

describe("forgetWorkspaceMemoryFile", () => {
  let stateDir: string;
  let workspaceDir: string;
  let cfg: OpenClawConfig;

  beforeEach(async () => {
    stateDir = tempDirs.make("openclaw-memory-file-forget-");
    ({ workspaceDir, cfg } = await createMemoryForgetFixture(stateDir));
  });

  const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
    afterEach(() => {
      closeMemoryForgetFixture();
      cleanup();
    }),
  );

  async function seedIndex(agentId: string, files: Record<string, string>): Promise<void> {
    openOpenClawAgentDatabase({ agentId });
    const db = openMemoryDatabaseAtPath(resolveOpenClawAgentSqlitePath({ agentId }), true, agentId);
    try {
      expect((await loadSqliteVecExtension({ db })).ok).toBe(true);
      db.exec(
        `CREATE VIRTUAL TABLE IF NOT EXISTS ${MEMORY_INDEX_FTS_TABLE} USING fts5(
           text, id UNINDEXED, path UNINDEXED, source UNINDEXED, model UNINDEXED,
           start_line UNINDEXED, end_line UNINDEXED);
         CREATE VIRTUAL TABLE IF NOT EXISTS memory_index_chunks_vec USING vec0(
           id TEXT PRIMARY KEY, embedding FLOAT[2]);`,
      );
      for (const [file, text] of Object.entries(files)) {
        db.prepare(
          "INSERT INTO memory_index_sources (path, source, hash, mtime, size) VALUES (?, 'memory', ?, 1, 1)",
        ).run(file, `hash-${file}`);
        db.prepare(
          `INSERT INTO memory_index_chunks
             (id, path, source, start_line, end_line, hash, model, text, embedding, updated_at)
           VALUES (?, ?, 'memory', 1, 1, ?, 'm', ?, '[1,0]', 1)`,
        ).run(`id-${file}`, file, `hash-${file}`, text);
        db.prepare(
          `INSERT INTO ${MEMORY_INDEX_FTS_TABLE} VALUES (?, ?, ?, 'memory', 'm', 1, 1)`,
        ).run(text, `id-${file}`, file);
        db.prepare("INSERT INTO memory_index_chunks_vec (id, embedding) VALUES (?, ?)").run(
          `id-${file}`,
          Buffer.from(new Float32Array([1, 0]).buffer),
        );
        db.prepare(
          `INSERT INTO memory_embedding_cache
             (provider, model, provider_key, hash, embedding, updated_at)
           VALUES ('p', 'm', 'k', ?, '[1,0]', 1)`,
        ).run(`hash-${file}`);
      }
    } finally {
      closeMemoryDatabase(db);
    }
  }

  async function indexedPaths(agentId: string) {
    const db = openMemoryDatabaseAtPath(resolveOpenClawAgentSqlitePath({ agentId }), true, agentId);
    try {
      await loadSqliteVecExtension({ db });
      const column = (sql: string) =>
        db
          .prepare(sql)
          .all()
          .map((row) => Object.values(row)[0]);
      return {
        sources: column("SELECT path FROM memory_index_sources ORDER BY path"),
        chunks: column("SELECT path FROM memory_index_chunks ORDER BY path"),
        fts: column(`SELECT path FROM ${MEMORY_INDEX_FTS_TABLE} ORDER BY path`),
        vectors: column("SELECT id FROM memory_index_chunks_vec ORDER BY id"),
        cache: column("SELECT hash FROM memory_embedding_cache ORDER BY hash"),
        revision: column("SELECT revision FROM memory_index_state")[0],
      };
    } finally {
      closeMemoryDatabase(db);
    }
  }

  async function filesWith(text: string): Promise<string[]> {
    const entries = await fs.readdir(stateDir, { recursive: true, withFileTypes: true });
    const found: string[] = [];
    for (const entry of entries) {
      if (entry.isFile()) {
        const file = path.join(entry.parentPath, entry.name);
        if ((await fs.readFile(file)).includes(text)) {
          found.push(path.relative(stateDir, file));
        }
      }
    }
    return found;
  }

  function recall(key: string, file: string, snippet: string) {
    return { key, value: { key, path: file, startLine: 1, endLine: 1, source: "memory", snippet } };
  }

  it("erases the index rows of the cleared file only, from disk too", async () => {
    await seedIndex("main", { [DAILY]: SECRET, "MEMORY.md": KEPT });
    expect(await filesWith(SECRET)).not.toEqual([]);

    await forgetWorkspaceMemoryFile({
      cfg,
      agentId: "main",
      workspaceDir,
      relativePath: DAILY,
      cleared: true,
    });

    expect(await indexedPaths("main")).toMatchObject({
      sources: ["MEMORY.md"],
      chunks: ["MEMORY.md"],
      fts: ["MEMORY.md"],
      vectors: ["id-MEMORY.md"],
      cache: ["hash-MEMORY.md"],
    });
    expect(await filesWith(SECRET)).toEqual([]);
    expect(await filesWith(KEPT)).not.toEqual([]);
  });

  it("rejects pending shadow reindexes even when the file was not indexed", async () => {
    await seedIndex("main", { "MEMORY.md": KEPT });
    const before = Number((await indexedPaths("main")).revision);
    await forgetWorkspaceMemoryFile({
      cfg,
      agentId: "main",
      workspaceDir,
      relativePath: DAILY,
      cleared: true,
    });
    expect(Number((await indexedPaths("main")).revision)).toBeGreaterThan(before);
  });

  it("erases recall snippets of the file and keeps the others", async () => {
    await writeMemoryCoreWorkspaceEntries({
      namespace: SHORT_TERM_RECALL_NAMESPACE,
      workspaceDir,
      entries: [recall("a", DAILY, SECRET), recall("b", "memory/2026-12-25.md", KEPT)],
    });
    await forgetWorkspaceMemoryFile({
      cfg,
      agentId: "main",
      workspaceDir,
      relativePath: `./${DAILY}`,
      cleared: true,
    });
    const left = await readMemoryCoreWorkspaceEntries({
      namespace: SHORT_TERM_RECALL_NAMESPACE,
      workspaceDir,
    });
    expect(left.map((entry) => entry.key)).toEqual(["b"]);
  });

  it.each([
    { cleared: true, relativePath: "MEMORY.md", left: 0 },
    { cleared: false, relativePath: "MEMORY.md", left: 1 },
    { cleared: true, relativePath: DAILY, left: 1 },
  ])(
    "keeps $left MEMORY.md backups when $relativePath is written (cleared: $cleared)",
    async ({ cleared, relativePath, left }) => {
      await writeMemoryCoreWorkspaceEntries({
        namespace: DREAMING_MEMORY_BACKUP_NAMESPACE,
        workspaceDir,
        entries: [{ key: "k", value: { createdAt: "x", content: SECRET, contentHash: "h" } }],
      });
      await forgetWorkspaceMemoryFile({
        cfg,
        agentId: "main",
        workspaceDir,
        relativePath,
        cleared,
      });
      expect(
        await readMemoryCoreWorkspaceEntries({
          namespace: DREAMING_MEMORY_BACKUP_NAMESPACE,
          workspaceDir,
        }),
      ).toHaveLength(left);
    },
  );

  it("also clears the index of an agent that shares the workspace", async () => {
    const shared: OpenClawConfig = {
      agents: {
        defaults: { workspace: workspaceDir },
        list: [
          { id: "main", default: true },
          { id: "ventas", workspace: workspaceDir },
          { id: "aparte", workspace: path.join(stateDir, "otra") },
        ],
      },
    };
    for (const agentId of ["main", "ventas", "aparte"]) {
      await seedIndex(agentId, { [DAILY]: SECRET });
    }
    await forgetWorkspaceMemoryFile({
      cfg: shared,
      agentId: "main",
      workspaceDir,
      relativePath: DAILY,
      cleared: true,
    });
    expect((await indexedPaths("main")).chunks).toEqual([]);
    expect((await indexedPaths("ventas")).chunks).toEqual([]);
    expect((await indexedPaths("aparte")).chunks).toEqual([DAILY]);
  });
});
