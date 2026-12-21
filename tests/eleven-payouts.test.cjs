const {test}=require('node:test');
const assert=require('node:assert/strict');
const {weeks,manifest}=require('../js/eleven-payouts.js');

test('repasses usam a semana de chegada, somam centavos e preservam o histórico e os ganhos',()=>{
  const data={routes:{X:'Conta A',Y:'Conta A'},credits:[
    {alias:'X',paid:'2026-12-28',cents:10},{alias:'Y',paid:'2027-01-03',cents:20},
    {alias:'Y',paid:'2027-01-04',cents:150},{alias:'Z',paid:'2027-01-03',cents:40}],
    transactions:[{weeklyRevenue:true,account:'Conta A',amount:70}]};
  const before=structuredClone(data);
  const report=weeks(data);
  assert.deepEqual([...report.keys()],['2027-01-04','2026-12-28']);
  const dec=report.get('2026-12-28');
  assert.equal(dec.cents,70);
  assert.equal(dec.accounts.get('Conta A').cents,30);
  assert.equal(dec.accounts.get('Conta A').entries.length,2);
  assert.equal(dec.accounts.get('ELEVENN Z · sem vínculo').cents,40);
  assert.equal(report.get('2027-01-04').cents,150);
  assert.deepEqual(data,before);
  data.routes.Z='Conta B';
  assert.equal(weeks(data).get('2026-12-28').accounts.get('Conta B').cents,40);
  assert.equal(weeks(data).get('2026-12-28').cents,70);
});
test('manifesto do projeto privado permite apenas metadados no Gmail e um destino de envio',()=>{
  assert.deepEqual(manifest.oauthScopes.map(s=>new URL(s).pathname),['/auth/gmail.metadata','/auth/script.scriptapp','/auth/script.external_request']);
  assert.equal(manifest.dependencies.enabledAdvancedServices[0].serviceId,'gmail');
  assert.equal(manifest.urlFetchWhitelist.length,1);
  assert.equal(new URL(manifest.urlFetchWhitelist[0]).pathname,'/rest/v1/rpc/eleven_email_receive');
});
