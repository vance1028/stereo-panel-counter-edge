// 现场协议客户端：line(UTF-8 JSON 行)、binary(两字节大端长度 + JSON)、udp(单报文)。
// 安全边界：面板不与客户系统相连，任何非本机地址一律拒绝。
import { createConnection } from 'node:net';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { frame, consume } from '../tools/bench.mjs';
import { LOOPBACK_HOST } from './domain.mjs';

export function assertLoopback(host) {
  if (host !== LOOPBACK_HOST) throw new Error(`只允许本机台架(${LOOPBACK_HOST})，拒绝连接 ${host}`);
}

class Queue {
  constructor() { this.items = []; this.waiters = []; }
  push(value) {
    // 已注册的等待者优先按条件认领；无人认领才进队列。
    for (let i = 0; i < this.waiters.length; i += 1) {
      if (this.waiters[i].match(value)) {
        const waiter = this.waiters.splice(i, 1)[0];
        waiter.deliver(value);
        return;
      }
    }
    this.items.push(value);
  }
  // 注册一个条件等待；deliver 仅在 match 命中时被调用。
  subscribe(match, deliver) { this.waiters.push({ match, deliver }); }
  unsubscribe(match, deliver) {
    this.waiters = this.waiters.filter((w) => !(w.match === match && w.deliver === deliver));
  }
  async next(timeoutMs = 2000) {
    if (this.items.length) return this.items.shift();
    return new Promise((resolve, reject) => {
      const match = () => true;
      const timer = setTimeout(() => {
        this.unsubscribe(match, deliver);
        reject(new Error('等待设备回报超时'));
      }, timeoutMs);
      const deliver = (value) => { clearTimeout(timer); resolve(value); };
      this.subscribe(match, deliver);
    });
  }
  // 等到出现满足条件的消息（先查队列，再条件订阅），超时返回 null。
  async waitFor(match, timeoutMs = 300) {
    const immediate = this.items.findIndex(match);
    if (immediate >= 0) return this.items.splice(immediate, 1)[0];
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.unsubscribe(match, deliver);
        const index = this.items.findIndex(match);
        resolve(index >= 0 ? this.items.splice(index, 1)[0] : null);
      }, timeoutMs);
      const deliver = (value) => { clearTimeout(timer); resolve(value); };
      this.subscribe(match, deliver);
    });
  }
}

// 单设备连接。每个请求带稳定 id；received 只表示“受理”，真实观测通过 observations() 独立收取。
export class DeviceClient {
  constructor({ id, mode, port, host = LOOPBACK_HOST }) {
    assertLoopback(host);
    this.id = id; this.mode = mode; this.port = port; this.host = host;
    this.queue = new Queue();
    this.closed = false;
  }

  async connect() {
    if (this.mode === 'udp') {
      this.socket = createSocket('udp4');
      this.socket.on('message', consume('udp', (message) => this.queue.push(message)));
      await new Promise((done) => this.socket.bind(0, this.host, done));
    } else {
      this.socket = createConnection({ port: this.port, host: this.host });
      this.socket.on('data', consume(this.mode, (message) => this.queue.push(message)));
      this.socket.on('error', () => {});
      await once(this.socket, 'connect');
    }
    // UDP 在首次接收设备推送之前要先 listen；其他端发 hello。
    const helloId = `${this.id}:hello`;
    await this.request({ op: this.mode === 'udp' ? 'listen' : 'hello', id: helloId });
    return this;
  }

  send(message) {
    const payload = frame(message, this.mode);
    if (this.mode === 'udp') this.socket.send(payload, this.port, this.host);
    else this.socket.write(payload);
  }

  async request(message, timeoutMs = 2000) {
    if (this.closed) throw new Error(`连接 ${this.id} 已关闭`);
    this.send(message);
    const match = (pushed) => pushed.id === message.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.queue.unsubscribe(match, deliver);
        reject(new Error(`设备 ${this.id} 未在时限内确认 ${message.id}`));
      }, timeoutMs);
      const deliver = (value) => { clearTimeout(timer); resolve(value); };
      this.queue.subscribe(match, deliver);
    });
  }

  observations(timeoutMs = 150) {
    const found = [];
    const deadline = Date.now() + timeoutMs;
    while (this.queue.items.length && Date.now() < deadline) {
      found.push(this.queue.items.shift());
    }
    return found;
  }

  // 委托到事件驱动的队列等待。
  waitFor(match, timeoutMs = 300) {
    return this.queue.waitFor(match, timeoutMs);
  }

  // history 回填专用：直接进入待读取队列，不触发条件等待者。
  enqueue(message) { this.queue.items.push(message); }

  async history({ boot, after = 0 } = {}) {
    return this.request({ op: 'history', id: `${this.id}:history:${after}:${boot ?? 'cur'}`, boot, after });
  }

  close() {
    this.closed = true;
    if (this.mode === 'udp') this.socket.close();
    else this.socket.destroy();
  }
}

// 台架控制端固定为 line（JSON 行）。控制端是严格请求-应答：每条命令按发送顺序对应一条回复。
export class ControllerClient {
  constructor({ port, host = LOOPBACK_HOST }) {
    assertLoopback(host);
    this.port = port; this.host = host;
    this.pending = []; // 等待回复的 resolver 队列，顺序与发送顺序一致
    this.chain = Promise.resolve();
  }

  async connect() {
    this.socket = createConnection({ port: this.port, host: this.host });
    this.socket.on('data', consume('line', (message) => {
      const waiter = this.pending.shift();
      if (waiter) waiter(message);
    }));
    this.socket.on('error', () => {});
    await once(this.socket, 'connect');
    return this;
  }

  // 串行化：上一条命令的回复处理完才发下一条，保证回复与请求严格一一对应。
  command(message) {
    const run = this.chain.then(() => new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = this.pending.filter((w) => w !== done);
        reject(new Error(`控制端未在时限内回应 ${message.op}`));
      }, 2000);
      const done = (reply) => {
        clearTimeout(timer);
        if (reply.error) reject(new Error(`台架拒绝 ${message.op}: ${reply.error}`));
        else resolve(reply);
      };
      this.pending.push(done);
      this.socket.write(frame(message, 'line'));
    }));
    // 链不因单条失败而中断后续命令。
    this.chain = run.catch(() => {});
    return run;
  }

  advance(to) { return this.command({ op: 'advance', to }); }
  inject(id, kind, body) { return this.command({ op: 'inject', id, kind, body }); }
  isolate(id) { return this.command({ op: 'isolate', id }); }
  connectDevice(id) { return this.command({ op: 'connect', id }); }
  restart(id) { return this.command({ op: 'restart', id }); }
  dropReply(id) { return this.command({ op: 'drop-reply', id }); }
  requests() { return this.command({ op: 'requests' }); }

  close() { this.socket.destroy(); }
}
