/**
 * Divide o modelo em partes de UMA cor cada (cabelo, pele, roupa…), para imprimir cada parte com um
 * filamento só, sem trocas nem purga, e montar depois com pinos soltos.
 *
 * Como funciona:
 * 1. Voxeliza o sólido (grade de ~0,6–1 mm) e marca a cor da superfície em cada voxel da casca.
 * 2. Espalha as cores para dentro (cada voxel interno fica com a cor da superfície mais próxima).
 * 3. Junta regiões pequenas demais na vizinha com quem mais encosta (some com manchas e dedos soltos).
 * 4. Cada região vira um sólido: superfície de nível da região ∩ modelo original (a casca externa
 *    continua com o detalhe original; só a face de contato entre partes vem da grade).
 * 5. Onde duas partes se encostam, abre furo sextavado nas duas e gera um pino solto.
 * 6. Cada parte é deitada na orientação com mais área apoiada na mesa.
 */
import type { Malha } from "./malha";
import { criarManifold } from "./partes";
import type ModuleFactory from "manifold-3d";

type Wasm = Awaited<ReturnType<typeof ModuleFactory>>;
type Manifold = InstanceType<Wasm["Manifold"]>;

export interface OpcoesPorCor { volumeMinCm3: number; pinoDiamMm: number; pinoAlturaMm: number; folgaMm: number; resolucaoMm?: number }
export interface PecaCor { nome: string; filamento: number; malha: Malha; volumeCm3: number; dimensoesMm: [number, number, number]; apoioCm2: number; centro: [number, number, number]; rot: [number, number, number] }
export interface JuntaCor { a: string; b: string; pinos: number; diamMm: number }
export interface ResultadoPorCor { pecas: PecaCor[]; juntas: JuntaCor[]; pinosSoltos: number; avisos: string[]; diamPinos: number[] }

const PAREDE = 1.2;

export function dividirPorCor(w: Wasm, m: Malha, rotulos: Uint8Array, nCores: number, o: OpcoesPorCor, progresso?: (t: string) => void): ResultadoPorCor {
  const avisos: string[] = [];
  // ---------- grade ----------
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < m.pos.length; i += 3) for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], m.pos[i + k]); max[k] = Math.max(max[k], m.pos[i + k]); }
  const maior = Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
  const h = o.resolucaoMm ?? Math.max(0.6, maior / 200);
  const M = 3; const org = [min[0] - M * h, min[1] - M * h, min[2] - M * h];
  const N = [0, 1, 2].map((k) => Math.ceil((max[k] - min[k]) / h) + 2 * M + 1);
  const [NX, NY, NZ] = N; const NXY = NX * NY; const NV = NXY * NZ;
  const vid = (i: number, j: number, k: number) => i + j * NX + k * NXY;
  progresso?.("Medindo o volume por dentro…");

  // ---------- dentro/fora por paridade de raios em Z ----------
  const dentro = new Uint8Array(NV);
  const cruz: number[][] = Array.from({ length: NXY }, () => []);
  const P = m.pos, I = m.idx; const nf = I.length / 3;
  const ex = 0.000137, ey = 0.000291; // desloca levemente os raios para não cair em vértices/arestas
  for (let f = 0; f < nf; f++) {
    const a = I[f * 3] * 3, b = I[f * 3 + 1] * 3, c = I[f * 3 + 2] * 3;
    const ax = P[a], ay = P[a + 1], bx = P[b], by = P[b + 1], cx = P[c], cy = P[c + 1];
    const den = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy); if (Math.abs(den) < 1e-12) continue;
    const i0 = Math.max(0, Math.ceil((Math.min(ax, bx, cx) - org[0]) / h - 0.5 - ex)), i1 = Math.min(NX - 1, Math.floor((Math.max(ax, bx, cx) - org[0]) / h - 0.5 - ex));
    const j0 = Math.max(0, Math.ceil((Math.min(ay, by, cy) - org[1]) / h - 0.5 - ey)), j1 = Math.min(NY - 1, Math.floor((Math.max(ay, by, cy) - org[1]) / h - 0.5 - ey));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const x = org[0] + (i + 0.5 + ex) * h, y = org[1] + (j + 0.5 + ey) * h;
      const l1 = ((by - cy) * (x - cx) + (cx - bx) * (y - cy)) / den, l2 = ((cy - ay) * (x - cx) + (ax - cx) * (y - cy)) / den, l3 = 1 - l1 - l2;
      if (l1 < 0 || l2 < 0 || l3 < 0) continue;
      cruz[i + j * NX].push(l1 * P[a + 2] + l2 * P[b + 2] + l3 * P[c + 2]);
    }
  }
  for (let c = 0; c < NXY; c++) {
    const zs = cruz[c]; if (zs.length < 2) continue; zs.sort((x, y) => x - y);
    for (let t = 0; t + 1 < zs.length; t += 2) {
      const k0 = Math.max(0, Math.ceil((zs[t] - org[2]) / h - 0.5)), k1 = Math.min(NZ - 1, Math.floor((zs[t + 1] - org[2]) / h - 0.5));
      for (let k = k0; k <= k1; k++) dentro[c + k * NXY] = 1;
    }
  }
  cruz.length = 0;

  // ---------- cor da casca: votos por voxel ----------
  progresso?.("Espalhando as cores para dentro…");
  const votos = new Uint16Array(NV * nCores);
  const vox = (x: number, y: number, z: number) => vid(Math.min(NX - 1, Math.max(0, Math.floor((x - org[0]) / h))), Math.min(NY - 1, Math.max(0, Math.floor((y - org[1]) / h))), Math.min(NZ - 1, Math.max(0, Math.floor((z - org[2]) / h))));
  for (let f = 0; f < nf; f++) {
    const a = I[f * 3] * 3, b = I[f * 3 + 1] * 3, c = I[f * 3 + 2] * 3; const r = rotulos[f];
    const v = vox((P[a] + P[b] + P[c]) / 3, (P[a + 1] + P[b + 1] + P[c + 1]) / 3, (P[a + 2] + P[b + 2] + P[c + 2]) / 3);
    if (votos[v * nCores + r] < 65000) votos[v * nCores + r]++;
  }
  const cor = new Int8Array(NV).fill(-1);
  let fila = new Int32Array(NV); let ini = 0, fim = 0;
  for (let v = 0; v < NV; v++) {
    let best = -1, bc = 0; for (let r = 0; r < nCores; r++) if (votos[v * nCores + r] > bc) { bc = votos[v * nCores + r]; best = r; }
    if (best >= 0) { cor[v] = best; fila[fim++] = v; }
  }
  const viz6 = (v: number, fn: (u: number) => void) => {
    const i = v % NX, j = ((v / NX) | 0) % NY, k = (v / NXY) | 0;
    if (i > 0) fn(v - 1); if (i < NX - 1) fn(v + 1); if (j > 0) fn(v - NX); if (j < NY - 1) fn(v + NX); if (k > 0) fn(v - NXY); if (k < NZ - 1) fn(v + NXY);
  };
  while (ini < fim) { const v = fila[ini++]; viz6(v, (u) => { if (cor[u] < 0) { cor[u] = cor[v]; fila[fim++] = u; } }); }

  // ---------- componentes internas por cor ----------
  progresso?.("Separando regiões e juntando manchas pequenas…");
  const comp = new Int32Array(NV).fill(-1); const tamanho: number[] = []; const corComp: number[] = [];
  for (let v = 0; v < NV; v++) {
    if (!dentro[v] || comp[v] >= 0) continue;
    const id = tamanho.length; let n = 0; ini = 0; fim = 0; fila[fim++] = v; comp[v] = id;
    while (ini < fim) { const x = fila[ini++]; n++; viz6(x, (u) => { if (dentro[u] && comp[u] < 0 && cor[u] === cor[v]) { comp[u] = id; fila[fim++] = u; } }); }
    tamanho.push(n); corComp.push(cor[v]);
  }
  // vizinhança entre componentes (contagem de faces de contato)
  const viz = new Map<number, Map<number, number>>();
  const addViz = (a: number, b: number) => { let mp = viz.get(a); if (!mp) viz.set(a, (mp = new Map())); mp.set(b, (mp.get(b) ?? 0) + 1); };
  for (let v = 0; v < NV; v++) {
    if (comp[v] < 0) continue; const a = comp[v];
    for (const u of [v + 1, v + NX, v + NXY]) if (u < NV && comp[u] >= 0 && comp[u] !== a) { addViz(a, comp[u]); addViz(comp[u], a); }
  }
  // union-find: junta componentes pequenas na vizinha de maior contato
  const pai = tamanho.map((_, i) => i); const raiz = (x: number): number => (pai[x] === x ? x : (pai[x] = raiz(pai[x])));
  const minVox = Math.max(8, (o.volumeMinCm3 * 1000) / h ** 3);
  const ordem = tamanho.map((_, i) => i).sort((a, b) => tamanho[a] - tamanho[b]);
  for (const c0 of ordem) {
    const c = raiz(c0); if (tamanho[c] >= minVox) continue;
    const mp = viz.get(c); if (!mp || mp.size === 0) continue; // ilha solta: fica como está
    let alvo = -1, bc = -1; for (const [d, n] of mp) { const rd = raiz(d); if (rd !== c && n > bc) { bc = n; alvo = rd; } }
    if (alvo < 0) continue;
    pai[c] = alvo; tamanho[alvo] += tamanho[c];
    const ma = viz.get(alvo) ?? new Map<number, number>();
    for (const [d, n] of mp) { const rd = raiz(d); if (rd !== alvo) { ma.set(rd, (ma.get(rd) ?? 0) + n); const md = viz.get(rd); if (md) { md.delete(c); md.set(alvo, (md.get(alvo) ?? 0) + n); } } }
    ma.delete(c); viz.set(alvo, ma); viz.delete(c);
  }
  // numeração final e regiões adjacentes da mesma cor viram uma só
  const final = new Map<number, number>(); const corFinal: number[] = []; const volVox: number[] = [];
  for (let v = 0; v < NV; v++) if (comp[v] >= 0) {
    const r = raiz(comp[v]); let id = final.get(r);
    if (id === undefined) { id = corFinal.length; final.set(r, id); corFinal.push(corComp[r]); volVox.push(0); }
    comp[v] = id; volVox[id]++;
  }
  // regiões vizinhas de mesma cor (depois das fusões) são unidas
  const pai2 = corFinal.map((_, i) => i); const r2 = (x: number): number => (pai2[x] === x ? x : (pai2[x] = r2(pai2[x])));
  for (let v = 0; v < NV; v++) {
    const a = comp[v]; if (a < 0) continue;
    for (const u of [v + 1, v + NX, v + NXY]) if (u < NV && comp[u] >= 0 && comp[u] !== a && corFinal[comp[u]] === corFinal[a]) { const x = r2(a), y = r2(comp[u]); if (x !== y) pai2[y] = x; }
  }
  const renum = new Map<number, number>(); const corP: number[] = [];
  for (let i = 0; i < corFinal.length; i++) { const r = r2(i); if (!renum.has(r)) { renum.set(r, corP.length); corP.push(corFinal[r]); } }
  const nP = corP.length;
  for (let v = 0; v < NV; v++) if (comp[v] >= 0) comp[v] = renum.get(r2(comp[v]))!;
  if (nP > 24) avisos.push(`Saíram ${nP} partes: aumente o tamanho mínimo de parte para juntar mais.`);

  // profundidade (distância até fora, em voxels) para escolher onde cabem pinos
  const prof = new Uint16Array(NV); ini = 0; fim = 0;
  for (let v = 0; v < NV; v++) if (!dentro[v]) { prof[v] = 0; fila[fim++] = v; } else prof[v] = 65535;
  while (ini < fim) { const v = fila[ini++]; viz6(v, (u) => { if (prof[u] > prof[v] + 1) { prof[u] = prof[v] + 1; fila[fim++] = u; } }); }

  // estende o rótulo das partes para fora da casca (para a interseção com o modelo pegar a superfície toda)
  const parte = new Int16Array(NV).fill(-1); ini = 0; fim = 0;
  for (let v = 0; v < NV; v++) if (comp[v] >= 0) { parte[v] = comp[v]; fila[fim++] = v; }
  while (ini < fim) { const v = fila[ini++]; viz6(v, (u) => { if (parte[u] < 0) { parte[u] = parte[v]; fila[fim++] = u; } }); }
  fila = new Int32Array(0);

  // ---------- pinos: um ou dois por par de partes que se encostam ----------
  progresso?.("Procurando onde cabem os pinos…");
  type Face = { x: number; y: number; z: number; nx: number; ny: number; nz: number; d: number };
  const contatos = new Map<string, Face[]>();
  for (let v = 0; v < NV; v++) {
    const a = comp[v]; if (a < 0) continue;
    const i = v % NX, j = ((v / NX) | 0) % NY, k = (v / NXY) | 0;
    for (const [du, dx, dy, dz] of [[1, 1, 0, 0], [NX, 0, 1, 0], [NXY, 0, 0, 1]] as const) {
      const u = v + du; if (u >= NV) continue; const b = comp[u]; if (b < 0 || b === a) continue;
      const [p, q, s] = a < b ? [a, b, 1] : [b, a, -1];
      const chave = `${p}-${q}`; let l = contatos.get(chave); if (!l) contatos.set(chave, (l = []));
      l.push({ x: org[0] + (i + 0.5 + dx / 2) * h, y: org[1] + (j + 0.5 + dy / 2) * h, z: org[2] + (k + 0.5 + dz / 2) * h, nx: dx * s, ny: dy * s, nz: dz * s, d: Math.min(prof[v], prof[u]) });
    }
  }
  const furos: Manifold[][] = Array.from({ length: nP }, () => []);
  const juntas: JuntaCor[] = []; let pinosSoltos = 0; const diamPinos: number[] = [];
  const parteEm = (x: number, y: number, z: number) => {
    const i = Math.floor((x - org[0]) / h), j = Math.floor((y - org[1]) / h), k = Math.floor((z - org[2]) / h);
    if (i < 0 || j < 0 || k < 0 || i >= NX || j >= NY || k >= NZ) return -1; const v = vid(i, j, k); return dentro[v] ? comp[v] : -1;
  };
  for (const [chave, faces] of contatos) {
    const [a, b] = chave.split("-").map(Number);
    const area = faces.length * h * h;
    const nPinos = area > 600 ? 2 : 1; const usados: Face[] = [];
    let diam = 0;
    const cand = faces.slice().sort((p, q) => q.d - p.d).slice(0, 60);
    for (const f of cand) {
      if (usados.length >= nPinos) break;
      if (usados.some((u) => Math.hypot(u.x - f.x, u.y - f.y, u.z - f.z) < 4 * o.pinoDiamMm)) continue;
      // normal média do contato em volta do ponto
      let nx = 0, ny = 0, nz = 0; const R = 2.5 * o.pinoDiamMm;
      for (const g of faces) if (Math.abs(g.x - f.x) < R && Math.abs(g.y - f.y) < R && Math.abs(g.z - f.z) < R) { nx += g.nx; ny += g.ny; nz += g.nz; }
      const nn = Math.hypot(nx, ny, nz); if (nn < 1e-6) continue; nx /= nn; ny /= nn; nz /= nn;
      for (const d of [o.pinoDiamMm, 5, 4, 3]) {
        if (d > o.pinoDiamMm) continue;
        const L = Math.min(o.pinoAlturaMm, d * 1.2) + 0.5, rW = d / 2 + o.folgaMm + PAREDE;
        // amostra o cilindro com parede: lado de a precisa estar em a, lado de b em b
        let ok = true;
        const e1 = Math.abs(nx) < 0.9 ? [1, 0, 0] : [0, 1, 0];
        const u1 = [ny * e1[2] - nz * e1[1], nz * e1[0] - nx * e1[2], nx * e1[1] - ny * e1[0]]; const un = Math.hypot(...u1); u1[0] /= un; u1[1] /= un; u1[2] /= un;
        const u2 = [ny * u1[2] - nz * u1[1], nz * u1[0] - nx * u1[2], nx * u1[1] - ny * u1[0]];
        for (let t = -L - 0.8; t <= L + 0.8 && ok; t += Math.min(h, 1)) for (let ang = 0; ang < 12 && ok; ang++) for (const rr of [0, rW]) {
          const ca = Math.cos((ang * Math.PI) / 6) * rr, sa = Math.sin((ang * Math.PI) / 6) * rr;
          const x = f.x + nx * t + u1[0] * ca + u2[0] * sa, y = f.y + ny * t + u1[1] * ca + u2[1] * sa, z = f.z + nz * t + u1[2] * ca + u2[2] * sa;
          const pt = parteEm(x, y, z); const quer = t < -h ? a : t > h ? b : -2;
          if (pt < 0 || (quer >= 0 && pt !== quer)) ok = false;
          if (rr === 0) break;
        }
        if (!ok) continue;
        // furo sextavado ao longo da normal (mesma forma nas duas partes, para o pino alinhar)
        const rF = d / 2 + o.folgaMm / Math.cos(Math.PI / 6);
        const cil = w.Manifold.cylinder(2 * L, rF, rF, 6, true);
        const mat = alinharZ([nx, ny, nz], [f.x, f.y, f.z]);
        const furo = cil.transform(mat); cil.delete();
        furos[a].push(furo); furos[b].push(furo); // mesmo objeto nas duas listas; apagado no fim
        usados.push(f); diam = d; break;
      }
    }
    if (usados.length) { pinosSoltos += usados.length; diamPinos.push(...usados.map(() => diam)); }
    juntas.push({ a: `parte${a + 1}`, b: `parte${b + 1}`, pinos: usados.length, diamMm: diam });
  }

  // ---------- sólidos de cada parte ----------
  const { modelo } = criarManifold(w, m);
  const val = (i: number, j: number, k: number, p: number) => {
    i = Math.min(NX - 1, Math.max(0, i)); j = Math.min(NY - 1, Math.max(0, j)); k = Math.min(NZ - 1, Math.max(0, k));
    return parte[vid(i, j, k)] === p ? 1 : -1;
  };
  const pecas: PecaCor[] = [];
  const furosApagar = new Set<Manifold>(); furos.forEach((l) => l.forEach((f) => furosApagar.add(f)));
  for (let p = 0; p < nP; p++) {
    progresso?.(`Gerando a parte ${p + 1} de ${nP}…`);
    // caixa da parte (voxels internos) com folga
    let b0 = [NX, NY, NZ], b1 = [0, 0, 0];
    for (let v = 0; v < NV; v++) if (comp[v] === p) {
      const i = v % NX, j = ((v / NX) | 0) % NY, k = (v / NXY) | 0;
      b0 = [Math.min(b0[0], i), Math.min(b0[1], j), Math.min(b0[2], k)]; b1 = [Math.max(b1[0], i), Math.max(b1[1], j), Math.max(b1[2], k)];
    }
    const lo = b0.map((x, t) => org[t] + (x - 2) * h) as [number, number, number], hi = b1.map((x, t) => org[t] + (x + 3) * h) as [number, number, number];
    const sdf = ([x, y, z]: number[]) => {
      const fx = (x - org[0]) / h - 0.5, fy = (y - org[1]) / h - 0.5, fz = (z - org[2]) / h - 0.5;
      const i = Math.floor(fx), j = Math.floor(fy), k = Math.floor(fz); const tx = fx - i, ty = fy - j, tz = fz - k;
      let s = 0;
      for (let c = 0; c < 8; c++) { const di = c & 1, dj = (c >> 1) & 1, dk = (c >> 2) & 1; s += (di ? tx : 1 - tx) * (dj ? ty : 1 - ty) * (dk ? tz : 1 - tz) * val(i + di, j + dj, k + dk, p); }
      return s * h;
    };
    const regiao = w.Manifold.levelSet(sdf as (p: [number, number, number]) => number, { min: lo, max: hi }, h);
    let s = modelo.intersect(regiao); regiao.delete();
    if (furos[p].length) { const t = w.Manifold.difference([s, ...furos[p]]); s.delete(); s = t; }
    const partesSoltas = s.decompose();
    // farelos da interseção (pontas finas) saem; fica o maior pedaço e os pedaços relevantes
    let mantida: Manifold | null = null;
    for (const c of partesSoltas) { if (c.volume() < 20) { c.delete(); continue; } if (!mantida) mantida = c; else { const u: Manifold = mantida.add(c); mantida.delete(); c.delete(); mantida = u; } }
    s.delete();
    if (!mantida) continue;
    const bbOrig = mantida.boundingBox();
    const centro: [number, number, number] = [0, 1, 2].map((t) => (bbOrig.min[t] + bbOrig.max[t]) / 2) as [number, number, number];
    // melhor orientação: maior área apoiada na mesa
    let melhor = { rot: [0, 0, 0] as [number, number, number], apoio: -1 };
    for (const rot of [[0, 0, 0], [180, 0, 0], [90, 0, 0], [-90, 0, 0], [0, 90, 0], [0, -90, 0]] as [number, number, number][]) {
      const r = mantida.rotate(rot); const mesh = r.getMesh(); r.delete();
      const ap = areaApoiada(mesh.vertProperties, mesh.triVerts, mesh.numProp);
      if (ap > melhor.apoio * 1.05) melhor = { rot, apoio: ap };
    }
    const r = mantida.rotate(melhor.rot); mantida.delete();
    const bb = r.boundingBox();
    const t = r.translate([-(bb.min[0] + bb.max[0]) / 2, -(bb.min[1] + bb.max[1]) / 2, -bb.min[2]]); r.delete();
    const mesh = t.getMesh(); const vol = t.volume(); t.delete();
    const pos = new Float32Array(mesh.triVerts.length ? (mesh.vertProperties.length / mesh.numProp) * 3 : 0);
    for (let i = 0, q = 0; i < mesh.vertProperties.length; i += mesh.numProp, q += 3) { pos[q] = mesh.vertProperties[i]; pos[q + 1] = mesh.vertProperties[i + 1]; pos[q + 2] = mesh.vertProperties[i + 2]; }
    pecas.push({
      nome: `parte${p + 1}`, filamento: corP[p], malha: { pos, idx: mesh.triVerts.slice() }, volumeCm3: Math.round(vol / 100) / 10,
      dimensoesMm: [0, 1, 2].map((k) => Math.round((bb.max[k] - bb.min[k]) * 10) / 10) as [number, number, number],
      apoioCm2: Math.round(melhor.apoio / 10) / 10, centro, rot: melhor.rot,
    });
  }
  modelo.delete(); furosApagar.forEach((f) => f.delete());
  // renumera pelas partes que sobraram
  const nomes = new Map(pecas.map((pc, i) => [pc.nome, `parte${i + 1}`]));
  pecas.forEach((pc) => { pc.nome = nomes.get(pc.nome)!; });
  const juntasOk = juntas.filter((j) => nomes.has(j.a) && nomes.has(j.b)).map((j) => ({ ...j, a: nomes.get(j.a)!, b: nomes.get(j.b)! }));
  const semPino = juntasOk.filter((j) => j.pinos === 0);
  if (semPino.length) avisos.push(`${semPino.length} contato(s) fino(s) demais para pino: ${semPino.map((j) => `${j.a}+${j.b}`).join(", ")}. Cole direto com cola instantânea.`);
  if (pecas.some((pc) => pc.apoioCm2 < 1)) avisos.push("Algumas partes têm pouca área plana para apoiar: ligue suportes no fatiador (suporte em árvore).");
  return { pecas, juntas: juntasOk, pinosSoltos, avisos, diamPinos };
}

/** Área (mm²) de faces voltadas para baixo encostadas na mesa (até 0,3 mm acima do ponto mais baixo). */
function areaApoiada(vp: Float32Array, tv: Uint32Array, np: number): number {
  let zmin = Infinity; for (let i = 2; i < vp.length; i += np) zmin = Math.min(zmin, vp[i]);
  let a = 0;
  for (let f = 0; f < tv.length; f += 3) {
    const p = tv[f] * np, q = tv[f + 1] * np, r = tv[f + 2] * np;
    if (vp[p + 2] > zmin + 0.3 || vp[q + 2] > zmin + 0.3 || vp[r + 2] > zmin + 0.3) continue;
    const ux = vp[q] - vp[p], uy = vp[q + 1] - vp[p + 1], vx = vp[r] - vp[p], vy = vp[r + 1] - vp[p + 1];
    const nz = ux * vy - uy * vx; if (nz < 0) a += -nz / 2; // normal para baixo
  }
  return a;
}

/** Matriz 4x3 (coluna maior, como o Manifold espera) que leva o eixo Z para a direção n e a origem para c. */
function alinharZ(n: number[], c: number[]): [number, number, number, number, number, number, number, number, number, number, number, number, number, number, number, number] {
  const z = n; const e = Math.abs(z[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  let x = [e[1] * z[2] - e[2] * z[1], e[2] * z[0] - e[0] * z[2], e[0] * z[1] - e[1] * z[0]]; const xn = Math.hypot(...x); x = x.map((t) => t / xn);
  const y = [z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]];
  return [x[0], x[1], x[2], 0, y[0], y[1], y[2], 0, z[0], z[1], z[2], 0, c[0], c[1], c[2], 1];
}

/** Pino solto sextavado para os furos (comprimento = profundidade dos dois furos menos folga). */
export function malhaPinoCor(w: Wasm, d: number, o: OpcoesPorCor): Malha {
  const L = Math.min(o.pinoAlturaMm, d * 1.2) + 0.5;
  const s = w.Manifold.cylinder(2 * L - 0.6, d / 2, d / 2, 6);
  const mesh = s.getMesh(); s.delete();
  return { pos: mesh.vertProperties.slice(), idx: mesh.triVerts.slice() };
}
