/**
 * Cores para impressão multicor (AMS): reduz as cores da textura a N filamentos e exporta
 * OBJ + MTL (um material por filamento), que o Bambu Studio importa com o diálogo de cores.
 * Porta do pipeline/multicor.py: k-means em Lab ponderado por área, filtro de maioria entre
 * faces vizinhas para tirar manchas, filamento 1 = maior área.
 */
import { zipSync, strToU8 } from "fflate";
import { SEM_ORIGEM, type Malha } from "./malha";

export interface Filamento { hex: string; areaPct: number }
export interface ResultadoCores {
  rotulos: Uint8Array;           // filamento (0..n-1) por face
  filamentos: Filamento[];
  trocas: number;                // trocas de filamento estimadas (camadas de 0,2 mm)
  purgaG: number;                // filamento descartado estimado
  horasExtras: number;
}

// calibrado no caso 1 (PrusaSlicer, purga 280 mm³ por troca): ~0,40 g e ~57 s por troca
const G_POR_TROCA = 0.4;
const S_POR_TROCA = 57;

export function srgbParaLab(r: number, g: number, b: number): [number, number, number] {
  const lin = (c: number) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  const R = lin(r), G = lin(g), B = lin(b);
  let x = (R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047;
  let y = R * 0.2126 + G * 0.7152 + B * 0.0722;
  let z = (R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883;
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  x = f(x); y = f(y); z = f(z);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

function areas(m: Malha): Float32Array {
  const nf = m.idx.length / 3; const a = new Float32Array(nf); const p = m.pos;
  for (let f = 0; f < nf; f++) {
    const i = m.idx[f * 3] * 3, j = m.idx[f * 3 + 1] * 3, k = m.idx[f * 3 + 2] * 3;
    const ux = p[j] - p[i], uy = p[j + 1] - p[i + 1], uz = p[j + 2] - p[i + 2];
    const vx = p[k] - p[i], vy = p[k + 1] - p[i + 1], vz = p[k + 2] - p[i + 2];
    a[f] = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
  }
  return a;
}

/** Vizinhas por aresta (até 3 por face; -1 quando não há). */
function vizinhas(m: Malha): Int32Array {
  const nf = m.idx.length / 3; const nv = m.pos.length / 3;
  const viz = new Int32Array(nf * 3).fill(-1); const borda = new Map<number, number>();
  for (let f = 0; f < nf; f++) for (let k = 0; k < 3; k++) {
    const a = m.idx[f * 3 + k], b = m.idx[f * 3 + ((k + 1) % 3)];
    const u = Math.min(a, b) * nv + Math.max(a, b);
    const g = borda.get(u);
    if (g === undefined) borda.set(u, f * 3 + k);
    else { viz[f * 3 + k] = Math.floor(g / 3); viz[g] = f; borda.delete(u); }
  }
  return viz;
}

/** n = número de filamentos (1 a 8). coresFace: RGB por face ORIGINAL (antes do reparo). */
export function reduzirCores(m: Malha, coresFace: Uint8Array, n: number, alturaCamadaMm = 0.2): ResultadoCores {
  const nf = m.idx.length / 3; const area = areas(m);
  const lab = new Float32Array(nf * 3); const tem = new Uint8Array(nf);
  for (let f = 0; f < nf; f++) {
    const o = m.origem ? m.origem[f] : f;
    if (o === SEM_ORIGEM || o * 3 + 2 >= coresFace.length) continue;
    const [L, A, B] = srgbParaLab(coresFace[o * 3], coresFace[o * 3 + 1], coresFace[o * 3 + 2]);
    lab[f * 3] = L; lab[f * 3 + 1] = A; lab[f * 3 + 2] = B; tem[f] = 1;
  }

  // k-means (k-means++ determinístico) numa amostra ponderada por área
  const amostra: number[] = []; const passo = Math.max(1, Math.floor(nf / 150000));
  for (let f = 0; f < nf; f += passo) if (tem[f]) amostra.push(f);
  let semente = 12345; const rnd = () => ((semente = (semente * 1103515245 + 12345) % 2147483648) / 2147483648);
  const dist = (f: number, c: number[]) => (lab[f * 3] - c[0]) ** 2 + (lab[f * 3 + 1] - c[1]) ** 2 + (lab[f * 3 + 2] - c[2]) ** 2;
  const centros: number[][] = [];
  let maior = amostra[0]; for (const f of amostra) if (area[f] > area[maior]) maior = f;
  centros.push([lab[maior * 3], lab[maior * 3 + 1], lab[maior * 3 + 2]]);
  while (centros.length < n) {
    const d = amostra.map((f) => Math.min(...centros.map((c) => dist(f, c))) * area[f]);
    const tot = d.reduce((s, x) => s + x, 0); let alvo = rnd() * tot, escolha = amostra[0];
    for (let i = 0; i < amostra.length; i++) { alvo -= d[i]; if (alvo <= 0) { escolha = amostra[i]; break; } }
    centros.push([lab[escolha * 3], lab[escolha * 3 + 1], lab[escolha * 3 + 2]]);
  }
  for (let it = 0; it < 20; it++) {
    const soma = centros.map(() => [0, 0, 0, 0]);
    for (const f of amostra) {
      let best = 0, bd = Infinity; centros.forEach((c, i) => { const d = dist(f, c); if (d < bd) { bd = d; best = i; } });
      const w = area[f]; soma[best][0] += lab[f * 3] * w; soma[best][1] += lab[f * 3 + 1] * w; soma[best][2] += lab[f * 3 + 2] * w; soma[best][3] += w;
    }
    centros.forEach((c, i) => { if (soma[i][3] > 0) { c[0] = soma[i][0] / soma[i][3]; c[1] = soma[i][1] / soma[i][3]; c[2] = soma[i][2] / soma[i][3]; } });
  }

  // rótulo por face; faces sem cor (furos fechados) herdam das vizinhas no filtro
  let rot = new Uint8Array(nf);
  for (let f = 0; f < nf; f++) {
    if (!tem[f]) { rot[f] = 255; continue; }
    let best = 0, bd = Infinity; centros.forEach((c, i) => { const d = dist(f, c); if (d < bd) { bd = d; best = i; } }); rot[f] = best;
  }
  // filtro de maioria (3 passadas) tira pontinhos isolados que virariam trocas de cor inúteis
  const viz = vizinhas(m);
  for (let it = 0; it < 3; it++) {
    const novo = rot.slice();
    for (let f = 0; f < nf; f++) {
      const cont = new Array(n).fill(0);
      for (let k = 0; k < 3; k++) { const g = viz[f * 3 + k]; if (g >= 0 && rot[g] !== 255) cont[rot[g]]++; }
      let best = rot[f], bc = rot[f] === 255 ? 0 : cont[rot[f]];
      for (let i = 0; i < n; i++) if (cont[i] >= 2 && cont[i] > bc) { best = i; bc = cont[i]; }
      novo[f] = best;
    }
    rot = novo;
  }
  for (let f = 0; f < nf; f++) if (rot[f] === 255) rot[f] = 0;

  // ordena filamentos por área (1 = maior)
  const areaRot = new Array(n).fill(0); for (let f = 0; f < nf; f++) areaRot[rot[f]] += area[f];
  const ordem = [...Array(n).keys()].sort((a, b) => areaRot[b] - areaRot[a]);
  const novoIdx = new Uint8Array(n); ordem.forEach((velho, novo) => { novoIdx[velho] = novo; });
  for (let f = 0; f < nf; f++) rot[f] = novoIdx[rot[f]];
  const total = areaRot.reduce((s, x) => s + x, 0) || 1;
  const filamentos = ordem.map((i) => ({ hex: labParaHex(centros[i]), areaPct: Math.round((areaRot[i] / total) * 1000) / 10 }));

  const trocas = contarTrocas(m, rot, n, alturaCamadaMm);
  return { rotulos: rot, filamentos, trocas, ...gastoDasTrocas(trocas) };
}

/** Limite de cores automáticas da Bambu A1 com 1 AMS Lite. */
export const CORES_AMS_LITE = 4;

export function gastoDasTrocas(trocas: number): { purgaG: number; horasExtras: number } {
  return { purgaG: Math.round(trocas * G_POR_TROCA), horasExtras: Math.round(((trocas * S_POR_TROCA) / 3600) * 10) / 10 };
}

/** Trocas estimadas: em cada camada, (cores presentes − 1). Também devolve quais cores aparecem. */
export function contarTrocas(m: Malha, rot: Uint8Array, n: number, alturaCamadaMm = 0.2): number {
  if (n <= 1) return 0;
  const nf = m.idx.length / 3;
  let zmin = Infinity, zmax = -Infinity;
  for (let i = 2; i < m.pos.length; i += 3) { zmin = Math.min(zmin, m.pos[i]); zmax = Math.max(zmax, m.pos[i]); }
  const camadas = Math.max(1, Math.ceil((zmax - zmin) / alturaCamadaMm));
  const mascara = new Uint32Array(camadas);
  for (let f = 0; f < nf; f++) {
    let z0 = Infinity, z1 = -Infinity;
    for (let k = 0; k < 3; k++) { const z = m.pos[m.idx[f * 3 + k] * 3 + 2] - zmin; z0 = Math.min(z0, z); z1 = Math.max(z1, z); }
    for (let c = Math.floor(z0 / alturaCamadaMm); c <= Math.min(camadas - 1, Math.floor(z1 / alturaCamadaMm)); c++) mascara[c] |= 1 << rot[f];
  }
  let trocas = 0;
  for (const b of mascara) { let k = 0; for (let i = 0; i < n; i++) if (b & (1 << i)) k++; trocas += Math.max(0, k - 1); }
  return trocas;
}

export function labParaHex([L, A, B]: number[]): string {
  let y = (L + 16) / 116, x = A / 500 + y, z = y - B / 200;
  const fi = (t: number) => (t ** 3 > 0.008856 ? t ** 3 : (t - 16 / 116) / 7.787);
  x = fi(x) * 0.95047; y = fi(y); z = fi(z) * 1.08883;
  const r = x * 3.2406 + y * -1.5372 + z * -0.4986, g = x * -0.9689 + y * 1.8758 + z * 0.0415, b = x * 0.0557 + y * -0.204 + z * 1.057;
  const g8 = (c: number) => { c = c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055; return Math.max(0, Math.min(255, Math.round(c * 255))); };
  return "#" + [r, g, b].map((c) => g8(c).toString(16).padStart(2, "0")).join("").toUpperCase();
}

/** ZIP com OBJ + MTL: faces agrupadas por filamento (usemtl), cor em Kd. */
export function exportarOBJColorido(m: Malha, r: Pick<ResultadoCores, "rotulos" | "filamentos">, nome: string): Uint8Array {
  return zipSync(arquivosOBJColorido(m, r, nome), { level: 6 });
}

/** Arquivos .obj e .mtl (nome-base.obj referencia nome-base.mtl). */
export function arquivosOBJColorido(m: Malha, r: Pick<ResultadoCores, "rotulos" | "filamentos">, nome: string): Record<string, Uint8Array> {
  const base = nome.replace(/[^\w-]+/g, "_") || "modelo";
  const nf = m.idx.length / 3;
  const usados = new Set<number>(); for (let f = 0; f < nf; f++) usados.add(r.rotulos[f]);
  const mtl = r.filamentos.map((f, i) => {
    if (!usados.has(i)) return "";
    const [R, G, B] = [1, 3, 5].map((j) => parseInt(f.hex.slice(j, j + 2), 16) / 255);
    return `newmtl filamento${i + 1}\nKd ${R.toFixed(4)} ${G.toFixed(4)} ${B.toFixed(4)}\n\n`;
  }).join("");
  const linhas: string[] = [`# Imperium 3D Studio — ${usados.size} filamento(s), unidades em mm, Z para cima`, `mtllib ${base}.mtl`];
  const p = m.pos;
  for (let i = 0; i < p.length; i += 3) linhas.push(`v ${p[i].toFixed(4)} ${p[i + 1].toFixed(4)} ${p[i + 2].toFixed(4)}`);
  for (let k = 0; k < r.filamentos.length; k++) {
    if (!usados.has(k)) continue;
    linhas.push(`usemtl filamento${k + 1}`);
    for (let f = 0; f < nf; f++) if (r.rotulos[f] === k) linhas.push(`f ${m.idx[f * 3] + 1} ${m.idx[f * 3 + 1] + 1} ${m.idx[f * 3 + 2] + 1}`);
  }
  return { [`${base}.obj`]: strToU8(linhas.join("\n") + "\n"), [`${base}.mtl`]: strToU8(mtl) };
}

/**
 * Sugere o número de cores olhando a textura: roda k-means numa amostra para 2..8 cores e para
 * quando a cor nova quase não melhora o erro (menos de 25%) ou cobre menos de 2% da área.
 */
export function sugerirNumeroCores(m: Malha, coresFace: Uint8Array, maximo = 8): number {
  const nf = m.idx.length / 3; const area = areas(m);
  const passo = Math.max(1, Math.floor(nf / 40000));
  const amostra: { L: number; A: number; B: number; w: number }[] = [];
  for (let f = 0; f < nf; f += passo) {
    const o = m.origem ? m.origem[f] : f;
    if (o === SEM_ORIGEM || o * 3 + 2 >= coresFace.length) continue;
    const [L, A, B] = srgbParaLab(coresFace[o * 3], coresFace[o * 3 + 1], coresFace[o * 3 + 2]);
    amostra.push({ L, A, B, w: area[f] });
  }
  if (amostra.length < 10) return 2;
  const totalW = amostra.reduce((s, x) => s + x.w, 0) || 1;
  const rodar = (k: number) => {
    let semente = 777; const rnd = () => ((semente = (semente * 1103515245 + 12345) % 2147483648) / 2147483648);
    const d2 = (p: { L: number; A: number; B: number }, c: number[]) => (p.L - c[0]) ** 2 + (p.A - c[1]) ** 2 + (p.B - c[2]) ** 2;
    const cs: number[][] = [];
    let maior = amostra[0]; for (const p of amostra) if (p.w > maior.w) maior = p; cs.push([maior.L, maior.A, maior.B]);
    while (cs.length < k) {
      const d = amostra.map((p) => Math.min(...cs.map((c) => d2(p, c))) * p.w); const tot = d.reduce((s, x) => s + x, 0);
      let alvo = rnd() * tot, e = amostra[0]; for (let i = 0; i < amostra.length; i++) { alvo -= d[i]; if (alvo <= 0) { e = amostra[i]; break; } }
      cs.push([e.L, e.A, e.B]);
    }
    let erro = 0; const wk = new Array(k).fill(0);
    for (let it = 0; it < 15; it++) {
      const soma = cs.map(() => [0, 0, 0, 0]); erro = 0; wk.fill(0);
      for (const p of amostra) {
        let b = 0, bd = Infinity; cs.forEach((c, i) => { const dd = d2(p, c); if (dd < bd) { bd = dd; b = i; } });
        soma[b][0] += p.L * p.w; soma[b][1] += p.A * p.w; soma[b][2] += p.B * p.w; soma[b][3] += p.w; erro += bd * p.w; wk[b] += p.w;
      }
      cs.forEach((c, i) => { if (soma[i][3] > 0) { c[0] = soma[i][0] / soma[i][3]; c[1] = soma[i][1] / soma[i][3]; c[2] = soma[i][2] / soma[i][3]; } });
    }
    return { erro, menor: Math.min(...wk) / totalW };
  };
  let ant = rodar(2), n = 2;
  for (let k = 3; k <= maximo; k++) {
    const r = rodar(k);
    if (r.menor < 0.02 || r.erro > ant.erro * 0.75) break;
    n = k; ant = r;
  }
  return n;
}

/** Nome simples da cor, para sugerir o filamento (não é catálogo de fabricante). */
export function nomeDaCor(hex: string): string {
  const [r, g, b] = [1, 3, 5].map((j) => parseInt(hex.slice(j, j + 2), 16) / 255);
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, d = mx - mn;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  let h = 0;
  if (d) { if (mx === r) h = ((g - b) / d) % 6; else if (mx === g) h = (b - r) / d + 2; else h = (r - g) / d + 4; h *= 60; if (h < 0) h += 360; }
  if (l < 0.16) return "preto";
  if (s < 0.15) return l > 0.8 ? "branco" : l > 0.6 ? "cinza claro" : l > 0.35 ? "cinza" : "cinza escuro";
  if (h < 15 || h >= 345) return l < 0.35 ? "vinho" : l > 0.7 ? "rosa" : "vermelho";
  if (h < 45) {
    if (l < 0.35) return "marrom";
    if (s < 0.78 && l > 0.4 && l < 0.88) return "pele / bege";
    return l > 0.7 ? "pêssego" : "laranja";
  }
  if (h < 70) return l < 0.35 ? "oliva" : l > 0.75 ? "creme" : "amarelo";
  if (h < 160) return l < 0.3 ? "verde escuro" : "verde";
  if (h < 200) return "ciano";
  if (h < 255) return l < 0.3 ? "azul marinho" : l > 0.7 ? "azul claro" : "azul";
  if (h < 290) return "roxo";
  return l > 0.7 ? "rosa claro" : "magenta";
}
