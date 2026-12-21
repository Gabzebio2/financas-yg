-- Isolated PostgreSQL only. All identities, events and credentials are synthetic.
begin;
set local plpgsql.check_asserts = on;
do $$
declare
  role_name text;
  relation text;
  fn text;
begin
  if current_setting('receipt_test.sandbox', true) is distinct from 'local' then
    raise exception 'This fixture requires an isolated test database';
  end if;
  foreach role_name in array array['authenticated','anon','service_role'] loop
    foreach relation in array array['eleven_private.inboxes','eleven_private.routes','eleven_private.credits'] loop
      assert (select relrowsecurity from pg_class where oid=relation::regclass), 'RLS disabled';
      assert not has_table_privilege(role_name,relation,'select,insert,update,delete,truncate,references,trigger'), 'direct access';
    end loop;
    foreach fn in array array['public.eleven_email_panel(text,text,text,text)','eleven_private.panel(text,text,text,text)'] loop
      assert has_function_privilege(role_name,fn,'execute') = (role_name='authenticated'), 'bad panel privilege';
    end loop;
    foreach fn in array array['public.eleven_email_receive(text,text,jsonb)','eleven_private.receive(text,text,jsonb)'] loop
      assert has_function_privilege(role_name,fn,'execute') = (role_name='anon'), 'bad receiver privilege';
    end loop;
  end loop;
  insert into auth.users(id,email_confirmed_at) values
    ('00000000-0000-4000-8000-0000000000a1',now()), ('00000000-0000-4000-8000-0000000000b1',now());
  insert into public.pastas(user_id,id,data)
    select id,'eleven01','{"profile":"pj","name":" Eleven ","weekly":{"accounts":["Studio","Studio"]},
     "transactions":[{"weeklyRevenue":true,"amount":25,"account":"Audio"},{"account":"Manual","amount":55}]}'::jsonb
    from auth.users where id in ('00000000-0000-4000-8000-0000000000a1','00000000-0000-4000-8000-0000000000b1');
  insert into public.pastas(user_id,id,data) values
    ('00000000-0000-4000-8000-0000000000a1','wrongpj1','{"profile":"pf","name":"ELEVEN"}'),
    ('00000000-0000-4000-8000-0000000000a1','badname1','{"profile":"pj","name":"OTHER"}'),
    ('00000000-0000-4000-8000-0000000000b1','other001','{"profile":"pj","name":"ELEVEN"}');
  perform set_config('eleven_test.before', (select jsonb_agg(to_jsonb(p) order by user_id,id)::text from public.pastas p),true);
end $$;

set local role anon;
do $$
begin
  begin
    perform public.eleven_email_panel('eleven01','pair');
    raise exception 'anonymous pairing allowed';
  exception when insufficient_privilege then null; end;
  begin
    perform * from eleven_private.inboxes;
    raise exception 'anonymous access to credentials';
  exception when insufficient_privilege then null; end;
  assert public.eleven_email_receive(repeat('a',64),null,'[]')='invalid', 'unknown key';
end $$;

set local role authenticated;
do $$
declare
  f text;
  doc jsonb;
begin
  begin
    perform public.eleven_email_panel('eleven01');
    raise exception 'missing uid accepted';
  exception when insufficient_privilege then null; end;
  perform set_config('request.jwt.claim.sub','00000000-0000-4000-8000-0000000000a1',true);
  foreach f in array array['other001','wrongpj1','badname1','eleven01/','missing0'] loop
    begin
      perform public.eleven_email_panel(f,'pair');
      raise exception 'wrong owner / profile / name / id accepted';
    exception when insufficient_privilege then null; end;
  end loop;
  begin
    perform public.eleven_email_receive(repeat('a',64),null,'[]');
    raise exception 'wrong role received';
  exception when insufficient_privilege then null; end;
  begin
    perform * from eleven_private.credits;
    raise exception 'direct read of credits';
  exception when insufficient_privilege then null; end;
  doc := public.eleven_email_panel('eleven01');
  assert doc->'accounts'='["Audio","Studio"]'::jsonb and doc->'credits'='[]'::jsonb;
  begin
    perform public.eleven_email_panel('eleven01','map','A','Manual');
    raise exception 'non-weekly account accepted';
  exception when raise_exception then if sqlerrm<>'account' then raise; end if; end;
  begin
    perform public.eleven_email_panel('eleven01','map','<script>','Audio');
    raise exception 'unsafe alias accepted';
  exception when raise_exception then if sqlerrm<>'alias' then raise; end if; end;
  doc := public.eleven_email_panel('eleven01','map',' label-1 ','Audio');
  assert doc->'routes'='{"LABEL-1":"Audio"}'::jsonb;
  doc := public.eleven_email_panel('eleven01','map','LABEL-1','Studio');
  assert doc->'routes'='{"LABEL-1":"Studio"}'::jsonb;
  assert public.eleven_email_panel('eleven01','unmap','LABEL-1')->'routes'='{}'::jsonb;
  for i in 1..200 loop
    perform public.eleven_email_panel('eleven01','map','LABEL-'||i,'Studio');
  end loop;
  begin
    perform public.eleven_email_panel('eleven01','map','LABEL-201','Studio');
    raise exception 'route limit exceeded';
  exception when raise_exception then if sqlerrm<>'limit' then raise; end if; end;
  doc := public.eleven_email_panel('eleven01','pair');
  assert doc->>'code' ~ '^[0-9a-f]{64}$' and doc->>'pending'='true' and doc->>'active'='false';
  perform set_config('eleven_test.expired',doc->>'code',true);
  assert public.eleven_email_panel('eleven01')->>'code' is null;
end $$;

reset role;
update eleven_private.inboxes set expires=now()-interval '1 minute';
set local role anon;
do $$
begin
  assert public.eleven_email_receive(current_setting('eleven_test.expired'),repeat('a',64),'[]')='invalid','expired pairing';
end $$;
set local role authenticated;
do $$
begin
  perform set_config('eleven_test.superseded',public.eleven_email_panel('eleven01','pair')->>'code',true);
  perform set_config('eleven_test.pair_a',public.eleven_email_panel('eleven01','pair')->>'code',true);
  perform set_config('request.jwt.claim.sub','00000000-0000-4000-8000-0000000000b1',true);
  assert public.eleven_email_panel('eleven01')->'routes'='{}'::jsonb,'routes visible across owners';
  perform set_config('eleven_test.pair_b',public.eleven_email_panel('eleven01','pair')->>'code',true);
end $$;

set local role anon;
do $$
declare
  a text := repeat('a',64);
  b text := repeat('b',64);
  hash_a text := encode(sha256(convert_to(a,'UTF8')),'hex');
  hash_b text := encode(sha256(convert_to(b,'UTF8')),'hex');
  code_a text := current_setting('eleven_test.pair_a');
  code_b text := current_setting('eleven_test.pair_b');
  today date := (now() at time zone 'America/Asuncion')::date;
  item jsonb := jsonb_build_object('alias','LABEL-1','paid',today,'ref',repeat('1',64),'cents',2500);
  another jsonb := item||jsonb_build_object('ref',repeat('2',64));
  bad jsonb;
begin
  assert public.eleven_email_receive(current_setting('eleven_test.superseded'),hash_a,'[]')='invalid';
  assert public.eleven_email_receive(code_a,null,'[]')='invalid','pairing code used as key';
  assert public.eleven_email_receive(code_a,hash_a,jsonb_build_array(item))='invalid','pair and submit';
  assert public.eleven_email_receive(code_a,encode(sha256(convert_to(code_a,'UTF8')),'hex'),'[]')='invalid';
  assert public.eleven_email_receive(code_a,hash_a,'[]')='ok','pair A';
  assert public.eleven_email_receive(code_a,hash_b,'[]')='invalid','one-time code reused';
  assert public.eleven_email_receive(code_b,hash_a,'[]')='invalid','same credential across users';
  assert public.eleven_email_receive(code_b,hash_b,'[]')='ok','pair B';
  assert public.eleven_email_receive(hash_a,null,'[]')='invalid','hash accepted as key';
  assert public.eleven_email_receive(a,null,jsonb_build_array(item,item))='ok','identical items in same delivery';
  assert public.eleven_email_receive(a,null,jsonb_build_array(item))='ok','same delivery retried';
  assert public.eleven_email_receive(b,null,jsonb_build_array(item||'{"cents":999}'))='ok','same ref different owner';
  assert public.eleven_email_receive(a,null,(select jsonb_agg(item) from generate_series(1,51)))='invalid';
  assert public.eleven_email_receive(a,null,null)='invalid';
  assert public.eleven_email_receive(a,null,'{}')='invalid';
  foreach bad in array array[
    item||'{"cents":123}',item||'{"alias":"DIFFERENT"}',item||jsonb_build_object('paid',today-1),
    item-'ref',another||'{"extra":"unexpected"}',another||'{"cents":0}',another||'{"cents":-1}',
    another||'{"cents":"2500"}',another||'{"cents":1.5}',another||'{"cents":1000000000}',
    another||'{"alias":"<img>"}',another||'{"paid":"2026-02-31"}',another||'{"ref":null}',
    another||jsonb_build_object('paid',today+1),another||jsonb_build_object('paid',today-46)
  ] loop
    -- A first valid row must also be rolled back after a later error or conflict.
    assert public.eleven_email_receive(a,null,jsonb_build_array(bad))='invalid','invalid row or conflicting ref accepted';
    assert public.eleven_email_receive(a,null,jsonb_build_array(another,bad))='invalid','bad batch accepted';
  end loop;
  perform set_config('eleven_test.item',item::text,true);
end $$;

set local role authenticated;
do $$
declare
  doc jsonb := public.eleven_email_panel('eleven01');
begin
  assert jsonb_array_length(doc->'credits')=1 and doc#>>'{credits,0,cents}'='999','B saw A';
  perform set_config('request.jwt.claim.sub','00000000-0000-4000-8000-0000000000a1',true);
  doc := public.eleven_email_panel('eleven01');
  assert doc->>'active'='true' and doc->>'pending'='false' and doc->>'checked' is not null;
  assert jsonb_array_length(doc->'credits')=1 and doc#>>'{credits,0,cents}'='2500','partial batch / replay / wrong owner';
  assert (doc#>'{credits,0}')-array['alias','cents','paid','id']='{}'::jsonb,'private fields in credit';
  perform set_config('eleven_test.rotate',public.eleven_email_panel('eleven01','pair')->>'code',true);
end $$;

set local role anon;
do $$
declare
  c text := repeat('c',64);
  item jsonb := current_setting('eleven_test.item')::jsonb;
  batch jsonb;
begin
  assert public.eleven_email_receive(current_setting('eleven_test.rotate'),encode(sha256(convert_to(c,'UTF8')),'hex'),'[]')='ok';
  assert public.eleven_email_receive(repeat('a',64),null,'[]')='invalid','rotated key still live';
  assert public.eleven_email_receive(c,null,jsonb_build_array(item))='ok','retry after rotation';
  -- Include full 50-row batches, both accepted amount boundaries and the oldest eligible day.
  for i in 0..4 loop
    select jsonb_agg(item||jsonb_build_object('ref',lpad(to_hex(n),64,'0'),
      'cents',case n when 1 then 1 when 2 then 999999999 else 2500 end,
      'paid',(item->>'paid')::date-45)) into batch
      from generate_series(1+i*50,least(50+i*50,248)) n;
    assert public.eleven_email_receive(c,null,batch)='ok';
  end loop;
  -- At 249 a two-item batch must fail as a unit.
  batch := jsonb_build_array(item||jsonb_build_object('ref',repeat('3',64)),item||jsonb_build_object('ref',repeat('4',64)));
  assert public.eleven_email_receive(c,null,batch)='invalid','daily quota bypassed';
  assert public.eleven_email_receive(c,null,jsonb_build_array(batch->1))='ok','partial commit after quota';
  assert public.eleven_email_receive(c,null,jsonb_build_array(item))='ok','replay blocked by quota';
  assert public.eleven_email_receive(c,null,jsonb_build_array(batch->0))='invalid';
end $$;

set local role authenticated;
update public.pastas set data=jsonb_set(data,'{name}','"Renamed"') where id='eleven01';
set local role anon;
do $$
begin
  assert public.eleven_email_receive(repeat('c',64),null,'[]')='invalid','stale folder accepted';
end $$;
set local role authenticated;
update public.pastas set data=jsonb_set(data,'{name}','" Eleven "') where id='eleven01';
do $$
declare
  doc jsonb;
begin
  perform set_config('eleven_test.cancel',public.eleven_email_panel('eleven01','pair')->>'code',true);
  doc := public.eleven_email_panel('eleven01','stop');
  assert doc->>'active'='false' and doc->>'pending'='false' and doc->>'checked' is null;
  assert jsonb_array_length(doc->'credits')=250,'wrong deduplication or history erased';
end $$;
set local role anon;
do $$
begin
  assert public.eleven_email_receive(repeat('c',64),null,'[]')='invalid','revoked key accepted';
  assert public.eleven_email_receive(current_setting('eleven_test.cancel'),repeat('e',64),'[]')='invalid','cancelled pairing accepted';
  assert public.eleven_email_receive(repeat('b',64),null,'[]')='ok','B was revoked by A';
end $$;
reset role;
do $$
begin
  assert (select jsonb_agg(to_jsonb(p) order by user_id,id) from public.pastas p)=current_setting('eleven_test.before')::jsonb,
    'manual transactions, weekly amounts or folder metadata changed';
end $$;
rollback;
