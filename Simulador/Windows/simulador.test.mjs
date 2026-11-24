import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { criarSimulador } from './servidor.mjs';

async function iniciar(pasta, agora) {
  const { server } = criarSimulador({ pasta, agora });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  return {
    url,
    fechar: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }),
  };
}

async function enviar(url, rota, dados, cabecalhos = {}, status = 200) {
  const headers = { ...cabecalhos };
  const binario = Buffer.isBuffer(dados);
  if (dados !== undefined) headers['Content-Type'] = binario ? 'application/octet-stream' : 'application/json';
  const resposta = await fetch(url + rota, {
    method: dados === undefined ? 'GET' : 'POST',
    body: binario ? dados : JSON.stringify(dados), headers,
  });
  const tamanho = resposta.headers.get('content-length');
  const corpo = Buffer.from(await resposta.arrayBuffer());
  assert.equal(resposta.status, status, corpo.toString('utf8'));
  assert.equal(Number(tamanho), corpo.length, 'O Android precisa do Content-Length.');
  return resposta.headers.get('content-type').includes('application/json') ? JSON.parse(corpo) : corpo;
}

test('busca, envio em blocos, reconexão, WAV salvo e reprodução offline', async () => {
  const pasta = mkdtempSync(join(tmpdir(), 'lomatunes-win-'));
  let hora = 1700000000000;
  let atual = await iniciar(pasta, () => hora);
  const faixa = { id: 'AbCd1234_-a', title: 'Sinal de teste', artist: 'LomaTunesBox' };
  const formato = { ...faixa, rate: 8000, channels: 1 };
  const abertura = Buffer.alloc(48000, 7);
  const final = Buffer.alloc(3200, 19);
  let chave;
  const box = (rota, dados, status = 200) => enviar(atual.url, '/sim/' + rota, dados, { Origin: atual.url }, status);
  const app = (rota, dados, status = 200, headers = {}) =>
    enviar(atual.url, '/v1/' + rota, dados, { 'X-Box-Key': chave, ...headers }, status);
  const bloco = (offset, dados, status = 200) => app('audio/chunk', dados, status, {
    'X-Track': faixa.id, 'X-Offset': String(offset),
  });
  try {
    await enviar(atual.url, '/v1/state', undefined, {}, 401);
    await box('buscar', { query: 'teste' }, 503);
    const { pin } = await box('parear', {});
    ({ key: chave } = await enviar(atual.url, '/v1/pair', { pin }));
    assert.match(chave, /^[0-9a-f]{32}$/);
    assert.equal((await app('state')).version, 1);
    await box('buscar', { query: 'Sinal de teste' });
    const busca = (await app('state')).request;
    assert.deepEqual(busca, { seq: busca.seq, type: 'search', query: 'Sinal de teste' });
    await app('results', { seq: busca.seq === 1 ? 2 : 1, tracks: [faixa] });
    assert.equal((await box('estado')).resultados.length, 0);
    await app('results', { seq: busca.seq, tracks: [faixa] });
    assert.deepEqual((await box('estado')).resultados, [faixa]);
    await box('tocar', { id: faixa.id });
    const pedido = (await app('state')).request;
    assert.equal(pedido.type, 'play');
    assert.deepEqual(pedido.track, faixa);
    assert.deepEqual(await app('play', { id: faixa.id }), { cached: false });
    assert.deepEqual(await app('audio/begin', formato), { cached: false, offset: 0 });
    assert.equal((await box('estado')).player, null);
    await bloco(1, abertura, 400);
    await bloco(2, abertura, 409);
    assert.deepEqual(await bloco(0, abertura), { offset: abertura.length });
    assert.deepEqual(await bloco(0, abertura), { offset: abertura.length });
    const estado = await box('estado');
    assert.equal(estado.player.completa, false);
    assert.equal(estado.player.bytes, abertura.length);
    assert.equal(estado.salvas.length, 0);
    const lerAudio = offset => box('pcm?geracao=' + estado.player.geracao + '&offset=' + offset);
    assert.deepEqual(await lerAudio(0), abertura.subarray(0, 3200));
    await box('rede', { ativa: false });
    assert.equal((await box('estado')).conectado, false);
    await assert.rejects(app('state'), TypeError);
    assert.deepEqual(await lerAudio(3200), abertura.subarray(3200, 6400));
    hora += 2500;
    await box('rede', { ativa: true });
    assert.deepEqual(await app('audio/begin', formato), { cached: false, offset: abertura.length });
    await app('audio/end', { id: faixa.id, bytes: abertura.length + final.length }, 409);
    assert.deepEqual(await bloco(abertura.length, final), { offset: abertura.length + final.length });
    await app('audio/end', { id: faixa.id, bytes: abertura.length + final.length });
    await app('audio/end', { id: faixa.id, bytes: abertura.length + final.length });
    await app('results', { seq: pedido.seq });
    const salvo = await box('estado');
    assert.equal(salvo.player.geracao, estado.player.geracao);
    assert.equal(salvo.player.completa, true);
    assert.equal(salvo.salvas.length, 1);
    const wav = readFileSync(join(pasta, readdirSync(pasta).find(x => x.endsWith('.wav'))));
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wav.readUInt32LE(40), abertura.length + final.length);
    assert.deepEqual(wav.subarray(44), Buffer.concat([abertura, final]));

    await atual.fechar();
    atual = await iniciar(pasta, () => hora);
    const offline = await box('tocar', { id: faixa.id });
    assert.equal(offline.conectado, false);
    assert.equal(offline.player.title, faixa.title);
    assert.equal(offline.player.completa, true);
    assert.deepEqual(await app('play', { id: faixa.id }), { cached: true });
  } finally {
    await atual.fechar();
    rmSync(pasta, { force: true, recursive: true });
  }
});

test('pareamento expira, painel exige origem local e partes incompletas somem ao reiniciar', async () => {
  const pasta = mkdtempSync(join(tmpdir(), 'lomatunes-limites-'));
  let hora = 1700000000000;
  let atual = await iniciar(pasta, () => hora);
  try {
    await enviar(atual.url, '/sim/parear', {}, {}, 403);
    let par = await enviar(atual.url, '/sim/parear', {}, { Origin: atual.url });
    hora += 120001;
    await enviar(atual.url, '/v1/pair', { pin: par.pin }, {}, 403);
    par = await enviar(atual.url, '/sim/parear', {}, { Origin: atual.url });
    const { key } = await enviar(atual.url, '/v1/pair', { pin: par.pin });
    await enviar(atual.url, '/v1/audio/begin', { id: '_Abcd123456', rate: 8000, channels: 1 }, { 'X-Box-Key': key });
    assert.equal(readdirSync(pasta).filter(x => x.endsWith('.tmp')).length, 1);
    await atual.fechar();
    atual = await iniciar(pasta, () => hora);
    assert.equal(readdirSync(pasta).filter(x => x.endsWith('.tmp')).length, 0);
    assert.equal((await enviar(atual.url, '/sim/estado')).salvas.length, 0);
    assert.equal((await enviar(atual.url, '/v1/state', undefined, { 'X-Box-Key': key })).sd, true);
  } finally {
    await atual.fechar();
    rmSync(pasta, { recursive: true, force: true });
  }
});
