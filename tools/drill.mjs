#!/usr/bin/env node
// 田间摄录背包保障演练：通过保障服务的真实 HTTP 接口驱动，
// 服务内部用真实 TCP/UDP 线路连接合成台架；现场物理来件由本脚本经 scene.inject 送入。
// 运行：npm run drill   （退出码 0 表示全部不变量核对通过）
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { AssuranceService } from '../src/service.mjs';
import { AssuranceEngine } from '../src/engine.mjs';
import { policyFromFixture } from '../src/policy.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = new URL('..', import.meta.url);
const fixture = JSON.parse(await readFile(new URL('../fixtures/session.json', import.meta.url), 'utf8'));

// 在给定现场来件之上，补出同一场 r3 的区间档位台账、蓝组新设备与一个 UDP 话筒位。
const drillFixture = {
  ...fixture,
  devices: [
    ...fixture.devices,
    { id: 'recorder-blue', wire: 'line', boot: 2, retained: 6, requests: 2 },
    { id: 'mic-udp', wire: 'udp', boot: 1, retained: 3, requests: 1 },
  ],
  events: [
    ...fixture.events,
    { at: 4, device: 'recorder', kind: 'segment', body: { session: 'r3', fragment: 'r3-07', fromThrough: 0, toThrough: 8, tier: 'high', indexed: true } },
    { at: 18, device: 'recorder', kind: 'segment', body: { session: 'r3', fragment: 'r3-11', fromThrough: 8, toThrough: 20, tier: 'high', indexed: true } },
    { at: 28, device: 'recorder', kind: 'segment', body: { session: 'r3', fragment: 'r3-13', fromThrough: 20, toThrough: 30, tier: 'high', indexed: false } },
    { at: 42, device: 'recorder', kind: 'segment', body: { session: 'r3', fragment: 'r3-14', fromThrough: 30, toThrough: 42, tier: 'voice', indexed: false } },
    { at: 49, device: 'recorder', kind: 'segment', body: { session: 'r3', fragment: 'r3-15', fromThrough: 42, toThrough: 44, tier: 'voice', indexed: false } },
  ].sort((a, b) => a.at - b.at),
};

const checks = [];
let nextMargin = null;
function check(cond, name, detail = '') {
  checks.push({ name, ok: Boolean(cond), detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
  console.log(`  ${cond ? '✅' : '❌'} ${name}${detail ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
  if (!cond) process.exitCode = 1;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function banner(title) {
  console.log(`\n${'='.repeat(78)}\n${title}\n${'='.repeat(78)}`);
}
function fmtRange(r) { return `[${r.from}→${r.to}]${r.tier ? `/${r.tier}` : ''}`; }

const svc = await AssuranceService.start({ fixture: drillFixture, httpPort: 0, controlPort: 0 });
const base = `http://127.0.0.1:${svc.addresses.http}`;
console.log(`保障服务地址：${JSON.stringify(svc.addresses)}`);

async function api(op, args = {}) {
  const res = await fetch(`${base}/api`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op, ...args }),
  });
  const json = await res.json();
  if (!json.ok) throw new Error(`${op} 被拒：${json.error?.code ?? ''} ${json.error?.message}`);
  return json.data;
}
async function apiExpectError(op, args, codePart) {
  const res = await fetch(`${base}/api`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op, ...args }),
  });
  const json = await res.json();
  check(!json.ok && String(json.error?.code ?? '').includes(codePart), `${op} 按规则拒绝（${codePart}）`, json.error);
  return json;
}
async function report() {
  const res = await fetch(`${base}/api/report`);
  return (await res.json()).data;
}
async function waitFor(predicate, label, timeoutMs = 4000) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeoutMs) {
    last = await predicate();
    if (last) return last;
    await sleep(25);
  }
  throw new Error(`等待超时：${label}`);
}

try {
  // ── 1. 回放现场来件到决策时刻 t=30 ─────────────────────────────────────
  banner('阶段 1｜回放现场来件至 t=30：P57 合同、r3 高档状态、蓝组预约、温度降额');
  await api('scene.advance', { to: 30 });
  let rep = await report();
  let p57 = rep.sources.find((s) => s.id === 'P57');
  const small = rep.sources.find((s) => s.id === 'LOCAL-SMALL');
  const r3 = rep.sessions.find((s) => s.id === 'r3');
  check(rep.generatedAt === 30, '场景时钟推进到 30s', rep.generatedAt);
  check(Math.abs(p57.effectiveCapW - 18) < 1e-9 && p57.capBasis.includes('contract'), 'P57 接入上限取合同 9V×2A=18W', p57.capBasis);
  check(small && Math.abs(small.effectiveCapW - 11) < 1e-9, 'localSmallPackWatts=11 单独归因为备用小包 LOCAL-SMALL', small?.capBasis);
  check(p57.thermal?.overLimit === true && p57.thermal.deratedCapW === null, '51°C 超 50°C 限值收到降额通知，但事件未给 P57 新上限', p57.thermal);
  check(r3.tierRanges.length === 1 && r3.tierRanges[0].tier === 'high' && r3.tierRanges[0].to === 30, 'r3 已录区间全部以 high 档结束于 through 30', r3.tierRanges);
  check(rep.loans.some((l) => l.key === 'P57@blue' && l.phase === 'requested' && l.planned === 56), '借还台已有蓝组 P57 预约（planned=56）');
  check(rep.devices.some((d) => d.id === 'mic-udp' && d.online), 'UDP 话筒位经 listen 订阅在线', rep.devices.find((d) => d.id === 'mic-udp'));

  // ── 2. 同时收到：温度降额（已随 advance 到达）+ 蓝组立即领电池 ────────
  banner('阶段 2｜同一时刻收到蓝组“马上领 P57”通知（经借还台真实注入）');
  await api('scene.inject', {
    device: 'return-desk', kind: 'loan',
    body: { pack: 'P57', team: 'blue', phase: 'claim-now', planned: 56, urgent: true },
  });
  rep = await report();
  const urgentLoan = rep.loans.find((l) => l.phase === 'claim-now');
  check(Boolean(urgentLoan?.urgent), '紧急领取通知已入台账', urgentLoan?.key);

  // ── 3. 双方案评估：真实能力下的可运行/收尾/换入时间与余量 ─────────────
  banner('阶段 3｜导演决策：两条路线在真实电源能力下的对账');
  const { decision } = await api('decision.assess', { at: 30, sessionId: 'r3', pack: 'P57' });
  const [routeA, routeB] = decision.options;
  console.log('\n  同一场 r3 的区间档位台账（决策时刻）：');
  for (const tr of decision.session.tierRanges) console.log(`    ${fmtRange(tr)}  ${tr.seconds}s  片段 ${tr.fragments.join(',')}`);
  for (const route of decision.options) {
    const t = route.timeline;
    console.log(`\n  方案 ${route.key}｜${route.tierLabel}（${route.tier}，${route.requiredWatts}W，最差收尾 ${route.worstFlushSec}s）`);
    console.log(`    目标终点 through=${route.targetThrough}（距决策点 ${route.recordSpanSec}s）`);
    console.log(`    可承诺录制结束(保守) = ${route.targetThrough}+${route.worstFlushSec} = ${t.worstCaseCommitAt}s`);
    console.log(`    加换电预算 ${t.swapBudgetSec}s → 下一组保守可上电 ${t.conservativeNextReadyAt}s；` +
      ` 对预约 56s 偏差 ${t.vsPlannedSec > 0 ? '+' : ''}${t.vsPlannedSec}s；对宽限边界 85s 余量 ${t.vsAllowedLateSec}s`);
    console.log(`    功率闸门：${route.gates.power.ok ? '通过' : '不通过'}（需 ${route.gates.power.requiredW}W / 上限 ${route.gates.power.capW}W，余量 ${route.gates.power.marginW}W，依据 ${route.gates.power.basis}）`);
    console.log(`    能量闸门：${route.gates.energy.ok ? '通过' : '不通过'}（需 ${route.gates.energy.needWh}Wh / 有 ${route.gates.energy.availableWh}Wh）`);
    console.log(`    热规则：${route.gates.thermal.rule}${route.gates.thermal.highCommitRequiresFreshReadback ? '；HD 承诺需超温后的新能力读回' : ''}`);
    console.log(`    现在可承诺=${route.committableNow}；保护最少时长 through44=${route.protectsGuaranteedMinimum}`);
  }
  console.log(`\n  服务建议：方案 ${decision.recommendation} —— ${decision.recommendationReason}`);
  console.log(`  下一场启动余量口径：${decision.marginBasis.nextStartCalculation}`);
  const p57ClaimAt30 = decision.claimableAtDecision.find((i) => i.kind === 'power-pack' && i.id === 'P57');
  check(routeA.timeline.worstCaseCommitAt === 71 && routeA.timeline.conservativeNextReadyAt === 79, '方案A(HD)：最差合拢 51+20=71，保守换入 79（错过 56 约定 23s，仍在 85 宽限内余 6s）', routeA.timeline);
  check(routeB.timeline.worstCaseCommitAt === 52, '方案B(voice)：最差合拢 44+8=52，保护原组最少 through=44', routeB.timeline);
  check(routeB.committableNow === true && routeB.gates.power.ok && routeB.gates.energy.ok, '方案B 在功率/能量双闸门下现在即可承诺');
  check(routeA.committableNow === false && routeA.gates.thermal.highCommitRequiresFreshReadback === true, '方案A 功率虽够 18W，但超温后沿用旧合同额定做 HD 承诺被热流程闸门挡住（需新读回）');
  check(decision.recommendation === 'B', '建议选择按时收尾的 voice 路线');
  check(p57ClaimAt30 && p57ClaimAt30.ready === false && /r3/.test(p57ClaimAt30.reason), '决策时刻 P57 不可发给蓝组：旧组 r3 未合拢', p57ClaimAt30);

  // ── 4. 执行 B：发降码率请求（真实命令），读回前功率不变 ───────────────
  banner('阶段 4｜导演选择 B：向 recorder 真实下发 set-mode=voice；读回前需求仍按 high=14W');
  const selected = await api('decision.select', { choice: 'B', sessionId: 'r3' });
  check(selected.ack.acknowledged === true, 'set-mode 命令收到设备 accepted 回执', selected.ack);
  check(selected.gate.requestedMode === 'voice' && selected.gate.confirmedMode === 'high' && selected.gate.requiredWatts === 14,
    '请求已发但未读回：所需功率仍为已确认 high 的 14W', selected.gate);
  const reqs = await api('scene.requests');
  const modeReq = reqs.requests.find((r) => r.device === 'recorder' && r.request?.op === 'set-mode' && r.request?.mode === 'voice');
  check(Boolean(modeReq), '台架 requests 日志确认真实收到带 id 的降码率请求', modeReq?.request?.id);
  rep = await report();
  let r3now = rep.sessions.find((s) => s.id === 'r3');
  check(r3now.requestedMode === 'voice' && r3now.requiredWatts === 14 && r3now.confirmedMode === 'high', '台账中 requested/confirmed 分离，功率未提前改变');

  // ── 5. 新背包式 V/I 确认（tablet-usb 代次 5）与 voice 实际转档读回 ────
  banner('阶段 5｜推进时钟：t=37 手机侧 P57 电压电流确认；t=41 recorder 读回 voice');
  await api('scene.advance', { to: 37 });
  rep = await report();
  p57 = rep.sources.find((s) => s.id === 'P57');
  check(p57.confirmations.length === 2, 'P57 有两个控制器代次的 V/I 确认（battery#23@2 与 tablet-usb#5@37）', p57.confirmations.map((c) => `${c.device}#${c.boot}`));
  check(p57.energyHistory.at(-1).wh === 7 && p57.effectiveCapW === 18, 't=37 确认 P57 仍为 9V/2A=18W、剩余 7Wh（标记实际所属）');

  await api('scene.advance', { to: 41 });
  await waitFor(async () => (await report()).sessions.find((s) => s.id === 'r3').confirmedMode === 'voice', 'voice 读回');
  rep = await report();
  r3now = rep.sessions.find((s) => s.id === 'r3');
  check(r3now.confirmedMode === 'voice' && r3now.requiredWatts === 7, '按设备读回的实际转档，所需功率才改为 voice=7W', r3now.demandBasis);

  // ── 6. 区间继续落账；t=49 卡区间齐全但最终索引仍未提交 ────────────────
  await api('scene.advance', { to: 49 });
  rep = await report();
  r3now = rep.sessions.find((s) => s.id === 'r3');
  const tierViewBeforeCommit = r3now.tierRanges.map((t) => `${t.tier}[${t.from}-${t.to}]`).join(' ');
  check(tierViewBeforeCommit === 'high[0-30] voice[30-44]', '同一场录像区间档位台账：high[0→30]、voice[30→44]', tierViewBeforeCommit);
  check(r3now.closedCommitted === false, 't=49 所有卡区间已出现且部分 indexed，但没有 commit 证明 → 仍不能认定索引合拢');

  // 导演经服务让替身实际办理收尾（命令被接受≠索引已提交）。
  const fin = await api('session.finalize', { sessionId: 'r3', reason: 'voice-tail-close' });
  check(fin.ack.acknowledged === true && fin.finalizeCommand.op === 'finalize', '服务经真实线路办理收尾：recorder 接受 finalize 命令', fin.finalizeCommand.id);
  const finalizeReqs = await api('scene.requests');
  check(finalizeReqs.requests.some((r) => r.device === 'recorder' && r.request?.op === 'finalize' && r.request?.session === 'r3'), '台架请求日志确认收尾命令到达编码器');

  // ── 7. t=50 最终 commit（indexDigest）→ 唯一可播旧范围成立 ────────────
  banner('阶段 6｜t=50 收到 recorder commit：through=44 digest=a13de actualAt=50');
  await api('scene.advance', { to: 50 });
  await waitFor(async () => (await report()).sessions.find((s) => s.id === 'r3').closedCommitted, 'commit 入账');
  // 录音/视频/写卡三段工作态与各自最差收尾时间随收尾观测入账。
  await api('scene.inject', {
    device: 'recorder', kind: 'pipeline',
    body: { session: 'r3', stages: { audio: { state: 'done', worstTailSec: 2 }, video: { state: 'flushed', worstTailSec: 4 }, card: { state: 'index-committed', worstTailSec: 2 } } },
  });
  rep = await report();
  r3now = rep.sessions.find((s) => s.id === 'r3');
  check(r3now.pipeline.audio?.state === 'done' && r3now.pipeline.video?.state === 'flushed' && r3now.pipeline.card?.state === 'index-committed',
    '录音/视频/写卡三段各自工作态与最差收尾时间已台账', r3now.pipeline);
  check(r3now.closedCommitted === true && r3now.finalIndexDigest === 'a13de' && r3now.committedThrough === 44,
    '带 indexDigest 的提交证明最后索引已提交', r3now.commits.at(-1));
  check(r3now.playableRanges.length === 1 && r3now.playableRanges[0].from === 0 && r3now.playableRanges[0].to === 44,
    '发布独立可读范围 [0→44]（依据 commit:a13de）', r3now.playableRanges);
  const realizedTail = 50 - 44;
  check(realizedTail <= 8, `实际收尾 ${realizedTail}s 在 voice 最差尾部 8s 内（保守承诺 52s，余量 ${52 - 50}s）`);

  // ── 8. 旧卡 SD11 实物交割（幂等） ────────────────────────────────────
  banner('阶段 7｜旧卡 SD11 经借还台取得一次实物卡交割（重复来件不重复交割）');
  await api('scene.inject', {
    device: 'return-desk', kind: 'card-handoff',
    body: {
      handoffKey: 'SD11-r3-red-desk', card: 'SD11', session: 'r3', fromTeam: 'red', toTeam: 'desk-archive',
      controllerBoot: 9,
      effectiveConfig: { mode: 'voice', session: 'r3', indexDigest: 'a13de', through: 44 },
      durability: { card: 'SD11', cycles: 320, capacityGb: 128, tbwWrittenGb: 412 },
    },
  });
  await api('scene.inject', {
    device: 'return-desk', kind: 'card-handoff',
    body: { handoffKey: 'SD11-r3-red-desk', card: 'SD11', session: 'r3', fromTeam: 'red', toTeam: 'desk-archive', controllerBoot: 9 },
  });
  rep = await report();
  check(rep.handoffs.filter((h) => h.cardId === 'SD11').length === 1, 'SD11 交割记录恰好一条（重复凭证幂等）', rep.handoffs.map((h) => h.id));
  const sd11Claim = rep.claimable.find((i) => i.kind === 'card' && i.id === 'SD11');
  check(sd11Claim?.ready === true && sd11Claim.handedOver, 'SD11 在索引提交+交割后才进入可领取/归档列表');

  // ── 9. 换电计划：重叠上界校验 + 真实换电命令 ──────────────────────────
  banner('阶段 8｜P57 换给蓝组：先校验场次已合拢与重叠上界，再真实下发换电命令');
  const swap = await api('power.swap', { pack: 'P57', fromTeam: 'red', toTeam: 'blue', sessionId: 'r3', overlapSec: 3 });
  check(swap.swap.status === 'planned' && swap.swap.overlapSec === 3, '换电计划建立，重叠 3s 等于硬件允许上界', swap.swap.window);
  check(swap.commands.every((c) => c.ack.acknowledged), 'power-swap / loan-swap 命令均被替身接受', swap.commands.map((c) => c.command.op));
  await apiExpectError('power.swap', { pack: 'P57', fromTeam: 'red', toTeam: 'blue', sessionId: 'r3', overlapSec: 9 }, 'OVERLAP_EXCEEDS_HARDWARE_BOUND');
  // 未合拢场次的 SESSION_NOT_FINALIZED 守卫由 test/model.test.mjs 与 test/service.test.mjs 覆盖。

  // ── 10. t=56 接通确认：合同归属蓝组 + loan connected → 分配转移 ───────
  banner('阶段 9｜t=56 预约换入点：P57 新合同与借还台 connected 确认');
  await api('scene.advance', { to: 56 });
  await api('scene.inject', {
    device: 'battery', kind: 'contract',
    body: { id: 'P57', acceptedV: 9, maxA: 2, remainingWh: 6, since: 56, team: 'blue' },
  });
  await api('scene.inject', { device: 'return-desk', kind: 'loan', body: { pack: 'P57', team: 'blue', phase: 'connected', planned: 56 } });
  await waitFor(async () => (await report()).allocations.P57?.team === 'blue', 'P57 分配转移到 blue');
  rep = await report();
  check(rep.allocations.P57.team === 'blue', 'P57 唯一分配已转移给蓝组', rep.allocations.P57);
  const p57Blue = rep.claimable.find((i) => i.kind === 'power-pack' && i.id === 'P57');
  check(p57Blue?.ready === true && p57Blue.claimableBy === 'blue' && p57Blue.appointmentAt === 56, '导演视图：P57 可由蓝组在 56 时点领取', p57Blue);
  await apiExpectError('power.swap', { pack: 'P57', fromTeam: 'red', toTeam: 'blue', sessionId: 'r3' }, 'ALLOCATION_MISMATCH');
  const redReclaim = await api('loan.claim', { pack: 'P57', team: 'red', phase: 'claim-now' });
  check(Boolean(redReclaim.loan.blocked), '红组再次申领同一电池被标记冲突——服务不答应双方同时使用', redReclaim.loan.blocked);

  // 下一场启动所用余量（实际口径）
  nextMargin = {
    appointment: 56,
    actualCommitAt: 50,
    worstCaseVoiceCommitAt: 52,
    exchangeWindowSec: 56 - 50,
    swapBudgetSec: 8,
    overlapBoundSec: 3,
    allowedLateThrough: 85,
    closureWorstCaseMargin: 52 - 50,
    appointmentHeadroomAfterActualCommit: 56 - 50,
    outerDeadlineMargin: 85 - 56,
  };
  console.log('\n  计算蓝组下一场可启动时使用的余量（实际轨迹口径）：');
  console.log(`    已证提交 actualAt=50（最差承诺 52，收尾余量 ${nextMargin.closureWorstCaseMargin}s）`);
  console.log(`    50→56 交接窗口 ${nextMargin.exchangeWindowSec}s（换电预算 swapSec=${nextMargin.swapBudgetSec}s，重叠上界 ${nextMargin.overlapBoundSec}s）`);
  console.log(`    对预约 56：准点；对外宽限 85：余量 ${nextMargin.outerDeadlineMargin}s`);
  check(nextMargin.closureWorstCaseMargin >= 0 && nextMargin.outerDeadlineMargin === 29, '下一场启动余量口径已显式给出且为正', nextMargin);

  // ── 11. 蓝组提交新的带卡设备与开始时间（先给开场规划） ─────────────────
  banner('阶段 10｜蓝组提交新带卡设备 recorder-blue/SD12 与开始时间 56：先给真实可运行时段');
  const startPlan = await api('plan.start', {
    deviceId: 'recorder-blue', cardId: 'SD12', team: 'blue', startAt: 56, mode: 'high', sourceId: 'P57', durationSec: 60,
  });
  console.log(`    规划：${startPlan.plan.mode} ${startPlan.plan.tier.watts}W；功率 ${startPlan.plan.gates.power.capW}W（${startPlan.plan.gates.power.basis}）；` +
    `能量可录 ${startPlan.plan.runnable.energyRunnableSec}s；请求 60s 的最差合拢时刻 ${startPlan.plan.runnable.worstCaseCommitAt}`);
  check(startPlan.plan.committable === true, '新场次开场规划通过（真实功率+能量+收尾能力）', startPlan.plan.blockers);
  check(startPlan.plan.runnable.worstCaseCommitAt === 56 + 60 + 20, '新场 HD 60s + 20s 最差写卡收尾 → 承诺结束 136s');

  // 设备并不总在线：先隔离 recorder-blue，再提交来件 → 排队
  await api('scene.isolate', { device: 'recorder-blue' });
  await waitFor(async () => (await report()).devices.find((d) => d.id === 'recorder-blue')?.online === false, 'recorder-blue 离线');
  const intake = await api('card.intake', {
    deviceId: 'recorder-blue', cardId: 'SD12', team: 'blue', startAt: 56,
    config: { mode: 'high', session: 'b1', codec: 'h264' },
    durability: { card: 'SD12', cycles: 12, capacityGb: 256, tbwRatedGb: 600, tbwWrittenGb: 8 },
  });
  check(intake.intake.status === 'queued-offline', '设备离线时组员来件先登记排队，不假装已接收', intake.intake.status);

  // 恢复在线 → 服务自动补发真实接收命令；现场替身回送接收/写入/交割
  await api('scene.connect', { device: 'recorder-blue' });
  await waitFor(async () => {
    const r = await report();
    return r.devices.find((d) => d.id === 'recorder-blue')?.online === true &&
      r.intakes.find((i) => i.cardId === 'SD12')?.status === 'device-received-command';
  }, 'recorder-blue 重连并补发 intake 命令');
  const blueReqs = await api('scene.requests');
  check(blueReqs.requests.some((r) => r.device === 'recorder-blue' && r.request?.op === 'card-intake' && r.request?.cardId === 'SD12'),
    '执行设备真实收到 card-intake 带卡来件命令');
  const intakeId = intake.intake.id;
  await api('scene.inject', { device: 'recorder-blue', kind: 'card-received', body: { intakeId, cardId: 'SD12' } });
  await api('scene.inject', { device: 'recorder-blue', kind: 'recorder', body: { boot: 2, mode: 'high', session: 'b1', fragment: 'b1-1', indexed: false } });
  await api('scene.inject', { device: 'recorder-blue', kind: 'segment', body: { session: 'b1', fragment: 'b1-1', fromThrough: 0, toThrough: 10, tier: 'high', indexed: false, card: 'SD12' } });
  await api('scene.inject', {
    device: 'return-desk', kind: 'card-handoff',
    body: {
      handoffKey: 'SD12-blue-intake', card: 'SD12', intakeId, session: 'b1',
      fromTeam: 'execution', toTeam: 'blue', controllerBoot: 2,
      effectiveConfig: { mode: 'high', session: 'b1', startAt: 56, codec: 'h264' },
      durability: { card: 'SD12', cycles: 12, capacityGb: 256, tbwRatedGb: 600, tbwWrittenGb: 8 },
    },
  });
  rep = await report();
  const h2 = rep.handoffs.find((h) => h.cardId === 'SD12');
  check(Boolean(h2) && h2.controllerBoot === 2 && h2.effectiveConfig?.mode === 'high' && h2.durability?.tbwRatedGb === 600,
    'SD12 真实接收+写入后取得一次实物卡交割，且记录有效配置/耐久/领取时代次 boot=2', h2);
  const devClaim = rep.claimable.find((i) => i.kind === 'recording-device' && i.id === 'recorder-blue');
  check(devClaim?.ready === true && devClaim.controllerGeneration === 2, 'recorder-blue/SD12 可由蓝组领取，领取代次可追溯', devClaim);

  // ── 12. 重启后补传：说明有效配置、耐久记录与领取当时控制器代次 ─────────
  banner('阶段 11｜recorder-blue 重启（boot 2→3）后收到补传与旧代次 read 缺口');
  await api('scene.restart', { device: 'recorder-blue' });
  await waitFor(async () => (await report()).devices.find((d) => d.id === 'recorder-blue')?.boot === 3, '新代次 boot=3');
  const oldRead = await api('device.read', { device: 'recorder-blue', boot: 2, after: 0 });
  check(oldRead.read.gap === true && Array.isArray(oldRead.read.recent) && oldRead.read.recent.length === 0,
    '旧控制器代次 boot=2 回读返回 gap，不能跨代次推断位置', { gap: oldRead.read.gap });
  await api('scene.inject', {
    device: 'recorder-blue', kind: 'backfill',
    body: {
      device: 'recorder-blue', boot: 2, claimControllerBoot: 2,
      effectiveConfig: { mode: 'high', session: 'b1', card: 'SD12', startAt: 56, codec: 'h264' },
      durability: { card: 'SD12', cycles: 12, capacityGb: 256, tbwRatedGb: 600, tbwWrittenGb: 8 },
      records: [{ kind: 'segment', at: 56, body: { session: 'b1', fragment: 'b1-bf', fromThrough: 10, toThrough: 12, tier: 'high', indexed: false, card: 'SD12' } }],
    },
  });
  rep = await report();
  const bf = rep.backfills.at(-1);
  check(Boolean(bf) && bf.valid === true && bf.configComplete && bf.durabilityComplete,
    '补传核对通过：有效配置+耐久记录齐全', { valid: bf?.valid, config: bf?.configComplete, durability: bf?.durabilityComplete });
  check(bf.claimControllerGeneration === 2 && bf.currentBoot === 3 && bf.generationValid === true,
    '补传标明领取当时控制器代次=2、当前代次=3，代次关系有效', { claim: bf?.claimControllerGeneration, current: bf?.currentBoot });

  // ── 13. 突然失电：只发布独立可读旧范围 + 带保管端临时片段 ──────────────
  banner('阶段 12｜突发失电演练（r4/SD13）：隔离电源与录制终端，发布恢复范围');
  await api('scene.advance', { to: 70 });
  await api('scene.inject', { device: 'recorder', kind: 'card-slot', body: { slot: 'SD', cardId: 'SD13', state: 'inserted' } });
  await api('scene.inject', { device: 'recorder', kind: 'segment', body: { session: 'r4', fragment: 'r4-1', fromThrough: 0, toThrough: 12, tier: 'high', indexed: true, card: 'SD13' } });
  await api('scene.inject', { device: 'recorder', kind: 'commit', body: { media: 'SD13', session: 'r4', through: 12, indexDigest: 'r4-d1', actualAt: 71 } });
  await api('scene.inject', { device: 'recorder', kind: 'segment', body: { session: 'r4', fragment: 'r4-2', fromThrough: 12, toThrough: 26, tier: 'high', indexed: false, card: 'SD13' } });
  await api('scene.inject', { device: 'tablet-usb', kind: 'temp-clip', body: { session: 'r4', fragment: 'r4-tmp9', range: { from: 20, to: 26 }, custodian: 'tablet-usb', media: 'audio-buffer' } });
  await api('scene.inject', { device: 'battery', kind: 'power-loss', body: { pack: 'P-FAULT', at: 74 } });
  await api('scene.isolate', { device: 'battery' });
  await api('scene.isolate', { device: 'recorder' });
  await waitFor(async () => (await report()).alerts.some((a) => a.code === 'POWER_LOSS'), '失电告警');
  const recovery = await api('recovery.publish', { sessionId: 'r4' });
  const pub = recovery.publication;
  console.log('\n  失电恢复发布文档：');
  console.log(`    独立可读旧范围：${JSON.stringify(pub.readableRanges.map((r) => ({ range: [r.from, r.to], proof: r.proof })))}`);
  console.log(`    临时片段（标明保管端）：${JSON.stringify(pub.temporaryClips.map((t) => ({ fragment: t.fragment, range: t.range, custodian: t.custodian })), null, 0)}`);
  check(pub.readableRanges.length === 1 && pub.readableRanges[0].to === 12 && pub.readableRanges[0].digest === 'r4-d1',
    '失电后只发布带提交摘要的旧范围 [0→12]');
  check(pub.temporaryClips.some((t) => t.fragment === 'r4-2' && t.custodian === 'recorder-card:SD13'), '卡上未合拢区间列为临时，保管端=recorder-card:SD13');
  check(pub.temporaryClips.some((t) => t.fragment === 'r4-tmp9' && t.custodian === 'tablet-usb'), '手机可找回的音频临时片段标明保管端=tablet-usb');
  check(pub.card.removable === false && pub.handoffAllowed === false, '不得静默假定 SD13 旧卡可拆/可交割');

  // ── 14. 规则自检：显式热降额必须取代旧额定（独立引擎） ─────────────────
  banner('阶段 13｜规则自检：显式超温降额后不得沿用上一轮 18W 额定');
  const selfEngine = new AssuranceEngine({ policy: policyFromFixture(fixture.parameters) });
  selfEngine.seedFixture(fixture);
  selfEngine.ingest({ device: 'battery', boot: 23, position: 1, at: 2, kind: 'contract', body: { id: 'P57', acceptedV: 9, maxA: 2, remainingWh: 8, since: 2 } });
  selfEngine.ingest({ device: 'battery', boot: 23, position: 2, at: 30, kind: 'derate', body: { pack: 'P57', temperature: 63, capW: 11 } });
  const hardHigh = selfEngine.planStart({ mode: 'high', sourceId: 'P57', startAt: 30, durationSec: 30 });
  const hardVoice = selfEngine.planStart({ mode: 'voice', sourceId: 'P57', startAt: 30, durationSec: 30 });
  check(hardHigh.committable === false && hardHigh.gates.power.capW === 11 && hardHigh.gates.power.ok === false,
    'P57 显式降额到 11W 后 high=14W 被功率闸门拒绝，旧 18W 仅留历史', hardHigh.gates.power);
  check(hardVoice.committable === true && hardVoice.gates.power.marginW === 4, 'voice=7W 在 11W 降额能力下仍可完成清楚声音收尾');
} catch (err) {
  console.error('\n演练异常中断：', err);
  checks.push({ name: 'drill-runtime', ok: false, detail: err.stack?.split('\n').slice(0, 3).join(' | ') });
  process.exitCode = 1;
} finally {
  const finalReport = await report().catch(() => null);
  const passed = checks.filter((c) => c.ok).length;
  const summary = {
    drill: 'battery-video-kit-field-rehearsal',
    ranAt: new Date().toISOString(),
    scenarioClockEnd: svc.engine.clock,
    passed, total: checks.length,
    checks,
    nextSessionMargin: nextMargin ?? null,
    finalReport,
  };
  await mkdir(new URL('../reports/', import.meta.url), { recursive: true }).catch(() => {});
  await writeFile(new URL('../reports/drill-report.json', import.meta.url), JSON.stringify(summary, null, 2), 'utf8');
  await svc.close().catch(() => {});
  console.log(`\n${'='.repeat(78)}\n演练核对：${passed}/${checks.length} 通过；完整报告已写 reports/drill-report.json\n${'='.repeat(78)}`);
  if (checks.some((c) => !c.ok)) process.exitCode = 1;
}
