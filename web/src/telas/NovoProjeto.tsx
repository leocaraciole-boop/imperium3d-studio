import { useState } from "react";
import { supabase } from "../lib/supabase";

async function sha256(f: File) {
  const h = await crypto.subtle.digest("SHA-256", await f.arrayBuffer());
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export default function NovoProjeto({ orgId, aoSalvar }: { orgId: string; aoSalvar: (id: string) => void }) {
  const [titulo, setTitulo] = useState("");
  const [finalidade, setFinalidade] = useState<"decorativa" | "funcional">("decorativa");
  const [altura, setAltura] = useState(150);
  const [cores, setCores] = useState(1);
  const [observacoes, setObservacoes] = useState("");
  const [fotos, setFotos] = useState<File[]>([]);
  const [temPessoa, setTemPessoa] = useState(true);
  const [consentimento, setConsentimento] = useState(false);
  const [menor, setMenor] = useState(false);
  const [estado, setEstado] = useState("");

  const bloqueado = temPessoa && !consentimento;

  async function salvar(e: React.FormEvent) {
    e.preventDefault();
    if (bloqueado) return;
    setEstado("Salvando…");
    const { data: user } = await supabase.auth.getUser();
    const { data: proj, error } = await supabase.from("projects").insert({
      org_id: orgId, criado_por: user.user?.id, titulo, finalidade,
      status: fotos.length ? "coletando_referencias" : "rascunho",
      requisitos: { altura_mm: altura, cores, observacoes, tem_pessoa: temPessoa },
      consentimento_imagem: temPessoa ? consentimento : false, envolve_menor: menor,
    }).select("id").single();
    if (error || !proj) return setEstado(`Erro: ${error?.message}`);

    for (const [i, f] of fotos.entries()) {
      setEstado(`Enviando foto ${i + 1} de ${fotos.length}…`);
      const ext = f.name.split(".").pop()?.toLowerCase() || "jpg";
      const caminho = `${orgId}/${proj.id}/foto_${i + 1}_${Date.now()}.${ext}`;
      const up = await supabase.storage.from("referencias").upload(caminho, f, { contentType: f.type });
      if (up.error) return setEstado(`Erro no envio: ${up.error.message}`);
      await supabase.from("assets").insert({
        org_id: orgId, project_id: proj.id, tipo: "foto", papel: i === 0 ? "frente" : "referencia",
        storage_path: caminho, sha256: await sha256(f), bytes: f.size,
      });
    }
    setEstado("");
    aoSalvar(proj.id);
  }

  return (
    <main className="caixa larga">
      <h2>Novo projeto</h2>
      <form onSubmit={salvar} className="grade">
        <label>Nome do projeto<input required value={titulo} onChange={(e) => setTitulo(e.target.value)} placeholder="Ex.: Boneco do corredor Marco" /></label>
        <label>Finalidade
          <select value={finalidade} onChange={(e) => setFinalidade(e.target.value as "decorativa" | "funcional")}>
            <option value="decorativa">Decorativa (boneco, miniatura, presente)</option>
            <option value="funcional">Funcional (suporte, peça de reposição)</option>
          </select>
        </label>
        <label>Altura final (mm)<input type="number" min={20} max={320} value={altura} onChange={(e) => setAltura(+e.target.value)} /></label>
        <label>Cores<select value={cores} onChange={(e) => setCores(+e.target.value)}>
          <option value={1}>1 cor (mais barato, pintura à mão opcional)</option>
          <option value={2}>2 cores no AMS (cerca de 3× o tempo)</option>
          <option value={4}>4 cores no AMS (cerca de 6× o tempo)</option>
        </select></label>
        <label className="inteira">Fotos de referência (frente, perfil, costas)
          <input type="file" accept="image/*" multiple onChange={(e) => setFotos([...(e.target.files ?? [])])} />
          <small>{fotos.length ? `${fotos.length} foto(s) selecionada(s)` : "Uma foto de frente já funciona; mais ângulos melhoram o resultado."}</small>
        </label>
        <label className="inteira">Observações<textarea value={observacoes} onChange={(e) => setObservacoes(e.target.value)} placeholder="Pose, detalhes que não podem faltar, base com nome…" /></label>

        <fieldset className="inteira">
          <legend>Imagem de pessoa (LGPD)</legend>
          <label className="check"><input type="checkbox" checked={temPessoa} onChange={(e) => setTemPessoa(e.target.checked)} /> As fotos mostram uma pessoa</label>
          {temPessoa && <>
            <label className="check"><input type="checkbox" checked={consentimento} onChange={(e) => setConsentimento(e.target.checked)} /> A pessoa retratada autorizou o uso da imagem e o envio para serviços de IA 3D</label>
            <label className="check"><input type="checkbox" checked={menor} onChange={(e) => setMenor(e.target.checked)} /> Envolve menor de idade (exige autorização do responsável)</label>
          </>}
        </fieldset>

        <div className="inteira">
          <button type="submit" disabled={bloqueado}>Salvar projeto</button>
          {bloqueado && <small className="erro"> Sem autorização da pessoa retratada, o projeto não pode seguir.</small>}
          {estado && <p>{estado}</p>}
        </div>
      </form>
    </main>
  );
}
