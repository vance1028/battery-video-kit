# 设备保障服务

`src/engine.mjs` 是无套接字的领域引擎，`src/bench-client.mjs` 用台架公布的同款
`encode/reader` 真实接入控制端与各设备线路，`src/service.mjs` 把二者组装为本地服务，
对外提供 **HTTP**（`POST /api`、`GET /api/health|state|report`）与 **JSON 行 TCP 控制端口**
（请求 `{op,id,...}`，应答 `{ok,id,op,data|error}`）两套等价接口。

启动：`npm run service`（默认 HTTP 8787 / 行端口 8788，可用 `--port`、`--control-port`
或 `SERVICE_PORT`、`SERVICE_CONTROL_PORT` 覆盖；库内启动端口传 `0` 由内核分配）。
第一行 stdout 是地址 JSON：`{"service":{"http":..,"control":..,"controller":..,"devices":{..}},"bench":{..}}`。

## 操作（op）

| op | 入参要点 | 说明 |
| --- | --- | --- |
| `health` | — | 健康与地址 |
| `state` | — | 引擎完整快照（时钟、设备代次、电源、场次、卡、借贷、交割、补传、告警） |
| `report` | — | 导演总览：区间档位、可播范围、合拢证明、可领取清单、余量、审计尾 |
| `audit` | `limit` | 审计/告警 |
| `plan.start` | `deviceId,cardId,team,startAt,mode,durationSec,sourceId` | 开新录像前的真实可运行时段与收尾能力；返回 `committable` 与 blockers，**不发设备命令** |
| `session.start` | 同 `plan.start` 加 `sessionId,powerDevice` | 先规划；通过后向电源设备发 `power-on`、向录制终端发 `record-start`（真实带 id 命令与回执） |
| `decision.assess` | `at,sessionId,pack` | 温度降额+立即领电池的 A/B 双方案对账（时间账、功率/能量/热闸门、余量、当时可领取项） |
| `decision.select` | `choice:'A'|'B'|'hd'|'voice',sessionId,device` | 记录决策并向 recorder 真实下发 `set-mode`；读回前需求功率不变 |
| `device.command` | `device,opName,...payload` | 透传任意带 id 设备命令，等待 accepted 回执（超时/断线返回 `acknowledged:false`） |
| `device.read` | `device,boot,after` | 经设备线路回读保留来件；旧代次返回 `gap:true` |
| `device.status` | — | 各设备在线/代次 |
| `power.swap` / `power.plan-swap` | `pack,fromTeam,toTeam,sessionId,overlapSec` | 校验合拢与重叠上界并建换电计划，向电源柜/借还台发 `power-swap`、`loan-swap` |
| `loan.claim` | `pack,team,phase,planned,urgent` | 登记借还申领；与现行分配冲突时返回 `blocked` |
| `card.intake` | `deviceId,cardId,team,startAt,config,durability` | 组员提交新带卡设备与开始时间；设备在线立即补发 `card-intake`，离线排队、重连自动补发 |
| `card.handoff` | `card/intakeId,...` | 台面显式交割扫描，与设备上报的 `card-handoff` 同一幂等入口 |
| `recovery.publish` | `sessionId` | 突然失电后的独立可读旧范围 + 带保管端临时片段 + 卡可拆判定 |
| `backfill.submit` | `device,boot,claimControllerBoot,effectiveConfig,durability,records` | 经 API 提交补传（设备线路的 `backfill` kind 走同一核对） |
| `scene.advance` | `to` | 代理台架控制端推进场景时钟并投递既有事件 |
| `scene.inject` | `device,kind,body` | 代理注入现场原始来件，并等待该 position 进入引擎 |
| `scene.isolate/connect/restart/drop-reply/requests` | `device` | 真实断链、恢复、重启（代次+1）、丢一次回执、查询台架实际收到的带 id 请求 |
| `shutdown` | — | 关闭服务 |

领域事件 kind（设备报文 `{device,boot,position,at,kind,body}`）：
`contract`（旧包已接档案 V/A/Wh）、`power-report`（新背包 combos+curve）、
`derate`/`thermal`（温度与降额；`localSmallPackWatts` 归因备用小包）、
`recorder`（档位/片段/indexed 读回）、`segment`（区间档位台账）、`commit`（indexDigest 最终提交）、
`card-slot`、`loan`、`card-received`、`card-handoff`/`card-delivered`（实物交割，幂等）、
`temp-clip`（带 custodian 的临时片段）、`power-loss`、`backfill`、`pipeline`/`stage`（录音/视频/写卡状态）。

## 判定规则（与题目逐条对应）

1. **可运行时段与收尾**：功率闸门 `tier.watts ≤ 电源有效上限`；能量闸门
   `needWh = W ×(录制秒数 + 最差收尾秒)/3600 ≤ remainingWh`，两者独立。
   可连续录制秒数 `energyRunnableSec = remainingWh×3600/W`。收尾承诺按
   `录音+视频+写卡` 三段最差尾部串行（夹具档位 high=20s=3+12+5，voice=8s=2+4+2）。
2. **电源证据版本化**：`selectCap` 只选针对本电源的最新证据；出现针对本包的显式
   `thermal-derate.capW` 后，旧合同额定仅留历史、不再用于承诺。别的电源读数
   （`localSmallPackWatts=11`）只更新 `LOCAL-SMALL`。新背包用 active combo 的 `maxW`
   或曲线末点功率；曲线最小值进入摘要。
3. **读回门控**：`session.requestedMode` 与 `confirmedMode` 分离；`requiredWatts`
   只在收到 `recorder` 档位读回时更新（`decision.select` 后立即查询仍为旧档功率）。
4. **合拢证明**：`sessionFullyFinalized` 要求存在带 `indexDigest` 的 commit，且
   `committedThrough ≥ 全部 interval.to`。`indexed:true`、卡区间出现、单次早期提交后
   又有新区间，都不满足；因此 SD13 类情形卡不可拆、换电被 `SESSION_NOT_FINALIZED` 拒绝。
5. **换电重叠**：请求重叠 `> transfer.visibleOverlapSec=3` 直接
   `OVERLAP_EXCEEDS_HARDWARE_BOUND`；换电计划要求旧场次合拢；分配转移只在
   `loan phase=connected/handed-over` 确认后发生。
6. **电池独占**：`allocations` 每包一个活跃团队；`allocatePack` 跨团队直接抛
   `BATTERY_ALREADY_ALLOCATED`；换电 `fromTeam` 与当前分配不符抛 `ALLOCATION_MISMATCH`。
   `report.claimable` 对已验证交接出就绪项、对竞争申领出阻挡项，不会把同一电池同时
   列为两组可领。
7. **失电恢复发布**：`recovery.publish` 的 `readableRanges` 只含 commit 覆盖的旧范围；
   其余区间进 `temporaryClips` 并带 `custodian`（默认 `recorder-card:<card>`，
   手机缓冲为 `tablet-usb` 等）；`card.removable/handoffAllowed` 由完全合拢决定。
8. **实物交割与补传**：交割按 `handoffKey/card/intakeId` 幂等，每卡恰好一条；记录
   `controllerBoot`（领取时代次）、`effectiveConfig`、`durability`。补传核对三要素
   （配置完整、耐久完整、`claimControllerBoot ≤ 当前 boot`）给出 `valid`；旧代次
   `read` 在台架侧返回 `gap:true`，position 只在单设备单代次内使用，不跨设备推断顺序。

## 旗舰决策的数值口径（fixtures/session.json）

决策时刻 `now=30`，`through` 与场景时钟同轴（演练约定，秒）：

- A/HD：目标 `highPossibilityThrough=51`，最差收尾 `high.flushSec=20`
  → 可承诺合拢 `51+20=71`；加 `next.swapSec=8` → 蓝组保守可上电 `79`；
  对预约 `plannedStart=56` 晚 23s，对 `allowedLateThrough=85` 余 6s。
  功率 14W 对 P57 合同上限 18W（余量 4W）通过；但 t=30 超温通知未给 P57 新上限，
  HD 承诺被热流程闸门挂起（需超温后新能力读回；t=37 tablet-usb 的 9V/2A 确认是该读回，
  而演练已选择 B 并在 t=41 读到 voice）。
- B/voice：保护 `recordMinimumThrough=44`，最差收尾 8s → 保守合拢 `52`；
  功率 7W 对 18W（也高于备用小包 11W，余量 4W）双闸门通过。实际轨迹
  t=41 读回 voice、t=50 commit（尾段实测 6s ≤ 8），t=56 完成蓝组接通；
  下一场启动余量：最差口径 `52+8=60`（对 56 保守偏差 +4），实际口径以
  `commit.actualAt=50` 重算，50→56 交接窗口 6s，对外宽限 85 余 29s。

`tools/drill.mjs` 把上述全过程（含真实 `session.finalize` 收尾命令、三段流水线状态、
离线来件、重启补传、失电恢复、硬降额自检）以真实 HTTP/线路跑一遍并做 54 项断言，
产物在 `reports/drill-report.json`。
