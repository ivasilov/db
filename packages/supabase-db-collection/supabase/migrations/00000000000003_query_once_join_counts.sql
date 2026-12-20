-- A column hint identifies a database relationship, not an arbitrary ON
-- expression. Both child tables have identical data; their FK targets differ.
create table public.query_once_tags (
  id integer primary key,
  alternate_id integer unique,
  name text not null,
  user_id text not null
);
create table public.query_once_bookmark_tags (
  id integer primary key,
  tag_id integer references public.query_once_tags(id),
  bookmark_id integer
);
create table public.query_once_alternate_bookmark_tags (
  id integer primary key,
  tag_id integer references public.query_once_tags(alternate_id),
  bookmark_id integer
);

insert into public.query_once_tags values
  (1, 2, 'Alpha', 'alice'), (2, 1, 'Alpha', 'alice'),
  (3, 3, 'Zero', 'alice'), (4, 4, 'Other', 'bob');
insert into public.query_once_bookmark_tags values
  (1, 1, 10), (2, 1, 11), (3, 1, null), (4, 2, 12), (5, 4, 13);
insert into public.query_once_alternate_bookmark_tags
  select * from public.query_once_bookmark_tags;

-- Read-only fixtures: no reset function, shared mutable state or Realtime.
alter table public.query_once_tags enable row level security;
alter table public.query_once_bookmark_tags enable row level security;
alter table public.query_once_alternate_bookmark_tags enable row level security;
create policy "read join-count fixture" on public.query_once_tags
  for select to public using (true);
create policy "read join-count fixture" on public.query_once_bookmark_tags
  for select to public using (true);
create policy "read join-count fixture" on public.query_once_alternate_bookmark_tags
  for select to public using (true);
