const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const source = readFileSync(join(__dirname, '../js/eleven-mail-reader.js'), 'utf8');
const Utilities = {
  DigestAlgorithm: { SHA_256: 'sha256' }, Charset: { UTF_8: 'utf8' },
  computeDigest(algorithm, value, charset) {
    return [...new Int8Array(createHash(algorithm).update(value, charset).digest())];
  },
  formatDate(date, timeZone, format) {
    assert.equal(timeZone, 'America/Asuncion');
    assert.equal(format, 'yyyy-MM-dd');
    return new Intl.DateTimeFormat('sv-SE', {timeZone}).format(date);
  }
};
const read = vm.runInNewContext(source + '\nelevenRead', {Utilities});
const sender = 'notices@bank.example', recipient = 'Acme (Test) & Co.';
const title = recipient + ' received $2,051.07 from ELEVENN VOX01';
const auth = 'mx.google.com;\r\n dkim=pass header.i=@email.bank.example header.s=test;\r\n dmarc=pass (p=REJECT) header.from=bank.example';
const id = '<sample-1@bank.example>';
function message(extra = {}, appended = []) {
  const values = {From:'Banco <' + sender + '>', 'Message-ID':id, Subject:title, 'Authentication-Results':auth, ...extra};
  return {
    internalDate: String(Date.parse('2026-05-09T01:15:00Z')), labelIds:['INBOX'],
    payload:{headers:Object.entries(values).filter(([,value]) => value !== null)
      .map(([name,value]) => ({name, value})).concat(appended)}
  };
}
const parse = m => read(m, sender, recipient);
test('Eleven lê só os cabeçalhos, converte em centavos e usa a data local de chegada', () => {
  const m = message({Date:'Tue, 1 Jan 2019 00:00:00 +0000'});
  Object.defineProperty(m.payload, 'body', {get(){assert.fail('não ler corpo');}});
  Object.defineProperty(m.payload, 'parts', {get(){assert.fail('não ler partes');}});
  const result = parse(m);
  assert.deepEqual({...result}, {alias:'VOX01', cents:205107, paid:'2026-05-08',
    ref:createHash('sha256').update(id).digest('hex')});
  assert.equal(parse({...m, id:'other-gmail-id'}).ref, result.ref);
  assert.notEqual(parse(message({'Message-ID':'<sample-2@bank.example>'})).ref, result.ref);
});
test('Eleven aceita centavos exatos, assunto dobrado, iniciais e códigos compostos', () => {
  for (const [v, expected] of [['0.01',1],['15.99',1599],['2345.67',234567],['9,999,999.99',999999999]]) {
    const subject = recipient + ' received $' + v + '\r\n  from ELEVENN voz_1.B-23   demo';
    const m = message({Subject:subject, From:sender, 'Authentication-Results':
      'mx.google.com; dkim=pass header.d=bank.example; dmarc=pass header.from=bank.example'});
    const result = parse(m);
    assert.equal(result.cents, expected);
    assert.equal(result.alias, 'VOZ_1.B-23 DEMO');
  }
});
test('Eleven reconhece a caixa oficial da Mercury com assinatura de subdomínio', () => {
  const m = message({From:'Mercury <hello@Mercury.com>',
    'Authentication-Results':auth.replaceAll('bank.example', 'mercury.com')});
  assert.equal(read(m, 'hello@mercury.com', recipient).cents, 205107);
  assert.equal(read(m, 'other@mercury.com', recipient), null);
});
test('Eleven exige mensagem direta, remetente exato e beneficiário literal', () => {
  assert.equal(read(message(), sender), null);
  assert.equal(read(message(), sender, 'Acme .*'), null);
  for (const From of [null, sender + '.example', sender + ' <other@bank.example>', sender + ', ' + sender, 'other@bank.example']) {
    assert.equal(parse(message({From})), null);
  }
  for (const key of ['Resent-From','Resent-To','X-Forwarded-For','X-Forwarded-To','In-Reply-To','References','List-ID']) {
    assert.equal(parse(message({[key]:'other@example.test'})), null);
  }
  for (const label of ['TRASH','SPAM','DRAFT','SENT']) assert.equal(parse({...message(),labelIds:[label]}),null);
  for (const name of ['from','message-id','subject']) {
    assert.equal(parse(message({},[{name,value:'duplicate'}])), null);
  }
  assert.equal(parse(message({'Message-ID':null})),null);
  assert.equal(parse(message({'Message-ID':'unsafe'})),null);
  assert.equal(parse({...message(),internalDate:'not a date'}),null);
});
test('Eleven exige DKIM alinhado e DMARC do Gmail sem recorrer ao segundo Authentication-Results', () => {
  assert.equal(parse(message({'Authentication-Results':null})),null);
  for (const bad of [
    auth.replace('mx.google.com','mx.google.com.example'),
    auth.replace('dkim=pass','dkim=fail'), auth.replace('dmarc=pass','dmarc=none'),
    auth.replace('@email.bank.example','@spoofbank.example'),
    auth.replace('@email.bank.example','@bank.example.attacker'),
    auth.replace('header.from=bank.example','header.from=bank.example.test'),
    'mx.google.com; spf=pass smtp.mailfrom=' + sender
  ]) {
    assert.equal(parse(message({'Authentication-Results':bad}, [{name:'authentication-results',value:auth}])),null);
  }
});
test('Eleven ignora cobranças, ambiguidades, moedas alternativas, falhas e encaminhamentos', () => {
  for (const Subject of [
    null, 'Fwd: ' + title, 'Re: ' + title, title.replace('received','sent'),
    title.replace('received', 'will receive'), title.replace('ELEVENN','OTHER'),
    title.replace('VOX01',''), title + ' - reversed', title + ' pending', title + ' failed',
    title + '; ' + title, title.replace('VOX01','a'.repeat(65)), title + '<tag>',
    ...['$0.00','$10,000,000.00','$-1.00','-$20.00','€1.00','CA$5.20','$2,1.00','$1.234,00',
      '$1','$01.02','$10.2','$0.005','$100.00 AUD'].map(value => title.replace('$2,051.07',value))
  ]) {
    const m = message({Subject});
    m.snippet = title;
    assert.equal(parse(m),null,Subject);
  }
});
