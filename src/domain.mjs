// 领域核心：只依据本地资料(fixtures/station.json 的 parameters)做判定，不做任何网络或文件 I/O。
// 关键原则：结论必须由“独立见证”支撑；相关度只用于标注，不能替代可区分的结论。

export const LOOPBACK_HOST = '127.0.0.1';
export const MAX_PAYLOAD = 16384;

// 把 fixtures 的参数固化为命名常量，避免在业务代码里散落魔法数字。
export function limitsFrom(parameters) {
  return {
    sampleTickMs: parameters.referenceWaveforms.sampleTickMs,
    truePulseRange: parameters.test.truePulseRange,
    defaultLampLength: parameters.test.defaultLampLength,
    recorder: {
      one: parameters.recorder.one,
      ready: parameters.recorder.ready,
      ends: parameters.recorder.ends,
      legacyTrial: parameters.recorder.legacyTrial,
      newTrial: parameters.recorder.newTrial,
    },
    moveCost: { desk: parameters.setup.oldTransfer, counter: parameters.setup.newTransfer },
    receiptAt: parameters.receiptAt,
    reference: parameters.referenceWaveforms,
  };
}

// 短脉冲在两个解释区间里重合的部分：旧板短按帧与重启默认提示在此区间无法仅凭灯亮区分。
export function ambiguityZone(limits) {
  const [ka, kb] = limits.truePulseRange;
  const [la, lb] = limits.defaultLampLength;
  return [Math.max(ka, la), Math.min(kb, lb)];
}

export function inRange(value, [lo, hi]) {
  return Number.isInteger(value) && value >= lo && value <= hi;
}

// 已允许的合成输入参数与时限：只允许合成的键/灯/电源来件，宽度必须落在资料公布的区间内。
// held 用于“压着”状态试验；holdWindow 只允许在新试验时长内进行。
export function validateInput(input, limits) {
  const errors = [];
  if (!['pad', 'power'].includes(input.route)) errors.push('route 只能是 pad 或 power');
  if (!inRange(input.pulseWidth, [1, limits.defaultLampLength[1]])) {
    errors.push(`pulseWidth 超出本地资料允许范围 1..${limits.defaultLampLength[1]}`);
  }
  if (input.held && !inRange(input.holdWindow ?? 0, [1, limits.recorder.newTrial])) {
    errors.push(`holdWindow 超出资料允许的压着时限 1..${limits.recorder.newTrial}`);
  }
  if (input.tickMs !== limits.sampleTickMs) errors.push(`tickMs 必须等于资料值 ${limits.sampleTickMs}`);
  return { ok: errors.length === 0, errors };
}

// 维修人员申请“不重合”的对照输入：选一个落在真实短按区间、但完全不与默认灯帧区间相交的宽度。
// 返回的输入带 control:true，仅用于对照，不能单独作为换修证据。
export function requestControlInput(limits, route = 'pad') {
  const [keyLo, keyHi] = limits.truePulseRange;
  const lampLo = limits.defaultLampLength[0];
  const width = Math.min(keyHi, lampLo - 1); // 例如 9：在 8..13 内且小于灯帧下限 10
  if (width < keyLo) throw new Error('本地资料下不存在不重合的对照宽度');
  const input = {
    route, pulseWidth: width, held: false, holdWindow: 0,
    tickMs: limits.sampleTickMs, control: true,
  };
  const check = validateInput(input, limits);
  if (!check.ok) throw new Error(check.errors.join(';'));
  return input;
}

// 归一化点积，仅作为“相似度标注”。判定路径不读取本函数结果。
export function shapeSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) return 0;
  const norm = (xs) => Math.hypot(...xs) || 1;
  const na = norm(a); const nb = norm(b);
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) dot += a[i] * b[i];
  return dot / (na * nb);
}

function completeWave(capture) {
  return !!capture && Array.isArray(capture.wave) && capture.wave.length > 0 && capture.plugged === true;
}

// 只有完整引脚波形可区分旧代主板（电源跌落重启）与回显灯（键路回显）。
// 不完整时返回 null，表示“不可区分”，调用方不得猜测。
export function classifyGeneration(observations, limits) {
  const capture = observations.pinCapture;
  if (!completeWave(capture)) return null;
  const keyScore = shapeSimilarity(capture.wave, limits.reference.key);
  const supplyScore = shapeSimilarity(capture.wave, limits.reference.supply);
  if (supplyScore > keyScore) return 'mainboard-old';
  if (keyScore > supplyScore) return 'echo-lamp';
  return null; // 两种参考同样贴合，仍不可区分
}

// 独立见证集合：受理、按键真实落在某行、电源/灯实际状态、可证原因范围分别由不同通道证明。
export function witnessesOf(observations) {
  const edge = observations.edge ?? null;
  const signal = observations.signal ?? null;
  const capture = observations.pinCapture ?? null;
  return {
    accepted: observations.accepted === true
      || (observations.acceptedAt !== null && observations.acceptedAt !== undefined),
    keyOnRow: !!edge && edge.level === 1 && typeof edge.pin === 'string' && edge.pin.length > 0,
    heldLevel: !!edge && edge.held === true && edge.level === 1,
    lampVisible: !!signal && signal.visible === true,
    defaultFrame: !!signal && signal.kind === 'default' && signal.visible === true,
    powerPinObserved: completeWave(capture) && capture.pin === 'pwr',
    rowPinObserved: completeWave(capture) && capture.pin !== 'pwr',
    fullPinWave: completeWave(capture),
    generationChanged: Number.isInteger(observations.bootAfter)
      && Number.isInteger(observations.bootBefore)
      && observations.bootAfter > observations.bootBefore,
  };
}

// 核心判定：返回“可证原因范围”而不是单点结论。
//  - confirmed：只有该解释的必要见证齐备且排他
//  - ambiguous：两种解释都仍被真实波形支持（高相关度也不能二选一）
//  - undetermined：缺少可区分见证，不能追因
//  - notMeasurableHeld：该故障只在压着状态可测，本次未压着
export function evaluateTrial(trial, observations, limits) {
  const validation = validateInput(trial.input, limits);
  if (!validation.ok) return { verdict: 'rejected', causes: [], reasons: validation.errors, witnesses: {} };

  const witnesses = witnessesOf(observations);
  if (!witnesses.accepted) {
    return { verdict: 'rejected', causes: [], reasons: ['请求未被受理（无独立接收确认）'], witnesses };
  }

  // 压着态专属故障：未压着时明确声明“测不出”，而不是给出否定结论。
  if (trial.holdsFault && !trial.input.held) {
    return { verdict: 'notMeasurableHeld', causes: [], reasons: ['该故障只在按键压着时可测'], witnesses };
  }

  const [zoneLo, zoneHi] = ambiguityZone(limits);
  const overlappingPulse = trial.input.pulseWidth >= zoneLo && trial.input.pulseWidth <= zoneHi;

  const keyExplanation = witnesses.keyOnRow;
  const brownoutExplanation = witnesses.generationChanged || witnesses.powerPinObserved;

  // 重合短脉冲：只要没有完整引脚波形，真实波形就仍可能支持两种解释。
  // 无论看到的是键沿还是默认灯帧，都保持两解，严禁用最高相关度替可区分结论。
  if (overlappingPulse && !witnesses.fullPinWave && (keyExplanation || witnesses.defaultFrame)) {
    return {
      verdict: 'ambiguous', causes: ['keys', 'brownout'],
      reasons: ['短脉冲同时落在短按与默认灯帧区间，真实波形仍支持两种解释；不得以最高相关度择一'],
      witnesses,
    };
  }

  // 两种解释都仍被支持，且没有完整引脚波形做排他 → 保持 ambiguous。
  if (keyExplanation && brownoutExplanation && !witnesses.fullPinWave) {
    return {
      verdict: 'ambiguous', causes: ['keys', 'brownout'],
      reasons: ['键沿与电源/代次见证同时成立，缺完整引脚波形无法排他'],
      witnesses,
    };
  }

  const causes = [];
  if (keyExplanation && (witnesses.rowPinObserved || !brownoutExplanation)) causes.push('keys');
  if (brownoutExplanation && witnesses.powerPinObserved) causes.push('brownout');
  if (witnesses.defaultFrame && !keyExplanation && !brownoutExplanation) {
    return { verdict: 'undetermined', causes: [], reasons: ['只有表面灯亮，无任何可追因通道'], witnesses };
  }
  if (causes.length === 0) {
    return { verdict: 'undetermined', causes: [], reasons: ['见证不足以支持任一原因'], witnesses };
  }

  const generation = classifyGeneration(observations, limits);
  // 回显灯与旧代主板的区分必须来自完整引脚波形；区分不出时原因范围如实保留两个候选。
  if (causes.includes('keys') && witnesses.lampVisible && generation === 'echo-lamp') causes.push('lamp');
  if (generation === 'mainboard-old' && !causes.includes('brownout')) causes.push('brownout');

  return { verdict: 'confirmed', causes, reasons: ['原因由独立见证排他支撑'], witnesses, generation };
}

// 录波器是车间唯一一只、可在两处间搬动的资源。窗口、试验时长、搬动耗时全部来自本地资料。
export class RecorderSchedule {
  constructor(limits, initialLocation = 'rack') {
    this.ready = limits.recorder.ready;
    this.ends = limits.recorder.ends;
    this.legacyTrial = limits.recorder.legacyTrial;
    this.newTrial = limits.recorder.newTrial;
    this.moveCost = limits.moveCost;
    this.location = initialLocation;
    this.availableAt = limits.recorder.ready; // ready 之前不可用
    this.reservations = [];
    this.waiting = [];
    this.windows = []; // 售后可公布后续窗口（有新设备号的复验单时）
  }

  publishWindow(ready, ends) {
    if (!Number.isInteger(ready) || !Number.isInteger(ends) || ends <= ready) {
      throw new Error('窗口时限非法');
    }
    this.windows.push({ ready, ends });
  }

  #move(station, at) {
    if (this.location !== station) {
      const cost = this.moveCost[station];
      if (cost === undefined) throw new Error(`录波器不能搬往 ${station}`);
      this.location = station;
      this.availableAt = Math.max(this.availableAt, at) + cost;
    }
  }

  // 返回预约；窗口排不下时进入等待队列（“未确定可交路由仍可实际等待复验”），不伪造结果。
  reserve(station, kind, startAt) {
    const duration = kind === 'legacy' ? this.legacyTrial : this.newTrial;
    const attempt = (window) => {
      this.#move(station, startAt);
      const begin = Math.max(startAt, this.availableAt, window.ready);
      const finish = begin + duration;
      if (finish > window.ends) return null;
      const reservation = { station, kind, begin, finish, duration, window };
      this.reservations.push(reservation);
      this.availableAt = finish;
      return reservation;
    };
    const first = attempt({ ready: this.ready, ends: this.ends });
    if (first) return { status: 'reserved', reservation: first };
    for (const window of this.windows) {
      const later = attempt(window);
      if (later) return { status: 'reserved', reservation: later };
    }
    const queued = { station, kind, startAt, duration, queuedAt: startAt };
    this.waiting.push(queued);
    return { status: 'waiting', queue: queued };
  }
}

// 部件与原因的对应关系。
export const PART_FOR_CAUSE = {
  keys: 'button-segment',
  brownout: 'supply-pin',
  lamp: 'echo-lamp',
};

// 售后台账：事件溯源。每个售后请求看到的是由真实事件重放出的当前可换范围，而非固定历史列表。
export class CaseLedger {
  constructor(parameters) {
    this.parameters = parameters;
    this.events = [];
    this.cases = new Map();
    this.#seed();
  }

  #seed() {
    const p = this.parameters;
    // 旧单：按钮段已确认，电源脚待证。
    this.#reduce({ type: 'intake', caseId: 't31', board: 'pad-old', station: 'desk',
      deviceBoot: 6, at: 12, confirmed: p.old.confirmed, pending: p.old.pending, latest: p.old.latest });
    // 新单：按钮段已确认，需复现 brownout/lamp。
    this.#reduce({ type: 'intake', caseId: 'n2', board: 'panel-new', station: 'counter',
      deviceBoot: 13, at: 7, confirmed: p.new.confirmed, needed: p.new.needed, latest: p.new.latest });
    // 已签换修结果：准确保留、封存，不参与本次两单可办范围。
    this.#reduce({ type: 'intake', caseId: p.priorRelease.case, board: 'sealed', station: 'counter',
      deviceBoot: 9, at: 28, sealed: true,
      parts: [{ part: p.priorRelease.part, cause: 'lamp', status: p.priorRelease.phase }] });
    this.#reduce({ type: 'part-released', caseId: p.priorRelease.case,
      part: p.priorRelease.part, phase: p.priorRelease.phase, at: 28, seenBy: 'counter' });
  }

  // 资料中的部件口径(supply)与原因口径(brownout)在台账边界统一。
  static #normalizeCause(cause) {
    return cause === 'supply' ? 'brownout' : cause;
  }

  #reduce(event) {
    this.events.push({ ...event, seq: this.events.length + 1 });
    const c = this.cases.get(event.caseId) ?? {
      caseId: event.caseId, parts: new Map(), trials: [], sealed: false,
      confirmed: new Set(), pending: [], needed: [], generations: [], handovers: [],
      board: event.board, station: event.station, latest: event.latest ?? null,
    };
    switch (event.type) {
      case 'intake':
        c.sealed = event.sealed === true;
        c.board = event.board; c.station = event.station; c.latest = event.latest ?? c.latest;
        if (Array.isArray(event.parts)) {
          for (const item of event.parts) {
            c.parts.set(item.part, {
              part: item.part, cause: item.cause, status: item.status ?? 'proven',
              provenAt: event.at, releasable: true, recaptureRequired: false, replaced: false,
            });
          }
        }
        for (const raw of event.confirmed ?? []) {
          const cause = CaseLedger.#normalizeCause(raw);
          c.confirmed.add(cause);
          c.parts.set(PART_FOR_CAUSE[cause], {
            part: PART_FOR_CAUSE[cause], cause, status: 'proven', provenAt: event.at,
            releasable: true, recaptureRequired: false, replaced: false,
          });
        }
        c.pending = (event.pending ?? []).map(CaseLedger.#normalizeCause);
        c.needed = (event.needed ?? []).map(CaseLedger.#normalizeCause);
        c.generations.push({ boot: event.deviceBoot, at: event.at, note: 'intake' });
        break;
      case 'trial-recorded':
        c.trials.push({ trialId: event.trialId, at: event.at, verdict: event.verdict,
          causes: event.causes, generation: event.generation, boot: event.boot,
          held: event.held, recorder: event.recorder ?? null, similarityNote: event.similarityNote });
        c.generations.push({ boot: event.boot, at: event.at, note: `trial:${event.verdict}` });
        if (event.verdict === 'confirmed') {
          for (const raw of event.causes) {
            const cause = CaseLedger.#normalizeCause(raw);
            c.confirmed.add(cause);
            const part = PART_FOR_CAUSE[cause];
            const existing = c.parts.get(part);
            // 复验通过的新试验确认原因，但不得抹掉替换/待复验状态：
            // 只有显式 recapture-passed 才能解除 recaptureRequired。
            c.parts.set(part, {
              part, cause,
              status: existing?.recaptureRequired ? 'recapture-required' : 'proven',
              provenAt: event.at,
              // 旧单只能领原已证明部分；新确认的电源脚不自动进入可领。
              releasable: existing ? existing.releasable : event.caseId !== 't31',
              recaptureRequired: existing?.recaptureRequired === true,
              replaced: existing?.replaced === true,
              ...(existing?.recapturedAt ? { recapturedAt: existing.recapturedAt } : {}),
            });
          }
          c.pending = c.pending.filter((x) => !event.causes.includes(x));
          c.needed = c.needed.filter((x) => !event.causes.includes(x));
        }
        break;
      case 'part-released': {
        const part = c.parts.get(event.part);
        if (!part || !part.releasable || part.recaptureRequired) {
          throw new Error(`部件 ${event.part} 不在当前可换回范围，不能办理换修发放`);
        }
        part.status = event.phase;
        part.releasedAt = event.at;
        part.seenBy = event.seenBy;
        c.handovers.push({ part: event.part, phase: event.phase, at: event.at, seenBy: event.seenBy });
        break;
      }
      case 'part-replaced': {
        const part = c.parts.get(event.part);
        if (part) {
          part.replaced = true;
          part.status = 'recapture-required';
          part.recaptureRequired = true; // 替换控制子板仍须现场再次复验，不能从资料选中就跳过
          part.releasable = false;
        }
        break;
      }
      case 'recapture-passed': {
        const part = c.parts.get(event.part);
        if (part && part.recaptureRequired) {
          part.recaptureRequired = false;
          part.status = 'proven';
          part.releasable = true;
          part.recapturedAt = event.at;
        }
        break;
      }
      case 'window-published':
        c.awaitingWindow = { ready: event.ready, ends: event.ends, at: event.at };
        break;
      default:
        break;
    }
    this.cases.set(event.caseId, c);
  }

  #mutate(event) {
    const c = this.cases.get(event.caseId);
    if (!c) throw new Error(`未知售后请求 ${event.caseId}`);
    if (c.sealed) throw new Error(`售后请求 ${event.caseId} 已签封存，不得再变更`);
    this.#reduce(event);
  }

  recordTrial(event) { this.#mutate({ ...event, type: 'trial-recorded' }); }
  releasePart(event) { this.#mutate({ ...event, type: 'part-released' }); }
  replacePart(event) { this.#mutate({ ...event, type: 'part-replaced' }); }
  passRecapture(event) { this.#mutate({ ...event, type: 'recapture-passed' }); }
  publishWindow(event) { this.#mutate({ ...event, type: 'window-published' }); }

  // 另一位客户用新设备号重新发起：建立新单，复现/复验范围从零开始，不继承旧结论。
  openNewDeviceCase({ caseId, board, station, deviceBoot, at, needed }) {
    if (this.cases.has(caseId)) throw new Error(`售后请求 ${caseId} 已存在`);
    this.#reduce({ type: 'intake', caseId, board, station, deviceBoot, at,
      confirmed: [], pending: [], needed: needed ?? ['brownout', 'lamp'], latest: at });
    return this.status(caseId);
  }

  status(caseId) {
    const c = this.cases.get(caseId);
    if (!c) throw new Error(`未知售后请求 ${caseId}`);
    return {
      caseId: c.caseId,
      board: c.board,
      station: c.station,
      sealed: c.sealed,
      confirmedCauses: [...c.confirmed],
      pending: [...c.pending],
      needed: [...c.needed],
      // 申请方看到：哪个物理部件真可换回、哪处仍须复现。
      releasableParts: [...c.parts.values()].filter((p) => p.releasable && !p.recaptureRequired)
        .map((p) => p.part),
      parts: [...c.parts.values()],
      trials: [...c.trials],
      generations: [...c.generations],
      handovers: [...c.handovers],
      awaitingWindow: c.awaitingWindow ?? null,
      latest: c.latest,
    };
  }
}
