-- Imperium 3D Studio — onboarding da organização e bucket privado de referências.

-- Cria a organização do usuário logado, já como dono, com carteira de créditos.
create or replace function criar_organizacao(p_nome text) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_org uuid;
begin
  if auth.uid() is null then raise exception 'precisa estar logado'; end if;
  if coalesce(trim(p_nome), '') = '' then raise exception 'nome obrigatório'; end if;
  insert into organizations(nome) values (trim(p_nome)) returning id into v_org;
  insert into memberships(org_id, user_id, papel) values (v_org, auth.uid(), 'dono');
  insert into credit_wallets(org_id) values (v_org);
  insert into profiles(id) values (auth.uid()) on conflict do nothing;
  insert into audit_logs(org_id, user_id, acao, alvo) values (v_org, auth.uid(), 'criar_organizacao', v_org::text);
  return v_org;
end $$;
revoke all on function criar_organizacao(text) from public, anon;
grant execute on function criar_organizacao(text) to authenticated;

-- as funções auxiliares não devem ser chamáveis por anônimos
revoke all on function is_member(uuid) from public, anon;
revoke all on function is_admin(uuid) from public, anon;
grant execute on function is_member(uuid), is_admin(uuid) to authenticated;

-- Bucket privado: caminho = <org_id>/<project_id>/<arquivo>
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('referencias', 'referencias', false, 20971520,
        array['image/jpeg','image/png','image/webp','image/heic','audio/mpeg','audio/mp4','audio/webm','audio/ogg'])
on conflict (id) do nothing;

create policy referencias_le on storage.objects for select to authenticated
  using (bucket_id = 'referencias' and is_member(((storage.foldername(name))[1])::uuid));
create policy referencias_envia on storage.objects for insert to authenticated
  with check (bucket_id = 'referencias' and is_member(((storage.foldername(name))[1])::uuid));
create policy referencias_apaga on storage.objects for delete to authenticated
  using (bucket_id = 'referencias' and is_admin(((storage.foldername(name))[1])::uuid));
