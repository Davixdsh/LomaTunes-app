# LomaTunes Web — Frontend

Interface web do LomaTunes com página inicial e player.

## Arquivos

| Arquivo | Função |
|---------|--------|
| `index.html` | **Página inicial** — saudação, "Most Played", "Meu Mix" |
| `player-music.html` | **Player** — busca, fila, controles de áudio |
| `home.js` | Lógica da página inicial (Firebase, saudação, cards) |
| `player.js` | Lógica do player (busca, fila, stream, report de plays) |
| `style.css` | Estilos compartilhados (tema escuro) |
| `vercel.json` | Configuração da Vercel |

## Páginas

### `/` (index.html)
- Saudação horária (Boa madrugada / Bom dia / Boa tarde / Boa noite)
- **Suas mais tocadas** — músicas com mais de 3 plays (do Firebase)
- **Meu Mix** — artistas aleatórios que você já ouviu
- Busca rápida que redireciona para o Player

### `/player-music.html` (player-music.html)
- Busca completa com resultados do YouTube
- Player com play, pause, próxima, anterior, fila, volume
- Reporta plays automaticamente para o Firebase

## Configurar o backend

Edite `home.js` e `player.js`, altere a linha:

```javascript
const API_BASE = 'https://SEU-BACKEND-AQUI.com';
```

Coloque o URL do seu backend (Railway, VPS, etc.).

## Deploy na Vercel

```bash
git init
git add .
git commit -m "LomaTunes frontend"
git branch -M main
git remote add origin https://github.com/SEU_USER/loma-tunes-web.git
git push -u origin main
```

Acesse https://vercel.com/new e importe o repositório. **Framework Preset:** `Other`.

## Observação

Cada usuário recebe um ID único salvo no `localStorage`. O backend usa esse ID para salvar estatísticas no Firebase (`users/{userId}/Most played songs`).
