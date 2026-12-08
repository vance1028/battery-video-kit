// 台架线路客户端：用 tools/equipment.mjs 公布的同款编解码，
// 真实连接场景控制端（JSON 行）与各设备端口（line / binary / udp）。
import { createConnection } from 'node:net';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { encode, reader } from '../tools/equipment.mjs';

const HOST = '127.0.0.1';

export class BenchClient {
  /**
   * @param {{controller:number, devices:Record<string,{port:number,wire:string}>}} address
   */
  constructor(address, { onObservation, onDeviceStatus, onControllerMessage } = {}) {
    this.address = address;
    this.onObservation = onObservation ?? (() => {});
    this.onDeviceStatus = onDeviceStatus ?? (() => {});
    this.onControllerMessage = onControllerMessage ?? (() => {});
    this.closing = false;
    this.controller = null;
    this.controllerQueue = Promise.resolve();
    this.controllerWaiter = null;
    this.devices = new Map();
    this.commandSeq = 0;
    this.readyPromise = this.#buildReady();
  }

  #buildReady() {
    this._readyResolvers = [];
    return new Promise((resolve) => {
      this._readyResolve = resolve;
      this._readyCheck();
    });
  }

  _readyCheck() {
    if (this.closing) return;
    const controllerOk = this.controller?.ready;
    const devicesOk = [...this.devices.values()].every((d) => d.online);
    if (controllerOk && devicesOk && this.devices.size === Object.keys(this.address.devices ?? {}).length) {
      this._readyResolve?.();
    }
  }

  async ready(timeoutMs = 5000) {
    await Promise.race([
      this.readyPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('BenchClient ready 超时')), timeoutMs)),
    ]);
  }

  async connect() {
    await this.#connectController();
    for (const [id, addr] of Object.entries(this.address.devices ?? {})) {
      this.#openDevice(id, addr);
    }
    await this.ready();
  }

  // ---- 控制端（JSON 行，串行请求/应答） ----------------------------------
  async #connectController() {
    const socket = createConnection({ port: this.address.controller, host: HOST });
    this.controller = { socket, ready: false };
    const read = reader('line', (message) => {
      this.onControllerMessage(message);
      const waiter = this.controllerWaiter;
      this.controllerWaiter = null;
      waiter?.(message);
    });
    socket.on('data', (chunk) => { try { read(chunk); } catch { socket.destroy(); } });
    socket.on('error', () => {});
    socket.on('close', () => {
      this.controller.ready = false;
      if (this.closing) return;
      // 控制端断开时重连（演练中台架通常常驻）。
      setTimeout(() => { if (!this.closing) this.#connectController().catch(() => {}); }, 200);
    });
    await once(socket, 'connect');
    this.controller.ready = true;
    this._readyCheck();
  }

  controllerCommand(message) {
    const run = this.controllerQueue.then(() => new Promise((resolve, reject) => {
      if (!this.controller?.socket || this.controller.socket.destroyed) {
        reject(new Error('控制端未连接'));
        return;
      }
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.controllerWaiter = null;
        reject(new Error(`控制端应答超时: ${message.op}`));
      }, 2000);
      timer.unref?.();
      this.controllerWaiter = (reply) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(reply);
      };
      this.controller.socket.write(encode(message, 'line'));
    }));
    this.controllerQueue = run.catch(() => {});
    return run;
  }

  // 场景控制端封装：供服务代理现场演练操作。
  scene = {
    advance: (to) => this.controllerCommand({ op: 'advance', to }),
    inject: (device, kind, body) => this.controllerCommand({ op: 'inject', device, kind, body }),
    isolate: (device) => this.controllerCommand({ op: 'isolate', device }),
    connect: (device) => this.controllerCommand({ op: 'connect', device }),
    restart: (device) => this.controllerCommand({ op: 'restart', device }),
    dropReply: (device) => this.controllerCommand({ op: 'drop-reply', device }),
    requests: () => this.controllerCommand({ op: 'requests' }),
  };

  // ---- 设备线路 -----------------------------------------------------------
  #openDevice(id, addr) {
    const state = {
      id, addr, wire: addr.wire, socket: null, online: false, connecting: false,
      ackWaiters: new Map(), readWaiters: new Map(), reconnectTimer: null, attempts: 0,
    };
    this.devices.set(id, state);
    if (addr.wire === 'udp') this.#openUdp(state);
    else this.#openTcp(state);
    return state;
  }

  #openTcp(state) {
    const socket = createConnection({ port: state.addr.port, host: HOST });
    state.socket = socket;
    state.connecting = true;
    const read = reader(state.wire, (message) => this.#handleDeviceMessage(state.id, message));
    socket.on('data', (chunk) => { try { read(chunk); } catch { socket.destroy(); } });
    socket.on('error', () => {});
    socket.on('connect', () => {
      state.connecting = false;
      state.attempts = 0;
      const helloId = `hello-${state.id}-${++this.commandSeq}`;
      socket.write(encode({ op: 'hello', id: helloId }, state.wire));
    });
    socket.on('close', () => {
      state.online = false;
      this.#failWaiters(state, 'connection-closed');
      this.onDeviceStatus(state.id, false, { reason: 'socket-close' });
      if (!this.closing) this.#scheduleReconnect(state);
    });
  }

  #openUdp(state) {
    const socket = createSocket('udp4');
    state.socket = socket;
    socket.on('message', (buffer, sender) => {
      if (sender.address !== HOST) return;
      try {
        const message = JSON.parse(buffer.toString('utf8'));
        this.#handleDeviceMessage(state.id, message);
      } catch {
        // 无法解码的 UDP 来件忽略（与台架一致）。
      }
    });
    socket.on('error', () => {});
    // UDP 无连接：绑定临时端口后发 listen 订阅，台架回 online 后即视为在线。
    socket.bind(0, HOST);
    socket.once('listening', () => {
      const listenId = `listen-${state.id}-${++this.commandSeq}`;
      socket.send(encode({ op: 'listen', id: listenId }, 'udp'), state.addr.port, HOST);
    });
  }

  #scheduleReconnect(state) {
    if (state.reconnectTimer || this.closing) return;
    state.attempts += 1;
    const delay = Math.min(1000, 80 * state.attempts);
    state.reconnectTimer = setTimeout(() => {
      state.reconnectTimer = null;
      if (this.closing) return;
      this.#openTcp(state);
    }, delay);
    state.reconnectTimer.unref?.();
  }

  #handleDeviceMessage(id, message) {
    const state = this.devices.get(id);
    if (!state) return;
    if (message?.type === 'online') {
      state.online = true;
      state.boot = message.boot;
      this.onDeviceStatus(id, true, message);
      this._readyCheck();
      return;
    }
    if (message?.type === 'accepted' && message.id) {
      const waiter = state.ackWaiters.get(message.id);
      if (waiter) {
        state.ackWaiters.delete(message.id);
        clearTimeout(waiter.timer);
        waiter.resolve({ acknowledged: true, receipt: message });
      }
      this.onDeviceStatus(id, true, { boot: message.boot, kind: 'receipt' });
      return;
    }
    if (message?.type === 'read' && message.id) {
      const waiter = state.readWaiters.get(message.id);
      if (waiter) {
        state.readWaiters.delete(message.id);
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      }
      return;
    }
    if (message?.type === 'invalid' && message.id) {
      const waiter = state.ackWaiters.get(message.id) ?? state.readWaiters.get(message.id);
      if (waiter) {
        state.ackWaiters.delete(message.id);
        state.readWaiters.delete(message.id);
        clearTimeout(waiter.timer);
        waiter.resolve?.({ acknowledged: false, invalid: message });
        waiter.reject?.(new Error(`设备返回 invalid: ${message.id}`));
      }
      return;
    }
    // 物理观测报文：{device, boot, position, at, kind, body}
    this.onObservation(message);
  }

  #failWaiters(state, reason) {
    for (const [id, waiter] of state.ackWaiters) {
      clearTimeout(waiter.timer);
      waiter.resolve({ acknowledged: false, disconnected: true, reason });
      state.ackWaiters.delete(id);
    }
    for (const [id, waiter] of state.readWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`设备 ${state.id} 连接关闭：${reason}`));
      state.readWaiters.delete(id);
    }
  }

  /** 向设备发送带 id 命令并等待 accepted 回执（超时/断线返回未确认，不抛）。 */
  async sendCommand(deviceId, payload = {}, { timeoutMs = 2000 } = {}) {
    const state = this.devices.get(deviceId);
    if (!state) throw new Error(`UNKNOWN_DEVICE_ADDRESS: ${deviceId}`);
    const id = payload.id ?? `cmd-${deviceId}-${++this.commandSeq}-${Date.now().toString(36)}`;
    const message = { op: payload.op ?? 'command', ...payload, id };
    if (!state.socket || state.socket.destroyed) {
      return { id, acknowledged: false, reason: 'no-socket' };
    }
    const ackPromise = new Promise((resolve) => {
      const timer = setTimeout(() => {
        state.ackWaiters.delete(id);
        resolve({ id, acknowledged: false, reason: 'ack-timeout' });
      }, timeoutMs);
      timer.unref?.();
      state.ackWaiters.set(id, { resolve, timer });
    });
    if (state.wire === 'udp') {
      state.socket.send(encode(message, 'udp'), state.addr.port, HOST);
    } else {
      state.socket.write(encode(message, state.wire));
    }
    return ackPromise;
  }

  async readHistory(deviceId, { boot, after = 0, timeoutMs = 2000 } = {}) {
    const state = this.devices.get(deviceId);
    if (!state) throw new Error(`UNKNOWN_DEVICE_ADDRESS: ${deviceId}`);
    const id = `read-${deviceId}-${++this.commandSeq}`;
    const replyPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        state.readWaiters.delete(id);
        reject(new Error('read 超时'));
      }, timeoutMs);
      timer.unref?.();
      state.readWaiters.set(id, { resolve, reject, timer });
    });
    const message = { op: 'read', id, boot, after };
    if (state.wire === 'udp') state.socket.send(encode(message, 'udp'), state.addr.port, HOST);
    else state.socket.write(encode(message, state.wire));
    return replyPromise;
  }

  deviceOnline(deviceId) {
    return Boolean(this.devices.get(deviceId)?.online);
  }

  async close() {
    this.closing = true;
    if (this.controller?.socket) this.controller.socket.destroy();
    for (const state of this.devices.values()) {
      if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
      this.#failWaiters(state, 'client-closing');
      if (state.socket) {
        if (state.wire === 'udp') await new Promise((r) => state.socket.close(r)).catch(() => {});
        else state.socket.destroy();
      }
    }
  }
}
