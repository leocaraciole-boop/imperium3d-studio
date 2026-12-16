#!/usr/bin/env python3
"""
Imperium 3D Studio — Fase 0
Converte a TEXTURA de um GLB gerado por IA em regiões de filamento para AMS.

GLB texturizado não é arquivo multicolor: a cor está numa imagem. Aqui cada
triângulo recebe a cor da textura, as cores são reduzidas a N filamentos
(k-means em espaço Lab ponderado por área), manchinhas isoladas são limpas
(filtro de maioria nos vizinhos, para reduzir trocas de cor e purga) e o
resultado é exportado em três formatos:

  <nome>_bambu.3mf    triângulos com atributo paint_color (pintura do Bambu Studio/Orca)
  <nome>_prusa.3mf    mesmo conteúdo com slic3rpe:mmu_segmentation (PrusaSlicer), usado
                      aqui para fatiar e estimar purga sem a interface gráfica
  <nome>_cores.obj    OBJ + MTL com uma cor por face (importador de cor de OBJ do Bambu Studio)

Uso:
  python3 multicor.py modelo.glb --altura-mm 150 --cores 4 --saida DIR [--giro-z 0]
"""
import argparse
import json
import os
import zipfile

import numpy as np
import trimesh
from PIL import Image
from scipy.cluster.vq import kmeans2

# Codificação de um triângulo inteiro pintado com o filamento n (TriangleSelector do
# PrusaSlicer/Bambu/Orca): estados 1 e 2 cabem em um nibble (n<<2); a partir de 3,
# nibble 0xC seguido de (n-3); a string é escrita com o nibble menos significativo à direita.
def codigo_pintura(n):
    if n <= 0:
        return ""
    if n < 3:
        return format(n << 2, "X")
    return format(n - 3, "X") + "C"


def srgb_para_lab(rgb):
    c = rgb / 255.0
    c = np.where(c > 0.04045, ((c + 0.055) / 1.055) ** 2.4, c / 12.92)
    M = np.array([[0.4124, 0.3576, 0.1805], [0.2126, 0.7152, 0.0722], [0.0193, 0.1192, 0.9505]])
    xyz = c @ M.T / np.array([0.95047, 1.0, 1.08883])
    f = np.where(xyz > 0.008856, np.cbrt(xyz), 7.787 * xyz + 16 / 116)
    return np.stack([116 * f[:, 1] - 16, 500 * (f[:, 0] - f[:, 1]), 200 * (f[:, 1] - f[:, 2])], axis=1)


def cores_por_face(mesh):
    vis = mesh.visual
    if not hasattr(vis, "uv") or vis.uv is None:
        raise SystemExit("GLB sem coordenadas UV: não há textura para converter.")
    mat = vis.material
    img = getattr(mat, "baseColorTexture", None) or getattr(mat, "image", None)
    if img is None:
        raise SystemExit("GLB sem textura de cor base.")
    tex = np.asarray(img.convert("RGB"))
    h, w = tex.shape[:2]
    uv = vis.uv[mesh.faces]                          # (F,3,2)
    pts = np.concatenate([uv, uv.mean(axis=1, keepdims=True)], axis=1)  # 3 vértices + centro
    x = np.clip((pts[..., 0] % 1.0) * (w - 1), 0, w - 1).astype(int)
    y = np.clip((1 - pts[..., 1] % 1.0) * (h - 1), 0, h - 1).astype(int)
    amostras = tex[y, x].astype(float)               # (F,4,3)
    return np.median(amostras, axis=1)               # mediana resiste a costuras


def filtro_maioria(mesh, rotulos, k, iteracoes=3):
    adj = mesh.face_adjacency
    for _ in range(iteracoes):
        votos = np.zeros((len(rotulos), k), dtype=np.int32)
        np.add.at(votos, (adj[:, 0], rotulos[adj[:, 1]]), 1)
        np.add.at(votos, (adj[:, 1], rotulos[adj[:, 0]]), 1)
        votos[np.arange(len(rotulos)), rotulos] += 1   # o próprio voto desempata
        novos = votos.argmax(axis=1)
        mud = int((novos != rotulos).sum())
        rotulos = novos
        if mud == 0:
            break
    return rotulos


def ordenar_por_area(rotulos, areas, k):
    a = np.bincount(rotulos, weights=areas, minlength=k)
    ordem = np.argsort(-a)                           # filamento 1 = cor de maior área
    mapa = np.empty(k, dtype=int); mapa[ordem] = np.arange(k)
    return mapa[rotulos], ordem


def xml_malha(m, atributo, codigos):
    v = "\n".join(f'<vertex x="{a:.4f}" y="{b:.4f}" z="{c:.4f}"/>' for a, b, c in m.vertices)
    linhas = []
    for (a, b, c), cod in zip(m.faces, codigos):
        extra = f' {atributo}="{cod}"' if cod else ""
        linhas.append(f'<triangle v1="{a}" v2="{b}" v3="{c}"{extra}/>')
    return v, "\n".join(linhas)


def escrever_3mf(caminho, m, codigos, ns_extra, atributo, extras):
    v, t = xml_malha(m, atributo, codigos)
    modelo = f'''<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"{ns_extra}>
<metadata name="Application">Imperium3DStudio-Fase0</metadata>
<resources><object id="1" type="model"><mesh><vertices>
{v}
</vertices><triangles>
{t}
</triangles></mesh></object></resources>
<build><item objectid="1"/></build>
</model>'''
    with zipfile.ZipFile(caminho, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/><Default Extension="config" ContentType="text/plain"/></Types>')
        z.writestr("_rels/.rels", '<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>')
        z.writestr("3D/3dmodel.model", modelo)
        for nome, conteudo in extras.items():
            z.writestr(nome, conteudo)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("glb")
    ap.add_argument("--altura-mm", type=float, required=True)
    ap.add_argument("--cores", type=int, default=4)
    ap.add_argument("--saida", required=True)
    ap.add_argument("--giro-z", type=float, default=0.0, help="giro em graus para a frente olhar para −Y")
    a = ap.parse_args()
    os.makedirs(a.saida, exist_ok=True)
    nome = os.path.splitext(os.path.basename(a.glb))[0]

    cena = trimesh.load(a.glb, process=False)
    malhas = list(cena.geometry.values()) if hasattr(cena, "geometry") else [cena]
    if len(malhas) != 1:
        raise SystemExit(f"Esperava 1 malha no GLB, achei {len(malhas)}.")
    tex_mesh = malhas[0]
    rgb = cores_por_face(tex_mesh)

    # geometria sem UV, mesma ordem de faces; une costuras
    m = trimesh.Trimesh(np.asarray(tex_mesh.vertices), np.asarray(tex_mesh.faces), process=False)
    m.merge_vertices()
    ok = m.nondegenerate_faces()
    m.update_faces(ok); rgb = rgb[ok]
    uniq = np.zeros(len(m.faces), bool); uniq[m.unique_faces()] = True
    m.update_faces(uniq); rgb = rgb[uniq]
    m.remove_unreferenced_vertices()
    if not m.is_volume:
        raise SystemExit("Malha não é sólida após unir costuras; rodar mesh_check.py antes.")

    # Y-up -> Z-up, giro, escala, apoio na mesa
    m.apply_transform(trimesh.transformations.rotation_matrix(np.pi / 2, [1, 0, 0]))
    if a.giro_z:
        m.apply_transform(trimesh.transformations.rotation_matrix(np.radians(a.giro_z), [0, 0, 1]))
    m.apply_scale(a.altura_mm / m.extents[2])
    b = m.bounds
    m.apply_translation([-(b[0][0] + b[1][0]) / 2, -(b[0][1] + b[1][1]) / 2, -b[0][2]])

    # quantização em N filamentos (k-means em Lab, ponderado por área via amostragem)
    lab = srgb_para_lab(rgb)
    areas = m.area_faces
    rng = np.random.default_rng(0)
    idx = rng.choice(len(lab), size=min(200_000, len(lab)), replace=False, p=areas / areas.sum())
    centros, _ = kmeans2(lab[idx], a.cores, minit="++", seed=0, iter=30)
    rotulos = np.argmin(((lab[:, None, :] - centros[None]) ** 2).sum(-1), axis=1)
    antes = rotulos.copy()
    rotulos = filtro_maioria(m, rotulos, a.cores)
    alteradas = int((antes != rotulos).sum())
    rotulos, ordem = ordenar_por_area(rotulos, areas, a.cores)
    # cor de cada filamento = mediana RGB das faces atribuídas
    paleta = [np.median(rgb[rotulos == i], axis=0).astype(int) for i in range(a.cores)]
    hexes = ["#%02X%02X%02X" % tuple(p) for p in paleta]
    area_pct = [round(float(areas[rotulos == i].sum() / areas.sum() * 100), 1) for i in range(a.cores)]

    # filamento 1 é o padrão do objeto: só pinta faces de 2..N
    cods = [codigo_pintura(int(r) + 1) if r > 0 else "" for r in rotulos]
    # Bambu/Orca
    proj = json.dumps({"filament_colour": hexes, "filament_type": ["PLA"] * a.cores}, indent=1)
    escrever_3mf(os.path.join(a.saida, f"{nome}_bambu.3mf"), m, cods, "", "paint_color",
                 {"Metadata/project_settings.config": proj})
    # PrusaSlicer
    escrever_3mf(os.path.join(a.saida, f"{nome}_prusa.3mf"), m, cods,
                 ' xmlns:slic3rpe="http://schemas.slic3r.org/3mf/2017/06"', "slic3rpe:mmu_segmentation",
                 {"Metadata/Slic3r_PE.config": "; extruder_colour = " + ";".join(hexes) + "\n"})
    # OBJ + MTL
    with open(os.path.join(a.saida, f"{nome}_cores.mtl"), "w") as f:
        for i, p in enumerate(paleta):
            f.write(f"newmtl filamento{i + 1}\nKd {p[0] / 255:.4f} {p[1] / 255:.4f} {p[2] / 255:.4f}\n\n")
    with open(os.path.join(a.saida, f"{nome}_cores.obj"), "w") as f:
        f.write(f"mtllib {nome}_cores.mtl\n")
        f.write("".join(f"v {x:.4f} {y:.4f} {z:.4f}\n" for x, y, z in m.vertices))
        for i in range(a.cores):
            f.write(f"usemtl filamento{i + 1}\n")
            f.write("".join(f"f {p + 1} {q + 1} {r + 1}\n" for p, q, r in m.faces[rotulos == i]))
    np.save(os.path.join(a.saida, f"{nome}_rotulos.npy"), rotulos)
    m.export(os.path.join(a.saida, f"{nome}_geometria.stl"))

    rel = {
        "arquivo": os.path.basename(a.glb), "filamentos": a.cores, "paleta_hex": hexes, "area_pct": area_pct,
        "faces": int(len(m.faces)), "faces_alteradas_pelo_filtro": alteradas,
        "dimensoes_mm": [round(float(x), 2) for x in m.extents],
        "observacao": "Cores aproximadas da textura. Ajustar para os filamentos reais do AMS no fatiador.",
    }
    with open(os.path.join(a.saida, f"{nome}_multicor.json"), "w", encoding="utf-8") as f:
        json.dump(rel, f, ensure_ascii=False, indent=2)
    print(json.dumps(rel, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
