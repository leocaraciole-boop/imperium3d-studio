import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { supabase } from "../lib/supabase";
const PrepararImpressao = lazy(() => import("./PrepararImpressao"));

type Foto = { id: string; storage_path: string; url?: string };
type Job = { id: string; status: string; erro: string | null; criado_em: string; custo_estimado_centavos_usd: number };
type Resultado = { status: string; glb_url?: string | null; previa_url?: string | null; erro?: string | null; fila?: string };

const ROTULO: Record<string, string> = {
  executando: "Gerando…", sucesso: "Pronto", falhou: "Falhou", na_fila: "Na fila", aguardando_aprovacao: "Aguardando aprovação",
};

async function chamar(corpo: object): Promise<Resultado & { job_id?: string }> {
  const { data, error } = await supabase.functions.invoke("gerar-3d", { body: corpo });
  if (error) {
    const ctx = (error as { context?: Response }).context;
    const txt = ctx ? await ctx.json().catch(() => null) : null;
    throw new Error(txt?.erro ?? error.message);
  }
  return data;
}

export default function ProjetoDetalhe({ projetoId, voltar }: { projetoId: string; voltar: () => void }) {
  const [titulo, setTitulo] = useState("");
  const [orgId, setOrgId] = useState("");
  const [alturaPadrao, setAlturaPadrao] = useState(150);
  const [preparando, setPreparando] = useState<string | null>(null);
  const [fotos, setFotos] = useState<Foto[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [resultados, setResultados] = useState<Record<string, Resultado>>({});
  const [confirmando, setConfirmando] = useState<string | null>(null);
  const [erro, setErro] = useState("");

  const carregar = useCallback(async () => {
    const { data: p } = await supabase.from("projects").select("titulo, org_id, requisitos").eq("id", projetoId).single();
    setTitulo(p?.titulo ?? ""); setOrgId(p?.org_id ?? ""); setAlturaPadrao(p?.requisitos?.altura_mm ?? 150);
    const { data: a } = await supabase.from("assets").select("id, storage_path").eq("project_id", projetoId).eq("tipo", "foto").order("criado_em");
    const comUrl = await Promise.all((a ?? []).map(async (f) => ({
      ...f, url: (await supabase.storage.from("referencias").createSignedUrl(f.storage_path, 3600)).data?.signedUrl,
    })));
    setFotos(comUrl);
    const { data: j } = await supabase.from("generation_jobs").select("id, status, erro, criado_em, custo_estimado_centavos_usd")
      .eq("project_id", projetoId).order("criado_em", { ascending: false });
    setJobs(j ?? []);
  }, [projetoId]);

  useEffect(() => { carregar(); }, [carregar]);

  // Acompanha gerações em andamento e busca o resultado das prontas
  useEffect(() => {
    const pendentes = jobs.filter((j) => j.status === "executando" || (j.status === "sucesso" && !resultados[j.id]));
    if (!pendentes.length) return;
    let cancelado = false;
    const tick = async () => {
      for (const j of pendentes) {
        try {
          const r = await chamar({ acao: "status", job_id: j.id });
          if (cancelado) return;
          setResultados((prev) => ({ ...prev, [j.id]: r }));
          if (r.status !== j.status) carregar();
        } catch (e) { setErro((e as Error).message); }
      }
    };
    tick();
    const t = setInterval(tick, 10000);
    return () => { cancelado = true; clearInterval(t); };
  }, [jobs, resultados, carregar]);

  async function gerar(fotoId: string) {
    setConfirmando(null); setErro("");
    try {
      await chamar({ acao: "enviar", project_id: projetoId, asset_id: fotoId });
      carregar();
    } catch (e) { setErro((e as Error).message); }
  }

  return (
    <main className="caixa larga">
      <button className="link" onClick={voltar}>← Projetos</button>
      <h2>{titulo}</h2>
      {erro && <p className="erro">{erro}</p>}

      <h3>Fotos</h3>
      {fotos.length === 0 && <p>Nenhuma foto neste projeto.</p>}
      <div className="fotos">
        {fotos.map((f) => (
          <div key={f.id} className="foto">
            {f.url && <img src={f.url} alt="Referência" />}
            {confirmando === f.id ? (
              <div className="confirmar">
                <p>Gerar o modelo 3D desta foto com o Tripo H3.5 custa <strong>US$ 0,40</strong> (debitado do limite mensal da empresa).</p>
                <button onClick={() => gerar(f.id)}>Confirmar e gerar</button>
                <button className="discreto" onClick={() => setConfirmando(null)}>Cancelar</button>
              </div>
            ) : (
              <button onClick={() => setConfirmando(f.id)}>Gerar 3D (US$ 0,40)</button>
            )}
          </div>
        ))}
      </div>

      <h3>Gerações</h3>
      {jobs.length === 0 && <p>Nenhuma geração ainda.</p>}
      <ul className="lista">
        {jobs.map((j) => {
          const r = resultados[j.id];
          return (
            <li key={j.id}>
              <div>
                <strong>Tripo H3.5</strong> <span className="selo">{ROTULO[j.status] ?? j.status}</span>
                {j.status === "executando" && <small>Leva de 2 a 5 minutos. Pode fechar a página e voltar depois.</small>}
                {j.erro && <small className="erro">{j.erro.slice(0, 200)}</small>}
                {r?.previa_url && <img className="previa" src={r.previa_url} alt="Prévia do modelo" />}
              </div>
              <small>{new Date(j.criado_em).toLocaleString("pt-BR")} · US$ {(j.custo_estimado_centavos_usd / 100).toFixed(2)}</small>
              {r?.glb_url && <div className="acoes-job">
                <button onClick={() => setPreparando(r.glb_url!)}>Preparar para impressão</button>
                <a className="link" href={r.glb_url} download>Baixar GLB</a>
              </div>}
            </li>
          );
        })}
      </ul>

      {preparando && orgId && (
        <Suspense fallback={<p>Carregando visualizador…</p>}><PrepararImpressao key={preparando} glbUrl={preparando} projetoId={projetoId} orgId={orgId} fotos={fotos.map((f) => f.url).filter((u): u is string => !!u)}
          alturaPadrao={alturaPadrao} nome={titulo.replace(/[^\w-]+/g, "_").slice(0, 40) || "modelo"} fechar={() => setPreparando(null)} /></Suspense>
      )}
    </main>
  );
}
