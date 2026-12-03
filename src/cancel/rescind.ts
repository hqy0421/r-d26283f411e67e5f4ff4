import type { Entry } from '../airlog/receipts.ts';
import { laneFor, publish, segmentSlotId } from '../rundown/compile.ts';
import type { Version } from '../rundown/compile.ts';
import type { Draft, Station } from '../schedule/model.ts';
import { requireFact } from '../schedule/model.ts';

// 取消记录随草稿一起持久化：标明某区域的某替播档在某版本中被取消，
// 供之后的对账把设备仍按旧指令播出的凭证标为与取消后安排不符。
export type Cancellation = {
  slotId: string;
  region: string;
  replaces: string;
  version: string;
  issuedAt: string;
};

// 已开播判定只看实播凭证：同一替播档在任何历史版本中的片段（含公告
// 切出的 :before/:after）只要存在入账凭证，即视为已经实播。计划时刻
// 是否已到不参与判定，无法区分实播与只是计划到点时一律拒绝取消。
export function airingEvidence(versions: Version[], entries: Entry[], region: string, slotId: string): Entry[] {
  const segmentIds = new Set<string>();
  for (const version of versions) {
    for (const segment of laneFor(version, region).segments) {
      if (segmentSlotId(segment.id) === slotId) segmentIds.add(segment.id);
    }
  }
  return entries.filter(entry => entry.region === region && segmentIds.has(entry.segment ?? ''));
}

export type CancelOption = Cancellation & { started: boolean; evidence: Entry[] };

export function cancellationOptions(station: Station, draft: Draft, versions: Version[], entries: Entry[]): CancelOption[] {
  return draft.slots
    .filter(slot => slot.region !== '*' && slot.replaces !== undefined)
    .map(slot => {
      const evidence = airingEvidence(versions, entries, slot.region, slot.id);
      return {
        slotId: slot.id, region: slot.region, replaces: slot.replaces!,
        version: versions.at(-1)!.id, issuedAt: versions.at(-1)!.issuedAt,
        started: evidence.length > 0, evidence
      };
    });
}

export function cancelSubstitute(station: Station, draft: Draft, versions: Version[], entries: Entry[],
  cancellations: Cancellation[], selection: { region: string; slotId: string }, now: string): Version {
  const slot = draft.slots.find(candidate => candidate.id === selection.slotId && candidate.region === selection.region);
  requireFact(slot, '草稿中找不到该区域替播档');
  requireFact(slot.region !== '*' && slot.replaces, '该节目不是区域替播档，不能取消');
  // 确认时基于当前全部凭证重新判定，不采信页面打开时的快照。
  const evidence = airingEvidence(versions, entries, slot.region, slot.id);
  requireFact(evidence.length === 0, '该区域替播已有开播凭证，无法取消');
  // 仅移除该区域的这一条替播档：对应联播节目在该区域 lane 自动恢复，
  // 其他区域的签发安排与草稿均不改动。
  draft.slots = draft.slots.filter(candidate => candidate !== slot);
  const version = publish(station, draft, versions, now);
  cancellations.push({
    slotId: slot.id, region: slot.region, replaces: slot.replaces!, version: version.id, issuedAt: now
  });
  return version;
}
