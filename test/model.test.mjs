import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { AssuranceEngine, selectCap, evaluatePower, evaluateEnergy, mergeTierRanges } from '../src/engine.mjs';
import { policyFromFixture } from '../src/policy.mjs';

const fixture = JSON.parse(await readFile(new URL('../fixtures/session.json', import.meta.url), 'utf8'));
const policy = policyFromFixture(fixture.parameters);
const boots = new Map(fixture.devices.map((d) => [d.id, d.boot]));

function ingestEvents(engine, events) {
  const positions = new Map();
  for (const e of events) {
    const pos = (positions.get(e.device) ?? 0) + 1;
    positions.set(e.device, pos);
    engine.ingest({ device: e.device, boot: boots.get(e.device) ?? e.body?.boot ?? 1, position: pos, at: e.at, kind: e.kind, body: e.body });
  }
}
function seededEngine() {
  const engine = new AssuranceEngine({ policy: structuredClone(policy) });
  engine.seedFixture(fixture);
  return engine;
}
const segment = (over = {}) => {
  const { at = 20, position = 100, body = {}, ...rest } = over;
  return {
    device: 'recorder', boot: 9, position, at, kind: 'segment',
    body: { session: 'r3', fragment: 'x', fromThrough: 0, toThrough: 10, tier: 'high', indexed: true, ...body },
    ...rest,
  };
};

test('策略映射完整保留演练给出的功耗、收尾与动作时限', () => {
  assert.equal(policy.tiers.high.watts, 14);
  assert.equal(policy.tiers.high.flushSec, 20);
  assert.equal(policy.tiers.high.pipeline.audio + policy.tiers.high.pipeline.video + policy.tiers.high.pipeline.card, 20);
  assert.equal(policy.tiers.voice.watts, 7);
  assert.equal(policy.tiers.voice.flushSec, 8);
  assert.equal(policy.tiers.voice.pipeline.audio + policy.tiers.voice.pipeline.video + policy.tiers.voice.pipeline.card, 8);
  assert.equal(policy.minThrough, 44);
  assert.equal(policy.hdThrough, 51);
  assert.equal(policy.plannedNextStart, 56);
  assert.equal(policy.swapBudgetSec, 8);
  assert.equal(policy.allowedLateThrough, 85);
  assert.equal(policy.overlapMaxSec, 3);
  assert.equal(policy.standbyMaxSec, 28);
  assert.equal(policy.primaryPack, 'P57');
  assert.equal(policy.smallPackCapW, 11);
});

test('t=30 现场回放：P57 上限 18W，11W 降额读数正确归因备用小包', () => {
  const engine = seededEngine();
  ingestEvents(engine, fixture.events.filter((e) => e.at <= 30));
  const p57 = engine.sources.get('P57');
  const small = engine.sources.get('LOCAL-SMALL');
  assert.equal(p57.effectiveCapW, 18);
  assert.match(p57.capBasis, /contract 9V×2A/);
  assert.equal(small.effectiveCapW, 11);
  assert.match(small.capBasis, /localSmallPackWatts=11/);
  assert.equal(p57.thermal.overLimit, true);
  assert.equal(p57.thermal.deratedCapW, null);
  // 事件里的 11W 绝不能改写 P57 的接入上限。
  assert.equal(selectCap(p57, 30).capW, 18);
  const r3 = engine.sessions.get('r3');
  // 原始夹具只有 recorder 状态（不产生区间台账）；区间台账由 segment 来件建立（见旗舰决策测试）。
  assert.equal(r3.confirmedMode, 'high');
  assert.equal(r3.lastFragment, 'r3-11');
  assert.equal(r3.lastIndexedFragment, 'r3-11');
});

test('完整夹具回放：voice 读回才改功率，commit+digest 才证明合拢', () => {
  const engine = seededEngine();
  ingestEvents(engine, fixture.events);
  const r3 = engine.sessions.get('r3');
  assert.equal(r3.confirmedMode, 'voice');
  assert.equal(r3.requiredWatts, 7);
  assert.match(r3.demandBasis, /readback voice/);
  assert.equal(r3.closedCommitted, true);
  assert.equal(r3.finalIndexDigest, 'a13de');
  assert.equal(engine.sessionFullyFinalized(r3), true);
  const pub = engine.recoveryPublication('r3');
  assert.deepEqual(pub.readableRanges.map((r) => [r.from, r.to, r.digest]), [[0, 44, 'a13de']]);
  assert.equal(pub.card.removable, true);
});

test('显式热降额一旦给出本包上限，立即取代旧额定功率', () => {
  const engine = new AssuranceEngine({ policy: structuredClone(policy) });
  engine.ingest({ device: 'battery', boot: 23, position: 1, at: 2, kind: 'contract', body: { id: 'P57', acceptedV: 9, maxA: 2, remainingWh: 8 } });
  assert.equal(engine.sources.get('P57').effectiveCapW, 18);
  engine.ingest({ device: 'battery', boot: 23, position: 2, at: 30, kind: 'derate', body: { pack: 'P57', temperature: 63, capW: 11 } });
  const p57 = engine.sources.get('P57');
  assert.equal(p57.effectiveCapW, 11);
  assert.match(p57.capBasis, /thermal-derate/);
  const selected = selectCap(p57, 30);
  assert.equal(selected.capW, 11);
  assert.equal(selected.superseded.length, 1);
  const high = engine.planStart({ mode: 'high', sourceId: 'P57', startAt: 30, durationSec: 30 });
  assert.equal(high.committable, false);
  assert.equal(high.gates.power.ok, false);
  assert.equal(high.gates.power.capW, 11);
  assert.equal(high.gates.power.reason, 'POWER_CAP_EXCEEDED');
  const voice = engine.planStart({ mode: 'voice', sourceId: 'P57', startAt: 30, durationSec: 30 });
  assert.equal(voice.committable, true);
  assert.equal(voice.gates.power.marginW, 4);
});

test('功率闸门与能量闸门相互独立，各自判失败', () => {
  const lowCap = new AssuranceEngine({ policy: structuredClone(policy) });
  lowCap.ingest({ device: 'battery', boot: 1, position: 1, at: 0, kind: 'contract', body: { id: 'P-LOW', acceptedV: 5, maxA: 1, remainingWh: 100 } });
  const powerOnly = lowCap.planStart({ mode: 'voice', sourceId: 'P-LOW', durationSec: 10 });
  assert.equal(powerOnly.gates.power.ok, false);
  assert.equal(powerOnly.gates.energy.ok, true);

  const lowEnergy = new AssuranceEngine({ policy: structuredClone(policy) });
  lowEnergy.ingest({ device: 'battery', boot: 1, position: 1, at: 0, kind: 'contract', body: { id: 'P-WH', acceptedV: 9, maxA: 2, remainingWh: 0.01 } });
  const energyOnly = lowEnergy.planStart({ mode: 'high', sourceId: 'P-WH', durationSec: 600 });
  assert.equal(energyOnly.gates.power.ok, true);
  assert.equal(energyOnly.gates.energy.ok, false);
  assert.match(energyOnly.blockers[0], /剩余能量不足/);

  const e = evaluateEnergy({ energyWh: 8 }, 14, 3600);
  assert.equal(e.needWh, 14);
  assert.equal(e.runnableSecAtLoad, 2057);
  assert.equal(evaluatePower({ capEvidences: [{ at: 0, kind: 'contract', capW: 18 }] }, 14).ok, true);
});

test('降码率请求发出后，未读回前所需功率保持已确认档位', () => {
  const engine = seededEngine();
  engine.ingest({ device: 'recorder', boot: 9, position: 1, at: 6, kind: 'recorder', body: { boot: 9, mode: 'high', session: 'r3', fragment: 'r3-11', indexed: true } });
  const gate = engine.recordModeRequest('r3', 'voice', { commandId: 'cmd-1' });
  assert.equal(gate.requiredWatts, 14);
  assert.equal(gate.demandChanged, false);
  const r3 = engine.sessions.get('r3');
  assert.equal(r3.requestedMode, 'voice');
  assert.equal(r3.confirmedMode, 'high');
  engine.ingest({ device: 'recorder', boot: 9, position: 2, at: 41, kind: 'recorder', body: { boot: 9, mode: 'voice', session: 'r3', fragment: 'r3-14', indexed: false } });
  assert.equal(r3.confirmedMode, 'voice');
  assert.equal(r3.requiredWatts, 7);
});

test('indexed 状态和已出现卡区间不能单独证明最终索引提交', () => {
  const engine = new AssuranceEngine({ policy: structuredClone(policy) });
  engine.ingest(segment({ body: { card: 'SD1' } }));
  engine.ingest({ device: 'recorder', boot: 9, position: 2, at: 12, kind: 'recorder', body: { mode: 'high', session: 'r3', fragment: 'x', indexed: true } });
  const s = engine.sessions.get('r3');
  assert.equal(s.intervals[0].indexed, true);
  assert.equal(engine.sessionFullyFinalized(s), false);
  let pub = engine.recoveryPublication('r3');
  assert.equal(pub.readableRanges.length, 0);
  assert.equal(pub.card.removable, false);

  engine.ingest({ device: 'recorder', boot: 9, position: 3, at: 15, kind: 'commit', body: { media: 'SD1', session: 'r3', through: 10, indexDigest: 'd1', actualAt: 15 } });
  assert.equal(engine.sessionFullyFinalized(s), true);
  pub = engine.recoveryPublication('r3');
  assert.deepEqual(pub.readableRanges.map((r) => r.digest), ['d1']);
  assert.equal(pub.card.removable, true);
});

test('部分提交后又出现新区间：旧范围可读，新段是带保管端的临时片段，卡不可拆', () => {
  const engine = new AssuranceEngine({ policy: structuredClone(policy) });
  engine.ingest(segment({ at: 70, body: { session: 'r4', fragment: 'r4-1', fromThrough: 0, toThrough: 12, tier: 'high', indexed: true, card: 'SD13' } }));
  engine.ingest({ device: 'recorder', boot: 9, position: 2, at: 71, kind: 'commit', body: { media: 'SD13', session: 'r4', through: 12, indexDigest: 'r4-d1', actualAt: 71 } });
  engine.ingest({ device: 'recorder', boot: 9, position: 3, at: 72, kind: 'segment', body: { session: 'r4', fragment: 'r4-2', fromThrough: 12, toThrough: 26, tier: 'high', indexed: false, card: 'SD13' } });
  engine.ingest({ device: 'tablet-usb', boot: 5, position: 1, at: 73, kind: 'temp-clip', body: { session: 'r4', fragment: 'r4-tmp9', range: { from: 20, to: 26 }, custodian: 'tablet-usb' } });
  const pub = engine.recoveryPublication('r4');
  assert.deepEqual(pub.readableRanges.map((r) => [r.from, r.to, r.digest]), [[0, 12, 'r4-d1']]);
  const byFragment = Object.fromEntries(pub.temporaryClips.map((t) => [t.fragment, t]));
  assert.equal(byFragment['r4-2'].custodian, 'recorder-card:SD13');
  assert.equal(byFragment['r4-tmp9'].custodian, 'tablet-usb');
  assert.equal(pub.card.removable, false);
  assert.equal(pub.handoffAllowed, false);
});

test('换电必须等场次合拢且重叠不超过硬件上界；电池独占不可双许', () => {
  const engine = seededEngine();
  engine.allocatePack('P57', 'red', { sessionId: 'r-open' });
  engine.ingest({ device: 'recorder', boot: 9, position: 1, at: 10, kind: 'segment', body: { session: 'r-open', fragment: 'o1', fromThrough: 0, toThrough: 5, tier: 'voice' } });
  assert.throws(() => engine.planSwap({ pack: 'P57', fromTeam: 'red', toTeam: 'blue', sessionId: 'r-open', overlapSec: 9 }), /OVERLAP_EXCEEDS_HARDWARE_BOUND/);
  assert.throws(() => engine.planSwap({ pack: 'P57', fromTeam: 'red', toTeam: 'blue', sessionId: 'r-open', overlapSec: 3 }), /SESSION_NOT_FINALIZED/);
  engine.ingest({ device: 'recorder', boot: 9, position: 2, at: 12, kind: 'commit', body: { media: 'SD9', session: 'r-open', through: 5, indexDigest: 'o-d', actualAt: 12 } });
  const swap = engine.planSwap({ pack: 'P57', fromTeam: 'red', toTeam: 'blue', sessionId: 'r-open', overlapSec: 3 });
  assert.equal(swap.status, 'planned');
  assert.throws(() => engine.allocatePack('P57', 'blue'), /BATTERY_ALREADY_ALLOCATED/);
  engine.transferAllocation('P57', 'blue');
  assert.equal(engine.allocations.get('P57').team, 'blue');
  assert.throws(() => engine.planSwap({ pack: 'P57', fromTeam: 'red', toTeam: 'blue' }), /ALLOCATION_MISMATCH/);
});

test('实物卡交割每卡恰好一次，并保存配置/耐久/领取代次', () => {
  const engine = new AssuranceEngine({ policy: structuredClone(policy) });
  const env = (position) => ({ device: 'return-desk', boot: 6, position, at: 50, kind: 'card-handoff', body: { handoffKey: 'K1', card: 'SD1', toTeam: 'blue', controllerBoot: 2, effectiveConfig: { mode: 'high' }, durability: { cycles: 12 } } });
  const r1 = engine.ingest(env(1));
  const r2 = engine.ingest(env(2));
  assert.equal(r1.result.duplicate, false);
  assert.equal(r2.result.duplicate, true);
  assert.equal(engine.handoffs.length, 1);
  assert.equal(engine.handoffs[0].controllerBoot, 2);
  assert.equal(engine.handoffs[0].durability.cycles, 12);
});

test('补传必须交代有效配置、耐久记录与领取当时控制器代次', () => {
  const engine = seededEngine(); // recorder 代次 boot=9
  const bf = engine.receiveBackfill({ device: 'recorder', boot: 8, at: 60, kind: 'backfill', body: { claimControllerBoot: 8, effectiveConfig: { mode: 'voice' }, durability: { cycles: 300 }, records: [] } });
  assert.equal(bf.valid, true);
  assert.equal(bf.claimControllerGeneration, 8);
  assert.equal(bf.currentBoot, 9);
  const stale = engine.receiveBackfill({ device: 'recorder', boot: 9, at: 61, kind: 'backfill', body: { claimControllerBoot: 99, config: {}, durability: {} } });
  assert.equal(stale.generationValid, false);
  assert.equal(stale.valid, false);
});

test('新背包的多种供电组合与实际曲线参与能力选择', () => {
  const combo = new AssuranceEngine({ policy: structuredClone(policy) });
  combo.ingest({ device: 'pack-new', boot: 1, position: 1, at: 0, kind: 'power-report', body: { id: 'PN1', combos: [{ id: 'pd9', v: 9, a: 2, maxW: 18, active: true }, { id: 'pd5', v: 5, a: 3, maxW: 15 }], remainingWh: 20 } });
  assert.equal(combo.sources.get('PN1').effectiveCapW, 18);
  assert.equal(evaluatePower(combo.sources.get('PN1'), 14).ok, true);

  const curve = new AssuranceEngine({ policy: structuredClone(policy) });
  curve.ingest({ device: 'pack-new', boot: 1, position: 1, at: 0, kind: 'power-report', body: { id: 'PN2', curve: [{ t: 0, v: 9, a: 2 }, { t: 30, v: 5, a: 1 }], remainingWh: 20 } });
  const src2 = curve.sources.get('PN2');
  assert.equal(src2.curveSummary.minW, 5);
  assert.equal(src2.effectiveCapW, 5);
  assert.equal(evaluatePower(src2, 7).ok, false);
});

test('旗舰争议决策：A/B 时间账、闸门、建议与领取阻挡全部成立', () => {
  const engine = seededEngine();
  const extra = [
    { at: 4, device: 'recorder', kind: 'segment', body: { session: 'r3', fragment: 'r3-07', fromThrough: 0, toThrough: 8, tier: 'high', indexed: true } },
    { at: 18, device: 'recorder', kind: 'segment', body: { session: 'r3', fragment: 'r3-11', fromThrough: 8, toThrough: 20, tier: 'high', indexed: true } },
    { at: 28, device: 'recorder', kind: 'segment', body: { session: 'r3', fragment: 'r3-13', fromThrough: 20, toThrough: 30, tier: 'high', indexed: false } },
  ];
  ingestEvents(engine, [...fixture.events.filter((e) => e.at <= 30), ...extra].sort((a, b) => a.at - b.at));
  engine.ingest({ device: 'return-desk', boot: 6, position: 2, at: 30, kind: 'loan', body: { pack: 'P57', team: 'blue', phase: 'claim-now', planned: 56, urgent: true } });
  const d = engine.assessContested({ at: 30 });
  const [a, b] = d.options;
  assert.equal(a.key, 'A');
  assert.equal(a.timeline.worstCaseCommitAt, 71);
  assert.equal(a.timeline.conservativeNextReadyAt, 79);
  assert.equal(a.timeline.vsPlannedSec, 23);
  assert.equal(a.timeline.vsAllowedLateSec, 6);
  assert.equal(a.committableNow, false); // 超温后 HD 缺新能力读回
  assert.equal(b.key, 'B');
  assert.equal(b.timeline.worstCaseCommitAt, 52);
  assert.equal(b.protectsGuaranteedMinimum, true);
  assert.equal(b.committableNow, true);
  assert.equal(d.recommendation, 'B');
  const blocked = d.claimableAtDecision.find((i) => i.kind === 'power-pack' && i.id === 'P57');
  assert.equal(blocked.ready, false);
  assert.match(blocked.reason, /r3/);
  assert.equal(d.marginBasis.overlapRule.includes('3'), true);
});

test('mergeTierRanges 合并相邻同档区间', () => {
  const merged = mergeTierRanges([
    { from: 0, to: 10, tier: 'high' },
    { from: 10, to: 20, tier: 'high' },
    { from: 20, to: 26, tier: 'voice' },
  ]);
  assert.deepEqual(merged.map((m) => [m.tier, m.from, m.to, m.seconds]), [['high', 0, 20, 20], ['voice', 20, 26, 6]]);
});

test('录音/视频/写卡三段各自维护工作态与最差收尾时间', () => {
  const engine = new AssuranceEngine({ policy: structuredClone(policy) });
  engine.ingest({ device: 'recorder', boot: 9, position: 1, at: 49, kind: 'pipeline', body: { session: 'r3', stages: { audio: { state: 'recording', worstTailSec: 2 }, video: { state: 'recording', worstTailSec: 4 }, card: { state: 'writing', worstTailSec: 2 } } } });
  let pipe = engine.sessions.get('r3').pipeline;
  assert.equal(pipe.audio.state, 'recording');
  assert.equal(pipe.card.worstTailSec, 2);
  engine.ingest({ device: 'recorder', boot: 9, position: 2, at: 50, kind: 'pipeline', body: { session: 'r3', stages: { audio: 'done', video: 'flushed', card: { state: 'index-committed', worstTailSec: 2 } } } });
  pipe = engine.sessions.get('r3').pipeline;
  assert.equal(pipe.audio.state, 'done');
  assert.equal(pipe.video.state, 'flushed');
  assert.equal(pipe.card.state, 'index-committed');
  assert.equal(policy.tiers.voice.pipeline.audio + policy.tiers.voice.pipeline.video + policy.tiers.voice.pipeline.card, 8);
});
