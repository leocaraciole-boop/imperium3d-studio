#!/usr/bin/env python3
"""Renderiza a geometria (sem cor, como sai da impressora em 1 filamento) de várias
malhas STL lado a lado, em 3 vistas: frente, lateral e costas.
Uso: python3 render_malha.py saida.png nome:arquivo.stl[:giro_da_frente_em_graus] ...
(GLB convertido para Z-up olha para −Y: giro padrão 180)
"""
import sys

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import trimesh
from matplotlib.collections import PolyCollection

sys.path.insert(0, __file__.rsplit("/", 1)[0])
from mesh_check import simplificar  # noqa: E402


def vista(ax, m, azim_deg):
    a = np.radians(azim_deg)
    # câmera ortográfica girando em torno de Z
    R = np.array([[np.cos(a), np.sin(a), 0], [0, 0, 1], [np.sin(a), -np.cos(a), 0]])
    v = m.vertices @ R.T                 # x tela, y tela (altura), z profundidade (para a câmera)
    n = m.face_normals @ R.T
    vis = n[:, 2] < 0                    # faces voltadas para a câmera
    f = m.faces[vis]
    luz = np.array([0.3, 0.5, -0.8]); luz /= np.linalg.norm(luz)
    sh = np.clip(n[vis] @ luz, 0, 1) * 0.75 + 0.2
    prof = v[f][:, :, 2].mean(axis=1)
    ordem = np.argsort(-prof)            # pinta do fundo para a frente
    polys = v[f][ordem][:, :, :2]
    cores = np.repeat(sh[ordem][:, None], 3, axis=1) * np.array([0.85, 0.82, 0.78])
    ax.add_collection(PolyCollection(polys, facecolors=cores, edgecolors="none"))
    ax.set_xlim(v[:, 0].min() - 5, v[:, 0].max() + 5)
    ax.set_ylim(v[:, 1].min() - 5, v[:, 1].max() + 5)
    ax.set_aspect("equal"); ax.axis("off")


def main():
    saida, itens = sys.argv[1], [(x.split(":") + ["180"])[:3] for x in sys.argv[2:]]
    vistas = [("frente", 0), ("lateral", 90), ("costas", 180)]
    fig, axs = plt.subplots(len(vistas), len(itens), figsize=(3.2 * len(itens), 4.2 * len(vistas)))
    axs = np.atleast_2d(axs)
    for j, (nome, arq, off) in enumerate(itens):
        m = trimesh.load(arq, force="mesh")
        if len(m.faces) > 60_000:
            m = simplificar(m, 60_000)
        for i, (rot, az) in enumerate(vistas):
            vista(axs[i, j], m, az + float(off))
            if i == 0:
                axs[i, j].set_title(nome, fontsize=13)
        axs[0, j].text(0.5, -0.02, "", transform=axs[0, j].transAxes)
    for i, (rot, _) in enumerate(vistas):
        axs[i, 0].text(-0.08, 0.5, rot, transform=axs[i, 0].transAxes, rotation=90, va="center", fontsize=12)
    plt.tight_layout()
    plt.savefig(saida, dpi=110, facecolor="white")


if __name__ == "__main__":
    main()
