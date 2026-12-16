#!/usr/bin/env python3
"""Prévia das regiões de filamento (saída do multicor.py) em 4 vistas.
Uso: python3 render_cores.py DIR_MULTICOR NOME saida.png
"""
import json
import sys

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import trimesh


def vista(ax, m, cores_face, azim_deg, px_mm=0.22):
    """Rasterização por splat dos centróides com z-buffer: leve em memória e
    sem buracos para malhas densas (faces menores que o pixel)."""
    a = np.radians(azim_deg)
    R = np.array([[np.cos(a), np.sin(a), 0], [0, 0, 1], [np.sin(a), -np.cos(a), 0]])
    c = m.triangles_center @ R.T
    n = m.face_normals @ R.T
    vis = n[:, 2] < 0
    c, n, cor = c[vis], n[vis], cores_face[vis]
    luz = np.array([0.3, 0.5, -0.8]); luz /= np.linalg.norm(luz)
    cor = np.clip(cor * (np.clip(n @ luz, 0, 1) * 0.6 + 0.4)[:, None], 0, 1)
    x0, y0 = c[:, 0].min(), c[:, 1].min()
    W = int((c[:, 0].max() - x0) / px_mm) + 2; H = int((c[:, 1].max() - y0) / px_mm) + 2
    ix = ((c[:, 0] - x0) / px_mm).astype(int); iy = ((c[:, 1] - y0) / px_mm).astype(int)
    img = np.ones((H, W, 3)); zbuf = np.full((H, W), np.inf)
    ordem = np.argsort(-c[:, 2])          # do mais distante ao mais próximo
    for dx in (0, 1):                     # engorda 1 px para fechar frestas
        for dy in (0, 1):
            xx = np.clip(ix[ordem] + dx, 0, W - 1); yy = np.clip(iy[ordem] + dy, 0, H - 1)
            img[yy, xx] = cor[ordem]
    ax.imshow(img[::-1]); ax.axis("off")


def main():
    d, nome, saida = sys.argv[1:4]
    m = trimesh.load(f"{d}/{nome}_geometria.stl", process=False)
    rot = np.load(f"{d}/{nome}_rotulos.npy")
    info = json.load(open(f"{d}/{nome}_multicor.json"))
    pal = np.array([[int(h[i:i + 2], 16) / 255 for i in (1, 3, 5)] for h in info["paleta_hex"]])
    cf = pal[rot]
    fig, axs = plt.subplots(1, 4, figsize=(14, 5.2))
    for ax, (t, az) in zip(axs, [("frente", 0), ("lateral", 90), ("costas", 180), ("outra lateral", 270)]):
        vista(ax, m, cf, az); ax.set_title(t)
    leg = "   ".join(f"F{i + 1} {h} ({p}%)" for i, (h, p) in enumerate(zip(info["paleta_hex"], info["area_pct"])))
    fig.suptitle(f"{nome}: {info['filamentos']} filamentos — {leg}", fontsize=11)
    plt.tight_layout(); plt.savefig(saida, dpi=110, facecolor="white")


if __name__ == "__main__":
    main()
