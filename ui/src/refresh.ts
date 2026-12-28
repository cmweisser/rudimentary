// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
/** Serialize reads, coalescing any triggers during a read into one follow-up. */
export function refreshLoop<T>(read: (signal: AbortSignal) => Promise<T>, update: (result: { data: T } | { error: string }) => void) {
  const controller = new AbortController();
  const { signal } = controller;
  let busy = false;
  let pending = false;
  const run = () => {
    if (busy || !pending || signal.aborted) return;
    busy = true;
    pending = false;
    void read(signal).then(
      (data) => { if (!signal.aborted) update({ data }); },
      (error: unknown) => { if (!signal.aborted) update({ error: error instanceof Error ? error.message : String(error) }); },
    ).finally(() => {
      busy = false;
      run();
    });
  };
  return {
    reload: () => {
      pending = true;
      run();
    },
    stop: () => controller.abort(),
  };
}
