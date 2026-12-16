import { useMemo, useState } from "react";
import { supabase } from "../lib/supabase";
import { calcularPreco, type EntradaPreco } from "../lib/precificacao";

const brl = (n: number) => n.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

function Num({ rotulo, valor, set, passo = 0.01, dica }: { rotulo: string; valor: number; set: (n: number) => void; passo?: number; dica?: string }) {
  return <label>{rotulo}<input type="number" step={passo} min={0} value={valor} onChange={(e) => set(+e.target.value)} />{dica && <small>{dica}</small>}</label>;
}

export default function Orcamento({ orgId, projetoId }: { orgId: string; projetoId?: string }) {
  const [horas, setHoras] = useState(5.2);
  const [gramas, setGramas] = useState(98);
  const [purga, setPurga] = useState(0);
  const [precoKg, setPrecoKg] = useState(0);
  const [potencia, setPotencia] = useState(0);
  const [tarifa, setTarifa] = useState(0);
  const [fonteTarifa, setFonteTarifa] = useState("");
  const [valorHora, setValorHora] = useState(0);
  const [horasMao, setHorasMao] = useState(1.5);
  const [falha, setFalha] = useState(10);
  const [extras, setExtras] = useState(0);
  const [taxas, setTaxas] = useState(0);
  const [modo, setModo] = useState<"margem" | "markup">("margem");
  const [pct, setPct] = useState(50);
  const [estado, setEstado] = useState("");

  const entrada: EntradaPreco = useMemo(() => ({
    quantidade: 1,
    tempoImpressaoHoras: horas,
    materiais: precoKg > 0 ? [{ nome: "Filamento", precoPorKg: precoKg, gramasPeca: gramas, gramasPurgaDescarte: purga }] : [],
    energia: potencia > 0 && tarifa > 0 ? { potenciaMediaW: potencia, tarifaRsKwh: tarifa, fonteTarifa: fonteTarifa || undefined } : undefined,
    maoDeObra: valorHora > 0 ? { valorHora, horas: horasMao } : undefined,
    taxaFalhaPercentual: falha,
    extras: extras > 0 ? [{ descricao: "Embalagem e extras", valor: extras }] : [],
    taxasSobrePrecoPercentual: taxas,
    modo: { tipo: modo, percentual: pct },
  }), [horas, gramas, purga, precoKg, potencia, tarifa, fonteTarifa, valorHora, horasMao, falha, extras, taxas, modo, pct]);

  let resultado: ReturnType<typeof calcularPreco> | null = null;
  let erro = "";
  try { resultado = calcularPreco(entrada); } catch (e) { erro = (e as Error).message; }

  async function salvar() {
    if (!resultado) return;
    const { error } = await supabase.from("pricing_quotes").insert({
      org_id: orgId, project_id: projetoId ?? null, entrada, resultado, fonte_tarifa: fonteTarifa || null,
    });
    setEstado(error ? `Erro: ${error.message}` : "Orçamento salvo como rascunho.");
  }

  return (
    <main className="caixa larga duas">
      <section>
        <h2>Orçamento</h2>
        <h3>Do fatiador</h3>
        <div className="grade">
          <Num rotulo="Tempo de impressão (h)" valor={horas} set={setHoras} passo={0.1} />
          <Num rotulo="Filamento da peça (g)" valor={gramas} set={setGramas} passo={1} />
          <Num rotulo="Purga / descarte (g)" valor={purga} set={setPurga} passo={1} dica="AMS: torre e trocas de cor" />
        </div>
        <h3>Seus custos</h3>
        <div className="grade">
          <Num rotulo="Filamento (R$/kg)" valor={precoKg} set={setPrecoKg} />
          <Num rotulo="Potência média (W)" valor={potencia} set={setPotencia} passo={1} dica="Meça com tomada medidora" />
          <Num rotulo="Tarifa (R$/kWh)" valor={tarifa} set={setTarifa} dica="Com tributos, da sua conta de luz" />
          <label>Fonte da tarifa<input value={fonteTarifa} onChange={(e) => setFonteTarifa(e.target.value)} placeholder="Ex.: conta de luz 11/2026" /></label>
          <Num rotulo="Sua hora (R$)" valor={valorHora} set={setValorHora} />
          <Num rotulo="Horas de trabalho" valor={horasMao} set={setHorasMao} passo={0.25} dica="Preparo, acabamento, atendimento" />
          <Num rotulo="Falhas (%)" valor={falha} set={setFalha} passo={1} />
          <Num rotulo="Embalagem e extras (R$)" valor={extras} set={setExtras} />
          <Num rotulo="Taxas sobre o preço (%)" valor={taxas} set={setTaxas} passo={0.5} dica="Marketplace, cartão, imposto" />
        </div>
        <h3>Preço</h3>
        <div className="grade">
          <label>Modo<select value={modo} onChange={(e) => setModo(e.target.value as "margem" | "markup")}>
            <option value="margem">Margem sobre o preço</option><option value="markup">Markup sobre o custo</option>
          </select></label>
          <Num rotulo={modo === "margem" ? "Margem (%)" : "Markup (%)"} valor={pct} set={setPct} passo={1} />
        </div>
      </section>
      <aside className="resumo">
        {erro && <p className="erro">{erro}</p>}
        {resultado && <>
          <p className="preco">{brl(resultado.precoUnitario)}</p>
          <table><tbody>
            <tr><td>Material</td><td>{brl(resultado.custoMaterial)}</td></tr>
            <tr><td>Energia</td><td>{brl(resultado.custoEnergia)}</td></tr>
            <tr><td>Mão de obra</td><td>{brl(resultado.custoMaoDeObra)}</td></tr>
            <tr><td>Falhas</td><td>{brl(resultado.custoFalhas)}</td></tr>
            <tr><td>Extras</td><td>{brl(resultado.custoExtras)}</td></tr>
            <tr className="total"><td>Custo total</td><td>{brl(resultado.custoTotal)}</td></tr>
            <tr><td>Taxas sobre o preço</td><td>{brl(resultado.taxasSobrePreco)}</td></tr>
            <tr className="total"><td>Lucro bruto estimado</td><td>{brl(resultado.lucroBrutoEstimado)}</td></tr>
          </tbody></table>
          {resultado.custosNaoInformados.length > 0 && <p className="aviso">Custos não informados: {resultado.custosNaoInformados.join(", ")}.</p>}
          {resultado.avisos.map((a) => <p className="aviso" key={a}>{a}</p>)}
          <button onClick={salvar}>Salvar orçamento</button>
          {estado && <p>{estado}</p>}
        </>}
      </aside>
    </main>
  );
}
