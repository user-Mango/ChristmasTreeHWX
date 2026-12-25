import type * as THREE from 'three';

/** 照片卡片的状态机：hidden → orbit ⇄ hover ⇄ grabbed ⇄ focused，所有切换都经过平滑过渡 */
export type PhotoState = 'hidden' | 'orbit' | 'hover' | 'grabbed' | 'focused';

export type PhotoSource = 'default' | 'upload';

export interface PhotoCardInfo {
  id: string;
  label: string;
  state: PhotoState;
  source: PhotoSource;
}

export type PhotoEvent = 'focus' | 'unfocus' | 'grab' | 'release' | 'cardsChanged';

export interface PhotoContext {
  camera: THREE.PerspectiveCamera;
  /** 卡片数量上限（上传照片时超过则循环替换最旧的） */
  maxCards?: number;
}
