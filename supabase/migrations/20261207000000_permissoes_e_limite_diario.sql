-- Projetos novos do Supabase não dão permissão automática às tabelas.
grant select, insert, update, delete on public.processes, public.process_versions to authenticated;
revoke all on public.processes, public.process_versions from anon;

-- Teto diário de chamadas à IA: o site aceita sessão anônima, então sem isso qualquer pessoa
-- com o link poderia consumir a chave sem limite. Só a função (service_role) usa.
create table public.uso_ia (
  dia date primary key,
  total int not null default 0
);
alter table public.uso_ia enable row level security;
revoke all on public.uso_ia from anon, authenticated;

create function public.registrar_uso_ia(limite int) returns boolean
language sql security definer set search_path = '' as $$
  with novo as (
    insert into public.uso_ia as u (dia, total)
    values ((now() at time zone 'America/Sao_Paulo')::date, 1)
    on conflict (dia) do update set total = u.total + 1 where u.total < limite
    returning total
  )
  select exists (select 1 from novo);
$$;
revoke execute on function public.registrar_uso_ia(int) from public, anon, authenticated;
grant execute on function public.registrar_uso_ia(int) to service_role;
