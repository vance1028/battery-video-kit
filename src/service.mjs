// 本地设备保障服务：把领域引擎接到合成台架的真实线路上，
// 对外提供 HTTP(/api) 与 JSON 行控制端口两套等价接口。
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { start as startBench, encode, reader } from '../tools/equipment.mjs';
import { AssuranceEngine } from './engine.mjs';
import { BenchClient } from './bench-client.mjs';

const drain = (ms = 20) => new Promise((r) => setTimeout(r, ms));

export class AssuranceService {
  /**
   * @param {object} opts
   * @param {object} [opts.fixture] 台架夹具（嵌入模式下同时用于启动替身）
   * @param {object} [opts.policy] 策略覆盖
   * @param {number} [opts.httpPort=0]
   * @param {number} [opts.controlPort=0]
   * @param {object} [opts.bench] 已启动的 equipment 台架实例（复用其 address/close）
   * @param {object} [opts.benchAddress] 外部台架地址 {controller, devices}
   * @param {boolean} [opts.embedBench=true] 无 bench/benchAddress 时是否在进程内启动台架
   */
  constructor(opts = {}) {
    this.opts = opts;
    this.fixture = opts.fixture ?? null;
    this.engine = new AssuranceEngine({ policy: opts.policy });
    if (this.fixture) this.engine.seedFixture(this.fixture);
    this.bench = opts.bench ?? null;
    this.externalAddress = opts.benchAddress ?? null;
    this.client = null;
    this.httpServer = null;
    this.controlServer = null;
    this.addresses = null;
    this.closing = false;
    this.flushedIntakes = new Set();
    this._cmdSeq = 0;
    this._ready = null;
  }

  static async start(opts = {}) {
    const service = new AssuranceService(opts);
    await service.start();
    return service;
  }

  async start() {
    this._ready = this._boot();
    await this._ready;
    return this;
  }

  ready() {
    return this._ready ?? Promise.resolve();
  }

  async _boot() {
    if (!this.bench && !this.externalAddress && this.opts.embedBench !== false && this.fixture) {
      this.bench = await startBench(this.fixture);
    }
    const address = this.bench?.address ?? this.externalAddress;
    if (!address) throw new Error('没有可用的台架地址：需要 fixture（内嵌启动）、bench 实例或 benchAddress');

    this.client = new BenchClient(address, {
      onObservation: (msg) => this.engine.ingest(msg),
      onDeviceStatus: (id, online, info) => {
        if (online) {
          this.engine.markDeviceOnline(id, { wire: info?.wire, boot: info?.boot });
          this.flushIntakes(id).catch(() => {});
        } else {
          this.engine.markDeviceOffline(id, info?.reason ?? 'disconnect');
        }
      },
    });
    await this.client.connect();

    this.httpServer = createHttpServer((req, res) => this.#handleHttp(req, res));
    this.httpServer.listen(this.opts.httpPort ?? 0, '127.0.0.1');
    await once(this.httpServer, 'listening');

    this.controlServer = createTcpServer((socket) => {
      const read = reader('line', (message) => {
        this.handleOp(message?.op, message)
          .then((data) => socket.write(encode({ ok: true, id: message?.id ?? null, op: message?.op, data }, 'line')))
          .catch((err) => socket.write(encode({ ok: false, id: message?.id ?? null, op: message?.op, error: errorBody(err) }, 'line')));
      });
      socket.on('data', (chunk) => { try { read(chunk); } catch { socket.destroy(); } });
      socket.on('error', () => {});
    });
    this.controlServer.listen(this.opts.controlPort ?? 0, '127.0.0.1');
    await once(this.controlServer, 'listening');

    this.addresses = {
      http: this.httpServer.address().port,
      control: this.controlServer.address().port,
      controller: address.controller,
      devices: address.devices,
      embeddedBench: Boolean(this.bench),
    };
    this.engine.logAudit('info', `保障服务已启动：HTTP ${this.addresses.http}，JSON-line ${this.addresses.control}`);
  }

  async #handleHttp(req, res) {
    try {
      if (req.method === 'GET' && req.url === '/api/health') {
        return this.#json(res, 200, { ok: true, service: 'battery-video-kit-assurance', clock: this.engine.clock, addresses: this.addresses });
      }
      if (req.method === 'GET' && req.url?.startsWith('/api/state')) {
        return this.#json(res, 200, { ok: true, data: this.engine.snapshot() });
      }
      if (req.method === 'GET' && req.url?.startsWith('/api/report')) {
        return this.#json(res, 200, { ok: true, data: this.engine.directorReport() });
      }
      if (req.method === 'POST' && req.url === '/api') {
        const body = await readBody(req);
        let message;
        try { message = JSON.parse(body || '{}'); }
        catch { return this.#json(res, 400, { ok: false, error: { code: 'BAD_JSON', message: '请求体不是合法 JSON' } }); }
        try {
          const data = await this.handleOp(message.op, message);
          return this.#json(res, 200, { ok: true, op: message.op, data });
        } catch (err) {
          const status = httpStatusFor(err);
          return this.#json(res, status, { ok: false, op: message.op, error: errorBody(err) });
        }
      }
      return this.#json(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '仅提供 GET /api/health|state|report 与 POST /api' } });
    } catch (err) {
      return this.#json(res, 500, { ok: false, error: errorBody(err) });
    }
  }

  #json(res, status, payload) {
    const text = JSON.stringify(payload);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
    res.end(text);
  }

  // ---- 操作分发（HTTP 与 JSON-line 共用） -------------------------------
  async handleOp(op, msg = {}) {
    if (!op) throw Object.assign(new Error('缺少 op'), { code: 'BAD_OP' });
    switch (op) {
      case 'health':
        return { service: 'battery-video-kit-assurance', clock: this.engine.clock, addresses: this.addresses };
      case 'state':
        return this.engine.snapshot();
      case 'report':
        return this.engine.directorReport();
      case 'audit':
        return { audit: this.engine.audit.slice(-Number(msg.limit ?? 100)), alerts: this.engine.alerts };

      case 'plan.start':
        return { plan: this.engine.planStart(msg) };

      case 'session.start':
        return this.startSession(msg);

      case 'session.finalize':
        return this.finalizeSession(msg);

      case 'decision.assess':
        return { decision: this.engine.assessContested(msg) };

      case 'decision.select':
        return this.selectDecision(msg);

      case 'device.command':
        return this.sendDeviceOp(msg.device, msg.opName ?? msg.commandOp ?? 'command', msg);

      case 'device.read':
        return { read: await this.client.readHistory(msg.device, { boot: msg.boot, after: msg.after ?? 0 }) };

      case 'device.status':
        return { devices: [...this.engine.devices.values()].map((d) => ({ id: d.id, online: d.online, boot: d.boot })) };

      case 'power.plan-swap':
      case 'power.swap':
        return this.planPowerSwap(msg);

      case 'loan.claim':
        return { loan: this.engine.claimLoan(msg) };

      case 'card.intake':
        return this.registerCardIntake(msg);

      case 'card.handoff':
        // 显式台面交割扫描：与设备上报的 card-handoff 走同一幂等入口。
        return this.engine.ingest({
          device: msg.device ?? 'return-desk', boot: this.engine.devices.get(msg.device ?? 'return-desk')?.boot ?? null,
          position: null, at: this.engine.clock, kind: 'card-handoff', body: msg,
        });

      case 'recovery.publish':
        return { publication: this.engine.recoveryPublication(msg.sessionId ?? msg.session) };

      case 'backfill.submit':
        return { backfill: this.engine.receiveBackfill({ device: msg.device, boot: msg.boot, at: this.engine.clock, kind: 'backfill', body: msg }) };

      case 'scene.advance': {
        const reply = await this.client.scene.advance(msg.to);
        this.engine.setClock(reply.at ?? msg.to);
        await drain(15); // 等设备线路上的观测进入引擎
        return { advanced: reply.at ?? msg.to };
      }
      case 'scene.inject': {
        const reply = await this.client.scene.inject(msg.device, msg.kind, msg.body ?? {});
        if (reply.position != null) await this.engine.waitForPosition(msg.device, reply.boot, reply.position, 1500);
        await drain(5);
        return { injected: reply };
      }
      case 'scene.isolate':
        return { control: await this.client.scene.isolate(msg.device) };
      case 'scene.connect':
        return { control: await this.client.scene.connect(msg.device) };
      case 'scene.restart':
        return { control: await this.client.scene.restart(msg.device) };
      case 'scene.drop-reply':
        return { control: await this.client.scene.dropReply(msg.device) };
      case 'scene.requests': {
        const reply = await this.client.scene.requests();
        return { at: reply.at, requests: reply.requests ?? [] };
      }

      case 'shutdown':
        setTimeout(() => this.close().catch(() => {}), 50);
        return { shuttingDown: true };

      default:
        throw Object.assign(new Error(`未知 op: ${op}`), { code: 'UNKNOWN_OP' });
    }
  }

  async sendDeviceOp(deviceId, opName, payload = {}) {
    if (!deviceId) throw Object.assign(new Error('缺少 device'), { code: 'BAD_REQUEST' });
    this._cmdSeq += 1;
    const id = `cmd-${deviceId}-${this._cmdSeq}-${Date.now().toString(36)}`;
    const command = this.engine.recordCommand({ id, device: deviceId, op: opName, payload });
    const ack = await this.client.sendCommand(deviceId, { op: opName, id, ...payload });
    this.engine.ackCommand(id, ack);
    return { command, ack };
  }

  async startSession(msg) {
    const plan = this.engine.planStart(msg);
    if (!plan.committable && !msg.force) {
      return { started: false, plan, reason: 'PLAN_NOT_COMMITTABLE' };
    }
    const sessionId = msg.sessionId ?? `s-${Date.now().toString(36)}`;
    const deviceId = msg.deviceId ?? 'recorder';
    const powerDevice = msg.powerDevice ?? 'battery';
    const mode = msg.mode ?? plan.mode;
    const commands = [];
    // 真实办理开机/附加：先让电源替身按合同给目标终端上电。
    commands.push(await this.sendDeviceOp(powerDevice, 'power-on', {
      pack: plan.packId, target: deviceId, session: sessionId, mode,
    }));
    // 再让录制终端开始录制写入。
    commands.push(await this.sendDeviceOp(deviceId, 'record-start', {
      session: sessionId, mode, card: msg.cardId ?? plan.cardId ?? null, startAt: msg.startAt ?? this.engine.clock,
    }));
    this.engine.getSession(sessionId);
    this.engine.logAudit('info', `场次 ${sessionId} 已通过替身实际办理开机与录制开始（档 ${mode}）`);
    return { started: true, sessionId, plan, commands };
  }

  /**
   * 收尾：导演要求编码器合拢最后片段并提交索引。命令真实下发到录制终端；
   * 命令被接受不等于索引已提交——必须再收到带 indexDigest 的 commit 观测。
   */
  async finalizeSession(msg) {
    const sessionId = msg.sessionId ?? 'r3';
    const session = this.engine.getSession(sessionId);
    const deviceId = msg.device ?? session.device ?? 'recorder';
    const result = await this.sendDeviceOp(deviceId, 'finalize', {
      session: sessionId, card: session.cardId ?? msg.cardId ?? null,
      through: session.committedThrough ?? null,
      reason: msg.reason ?? 'director-finalize',
    });
    this.engine.logAudit('info', `已经替身办理收尾 ${sessionId}（cmd=${result.command.id}，ack=${result.ack.acknowledged}）；等待 commit/indexDigest 证明`);
    return { sessionId, finalizeCommand: result.command, ack: result.ack,
      note: 'finalize 仅表示收尾请求已送达；只有后续 commit（含 indexDigest）才能证明最后索引提交' };
  }

  async selectDecision(msg) {
    const choice = String(msg.choice ?? '').toLowerCase();
    const mode = choice === 'b' || choice === 'voice' || choice === 'voice-finish-on-time' ? 'voice'
      : choice === 'a' || choice === 'hd' || choice === 'hd-first' ? 'high' : msg.mode;
    if (!mode || !this.engine.policy.tiers[mode]) {
      throw Object.assign(new Error(`choice 必须是 voice(B) 或 hd(A)`), { code: 'BAD_CHOICE' });
    }
    const sessionId = msg.sessionId ?? 'r3';
    const session = this.engine.getSession(sessionId);
    const deviceId = msg.device ?? session.device ?? 'recorder';
    const id = `cmd-mode-${sessionId}-${mode}-${Date.now().toString(36)}`;
    this.engine.recordCommand({ id, device: deviceId, op: 'set-mode', payload: { mode, session: sessionId } });
    const gate = this.engine.recordModeRequest(sessionId, mode, { commandId: id });
    const ack = await this.client.sendCommand(deviceId, { op: 'set-mode', id, mode, session: sessionId, reason: msg.reason ?? 'director-decision' });
    this.engine.ackCommand(id, ack);
    return {
      selected: choice || mode, mode, gate, ack,
      note: '降码率请求已由设备线路实际发出；所需功率仍按设备读回的已确认档位计算，收到 recorder/mode 读回后才改变。',
    };
  }

  async planPowerSwap(msg) {
    const swap = this.engine.planSwap(msg);
    const commands = [];
    const powerDevice = msg.powerDevice ?? 'battery';
    const deskDevice = msg.deskDevice ?? 'return-desk';
    commands.push(await this.sendDeviceOp(powerDevice, 'power-swap', {
      swapId: swap.id, pack: swap.pack, fromTeam: swap.fromTeam, toTeam: swap.toTeam,
      overlapSec: swap.overlapSec, overlapBoundSec: swap.overlapBoundSec, session: swap.sessionId,
    }));
    commands.push(await this.sendDeviceOp(deskDevice, 'loan-swap', {
      swapId: swap.id, pack: swap.pack, fromTeam: swap.fromTeam, toTeam: swap.toTeam, planned: msg.planned ?? null,
    }));
    return { swap, commands };
  }

  async registerCardIntake(msg) {
    const { intake, duplicate } = this.engine.registerIntake(msg);
    let ack = null;
    if (this.client.deviceOnline(intake.deviceId)) {
      ack = await this.flushIntakeOne(intake);
    }
    return { intake, duplicate, ack };
  }

  async flushIntakes(deviceId) {
    for (const intake of this.engine.intakes.values()) {
      if (intake.deviceId !== deviceId) continue;
      if (this.flushedIntakes.has(intake.id)) continue;
      if (intake.status === 'handed-over') continue;
      await this.flushIntakeOne(intake);
    }
  }

  async flushIntakeOne(intake) {
    this.flushedIntakes.add(intake.id);
    intake.flushedAt = this.engine.clock;
    intake.status = 'device-received-command';
    const id = `cmd-intake-${intake.id}`;
    this.engine.recordCommand({ id, device: intake.deviceId, op: 'card-intake', payload: { intakeId: intake.id, cardId: intake.cardId } });
    const ack = await this.client.sendCommand(intake.deviceId, {
      op: 'card-intake', id, intakeId: intake.id, cardId: intake.cardId,
      team: intake.team, startAt: intake.startAt, config: intake.config, durability: intake.durability,
    });
    this.engine.ackCommand(id, ack);
    this.engine.logAudit('info', `离线/在线来件 ${intake.id} 的真实接收命令已发往 ${intake.deviceId}（ack=${ack.acknowledged}）`);
    return ack;
  }

  async close() {
    if (this.closing) return;
    this.closing = true;
    try { this.httpServer?.closeAllConnections?.(); } catch {}
    try { this.controlServer?.closeAllConnections?.(); } catch {}
    try { await new Promise((resolve) => this.httpServer?.close(() => resolve())); } catch {}
    try { await new Promise((resolve) => this.controlServer?.close(() => resolve())); } catch {}
    try { await this.client?.close(); } catch {}
    if (this.bench && this.opts.closeBench !== false) {
      try { await this.bench.close(); } catch {}
    }
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1_048_576) { reject(new Error('请求体过大')); req.destroy(); }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function errorBody(err) {
  return { code: err.code ?? 'INTERNAL', message: err.message ?? String(err) };
}

function httpStatusFor(err) {
  if (/^(BAD_|UNKNOWN_OP|INTAKE_NEEDS)/.test(err.code ?? '')) return 400;
  if (/ALLOCATED|NOT_FINALIZED|OVERLAP|MISMATCH|CONFLICT|BLOCKED/.test(err.code ?? '')) return 409;
  if (err.code === 'UNKNOWN_PACK') return 404;
  return 500;
}

// 便捷启动：node tools/service.mjs [fixture] [--port 8787] [--control-port 8788]
// [--bench-address-file addr.json]
export async function startFromCli(argv = process.argv.slice(2)) {
  let fixturePath = new URL('../fixtures/session.json', import.meta.url);
  let httpPort = Number(process.env.SERVICE_PORT ?? 8787);
  let controlPort = Number(process.env.SERVICE_CONTROL_PORT ?? 8788);
  let benchAddressFile = process.env.BENCH_ADDRESS_FILE ?? null;
  let benchAddress = process.env.BENCH_ADDRESS ? JSON.parse(process.env.BENCH_ADDRESS) : null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port') httpPort = Number(argv[++i]);
    else if (arg === '--control-port') controlPort = Number(argv[++i]);
    else if (arg === '--bench-address-file') benchAddressFile = argv[++i];
    else if (arg === '--bench-address') benchAddress = JSON.parse(argv[++i]);
    else if (!arg.startsWith('--')) fixturePath = new URL(arg, new URL('../', import.meta.url));
  }
  const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
  if (benchAddressFile) benchAddress = JSON.parse(await readFile(benchAddressFile, 'utf8'));
  const service = await AssuranceService.start({ fixture, httpPort, controlPort, benchAddress });
  process.stdout.write(JSON.stringify({ service: service.addresses, bench: service.bench?.address ?? benchAddress }) + '\n');
  return service;
}
