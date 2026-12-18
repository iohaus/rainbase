import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "vitest";

export interface Closeable {
  Close(): void | Promise<void>;
}

export interface TestScope {
  DataDir(prefix: string): string;
  Keep<T extends Closeable>(resource: T): T;
  Defer(cleanup: () => void | Promise<void>): void;
}

export function ScopeOf(context: TestContext): TestScope {
  const Defer = (cleanup: () => void | Promise<void>): void => {
    context.onTestFinished(cleanup);
  };
  return {
    DataDir(prefix: string): string {
      const dir = mkdtempSync(join(tmpdir(), prefix));
      Defer(() => {
        rmSync(dir, { recursive: true, force: true });
      });
      return dir;
    },
    Keep<T extends Closeable>(resource: T): T {
      Defer(() => resource.Close());
      return resource;
    },
    Defer,
  };
}
