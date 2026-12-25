/**
 * 程序化背景音乐与音效（WebAudio 实时合成，不依赖任何外部音频文件）。
 *
 * 编排：钟琴音色的《Jingle Bells》副歌旋律 + 柔和铺底和弦 + 低音 + 雪橇铃，
 * 经过程序生成的混响。浏览器要求音频必须在用户手势之后才能启动，
 * 所以本类只在用户主动打开音乐时才创建 AudioContext。
 *
 * 调度方式：以八分音符为步长向前「前瞻调度」，时间以 AudioContext 时钟为准，
 * 不受页面帧率影响；循环长度 LOOP_BEATS 拍。
 */

const BEAT = 0.5; // 120 BPM
const STEP = 0.5; // 调度步长：八分音符
const LOOKAHEAD = 0.4; // 秒
const LOOP_BEATS = 40;

const G4 = 67;
const C5 = 72;
const D5 = 74;
const E5 = 76;
const F5 = 77;
const G5 = 79;

/** [起始拍, MIDI 音高, 时值（拍）] */
type Note = [number, number, number];

// 副歌旋律：两遍「Jingle bells…」，第二遍以 G G F D C 收尾
const MELODY: Note[] = [
  // Jingle bells, jingle bells
  [0, E5, 0.5], [0.5, E5, 0.5], [1, E5, 1.6],
  [2, E5, 0.5], [2.5, E5, 0.5], [3, E5, 1.6],
  // jingle all the way
  [4, E5, 0.5], [4.5, G5, 1.0], [5.5, C5, 0.5], [6, D5, 0.5], [6.5, E5, 2.6],
  // Oh what fun it is to ride in a one-horse open sleigh
  [8, F5, 0.5], [8.5, F5, 0.5], [9, F5, 0.5], [9.5, F5, 0.5],
  [10, F5, 0.5], [10.5, E5, 0.5], [11, E5, 0.5], [11.5, E5, 0.45],
  [12, E5, 0.5], [12.5, D5, 0.5], [13, D5, 0.5], [13.5, E5, 0.45],
  [14, D5, 1.2], [15, G4, 0.45],
  // Jingle bells, jingle bells
  [16, E5, 0.5], [16.5, E5, 0.5], [17, E5, 1.6],
  [18, E5, 0.5], [18.5, E5, 0.5], [19, E5, 1.6],
  [20, E5, 0.5], [20.5, G5, 1.0], [21.5, C5, 0.5], [22, D5, 0.5], [22.5, E5, 2.6],
  [24, F5, 0.5], [24.5, F5, 0.5], [25, F5, 0.5], [25.5, F5, 0.5],
  [26, F5, 0.5], [26.5, E5, 0.5], [27, E5, 0.5], [27.5, E5, 0.45],
  [28, E5, 0.5], [28.5, D5, 0.5], [29, D5, 0.5], [29.5, E5, 0.45],
  [30, D5, 1.2], [31, G4, 0.45],
  // …in a one-horse open sleigh（收尾）
  [32, G5, 0.5], [32.5, G5, 0.5], [33, F5, 0.5], [33.5, D5, 0.5], [34, C5, 3.2],
];

/** 和弦进行（C / Dm / G7 / G），root 为低音用 */
const CHORDS: Array<{ beat: number; beats: number; notes: number[]; root: number }> = [
  { beat: 0, beats: 8, notes: [60, 64, 67, 72], root: 36 },
  { beat: 8, beats: 2.5, notes: [62, 65, 69, 74], root: 38 },
  { beat: 10.5, beats: 1.5, notes: [60, 64, 67, 72], root: 36 },
  { beat: 12, beats: 2, notes: [59, 62, 65, 67], root: 43 },
  { beat: 14, beats: 2, notes: [55, 59, 62, 67], root: 43 },
  { beat: 16, beats: 8, notes: [60, 64, 67, 72], root: 36 },
  { beat: 24, beats: 2.5, notes: [62, 65, 69, 74], root: 38 },
  { beat: 26.5, beats: 1.5, notes: [60, 64, 67, 72], root: 36 },
  { beat: 28, beats: 2, notes: [59, 62, 65, 67], root: 43 },
  { beat: 30, beats: 2, notes: [55, 59, 62, 67], root: 43 },
  { beat: 32, beats: 2, notes: [59, 62, 65, 67], root: 43 },
  { beat: 34, beats: 6, notes: [60, 64, 67, 72], root: 36 },
];

const midiToHz = (midi: number): number => 440 * Math.pow(2, (midi - 69) / 12);

export class HolidayMusic {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private bus: GainNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  private timer = 0;
  private originTime = 0;
  /** 已调度到的绝对拍数（从开启时起单调递增） */
  private scheduledBeat = 0;
  private enabled = false;

  get playing(): boolean {
    return this.enabled;
  }

  /** 打开音乐（必须在用户手势的调用栈里执行） */
  async enable(): Promise<void> {
    if (this.enabled) return;
    if (!this.ctx) this.ctx = this.createContext();
    await this.ctx.resume();
    this.enabled = true;
    const now = this.ctx.currentTime;
    this.master?.gain.cancelScheduledValues(now);
    this.master?.gain.setTargetAtTime(0.9, now, 0.5);
    this.originTime = now + 0.12;
    this.scheduledBeat = 0;
    this.timer = window.setInterval(() => this.schedule(), 80);
    this.schedule();
  }

  /** 关闭音乐：淡出后挂起音频上下文（保留实例以便再次开启） */
  disable(): void {
    if (!this.ctx || !this.enabled) return;
    this.enabled = false;
    window.clearInterval(this.timer);
    const now = this.ctx.currentTime;
    this.master?.gain.cancelScheduledValues(now);
    this.master?.gain.setTargetAtTime(0, now, 0.18);
    window.setTimeout(() => {
      if (!this.enabled) void this.ctx?.suspend();
    }, 800);
  }

  async toggle(): Promise<boolean> {
    if (this.enabled) this.disable();
    else await this.enable();
    return this.enabled;
  }

  /** 能量爆发：低频冲击 + 上升气流 + 明亮的琶音 */
  burst(): void {
    if (!this.enabled || !this.ctx) return;
    const t = this.ctx.currentTime;
    this.impact(t, 0.8);
    this.whoosh(t, 1.5);
    [E5, G5, C5 + 12, E5 + 12].forEach((midi, i) => this.bell(t + 0.08 + i * 0.07, midi, 0.1, 1.6));
  }

  /** 聚焦照片：一声轻柔的铃音 */
  chime(): void {
    if (!this.enabled || !this.ctx) return;
    const t = this.ctx.currentTime;
    [G5, C5 + 12].forEach((midi, i) => this.bell(t + i * 0.09, midi, 0.06, 1.2));
  }

  dispose(): void {
    window.clearInterval(this.timer);
    this.enabled = false;
    void this.ctx?.close();
    this.ctx = null;
  }

  // ---------------------------------------------------------------------------
  // 调度
  // ---------------------------------------------------------------------------

  private schedule(): void {
    const ctx = this.ctx;
    if (!ctx || !this.enabled) return;
    const horizon = (ctx.currentTime + LOOKAHEAD - this.originTime) / BEAT;
    // 起点之前的拍不调度
    while (this.scheduledBeat < Math.max(0, horizon)) {
      const local = this.scheduledBeat % LOOP_BEATS;
      const time = this.originTime + this.scheduledBeat * BEAT;
      if (this.scheduledBeat >= 0) this.scheduleStep(local, time);
      this.scheduledBeat += STEP;
    }
  }

  private scheduleStep(local: number, time: number): void {
    const eighth = Math.round(local / STEP);
    for (const [beat, midi, beats] of MELODY) {
      if (Math.round(beat / STEP) === eighth) {
        // 长音稍重，收束音最重
        const accent = beats >= 1.5 ? 0.2 : 0.15;
        this.bell(time, midi, accent, 0.9 + beats * 0.45);
      }
    }
    for (const chord of CHORDS) {
      if (Math.round(chord.beat / STEP) === eighth) {
        this.pad(time, chord.notes, chord.beats);
        this.bass(time, chord.root, 1.6);
        if (chord.beats >= 2.5) this.bass(time + 2 * BEAT, chord.root, 1.4);
      }
    }
    // 雪橇铃：每半拍一次，反拍更响，形成「叮铃叮铃」的摇晃感
    this.sleigh(time, eighth % 2 === 1 ? 0.05 : 0.028);
  }

  // ---------------------------------------------------------------------------
  // 音色
  // ---------------------------------------------------------------------------

  private createContext(): AudioContext {
    const ctx = new AudioContext();
    const master = ctx.createGain();
    master.gain.value = 0;
    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -20;
    compressor.ratio.value = 3;
    const bus = ctx.createGain();
    const dry = ctx.createGain();
    dry.gain.value = 0.8;
    const wet = ctx.createGain();
    wet.gain.value = 0.45;
    const reverb = ctx.createConvolver();
    reverb.buffer = this.createImpulse(ctx, 2.6);
    bus.connect(dry).connect(master);
    bus.connect(reverb).connect(wet).connect(master);
    master.connect(compressor).connect(ctx.destination);
    this.master = master;
    this.bus = bus;

    // 预生成 2 秒白噪声，供雪橇铃与气流使用
    const noise = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
    const data = noise.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    this.noiseBuffer = noise;
    return ctx;
  }

  /** 程序生成的混响脉冲响应：指数衰减的立体声噪声，越到尾部越暗 */
  private createImpulse(ctx: AudioContext, seconds: number): AudioBuffer {
    const length = Math.floor(ctx.sampleRate * seconds);
    const buffer = ctx.createBuffer(2, length, ctx.sampleRate);
    for (let channel = 0; channel < 2; channel++) {
      const data = buffer.getChannelData(channel);
      let lp = 0;
      for (let i = 0; i < length; i++) {
        const t = i / length;
        const n = Math.random() * 2 - 1;
        lp += (n - lp) * (0.35 - 0.27 * t);
        data[i] = lp * Math.pow(1 - t, 2.4);
      }
    }
    return buffer;
  }

  private noiseSource(time: number, duration: number): AudioBufferSourceNode | null {
    if (!this.ctx || !this.noiseBuffer) return null;
    const source = this.ctx.createBufferSource();
    source.buffer = this.noiseBuffer;
    source.loop = true;
    source.start(time);
    source.stop(time + duration + 0.05);
    return source;
  }

  /** 钟琴音色：基频 + 两个略微失谐的泛音，指数衰减 */
  private bell(time: number, midi: number, gain: number, decay = 1.3): void {
    const ctx = this.ctx;
    const bus = this.bus;
    if (!ctx || !bus) return;
    const hz = midiToHz(midi);
    const partials: Array<[number, number, number]> = [
      [1, 1, 1],
      [2.01, 0.42, 0.62],
      [3.01, 0.2, 0.4],
    ];
    for (const [ratio, level, decayScale] of partials) {
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = hz * ratio;
      const env = ctx.createGain();
      env.gain.setValueAtTime(0, time);
      env.gain.linearRampToValueAtTime(gain * level, time + 0.006);
      env.gain.exponentialRampToValueAtTime(0.0004, time + decay * decayScale);
      osc.connect(env).connect(bus);
      osc.start(time);
      osc.stop(time + decay * decayScale + 0.05);
    }
  }

  /** 铺底：每个和弦音两个失谐三角波，经低通滤波，慢起慢落 */
  private pad(time: number, notes: number[], beats: number): void {
    const ctx = this.ctx;
    const bus = this.bus;
    if (!ctx || !bus) return;
    const duration = beats * BEAT;
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = 1000;
    filter.Q.value = 0.4;
    const env = ctx.createGain();
    env.gain.setValueAtTime(0, time);
    env.gain.linearRampToValueAtTime(0.028, time + Math.min(0.7, duration * 0.3));
    env.gain.setValueAtTime(0.028, time + Math.max(0.7, duration - 0.6));
    env.gain.linearRampToValueAtTime(0, time + duration + 0.5);
    filter.connect(env).connect(bus);
    for (const midi of notes) {
      for (const cents of [-6, 6]) {
        const osc = ctx.createOscillator();
        osc.type = 'triangle';
        osc.frequency.value = midiToHz(midi);
        osc.detune.value = cents;
        osc.connect(filter);
        osc.start(time);
        osc.stop(time + duration + 0.6);
      }
    }
  }

  /** 低音：正弦为主，叠一点三角波增加存在感 */
  private bass(time: number, midi: number, decay: number): void {
    const ctx = this.ctx;
    const bus = this.bus;
    if (!ctx || !bus) return;
    const env = ctx.createGain();
    env.gain.setValueAtTime(0, time);
    env.gain.linearRampToValueAtTime(0.2, time + 0.02);
    env.gain.exponentialRampToValueAtTime(0.0006, time + decay);
    env.connect(bus);
    const sine = ctx.createOscillator();
    sine.type = 'sine';
    sine.frequency.value = midiToHz(midi);
    const triangle = ctx.createOscillator();
    triangle.type = 'triangle';
    triangle.frequency.value = midiToHz(midi);
    const triangleGain = ctx.createGain();
    triangleGain.gain.value = 0.18;
    sine.connect(env);
    triangle.connect(triangleGain).connect(env);
    sine.start(time);
    triangle.start(time);
    sine.stop(time + decay + 0.05);
    triangle.stop(time + decay + 0.05);
  }

  /** 雪橇铃：高通窄带噪声的短促爆发 */
  private sleigh(time: number, gain: number): void {
    const ctx = this.ctx;
    const bus = this.bus;
    const source = this.noiseSource(time, 0.16);
    if (!ctx || !bus || !source) return;
    const band = ctx.createBiquadFilter();
    band.type = 'bandpass';
    band.frequency.value = 7200 + Math.random() * 1800;
    band.Q.value = 1.4;
    const env = ctx.createGain();
    env.gain.setValueAtTime(gain, time);
    env.gain.exponentialRampToValueAtTime(0.0004, time + 0.15);
    source.connect(band).connect(env).connect(bus);
  }

  /** 低频冲击 */
  private impact(time: number, gain: number): void {
    const ctx = this.ctx;
    const bus = this.bus;
    if (!ctx || !bus) return;
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(95, time);
    osc.frequency.exponentialRampToValueAtTime(30, time + 0.55);
    const env = ctx.createGain();
    env.gain.setValueAtTime(gain, time);
    env.gain.exponentialRampToValueAtTime(0.0006, time + 1.3);
    osc.connect(env).connect(bus);
    osc.start(time);
    osc.stop(time + 1.4);
  }

  /** 气流：带通中心频率先上扫再回落 */
  private whoosh(time: number, duration: number): void {
    const ctx = this.ctx;
    const bus = this.bus;
    const source = this.noiseSource(time, duration);
    if (!ctx || !bus || !source) return;
    const band = ctx.createBiquadFilter();
    band.type = 'bandpass';
    band.Q.value = 0.9;
    band.frequency.setValueAtTime(320, time);
    band.frequency.exponentialRampToValueAtTime(5200, time + duration * 0.42);
    band.frequency.exponentialRampToValueAtTime(700, time + duration);
    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, time);
    env.gain.exponentialRampToValueAtTime(0.22, time + duration * 0.35);
    env.gain.exponentialRampToValueAtTime(0.0004, time + duration);
    source.connect(band).connect(env).connect(bus);
  }
}
