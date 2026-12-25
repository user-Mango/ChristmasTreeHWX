/**
 * 「被驱动的」效果模块的统一外形。片头构建导演（BuildDirector）和 App 只依赖这些接口，
 * 不关心具体实现，于是螺旋光带、树顶星、装饰物、地轨、文字可以各自独立开发。
 */
import type { SceneModule } from '../core/types';

/** 随片头构建进度驱动的模块：progress ∈ [0,1]，1 表示构建完成 */
export interface BuildDriven {
  setBuild(progress: number): void;
}

/** 依次显现的模块：value ∈ [0,1] */
export interface RevealDriven {
  setReveal(value: number): void;
}

/** 可以被「点燃」并在爆发时被「闪光击中」的模块 */
export interface Ignitable {
  setIgnite(value: number): void;
  pulse(strength: number): void;
}

/** 暴露一个 0..1 的整体强度，供 App 在片头 / 爆发 / 聚焦照片时调节存在感 */
export interface Dimmable {
  setIntensity(value: number): void;
}

export type SceneModuleWith<T> = SceneModule & T;
