import {
  closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, readdirSync,
  renameSync, rmSync, statSync, writeFileSync, writeSync,
} from 'node:fs';
import { join } from 'node:path';

export const maxBloco = 64 * 1024;
const maxFaixa = 128 * 1024 * 1024;
const maxFaixas = 120;
const cabecalho = 44;
const taxas = new Set([8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000]);
export const idValido = id => typeof id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(id);

export class ErroCaixa extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function texto(valor, max = 150) {
  if (typeof valor !== 'string') return '';
  const semControles = valor.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  let bytes = 0;
  let limpo = '';
  for (const letra of semControles) {
    bytes += Buffer.byteLength(letra);
    if (bytes > max) break;
    limpo += letra;
  }
  return limpo;
}

export function dadosFaixa(valor) {
  if (!idValido(valor?.id)) throw new ErroCaixa(400, 'Faixa inválida.');
  return { id: valor.id, title: texto(valor.title) || valor.id, artist: texto(valor.artist) };
}

function wav(rate, channels, bytes) {
  const buffer = Buffer.alloc(cabecalho);
  buffer.write('RIFF');
  buffer.writeUInt32LE(36 + bytes, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(rate, 24);
  buffer.writeUInt32LE(rate * channels * 2, 28);
  buffer.writeUInt16LE(channels * 2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(bytes, 40);
  return buffer;
}

function escrever(arquivo, dados, posicao, sincronizar = false) {
  const fd = openSync(arquivo, 'r+');
  try {
    let enviados = 0;
    while (enviados < dados.length) {
      const quantidade = writeSync(fd, dados, enviados, dados.length - enviados, posicao + enviados);
      if (!quantidade) throw new ErroCaixa(507, 'Não foi possível gravar no cartão virtual.');
      enviados += quantidade;
    }
    if (sincronizar) fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export class Cartao {
  salvas = new Map();
  envio = null;

  constructor(pasta) {
    this.pasta = pasta;
    mkdirSync(pasta, { recursive: true });
    for (const arquivo of readdirSync(pasta, { withFileTypes: true })) {
      if (!arquivo.isFile() || !/^[0-9a-f]{22}\.(tmp|wav)$/.test(arquivo.name)) continue;
      const id = Buffer.from(arquivo.name.slice(0, 22), 'hex').toString('utf8');
      if (!idValido(id)) continue;
      if (arquivo.name.endsWith('.tmp')) rmSync(this.nome(id, '.tmp'));
      else if (this.salvas.size < maxFaixas) this.indexar(id);
    }
  }

  nome(id, extensao) {
    // O FAT do ESP e o Windows comparam nomes sem diferenciar maiúsculas.
    return join(this.pasta, Buffer.from(id).toString('hex') + extensao);
  }

  indexar(id) {
    const arquivo = this.nome(id, '.wav');
    const header = Buffer.alloc(cabecalho);
    const fd = openSync(arquivo, 'r');
    let lido;
    try { lido = readSync(fd, header, 0, header.length, 0); }
    finally { closeSync(fd); }
    if (lido !== cabecalho) return;
    const rate = header.readUInt32LE(24);
    const channels = header.readUInt16LE(22);
    const bytes = header.readUInt32LE(40);
    if (!taxas.has(rate) || ![1, 2].includes(channels) || !bytes ||
        bytes > maxFaixa || bytes % (channels * 2) ||
        statSync(arquivo).size !== cabecalho + bytes ||
        !header.equals(wav(rate, channels, bytes))) return;
    let title, artist;
    try { [title, artist] = readFileSync(this.nome(id, '.txt'), 'utf8').split(/\r?\n/); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    this.salvas.set(id, { ...dadosFaixa({ id, title, artist }), rate, channels, bytes });
  }

  iniciar(faixa, rate, channels, agora) {
    if (!taxas.has(rate) || ![1, 2].includes(channels)) throw new ErroCaixa(400, 'Formato PCM inválido.');
    if (this.envio) {
      const mesmo = this.envio.id === faixa.id && this.envio.rate === rate && this.envio.channels === channels;
      if (!mesmo) throw new ErroCaixa(409, 'Outro envio está aberto.');
      this.envio.atualizado = agora;
      return;
    }
    if (this.salvas.size >= maxFaixas) throw new ErroCaixa(507, 'A biblioteca atingiu o limite de faixas.');
    writeFileSync(this.nome(faixa.id, '.tmp'), wav(rate, channels, 0));
    this.envio = { ...faixa, rate, channels, bytes: 0, atualizado: agora };
  }

  gravar(id, offset, dados, agora) {
    const item = this.envio;
    if (!item || item.id !== id) throw new ErroCaixa(404, 'Envio não encontrado.');
    const quadro = item.channels * 2;
    const fim = offset + dados.length;
    if (!dados.length || dados.length > maxBloco || offset % quadro || dados.length % quadro) {
      throw new ErroCaixa(400, 'Bloco PCM inválido.');
    }
    if (fim > maxFaixa) throw new ErroCaixa(507, 'Limite de 128 MiB por faixa.');
    if (offset > item.bytes || (offset < item.bytes && fim > item.bytes)) {
      throw new ErroCaixa(409, 'O deslocamento não confere.');
    }
    if (offset === item.bytes) {
      escrever(this.nome(id, '.tmp'), dados, cabecalho + offset);
      item.bytes = fim;
    }
    item.atualizado = agora;
    return item.bytes;
  }

  concluir(id, bytes) {
    const salva = this.salvas.get(id);
    if (salva) {
      if (salva.bytes !== bytes) throw new ErroCaixa(409, 'O tamanho da faixa salva não confere.');
      return salva;
    }
    const item = this.envio;
    if (!item || item.id !== id) throw new ErroCaixa(404, 'Envio não encontrado.');
    if (!bytes || item.bytes !== bytes) throw new ErroCaixa(409, 'Áudio incompleto.');
    const temp = this.nome(id, '.tmp');
    escrever(temp, wav(item.rate, item.channels, bytes), 0, true);
    writeFileSync(this.nome(id, '.txt'), item.title + '\n' + item.artist + '\n');
    renameSync(temp, this.nome(id, '.wav'));
    const { atualizado, ...finalizada } = item;
    this.salvas.set(id, finalizada);
    this.envio = null;
    return finalizada;
  }

  ler(item, offset, limite) {
    const qtd = Math.min(limite, Math.max(0, item.bytes - offset));
    if (!qtd) return Buffer.alloc(0);
    const arquivo = this.nome(item.id, item === this.envio ? '.tmp' : '.wav');
    const fd = openSync(arquivo, 'r');
    try {
      const buffer = Buffer.alloc(qtd);
      const n = readSync(fd, buffer, 0, buffer.length, cabecalho + offset);
      return buffer.subarray(0, n - n % (item.channels * 2));
    } finally { closeSync(fd); }
  }

  descartarEnvio() {
    rmSync(this.nome(this.envio.id, '.tmp'), { force: true });
    this.envio = null;
  }

  apagar(id) {
    if (!this.salvas.has(id)) throw new ErroCaixa(404, 'Faixa não encontrada.');
    rmSync(this.nome(id, '.wav'));
    this.salvas.delete(id);
    rmSync(this.nome(id, '.txt'), { force: true });
  }
}
