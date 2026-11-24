const el = id => document.getElementById(id);
const abas = [...document.querySelectorAll('[data-aba]')];

let estado;
let revisao = 0;
let aplicada = 0;
let consultando = false;
let lendo = false;
let contexto;
let ganho;
let reproducao;
let erroLocal = '';
const fontes = new Set();
const listas = new Map();

function abrir(aba) {
  for (const botao of abas) {
    const ativa = botao.dataset.aba === aba;
    botao.setAttribute('aria-pressed', ativa);
    el(botao.dataset.aba).hidden = !ativa;
  }
}

function copiarTexto(id, valor) {
  if (el(id).textContent !== valor) el(id).textContent = valor;
}

function aviso() {
  copiarTexto('aviso', erroLocal || estado?.aviso ||
    (estado?.recebendo ? 'Recebendo ' + estado.recebendo.title + '…' : ''));
}

function pararFontes() {
  for (const fonte of fontes) fonte.stop();
  fontes.clear();
}

function sincronizarAudio() {
  if (!contexto) return;
  const pausado = estado?.player?.pausado && !el('cores').open;
  if (pausado && contexto.state === 'running') {
    contexto.suspend().catch(() => {});
  } else if (!pausado && contexto.state === 'suspended') {
    contexto.resume().catch(() => {});
  }
}

function aplicar(novoEstado, numero) {
  if (numero < aplicada) return;
  aplicada = numero;
  estado = novoEstado;
  if (estado.player?.geracao !== reproducao?.geracao) {
    pararFontes();
    reproducao = estado.player ? { geracao: estado.player.geracao, offset: 0, fim: 0 } : null;
  }
  const { player } = estado;
  copiarTexto('conexao', estado.conectado ? 'Celular conectado' : 'Celular indisponível');
  el('conexao').classList.toggle('online', estado.conectado);
  copiarTexto('titulo', player?.title || 'Escolha uma música');
  copiarTexto('artista', player?.artist || '');
  copiarTexto('origem', player ? (player.completa ? 'MicroSD virtual' : 'Recebendo áudio do celular') : 'Escolha uma faixa no celular ou na caixa');
  copiarTexto('pin', estado.pin ? estado.pin.slice(0, 3) + ' ' + estado.pin.slice(3) : '—— ——');
  copiarTexto('rede', estado.rede ? 'Simular queda do Wi-Fi' : 'Restaurar conexão');
  copiarTexto('pausar', player?.pausado ? 'Continuar' : 'Pausar');
  el('pausar').disabled = el('parar').disabled = !player;
  if (document.activeElement !== el('volume')) el('volume').value = estado.volume;
  copiarTexto('nivel', el('volume').value + '%');
  if (ganho && document.activeElement !== el('volume')) ganho.gain.value = estado.volume / 100;
  copiarTexto('total-salvas', estado.salvas.length
    ? estado.salvas.length + (estado.salvas.length === 1 ? ' faixa salva' : ' faixas salvas')
    : 'Nenhuma faixa salva.');
  renderizarLista('resultados', estado.resultados);
  renderizarLista('biblioteca', estado.salvas, true);

  const chaveIps = JSON.stringify(estado.enderecos);
  if (listas.get('enderecos') !== chaveIps) {
    listas.set('enderecos', chaveIps);
    const ips = estado.enderecos.map(item => item.nome + ' · ' + item.endereco);
    el('enderecos').replaceChildren(...(ips.length ? ips : ['Conecte o PC à rede privada e reinicie.']).map(valor => {
      const linha = document.createElement('li');
      linha.textContent = valor;
      return linha;
    }));
  }
  sincronizarAudio();
  atualizarTempo();
  aviso();
}

function renderizarLista(id, itens, biblioteca = false) {
  const chave = JSON.stringify(itens);
  if (listas.get(id) === chave) return;
  listas.set(id, chave);
  el(id).replaceChildren(...itens.map(item => {
    const li = document.createElement('li');
    const ouvir = document.createElement('button');
    ouvir.className = 'faixa';
    ouvir.type = 'button';
    const titulo = document.createElement('strong');
    titulo.textContent = item.title;
    const artista = document.createElement('span');
    artista.textContent = item.artist;
    ouvir.append(titulo, artista);
    ouvir.addEventListener('click', async () => {
      if (await acao('tocar', { id: item.id })) abrir('tocando');
    });
    li.append(ouvir);
    if (biblioteca) {
      const apagar = document.createElement('button');
      apagar.className = 'apagar';
      apagar.type = 'button';
      apagar.textContent = 'Apagar';
      apagar.setAttribute('aria-label', 'Apagar ' + item.title);
      apagar.addEventListener('click', () => {
        if (confirm('Apagar do microSD virtual a faixa “' + item.title + '”?')) {
          void acao('apagar', { id: item.id });
        }
      });
      li.append(apagar);
    }
    return li;
  }));
}

async function acao(comando, dados = {}) {
  const numero = ++revisao;
  try {
    const resposta = await fetch('/sim/' + comando, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(dados),
    });
    const json = await resposta.json();
    if (!resposta.ok) throw new Error(json.error);
    erroLocal = '';
    aplicar(json, numero);
    return true;
  } catch (erro) {
    erroLocal = erro.message;
    aviso();
    return false;
  }
}

async function consultar() {
  if (consultando) return;
  consultando = true;
  const numero = ++revisao;
  try {
    const resposta = await fetch('/sim/estado', { cache: 'no-store' });
    if (!resposta.ok) throw new Error('Painel indisponível.');
    aplicar(await resposta.json(), numero);
  } catch {
    if (numero >= aplicada) copiarTexto('aviso', 'Reabra o simulador no Windows.');
  } finally {
    consultando = false;
  }
}

async function iniciarSom() {
  if (!contexto) {
    contexto = new AudioContext();
    ganho = contexto.createGain();
    ganho.gain.value = (estado?.volume ?? 55) / 100;
    ganho.connect(contexto.destination);
  }
  await contexto.resume();
  el('ativar-som').hidden = true;
  sincronizarAudio();
}

function atualizarTempo() {
  const item = estado?.player;
  const quadro = item ? item.rate * item.channels * 2 : 1;
  const fila = reproducao && contexto ? Math.max(0, reproducao.fim - contexto.currentTime) : 0;
  const segundos = Math.max(0, (reproducao?.offset ?? 0) / quadro - fila);
  const inteiro = Math.floor(segundos);
  copiarTexto('tempo', Math.floor(inteiro / 60) + ':' + String(inteiro % 60).padStart(2, '0'));
  const trilho = el('progresso');
  trilho.max = item?.bytes || 1;
  trilho.value = Math.min(trilho.max, segundos * quadro);
}

async function reproduzir() {
  atualizarTempo();
  const item = estado?.player;
  const atual = reproducao;
  if (lendo || !item || !atual || item.pausado || contexto?.state !== 'running' ||
      atual.offset >= item.bytes || atual.fim - contexto.currentTime >= 0.45) return;

  lendo = true;
  try {
    const resposta = await fetch('/sim/pcm?geracao=' + atual.geracao + '&offset=' + atual.offset);
    if (!resposta.ok) return;
    const dados = await resposta.arrayBuffer();
    if (!dados.byteLength || reproducao !== atual || estado.player?.pausado) return;
    const amostras = new DataView(dados);
    const quadros = amostras.byteLength / (item.channels * 2);
    const buffer = contexto.createBuffer(1, quadros, item.rate);
    const mono = buffer.getChannelData(0);
    for (let i = 0; i < quadros; i++) {
      const pos = i * item.channels * 2;
      const esquerda = amostras.getInt16(pos, true);
      const direita = item.channels === 2 ? amostras.getInt16(pos + 2, true) : esquerda;
      mono[i] = (esquerda + direita) / 65536;
    }
    const fonte = contexto.createBufferSource();
    fonte.buffer = buffer;
    fonte.connect(ganho);
    fontes.add(fonte);
    fonte.onended = () => { fontes.delete(fonte); fonte.disconnect(); };
    const inicio = Math.max(atual.fim, contexto.currentTime + 0.025);
    fonte.start(inicio);
    atual.fim = inicio + buffer.duration;
    atual.offset += dados.byteLength;
  } catch {
    // Uma nova consulta tenta o mesmo trecho se houver uma falha transitória.
  } finally {
    lendo = false;
  }
}

for (const aba of abas) aba.addEventListener('click', () => abrir(aba.dataset.aba));
el('busca').addEventListener('submit', evento => {
  evento.preventDefault();
  void acao('buscar', { query: el('consulta').value });
});
el('parear').addEventListener('click', () => void acao('parear'));
el('pausar').addEventListener('click', () => void acao('pausar'));
el('parar').addEventListener('click', () => void acao('parar'));
el('rede').addEventListener('click', () => void acao('rede', { ativa: !estado?.rede }));
el('volume').addEventListener('input', evento => {
  const valor = Number(evento.target.value);
  copiarTexto('nivel', valor + '%');
  if (ganho) ganho.gain.value = valor / 100;
});
el('volume').addEventListener('change', evento => void acao('volume', { valor: Number(evento.target.value) }));
el('ativar-som').addEventListener('click', () => {
  iniciarSom().catch(() => { erroLocal = 'Não foi possível liberar o som do navegador.'; aviso(); });
});
el('teste').addEventListener('click', async () => {
  el('cores').showModal();
  if (estado?.player) return;
  try {
    await iniciarSom();
    const tom = contexto.createOscillator();
    const nivel = contexto.createGain();
    tom.frequency.value = 400;
    nivel.gain.value = 0.06;
    tom.connect(nivel).connect(ganho);
    tom.start();
    tom.stop(contexto.currentTime + 0.55);
    tom.onended = () => { tom.disconnect(); nivel.disconnect(); };
  } catch {
    erroLocal = 'Não foi possível tocar o som de teste.';
    aviso();
  }
});
el('fechar-teste').addEventListener('click', () => el('cores').close());
el('cores').addEventListener('close', sincronizarAudio);

void consultar();
setInterval(consultar, 500);
setInterval(reproduzir, 80);
