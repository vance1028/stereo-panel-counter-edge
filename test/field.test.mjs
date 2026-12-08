import assert from 'node:assert/strict';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readFile as readFixture } from 'node:fs/promises';
import { start } from '../tools/bench.mjs';
import { Station, AfterSales, openStations } from '../src/field.mjs';
import { limitsFrom, LOOPBACK_HOST } from '../src/domain.mjs';

const fixture = JSON.parse(await readFixture(new URL('../fixtures/station.json', import.meta.url), 'utf8'));
const limits = limitsFrom(fixture.parameters);
const input = (overrides = {}) => ({
  route: 'pad', pulseWidth: 9, held: false, holdWindow: 0, tickMs: limits.sampleTickMs, ...overrides,
});

// 每个测试拿到一套独立台架 + 两个工位，避免台架只留最近若干条日志造成的顺序耦合。
async function newEnv(label) {
  const dir = join(tmpdir(), `stereo-panel-${process.pid}-${label}`);
  const bench = await start(fixture);
  // 两个工位共享同一控制端连接（命令 FIFO 严格配对），设备数据通道各自独立。
  const group = await openStations(bench.addresses, [
    { name: 'desk', journalFile: join(dir, 'desk.jsonl') },
    { name: 'counter', journalFile: join(dir, 'counter.jsonl') },
  ]);
  const [desk, counter] = group.stations;
  const sales = new AfterSales({ parameters: fixture.parameters, journalDir: dir });
  sales.attachStation(desk);
  sales.attachStation(counter);
  return {
    dir, bench, desk, counter, sales, limits,
    async close() {
      await group.close();
      await bench.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test('两工位独立接模拟板并读到台架预置观测（真实亮度/引脚）', async () => {
  const env = await newEnv('obs');
  try {
    // 预置事件在模拟时钟 t>=3 才发生：先推进时钟，再连接设备，由 history 回填当前代次记录。
    await env.desk.tick(5);
    await env.counter.tick(7);
    const deskPad = await env.desk.device('pad-old');
    const counterPanel = await env.counter.device('panel-new');
    const padMessages = [...deskPad.queue.items];
    const panelMessages = [...counterPanel.queue.items];
    assert.ok(padMessages.some((m) => m.kind === 'edge' && m.body.pin === 'row2'));
    assert.ok(panelMessages.some((m) => m.kind === 'signal' && m.body.visible === true));
    // 台架预置了默认灯帧（t=22）：表面亮灯本身不能追因。实时推送可能错过，用 history 权威核对。
    await env.counter.tick(22);
    const backlog = await counterPanel.history({ after: 0 });
    const frames = [...counterPanel.queue.items, ...backlog.events];
    assert.ok(frames.some((m) => m.kind === 'signal' && m.body.kind === 'default'));
  } finally {
    await env.close();
  }
});

test('不重合对照输入可申请；重合短脉冲试验判 ambiguous 而非高相关度择一', async () => {
  const env = await newEnv('amb');
  try {
    const control = env.sales.controlInput('pad');
    assert.ok(control.pulseWidth < limits.defaultLampLength[0]);
    // 10 落在短按 8..13 与默认灯帧 10..25 的重合区
    const result = await env.sales.runTrial('n2', input({ pulseWidth: 10 }));
    assert.equal(result.verdict, 'ambiguous');
    assert.deepEqual(result.causes, ['keys', 'brownout']);
    assert.equal(result.witnesses.accepted, true);
    // 对照输入（不重合）可以确认键路，但只证明按钮段
    const distinct = await env.sales.runTrial('n2', control);
    assert.equal(distinct.verdict, 'confirmed');
    assert.ok(distinct.causes.includes('keys'));
  } finally {
    await env.close();
  }
});

test('旧单：压着态试验 + 录波器完整电源脚波形确认 brownout，且优先排进窗口', async () => {
  const env = await newEnv('old');
  try {
    const held = await env.sales.runTrial('t31', input({
      route: 'power', pulseWidth: 11, held: true, holdWindow: 12,
      wave: limits.reference.supply,
    }), { holdsFault: true, useRecorder: true });
    assert.equal(held.verdict, 'confirmed');
    assert.ok(held.causes.includes('brownout'));
    assert.equal(held.recorder.status, 'reserved');
    assert.ok(held.recorder.reservation.finish <= limits.recorder.ends);
    // 电源脚压着试验的可证见证是完整 pwr 引脚波形（键路压着才体现为 heldLevel）。
    assert.equal(held.witnesses.powerPinObserved, true);
    assert.equal(held.witnesses.fullPinWave, true);
    assert.equal(held.similarityNote.usedForVerdict, false);

    const status = env.sales.status('t31');
    // 旧单只可领原已证明的按钮段；电源脚虽已确认但不自动可领
    assert.deepEqual(status.releasableParts, ['button-segment']);
    assert.deepEqual(status.pending, []);
  } finally {
    await env.close();
  }
});

test('新单录波器窗口排不下：进入等待复验，按钮段仍可先领用', async () => {
  const env = await newEnv('wait');
  try {
    // 先占用旧单窗口，再让新单排不进当前窗口。
    await env.sales.runTrial('t31', input({
      route: 'power', pulseWidth: 11, held: true, holdWindow: 12, wave: limits.reference.supply,
    }), { holdsFault: true, useRecorder: true });
    const waiting = await env.sales.runTrial('n2', input({
      route: 'power', pulseWidth: 12, wave: limits.reference.supply,
    }), { useRecorder: true });
    assert.equal(waiting.recorder.status, 'waiting');
    assert.equal(env.sales.status('n2').awaitingWindow !== null, true);
    const after = await env.sales.releasePart('n2', 'button-segment', { seenBy: 'counter' });
    assert.ok(after.handovers.some((h) => h.part === 'button-segment' && h.phase === 'delivered'));
  } finally {
    await env.close();
  }
});

test('旧单真实换修单：只发放原已证明部分，电源脚拒绝直接发放', async () => {
  const env = await newEnv('rel');
  try {
    const delivered = await env.sales.releasePart('t31', 'button-segment', { seenBy: 'desk' });
    assert.ok(delivered.handovers.some((h) => h.part === 'button-segment'));
    await assert.rejects(() => env.sales.releasePart('t31', 'supply-pin', { seenBy: 'desk' }),
      /不在可换回范围/);
  } finally {
    await env.close();
  }
});

test('掉线期间台侧动作保留；恢复后与设备实际波形/收件对账', async () => {
  const env = await newEnv('off');
  try {
    await env.desk.isolate('pad-old');
    await env.desk.tick(env.desk.clock + 2);
    // 掉线期间仍记录台侧动作
    const pending = await env.desk.journal.append({ station: 'desk', type: 'input-emitted',
      caseId: 't31', trialId: 'offline-probe', device: 'pad-old', at: env.desk.clock,
      input: input(), body: { note: '掉线期间保留的动作' } });
    assert.ok(pending.seq > 0);
    await env.desk.restore('pad-old');
    const report = await env.desk.reconcile('pad-old');
    assert.equal(report.localActionCount > 0, true);
    // 台架端真实收件列表独立可查
    const requests = await env.desk.receivedRequests();
    assert.ok(Array.isArray(requests));
  } finally {
    await env.close();
  }
});

test('接收确认丢失后同 id 重发：台架幂等返回原 received，不产生重复收件', async () => {
  const env = await newEnv('idem');
  try {
    const panel = await env.counter.device('panel-new');
    await env.counter.loseNextReply('panel-new');
    const closed = new Promise((resolve) => panel.socket.once('close', resolve));
    const first = panel.request({ id: 'idempotent-1', op: 'inspect' }).catch((error) => error);
    await closed;
    assert.ok((await first) instanceof Error);
    // 重连后用同一 id，台架回放原受理确认
    const again = await env.counter.device('panel-new');
    const reply = await again.request({ id: 'idempotent-1', op: 'inspect' });
    assert.equal(reply.type, 'received');
    const history = await again.history({ after: 0 });
    const count = history.received.filter((item) => item.id === 'idempotent-1').length;
    assert.equal(count, 1);
  } finally {
    await env.close();
  }
});

test('代次换过：重启产生新代次与 gap，旧失败记录仍可追查，替换件必须复验', async () => {
  const env = await newEnv('gen');
  try {
    // 先在旧单上确认电源脚，制造可被替换的部件与历史试验记录。
    await env.sales.runTrial('t31', input({
      route: 'power', pulseWidth: 11, held: true, holdWindow: 12, wave: limits.reference.supply,
    }), { holdsFault: true });
    const pad = await env.desk.device('pad-old');
    const before = (await pad.history({ after: 0 })).boot;
    await env.desk.restart('pad-old');
    const reopened = await env.desk.device('pad-old');
    const gapReport = await reopened.history({ boot: before, after: 0 });
    assert.equal(gapReport.gap, true);
    // 台侧日志里的历史试验与失败记录仍在
    const journalText = await readFile(join(env.dir, 'desk.jsonl'), 'utf8');
    assert.ok(journalText.includes('trial-observed'));
    // 已确认的电源脚对应部件做替换后，不能直接发放，必须新引脚复验
    await env.sales.replacePart('t31', 'supply-pin');
    await assert.rejects(() => env.sales.releasePart('t31', 'supply-pin', { seenBy: 'desk' }),
      /不在可换回范围/);
    const recapture = await env.sales.runTrial('t31', input({
      route: 'power', pulseWidth: 10, held: true, holdWindow: 10, wave: limits.reference.supply,
    }), { holdsFault: true });
    assert.equal(recapture.verdict, 'confirmed');
    await env.sales.passRecapture('t31', 'supply-pin');
    const finalStatus = env.sales.status('t31');
    assert.ok(finalStatus.parts.find((p) => p.part === 'supply-pin').recapturedAt !== undefined);
  } finally {
    await env.close();
  }
});

test('已签封存单 r9/e3 准确保留且任何变更被拒', async () => {
  const env = await newEnv('seal');
  try {
    const sealed = env.sales.status('r9');
    assert.equal(sealed.sealed, true);
    assert.ok(sealed.handovers.some((h) => h.part === 'e3' && h.phase === 'delivered'));
    await assert.rejects(() => env.sales.replacePart('r9', 'e3'), /封存/);
  } finally {
    await env.close();
  }
});

test('另一位客户用新设备号重新发起：可查代次、复现范围、时序与物件交接', async () => {
  const env = await newEnv('newdev');
  try {
    const opened = env.sales.openNewDeviceCase({ caseId: 'c77', station: 'counter',
      needed: ['brownout', 'lamp'], boot: 21 });
    assert.deepEqual(opened.releasableParts, []);
    assert.deepEqual(opened.needed, ['brownout', 'lamp']);
    // 公布后续录波器窗口并完成一次真实复验
    env.sales.publishWindow('c77', 56, 74);
    const trial = await env.sales.runTrial('c77', input({ pulseWidth: 9 }));
    assert.equal(trial.verdict, 'confirmed');
    const full = env.sales.status('c77');
    assert.equal(full.generations[0].boot, 21);
    assert.ok(full.trials.length >= 1);
    assert.ok(full.trials.every((t) => Number.isInteger(t.at)));
  } finally {
    await env.close();
  }
});

test('安全边界：客户端拒绝连接非本机地址，面板不与客户系统相连', async () => {
  const { DeviceClient, ControllerClient } = await import('../src/protocol.mjs');
  assert.throws(() => new DeviceClient({ id: 'x', mode: 'line', port: 1, host: '10.0.0.2' }),
    /只允许本机台架/);
  assert.throws(() => new ControllerClient({ port: 1, host: '192.168.1.9' }),
    /只允许本机台架/);
  assert.equal(LOOPBACK_HOST, '127.0.0.1');
});
