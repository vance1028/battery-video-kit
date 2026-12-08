// 演练策略：把 fixtures/session.json 中给出的功耗、动作时限映射为保障服务的判定参数。
// 所有 operational 时刻与时长均以秒记（见 docs/equipment.md）。

export const DEFAULT_POLICY = {
  // 温度超过该限值后，电源侧必须按最新降额证据重算上限；
  // 仅当降额来件明确给出“本包”的新功率上限时才做数值钳制，
  // 温度本身只触发“需要新能力确认”的流程闸门。
  tempLimitC: 50,
  // 降码率请求发出后，设备实际转档的最差确认时间（仅用于规划；
  // 实际所需功率永远以设备读回为准，见 engine 的 readback 闸门）。
  modeSwitchWorstSec: 12,
  // 换电期间两路电源硬件允许的重叠上界（transfer.visibleOverlapSec）。
  overlapMaxSec: 3,
  // 借还台约定的换入动作预算（next.swapSec）。
  swapBudgetSec: 8,
  // 备用电源允许处于待命/重叠安排的最长时间（transfer.standbyMaxSeconds）。
  standbyMaxSec: 28,
  // 下一组已约换入时点（next.plannedStart）。
  plannedNextStart: 56,
  // 演练允许的最晚换入/启动边界（next.allowedLateThrough）。
  allowedLateThrough: 85,
  // 原组已保证的最少媒体终点（current.recordMinimumThrough）。
  minThrough: 44,
  // 高档（高清）在真实能力下可争取的终点（current.highPossibilityThrough）。
  hdThrough: 51,
  decisionAt: 30,
  nextTeam: 'blue',
  primaryPack: 'P57',
  // 各档位：watts 为该档整机需求；flushSec 为“停止采集到索引合拢”的最差收尾总时长，
  // 并拆成录音/视频/写卡三段各自的最差尾部（秒），三段串行计入承诺。
  tiers: {
    high: {
      label: '高清档', clarity: 'hd', watts: 14, flushSec: 20,
      pipeline: { audio: 3, video: 12, card: 5 },
    },
    voice: {
      label: '清楚声音档', clarity: 'clear-audio', watts: 7, flushSec: 8,
      pipeline: { audio: 2, video: 4, card: 2 },
    },
  },
  energyReserveWh: 0,
};

function scalePipeline(tier, flushSec) {
  const base = tier.pipeline ?? { audio: 0.15, video: 0.65, card: 0.2 };
  const sum = Object.values(base).reduce((a, b) => a + b, 0);
  if (Number.isInteger(sum) && sum === flushSec) return { ...base };
  // 按比例缩放并取整，保证三段最差尾部之和等于该档 flushSec。
  const raw = Object.fromEntries(Object.entries(base).map(([k, v]) => [k, (v / sum) * flushSec]));
  const out = { audio: Math.floor(raw.audio), video: Math.floor(raw.video), card: Math.floor(raw.card) };
  let rest = flushSec - (out.audio + out.video + out.card);
  const order = ['card', 'video', 'audio'];
  for (const k of order) {
    if (rest <= 0) break;
    out[k] += 1;
    rest -= 1;
  }
  return out;
}

export function policyFromFixture(parameters = {}) {
  const policy = structuredClone(DEFAULT_POLICY);
  if (parameters.policy && typeof parameters.policy === 'object') {
    Object.assign(policy, parameters.policy);
  }
  const modes = parameters.modes ?? {};
  for (const [name, spec] of Object.entries(modes)) {
    const previous = policy.tiers[name] ?? { label: name, clarity: name, pipeline: {} };
    const flushSec = Number.isFinite(spec.flushSec) ? spec.flushSec : previous.flushSec;
    policy.tiers[name] = {
      ...previous,
      label: previous.label ?? name,
      clarity: previous.clarity ?? name,
      watts: Number.isFinite(spec.watts) ? spec.watts : previous.watts,
      flushSec,
      pipeline: scalePipeline(previous, flushSec),
    };
  }
  const current = parameters.current ?? {};
  if (Number.isFinite(current.at)) policy.decisionAt = current.at;
  if (Number.isFinite(current.recordMinimumThrough)) policy.minThrough = current.recordMinimumThrough;
  if (Number.isFinite(current.highPossibilityThrough)) policy.hdThrough = current.highPossibilityThrough;
  const next = parameters.next ?? {};
  if (next.team) policy.nextTeam = next.team;
  if (Number.isFinite(next.plannedStart)) policy.plannedNextStart = next.plannedStart;
  if (Number.isFinite(next.swapSec)) policy.swapBudgetSec = next.swapSec;
  if (Number.isFinite(next.allowedLateThrough)) policy.allowedLateThrough = next.allowedLateThrough;
  const transfer = parameters.transfer ?? {};
  if (Number.isFinite(transfer.standbyMaxSeconds)) policy.standbyMaxSec = transfer.standbyMaxSeconds;
  if (Number.isFinite(transfer.visibleOverlapSec)) policy.overlapMaxSec = transfer.visibleOverlapSec;
  const battery = parameters.battery ?? {};
  if (battery.id) policy.primaryPack = battery.id;
  if (Number.isFinite(battery.wh)) policy.primaryPackWh = battery.wh;
  // docs/equipment.md 明确：降额观测里的 localSmallPackWatts 指备用小包，
  // 未改变 P57 的接入上限。该值用于建立“备用小包”电源档案（与事件读数互证）。
  if (Number.isFinite(battery.derateWatts)) policy.smallPackCapW = battery.derateWatts;
  return policy;
}

export function tierOf(policy, mode) {
  return policy.tiers[mode] ?? null;
}
