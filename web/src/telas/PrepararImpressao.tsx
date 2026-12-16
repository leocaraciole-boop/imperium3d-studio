import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { supabase } from "../lib/supabase";
import type { Relatorio } from "../lib/malha";

type Saida = { relatorio: Relatorio; gramas: number; stl: ArrayBuffer; tmf: Uint8Array };

function baixar(dados: BlobPart, nome: string, tipo: string) {
  const url = URL.createObjectURL(new Blob([dados], { type: tipo }));
  const a = document.createElement("a"); a.href = url; a.download = nome; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

async function sha256(b: ArrayBuffer) {
  const h = await crypto.subtle.digest("SHA-256", b);
  return [...new Uint8Array(h)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export default function PrepararImpressao({ glbUrl, projetoId, orgId, alturaPadrao, nome, fechar }:
  { glbUrl: string; projetoId: string; orgId: string; alturaPadrao: number; nome: string; fechar: () => void }) {
  const caixa = useRef<HTMLDivElement>(null);
  const geometria = useRef<{ pos: Float32Array; idx: Uint32Array } | null>(null);
  const [carregando, setCarregando] = useState("Carregando modelo…");
  const [altura, setAltura] = useState(alturaPadrao || 150);
  const [giro, setGiro] = useState(0);
  const [processando, setProcessando] = useState(false);
  const [saida, setSaida] = useState<Saida | null>(null);
  const [estado, setEstado] = useState("");

  useEffect(() => {
    const el = caixa.current!; const w = el.clientWidth, h = 420;
    const cena = new THREE.Scene(); cena.background = new THREE.Color("#f3f1ee");
    const cam = new THREE.PerspectiveCamera(35, w / h, 0.01, 100);
    const r = new THREE.WebGLRenderer({ antialias: true }); r.setSize(w, h); r.setPixelRatio(Math.min(devicePixelRatio, 2));
    el.appendChild(r.domElement);
    cena.add(new THREE.HemisphereLight(0xffffff, 0x888888, 2.2));
    const luz = new THREE.DirectionalLight(0xffffff, 1.5); luz.position.set(2, 3, 4); cena.add(luz);
    const ctl = new OrbitControls(cam, r.domElement); ctl.enableDamping = true;
    let vivo = true;
    new GLTFLoader().load(glbUrl, (gltf) => {
      if (!vivo) return;
      const obj = gltf.scene; obj.updateMatrixWorld(true);
      const caixaB = new THREE.Box3().setFromObject(obj); const tam = caixaB.getSize(new THREE.Vector3()); const centro = caixaB.getCenter(new THREE.Vector3());
      obj.position.sub(centro); cena.add(obj);
      const d = Math.max(tam.x, tam.y, tam.z); cam.position.set(0, d * 0.15, d * 1.6); ctl.update();
      // junta todas as malhas em coordenadas do mundo, só posições + índices
      const pos: number[] = []; const idx: number[] = [];
      gltf.scene.traverse((o) => {
        const m = o as THREE.Mesh; if (!m.isMesh) return;
        const g = m.geometry; const p = g.getAttribute("position"); const base = pos.length / 3; const v = new THREE.Vector3();
        for (let i = 0; i < p.count; i++) { v.fromBufferAttribute(p, i).applyMatrix4(m.matrixWorld); pos.push(v.x, v.y, v.z); }
        if (g.index) for (let i = 0; i < g.index.count; i++) idx.push(g.index.getX(i) + base);
        else for (let i = 0; i < p.count; i++) idx.push(i + base);
      });
      geometria.current = { pos: Float32Array.from(pos), idx: Uint32Array.from(idx) };
      setCarregando("");
    }, undefined, (e) => setCarregando(`Erro ao carregar: ${(e as Error).message ?? e}`));
    const loop = () => { if (!vivo) return; ctl.update(); r.render(cena, cam); requestAnimationFrame(loop); }; loop();
    return () => { vivo = false; ctl.dispose(); r.dispose(); r.domElement.remove(); };
  }, [glbUrl]);

  function processar() {
    if (!geometria.current) return;
    setProcessando(true); setSaida(null); setEstado("");
    const w = new Worker(new URL("../lib/malha.worker.ts", import.meta.url), { type: "module" });
    const { pos, idx } = geometria.current;
    w.onmessage = async (e) => {
      w.terminate(); setProcessando(false);
      if (!e.data.ok) { setEstado(`Erro: ${e.data.erro}`); return; }
      setSaida(e.data);
      await salvar(e.data);
    };
    w.postMessage({ pos: pos.slice(), idx: idx.slice(), opcoes: { alturaMm: altura, yParaCima: true, giroZGraus: giro }, nome });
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
      if (up.error) { setEstado(`Não salvou no projeto (${up.error.message}). Os downloads abaixo funcionam.`); return; }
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

  const r = saida?.relatorio;
  return (
    <section className="preparar">
      <div className="topo-preparar"><h3>Preparar para impressão</h3><button className="discreto" onClick={fechar}>Fechar</button></div>
      <div className="visor"><div ref={caixa} className="tela3d" />{carregando && <p className="sobre">{carregando}</p>}</div>
      <small>Arraste para girar, role para aproximar.</small>
      <div className="grade" style={{ marginTop: 12 }}>
        <label>Altura final (mm)<input type="number" min={20} max={256} value={altura} onChange={(e) => setAltura(+e.target.value)} /></label>
        <label>Girar de frente<select value={giro} onChange={(e) => setGiro(+e.target.value)}>
          <option value={0}>0°</option><option value={90}>90°</option><option value={180}>180°</option><option value={270}>270°</option>
        </select></label>
        <div style={{ alignSelf: "end" }}><button disabled={!!carregando || processando} onClick={processar}>{processando ? "Processando…" : "Reparar e gerar STL/3MF"}</button></div>
      </div>
      {r && (
        <div className="relatorio">
          <p><strong>{r.volumeValido ? "✔ Malha fechada, pronta para fatiar" : "⚠ Malha com problemas"}</strong></p>
          <table><tbody>
            <tr><td>Tamanho</td><td>{r.dimensoesMm[0]} × {r.dimensoesMm[1]} × {r.dimensoesMm[2]} mm</td></tr>
            <tr><td>Volume</td><td>{r.volumeCm3.toLocaleString("pt-BR")} cm³</td></tr>
            <tr><td>Filamento (estimativa)</td><td>~{saida!.gramas} g · confirme no fatiador</td></tr>
            <tr><td>Faces</td><td>{r.faces.toLocaleString("pt-BR")}</td></tr>
            <tr><td>Furos fechados</td><td>{r.furosFechados}</td></tr>
            <tr><td>Corpos</td><td>{r.corpos}</td></tr>
          </tbody></table>
          {r.alertas.map((a) => <p className="aviso" key={a}>{a}</p>)}
          <div className="acoes">
            <button onClick={() => baixar(saida!.tmf as Uint8Array<ArrayBuffer>, `${nome}_${altura}mm.3mf`, "model/3mf")}>Baixar 3MF</button>
            <button onClick={() => baixar(saida!.stl, `${nome}_${altura}mm.stl`, "model/stl")}>Baixar STL</button>
          </div>
        </div>
      )}
      {estado && <p>{estado}</p>}
    </section>
  );
}
