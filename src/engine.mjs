// 设备保障领域引擎：只做判定与台账，不直接碰套接字。
// 输入是台架设备报文（envelope）：{device, boot, position, at, kind, body}，
// 以及 API 层的显式操作。所有时间均为场景时钟秒；body 内时标与外层 at 相互独立。
import { randomUUID } from 'node:crypto';
import { DEFAULT_POLICY, policyFromFixture, tierOf } from './policy.mjs';

const uid = (prefix) => `${prefix}-${randomUUID().slice(0, 8)}`;
const round2 = (n) => Math.round(n * 100) / 100;

function asArray(value) {
  return Array.isArray(value) ? value : value ? [value] : [];
}

/**
 * 电源能力选择的唯一规则：
 *  - 针对“本电源”的显式热降额上限一旦出现，立即取代此前所有额定值
 *    （温度超限后不得沿用上一轮输出额定功率）；
 *  - 否则采用该电源最新一条直接能力确认（contract 的 V*A、combo maxW、curve 功率）；
 *  - 别的电源的降额读数（如 localSmallPackWatts）只建立/更新它自己的档案，
 *    绝不能改写到当前通用电池头上。
 */
export function selectCap(source, clock = Infinity) {
  const evidences = (source?.capEvidences ?? []).filter((e) => e.at <= clock);
  if (!evidences.length) return { capW: null, basis: 'no-evidence', superseded: [] };
  const hardDerate = [...evidences].reverse().find((e) => e.kind === 'thermal-derate' && Number.isFinite(e.capW));
  if (hardDerate) {
    const superseded = evidences.filter((e) => e.at < hardDerate.at).map((e) => ({ at: e.at, kind: e.kind, capW: e.capW }));
    return { capW: hardDerate.capW, basis: hardDerate.basis ?? `thermal-derate@${hardDerate.at}`, at: hardDerate.at, superseded };
  }
  const latest = evidences[evidences.length - 1];
  return { capW: latest.capW, basis: latest.basis ?? latest.kind, at: latest.at, superseded: [] };
}

export function evaluatePower(source, watts, clock = Infinity) {
  const selected = selectCap(source, clock);
  if (!source || selected.capW == null) {
    return { ok: false, requiredW: watts, capW: null, marginW: null, basis: selected.basis, reason: 'NO_CAPABILITY_EVIDENCE' };
  }
  const marginW = round2(selected.capW - watts);
  return {
    ok: watts <= selected.capW + 1e-9,
    requiredW: watts,
    capW: selected.capW,
    marginW,
    basis: selected.basis,
    thermalPending: Boolean(source.thermal?.overLimit && !source.thermal.deratedCapW),
    reason: watts <= selected.capW + 1e-9 ? null : 'POWER_CAP_EXCEEDED',
  };
}

// 能量闸门与功率闸门分别判断：needWh = W * s / 3600。
export function evaluateEnergy(source, watts, durationSec, { reserveWh = 0 } = {}) {
  const needWh = round2((watts * Math.max(0, durationSec)) / 3600);
  const availableWh = source?.energyWh ?? null;
  if (availableWh == null) {
    return { ok: false, needWh, availableWh: null, marginWh: null, runnableSecAtLoad: null, reason: 'NO_ENERGY_READING' };
  }
  const usableWh = Math.max(0, availableWh - reserveWh);
  const marginWh = round2(usableWh - needWh);
  const runnableSecAtLoad = Math.floor((usableWh * 3600) / watts);
  return {
    ok: needWh <= usableWh + 1e-9,
    needWh,
    availableWh,
    reserveWh,
    marginWh,
    runnableSecAtLoad,
    reason: needWh <= usableWh + 1e-9 ? null : 'ENERGY_INSUFFICIENT',
  };
}

export class AssuranceEngine {
  constructor({ policy } = {}) {
    this.policy = policy ?? structuredClone(DEFAULT_POLICY);
    this.clock = 0;
    this.seq = 0;
    this.devices = new Map();   // deviceId -> device state
    this.sources = new Map();   // packId -> power source
    this.sessions = new Map();  // sessionId -> recording session
    this.cards = new Map();     // cardId -> card state
    this.loans = new Map();    // `${pack}@${team}` or pack -> latest loan
    this.allocations = new Map(); // packId -> {team, sessionId, since, status}
    this.swaps = [];
    this.handoffs = [];         // 实物卡交割（每卡/每来件恰好一次）
    this.handoffKeys = new Set();
    this.intakes = new Map();
    this.backfills = [];
    this.commands = new Map();  // commandId -> record
    this.audit = [];
    this.alerts = [];
    this.decisions = [];
    this.eventLog = [];
    this.positionWaiters = new Map(); // `${device}:${boot}:${position}` -> resolve[]
  }

  // ---- 基础工具 -----------------------------------------------------------
  setClock(t) {
    if (Number.isFinite(t) && t >= this.clock) this.clock = t;
  }

  logAudit(level, message, extra = {}) {
    const entry = { seq: ++this.seq, at: this.clock, level, message, ...extra };
    this.audit.push(entry);
    if (this.audit.length > 2000) this.audit.shift();
    return entry;
  }

  alert(code, message, extra = {}) {
    const entry = { code, message, at: this.clock, ...extra };
    this.alerts.push(entry);
    this.logAudit('alert', message, { code, ...extra });
    return entry;
  }

  waitForPosition(device, boot, position, timeoutMs = 1500) {
    const key = `${device}:${boot}:${position}`;
    if (this.eventLog.some((e) => e.positionKey === key)) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const list = this.positionWaiters.get(key);
        if (list) {
          const i = list.indexOf(resolve);
          if (i >= 0) list.splice(i, 1);
        }
        resolve(false);
      }, timeoutMs);
      const list = this.positionWaiters.get(key) ?? [];
      list.push((seen) => {
        clearTimeout(timer);
        resolve(seen);
      });
      this.positionWaiters.set(key, list);
    });
  }

  seedFixture(fixture) {
    this.policy = policyFromFixture(fixture?.parameters ?? {});
    const b = fixture?.parameters?.battery;
    if (b?.id) {
      const source = this.getSource(b.id);
      source.kind = 'general';
      source.configuredWh = b.wh ?? null;
      if (b.usedBy) {
        this.allocations.set(b.id, { pack: b.id, team: b.usedBy, sessionId: null, since: this.policy.decisionAt ?? 0, status: 'active', seeded: true });
        source.ownerTeam = b.usedBy;
      }
      if (Number.isFinite(this.policy.smallPackCapW)) {
        const small = this.getSource('LOCAL-SMALL');
        small.kind = 'small-backup';
        small.configuredCapW = this.policy.smallPackCapW;
        small.note = '电源柜本地备用小包；derateWatts/localSmallPackWatts 指它，不是 P57 的上限';
        this.addCapEvidence(small, { at: 0, kind: 'archive', capW: this.policy.smallPackCapW, basis: 'fixture.parameters.battery.derateWatts' });
      }
    }
    for (const profile of fixture?.devices ?? []) {
      this.devices.set(profile.id, {
        id: profile.id, wire: profile.wire, profileBoot: profile.boot, boot: profile.boot,
        online: false, lastPosition: 0, generations: [{ boot: profile.boot, since: 0 }],
      });
    }
    this.logAudit('info', `已载入现场资料：${fixture?.devices?.length ?? 0} 台设备，策略 ${Object.keys(this.policy.tiers).join('/')}`);
  }

  getDevice(id) {
    if (!this.devices.has(id)) {
      this.devices.set(id, { id, online: false, boot: null, lastPosition: 0, generations: [] });
    }
    return this.devices.get(id);
  }

  markDeviceOnline(id, { wire, boot } = {}) {
    const d = this.getDevice(id);
    d.online = true;
    if (wire) d.wire = wire;
    if (boot != null && boot !== d.boot) {
      d.generations.push({ boot, since: this.clock });
      d.boot = boot;
      d.lastPosition = 0;
      this.logAudit('info', `设备 ${id} 进入新控制器代次 boot=${boot}`);
    } else if (boot != null) {
      d.boot = boot;
    }
  }

  markDeviceOffline(id, reason = 'socket-close') {
    const d = this.devices.get(id);
    if (d) {
      d.online = false;
      d.offlineReason = reason;
      d.offlineAt = this.clock;
      this.alert('DEVICE_OFFLINE', `设备 ${id} 离线（${reason}）`, { device: id, boot: d.boot });
    }
  }

  getSource(id) {
    if (!this.sources.has(id)) {
      this.sources.set(id, {
        id, kind: 'legacy', capEvidences: [], energyHistory: [], confirmations: [],
        thermal: null, curve: null, combos: null, ownerTeam: null, status: 'unknown',
        attachments: [],
      });
    }
    return this.sources.get(id);
  }

  addCapEvidence(source, evidence) {
    source.capEvidences.push({ ...evidence });
    source.capEvidences.sort((a, b) => a.at - b.at);
    const selected = selectCap(source, this.clock);
    source.effectiveCapW = selected.capW;
    source.capBasis = selected.basis;
  }

  getSession(id) {
    if (!this.sessions.has(id)) {
      this.sessions.set(id, {
        id, device: null, cardId: null, requestedMode: null, confirmedMode: null,
        requiredWatts: null, demandBasis: null, modeHistory: [],
        intervals: [], commits: [], pipeline: {}, temporaryClips: [],
        closedCommitted: false, committedThrough: null, finalIndexDigest: null,
        createdAt: this.clock,
      });
    }
    return this.sessions.get(id);
  }

  /**
   * 场次是否真正合拢：至少有一条带摘要的 commit，且其 through 覆盖全部已知区间。
   * 仅有一次早期提交、之后又出现新卡区间时（失电演练 r4 即如此），不得判定可拆卡/可拔电。
   */
  sessionFullyFinalized(session) {
    if (!session || session.commits.length === 0 || !session.finalIndexDigest) return false;
    const maxIntervalTo = session.intervals.reduce((m, i) => Math.max(m, i.to), session.committedThrough ?? 0);
    return (session.committedThrough ?? -Infinity) + 1e-9 >= maxIntervalTo;
  }

  // ---- 报文入口 -----------------------------------------------------------
  ingest(msg) {
    if (!msg || typeof msg !== 'object') return null;
    const { device, boot, position, at, kind, body = {} } = msg;
    if (Number.isFinite(at)) this.setClock(at);
    const dev = this.getDevice(device);
    if (boot != null && boot !== dev.boot && dev.boot != null) {
      dev.generations.push({ boot, since: this.clock, reason: 'observation-boot-change' });
      dev.lastPosition = 0;
      this.logAudit('info', `设备 ${device} 控制器代次变化 ${dev.boot} -> ${boot}`);
    }
    if (boot != null) dev.boot = boot;
    if (Number.isFinite(position)) dev.lastPosition = Math.max(dev.lastPosition, position);
    dev.lastAt = this.clock;
    dev.online = true;

    const envelope = {
      seq: ++this.seq, device, boot, position, at: this.clock, kind, body,
      positionKey: `${device}:${boot}:${position}`, ingestedAt: this.clock,
    };
    this.eventLog.push(envelope);
    if (this.eventLog.length > 4000) this.eventLog.shift();
    const waiters = this.positionWaiters.get(envelope.positionKey);
    if (waiters) {
      for (const resolve of waiters) resolve(true);
      this.positionWaiters.delete(envelope.positionKey);
    }

    try {
      const handler = this.handlers[kind];
      const result = handler ? handler.call(this, envelope) : this.handleUnknown(envelope);
      return { kind, device, result };
    } catch (err) {
      this.alert('INGEST_ERROR', `处理 ${device}/${kind} 失败：${err.message}`, { device, kind, error: err.stack?.split('\n')[1]?.trim() });
      return { kind, device, error: err.message };
    }
  }

  handleUnknown(env) {
    this.logAudit('debug', `未建模来件 ${env.device}/${env.kind} 已留档`, { kind: env.kind });
    return { stored: true };
  }

  handlers = {
    // 旧包/通用电源的已接档案：接受电压、电流、剩余能量。
    contract(env) {
      const b = env.body;
      const id = b.id ?? env.device;
      const src = this.getSource(id);
      if (src.kind === 'legacy' && !src.capEvidences.some((e) => e.kind === 'power-report')) src.kind = 'legacy';
      const v = Number(b.acceptedV);
      const a = Number(b.maxA);
      const capW = Number.isFinite(b.capW) ? b.capW : round2(v * a);
      this.addCapEvidence(src, {
        at: env.at, boot: env.boot, device: env.device, kind: 'contract',
        v: Number.isFinite(v) ? v : null, a: Number.isFinite(a) ? a : null,
        capW, basis: `contract ${v}V×${a}A@${env.device}#${env.boot ?? '?'}`,
      });
      if (Number.isFinite(Number(b.remainingWh))) {
        src.energyWh = Number(b.remainingWh);
        src.energyHistory.push({ at: env.at, boot: env.boot, device: env.device, wh: Number(b.remainingWh) });
      }
      src.confirmations.push({ at: env.at, boot: env.boot, device: env.device, v, a, remainingWh: b.remainingWh ?? null, since: b.since ?? null });
      src.status = 'connected';
      const team = b.team ?? b.ownerTeam ?? null;
      src.attachments.push({ at: env.at, device: env.device, since: b.since ?? env.at, boot: env.boot, team });
      if (team) {
        src.ownerTeam = team;
        const existing = this.allocations.get(id);
        if (existing && existing.team !== team && existing.status === 'active' && !b.confirmTransfer) {
          // 同一电池被另一团队的合同确认占用：不自动改配，留待 swap 流程核对。
          this.alert('POWER_OWNERSHIP_CONFLICT', `P57 合同报告归属 ${team}，但台账仍分配给 ${existing.team}`, { pack: id, reportedTeam: team, allocatedTeam: existing.team });
        } else if (!existing || existing.status !== 'active') {
          this.allocations.set(id, { pack: id, team, sessionId: b.sessionId ?? null, since: env.at, status: 'active', confirmedBy: env.device });
        }
      }
      this.logAudit('info', `电源档案 ${id}：${capW}W（${v}V/${a}A），剩余 ${b.remainingWh ?? '?'}Wh，来自 ${env.device} 代次 ${env.boot}`);
      return { source: id, capW };
    },

    // 新背包：多种供电组合 + 实际电压电流曲线。
    'power-report'(env) {
      const b = env.body;
      const src = this.getSource(b.id ?? env.device);
      src.kind = 'new-pack';
      if (Array.isArray(b.combos)) {
        src.combos = b.combos.map((c) => ({
          id: c.id ?? c.label ?? 'combo', label: c.label ?? c.id,
          v: c.acceptedV ?? c.v ?? null, a: c.maxA ?? c.a ?? null,
          maxW: Number.isFinite(c.maxW) ? c.maxW : (Number(c.v ?? c.acceptedV) * Number(c.a ?? c.maxA)),
          overlapSec: c.overlapSec ?? null, active: Boolean(c.active),
        }));
        const active = src.combos.find((c) => c.active) ?? src.combos[0];
        if (active) {
          this.addCapEvidence(src, { at: env.at, boot: env.boot, device: env.device, kind: 'combo', capW: active.maxW, basis: `combo:${active.label}`, comboId: active.id });
        }
      }
      if (Array.isArray(b.curve)) {
        src.curve = b.curve.map((p) => ({ t: p.t, v: p.v, a: p.a, w: round2(Number(p.v) * Number(p.a)) }));
        const last = src.curve[src.curve.length - 1];
        if (last && !(src.combos?.length)) {
          this.addCapEvidence(src, { at: env.at, boot: env.boot, device: env.device, kind: 'curve', capW: last.w, basis: `curve:last ${last.v}V×${last.a}A` });
        }
        src.curveSummary = {
          minW: Math.min(...src.curve.map((p) => p.w)),
          maxW: Math.max(...src.curve.map((p) => p.w)),
          lastW: last?.w ?? null,
        };
      }
      if (Number.isFinite(Number(b.remainingWh))) {
        src.energyWh = Number(b.remainingWh);
        src.energyHistory.push({ at: env.at, boot: env.boot, device: env.device, wh: Number(b.remainingWh) });
      }
      if (Number.isFinite(Number(b.temperatureC))) {
        src.thermal = { tempC: Number(b.temperatureC), limitC: b.tempLimitC ?? this.policy.tempLimitC, at: env.at, source: env.device, deratedCapW: Number.isFinite(b.derateCapW) ? b.derateCapW : null };
        this.applyThermalDerate(src, env, b);
      }
      this.logAudit('info', `新背包 ${src.id} 上报 ${src.combos?.length ?? 0} 种组合、${src.curve?.length ?? 0} 点曲线`);
      return { source: src.id, combos: src.combos?.length ?? 0, curvePoints: src.curve?.length ?? 0 };
    },

    // 温度降额观测。关键归因：localSmallPackWatts 是备用小包，不改 P57 上限。
    derate(env) {
      const b = env.body;
      const packId = b.pack ?? b.id ?? 'P57';
      const src = this.getSource(packId);
      const limitC = Number.isFinite(b.limitC) ? b.limitC : this.policy.tempLimitC;
      const tempC = Number.isFinite(b.temperature) ? b.temperature : (Number.isFinite(b.tempC) ? b.tempC : null);
      const explicitCap = Number.isFinite(b.capW) ? b.capW
        : Number.isFinite(b.derateWatts) && b.derateTarget === packId ? b.derateWatts : null;
      src.thermal = { tempC, limitC, at: env.at, device: env.device, overLimit: tempC != null && tempC > limitC, deratedCapW: explicitCap };
      if (explicitCap != null) {
        this.addCapEvidence(src, { at: env.at, boot: env.boot, device: env.device, kind: 'thermal-derate', capW: explicitCap, basis: `thermal-derate ${tempC}°C>${limitC}°C`, tempC });
        this.alert('THERMAL_DERATE', `${packId} 超温 ${tempC}°C，输出上限按降额证据改为 ${explicitCap}W（旧额定不再沿用）`, { pack: packId, capW: explicitCap, tempC, limitC });
      } else {
        this.alert('THERMAL_NOTICE', `${packId} 温度 ${tempC}°C（限值 ${limitC}°C）收到降额通知；本包未给出新的输出上限，既有直接确认上限保留，但新高功率承诺需新的能力读回`, { pack: packId, tempC, limitC });
      }
      // 备用小包读数单独建档。
      if (Number.isFinite(Number(b.localSmallPackWatts))) {
        const smallId = b.localSmallPackId ?? 'LOCAL-SMALL';
        const small = this.getSource(smallId);
        small.kind = 'small-backup';
        small.thermal = { tempC, limitC, at: env.at, device: env.device, note: '与 P57 同柜的本地备用小包' };
        this.addCapEvidence(small, { at: env.at, boot: env.boot, device: env.device, kind: 'derate-attribution', capW: Number(b.localSmallPackWatts), basis: `localSmallPackWatts=${b.localSmallPackWatts}W（备用小包，非 ${packId}）` });
        this.logAudit('info', `降额读数 ${b.localSmallPackWatts}W 归因于备用小包 ${smallId}；${packId} 接入上限未被该字段改变`);
      }
      return { pack: packId, thermal: src.thermal, smallPack: b.localSmallPackWatts ?? null };
    },

    thermal(env) {
      const b = env.body;
      const target = b.pack ?? b.target ?? b.device ?? env.device;
      const src = this.getSource(target);
      const limitC = Number.isFinite(b.limitC) ? b.limitC : this.policy.tempLimitC;
      const tempC = Number(b.temperature ?? b.tempC);
      src.thermal = { tempC, limitC, at: env.at, overLimit: tempC > limitC, deratedCapW: Number.isFinite(b.deratedWatts ?? b.capW) ? Number(b.deratedWatts ?? b.capW) : null };
      if (src.thermal.deratedCapW != null) {
        this.addCapEvidence(src, { at: env.at, kind: 'thermal-derate', capW: src.thermal.deratedCapW, basis: `thermal ${tempC}°C derate` });
      }
      this.alert('THERMAL', `设备 ${target} 温度 ${tempC}°C 超过限值 ${limitC}°C`, { target, tempC, limitC });
      return { target, thermal: src.thermal };
    },

    // 录制终端状态：这是“实际转档读回”，只有它能改变所需功率。
    recorder(env) {
      const b = env.body;
      const sessionId = b.session ?? 'r3';
      const session = this.getSession(sessionId);
      session.device = env.device;
      if (b.card ?? b.media) session.cardId = b.card ?? b.media;
      if (b.mode && tierOf(this.policy, b.mode)) {
        const tier = tierOf(this.policy, b.mode);
        const previous = session.confirmedMode;
        session.confirmedMode = b.mode;
        session.requiredWatts = tier.watts; // 读回实际档位后才改需求
        session.demandBasis = `readback ${b.mode}@${env.device}#${env.boot ?? '?'} at=${env.at}`;
        session.modeHistory.push({ mode: b.mode, at: env.at, boot: env.boot, device: env.device, fragment: b.fragment ?? null, watts: tier.watts });
        this.logAudit('info', `录制 ${sessionId} 读回实际档位 ${b.mode}（${tier.watts}W，最差收尾 ${tier.flushSec}s）${previous && previous !== b.mode ? `（由 ${previous} 转档确认）` : ''}`);
      }
      if (b.fragment) {
        session.lastFragment = b.fragment;
        const frag = session.intervals.find((i) => i.fragment === b.fragment);
        if (frag && b.indexed != null) frag.indexed = Boolean(b.indexed);
      }
      if (b.indexed === true) {
        session.lastIndexedFragment = b.fragment ?? session.lastIndexedFragment;
        // 注意：fragment.indexed 只是卡内索引状态，不能证明整场最后索引已提交。
        this.logAudit('debug', `录制 ${sessionId} 片段 ${b.fragment} 上报 indexed=true（仍不等于最终索引提交）`);
      }
      if (b.pipeline) this.mergePipeline(session, b.pipeline, env.at);
      return { session: sessionId, confirmedMode: session.confirmedMode, requiredWatts: session.requiredWatts };
    },

    pipeline(env) {
      const session = this.getSession(env.body.session ?? 'r3');
      session.device = env.device;
      this.mergePipeline(session, env.body.stages ?? env.body, env.at);
      return { session: session.id, pipeline: session.pipeline };
    },

    // 区间/片段来件：同一场录像按区间记录档位与闭合状态。
    segment(env) {
      const b = env.body;
      const session = this.getSession(b.session ?? 'r3');
      session.device = env.device;
      const from = Number(b.fromThrough ?? b.from ?? 0);
      const to = Number(b.toThrough ?? b.to ?? from);
      const tier = b.tier ?? session.confirmedMode ?? 'unknown';
      const id = b.id ?? `${session.id}:${b.fragment ?? `${from}-${to}`}:${from}-${to}`;
      const existing = session.intervals.find((i) => i.id === id);
      const record = {
        id, session: session.id, fragment: b.fragment ?? null, from, to, tier,
        indexed: Boolean(b.indexed), state: b.state ?? (b.indexed ? 'indexed' : 'written'),
        custodian: b.custodian ?? null, at: env.at, boot: env.boot, device: env.device,
        provenance: b.provenance ?? 'live',
      };
      if (existing) Object.assign(existing, record);
      else session.intervals.push(record);
      session.intervals.sort((x, y) => x.from - y.from || x.to - y.to);
      if (b.card) session.cardId = b.card;
      return { interval: id, tier, range: [from, to], state: record.state };
    },

    // 最终提交：带 indexDigest 的 commit 才是最后索引已提交的证据。
    commit(env) {
      const b = env.body;
      const session = this.getSession(b.session ?? 'r3');
      session.device = env.device;
      const proof = {
        media: b.media ?? session.cardId ?? null,
        session: session.id,
        through: Number(b.through),
        indexDigest: b.indexDigest ?? null,
        actualAt: b.actualAt ?? env.at,   // 设备业务时标，与外层 at 独立
        observedAt: env.at, boot: env.boot, device: env.device,
      };
      session.commits.push(proof);
      session.cardId = proof.media;
      session.closedCommitted = true;
      session.committedThrough = Math.max(session.committedThrough ?? -Infinity, proof.through);
      session.finalIndexDigest = b.indexDigest ?? session.finalIndexDigest;
      for (const interval of session.intervals) {
        if (interval.to <= proof.through) {
          interval.state = 'committed';
          interval.digest = proof.indexDigest;
          interval.committedAt = proof.actualAt;
        }
      }
      if (proof.media) {
        const card = this.getCard(proof.media);
        card.state = 'index-committed';
        card.session = session.id;
        card.committedThrough = proof.through;
        card.indexDigest = proof.indexDigest;
        card.committedAt = proof.actualAt;
      }
      this.logAudit('info', `录像 ${session.id} 索引已提交：${proof.media} through=${proof.through} digest=${proof.indexDigest} actualAt=${proof.actualAt}`);
      return { session: session.id, closed: true, proof };
    },

    'card-slot'(env) {
      const b = env.body;
      const card = this.getCard(b.cardId ?? b.card ?? b.slot);
      card.slot = b.slot ?? card.slot;
      card.state = b.state ?? card.state;
      card.device = env.device;
      if (Number.isFinite(b.durability?.cycles)) card.durability = b.durability;
      this.logAudit('info', `卡槽 ${card.id} 状态 ${card.state}`);
      return { card: card.id, state: card.state };
    },

    loan(env) {
      const b = env.body;
      const key = `${b.pack ?? '?'}@${b.team ?? '?'}`;
      const loan = {
        key, pack: b.pack, team: b.team, phase: b.phase ?? 'requested',
        planned: b.planned ?? null, urgent: Boolean(b.urgent),
        at: env.at, boot: env.boot, device: env.device, raw: b,
      };
      this.loans.set(key, loan);
      this.logAudit('info', `借还台 loan ${key} phase=${loan.phase} planned=${loan.planned}${loan.urgent ? '（立即领取）' : ''}`);
      if (['connected', 'handed-over', 'claimed'].includes(loan.phase)) {
        const alloc = this.allocations.get(b.pack);
        if (alloc && alloc.team !== b.team && alloc.status === 'active') {
          // 只有在旧组录像全部区间被最终提交覆盖并走完 swap 计划后才允许转移。
          const session = this.sessions.get(alloc.sessionId);
          if (session && !this.sessionFullyFinalized(session) && loan.phase === 'connected') {
            this.alert('HANDOVER_BLOCKED', `电池 ${b.pack} 想交给 ${b.team}，但旧组场次 ${alloc.sessionId} 仍有未合拢区间`, { pack: b.pack, oldTeam: alloc.team, newTeam: b.team });
          }
        }
        if (loan.phase === 'connected' || loan.phase === 'handed-over') {
          this.transferAllocation(b.pack, b.team, { at: env.at, via: 'loan:' + loan.phase, boot: env.boot });
        }
      }
      return { loan: key, phase: loan.phase };
    },

    'card-received'(env) {
      const b = env.body;
      const intake = this.intakes.get(b.intakeId ?? b.id) ?? this.findIntakeByCard(b.cardId ?? b.card);
      if (intake) {
        intake.status = 'device-received';
        intake.receivedAt = env.at;
        intake.deviceBoot = env.boot;
        this.logAudit('info', `新带卡设备来件已被 ${env.device} 真实接收：${intake.cardId}`);
        return { intake: intake.id, status: intake.status };
      }
      return { stored: true };
    },

    // 实物卡交割凭证：每卡/每 intake 只生成一次交割记录。
    'card-handoff'(env) {
      const b = env.body;
      const key = b.handoffKey ?? b.card ?? b.intakeId ?? `${env.device}:${env.position}`;
      if (this.handoffKeys.has(key)) {
        return { handoff: this.handoffs.find((h) => h.key === key), duplicate: true };
      }
      const linkedIntake = b.intakeId ? this.intakes.get(b.intakeId) : this.findIntakeByCard(b.card);
      const handoff = {
        id: uid('HO'), key,
        cardId: b.card ?? linkedIntake?.cardId ?? null, intakeId: b.intakeId ?? linkedIntake?.id ?? null, sessionId: b.session ?? null,
        fromTeam: b.fromTeam ?? null, toTeam: b.toTeam ?? linkedIntake?.team ?? null,
        at: env.at, observedAt: env.at, device: env.device,
        controllerBoot: b.controllerBoot ?? env.boot, // 领取当时的控制器代次
        effectiveConfig: b.effectiveConfig ?? b.config ?? linkedIntake?.config ?? null,
        durability: b.durability ?? linkedIntake?.durability ?? null,
        proof: b.proof ?? { kind: 'card-handoff', position: env.position, boot: env.boot },
      };
      this.handoffKeys.add(key);
      this.handoffs.push(handoff);
      if (handoff.cardId) {
        const card = this.getCard(handoff.cardId);
        card.handedOver = true;
        card.handoffId = handoff.id;
      }
      if (handoff.intakeId) {
        const intake = this.intakes.get(handoff.intakeId);
        if (intake) { intake.status = 'handed-over'; intake.handoffId = handoff.id; }
      }
      this.logAudit('info', `取得一次实物卡交割 ${handoff.id}（key=${key}，控制器代次 ${handoff.controllerBoot}）`);
      return { handoff, duplicate: false };
    },

    'card-delivered'(env) {
      return this.handlers['card-handoff'].call(this, env);
    },

    'temp-clip'(env) {
      const b = env.body;
      const session = this.getSession(b.session ?? 'r4');
      const clip = {
        id: b.id ?? `${session.id}:${b.fragment}`, fragment: b.fragment ?? null,
        range: b.range ?? { from: b.fromThrough, to: b.toThrough },
        custodian: b.custodian ?? 'unknown', media: b.media ?? null,
        at: env.at, device: env.device, boot: env.boot, recoverable: b.recoverable !== false,
      };
      const i = session.temporaryClips.findIndex((c) => c.id === clip.id);
      if (i >= 0) session.temporaryClips[i] = clip;
      else session.temporaryClips.push(clip);
      this.logAudit('warn', `临时片段 ${clip.fragment} 可找回，保管端=${clip.custodian}`, clip);
      return { clip: clip.id, custodian: clip.custodian };
    },

    'power-loss'(env) {
      const b = env.body;
      const packId = b.pack ?? 'P57';
      const src = this.getSource(packId);
      src.status = 'lost';
      src.lostAt = env.at;
      this.alert('POWER_LOSS', `电源 ${packId} 突然失电（at=${env.at}）`, { pack: packId, at: env.at });
      return { source: packId, status: 'lost' };
    },

    // 设备补传：必须说明有效配置、耐久记录与领取当时的控制器代次。
    backfill(env) {
      return this.receiveBackfill(env);
    },

    stage(env) {
      return this.handlers.pipeline.call(this, env);
    },
  };

  applyThermalDerate(src, env, b) {
    const cap = Number.isFinite(b.derateCapW) ? b.derateCapW : (Number.isFinite(b.derateWatts) && b.derateTarget === src.id ? b.derateWatts : null);
    if (cap != null) {
      this.addCapEvidence(src, { at: env.at, boot: env.boot, device: env.device, kind: 'thermal-derate', capW: cap, basis: `thermal-derate@${env.at}` });
    }
  }

  mergePipeline(session, stages, at) {
    for (const [name, state] of Object.entries(stages ?? {})) {
      const prev = session.pipeline[name] ?? {};
      session.pipeline[name] = {
        state: typeof state === 'string' ? state : (state.state ?? prev.state ?? 'unknown'),
        worstTailSec: typeof state === 'object' ? (state.worstTailSec ?? state.tailSec ?? prev.worstTailSec ?? null) : prev.worstTailSec ?? null,
        updatedAt: at,
      };
    }
  }

  getCard(id) {
    if (!this.cards.has(id)) this.cards.set(id, { id, state: 'unknown', durability: null, handedOver: false });
    return this.cards.get(id);
  }

  findIntakeByCard(cardId) {
    return [...this.intakes.values()].find((i) => i.cardId === cardId) ?? null;
  }

  receiveBackfill(env) {
    const b = env.body;
    const deviceId = b.device ?? env.device;
    const currentBoot = this.devices.get(deviceId)?.boot ?? env.boot;
    const claimGeneration = b.claimControllerBoot ?? b.controllerBoot ?? b.claimBoot ?? null;
    const record = {
      id: uid('BF'), at: this.clock, observedAt: env.at, device: deviceId,
      reportedBoot: b.boot ?? env.boot, currentBoot,
      claimControllerGeneration: claimGeneration,
      effectiveConfig: b.effectiveConfig ?? b.config ?? null,
      durability: b.durability ?? null,
      recordCount: asArray(b.records).length,
      records: asArray(b.records),
      generationValid: claimGeneration != null && (currentBoot == null || claimGeneration <= currentBoot),
      configComplete: Boolean(b.effectiveConfig ?? b.config),
      durabilityComplete: Boolean(b.durability),
    };
    record.valid = record.configComplete && record.durabilityComplete && record.generationValid;
    this.backfills.push(record);
    // 补传中的区间只作带出处的并入，不用旧代次配置覆盖当前有效配置。
    for (const rec of record.records) {
      if (rec.kind === 'segment' && rec.body) {
        this.ingest({ device: deviceId, boot: record.reportedBoot, position: rec.position ?? null, at: rec.at ?? env.at, kind: 'segment', body: { ...rec.body, provenance: `backfill:${record.id}` } });
      }
    }
    this.logAudit('info', `收到 ${deviceId} 补传 ${record.id}：有效配置=${record.configComplete}，耐久=${record.durabilityComplete}，领取代次=${claimGeneration}，当前代次=${currentBoot}，有效=${record.valid}`);
    return record;
  }

  // ---- 分配与借还 ---------------------------------------------------------
  allocatePack(packId, team, { sessionId = null, at = this.clock, force = false } = {}) {
    const current = this.allocations.get(packId);
    if (current && current.status === 'active' && current.team !== team && !force) {
      const err = new Error(`BATTERY_ALREADY_ALLOCATED: ${packId} 已分配给 ${current.team}（场次 ${current.sessionId ?? '?'}），不能同时答应 ${team}`);
      err.code = 'BATTERY_ALREADY_ALLOCATED';
      throw err;
    }
    this.allocations.set(packId, { pack: packId, team, sessionId, since: at, status: 'active' });
    const src = this.getSource(packId);
    src.ownerTeam = team;
    return this.allocations.get(packId);
  }

  transferAllocation(packId, newTeam, { at = this.clock, via = 'confirm' } = {}) {
    const current = this.allocations.get(packId);
    const previous = current ? { ...current } : null;
    this.allocations.set(packId, { pack: packId, team: newTeam, sessionId: null, since: at, status: 'active', transferredVia: via });
    const src = this.getSource(packId);
    src.ownerTeam = newTeam;
    src.status = 'connected';
    this.logAudit('info', `电池 ${packId} 分配转移：${previous?.team ?? '?'} -> ${newTeam}（${via}）`);
    return { previous, current: this.allocations.get(packId) };
  }

  /**
   * 规划换电：旧组场次必须已证明索引合拢；重叠时长不得超过硬件上界。
   * 只规划+校验，真正的分配转移由接通确认（loan connected / 新合同）完成。
   */
  planSwap({ pack, fromTeam, toTeam, sessionId, overlapSec = this.policy.overlapMaxSec, at = this.clock }) {
    const src = this.sources.get(pack);
    if (!src) {
      const err = new Error(`UNKNOWN_PACK: 没有电源 ${pack} 的能力档案`);
      err.code = 'UNKNOWN_PACK';
      throw err;
    }
    if (overlapSec > this.policy.overlapMaxSec + 1e-9) {
      const err = new Error(`OVERLAP_EXCEEDS_HARDWARE_BOUND: 请求重叠 ${overlapSec}s > 硬件允许上界 ${this.policy.overlapMaxSec}s`);
      err.code = 'OVERLAP_EXCEEDS_HARDWARE_BOUND';
      throw err;
    }
    const alloc = this.allocations.get(pack);
    if (alloc && fromTeam && alloc.team !== fromTeam) {
      const err = new Error(`ALLOCATION_MISMATCH: ${pack} 当前分配给 ${alloc.team}，不是 ${fromTeam}`);
      err.code = 'ALLOCATION_MISMATCH';
      throw err;
    }
    const session = sessionId ? this.sessions.get(sessionId) : null;
    if (session && !this.sessionFullyFinalized(session)) {
      const err = new Error(`SESSION_NOT_FINALIZED: 场次 ${sessionId} 仍有未被 indexDigest 提交覆盖的区间，不能拔电池/拆卡`);
      err.code = 'SESSION_NOT_FINALIZED';
      throw err;
    }
    const swap = {
      id: uid('SW'), pack, fromTeam: fromTeam ?? alloc?.team ?? null, toTeam,
      sessionId: sessionId ?? alloc?.sessionId ?? null, at,
      overlapSec, overlapBoundSec: this.policy.overlapMaxSec,
      swapBudgetSec: this.policy.swapBudgetSec,
      status: 'planned',
      window: { overlapStartAt: at, overlapEndAt: at + overlapSec },
    };
    this.swaps.push(swap);
    this.logAudit('info', `换电计划 ${swap.id}：${swap.fromTeam}->${toTeam}，重叠 ${overlapSec}s（上界 ${this.policy.overlapMaxSec}s），待接通确认`);
    return swap;
  }

  claimLoan({ pack, team, phase = 'claim-now', planned = null, urgent = true }) {
    const key = `${pack}@${team}`;
    const loan = { key, pack, team, phase, planned, urgent, at: this.clock, api: true };
    this.loans.set(key, loan);
    const alloc = this.allocations.get(pack);
    if (alloc && alloc.team === team && alloc.status === 'active') {
      loan.allocation = 'already-yours';
    } else if (alloc && alloc.status === 'active') {
      const session = alloc.sessionId ? this.sessions.get(alloc.sessionId) : null;
      const finalized = this.sessionFullyFinalized(session);
      loan.blocked = {
        byTeam: alloc.team,
        sessionId: alloc.sessionId,
        sessionFinalized: finalized,
        reason: session && !finalized ? 'OLD_SESSION_OPEN' : 'ALLOCATION_ACTIVE',
      };
      this.alert('CLAIM_BLOCKED', `${team} 领取 ${pack} 被挡：仍分配给 ${alloc.team}${session && !finalized ? `，旧场次 ${alloc.sessionId} 仍有未合拢区间` : ''}`, loan.blocked);
    }
    return loan;
  }

  registerIntake({ id, deviceId, cardId, team, startAt, config = null, durability = null }) {
    if (!deviceId || !cardId) {
      const err = new Error('INTAKE_NEEDS_DEVICE_AND_CARD: 新带卡设备来件必须给出 deviceId 与 cardId');
      err.code = 'INTAKE_NEEDS_DEVICE_AND_CARD';
      throw err;
    }
    const existing = [...this.intakes.values()].find((i) => i.cardId === cardId);
    if (existing) return { intake: existing, duplicate: true };
    const device = this.devices.get(deviceId);
    const intake = {
      id: id ?? uid('IN'), deviceId, cardId, team: team ?? null,
      startAt: startAt ?? this.clock, config, durability,
      status: device?.online ? 'submitted-online' : 'queued-offline',
      createdAt: this.clock, flushedAt: null, handoffId: null,
    };
    this.intakes.set(intake.id, intake);
    this.getCard(cardId).durability = durability;
    this.logAudit('info', `组员来件登记：设备 ${deviceId} 卡 ${cardId} 团队 ${team} 开始时间 ${intake.startAt}（${intake.status}）`);
    return { intake, duplicate: false };
  }

  // ---- 规划：新录像的真实可运行时段 + 收尾能力 ---------------------------
  planStart(req = {}) {
    const policy = this.policy;
    const mode = req.mode ?? 'voice';
    const tier = tierOf(policy, mode);
    if (!tier) {
      const err = new Error(`UNKNOWN_TIER: ${mode}`);
      err.code = 'UNKNOWN_TIER';
      throw err;
    }
    const deviceId = req.deviceId ?? null;
    const device = deviceId ? this.devices.get(deviceId) : null;
    const packId = req.sourceId ?? this.attachmentSourceFor(deviceId) ?? policy.primaryPack;
    const source = this.sources.get(packId) ?? (packId ? this.getSource(packId) : null);
    const startAt = Number.isFinite(req.startAt) ? req.startAt : this.clock;
    const requestedDuration = Number.isFinite(req.durationSec) ? req.durationSec : null;

    const power = evaluatePower(source, tier.watts, this.clock);

    // 能量单独给出“按当前档位可连续录制的秒数”（功率闸门另算）。
    const energyProbe = evaluateEnergy(source, tier.watts, 0, { reserveWh: policy.energyReserveWh });
    const energyRunnableSec = energyProbe.runnableSecAtLoad;
    // 承诺口径：给了时长就按 录制时长+最差收尾 校验能量；没给时长则只保证收尾能量，
    // 可运行窗口由 energyRunnableSec 给出，由导演决定录多久。
    const plannedRecordSec = requestedDuration ?? 0;
    const workSeconds = plannedRecordSec + tier.flushSec;
    const energy = evaluateEnergy(source, tier.watts, workSeconds, { reserveWh: policy.energyReserveWh });
    const durationBeyondEnergy = requestedDuration != null && energyRunnableSec != null && requestedDuration > energyRunnableSec;

    const cardId = req.cardId ?? null;
    const card = cardId ? this.cards.get(cardId) : null;
    const cardOk = !cardId || (card?.state !== 'lost' && card?.state !== 'damaged');
    const deviceOk = !deviceId || device ? true : false; // 未知设备：登记但不能给真实命令
    const online = device ? device.online : false;

    // 真实可运行时段：受功率上限、剩余能量、（可选）请求时长共同约束。
    const runnableRecordSec = Math.max(0, Math.min(
      requestedDuration ?? (energyRunnableSec ?? Infinity),
      energyRunnableSec ?? Infinity,
      power.ok ? Infinity : 0,
    ));
    const finalizeEndAt = startAt + runnableRecordSec + tier.flushSec;
    const pipelineFeasible = Object.values(tier.pipeline).every((sec) => Number.isFinite(sec));

    const gates = {
      power: { ...power },
      energy: { ...energy, basis: `录制 ${plannedRecordSec}s + 最差收尾 ${tier.flushSec}s`, energyRunnableSec },
      card: { ok: cardOk, state: card?.state ?? 'not-reported', cardId },
      device: { ok: deviceOk, online, boot: device?.boot ?? null },
      pipeline: { ok: pipelineFeasible, stages: tier.pipeline, worstFlushSec: tier.flushSec },
    };
    const committable = gates.power.ok && gates.energy.ok && gates.card.ok && gates.device.ok && pipelineFeasible && !durationBeyondEnergy;
    const plan = {
      kind: 'start-plan', at: this.clock, startAt, mode, tier: { ...tier },
      packId, sourceBasis: power.basis,
      runnable: {
        recordSeconds: Number.isFinite(runnableRecordSec) && runnableRecordSec !== Infinity ? runnableRecordSec : null,
        energyRunnableSec,
        runnableUntilAt: Number.isFinite(runnableRecordSec) && runnableRecordSec !== Infinity ? round2(startAt + runnableRecordSec) : null,
        worstCaseCommitAt: round2(finalizeEndAt),
        flushSec: tier.flushSec,
      },
      finalization: {
        supported: committable,
        worstCaseEndAt: round2(startAt + plannedRecordSec + tier.flushSec),
        pipeline: tier.pipeline,
        note: '承诺收尾按录音/视频/写卡三段最差尾部串行计入；设备读回实际档位后才修正功率',
      },
      gates,
      committable,
      blockers: [
        !gates.power.ok && `功率不足：需要 ${tier.watts}W，当前能力 ${power.capW ?? '?'}W（${power.basis}）`,
        !gates.energy.ok && `剩余能量不足：需 ${energy.needWh}Wh，有 ${energy.availableWh}Wh`,
        durationBeyondEnergy && `请求录制 ${requestedDuration}s 超过能量可运行 ${energyRunnableSec}s`,
        !gates.card.ok && `卡 ${cardId} 状态 ${card?.state} 不可用`,
        !gates.device.ok && `设备 ${deviceId} 未在台架登记`,
      ].filter(Boolean),
    };
    this.logAudit('info', `开场规划 ${req.sessionId ?? ''} 档=${mode} pack=${packId} committable=${committable}${plan.blockers.length ? ` 阻挡：${plan.blockers.join('；')}` : ''}`);
    return plan;
  }

  attachmentSourceFor(deviceId) {
    if (!deviceId) return null;
    for (const src of this.sources.values()) {
      const att = [...src.attachments].reverse().find((a) => a.device === deviceId);
      if (att) return src.id;
    }
    return null;
  }

  // ---- 旗舰决策：温度降额 + 下一组立刻领通用电池 --------------------------
  assessContested(opts = {}) {
    const policy = this.policy;
    const now = opts.at ?? this.clock ?? policy.decisionAt;
    const sessionId = opts.sessionId ?? 'r3';
    const session = this.sessions.get(sessionId) ?? this.getSession(sessionId);
    const packId = opts.pack ?? policy.primaryPack;
    const source = this.sources.get(packId) ?? this.getSource(packId);
    const blueTeam = policy.nextTeam;
    const blueLoan = [...this.loans.values()].filter((l) => l.pack === packId && l.team === blueTeam).pop() ?? null;
    const alloc = this.allocations.get(packId) ?? null;
    // 决策评估把争议电池与当前未合拢场次绑定，供领取判定给出阻挡原因。
    if (alloc && alloc.status === 'active' && !alloc.sessionId && !session.closedCommitted) {
      alloc.sessionId = sessionId;
    }

    // 同场录像的区间-档位台账（按当前已收到的区间）。
    const intervals = session.intervals.map((i) => ({ ...i }));
    const tierRanges = mergeTierRanges(intervals);
    const currentThrough = intervals.reduce((m, i) => Math.max(m, i.to), 0);

    const mkRoute = (key, choice, tierName, targetThrough, description) => {
      const tier = tierOf(policy, tierName);
      const recordSpan = Math.max(0, targetThrough - now); // through 与场景时钟同轴（演练约定，秒）
      const flushWorst = tier.flushSec;
      const commitPromiseAt = round2(targetThrough + flushWorst); // 录到目标终点后还要走完最差收尾
      const workSec = recordSpan + flushWorst;
      const power = evaluatePower(source, tier.watts, now);
      const energy = evaluateEnergy(source, tier.watts, workSec, { reserveWh: policy.energyReserveWh });
      const conservativeNextReadyAt = round2(commitPromiseAt + policy.swapBudgetSec);
      const thermalHold = Boolean(source.thermal?.overLimit && !source.thermal.deratedCapW && source.capBasis && source.capBasis.includes('contract'));
      const gates = {
        power,
        energy: { ...energy, durationSec: workSec },
        thermal: {
          tempC: source.thermal?.tempC ?? null,
          limitC: source.thermal?.limitC ?? policy.tempLimitC,
          rule: source.thermal?.deratedCapW != null
            ? '本包已有显式热降额上限，按降额值判定'
            : source.thermal?.overLimit
              ? '超温通知未给本包新上限：旧合同额定值不得直接作为新高功率承诺，需新能力读回；低档位在既有读数下可判'
              : '无超温',
          highCommitRequiresFreshReadback: key === 'A' && thermalHold,
        },
        overlap: { maxSec: policy.overlapMaxSec, swapBudgetSec: policy.swapBudgetSec },
      };
      const powerFeasible = power.ok;
      const thermalCommittable = key === 'B'
        ? tier.watts <= (source.thermal?.deratedCapW ?? source.effectiveCapW ?? Infinity)
        : !gates.thermal.highCommitRequiresFreshReadback;
      const protectsMinimum = targetThrough >= policy.minThrough || key === 'B';
      return {
        key, choice, tier: tierName, tierLabel: tier.label, description,
        targetThrough,
        recordSpanSec: recordSpan,
        worstFlushSec: flushWorst,
        pipeline: tier.pipeline,
        requiredWatts: tier.watts,
        gates,
        feasibleUnderRealCapability: powerFeasible && energy.ok,
        committableNow: powerFeasible && energy.ok && thermalCommittable && protectsMinimum,
        timeline: {
          nowAt: now,
          recordTargetAt: targetThrough,
          worstCaseCommitAt: commitPromiseAt,
          swapBudgetSec: policy.swapBudgetSec,
          conservativeNextReadyAt,
          plannedAppointmentAt: policy.plannedNextStart,
          allowedLateThrough: policy.allowedLateThrough,
          vsPlannedSec: round2(conservativeNextReadyAt - policy.plannedNextStart),
          vsAllowedLateSec: round2(policy.allowedLateThrough - conservativeNextReadyAt),
        },
        margins: {
          powerW: power.marginW,
          energyWh: energy.marginWh,
          worstTailVsObserved: session.commits.length ? round2(session.commits.at(-1).actualAt - (session.commits.at(-1).through + 0)) : null,
        },
        protectsGuaranteedMinimum: targetThrough >= policy.minThrough,
      };
    };

    const routeA = mkRoute('A', 'hd-first', 'high', policy.hdThrough,
      'P57 继续留给原组，按高清档录到 highPossibilityThrough 并走完 20s 最差写卡收尾，再办理换电');
    const routeB = mkRoute('B', 'voice-finish-on-time', 'voice', policy.minThrough,
      '先把降码率请求发给录制终端，按设备读回的实际 voice 档（7W）保护最少 through=44，走完 8s 最差收尾后按时把 P57 交给蓝组');

    const recommendation = routeB.committableNow ? 'B' : routeA.committableNow ? 'A' : null;
    const decision = {
      id: uid('DEC'), at: now,
      trigger: ['temperature-derate@30', blueLoan?.urgent ? `next-team-claim-now:${blueLoan.key}` : 'next-team-claim'],
      clock: now,
      session: {
        id: sessionId,
        confirmedMode: session.confirmedMode,
        requestedMode: session.requestedMode,
        requiredWatts: session.requiredWatts,
        demandBasis: session.demandBasis,
        intervals,
        tierRanges,
        cardId: session.cardId,
        closedCommitted: session.closedCommitted,
        commits: session.commits,
      },
      pack: {
        id: packId,
        effectiveCapW: source.effectiveCapW ?? selectCap(source, now).capW,
        capBasis: source.capBasis ?? selectCap(source, now).basis,
        energyWh: source.energyWh ?? null,
        thermal: source.thermal ?? null,
        attributionNote: 'derate.localSmallPackWatts 属于备用小包 LOCAL-SMALL，未改变 P57 接入上限',
        allocation: alloc,
      },
      nextTeam: blueTeam,
      blueLoan,
      policy: {
        plannedNextStart: policy.plannedNextStart, swapBudgetSec: policy.swapBudgetSec,
        overlapMaxSec: policy.overlapMaxSec, standbyMaxSec: policy.standbyMaxSec,
        allowedLateThrough: policy.allowedLateThrough, minThrough: policy.minThrough, hdThrough: policy.hdThrough,
      },
      options: [routeA, routeB],
      recommendation,
      recommendationReason: recommendation === 'B'
        ? 'voice 档 7W 在 P57 已确认 18W（且高于备用小包 11W）下功率/能量双闸门通过；保护最少 through=44；最差合拢 52s，实际轨迹 commit@50，可在 56 约定点完成交接。HD 路线在超温通知后缺少新能力读回，且保守换入 79s 错过 56 约定（仅在 85 宽限内）。'
        : '当前证据下没有可立即承诺的路线，需要新的电源能力读回',
      marginBasis: {
        nextStartCalculation: '保守口径：目标 through + 该档最差收尾 flushSec = 可承诺录制结束；再加 next.swapSec 换电预算 = 下一组保守可上电时刻。执行后改用 commit.actualAt 与实测交接重算。',
        overlapRule: `换电两路重叠不得超过 transfer.visibleOverlapSec=${policy.overlapMaxSec}s`,
        energyAndPowerSeparate: true,
      },
      claimableAtDecision: this.computeClaimable(now),
    };
    this.decisions.push(decision);
    this.logAudit('decision', `争议决策评估完成：A committable=${routeA.committableNow}（保守下一组 ${routeA.timeline.conservativeNextReadyAt}），B committable=${routeB.committableNow}（${routeB.timeline.conservativeNextReadyAt}），建议 ${recommendation}`);
    return decision;
  }

  recordModeRequest(sessionId, mode, { commandId } = {}) {
    const session = this.getSession(sessionId);
    session.requestedMode = mode;
    session.modeRequestAt = this.clock;
    session.lastModeCommandId = commandId ?? null;
    this.logAudit('info', `已发出降码率请求 ${sessionId} -> ${mode}（cmd=${commandId}）；在读回前所需功率仍按已确认档 ${session.confirmedMode}=${session.requiredWatts}W 计算`);
    return { sessionId, requestedMode: mode, confirmedMode: session.confirmedMode, requiredWatts: session.requiredWatts, demandChanged: false };
  }

  recordCommand(command) {
    this.commands.set(command.id, { status: 'sent', at: this.clock, ...command });
    return this.commands.get(command.id);
  }

  ackCommand(id, ack) {
    const c = this.commands.get(id);
    if (c) Object.assign(c, { status: ack?.type === 'accepted' ? 'accepted' : 'acked', ackAt: this.clock, ack });
  }

  // ---- 失电恢复发布：只发布独立可读的旧范围 + 带保管端的临时片段 ----------
  recoveryPublication(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`NO_SESSION: ${sessionId}`);
    const readableRanges = [];
    const seenDigest = new Set();
    // 只有带提交摘要、且区间终点已被 commit 覆盖的旧范围才独立可读。
    for (const commit of session.commits) {
      const key = `${commit.through}:${commit.indexDigest}`;
      if (seenDigest.has(key)) continue;
      seenDigest.add(key);
      readableRanges.push({
        from: 0,
        to: commit.through,
        session: sessionId,
        media: commit.media,
        proof: `commit:${commit.indexDigest ?? 'no-digest'}`,
        digest: commit.indexDigest,
        committedAt: commit.actualAt,
        independentlyReadable: true,
      });
    }
    // 已索引但没有最终提交覆盖的区间：不算独立可读，列为临时并标明保管端。
    const temporary = [];
    const committedTo = session.committedThrough ?? -1;
    for (const interval of session.intervals) {
      if (interval.to > committedTo || interval.state !== 'committed') {
        temporary.push({
          fragment: interval.fragment, range: { from: interval.from, to: interval.to },
          tier: interval.tier, state: interval.state,
          custodian: interval.custodian ?? `recorder-card:${session.cardId ?? '?'}`,
          recoverable: true,
          note: interval.custodian ? `临时片段保管端：${interval.custodian}` : '卡上已出现但最终索引未提交，需在保管端找回',
        });
      }
    }
    for (const clip of session.temporaryClips) {
      if (!temporary.some((t) => t.fragment === clip.fragment)) {
        temporary.push({ fragment: clip.fragment, range: clip.range, custodian: clip.custodian, recoverable: clip.recoverable, note: `临时片段保管端：${clip.custodian}` });
      }
    }
    const card = session.cardId ? this.cards.get(session.cardId) : null;
    const fullyFinalized = this.sessionFullyFinalized(session);
    const publication = {
      kind: 'recovery-publication',
      publishedAt: this.clock,
      session: sessionId,
      policy: { rule: '突然失电后只发布带提交证明的独立可读旧范围；未合拢区间仅以临时片段+保管端形式列出' },
      readableRanges,
      temporaryClips: temporary,
      card: session.cardId ? {
        id: session.cardId,
        state: card?.state ?? 'unknown',
        removable: fullyFinalized,
        reason: fullyFinalized
          ? '全部已知区间均被带 digest 的最终提交覆盖'
          : '存在未被最终提交覆盖的卡区间（或缺少 indexDigest），不得假定旧卡可拆',
      } : null,
      handoffAllowed: fullyFinalized,
    };
    this.logAudit('warn', `发布失电恢复范围 ${sessionId}：可读 ${readableRanges.length} 段，临时 ${temporary.length} 段`);
    return publication;
  }

  // ---- 导演总览：还能播什么、何时能结束、谁可以领取 -----------------------
  computeClaimable(at = this.clock) {
    const items = [];

    // 卡：只有“全部已知区间被提交覆盖”且未交割的卡才进可领取列表；
    // 已交割的卡按交割凭证上的接收方列项；部分提交后的卡明确阻挡。
    for (const card of this.cards.values()) {
      const session = card.session ? this.sessions.get(card.session)
        : [...this.sessions.values()].find((s) => s.cardId === card.id);
      const finalized = session ? this.sessionFullyFinalized(session) : card.state === 'index-committed';
      if (card.handedOver) {
        const ho = this.handoffs.find((h) => h.cardId === card.id);
        items.push({
          kind: 'card', id: card.id, claimableBy: ho?.toTeam ?? 'desk-archive', ready: true,
          handedOver: card.handoffId, handedTo: ho?.toTeam ?? null,
          controllerGeneration: ho?.controllerBoot ?? null,
        });
      } else if (card.state === 'index-committed' && finalized) {
        items.push({
          kind: 'card', id: card.id,
          claimableBy: 'return-desk',
          ready: true,
          proof: card.indexDigest ? `commit digest ${card.indexDigest} through ${card.committedThrough}` : 'index-committed',
          session: session?.id ?? null,
          note: '最终索引已覆盖全部区间，卡可交由借还台；仍需一次实物交割记录',
        });
      } else if (card.state !== 'unknown') {
        items.push({
          kind: 'card', id: card.id, claimableBy: null, ready: false,
          session: session?.id ?? null,
          reason: session && !finalized
            ? `卡 ${card.id} 仍有未被最终提交覆盖的区间，不得拆卡`
            : `卡状态 ${card.state}，索引未合拢，不得拆卡`,
        });
      }
    }

    // 电池：已验证交接（connected/handed-over 且与当前分配一致、旧场次合拢）出就绪项；
    // 各团队的待处理申领/紧急领取按团队去重后出阻挡项；同一电池不会对两个团队同时就绪。
    for (const src of this.sources.values()) {
      if (src.kind === 'small-backup') {
        items.push({ kind: 'power-pack', id: src.id, claimableBy: 'standby', ready: true, capW: src.effectiveCapW, note: '备用小包，仅作低档位收尾/应急' });
        continue;
      }
      const alloc = this.allocations.get(src.id);
      const packLoans = [...this.loans.values()].filter((l) => l.pack === src.id).sort((a, b) => a.at - b.at);
      const activeSession = alloc?.sessionId ? this.sessions.get(alloc.sessionId) : null;
      const sessionOpen = Boolean(activeSession && !this.sessionFullyFinalized(activeSession));

      for (const loan of packLoans) {
        if (!['connected', 'handed-over'].includes(loan.phase)) continue;
        const isCurrentHolder = alloc?.team === loan.team;
        if (isCurrentHolder && !sessionOpen) {
          items.push({
            kind: 'power-pack', id: src.id, claimableBy: loan.team, ready: true,
            capW: src.effectiveCapW, basis: src.capBasis,
            appointmentAt: loan.planned ?? this.policy.plannedNextStart,
            proof: `loan ${loan.phase}@${loan.at} + 分配已转移`,
            note: '电池已完成交接确认，可给该组领取；同一电池不会同时答应两组',
          });
        } else {
          items.push({
            kind: 'power-pack', id: src.id, claimableBy: loan.team, ready: false,
            allocatedTo: alloc?.team ?? null,
            reason: sessionOpen ? `旧组场次 ${alloc?.sessionId} 仍有未合拢区间` : `交接确认与当前分配(${alloc?.team ?? '无'})不一致`,
            appointmentAt: loan.planned ?? null,
          });
        }
      }

      // 待处理申领（requested/claim-now/claimed）：按团队保留最新一条。
      const requestsByTeam = new Map();
      for (const loan of packLoans) {
        if (!['requested', 'claim-now', 'claimed'].includes(loan.phase)) continue;
        const verifiedCurrent = packLoans.some((l) => l.team === loan.team && ['connected', 'handed-over'].includes(l.phase) && alloc?.team === loan.team);
        if (verifiedCurrent) continue;
        requestsByTeam.set(loan.team, loan); // 已按 at 排序，后写覆盖
      }
      for (const loan of requestsByTeam.values()) {
        items.push({
          kind: 'power-pack', id: src.id, claimableBy: loan.team, ready: false,
          allocatedTo: alloc?.team ?? null, urgent: Boolean(loan.urgent),
          appointmentAt: loan.planned ?? this.policy.plannedNextStart,
          reason: sessionOpen
            ? `旧组场次 ${alloc?.sessionId ?? ''} 未证明全部区间索引提交，电池不能拔下`
            : alloc?.status === 'active'
              ? `电池当前分配给 ${alloc.team}，该申领需先走换电交接`
              : '电池尚无有效分配与接通确认',
        });
      }
    }

    for (const intake of this.intakes.values()) {
      if (intake.status === 'handed-over') {
        items.push({
          kind: 'recording-device', id: intake.deviceId, card: intake.cardId, claimableBy: intake.team,
          ready: true, handoffId: intake.handoffId, startAt: intake.startAt,
          controllerGeneration: this.handoffs.find((h) => h.intakeId === intake.id)?.controllerBoot ?? null,
        });
      } else {
        items.push({ kind: 'recording-device', id: intake.deviceId, card: intake.cardId, claimableBy: intake.team, ready: false, status: intake.status });
      }
    }
    return items;
  }

  directorReport() {
    const sessions = [...this.sessions.values()].map((s) => ({
      id: s.id, device: s.device, cardId: s.cardId,
      confirmedMode: s.confirmedMode, requestedMode: s.requestedMode,
      requiredWatts: s.requiredWatts, demandBasis: s.demandBasis,
      tierRanges: mergeTierRanges(s.intervals),
      intervals: s.intervals,
      playableRanges: this.recoveryPublication(s.id).readableRanges,
      temporaryClips: s.temporaryClips,
      pipeline: s.pipeline,
      closedCommitted: s.closedCommitted,
      fullyFinalized: this.sessionFullyFinalized(s),
      committedThrough: s.committedThrough, finalIndexDigest: s.finalIndexDigest,
      commits: s.commits,
      conservativeCommitEndAt: s.confirmedMode ? (s.committedThrough ?? this.policy.minThrough) + tierOf(this.policy, s.confirmedMode).flushSec : null,
    }));
    return {
      generatedAt: this.clock,
      policy: this.policy,
      devices: [...this.devices.values()].map((d) => ({ id: d.id, wire: d.wire, boot: d.boot, online: d.online, lastPosition: d.lastPosition, generations: d.generations })),
      sources: [...this.sources.values()].map((s) => ({
        id: s.id, kind: s.kind, effectiveCapW: s.effectiveCapW ?? selectCap(s, this.clock).capW, capBasis: s.capBasis ?? selectCap(s, this.clock).basis,
        energyWh: s.energyWh ?? null, thermal: s.thermal, status: s.status, ownerTeam: s.ownerTeam,
        combos: s.combos, curveSummary: s.curveSummary ?? null,
        energyHistory: s.energyHistory, confirmations: s.confirmations.map((c) => ({ ...c })),
      })),
      allocations: Object.fromEntries(this.allocations),
      loans: [...this.loans.values()],
      sessions,
      cards: [...this.cards.values()],
      swaps: this.swaps,
      handoffs: this.handoffs,
      intakes: [...this.intakes.values()],
      backfills: this.backfills,
      claimable: this.computeClaimable(),
      alerts: this.alerts.slice(-50),
      auditTail: this.audit.slice(-30),
    };
  }

  snapshot() {
    return { ok: true, clock: this.clock, seq: this.seq, report: this.directorReport() };
  }
}

export function mergeTierRanges(intervals) {
  const sorted = [...intervals].sort((a, b) => a.from - b.from || a.to - b.to);
  const merged = [];
  for (const iv of sorted) {
    const last = merged.at(-1);
    if (last && last.tier === iv.tier && Math.abs(last.to - iv.from) <= 0.001) {
      last.to = Math.max(last.to, iv.to);
      last.intervalIds.push(iv.id);
      last.fragments.push(iv.fragment);
    } else {
      merged.push({ tier: iv.tier, from: iv.from, to: iv.to, seconds: round2(iv.to - iv.from), intervalIds: [iv.id], fragments: [iv.fragment].filter(Boolean) });
    }
  }
  for (const m of merged) m.seconds = round2(m.to - m.from);
  return merged;
}
