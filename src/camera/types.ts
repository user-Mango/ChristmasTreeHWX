/** 摄像头生命周期状态 */
export type CameraStatus = 'idle' | 'starting' | 'streaming' | 'denied' | 'unavailable' | 'error';

export interface CameraStatusInfo {
  status: CameraStatus;
  /** 面向用户的中文提示 */
  message: string;
}

export const CAMERA_STATUS_ZH: Record<CameraStatus, string> = {
  idle: '摄像头未开启',
  starting: '正在启动摄像头…',
  streaming: '摄像头运行中',
  denied: '摄像头权限被拒绝，请在浏览器地址栏允许访问后重试',
  unavailable: '未找到可用的摄像头设备',
  error: '摄像头启动失败，请检查是否被其他程序占用',
};
