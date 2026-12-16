// Edge Function: geração 3D via Fal (Tripo H3.5) com aprovação, teto de gasto e registro de custo.
// Ações (POST JSON):
//   { acao: "enviar", project_id, asset_id }  → cria job aprovado pelo usuário logado, debita carteira, envia à Fal
//   { acao: "status", job_id }                → consulta a Fal; ao concluir salva o GLB no Storage e registra mesh
// Segredo necessário: FAL_KEY (Supabase → Edge Functions → Secrets). Nunca vai para o navegador.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const ENDPOINT = "tripo3d/h3.5/image-to-3d";
const CUSTO_CENTAVOS_USD = 40; // US$ 0,40 por geração (preço Fal verificado em 16/12/2026)
const BUCKET = "referencias";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const resp = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const url = Deno.env.get("SUPABASE_URL")!;
    const usuario = createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
    });
    const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { data: u } = await usuario.auth.getUser();
    if (!u.user) return resp({ erro: "Faça login de novo." }, 401);

    const corpo = await req.json();
    if (corpo.acao === "enviar") return await enviar(corpo, u.user.id, usuario, admin);
    if (corpo.acao === "status") return await status(corpo, usuario, admin);
    return resp({ erro: "Ação desconhecida." }, 400);
  } catch (e) {
    return resp({ erro: (e as Error).message }, 500);
  }
});

// deno-lint-ignore no-explicit-any
type Cliente = any;

async function enviar(c: { project_id: string; asset_id: string }, userId: string, usuario: Cliente, admin: Cliente) {
  const falKey = Deno.env.get("FAL_KEY");
  if (!falKey) return resp({ erro: "Geração 3D ainda não configurada (falta o segredo FAL_KEY no Supabase)." }, 503);

  // RLS do cliente do usuário garante que ele é membro da organização do projeto.
  const { data: proj } = await usuario.from("projects").select("id, org_id, requisitos, consentimento_imagem, envolve_menor").eq("id", c.project_id).single();
  if (!proj) return resp({ erro: "Projeto não encontrado." }, 404);
  const { data: foto } = await usuario.from("assets").select("id, storage_path, tipo").eq("id", c.asset_id).eq("project_id", proj.id).single();
  if (!foto || foto.tipo !== "foto") return resp({ erro: "Foto não encontrada neste projeto." }, 404);
  if (proj.requisitos?.tem_pessoa !== false && !proj.consentimento_imagem)
    return resp({ erro: "Sem autorização de imagem da pessoa retratada. Não é possível gerar." }, 403);

  // Teto mensal de gasto com APIs
  const { data: carteira } = await admin.from("credit_wallets").select("limite_mensal_centavos_usd").eq("org_id", proj.org_id).single();
  const inicioMes = new Date(); inicioMes.setUTCDate(1); inicioMes.setUTCHours(0, 0, 0, 0);
  const { data: gastos } = await admin.from("credit_transactions").select("valor_centavos_usd")
    .eq("org_id", proj.org_id).gte("criado_em", inicioMes.toISOString());
  const gastoMes = -(gastos ?? []).reduce((s: number, g: { valor_centavos_usd: number }) => s + g.valor_centavos_usd, 0);
  const limite = carteira?.limite_mensal_centavos_usd ?? 0;
  if (gastoMes + CUSTO_CENTAVOS_USD > limite)
    return resp({ erro: `Limite mensal de geração atingido (US$ ${(gastoMes / 100).toFixed(2)} de US$ ${(limite / 100).toFixed(2)}).` }, 402);

  // Idempotência: a mesma foto com o mesmo motor só gera uma vez (evita clique duplo)
  const chave = `${foto.id}:${ENDPOINT}`;
  const { data: existente } = await admin.from("generation_jobs").select("id, status").eq("org_id", proj.org_id).eq("chave_idempotencia", chave).maybeSingle();
  if (existente && existente.status !== "falhou") return resp({ job_id: existente.id, status: existente.status, repetido: true });

  const { data: job, error: eJob } = existente
    ? await admin.from("generation_jobs").update({ status: "na_fila", erro: null, tentativas: 0, aprovado_por: userId, aprovado_em: new Date().toISOString() }).eq("id", existente.id).select("id").single()
    : await admin.from("generation_jobs").insert({
        org_id: proj.org_id, project_id: proj.id, status: "na_fila", custo_estimado_centavos_usd: CUSTO_CENTAVOS_USD,
        aprovado_por: userId, aprovado_em: new Date().toISOString(), chave_idempotencia: chave,
      }).select("id").single();
  if (eJob) throw eJob;

  const { data: assinada } = await admin.storage.from(BUCKET).createSignedUrl(foto.storage_path, 3600);
  const parametros = { image_url: "(url assinada, 1 h)", face_limit: 500000, texture: true, pbr: false, orientation: "align_image" };
  const r = await fetch(`https://queue.fal.run/${ENDPOINT}`, {
    method: "POST",
    headers: { Authorization: `Key ${falKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ ...parametros, image_url: assinada!.signedUrl }),
  });
  const fal = await r.json();
  if (!r.ok) {
    await admin.from("generation_jobs").update({ status: "falhou", erro: JSON.stringify(fal).slice(0, 500) }).eq("id", job.id);
    return resp({ erro: "A Fal recusou o pedido.", detalhe: fal }, 502);
  }

  await admin.from("provider_runs").insert({
    org_id: proj.org_id, generation_job_id: job.id, provedor: "fal", endpoint: ENDPOINT,
    parametros: { ...parametros, status_url: fal.status_url, response_url: fal.response_url },
    request_id_externo: fal.request_id, status: "na_fila",
  });
  await admin.from("credit_transactions").insert({ org_id: proj.org_id, valor_centavos_usd: -CUSTO_CENTAVOS_USD, motivo: "geracao", generation_job_id: job.id });
  await admin.from("generation_jobs").update({ status: "executando", tentativas: 1 }).eq("id", job.id);
  await admin.from("projects").update({ status: "gerando", atualizado_em: new Date().toISOString() }).eq("id", proj.id);
  await admin.from("audit_logs").insert({ org_id: proj.org_id, user_id: userId, acao: "gerar_3d", alvo: job.id, detalhes: { endpoint: ENDPOINT, custo_centavos_usd: CUSTO_CENTAVOS_USD } });
  return resp({ job_id: job.id, status: "executando" });
}

async function status(c: { job_id: string }, usuario: Cliente, admin: Cliente) {
  const { data: job } = await usuario.from("generation_jobs").select("id, org_id, project_id, status, erro").eq("id", c.job_id).single();
  if (!job) return resp({ erro: "Geração não encontrada." }, 404);
  const { data: run } = await admin.from("provider_runs").select("id, parametros, request_id_externo, saida_asset_id, criado_em").eq("generation_job_id", job.id).order("criado_em", { ascending: false }).limit(1).single();
  if (job.status !== "executando") {
    let glb: string | null = null;
    if (run?.saida_asset_id) {
      const { data: a } = await admin.from("assets").select("storage_path").eq("id", run.saida_asset_id).single();
      if (a) glb = (await admin.storage.from(BUCKET).createSignedUrl(a.storage_path, 3600)).data?.signedUrl ?? null;
    }
    return resp({ status: job.status, erro: job.erro, glb_url: glb, previa_url: run?.parametros?.previa_url ?? null });
  }

  const falKey = Deno.env.get("FAL_KEY")!;
  const st = await (await fetch(run.parametros.status_url, { headers: { Authorization: `Key ${falKey}` } })).json();
  if (st.status !== "COMPLETED") return resp({ status: "executando", fila: st.status, posicao: st.queue_position ?? null });

  // Trava: só uma consulta salva o resultado (evita GLB duplicado com duas abas abertas)
  const { data: trava } = await admin.from("provider_runs").update({ status: "salvando" }).eq("id", run.id).eq("status", "na_fila").select("id");
  if (!trava?.length) return resp({ status: "executando", fila: "SALVANDO" });

  const r = await fetch(run.parametros.response_url, { headers: { Authorization: `Key ${falKey}` } });
  const saida = await r.json();
  const meshUrl: string | undefined = saida?.model_mesh?.url;
  if (!r.ok || !meshUrl) {
    await admin.from("generation_jobs").update({ status: "falhou", erro: JSON.stringify(saida).slice(0, 500) }).eq("id", job.id);
    await admin.from("provider_runs").update({ status: "falhou" }).eq("id", run.id);
    // falha do fornecedor: devolve o crédito
    await admin.from("credit_transactions").insert({ org_id: job.org_id, valor_centavos_usd: CUSTO_CENTAVOS_USD, motivo: "reembolso_falha", generation_job_id: job.id });
    return resp({ status: "falhou", erro: "O motor 3D não devolveu o modelo." });
  }

  const arquivo = await (await fetch(meshUrl)).blob();
  const caminho = `${job.org_id}/${job.project_id}/modelo_tripo_${job.id}.glb`;
  const up = await admin.storage.from(BUCKET).upload(caminho, arquivo, { contentType: "model/gltf-binary", upsert: true });
  if (up.error) throw up.error;
  const { data: asset } = await admin.from("assets").insert({
    org_id: job.org_id, project_id: job.project_id, tipo: "glb", papel: "saida_ia", storage_path: caminho, bytes: arquivo.size,
  }).select("id").single();
  await admin.from("meshes").insert({ org_id: job.org_id, project_id: job.project_id, origem: "ia", asset_id: asset.id });
  const previa = saida?.rendered_image?.url ?? null;
  await admin.from("provider_runs").update({
    status: "sucesso", saida_asset_id: asset.id, custo_real_centavos_usd: CUSTO_CENTAVOS_USD,
    latencia_ms: Date.now() - new Date(run.criado_em).getTime(), parametros: { ...run.parametros, previa_url: previa },
  }).eq("id", run.id);
  await admin.from("generation_jobs").update({ status: "sucesso" }).eq("id", job.id);
  await admin.from("projects").update({ status: "revisao", atualizado_em: new Date().toISOString() }).eq("id", job.project_id);

  const glb = (await admin.storage.from(BUCKET).createSignedUrl(caminho, 3600)).data?.signedUrl ?? null;
  return resp({ status: "sucesso", glb_url: glb, previa_url: previa });
}
