import { describe, expect, it } from 'vitest';
import { GestureController } from '../../src/gesture/GestureController';
import { AcceptanceRunner, type GestureSpec } from '../../src/tools/AcceptanceRunner';
import { createMemory, expertFrames, idleFrames, type GesturePipeline } from '../e2e/helpers/expert';

/**
 * 验收器自检：脚本化的「测试者」把合成手送进真实手势管线，再喂给验收器。
 * 目的是确认工具本身判得对——做对了会记成功，没做会如实记超时，不会凭空给出通过。
 */

const STEP = 33;

/** 跑完（或跑满 maxFrames 帧）一次验收 */
function play(performer: (spec: GestureSpec | null, runner: AcceptanceRunner, pipeline: GesturePipeline, now: number) => void, repetitions: number, maxFrames: number) {
  const pipeline = new GestureController();
  const runner = new AcceptanceRunner(undefined, repetitions, 0.9, 200);
  let now = 1000;
  const trace: string[] = [];
  let lastGesture = '';
  runner.start();
  for (let frame = 0; frame < maxFrames && runner.phase !== 'done'; frame++) {
    const gesture = runner.spec?.id ?? 'none';
    if (gesture !== lastGesture) {
      lastGesture = gesture;
      trace.push(`${gesture}@${frame}`);
    }
    performer(runner.spec, runner, pipeline, now);
    runner.update(pipeline.output, now);
    now += STEP;
  }
  return { runner, trace, frames: maxFrames };
}

const expert = (spec: GestureSpec | null, runner: AcceptanceRunner, pipeline: GesturePipeline, now: number): void => {
  pipeline.update(expertFrames(spec, runner, expert.memory), now);
};
expert.memory = createMemory(101);

const idle = (_spec: GestureSpec | null, _runner: AcceptanceRunner, pipeline: GesturePipeline, now: number): void => {
  pipeline.update(idleFrames(idle.memory), now);
};
idle.memory = createMemory(202);

describe('手势验收器', () => {
  it('每项手势都有可执行的判定与合理的窗口', () => {
    const runner = new AcceptanceRunner();
    expect(runner.specs.length).toBeGreaterThanOrEqual(8);
    expect(runner.totalCount).toBe(runner.specs.length * 20);
    for (const spec of runner.specs) {
      expect(spec.windowMs).toBeGreaterThan(1000);
      expect(spec.readyPrompt).not.toBe('');
      expect(spec.actionPrompt).not.toBe('');
    }
  });

  it('照提示做对动作 → 全部成功，报告通过', () => {
    const { runner, trace } = play(expert, 2, 4000);
    expect(runner.phase, trace.join(' ')).toBe('done');
    const report = runner.report();
    expect(report.complete).toBe(true);
    expect(report.total).toBe(runner.specs.length * 2);
    for (const gesture of report.gestures) {
      expect(gesture.success, gesture.id).toBe(gesture.total);
      expect(gesture.timeouts, gesture.id).toBe(0);
      expect(gesture.broken, gesture.id).toBe(0);
    }
    expect(report.passed).toBe(true);
    expect(report.rate).toBe(1);
    for (const record of report.trials) {
      expect(record.latencyMs, record.gesture).not.toBeNull();
      expect(record.latencyMs as number).toBeGreaterThan(0);
    }
  });

  it('不做动作 → 如实记为超时并卡在起始状态，报告不通过', () => {
    const { runner } = play(idle, 1, 1500);
    // 「张开」一项要求先握拳：一直举着张开的单手，做完「握拳」一项后就永远等不到起始状态
    expect(runner.phase).toBe('ready');
    expect(runner.spec?.id).toBe('open');
    runner.abort();
    const report = runner.report();
    expect(runner.phase).toBe('done');
    expect(report.complete).toBe(false);
    expect(report.passed).toBe(false);
    for (const gesture of report.gestures) {
      if (gesture.id !== 'fist') {
        expect(gesture.total, gesture.id).toBe(0);
        continue;
      }
      expect(gesture.total, gesture.id).toBe(1);
      expect(gesture.success, gesture.id).toBe(0);
      expect(gesture.timeouts, gesture.id).toBe(1);
    }
    expect(report.success).toBe(0);
  });

  it('跳过的手势不会计为通过', () => {
    const pipeline = new GestureController();
    const runner = new AcceptanceRunner(undefined, 1, 0.9, 100);
    const memory = createMemory(303);
    let now = 1000;
    runner.start();
    // 做完第一项（握拳）后跳过第二项（张开）
    for (let frame = 0; frame < 400 && runner.records.length < 1; frame++) {
      pipeline.update(expertFrames(runner.spec, runner, memory), now);
      runner.update(pipeline.output, now);
      now += STEP;
    }
    expect(runner.records.length).toBe(1);
    expect(runner.spec?.id).toBe('open');
    runner.skipGesture();
    for (let frame = 0; frame < 4000 && runner.phase !== 'done'; frame++) {
      pipeline.update(expertFrames(runner.spec, runner, memory), now);
      runner.update(pipeline.output, now);
      now += STEP;
    }
    const report = runner.report();
    expect(runner.phase).toBe('done');
    expect(report.complete).toBe(false);
    expect(report.total).toBe(runner.specs.length - 1);
    expect(report.passed).toBe(false);
    expect(report.gestures.find((gesture) => gesture.id === 'open')?.total).toBe(0);
    // 没被跳过的项全部成功：跳过是报告不通过（未完成）的唯一原因
    expect(report.success).toBe(runner.specs.length - 1);
  });

  it('成功率刚好达到 90% 才算通过，差一次就不通过', () => {
    const probe: GestureSpec = { ...new AcceptanceRunner().specs[0], id: 'probe', title: '探针', windowMs: 1000 };
    const runner = new AcceptanceRunner([probe], 10, 0.9, 0);
    // 直接写入记录：这里只检验汇总逻辑
    for (let i = 0; i < 9; i++) {
      runner.records.push({ gesture: 'probe', repetition: i + 1, success: true, latencyMs: 120, readyMs: 200, reason: null, labels: { fist: 5 }, lostFrames: 0 });
    }
    runner.records.push({ gesture: 'probe', repetition: 10, success: false, latencyMs: null, readyMs: 200, reason: 'timeout', labels: { open: 30 }, lostFrames: 2 });
    const report = runner.report({ note: '自检' });
    expect(report.complete).toBe(true);
    expect(report.gestures[0].rate).toBeCloseTo(0.9);
    expect(report.gestures[0].medianLatencyMs).toBe(120);
    expect(report.gestures[0].timeouts).toBe(1);
    expect(report.passed).toBe(true);

    runner.records[0].success = false;
    expect(runner.report().passed).toBe(false);
    expect(runner.report().gestures[0].rate).toBeCloseTo(0.8);
  });
});
