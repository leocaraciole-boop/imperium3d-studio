import { prepararParaImpressao, exportarSTL, exportar3MF, estimarGramas, type Malha } from "./malha";
import { reduzirCores, exportarOBJColorido } from "./cores";

let malha: Malha | null = null;
let cores: Uint8Array | null = null;
let nome = "modelo";
const responder = (msg: unknown, transf: Transferable[] = []) => (self as unknown as Worker).postMessage(msg, transf);

self.onmessage = (e: MessageEvent) => {
  const d = e.data;
  try {
    if (d.tipo === "preparar") {
      nome = d.nome; cores = d.cores ?? null;
      const r = prepararParaImpressao(d.pos, d.idx, d.opcoes);
      malha = r.malha;
      const stl = exportarSTL(malha); const tmf = exportar3MF(malha, nome);
      responder({ tipo: "preparado", relatorio: r.relatorio, gramas: estimarGramas(r.relatorio), stl, tmf, temCores: !!cores }, [stl, tmf.buffer]);
    } else if (d.tipo === "cores") {
      if (!malha || !cores) throw new Error("Prepare a malha primeiro.");
      const r = reduzirCores(malha, cores, d.n);
      const zip = exportarOBJColorido(malha, r, `${nome}_${d.n}cores`);
      // geometria não indexada com cor por vértice para a prévia
      const nf = malha.idx.length / 3; const pos = new Float32Array(nf * 9); const cor = new Float32Array(nf * 9);
      const rgb = r.filamentos.map((f) => [1, 3, 5].map((j) => parseInt(f.hex.slice(j, j + 2), 16) / 255));
      for (let f = 0; f < nf; f++) for (let k = 0; k < 3; k++) {
        const v = malha.idx[f * 3 + k] * 3; const o = f * 9 + k * 3; const c = rgb[r.rotulos[f]];
        pos[o] = malha.pos[v]; pos[o + 1] = malha.pos[v + 1]; pos[o + 2] = malha.pos[v + 2];
        cor[o] = c[0]; cor[o + 1] = c[1]; cor[o + 2] = c[2];
      }
      responder({ tipo: "cores", n: d.n, filamentos: r.filamentos, trocas: r.trocas, purgaG: r.purgaG, horasExtras: r.horasExtras, zip, pos, cor }, [zip.buffer, pos.buffer, cor.buffer]);
    }
  } catch (err) {
    responder({ tipo: "erro", erro: (err as Error).message });
  }
};
