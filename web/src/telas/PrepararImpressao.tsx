import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { supabase } from "../lib/supabase";
import type { Relatorio } from "../lib/malha";
import { nomeDaCor, type Filamento } from "../lib/cores";
import { corrigirPelaFoto, paletaDaFoto, variacoesDaCor, type CorFoto } from "../lib/corfoto";

type Saida = { relatorio: Relatorio; gramas: number; stl: ArrayBuffer; tmf: Uint8Array; temCores: boolean };
type PecaInfo = { nome: string; dimensoesMm: number[]; volumeCm3: number; virada: boolean; gramas: number; horas: number; cores: number[]; trocas: number; purgaG: number; avisos: string[] };
type Junta = { z: number; pino: string; diamMm: number; pecas: [string, string] };
type SaidaPartes = { pecas: PecaInfo[]; juntas: Junta[]; pinosSoltos: number; avisos: string[]; zip: Uint8Array; pos: Float32Array; cor: Float32Array; comCores: number };
type PecaCorInfo = { nome: string; filamento: number; hex: string; dimensoesMm: number[]; volumeCm3: number; gramas: number; horas: number; apoioCm2: number };
type SaidaPorCor = { pecas: PecaCorInfo[]; juntas: { a: string; b: string; pinos: number; diamMm: number }[]; pinosSoltos: number; avisos: string[]; zip: Uint8Array; pos: Float32Array; cor: Float32Array };
type SaidaCores = { ajustado?: boolean; n: number; filamentos: Filamento[]; trocas: number; purgaG: number; horasExtras: number; zip: Uint8Array; pos: Float32Array; cor: Float32Array };

function baixar(dados: BlobPart, nome: string, tipo: string) {
  const url = URL.createObjectURL(new Blob([dados], { type: tipo }));
  const a = document.createElement("a"); a.href = url; a.download = nome; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

async function sha256(b: ArrayBuffer) {
  const h = await crypto.subtle.digest("SHA-256", b);
  return [...new Uint8Array(h)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** Cor da textura no centro de cada face (glTF: UV sem inversão vertical). */
function amostrarCores(mesh: THREE.Mesh, nFaces: number, out: number[]) {
  const g = mesh.geometry; const uv = g.getAttribute("uv");
  const mat = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as THREE.MeshStandardMaterial;
  const img = mat?.map?.image as (CanvasImageSource & { width: number; height: number }) | undefined;
  const base = mat?.color ? [mat.color.r, mat.color.g, mat.color.b].map((c) => Math.round(c * 255)) : [200, 200, 200];
  if (!uv || !img) { for (let f = 0; f < nFaces; f++) out.push(base[0], base[1], base[2]); return; }
  const W = img.width, H = img.height; const cv = document.createElement("canvas"); cv.width = W; cv.height = H;
  const ctx = cv.getContext("2d", { willReadFrequently: true })!; ctx.drawImage(img, 0, 0);
  const px = ctx.getImageData(0, 0, W, H).data;
  const tri = (f: number, k: number) => (g.index ? g.index.getX(f * 3 + k) : f * 3 + k);
  const frac = (t: number) => t - Math.floor(t);
  for (let f = 0; f < nFaces; f++) {
    let u = 0, v = 0; for (let k = 0; k < 3; k++) { const i = tri(f, k); u += uv.getX(i); v += uv.getY(i); }
    const x = Math.min(W - 1, Math.floor(frac(u / 3) * W)), y = Math.min(H - 1, Math.floor(frac(v / 3) * H));
    const o = (y * W + x) * 4; out.push(px[o], px[o + 1], px[o + 2]);
  }
}

/** Lê a foto (URL ou arquivo), reduz para ~200 px e extrai as cores principais sem o fundo. */
async function lerPaletaDaFoto(fonte: string | Blob): Promise<CorFoto[]> {
  const blob = typeof fonte === "string" ? await (await fetch(fonte)).blob() : fonte;
  const bmp = await createImageBitmap(blob);
  const k = Math.min(1, 200 / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * k)), h = Math.max(1, Math.round(bmp.height * k));
  const cv = document.createElement("canvas"); cv.width = w; cv.height = h;
  const ctx = cv.getContext("2d", { willReadFrequently: true })!; ctx.imageSmoothingQuality = "high"; ctx.drawImage(bmp, 0, 0, w, h); bmp.close();
  return paletaDaFoto(ctx.getImageData(0, 0, w, h).data, w, h, 8).cores;
}

export default function PrepararImpressao({ glbUrl, projetoId, orgId, alturaPadrao, nome, fechar, fotos = [] }:
  { glbUrl: string; projetoId: string; orgId: string; alturaPadrao: number; nome: string; fechar: () => void; fotos?: string[] }) {
  const caixa = useRef<HTMLDivElement>(null);
  const cenaRef = useRef<{ cena: THREE.Scene; cam: THREE.PerspectiveCamera; ctl: OrbitControls; modelo: THREE.Object3D | null; previa: THREE.Mesh | null } | null>(null);
  const geometria = useRef<{ pos: Float32Array; idx: Uint32Array; cores: Uint8Array } | null>(null);
  const worker = useRef<Worker | null>(null);
  const [carregando, setCarregando] = useState("Carregando modelo…");
  const [altura, setAltura] = useState(alturaPadrao || 150);
  const [giro, setGiro] = useState(0);
  const [processando, setProcessando] = useState("");
  const [saida, setSaida] = useState<Saida | null>(null);
  const [saidaCores, setSaidaCores] = useState<SaidaCores | null>(null);
  const [estado, setEstado] = useState("");
  const [nPartes, setNPartes] = useState(1);
  const [cortes, setCortes] = useState<number[]>([]);
  const [pinoDiam, setPinoDiam] = useState(6);
  const [folga, setFolga] = useState(0.2);
  const [saidaPartes, setSaidaPartes] = useState<SaidaPartes | null>(null);
  const [nBase, setNBase] = useState(0);
  const [nSugerido, setNSugerido] = useState(0);
  const [base, setBase] = useState<Filamento[]>([]);
  const [hexEsc, setHexEsc] = useState<string[]>([]);
  const [destino, setDestino] = useState<number[]>([]);
  const [modoDivisao, setModoDivisao] = useState<"altura" | "cor">("altura");
  const [volMin, setVolMin] = useState(1);
  const [saidaPorCor, setSaidaPorCor] = useState<SaidaPorCor | null>(null);
  const [paletaFoto, setPaletaFoto] = useState<CorFoto[]>([]);
  const [fotoSel, setFotoSel] = useState(0);
  const [fotoEstado, setFotoEstado] = useState("");
  const [usarFoto, setUsarFoto] = useState(true);
  const [corrigido, setCorrigido] = useState(false);
  const [regSel, setRegSel] = useState(0);
  const [busca, setBusca] = useState("");
  const paletaRef = useRef<CorFoto[]>([]); const usarFotoRef = useRef(true); const baseRef = useRef<Filamento[]>([]);

  // Cores reais: lidas da foto de referência do projeto (ou de outra foto escolhida pelo usuário).
  async function carregarFoto(fonte: string | Blob) {
    setFotoEstado("Lendo as cores da foto…");
    try {
      const p = await lerPaletaDaFoto(fonte);
      paletaRef.current = p; setPaletaFoto(p); setFotoEstado("");
      if (baseRef.current.length) corrigirComFoto(baseRef.current);
    } catch (e) { setFotoEstado(`Não consegui ler a foto (${(e as Error).message ?? e}).`); }
  }
  useEffect(() => { if (fotos[fotoSel]) carregarFoto(fotos[fotoSel]); // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fotos.join("|"), fotoSel]);

  /** Troca cada cor detectada no modelo pela cor da foto mais parecida e junta as que ficarem iguais. */
  function corrigirComFoto(filamentos: Filamento[]) {
    if (!usarFotoRef.current || !paletaRef.current.length || !worker.current) return;
    const orig = filamentos.map((f) => f.hex);
    const hex = corrigirPelaFoto(orig, paletaRef.current);
    const dest = hex.map((h, i) => hex.indexOf(h) === i ? i : hex.indexOf(h));
    if (hex.every((h, i) => h === orig[i])) { setCorrigido(false); return; }
    setHexEsc(hex); setDestino(dest); setCorrigido(true);
    setProcessando("Usando as cores reais da foto…");
    worker.current.postMessage({ tipo: "ajustarCores", hex, destino: dest });
  }

  function escolherCor(hexNovo: string) {
    const raiz = destino[regSel] ?? regSel;
    const h = [...hexEsc]; h[raiz] = hexNovo.toUpperCase(); setHexEsc(h);
    setSaidaPartes(null); setSaidaPorCor(null);
    setProcessando("Aplicando a cor escolhida…");
    worker.current?.postMessage({ tipo: "ajustarCores", hex: h, destino });
  }

  useEffect(() => {
    const el = caixa.current!; const w = el.clientWidth, h = 420;
    const cena = new THREE.Scene(); cena.background = new THREE.Color("#f3f1ee");
    const cam = new THREE.PerspectiveCamera(35, w / h, 0.01, 5000);
    const r = new THREE.WebGLRenderer({ antialias: true }); r.setSize(w, h); r.setPixelRatio(Math.min(devicePixelRatio, 2));
    el.appendChild(r.domElement);
    cena.add(new THREE.HemisphereLight(0xffffff, 0x888888, 2.2));
    const luz = new THREE.DirectionalLight(0xffffff, 1.5); luz.position.set(2, 3, 4); cena.add(luz);
    const ctl = new OrbitControls(cam, r.domElement); ctl.enableDamping = true;
    cenaRef.current = { cena, cam, ctl, modelo: null, previa: null };
    let vivo = true;
    new GLTFLoader().load(glbUrl, (gltf) => {
      if (!vivo) return;
      const obj = gltf.scene; obj.updateMatrixWorld(true);
      const pos: number[] = []; const idx: number[] = []; const cores: number[] = [];
      obj.traverse((o) => {
        const m = o as THREE.Mesh; if (!m.isMesh) return;
        const g = m.geometry; const p = g.getAttribute("position"); const base = pos.length / 3; const v = new THREE.Vector3();
        for (let i = 0; i < p.count; i++) { v.fromBufferAttribute(p, i).applyMatrix4(m.matrixWorld); pos.push(v.x, v.y, v.z); }
        const nIdx = g.index ? g.index.count : p.count;
        for (let i = 0; i < nIdx; i++) idx.push((g.index ? g.index.getX(i) : i) + base);
        amostrarCores(m, nIdx / 3, cores);
      });
      geometria.current = { pos: Float32Array.from(pos), idx: Uint32Array.from(idx), cores: Uint8Array.from(cores) };
      const caixaB = new THREE.Box3().setFromObject(obj); const tam = caixaB.getSize(new THREE.Vector3()); const centro = caixaB.getCenter(new THREE.Vector3());
      obj.position.sub(centro); cena.add(obj); cenaRef.current!.modelo = obj;
      const d = Math.max(tam.x, tam.y, tam.z); cam.position.set(0, d * 0.15, d * 1.6); ctl.target.set(0, 0, 0); ctl.update();
      setCarregando("");
    }, undefined, (e) => setCarregando(`Erro ao carregar: ${(e as Error).message ?? e}`));
    const loop = () => { if (!vivo) return; ctl.update(); r.render(cena, cam); requestAnimationFrame(loop); }; loop();

    const wk = new Worker(new URL("../lib/malha.worker.ts", import.meta.url), { type: "module" });
    worker.current = wk;
    wk.onmessage = (ev) => {
      const d = ev.data;
      if (d.tipo === "progresso") { setProcessando(d.texto); return; }
      setProcessando("");
      if (d.tipo === "erro") { setEstado(`Erro: ${d.erro}`); return; }
      if (d.tipo === "preparado") { setSaida(d); salvar(d); }
      if (d.tipo === "cores") {
        if (d.sugerido) setNSugerido(d.n);
        if (!d.ajustado) { setNBase(d.n); setBase(d.filamentos); baseRef.current = d.filamentos; setRegSel(0); setCorrigido(false);
          setHexEsc(d.filamentos.map((f: Filamento) => f.hex)); setDestino(d.filamentos.map((_: Filamento, i: number) => i));
          setTimeout(() => corrigirComFoto(d.filamentos), 0); }
        setSaidaCores(d); setSaidaPartes(null); setSaidaPorCor(null); mostrarPrevia(d); }
      if (d.tipo === "cortes") setCortes(d.cortes);
      if (d.tipo === "unificado") baixar(d.dados, d.nomeArquivo, d.formato === "3mf" ? "model/3mf" : "application/zip");
      if (d.tipo === "partes") { setSaidaPartes(d); mostrarPrevia(d); }
      if (d.tipo === "porCor") { setSaidaPorCor(d); mostrarPrevia(d); }
    };
    return () => { vivo = false; wk.terminate(); ctl.dispose(); r.dispose(); r.domElement.remove(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [glbUrl]);

  function mostrarPrevia(d: { pos: Float32Array; cor: Float32Array }) {
    const c = cenaRef.current!; if (c.previa) { c.cena.remove(c.previa); c.previa.geometry.dispose(); }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(d.pos, 3)); g.setAttribute("color", new THREE.BufferAttribute(d.cor, 3));
    g.computeVertexNormals(); g.rotateX(-Math.PI / 2); // Z para cima (mesa) → Y para cima (tela)
    g.computeBoundingBox(); const ctr = g.boundingBox!.getCenter(new THREE.Vector3()); g.translate(-ctr.x, -ctr.y, -ctr.z);
    const mesh = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.8 }));
    c.cena.add(mesh); c.previa = mesh; if (c.modelo) c.modelo.visible = false;
    const tam = g.boundingBox!.getSize(new THREE.Vector3()); const dd = Math.max(tam.x, tam.y, tam.z);
    c.cam.position.set(0, dd * 0.15, dd * 1.6); c.ctl.target.set(0, 0, 0); c.ctl.update();
  }

  function verOriginal() {
    const c = cenaRef.current!; if (c.previa) c.previa.visible = !c.previa.visible; if (c.modelo) c.modelo.visible = !c.previa?.visible;
  }

  function processar() {
    if (!geometria.current || !worker.current) return;
    setProcessando("Reparando a malha…"); setSaida(null); setSaidaCores(null); setSaidaPartes(null); setSaidaPorCor(null); setNPartes(1); setCortes([]); setNSugerido(0); setEstado("");
    const c = cenaRef.current; if (c?.previa) { c.cena.remove(c.previa); c.previa = null; } if (c?.modelo) c.modelo.visible = true;
    const { pos, idx, cores } = geometria.current;
    worker.current.postMessage({ tipo: "preparar", pos: pos.slice(), idx: idx.slice(), cores: cores.slice(), opcoes: { alturaMm: altura, yParaCima: true, giroZGraus: giro }, nome });
  }

  function gerarCores(n: number) {
    setProcessando(`Separando em ${n} cor${n > 1 ? "es" : ""}…`);
    worker.current?.postMessage({ tipo: "cores", n });
  }

  function escolherPartes(n: number) {
    setNPartes(n); setSaidaPartes(null);
    if (n <= 1) { setCortes([]); return; }
    setProcessando("Procurando as melhores alturas de corte…");
    worker.current?.postMessage({ tipo: "sugerirCortes", n, pinoDiamMm: pinoDiam });
  }

  function dividir() {
    setProcessando("Cortando e criando os encaixes (pode levar até 1 minuto)…");
    worker.current?.postMessage({ tipo: "partes", cortesZ: cortes, pinoDiamMm: pinoDiam, folgaMm: folga });
  }

  function baixarUnificado(fonte: "inteira" | "partes" | "porCor", formato: "3mf" | "obj") {
    worker.current?.postMessage({ tipo: "unificado", fonte, formato });
  }
  const BotoesUnificado = ({ fonte }: { fonte: "inteira" | "partes" | "porCor" }) => <>
    <div className="acoes">
      <button disabled={!!processando} onClick={() => baixarUnificado(fonte, "3mf")}>Baixar arquivo unificado (3MF)</button>
      <button className="secundario" disabled={!!processando} onClick={() => baixarUnificado(fonte, "obj")}>Unificado em OBJ + MTL (ZIP)</button>
    </div>
    <small>Um arquivo só com {fonte === "inteira" ? "o modelo" : "todas as partes arrumadas na mesa"} e as cores de cada filamento. Se o seu Bambu Studio abrir o 3MF em uma cor só, use o OBJ + MTL (abre com a janela de cores).</small>
  </>;

  function aplicarCores() {
    setSaidaPartes(null); setSaidaPorCor(null);
    setProcessando("Aplicando as cores escolhidas…");
    worker.current?.postMessage({ tipo: "ajustarCores", hex: hexEsc, destino });
  }

  function dividirPorCor() {
    setSaidaPorCor(null);
    setProcessando("Dividindo por cor (pode levar 1 a 2 minutos)…");
    worker.current?.postMessage({ tipo: "porCor", volumeMinCm3: volMin, pinoDiamMm: pinoDiam, folgaMm: folga });
  }

  async function salvar(s: Saida) {
    setEstado("Salvando no projeto…");
    const base = `${orgId}/${projetoId}/imprimivel_${altura}mm_${Date.now()}`;
    const arquivos = [
      { tipo: "stl", caminho: `${base}.stl`, dados: s.stl },
      { tipo: "3mf", caminho: `${base}.3mf`, dados: s.tmf.buffer.slice(s.tmf.byteOffset, s.tmf.byteOffset + s.tmf.byteLength) as ArrayBuffer },
    ];
    const ids: Record<string, string> = {};
    for (const a of arquivos) {
      const up = await supabase.storage.from("referencias").upload(a.caminho, new Blob([a.dados]), { contentType: "application/octet-stream" });
      if (up.error) { setEstado(`Não salvou no projeto (${up.error.message}). Os downloads funcionam.`); return; }
      const { data } = await supabase.from("assets").insert({ org_id: orgId, project_id: projetoId, tipo: a.tipo, papel: "exportacao", storage_path: a.caminho, bytes: a.dados.byteLength, sha256: await sha256(a.dados) }).select("id").single();
      ids[a.tipo] = data!.id;
    }
    const { data: pai } = await supabase.from("meshes").select("id").eq("project_id", projetoId).eq("origem", "ia").order("criado_em", { ascending: false }).limit(1).maybeSingle();
    const { data: mesh } = await supabase.from("meshes").insert({ org_id: orgId, project_id: projetoId, origem: "reparo", asset_id: ids.stl, pai_id: pai?.id ?? null }).select("id").single();
    const r = s.relatorio;
    await supabase.from("mesh_checks").insert({
      org_id: orgId, mesh_id: mesh!.id, volume_valido: r.volumeValido, componentes: r.corpos, dimensoes_mm: r.dimensoesMm,
      alertas: r.alertas, relatorio: { ...r, gramasEstimadas: s.gramas, ferramenta: "navegador/malha.ts" },
    });
    await supabase.from("projects").update({ status: r.volumeValido ? "pronto_para_imprimir" : "revisao", atualizado_em: new Date().toISOString() }).eq("id", projetoId);
    setEstado("Salvo no projeto.");
  }

  const r = saida?.relatorio; const sc = saidaCores;
  return (
    <section className="preparar">
      <div className="topo-preparar"><h3>Preparar para impressão</h3><button className="discreto" onClick={fechar}>Fechar</button></div>
      <div className="visor"><div ref={caixa} className="tela3d" />{carregando && <p className="sobre">{carregando}</p>}</div>
      <small>Arraste para girar, role para aproximar.{(sc || saidaPartes || saidaPorCor) && <> · <button className="link" onClick={verOriginal}>alternar original / prévia</button></>}</small>
      <div className="grade" style={{ marginTop: 12 }}>
        <label>Altura final (mm)<input type="number" min={20} max={256} value={altura} onChange={(e) => setAltura(+e.target.value)} /></label>
        <label>Girar de frente<select value={giro} onChange={(e) => setGiro(+e.target.value)}>
          <option value={0}>0°</option><option value={90}>90°</option><option value={180}>180°</option><option value={270}>270°</option>
        </select></label>
        <div style={{ alignSelf: "end" }}><button disabled={!!carregando || !!processando} onClick={processar}>Reparar e gerar arquivos</button></div>
      </div>
      {processando && <p>{processando}</p>}
      {r && (
        <div className="relatorio">
          <p><strong>{r.volumeValido ? "✔ Malha fechada, pronta para fatiar" : "⚠ Malha com problemas"}</strong></p>
          <table><tbody>
            <tr><td>Tamanho</td><td>{r.dimensoesMm[0]} × {r.dimensoesMm[1]} × {r.dimensoesMm[2]} mm</td></tr>
            <tr><td>Volume</td><td>{r.volumeCm3.toLocaleString("pt-BR")} cm³</td></tr>
            <tr><td>Filamento da peça (estimativa)</td><td>~{saida!.gramas} g · confirme no fatiador</td></tr>
            <tr><td>Faces</td><td>{r.faces.toLocaleString("pt-BR")}</td></tr>
            <tr><td>Corpos</td><td>{r.corpos}</td></tr>
          </tbody></table>
          {r.alertas.map((a) => <p className="aviso" key={a}>{a}</p>)}
          <p style={{ marginBottom: 4 }}><strong>Uma cor</strong> (forma apenas):</p>
          <div className="acoes">
            <button onClick={() => baixar(saida!.tmf as Uint8Array<ArrayBuffer>, `${nome}_${altura}mm.3mf`, "model/3mf")}>Baixar 3MF</button>
            <button onClick={() => baixar(saida!.stl, `${nome}_${altura}mm.stl`, "model/stl")}>Baixar STL</button>
          </div>

          {saida!.temCores && <>
            <p style={{ margin: "16px 0 4px" }}><strong>Colorido para o AMS</strong></p>
            <div className="acoes">
              {[2, 3, 4, 5, 6, 7, 8].map((n) => <button key={n} className={nBase === n ? "" : "secundario"} disabled={!!processando} onClick={() => gerarCores(n)}>{n} cores</button>)}
            </div>
            {sc && <>
              {nSugerido > 0 && <p className="sugestao">✔ Cores identificadas automaticamente: sugestão de <strong>{nSugerido} cores</strong>{corrigido && <>, com os tons corrigidos pela foto de referência</>}. Ajuste abaixo se quiser.</p>}
              {(() => { const nomes = paletaFoto.map((c) => c.nome).filter((n, i, a) => a.indexOf(n) === i);
                return nomes.length > nBase && <p className="aviso" style={{ marginTop: 6 }}>Na foto aparecem {nomes.length} cores ({nomes.join(", ")}). Se faltar alguma, escolha mais cores acima ou pinte o detalhe à mão.</p>; })()}
              <p style={{ margin: "10px 0 4px" }}><strong>Escolha as cores</strong> <small>(clique no quadrado para trocar pela cor do seu filamento; "juntar" põe duas regiões no mesmo filamento)</small></p>
              <table className="escolher-cores"><tbody>
                {base.map((f, i) => <tr key={i} className={(destino[regSel] ?? regSel) === destino[i] ? "selecionada" : ""} onClick={() => setRegSel(i)}>
                  <td><input type="color" value={hexEsc[destino[i]] ?? f.hex} disabled={destino[i] !== i}
                    onChange={(e) => { const h = [...hexEsc]; h[i] = e.target.value.toUpperCase(); setHexEsc(h); }} /></td>
                  <td>Região {i + 1}: <strong>{nomeDaCor(hexEsc[destino[i]] ?? f.hex)}</strong> <small>({f.areaPct}% · no modelo {f.hex})</small></td>
                  <td><select value={destino[i]} onChange={(e) => { const dd = [...destino]; const alvo = +e.target.value;
                      // quem já apontava para esta região passa a apontar para o novo alvo
                      for (let k = 0; k < dd.length; k++) if (dd[k] === i) dd[k] = alvo; dd[i] = alvo; setDestino(dd); }}>
                    <option value={i}>{destino[i] === i ? "filamento próprio" : `região ${i + 1}`}</option>
                    {base.map((_, j) => j !== i && destino[j] === j && <option key={j} value={j}>juntar com região {j + 1}</option>)}
                  </select></td>
                </tr>)}
              </tbody></table>
              <div className="acoes">
                <button disabled={!!processando} onClick={aplicarCores}>Aplicar cores</button>
                <button className="secundario" disabled={!!processando} onClick={() => gerarCores(nBase)}>Voltar às cores sugeridas</button>
              </div>

              <div className="caixa-cor">
                <p style={{ margin: "0 0 6px" }}>Trocando a cor da <strong>região {(destino[regSel] ?? regSel) + 1}</strong> <small>(clique numa linha da tabela para escolher outra região)</small></p>

                <p style={{ margin: "8px 0 4px" }}><strong>Cores reais da foto</strong>{fotos.length > 1 && <> · {fotos.map((_, k) => <button key={k} className={`link${k === fotoSel ? " ativo" : ""}`} onClick={() => setFotoSel(k)}>foto {k + 1}</button>)}</>}</p>
                {fotoEstado && <small>{fotoEstado}</small>}
                {paletaFoto.length > 0 ? <>
                  <div className="amostras">
                    {paletaFoto.map((c) => <button key={c.hex} className="amostra" title={`${c.nome} ${c.hex}`} disabled={!!processando} onClick={() => escolherCor(c.hex)}>
                      <i style={{ background: c.hex }} /><span>{c.nome}<small>{c.pct}% da foto</small></span></button>)}
                  </div>
                  <label className="check"><input type="checkbox" checked={usarFoto} onChange={(e) => { setUsarFoto(e.target.checked); usarFotoRef.current = e.target.checked;
                    if (e.target.checked) corrigirComFoto(base); else gerarCores(nBase); }} /> Ajustar a sugestão automática pelas cores da foto</label>
                </> : !fotoEstado && <small>{fotos.length ? "" : "Este projeto não tem foto de referência. "}Você pode escolher uma foto abaixo (ela não é enviada, só lida aqui no navegador).</small>}
                <label className="arquivo-foto">Usar outra foto<input type="file" accept="image/*" onChange={(e) => { const f = e.target.files?.[0]; if (f) carregarFoto(f); }} /></label>

                <p style={{ margin: "12px 0 4px" }}><strong>Escreva a cor que você quer</strong></p>
                <input className="busca-cor" placeholder="ex.: azul, verde musgo, dourado, pele, #FF8800" value={busca} onChange={(e) => setBusca(e.target.value)} />
                {busca.trim() && (() => { const v = variacoesDaCor(busca); if (!v) return <p><small>Não conheço essa cor. Tente outro nome (azul, vinho, bege…) ou um código como #FF8800.</small></p>;
                  return <div className="variacoes">
                    {v.nomeadas.length > 1 && <div className="linha-var"><small>Tons com esse nome</small><div>{v.nomeadas.map((c) => <button key={c.nome} className="cor nomeada" title={`${c.nome} ${c.hex}`} style={{ background: c.hex }} disabled={!!processando} onClick={() => escolherCor(c.hex)}><span>{c.nome}</span></button>)}</div></div>}
                    {v.linhas.map((l) => <div className="linha-var" key={l.titulo}><small>{l.titulo}</small><div>{l.cores.map((h) => <button key={h} className="cor" title={h} style={{ background: h }} disabled={!!processando} onClick={() => escolherCor(h)} />)}</div></div>)}
                    <small>Clique numa cor para usar na região {(destino[regSel] ?? regSel) + 1}. Na tela os tons são aproximados: confira com a cor real do seu filamento.</small>
                  </div>; })()}
              </div>
              <div className="paleta">
                {sc.filamentos.map((f, i) => <span key={i}><i style={{ background: f.hex }} /> Filamento {i + 1}: {f.hex} ({f.areaPct}%)</span>)}
              </div>
              <table><tbody>
                <tr><td>Trocas de cor (estimativa)</td><td>~{sc.trocas.toLocaleString("pt-BR")}</td></tr>
                <tr><td>Purga descartada</td><td>~{sc.purgaG} g a mais de filamento</td></tr>
                <tr><td>Tempo extra</td><td>~{sc.horasExtras.toLocaleString("pt-BR")} h a mais</td></tr>
              </tbody></table>
              <p className="aviso">Cada troca de cor descarta filamento e tempo. Use esses números no orçamento (campo "Purga / descarte").</p>
              {sc.n > 4 && <p className="aviso">A Bambu A1 com 1 AMS Lite troca sozinha só 4 cores. Com {sc.n} cores numa peça inteira você teria de trocar filamento à mão durante a impressão. Melhor: divida o modelo em partes abaixo para que cada parte use até 4 cores, ou imprima algumas cores e pinte os detalhes à mão.</p>}
              <div className="acoes"><button onClick={() => baixar(sc.zip as Uint8Array<ArrayBuffer>, `${nome}_${altura}mm_${sc.n}cores.zip`, "application/zip")}>Baixar colorido ({sc.n} cores, ZIP)</button></div>
              <small>No Bambu Studio: descompacte o ZIP (o .obj e o .mtl juntos), arraste o .obj para a mesa e, na janela de cores, associe cada cor a um filamento do AMS.</small>
              <BotoesUnificado fonte="inteira" />
            </>}
          </>}

          <p style={{ margin: "20px 0 4px" }}><strong>Dividir em partes com encaixes</strong></p>
          <div className="acoes">
            <button className={modoDivisao === "altura" ? "" : "secundario"} onClick={() => setModoDivisao("altura")}>Cortes na horizontal</button>
            <button className={modoDivisao === "cor" ? "" : "secundario"} onClick={() => setModoDivisao("cor")}>Uma parte por cor</button>
          </div>
          {modoDivisao === "cor" ? <>
            <small>Cada parte sai de uma cor só (cabelo, pele, roupa…): imprime sem AMS e sem purga, e monta com pinos soltos. As faces de contato acompanham o desenho das cores, então várias partes precisam de suporte.</small>
            {!sc ? <p className="aviso">Escolha primeiro o número de cores em "Colorido para o AMS".</p> : <>
              <div className="grade" style={{ marginTop: 8 }}>
                <label>Juntar manchas menores que (cm³)<input type="number" step={0.5} min={0.2} max={20} value={volMin} onChange={(e) => setVolMin(+e.target.value)} /></label>
                <label>Pino (mm)<select value={pinoDiam} onChange={(e) => setPinoDiam(+e.target.value)}>
                  {[4, 5, 6, 8].map((n) => <option key={n} value={n}>Ø {n}</option>)}
                </select></label>
                <label>Folga por lado (mm)<input type="number" step={0.05} min={0} max={0.6} value={folga} onChange={(e) => setFolga(+e.target.value)} /></label>
              </div>
              <div className="acoes"><button disabled={!!processando} onClick={dividirPorCor}>Dividir em {sc.n} cores</button></div>
              {saidaPorCor && (() => {
                const sp = saidaPorCor; const fmt = (x: number) => x.toLocaleString("pt-BR", { maximumFractionDigits: 1 });
                const total = sp.pecas.reduce((s2, p) => s2 + p.horas, 0), gTot = sp.pecas.reduce((s2, p) => s2 + p.gramas, 0);
                const porFil = new Map<number, number>(); sp.pecas.forEach((p) => porFil.set(p.filamento, (porFil.get(p.filamento) ?? 0) + p.horas));
                return <>
                  <table><thead><tr><th>Parte</th><th>Cor</th><th>Tamanho (mm)</th><th>Filamento</th><th>Tempo*</th></tr></thead><tbody>
                    {sp.pecas.map((p) => <tr key={p.nome}><td>{p.nome}</td><td><i className="bolinha" style={{ background: p.hex }} /> filamento {p.filamento + 1}</td>
                      <td>{p.dimensoesMm.map((x) => Math.round(x)).join(" × ")}</td><td>~{p.gramas} g</td><td>~{fmt(p.horas)} h</td></tr>)}
                  </tbody></table>
                  <table><tbody>
                    <tr><td>Total de filamento</td><td>~{gTot} g, sem purga (inteira com {sc.n} cores: ~{saida!.gramas} g + ~{sc.purgaG} g de purga)</td></tr>
                    <tr><td>Uma impressora, parte por parte</td><td>~{fmt(total)} h (inteira com AMS: ~{fmt(saida!.gramas * 5.2 / 98 + sc.horasExtras)} h)</td></tr>
                    <tr><td>Uma impressora por cor, ao mesmo tempo</td><td>~{fmt(Math.max(...porFil.values()))} h</td></tr>
                    <tr><td>Pinos soltos</td><td>{sp.pinosSoltos}</td></tr>
                  </tbody></table>
                  <small>* Tempo sem suporte. Partes que precisam de suporte levam mais.</small>
                  {sp.juntas.map((j, i) => <small key={i} style={{ display: "block" }}>{j.a} + {j.b}: {j.pinos ? `${j.pinos} pino(s) Ø ${j.diamMm} mm` : "só cola"}</small>)}
                  {sp.avisos.map((a) => <p className="aviso" key={a}>{a}</p>)}
                  <div className="acoes"><button onClick={() => baixar(sp.zip as Uint8Array<ArrayBuffer>, `${nome}_${altura}mm_por_cor.zip`, "application/zip")}>Baixar partes por cor (ZIP)</button></div>
                  <small>O ZIP traz um .3mf por parte (o nome diz qual filamento usar), os pinos e um LEIA-ME de montagem.</small>
                  <BotoesUnificado fonte="porCor" />
                </>;
              })()}
            </>}
          </> : <>
          <small>Corta o modelo na horizontal e cria pinos sextavados de um lado e furos do outro. Cada parte sai deitada na face plana, pronta para a bandeja.{sc ? ` As cores escolhidas (${sc.n}) vão junto.` : " Escolha as cores acima antes, se quiser as partes coloridas."}</small>
          <div className="grade" style={{ marginTop: 8 }}>
            <label>Partes<select value={nPartes} disabled={!!processando} onChange={(e) => escolherPartes(+e.target.value)}>
              {[1, 2, 3, 4, 5, 6].map((n) => <option key={n} value={n}>{n === 1 ? "inteira" : n}</option>)}
            </select></label>
            <label>Pino (mm)<select value={pinoDiam} onChange={(e) => setPinoDiam(+e.target.value)}>
              {[4, 5, 6, 8].map((n) => <option key={n} value={n}>Ø {n}</option>)}
            </select></label>
            <label>Folga por lado (mm)<input type="number" step={0.05} min={0} max={0.6} value={folga} onChange={(e) => setFolga(+e.target.value)} /></label>
          </div>
          {cortes.length > 0 && <>
            <div className="grade">
              {cortes.map((z, i) => <label key={i}>Corte {i + 1} (altura mm)<input type="number" step={1} min={5} max={r.dimensoesMm[2] - 5} value={z}
                onChange={(e) => { const c = [...cortes]; c[i] = +e.target.value; setCortes(c); setSaidaPartes(null); }} /></label>)}
            </div>
            <div className="acoes"><button disabled={!!processando} onClick={dividir}>Dividir e criar encaixes</button></div>
          </>}
          {saidaPartes && (() => {
            const sp = saidaPartes; const total = sp.pecas.reduce((s, p) => s + p.horas, 0); const maior = Math.max(...sp.pecas.map((p) => p.horas));
            const purgaTot = sp.pecas.reduce((s, p) => s + p.purgaG, 0);
            const fmt = (x: number) => x.toLocaleString("pt-BR", { maximumFractionDigits: 1 });
            return <>
              <table><thead><tr><th>Parte</th><th>Tamanho (mm)</th><th>Filamento</th><th>Tempo</th>{sp.comCores > 0 && <th>Cores</th>}{sp.comCores > 0 && <th>Trocas</th>}</tr></thead><tbody>
                {sp.pecas.map((p) => <tr key={p.nome}>
                  <td>{p.nome}{p.virada ? " (de cabeça p/ baixo)" : ""}</td><td>{p.dimensoesMm.map((x) => Math.round(x)).join(" × ")}</td>
                  <td>~{p.gramas} g</td><td>~{fmt(p.horas)} h</td>
                  {sp.comCores > 0 && <td>{p.cores.map((c) => <i key={c} className="bolinha" style={{ background: sc?.filamentos[c]?.hex }} title={`Filamento ${c + 1}`} />)}</td>}
                  {sp.comCores > 0 && <td>~{p.trocas.toLocaleString("pt-BR")}</td>}
                </tr>)}
              </tbody></table>
              <table><tbody>
                <tr><td>Uma impressora (uma parte depois da outra)</td><td>~{fmt(total)} h</td></tr>
                <tr><td>Uma impressora por parte, ao mesmo tempo</td><td>~{fmt(maior)} h</td></tr>
                {sp.comCores > 0 && sc && <tr><td>Purga somando as partes</td><td>~{purgaTot} g (inteira: ~{sc.purgaG} g)</td></tr>}
              </tbody></table>
              <p className="aviso">Numa impressora só, dividir não encurta muito o tempo total. O ganho vem de imprimir as partes em impressoras diferentes ao mesmo tempo, de caber peças maiores que a mesa e, nas peças coloridas, de cada parte ter menos cores (menos purga).</p>
              {sp.juntas.map((j, i) => <small key={i} style={{ display: "block" }}>Junta {j.pecas[0]} + {j.pecas[1]} em {Math.round(j.z)} mm: pino {j.pino}{j.diamMm ? ` (Ø ${j.diamMm} mm)` : ""}</small>)}
              {sp.pinosSoltos > 0 && <small style={{ display: "block" }}>{sp.pinosSoltos} pino(s) solto(s) incluído(s) no ZIP.</small>}
              {[...sp.avisos, ...sp.pecas.flatMap((p) => p.avisos.map((a) => `${p.nome}: ${a}`))].map((a) => <p className="aviso" key={a}>{a}</p>)}
              <div className="acoes"><button onClick={() => baixar(sp.zip as Uint8Array<ArrayBuffer>, `${nome}_${altura}mm_${sp.pecas.length}partes.zip`, "application/zip")}>Baixar partes (ZIP)</button></div>
              <BotoesUnificado fonte="partes" />
              <small>O ZIP traz um .3mf por parte{sp.comCores > 0 ? ", a pasta colorido/ com .obj + .mtl de cada parte" : ""} e um LEIA-ME com a montagem. Teste o encaixe a seco antes de colar.</small>
            </>;
          })()}
          </>}
        </div>
      )}
      {estado && <p>{estado}</p>}
    </section>
  );
}
