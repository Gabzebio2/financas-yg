-- The trusted caller reconciles the printed rows and identifies overlap fragments.
-- Finalize that plan against the same folder version, without requeuing any pages.
create function public.receipt_finish_photo_statement(
  p_user uuid, p_id uuid, p_version timestamptz, p_txs jsonb, p_matched jsonb,
  p_rows integer, p_fragments integer
) returns text language plpgsql security invoker set search_path = '' as $$
declare
  j public.receipt_jobs;
  page record;
  doc text;
  hashes text[] := '{}';
  folder_version timestamptz;
  original jsonb;
  saved jsonb := '[]';
  items jsonb;
  matched integer;
  printed integer;
begin
  select * into j from public.receipt_jobs
    where id = p_id and user_id = p_user and expires_at > now() for update;
  if not found then raise exception 'job_not_found'; end if;
  if j.status = 'committed' then return 'committed'; end if;
  if j.status <> 'ready' then raise exception 'job_not_ready'; end if;
  if j.document_auto or j.document_notice is not null or j.extra_rows <> '[]'::jsonb
    or j.committed_at is not null or j.committed_transactions is not null
    or j.photo_notice->'items' is distinct from '[]'::jsonb
    or j.photo_notice->'duplicates' is distinct from '0'::jsonb
    or j.photo_notice->'excluded' is distinct from '0'::jsonb
    or jsonb_typeof(j.photo_notice->'pending') is distinct from 'array'
    or j.photo_notice ? 'problem' then
    raise exception 'invalid_photo_job';
  end if;
  if p_rows is null or p_rows not between 1 and 10000
    or p_fragments is distinct from 2 * (j.total_pages - 1)
    or jsonb_array_length(j.photo_notice->'pending') <> p_rows + p_fragments
    or jsonb_typeof(p_txs) is distinct from 'array'
    or jsonb_typeof(p_matched) is distinct from 'array'
    or octet_length(p_txs::text) > 8000000 or octet_length(p_matched::text) > 8000000 then
    raise exception 'photo_coverage_mismatch';
  end if;

  -- Use the worker's lock order. Require exactly one complete, ordered image.
  for page in select page_index, document_id, media_type, uploaded, sha256, context,
      jsonb_typeof(result) as result_type, lease_token, lease_until
    from public.receipt_job_pages where job_id = j.id order by page_index for update
  loop
    doc := coalesce(doc, page.document_id);
    if btrim(doc) = '' or page.document_id <> doc or page.page_index <> cardinality(hashes)
      or page.media_type not in ('image/jpeg','image/png','image/webp') or not page.uploaded
      or page.result_type is distinct from 'object'
      or page.lease_token is not null or page.lease_until is not null
      or page.context->'photoAuto' is distinct from 'true'::jsonb
      or page.context->'pageStart' is distinct from to_jsonb(page.page_index + 1)
      or page.context->'pageEnd' is distinct from to_jsonb(page.page_index + 1)
      or page.context->'totalPages' is distinct from to_jsonb(j.total_pages) then
      raise exception 'invalid_photo_job';
    end if;
    hashes := array_append(hashes, page.sha256);
  end loop;
  if cardinality(hashes) <> j.total_pages then raise exception 'invalid_photo_job'; end if;

  select updated_at, data->'transactions' into folder_version, original
    from public.pastas where user_id = p_user and id = j.folder_id for update;
  if not found then raise exception 'folder_not_linked'; end if;
  if j.expires_at <= clock_timestamp() then raise exception 'job_not_found'; end if;
  if p_version is null or folder_version is distinct from p_version then
    raise exception 'folder_version_changed';
  end if;
  if jsonb_typeof(original) is distinct from 'array' or exists (
    select 1 from jsonb_array_elements(original) x
    where starts_with(x->>'id', 'receipt_' || j.id::text || '_')
  ) then raise exception 'invalid_photo_job'; end if;

  -- Each matched ID must occur exactly once in both the plan and this folder.
  matched := jsonb_array_length(p_matched);
  if matched > p_rows or jsonb_array_length(p_txs) > 10000 or exists (
    select 1 from jsonb_array_elements(p_matched) m
      left join jsonb_array_elements(original) t on t->'id' = m
      group by m having jsonb_typeof(m) <> 'string' or btrim(m #>> '{}') = ''
        or count(t) <> 1
  ) then raise exception 'photo_coverage_mismatch'; end if;

  -- Generated installments are saved too, but they never prove a printed row.
  if exists (
    select 1 from jsonb_array_elements(p_txs) t
    where jsonb_typeof(t) <> 'object' or case when t ? 'photoSource' then
      jsonb_typeof(t->'photoSource') is distinct from 'object'
      or jsonb_typeof(t->'photoSource'->'hash') is distinct from 'string'
      or not coalesce(t->'photoSource'->>'hash' = any(hashes), false)
      or jsonb_typeof(t->'photoSource'->'row') is distinct from 'string'
      or t->'photoSource'->>'row' !~ '^[a-f0-9]{64}$'
      or jsonb_typeof(t->'photoSource'->'occurrence') is distinct from 'number'
      or t->'photoSource'->>'occurrence' !~ '^[1-9][0-9]*$'
    else
      jsonb_typeof(t->'seriesKey') is distinct from 'string'
      or jsonb_typeof(t->'purchaseDate') is distinct from 'string'
    end
  ) then raise exception 'invalid_photo_source'; end if;
  -- A projection can only extend a purchase printed in this very plan.
  -- receipt_commit also verifies the signature, date and slot of every series.
  if exists (
    select t->>'seriesKey' from jsonb_array_elements(p_txs) t where not (t ? 'photoSource')
    except
    select t->>'seriesKey' from jsonb_array_elements(p_txs) t where t ? 'photoSource'
  ) then raise exception 'unanchored_photo_installment'; end if;
  select count(*) into printed from jsonb_array_elements(p_txs) t where t ? 'photoSource';
  if printed + matched <> p_rows or exists (
    with sources as (
      select t->'photoSource' as src from jsonb_array_elements(p_txs) t where t ? 'photoSource'
    )
    select 1 from sources s group by s.src->'hash', s.src->'row', s.src->'occurrence' having count(*) > 1
    union all
    select 1 from sources s join jsonb_array_elements(original) t
      on t->'photoSource'->'hash' = s.src->'hash' and t->'photoSource'->'row' = s.src->'row'
      and t->'photoSource'->'occurrence' = s.src->'occurrence'
  ) then raise exception 'photo_coverage_mismatch'; end if;

  if jsonb_array_length(p_txs) > 0 then
    saved := public.receipt_commit(p_user, p_id, p_txs)->'transactions';
    -- receipt_commit may skip a conflicting series or an occupied slot. Reject
    -- the whole plan in that case, including any writes already made by it.
    if jsonb_array_length(saved) is distinct from jsonb_array_length(p_txs)
      or (select count(*) from jsonb_array_elements(saved) t where t ? 'photoSource') + matched <> p_rows
      or (select data->'transactions' from public.pastas where user_id = p_user and id = j.folder_id)
        is distinct from original || saved then
      raise exception 'photo_commit_mismatch';
    end if;
  end if;

  select coalesce(jsonb_agg(jsonb_build_object('desc', t->'desc', 'amount', t->'amount',
    'currency', t->'currency', 'type', t->'type') order by n), '[]'::jsonb)
    into items from jsonb_array_elements(saved) with ordinality as a(t,n);
  update public.receipt_jobs set status = 'committed', committed_transactions = saved,
    committed_at = coalesce(committed_at, clock_timestamp()),
    photo_notice = jsonb_build_object('items', items, 'duplicates', matched,
      'pending', '[]'::jsonb, 'excluded', 0, 'fragments', p_fragments)
    where id = j.id and user_id = p_user;
  return 'committed';
end $$;

revoke all on function public.receipt_finish_photo_statement(uuid,uuid,timestamptz,jsonb,jsonb,integer,integer)
  from public, anon, authenticated;
grant execute on function public.receipt_finish_photo_statement(uuid,uuid,timestamptz,jsonb,jsonb,integer,integer)
  to service_role;
