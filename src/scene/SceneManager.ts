import {
  ACESFilmicToneMapping,
  DepthTexture,
  DirectionalLight,
  HalfFloatType,
  HemisphereLight,
  LinearFilter,
  MeshBasicMaterial,
  NearestFilter,
  PerspectiveCamera,
  PointLight,
  RedFormat,
  Scene,
  SRGBColorSpace,
  UnsignedByteType,
  UnsignedIntType,
  Vector2,
  WebGLRenderer,
  WebGLRenderTarget,
} from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { TexturePass } from 'three/addons/postprocessing/TexturePass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { PHOTO_LAYER } from '../core/layers';
import { QUALITY_PRESETS, detectQualityTier } from '../core/quality';
import type { QualityPreset } from '../core/types';
import { TREE, TREE_CENTER } from '../particles/treeShape';
import { CameraRig } from './CameraRig';
import { DepthOfField } from './DepthOfField';
import { updateViewScale } from './ViewScale';

export interface SceneManagerOptions {
  canvas?: HTMLCanvasElement | null;
  quality?: QualityPreset;
  /** 关闭 Bloom（仅调试用） */
  bloom?: boolean;
}

/**
 * 渲染管线与场景骨架：
 *
 *   场景 → HDR 目标（附带深度纹理）→ 景深/暗角合成 → Bloom → 色调映射输出
 *
 * 所有效果模块都挂到同一个 scene 上；相机由 CameraRig 驱动。
 */
export class SceneManager {
  readonly renderer: WebGLRenderer;
  readonly scene = new Scene();
  readonly camera: PerspectiveCamera;
  readonly rig: CameraRig;
  readonly dof: DepthOfField;
  readonly bloomPass: UnrealBloomPass;
  readonly lights = {
    hemisphere: new HemisphereLight(0x7fd8ff, 0x0a1030, 0.9),
    /** 树顶星星发出的暖光。强度按物理衰减（距离平方），离星最近的装饰球最亮——
     *  再高就会把顶端的红球烧成一团过曝的光斑 */
    star: new PointLight(0xfff0c4, 30, 40, 2),
    /** 来自极光的冷色补光 */
    auroraFill: new PointLight(0x4fc8ff, 26, 30, 2),
    /** 相机方向的柔光，保证照片卡片正面不会过暗 */
    key: new DirectionalLight(0xdfeaff, 0.9),
  };

  private readonly composer: EffectComposer;
  private readonly texturePass: TexturePass;
  private readonly outputPass: OutputPass;
  private readonly sceneTarget: WebGLRenderTarget;
  private readonly compositeTarget: WebGLRenderTarget;
  private readonly depthTexture: DepthTexture;
  /** 锐利掩码：每帧单独渲染照片卡片层（涂白），景深合成时掩码内不做模糊 */
  private readonly maskTarget: WebGLRenderTarget;
  private readonly maskMaterial = new MeshBasicMaterial({ color: 0xffffff, fog: false });
  private _quality: QualityPreset;
  private width = 1;
  private height = 1;
  private focusOverride: number | null = null;

  constructor(options: SceneManagerOptions = {}) {
    const canvas = options.canvas ?? document.createElement('canvas');
    this.renderer = new WebGLRenderer({
      canvas,
      antialias: false,
      alpha: false,
      stencil: false,
      powerPreference: 'high-performance',
    });
    this.renderer.setClearColor(0x02040f, 1);
    this.renderer.outputColorSpace = SRGBColorSpace;
    this.renderer.toneMapping = ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.0;

    this.camera = new PerspectiveCamera(42, 16 / 9, 0.1, 1000);
    // 卡片同时在默认层（0）与专用层（1）：主渲染两层都看，掩码 pass 只看第 1 层
    this.camera.layers.enable(PHOTO_LAYER);
    this.rig = new CameraRig(this.camera);
    this._quality = options.quality ?? QUALITY_PRESETS[detectQualityTier()];

    this.depthTexture = new DepthTexture(2, 2, UnsignedIntType);
    const targetOptions = {
      type: HalfFloatType,
      minFilter: LinearFilter,
      magFilter: LinearFilter,
      depthBuffer: true,
      stencilBuffer: false,
    } as const;
    this.sceneTarget = new WebGLRenderTarget(2, 2, { ...targetOptions, depthTexture: this.depthTexture });
    this.compositeTarget = new WebGLRenderTarget(2, 2, { ...targetOptions, depthBuffer: false });
    // 掩码只需要「有没有卡片」一个位：单通道、最近邻采样（避免半透明边缘漏进模糊区）
    this.maskTarget = new WebGLRenderTarget(2, 2, {
      format: RedFormat,
      type: UnsignedByteType,
      minFilter: NearestFilter,
      magFilter: NearestFilter,
      depthBuffer: false,
      stencilBuffer: false,
    });

    this.dof = new DepthOfField();
    this.composer = new EffectComposer(this.renderer);
    this.texturePass = new TexturePass(this.compositeTarget.texture);
    // 泛光只留给真正的高光（线性亮度 > 1 的像素：星核、闪光瞬间、光环亮点）。
    // 强度必须克制：加色粒子层层叠加，稍强的泛光就会把整幅画面提灰、粒子糊成一团。
    // 阈值恢复 0.42，强度基本回到原版（0.32），只留极轻微增强，保证粒子的颗粒感与清晰度。
    this.bloomPass = new UnrealBloomPass(new Vector2(256, 256), 0.32, 0.42, 1.0);
    this.bloomPass.enabled = options.bloom !== false;
    this.outputPass = new OutputPass();
    this.composer.addPass(this.texturePass);
    this.composer.addPass(this.bloomPass);
    this.composer.addPass(this.outputPass);

    this.setupLights();
  }

  get quality(): QualityPreset {
    return this._quality;
  }

  get drawingBuffer(): { width: number; height: number; pixelRatio: number } {
    return { width: this.width, height: this.height, pixelRatio: this.renderer.getPixelRatio() };
  }

  private setupLights(): void {
    const { hemisphere, star, auroraFill, key } = this.lights;
    star.position.set(0, TREE.starY - 0.3, 0.4);
    auroraFill.position.set(0, TREE.starY + 3, -6);
    key.position.set(4, 9, 14);
    key.target.position.copy(TREE_CENTER);
    this.scene.add(hemisphere, star, auroraFill, key, key.target);
  }

  /** 切换画质：更新像素比、Bloom 分辨率与景深开关 */
  setQuality(quality: QualityPreset): void {
    this._quality = quality;
    this.dof.enabled = quality.depthOfField;
    this.resize(this.width, this.height);
  }

  resize(width: number, height: number): void {
    this.width = Math.max(1, width);
    this.height = Math.max(1, height);
    const pixelRatio = Math.min(window.devicePixelRatio || 1, this._quality.pixelRatioCap);
    this.renderer.setPixelRatio(pixelRatio);
    this.renderer.setSize(this.width, this.height, false);

    const aspect = this.width / this.height;
    this.camera.aspect = aspect;
    this.rig.adaptFov(aspect);
    this.camera.updateProjectionMatrix();

    const w = Math.max(2, Math.floor(this.width * pixelRatio));
    const h = Math.max(2, Math.floor(this.height * pixelRatio));
    this.sceneTarget.setSize(w, h);
    this.compositeTarget.setSize(w, h);
    this.maskTarget.setSize(w, h);
    this.dof.setSize(w, h);

    this.composer.setPixelRatio(pixelRatio);
    this.composer.setSize(this.width, this.height);
    // Bloom 内部目标按画质档位降分辨率（composer.setSize 会重置为 1/2，这里再覆盖）
    const res = this._quality.bloomResolution;
    this.bloomPass.setSize(Math.max(2, Math.floor(w * res)), Math.max(2, Math.floor(h * res)));
    updateViewScale(h, this.camera);
  }

  /** 覆盖景深对焦距离（例如聚焦照片时）；传 null 恢复为跟随相机 */
  setFocusDistance(distance: number | null): void {
    this.focusOverride = distance;
  }

  /** 曝光系数，爆发时可以短暂推高 */
  set exposure(value: number) {
    this.renderer.toneMappingExposure = value;
  }

  get exposure(): number {
    return this.renderer.toneMappingExposure;
  }

  render(elapsed = 0): void {
    this.dof.setFocus(this.focusOverride ?? this.rig.distance);
    this.renderer.setRenderTarget(this.sceneTarget);
    this.renderer.clear();
    this.renderer.render(this.scene, this.camera);

    // 锐利掩码：只渲染照片卡片那一层（其余对象全部跳过），把卡片像素涂白。
    // 卡片绕到树后面时离相机远，本会被景深的远景柔化糊掉；合成时掩码内的像素保持原样。
    // 保存/恢复相机的层掩码，主渲染仍能看到全部层（相机在构造时已额外开启卡片层）。
    if (this.dof.enabled) {
      const savedMask = this.camera.layers.mask;
      const prevOverride = this.scene.overrideMaterial;
      this.scene.overrideMaterial = this.maskMaterial;
      this.camera.layers.set(PHOTO_LAYER);
      this.renderer.setRenderTarget(this.maskTarget);
      this.renderer.clear();
      this.renderer.render(this.scene, this.camera);
      this.camera.layers.mask = savedMask;
      this.scene.overrideMaterial = prevOverride;
    }

    this.dof.render(
      this.renderer,
      this.sceneTarget.texture,
      this.depthTexture,
      this.maskTarget.texture,
      this.compositeTarget,
    );
    this.renderer.setRenderTarget(null);
    this.composer.render(elapsed);
  }

  /** 重新渲染一帧并立即导出 PNG（WebGL 的绘制缓冲只在同一任务内有效） */
  capture(type = 'image/png'): string {
    this.render();
    return this.renderer.domElement.toDataURL(type);
  }

  dispose(): void {
    this.composer.dispose();
    this.bloomPass.dispose();
    this.texturePass.dispose();
    this.outputPass.dispose();
    this.dof.dispose();
    this.sceneTarget.dispose();
    this.compositeTarget.dispose();
    this.maskTarget.dispose();
    this.maskMaterial.dispose();
    this.depthTexture.dispose();
    this.renderer.dispose();
  }
}
