# LomaTunes Web

Player de música web com backend Node.js + Lavalink.

## Arquivos

| Arquivo | Função |
|---------|--------|
| `index.html` | Interface do player |
| `style.css` | Estilos e tema escuro |
| `app.js` | Lógica do frontend (busca, fila, controles) |
| `index.js` | Backend Node.js (Express, magmastream, proxy de streams) |
| `package.json` | Dependências |

## Instalar

```bash
npm install
```

## Configurar

Crie `.env`:

```env
LAVALINK_HOST=localhost
LAVALINK_PORT=2333
LAVALINK_PASSWORD=senha123
LAVALINK_SECURE=false
PORT=3000
```

Se o Lavalink estiver em **servidor remoto**:

```env
LAVALINK_HOST=123.45.67.89
LAVALINK_PORT=2333
LAVALINK_PASSWORD=SUA_SENHA_FORTE
LAVALINK_SECURE=false
PORT=3000
```

## Rodar

```bash
npm start
```

Acesse: `http://localhost:3000`

## Endpoints da API

| Rota | Descrição |
|------|-----------|
| `GET /api/health` | Status do sistema |
| `GET /api/search?q=...` | Buscar música no YouTube |
| `GET /api/stream?url=...` | Proxy de stream de áudio |
| `GET /api/track?encoded=...` | Info de track decodificada |
