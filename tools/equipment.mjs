import { createServer } from 'node:net';
import { createSocket } from 'node:dgram';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';

const host = '127.0.0.1';
const maximum = 16_384;

export function encode(value, wire) {
  const payload = Buffer.from(JSON.stringify(value), 'utf8');
  if (payload.length > maximum) throw new RangeError('来件超过端口容量');
  if (wire === 'udp') return payload;
  if (wire === 'line') return Buffer.concat([payload, Buffer.from('\n')]);
  const size = Buffer.alloc(2);
  size.writeUInt16BE(payload.length);
  return Buffer.concat([size, payload]);
}

export function reader(wire, onMessage) {
  if (wire === 'udp') return (packet) => onMessage(JSON.parse(packet));
  let bytes = Buffer.alloc(0);
  return (chunk) => {
    bytes = Buffer.concat([bytes, chunk]);
    for (;;) {
      const header = wire === 'line' ? 0 : 2;
      if (bytes.length < header) return;
      const end = header ? header + bytes.readUInt16BE() : bytes.indexOf(10);
      if (end > maximum + header || (end < 0 && bytes.length > maximum)) {
        throw new RangeError('来件超过端口容量');
      }
      if (end < 0) return;
      const next = end + (header ? 0 : 1);
      if (bytes.length < next) return;
      const payload = bytes.subarray(header, end);
      bytes = bytes.subarray(next);
      if (payload.length) onMessage(JSON.parse(payload));
    }
  };
}

async function transport(wire, handle) {
  if (wire === 'udp') {
    const socket = createSocket('udp4');
    const listeners = new Map();
    socket.on('message', (buffer, sender) => {
      if (sender.address !== host) return;
      try {
        const request = JSON.parse(buffer);
        if (request.op === 'listen') listeners.set(sender.port, sender);
        handle(request, (response) => socket.send(encode(response, wire), sender.port, host), () => {
          listeners.delete(sender.port);
        });
      } catch {
        // 无法解码的设备请求不会获得业务回报。
      }
    });
    socket.bind(0, host);
    await once(socket, 'listening');
    return {
      port: socket.address().port,
      emit(value) {
        for (const port of listeners.keys()) socket.send(encode(value, wire), port, host);
      },
      disconnect() { listeners.clear(); },
      close() { return new Promise((done) => socket.close(done)); },
    };
  }
  const peers = new Set();
  const server = createServer((socket) => {
    peers.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => peers.delete(socket));
    const read = reader(wire, (request) => {
      handle(request, (reply) => socket.write(encode(reply, wire)), () => socket.destroy());
    });
    socket.on('data', (chunk) => {
      try {
        read(chunk);
      } catch {
        socket.destroy();
      }
    });
  });
  server.listen(0, host);
  await once(server, 'listening');
  return {
    port: server.address().port,
    emit(value) {
      for (const peer of peers) peer.write(encode(value, wire));
    },
    disconnect() { for (const peer of peers) peer.destroy(); },
    close() {
      this.disconnect();
      return new Promise((done) => server.close(done));
    },
  };
}

export async function start(fixture) {
  const devices = new Map();
  const requests = [];
  let time = 0;
  let cursor = 0;

  for (const profile of fixture.devices) {
    const state = {
      chunk: 0, boot: profile.boot, online: true, replyLost: false,
      log: [], receipts: new Map(), transport: null,
    };
    state.transport = await transport(profile.wire, (request, send, disconnect) => {
      if (!state.online) {
        disconnect();
        return;
      }
      const base = { id: request.id ?? null, device: profile.id, boot: state.boot };
      switch (request.op) {
        case 'listen':
        case 'hello':
          send({ ...base, type: 'online', wire: profile.wire, retained: profile.retained });
          return;
        case 'read': {
          const after = request.after ?? 0;
          const same = (request.boot ?? state.boot) === state.boot;
          const first = state.log[0]?.position ?? state.chunk + 1;
          const notice = same ? state.log.filter((item) => item.position > after) : [];
          send({ ...base, type: 'read', gap: !same || after + 1 < first,
            notice, recent: [...state.receipts.values()] });
          return;
        }
        default:
          if (typeof request.op !== 'string' || !request.op || typeof request.id !== 'string' || !request.id) {
            send({ ...base, type: 'invalid' });
            return;
          }
      }
      if (state.receipts.has(request.id)) {
        send(state.receipts.get(request.id));
        return;
      }
      const receipt = { ...base, type: 'accepted', at: time, op: request.op };
      requests.push({ ...base, at: time, request });
      state.receipts.set(request.id, receipt);
      if (state.receipts.size > profile.requests) state.receipts.delete(state.receipts.keys().next().value);
      if (state.replyLost) {
        state.replyLost = false;
        disconnect();
      } else {
        send(receipt);
      }
    });
    devices.set(profile.id, state);
  }

  function deliver(event) {
    const state = devices.get(event.device);
    const message = {
      device: event.device, boot: state.boot, position: ++state.chunk,
      at: event.at, kind: event.kind, body: event.body,
    };
    state.log.push(message);
    const depth = fixture.devices.find((profile) => profile.id === event.device).retained;
    if (state.log.length > depth) state.log.shift();
    if (state.online) state.transport.emit(message);
    return message;
  }

  const control = await transport('line', (command, send) => {
    if (command.op === 'advance' && Number.isInteger(command.to) && command.to >= time) {
      while (cursor < fixture.events.length && fixture.events[cursor].at <= command.to) {
        deliver(fixture.events[cursor++]);
      }
      time = command.to;
      send({ type: 'advance', at: time });
      return;
    }
    if (command.op === 'requests') {
      send({ type: 'requests', at: time, requests });
      return;
    }
    const device = devices.get(command.device);
    if (!device) {
      send({ type: 'invalid' });
      return;
    }
    if (command.op === 'inject' && typeof command.kind === 'string' &&
        command.body && typeof command.body === 'object') {
      const item = deliver({ at: time, kind: command.kind, body: command.body, device: command.device });
      send({ type: 'injected', position: item.position, boot: item.boot });
      return;
    }
    switch (command.op) {
      case 'isolate':
        device.online = false;
        device.transport.disconnect();
        break;
      case 'connect':
        device.online = true;
        break;
      case 'restart':
        device.boot += 1;
        device.chunk = 0;
        device.log.length = 0;
        device.receipts.clear();
        device.replyLost = false;
        device.transport.disconnect();
        break;
      case 'drop-reply':
        device.replyLost = true;
        break;
      default:
        send({ type: 'invalid' });
        return;
    }
    send({ type: 'control', device: command.device, boot: device.boot });
  });

  return {
    address: { controller: control.port,
      devices: Object.fromEntries(fixture.devices.map((profile) =>
        [profile.id, { port: devices.get(profile.id).transport.port, wire: profile.wire }])) },
    async close() {
      await control.close();
      await Promise.all([...devices.values()].map((device) => device.transport.close()));
    },
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const file = process.argv[2] || new URL('../fixtures/session.json', import.meta.url);
  const equipment = await start(JSON.parse(await readFile(file, 'utf8')));
  process.stdout.write(JSON.stringify(equipment.address) + '\n');
  const cleanup = async () => { await equipment.close(); };
  process.once('SIGINT', cleanup);
  process.once('SIGTERM', cleanup);
}

