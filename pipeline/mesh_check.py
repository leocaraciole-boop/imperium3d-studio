#!/usr/bin/env python3
"""
Imperium 3D Studio — Fase 0
Inspeção, reparo, escala e exportação de malhas para impressão FDM.

Uso:
  python3 mesh_check.py ENTRADA.(glb|obj|stl|ply) --altura-mm 150 --saida DIR [--y-up] [--bico-mm 0.4]

Gera em DIR: <nome>.stl, <nome>.3mf, <nome>_relatorio.json
Nada aqui é "garantia de imprimibilidade": é uma checagem automatizada que
precisa ser confirmada no fatiador e, no fim, numa impressão física.
"""
import argparse
import json
import os
import sys

import numpy as np
import trimesh


def carregar(caminho, y_up):
    m = trimesh.load(caminho, force="mesh", process=False)
    if not isinstance(m, trimesh.Trimesh) or len(m.faces) == 0:
        raise SystemExit(f"Não foi possível ler uma malha triangular de {caminho}")
    # Descarta textura/UV: as costuras de UV duplicam vértices e fazem a malha
    # parecer "aberta". A cor é tratada em outra etapa (3MF multicolor).
    m = trimesh.Trimesh(vertices=np.asarray(m.vertices), faces=np.asarray(m.faces), process=False)
    if y_up:
        # GLB/glTF usam Y para cima; fatiadores usam Z para cima.
        m.apply_transform(trimesh.transformations.rotation_matrix(np.pi / 2, [1, 0, 0]))
    return m


def diagnostico(m):
    comps = m.split(only_watertight=False)
    return {
        "faces": int(len(m.faces)),
        "vertices": int(len(m.vertices)),
        "fechada_watertight": bool(m.is_watertight),
        "orientacao_consistente": bool(m.is_winding_consistent),
        "volume_valido": bool(m.is_volume),
        "componentes": int(len(comps)),
        "arestas_abertas": int(len(trimesh.grouping.group_rows(m.edges_sorted, require_count=1))),
        "dimensoes_mm": [round(float(x), 2) for x in m.extents],
        "volume_mm3": round(float(m.volume), 1) if m.is_volume else None,
    }


def reparar(m, log):
    m = m.copy()
    m.merge_vertices()
    m.update_faces(m.nondegenerate_faces())
    m.update_faces(m.unique_faces())
    m.remove_unreferenced_vertices()
    trimesh.repair.fix_normals(m)
    trimesh.repair.fill_holes(m)
    log.append("limpeza básica: vértices duplicados, faces degeneradas, normais, buracos simples")

    if m.is_volume and m.body_count == 1:
        log.append("malha já fechada e em peça única: sem alteração geométrica")
        return m, "limpeza"

    if m.is_volume:
        # Mesmo fechada, pode haver autointerseção entre partes sobrepostas
        # (comum em malhas de IA). A união via manifold3d resolve isso.
        try:
            m = uniao_manifold(m)
            log.append("união booleana das partes (manifold3d) para eliminar autointerseções")
        except Exception as e:  # noqa: BLE001
            log.append(f"união manifold3d falhou ({e}); mantida malha limpa")
        return m, "limpeza+uniao"

    # Fallback: reconstrução volumétrica. Garante malha fechada, mas suaviza
    # detalhes menores que o voxel — por isso é registrado no relatório.
    if len(m.faces) > 300_000:
        m = simplificar(m, 300_000)
        log.append("simplificada para 300 mil faces antes da reconstrução (memória)")
    pitch = max(m.extents) / 300.0
    vox = m.voxelized(pitch).fill()
    m2 = vox.marching_cubes
    m2.apply_transform(vox.transform)
    trimesh.repair.fix_normals(m2)
    log.append(f"malha não fechava: reconstrução por voxel (passo {pitch:.3f} mm) — detalhes menores que isso se perdem")
    return m2, "voxel"


def simplificar(m, alvo):
    import fast_simplification as fs
    v, f = fs.simplify(np.asarray(m.vertices, dtype=np.float32), np.asarray(m.faces, dtype=np.int64),
                       target_reduction=1 - alvo / len(m.faces))
    out = trimesh.Trimesh(vertices=v, faces=f, process=True)
    trimesh.repair.fix_normals(out)
    return out


def uniao_manifold(m):
    import manifold3d as mf

    partes = [p for p in m.split(only_watertight=True)] or [m]
    total = None
    for p in partes:
        mesh = mf.Mesh(vert_properties=np.asarray(p.vertices, dtype=np.float32),
                       tri_verts=np.asarray(p.faces, dtype=np.uint32))
        man = mf.Manifold(mesh)
        total = man if total is None else total + man
    out = total.to_mesh()
    return trimesh.Trimesh(vertices=out.vert_properties[:, :3], faces=out.tri_verts, process=True)


def escalar(m, altura_mm):
    altura_atual = float(m.extents[2])
    fator = altura_mm / altura_atual
    m.apply_scale(fator)
    # apoiar na mesa (z=0) e centralizar em XY
    b = m.bounds
    m.apply_translation([-(b[0][0] + b[1][0]) / 2, -(b[0][1] + b[1][1]) / 2, -b[0][2]])
    return fator


def espessura(m, n=3000, limite_mm=0.8):
    """Estimativa de espessura local: de pontos amostrados, lança um raio para
    dentro (−normal) e mede a distância até a parede oposta."""
    # Ray casting sem Embree consome muita memória: mede numa cópia de até
    # 100 mil faces (diferença < 0,1 mm numa peça de 15 cm) e em lotes.
    if len(m.faces) > 100_000:
        m = simplificar(m, 100_000)
    pts, idx = trimesh.sample.sample_surface(m, n, seed=42)
    normais = m.face_normals[idx]
    origens = pts - normais * 1e-3
    dist = []
    for i in range(0, n, 250):
        o, dn = origens[i:i + 250], -normais[i:i + 250]
        locs, ray_idx, _ = m.ray.intersects_location(o, dn, multiple_hits=False)
        if len(ray_idx):
            dist.append(np.linalg.norm(locs - o[ray_idx], axis=1))
    if not dist:
        return {"amostras": 0}
    d = np.concatenate(dist)
    return {
        "amostras": int(len(d)),
        "min_mm": round(float(d.min()), 3),
        "p05_mm": round(float(np.percentile(d, 5)), 3),
        "mediana_mm": round(float(np.median(d)), 3),
        "limite_mm": limite_mm,
        "pct_abaixo_limite": round(float((d < limite_mm).mean() * 100), 2),
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("entrada")
    ap.add_argument("--altura-mm", type=float, required=True)
    ap.add_argument("--saida", required=True)
    ap.add_argument("--y-up", action="store_true", help="modelo vem de GLB/glTF (Y para cima)")
    ap.add_argument("--bico-mm", type=float, default=0.4)
    ap.add_argument("--max-faces", type=int, default=400_000,
                    help="simplifica malhas maiores (mais que isso não aparece em FDM de 0,4 mm)")
    a = ap.parse_args()

    os.makedirs(a.saida, exist_ok=True)
    nome = os.path.splitext(os.path.basename(a.entrada))[0]
    log = []

    m = carregar(a.entrada, a.y_up or a.entrada.lower().endswith((".glb", ".gltf")))
    antes = diagnostico(m)
    m, metodo = reparar(m, log)
    if len(m.faces) > a.max_faces:
        s2 = simplificar(m, a.max_faces)
        if s2.is_volume:
            log.append(f"simplificada de {len(m.faces)} para {len(s2.faces)} faces")
            m = s2
        else:
            log.append("simplificação quebraria a malha: mantida a resolução original")
    fator = escalar(m, a.altura_mm)
    depois = diagnostico(m)
    esp = espessura(m, limite_mm=2 * a.bico_mm)

    alertas = []
    if not depois["volume_valido"]:
        alertas.append("Malha ainda não é um sólido válido: NÃO enviar para impressão.")
    if depois["componentes"] > 1:
        alertas.append(f"{depois['componentes']} peças soltas: verificar se são intencionais.")
    if esp.get("pct_abaixo_limite", 0) > 1:
        alertas.append(f"{esp['pct_abaixo_limite']}% da superfície com parede < {esp['limite_mm']} mm (2× bico): risco de falha ou peça frágil.")
    if metodo == "voxel":
        alertas.append("Reparo volumétrico aplicado: conferir detalhes finos (rosto, dedos, textos).")

    stl = os.path.join(a.saida, f"{nome}.stl")
    m.export(stl)
    tmf = os.path.join(a.saida, f"{nome}.3mf")
    try:
        m.export(tmf)
    except Exception as e:  # noqa: BLE001
        tmf = None
        alertas.append(f"Exportação 3MF falhou: {e}")

    rel = {
        "arquivo": os.path.basename(a.entrada),
        "antes": antes,
        "reparo": {"metodo": metodo, "passos": log},
        "escala": {"altura_alvo_mm": a.altura_mm, "fator": round(fator, 5)},
        "depois": depois,
        "espessura": esp,
        "alertas": alertas,
        "saidas": {"stl": os.path.basename(stl), "3mf": os.path.basename(tmf) if tmf else None},
        "observacao": "STL não guarda cor. Checagem automática não substitui o fatiador nem a impressão de teste.",
    }
    with open(os.path.join(a.saida, f"{nome}_relatorio.json"), "w", encoding="utf-8") as f:
        json.dump(rel, f, ensure_ascii=False, indent=2)
    print(json.dumps(rel, ensure_ascii=False, indent=2))
    return 0 if depois["volume_valido"] else 2


if __name__ == "__main__":
    sys.exit(main())
