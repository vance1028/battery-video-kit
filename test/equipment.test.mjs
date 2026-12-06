import assert from 'node:assert/strict';
import { createConnection } from 'node:net';
import { createSocket } from 'node:dgram';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import test from 'node:test';
import { start, reader, encode } from '../tools/equipment.mjs';

const fixture = JSON.parse(await readFile(new URL('../fixtures/session.json', import.meta.url), 'utf8'));
const host = '127.0.0.1';

async function connect(address) {
  const { port, wire } = address;
  const udp = wire === 'udp';
  const socket = udp ? createSocket('udp4') : createConnection({ port, host });
  const queue = [];
  socket.on(udp ? 'message' : 'data', reader(wire, (message) => queue.push(message)));
  if (!udp) await once(socket, 'connect');
  return {
    socket,
    async next() {
      const stop = Date.now() + 1200;
      while (queue.length === 0 && Date.now() < stop) {
        await new Promise((resolve) => setTimeout(resolve, 4));
      }
      assert.ok(queue.length, '终端没有发送预期来件');
      return queue.shift();
    },
    write(message) {
      const buffer = encode(message, wire);
      if (udp) {
        socket.send(buffer, port, host);
      } else {
        socket.write(buffer.subarray(0, 1));
        socket.write(buffer.subarray(1));
      }
    },
    close() { if (udp) socket.close(); else socket.destroy(); },
  };
}

test('现场参数和来件使用实际公布的设备与报文格式', () => {
  const devices = new Map(fixture.devices.map((profile) => [profile.id, profile.wire]));
  let last = -1;
  for (const event of fixture.events) {
    assert.ok(event.at >= last && devices.has(event.device));
    last = event.at;
    const events = [];
    const wire = devices.get(event.device);
    const read = reader(wire, (item) => events.push(item));
    const bytes = encode(event, wire);
    if (wire === 'udp') read(bytes);
    else for (let offset = 0; offset < bytes.length; offset += 5) read(bytes.subarray(offset, offset + 5));
    assert.deepEqual(events, [event]);
  }
  for (const [path, want] of deviceFacts) {
    assert.deepEqual(path.split('.').reduce((value, key) => value[key], fixture.parameters), want, path);
  }
});

test('独立端口接收实际命令，能读回丢失的确认并接受新来件', async () => {
  const equipment = await start(fixture);
  const first = fixture.devices.find((profile) => profile.wire === 'binary');
  const second = fixture.devices.find((profile) => profile.id !== first.id);
  const controller = await connect({ port: equipment.address.controller, wire: 'line' });
  let target = await connect(equipment.address.devices[first.id]);
  const other = await connect(equipment.address.devices[second.id]);
  try {
    other.write({ op: 'listen', id: 'begin' });
    assert.equal((await other.next()).type, 'online');
    controller.write({ op: 'drop-reply', device: first.id });
    assert.equal((await controller.next()).type, 'control');
    const disconnected = once(target.socket, 'close');
    target.write({ op: 'probe', id: 'first-command' });
    await disconnected;
    target = await connect(equipment.address.devices[first.id]);
    target.write({ op: 'read', id: 'history', boot: first.boot, after: 0 });
    assert.equal((await target.next()).recent[0].id, 'first-command');
    controller.write({ op: 'inject', device: second.id, kind: 'probe-reading', body: { value: 42 } });
    assert.equal((await controller.next()).type, 'injected');
    assert.deepEqual((await other.next()).body, { value: 42 });
    const restarted = once(target.socket, 'close');
    controller.write({ op: 'restart', device: first.id });
    assert.equal((await controller.next()).boot, first.boot + 1);
    await restarted;
    target = await connect(equipment.address.devices[first.id]);
    target.write({ op: 'read', id: 'stale', boot: first.boot, after: 0 });
    const info = await target.next();
    assert.equal(info.gap, true);
    assert.deepEqual(info.recent, []);
  } finally {
    target.close();
    other.close();
    controller.close();
    await equipment.close();
  }
});


const deviceFacts = [["modes.high.watts", 14], ["next.swapSec", 8]];
