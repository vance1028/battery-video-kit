# 田间摄录背包的供电协商与录像完整收尾

本地设备台架供 USB-PD 合成测量和媒体实际收尾联调，提供合成现场参数、设备各自的传输入口和现场原始读数。设备字段与通信见 [本地设备通讯](docs/equipment.md)，保障服务的接口与判定规则见 [设备保障服务](docs/service.md)。

使用 Node.js 22.14.0 和内置库，无第三方依赖。

## 三个入口

| 命令 | 作用 |
| --- | --- |
| `npm test` | 全部测试：台架报文/回读/断线（原有）、领域规则单测、服务真实线路 E2E |
| `npm run equipment` | 只启动合成设备台架，第一行打印端口地址；用 Ctrl+C 停止；可向本地控制端注入新设备来件 |
| `npm run service` | 启动**设备保障服务**（默认在进程内同时启动台架），第一行打印 `{service:{http,control,...}, bench}` 地址；HTTP 与 JSON 行两套接口 |
| `npm run drill` | 端到端演练“温度降额 + 下一组立即领通用电池”的完整决策与执行，54 项不变量核对，退出码非 0 即有失败；完整报告写 `reports/drill-report.json` |

服务也可以连接已运行的台架（直接用 node 启动时第一行即地址 JSON；若用 `npm run equipment`
重定向，可用 `grep -E '^\{"controller"'` 取出 JSON 行）：

```bash
node tools/equipment.mjs > /tmp/eq.addr &       # 第一行是地址 JSON
ADDR=$(head -1 /tmp/eq.addr)
node tools/service.mjs --bench-address "$ADDR" --port 8787 --control-port 8788
# 或 --bench-address-file /tmp/eq.addr（文件内容为 equipment 打印的地址 JSON）
```

## 服务在演练中实际办理的事

`npm run drill` 用真实 TCP（line / 2 字节长度 binary）与 UDP 线路连接台架，经 HTTP 接口驱动同一条场景时钟，覆盖：

1. **开场规划**：对新带卡设备给出真实可运行时段（功率上限 × 剩余能量分别计算）与录音/视频/写卡三段最差收尾时间。
2. **双方案对账**（t=30 同时收到 51°C 降额与蓝组立即领取 P57）：
   - 方案 A 高清先行：14W 对 P57 已确认 18W 功率可行，但超温后旧合同额定不能直接用于 HD 承诺（需新能力读回）；最差合拢 `51+20=71s`，加换电预算保守换入 `79s`，错过 56 约定（在 85 宽限内余 6s）。
   - 方案 B 降到清楚声音档：请求发出后**只在 recorder 读回 `voice` 时**把需求从 14W 改为 7W；保护最少 through=44，最差合拢 `44+8=52s`，实际 commit `through=44 digest=a13de actualAt=50`，56s 准点把 P57 交接蓝组。
   - 报告逐区间给出同一场 r3 的档位台账：`high[0→30]`、`voice[30→44]`，并显式列出下一场启动所用余量口径。
3. **归因与独占**：`derate.localSmallPackWatts=11` 只建立备用小包 `LOCAL-SMALL` 档案，不改 P57 的 18W 接入上限；显式 `capW` 热降额才取代旧额定（单测覆盖 63°C→11W 拒绝 high）。P57 同一时刻只分配给一组，冲突申领返回 `BATTERY_ALREADY_ALLOCATED/ALLOCATION_MISMATCH`。
4. **合拢与交割**：`recorder.indexed` 和已出现卡区间都不能证明最后索引提交；只有带 `indexDigest` 的 `commit` 才合拢。SD11/SD12 的实物卡交割每卡恰好一次（重复凭证幂等），记录有效配置、耐久记录与领取当时控制器代次。
5. **离线与补传**：recorder-blue 先 `isolate`，组员带卡来件排队；重连后服务自动补发真实 `card-intake`；重启（boot 2→3）后旧代次 `read` 返回 `gap:true`，补传核对 `claimControllerBoot=2` 与当前代次。
6. **突然失电恢复**：r4 仅 `[0,12]` 有 `r4-d1` 提交 → 只发布该独立可读旧范围；`[12,26]` 卡区间列为临时片段（保管端 `recorder-card:SD13`），手机音频临时片段标明保管端 `tablet-usb`；SD13 不可拆、不可交割。

## 代码结构

```
src/policy.mjs          演练参数 → 判定策略（档位功率/三段最差收尾/重叠上界/余量）
src/engine.mjs          事件溯源领域引擎：电源证据选择、功率/能量双闸门、读回门控、
                        区间档位台账、提交证明、恢复发布、分配独占、交割幂等、补传核对、双方案决策
src/bench-client.mjs     台架真实线路客户端（复用 tools/equipment.mjs 的 encode/reader）
src/service.mjs         AssuranceService：HTTP /api + JSON 行控制端口 + 操作编排
tools/service.mjs       服务 CLI 入口
tools/drill.mjs         端到端演练与核对
test/model.test.mjs     15 个领域规则单测
test/service.test.mjs   3 个真实套接字/HTTP E2E（含 UDP、断线重连、重启代次、开机收尾）
fixtures/session.json   原始现场来件与参数（台架与测试共用，未改动其报文）
reports/drill-report.json  演练产物（gitignore，运行 drill 生成）
```

向本地控制端注入新设备来件的方式仍见 [docs/equipment.md](docs/equipment.md)；服务的 op 清单与判定公式见 [docs/service.md](docs/service.md)。
