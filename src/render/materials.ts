/**
 * 재질 표: 생성기의 재질 이름 → 색·거칠기·텍스처.
 * 텍스처는 public/textures 의 CC0 자료(Poly Haven)이고, 출처는 README 에 적는다.
 */
import type { MaterialId, Rgb } from '../procgen/types';

export interface MaterialDef {
  color: Rgb;
  alpha?: number;
  metallic: number;
  roughness: number;
  /** public/textures 안의 이름 (뒤에 _diff_1k.jpg / _nor_gl_1k.jpg 가 붙는다) */
  texture?: string;
  /** 텍스처 한 장이 덮는 실제 크기 m */
  textureSizeM?: number;
  doubleSided?: boolean;
}

export const MATERIALS: Record<MaterialId, MaterialDef> = {
  wall: { color: [0.86, 0.85, 0.82], metallic: 0, roughness: 0.92, texture: 'painted_plaster_wall', textureSizeM: 2.0 },
  sideWall: { color: [0.86, 0.85, 0.82], metallic: 0, roughness: 0.92, texture: 'painted_plaster_wall', textureSizeM: 2.0 },
  accent: { color: [0.3, 0.36, 0.44], metallic: 0, roughness: 0.9, texture: 'painted_plaster_wall', textureSizeM: 2.0 },
  glass: { color: [0.17, 0.25, 0.33], metallic: 0.35, roughness: 0.12 },
  frame: { color: [0.8, 0.8, 0.78], metallic: 0.1, roughness: 0.6 },
  balconySlab: { color: [0.8, 0.8, 0.78], metallic: 0, roughness: 0.95, texture: 'concrete_wall_008', textureSizeM: 2.7 },
  railing: { color: [0.16, 0.17, 0.18], metallic: 0.7, roughness: 0.45, doubleSided: true },
  railingGlass: { color: [0.45, 0.62, 0.68], alpha: 0.32, metallic: 0.2, roughness: 0.1, doubleSided: true },
  roof: { color: [0.36, 0.56, 0.42], metallic: 0, roughness: 0.95, texture: 'gravel_concrete_03', textureSizeM: 2.1 },
  roofEquipment: { color: [0.86, 0.8, 0.5], metallic: 0, roughness: 0.7 },
  plinth: { color: [0.5, 0.5, 0.49], metallic: 0, roughness: 0.95, texture: 'concrete_wall_008', textureSizeM: 2.7 },
};

const TEXTURE_BASE = `${import.meta.env.BASE_URL}textures/`;
/** 밝기를 맞춘 뒤의 평균 밝기. 페인트 색(color)을 곱해도 어두워지지 않게 한다 */
const DETAIL_MEAN = 0.9;
const detailCache = new Map<string, Promise<string | null>>();

export function normalMapUrl(texture: string): string {
  return new URL(`${TEXTURE_BASE}${texture}_nor_gl_1k.jpg`, window.location.href).href;
}

/**
 * 색 텍스처를 "무늬만 남긴 것"으로 바꾼 주소를 돌려준다.
 * 원본은 회색 콘크리트 사진이라 그대로 곱하면 벽이 어두워진다 → 평균 밝기를 올려 얼룩·결만 남기고,
 * 실제 벽 색은 재질의 color 로 정한다. 실패하면 null (텍스처 없이 색만 쓴다).
 */
export function detailTextureUrl(texture: string): Promise<string | null> {
  let cached = detailCache.get(texture);
  if (!cached) {
    cached = (async () => {
      try {
        const res = await fetch(`${TEXTURE_BASE}${texture}_diff_1k.jpg`);
        if (!res.ok) return null;
        const bitmap = await createImageBitmap(await res.blob());
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const g = canvas.getContext('2d', { willReadFrequently: true });
        if (!g) return null;
        g.drawImage(bitmap, 0, 0);
        const img = g.getImageData(0, 0, canvas.width, canvas.height);
        const d = img.data;
        let sum = 0;
        for (let i = 0; i < d.length; i += 4) sum += d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11;
        const mean = sum / (d.length / 4) / 255;
        const k = DETAIL_MEAN / Math.max(mean, 0.05);
        for (let i = 0; i < d.length; i += 4) {
          // 색 치우침은 버리고 밝기 무늬만 남긴다
          const l = Math.min(255, (d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11) * k);
          d[i] = l;
          d[i + 1] = l;
          d[i + 2] = l;
        }
        g.putImageData(img, 0, 0);
        const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
        return blob ? URL.createObjectURL(blob) : null;
      } catch {
        return null;
      }
    })();
    detailCache.set(texture, cached);
  }
  return cached;
}
