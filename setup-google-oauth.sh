#!/bin/bash

# ==========================================================
# LomaTunes - Google OAuth Setup
# Mini servidor local para capturar o callback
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

CALLBACK_FILE="/tmp/lom atunes-oauth-code.txt"

# Remove espaço acidental do caminho
CALLBACK_FILE="/tmp/lomatunes-oauth-code.txt"

rm -f "$CALLBACK_FILE"

# ==========================================================
# VERIFICA CREDENCIAIS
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
# CRIA MINI SERVIDOR
# ==========================================================

cat > /tmp/lomatunes-oauth-server.py <<'PYTHON'
import http.server
import urllib.parse
import sys
import os
import threading

PORT = int(sys.argv[1])
CALLBACK_FILE = sys.argv[2]

class OAuthHandler(http.server.BaseHTTPRequestHandler):

    def send_html(self, status_code, html):

        body = html.encode("utf-8")

        self.send_response(status_code)

        self.send_header(
            "Content-Type",
            "text/html; charset=utf-8"
        )

        self.send_header(
            "Content-Length",
            str(len(body))
        )

        self.send_header(
            "Cache-Control",
            "no-cache, no-store, must-revalidate"
        )

        self.send_header(
            "Connection",
            "close"
        )

        self.end_headers()

        self.wfile.write(body)
        self.wfile.flush()

    def do_GET(self):

        parsed_url = urllib.parse.urlparse(self.path)

        if parsed_url.path != "/callback":

            self.send_html(
                404,
                """
                <!DOCTYPE html>
                <html>
                <head>
                    <meta charset="UTF-8">
                    <title>Erro</title>
                </head>
                <body>
                    <h1>❌ Página não encontrada</h1>
                </body>
                </html>
                """
            )

            return

        query = urllib.parse.parse_qs(
            parsed_url.query
        )

        # ==================================================
        # ERRO DO GOOGLE
        # ==================================================

        if "error" in query:

            error = query["error"][0]

            with open(CALLBACK_FILE, "w") as file:
                file.write("ERROR:" + error)

            self.send_html(
                400,
                f"""
                <!DOCTYPE html>
                <html>
                <head>
                    <meta charset="UTF-8">
                    <title>LomaTunes</title>
                </head>
                <body>
                    <h1>❌ Autorização cancelada</h1>
                    <p>{error}</p>
                    <p>Você pode fechar esta janela.</p>
                </body>
                </html>
                """
            )

            threading.Thread(
                target=self.server.shutdown
            ).start()

            return

        # ==================================================
        # CAPTURA CODE
        # ==================================================

        if "code" not in query:

            self.send_html(
                400,
                """
                <!DOCTYPE html>
                <html>
                <head>
                    <meta charset="UTF-8">
                    <title>LomaTunes</title>
                </head>
                <body>
                    <h1>❌ Código OAuth não encontrado</h1>
                </body>
                </html>
                """
            )

            return

        code = query["code"][0]

        with open(CALLBACK_FILE, "w") as file:
            file.write(code)

        # ==================================================
        # PÁGINA DE SUCESSO
        # ==================================================

        self.send_html(
            200,
            """
            <!DOCTYPE html>
            <html>
            <head>
                <meta charset="UTF-8">
                <title>LomaTunes - Autorização concluída</title>
                <style>
                    body {
                        font-family: Arial, sans-serif;
                        text-align: center;
                        padding-top: 80px;
                    }

                    h1 {
                        font-size: 32px;
                    }

                    p {
                        font-size: 18px;
                    }
                </style>
            </head>
            <body>

                <h1>✅ Autorização concluída!</h1>

                <p>
                    O LomaTunes foi autorizado com sucesso.
                </p>

                <p>
                    Você pode fechar esta janela.
                </p>

            </body>
            </html>
            """
        )

        # Encerra o servidor após responder
        threading.Thread(
            target=self.server.shutdown
        ).start()

    def log_message(self, format, *args):
        return


server = http.server.HTTPServer(
    ("0.0.0.0", PORT),
    OAuthHandler
)

print(f"Servidor OAuth iniciado na porta {PORT}")

server.serve_forever()
PYTHON

# ==========================================================
# GERA URL DE AUTORIZAÇÃO
# ==========================================================

AUTH_URL="https://accounts.google.com/o/oauth2/v2/auth?client_id=${GOOGLE_CLIENT_ID}&redirect_uri=${REDIRECT_URI}&response_type=code&scope=${SCOPE}&access_type=offline&prompt=consent"

# ==========================================================
# INICIA SERVIDOR
# ==========================================================

echo ""
echo "🚀 Iniciando mini servidor OAuth..."

python3 \
    /tmp/lomatunes-oauth-server.py \
    "$PORT" \
    "$CALLBACK_FILE" &

SERVER_PID=$!

sleep 2

# ==========================================================
# ABRE NAVEGADOR
# ==========================================================

echo ""
echo "🌐 Abrindo página de autorização..."

if command -v xdg-open >/dev/null 2>&1; then

    xdg-open "$AUTH_URL" >/dev/null 2>&1 &

elif command -v open >/dev/null 2>&1; then

    open "$AUTH_URL" >/dev/null 2>&1 &

else

    echo ""
    echo "⚠️ Abra manualmente:"
    echo ""
    echo "$AUTH_URL"

fi

echo ""
echo "⏳ Aguardando autorização..."
echo ""

# ==========================================================
# AGUARDA CALLBACK
# ==========================================================

while [ ! -f "$CALLBACK_FILE" ]; do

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
# VERIFICA CALLBACK
# ==========================================================

if [ ! -f "$CALLBACK_FILE" ]; then

    echo ""
    echo "❌ Nenhum callback foi recebido."
    exit 1

fi

AUTHORIZATION_CODE=$(cat "$CALLBACK_FILE")

rm -f "$CALLBACK_FILE"

if [[ "$AUTHORIZATION_CODE" == ERROR:* ]]; then

    echo ""
    echo "❌ Autorização cancelada:"
    echo "${AUTHORIZATION_CODE#ERROR:}"

    exit 1

fi

# ==========================================================
# TROCA CODE POR TOKEN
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
echo "Agora execute:"
echo "./build-and-send.sh"
