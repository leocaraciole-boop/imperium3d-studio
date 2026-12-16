-- Teste de isolamento entre organizações (roda em Postgres local com stub do schema auth do Supabase).
-- Uso: psql -v ON_ERROR_STOP=1 -f stub_auth.sql -f 0001_esquema_inicial.sql -f teste_rls.sql

-- dados: duas orgs, dois usuários
insert into auth.users(id) values ('00000000-0000-0000-0000-0000000000a1'), ('00000000-0000-0000-0000-0000000000b1');
insert into organizations(id, nome) values ('0000000a-0000-0000-0000-000000000000','Imperium Forge 3D'), ('0000000b-0000-0000-0000-000000000000','Outra Org');
insert into memberships values ('0000000a-0000-0000-0000-000000000000','00000000-0000-0000-0000-0000000000a1','dono'),
                               ('0000000b-0000-0000-0000-000000000000','00000000-0000-0000-0000-0000000000b1','dono');
insert into projects(org_id, titulo, finalidade) values ('0000000a-0000-0000-0000-000000000000','Boneco cliente A','decorativa'),
                                                        ('0000000b-0000-0000-0000-000000000000','Peça cliente B','funcional');
insert into printers(org_id, marca, modelo, volume_mm, fonte, verificado_em)
  values (null,'Bambu Lab','A1','{256,256,256}','https://bambulab.com/en/a1','2026-12-16');

set role authenticated;

-- usuário A
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000a1', false);
do $$ begin
  assert (select count(*) from projects) = 1, 'A deveria ver só 1 projeto';
  assert (select titulo from projects) = 'Boneco cliente A', 'A viu projeto errado';
  assert (select count(*) from printers) = 1, 'catálogo global deveria ser visível';
end $$;

-- A tenta inserir projeto na org B → deve falhar
do $$ begin
  begin
    insert into projects(org_id, titulo, finalidade) values ('0000000b-0000-0000-0000-000000000000','invasão','decorativa');
    raise exception 'FALHA: A inseriu projeto na org B';
  exception when insufficient_privilege then null; end;
end $$;

-- A tenta alterar projeto da org B → 0 linhas
do $$ declare n int; begin
  update projects set titulo = 'hack' where org_id = '0000000b-0000-0000-0000-000000000000';
  get diagnostics n = row_count; assert n = 0, 'A alterou projeto da org B';
end $$;

-- A não pode editar o catálogo global
do $$ declare n int; begin
  update printers set modelo = 'X' where org_id is null;
  get diagnostics n = row_count; assert n = 0, 'A alterou catálogo global';
end $$;

-- A não pode lançar créditos para si
do $$ begin
  begin
    insert into credit_transactions(org_id, valor_centavos_usd, motivo) values ('0000000a-0000-0000-0000-000000000000', 100000, 'recarga');
    raise exception 'FALHA: usuário lançou crédito';
  exception when insufficient_privilege then null; end;
end $$;

-- usuário B
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000b1', false);
do $$ begin
  assert (select count(*) from projects) = 1 and (select titulo from projects) = 'Peça cliente B', 'B viu dados de A';
  assert (select count(*) from organizations) = 1, 'B viu outra organização';
end $$;

-- sem login
select set_config('request.jwt.claim.sub','', false);
do $$ begin
  assert (select count(*) from projects) = 0, 'anônimo viu projetos';
end $$;

reset role;
select 'RLS OK: 8 verificações passaram' as resultado;
