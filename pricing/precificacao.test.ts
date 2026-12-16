import { test } from "node:test";
import assert from "node:assert/strict";
import { calcularPreco, type EntradaPreco } from "./precificacao.ts";

const base: EntradaPreco = {
  quantidade: 1,
  tempoImpressaoHoras: 2.5,
  materiais: [{ nome: "PLA", precoPorKg: 100, gramasPeca: 94.32 }],
  modo: { tipo: "markup", percentual: 100 },
};

test("material: gramas × R$/kg", () => {
  const r = calcularPreco(base);
  assert.equal(r.custoMaterial, 9.43);
});

test("energia = kW × h × R$/kWh", () => {
  const r = calcularPreco({ ...base, energia: { potenciaMediaW: 100, tarifaRsKwh: 1.0, fonteTarifa: "teste" } });
  assert.equal(r.custoEnergia, 0.25); // 0,1 kW × 2,5 h × 1,00
});

test("markup 100% dobra o custo", () => {
  const r = calcularPreco({ ...base, materiais: [{ nome: "PLA", precoPorKg: 100, gramasPeca: 100 }] });
  assert.equal(r.custoTotal, 10);
  assert.equal(r.precoTotal, 20);
  assert.equal(r.margemEfetivaPercentual, 50);
});

test("margem 50% sobre preço também dá 20 para custo 10 (e margem efetiva 50%)", () => {
  const r = calcularPreco({
    ...base,
    materiais: [{ nome: "PLA", precoPorKg: 100, gramasPeca: 100 }],
    modo: { tipo: "margem", percentual: 50 },
  });
  assert.equal(r.precoTotal, 20);
});

test("markup 30% ≠ margem 30%", () => {
  const m = { nome: "PLA", precoPorKg: 100, gramasPeca: 100 };
  const a = calcularPreco({ ...base, materiais: [m], modo: { tipo: "markup", percentual: 30 } });
  const b = calcularPreco({ ...base, materiais: [m], modo: { tipo: "margem", percentual: 30 } });
  assert.equal(a.precoTotal, 13);
  assert.equal(b.precoTotal, 14.29);
});

test("margem >= 100% é rejeitada", () => {
  assert.throws(() => calcularPreco({ ...base, modo: { tipo: "margem", percentual: 100 } }), /menor que 100%/);
});

test("taxas sobre o preço são embutidas e lucro bruto fica correto", () => {
  const r = calcularPreco({
    ...base,
    materiais: [{ nome: "PLA", precoPorKg: 100, gramasPeca: 100 }],
    modo: { tipo: "margem", percentual: 50 },
    taxasSobrePrecoPercentual: 20,
  });
  assert.equal(r.precoTotal, 25); // 20 / 0,8
  assert.equal(r.taxasSobrePreco, 5);
  assert.equal(r.lucroBrutoEstimado, 10);
});

test("custos omitidos são listados", () => {
  const r = calcularPreco(base);
  for (const c of ["energia elétrica", "mão de obra", "depreciação/manutenção da impressora"]) {
    assert.ok(r.custosNaoInformados.includes(c), c);
  }
});

test("desconto que gera prejuízo produz aviso", () => {
  const r = calcularPreco({ ...base, modo: { tipo: "markup", percentual: 10 }, descontoPercentual: 30 });
  assert.ok(r.lucroBrutoEstimado < 0);
  assert.ok(r.avisos.some((a) => a.includes("prejuízo")));
});

test("cenário completo do boneco de 15 cm (valores de exemplo, não tarifas reais)", () => {
  const r = calcularPreco({
    quantidade: 1,
    tempoImpressaoHoras: 150.3 / 60,
    materiais: [{ nome: "PLA", precoPorKg: 110, gramasPeca: 94.32, gramasPurgaDescarte: 0 }],
    energia: { potenciaMediaW: 95, tarifaRsKwh: 0.95, fonteTarifa: "exemplo — substituir pela conta real" },
    maoDeObra: { valorHora: 30, horas: 0.75 },
    depreciacao: { valorMaquina: 3500, vidaUtilHoras: 5000, manutencaoPorHora: 0.2 },
    taxaFalhaPercentual: 5,
    extras: [{ descricao: "embalagem", valor: 4 }],
    taxasSobrePrecoPercentual: 0,
    modo: { tipo: "margem", percentual: 40 },
  });
  assert.equal(r.custosNaoInformados.length, 0);
  assert.ok(r.precoTotal > r.custoTotal);
  assert.equal(r.margemEfetivaPercentual, 40);
});
