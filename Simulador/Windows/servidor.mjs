import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Cartao, ErroCaixa, dadosFaixa, idValido, maxBloco, texto } from './cartao.mjs';

const raiz = fileURLToPath(new URL('.', import.meta.url));
const maxSequencia = 0x7fffffff;
const celularIndisponivel = 'Celular indisponível. Conecte o celular para continuar.';
const arquivos = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/estilo.css', ['estilo.css', 'text/css; charset=utf-8']],
  ['/caixa.js', ['caixa.js', 'text/javascript; charset=utf-8']],
]);

function ipPrivado(ip) {
  return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
}

function ipsDaRede() {
  let interfaces;
  try { interfaces = networkInterfaces(); }
  catch { return []; }
  return Object.entries(interfaces).flatMap(([nome, enderecos]) =>
    enderecos.filter(item => item.family === 'IPv4' && !item.internal && ipPrivado(item.address))
      .map(item => ({ nome, endereco: item.address })));
}

function compara(a, b) {
  return typeof b === 'string' && Buffer.byteLength(b) === a.length &&
    timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function inteiro(valor, limite = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(valor) && valor >= 0 && valor <= limite;
}

function numero(texto) {
  return typeof texto === 'string' && /^\d{1,10}$/.test(texto) ? Number(texto) : NaN;
}

function responder(res, status, corpo, tipo = 'application/json; charset=utf-8', fechar = false) {
  const dados = Buffer.isBuffer(corpo) ? corpo : Buffer.from(JSON.stringify(corpo));
  res.writeHead(status, {
    'Content-Type': tipo,
    'Content-Length': dados.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    ...(fechar ? { Connection: 'close' } : {}),
  });
  res.end(dados);
}

async function lerCorpo(req, limite) {
  const tamanho = numero(req.headers['content-length']);
  if (!inteiro(tamanho, limite) || !tamanho || req.headers['transfer-encoding']) {
    throw new ErroCaixa(400, 'Tamanho do pedido inválido.');
  }
  const partes = [];
  let lido = 0;
  for await (const parte of req) {
    lido += parte.length;
    if (lido > tamanho) throw new ErroCaixa(400, 'Tamanho do pedido inválido.');
    partes.push(parte);
  }
  if (lido !== tamanho) throw new ErroCaixa(400, 'Pedido incompleto.');
  return Buffer.concat(partes, lido);
}

async function lerJson(req, limite = 8192) {
  const corpo = await lerCorpo(req, limite);
  try {
    const valor = JSON.parse(corpo.toString('utf8'));
    if (valor && typeof valor === 'object' && !Array.isArray(valor)) return valor;
  } catch { /* Devolve o mesmo erro para JSON sintaticamente inválido. */ }
  throw new ErroCaixa(400, 'Corpo JSON inválido.');
}

export function criarSimulador({ pasta = join(raiz, 'dados'), agora = Date.now } = {}) {
  const cartao = new Cartao(pasta);
  const arquivoChave = join(pasta, 'pareamento.txt');
  const enderecos = ipsDaRede();
  let chave = '';
  try {
    const guardada = readFileSync(arquivoChave, 'ascii').trim();
    if (/^[0-9a-f]{32}$/.test(guardada)) chave = guardada;
  } catch (erro) { if (erro.code !== 'ENOENT') throw erro; }

  let pareamento = null;
  let ultimoCelular = -Infinity;
  let rede = true;
  let sequencia = randomInt(1, maxSequencia);
  let pedido = null;
  let prazoPedido = 0;
  let resultados = [];
  let aviso = '';
  let geracao = randomInt(1, maxSequencia);
  let tocando = null;
  let autoTocar = null;
  let volume = 55;

  const conectado = () => rede && agora() - ultimoCelular < 8000;

  function tocar(item) {
    tocando = { id: item.id, geracao: ++geracao, pausado: false, lido: 0 };
    aviso = '';
  }

  function parar() {
    tocando = null;
    autoTocar = null;
  }

  function expirar() {
    const envio = cartao.envio;
    if (envio && agora() - envio.atualizado >= 45000) {
      const reproduzindoEnvio = tocando?.id === envio.id;
      const temAudio = reproduzindoEnvio && !tocando.pausado && tocando.lido < envio.bytes;
      if (!temAudio) {
        if (reproduzindoEnvio) parar();
        cartao.descartarEnvio();
        autoTocar = null;
        if (pedido?.type === 'play') pedido = null;
        aviso = 'Envio incompleto. Envie a faixa novamente.';
      }
    }
    if (pedido && !cartao.envio && agora() > prazoPedido) {
      pedido = null;
      aviso = conectado() ? 'O celular demorou a responder.' : celularIndisponivel;
    }
  }

  function pedir(tipo, campos) {
    if (!conectado()) throw new ErroCaixa(503, celularIndisponivel);
    if (pedido || cartao.envio) throw new ErroCaixa(409, 'Aguarde o pedido atual.');
    sequencia = (sequencia % maxSequencia) + 1;
    pedido = { seq: sequencia, type: tipo, ...campos };
    prazoPedido = agora() + 120000;
  }

  function midiaAtual() {
    if (!tocando) return null;
    return cartao.salvas.get(tocando.id) ?? (cartao.envio?.id === tocando.id ? cartao.envio : null);
  }

  function estado() {
    const midia = midiaAtual();
    return {
      conectado: conectado(), rede, enderecos, volume, aviso,
      pin: pareamento && agora() < pareamento.vence && pareamento.tentativas < 5 ? pareamento.pin : null,
      resultados, salvas: [...cartao.salvas.values()],
      player: midia ? { ...midia, geracao: tocando.geracao, pausado: tocando.pausado,
        completa: midia !== cartao.envio } : null,
      recebendo: cartao.envio ? { title: cartao.envio.title, bytes: cartao.envio.bytes } : null,
    };
  }

  function painel(acao, dados) {
    switch (acao) {
      case 'parear':
        pareamento = { pin: String(randomInt(1000000)).padStart(6, '0'), vence: agora() + 120000, tentativas: 0 };
        break;
      case 'buscar': {
        const query = texto(dados.query, 100);
        if (!query) throw new ErroCaixa(400, 'Digite o nome da música.');
        pedir('search', { query });
        resultados = [];
        aviso = 'Buscando no celular...';
        break;
      }
      case 'tocar': {
        const salva = cartao.salvas.get(dados.id);
        if (salva) { tocar(salva); break; }
        const track = resultados.find(item => item.id === dados.id);
        if (!track) throw new ErroCaixa(404, 'Faixa não encontrada.');
        pedir('play', { track });
        aviso = 'Preparando o áudio no celular...';
        break;
      }
      case 'pausar':
        if (tocando) tocando.pausado = !tocando.pausado;
        break;
      case 'parar':
        parar();
        break;
      case 'volume':
        if (!inteiro(dados.valor, 100)) throw new ErroCaixa(400, 'Volume inválido.');
        volume = dados.valor;
        break;
      case 'rede':
        if (typeof dados.ativa !== 'boolean') throw new ErroCaixa(400, 'Estado de rede inválido.');
        rede = dados.ativa;
        if (!rede) ultimoCelular = -Infinity;
        break;
      case 'apagar':
        cartao.apagar(dados.id);
        if (tocando?.id === dados.id) parar();
        break;
      default:
        throw new ErroCaixa(404, 'Comando desconhecido.');
    }
    return estado();
  }

  function autorizar(req) {
    if (!chave || !compara(chave, req.headers['x-box-key'])) {
      throw new ErroCaixa(401, 'Pareie o celular com a caixa.');
    }
    ultimoCelular = agora();
  }

  async function api(req, rota) {
    if (req.method === 'POST' && rota === '/v1/pair') {
      const { pin } = await lerJson(req, 96);
      if (!pareamento || agora() >= pareamento.vence || pareamento.tentativas >= 5) {
        throw new ErroCaixa(403, 'Abra um novo código no simulador.');
      }
      pareamento.tentativas++;
      if (!compara(pareamento.pin, pin)) throw new ErroCaixa(403, 'Código incorreto ou expirado.');
      const novaChave = randomBytes(16).toString('hex');
      writeFileSync(arquivoChave + '.tmp', novaChave, { mode: 0o600 });
      renameSync(arquivoChave + '.tmp', arquivoChave);
      chave = novaChave;
      ultimoCelular = agora();
      pareamento = null;
      return { key: chave };
    }

    autorizar(req);
    if (req.method === 'GET' && rota === '/v1/state') {
      return { version: 1, sd: true, audio: true, notice: aviso, request: pedido };
    }
    if (req.method !== 'POST') throw new ErroCaixa(404, 'Rota desconhecida.');
    if (rota === '/v1/audio/chunk') {
      const id = req.headers['x-track'];
      const offset = numero(req.headers['x-offset']);
      if (!idValido(id) || !inteiro(offset)) throw new ErroCaixa(400, 'Bloco de áudio inválido.');
      const bloco = await lerCorpo(req, maxBloco);
      autorizar(req);
      const gravado = cartao.gravar(id, offset, bloco, agora());
      const envio = cartao.envio;
      if (autoTocar === id && gravado >= envio.rate * envio.channels * 2 * 3) {
        tocar(envio);
        autoTocar = null;
      }
      return { offset: gravado };
    }

    const dados = await lerJson(req);
    autorizar(req);
    switch (rota) {
      case '/v1/results':
        if (!inteiro(dados.seq, maxSequencia)) throw new ErroCaixa(400, 'Pedido inválido.');
        if (pedido?.seq === dados.seq) {
          const mensagem = texto(dados.error, 180);
          if (pedido.type === 'search') {
            resultados = Array.isArray(dados.tracks)
              ? dados.tracks.filter(item => idValido(item?.id)).slice(0, 10).map(dadosFaixa) : [];
            aviso = mensagem || (resultados.length ? '' : 'Nenhuma música encontrada.');
          } else if (mensagem) {
            aviso = mensagem;
            if (cartao.envio?.id === pedido.track.id) autoTocar = null;
          }
          pedido = null;
        }
        return { ok: true };
      case '/v1/play': {
        const { id } = dadosFaixa(dados);
        const salva = cartao.salvas.get(id);
        if (salva) tocar(salva);
        return { cached: Boolean(salva) };
      }
      case '/v1/audio/begin': {
        const faixa = dadosFaixa(dados);
        const salva = cartao.salvas.get(faixa.id);
        if (salva) {
          tocar(salva);
          return { cached: true };
        }
        const novo = !cartao.envio;
        cartao.iniciar(faixa, dados.rate, dados.channels, agora());
        if (novo) autoTocar = faixa.id;
        if (!tocando) aviso = 'Carregando áudio...';
        return { cached: false, offset: cartao.envio.bytes };
      }
      case '/v1/audio/end': {
        const { id } = dadosFaixa(dados);
        if (!inteiro(dados.bytes)) throw new ErroCaixa(400, 'Tamanho da faixa inválido.');
        const item = cartao.concluir(id, dados.bytes);
        if (autoTocar === id) {
          tocar(item);
          autoTocar = null;
        }
        aviso = 'Faixa salva no microSD virtual.';
        return { ok: true };
      }
      default:
        throw new ErroCaixa(404, 'Rota desconhecida.');
    }
  }

  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 12000 }, async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const rota = url.pathname;
      const endereco = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
      const loopback = endereco === '127.0.0.1' || endereco === '::1';
      if (rota.startsWith('/v1/')) {
        if ((!loopback && !ipPrivado(endereco)) || req.headers.origin) {
          throw new ErroCaixa(403, 'Acesso restrito ao app na rede local.');
        }
        if (!rede) { req.socket.destroy(); return; }
        expirar();
        responder(res, 200, await api(req, rota));
        return;
      }
      const porta = req.socket.localPort;
      const sufixo = porta === 80 ? '' : ':' + porta;
      const hosts = ['127.0.0.1', 'localhost'].map(host => host + sufixo);
      if (!loopback || !hosts.includes(req.headers.host)) throw new ErroCaixa(403, 'Abra o painel no próprio PC.');
      if (req.method === 'GET' && arquivos.has(rota)) {
        const [arquivo, tipo] = arquivos.get(rota);
        responder(res, 200, readFileSync(join(raiz, 'web', arquivo)), tipo);
      } else if (req.method === 'GET' && rota === '/sim/estado') {
        expirar();
        responder(res, 200, estado());
      } else if (req.method === 'GET' && rota === '/sim/pcm') {
        const item = midiaAtual();
        const offset = numero(url.searchParams.get('offset'));
        if (!item || numero(url.searchParams.get('geracao')) !== tocando.geracao ||
            !inteiro(offset) || offset % (item.channels * 2)) {
          throw new ErroCaixa(409, 'Reprodução alterada.');
        }
        const bloco = cartao.ler(item, offset, Math.floor(item.rate / 5) * item.channels * 2);
        tocando.lido = Math.max(tocando.lido, offset + bloco.length);
        responder(res, 200, bloco, 'application/octet-stream');
      } else if (req.method === 'POST' && rota.startsWith('/sim/')) {
        if (req.headers.origin !== 'http://' + req.headers.host) {
          throw new ErroCaixa(403, 'Ação restrita ao painel local.');
        }
        expirar();
        responder(res, 200, painel(rota.slice(5), await lerJson(req, 1024)));
      } else {
        throw new ErroCaixa(404, 'Rota desconhecida.');
      }
    } catch (erro) {
      if (!res.destroyed && !res.headersSent) {
        const status = erro instanceof ErroCaixa ? erro.status : erro.code === 'ENOSPC' ? 507 : 500;
        const mensagem = erro instanceof ErroCaixa ? erro.message : 'Verifique a pasta do microSD virtual.';
        responder(res, status, { error: mensagem }, undefined, true);
      }
    }
  });
  server.setTimeout(15000, socket => socket.destroy());
  return { server, enderecos };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { server, enderecos } = criarSimulador();
    server.on('error', erro => {
      if (erro.code === 'EADDRINUSE') console.error('A porta 80 está ocupada. Feche o programa que a usa e tente novamente.');
      else console.error('O simulador não conseguiu abrir a porta 80.', erro.message);
      process.exitCode = 1;
    });
    server.listen(80, '0.0.0.0', () => {
      console.log('LomaTunesBox no PC: http://127.0.0.1/');
      for (const { nome, endereco } of enderecos) console.log(`IP para o Android (${nome}): ${endereco}`);
      if (!enderecos.length) console.log('Confira o IPv4 da rede Wi-Fi pelo comando ipconfig.');
      console.log('Abra Configurações no painel para gerar o código. Ctrl+C encerra o simulador.');
    });
  } catch (erro) {
    console.error('Não foi possível preparar a pasta de dados.', erro.message);
    process.exitCode = 1;
  }
}
