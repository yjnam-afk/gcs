"""
실측 점군(LAS/LAZ) → 3D Tiles 1.1 (glTF POINTS, 실측 RGB).

  python -I scripts/pointcloud_to_tiles.py <입력 zip 또는 laz 들> --out <출력 폴더> --src-epsg 32652 --geoid-shift 자동|<m>

- 높이: 점군 Z 는 타원체고. 트윈 지형(사내 DEM)은 해발고를 그대로 타원체고로 쓰므로,
  지면 점과 DEM 의 차이(지오이드고)만큼 내려 지형과 맞춘다 (--geoid-shift auto 면 /twin/height 로 잰다).
- 타일: 64 m 잎 칸에 실측점을 나눠 담고(복셀 0.05 m 로 중복 제거), 위 단계는 자식에서 고르게 뽑는다.
- 지어내는 값 없음: 위치·색 모두 측량값.
"""
import argparse
import json
import math
import os
import struct
import sys
import urllib.request
import zipfile

import laspy
import numpy as np
from pyproj import Transformer

LEAF = 64.0          # 잎 칸 크기 (m)
LEAF_VOXEL = 0.08    # 잎 중복 제거 격자 (m)
PARENT_MAX = 400_000 # 위 단계 타일 최대 점 수

A = 6378137.0
E2 = 6.69437999014e-3


def ecef(lon, lat, h):
    lon, lat = np.radians(lon), np.radians(lat)
    n = A / np.sqrt(1 - E2 * np.sin(lat) ** 2)
    return np.stack([(n + h) * np.cos(lat) * np.cos(lon), (n + h) * np.cos(lat) * np.sin(lon), (n * (1 - E2) + h) * np.sin(lat)], -1)


def enu_frame(lon0, lat0, h0):
    o = ecef(np.array([lon0]), np.array([lat0]), np.array([h0]))[0]
    lo, la = math.radians(lon0), math.radians(lat0)
    e = np.array([-math.sin(lo), math.cos(lo), 0.0])
    n = np.array([-math.sin(la) * math.cos(lo), -math.sin(la) * math.sin(lo), math.cos(la)])
    u = np.array([math.cos(la) * math.cos(lo), math.cos(la) * math.sin(lo), math.sin(la)])
    return o, np.stack([e, n, u])  # 행: e, n, u


def laz_sources(paths, work):
    for p in paths:
        if p.lower().endswith('.zip'):
            z = zipfile.ZipFile(p)
            for name in z.namelist():
                if name.lower().endswith(('.laz', '.las')):
                    dst = os.path.join(work, os.path.basename(name))
                    if not os.path.exists(dst):
                        print('  풀기', name, flush=True)
                        z.extract(name, work)
                        os.replace(os.path.join(work, name), dst) if os.path.join(work, name) != dst else None
                    yield dst
        else:
            yield p


def glb_points(pos, rgb):
    """pos: (n,3) float32 y-up, rgb: (n,3) uint8 → GLB (POINTS, 조명 없음)"""
    n = len(pos)
    pb = pos.astype('<f4').tobytes()
    cb = np.concatenate([rgb, np.full((n, 1), 255, np.uint8)], 1).tobytes()  # VEC4 정렬 맞춤
    pad = lambda b: b + b'\0' * ((4 - len(b) % 4) % 4)
    bin_ = pad(pb) + pad(cb)
    gj = {
        'asset': {'version': '2.0', 'generator': 'gcs-twin pointcloud (survey RGB)'},
        'extensionsUsed': ['KHR_materials_unlit'],
        'scene': 0, 'scenes': [{'nodes': [0]}], 'nodes': [{'mesh': 0}],
        'meshes': [{'primitives': [{'attributes': {'POSITION': 0, 'COLOR_0': 1}, 'mode': 0, 'material': 0}]}],
        'materials': [{'pbrMetallicRoughness': {'baseColorFactor': [1, 1, 1, 1], 'metallicFactor': 0, 'roughnessFactor': 1}, 'extensions': {'KHR_materials_unlit': {}}}],
        'buffers': [{'byteLength': len(bin_)}],
        'bufferViews': [
            {'buffer': 0, 'byteOffset': 0, 'byteLength': len(pb), 'target': 34962},
            {'buffer': 0, 'byteOffset': len(pad(pb)), 'byteLength': len(cb), 'target': 34962},
        ],
        'accessors': [
            {'bufferView': 0, 'componentType': 5126, 'count': n, 'type': 'VEC3', 'min': pos.min(0).tolist(), 'max': pos.max(0).tolist()},
            {'bufferView': 1, 'componentType': 5121, 'normalized': True, 'count': n, 'type': 'VEC4'},
        ],
    }
    js = json.dumps(gj, separators=(',', ':')).encode()
    js += b' ' * ((4 - len(js) % 4) % 4)
    total = 12 + 8 + len(js) + 8 + len(bin_)
    return struct.pack('<III', 0x46546C67, 2, total) + struct.pack('<II', len(js), 0x4E4F534A) + js + struct.pack('<II', len(bin_), 0x004E4942) + bin_


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('inputs', nargs='+')
    ap.add_argument('--out', required=True)
    ap.add_argument('--src-epsg', type=int, default=32652)
    ap.add_argument('--geoid-shift', default='auto')
    ap.add_argument('--twin', default='http://localhost:5173')
    a = ap.parse_args()
    out = a.out
    work = os.path.join(out, '_work')
    os.makedirs(work, exist_ok=True)
    to_ll = Transformer.from_crs(a.src_epsg, 4326, always_xy=True)

    files = list(laz_sources(a.inputs, work))
    # 범위와 원점
    mins = np.array([np.inf] * 3); maxs = -mins.copy()
    for f in files:
        h = laspy.open(f).header
        mins = np.minimum(mins, h.mins); maxs = np.maximum(maxs, h.maxs)
    cx, cy = (mins[:2] + maxs[:2]) / 2
    lon0, lat0 = to_ll.transform(cx, cy)

    # 지오이드고: 원점 근처 가장 낮은 점들(지면) − DEM
    if a.geoid_shift == 'auto':
        dem = json.load(urllib.request.urlopen(f'{a.twin}/twin/height?lon={lon0}&lat={lat0}', timeout=60))['groundM']
        lows = []
        for f in files:
            for ch in laspy.open(f).chunk_iterator(2_000_000):
                m = (np.abs(ch.x - cx) < 30) & (np.abs(ch.y - cy) < 30)
                if m.any():
                    lows.append(np.asarray(ch.z[m]))
        z = np.concatenate(lows) if lows else None
        if z is None or len(z) < 1000:
            # 원점에 점이 없으면 전체 최저 5% 로
            zs = [np.asarray(ch.z) for f in files for ch in laspy.open(f).chunk_iterator(5_000_000)]
            z = np.concatenate(zs)
        ground = float(np.percentile(z, 5))
        shift = ground - dem
        print(f'  지면 점 {ground:.2f} m (타원체), DEM {dem:.2f} m → 지오이드 보정 {shift:.2f} m', flush=True)
    else:
        shift = float(a.geoid_shift)
    h0 = 0.0
    o, R = enu_frame(lon0, lat0, h0)

    # 1) 잎 칸으로 나눠 디스크에 쌓기 (ENU float32 + RGB8)
    buckets = {}
    total = 0
    for f in files:
        print('  읽기', os.path.basename(f), flush=True)
        for ch in laspy.open(f).chunk_iterator(3_000_000):
            lon, lat = to_ll.transform(np.asarray(ch.x), np.asarray(ch.y))
            p = ecef(lon, lat, np.asarray(ch.z) - shift) - o
            enu = (p @ R.T).astype(np.float32)
            rgb = np.stack([np.asarray(ch.red), np.asarray(ch.green), np.asarray(ch.blue)], 1)
            rgb = (rgb >> 8).astype(np.uint8) if rgb.max() > 255 else rgb.astype(np.uint8)
            ix = np.floor(enu[:, 0] / LEAF).astype(np.int32)
            iy = np.floor(enu[:, 1] / LEAF).astype(np.int32)
            key = (ix.astype(np.int64) + 50000) * 100000 + (iy + 50000)
            order = np.argsort(key, kind='stable')
            key, enu, rgb = key[order], enu[order], rgb[order]
            cuts = np.flatnonzero(np.diff(key)) + 1
            for s, e in zip(np.r_[0, cuts], np.r_[cuts, len(key)]):
                k = int(key[s])
                path = os.path.join(work, f'{k}.bin')
                with open(path, 'ab') as fh:
                    rec = np.empty(e - s, dtype=[('p', '<f4', 3), ('c', 'u1', 3)])
                    rec['p'] = enu[s:e]; rec['c'] = rgb[s:e]
                    fh.write(rec.tobytes())
                buckets[k] = buckets.get(k, 0) + (e - s)
            total += len(key)
            print(f'    {total:,} 점', flush=True)

    # 2) 잎 타일: 복셀 중복 제거 → glb
    tiles_dir = os.path.join(out, 'tiles')
    os.makedirs(tiles_dir, exist_ok=True)
    leaves = {}
    rng = np.random.default_rng(1)
    for k in sorted(buckets):
        rec = np.fromfile(os.path.join(work, f'{k}.bin'), dtype=[('p', '<f4', 3), ('c', 'u1', 3)])
        v = np.floor(rec['p'] / LEAF_VOXEL).astype(np.int64)
        _, first = np.unique(v[:, 0] * 73856093 ^ v[:, 1] * 19349663 ^ v[:, 2] * 83492791, return_index=True)
        rec = rec[first]
        ix, iy = k // 100000 - 50000, k % 100000 - 50000
        leaves[(int(ix), int(iy))] = rec
        os.remove(os.path.join(work, f'{k}.bin'))
    print(f'  잎 타일 {len(leaves)}개, 점 {sum(len(r) for r in leaves.values()):,} (중복 제거 후)', flush=True)

    def write(name, rec):
        p = rec['p']
        lo, hi = p.min(0), p.max(0)
        c = (lo + hi) / 2
        local = p - c
        yup = np.stack([local[:, 0], local[:, 2], -local[:, 1]], 1)
        with open(os.path.join(tiles_dir, name + '.glb'), 'wb') as fh:
            fh.write(glb_points(yup, rec['c']))
        half = np.maximum((hi - lo) / 2, 0.5)
        return c, half

    def node(level, ix, iy, size):
        """level 0 = 잎(64 m). 위로 갈수록 2배"""
        if level == 0:
            rec = leaves.get((ix, iy))
            if rec is None or not len(rec): return None, None
            c, half = write(f'L0_{ix}_{iy}', rec)
            return {'boundingVolume': {'box': [*c.tolist(), half[0], 0, 0, 0, half[1], 0, 0, 0, half[2]]}, 'geometricError': 0,
                    'content': {'uri': f'tiles/L0_{ix}_{iy}.glb'}}, rec
        kids, recs = [], []
        for dx in (0, 1):
            for dy in (0, 1):
                t, r = node(level - 1, ix * 2 + dx, iy * 2 + dy, size / 2)
                if t: kids.append(t); recs.append(r)
        if not kids: return None, None
        allr = np.concatenate(recs)
        pick = allr if len(allr) <= PARENT_MAX else allr[rng.choice(len(allr), PARENT_MAX, replace=False)]
        name = f'L{level}_{ix}_{iy}'
        c, half = write(name, pick)
        lo = np.min([np.array(k['boundingVolume']['box'][:3]) - np.array([k['boundingVolume']['box'][3], k['boundingVolume']['box'][7], k['boundingVolume']['box'][11]]) for k in kids], 0)
        hi = np.max([np.array(k['boundingVolume']['box'][:3]) + np.array([k['boundingVolume']['box'][3], k['boundingVolume']['box'][7], k['boundingVolume']['box'][11]]) for k in kids], 0)
        cc, hh = (lo + hi) / 2, (hi - lo) / 2
        spacing = math.sqrt((size * size) / max(len(pick), 1))
        return {'boundingVolume': {'box': [*cc.tolist(), hh[0], 0, 0, 0, hh[1], 0, 0, 0, hh[2]]}, 'geometricError': spacing * 4,
                'refine': 'REPLACE', 'content': {'uri': f'tiles/{name}.glb'}, 'children': kids}, pick

    xs = [k[0] for k in leaves]; ys = [k[1] for k in leaves]
    span = max(max(xs) - min(xs), max(ys) - min(ys)) + 1
    levels = max(1, math.ceil(math.log2(span)))
    roots = []
    step = 2 ** levels
    for bx in range(math.floor(min(xs) / step), math.floor(max(xs) / step) + 1):
        for by in range(math.floor(min(ys) / step), math.floor(max(ys) / step) + 1):
            t, _ = node(levels, bx, by, LEAF * step)
            if t: roots.append(t)
    root = roots[0] if len(roots) == 1 else {'boundingVolume': roots[0]['boundingVolume'], 'geometricError': 200, 'refine': 'REPLACE', 'children': roots}
    # ENU → ECEF (열 우선)
    T = np.eye(4); T[:3, :3] = R.T; T[:3, 3] = o
    root['transform'] = T.T.flatten().tolist()
    ts = {'asset': {'version': '1.1'}, 'geometricError': 400, 'root': root,
          'extras': {'source': 'company HD-road MMS point cloud (survey RGB)', 'origin': [lon0, lat0], 'geoidShiftM': shift}}
    json.dump(ts, open(os.path.join(out, 'tileset.json'), 'w'), separators=(',', ':'), default=float)
    print(f'  완료: {out}/tileset.json', flush=True)


if __name__ == '__main__':
    main()
