// Orçamento comparativo do corredor (caso 1) por número de cores.
// Valores de insumo são FICTÍCIOS (marcados) até o usuário informar os reais.
import { calcularPreco } from "./precificacao.ts";

const PLA = 110; // R$/kg — fictício
const variantes = [
  { nome: "1 cor", horas: 5.2, peca: 98, purga: 0, trocas: 0 },
  { nome: "2 cores", horas: 15.2, peca: 107, purga: 244, trocas: 615 },
  { nome: "4 cores", horas: 29.8, peca: 112, purga: 618, trocas: 1583 },
];
for (const v of variantes) {
  const r = calcularPreco({
    quantidade: 1,
    tempoImpressaoHoras: v.horas,
    materiais: [{ nome: "PLA (fictício)", precoPorKg: PLA, gramasPeca: v.peca, gramasPurgaDescarte: v.purga }],
    energia: { potenciaMediaW: 95, tarifaRsKwh: 0.95, fonteTarifa: "fictício" },
    maoDeObra: { valorHora: 30, horas: 1.5 },
    taxaFalhaPercentual: 10,
    extras: [{ descricao: "embalagem", valor: 5 }],
    modo: { tipo: "margem", percentual: 50 },
  });
  console.log(`${v.nome.padEnd(8)} custo R$ ${r.custoTotal.toFixed(2).padStart(7)}  preço R$ ${r.precoTotal.toFixed(2).padStart(7)}  material R$ ${r.custoMaterial.toFixed(2)}`);
}
