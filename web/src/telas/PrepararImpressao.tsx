import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { supabase } from "../lib/supabase";
import type { Relatorio } from "../lib/malha";
import type { Filamento } from "../lib/cores";

type Saida = { relatorio: Relatorio; gramas: number; stl: ArrayBuffer; tmf: Uint8Array; temCores: boolean };
type SaidaCores = { n: number; filamentos: Filamento[]; trocas: number; purgaG: number; horasExtras: number; zip: Uint8Array; pos: Float32Array; cor: Float32Array };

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

export default function PrepararImpressao({ glbUrl, projetoId, orgId, alturaPadrao, nome, fechar }:
  { glbUrl: string; projetoId: string; orgId: string; alturaPadrao: number; nome: string; fechar: () => void }) {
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
      const d = ev.data; setProcessando("");
      if (d.tipo === "erro") { setEstado(`Erro: ${d.erro}`); return; }
      if (d.tipo === "preparado") { setSaida(d); salvar(d); }
      if (d.tipo === "cores") { setSaidaCores(d); mostrarPrevia(d); }
    };
    return () => { vivo = false; wk.terminate(); ctl.dispose(); r.dispose(); r.domElement.remove(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [glbUrl]);

  function mostrarPrevia(d: SaidaCores) {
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
    setProcessando("Reparando a malha…"); setSaida(null); setSaidaCores(null); setEstado("");
    const c = cenaRef.current; if (c?.previa) { c.cena.remove(c.previa); c.previa = null; } if (c?.modelo) c.modelo.visible = true;
    const { pos, idx, cores } = geometria.current;
    worker.current.postMessage({ tipo: "preparar", pos: pos.slice(), idx: idx.slice(), cores: cores.slice(), opcoes: { alturaMm: altura, yParaCima: true, giroZGraus: giro }, nome });
  }

  function gerarCores(n: number) {
    setProcessando(`Separando em ${n} cor${n > 1 ? "es" : ""}…`);
    worker.current?.postMessage({ tipo: "cores", n });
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
      <small>Arraste para girar, role para aproximar.{sc && <> · <button className="link" onClick={verOriginal}>alternar original / cores do AMS</button></>}</small>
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
              {[2, 3, 4].map((n) => <button key={n} className={sc?.n === n ? "" : "secundario"} disabled={!!processando} onClick={() => gerarCores(n)}>{n} cores</button>)}
            </div>
            {sc && <>
              <div className="paleta">
                {sc.filamentos.map((f, i) => <span key={i}><i style={{ background: f.hex }} /> Filamento {i + 1}: {f.hex} ({f.areaPct}%)</span>)}
              </div>
              <table><tbody>
                <tr><td>Trocas de cor (estimativa)</td><td>~{sc.trocas.toLocaleString("pt-BR")}</td></tr>
                <tr><td>Purga descartada</td><td>~{sc.purgaG} g a mais de filamento</td></tr>
                <tr><td>Tempo extra</td><td>~{sc.horasExtras.toLocaleString("pt-BR")} h a mais</td></tr>
              </tbody></table>
              <p className="aviso">Cada troca de cor descarta filamento e tempo. Use esses números no orçamento (campo "Purga / descarte").</p>
              <div className="acoes"><button onClick={() => baixar(sc.zip as Uint8Array<ArrayBuffer>, `${nome}_${altura}mm_${sc.n}cores.zip`, "application/zip")}>Baixar colorido ({sc.n} cores, ZIP)</button></div>
              <small>No Bambu Studio: descompacte o ZIP (o .obj e o .mtl juntos), arraste o .obj para a mesa e, na janela de cores, associe cada cor a um filamento do AMS.</small>
            </>}
          </>}
        </div>
      )}
      {estado && <p>{estado}</p>}
    </section>
  );
}
