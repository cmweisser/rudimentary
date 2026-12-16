import { expect, expectTypeOf, it } from "vitest";
import * as engine from "../src/core/engine.ts";
import { Pools } from "../src/core/pools.ts";
import { defineConfig } from "../src/sdk/index.ts";
import { runtime } from "./helpers.ts";

it("keeps Engine's commands, constructor and named exports", async () => {
  const methods = [
    "admit", "answer", "cancel", "changed", "continue", "conversation", "idle", "recover", "rerun", "resolveAttention",
    "resolveWait", "retry", "runningInConversation", "setControl", "setPriority", "shutdown", "signal", "space", "start",
    "takeOver", "transcript", "transition", "updateWaitProgress",
  ] as const satisfies readonly (keyof engine.Engine)[];
  const actual = Object.getOwnPropertyNames(engine.Engine.prototype).filter((name) => methods.some((method) => method === name)).sort();
  expect(actual).toEqual(methods);
  expect(Object.keys(engine).sort()).toEqual(["Cancelled", "Engine", "START_UNKNOWN_GRACE_MS", "errorText", "newId"]);
  expectTypeOf<typeof engine.Engine>().constructorParameters.toEqualTypeOf<[engine.EngineDeps]>();
  const rt = runtime(defineConfig({ modules: [] }));
  try { expect(rt.engine.pools).toBeInstanceOf(Pools); } finally { await rt.stop(); }
});
