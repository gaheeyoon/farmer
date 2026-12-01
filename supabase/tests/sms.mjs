import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
export async function verifySms({db,rpc,admin,anon,expectError}){
 await db.exec('reset role;begin;');const adminCall=(a,d={})=>rpc('select public.farmer_admin_sms($1,$2) as result',[a,JSON.stringify(d)]);
 const bridge=(d,a,p={})=>rpc('select public.farmer_sms_bridge($1,$2,$3,$4) as result',[d.id,d.secret,a,JSON.stringify(p)]);
 const bad=async(fn,msg)=>{await db.exec('savepoint sms_bad');try{await expectError(fn,msg);}finally{await db.exec('rollback to savepoint sms_bad;release savepoint sms_bad;');}};
 await anon();await bad(()=>adminCall('config'),'permission denied');await bad(()=>bridge({id:randomUUID(),secret:'a'.repeat(64)},'poll'),'다시 연결');await db.exec("reset role;select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-000000000002',false);set role authenticated;");await bad(()=>adminCall('config'),'관리자 권한');await admin();
 const config=await adminCall('config');assert.deepEqual(config.templates.map(t=>t.weight),[3000,5000]);assert.ok(!config.templates[0].body.includes('주문하신 5kg'));assert.ok(config.templates[1].body.includes('주문하신 5kg'));
 const device=await adminCall('pair',{name:'테스트 Mac'});assert.equal(device.secret.length,64);await bad(()=>adminCall('queue',{request_id:randomUUID(),device_id:device.id,orders:[]}),'실행하고');
 await anon();await bridge(device,'poll');await admin();const deviceConfig=await adminCall('config');assert.ok(deviceConfig.devices.find(d=>d.id===device.id).online);assert.equal(deviceConfig.devices[0].secret,undefined);assert.equal(deviceConfig.devices[0].secret_hash,undefined);
 await db.exec('reset role;');
 const mk=async(weight,qty,phone,tracking)=>{const result=await db.query(`insert into public.farmer_orders(request_id,request_fingerprint,product_id,product_name,quantity,weight_grams,unit_price,subtotal,discount_amount,shipping_fee,total,customer_name,phone,recipient_name,recipient_phone,postal_code,address,address_detail,memo,status,carrier,tracking_number,tracking_numbers) values($1,'sms-test',$2,'문자 검증',$3,$4,0,0,0,0,0,'문자 검증 주문자','01011112222','받는분',$5,'04524','테스트 주소 123','','','shipped','한진',$6,$7) returning id,version`,[randomUUID(),'hopungmi-'+weight+'kg',qty,weight*1000*qty,phone,tracking[0],tracking]);return result.rows[0];};
 // Buyer/recipient names choose the greeting for both weights; all instructions remain intact.
 for(const weight of [3,5]){
  for(const [index,buyer,recipient,expected] of [
   [0,'홍세환','홍세환','홍세환 님, 고구마가 출발했어요. 내일 문 앞에서 만나요!'],
   [1,'윤가희','홍세환','홍세환 님, 윤가희 님이 선물하신 고구마가 출발했어요. 내일 문 앞에서 만나요!'],
   [2,'홍 세환','홍세환','홍세환 님, 고구마가 출발했어요. 내일 문 앞에서 만나요!'],
   [3,'홍세환','','홍세환 님, 고구마가 출발했어요. 내일 문 앞에서 만나요!']]){
   await db.exec('reset role;');const greetingOrder=await mk(weight,1,'050212345678',[String(463610000000+weight*100+index)]);
   await db.query('update public.farmer_orders set customer_name=$2,recipient_name=$3 where id=$1',[greetingOrder.id,buyer,recipient]);await admin();
   const result=await adminCall('prepare',{orders:[{order_id:greetingOrder.id,expected_version:greetingOrder.version}]}),item=result.items[0];
   assert.equal(item.reason,'');assert.equal(item.body.split('\n')[0],'[♥ 고구맙습니다] '+expected);
   const templateBody=config.templates.find(t=>t.weight===weight*1000).body;
   const expectedBody=templateBody.replaceAll('[선물안내]',index===1?'윤가희 님이 선물하신 ':'').replaceAll('[이름]',recipient||buyer).replaceAll('[송장번호]',item.tracking_numbers.join(', ')).replaceAll('[송장]',item.tracking_numbers.join(', ')).replaceAll('[중량]',weight+'kg');
   assert.equal(item.body,expectedBody);assert.ok(!item.body.includes('[선물안내]'));
   await adminCall('queue',{request_id:randomUUID(),device_id:device.id,orders:result.items});await anon();const greetingJob=(await bridge(device,'claim')).job;assert.equal(greetingJob.body,item.body);await bridge(device,'ack',{id:greetingJob.id,state:'sent'});await admin();
  }
 }
 console.log('PASS: same/different/space-normalized/fallback names personalize both weights; complete message preserved through queue and claim.');
 await db.exec('reset role;');
 const one=await mk(3,2,'01022223333',['463600000001','463600000002']),two=await mk(5,1,'01022223333',['463600000003']);await admin();
 const stock=(await rpc('select public.farmer_admin_summary() as result')).available_kg;
 const refs=[one,two].map(o=>({order_id:o.id,expected_version:o.version}));const prep=await adminCall('prepare',{orders:refs});assert.equal(prep.items.length,2);assert.equal(prep.items[0].boxes,2);assert.ok(prep.items[0].body.includes('463600000001, 463600000002'));assert.ok(prep.items[1].body.includes('주문하신 5kg'));
 const request={request_id:randomUUID(),device_id:device.id,orders:prep.items};const queued=await adminCall('queue',request);assert.equal(queued.count,2);assert.deepEqual(await adminCall('queue',request),queued);await bad(()=>adminCall('queue',{...request,request_id:randomUUID()}),'진행 중');
 // Give the queue fixture a deterministic order even on millisecond-resolution test clocks.
 await db.exec('reset role;');await db.query("update farmer_private.sms_messages set created_at=now()+case when order_id=$1 then interval '0 seconds' else interval '1 second' end where device_id=$2 and request_id=$3",[one.id,device.id,request.request_id]);await admin();
 await anon();let job=(await bridge(device,'claim')).job;assert.ok(job.body);assert.equal(job.phone,'01022223333');await bridge(device,'ack',{id:job.id,state:'sent'});assert.deepEqual(await bridge(device,'ack',{id:job.id,state:'sent'}),{saved:true});await admin();
 const after=await adminCall('prepare',{orders:refs});assert.equal(after.items.filter(i=>i.prior==='발송 기록 있음').length,1);assert.equal(after.items.filter(i=>i.prior.startsWith('진행 중')).length,1);
 // Failed sends can be prepared again, while uncertain sends require explicit resolution.
 await anon();job=(await bridge(device,'claim')).job;await bridge(device,'ack',{id:job.id,state:'uncertain',error:'가상 네트워크 오류'});await admin();await adminCall('resolve',{id:job.id});const retry=await adminCall('prepare',{orders:[refs[1]]});assert.equal(retry.items[0].prior,'');
 const template=config.templates[0];const p=await adminCall('prepare',{orders:[refs[0]]});await adminCall('template_save',{weight:3000,version:template.version,body:'[이름]님 3kg 안내 [송장번호]'});await bad(()=>adminCall('queue',{request_id:randomUUID(),device_id:device.id,orders:p.items,allow_resend:true}),'변경');await bad(()=>adminCall('template_save',{weight:3000,version:template.version,body:'[이름] [송장]'}),'변경');
 // Test messages do not mark customer deliveries as sent.
 const testPrep=await adminCall('prepare',{orders:[refs[1]]});await adminCall('test',{request_id:randomUUID(),device_id:device.id,orders:testPrep.items,test_phone:'01044445555'});await anon();job=(await bridge(device,'claim')).job;assert.equal(job.phone,'01044445555');await bridge(device,'ack',{id:job.id,state:'sent'});await admin();assert.equal((await adminCall('prepare',{orders:[refs[1]]})).items[0].prior,'');
 const legacy={phone:'01022223333',name:'받는분',invoice:'463600000003',at:'2026-11-01T10:00:00+09:00'};assert.equal((await adminCall('import',{items:[legacy]})).count,1);assert.equal((await adminCall('import',{items:[legacy]})).count,0);assert.equal((await adminCall('prepare',{orders:[refs[1]]})).items[0].prior,'발송 기록 있음');
 // Changed orders are stopped at claim time, after queue approval.
 const again=await adminCall('prepare',{orders:[refs[1]]});await adminCall('queue',{request_id:randomUUID(),device_id:device.id,orders:again.items,allow_resend:true});await db.exec('reset role;');await db.query('update public.farmer_orders set version=version+1 where id=$1',[two.id]);await anon();assert.equal((await bridge(device,'claim')).job,null);await admin();assert.ok((await adminCall('list')).items.some(m=>m.state==='failed'));
 const marks=await adminCall('marks',{orders:[{order_id:one.id,expected_version:one.version}]});assert.equal(marks.items[0].state,'sent');
 const renewed=await adminCall('prepare',{orders:[{order_id:two.id,expected_version:two.version+1}]});await adminCall('queue',{request_id:randomUUID(),device_id:device.id,orders:renewed.items,allow_resend:true});await anon();const uncertainJob=(await bridge(device,'claim')).job;await db.exec('reset role;');await db.query("update farmer_private.sms_messages set claimed_at=now()-interval '6 minutes' where id=$1",[uncertainJob.id]);await admin();assert.ok((await adminCall('list')).items.some(m=>m.id===uncertainJob.id&&m.state==='uncertain'));await adminCall('resolve',{id:uncertainJob.id});await anon();assert.deepEqual(await bridge(device,'ack',{id:uncertainJob.id,state:'sent'}),{saved:true});await admin();assert.equal((await adminCall('list')).items.find(m=>m.id===uncertainJob.id).state,'cancelled');

 await db.exec('reset role;');const postal=await mk(5,1,'01088889999',['6090523456789']);await db.query("update public.farmer_orders set carrier='우체국택배' where id=$1",[postal.id]);await admin();
 const postalPreview=await adminCall('prepare',{orders:[{order_id:postal.id,expected_version:postal.version}]});assert.equal(postalPreview.items[0].reason,'');assert.equal(postalPreview.items[0].carrier,'우체국택배');assert.ok(postalPreview.items[0].body.includes('6090523456789'));
 await adminCall('queue',{request_id:randomUUID(),device_id:device.id,orders:postalPreview.items});await anon();const postalJob=(await bridge(device,'claim')).job;assert.ok(postalJob.body.includes('6090523456789'));await bridge(device,'ack',{id:postalJob.id,state:'sent'});await admin();
 await db.exec('reset role;');const international=await mk(3,1,'01099998888',['EE123456789KR']);await db.query("update public.farmer_orders set carrier='국제우편' where id=$1",[international.id]);await admin();assert.equal((await adminCall('prepare',{orders:[{order_id:international.id,expected_version:international.version}]})).items[0].reason,'');
 await db.exec('reset role;');await db.query("update public.farmer_orders set tracking_number='123',tracking_numbers=array['123'],version=version+1 where id=$1",[international.id]);await admin();assert.ok((await adminCall('prepare',{orders:[{order_id:international.id,expected_version:international.version+1}]})).items[0].reason.includes('실제 송장'));
 // Smart Store relay numbers retain all 12 digits through preparation, queue, claim and deduplication.
 await db.exec('reset role;');const relay=await mk(5,1,'050212345678',['463600000009']);const badRelay=await mk(5,1,'05021234567',['463600000010']);await admin();
 const relayRef={order_id:relay.id,expected_version:relay.version};const relayPreview=await adminCall('prepare',{orders:[relayRef]});assert.equal(relayPreview.items[0].reason,'');assert.equal(relayPreview.items[0].phone,'050212345678');assert.equal(relayPreview.items[0].body,config.templates[1].body.replaceAll('[선물안내]','문자 검증 주문자 님이 선물하신 ').replaceAll('[이름]','받는분').replaceAll('[송장번호]','463600000009').replaceAll('[송장]','463600000009').replaceAll('[중량]','5kg'));
 const relayRequest={request_id:randomUUID(),device_id:device.id,orders:relayPreview.items};const relayQueued=await adminCall('queue',relayRequest);assert.equal(relayQueued.count,1);assert.deepEqual(await adminCall('queue',relayRequest),relayQueued);await bad(()=>adminCall('queue',{...relayRequest,request_id:randomUUID()}),'진행 중');
 await anon();const relayJob=(await bridge(device,'claim')).job;assert.equal(relayJob.phone,'050212345678');await bridge(device,'ack',{id:relayJob.id,state:'sent'});await admin();assert.equal((await adminCall('prepare',{orders:[relayRef]})).items[0].prior,'발송 기록 있음');assert.ok((await adminCall('prepare',{orders:[{order_id:badRelay.id,expected_version:badRelay.version}]})).items[0].reason.includes('연락처'));
 const relayAgain=await adminCall('prepare',{orders:[relayRef]});await adminCall('test',{request_id:randomUUID(),device_id:device.id,orders:relayAgain.items,test_phone:'050212345679'});await anon();const relayTest=(await bridge(device,'claim')).job;assert.equal(relayTest.phone,'050212345679');await bridge(device,'ack',{id:relayTest.id,state:'sent'});await admin();
 // Any active stage can send an existing tracking notice; sending never advances orders.
 for(const [i,status] of ['pending','confirmed','shipped','delivered'].entries()){
  await db.exec('reset role;');const order=await mk(5,1,'01077778888',[String(463600001000+i)]);
  await db.query('update public.farmer_orders set status=$2 where id=$1',[order.id,status]);
  const before=(await db.query('select to_jsonb(o) as snapshot from public.farmer_orders o where id=$1',[order.id])).rows[0].snapshot;
  await admin();const preview=await adminCall('prepare',{orders:[{order_id:order.id,expected_version:order.version}]});assert.equal(preview.items[0].reason,'',status);
  const queuedStage={request_id:randomUUID(),device_id:device.id,orders:preview.items};assert.equal((await adminCall('queue',queuedStage)).count,1);assert.deepEqual(await adminCall('queue',queuedStage),{saved:true,count:1,request_id:queuedStage.request_id});
  await anon();const stageJob=(await bridge(device,'claim')).job;assert.ok(stageJob?.body,status+' claim blocked');await bridge(device,'ack',{id:stageJob.id,state:'sent'});await admin();
  assert.equal((await adminCall('marks',{orders:[{order_id:order.id,expected_version:order.version}]})).items[0].state,'sent');
  await db.exec('reset role;');assert.deepEqual((await db.query('select to_jsonb(o) as snapshot from public.farmer_orders o where id=$1',[order.id])).rows[0].snapshot,before);await admin();
 }
 for(const [i,change,reason] of [[0,"status='cancelled'",'취소 또는 삭제'],[1,"status='cancelled',deleted_at=now()",'취소 또는 삭제'],[2,'pickup_requested=true','방문 수령'],[3,"tracking_number='',tracking_numbers=array[]::text[]",'실제 송장']]){
  await db.exec('reset role;');const order=await mk(5,1,'01077778888',[String(463600002000+i)]);await db.query('update public.farmer_orders set '+change+' where id=$1',[order.id]);await admin();
  const preview=await adminCall('prepare',{orders:[{order_id:order.id,expected_version:order.version}]});assert.ok(preview.items[0].reason.includes(reason));
  await bad(()=>adminCall('queue',{request_id:randomUUID(),device_id:device.id,orders:preview.items}),'변경');
 }
 // Recheck cancellation at claim time, even if a caller did not update the version.
 await db.exec('reset role;');const cancelled=await mk(5,1,'01077778888',['463600003000']);await admin();
 const cancelPreview=await adminCall('prepare',{orders:[{order_id:cancelled.id,expected_version:cancelled.version}]});await adminCall('queue',{request_id:randomUUID(),device_id:device.id,orders:cancelPreview.items});
 await db.exec('reset role;');await db.query("update public.farmer_orders set status='cancelled' where id=$1",[cancelled.id]);await anon();assert.equal((await bridge(device,'claim')).job,null);await admin();
 console.log('PASS: all active stages prepare/queue/claim/ack without order mutations; cancelled/deleted/pickup/missing tracking blocked, including cancellation after queue.');
 console.log('PASS: 0502 relay preview/queue/test/claim, original long template preserved, exact retry and delivery deduplication, invalid length rejected.');
 console.log('PASS: carrier-neutral SMS previews/queue/claim, 13-digit postal and international tracking; placeholder tracking still excluded.');
 assert.equal((await rpc('select public.farmer_admin_summary() as result')).available_kg,stock);await adminCall('revoke',{device_id:device.id});await anon();await bad(()=>bridge(device,'poll'),'다시 연결');await db.exec('reset role;rollback;');
 console.log('PASS: SMS admin/device authorization, weight-specific templates, per-order multi-box previews, private credentials, idempotent queue/ack, duplicate prevention, uncertain-send resolution, test isolation, legacy import, changed-order guard and unchanged stock.');
}
