import { expect, test, vi } from "vitest";
import { refreshLoop } from "../ui/src/refresh.ts";

test("refreshes serialize and coalesce changes received during an in-flight read", async () => {
  const first = Promise.withResolvers<string>();
  const next = Promise.withResolvers<string>();
  const read = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise);
  const update = vi.fn();
  const loop = refreshLoop<string>(read, update);

  loop.reload();
  loop.reload();
  loop.reload();
  expect(read).toHaveBeenCalledTimes(1);

  first.resolve("first snapshot");
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  next.resolve("latest snapshot");
  await vi.waitFor(() => expect(update.mock.calls).toEqual([[{ data: "first snapshot" }], [{ data: "latest snapshot" }]]));
  expect(read).toHaveBeenCalledTimes(2);
});

test("stopping a refresh aborts its read, drops the queued read, and ignores a late result", async () => {
  const first = Promise.withResolvers<string>();
  const read = vi.fn((_signal: AbortSignal) => first.promise);
  const update = vi.fn();
  const loop = refreshLoop(read, update);

  loop.reload();
  loop.reload();
  loop.stop();
  expect(read.mock.calls[0]?.[0].aborted).toBe(true);
  first.resolve("stale snapshot");
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(update).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledTimes(1);
});
