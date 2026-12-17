// Cores reais a partir da foto de referência e variações de uma cor digitada.
import { labParaHex, nomeDaCor, srgbParaLab } from "./cores";

export type CorFoto = { hex: string; pct: number; nome: string };

const de = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const hexParaLab = (hex: string) => srgbParaLab(parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16));

/**
 * Cores principais da foto (RGBA já reduzida, ~200 px). Tira o fundo por
 * inundação a partir das bordas e agrupa o resto por k-means em Lab.
 */
export function paletaDaFoto(rgba: Uint8ClampedArray, w: number, h: number, max = 8): { cores: CorFoto[]; fundo: Uint8Array } {
  const n = w * h; const lab = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { const [L, A, B] = srgbParaLab(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]); lab[i * 3] = L; lab[i * 3 + 1] = A; lab[i * 3 + 2] = B; }
  const px = (i: number) => [lab[i * 3], lab[i * 3 + 1], lab[i * 3 + 2]];

  // Fundo: mediana das bordas; cresce por vizinhos parecidos com o fundo e entre si.
  const borda: number[] = [];
  for (let x = 0; x < w; x++) borda.push(x, (h - 1) * w + x);
  for (let y = 0; y < h; y++) borda.push(y * w, y * w + w - 1);
  const med = [0, 1, 2].map((k) => { const v = borda.map((i) => lab[i * 3 + k]).sort((a, b) => a - b); return v[v.length >> 1]; });
  const fundo = new Uint8Array(n); const fila: number[] = [];
  for (const i of borda) if (!fundo[i] && de(px(i), med) < 12) { fundo[i] = 1; fila.push(i); }
  while (fila.length) {
    const i = fila.pop()!; const x = i % w, y = (i / w) | 0; const pi = px(i);
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
      const j = yy * w + xx; if (fundo[j]) continue; const pj = px(j);
      const dFundo = de(pj, med);
      if (dFundo < 6 || (dFundo < 18 && de(pj, pi) < 2.5)) { fundo[j] = 1; fila.push(j); }
    }
  }
  let frente: number[] = []; for (let i = 0; i < n; i++) if (!fundo[i]) frente.push(i);
  if (frente.length < n * 0.03) { frente = Array.from({ length: n }, (_, i) => i); fundo.fill(0); } // fundo não encontrado: usa a foto toda

  // k-means em Lab com início pelo ponto mais distante (determinístico).
  const K = 16;
  const cent: number[][] = [px(frente[frente.length >> 1])];
  const dist = new Float32Array(frente.length).fill(Infinity);
  while (cent.length < K) {
    let melhor = 0, dm = -1;
    frente.forEach((i, k) => { dist[k] = Math.min(dist[k], de(px(i), cent[cent.length - 1])); if (dist[k] > dm) { dm = dist[k]; melhor = i; } });
    if (dm < 3) break; cent.push(px(melhor));
  }
  const rot = new Int32Array(frente.length);
  for (let it = 0; it < 20; it++) {
    const soma = cent.map(() => [0, 0, 0, 0]);
    frente.forEach((i, k) => { const p = px(i); let b = 0, bd = Infinity; cent.forEach((c, j) => { const d = de(p, c); if (d < bd) { bd = d; b = j; } }); rot[k] = b; const s = soma[b]; s[0] += p[0]; s[1] += p[1]; s[2] += p[2]; s[3]++; });
    soma.forEach((s, j) => { if (s[3]) cent[j] = [s[0] / s[3], s[1] / s[3], s[2] / s[3]]; });
  }
  const grupos = cent.map((c, j) => ({ c, q: 0, j })); rot.forEach((r) => grupos[r].q++);
  // Junta a mesma cor em luz e sombra (claridade pesa pouco) e fica com o tom do
  // maior subgrupo, que é a parte bem iluminada. Descarta bordas e reflexos pequenos,
  // mas mantém detalhes pequenos de cor forte (óculos, logotipos, número de peito).
  grupos.sort((a, b) => b.q - a.q);
  const dSombra = (a: number[], b: number[]) => Math.hypot((a[0] - b[0]) * 0.35, a[1] - b[1], a[2] - b[2]);
  const finais: { c: number[]; q: number }[] = [];
  for (const g of grupos) {
    if (!g.q) continue;
    const alvo = finais.find((f) => dSombra(f.c, g.c) < 12);
    if (alvo) alvo.q += g.q; else finais.push({ c: g.c, q: g.q });
  }
  const tot = frente.length;
  const croma = (c: number[]) => Math.hypot(c[1], c[2]);
  const cores = finais.filter((f) => f.q / tot >= 0.008 || (croma(f.c) > 30 && f.q / tot >= 0.003)).slice(0, max)
    .map((f) => { const hex = labParaHex(f.c); return { hex, pct: Math.round((f.q / tot) * 1000) / 10, nome: nomeDaCor(hex) }; });
  return { cores, fundo };
}

/**
 * Para cada cor detectada no modelo 3D, a cor da foto mais próxima. A textura
 * gerada costuma vir mais escura (sombra embutida), então a diferença de
 * claridade pesa menos que a de tom.
 */
export function corrigirPelaFoto(hexModelo: string[], paleta: CorFoto[]): string[] {
  if (!paleta.length) return hexModelo;
  const pal = paleta.map((p) => ({ hex: p.hex, pct: p.pct, lab: hexParaLab(p.hex) }));
  return hexModelo.map((h) => {
    const m = hexParaLab(h); let melhor = h, bd = 50;
    // Cores que ocupam pouco da foto (bordas, reflexos, detalhes) só ganham se forem bem mais parecidas.
    for (const p of pal) { const d = Math.hypot((m[0] - p.lab[0]) * 0.5, m[1] - p.lab[1], m[2] - p.lab[2]) + 15 * (1 - Math.min(1, p.pct / 10)); if (d < bd) { bd = d; melhor = p.hex; } }
    return melhor;
  });
}

// Nomes comuns de cor em português (e alguns em inglês) → tom de referência.
const CORES_NOMEADAS: [string, string][] = [
  ["preto", "#1A1A1A"], ["branco", "#F5F5F5"], ["off-white", "#F2EFE6"], ["gelo", "#E8EEF0"], ["creme", "#F3E5AB"],
  ["cinza", "#808080"], ["cinza claro", "#C0C0C0"], ["cinza escuro", "#4A4A4A"], ["grafite", "#3C3F41"], ["prata", "#A8A9AD"],
  ["bege", "#D9C3A0"], ["areia", "#C2B280"], ["pele clara", "#F1C9A8"], ["pele", "#E0AC8A"], ["nude", "#E3BC9A"],
  ["pele morena", "#B7835F"], ["pele negra", "#6B4430"], ["caramelo", "#AF6E2D"], ["marrom", "#6B4226"], ["chocolate", "#4E2A1E"],
  ["madeira", "#A0703C"], ["vermelho", "#D32F2F"], ["vinho", "#722F37"], ["bordô", "#800020"], ["rosa", "#F48FB1"],
  ["rosa claro", "#F8C8DC"], ["rosa choque", "#FF1493"], ["pink", "#FF1493"], ["fúcsia", "#D6168B"], ["magenta", "#C2185B"],
  ["salmão", "#FA8072"], ["coral", "#FF7F50"], ["pêssego", "#FFCBA4"], ["laranja", "#F57C00"], ["terracota", "#C8553D"],
  ["cobre", "#B87333"], ["bronze", "#CD7F32"], ["dourado", "#D4AF37"], ["ouro", "#D4AF37"], ["amarelo", "#FDD835"],
  ["amarelo claro", "#FFF59D"], ["mostarda", "#D4A017"], ["verde", "#43A047"], ["verde claro", "#A5D6A7"], ["verde limão", "#9ACD32"],
  ["verde escuro", "#1B5E20"], ["verde musgo", "#556B2F"], ["verde militar", "#4B5320"], ["oliva", "#808000"], ["verde água", "#66CDAA"],
  ["menta", "#98E2B5"], ["turquesa", "#40E0D0"], ["ciano", "#00BCD4"], ["azul petróleo", "#005F6A"], ["azul", "#1E63C8"],
  ["azul claro", "#64B5F6"], ["azul bebê", "#A7C7E7"], ["celeste", "#87CEEB"], ["azul royal", "#4169E1"], ["azul marinho", "#1B2A4A"],
  ["anil", "#3F51B5"], ["índigo", "#3F3D8F"], ["roxo", "#7B1FA2"], ["lilás", "#C8A2C8"], ["lavanda", "#B497D6"], ["violeta", "#8F00FF"],
  ["black", "#1A1A1A"], ["white", "#F5F5F5"], ["gray", "#808080"], ["grey", "#808080"], ["red", "#D32F2F"], ["blue", "#1E63C8"],
  ["green", "#43A047"], ["yellow", "#FDD835"], ["orange", "#F57C00"], ["purple", "#7B1FA2"], ["brown", "#6B4226"], ["gold", "#D4AF37"], ["silver", "#A8A9AD"],
];
const sem = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();

export type BuscaCor = { base: string; nomeBase: string; nomeadas: { nome: string; hex: string }[]; linhas: { titulo: string; cores: string[] }[] };

/** Cor digitada ("azul", "verde musgo", "#ff8800") → tons nomeados parecidos e uma grade de variações. */
export function variacoesDaCor(texto: string): BuscaCor | null {
  const q = sem(texto); if (!q) return null;
  let base: string | null = null; let nomeBase = texto.trim();
  const hx = q.match(/^#?([0-9a-f]{6}|[0-9a-f]{3})$/);
  if (hx) { const s = hx[1].length === 3 ? hx[1].split("").map((c) => c + c).join("") : hx[1]; base = "#" + s.toUpperCase(); nomeBase = nomeDaCor(base); }
  const nomeadas = CORES_NOMEADAS.filter(([n]) => sem(n) !== "" && (sem(n).includes(q) || q.includes(sem(n))))
    .filter(([, h], i, arr) => arr.findIndex(([, h2]) => h2 === h) === i).map(([nome, hex]) => ({ nome, hex }));
  if (!base) {
    const exata = CORES_NOMEADAS.find(([n]) => sem(n) === q) ?? CORES_NOMEADAS.find(([n]) => sem(n).startsWith(q)) ?? (nomeadas[0] ? [nomeadas[0].nome, nomeadas[0].hex] as [string, string] : undefined);
    if (!exata) return null; base = exata[1]; nomeBase = exata[0];
  }
  const [L, A, B] = hexParaLab(base); const C = Math.hypot(A, B), H = Math.atan2(B, A);
  const lab = (l: number, c: number, h: number) => labParaHex([Math.max(4, Math.min(97, l)), c * Math.cos(h), c * Math.sin(h)]);
  const passos = [-30, -20, -10, 0, 10, 20, 30];
  const linhas = C < 6
    ? [{ titulo: "Mais escuro → mais claro", cores: [-40, -30, -20, -10, 0, 10, 20, 30, 40].map((d) => lab(L + d, C, H)) },
       { titulo: "Levemente quente / frio", cores: [lab(L, 6, 1.1), lab(L, 4, 1.2), lab(L, 0, 0), lab(L, 4, -1.6), lab(L, 6, -1.7)] }]
    : [{ titulo: "Suave", cores: passos.map((d) => lab(L + d, C * 0.55, H)) },
       { titulo: "Normal", cores: passos.map((d) => lab(L + d, C, H)) },
       { titulo: "Vivo", cores: passos.map((d) => lab(L + d, C * 1.35, H)) },
       { titulo: "Puxando para os lados", cores: [-0.5, -0.33, -0.17, 0, 0.17, 0.33, 0.5].map((dh) => lab(L, C, H + dh)) }];
  for (const l of linhas) l.cores = l.cores.filter((c, i, a) => a.indexOf(c) === i);
  return { base, nomeBase, nomeadas: nomeadas.slice(0, 12), linhas };
}
