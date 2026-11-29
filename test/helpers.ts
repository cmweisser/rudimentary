import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeOptions } from "../src/app/runtime.ts";
import { FakeRunner, quietLogger, testRuntime, until } from "../src/app/testing.ts";
import type { Config } from "../src/core/define.ts";

export { FakeRunner, quietLogger, until };

export function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "rudimentary-test-"));
}

export function runtime(config: Config, o: Partial<RuntimeOptions> = {}) {
  return testRuntime(config, o);
}
