import type { QualityPreset, QualityTier } from './types';

/**
 * 画质预设。粒子上限不是硬编码的「理想值」，而是按档位给出的目标范围：
 * 高 30k–60k、中 15k–30k、低按设备能力动态降低。
 */
export const QUALITY_PRESETS: Record<QualityTier, QualityPreset> = {
  high: {
    tier: 'high',
    treeParticles: 48000,
    spiralParticles: 6000,
    stars: 7000,
    snow: 4500,
    auroraLayers: 4,
    pixelRatioCap: 1.75,
    bloom: true,
    bloomResolution: 0.5,
    depthOfField: true,
  },
  medium: {
    tier: 'medium',
    treeParticles: 26000,
    spiralParticles: 3500,
    stars: 4500,
    snow: 2800,
    auroraLayers: 3,
    pixelRatioCap: 1.25,
    bloom: true,
    bloomResolution: 0.35,
    // 核显/集显上景深（每帧 6 次全屏模糊 + 1 次合成）是拖拽卡顿的最大元凶，中档也关掉，
    // 只在高档保留。关闭后仍保留暗角与颗粒（DepthOfField.render 的 uEnabled=0 分支）。
    depthOfField: false,
  },
  low: {
    tier: 'low',
    treeParticles: 12000,
    spiralParticles: 1500,
    stars: 2400,
    snow: 1200,
    auroraLayers: 2,
    pixelRatioCap: 1,
    bloom: true,
    bloomResolution: 0.25,
    depthOfField: false,
  },
};

export const TIER_ORDER: QualityTier[] = ['low', 'medium', 'high'];

/** 档位升降：自适应画质用 */
export function nextTier(tier: QualityTier, dir: 1 | -1): QualityTier {
  const i = TIER_ORDER.indexOf(tier);
  return TIER_ORDER[Math.min(TIER_ORDER.length - 1, Math.max(0, i + dir))];
}

/**
 * 启动时探测设备能支持的档位。依据：WebGL 渲染器名称（软件渲染直接判低）、
 * 逻辑核心数、deviceMemory。
 */
export function detectQualityTier(): QualityTier {
  let rendererName = '';
  try {
    const canvas = document.createElement('canvas');
    const gl = (canvas.getContext('webgl2') ?? canvas.getContext('webgl')) as WebGL2RenderingContext | null;
    if (!gl) return 'low';
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    rendererName = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  } catch {
    return 'low';
  }

  const name = rendererName.toLowerCase();
  if (/swiftshader|llvmpipe|softpipe|software|basic render|microsoft basic/.test(name)) return 'low';

  const cores = navigator.hardwareConcurrency || 4;
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8;

  // AMD：核显（Radeon Graphics / Vega 集成显卡，无具体型号）与独显（Radeon RX 570 等，带型号数字）要分开。
  // 核显带不动 high 档，误判成 high 会让拖拽/点击整体卡顿。
  const amdIntegrated = /radeon/.test(name) && !/(rx|pro)\s?\d{3,}|hd\s?\d{3,}/.test(name);
  if (amdIntegrated) {
    return cores >= 8 && memory >= 8 ? 'medium' : 'low';
  }
  if (/nvidia|geforce|rtx|radeon|\bfx\b|apple m\d|arc/.test(name) && cores >= 8) return 'high';
  if (/intel|iris|uhd|adreno|mali|apple gpu/.test(name)) {
    return cores >= 8 && memory >= 8 ? 'medium' : 'low';
  }
  // 未知渲染器：按核心数保守估计
  return cores >= 12 ? 'high' : cores >= 6 ? 'medium' : 'low';
}
