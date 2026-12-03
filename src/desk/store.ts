import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import type { Entry } from '../airlog/receipts.ts';
import type { Cancellation } from '../cancel/rescind.ts';
import { publish } from '../rundown/compile.ts';
import type { Version } from '../rundown/compile.ts';
import { sampleDraft, station } from '../schedule/fixture.ts';
import type { Draft } from '../schedule/model.ts';

type State = { draft: Draft; versions: Version[]; entries: Entry[]; cancellations: Cancellation[] };

export function createStore(file: string | undefined, now: () => string) {
  let state: State;
  try {
    state = file ? JSON.parse(readFileSync(file, 'utf8')) : initial();
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
    state = initial();
  }
  // 兼容取消功能上线前写出的状态文件。
  state.cancellations ??= [];

  function initial(): State {
    const draft = sampleDraft();
    const versions: Version[] = [];
    publish(station, draft, versions, '2026-10-31T21:00:00.000Z');
    return { draft, versions, entries: [], cancellations: [] };
  }

  return {
    read: () => state,
    update<T>(mutate: (next: State, timestamp: string) => T): T {
      const next = structuredClone(state);
      const result = mutate(next, now());
      if (file) {
        const temp = file + '.' + process.pid + '.tmp';
        try {
          writeFileSync(temp, JSON.stringify(next), 'utf8');
          renameSync(temp, file);
        } finally {
          rmSync(temp, { force: true });
        }
      }
      state = next;
      return result;
    }
  };
}
