import { prepararParaImpressao, exportarSTL, exportar3MF, estimarGramas } from "./malha";

self.onmessage = (e: MessageEvent) => {
  const { pos, idx, opcoes, nome } = e.data;
  try {
    const { malha, relatorio } = prepararParaImpressao(pos, idx, opcoes);
    const stl = exportarSTL(malha);
    const tmf = exportar3MF(malha, nome);
    const gramas = estimarGramas(relatorio);
    (self as unknown as Worker).postMessage({ ok: true, relatorio, gramas, stl, tmf }, [stl, tmf.buffer]);
  } catch (err) {
    (self as unknown as Worker).postMessage({ ok: false, erro: (err as Error).message });
  }
};
