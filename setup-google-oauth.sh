#!/bin/bash

# ==========================================================
# LomaTunes - Google OAuth Setup
#
# Fluxo:
#
# 1. Inicia mini servidor
# 2. Acessa http://localhost:8080
# 3. Copia o link do Google
# 4. Abre o link no navegador
# 5. Faz login e autoriza
# 6. Google retorna para a raiz com ?code=
# 7. Servidor captura o código
# 8. Gera e salva o Refresh Token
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
# CONFIGURAÇÕES
# ==========================================================

PORT=8080

REDIRECT_URI="http://localhost:8080/"

TOKEN_FILE=".google-token.json"

CODE_FILE="/tmp/lomatunes-oauth-code.txt"

SERVER_FILE="/tmp/lomatunes-oauth-server.py"

# Remove código antigo
rm -f "$CODE_FILE"

# ==========================================================
# VERIFICA DEPENDÊNCIAS
# ==========================================================

for COMMAND in curl jq python3; do

    if ! command -v "$COMMAND" >/dev/null 2>&1; then

        echo ""
        echo "❌ Dependência não encontrada: $COMMAND"
        echo ""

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
# VERIFICA VARIÁVEIS
# ==========================================================

if [ -z "$GOOGLE_CLIENT_ID" ]; then

    echo ""
    echo "❌ GOOGLE_CLIENT_ID não configurado no .env"
    exit 1

fi

if [ -z "$GOOGLE_CLIENT_SECRET" ]; then

    echo ""
    echo "❌ GOOGLE_CLIENT_SECRET não configurado no .env"
    exit 1

fi

# ==========================================================
# GERA LINK DE AUTORIZAÇÃO DO GOOGLE
# ==========================================================

AUTH_URL="https://accounts.google.com/o/oauth2/v2/auth?client_id=${GOOGLE_CLIENT_ID}&redirect_uri=${REDIRECT_URI}&response_type=code&scope=https://www.googleapis.com/auth/drive&access_type=offline&prompt=consent"

# ==========================================================
# CRIA MINI SERVIDOR PYTHON
# ==========================================================

cat > "$SERVER_FILE" <<'PYTHON'

import http.server
import urllib.parse
import sys
import os
import html

# ==========================================================
# CONFIGURAÇÕES
# ==========================================================

PORT = int(sys.argv[1])

CODE_FILE = sys.argv[2]

AUTH_URL = sys.argv[3]

# ==========================================================
# HANDLER
# ==========================================================

class OAuthHandler(
    http.server.BaseHTTPRequestHandler
):

    # ======================================================
    # ENVIA HTML
    # ======================================================

    def send_html(
        self,
        status_code,
        content
    ):

        body = content.encode("utf-8")

        self.send_response(
            status_code
        )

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
            "Pragma",
            "no-cache"
        )

        self.send_header(
            "Expires",
            "0"
        )

        self.send_header(
            "Connection",
            "close"
        )

        self.end_headers()

        self.wfile.write(body)

        self.wfile.flush()

    # ======================================================
    # RECEBE REQUEST
    # ======================================================

    def do_GET(self):

        parsed_url = urllib.parse.urlparse(
            self.path
        )

        query = urllib.parse.parse_qs(
            parsed_url.query
        )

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
                400,
                f"""
                <!DOCTYPE html>

                <html>

                <head>

                    <meta charset="UTF-8">

                    <title>Erro OAuth</title>

                </head>

                <body>

                    <h1>❌ Erro na autorização</h1>

                    <p>
                        {html.escape(error)}
                    </p>

                </body>

                </html>
                """
            )

            return

        # ==================================================
        # GOOGLE RETORNOU O CÓDIGO
        # ==================================================

        if "code" in query:

            code = query["code"][0]

            # Salva o código
            with open(
                CODE_FILE,
                "w"
            ) as file:

                file.write(
                    code
                )

            self.send_html(
                200,
                """
                <!DOCTYPE html>

                <html>

                <head>

                    <meta charset="UTF-8">

                    <title>OAuth concluído</title>

                </head>

                <body>

                    <h1>✅ Autorização concluída!</h1>

                    <p>
                        O código foi recebido pelo servidor.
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
        # RAIZ DO SERVIDOR
        # ==================================================

        link_html = html.escape(
            AUTH_URL,
            quote=True
        )

        self.send_html(
            200,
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

                        font-family: Arial,
                                     sans-serif;

                        padding: 30px;

                        text-align: center;

                    }}

                    textarea {{

                        width: 95%;

                        max-width: 900px;

                        height: 180px;

                        font-size: 14px;

                        padding: 15px;

                        word-break: break-all;

                    }}

                    button {{

                        margin-top: 20px;

                        padding: 12px 25px;

                        font-size: 18px;

                        cursor: pointer;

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
                >{link_html}</textarea>

                <br>

                <button
                    onclick="copyLink()"
                >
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

                        navigator
                            .clipboard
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

    # ======================================================
    # DESABILITA LOGS
    # ======================================================

    def log_message(
        self,
        format,
        *args
    ):

        return


# ==========================================================
# INICIA SERVIDOR
# ==========================================================

server = http.server.HTTPServer(
    (
        "0.0.0.0",
        PORT
    ),
    OAuthHandler
)

print(
    f"Servidor rodando na porta {PORT}"
)

server.serve_forever()

PYTHON

# ==========================================================
# INICIA SERVIDOR
# ==========================================================

echo ""
echo "🚀 Iniciando mini servidor OAuth..."

python3 \
    "$SERVER_FILE" \
    "$PORT" \
    "$CODE_FILE" \
    "$AUTH_URL" &

SERVER_PID=$!

# ==========================================================
# AGUARDA SERVIDOR
# ==========================================================

sleep 2

# ==========================================================
# MOSTRA INFORMAÇÕES
# ==========================================================

echo ""
echo "=========================================="
echo "🌐 MINI SERVIDOR ATIVO"
echo "=========================================="

echo ""
echo "Abra no navegador:"
echo ""

echo "http://localhost:8080/"

echo ""
echo "=========================================="

echo ""
echo "Depois:"
echo ""

echo "1. Acesse a raiz"
echo "2. Copie o link do Google"
echo "3. Abra o link no navegador"
echo "4. Faça login"
echo "5. Autorize o Google Drive"

echo ""
echo "⏳ Aguardando autorização..."

# ==========================================================
# AGUARDA O CÓDIGO
# ==========================================================

while true; do

    if [ -f "$CODE_FILE" ]; then

        CODE_CONTENT=$(cat "$CODE_FILE")

        if [ -n "$CODE_CONTENT" ]; then

            break

        fi

    fi

    sleep 1

done

# ==========================================================
# LÊ CÓDIGO
# ==========================================================

AUTHORIZATION_CODE=$(cat "$CODE_FILE")

# ==========================================================
# VERIFICA ERRO
# ==========================================================

if [[ "$AUTHORIZATION_CODE" == ERROR:* ]]; then

    echo ""
    echo "❌ Erro na autorização:"
    echo ""

    echo "${AUTHORIZATION_CODE#ERROR:}"

    kill "$SERVER_PID" 2>/dev/null || true

    exit 1

fi

# ==========================================================
# MOSTRA CÓDIGO
# ==========================================================

echo ""
echo "=========================================="
echo "✅ CÓDIGO OAUTH RECEBIDO!"
echo "=========================================="

echo ""
echo "$AUTHORIZATION_CODE"

echo ""
echo "=========================================="

# ==========================================================
# TROCA O CÓDIGO POR TOKEN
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
    echo "❌ Erro ao obter tokens:"
    echo ""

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
    echo "❌ Refresh Token não foi recebido."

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

echo ""
echo "Agora seu build poderá obter automaticamente"
echo "um novo Access Token usando o Refresh Token."

echo ""
