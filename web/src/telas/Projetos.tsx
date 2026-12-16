import { useEffect, useState } from "react";
import { supabase } from "../lib/supabase";
import type { Tela } from "../App";

type Projeto = { id: string; titulo: string; finalidade: string; status: string; requisitos: { altura_mm?: number }; criado_em: string };

const STATUS: Record<string, string> = {
  rascunho: "Rascunho", coletando_referencias: "Coletando referências", analise: "Em análise", gerando: "Gerando 3D",
  revisao: "Em revisão", pronto_para_imprimir: "Pronto para imprimir", arquivado: "Arquivado",
};

export default function Projetos({ orgId, irPara }: { orgId: string; irPara: (t: Tela) => void }) {
  const [lista, setLista] = useState<Projeto[] | null>(null);
  useEffect(() => {
    supabase.from("projects").select("id,titulo,finalidade,status,requisitos,criado_em").eq("org_id", orgId)
      .order("atualizado_em", { ascending: false }).then(({ data }) => setLista((data as Projeto[]) ?? []));
  }, [orgId]);
  if (!lista) return <main className="caixa">Carregando…</main>;
  return (
    <main className="caixa larga">
      <h2>Projetos</h2>
      {lista.length === 0 && <p>Nenhum projeto ainda. Comece em <button className="link" onClick={() => irPara({ nome: "novo" })}>Novo projeto</button>.</p>}
      <ul className="lista">
        {lista.map((p) => (
          <li key={p.id}>
            <div><button className="link" onClick={() => irPara({ nome: "projeto", projetoId: p.id })}><strong>{p.titulo}</strong></button> <span className="selo">{STATUS[p.status] ?? p.status}</span></div>
            <small>{p.finalidade} · {p.requisitos?.altura_mm ? `${p.requisitos.altura_mm} mm` : "altura não definida"} · {new Date(p.criado_em).toLocaleDateString("pt-BR")}</small>
            <button onClick={() => irPara({ nome: "orcamento", projetoId: p.id })}>Orçar</button>
          </li>
        ))}
      </ul>
    </main>
  );
}
