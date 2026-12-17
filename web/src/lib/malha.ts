/**
 * Reparo e exportação de malha para impressão FDM — roda no navegador, sem servidor.
 * Porta enxuta do pipeline/mesh_check.py: solda vértices (fecha as costuras de UV), remove faces
 * degeneradas, fecha furos pequenos, corrige o sentido das normais, gira (Y para cima → Z para cima),
 * escala para a altura pedida e apoia na mesa (z = 0).
 */
import { zipSync, strToU8 } from "fflate";

export interface Malha { pos: Float32Array; idx: Uint32Array; /** face de origem (antes do reparo); SEM_ORIGEM em faces criadas */ origem?: Uint32Array }
export const SEM_ORIGEM = 0xffffffff;

export interface Relatorio {
  vertices: number;
  faces: number;
  arestasAbertas: number;
  arestasNaoManifold: number;
  furosFechados: number;
  corpos: number;
  volumeValido: boolean;
  dimensoesMm: [number, number, number];
  volumeCm3: number;
  alertas: string[];
}

/** Solda vértices coincidentes (tolerância relativa ao tamanho do modelo). */
export function soldar(pos: Float32Array, idx?: Uint32Array | null): Malha {
  const n = pos.length / 3;
  let min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) {
    const v = pos[i * 3 + k]; if (v < min[k]) min[k] = v; if (v > max[k]) max[k] = v;
  }
  const diag = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) || 1;
  const q = 1 / (diag * 1e-6);
  const mapa = new Map<string, number>();
  const novoPos: number[] = [];
  const remap = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    const chave = `${Math.round(x * q)},${Math.round(y * q)},${Math.round(z * q)}`;
    let j = mapa.get(chave);
    if (j === undefined) { j = novoPos.length / 3; mapa.set(chave, j); novoPos.push(x, y, z); }
    remap[i] = j;
  }
  const origem = idx ?? Uint32Array.from({ length: n }, (_, i) => i);
  const faces: number[] = []; const de: number[] = [];
  const vistas = new Set<string>();
  for (let f = 0; f < origem.length; f += 3) {
    const a = remap[origem[f]], b = remap[origem[f + 1]], c = remap[origem[f + 2]];
    if (a === b || b === c || a === c) continue; // degenerada
    const t = [a, b, c].sort((p, q) => p - q).join(",");
    if (vistas.has(t)) continue;                   // duplicada
    vistas.add(t); faces.push(a, b, c); de.push(f / 3);
  }
  return { pos: Float32Array.from(novoPos), idx: Uint32Array.from(faces), origem: Uint32Array.from(de) };
}

/** Mapa de arestas dirigidas → usado para achar bordas abertas e arestas com mais de 2 faces. */
function arestas(m: Malha) {
  const nv = m.pos.length / 3;
  const cont = new Map<number, number>();        // aresta não dirigida → nº de faces
  const dirigida = new Map<number, number>();    // aresta dirigida a→b → b (para seguir laços de borda)
  for (let f = 0; f < m.idx.length; f += 3) for (let k = 0; k < 3; k++) {
    const a = m.idx[f + k], b = m.idx[f + ((k + 1) % 3)];
    const u = Math.min(a, b) * nv + Math.max(a, b);
    cont.set(u, (cont.get(u) ?? 0) + 1);
    dirigida.set(a * nv + b, b);
  }
  return { nv, cont, dirigida };
}

/** Fecha furos: segue cada laço de borda e triangula em leque a partir do centroide. */
export function fecharFuros(m: Malha, maxArestasPorFuro = 2000): { malha: Malha; fechados: number } {
  const { nv, cont, dirigida } = arestas(m);
  // arestas de borda dirigidas no sentido oposto ao da face (o furo "vê" a borda invertida)
  const proximo = new Map<number, number>();
  for (const [u, c] of cont) if (c === 1) {
    const a = Math.floor(u / nv), b = u % nv;
    if (dirigida.has(a * nv + b)) proximo.set(b, a); else proximo.set(a, b);
  }
  const pos = Array.from(m.pos); const idx = Array.from(m.idx);
  const origem = m.origem ? Array.from(m.origem) : null;
  let fechados = 0;
  const usados = new Set<number>();
  for (const inicio of proximo.keys()) {
    if (usados.has(inicio)) continue;
    const laco: number[] = []; let v = inicio; let ok = true;
    while (true) {
      laco.push(v); usados.add(v);
      const w = proximo.get(v);
      if (w === undefined || laco.length > maxArestasPorFuro) { ok = false; break; }
      if (w === inicio) break;
      if (usados.has(w)) { ok = false; break; }
      v = w;
    }
    if (!ok || laco.length < 3) continue;
    let cx = 0, cy = 0, cz = 0;
    for (const p of laco) { cx += m.pos[p * 3]; cy += m.pos[p * 3 + 1]; cz += m.pos[p * 3 + 2]; }
    const c = pos.length / 3; pos.push(cx / laco.length, cy / laco.length, cz / laco.length);
    for (let i = 0; i < laco.length; i++) { idx.push(laco[i], laco[(i + 1) % laco.length], c); origem?.push(SEM_ORIGEM); }
    fechados++;
  }
  return { malha: { pos: Float32Array.from(pos), idx: Uint32Array.from(idx), origem: origem ? Uint32Array.from(origem) : undefined }, fechados };
}

export function volume(m: Malha): number {
  let v = 0; const p = m.pos;
  for (let f = 0; f < m.idx.length; f += 3) {
    const a = m.idx[f] * 3, b = m.idx[f + 1] * 3, c = m.idx[f + 2] * 3;
    v += (p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1])
      - p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c])
      + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c])) / 6;
  }
  return v;
}

function contarCorpos(m: Malha): number {
  const nv = m.pos.length / 3; const pai = Int32Array.from({ length: nv }, (_, i) => i);
  const raiz = (x: number): number => { while (pai[x] !== x) { pai[x] = pai[pai[x]]; x = pai[x]; } return x; };
  for (let f = 0; f < m.idx.length; f += 3) {
    const a = raiz(m.idx[f]); pai[raiz(m.idx[f + 1])] = a; pai[raiz(m.idx[f + 2])] = a;
  }
  const usados = new Set<number>(); for (const i of m.idx) usados.add(raiz(i));
  return usados.size;
}

export interface Opcoes { alturaMm: number; yParaCima: boolean; giroZGraus: number }

/** Pipeline completo: soldar → fechar furos → orientar → escalar → apoiar na mesa → relatório. */
export function prepararParaImpressao(pos: Float32Array, idx: Uint32Array | null, o: Opcoes): { malha: Malha; relatorio: Relatorio } {
  let m = soldar(pos, idx);
  const r1 = fecharFuros(m); m = r1.malha;

  // orientação: Y para cima (GLB) → Z para cima (fatiador), depois giro em Z
  const g = (o.giroZGraus * Math.PI) / 180, cg = Math.cos(g), sg = Math.sin(g);
  const p = m.pos;
  for (let i = 0; i < p.length; i += 3) {
    let x = p[i], y = p[i + 1], z = p[i + 2];
    if (o.yParaCima) { const ny = -z, nz = y; y = ny; z = nz; }
    p[i] = x * cg - y * sg; p[i + 1] = x * sg + y * cg; p[i + 2] = z;
  }
  // escala para a altura e apoio na mesa
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i += 3) for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], p[i + k]); max[k] = Math.max(max[k], p[i + k]); }
  const s = o.alturaMm / ((max[2] - min[2]) || 1);
  const cx = (min[0] + max[0]) / 2, cy = (min[1] + max[1]) / 2;
  for (let i = 0; i < p.length; i += 3) { p[i] = (p[i] - cx) * s; p[i + 1] = (p[i + 1] - cy) * s; p[i + 2] = (p[i + 2] - min[2]) * s; }

  // normais para fora: volume deve ser positivo
  let vol = volume(m);
  if (vol < 0) { for (let f = 0; f < m.idx.length; f += 3) { const t = m.idx[f + 1]; m.idx[f + 1] = m.idx[f + 2]; m.idx[f + 2] = t; } vol = -vol; }

  const { cont } = arestas(m);
  let abertas = 0, naoManifold = 0;
  for (const c of cont.values()) { if (c === 1) abertas++; else if (c > 2) naoManifold++; }
  const corpos = contarCorpos(m);
  const dims: [number, number, number] = [(max[0] - min[0]) * s, (max[1] - min[1]) * s, o.alturaMm].map((d) => Math.round(d * 10) / 10) as [number, number, number];
  const alertas: string[] = [];
  if (abertas) alertas.push(`${abertas} arestas abertas: a malha não fechou por completo. O fatiador pode reparar, mas confira a prévia.`);
  if (naoManifold) alertas.push(`${naoManifold} arestas com mais de duas faces (geometria cruzada).`);
  if (corpos > 1) alertas.push(`${corpos} corpos separados: peças soltas podem cair durante a impressão.`);
  if (dims[0] > 256 || dims[1] > 256 || dims[2] > 256) alertas.push("Maior que a mesa da Bambu A1 (256 mm).");
  return {
    malha: m,
    relatorio: {
      vertices: m.pos.length / 3, faces: m.idx.length / 3, arestasAbertas: abertas, arestasNaoManifold: naoManifold,
      furosFechados: r1.fechados, corpos, volumeValido: abertas === 0 && naoManifold === 0,
      dimensoesMm: dims, volumeCm3: Math.round(vol / 100) / 10, alertas,
    },
  };
}

/** STL binário. */
export function exportarSTL(m: Malha): ArrayBuffer {
  const nf = m.idx.length / 3; const buf = new ArrayBuffer(84 + nf * 50); const dv = new DataView(buf);
  new Uint8Array(buf, 0, 80).set(strToU8("Imperium 3D Studio".padEnd(80, " ")));
  dv.setUint32(80, nf, true);
  const p = m.pos; let o = 84;
  for (let f = 0; f < m.idx.length; f += 3) {
    const a = m.idx[f] * 3, b = m.idx[f + 1] * 3, c = m.idx[f + 2] * 3;
    const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
    const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz) || 1; nx /= l; ny /= l; nz /= l;
    for (const v of [nx, ny, nz, p[a], p[a + 1], p[a + 2], p[b], p[b + 1], p[b + 2], p[c], p[c + 1], p[c + 2]]) { dv.setFloat32(o, v, true); o += 4; }
    dv.setUint16(o, 0, true); o += 2;
  }
  return buf;
}

/** 3MF mínimo (núcleo da especificação) — abre no Bambu Studio, Orca e PrusaSlicer. */
export function exportar3MF(m: Malha, nome = "modelo"): Uint8Array {
  const partes: string[] = [];
  partes.push(`<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="pt-BR" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">`);
  partes.push(`<metadata name="Title">${nome.replace(/[<&"]/g, "")}</metadata><metadata name="Application">Imperium 3D Studio</metadata>`);
  partes.push(`<resources><object id="1" type="model"><mesh><vertices>`);
  const p = m.pos; const linhas: string[] = [];
  for (let i = 0; i < p.length; i += 3) linhas.push(`<vertex x="${p[i].toFixed(4)}" y="${p[i + 1].toFixed(4)}" z="${p[i + 2].toFixed(4)}"/>`);
  partes.push(linhas.join("")); linhas.length = 0;
  partes.push(`</vertices><triangles>`);
  for (let f = 0; f < m.idx.length; f += 3) linhas.push(`<triangle v1="${m.idx[f]}" v2="${m.idx[f + 1]}" v3="${m.idx[f + 2]}"/>`);
  partes.push(linhas.join(""));
  partes.push(`</triangles></mesh></object></resources><build><item objectid="1"/></build></model>`);
  return zipSync({
    "[Content_Types].xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>`),
    "_rels/.rels": strToU8(`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>`),
    "3D/3dmodel.model": strToU8(partes.join("")),
  }, { level: 6 });
}

/** Estimativa grosseira de filamento (PLA 1,24 g/cm³), só até o fatiador dar o número real. */
export function estimarGramas(r: Relatorio, preenchimentoPct = 15, paredesMm = 1.2): number {
  const [x, y, z] = r.dimensoesMm;
  const area = 2 * (x * y + y * z + x * z) * 0.9; // calibrado no caso 1 (figura 15 cm ≈ 94 g c/ suporte no PrusaSlicer)
  const casca = Math.min(r.volumeCm3, (area * paredesMm) / 1000);
  const miolo = Math.max(0, r.volumeCm3 - casca) * (preenchimentoPct / 100);
  return Math.round((casca + miolo) * 1.24);
}

/** Um item do arquivo unificado: malha já apoiada em z = 0 e cor por face (ou uma só cor). */
export interface ItemUnificado { nome: string; malha: Malha; rotulos?: Uint8Array | null; filamento?: number }

/** Arruma as peças lado a lado numa mesa de `mesaMm` (fileiras), sem sobrepor. Devolve o deslocamento XY de cada uma. */
export function arrumarNaMesa(itens: ItemUnificado[], mesaMm = 256, espaco = 6): [number, number][] {
  const caixas = itens.map((it) => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; const p = it.malha.pos;
    for (let i = 0; i < p.length; i += 3) { x0 = Math.min(x0, p[i]); x1 = Math.max(x1, p[i]); y0 = Math.min(y0, p[i + 1]); y1 = Math.max(y1, p[i + 1]); }
    return { x0, y0, w: x1 - x0, h: y1 - y0 };
  });
  const ordem = caixas.map((_, i) => i).sort((a, b) => caixas[b].h - caixas[a].h);
  const desl: [number, number][] = new Array(itens.length);
  let x = espaco, y = espaco, alturaFila = 0;
  for (const i of ordem) {
    const c = caixas[i];
    if (x + c.w > mesaMm - espaco && x > espaco) { x = espaco; y += alturaFila + espaco; alturaFila = 0; }
    desl[i] = [x - c.x0, y - c.y0];
    x += c.w + espaco; alturaFila = Math.max(alturaFila, c.h);
  }
  return desl;
}

/**
 * 3MF único com todas as peças como objetos separados, já arrumadas na mesa, e a cor de cada
 * triângulo pelo material padrão do 3MF (basematerials + pid/p1). Os fatiadores que leem cor de
 * 3MF padrão (Bambu Studio recente, Orca) abrem com as cores; os outros abrem só a forma.
 */
export function exportar3MFUnificado(itens: ItemUnificado[], cores: string[], nome = "modelo"): Uint8Array {
  const desl = arrumarNaMesa(itens);
  const x: string[] = [];
  x.push(`<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="pt-BR" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">`);
  x.push(`<metadata name="Title">${nome.replace(/[<&"]/g, "")}</metadata><metadata name="Application">Imperium 3D Studio</metadata><resources>`);
  const MAT = 1;
  x.push(`<basematerials id="${MAT}">${cores.map((c, i) => `<base name="Filamento ${i + 1}" displaycolor="${c.toUpperCase()}FF"/>`).join("")}</basematerials>`);
  itens.forEach((it, k) => {
    const id = k + 2; const [dx, dy] = desl[k]; const p = it.malha.pos, I = it.malha.idx;
    const pad = it.filamento ?? 0;
    x.push(`<object id="${id}" type="model" name="${it.nome.replace(/[<&"]/g, "")}" pid="${MAT}" pindex="${pad}"><mesh><vertices>`);
    const l: string[] = [];
    for (let i = 0; i < p.length; i += 3) l.push(`<vertex x="${(p[i] + dx).toFixed(3)}" y="${(p[i + 1] + dy).toFixed(3)}" z="${p[i + 2].toFixed(3)}"/>`);
    x.push(l.join("")); l.length = 0; x.push(`</vertices><triangles>`);
    for (let f = 0; f < I.length / 3; f++) {
      const c = it.rotulos ? it.rotulos[f] : pad;
      l.push(c === pad ? `<triangle v1="${I[f * 3]}" v2="${I[f * 3 + 1]}" v3="${I[f * 3 + 2]}"/>` : `<triangle v1="${I[f * 3]}" v2="${I[f * 3 + 1]}" v3="${I[f * 3 + 2]}" pid="${MAT}" p1="${c}"/>`);
    }
    x.push(l.join("")); x.push(`</triangles></mesh></object>`);
  });
  x.push(`</resources><build>${itens.map((_, k) => `<item objectid="${k + 2}"/>`).join("")}</build></model>`);
  return zipSync({
    "[Content_Types].xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>`),
    "_rels/.rels": strToU8(`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>`),
    "3D/3dmodel.model": strToU8(x.join("")),
  }, { level: 6 });
}

/** OBJ + MTL únicos com todas as peças (um "o" por peça), arrumadas na mesa; caminho garantido de cores no Bambu Studio. */
export function arquivosOBJUnificado(itens: ItemUnificado[], cores: string[], nome = "modelo"): Record<string, Uint8Array> {
  const base = nome.replace(/[^\w-]+/g, "_") || "modelo";
  const desl = arrumarNaMesa(itens);
  const mtl = cores.map((c, i) => { const [R, G, B] = [1, 3, 5].map((j) => parseInt(c.slice(j, j + 2), 16) / 255); return `newmtl filamento${i + 1}\nKd ${R.toFixed(4)} ${G.toFixed(4)} ${B.toFixed(4)}\n`; }).join("\n");
  const l: string[] = [`# Imperium 3D Studio — ${itens.length} peça(s), mm, Z para cima`, `mtllib ${base}.mtl`];
  let off = 0;
  itens.forEach((it, k) => {
    const [dx, dy] = desl[k]; const p = it.malha.pos, I = it.malha.idx; const pad = it.filamento ?? 0;
    l.push(`o ${it.nome.replace(/\s+/g, "_")}`);
    for (let i = 0; i < p.length; i += 3) l.push(`v ${(p[i] + dx).toFixed(3)} ${(p[i + 1] + dy).toFixed(3)} ${p[i + 2].toFixed(3)}`);
    const nf = I.length / 3;
    for (let c = 0; c < cores.length; c++) {
      let abriu = false;
      for (let f = 0; f < nf; f++) {
        if ((it.rotulos ? it.rotulos[f] : pad) !== c) continue;
        if (!abriu) { l.push(`usemtl filamento${c + 1}`); abriu = true; }
        l.push(`f ${I[f * 3] + 1 + off} ${I[f * 3 + 1] + 1 + off} ${I[f * 3 + 2] + 1 + off}`);
      }
    }
    off += p.length / 3;
  });
  return { [`${base}.obj`]: strToU8(l.join("\n") + "\n"), [`${base}.mtl`]: strToU8(mtl) };
}
