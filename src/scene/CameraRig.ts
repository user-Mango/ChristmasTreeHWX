import { PerspectiveCamera, Vector3 } from 'three';
import { clamp, damp, lerp } from '../core/math';

export interface RigLimits {
  /** 极角下限（越小说明越俯视） */
  minPhi: number;
  /** 极角上限（略大于 π/2 即可轻微仰视） */
  maxPhi: number;
  minRadius: number;
  maxRadius: number;
}

/**
 * 相机轨道：以树的中心为焦点做球面环绕（方位角 theta、极角 phi、距离 radius）。
 *
 * - 输入是「每帧位移」而不是绝对角度，所以手势 / 鼠标 / 触摸共用同一套接口，
 *   且手离开画面再回来时不会跳变；
 * - 带速度估计与衰减，输入停止后自然滑行（惯性 + 缓动）；
 * - 提供轻微的手持呼吸感与可衰减的震动。
 */
export class CameraRig {
  readonly camera: PerspectiveCamera;
  readonly target: Vector3;
  readonly limits: RigLimits = { minPhi: 0.98, maxPhi: 1.68, minRadius: 9.5, maxRadius: 25 };

  /** 方位角（弧度），0 表示相机在 +Z 方向 */
  theta = 0;
  /** 极角（自 +Y 量起）：π/2 为平视，小于 π/2 为俯视 */
  phi = 1.415;
  radius = 17;
  /** 横屏时的垂直视场角；竖屏时会自动放大以保证树的宽度放得下 */
  baseFov = 42;
  /** 位移灵敏度：滑过整个画面宽度对应旋转的弧度 */
  gain = 2.4;
  /** 为 false 时忽略一切输入（例如片头动画期间） */
  enabled = true;
  /** 输入是否仍在持续（持续期间不叠加惯性） */
  dragging = false;
  /** 空闲时是否缓慢自转 */
  idleDrift = true;

  private radiusTarget = 17;
  private pendingTheta = 0;
  private pendingPhi = 0;
  private thetaVel = 0;
  private phiVel = 0;
  private shakeAmp = 0;
  private idleTime = 0;
  private readonly position = new Vector3();
  /** 手势导航的目标角速度（弧度/秒）。手在画面里就每帧喂一次，手离开后靠惯性衰减 */
  private targetThetaVel = 0;
  private targetPhiVel = 0;
  /** 手势导航是否接管（active 期间用目标速度，不叠加旧的位移惯性） */
  private velocityDriven = false;

  constructor(camera = new PerspectiveCamera(42, 16 / 9, 0.1, 1000), target = new Vector3(0, 4.0, 0)) {
    this.camera = camera;
    this.target = target;
    this.apply();
  }

  /** 通知轨道「用户刚刚操作过」，重新开始空闲计时 */
  idleTimeReset(): void {
    this.idleTime = 0;
  }

  /** 累加一次旋转输入：dx 向右为正、dy 向上为正（归一化屏幕单位） */
  orbit(dx: number, dy: number): void {
    if (!this.enabled) return;
    this.pendingTheta -= dx * this.gain;
    this.pendingPhi -= dy * this.gain;
    this.velocityDriven = false;
    this.idleTimeReset();
  }

  /**
   * 手势导航：直接设定目标角速度（弧度/秒），每一帧连续施加。
   *
   * 与 orbit() 的「位移增量」不同，这里输入的是「速度」：手的绝对位置映射成角速度，
   * 渲染循环每帧都调用，画面连续转动，没有「手动了画面一格一格跳」的问题。
   * theta 向右为正、phi 向下为正（与 orbit 的符号约定一致，见 update）。
   * 传 false 表示手离开 / 不再导航，让角速度自然衰减滑行。
   */
  setOrbitVelocity(omegaTheta: number, omegaPhi: number, active: boolean): void {
    if (!this.enabled) return;
    this.targetThetaVel = omegaTheta;
    this.targetPhiVel = omegaPhi;
    this.velocityDriven = active;
    if (active) this.idleTimeReset();
  }

  /** 缩放：factor > 1 拉近 */
  zoom(factor: number): void {
    if (!this.enabled || !(factor > 0)) return;
    this.radiusTarget = clamp(this.radiusTarget / factor, this.limits.minRadius, this.limits.maxRadius);
    this.idleTimeReset();
  }

  /** 直接设定距离（用于复位、聚焦照片时的推近） */
  setRadius(radius: number): void {
    this.radiusTarget = clamp(radius, this.limits.minRadius, this.limits.maxRadius);
  }

  /** 立即吸附到指定距离，不做缓动 */
  snapRadius(radius: number): void {
    this.radius = this.radiusTarget = clamp(radius, this.limits.minRadius, this.limits.maxRadius);
  }

  shake(amount: number): void {
    this.shakeAmp = Math.max(this.shakeAmp, amount);
  }

  reset(): void {
    this.theta = 0;
    this.phi = 1.415;
    this.radiusTarget = 17;
  }

  /** 相机到焦点的距离（景深对焦用） */
  get distance(): number {
    return this.radius;
  }

  update(dt: number): void {
    const d = Math.min(Math.max(dt, 0), 0.05);
    const { minPhi, maxPhi } = this.limits;

    if (this.velocityDriven) {
      // 手势导航：用目标角速度连续转动。角速度先指数平滑逼近目标（消除手部抖动带来的速度毛刺），
      // 再按当前速度累加角度，每一帧都动、画面丝滑。手一离开 velocityDriven 变 false，靠惯性衰减滑行。
      const k = 1 - Math.exp(-12 * d);
      this.thetaVel += (this.targetThetaVel - this.thetaVel) * k;
      this.phiVel += (this.targetPhiVel - this.phiVel) * k;
      this.theta += this.thetaVel * d;
      this.phi = clamp(this.phi + this.phiVel * d, minPhi, maxPhi);
      this.idleTime = 0;
    } else if (this.pendingTheta !== 0 || this.pendingPhi !== 0) {
      // 用本帧位移估计角速度，供松手后的惯性使用
      if (d > 0) {
        const k = 1 - Math.exp(-16 * d);
        this.thetaVel = lerp(this.thetaVel, this.pendingTheta / d, k);
        this.phiVel = lerp(this.phiVel, this.pendingPhi / d, k);
      }
      this.theta += this.pendingTheta;
      this.phi = clamp(this.phi + this.pendingPhi, minPhi, maxPhi);
      this.pendingTheta = 0;
      this.pendingPhi = 0;
      this.idleTime = 0;
    } else if (!this.dragging) {
      // 惯性滑行并衰减
      this.theta += this.thetaVel * d;
      this.phi = clamp(this.phi + this.phiVel * d, minPhi, maxPhi);
      const decay = Math.exp(-4.4 * d);
      this.thetaVel *= decay;
      this.phiVel *= decay;
      this.idleTime += d;
      if (this.idleDrift && this.idleTime > 3 && this.enabled) {
        // 长时间无操作时极缓慢地环绕，让画面保持「活着」
        this.theta += 0.022 * d * Math.min(1, (this.idleTime - 3) / 4);
      }
    } else {
      this.thetaVel = 0;
      this.phiVel = 0;
    }

    this.radius = damp(this.radius, this.radiusTarget, 6, d);
    this.shakeAmp *= Math.exp(-5.5 * d);

    this.apply();
  }

  private apply(): void {
    const sinPhi = Math.sin(this.phi);
    this.position
      .set(sinPhi * Math.sin(this.theta), Math.cos(this.phi), sinPhi * Math.cos(this.theta))
      .multiplyScalar(this.radius)
      .add(this.target);

    // 手持呼吸感：幅度很小，只让画面不至于「死板」
    const t = performance.now() * 0.001;
    const breathe = 0.035;
    this.position.x += Math.sin(t * 0.37) * breathe;
    this.position.y += Math.sin(t * 0.29 + 1.3) * breathe * 0.6;
    this.position.z += Math.cos(t * 0.23 + 0.7) * breathe;

    if (this.shakeAmp > 0.0005) {
      this.position.x += Math.sin(t * 47.0) * this.shakeAmp;
      this.position.y += Math.sin(t * 53.0 + 1.7) * this.shakeAmp;
      this.position.z += Math.sin(t * 41.0 + 3.1) * this.shakeAmp * 0.6;
    }

    this.camera.position.copy(this.position);
    this.camera.lookAt(this.target);
  }

  /** 根据宽高比调整视场角：竖屏时放大垂直视场角，保证树与文字都放得下 */
  adaptFov(aspect: number): void {
    const base = this.baseFov;
    let fov = base;
    if (aspect < 1.25) {
      // 以 1.25 的宽高比为基准保持水平视场角不变
      const baseTan = Math.tan(((base * Math.PI) / 180) / 2) * 1.25;
      fov = (2 * Math.atan(baseTan / Math.max(aspect, 0.35)) * 180) / Math.PI;
      fov = clamp(fov, base, 96);
    }
    if (Math.abs(this.camera.fov - fov) > 0.01) {
      this.camera.fov = fov;
      this.camera.updateProjectionMatrix();
    }
  }
}
