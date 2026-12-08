import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import {
  limitsFrom, validateInput, requestControlInput, ambiguityZone, shapeSimilarity,
  evaluateTrial, classifyGeneration, RecorderSchedule, CaseLedger,
} from '../src/domain.mjs';

const fixture = JSON.parse(await readFile(new URL('../fixtures/station.json', import.meta.url), 'utf8'));
const parameters = fixture.parameters;
const limits = limitsFrom(parameters);

const baseInput = (overrides = {}) => ({
  route: 'pad', pulseWidth: 9, held: false, holdWindow: 0,
  tickMs: limits.sampleTickMs, ...overrides,
});

const edgeBody = (overrides = {}) => ({
  pad: 'P1', boot: 6, pin: 'row2', from: 2, to: 11, level: 1, wave: [0, 1, 1, 0], ...overrides,
});

test('参数校验：只接受资料允许的合成输入，拒绝越界与错误采样率', () => {
  assert.equal(validateInput(baseInput(), limits).ok, true);
  assert.equal(validateInput(baseInput({ pulseWidth: 99 }), limits).ok, false);
  assert.equal(validateInput(baseInput({ tickMs: 5 }), limits).ok, false);
  assert.equal(validateInput(baseInput({ held: true, holdWindow: 99 }), limits).ok, false);
  assert.equal(validateInput(baseInput({ route: 'network' }), limits).ok, false);
});

test('对照输入与默认灯帧区间不重合', () => {
  const control = requestControlInput(limits);
  const [zoneLo] = ambiguityZone(limits);
  assert.ok(control.pulseWidth < limits.defaultLampLength[0]);
  assert.ok(control.pulseWidth < zoneLo);
  assert.ok(control.pulseWidth >= limits.truePulseRange[0]);
});

test('重合短脉冲 + 只见默认亮灯：必须判 ambiguous，不允许高相关度择一', () => {
  const [zoneLo, zoneHi] = ambiguityZone(limits);
  const overlapping = zoneLo; // 10：同时落在 8..13 与 10..25
  assert.ok(overlapping >= zoneLo && overlapping <= zoneHi);
  const result = evaluateTrial(
    { input: baseInput({ pulseWidth: overlapping }), holdsFault: false },
    {
      acceptedAt: 12,
      edge: edgeBody(),
      signal: { panel: 'N2', kind: 'default', visible: true, at: 12 },
      pinCapture: null,
      bootBefore: 6, bootAfter: 6,
    },
    limits,
  );
  assert.equal(result.verdict, 'ambiguous');
  assert.deepEqual(result.causes, ['keys', 'brownout']);
});

test('压着态故障在未压着试验中明确判 notMeasurableHeld', () => {
  const result = evaluateTrial(
    { input: baseInput(), holdsFault: true },
    { acceptedAt: 12, edge: edgeBody(), signal: null, pinCapture: null, bootBefore: 6, bootAfter: 6 },
    limits,
  );
  assert.equal(result.verdict, 'notMeasurableHeld');
});

test('压着试验取得持续电平与电源脚完整波形：确认 brownout', () => {
  const result = evaluateTrial(
    { input: baseInput({ held: true, holdWindow: 12 }), holdsFault: true },
    {
      acceptedAt: 20,
      edge: edgeBody({ held: true }),
      signal: { panel: 'N2', kind: 'red', visible: true, at: 20 },
      pinCapture: { fixture: 'rack', part: 'm2', source: 'S1', pin: 'pwr', plugged: true,
        wave: limits.reference.supply },
      bootBefore: 6, bootAfter: 7,
    },
    limits,
  );
  assert.equal(result.verdict, 'confirmed');
  assert.ok(result.causes.includes('brownout'));
});

test('只有表面亮灯、无任何可追因通道：undetermined', () => {
  const result = evaluateTrial(
    { input: baseInput({ pulseWidth: 9 }), holdsFault: false },
    { acceptedAt: 12, edge: null, signal: { kind: 'default', visible: true },
      pinCapture: null, bootBefore: 6, bootAfter: 6 },
    limits,
  );
  assert.equal(result.verdict, 'undetermined');
});

test('完整引脚波形区分旧代主板与回显灯；不完整波形返回 null', () => {
  const oldBoard = classifyGeneration(
    { pinCapture: { plugged: true, pin: 'pwr', wave: limits.reference.supply } }, limits);
  assert.equal(oldBoard, 'mainboard-old');
  const echo = classifyGeneration(
    { pinCapture: { plugged: true, pin: 'in', wave: limits.reference.key } }, limits);
  assert.equal(echo, 'echo-lamp');
  assert.equal(classifyGeneration({ pinCapture: null }, limits), null);
  assert.equal(classifyGeneration({ pinCapture: { plugged: false, wave: limits.reference.key } }, limits), null);
});

test('相关度只是标注：两种参考同样贴合时不产生结论', () => {
  const flat = [1, 1, 1, 1, 1];
  assert.equal(classifyGeneration(
    { pinCapture: { plugged: true, pin: 'pwr', wave: flat } }, limits), null);
  assert.ok(shapeSimilarity(limits.reference.key, limits.reference.key) > 0.99);
});

test('未受理请求直接 rejected', () => {
  const result = evaluateTrial(
    { input: baseInput(), holdsFault: false },
    { acceptedAt: null, edge: edgeBody(), signal: null, pinCapture: null, bootBefore: 6, bootAfter: 6 },
    limits,
  );
  assert.equal(result.verdict, 'rejected');
});

test('录波器唯一且需搬动：旧单优先在窗口内排定，新单随后排不下进入等待', () => {
  const schedule = new RecorderSchedule(limits);
  // ready=16, 搬到 desk 耗时 4 → 20 起，legacy 15 → 35 结束，在 ends=44 内
  const old = schedule.reserve('desk', 'legacy', 16);
  assert.equal(old.status, 'reserved');
  assert.equal(old.reservation.begin, 20);
  assert.equal(old.reservation.finish, 35);
  // 同一台录波器随后搬去 counter（耗时 3）→ 38 起，new 18 → 56 > 44：等待复验
  const next = schedule.reserve('counter', 'new', 35);
  assert.equal(next.status, 'waiting');
  assert.equal(schedule.waiting.length, 1);
});

test('公布后续窗口后，等待单可实际排上复验', () => {
  const schedule = new RecorderSchedule(limits);
  schedule.reserve('desk', 'legacy', 16);
  const first = schedule.reserve('counter', 'new', 35);
  assert.equal(first.status, 'waiting');
  schedule.publishWindow(56, 74);
  const second = schedule.reserve('counter', 'new', 53);
  assert.equal(second.status, 'reserved');
  assert.equal(second.reservation.finish, 56 + 18);
});

test('台账：旧单只可领原已证明部分；新确认电源脚不自动可领', () => {
  const ledger = new CaseLedger(parameters);
  const old = ledger.status('t31');
  assert.deepEqual(old.releasableParts, ['button-segment']);
  assert.deepEqual(old.pending, ['brownout']);
  ledger.recordTrial({ caseId: 't31', trialId: 't1', at: 40, verdict: 'confirmed',
    causes: ['brownout'], generation: 'mainboard-old', boot: 7, held: true, recorder: null });
  const after = ledger.status('t31');
  assert.deepEqual(after.releasableParts, ['button-segment']);
  const supply = after.parts.find((p) => p.part === 'supply-pin');
  assert.equal(supply.releasable, false);
  assert.deepEqual(after.pending, []);
});

test('台账：新单按钮段可先领；替换子板后必须复验通过才能再领', () => {
  const ledger = new CaseLedger(parameters);
  assert.deepEqual(ledger.status('n2').releasableParts, ['button-segment']);
  ledger.replacePart({ caseId: 'n2', part: 'button-segment', at: 30 });
  assert.deepEqual(ledger.status('n2').releasableParts, []);
  assert.throws(() => ledger.releasePart({ caseId: 'n2', part: 'button-segment', phase: 'delivered', at: 31, seenBy: 'counter' }));
  ledger.passRecapture({ caseId: 'n2', part: 'button-segment', at: 33 });
  assert.deepEqual(ledger.status('n2').releasableParts, ['button-segment']);
});

test('已签换修结果封存：r9/e3 准确保留且拒绝任何变更', () => {
  const ledger = new CaseLedger(parameters);
  const sealed = ledger.status('r9');
  assert.equal(sealed.sealed, true);
  const handed = sealed.handovers.find((h) => h.part === 'e3' && h.phase === 'delivered');
  assert.ok(handed);
  const kept = sealed.parts.find((p) => p.part === 'e3');
  assert.equal(kept.status, 'delivered');
  assert.throws(() => ledger.recordTrial({ caseId: 'r9', trialId: 'x', at: 40,
    verdict: 'confirmed', causes: ['lamp'], boot: 9, held: false }));
  assert.throws(() => ledger.replacePart({ caseId: 'r9', part: 'e3', at: 40 }));
});

test('新设备号开新单：复现范围从零开始，不继承旧结论且可查代次', () => {
  const ledger = new CaseLedger(parameters);
  const opened = ledger.openNewDeviceCase({ caseId: 'c55', board: 'panel-c55',
    station: 'counter', deviceBoot: 21, at: 60, needed: ['brownout', 'lamp'] });
  assert.deepEqual(opened.releasableParts, []);
  assert.deepEqual(opened.needed, ['brownout', 'lamp']);
  assert.equal(opened.generations[0].boot, 21);
});
