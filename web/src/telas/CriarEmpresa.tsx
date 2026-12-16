import { useState } from "react";
import { supabase } from "../lib/supabase";

export default function CriarEmpresa({ aoCriar }: { aoCriar: (id: string) => void }) {
  const [nome, setNome] = useState("");
  const [erro, setErro] = useState("");
  async function criar(e: React.FormEvent) {
    e.preventDefault();
    const { data, error } = await supabase.rpc("criar_organizacao", { p_nome: nome });
    if (error) setErro(error.message); else aoCriar(data as string);
  }
  return (
    <main className="caixa">
      <h1>Sua empresa</h1>
      <p>Dê um nome para o espaço de trabalho da sua empresa.</p>
      <form onSubmit={criar}>
        <input required placeholder="Ex.: Imperium Forge 3D" value={nome} onChange={(e) => setNome(e.target.value)} />
        <button type="submit">Criar</button>
      </form>
      {erro && <p className="erro">{erro}</p>}
    </main>
  );
}
