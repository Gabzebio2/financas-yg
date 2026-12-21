-- Cash received is a separate observation, never a second weekly earning.
create schema eleven_private;
revoke all on schema eleven_private from public, anon, authenticated, service_role;
grant usage on schema eleven_private to authenticated, anon;

create table eleven_private.inboxes (
  owner_id uuid not null, folder text not null,
  pairing bytea unique, expires timestamptz, credential bytea unique, checked timestamptz,
  primary key(owner_id, folder),
  foreign key(owner_id, folder) references public.pastas(user_id,id) on delete cascade
);
create table eleven_private.routes (
  owner_id uuid not null, folder text not null, alias text not null, account text not null,
  primary key(owner_id, folder, alias),
  foreign key(owner_id, folder) references eleven_private.inboxes on delete cascade
);
create table eleven_private.credits (
  owner_id uuid not null, folder text not null, ref text not null, alias text not null,
  cents integer not null check(cents between 1 and 999999999), paid date not null,
  received timestamptz not null default now(), id uuid not null default gen_random_uuid(),
  primary key(owner_id, folder, ref),
  foreign key(owner_id, folder) references eleven_private.inboxes on delete cascade
);
create index eleven_recent on eleven_private.credits (owner_id, folder, received desc);
alter table eleven_private.inboxes enable row level security;
alter table eleven_private.routes enable row level security;
alter table eleven_private.credits enable row level security;
revoke all on all tables in schema eleven_private from public, anon, authenticated, service_role;

create function eleven_private.panel(p_folder text, p_action text, p_alias text, p_account text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := auth.uid();
  doc jsonb;
  code text;
  names text[];
  source text := upper(trim(p_alias));
  inbox eleven_private.inboxes;
begin
  if uid is null or p_folder is null or p_folder !~ '^[a-z0-9]{6,40}$' or p_action is null
     or p_action not in ('list','map','unmap','pair','stop') then
    raise exception 'invalid' using errcode='42501';
  end if;
  select data into doc from public.pastas where user_id=uid and id=p_folder
    and data->>'profile'='pj' and upper(trim(data->>'name'))='ELEVEN';
  if not found then raise exception 'forbidden' using errcode='42501'; end if;
  select coalesce(array_agg(distinct a order by a), '{}'::text[]) into names from (
    select x #>> '{}' as a from jsonb_array_elements(case when jsonb_typeof(doc#>'{weekly,accounts}')='array'
      then doc#>'{weekly,accounts}' else '[]'::jsonb end) x where jsonb_typeof(x)='string'
    union all
    select t->>'account' from jsonb_array_elements(case when jsonb_typeof(doc->'transactions')='array'
      then doc->'transactions' else '[]'::jsonb end) t
      where t->'weeklyRevenue'='true'::jsonb and jsonb_typeof(t->'account')='string'
  ) src where char_length(a) between 1 and 180 and trim(a)<>'';
  if p_action <> 'list' then
    insert into eleven_private.inboxes(owner_id,folder) values(uid,p_folder) on conflict do nothing;
    perform 1 from eleven_private.inboxes where owner_id=uid and folder=p_folder for update;
    if p_action='pair' then
      code := encode(extensions.gen_random_bytes(32),'hex');
      update eleven_private.inboxes set pairing=sha256(convert_to(code,'UTF8')), expires=now()+interval '30 minutes'
        where owner_id=uid and folder=p_folder;
    elsif p_action='stop' then
      update eleven_private.inboxes set pairing=null,expires=null,credential=null,checked=null
        where owner_id=uid and folder=p_folder;
    else
      if source is null or source !~ '^[A-Z0-9][A-Z0-9._ -]{0,63}$' then raise exception 'alias'; end if;
      if p_action='map' then
        if p_account is null or not (p_account = any(names)) then raise exception 'account'; end if;
        if (select count(*) from eleven_private.routes where owner_id=uid and folder=p_folder and alias<>source)>=200 then
          raise exception 'limit';
        end if;
        insert into eleven_private.routes values(uid,p_folder,source,p_account)
          on conflict(owner_id,folder,alias) do update set account=excluded.account;
      else
        delete from eleven_private.routes where owner_id=uid and folder=p_folder and alias=source;
      end if;
    end if;
  end if;
  select * into inbox from eleven_private.inboxes where owner_id=uid and folder=p_folder;
  return jsonb_build_object('accounts',names,'code',code,'active',inbox.credential is not null,
    'pending',coalesce(inbox.expires>now(),false),'checked',inbox.checked,
    'routes',coalesce((select jsonb_object_agg(alias,account) from eleven_private.routes
      where owner_id=uid and folder=p_folder and account=any(names)),'{}'::jsonb),
    'credits',coalesce((select jsonb_agg(jsonb_build_object('id',id,'alias',alias,'paid',paid,'cents',cents)
      order by received desc, paid desc, id) from eleven_private.credits
      where owner_id=uid and folder=p_folder),'[]'::jsonb));
end $$;

-- Only this write-only endpoint is available to a paired connector. A code
-- expires and is consumed once. The connector generates its own private key.
create function eleven_private.receive(p_key text,p_next text,p_items jsonb)
returns text language plpgsql security definer set search_path = '' as $$
declare
  k bytea;
  inbox eleven_private.inboxes;
  item jsonb;
  today date := (now() at time zone 'America/Asuncion')::date;
  original eleven_private.credits;
  n integer;
begin
  if p_key is null or p_key !~ '^[a-f0-9]{64}$' or p_items is null or jsonb_typeof(p_items)<>'array'
      or pg_column_size(p_items)>24000 or jsonb_array_length(p_items)>50 then return 'invalid'; end if;
  k := sha256(convert_to(p_key,'UTF8'));
  if p_next is not null then
    if p_next !~ '^[a-f0-9]{64}$' or jsonb_array_length(p_items)<>0 or decode(p_next,'hex')=k then return 'invalid'; end if;
    select * into inbox from eleven_private.inboxes where pairing=k and expires>now() for update;
  else
    select * into inbox from eleven_private.inboxes where credential=k for update;
  end if;
  if not found or not exists(select 1 from public.pastas where user_id=inbox.owner_id and id=inbox.folder
     and data->>'profile'='pj' and upper(trim(data->>'name'))='ELEVEN') then return 'invalid'; end if;
  if p_next is not null then
    update eleven_private.inboxes set pairing=null,expires=null,credential=decode(p_next,'hex'),checked=now()
       where owner_id=inbox.owner_id and folder=inbox.folder;
    return 'ok';
  end if;
  select count(*) into n from eleven_private.credits where owner_id=inbox.owner_id and folder=inbox.folder
    and received>now()-interval '24 hours';
  for item in select value from jsonb_array_elements(p_items) loop
    if jsonb_typeof(item)<>'object' or not (item ?& array['alias','paid','cents','ref'])
      or item-array['alias','paid','cents','ref'] <> '{}'::jsonb
      or jsonb_typeof(item->'alias')<>'string' or item->>'alias' !~ '^[A-Z0-9][A-Z0-9._ -]{0,63}$'
      or jsonb_typeof(item->'ref')<>'string' or item->>'ref' !~ '^[a-f0-9]{64}$'
      or jsonb_typeof(item->'cents')<>'number' or item->>'cents' !~ '^[1-9][0-9]{0,8}$'
      or jsonb_typeof(item->'paid')<>'string' or item->>'paid' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      or (item->>'paid')::date not between today-45 and today then raise exception 'invalid'; end if;
    select * into original from eleven_private.credits where owner_id=inbox.owner_id and folder=inbox.folder and ref=item->>'ref';
    if found then
      if original.cents<>(item->>'cents')::integer or original.paid<>(item->>'paid')::date or original.alias<>item->>'alias'
        then raise exception 'conflict'; end if;
      continue;
    end if;
    if n>=250 then raise exception 'limit'; end if;
    insert into eleven_private.credits(owner_id,folder,ref,alias,cents,paid)
      values(inbox.owner_id,inbox.folder,item->>'ref',item->>'alias',(item->>'cents')::integer,(item->>'paid')::date);
    n := n+1;
  end loop;
  update eleven_private.inboxes set checked=now() where owner_id=inbox.owner_id and folder=inbox.folder;
  return 'ok';
exception when data_exception or unique_violation or raise_exception then
  return 'invalid';
end $$;

create function public.eleven_email_panel(p_folder text,p_action text default 'list',p_alias text default null,p_account text default null)
returns jsonb language sql security invoker set search_path='' as $$
  select eleven_private.panel(p_folder,p_action,p_alias,p_account);
$$;
create function public.eleven_email_receive(p_key text,p_next text,p_items jsonb)
returns text language sql security invoker set search_path='' as $$
  select eleven_private.receive(p_key,p_next,p_items);
$$;
revoke all on all functions in schema eleven_private from public,anon,authenticated,service_role;
revoke all on function public.eleven_email_panel(text,text,text,text), public.eleven_email_receive(text,text,jsonb) from public,anon,authenticated,service_role;
grant execute on function eleven_private.panel(text,text,text,text),public.eleven_email_panel(text,text,text,text) to authenticated;
grant execute on function eleven_private.receive(text,text,jsonb),public.eleven_email_receive(text,text,jsonb) to anon;
