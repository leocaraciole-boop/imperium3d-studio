#!/usr/bin/env python3
"""
Gera malhas sintéticas que imitam os problemas típicos de um modelo vindo de IA,
para testar o pipeline sem gastar créditos de geração:

1. boneco_ia.glb  — figura (base, corpo, cabeça, braços) feita de partes sobrepostas,
   com buracos na malha e eixo Y para cima (como sai de Meshy/Tripo/Hunyuan).
2. suporte_funcional.stl — peça funcional com medidas exatas (60×20×5 mm, 2 furos Ø5,2 mm).
3. parede_fina.stl — tubo com parede de 0,3 mm, para disparar o alerta de espessura.
"""
import os
import sys

import manifold3d as mf
import numpy as np
import trimesh

out = sys.argv[1] if len(sys.argv) > 1 else "modelos_teste"
os.makedirs(out, exist_ok=True)

# 1) boneco "de IA": partes sobrepostas (autointerseção) + buracos + Y-up
partes = [
    trimesh.creation.cylinder(radius=0.45, height=0.12, sections=64),                       # base
    trimesh.creation.capsule(radius=0.22, height=0.55, count=[32, 32]),                     # corpo
    trimesh.creation.icosphere(subdivisions=4, radius=0.2),                                 # cabeça
    trimesh.creation.capsule(radius=0.06, height=0.4, count=[16, 16]),                      # braço E
    trimesh.creation.capsule(radius=0.06, height=0.4, count=[16, 16]),                      # braço D
]
partes[1].apply_translation([0, 0, 0.06 + 0.22 + 0.275])
partes[2].apply_translation([0, 0, 0.06 + 0.55 + 0.44 + 0.12])
for i, x in ((3, -0.27), (4, 0.27)):
    partes[i].apply_transform(trimesh.transformations.rotation_matrix(np.radians(25 * np.sign(x)), [0, 1, 0]))
    partes[i].apply_translation([x, 0, 0.62])
boneco = trimesh.util.concatenate(partes)
# abre buracos: remove algumas faces da cabeça e do corpo
rng = np.random.default_rng(7)
mask = np.ones(len(boneco.faces), dtype=bool)
mask[rng.choice(len(boneco.faces), 40, replace=False)] = False
boneco.update_faces(mask)
boneco.apply_transform(trimesh.transformations.rotation_matrix(-np.pi / 2, [1, 0, 0]))  # Z-up -> Y-up
boneco.export(os.path.join(out, "boneco_ia.glb"))

# 2) suporte funcional com medidas reais (CSG exato)
placa = mf.Manifold.cube([60, 20, 5], center=True)
furo = mf.Manifold.cylinder(height=10, radius_low=2.6, quality=96, center=True)
peca = placa - furo.translate([-20, 0, 0]) - furo.translate([20, 0, 0])
mm = peca.to_mesh()
trimesh.Trimesh(mm.vert_properties[:, :3], mm.tri_verts).export(os.path.join(out, "suporte_funcional.stl"))

# 3) tubo com parede de 0,3 mm
ext = mf.Manifold.cylinder(height=30, radius_low=10, quality=128)
inn = mf.Manifold.cylinder(height=32, radius_low=9.7, quality=128).translate([0, 0, -1])
tm = (ext - inn).to_mesh()
trimesh.Trimesh(tm.vert_properties[:, :3], tm.tri_verts).export(os.path.join(out, "parede_fina.stl"))

print("ok:", sorted(os.listdir(out)))
