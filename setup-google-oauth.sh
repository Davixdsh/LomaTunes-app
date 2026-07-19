#!/bin/bash

# ==========================================================
# LomaTunes - Google OAuth Setup
# Mini servidor OAuth
#
# Fluxo:
#
# Google
#   ↓
# /callback?code=...
#   ↓
# Salva o código
#   ↓
# http://localhost:8080
#   ↓
# Mostra o código OAuth
# ==========================================================

set -e

echo "=========================================="
echo "     LomaTunes Google OAuth Setup"
echo "=========================================="

# ==========================================================
# CARREGA O .ENV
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

REDIRECT_URI="http://localhost:$PORT/callback"

TOKEN_FILE=".google-token.json"

CODE_FILE="/tmp/lomatunes-oauth-code.txt"

SERVER_FILE="/tmp/lomatunes-oauth-server.py"

# Limpa código anterior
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
# VERIFICA CREDENCIAIS
# ==========================================================

if [ -z "$GOOGLE_CLIENT_ID" ]; then

    echo ""
    echo "❌ GOOGLE_CLIENT_ID não configurado."
    echo ""

    exit 1

fi

if [ -z "$GOOGLE_CLIENT_SECRET" ]; then

    echo ""
    echo "❌ GOOGLE_CLIENT_SECRET não configurado."
    echo ""

    exit 1

fi

# ==========================================================
# CRIA MINI SERVIDOR PYTHON
# ==========================================================

cat > "$SERVER_FILE" <<'PYTHON'

import http.server
import urllib.parse
import sys
import os
import html
import threading

# ==========================================================
# ARGUMENTOS
# ==========================================================

PORT = int(sys.argv[1])

CODE_FILE = sys.argv[2]

# ==========================================================
# SERVIDOR
# ==========================================================

class OAuthHandler(http.server.BaseHTTPRequestHandler):

    # ======================================================
    # ENVIA HTML
    # ======================================================

    def send_html(self, status_code, content):

        body = content.encode("utf-8")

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
    # GET
    # ======================================================

    def do_GET(self):

        parsed_url = urllib.parse.urlparse(
            self.path
        )

        path = parsed_url.path

        query = urllib.parse.parse_qs(
            parsed_url.query
        )

        # ==================================================
        # CALLBACK DO GOOGLE
        # ==================================================

        if path == "/callback":

            # ----------------------------------------------
            # GOOGLE RETORNOU ERRO
            # ----------------------------------------------

            if "error" in query:

                error = query["error"][0]

                with open(CODE_FILE, "w") as file:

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

                        <title>LomaTunes OAuth</title>

                    </head>

                    <body>

                        <h1>❌ Erro na autorização</h1>

                        <p>{html.escape(error)}</p>

                    </body>

                    </html>
                    """
                )

                return

            # ----------------------------------------------
            # GOOGLE RETORNOU O CODE
            # ----------------------------------------------

            if "code" in query:

                code = query["code"][0]

                # Salva o código
                with open(CODE_FILE, "w") as file:

                    file.write(code)

                self.send_html(
                    200,
                    """
                    <!DOCTYPE html>

                    <html>

                    <head>

                        <meta charset="UTF-8">

                        <title>LomaTunes OAuth</title>

                    </head>

                    <body>

                        <h1>✅ Código recebido!</h1>

                        <p>
                            O código OAuth foi recebido com sucesso.
                        </p>

                        <p>
                            Agora você pode acessar a raiz do servidor:
                        </p>

                        <p>
                            <strong>
                                http://localhost:8080
                            </strong>
                        </p>

                    </body>

                    </html>
                    """
                )

                return

            # ----------------------------------------------
            # CALLBACK SEM CODE
            # ----------------------------------------------

            self.send_html(
                400,
                """
                <!DOCTYPE html>

                <html>

                <body>

                    <h1>❌ Código OAuth não encontrado</h1>

                </body>

                </html>
                """
            )

            return

        # ==================================================
        # RAIZ DO SERVIDOR
        # ==================================================

        if path == "/":

            # ----------------------------------------------
            # VERIFICA SE O CÓDIGO EXISTE
            # ----------------------------------------------

            if os.path.exists(CODE_FILE):

                with open(
                    CODE_FILE,
                    "r"
                ) as file:

                    code = file.read().strip()

                # ------------------------------------------
                # ERRO
                # ------------------------------------------

                if code.startswith("ERROR:"):

                    error = code.replace(
                        "ERROR:",
                        "",
                        1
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

                            <h1>❌ Erro OAuth</h1>

                            <p>
                                {html.escape(error)}
                            </p>

                        </body>

                        </html>
                        """
                    )

                    return

                # ------------------------------------------
                # MOSTRA O CÓDIGO
                # ------------------------------------------

                safe_code = html.escape(code)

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

                        <title>Código OAuth</title>

                        <style>

                            body {{

                                font-family: Arial,
                                             sans-serif;

                                padding: 30px;

                                text-align: center;

                            }}

                            textarea {{

                                width: 90%;

                                max-width: 800px;

                                height: 160px;

                                font-size: 18px;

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

                        <h1>🔐 Código OAuth</h1>

                        <textarea
                            id="oauthCode"
                            readonly
                        >{safe_code}</textarea>

                        <br>

                        <button
                            onclick="copyCode()"
                        >
                            📋 Copiar código
                        </button>

                        <script>

                            function copyCode() {{

                                const code =
                                    document
                                    .getElementById(
                                        "oauthCode"
                                    )
                                    .value;

                                navigator
                                    .clipboard
                                    .writeText(code);

                                alert(
                                    "Código copiado!"
                                );

                            }}

                        </script>

                    </body>

                    </html>
                    """
                )

                return

            # ----------------------------------------------
            # AINDA NÃO EXISTE CÓDIGO
            # ----------------------------------------------

            self.send_html(
                200,
                """
                <!DOCTYPE html>

                <html>

                <head>

                    <meta charset="UTF-8">

                    <title>LomaTunes OAuth</title>

                </head>

                <body>

                    <h1>⏳ Aguardando código OAuth...</h1>

                    <p>
                        Autorize o aplicativo no Google.
                    </p>

                </body>

                </html>
                """
            )

            return

        # ==================================================
        # 404
        # ==================================================

        self.send_html(
            404,
            """
            <!DOCTYPE html>

            <html>

            <body>

                <h1>❌ Página não encontrada</h1>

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
    f"Servidor OAuth rodando na porta {PORT}"
)

server.serve_forever()

PYTHON

# ==========================================================
# GERA URL DE AUTORIZAÇÃO
# ==========================================================

AUTH_URL="https://accounts.google.com/o/oauth2/v2/auth?client_id=${GOOGLE_CLIENT_ID}&redirect_uri=${REDIRECT_URI}&response_type=code&scope=https://www.googleapis.com/auth/drive&access_type=offline&prompt=consent"

# ==========================================================
# INICIA O MINI SERVIDOR
# ==========================================================

echo ""
echo "🚀 Iniciando mini servidor OAuth..."

python3 \
    "$SERVER_FILE" \
    "$PORT" \
    "$CODE_FILE" &

SERVER_PID=$!

sleep 2

# ==========================================================
# MOSTRA INFORMAÇÕES
# ==========================================================

echo ""
echo "=========================================="
echo "🌐 SERVIDOR OAuth ATIVO"
echo "=========================================="

echo ""
echo "📍 Raiz:"
echo "http://localhost:$PORT"

echo ""
echo "📍 Callback:"
echo "$REDIRECT_URI"

echo ""
echo "=========================================="

echo ""
echo "🔐 Abra esta URL para autorizar:"
echo ""

echo "$AUTH_URL"

echo ""
echo "=========================================="

# ==========================================================
# TENTA ABRIR NAVEGADOR AUTOMATICAMENTE
# ==========================================================

if command -v xdg-open >/dev/null 2>&1; then

    xdg-open "$AUTH_URL" >/dev/null 2>&1 &

elif command -v open >/dev/null 2>&1; then

    open "$AUTH_URL" >/dev/null 2>&1 &

fi

# ==========================================================
# AGUARDA O CALLBACK
# ==========================================================

echo ""
echo "⏳ Aguardando autorização do Google..."
echo ""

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
# LÊ O CÓDIGO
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
# MOSTRA CÓDIGO NO TERMINAL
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
# TROCA O CODE PELOS TOKENS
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
    echo "❌ Erro ao trocar o código por token:"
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
echo "🔒 Permissão do arquivo:"
echo "chmod 600"

echo ""
echo "Agora você pode executar:"
echo ""

echo "./build-and-send.sh"

echo ""
