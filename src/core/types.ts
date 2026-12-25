import type * as THREE from 'three';

/** 画质档位：按设备能力自动选择，并可在运行时根据帧率自适应升降 */
export type QualityTier = 'low' | 'medium' | 'high';

/**
 * 画质预设。粒子数量等参数全部集中在这里，各模块通过 setQuality() 响应变化。
 */
export interface QualityPreset {
  readonly tier: QualityTier;
  /** 圣诞树 + 星河共用同一批粒子（聚合/扩散就是它们在两组目标位置间插值） */
  readonly treeParticles: number;
  /** 沿螺旋光带流动的细小粒子 */
  readonly spiralParticles: number;
  /** 天球上的星星 */
  readonly stars: number;
  /** 雪花 */
  readonly snow: number;
  /** 极光帘幕层数 */
  readonly auroraLayers: number;
  /** devicePixelRatio 上限 */
  readonly pixelRatioCap: number;
  readonly bloom: boolean;
  /** Bloom 分辨率相对画布的比例 */
  readonly bloomResolution: number;
  readonly depthOfField: boolean;
}

/**
 * 所有场景模块的统一外形。模块自己创建 object3D，但不负责把自己 add 进场景——
 * 由 App 决定挂到哪个父节点下（例如是否随场景一起旋转）。
 */
export interface SceneModule {
  readonly object3D: THREE.Object3D;
  update(dt: number, elapsed: number): void;
  resize?(width: number, height: number, pixelRatio: number): void;
  setQuality?(quality: QualityPreset): void;
  dispose(): void;
}

/** 能量爆发时间线的统一外形（粒子树、能量核心、地轨冲击波都遵循同一时间轴） */
export interface BurstSource {
  /** 触发一次爆发；direction 为世界空间中的定向扩散方向 */
  burst(direction: THREE.Vector3, strength?: number): void;
  /** 距爆发开始的秒数，未爆发时为 -1 */
  readonly burstTime: number;
}

/** 归一化设备坐标：x ∈ [-1, 1] 向右为正，y ∈ [-1, 1] 向上为正 */
export interface NdcPoint {
  x: number;
  y: number;
}
