import { describe, expect, it } from 'vitest';
import { PerspectiveCamera, Vector3 } from 'three';
import { CameraRig } from '../../src/scene/CameraRig';
import { TREE_CENTER } from '../../src/particles/treeShape';

const STEP = 1 / 60;
const run = (...rigs: CameraRig[]): void => {
  // 每次调用推进一帧；多个轨道同步推进，保证手持呼吸的相位一致
  for (const rig of rigs) rig.update(STEP);
};

describe('CameraRig · 相机轨道', () => {
  it('相机从 +Z 方向看向树的中心', () => {
    const camera = new PerspectiveCamera();
    const rig = new CameraRig(camera);
    run(rig);
    const direction = new Vector3().subVectors(TREE_CENTER, camera.position).normalize();
    expect(direction.z).toBeLessThan(-0.9);
    // 手持呼吸会带来很小的偏移，所以只要求距离与轨道半径基本一致
    expect(Math.abs(camera.position.distanceTo(TREE_CENTER) - rig.radius)).toBeLessThan(0.1);
  });

  it('向右拖动会让场景跟着向右转', () => {
    const rig = new CameraRig();
    rig.orbit(0.2, 0);
    run(rig);
    expect(rig.theta).toBeLessThan(0);
  });

  it('俯仰角被限制在允许范围内', () => {
    const up = new CameraRig();
    for (let i = 0; i < 40; i++) up.orbit(0, 0.2);
    for (let i = 0; i < 12; i++) run(up);
    expect(up.phi).toBeGreaterThanOrEqual(up.limits.minPhi);

    const down = new CameraRig();
    for (let i = 0; i < 40; i++) down.orbit(0, -0.2);
    for (let i = 0; i < 12; i++) run(down);
    expect(down.phi).toBeLessThanOrEqual(down.limits.maxPhi);
  });

  it('输入停止后带惯性滑行，并逐渐停下', () => {
    const rig = new CameraRig();
    rig.idleDrift = false;
    rig.dragging = true;
    for (let i = 0; i < 20; i++) {
      rig.orbit(0.01, 0);
      run(rig);
    }
    const thetaAtRelease = rig.theta;
    rig.dragging = false;
    for (let i = 0; i < 30; i++) run(rig);
    expect(rig.theta).toBeLessThan(thetaAtRelease);

    // 长时间后惯性衰减殆尽：最后一秒的位移非常小
    for (let i = 0; i < 360; i++) run(rig);
    const before = rig.theta;
    for (let i = 0; i < 60; i++) run(rig);
    expect(Math.abs(rig.theta - before)).toBeLessThan(0.002);
  });

  it('按住不动时没有惯性（松手才滑行）', () => {
    const rig = new CameraRig();
    rig.dragging = true;
    for (let i = 0; i < 20; i++) {
      rig.orbit(0.01, 0);
      run(rig);
    }
    const held = rig.theta;
    for (let i = 0; i < 30; i++) run(rig);
    expect(rig.theta).toBeCloseTo(held, 9);
  });

  it('禁用输入后忽略旋转与缩放', () => {
    const rig = new CameraRig();
    rig.enabled = false;
    rig.orbit(0.5, 0.5);
    rig.zoom(3);
    run(rig);
    expect(rig.theta).toBe(0);
    expect(rig.radius).toBe(17);
  });

  it('缩放有平滑过渡，并限制在最近 / 最远距离之间', () => {
    const rig = new CameraRig();
    rig.zoom(10);
    expect(rig.radius).toBeGreaterThan(rig.limits.minRadius + 1);
    for (let i = 0; i < 120; i++) run(rig);
    expect(rig.radius).toBeCloseTo(rig.limits.minRadius, 1);

    rig.zoom(0.001);
    for (let i = 0; i < 120; i++) run(rig);
    expect(rig.radius).toBeCloseTo(rig.limits.maxRadius, 1);
  });

  it('竖屏时自动放大垂直视场角，横屏保持基准值', () => {
    const camera = new PerspectiveCamera();
    const rig = new CameraRig(camera);
    rig.adaptFov(16 / 9);
    expect(camera.fov).toBeCloseTo(rig.baseFov, 5);
    rig.adaptFov(9 / 16);
    expect(camera.fov).toBeGreaterThan(rig.baseFov);
    expect(camera.fov).toBeLessThanOrEqual(96);
  });

  it('震屏幅度会随时间衰减', () => {
    // 两个轨道同步推进（手持呼吸相位一致），位置差只来自震动
    const shaken = new CameraRig(new PerspectiveCamera());
    const calm = new CameraRig(new PerspectiveCamera());
    shaken.shake(0.4);
    run(shaken, calm);
    const rightAfter = shaken.camera.position.distanceTo(calm.camera.position);
    for (let i = 0; i < 180; i++) run(shaken, calm);
    const later = shaken.camera.position.distanceTo(calm.camera.position);
    expect(rightAfter).toBeGreaterThan(0.05);
    expect(later).toBeLessThan(0.01);
  });
});
