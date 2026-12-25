import { describe, expect, it } from 'vitest';
import {
  captionFromPhotoName,
  isPhotoName,
  photoUrl,
  sanitizePhotoName,
  uniquePhotoName,
} from '../../src/photos/photoLibrary';

describe('本地照片库的文件名处理', () => {
  it('只保留最后一段路径，挡住 ../ 与 Windows 反斜杠', () => {
    expect(sanitizePhotoName('../../etc/passwd.png')).toBe('passwd.png');
    expect(sanitizePhotoName('C:\\Users\\me\\photo.JPG')).toBe('photo.jpg');
  });

  it('去掉首尾的点与空白，扩展名统一小写', () => {
    expect(sanitizePhotoName('  .My Photo.PNG  ')).toBe('My Photo.png');
    expect(sanitizePhotoName('假期 12.jpeg')).toBe('假期 12.jpeg');
  });

  it('非图片一律拒绝', () => {
    expect(sanitizePhotoName('virus.exe')).toBe('');
    expect(sanitizePhotoName('readme.txt')).toBe('');
    expect(sanitizePhotoName('no-extension')).toBe('');
    expect(sanitizePhotoName('.png')).toBe('');
  });

  it('去掉控制字符并限制长度', () => {
    expect(sanitizePhotoName('a\u0000b.png')).toBe('ab.png');
    expect(sanitizePhotoName(`${'x'.repeat(200)}.webp`)).toHaveLength(80 + 5);
  });

  it('扩展名判断与清理后的结果一致', () => {
    for (const name of ['a.png', 'b.JPG', 'c.jpeg', 'd.webp', 'e.gif', 'f.bmp', 'g.avif']) {
      expect(isPhotoName(name)).toBe(true);
    }
    expect(isPhotoName('a.txt')).toBe(false);
    expect(isPhotoName('noext')).toBe(false);
  });

  it('重名追加 -2、-3，不覆盖原文件', () => {
    const taken = new Set(['pic.png', 'pic-2.png']);
    expect(uniquePhotoName(taken, 'pic.png')).toBe('pic-3.png');
    expect(uniquePhotoName(taken, 'other.png')).toBe('other.png');
  });

  it('URL 用相对路径并对中文、空格安全编码', () => {
    expect(photoUrl('My Photo.png')).toBe('/user-photos/My%20Photo.png');
    expect(photoUrl('假期.png')).toBe('/user-photos/%E5%81%87%E6%9C%9F.png');
  });

  it('卡片标题从文件名提取，去掉噪声', () => {
    expect(captionFromPhotoName('2024-12-25 圣诞.png')).toBe('2024-12-25 圣诞');
    expect(captionFromPhotoName('  .photo.JPG')).toBe('photo');
  });
});
