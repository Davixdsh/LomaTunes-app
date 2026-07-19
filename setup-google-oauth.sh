#!/bin/bash

# ==========================================================
# LomaTunes - Configuração inicial do Google OAuth
# Mini servidor local para capturar o callback OAuth
# ==========================================================

set -e

echo "=========================================="
echo "     LomaTunes Google OAuth Setup"
echo "=========================================="

# ==========================================================
# CARREGA .ENV
# ==========================================================

if [ -f ".env" ]; then
    set -a
    source .env
    set +a
fi

# ==========================================================
# VERIFICA DEPENDÊNCIAS
# ==========================================================

for COMMAND in curl jq python3; do
    if ! command -v "$COMMAND" >/dev/null 2>&1; then
        echo ""
        echo "❌ $COMMAND não está instalado."

        if [ "$COMMAND" = "jq" ]; then
            echo "Instale com:"
            echo "sudo apt update && sudo apt install jq -y"
        fi

        if [ "$COMMAND" = "python3" ]; then
            echo "Instale com:"
            echo "sudo apt update && sudo apt install python3 -y"
        fi

        exit 1
    fi
done

# ==========================================================
# CONFIGURAÇÕES
# ==========================================================

TOKEN_FILE=".google-token.json"

PORT=8080

REDIRECT_URI="http://localhost:$PORT/callback"

SCOPE="https://www.googleapis.com/auth/drive"

# ==========================================================
# VERIFICA CLIENT ID
# ==========================================================

if [ -z "$GOOGLE_CLIENT_ID" ]; then
    echo ""
    echo "❌ GOOGLE_CLIENT_ID não configurado."
    exit 1
fi

if [ -z "$GOOGLE_CLIENT_SECRET" ]; then
    echo ""
    echo "❌ GOOGLE_CLIENT_SECRET não configurado."
    exit 1
fi

# ==========================================================
# GERA URL DE AUTORIZAÇÃO
# ==========================================================

AUTH_URL="https://accounts.google.com/o/oauth2/v2/auth?client_id=${GOOGLE_CLIENT_ID}&redirect_uri=${REDIRECT_URI}&response_type=code&scope=${SCOPE}&access_type=offline&prompt=consent"

# ==========================================================
# CRIA MINI SERVIDOR PYTHON
# ==========================================================

CALLBACK_FILE=$(mktemp)

cat > "$CALLBACK_FILE" <<'PYTHON'
import http.server
import urllib.parse
import sys

PORT = int(sys.argv[1])
OUTPUT_FILE = sys.argv[2]

class OAuthHandler(http.server.BaseHTTPRequestHandler):

    def do_GET(self):

        parsed_url = urllib.parse.urlparse(self.path)

        if parsed_url.path != "/callback":
            self.send_response(404)
            self.end_headers()
            return

        query = urllib.parse.parse_qs(parsed_url.query)

        if "error" in query:

            error = query["error"][0]

            with open(OUTPUT_FILE, "w") as file:
                file.write("ERROR:" + error)

            html = """
            <!DOCTYPE html>
            <html>
            <head>
                <meta charset="UTF-8">
                <title>Erro</title>
            </head>
            <body>
                <h1>❌ Autorização cancelada</h1>
                <p>Você pode fechar esta janela.</p>
            </body>
            </html>
            """

            self.send_response(400)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            self.wfile.write(html.encode("utf-8"))

            return

        if "code" not in query:

            self.send_response(400)
            self.end_headers()
            return

        code = query["code"][0]

        with open(OUTPUT_FILE, "w") as file:
            file.write(code)

        html = """
        <!DOCTYPE html>
        <html>
        <head>
            <meta charset="UTF-8">
            <title>LomaTunes</title>
        </head>
        <body>
            <h1>✅ Autorização concluída!</h1>
            <p>Você pode fechar esta janela.</p>
        </body>
        </html>
        """

        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.end_headers()
        self.wfile.write(html.encode("utf-8"))

        # Encerra o servidor após capturar o código
        import threading
        threading.Thread(
            target=self.server.shutdown
        ).start()

    def log_message(self, format, *args):
        return


server = http.server.HTTPServer(
    ("127.0.0.1", PORT),
    OAuthHandler
)

server.serve_forever()
PYTHON

# ==========================================================
# INICIA MINI SERVIDOR
# ==========================================================

echo ""
echo "🚀 Iniciando mini servidor OAuth..."
echo "📡 Porta: $PORT"
echo "🔗 Callback: $REDIRECT_URI"

python3 "$CALLBACK_FILE" "$PORT" "$CALLBACK_FILE.code" &

SERVER_PID=$!

# ==========================================================
# AGUARDA SERVIDOR INICIAR
# ==========================================================

sleep 2

# ==========================================================
# ABRE NAVEGADOR AUTOMATICAMENTE
# ==========================================================

echo ""
echo "🌐 Abrindo navegador para autorização..."

if command -v xdg-open >/dev/null 2>&1; then

    xdg-open "$AUTH_URL" >/dev/null 2>&1 &

elif command -v open >/dev/null 2>&1; then

    open "$AUTH_URL" >/dev/null 2>&1 &

else

    echo ""
    echo "⚠️ Não foi possível abrir o navegador automaticamente."
    echo ""
    echo "Abra manualmente:"
    echo "$AUTH_URL"

fi

echo ""
echo "⏳ Aguardando autorização no navegador..."

# ==========================================================
# AGUARDA CALLBACK
# ==========================================================

while [ ! -f "$CALLBACK_FILE.code" ]; do

    if ! kill -0 "$SERVER_PID" 2>/dev/null; then
        break
    fi

    sleep 1

done

# ==========================================================
# FINALIZA SERVIDOR
# ==========================================================

kill "$SERVER_PID" 2>/dev/null || true

wait "$SERVER_PID" 2>/dev/null || true

# ==========================================================
# VERIFICA CÓDIGO
# ==========================================================

if [ ! -f "$CALLBACK_FILE.code" ]; then

    echo ""
    echo "❌ Não foi possível obter o authorization code."

    rm -f "$CALLBACK_FILE"
    exit 1

fi

AUTHORIZATION_CODE=$(cat "$CALLBACK_FILE.code")

if [[ "$AUTHORIZATION_CODE" == ERROR:* ]]; then

    echo ""
    echo "❌ Autorização cancelada:"
    echo "${AUTHORIZATION_CODE#ERROR:}"

    rm -f "$CALLBACK_FILE" "$CALLBACK_FILE.code"
    exit 1

fi

# ==========================================================
# TROCA CODE POR TOKENS
# ==========================================================

echo ""
echo "🔐 Obtendo tokens do Google..."

TOKEN_RESPONSE=$(curl -sS \
    -X POST \
    "https://oauth2.googleapis.com/token" \
    -H "Content-Type: application/x-www-form-urlencoded" \
    --data-urlencode "code=$AUTHORIZATION_CODE" \
    --data-urlencode "client_id=$GOOGLE_CLIENT_ID" \
    --data-urlencode "client_secret=$GOOGLE_CLIENT_SECRET" \
    --data-urlencode "redirect_uri=$REDIRECT_URI" \
    --data-urlencode "grant_type=authorization_code")

# ==========================================================
# VERIFICA ERRO
# ==========================================================

ERROR_MESSAGE=$(echo "$TOKEN_RESPONSE" | jq -r '.error_description // .error // empty')

if [ -n "$ERROR_MESSAGE" ]; then

    echo ""
    echo "❌ Erro ao obter tokens:"
    echo "$ERROR_MESSAGE"

    rm -f "$CALLBACK_FILE" "$CALLBACK_FILE.code"

    exit 1

fi

# ==========================================================
# OBTÉM REFRESH TOKEN
# ==========================================================

GOOGLE_REFRESH_TOKEN=$(echo "$TOKEN_RESPONSE" | jq -r '.refresh_token // empty')

if [ -z "$GOOGLE_REFRESH_TOKEN" ]; then

    echo ""
    echo "❌ Refresh Token não foi recebido."
    echo ""
    echo "Resposta:"
    echo "$TOKEN_RESPONSE"

    rm -f "$CALLBACK_FILE" "$CALLBACK_FILE.code"

    exit 1

fi

# ==========================================================
# SALVA TOKEN
# ==========================================================

cat > "$TOKEN_FILE" <<EOF
{
    "refresh_token": "$GOOGLE_REFRESH_TOKEN"
}
EOF

chmod 600 "$TOKEN_FILE"

# ==========================================================
# LIMPA ARQUIVOS TEMPORÁRIOS
# ==========================================================

rm -f "$CALLBACK_FILE"
rm -f "$CALLBACK_FILE.code"

# ==========================================================
# FINAL
# ==========================================================

echo ""
echo "=========================================="
echo "✅ GOOGLE OAUTH CONFIGURADO!"
echo "=========================================="
echo ""
echo "📁 Refresh Token salvo em:"
echo "$TOKEN_FILE"
echo ""
echo "🔒 Arquivo protegido com chmod 600."
echo ""
echo "Agora você pode executar:"
echo ""
echo "./build-and-send.sh"
echo ""
