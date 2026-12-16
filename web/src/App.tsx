import { useEffect, useState } from "react";
import type { Session } from "@supabase/supabase-js";
import { supabase, supabaseConfigurado } from "./lib/supabase";
import Login from "./telas/Login";
import CriarEmpresa from "./telas/CriarEmpresa";
import Projetos from "./telas/Projetos";
import NovoProjeto from "./telas/NovoProjeto";
import Orcamento from "./telas/Orcamento";
import ProjetoDetalhe from "./telas/ProjetoDetalhe";

export type Tela = { nome: "projetos" } | { nome: "novo" } | { nome: "orcamento"; projetoId?: string } | { nome: "projeto"; projetoId: string };

export default function App() {
  const [sessao, setSessao] = useState<Session | null>(null);
  const [orgId, setOrgId] = useState<string | null | undefined>(undefined);
  const [tela, setTela] = useState<Tela>({ nome: "projetos" });

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => setSessao(data.session));
    const { data } = supabase.auth.onAuthStateChange((_e, s) => setSessao(s));
    return () => data.subscription.unsubscribe();
  }, []);

  useEffect(() => {
    if (!sessao) return;
    supabase.from("memberships").select("org_id").limit(1).then(({ data }) => setOrgId(data?.[0]?.org_id ?? null));
  }, [sessao]);

  if (!supabaseConfigurado)
    return <main className="caixa"><h1>Imperium 3D Studio</h1><p>Configure <code>VITE_SUPABASE_URL</code> e <code>VITE_SUPABASE_PUBLISHABLE_KEY</code> no arquivo <code>.env</code>.</p></main>;
  if (!sessao) return <Login />;
  if (orgId === undefined) return <main className="caixa">Carregando…</main>;
  if (orgId === null) return <CriarEmpresa aoCriar={setOrgId} />;

  return (
    <div>
      <header className="topo">
        <strong>Imperium 3D Studio</strong>
        <nav>
          <button onClick={() => setTela({ nome: "projetos" })}>Projetos</button>
          <button onClick={() => setTela({ nome: "novo" })}>Novo projeto</button>
          <button onClick={() => setTela({ nome: "orcamento" })}>Orçamento</button>
          <button className="discreto" onClick={() => supabase.auth.signOut()}>Sair</button>
        </nav>
      </header>
      {tela.nome === "projetos" && <Projetos orgId={orgId} irPara={setTela} />}
      {tela.nome === "novo" && <NovoProjeto orgId={orgId} aoSalvar={(id) => setTela({ nome: "projeto", projetoId: id })} />}
      {tela.nome === "projeto" && <ProjetoDetalhe projetoId={tela.projetoId} voltar={() => setTela({ nome: "projetos" })} />}
      {tela.nome === "orcamento" && <Orcamento orgId={orgId} projetoId={tela.projetoId} />}
    </div>
  );
}
