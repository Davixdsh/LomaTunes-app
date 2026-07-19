#!/bin/bash

# ==========================================================
# LomaTunes - Google OAuth Setup
# ==========================================================

set -e

PORT=8080

CODE_FILE="/tmp/lomatunes-oauth-code.txt"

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

    echo ""
    echo "❌ GOOGLE_CLIENT_ID não configurado no .env."

    exit 1

fi

if [ -z "$GOOGLE_CLIENT_SECRET" ]; then

    echo ""
    echo "❌ GOOGLE_CLIENT_SECRET não configurado no .env."

    exit 1

fi

# ==========================================================
# VERIFICA DEPENDÊNCIAS
# ==========================================================

if ! command -v python3 >/dev/null 2>&1; then

    echo ""
    echo "❌ Python3 não está instalado."

    exit 1

fi

if ! command -v curl >/dev/null 2>&1; then

    echo ""
    echo "❌ curl não está instalado."

    exit 1

fi

if ! command -v jq >/dev/null 2>&1; then

    echo ""
    echo "❌ jq não está instalado."

    exit 1

fi

# ==========================================================
# LIBERA A PORTA 8080
# ==========================================================

echo ""
echo "🧹 Verificando porta $PORT..."

if command -v fuser >/dev/null 2>&1; then

    fuser -k "$PORT/tcp" 2>/dev/null || true

fi

sleep 1

# ==========================================================
# LIMPA CÓDIGO ANTIGO
# ==========================================================

rm -f "$CODE_FILE"

# ==========================================================
# REDIRECT URI
# ==========================================================

REDIRECT_URI="http://localhost:$PORT/"

# ==========================================================
# GERA LINK DE AUTORIZAÇÃO DO GOOGLE
# ==========================================================

AUTH_URL="https://accounts.google.com/o/oauth2/v2/auth?client_id=${GOOGLE_CLIENT_ID}&redirect_uri=${REDIRECT_URI}&response_type=code&scope=https://www.googleapis.com/auth/drive&access_type=offline&prompt=consent"

# ==========================================================
# INICIA O SERVIDOR
# ==========================================================

echo ""
echo "🚀 Iniciando servidor na porta $PORT..."

python3 - "$PORT" "$CODE_FILE" "$AUTH_URL" <<'PYTHON' &

import sys
import http.server
import urllib.parse
import html

# ==========================================================
# ARGUMENTOS
# ==========================================================

PORT = int(sys.argv[1])

CODE_FILE = sys.argv[2]

AUTH_URL = sys.argv[3]


# ==========================================================
# SERVIDOR
# ==========================================================

class OAuthHandler(
    http.server.BaseHTTPRequestHandler
):


    # ======================================================
    # ENVIA HTML
    # ======================================================

    def send_html(
        self,
        content,
        status=200
    ):

        body = content.encode(
            "utf-8"
        )

        self.send_response(
            status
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

        self.end_headers()

        self.wfile.write(
            body
        )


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
        # GOOGLE RETORNOU CÓDIGO
        # ==================================================

        if "code" in query:

            code = query["code"][0]

            with open(
                CODE_FILE,
                "w"
            ) as file:

                file.write(
                    code
                )


            self.send_html(
                """
                <!DOCTYPE html>

                <html>

                <head>

                    <meta charset="UTF-8">

                    <title>LomaTunes OAuth</title>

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
                """,
                400
            )

            return


        # ==================================================
        # RAIZ MOSTRA LINK DO GOOGLE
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

                        font-family: Arial,
                                     sans-serif;

                        padding: 30px;

                        text-align: center;

                    }}

                    textarea {{

                        width: 95%;

                        max-width: 900px;

                        height: 200px;

                        padding: 15px;

                        font-size: 14px;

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
                >{html.escape(AUTH_URL)}</textarea>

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

                        navigator.clipboard
                            .writeText(
                                link
                            );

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
    # DESABILITA LOG DO PYTHON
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
    f"Servidor iniciado na porta {PORT}",
    flush=True
)

server.serve_forever()

PYTHON

SERVER_PID=$!

# ==========================================================
# VERIFICA SE O SERVIDOR INICIOU
# ==========================================================

sleep 2

if ! kill -0 "$SERVER_PID" 2>/dev/null; then

    echo ""
    echo "❌ O servidor não conseguiu iniciar."

    echo ""
    echo "Verifique se a porta está disponível."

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
echo "🌐 Acesse no navegador:"
echo ""

echo "http://localhost:$PORT/"

echo ""
echo "=========================================="

echo ""
echo "📋 Copie o link do Google exibido na página."
echo ""
echo "🔐 Abra o link em outra aba."
echo ""
echo "🔑 Faça login e autorize o Google Drive."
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
    echo "❌ Erro na autorização:"
    echo ""

    echo "${CODE#ERROR:}"

    kill "$SERVER_PID" 2>/dev/null || true

    exit 1

fi

# ==========================================================
# CÓDIGO RECEBIDO
# ==========================================================

echo ""
echo "=========================================="
echo "✅ CÓDIGO OAUTH RECEBIDO!"
echo "=========================================="

# ==========================================================
# TROCA O CÓDIGO POR TOKENS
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
# VERIFICA ERRO DO GOOGLE
# ==========================================================

ERROR_MESSAGE=$(echo "$TOKEN_RESPONSE" | jq -r \
    '.error_description // .error // empty'
)

if [ -n "$ERROR_MESSAGE" ]; then

    echo ""
    echo "❌ Erro ao obter tokens:"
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

echo ""
echo "Agora o seu script de build pode usar:"
echo ""

echo "GOOGLE_REFRESH_TOKEN"
echo ""
