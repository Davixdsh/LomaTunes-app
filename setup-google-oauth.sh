#!/bin/bash

# ==========================================================
# LomaTunes - Google OAuth Setup
# ==========================================================

set -e

PORT=8080

CODE_FILE="/tmp/lomatunes-oauth-code.txt"

AUTH_URL_FILE="/tmp/lomatunes-oauth-url.txt"

SERVER_FILE="/tmp/lomatunes-oauth-server.py"

TOKEN_FILE=".google-token.json"

# ==========================================================
# CARREGA .ENV
# ==========================================================

if [ -f ".env" ]; then
    set -a
    source .env
    set +a
fi

# ==========================================================
# VERIFICA VARIÁVEIS
# ==========================================================

if [ -z "$GOOGLE_CLIENT_ID" ]; then
    echo "❌ GOOGLE_CLIENT_ID não configurado."
    exit 1
fi

if [ -z "$GOOGLE_CLIENT_SECRET" ]; then
    echo "❌ GOOGLE_CLIENT_SECRET não configurado."
    exit 1
fi

# ==========================================================
# LIMPA ARQUIVOS TEMPORÁRIOS
# ==========================================================

rm -f "$CODE_FILE"
rm -f "$AUTH_URL_FILE"

# ==========================================================
# REDIRECT URI
# ==========================================================

REDIRECT_URI="http://localhost:$PORT/"

# ==========================================================
# GERA LINK DO GOOGLE
# ==========================================================

AUTH_URL="https://accounts.google.com/o/oauth2/v2/auth?client_id=${GOOGLE_CLIENT_ID}&redirect_uri=${REDIRECT_URI}&response_type=code&scope=https://www.googleapis.com/auth/drive&access_type=offline&prompt=consent"

printf '%s' "$AUTH_URL" > "$AUTH_URL_FILE"

# ==========================================================
# CRIA SERVIDOR PYTHON
# ==========================================================

cat > "$SERVER_FILE" <<'PYTHON'

import http.server
import urllib.parse
import os
import html

PORT = 8080

CODE_FILE = "/tmp/lomatunes-oauth-code.txt"

AUTH_URL_FILE = "/tmp/lomatunes-oauth-url.txt"


class OAuthHandler(http.server.BaseHTTPRequestHandler):

    def send_html(self, content, status=200):

        body = content.encode("utf-8")

        self.send_response(status)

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

        self.end_headers()

        self.wfile.write(body)

    def do_GET(self):

        parsed = urllib.parse.urlparse(self.path)

        query = urllib.parse.parse_qs(
            parsed.query
        )

        # ==================================================
        # GOOGLE RETORNOU O CÓDIGO
        # ==================================================

        if "code" in query:

            code = query["code"][0]

            with open(
                CODE_FILE,
                "w"
            ) as file:

                file.write(code)

            self.send_html(
                """
                <!DOCTYPE html>

                <html>

                <head>

                    <meta charset="UTF-8">

                    <title>OAuth concluído</title>

                </head>

                <body>

                    <h1>✅ Login concluído!</h1>

                    <p>
                        O código foi recebido com sucesso.
                    </p>

                    <p>
                        Você pode fechar esta janela.
                    </p>

                </body>

                </html>
                """
            )

            return

        # ==================================================
        # GOOGLE RETORNOU ERRO
        # ==================================================

        if "error" in query:

            error = query["error"][0]

            with open(
                CODE_FILE,
                "w"
            ) as file:

                file.write(
                    "ERROR:" + error
                )

            self.send_html(
                f"""
                <h1>❌ Erro na autorização</h1>

                <p>
                    {html.escape(error)}
                </p>
                """,
                400
            )

            return

        # ==================================================
        # LÊ LINK DO GOOGLE
        # ==================================================

        try:

            with open(
                AUTH_URL_FILE,
                "r"
            ) as file:

                auth_url = file.read()

        except Exception:

            auth_url = "Link não disponível"

        # ==================================================
        # MOSTRA LINK NA RAIZ
        # ==================================================

        self.send_html(
            f"""
            <!DOCTYPE html>

            <html>

            <head>

                <meta charset="UTF-8">

                <meta name="viewport"
                      content="width=device-width,
                               initial-scale=1.0">

                <title>LomaTunes OAuth</title>

                <style>

                    body {{
                        font-family: Arial;
                        padding: 30px;
                        text-align: center;
                    }}

                    textarea {{
                        width: 95%;
                        max-width: 900px;
                        height: 180px;
                        padding: 15px;
                        font-size: 14px;
                        word-break: break-all;
                    }}

                    button {{
                        margin-top: 20px;
                        padding: 12px 25px;
                        font-size: 18px;
                    }}

                </style>

            </head>

            <body>

                <h1>🔐 Login do Google</h1>

                <p>
                    Copie o link abaixo e abra no navegador:
                </p>

                <textarea
                    id="authUrl"
                    readonly
                >{html.escape(auth_url)}</textarea>

                <br>

                <button onclick="copyLink()">
                    📋 Copiar link
                </button>

                <script>

                    function copyLink() {{

                        const link =
                            document
                            .getElementById(
                                "authUrl"
                            )
                            .value;

                        navigator.clipboard
                            .writeText(link);

                        alert(
                            "Link copiado!"
                        );

                    }}

                </script>

            </body>

            </html>
            """
        )

    def log_message(self, format, *args):

        return


server = http.server.HTTPServer(
    ("0.0.0.0", PORT),
    OAuthHandler
)

print(
    "Servidor iniciado na porta 8080",
    flush=True
)

server.serve_forever()

PYTHON

# ==========================================================
# INICIA SERVIDOR
# ==========================================================

echo ""
echo "🚀 Iniciando servidor na porta $PORT..."

python3 "$SERVER_FILE" &

SERVER_PID=$!

sleep 2

# ==========================================================
# VERIFICA SE O SERVIDOR ESTÁ RODANDO
# ==========================================================

if ! kill -0 "$SERVER_PID" 2>/dev/null; then

    echo ""
    echo "❌ O servidor não conseguiu iniciar."

    echo ""
    echo "Execute manualmente para ver o erro:"
    echo ""

    echo "python3 $SERVER_FILE"

    exit 1

fi

# ==========================================================
# SERVIDOR INICIADO
# ==========================================================

echo ""
echo "=========================================="
echo "✅ SERVIDOR INICIADO"
echo "=========================================="

echo ""
echo "🌐 Abra:"
echo ""

echo "http://localhost:$PORT/"

echo ""
echo "Copie o link do Google exibido na página."
echo ""

echo "⏳ Aguardando autorização..."

# ==========================================================
# AGUARDA O CÓDIGO
# ==========================================================

while true; do

    if [ -f "$CODE_FILE" ]; then

        CODE=$(cat "$CODE_FILE")

        if [ -n "$CODE" ]; then

            break

        fi

    fi

    sleep 1

done

# ==========================================================
# VERIFICA ERRO
# ==========================================================

if [[ "$CODE" == ERROR:* ]]; then

    echo ""
    echo "❌ Erro:"
    echo "${CODE#ERROR:}"

    kill "$SERVER_PID" 2>/dev/null || true

    exit 1

fi

# ==========================================================
# TROCA O CÓDIGO PELOS TOKENS
# ==========================================================

echo ""
echo "🔐 Obtendo tokens do Google..."

TOKEN_RESPONSE=$(curl -sS \
    -X POST \
    "https://oauth2.googleapis.com/token" \
    -H "Content-Type: application/x-www-form-urlencoded" \
    --data-urlencode "code=$CODE" \
    --data-urlencode "client_id=$GOOGLE_CLIENT_ID" \
    --data-urlencode "client_secret=$GOOGLE_CLIENT_SECRET" \
    --data-urlencode "redirect_uri=$REDIRECT_URI" \
    --data-urlencode "grant_type=authorization_code"
)

# ==========================================================
# VERIFICA ERRO
# ==========================================================

ERROR_MESSAGE=$(echo "$TOKEN_RESPONSE" | jq -r \
    '.error_description // .error // empty'
)

if [ -n "$ERROR_MESSAGE" ]; then

    echo ""
    echo "❌ Erro ao obter token:"
    echo "$ERROR_MESSAGE"

    kill "$SERVER_PID" 2>/dev/null || true

    exit 1

fi

# ==========================================================
# OBTÉM REFRESH TOKEN
# ==========================================================

GOOGLE_REFRESH_TOKEN=$(echo "$TOKEN_RESPONSE" | jq -r \
    '.refresh_token // empty'
)

if [ -z "$GOOGLE_REFRESH_TOKEN" ]; then

    echo ""
    echo "❌ Refresh Token não recebido."

    echo ""
    echo "Resposta do Google:"
    echo "$TOKEN_RESPONSE"

    kill "$SERVER_PID" 2>/dev/null || true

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
# FINALIZA SERVIDOR
# ==========================================================

kill "$SERVER_PID" 2>/dev/null || true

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
