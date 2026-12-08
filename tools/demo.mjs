// 现场端到端演示：在本机台架上跑通“故障确认 → 可证范围 → 真实换修单”的完整受理流程。
// 运行：node tools/demo.mjs
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rm } from 'node:fs/promises';
import { readFile } from 'node:fs/promises';
import { start } from './bench.mjs';
import { AfterSales, openStations } from '../src/field.mjs';
import { limitsFrom } from '../src/domain.mjs';

const fixture = JSON.parse(await readFile(new URL('../fixtures/station.json', import.meta.url), 'utf8'));
const limits = limitsFrom(fixture.parameters);
const pad = (overrides = {}) => ({
  route: 'pad', pulseWidth: 9, held: false, holdWindow: 0, tickMs: limits.sampleTickMs, ...overrides,
});
const power = (overrides = {}) => ({
  route: 'power', pulseWidth: 11, held: true, holdWindow: 12, tickMs: limits.sampleTickMs,
  wave: limits.reference.supply, ...overrides,
});
const line = (title) => console.log(`\n=== ${title} ===`);

const dir = join(tmpdir(), `stereo-demo-${process.pid}`);
const bench = await start(fixture);
let group;
try {
  group = await openStations(bench.addresses, [
    { name: 'desk', journalFile: join(dir, 'desk.jsonl') },
    { name: 'counter', journalFile: join(dir, 'counter.jsonl') },
  ]);
  const [desk, counter] = group.stations;
  const sales = new AfterSales({ parameters: fixture.parameters, journalDir: dir });
  sales.attachStation(desk);
  sales.attachStation(counter);

  line('1. 重合短脉冲：真实波形仍支持两种解释，禁止用最高相关度择一');
  const ambiguous = await sales.runTrial('n2', pad({ pulseWidth: 10 }));
  console.log(`新单 n2 判定=${ambiguous.verdict}，可证原因范围=${JSON.stringify(ambiguous.causes)}`);

  line('2. 申请不重合的合成对照输入，只证明能被区分的部件');
  const control = sales.controlInput('pad');
  const distinct = await sales.runTrial('n2', control);
  console.log(`对照宽度=${control.pulseWidth}（默认灯帧下限=${limits.defaultLampLength[0]}），判定=${distinct.verdict}，原因=${JSON.stringify(distinct.causes)}`);

  line('3. 旧单优先：压着态 + 录波器完整电源脚波形确认 brownout');
  const held = await sales.runTrial('t31', power(), { holdsFault: true, useRecorder: true });
  console.log(`旧单 t31 判定=${held.verdict}，原因=${JSON.stringify(held.causes)}，录波器窗口=${held.recorder.status} ${held.recorder.reservation.begin}-${held.recorder.reservation.finish}`);

  line('4. 申请方视角：哪个物理部件真可换回、哪处仍须复现');
  console.log('旧单 t31:', JSON.stringify(sales.status('t31').releasableParts), '可领；电源脚已确认但不自动可领');
  const waiting = await sales.runTrial('n2', power({ pulseWidth: 12 }), { useRecorder: true });
  console.log(`新单录波器=${waiting.recorder.status}（窗口排不下，实际等待复验），按钮段仍可先领`);
  await sales.releasePart('n2', 'button-segment', { seenBy: 'counter' });
  await sales.releasePart('t31', 'button-segment', { seenBy: 'desk' });

  line('5. 掉线期间台侧动作保留，恢复后与设备实际波形对账');
  await desk.isolate('pad-old');
  await desk.tick(desk.clock + 2);
  await desk.journal.append({ station: 'desk', type: 'input-emitted', caseId: 't31',
    trialId: 'offline', device: 'pad-old', at: desk.clock, input: pad(), body: { note: '掉线期间保留' } });
  await desk.restore('pad-old');
  const report = await desk.reconcile('pad-old');
  console.log(`对账完成：gap=${report.gap}，本地台侧动作=${report.localActionCount}，设备收件=${report.received.length}`);

  line('6. 硬件代次换过：替换件必须凭新引脚复验，不能从资料选中就跳过');
  await sales.replacePart('t31', 'supply-pin');
  const recapture = await sales.runTrial('t31', power({ pulseWidth: 10, holdWindow: 10 }), { holdsFault: true });
  await sales.passRecapture('t31', 'supply-pin');
  console.log(`替换后复验判定=${recapture.verdict}，supply-pin 复验时刻=${sales.status('t31').parts.find((p) => p.part === 'supply-pin').recapturedAt}`);

  line('7. 已签换修结果封存；另一位客户用新设备号重新发起');
  console.log(`r9 封存=${sales.status('r9').sealed}，e3 交接=${JSON.stringify(sales.status('r9').handovers)}`);
  const opened = sales.openNewDeviceCase({ caseId: 'c77', station: 'counter', needed: ['brownout', 'lamp'], boot: 21 });
  sales.publishWindow('c77', 56, 74);
  const fresh = await sales.runTrial('c77', pad({ pulseWidth: 9 }));
  console.log(`新设备号 c77 从零复现：判定=${fresh.verdict}，代次=${opened.generations[0].boot}，可领部件=${JSON.stringify(sales.status('c77').releasableParts)}`);

  await group.close();
} finally {
  await bench.close();
  await rm(dir, { recursive: true, force: true });
}
console.log('\n演示结束。');
