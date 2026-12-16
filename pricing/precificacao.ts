/**
 * Imperium Smart Pricing — núcleo de cálculo (puro, sem I/O).
 * Roda igual no navegador, em Supabase Edge Functions (Deno) e em Node.
 *
 * Regras do prompt mestre aplicadas aqui:
 *  - energia = potência média (kW) × tempo (h) × tarifa (R$/kWh); tarifa e potência são ENTRADAS editáveis,
 *    nunca valores inventados pelo sistema;
 *  - markup sobre custo ≠ margem sobre preço; margem >= 100% é rejeitada;
 *  - "lucro bruto estimado", nunca "lucro líquido", e lista de custos que o usuário deixou em branco.
 */

export type ModoPreco =
  | { tipo: "markup"; percentual: number } // preço = custo × (1 + p)
  | { tipo: "margem"; percentual: number }; // preço = custo ÷ (1 − m)

export interface Material {
  nome: string; // ex.: "PLA Preto Marca X"
  precoPorKg: number; // R$/kg
  gramasPeca: number; // gramas do fatiador (peça)
  gramasSuporte?: number;
  gramasPurgaDescarte?: number; // purga AMS, torre, brim etc.
}

export interface EntradaPreco {
  quantidade: number;
  tempoImpressaoHoras: number; // por lote/placa conforme fatiador
  materiais: Material[];
  energia?: {
    potenciaMediaW: number; // medida ou informada pelo usuário
    tarifaRsKwh: number; // tarifa com tributos, informada/auditável
    fonteTarifa?: string; // ex.: "Conta de luz 11/2026" ou "ANEEL REH nº ..."
  };
  maoDeObra?: { valorHora: number; horas: number }; // preparo, acabamento, montagem, atendimento…
  depreciacao?: { valorMaquina: number; vidaUtilHoras: number; manutencaoPorHora?: number };
  taxaFalhaPercentual?: number; // ex.: 5 = reimprime 5% das vezes
  extras?: { descricao: string; valor: number }[]; // embalagem, cola, frete…
  taxasSobrePrecoPercentual?: number; // comissão marketplace, gateway, imposto sobre faturamento
  modo: ModoPreco;
  descontoPercentual?: number;
}

export interface ResultadoPreco {
  custoMaterial: number;
  custoEnergia: number;
  custoMaoDeObra: number;
  custoDepreciacao: number;
  custoFalhas: number;
  custoExtras: number;
  custoTotal: number;
  custoUnitario: number;
  precoTotal: number;
  precoUnitario: number;
  taxasSobrePreco: number;
  lucroBrutoEstimado: number;
  margemEfetivaPercentual: number;
  markupEfetivoPercentual: number;
  custosNaoInformados: string[];
  avisos: string[];
}

const r2 = (n: number) => Math.round(n * 100) / 100;

export function calcularPreco(e: EntradaPreco): ResultadoPreco {
  if (!(e.quantidade >= 1)) throw new Error("Quantidade deve ser pelo menos 1.");
  if (e.tempoImpressaoHoras < 0) throw new Error("Tempo de impressão não pode ser negativo.");

  const custosNaoInformados: string[] = [];
  const avisos: string[] = [];

  const custoMaterial = e.materiais.reduce((s, m) => {
    const g = m.gramasPeca + (m.gramasSuporte ?? 0) + (m.gramasPurgaDescarte ?? 0);
    return s + (g / 1000) * m.precoPorKg;
  }, 0);
  if (e.materiais.length === 0) custosNaoInformados.push("material");

  let custoEnergia = 0;
  if (e.energia) {
    custoEnergia = (e.energia.potenciaMediaW / 1000) * e.tempoImpressaoHoras * e.energia.tarifaRsKwh;
    if (!e.energia.fonteTarifa) avisos.push("Tarifa de energia sem fonte registrada.");
  } else custosNaoInformados.push("energia elétrica");

  const custoMaoDeObra = e.maoDeObra ? e.maoDeObra.valorHora * e.maoDeObra.horas : 0;
  if (!e.maoDeObra) custosNaoInformados.push("mão de obra");

  let custoDepreciacao = 0;
  if (e.depreciacao) {
    if (!(e.depreciacao.vidaUtilHoras > 0)) throw new Error("Vida útil da máquina deve ser maior que zero.");
    custoDepreciacao =
      (e.depreciacao.valorMaquina / e.depreciacao.vidaUtilHoras + (e.depreciacao.manutencaoPorHora ?? 0)) *
      e.tempoImpressaoHoras;
  } else custosNaoInformados.push("depreciação/manutenção da impressora");

  const custoExtras = (e.extras ?? []).reduce((s, x) => s + x.valor, 0);
  if (!e.extras?.length) custosNaoInformados.push("embalagem/frete/acessórios");

  const custoProducao = custoMaterial + custoEnergia + custoDepreciacao;
  const taxaFalha = (e.taxaFalhaPercentual ?? 0) / 100;
  if (taxaFalha < 0 || taxaFalha >= 1) throw new Error("Taxa de falha deve estar entre 0% e 99%.");
  // falha repete material, energia e máquina (não a mão de obra de atendimento)
  const custoFalhas = custoProducao * taxaFalha;
  if (e.taxaFalhaPercentual === undefined) custosNaoInformados.push("taxa de falha/reimpressão");

  const custoTotal = custoProducao + custoFalhas + custoMaoDeObra + custoExtras;

  // Preço-base pelo modo escolhido
  const p = e.modo.percentual / 100;
  let precoBase: number;
  if (e.modo.tipo === "markup") {
    if (p < 0) throw new Error("Markup não pode ser negativo.");
    precoBase = custoTotal * (1 + p);
  } else {
    if (p >= 1) throw new Error("Margem sobre preço precisa ser menor que 100%.");
    if (p < 0) throw new Error("Margem não pode ser negativa.");
    precoBase = custoTotal / (1 - p);
  }

  // Taxas proporcionais ao preço (marketplace, gateway, imposto simples): "gross-up"
  const t = (e.taxasSobrePrecoPercentual ?? 0) / 100;
  if (t >= 1) throw new Error("Taxas sobre o preço precisam ser menores que 100%.");
  if (e.taxasSobrePrecoPercentual === undefined) custosNaoInformados.push("taxas/comissões/impostos sobre a venda");
  let precoTotal = precoBase / (1 - t);

  const d = (e.descontoPercentual ?? 0) / 100;
  if (d < 0 || d >= 1) throw new Error("Desconto deve estar entre 0% e 99%.");
  precoTotal = precoTotal * (1 - d);

  const taxasSobrePreco = precoTotal * t;
  const lucroBrutoEstimado = precoTotal - taxasSobrePreco - custoTotal;
  if (lucroBrutoEstimado < 0) avisos.push("Com este desconto o pedido dá prejuízo.");

  return {
    custoMaterial: r2(custoMaterial),
    custoEnergia: r2(custoEnergia),
    custoMaoDeObra: r2(custoMaoDeObra),
    custoDepreciacao: r2(custoDepreciacao),
    custoFalhas: r2(custoFalhas),
    custoExtras: r2(custoExtras),
    custoTotal: r2(custoTotal),
    custoUnitario: r2(custoTotal / e.quantidade),
    precoTotal: r2(precoTotal),
    precoUnitario: r2(precoTotal / e.quantidade),
    taxasSobrePreco: r2(taxasSobrePreco),
    lucroBrutoEstimado: r2(lucroBrutoEstimado),
    margemEfetivaPercentual: precoTotal > 0 ? r2((lucroBrutoEstimado / precoTotal) * 100) : 0,
    markupEfetivoPercentual: custoTotal > 0 ? r2((lucroBrutoEstimado / custoTotal) * 100) : 0,
    custosNaoInformados,
    avisos,
  };
}
