import fs from "node:fs/promises";
import type { BigIntOption, CreateFS, CreateStats, FileId } from "tar";

const VOLATILE_BACKUP_SYNTHETIC_STAT: CreateStats = {
  isDirectory: () => false,
  isFile: () => false,
  isSymbolicLink: () => false,
  dev: 0,
  ino: 0,
  nlink: 1,
  mode: 0,
  uid: 0,
  gid: 0,
  size: 0,
  mtime: new Date(0),
  atime: new Date(0),
  ctime: new Date(0),
};

/**
 * The file system that node-tar uses to create backup archives.
 * Volatile paths get a synthetic stat before lstat, so they can disappear
 * during a live backup and the filter still skips them.
 */
export function createBackupTarFs(isVolatilePath?: (sourcePath: string) => boolean): CreateFS {
  function lstat(sourcePath: string): Promise<CreateStats>;
  function lstat(sourcePath: string, options: BigIntOption): Promise<FileId>;
  async function lstat(sourcePath: string, options?: BigIntOption): Promise<CreateStats | FileId> {
    if (options) {
      return await fs.lstat(sourcePath, options);
    }
    if (isVolatilePath?.(sourcePath)) {
      return VOLATILE_BACKUP_SYNTHETIC_STAT;
    }
    const stat = await fs.lstat(sourcePath);
    // node-tar emits a hardlink entry for the second path of a file with more
    // than one link. Reporting one link keeps every backup entry independently
    // restorable.
    stat.nlink = 1;
    return stat;
  }
  return {
    open: (sourcePath, flags, mode) => fs.open(sourcePath, flags, mode),
    lstat,
    stat: fs.stat,
    readdir: (sourcePath) => fs.readdir(sourcePath),
    readlink: (sourcePath) => fs.readlink(sourcePath),
  };
}
