import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { once } from 'node:events';
import { AssuranceService } from '../src/service.mjs';
import { encode, reader } from '../tools/equipment.mjs';

const fixture = JSON.parse(await readFile(new URL('../fixtures/session.json', import.meta.url), 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startService(overrides = {}) {
  return AssuranceService.start({ fixture, httpPort: 0, controlPort: 0, ...overrides });
}

async function api(svc, op, args = {}) {
  const res = await fetch(`http://127.0.0.1:${svc.addresses.http}/api`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op, ...args }),
  });
  const json = await res.json();
  return { status: res.status, json };
}
async function apiOk(svc, op, args) {
  const { json } = await api(svc, op, args);
  assert.equal(json.ok, true, `${op} 应成功：${JSON.stringify(json.error ?? {})}`);
  return json.data;
}
async function apiFail(svc, op, args, codePart) {
  const { status, json } = await api(svc, op, args);
  assert.equal(json.ok, false);
  assert.match(json.error.code ?? '', new RegExp(codePart));
  assert.ok(status >= 400);
  return json.error;
}
async function getReport(svc) {
  const res = await fetch(`http://127.0.0.1:${svc.addresses.http}/api/report`);
  return (await res.json()).data;
}
async function poll(fn, label, timeoutMs = 4000) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeoutMs) {
    last = await fn();
    if (last) return last;
    await sleep(20);
  }
  throw new Error(`轮询超时：${label}`);
}

test('服务经真实线路接入台架，HTTP 驱动决策-读回-提交-交割-换电-失电恢复闭环', async () => {
  const svc = await startService();
  try {
    const health = await (await fetch(`http://127.0.0.1:${svc.addresses.http}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.ok(health.addresses.http > 0 && health.addresses.devices.recorder.port > 0);

    await apiOk(svc, 'scene.advance', { to: 30 });
    let report = await getReport(svc);
    assert.equal(report.generatedAt, 30);
    const p57 = report.sources.find((s) => s.id === 'P57');
    assert.equal(p57.effectiveCapW, 18);
    assert.equal(report.sources.find((s) => s.id === 'LOCAL-SMALL').effectiveCapW, 11);

    await apiOk(svc, 'scene.inject', { device: 'return-desk', kind: 'loan', body: { pack: 'P57', team: 'blue', phase: 'claim-now', planned: 56, urgent: true } });
    const { decision } = await apiOk(svc, 'decision.assess', { at: 30 });
    assert.equal(decision.recommendation, 'B');
    assert.equal(decision.options[0].timeline.conservativeNextReadyAt, 79);
    assert.equal(decision.options[1].timeline.worstCaseCommitAt, 52);

    const selected = await apiOk(svc, 'decision.select', { choice: 'B', sessionId: 'r3' });
    assert.equal(selected.ack.acknowledged, true);
    assert.equal(selected.gate.requiredWatts, 14); // 读回前不改功率
    const reqs = await apiOk(svc, 'scene.requests');
    assert.ok(reqs.requests.some((r) => r.device === 'recorder' && r.request.op === 'set-mode' && r.request.mode === 'voice'));

    await apiOk(svc, 'scene.advance', { to: 41 });
    await poll(async () => (await getReport(svc)).sessions.find((s) => s.id === 'r3').confirmedMode === 'voice', 'voice 读回');
    report = await getReport(svc);
    assert.equal(report.sessions.find((s) => s.id === 'r3').requiredWatts, 7);

    await apiOk(svc, 'scene.advance', { to: 50 });
    await poll(async () => (await getReport(svc)).sessions.find((s) => s.id === 'r3').closedCommitted, 'commit');
    report = await getReport(svc);
    const r3 = report.sessions.find((s) => s.id === 'r3');
    assert.equal(r3.finalIndexDigest, 'a13de');
    assert.equal(r3.fullyFinalized, true);

    // 旧卡实物交割（幂等）
    const handoffBody = { handoffKey: 'SD11-e2e', card: 'SD11', session: 'r3', fromTeam: 'red', toTeam: 'desk-archive', controllerBoot: 9, effectiveConfig: { mode: 'voice' }, durability: { cycles: 320 } };
    await apiOk(svc, 'scene.inject', { device: 'return-desk', kind: 'card-handoff', body: handoffBody });
    await apiOk(svc, 'scene.inject', { device: 'return-desk', kind: 'card-handoff', body: handoffBody });
    report = await getReport(svc);
    assert.equal(report.handoffs.filter((h) => h.cardId === 'SD11').length, 1);

    // 换电计划 + 重叠上界
    const swap = await apiOk(svc, 'power.swap', { pack: 'P57', fromTeam: 'red', toTeam: 'blue', sessionId: 'r3', overlapSec: 3 });
    assert.equal(swap.swap.status, 'planned');
    assert.ok(swap.commands.every((c) => c.ack.acknowledged));
    await apiFail(svc, 'power.swap', { pack: 'P57', fromTeam: 'red', toTeam: 'blue', sessionId: 'r3', overlapSec: 9 }, 'OVERLAP_EXCEEDS_HARDWARE_BOUND');

    // t=56 接通确认 → 分配转移
    await apiOk(svc, 'scene.advance', { to: 56 });
    await apiOk(svc, 'scene.inject', { device: 'battery', kind: 'contract', body: { id: 'P57', acceptedV: 9, maxA: 2, remainingWh: 6, since: 56, team: 'blue' } });
    await apiOk(svc, 'scene.inject', { device: 'return-desk', kind: 'loan', body: { pack: 'P57', team: 'blue', phase: 'connected', planned: 56 } });
    await poll(async () => (await getReport(svc)).allocations.P57?.team === 'blue', '分配转移');
    await apiFail(svc, 'power.swap', { pack: 'P57', fromTeam: 'red', toTeam: 'blue', sessionId: 'r3' }, 'ALLOCATION_MISMATCH');
    const reclaim = await apiOk(svc, 'loan.claim', { pack: 'P57', team: 'red' });
    assert.ok(reclaim.loan.blocked);

    // 失电恢复：r4 部分提交
    await apiOk(svc, 'scene.advance', { to: 70 });
    await apiOk(svc, 'scene.inject', { device: 'recorder', kind: 'segment', body: { session: 'r4', fragment: 'r4-1', fromThrough: 0, toThrough: 12, tier: 'high', indexed: true, card: 'SD13' } });
    await apiOk(svc, 'scene.inject', { device: 'recorder', kind: 'commit', body: { media: 'SD13', session: 'r4', through: 12, indexDigest: 'r4-d1', actualAt: 71 } });
    await apiOk(svc, 'scene.inject', { device: 'recorder', kind: 'segment', body: { session: 'r4', fragment: 'r4-2', fromThrough: 12, toThrough: 26, tier: 'high', indexed: false, card: 'SD13' } });
    await apiOk(svc, 'scene.inject', { device: 'tablet-usb', kind: 'temp-clip', body: { session: 'r4', fragment: 'r4-t9', range: { from: 20, to: 26 }, custodian: 'tablet-usb' } });
    await apiOk(svc, 'scene.isolate', { device: 'battery' });
    await apiOk(svc, 'scene.isolate', { device: 'recorder' });
    const { publication } = await apiOk(svc, 'recovery.publish', { sessionId: 'r4' });
    assert.deepEqual(publication.readableRanges.map((r) => r.digest), ['r4-d1']);
    assert.equal(publication.card.removable, false);
    assert.ok(publication.temporaryClips.some((t) => t.custodian === 'tablet-usb'));

    // JSON-line 控制端口等价可用
    const line = await connectLine(svc.addresses.control);
    try {
      const reply = await line.request({ op: 'health', id: 'line-1' });
      assert.equal(reply.ok, true);
      assert.equal(reply.data.service, 'battery-video-kit-assurance');
    } finally {
      line.close();
    }
  } finally {
    await svc.close();
  }
});

test('离线新设备来件排队、重连真实补发、交割与重启补传代次核对，UDP 设备在线', async () => {
  const augmented = {
    ...fixture,
    devices: [
      ...fixture.devices,
      { id: 'recorder-blue', wire: 'line', boot: 2, retained: 6, requests: 2 },
      { id: 'mic-udp', wire: 'udp', boot: 1, retained: 3, requests: 1 },
    ],
  };
  const svc = await AssuranceService.start({ fixture: augmented, httpPort: 0, controlPort: 0 });
  try {
    let report = await getReport(svc);
    assert.ok(report.devices.some((d) => d.id === 'mic-udp' && d.online), 'UDP 设备经 listen 订阅在线');
    assert.ok(report.devices.some((d) => d.id === 'recorder-blue' && d.online), '新增 line 设备 hello 在线');

    await apiOk(svc, 'scene.isolate', { device: 'recorder-blue' });
    await poll(async () => (await getReport(svc)).devices.find((d) => d.id === 'recorder-blue')?.online === false, 'blue 离线');

    const intake = await apiOk(svc, 'card.intake', {
      deviceId: 'recorder-blue', cardId: 'SD12', team: 'blue', startAt: 56,
      config: { mode: 'high', session: 'b1' }, durability: { card: 'SD12', cycles: 12, tbwRatedGb: 600 },
    });
    assert.equal(intake.intake.status, 'queued-offline');

    await apiOk(svc, 'scene.connect', { device: 'recorder-blue' });
    await poll(async () => (await getReport(svc)).intakes.find((i) => i.cardId === 'SD12')?.status === 'device-received-command', '重连补发');
    const reqs = await apiOk(svc, 'scene.requests');
    assert.ok(reqs.requests.some((r) => r.device === 'recorder-blue' && r.request.op === 'card-intake' && r.request.cardId === 'SD12'));

    const intakeId = intake.intake.id;
    await apiOk(svc, 'scene.inject', { device: 'recorder-blue', kind: 'card-received', body: { intakeId, cardId: 'SD12' } });
    await apiOk(svc, 'scene.inject', { device: 'recorder-blue', kind: 'segment', body: { session: 'b1', fragment: 'b1-1', fromThrough: 0, toThrough: 10, tier: 'high', card: 'SD12' } });
    await apiOk(svc, 'scene.inject', {
      device: 'return-desk', kind: 'card-handoff',
      body: { handoffKey: 'SD12-e2e', card: 'SD12', intakeId, session: 'b1', toTeam: 'blue', controllerBoot: 2, effectiveConfig: { mode: 'high' }, durability: { card: 'SD12', cycles: 12, tbwRatedGb: 600, tbwWrittenGb: 8 } },
    });
    await poll(async () => (await getReport(svc)).handoffs.some((h) => h.cardId === 'SD12'), 'SD12 交割');
    report = await getReport(svc);
    const ho = report.handoffs.find((h) => h.cardId === 'SD12');
    assert.equal(ho.controllerBoot, 2);
    assert.equal(ho.effectiveConfig.mode, 'high');
    assert.equal(ho.durability.tbwRatedGb, 600);

    await apiOk(svc, 'scene.restart', { device: 'recorder-blue' });
    await poll(async () => (await getReport(svc)).devices.find((d) => d.id === 'recorder-blue')?.boot === 3, '重启代次');
    const readOld = await apiOk(svc, 'device.read', { device: 'recorder-blue', boot: 2, after: 0 });
    assert.equal(readOld.read.gap, true);

    await apiOk(svc, 'scene.inject', {
      device: 'recorder-blue', kind: 'backfill',
      body: { device: 'recorder-blue', boot: 2, claimControllerBoot: 2, effectiveConfig: { mode: 'high' }, durability: { cycles: 12 }, records: [] },
    });
    report = await getReport(svc);
    const bf = report.backfills.at(-1);
    assert.equal(bf.valid, true);
    assert.equal(bf.claimControllerGeneration, 2);
    assert.equal(bf.currentBoot, 3);
  } finally {
    await svc.close();
  }
});

test('session.start 先规划再经替身真实办理开机与录制开始；无能力证据时不盲目开工', async () => {
  const svc = await startService();
  try {
    // 尚未回放任何电源合同：规划必须因 no-evidence 不可承诺，session.start 不发命令。
    const blocked = await apiOk(svc, 'session.start', { sessionId: 'r-fresh', deviceId: 'recorder', cardId: 'SD9', mode: 'voice', durationSec: 30, startAt: 10 });
    assert.equal(blocked.started, false);
    assert.equal(blocked.reason, 'PLAN_NOT_COMMITTABLE');

    // 回放 t=2 的 P57 合同后，规划通过，真实下发 power-on 与 record-start。
    await apiOk(svc, 'scene.advance', { to: 2 });
    const started = await apiOk(svc, 'session.start', { sessionId: 'r-fresh', deviceId: 'recorder', powerDevice: 'battery', cardId: 'SD9', mode: 'voice', durationSec: 30, startAt: 2 });
    assert.equal(started.started, true);
    assert.equal(started.plan.committable, true);
    assert.deepEqual(started.commands.map((c) => c.command.op), ['power-on', 'record-start']);
    assert.ok(started.commands.every((c) => c.ack.acknowledged));
    const reqs = await apiOk(svc, 'scene.requests');
    assert.ok(reqs.requests.some((r) => r.device === 'battery' && r.request.op === 'power-on' && r.request.pack === 'P57'));
    assert.ok(reqs.requests.some((r) => r.device === 'recorder' && r.request.op === 'record-start' && r.request.session === 'r-fresh'));

    // 收尾命令同样真实到达，但没有 commit 前场次不算合拢。
    const fin = await apiOk(svc, 'session.finalize', { sessionId: 'r-fresh' });
    assert.equal(fin.ack.acknowledged, true);
    assert.equal(fin.finalizeCommand.op, 'finalize');
    const report = await getReport(svc);
    assert.equal(report.sessions.find((s) => s.id === 'r-fresh').closedCommitted, false);
  } finally {
    await svc.close();
  }
});

function connectLine(port) {
  const socket = createConnection({ port, host: '127.0.0.1' });
  const queue = [];
  const waiters = [];
  const read = reader('line', (message) => {
    const w = waiters.shift();
    if (w) w(message);
    else queue.push(message);
  });
  socket.on('data', (chunk) => { try { read(chunk); } catch {} });
  socket.on('error', () => {});
  return {
    ready: once(socket, 'connect'),
    async request(message) {
      await once(socket, 'connect');
      socket.write(encode(message, 'line'));
      const idx = queue.findIndex((m) => m.id === message.id);
      if (idx >= 0) return queue.splice(idx, 1)[0];
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('line 应答超时')), 3000);
        waiters.push((msg) => { clearTimeout(timer); resolve(msg); });
      });
    },
    close() { socket.destroy(); },
  };
}
