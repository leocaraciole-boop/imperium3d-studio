-- Imperium 3D Studio — esquema inicial (Supabase/Postgres 15+)
-- Multi-tenant por organização. Todo dado de negócio tem org_id e é protegido por RLS.
-- Arquivos grandes (fotos, áudio, GLB, STL, 3MF, G-code) ficam no Supabase Storage privado;
-- o banco guarda apenas o caminho, hash e metadados.
-- Aplicar junto com 0002_onboarding_storage.sql.

create extension if not exists pgcrypto;

-- ───────────── Organizações e membros ─────────────
create table organizations (
  id uuid primary key default gen_random_uuid(),
  nome text not null,
  plano text not null default 'privado' check (plano in ('privado','free','pro','business')),
  criado_em timestamptz not null default now()
);

create table profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  nome text,
  criado_em timestamptz not null default now()
);

create table memberships (
  org_id uuid not null references organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  papel text not null default 'membro' check (papel in ('dono','admin','membro')),
  primary key (org_id, user_id)
);
create index on memberships(user_id);

-- função auxiliar usada por todas as políticas (security definer evita recursão de RLS)
create or replace function is_member(o uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from memberships m where m.org_id = o and m.user_id = auth.uid());
$$;
create or replace function is_admin(o uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from memberships m where m.org_id = o and m.user_id = auth.uid() and m.papel in ('dono','admin'));
$$;

-- ───────────── Créditos (custo de geração controlado) ─────────────
create table credit_wallets (
  org_id uuid primary key references organizations(id) on delete cascade,
  saldo_centavos_usd bigint not null default 0,
  limite_mensal_centavos_usd bigint not null default 2000   -- teto de gasto com APIs (US$ 20 padrão)
);
create table credit_transactions (
  id bigint generated always as identity primary key,
  org_id uuid not null references organizations(id) on delete cascade,
  valor_centavos_usd bigint not null,           -- negativo = consumo
  motivo text not null,                         -- 'geracao','reembolso_falha','recarga'…
  generation_job_id uuid,
  criado_em timestamptz not null default now()
);
create index on credit_transactions(org_id, criado_em desc);

-- ───────────── Clientes, projetos e referências ─────────────
create table customers (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  nome text not null,
  whatsapp text,
  email text,
  observacoes text,
  criado_em timestamptz not null default now()
);
create index on customers(org_id);

create table projects (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  criado_por uuid references auth.users(id),
  customer_id uuid references customers(id) on delete set null,
  titulo text not null,
  finalidade text not null check (finalidade in ('decorativa','funcional')),
  status text not null default 'rascunho'
    check (status in ('rascunho','coletando_referencias','analise','gerando','revisao','pronto_para_imprimir','arquivado')),
  requisitos jsonb not null default '{}'::jsonb,   -- altura, cores, partes, impressora… extraídos da voz/texto
  consentimento_imagem boolean not null default false,  -- LGPD: pessoa retratada autorizou
  envolve_menor boolean not null default false,
  criado_em timestamptz not null default now(),
  atualizado_em timestamptz not null default now()
);
create index on projects(org_id, atualizado_em desc);

create table project_versions (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  numero int not null,
  descricao text,
  mesh_id uuid,
  criado_em timestamptz not null default now(),
  unique (project_id, numero)
);

create table assets (   -- fotos, áudios, desenhos, modelos e exportações
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  tipo text not null check (tipo in ('foto','audio','video','desenho','glb','obj','stl','3mf','gcode','pdf','outro')),
  papel text,                  -- 'frente','perfil','costas','escala','entrada_ia','exportacao'…
  storage_path text not null,  -- bucket privado: org_id/project_id/arquivo
  sha256 text,
  bytes bigint,
  expira_em timestamptz,       -- retenção configurável
  criado_em timestamptz not null default now()
);
create index on assets(org_id, project_id);

create table voice_transcripts (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  audio_asset_id uuid references assets(id) on delete set null,
  texto_original text not null,
  texto_corrigido text,
  requisitos_extraidos jsonb,
  ambiguidades jsonb,
  provedor text, modelo text,
  criado_em timestamptz not null default now()
);

-- ───────────── Geração 3D (fila durável) ─────────────
create table generation_jobs (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  status text not null default 'aguardando_aprovacao'
    check (status in ('aguardando_aprovacao','na_fila','executando','sucesso','falhou','cancelado','reembolsado')),
  custo_estimado_centavos_usd int not null,
  aprovado_por uuid references auth.users(id),
  aprovado_em timestamptz,
  chave_idempotencia text not null,
  tentativas int not null default 0,
  erro text,
  criado_em timestamptz not null default now(),
  unique (org_id, chave_idempotencia)
);
create index on generation_jobs(status, criado_em);

create table provider_runs (   -- cada chamada real a um fornecedor (pode haver várias por job para comparar)
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  generation_job_id uuid not null references generation_jobs(id) on delete cascade,
  provedor text not null,        -- 'fal','meshy','tripo'…
  endpoint text not null,        -- ex.: 'tripo3d/h3.5/multiview-to-3d'
  parametros jsonb not null,
  request_id_externo text,
  status text not null,
  custo_real_centavos_usd int,
  latencia_ms int,
  saida_asset_id uuid references assets(id),
  criado_em timestamptz not null default now()
);

create table meshes (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  origem text not null check (origem in ('ia','upload','cad','reparo','corte')),
  asset_id uuid not null references assets(id),
  pai_id uuid references meshes(id),
  criado_em timestamptz not null default now()
);

create table mesh_checks (     -- saída do mesh_check.py
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  mesh_id uuid not null references meshes(id) on delete cascade,
  volume_valido boolean not null,
  componentes int,
  dimensoes_mm numeric[],
  espessura jsonb,
  alertas text[],
  relatorio jsonb not null,
  criado_em timestamptz not null default now()
);

create table parts (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  mesh_id uuid not null references meshes(id) on delete cascade,
  nome text not null,
  cor_hex text,
  material_id uuid,
  asset_id uuid references assets(id),
  ordem_montagem int
);

-- ───────────── Impressoras, materiais, fatiamento ─────────────
create table printers (   -- catálogo: org_id nulo = catálogo global verificado (somente leitura)
  id uuid primary key default gen_random_uuid(),
  org_id uuid references organizations(id) on delete cascade,
  marca text not null,
  modelo text not null,
  volume_mm int[] not null,          -- {x,y,z}
  bicos_mm numeric[] not null default '{0.4}',
  fechada boolean not null default false,
  multicolor text,                   -- 'AMS Lite','AMS','CFS'… ou nulo
  potencia_media_w numeric,          -- só se medida/documentada; nulo = desconhecido
  fonte text not null,               -- URL/documento de onde vieram os dados
  verificado_em date not null,
  versao int not null default 1
);

create table materials (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  tipo text not null,                -- PLA, PETG, TPU, ABS, ASA, PA…
  marca text, cor text, cor_hex text,
  preco_por_kg numeric(10,2),
  densidade_g_cm3 numeric(5,3),
  peso_restante_g numeric,
  lote text,
  criado_em timestamptz not null default now()
);

create table slice_estimates (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  printer_id uuid references printers(id),
  fatiador text not null,            -- 'PrusaSlicer 2.7.2', 'OrcaSlicer x.y'…
  perfil text not null,
  modo text not null,
  tempo_min numeric not null,
  gramas_total numeric not null,
  gramas_por_material jsonb,
  gcode_asset_id uuid references assets(id),
  criado_em timestamptz not null default now()
);

-- ───────────── Orçamentos e pedidos ─────────────
create table pricing_quotes (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  project_id uuid references projects(id) on delete set null,
  customer_id uuid references customers(id) on delete set null,
  entrada jsonb not null,            -- EntradaPreco
  resultado jsonb not null,          -- ResultadoPreco
  uf char(2),
  fonte_tarifa text,
  valido_ate date,
  status text not null default 'rascunho' check (status in ('rascunho','enviado','aprovado','recusado','expirado')),
  criado_em timestamptz not null default now()
);

create table orders (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  customer_id uuid references customers(id) on delete set null,
  quote_id uuid references pricing_quotes(id),
  etapa text not null default 'lead'
    check (etapa in ('lead','analise','orcamento','aprovado','producao','acabamento','entregue','recusado','cancelado')),
  prazo date,
  observacoes text,
  criado_em timestamptz not null default now(),
  atualizado_em timestamptz not null default now()
);
create index on orders(org_id, etapa);

create table audit_logs (
  id bigint generated always as identity primary key,
  org_id uuid references organizations(id) on delete cascade,
  user_id uuid,
  acao text not null,
  alvo text,
  detalhes jsonb,
  criado_em timestamptz not null default now()
);

-- ───────────── RLS ─────────────
do $$
declare t text;
begin
  foreach t in array array['customers','projects','project_versions','assets','voice_transcripts',
    'generation_jobs','provider_runs','meshes','mesh_checks','parts','materials','slice_estimates',
    'pricing_quotes','orders','credit_transactions']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy membro_le on %I for select using (is_member(org_id))', t);
    execute format('create policy membro_insere on %I for insert with check (is_member(org_id))', t);
    execute format('create policy membro_altera on %I for update using (is_member(org_id)) with check (is_member(org_id))', t);
    execute format('create policy admin_apaga on %I for delete using (is_admin(org_id))', t);
  end loop;
end $$;

-- créditos: membros só leem; quem debita é o backend (service role ignora RLS)
alter table credit_wallets enable row level security;
create policy membro_le on credit_wallets for select using (is_member(org_id));
drop policy membro_insere on credit_transactions;
drop policy membro_altera on credit_transactions;
drop policy admin_apaga on credit_transactions;

-- provider_runs também só pelo backend (custo real não é editável pelo usuário)
drop policy membro_insere on provider_runs;
drop policy membro_altera on provider_runs;

alter table organizations enable row level security;
create policy membro_le on organizations for select using (is_member(id));
create policy admin_altera on organizations for update using (is_admin(id)) with check (is_admin(id));

alter table memberships enable row level security;
create policy ve_membros_da_org on memberships for select using (is_member(org_id));
create policy admin_gerencia on memberships for all using (is_admin(org_id)) with check (is_admin(org_id));

alter table profiles enable row level security;
create policy proprio_perfil on profiles for all using (id = auth.uid()) with check (id = auth.uid());

alter table printers enable row level security;
create policy catalogo_global_ou_da_org on printers for select using (org_id is null or is_member(org_id));
create policy org_cadastra on printers for insert with check (org_id is not null and is_member(org_id));
create policy org_altera on printers for update using (org_id is not null and is_member(org_id)) with check (org_id is not null and is_member(org_id));
create policy org_apaga on printers for delete using (org_id is not null and is_admin(org_id));

alter table audit_logs enable row level security;
create policy admin_le on audit_logs for select using (is_admin(org_id));
