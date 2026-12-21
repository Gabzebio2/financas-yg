-- Synthetic fixtures only. In an isolated database, set receipt_test.sandbox = 'local'.
begin;
do $$
begin
  if current_setting('receipt_test.sandbox', true) is distinct from 'local' then
    raise exception 'This fixture requires an isolated test database';
  end if;
  insert into auth.users(id, email_confirmed_at)
    values ('00000000-0000-4000-8000-000000000031', now());
end $$;

set local role anon;
do $$
begin
  perform public.receipt_finish_photo_statement(null,null,null,'[]','[]',1,0);
  raise exception 'TEST anon could execute';
exception when insufficient_privilege then null;
end $$;
set local role authenticated;
do $$
begin
  perform public.receipt_finish_photo_statement(null,null,null,'[]','[]',1,0);
  raise exception 'TEST authenticated could execute';
exception when insufficient_privilege then null;
end $$;

set local role service_role;
do $test$
declare
  u uuid := '00000000-0000-4000-8000-000000000031';
  f text := 'photo_' || gen_random_uuid();
  j uuid := gen_random_uuid();
  done uuid := gen_random_uuid();
  job uuid;
  stamp timestamptz;
  all_ids jsonb;
  matched jsonb;
  original jsonb;
  notice jsonb;
  printed jsonb;
  projected jsonb;
  proposal jsonb;
  saved jsonb;
  after_data jsonb;
  after_stamp timestamptz;
  c record;
begin
  select jsonb_agg('old-' || n order by n), jsonb_agg(jsonb_build_object(
    'id','old-' || n,'date','2026-12-03','desc','Fixture ' || n,'currency','BRL',
    'type','despesa','amount',n,'custom','preserve') order by n)
    into all_ids, original from generate_series(1,33) n;
  matched := all_ids - 32;
  original := jsonb_build_object('id',f,'transactions',original,'categories','[]'::jsonb,'whatsappRevision',42);
  insert into public.pastas(id,user_id,data,updated_at) values(f,u,original,clock_timestamp())
    returning updated_at into stamp;
  notice := jsonb_build_object('items','[]'::jsonb,'duplicates',0,'excluded',0,
    'pending',(select jsonb_agg(jsonb_build_object('name','item ' || n)) from generate_series(1,39) n));
  foreach job in array array[j,done] loop
    insert into public.receipt_jobs(id,user_id,folder_id,total_pages,status,photo_notice)
      values(job,u,f,4,'ready',notice);
    insert into public.receipt_job_pages(job_id,page_index,object_path,media_type,byte_size,sha256,
      label,document_id,context,quick,uploaded,result)
      select job,n,job::text || '/' || n,'image/jpeg',1,repeat(n::text,64),
        'Synthetic slice','one',jsonb_build_object('photoAuto',true,'pageStart',n+1,'pageEnd',n+1,'totalPages',4),
        true,true,'{"itens":[]}'::jsonb from generate_series(0,3) n;
  end loop;

  -- A complete set of existing matches must leave even the folder version untouched.
  if public.receipt_finish_photo_statement(u,done,stamp,'[]',all_ids,33,6) <> 'committed' then
    raise exception 'TEST existing matches not committed';
  end if;
  if not exists (select 1 from public.pastas where id=f and user_id=u and data=original and updated_at=stamp)
    or not exists (select 1 from public.receipt_jobs where id=done and status='committed'
      and committed_transactions='[]'::jsonb and committed_at is not null and
      photo_notice='{"items":[],"duplicates":33,"pending":[],"excluded":0,"fragments":6}'::jsonb)
  then raise exception 'TEST duplicate-only folder write or wrong notice'; end if;

  printed := '{"date":"2026-12-05","desc":"Synthetic","amount":15,"account":"C6","type":"despesa","currency":"BRL",
    "purchaseDate":"2026-12-05","installment":"1/2","seriesKey":"c6:v1:[\"2026-12-05\",2,\"synthetic\",\"BRL\",\"despesa\",\"c6\",15,1]"}';
  projected := printed || '{"date":"2027-01-05","installment":"2/2"}'::jsonb;
  printed := printed || jsonb_build_object('photoSource', jsonb_build_object(
    'hash',repeat('1',64),'row',repeat('a',64),'occurrence',1));
  proposal := jsonb_build_array(printed, projected);

  for c in select * from (values
    ('job_not_found',gen_random_uuid(),stamp,proposal,matched,33,6),
    ('folder_version_changed',u,stamp - interval '1 second',proposal,matched,33,6),
    ('folder_version_changed',u,null,proposal,matched,33,6),
    ('photo_coverage_mismatch',u,stamp,proposal,matched,32,7),
    ('photo_coverage_mismatch',u,stamp,proposal,matched,32,6),
    ('photo_coverage_mismatch',u,stamp,proposal,matched - 0,33,6),
    ('photo_coverage_mismatch',u,stamp,proposal,jsonb_set(matched,'{0}','"old-2"'),33,6),
    ('photo_coverage_mismatch',u,stamp,proposal,jsonb_set(matched,'{0}','"unknown"'),33,6),
    ('photo_coverage_mismatch',u,stamp,proposal,jsonb_set(matched,'{0}','null'),33,6),
    ('photo_coverage_mismatch',u,stamp,'[]'::jsonb,matched,33,6),
    ('unanchored_photo_installment',u,stamp,jsonb_build_array(projected),all_ids,33,6),
    ('unanchored_photo_installment',u,stamp,jsonb_set(proposal,'{1,seriesKey}',
      to_jsonb(replace(projected->>'seriesKey',',1]',',2]'))),matched,33,6),
    ('photo_coverage_mismatch',u,stamp,jsonb_build_array(printed,printed),matched - 0,33,6),
    ('invalid_photo_source',u,stamp,jsonb_set(proposal,'{0,photoSource,hash}',to_jsonb(repeat('f',64))),matched,33,6),
    ('invalid_photo_source',u,stamp,jsonb_set(proposal,'{0,photoSource,hash}',to_jsonb(repeat('1',64)::numeric)),matched,33,6),
    ('invalid_photo_source',u,stamp,jsonb_set(proposal,'{0,photoSource,row}','"abc"'),matched,33,6),
    ('invalid_photo_source',u,stamp,jsonb_set(proposal,'{0,photoSource,occurrence}','0'),matched,33,6),
    ('invalid_photo_source',u,stamp,jsonb_set(proposal,'{0,photoSource,occurrence}','"1"'),matched,33,6),
    ('invalid_photo_source',u,stamp,proposal #- '{1,seriesKey}',matched,33,6),
    ('invalid_photo_source',u,stamp,proposal #- '{1,purchaseDate}',matched,33,6),
    -- receipt_commit writes the other rows and skips the occupied slot. Roll all of it back.
    ('photo_commit_mismatch',u,stamp,proposal || jsonb_build_array(projected),matched,33,6)
  ) as cases(expected,owner_id,version,txs,ids,rows_count,fragments) loop
    begin
      perform public.receipt_finish_photo_statement(c.owner_id,j,c.version,c.txs,c.ids,c.rows_count,c.fragments);
      raise exception 'TEST expected %', c.expected;
    exception when raise_exception then if sqlerrm <> c.expected then raise; end if; end;
  end loop;

  -- Each failed attempt also rolls back the simulated change to a completed job.
  for c in select generate_series(1,13) as scenario loop
    begin
      case c.scenario
        when 1 then update public.receipt_jobs set expires_at=now() where id=j;
        when 2 then update public.receipt_jobs set extra_rows='[{}]' where id=j;
        when 3 then update public.receipt_jobs set committed_transactions='[{}]' where id=j;
        when 4 then update public.receipt_jobs set photo_notice=jsonb_set(notice,'{items}','[{}]') where id=j;
        when 5 then update public.receipt_jobs set photo_notice=jsonb_set(notice,'{duplicates}','1') where id=j;
        when 6 then update public.receipt_job_pages set result=null where job_id=j and page_index=2;
        when 7 then update public.receipt_job_pages set context=context-'photoAuto' where job_id=j and page_index=2;
        when 8 then update public.receipt_job_pages set document_id='other' where job_id=j and page_index=2;
        when 9 then delete from public.receipt_job_pages where job_id=j and page_index=2;
        when 10 then update public.receipt_jobs set status='processing' where id=j;
        when 11 then update public.receipt_job_pages set media_type='application/pdf' where job_id=j and page_index=2;
        when 12 then update public.receipt_jobs set photo_notice=jsonb_set(notice,'{excluded}','1') where id=j;
        when 13 then update public.receipt_jobs set document_auto=true where id=j;
      end case;
      perform public.receipt_finish_photo_statement(u,j,stamp,proposal,matched,33,6);
      raise exception 'TEST invalid job accepted %',c.scenario;
    exception when raise_exception then
      if sqlerrm <> (case c.scenario when 1 then 'job_not_found' when 10 then 'job_not_ready'
                       else 'invalid_photo_job' end) then raise; end if;
    end;
  end loop;
  if not exists (select 1 from public.pastas where user_id=u and id=f and data=original and updated_at=stamp)
    or not exists (select 1 from public.receipt_jobs where id=j and status='ready' and photo_notice=notice
      and committed_at is null and committed_transactions is null) then raise exception 'TEST partial write'; end if;

  perform public.receipt_finish_photo_statement(u,j,stamp,proposal,matched,33,6);
  select committed_transactions, photo_notice into strict saved, notice from public.receipt_jobs
    where id=j and status='committed' and committed_at is not null;
  select data, updated_at into strict after_data, after_stamp from public.pastas where user_id=u and id=f;
  if jsonb_array_length(saved) is distinct from 2 or saved->0->'photoSource' is distinct from printed->'photoSource'
    or saved->1 ? 'photoSource' or saved->1->>'installment' is distinct from '2/2'
    or after_data->'transactions' is distinct from (original->'transactions') || saved
    or after_data->>'whatsappRevision' is distinct from '43'
    or jsonb_array_length(notice->'items') is distinct from 2
    or notice-'items' is distinct from '{"duplicates":32,"pending":[],"excluded":0,"fragments":6}'::jsonb
  then raise exception 'TEST mixed commit lost evidence or changed old rows'; end if;
  if public.receipt_finish_photo_statement(u,j,stamp,proposal,matched,33,6) <> 'committed'
    or not exists (select 1 from public.pastas where id=f and user_id=u and data=after_data and updated_at=after_stamp)
  then raise exception 'TEST replay wrote again'; end if;
end $test$;
rollback;
