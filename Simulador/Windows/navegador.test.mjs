import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { criarSimulador } from './servidor.mjs';

test('painel no Edge com busca, PCM estéreo convertido em mono, pausa e modo offline', async () => {
  const require = createRequire(import.meta.url);
  const { chromium } = require(process.env.LOMA_PLAYWRIGHT || 'playwright-core');
  const pasta = mkdtempSync(join(tmpdir(), 'loma-edge-'));
  const { server } = criarSimulador({ pasta });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  let browser;
  let chave;
  async function android(rota, corpo, headers = {}) {
    const resposta = await fetch(url + '/v1/' + rota, {
      method: corpo === undefined ? 'GET' : 'POST',
      headers: { ...(chave ? { 'X-Box-Key': chave } : {}), ...headers },
      body: Buffer.isBuffer(corpo) ? corpo : JSON.stringify(corpo),
    });
    const json = await resposta.json();
    assert.equal(resposta.status, 200, json.error);
    return json;
  }

  try {
    browser = await chromium.launch({ channel: 'msedge', headless: true });
    const page = await browser.newPage({ viewport: { width: 1080, height: 640 } });
    const erros = [];
    page.on('pageerror', erro => erros.push(String(erro)));
    await page.addInitScript(() => {
      window.pcm = [];
      const comecar = AudioBufferSourceNode.prototype.start;
      AudioBufferSourceNode.prototype.start = function (...args) {
        window.pcm.push({ rate: this.buffer.sampleRate, sample: this.buffer.getChannelData(0)[0] });
        return comecar.apply(this, args);
      };
    });
    await page.goto(url);
    await page.getByRole('button', { name: 'Ativar som' }).click();
    await page.getByRole('button', { name: 'Configurações' }).click();
    await page.getByRole('button', { name: 'Gerar código' }).click();
    await page.waitForFunction(() => /^\d{3} \d{3}$/.test(document.querySelector('#pin').textContent));
    const pin = (await page.locator('#pin').textContent()).replace(' ', '');
    ({ key: chave } = await android('pair', { pin }));
    await page.getByText('Celular conectado', { exact: true }).waitFor();

    await page.getByRole('button', { name: 'Buscar', exact: true }).click();
    await page.getByPlaceholder('Nome da música').fill('Som sintético');
    const buscaEnviada = page.waitForResponse(r => r.url().endsWith('/sim/buscar'));
    await page.locator('#busca').getByRole('button', { name: 'Buscar' }).click();
    assert.equal((await buscaEnviada).status(), 200);
    const pedido = (await android('state')).request;
    const faixa = { id: 'testWA16001', title: 'Som sintético', artist: 'Teste local' };
    await android('results', { seq: pedido.seq, tracks: [faixa] });
    await page.locator('#resultados .faixa').click();
    await page.getByRole('button', { name: 'Tocando' }).waitFor();
    await page.waitForFunction(() => !document.querySelector('#tocando').hidden);
    const { request } = await android('state');
    assert.equal(request.track.id, faixa.id);
    await android('audio/begin', { ...faixa, rate: 8000, channels: 2 });

    const pcm = Buffer.alloc(48000);
    for (let i = 0; i < pcm.length; i += 4) {
      pcm.writeInt16LE(8000, i);
      pcm.writeInt16LE(4000, i + 2);
    }
    for (const offset of [0, 48000, 96000]) {
      await android('audio/chunk', pcm, { 'X-Track': faixa.id, 'X-Offset': String(offset) });
    }
    await page.getByRole('heading', { name: faixa.title }).waitFor();
    await page.waitForFunction(() => window.pcm.length >= 2);
    assert.deepEqual(await page.evaluate(() => window.pcm[0]), { rate: 8000, sample: 12000 / 65536 });
    await android('audio/end', { id: faixa.id, bytes: pcm.length * 3 });
    await android('results', { seq: request.seq });

    await page.getByRole('button', { name: 'Configurações' }).click();
    await page.getByRole('button', { name: 'Simular queda do Wi-Fi' }).click();
    await page.getByText('Celular indisponível', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Salvas', exact: true }).click();
    const amostrasAntes = await page.evaluate(() => window.pcm.length);
    await page.locator('#biblioteca .faixa').click();
    await page.getByRole('heading', { name: faixa.title }).waitFor();
    await page.waitForFunction(antes => window.pcm.length > antes, amostrasAntes);
    await page.getByRole('button', { name: 'Pausar', exact: true }).click();
    await page.getByRole('button', { name: 'Continuar', exact: true }).waitFor();
    assert.deepEqual(erros, []);
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    rmSync(pasta, { recursive: true, force: true });
  }
});
