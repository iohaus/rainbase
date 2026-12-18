import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { Err, MakeError, Ok, type ProcessIncarnationId, type Result } from "../state/index.ts";

interface HostLockRecord {
  readonly pid: number;
  readonly processIncarnation: string;
  readonly acquiredAtUtc: string;
}

function IsProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    const code = (error as { code?: string }).code;
    return code === "EPERM";
  }
}

export class DataDirLock {
  readonly lockPath: string;
  private released = false;

  private constructor(lockPath: string) {
    this.lockPath = lockPath;
  }

  static Acquire(dataDir: string, processIncarnation: ProcessIncarnationId): Result<DataDirLock> {
    const resolvedDir = resolve(dataDir);
    mkdirSync(resolvedDir, { recursive: true });
    const lockPath = join(resolvedDir, "host.lock");

    const tryAcquire = (): Result<DataDirLock> => {
      let fd: number | undefined;
      try {
        fd = openSync(lockPath, "wx", 0o600);
        const record: HostLockRecord = {
          pid: process.pid,
          processIncarnation,
          acquiredAtUtc: new Date().toISOString(),
        };
        writeSync(fd, JSON.stringify(record));
        closeSync(fd);
        fd = undefined;
        return Ok(new DataDirLock(lockPath));
      } catch (error: unknown) {
        if (fd !== undefined) {
          closeSync(fd);
        }
        const code = (error as { code?: string }).code;
        if (code !== "EEXIST") {
          return Err(
            MakeError("persistence_failure", "HOST_LOCK_IO_ERROR", "Failed to acquire host data directory lock", {
              lockPath,
              code: code ?? "unknown",
            }),
          );
        }
        return Err(
          MakeError("domain_outcome", "HOST_LOCK_HELD", "Another Rainbase host holds this data directory", {
            lockPath,
          }),
        );
      }
    };

    const first = tryAcquire();
    if (first.ok) {
      return first;
    }
    if (first.error.code !== "HOST_LOCK_HELD") {
      return first;
    }

    try {
      const raw = readFileSync(lockPath, "utf8");
      const existing = JSON.parse(raw) as Partial<HostLockRecord>;
      if (typeof existing.pid === "number" && IsProcessAlive(existing.pid)) {
        return Err(
          MakeError("domain_outcome", "HOST_LOCK_HELD", `Data directory is locked by live host PID ${String(existing.pid)}`, {
            lockPath,
            holderPid: existing.pid,
            holderIncarnation: existing.processIncarnation ?? "unknown",
          }),
        );
      }
      if (existsSync(lockPath)) {
        unlinkSync(lockPath);
      }
      return tryAcquire();
    } catch {
      return first;
    }
  }

  Release(): void {
    if (this.released) {
      return;
    }
    this.released = true;
    if (existsSync(this.lockPath)) {
      unlinkSync(this.lockPath);
    }
  }
}
