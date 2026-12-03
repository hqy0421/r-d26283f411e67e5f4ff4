import { entriesFor } from '../airlog/receipts.ts';
import type { Entry } from '../airlog/receipts.ts';
import type { Cancellation } from '../cancel/rescind.ts';
import { laneFor, segmentSlotId } from '../rundown/compile.ts';
import type { Version } from '../rundown/compile.ts';
import type { Window } from '../schedule/model.ts';

export function union(windows: Window[]): Window[] {
  const ordered = windows.toSorted((a, b) => a.start - b.start || a.end - b.end);
  const merged: Window[] = [];
  for (const part of ordered) {
    const last = merged.at(-1);
    if (last && part.start <= last.end) last.end = Math.max(last.end, part.end);
    else merged.push({ start: part.start, end: part.end });
  }
  return merged;
}

// 取消后仍按旧指令播出的凭证：属于被取消的替播档、来自更早的签发，
// 且该节目编号已不在当前版本的区域节目带中。凭证本身保留，只做不符标注。
export function legacyMismatches(version: Version, region: string, log: Entry[],
  cancellations: Cancellation[], through = Infinity) {
  const rank = (id: string) => {
    const match = /^v(\d+)$/.exec(id);
    return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
  };
  const current = rank(version.id);
  const active = new Set(laneFor(version, region).segments.map(segment => segmentSlotId(segment.id)));
  const cancelled = new Set(cancellations
    .filter(item => item.region === region && rank(item.version) <= current)
    .map(item => item.slotId));
  return log
    .filter(entry => entry.region === region && entry.sequence <= through &&
      rank(entry.version) < current && entry.segment !== null)
    .filter(entry => {
      const slotId = segmentSlotId(entry.segment ?? '');
      return slotId !== null && cancelled.has(slotId) && !active.has(slotId);
    })
    .map(entry => ({ ...entry, reason: '替播已取消，该实播与取消后安排不符' }));
}

export function compare(version: Version, region: string, log: Entry[],
  through = Infinity, cancellations: Cancellation[] = []) {
  const lane = laneFor(version, region);
  const entries = entriesFor(log, version.id, region, through);
  const rows = lane.segments.map(segment => {
    const receipts = entries.filter(entry => entry.segment === segment.id);
    const actual = union(receipts);
    const covered = actual.map(window => ({
      start: Math.max(window.start, segment.start),
      end: Math.min(window.end, segment.end)
    })).filter(window => window.start < window.end);
    const missing: Window[] = [];
    let cursor = segment.start;
    for (const part of covered) {
      if (cursor < part.start) missing.push({ start: cursor, end: part.start });
      cursor = part.end;
    }
    if (cursor < segment.end) missing.push({ start: cursor, end: segment.end });
    const outside = actual.flatMap(window => [
      { start: window.start, end: Math.min(window.end, segment.start) },
      { start: Math.max(window.start, segment.end), end: window.end }
    ].filter(part => part.start < part.end));
    return {
      segment, receipts, covered, missing, outside,
      status: covered.length === 0 ? 'missing' : missing.length ? 'partial' : 'covered'
    };
  });
  return { rows, interrupted: lane.interrupted,
    unmatched: entries.filter(entry => entry.segment === null),
    mismatched: legacyMismatches(version, region, log, cancellations, through) };
}
