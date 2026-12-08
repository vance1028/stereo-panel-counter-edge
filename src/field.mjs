// 现场驱动 + 售后受理。
// 工位只与本机台架对话；所有台侧动作先写耐久日志（掉线期间仍保留），恢复后与设备实际波形对账。
import { appendFile, readFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { DeviceClient, ControllerClient } from './protocol.mjs';
import {
  limitsFrom, validateInput, evaluateTrial, RecorderSchedule, CaseLedger,
  requestControlInput, shapeSimilarity, PART_FOR_CAUSE,
} from './domain.mjs';

// 只追加的台侧动作日志：每个工位一份，断接/重启不会丢，恢复时用它与设备 history 对账。
export class Journal {
  constructor(file) { this.file = file; this.entries = []; }

  async append(entry) {
    const record = { seq: this.entries.length + 1, wallAt: new Date().toISOString(), ...entry };
    this.entries.push(record);
    await mkdir(dirname(this.file), { recursive: true });
    await appendFile(this.file, `${JSON.stringify(record)}\n`, 'utf8');
    return record;
  }

  static async load(file) {
    const journal = new Journal(file);
    try {
      const text = await readFile(file, 'utf8');
      journal.entries = text.trim() ? text.trim().split('\n').map((line) => JSON.parse(line)) : [];
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return journal;
  }

  since(seq) { return this.entries.filter((entry) => entry.seq > seq); }
}

const DEVICE_OF_ROUTE = { pad: 'pad-old', power: 'recorder', lamp: 'panel-new' };

// 同一台架（按控制端口标识）在所有工位间共享的时钟下限。
// 任一台架时钟推进都更新它，保证任何工位发出的 advance.to 不小于台架当前 now。
const sharedClock = new Map();
function bumpSharedClock(port, value) {
  sharedClock.set(port, Math.max(sharedClock.get(port) ?? 0, value));
}

export class Station {
  constructor({ name, addresses, controller, journal }) {
    this.name = name;
    this.addresses = addresses; // { controller, devices: { id: { port, mode } } }
    this.controller = controller;
    this.journal = journal;
    this.clients = new Map();
    this.boots = new Map();
    this.lastPosition = new Map();
    this.emitted = []; // 本工位真正发出的来件（设备名 + 推送位置），用于与设备实际观测对账
    this.clock = sharedClock.get(addresses.controller) ?? 0;
  }

  static async open({ name, addresses, journalFile, controller = null }) {
    const journal = await Journal.load(journalFile);
    // 多个工位共享同一控制端连接：台架控制端是单服务器，共享连接配合 FIFO 串行
    // 才能保证命令与回复严格配对，避免不同 TCP 连接上的回复错位。
    const shared = controller ?? await new ControllerClient({ port: addresses.controller }).connect();
    const ownsController = controller === null;
    const station = new Station({ name, addresses, controller: shared, journal });
    station.ownsController = ownsController;
    await journal.append({ station: name, type: 'station-opened' });
    return station;
  }

  async device(id) {
    const existing = this.clients.get(id);
    // 断接/重启会销毁底层 socket：重连而不是复用死连接。
    if (existing && !existing.closed && existing.socket
      && (existing.mode === 'udp' || !existing.socket.destroyed)) {
      return existing;
    }
    const endpoint = this.addresses.devices[id];
    const client = await new DeviceClient({ id, ...endpoint }).connect();
    this.clients.set(id, client);
    // 连接可能晚于设备推送：读当前代次保留记录。台架只留最近若干条，
    // 因此以“当前能看到的最大 position”为基线，而不是假定从 0 连续。
    const report = await client.history({ after: 0 });
    this.boots.set(id, report.boot);
    let maxPosition = this.lastPosition.get(id) ?? 0;
    for (const message of report.events) {
      maxPosition = Math.max(maxPosition, message.position);
      client.enqueue(message);
    }
    this.lastPosition.set(id, maxPosition);
    return client;
  }

  // 台架是所有工位共享的单一时钟。台架规定 advance 的 to 不得小于当前 now。
  // 用共享时钟下限发 no-op advance，取回台架权威时钟并回写下限。
  async syncClock() {
    const lower = sharedClock.get(this.addresses.controller) ?? this.clock ?? 0;
    const reply = await this.controller.advance(lower);
    if (!Number.isInteger(reply.at)) throw new Error('台架时钟回报非法');
    this.clock = reply.at;
    bumpSharedClock(this.addresses.controller, reply.at);
    return this.clock;
  }

  async tick(to) {
    // 目标时刻不小于全工位已知的台架时钟下限，绝不回退。
    const lower = sharedClock.get(this.addresses.controller) ?? this.clock ?? 0;
    const target = Math.max(to, lower);
    const reply = await this.controller.advance(target);
    if (!Number.isInteger(reply.at)) throw new Error('台架时钟回报非法');
    this.clock = reply.at;
    bumpSharedClock(this.addresses.controller, reply.at);
    // 只更新代次/位置元数据，不把队列消息抽走；具体试验用 waitFor 事件驱动地等待。
    const observations = {};
    for (const [id, client] of this.clients) {
      observations[id] = [...client.queue.items];
      for (const message of client.queue.items) {
        if (message.boot !== undefined) this.boots.set(id, message.boot);
        if (Number.isInteger(message.position)) {
          this.lastPosition.set(id, Math.max(this.lastPosition.get(id) ?? 0, message.position));
        }
      }
    }
    return observations;
  }

  // 排空某设备当前队列（含连接时 history 回填的代次保留记录），更新代次与位置。
  drain(id) {
    const client = this.clients.get(id);
    if (!client) return [];
    const messages = client.observations(0);
    for (const message of messages) {
      if (message.boot !== undefined) this.boots.set(id, message.boot);
      if (Number.isInteger(message.position)) {
        this.lastPosition.set(id, Math.max(this.lastPosition.get(id) ?? 0, message.position));
      }
    }
    return messages;
  }
  // 发出一组合成输入并记录“真正发出”的亮度/引脚：三路来件分别落到对应设备。
  // 返回本次发射之后产生的真实推送（不含连接回填的历史）。
  async emit(input, { caseId, trialId }) {
    const checked = validateInput(input, this.limits);
    if (!checked.ok) throw new Error(checked.errors.join(';'));
    await this.syncClock();
    const at = this.clock + 1;
    const target = DEVICE_OF_ROUTE[input.route];
    // 发射前先订阅并排空回填：本工位要能收到该来件的真实推送（独立于 received 受理确认）。
    await this.device(target);
    this.drain(target);
    if (input.route === 'pad') { await this.device('panel-new'); this.drain('panel-new'); }
    const body = input.route === 'power'
      ? { fixture: 'rack', part: PART_FOR_CAUSE.brownout, source: 'S1', pin: 'pwr',
        plugged: true, at, ref: trialId, wave: input.wave ?? this.limits.reference.supply }
      : { pad: this.name === 'desk' ? 'P1' : 'N2', boot: this.boots.get(target) ?? 0,
        pin: 'row2', from: this.clock, to: at, level: 1, ref: trialId,
        held: input.held === true, holdWindow: input.holdWindow ?? 0,
        pulseWidth: input.pulseWidth, wave: input.wave ?? this.limits.reference.key };
    await this.journal.append({ station: this.name, type: 'input-emitted', caseId, trialId,
      device: target, at, input, body });
    const injected = await this.controller.inject(target, input.route === 'power' ? 'load' : 'edge', body);
    // 受理见证：控制端确认 inject；独立观测由设备随后推送。同时记录 position 与内容关联号。
    this.emitted.push({ device: target, position: injected.position, ref: trialId, trialId });
    // 灯位回显由面板独立给出，真实亮度以 panel-new 的 signal 为准。
    if (input.route === 'pad') {
      const frame = await this.controller.inject('panel-new', 'signal', {
        panel: 'N2', kind: input.pulseWidth >= this.limits.defaultLampLength[0] ? 'default' : 'red',
        visible: true, at: at + 1, ref: trialId });
      this.emitted.push({ device: 'panel-new', position: frame.position, ref: trialId, trialId });
    }
    // advance 触发台架投递；先尝试实时收取，错过的推送以设备 history 权威记录对账。
    await this.tick(at + 2);
    const wanted = this.emitted.filter((item) => item.trialId === trialId);
    const fresh = [];
    for (const item of wanted) {
      const client = this.clients.get(item.device);
      // ref 是本次来件的唯一关联号；position 可能因代次重置/日志截断与旧消息相撞，仅作兜底。
      const matches = (m) => m.device === item.device
        && (m.body?.ref === item.ref
          || (item.ref === undefined && m.position === item.position));
      let message = await client.waitFor(matches, 200);
      // 实时推送可能错过（UDP 多工位/订阅时序）：设备当前代次保留记录是最终事实。
      if (!message) {
        const report = await client.history({ after: 0 });
        message = report.events.find(matches) ?? null;
      }
      if (message) {
        fresh.push(message);
        this.lastPosition.set(item.device,
          Math.max(this.lastPosition.get(item.device) ?? 0, message.position));
      }
    }
    return fresh;
  }

  async isolate(id) {
    await this.journal.append({ station: this.name, type: 'isolate', device: id, at: this.clock });
    return this.controller.isolate(id);
  }

  async restore(id) {
    await this.journal.append({ station: this.name, type: 'connect', device: id, at: this.clock });
    return this.controller.connectDevice(id);
  }

  async restart(id) {
    await this.journal.append({ station: this.name, type: 'restart', device: id, at: this.clock });
    const reply = await this.controller.restart(id);
    const client = this.clients.get(id);
    if (client) { client.close(); this.clients.delete(id); }
    this.boots.set(id, reply.boot);
    this.lastPosition.set(id, 0);
    return reply;
  }

  async loseNextReply(id) {
    await this.journal.append({ station: this.name, type: 'drop-reply', device: id, at: this.clock });
    return this.controller.dropReply(id);
  }

  // 恢复后对账：读设备当前代次保留记录，并报告 gap；与台侧日志逐条核对。
  async reconcile(id) {
    const client = await this.device(id);
    const after = this.lastPosition.get(id) ?? 0;
    const report = await client.history({ after });
    const localActions = this.journal.entries
      .filter((entry) => entry.device === id || entry.station === this.name)
      .map((entry) => entry.seq);
    await this.journal.append({ station: this.name, type: 'reconciled', device: id,
      at: this.clock, gap: report.gap, remoteEvents: report.events.length,
      remoteReceived: report.received.length, localActions });
    return { ...report, localActionCount: localActions.length };
  }

  // 台架“真实收到的请求”（直接发到设备通道的命令），用于独立核对服务端是否真的受理。
  async receivedRequests() {
    return (await this.controller.requests()).requests;
  }

  async close() {
    for (const client of this.clients.values()) client.close();
    // 只有自建控制端连接的工位负责关闭；共享连接由打开它的一方统一关闭。
    if (this.ownsController) this.controller.close();
    await this.journal.append({ station: this.name, type: 'station-closed' });
  }
}

// 打开一组共享同一控制端连接的工位（设备数据通道仍各自独立）。
export async function openStations(addresses, specs) {
  const controller = await new ControllerClient({ port: addresses.controller }).connect();
  const stations = [];
  try {
    for (const spec of specs) {
      stations.push(await Station.open({ ...spec, addresses, controller }));
    }
    return {
      controller,
      stations,
      async close() {
        for (const station of stations) await station.close();
        controller.close();
      },
    };
  } catch (error) {
    controller.close();
    throw error;
  }
}

// 售后受理：两个工位独立接单，共享一只录波器；台账全部由事件重放得到。
export class AfterSales {
  constructor({ parameters, journalDir }) {
    this.limits = limitsFrom(parameters);
    this.parameters = parameters;
    this.journalDir = journalDir;
    this.ledger = new CaseLedger(parameters);
    this.recorder = new RecorderSchedule(this.limits);
    this.stations = new Map();
    this.trialSeq = 0;
  }

  attachStation(station) {
    station.limits = this.limits;
    this.stations.set(station.name, station);
  }

  #stationOf(caseId) {
    const status = this.ledger.status(caseId);
    const station = this.stations.get(status.station);
    if (!station) throw new Error(`工位 ${status.station} 未接入，不能办理 ${caseId}`);
    return station;
  }

  // 申请另一种不重合的合成输入作为对照。
  controlInput(route = 'pad') {
    return requestControlInput(this.limits, route);
  }

  // 完整一次复现试验：台侧动作留痕 → 实际发出来件 → 收集独立见证 → 领域判定 → 入账。
  async runTrial(caseId, input, { holdsFault = false, useRecorder = false } = {}) {
    const station = this.#stationOf(caseId);
    this.trialSeq += 1;
    const trialId = `${caseId}-trial-${this.trialSeq}`;
    await station.journal.append({ station: station.name, type: 'trial-requested',
      caseId, trialId, input, holdsFault, at: station.clock });

    let recorder = null;
    if (useRecorder) {
      const slot = this.recorder.reserve(station.name,
        station.name === 'desk' ? 'legacy' : 'new', station.clock + 1);
      recorder = slot;
      await station.journal.append({ station: station.name, type: 'recorder-reservation',
        caseId, trialId, slot });
      if (slot.status === 'waiting') {
        this.ledger.publishWindow({ caseId, ready: null, ends: null, at: station.clock });
      }
    }

    const bootBefore = new Map(station.boots);
    const messages = await station.emit(input, { caseId, trialId });

    // 独立见证 1：受理——本工位发射清单里的每个设备，都独立推回了对应来件（按 ref 或 position 关联）。
    // inject 的控制端确认只代表接收；设备推送/设备日志才是实际状态，两者缺一不可。
    const pushedDevices = new Set(messages.map((message) => message.device));
    const expected = station.emitted.filter((item) => item.trialId === trialId);
    const accepted = expected.length > 0 && expected.every((item) =>
      pushedDevices.has(item.device)
      && messages.some((message) => message.device === item.device
        && (message.body?.ref === item.ref || message.position === item.position)));
    const edge = messages.find((m) => m.kind === 'edge')?.body ?? null;
    const signal = messages.find((m) => m.kind === 'signal')?.body ?? null;
    const pinCapture = messages.find((m) => m.kind === 'load' && m.body.plugged)?.body ?? null;
    const bootAfter = new Map(station.boots);
    const generationChanged = [...bootAfter.keys()].some((id) =>
      (bootAfter.get(id) ?? 0) > (bootBefore.get(id) ?? 0));

    const evidence = {
      // 受理是显式事实，不能靠时钟数值的真假判断（at:0 是合法时刻）。
      accepted: accepted, acceptedAt: accepted ? station.clock : null,
      edge, signal, pinCapture,
      bootBefore: Object.fromEntries(bootBefore), bootAfter: Object.fromEntries(bootAfter),
      generationChanged,
    };
    const result = evaluateTrial({ input, holdsFault }, evidence, this.limits);
    // 相关度仅作标注，不参与结论。
    result.similarityNote = pinCapture
      ? {
        key: Number(shapeSimilarity(pinCapture.wave, this.limits.reference.key).toFixed(4)),
        supply: Number(shapeSimilarity(pinCapture.wave, this.limits.reference.supply).toFixed(4)),
        usedForVerdict: false,
      }
      : null;

    await station.journal.append({ station: station.name, type: 'trial-observed',
      caseId, trialId, evidence, verdict: result.verdict, causes: result.causes });

    // service 设备同步留下真实的受理/复验事件（可被 history 追查，代次换过也在）。
    const service = await station.device('service');
    const repairId = `${trialId}:repair`;
    await service.request({ id: repairId, op: 'repair-note',
      case: caseId, part: [...(result.causes ?? [])].map((c) => PART_FOR_CAUSE[c]).join('+') || 'unknown',
      phase: result.verdict, seenBy: station.name });
    await station.tick(station.clock + 1);

    const caseStatus = this.ledger.status(caseId);
    this.ledger.recordTrial({ caseId, trialId, at: station.clock, verdict: result.verdict,
      causes: result.causes, generation: result.generation ?? null,
      boot: station.boots.get(caseStatus.board) ?? caseStatus.generations.at(-1)?.boot ?? 0,
      held: input.held === true, recorder, similarityNote: result.similarityNote });
    return { trialId, ...result, evidence, recorder };
  }

  // 真实换修单发放：只放当前状态里“真可换回”的部件；退回原受理部件必须有新事件。
  async releasePart(caseId, part, { phase = 'delivered', seenBy }) {
    const before = this.ledger.status(caseId);
    if (!before.releasableParts.includes(part)) {
      throw new Error(`部件 ${part} 当前不在可换回范围（仍须复现或需复验）`);
    }
    const station = this.#stationOf(caseId);
    await station.journal.append({ station: station.name, type: 'part-release',
      caseId, part, phase, at: station.clock });
    this.ledger.releasePart({ caseId, part, phase, at: station.clock, seenBy });
    const service = await station.device('service');
    await service.request({ id: `${caseId}:${part}:release`, op: 'repair-note',
      case: caseId, part, phase, seenBy });
    await station.tick(station.clock + 1);
    return this.ledger.status(caseId);
  }

  // 硬件代次换过：登记替换，强制新引脚复验；失败记录仍在台账与 service 历史里可追查。
  async replacePart(caseId, part) {
    const station = this.#stationOf(caseId);
    await station.journal.append({ station: station.name, type: 'part-replaced',
      caseId, part, at: station.clock });
    this.ledger.replacePart({ caseId, part, at: station.clock });
    return this.ledger.status(caseId);
  }

  async passRecapture(caseId, part) {
    const station = this.#stationOf(caseId);
    await station.journal.append({ station: station.name, type: 'recapture-passed',
      caseId, part, at: station.clock });
    this.ledger.passRecapture({ caseId, part, at: station.clock });
    return this.ledger.status(caseId);
  }

  // 另一位客户用新设备号重新发起；可公布后续录波器窗口供等待单复验。
  openNewDeviceCase({ caseId, station: stationName, needed, boot = 14 }) {
    const station = this.stations.get(stationName);
    const at = station ? station.clock : 0;
    return this.ledger.openNewDeviceCase({ caseId, board: `panel-${caseId}`, station: stationName,
      deviceBoot: boot, at, needed });
  }

  publishWindow(caseId, ready, ends) {
    this.recorder.publishWindow(ready, ends);
    this.ledger.publishWindow({ caseId, ready, ends, at: this.stations.get(this.ledger.status(caseId).station)?.clock ?? 0 });
  }

  status(caseId) { return this.ledger.status(caseId); }
}
