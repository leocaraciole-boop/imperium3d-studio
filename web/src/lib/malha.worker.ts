import { zipSync, strToU8 } from "fflate";
import { prepararParaImpressao, exportarSTL, exportar3MF, estimarGramas, exportar3MFUnificado, arquivosOBJUnificado, type Malha, type Relatorio, type ItemUnificado } from "./malha";
import { reduzirCores, exportarOBJColorido, arquivosOBJColorido, contarTrocas, gastoDasTrocas, CORES_AMS_LITE, sugerirNumeroCores, type Filamento } from "./cores";
import { criarManifold, sugerirCortes, dividirEmPartes, malhaPinoSolto, OPCOES_PADRAO, HORAS_POR_GRAMA } from "./partes";
import { dividirPorCor, malhaPinoCor } from "./porcor";
import ModuleFactory from "manifold-3d";
import wasmUrl from "manifold-3d/manifold.wasm?url";

let malha: Malha | null = null;
let cores: Uint8Array | null = null;
let ultimasCores: { n: number; rotulos: Uint8Array; filamentos: Filamento[] } | null = null;
const unificados: Record<string, { itens: ItemUnificado[]; cores: string[] }> = {};
let baseCores: { n: number; rotulos: Uint8Array; filamentos: Filamento[] } | null = null;
let nome = "modelo";
let gramasInteira = 0, volumeInteira = 1;
const responder = (msg: unknown, transf: Transferable[] = []) => (self as unknown as Worker).postMessage(msg, transf);

let wasm: Awaited<ReturnType<typeof ModuleFactory>> | null = null;
async function manifold() {
  if (!wasm) { wasm = await ModuleFactory({ locateFile: () => wasmUrl }); wasm.setup(); }
  return wasm;
}

const PALETA_PARTES = ["#C9A27E", "#7FA7C9", "#9BC48A", "#D98C8C", "#B79BD1", "#D9C77A", "#8CC9C2", "#C9A0B8"];
const hexRgb = (h: string) => [1, 3, 5].map((j) => parseInt(h.slice(j, j + 2), 16) / 255);

self.onmessage = async (e: MessageEvent) => {
  const d = e.data;
  try {
    if (d.tipo === "preparar") {
      nome = d.nome; cores = d.cores ?? null; ultimasCores = null; baseCores = null;
      const r = prepararParaImpressao(d.pos, d.idx, d.opcoes);
      malha = r.malha; gramasInteira = estimarGramas(r.relatorio); volumeInteira = r.relatorio.volumeCm3 || 1;
      const stl = exportarSTL(malha); const tmf = exportar3MF(malha, nome);
      responder({ tipo: "preparado", relatorio: r.relatorio, gramas: estimarGramas(r.relatorio), stl, tmf, temCores: !!cores }, [stl, tmf.buffer]);
      for (const k of Object.keys(unificados)) delete unificados[k];
      // cores automáticas: já sugere o número de cores e separa
      if (cores) {
        responder({ tipo: "progresso", texto: "Identificando as cores do modelo…" });
        const n = sugerirNumeroCores(malha, cores);
        const rc = reduzirCores(malha, cores, n);
        baseCores = { n, rotulos: rc.rotulos, filamentos: rc.filamentos };
        responderCores(rc.rotulos, rc.filamentos, n, false, true);
      }
    } else if (d.tipo === "cores") {
      if (!malha || !cores) throw new Error("Prepare a malha primeiro.");
      const r = reduzirCores(malha, cores, d.n);
      baseCores = { n: d.n, rotulos: r.rotulos, filamentos: r.filamentos };
      responderCores(r.rotulos, r.filamentos, d.n, false);
    } else if (d.tipo === "unificado") {
      const u = unificados[d.fonte as string]; if (!u) throw new Error("Gere as partes de novo antes de baixar o arquivo unificado.");
      responder({ tipo: "progresso", texto: "Montando o arquivo unificado…" });
      const base = `${nome}_${d.fonte === "inteira" ? "colorido" : d.fonte === "porCor" ? "por_cor" : "partes"}_unificado`;
      const dados = d.formato === "3mf" ? exportar3MFUnificado(u.itens, u.cores, base) : zipSync(arquivosOBJUnificado(u.itens, u.cores, base), { level: 6 });
      responder({ tipo: "unificado", formato: d.formato, nomeArquivo: `${base}.${d.formato === "3mf" ? "3mf" : "zip"}`, dados }, [dados.buffer]);
    } else if (d.tipo === "ajustarCores") {
      // troca a cor de cada filamento e/ou junta regiões, sempre a partir da separação automática
      if (!malha || !baseCores) throw new Error("Escolha o número de cores primeiro.");
      const b = baseCores; const hex: string[] = d.hex; const dest: number[] = d.destino;
      const raiz = (i: number) => { let x = i, passos = 0; while (dest[x] !== x && passos++ < 16) x = dest[x]; return x; };
      const novo = new Int16Array(b.n).fill(-1); const fil: Filamento[] = [];
      for (let i = 0; i < b.n; i++) { const r = raiz(i); if (novo[r] < 0) { novo[r] = fil.length; fil.push({ hex: hex[r].toUpperCase(), areaPct: 0 }); } }
      for (let i = 0; i < b.n; i++) { const k = novo[raiz(i)]; fil[k].areaPct = Math.round((fil[k].areaPct + b.filamentos[i].areaPct) * 10) / 10; }
      const rot = new Uint8Array(b.rotulos.length);
      for (let f = 0; f < rot.length; f++) rot[f] = novo[raiz(b.rotulos[f])];
      responderCores(rot, fil, fil.length, true);
    } else if (d.tipo === "sugerirCortes") {
      if (!malha) throw new Error("Prepare a malha primeiro.");
      const w = await manifold(); const { modelo } = criarManifold(w, malha);
      const cortes = d.n > 1 ? sugerirCortes(modelo, d.n, d.pinoDiamMm) : [];
      modelo.delete();
      responder({ tipo: "cortes", cortes });
    } else if (d.tipo === "partes") {
      if (!malha) throw new Error("Prepare a malha primeiro.");
      const w = await manifold();
      const opc = { ...OPCOES_PADRAO, pinoDiamMm: d.pinoDiamMm, folgaMm: d.folgaMm, cortesZ: d.cortesZ as number[] };
      const cor = ultimasCores;
      const r = dividirEmPartes(w, malha, cor?.rotulos ?? null, opc);
      unificados.partes = cor
        ? { itens: r.pecas.map((p) => ({ nome: p.nome, malha: p.malha, rotulos: p.rotulos })), cores: cor.filamentos.map((f) => f.hex) }
        : { itens: r.pecas.map((p, k) => ({ nome: p.nome, malha: p.malha, filamento: k % PALETA_PARTES.length })), cores: PALETA_PARTES.slice(0, Math.min(r.pecas.length, PALETA_PARTES.length)) };

      const arquivos: Record<string, Uint8Array> = {};
      const base = nome.replace(/[^\w-]+/g, "_") || "modelo";
      const pecas = r.pecas.map((p) => {
        const rel = { dimensoesMm: p.dimensoesMm, volumeCm3: p.volumeCm3 } as Relatorio;
        const gramas = estimarGramas(rel);
        let usadas: number[] = [], trocas = 0;
        if (cor && p.rotulos) {
          const s = new Set<number>(); for (const x of p.rotulos) s.add(x); usadas = [...s].sort((a, b) => a - b);
          trocas = contarTrocas(p.malha, p.rotulos, cor.n);
          Object.entries(arquivosOBJColorido(p.malha, { rotulos: p.rotulos, filamentos: cor.filamentos }, `${p.nome}_colorido`))
            .forEach(([k, v]) => { arquivos[`${base}_partes/colorido/${k}`] = v; });
        }
        arquivos[`${base}_partes/${p.nome}.3mf`] = exportar3MF(p.malha, p.nome);
        const g = gastoDasTrocas(trocas);
        const avisos = [...p.avisos];
        if (usadas.length > CORES_AMS_LITE) avisos.push(`Tem ${usadas.length} cores: a A1 com 1 AMS Lite troca sozinha só ${CORES_AMS_LITE}. Ajuste os cortes ou troque filamento à mão.`);
        return {
          nome: p.nome, dimensoesMm: p.dimensoesMm, volumeCm3: p.volumeCm3, virada: p.virada, gramas,
          horas: Math.round((gramas * HORAS_POR_GRAMA + g.horasExtras) * 10) / 10, cores: usadas, trocas, purgaG: g.purgaG, avisos,
        };
      });
      if (r.pinosSoltos > 0) arquivos[`${base}_partes/pino_solto_imprimir_${r.pinosSoltos}x.stl`] = new Uint8Array(exportarSTL(malhaPinoSolto(w, opc)));
      arquivos[`${base}_partes/LEIA-ME.txt`] = strToU8(leiaMe(pecas, r.juntas, r.pinosSoltos, opc.folgaMm, !!cor));
      const zip = zipSync(arquivos, { level: 6 });

      // prévia: peças lado a lado como ficam na mesa
      const nTot = r.pecas.reduce((s, p) => s + p.malha.idx.length / 3, 0);
      const pos = new Float32Array(nTot * 9), corV = new Float32Array(nTot * 9);
      const rgbFil = cor?.filamentos.map((f) => hexRgb(f.hex));
      let x0 = 0, o = 0;
      const larg = r.pecas.map((p) => p.dimensoesMm[0]); const totalL = larg.reduce((s, x) => s + x, 0) + 12 * (larg.length - 1);
      x0 = -totalL / 2;
      r.pecas.forEach((p, k) => {
        const dx = x0 + p.dimensoesMm[0] / 2; x0 += p.dimensoesMm[0] + 12;
        const corPeca = hexRgb(PALETA_PARTES[k % PALETA_PARTES.length]);
        const nf = p.malha.idx.length / 3;
        for (let f = 0; f < nf; f++) {
          const c = rgbFil && p.rotulos ? rgbFil[p.rotulos[f]] : corPeca;
          for (let j = 0; j < 3; j++) {
            const v = p.malha.idx[f * 3 + j] * 3;
            pos[o] = p.malha.pos[v] + dx; pos[o + 1] = p.malha.pos[v + 1]; pos[o + 2] = p.malha.pos[v + 2];
            corV[o] = c[0]; corV[o + 1] = c[1]; corV[o + 2] = c[2]; o += 3;
          }
        }
      });
      responder({ tipo: "partes", pecas, juntas: r.juntas, pinosSoltos: r.pinosSoltos, avisos: r.avisos, zip, pos, cor: corV, comCores: cor ? cor.n : 0 }, [zip.buffer, pos.buffer, corV.buffer]);
    } else if (d.tipo === "porCor") {
      if (!malha || !ultimasCores) throw new Error("Escolha as cores primeiro.");
      const w = await manifold(); const cor = ultimasCores;
      const opc = { volumeMinCm3: d.volumeMinCm3, pinoDiamMm: d.pinoDiamMm, pinoAlturaMm: OPCOES_PADRAO.pinoAlturaMm, folgaMm: d.folgaMm };
      const r = dividirPorCor(w, malha, cor.rotulos, cor.n, opc, (t) => responder({ tipo: "progresso", texto: t }));
      unificados.porCor = { itens: r.pecas.map((p) => ({ nome: `${p.nome}_filamento${p.filamento + 1}`, malha: p.malha, filamento: p.filamento })), cores: cor.filamentos.map((f) => f.hex) };
      const base = nome.replace(/[^\w-]+/g, "_") || "modelo";
      const arquivos: Record<string, Uint8Array> = {};
      const pecas = r.pecas.map((p) => {
        // peso proporcional ao volume, a partir da estimativa da peça inteira
        const gramas = Math.max(1, Math.round((gramasInteira * p.volumeCm3) / volumeInteira));
        const hex = cor.filamentos[p.filamento].hex;
        arquivos[`${base}_por_cor/${p.nome}_filamento${p.filamento + 1}_${hex.slice(1)}.3mf`] = exportar3MF(p.malha, `${p.nome}_filamento${p.filamento + 1}`);
        return { nome: p.nome, filamento: p.filamento, hex, dimensoesMm: p.dimensoesMm, volumeCm3: p.volumeCm3, gramas, horas: Math.round(gramas * HORAS_POR_GRAMA * 10) / 10, apoioCm2: p.apoioCm2 };
      });
      const porDiam = new Map<number, number>(); r.diamPinos.forEach((dd) => porDiam.set(dd, (porDiam.get(dd) ?? 0) + 1));
      for (const [dd, n] of porDiam) arquivos[`${base}_por_cor/pino_${dd}mm_imprimir_${n}x.stl`] = new Uint8Array(exportarSTL(malhaPinoCor(w, dd, opc)));
      arquivos[`${base}_por_cor/LEIA-ME.txt`] = strToU8(leiaMeCor(pecas, r.juntas, porDiam, opc.folgaMm));
      const zip = zipSync(arquivos, { level: 6 });
      // prévia "explodida": cada parte na posição original, afastada do centro, na cor dela
      const nTot = r.pecas.reduce((s2, p) => s2 + p.malha.idx.length / 3, 0);
      const pos = new Float32Array(nTot * 9), corV = new Float32Array(nTot * 9);
      const cg = [0, 0, 0]; r.pecas.forEach((p) => p.centro.forEach((c, k) => { cg[k] += c / r.pecas.length; }));
      let q = 0;
      r.pecas.forEach((p, k) => {
        // desfaz o giro de impressão e põe a parte no lugar original, afastada do centro (vista explodida)
        const eixo = p.rot.findIndex((a) => a !== 0); const ang = eixo >= 0 ? (-p.rot[eixo] * Math.PI) / 180 : 0;
        const ca = Math.cos(ang), sa = Math.sin(ang);
        const alvo = p.centro.map((c, t) => c + (c - cg[t]) * 0.5);
        const c = hexRgb(pecas[k].hex);
        const idx = p.malha.idx, ps = p.malha.pos;
        for (let f = 0; f < idx.length; f++) {
          const v = idx[f] * 3; const pt = [ps[v], ps[v + 1], ps[v + 2] - p.dimensoesMm[2] / 2];
          if (eixo >= 0) { const [a1, a2] = [[1, 2], [2, 0], [0, 1]][eixo]; const x = pt[a1], y = pt[a2]; pt[a1] = x * ca - y * sa; pt[a2] = x * sa + y * ca; }
          pos[q] = pt[0] + alvo[0]; pos[q + 1] = pt[1] + alvo[1]; pos[q + 2] = pt[2] + alvo[2]; corV[q] = c[0]; corV[q + 1] = c[1]; corV[q + 2] = c[2]; q += 3; }
      });
      responder({ tipo: "porCor", pecas, juntas: r.juntas, pinosSoltos: r.pinosSoltos, avisos: r.avisos, zip, pos, cor: corV }, [zip.buffer, pos.buffer, corV.buffer]);
    }
  } catch (err) {
    responder({ tipo: "erro", erro: (err as Error).message ?? String(err) });
  }
};

/** Responde a separação de cores atual (prévia, trocas, purga e ZIP) e guarda para as divisões. */
function responderCores(rotulos: Uint8Array, filamentos: Filamento[], n: number, ajustado: boolean, sugerido = false) {
  const m = malha!;
  ultimasCores = { n, rotulos, filamentos };
  const trocas = contarTrocas(m, rotulos, n); const g = gastoDasTrocas(trocas);
  const zip = exportarOBJColorido(m, { rotulos, filamentos }, `${nome}_${n}cores`);
  const nf = m.idx.length / 3; const pos = new Float32Array(nf * 9); const cor = new Float32Array(nf * 9);
  const rgb = filamentos.map((f) => hexRgb(f.hex));
  for (let f = 0; f < nf; f++) for (let k = 0; k < 3; k++) {
    const v = m.idx[f * 3 + k] * 3; const o = f * 9 + k * 3; const c = rgb[rotulos[f]];
    pos[o] = m.pos[v]; pos[o + 1] = m.pos[v + 1]; pos[o + 2] = m.pos[v + 2];
    cor[o] = c[0]; cor[o + 1] = c[1]; cor[o + 2] = c[2];
  }
  unificados.inteira = { itens: [{ nome, malha: m, rotulos }], cores: filamentos.map((f) => f.hex) };
  responder({ tipo: "cores", ajustado, sugerido, n, filamentos, trocas, purgaG: g.purgaG, horasExtras: g.horasExtras, zip, pos, cor }, [zip.buffer, pos.buffer, cor.buffer]);
}

function leiaMe(pecas: { nome: string; dimensoesMm: number[]; virada: boolean; gramas: number; horas: number; cores: number[] }[],
  juntas: { z: number; pino: string; diamMm: number; pecas: [string, string] }[], soltos: number, folga: number, comCores: boolean): string {
  const l: string[] = ["Imperium 3D Studio — modelo dividido em partes", ""];
  l.push("Cada arquivo .3mf é uma peça já deitada na posição de impressão (face plana na mesa).");
  l.push("Imprima uma peça por bandeja, ou várias juntas se couberem; em várias impressoras ao mesmo tempo o prazo cai.");
  if (comCores) l.push("Para cores no Bambu Studio use a pasta colorido/: arraste o .obj (com o .mtl ao lado) e associe as cores aos filamentos do AMS.");
  l.push("", "Peças:");
  for (const p of pecas) l.push(`- ${p.nome}: ${p.dimensoesMm.join(" × ")} mm, ~${p.gramas} g, ~${p.horas} h${p.virada ? ", impressa de cabeça para baixo" : ""}${p.cores.length ? `, filamentos ${p.cores.map((c) => c + 1).join(", ")}` : ""}`);
  l.push("", `Encaixes (pino sextavado, folga ${folga} mm por lado):`);
  for (const j of juntas) l.push(`- ${j.pecas[0]} + ${j.pecas[1]} na altura ${j.z.toFixed(0)} mm: ${j.pino}${j.diamMm ? ` (Ø ${j.diamMm} mm)` : ""}`);
  if (soltos) l.push("", `Imprima ${soltos} pino(s) solto(s) (arquivo pino_solto…stl), deitados de lado.`);
  l.push("", "Montagem: teste o encaixe a seco; se ficar justo, lixe o pino. Cole com cola instantânea (CA) ou epóxi.");
  l.push("Estimativas de peso e tempo são aproximadas: confirme no fatiador.");
  return l.join("\n");
}

function leiaMeCor(pecas: { nome: string; filamento: number; hex: string; dimensoesMm: number[]; gramas: number; horas: number }[],
  juntas: { a: string; b: string; pinos: number; diamMm: number }[], pinos: Map<number, number>, folga: number): string {
  const l = ["Imperium 3D Studio — modelo dividido por cor", "",
    "Cada .3mf é uma parte de UMA cor: imprima com o filamento indicado no nome do arquivo, sem AMS, sem purga.",
    "As faces de contato entre partes não são planas: ligue suportes (árvore) no fatiador quando a parte não apoiar bem.", "", "Partes:"];
  for (const p of pecas) l.push(`- ${p.nome}: filamento ${p.filamento + 1} (${p.hex}), ${p.dimensoesMm.join(" × ")} mm, ~${p.gramas} g, ~${p.horas} h sem suporte`);
  l.push("", `Encaixes (furo sextavado nas duas partes + pino solto, folga ${folga} mm por lado):`);
  for (const j of juntas) l.push(`- ${j.a} + ${j.b}: ${j.pinos ? `${j.pinos} pino(s) Ø ${j.diamMm} mm` : "sem pino, só cola"}`);
  if (pinos.size) l.push("", "Pinos para imprimir: " + [...pinos].map(([d, n]) => `${n}× Ø ${d} mm`).join(", ") + " (arquivos pino_…stl). Imprima deitados, em qualquer cor.");
  l.push("", "Montagem: encaixe a seco primeiro, depois cole com cola instantânea (CA). Pino justo: lixe; frouxo: uma gota de cola resolve.");
  l.push("Estimativas de peso e tempo são aproximadas: confirme no fatiador.");
  return l.join("\n");
}
