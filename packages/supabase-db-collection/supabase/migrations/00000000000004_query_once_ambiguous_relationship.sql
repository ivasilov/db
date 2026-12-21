-- Both foreign keys share the same child column, so a column hint cannot
-- choose between the parent relationships.
create table public.query_once_ambiguous_bookmark_tags (
  id integer primary key,
  tag_id integer references public.query_once_tags(id),
  bookmark_id integer,
  foreign key (tag_id) references public.query_once_tags(alternate_id)
);

insert into public.query_once_ambiguous_bookmark_tags
  select * from public.query_once_bookmark_tags;

alter table public.query_once_ambiguous_bookmark_tags enable row level security;
create policy "read ambiguous join-count fixture"
  on public.query_once_ambiguous_bookmark_tags for select to public using (true);
