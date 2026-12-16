#!/usr/bin/env python3
"""
Imperium 3D Studio — Fase 0
Fatiamento headless e extração de tempo e gramas a partir do G-code real.

Uso:
  python3 fatiar.py PECA.stl --perfil perfis/a1_pla_020.ini --saida DIR [--modo equilibrado]

Fatiador usado nesta prova: PrusaSlicer CLI (disponível no container).
LIMITAÇÃO REGISTRADA: o perfil é uma APROXIMAÇÃO da Bambu A1 (mesa, bico, PLA),
não o perfil oficial da Bambu. Tempo e gramas vêm do fatiador, não de fórmula,
mas só valem como estimativa de produção depois de calibrados contra impressões
reais ou substituídos pelo perfil oficial no OrcaSlicer/Bambu Studio CLI (Fase 1).
"""
import argparse
import json
import os
import re
import subprocess
import sys

MODOS = {
    # sobrescritas por modo; comparar sempre lado a lado
    "rapido":      {"layer_height": "0.28", "fill_density": "10%", "perimeters": "2"},
    "economico":   {"layer_height": "0.24", "fill_density": "8%",  "perimeters": "2"},
    "equilibrado": {"layer_height": "0.20", "fill_density": "15%", "perimeters": "2"},
    "detalhado":   {"layer_height": "0.12", "fill_density": "15%", "perimeters": "3"},
}


def tempo_para_min(txt):
    total = 0.0
    for v, u in re.findall(r"(\d+)\s*([dhms])", txt):
        total += int(v) * {"d": 1440, "h": 60, "m": 1, "s": 1 / 60}[u]
    return round(total, 1)


def ler_gcode(caminho):
    dados = {}
    with open(caminho, "r", errors="ignore") as f:
        for linha in f:
            if not linha.startswith(";"):
                continue
            if "estimated printing time (normal mode)" in linha:
                dados["tempo_txt"] = linha.split("=")[1].strip()
            elif linha.startswith("; filament used [g]"):
                dados["filamento_g"] = float(linha.split("=")[1].strip().split(",")[0])
            elif linha.startswith("; filament used [mm]"):
                dados["filamento_mm"] = float(linha.split("=")[1].strip().split(",")[0])
            elif linha.startswith("; support_material ="):
                dados["suporte"] = linha.split("=")[1].strip() == "1"
    if "tempo_txt" in dados:
        dados["tempo_min"] = tempo_para_min(dados["tempo_txt"])
    return dados


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("peca")
    ap.add_argument("--perfil", required=True)
    ap.add_argument("--saida", required=True)
    ap.add_argument("--modo", default="equilibrado", choices=list(MODOS) + ["todos"])
    ap.add_argument("--suporte", action="store_true")
    a = ap.parse_args()
    os.makedirs(a.saida, exist_ok=True)

    modos = list(MODOS) if a.modo == "todos" else [a.modo]
    nome = os.path.splitext(os.path.basename(a.peca))[0]
    resultados = []
    for modo in modos:
        gcode = os.path.join(a.saida, f"{nome}_{modo}.gcode")
        cmd = ["prusa-slicer", "--export-gcode", "--load", a.perfil, "--output", gcode]
        for k, v in MODOS[modo].items():
            cmd += [f"--{k.replace('_', '-')}", v]
        if a.suporte:
            cmd += ["--support-material", "--support-material-auto"]
        cmd.append(a.peca)
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=900)
        if p.returncode != 0 or not os.path.exists(gcode):
            resultados.append({"modo": modo, "erro": (p.stderr or p.stdout)[-800:]})
            continue
        d = ler_gcode(gcode)
        d.update({"modo": modo, **MODOS[modo], "gcode": os.path.basename(gcode)})
        resultados.append(d)

    rel = {
        "peca": os.path.basename(a.peca),
        "fatiador": subprocess.run(["prusa-slicer", "--help"], capture_output=True, text=True).stdout.splitlines()[0],
        "perfil": os.path.basename(a.perfil),
        "aviso": "Perfil aproximado da A1, não oficial. Validar contra impressão real.",
        "resultados": resultados,
    }
    with open(os.path.join(a.saida, f"{nome}_fatiamento.json"), "w", encoding="utf-8") as f:
        json.dump(rel, f, ensure_ascii=False, indent=2)
    print(json.dumps(rel, ensure_ascii=False, indent=2))
    return 0 if all("erro" not in r for r in resultados) else 1


if __name__ == "__main__":
    sys.exit(main())
