/**
 * Divide o modelo em partes (cortes horizontais) com encaixes pino/furo, para imprimir em mais de
 * uma bandeja ou em várias impressoras ao mesmo tempo. Usa a biblioteca Manifold (WASM) para cortes
 * e booleanas robustas.
 *
 * Regras:
 * - Cada pedaço é impresso apoiado numa face plana: o chão original ou uma face de corte.
 * - O pino sempre fica numa face voltada para cima na impressão; a face que vai na mesa recebe o furo.
 *   Se as duas faces de uma junta vão na mesa, as duas recebem furo e o pino é impresso solto.
 * - Pinos sextavados não deixam a peça girar. Folga ajustável (padrão 0,2 mm por lado).
 */
import type { Malha } from "./malha";
import type ModuleFactory from "manifold-3d";

type Wasm = Awaited<ReturnType<typeof ModuleFactory>>;
type Manifold = InstanceType<Wasm["Manifold"]>;
type CrossSection = InstanceType<Wasm["CrossSection"]>;

export interface OpcoesPartes {
  cortesZ: number[];          // alturas de corte em mm (crescentes)
  pinoDiamMm: number;         // diâmetro do pino (entre vértices do sextavado)
  pinoAlturaMm: number;       // quanto o pino entra no furo
  folgaMm: number;            // folga por lado no furo
}
export const OPCOES_PADRAO: Omit<OpcoesPartes, "cortesZ"> = { pinoDiamMm: 6, pinoAlturaMm: 6, folgaMm: 0.2 };

export interface Peca {
  nome: string;
  malha: Malha;               // já orientada para impressão (z = 0 na mesa), centrada em XY
  rotulos: Uint8Array | null; // filamento por face (se houver cores)
  virada: boolean;            // impressa de cabeça para baixo
  volumeCm3: number;
  dimensoesMm: [number, number, number];
  avisos: string[];
}
export interface Junta { z: number; pino: "na peça de baixo" | "na peça de cima" | "solto" | "sem pino (colar)"; diamMm: number; pecas: [string, string] }
export interface ResultadoPartes { pecas: Peca[]; juntas: Junta[]; pinosSoltos: number; avisos: string[] }

/** Tempo de impressão por grama, calibrado no caso 1 (PrusaSlicer, A1: 98 g em 5 h 12). */
export const HORAS_POR_GRAMA = 5.2 / 98;

const PAREDE_MIN = 1.2; // parede mínima em volta do furo
const EPS = 0.05;

export function criarManifold(w: Wasm, m: Malha): { modelo: Manifold; id: number } {
  const id = w.Manifold.reserveIDs(1);
  const nf = m.idx.length / 3;
  const faceID = new Uint32Array(nf); for (let i = 0; i < nf; i++) faceID[i] = i;
  const mesh = new w.Mesh({
    numProp: 3, vertProperties: m.pos, triVerts: m.idx,
    runIndex: new Uint32Array([0, m.idx.length]), runOriginalID: new Uint32Array([id]), faceID,
  });
  const modelo = new w.Manifold(mesh);
  const st = modelo.status();
  if (st !== "NoError") { modelo.delete(); throw new Error(`A malha não é um sólido fechado para o corte (${st}). Use "Reparar" antes.`); }
  return { modelo, id };
}

/** Sugere alturas de corte perto de divisões iguais, preferindo seções com poucas regiões e todas com espaço para pino. */
export function sugerirCortes(modelo: Manifold, nPartes: number, pinoDiamMm = OPCOES_PADRAO.pinoDiamMm): number[] {
  const bb = modelo.boundingBox(); const z0 = bb.min[2], z1 = bb.max[2], h = z1 - z0;
  const cortes: number[] = [];
  for (let i = 1; i < nPartes; i++) {
    const alvo = z0 + (h * i) / nPartes; let melhor = alvo, melhorNota = -Infinity;
    for (let k = -6; k <= 6; k++) {
      const z = alvo + (k * h * 0.12) / 6;
      if (z <= z0 + 5 || z >= z1 - 5) continue;
      const nota = notaDoCorte(modelo, z, pinoDiamMm) - Math.abs(k) * 0.02;
      if (nota > melhorNota) { melhorNota = nota; melhor = z; }
    }
    cortes.push(Math.round(melhor * 10) / 10);
  }
  return cortes;
}

function notaDoCorte(modelo: Manifold, z: number, pinoDiamMm: number): number {
  const h = OPCOES_PADRAO.pinoAlturaMm + 1.3;
  const cs = modelo.slice(z); const regs = cs.decompose(); cs.delete();
  const viz = [modelo.slice(z - h), modelo.slice(z + h)];
  let nota = 0;
  for (const r of regs) {
    const a = r.area();
    if (a < 1) { r.delete(); continue; }
    const col = coluna(r, viz);
    const dentro = col.offset(-(pinoDiamMm / 2 + PAREDE_MIN), "Round"); const cabe = dentro.area() > AREA_MIN; dentro.delete(); col.delete();
    nota += cabe ? -1 : -10; nota += Math.min(a, 2000) / 2000;
    r.delete();
  }
  viz.forEach((v) => v.delete());
  return nota;
}

/** Parte da região de corte que continua sólida acima e abaixo (onde cabe pino e furo). */
function coluna(reg: CrossSection, outras: CrossSection[]): CrossSection {
  let c = reg.intersect(outras[0]);
  for (const o of outras.slice(1)) { const t = c.intersect(o); c.delete(); c = t; }
  return c;
}

/** Ponto mais "fundo" de uma região (busca binária no recuo), e o recuo máximo.
 *  Usa área mínima (não só "vazio") porque o recuo de contornos sobrepostos deixa farpas finas. */
const AREA_MIN = 0.3;
function pontoProfundo(w: Wasm, r: CrossSection): { p: [number, number]; recuo: number } {
  const b = r.bounds(); let lo = 0, hi = Math.min(b.max[0] - b.min[0], b.max[1] - b.min[1]) / 2;
  for (let i = 0; i < 14; i++) { const mid = (lo + hi) / 2; const o = r.offset(-mid, "Round"); if (o.area() < AREA_MIN) hi = mid; else lo = mid; o.delete(); }
  const o = r.offset(-lo * 0.95, "Round"); const comps = o.decompose(); o.delete();
  let maior = comps[0]; for (const c of comps) if (c.area() > maior.area()) maior = c;
  const polys = maior.toPolygons();
  // o centróide pode cair fora de uma forma curva; nesse caso usa um vértice do contorno recuado
  let p = centroide(polys);
  const c0 = w.CrossSection.circle(0.05, 8), c = c0.translate(p); c0.delete();
  const i = maior.intersect(c); if (i.area() < c.area() * 0.99) p = polys[0][0]; i.delete(); c.delete();
  comps.forEach((x) => x.delete());
  return { p, recuo: lo * 0.95 };
}

function centroide(polys: [number, number][][]): [number, number] {
  let A = 0, cx = 0, cy = 0;
  for (const pl of polys) for (let i = 0; i < pl.length; i++) {
    const [x0, y0] = pl[i], [x1, y1] = pl[(i + 1) % pl.length]; const c = x0 * y1 - x1 * y0;
    A += c; cx += (x0 + x1) * c; cy += (y0 + y1) * c;
  }
  return Math.abs(A) < 1e-9 ? polys[0][0] : [cx / (3 * A), cy / (3 * A)];
}

/** Fração de um círculo (centro p, raio r) que fica dentro do sólido na altura z. */
function fracaoDentro(w: Wasm, m: Manifold, z: number, p: [number, number], r: number): number {
  const cs = m.slice(z); const c0 = w.CrossSection.circle(Math.max(r, 0.05), 24); const c = c0.translate(p); c0.delete();
  const i = cs.intersect(c); const f = i.area() / (c.area() || 1);
  cs.delete(); c.delete(); i.delete(); return f;
}

interface Comp { m: Manifold; zmin: number; zmax: number; fatia: number; virada: boolean; avisos: string[] }

export function dividirEmPartes(w: Wasm, m: Malha, rotulos: Uint8Array | null, o: OpcoesPartes): ResultadoPartes {
  const { modelo, id } = criarManifold(w, m);
  const avisos: string[] = [];
  const cortes = [...o.cortesZ].sort((a, b) => a - b);
  const bb = modelo.boundingBox(); const chao = bb.min[2];

  // 1) fatias e componentes
  const comps: Comp[] = [];
  let resto: Manifold = modelo;
  const limites = [chao, ...cortes, bb.max[2]];
  for (let i = 0; i <= cortes.length; i++) {
    let fatia: Manifold;
    if (i < cortes.length) { const [cima, baixo] = resto.splitByPlane([0, 0, 1], cortes[i]); fatia = baixo; if (resto !== modelo) resto.delete(); resto = cima; }
    else fatia = resto;
    const base = limites[i], topo = limites[i + 1];
    for (const c of fatia.decompose()) {
      const cb = c.boundingBox(); const vol = c.volume();
      if (vol < 1) { c.delete(); continue; } // farelo de corte
      const tocaBase = cb.min[2] < base + EPS, tocaTopo = i < cortes.length && cb.max[2] > topo - EPS;
      const comp: Comp = { m: c, zmin: cb.min[2], zmax: cb.max[2], fatia: i, virada: false, avisos: [] };
      if (i === 0 ? cb.min[2] > chao + 0.5 : !tocaBase) {
        if (tocaTopo) comp.virada = true;
        else comp.avisos.push("Peça sem face plana embaixo: precisa de suporte.");
      }
      comps.push(comp);
    }
    if (fatia !== resto) fatia.delete();
  }
  if (resto !== modelo && !comps.some((c) => c.m === resto)) resto.delete();
  modelo.delete();

  // 2) juntas: uma por região de cada corte
  const juntas: Junta[] = []; let pinosSoltos = 0;
  const pinos = new Map<Comp, Manifold[]>(), furos = new Map<Comp, Manifold[]>();
  const add = (mp: Map<Comp, Manifold[]>, c: Comp, x: Manifold) => { const l = mp.get(c) ?? []; l.push(x); mp.set(c, l); };
  const nomeDe = (c: Comp) => `parte${comps.indexOf(c) + 1}`;
  for (let i = 0; i < cortes.length; i++) {
    const z = cortes[i];
    const abaixo = comps.filter((c) => c.fatia === i && c.zmax > z - EPS);
    const acima = comps.filter((c) => c.fatia === i + 1 && c.zmin < z + EPS);
    const todas = abaixo.flatMap((c) => { const s = c.m.slice(z - 0.02); const r = s.decompose(); s.delete(); return r.map((reg) => ({ reg, c })); });
    for (const { reg, c: A } of todas) {
      if (reg.area() < 0.5) { reg.delete(); continue; }
      const h = o.pinoAlturaMm + 1.3;
      const viz = [A.m.slice(z - h), A.m.slice(z - h / 2)];
      const col0 = coluna(reg, viz); viz.forEach((v) => v.delete());
      const ref = pontoProfundo(w, reg); // para achar a peça de cima mesmo se não couber pino
      const B = acima.find((c) => fracaoDentro(w, c.m, z + 0.02, ref.p, 0.3) > 0.5);
      if (!B) { reg.delete(); col0.delete(); continue; }
      const vizB = [B.m.slice(z + h / 2), B.m.slice(z + h)];
      const col = coluna(col0, vizB); vizB.forEach((v) => v.delete()); col0.delete(); reg.delete();
      const { p, recuo } = col.isEmpty() ? { p: ref.p, recuo: 0 } : pontoProfundo(w, col);
      col.delete();
      const aNaMesa = A.virada, bNaMesa = !B.virada;
      // diâmetro que cabe com parede mínima; tenta o pedido, depois menores
      let d = 0;
      for (const cand of [o.pinoDiamMm, 4, 3]) if (cand <= o.pinoDiamMm && recuo >= cand / 2 + o.folgaMm + PAREDE_MIN) { d = cand; break; }
      const prof = o.pinoAlturaMm + 0.5;
      const rFuro = d / 2 + o.folgaMm / Math.cos(Math.PI / 6);
      const furoCabe = (c: Comp, sentido: 1 | -1) => fracaoDentro(w, c.m, z + sentido * (prof + 0.8), p, rFuro + 0.8) > 0.999;
      let tipo: Junta["pino"] = "sem pino (colar)";
      if (d > 0) {
        const furo = (sentido: 1 | -1) => w.Manifold.cylinder(prof + 0.1, rFuro, rFuro, 6).translate([p[0], p[1], sentido > 0 ? z - 0.1 : z - prof]);
        const pino = (sentido: 1 | -1) => {
          const alt = o.pinoAlturaMm + 1; // 1 mm embutido na peça para fundir bem
          const ch = Math.min(0.6, d / 6); // chanfro na ponta ajuda a encaixar
          const corpo = w.Manifold.cylinder(alt - ch, d / 2, d / 2, 6), ponta = w.Manifold.cylinder(ch, d / 2, d / 2 - ch, 6).translate([0, 0, alt - ch]);
          let s = corpo.add(ponta); corpo.delete(); ponta.delete();
          if (sentido < 0) { const t = s.rotate([180, 0, 0]); s.delete(); s = t; }
          const t = s.translate([p[0], p[1], sentido > 0 ? z - 1 : z + 1]); s.delete(); return t;
        };
        if (!aNaMesa && furoCabe(B, 1)) { add(pinos, A, pino(1)); add(furos, B, furo(1)); tipo = "na peça de baixo"; }
        else if (!bNaMesa && furoCabe(A, -1)) { add(pinos, B, pino(-1)); add(furos, A, furo(-1)); tipo = "na peça de cima"; }
        else if (furoCabe(A, -1) && furoCabe(B, 1)) { add(furos, A, furo(-1)); add(furos, B, furo(1)); tipo = "solto"; pinosSoltos++; }
      }
      if (tipo === "sem pino (colar)") avisos.push(`Junta em ${z.toFixed(0)} mm (${nomeDe(A)} ↔ ${nomeDe(B)}) é fina demais para pino: cole com cola instantânea.`);
      juntas.push({ z, pino: tipo, diamMm: tipo === "sem pino (colar)" ? 0 : d, pecas: [nomeDe(A), nomeDe(B)] });
    }
  }

  // 3) aplica encaixes, orienta para a mesa e gera malhas com cor
  const pecas: Peca[] = comps.map((c, k) => {
    let s = c.m;
    const ps = pinos.get(c); if (ps) { const u = w.Manifold.union([s, ...ps]); ps.forEach((x) => x.delete()); if (s !== c.m) s.delete(); s = u; }
    const fs = furos.get(c); if (fs) { const u = w.Manifold.difference([s, ...fs]); fs.forEach((x) => x.delete()); if (s !== c.m) s.delete(); s = u; }
    if (s !== c.m) c.m.delete();
    if (c.virada) { const t = s.rotate([180, 0, 0]); s.delete(); s = t; }
    const b = s.boundingBox();
    const t = s.translate([-(b.min[0] + b.max[0]) / 2, -(b.min[1] + b.max[1]) / 2, -b.min[2]]); s.delete(); s = t;
    const mesh = s.getMesh(); const vol = s.volume(); const bb2 = s.boundingBox(); s.delete();
    const malha: Malha = { pos: mesh.vertProperties.slice(), idx: mesh.triVerts.slice() };
    let rot: Uint8Array | null = null;
    if (rotulos) {
      const nf = malha.idx.length / 3; rot = new Uint8Array(nf).fill(255);
      const faceID = mesh.faceID;
      for (let r = 0; r < mesh.runOriginalID.length; r++) {
        if (mesh.runOriginalID[r] !== id) continue;
        for (let f = mesh.runIndex[r] / 3; f < mesh.runIndex[r + 1] / 3; f++) { const fi = faceID[f]; if (fi < rotulos.length) rot[f] = rotulos[fi]; }
      }
      const cont = new Map<number, number>(); for (const x of rot) if (x !== 255) cont.set(x, (cont.get(x) ?? 0) + 1);
      let dom = 0, dc = -1; for (const [x, n] of cont) if (n > dc) { dom = x; dc = n; }
      for (let f = 0; f < rot.length; f++) if (rot[f] === 255) rot[f] = dom; // faces de corte, pinos e furos
    }
    const dims = [0, 1, 2].map((i) => Math.round((bb2.max[i] - bb2.min[i]) * 10) / 10) as [number, number, number];
    if (dims.some((x) => x > 256)) c.avisos.push("Maior que a mesa da Bambu A1 (256 mm): divida em mais partes.");
    return { nome: `parte${k + 1}`, malha, rotulos: rot, virada: c.virada, volumeCm3: Math.round(vol / 100) / 10, dimensoesMm: dims, avisos: c.avisos };
  });
  return { pecas, juntas, pinosSoltos, avisos };
}

/** Pino solto (quando as duas faces da junta vão na mesa): sextavado deitado de lado imprime mais forte. */
export function malhaPinoSolto(w: Wasm, o: Omit<OpcoesPartes, "cortesZ">): Malha {
  const comp = 2 * o.pinoAlturaMm - 0.4;
  const s = w.Manifold.cylinder(comp, o.pinoDiamMm / 2, o.pinoDiamMm / 2, 6);
  const mesh = s.getMesh(); s.delete();
  return { pos: mesh.vertProperties.slice(), idx: mesh.triVerts.slice() };
}
