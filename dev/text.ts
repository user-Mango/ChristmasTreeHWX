// 粒子文字预览：?reveal=0..1 固定揭示进度（默认 1），?text=... 更换文字
import '@fontsource/playfair-display/900.css';
import { createHarness } from './kit';
import { ParticleText } from '../src/text/ParticleText';

const h = createHarness({ title: 'particle text' });
const text = new ParticleText(h.camera, h.quality, { position: [0, 7.6, 0] });
h.add(text.object3D);

const reveal = h.params.get('reveal');
text.setReveal(reveal === null ? 1 : Number(reveal));
if (reveal !== null) {
  // 固定进度：直接吸附，方便截图
  const uniform = (text as unknown as { material: { uniforms: { uReveal: { value: number } } } }).material;
  h.onTick(() => {
    uniform.uniforms.uReveal.value = Number(reveal);
  });
}

void text.build(h.params.get('text') ?? 'Merry Christmas');
h.onTick((dt, t) => text.update(dt, t));
