import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createDesk } from '../src/desk/server.ts';
import { localStart } from '../src/schedule/model.ts';

const stamp = (time: string) => Date.parse('2026-11-01T' + time + ':00Z');

async function start(file?: string) {
  const server = createDesk({ file, now: () => '2026-11-01T12:00:00.000Z' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  return {
    base,
    async api(path: string, body?: object, status = 200) {
      const response = await fetch(base + '/api/' + path, body ? {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
      } : undefined);
      const result = await response.json();
      assert.equal(response.status, status, JSON.stringify(result));
      return result;
    },
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  };
}

test('strict local times distinguish ambiguous and nonexistent times', () => {
  assert.throws(() => localStart('2026-11-01', '01:30', 'America/Chicago'), /重复/);
  assert.throws(() => localStart('2026-03-08', '02:30', 'America/Chicago'), /不存在/);
  assert.throws(() => localStart('2026-02-30', '08:00', 'UTC'), /无效/);
  assert.equal(localStart('2026-11-01', '21:20', 'Asia/Shanghai'), stamp('13:20'));
});

test('served controls, regional compilation, chronological conflicts, and frozen publishing', async t => {
  const { base, api, close } = await start();
  t.after(close);
  const page = await (await fetch(base)).text();
  assert.match(page, /id="publish"/);
  assert.match(page, /id="receipt"/);
  const script = await (await fetch(base + '/desk.js')).text();
  assert.match(script, /\/api\/replay/);

  const initial = await api('desk');
  const harbor = initial.lanes.find(({ region }: { region: string }) => region === 'harbor');
  assert.equal(harbor.segments.find(({ id }: { id: string }) => id === 'slot:local').start, stamp('13:20'));
  assert.ok(!harbor.segments.some(({ id }: { id: string }) => id === 'slot:field'));
  const crossMidnight = harbor.segments.find(({ id }: { id: string }) => id === 'slot:night');
  assert.equal(crossMidnight.start, stamp('15:45'));
  assert.equal(crossMidnight.end, stamp('16:15'));
  const newSlot = { id: 'localfollow', title: '下班前简报', date: '2026-11-02',
    time: '00:10', minutes: 20, region: 'harbor' };
  const blocked = await api('slot', newSlot);
  assert.deepEqual(blocked.conflicts, [{ region: 'harbor', left: 'slot:night', right: 'slot:localfollow' }]);
  await api('publish', {}, 400);
  await api('slot', { ...newSlot, time: '00:15' });
  assert.equal((await api('publish', {})).id, 'v2');
  assert.ok(!(await api('replay?version=v1')).rows.some((row: { segment: { id: string } }) => row.segment.id === 'slot:localfollow'));
});

test('regional announcement leaves historical receipts, evidence union and replay cutoffs intact', async t => {
  const { api, close } = await start();
  t.after(close);
  const original = { version: 'v1', region: 'harbor', segment: 'slot:local', delay: 0, trim: 0 };
  assert.equal((await api('simulate', original)).sequence, 1);
  assert.equal((await api('simulate', original)).sequence, 1);

  const emergency = { id: 'tide', title: '合成潮汐公告', region: 'harbor',
    start: stamp('13:25'), end: stamp('13:31'), publish: true };
  const revised = await api('notice', emergency);
  assert.equal(revised.id, 'v2');
  const harbor = await api('replay?version=v2&region=harbor');
  assert.deepEqual(harbor.interrupted.map(({ start, end, slotId }: { start: number; end: number; slotId: string }) =>
    [start, end, slotId]), [[stamp('13:25'), stamp('13:31'), 'local']]);
  assert.equal(harbor.rows.find((row: { segment: { id: string } }) => row.segment.id === 'slot:local:before').status, 'missing');
  assert.equal((await api('replay?version=v2&region=atlas')).interrupted.length, 0);
  assert.equal((await api('replay?version=v1&region=harbor')).rows[1].status, 'covered');

  const partial = { version: 'v2', region: 'harbor', segment: 'slot:local:after', source: '测试记录器' };
  await api('receipt', { ...partial, id: 'p1', start: stamp('13:30'), end: stamp('13:41') });
  await api('receipt', { ...partial, id: 'p2', start: stamp('13:38'), end: stamp('13:50') });
  await api('receipt', { ...partial, id: 'p2', start: stamp('13:38'), end: stamp('13:51') }, 400);
  await api('receipt', { ...partial, id: 'p3', region: 'atlas', start: stamp('13:38'), end: stamp('13:50') }, 400);
  const row = (await api('replay?version=v2&region=harbor')).rows.find((item: { segment: { id: string } }) => item.segment.id === partial.segment);
  assert.deepEqual(row.covered, [{ start: stamp('13:31'), end: stamp('13:50') }]);
  assert.deepEqual(row.outside, [{ start: stamp('13:30'), end: stamp('13:31') }]);
  assert.deepEqual(row.missing, [{ start: stamp('13:50'), end: stamp('13:55') }]);
  assert.equal(row.receipts.length, 2);
  const cut = await api('replay?version=v2&region=harbor&through=1');
  assert.equal(cut.rows.find((item: { segment: { id: string } }) => item.segment.id === partial.segment).status, 'missing');
});

test('failed makeup is atomic and original evidence survives publication and restart', async () => {
  const path = mkdtempSync(join(tmpdir(), 'aircue-test-'));
  const state = join(path, 'state.json');
  try {
    const first = await start(state);
    let expected;
    try {
      const { api } = first;
      const origin = { version: 'v1', region: 'harbor', segment: 'slot:local' };
      await api('simulate', { ...origin, delay: 0, trim: 5 });
      const makeup = { ...origin, date: '2026-11-01' };
      await api('makeup', { ...makeup, time: '21:55' }, 400);
      assert.equal((await api('desk')).versions.length, 1);
      assert.ok(!(await api('desk')).draft.slots.some((slot: { makeupOf?: object }) => slot.makeupOf));
      const issued = await api('makeup', { ...makeup, time: '22:45' });
      assert.equal(issued.id, 'v2');
      await api('makeup', { ...makeup, time: '23:00' }, 400);
      expected = await api('replay?version=v1&region=harbor');
      assert.equal(expected.rows[1].status, 'partial');
    } finally {
      await first.close();
    }
    const second = await start(state);
    try {
      assert.deepEqual(await second.api('replay?version=v1&region=harbor'), expected);
      const playback = await second.api('replay?version=v2&region=harbor');
      const planned = playback.rows.find((row: { segment: { kind: string } }) => row.segment.kind === 'makeup');
      assert.deepEqual(planned.segment.makeupOf, { version: 'v1', segment: 'slot:local' });
      assert.equal(planned.status, 'missing');
    } finally {
      await second.close();
    }
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test('substitute cancellation restores the network feed only where unstarted and keeps other regions intact', async t => {
  const { base, api, close } = await start();
  t.after(close);
  const page = await (await fetch(base)).text();
  assert.match(page, /id="cancel-list"/);

  const desk = await api('desk');
  const option = desk.cancelOptions.find((item: { slotId: string }) => item.slotId === 'local');
  assert.equal(option.region, 'harbor');
  assert.equal(option.started, false);

  const cancelled = await api('cancel', { region: 'harbor', slotId: 'local' });
  assert.equal(cancelled.id, 'v2');
  const harbor = await api('replay?version=v2&region=harbor');
  const ids = harbor.rows.map((row: { segment: { id: string } }) => row.segment.id);
  assert.ok(ids.includes('slot:field'));
  assert.ok(!ids.includes('slot:local'));
  // 其他区域的联播安排不受影响。
  const atlas = await api('replay?version=v2&region=atlas');
  assert.ok(atlas.rows.some((row: { segment: { id: string } }) => row.segment.id === 'slot:field'));
  assert.ok(!atlas.rows.some((row: { segment: { id: string } }) => row.segment.id === 'slot:local'));
  // 已取消的档不能再取消；历史版本仍保留替播片段与旧对账。
  await api('cancel', { region: 'harbor', slotId: 'local' }, 400);
  const frozen = await api('replay?version=v1&region=harbor');
  assert.ok(frozen.rows.some((row: { segment: { id: string } }) => row.segment.id === 'slot:local'));
  assert.deepEqual(frozen.mismatched, []);
  // 取消记录随桌面状态可见。
  assert.deepEqual((await api('desk')).cancellations.map((item: { slotId: string; region: string }) =>
    [item.slotId, item.region]), [['local', 'harbor']]);

  // 设备仍按取消前的 v1 指令播出：凭证正常保留，在 v2 中标为不符。
  await api('receipt', { id: 'late1', source: 'harbor-transmitter', version: 'v1', region: 'harbor',
    segment: 'slot:local', start: stamp('13:20'), end: stamp('13:55') });
  const afterLate = await api('replay?version=v2&region=harbor');
  assert.equal(afterLate.mismatched.length, 1);
  assert.equal(afterLate.mismatched[0].id, 'late1');
  assert.match(afterLate.mismatched[0].reason, /与取消后安排不符/);
  // 回放截点早于该凭证入账时，不符标注也随之消失。
  const cut = await api('replay?version=v2&region=harbor&through=0');
  assert.deepEqual(cut.mismatched, []);
  // 其他区域不出现该不符凭证。
  assert.deepEqual((await api('replay?version=v2&region=atlas')).mismatched, []);
});

test('airing receipts block cancellation at confirm time, including split segments and late arrivals', async t => {
  const { api, close } = await start();
  t.after(close);
  // 公告把替播切成 before/after：任一切片的凭证都证明已经实播。
  await api('notice', { id: 'tide', title: '合成潮汐公告', region: 'harbor',
    start: stamp('13:25'), end: stamp('13:31'), publish: true });
  await api('receipt', { id: 'p1', source: 'harbor-transmitter', version: 'v2', region: 'harbor',
    segment: 'slot:local:before', start: stamp('13:20'), end: stamp('13:25') });
  const desk = await api('desk');
  const option = desk.cancelOptions.find((item: { slotId: string }) => item.slotId === 'local');
  assert.equal(option.started, true);
  assert.equal(option.evidence[0].id, 'p1');
  const refused = await api('cancel', { region: 'harbor', slotId: 'local' }, 400);
  assert.match(refused.error, /无法取消/);
  // 被拦下后草稿未变，也没有新签发。
  assert.equal((await api('desk')).versions.length, 2);
  assert.ok((await api('desk')).draft.slots.some((slot: { id: string }) => slot.id === 'local'));

  // 无凭证时即便计划时刻已过，仍按"未实播"处理，取消资格不参考墙钟。
  await api('slot', { id: 'early', title: '早间替播', region: 'harbor', replaces: 'brief',
    date: '2026-11-01', time: '20:30', minutes: 20 });
  const early = await api('publish', {});
  assert.equal(early.id, 'v3');
  const options = (await api('desk')).cancelOptions.map((item: { slotId: string }) => item.slotId);
  assert.ok(options.includes('early'));
  const cancelled = await api('cancel', { region: 'harbor', slotId: 'early' });
  assert.equal(cancelled.id, 'v4');
  const lane = await api('replay?version=v4&region=harbor');
  assert.ok(lane.rows.some((row: { segment: { id: string } }) => row.segment.id === 'slot:brief'));
  assert.ok(!lane.rows.some((row: { segment: { id: string } }) => row.segment.id === 'slot:early'));
});

test('cancellation records survive restart and late receipts stay mismatched afterwards', async () => {
  const path = mkdtempSync(join(tmpdir(), 'aircue-cancel-'));
  const state = join(path, 'state.json');
  try {
    const first = await start(state);
    try {
      const issued = await first.api('cancel', { region: 'harbor', slotId: 'local' });
      assert.equal(issued.id, 'v2');
      await first.api('receipt', { id: 'late1', source: 'harbor-transmitter', version: 'v1',
        region: 'harbor', segment: 'slot:local', start: stamp('13:20'), end: stamp('13:55') });
    } finally {
      await first.close();
    }
    const second = await start(state);
    try {
      const playback = await second.api('replay?version=v2&region=harbor');
      assert.equal(playback.mismatched.length, 1);
      assert.equal(playback.mismatched[0].id, 'late1');
      assert.ok(playback.rows.some((row: { segment: { id: string } }) => row.segment.id === 'slot:field'));
    } finally {
      await second.close();
    }
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});
