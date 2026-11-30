-- Allow shipping SMS for every active order stage without changing order or stock state.
CREATE OR REPLACE FUNCTION farmer_private.sms_prepare(p_orders jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare r jsonb;o public.farmer_orders;t farmer_private.sms_templates;n text;phone_value text;tracks text[];body_value text;reason text;prior text;signature text;out_rows jsonb:='[]';
begin
 if jsonb_typeof(p_orders) is distinct from 'array' or jsonb_array_length(p_orders) not between 1 and 100 then raise exception '문자 보낼 주문을 1~100건 선택해 주세요.';end if;
 if exists(select 1 from jsonb_array_elements(p_orders) x where coalesce(x->>'order_id','') !~* '^[a-f0-9-]{36}$' or coalesce(x->>'expected_version','') !~ '^[0-9]{1,15}$') or (select count(distinct x->>'order_id') from jsonb_array_elements(p_orders) x)<>jsonb_array_length(p_orders) then raise exception '선택한 주문을 확인해 주세요.';end if;
 for r in select value from jsonb_array_elements(p_orders) loop
  select * into strict o from public.farmer_orders where id=(r->>'order_id')::uuid;
  reason:='';prior:='';body_value:='';n:=coalesce(nullif(o.recipient_name,''),o.customer_name);phone_value:=regexp_replace(coalesce(nullif(o.recipient_phone,''),o.phone),'[^0-9]','','g');
  tracks:=array(select regexp_replace(v,'[[:space:]-]','','g') from unnest(case when cardinality(o.tracking_numbers)>0 then o.tracking_numbers else array[o.tracking_number] end) with ordinality u(v,i) order by i);
  select * into t from farmer_private.sms_templates where weight=o.weight_grams/o.quantity;
  if o.version::text<>r->>'expected_version' then reason:='주문이 변경되었습니다. 목록을 새로고침해 주세요.';
  elsif o.deleted_at is not null or o.status='cancelled' then reason:='취소 또는 삭제된 주문에는 배송 안내를 보낼 수 없습니다.';
  elsif o.pickup_requested or farmer_private.is_pickup_product(o.product_id) then reason:='방문 수령 주문입니다.';
  elsif phone_value !~ '^(01[0-9]{8,9}|0502[0-9]{8})$' or n='' then reason:='받는 분 이름과 연락처를 확인해 주세요.';
  elsif cardinality(tracks)<>o.quantity or exists(select 1 from unnest(tracks) v where v !~ '^[0-9A-Za-z]{6,100}$') or (select count(distinct v) from unnest(tracks) v)<>o.quantity then reason:='상자마다 실제 송장번호를 입력해 주세요.';
  elsif t.weight is null then reason:='이 중량의 기본 문자가 없습니다.';
  else
   body_value:=replace(replace(replace(replace(t.body,'[이름]',n),'[송장번호]',array_to_string(tracks,', ')),'[송장]',array_to_string(tracks,', ')),'[중량]',(t.weight/1000)::text||'kg');
  end if;
  signature:=md5(jsonb_build_array(o.id,o.version,phone_value,tracks,body_value)::text);
  if exists(select 1 from farmer_private.sms_messages m where m.kind='delivery' and m.order_id=o.id and m.phone=phone_value and m.tracking_numbers=tracks and m.state in ('queued','processing','uncertain')) then prior:='진행 중이거나 확인이 필요한 발송이 있습니다.';
  elsif not exists(select 1 from unnest(tracks) v where not exists(select 1 from farmer_private.sms_messages m where m.kind in ('delivery','legacy') and m.phone=phone_value and v=any(m.tracking_numbers) and m.state in ('sent','legacy'))) then prior:='발송 기록 있음';end if;
  out_rows:=out_rows||jsonb_build_array(jsonb_build_object('order_id',o.id,'order_number','GF-'||lpad(o.order_no::text,8,'0'),'expected_version',o.version,'signature',signature,'name',n,'phone',phone_value,'weight',o.weight_grams/o.quantity,'boxes',o.quantity,'tracking_numbers',tracks,'carrier',o.carrier,'body',body_value,'reason',reason,'prior',prior));
 end loop;
 return out_rows;
end $function$;

CREATE OR REPLACE FUNCTION public.farmer_sms_bridge(p_device uuid, p_secret text, p_action text, p_data jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare d farmer_private.sms_devices;m farmer_private.sms_messages;o public.farmer_orders;state_value text;result jsonb;
begin
 if length(coalesce(p_secret,''))<>64 or jsonb_typeof(p_data) is distinct from 'object' or length(p_data::text)>2000 then raise exception 'Mac 연결을 확인해 주세요.';end if;
 select * into d from farmer_private.sms_devices where id=p_device and active and expires_at>now() and secret_hash=encode(sha256(convert_to(p_secret,'UTF8')),'hex') for update;
 if not found or (d.last_seen is null and d.created_at<now()-interval '15 minutes') then raise exception '관리자 화면에서 이 Mac을 다시 연결해 주세요.';end if;
 update farmer_private.sms_devices set last_seen=now() where id=d.id;
 update farmer_private.sms_messages set state='uncertain',error='처리 결과를 확인하지 못했습니다. Mac 메시지 앱을 확인해 주세요.',finished_at=now() where device_id=d.id and state='processing' and claimed_at<now()-interval '5 minutes';
 if p_action='poll' then return jsonb_build_object('connected',true,'queued',(select count(*) from farmer_private.sms_messages where device_id=d.id and state='queued'));
 elsif p_action='claim' then
  select * into m from farmer_private.sms_messages where device_id=d.id and state='queued' order by created_at,id for update skip locked limit 1;
  if not found then return jsonb_build_object('job',null);end if;
  select * into o from public.farmer_orders where id=m.order_id for share;
  if not found or o.version<>m.order_version or o.status='cancelled' or o.deleted_at is not null or o.pickup_requested or farmer_private.is_pickup_product(o.product_id) then
   update farmer_private.sms_messages set state='failed',error='대기 중 주문 정보가 변경되어 발송하지 않았습니다.',finished_at=now() where id=m.id;return jsonb_build_object('job',null);
  end if;
  update farmer_private.sms_messages set state='processing',claimed_at=now() where id=m.id;
  return jsonb_build_object('job',jsonb_build_object('id',m.id,'phone',m.phone,'body',m.body));
 elsif p_action='ack' then
  state_value:=p_data->>'state';if state_value not in ('sent','failed','uncertain') then raise exception '발송 결과를 확인해 주세요.';end if;
  select * into m from farmer_private.sms_messages where id=(p_data->>'id')::uuid and device_id=d.id for update;
  if not found then raise exception '발송 작업을 찾을 수 없습니다.';end if;
  if m.state=state_value or m.state='cancelled' then return jsonb_build_object('saved',true);end if;
  if m.state not in ('processing','uncertain') then raise exception '이미 처리된 발송입니다.';end if;
  update farmer_private.sms_messages set state=state_value,error=left(coalesce(p_data->>'error',''),500),finished_at=now() where id=m.id;
  return jsonb_build_object('saved',true);
 end if;raise exception '알 수 없는 Mac 작업입니다.';
end $function$;


