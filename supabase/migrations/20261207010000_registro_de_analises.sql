-- Quem usou o assistente e qual processo analisou. Só a função (service_role) grava;
-- o responsável consulta pelo painel do Supabase. Visitantes não leem nem escrevem.
create table public.analises (
  id bigint generated always as identity primary key,
  criado_em timestamptz not null default now(),
  nome text not null,
  orgao text not null,
  email text not null,
  tipo text not null,
  processo text not null
);
alter table public.analises enable row level security;
revoke all on public.analises from anon, authenticated;
grant select, insert, delete on public.analises to service_role;
