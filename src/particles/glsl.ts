import { SPIRAL_STRANDS, SPIRAL_TURNS, STRAND_SPAN, STRAND_START, TREE } from './treeShape';

const f = (n: number): string => n.toFixed(5);

/**
 * 与 `treeShape.ts` 严格对应的 GLSL 版本：常量全部由 TypeScript 的数值生成，
 * 着色器里的螺旋光带位置与 CPU 端计算完全一致。
 */
export const TREE_GLSL = /* glsl */ `
  const float TAU_G = 6.28318530718;
  const float TREE_BASE_Y = ${f(TREE.baseY)};
  const float TREE_TOP_Y = ${f(TREE.topY)};
  const float TREE_BASE_R = ${f(TREE.baseRadius)};
  const float SPIRAL_TURNS_G = ${f(SPIRAL_TURNS)};
  const float STRAND_SPAN_G = ${f(STRAND_SPAN)};
  const vec3 STRAND_START_G = vec3(${STRAND_START.map(f).join(', ')});

  float treeHeightG(float h) {
    return mix(TREE_BASE_Y, TREE_TOP_Y, clamp(h, 0.0, 1.0));
  }

  float envelopeRadiusG(float h) {
    float t = clamp(h, 0.0, 1.0);
    return TREE_BASE_R * pow(1.0 - t, 0.92) + 0.06;
  }

  float strandPhaseG(float strand) {
    return strand / ${f(SPIRAL_STRANDS)} * TAU_G;
  }

  vec3 spiralPointG(float strand, float t) {
    float r = envelopeRadiusG(t) * 0.97 + 0.14;
    float phi = strandPhaseG(strand) + TAU_G * SPIRAL_TURNS_G * t;
    return vec3(cos(phi) * r, treeHeightG(t), sin(phi) * r);
  }

  float strandCometTG(float strand, float build) {
    float start = strand < 0.5 ? STRAND_START_G.x : (strand < 1.5 ? STRAND_START_G.y : STRAND_START_G.z);
    return clamp((build - start) / STRAND_SPAN_G, 0.0, 1.0);
  }
`;

/** 视空间公告板：以物体中心为锚，把面片直接平移到与相机平行的平面上（无需在 JS 里拿相机） */
export const BILLBOARD_VERTEX = /* glsl */ `
  // centerView 为物体中心在视空间中的位置，corner ∈ [-0.5, 0.5]
  vec4 billboard(vec4 centerView, vec2 corner, float size) {
    centerView.xy += corner * size;
    return projectionMatrix * centerView;
  }
`;
