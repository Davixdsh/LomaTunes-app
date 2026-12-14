#!/bin/bash

# ==========================================================
# LomaTunes - Build automático e envio do APK
# Gradle local + Google Drive + Gmail SMTP
# ==========================================================

set -e

# ==========================================================
# CARREGA VARIÁVEIS DO .ENV
# ==========================================================

if [ -f ".env" ]; then
    set -a
    source .env
    set +a
fi

echo "=========================================="
echo "       LomaTunes APK Builder"
echo "=========================================="

# ==========================================================
# CONFIGURAÇÕES
# ==========================================================

APP_JSON="./app.json"
VERSION_GRADLE="./android/app/build.gradle"
PROFILE_JS="./src/screens/Profile.js"
APK_DIR="builds"
TOKEN_FILE=".google-token.json"

# ==========================================================
# VARIÁVEIS OBRIGATÓRIAS
# ==========================================================

REQUIRED_VARS=(
    "EMAIL_DESTINO"
    "EMAIL_REMETENTE"
    "GMAIL_APP_PASSWORD"
    "GOOGLE_CLIENT_ID"
    "GOOGLE_CLIENT_SECRET"
)

for VAR_NAME in "${REQUIRED_VARS[@]}"; do
    if [ -z "${!VAR_NAME}" ]; then
        echo ""
        echo "❌ ERRO: $VAR_NAME não configurada."
        echo ""
        echo "Verifique o seu arquivo .env."
        exit 1
    fi
done

# ==========================================================
# VERIFICA TOKEN GOOGLE
# ==========================================================

if [ ! -f "$TOKEN_FILE" ]; then
    echo ""
    echo "❌ Token do Google não encontrado."
    echo ""
    echo "Execute primeiro:"
    echo "./setup-google-oauth.sh"
    exit 1
fi

GOOGLE_REFRESH_TOKEN=$(jq -r '.refresh_token // empty' "$TOKEN_FILE")

if [ -z "$GOOGLE_REFRESH_TOKEN" ]; then
    echo ""
    echo "❌ Refresh Token inválido ou ausente."
    echo ""
    echo "Execute novamente:"
    echo "./setup-google-oauth.sh"
    exit 1
fi

# ==========================================================
# VERIFICA DEPENDÊNCIAS
# ==========================================================

for COMMAND in java jq curl npx; do
    if ! command -v "$COMMAND" >/dev/null 2>&1; then
        echo ""
        echo "❌ $COMMAND não encontrado."
        exit 1
    fi
done

# ==========================================================
# VERIFICA BUILD GRADLE
# ==========================================================

if [ ! -f "$APP_JSON" ]; then
    echo ""
    echo "❌ app.json não encontrado."
    exit 1
fi

if [ ! -f "$VERSION_GRADLE" ]; then
    echo ""
    echo "❌ build.gradle não encontrado."
    exit 1
fi

echo ""
echo "📦 Lendo versão atual..."

CURRENT_VERSION=$(jq -r '.expo.version // empty' "$APP_JSON")

if [ -z "$CURRENT_VERSION" ]; then
    echo ""
    echo "❌ A versão não foi encontrada em app.json."
    exit 1
fi

echo "Versão atual: $CURRENT_VERSION"

# ==========================================================
# ATUALIZA VERSÃO
# ==========================================================

IFS='.' read -r MAJOR MINOR PATCH <<< "$CURRENT_VERSION"

PATCH=$((PATCH + 1))

NEW_VERSION="$MAJOR.$MINOR.$PATCH"

echo ""
echo "🔄 Atualizando versão:"
echo "$CURRENT_VERSION → $NEW_VERSION"

# Atualiza versão em app.json
jq --arg version "$NEW_VERSION" \
   '.expo.version = $version' \
   "$APP_JSON" > app.json.tmp

mv app.json.tmp "$APP_JSON"

# Atualiza versionName em build.gradle
sed -i 's/versionName ".*"/versionName "'$NEW_VERSION'"/' "$VERSION_GRADLE"

# Atualiza versão exibida no Profile.js
sed -i -E "s/Versão [0-9]+\.[0-9]+\.[0-9]+/Versão $NEW_VERSION/" "$PROFILE_JS"

# ==========================================================
# ATUALIZA VERSION CODE ANDROID
# ==========================================================

CURRENT_VERSION_CODE=$(jq -r '.expo.android.versionCode // 0' "$APP_JSON")

NEW_VERSION_CODE=$((CURRENT_VERSION_CODE + 1))

echo ""
echo "📱 Atualizando Android versionCode:"
echo "$CURRENT_VERSION_CODE → $NEW_VERSION_CODE"

# Atualiza versionCode em app.json
jq --argjson versionCode "$NEW_VERSION_CODE" \
   '.expo.android.versionCode = $versionCode' \
   "$APP_JSON" > app.json.tmp

mv app.json.tmp "$APP_JSON"

# Atualiza versionCode em build.gradle
sed -i 's/versionCode [0-9]*/versionCode '$NEW_VERSION_CODE'/' "$VERSION_GRADLE"

# ==========================================================
# VALIDA EXPO
# ==========================================================

echo ""
echo "🔍 Validando configuração do Expo..."

npx expo config --json > /dev/null

echo "✅ Configuração válida."

# ==========================================================
# CRIA PASTA DE BUILDS
# ==========================================================

mkdir -p "$APK_DIR"

# ==========================================================
# INICIA BUILD (LOCAL - GRADLE)
# ==========================================================

echo ""
echo "🏗️ Iniciando compilação local do APK (Gradle)..."
echo ""
echo "Versão: $NEW_VERSION"
echo "Version Code: $NEW_VERSION_CODE"
echo ""

# ==========================================================
# FUNÇÕES AUXILIARES - PRÉ-REQUISITOS DO BUILD LOCAL
# ==========================================================

# Encontra um JDK 17-21 (compatível com Gradle 8.8 / AGP 8.2.1)
find_compatible_java() {
    local v

    # 1) JAVA_HOME já definido e compatível
    if [ -n "$JAVA_HOME" ] && [ -x "$JAVA_HOME/bin/java" ]; then
        v=$("$JAVA_HOME/bin/java" -version 2>&1 | head -1 | sed -E 's/.*version "([0-9]+).*/\1/')
        if [[ "$v" =~ ^[0-9]+$ ]] && [ "$v" -ge 17 ] && [ "$v" -le 21 ]; then
            echo "✅ JDK $v encontrado em JAVA_HOME ($JAVA_HOME)."
            return 0
        fi
    fi

    # 2) java disponível no PATH
    if command -v java >/dev/null 2>&1; then
        v=$(java -version 2>&1 | head -1 | sed -E 's/.*version "([0-9]+).*/\1/')
        if [[ "$v" =~ ^[0-9]+$ ]] && [ "$v" -ge 17 ] && [ "$v" -le 21 ]; then
            JAVA_HOME=$(dirname "$(dirname "$(readlink -f "$(command -v java)")")")
            echo "✅ JDK $v encontrado no PATH ($JAVA_HOME)."
            return 0
        fi
        echo "⚠️  java atual é a versão $v; procurando JDK 17-21 em outros locais..."
    fi

    # 3) Diretórios comuns (sdkman, /usr/lib/jvm, etc.)
    for base in /usr/local/sdkman/candidates/java /usr/lib/jvm /home/codespace/java /opt/java; do
        for d in "$base"/*; do
            [ -x "$d/bin/java" ] || continue
            v=$("$d/bin/java" -version 2>&1 | head -1 | sed -E 's/.*version "([0-9]+).*/\1/')
            if [[ "$v" =~ ^[0-9]+$ ]] && [ "$v" -ge 17 ] && [ "$v" -le 21 ]; then
                JAVA_HOME="$d"
                echo "✅ JDK $v encontrado em $JAVA_HOME."
                return 0
            fi
        done
    done

    echo ""
    echo "❌ JDK 17-21 não encontrado."
    echo "   Instale um JDK 17 ou 21 e defina JAVA_HOME, ou rode: sdk install java 21.0.10-ms"
    return 1
}

# Garante Python 3.10 no PATH (exigido pelo Chaquopy para o build)
ensure_python_310() {
    local found="" dest=".build/python310" arch url

    # Python 3.10 já disponível no PATH?
    if command -v python3.10 >/dev/null 2>&1; then
        found=$(python3.10 -c 'import sys; print("%d.%d" % sys.version_info[:2])' 2>/dev/null) || found=""
    elif command -v python3 >/dev/null 2>&1; then
        found=$(python3 -c 'import sys; print("%d.%d" % sys.version_info[:2])' 2>/dev/null) || found=""
    fi

    if [ "$found" = "3.10" ]; then
        echo "✅ Python 3.10 encontrado no PATH."
        return 0
    fi

    # Seleciona o runtime portátil (python-build-standalone) conforme a arquitetura
    arch=$(uname -m)
    case "$arch" in
        x86_64)
            url='https://github.com/astral-sh/python-build-standalone/releases/download/20241016/cpython-3.10.15%2B20241016-x86_64-unknown-linux-gnu-install_only.tar.gz'
            ;;
        aarch64|arm64)
            url='https://github.com/astral-sh/python-build-standalone/releases/download/20241016/cpython-3.10.15%2B20241016-aarch64-unknown-linux-gnu-install_only.tar.gz'
            ;;
        *)
            echo ""
            echo "❌ Arquitetura não suportada para o Python 3.10 portátil: $arch"
            echo "   Instale o Python 3.10 no PATH ou ajuste o script."
            return 1
            ;;
    esac

    # Baixa runtime portátil (sem instalar no SO)
    echo "⚠️  Python 3.10 não encontrado (atual: ${found:-nenhum})."
    echo "    Baixando runtime portátil para $dest ..."

    if [ ! -x "$dest/bin/python3.10" ]; then
        mkdir -p .build
        curl -fL -o .build/py310.tar.gz "$url" || {
            echo ""
            echo "❌ Falha ao baixar o Python 3.10 portátil."
            return 1
        }
        mkdir -p "$dest"
        tar -xzf .build/py310.tar.gz -C "$dest" --strip-components=1
        rm -f .build/py310.tar.gz
    fi

    if [ ! -x "$dest/bin/python3.10" ]; then
        echo ""
        echo "❌ Python 3.10 portátil não configurado corretamente."
        return 1
    fi

    export PATH="$PWD/$dest/bin:$PATH"
    echo "✅ Python 3.10 portátil pronto ($PWD/$dest)."
    python3.10 --version || {
        echo "❌ Falha ao executar o Python 3.10 portátil."
        return 1
    }
}

# Garante Android SDK (ANDROID_HOME ou android/local.properties)
ensure_android_sdk() {
    local d

    if [ -z "$ANDROID_HOME" ]; then
        for d in "$HOME/android-sdk" "$HOME/Android/Sdk" /usr/local/lib/android/sdk /opt/android-sdk /usr/local/android-sdk; do
            if [ -d "$d" ]; then
                ANDROID_HOME="$d"
                break
            fi
        done
    fi

    if [ -n "$ANDROID_HOME" ]; then
        export ANDROID_HOME
        export ANDROID_SDK_ROOT="$ANDROID_HOME"
        if [ ! -f "android/local.properties" ]; then
            if [ ! -d "$ANDROID_HOME/platforms" ]; then
                echo ""
                echo "❌ ANDROID_HOME ($ANDROID_HOME) não parece ser um SDK Android válido (sem a pasta platforms/)."
                return 1
            fi
            echo "sdk.dir=$ANDROID_HOME" > android/local.properties
            echo "✅ local.properties criado apontando para $ANDROID_HOME"
        fi
        echo "✅ Android SDK: $ANDROID_HOME"
        return 0
    fi

    if [ -f "android/local.properties" ]; then
        echo "✅ Android SDK configurado via android/local.properties"
        return 0
    fi

    echo ""
    echo "❌ Android SDK não encontrado."
    echo "   Configure ANDROID_HOME ou crie android/local.properties com:"
    echo "   sdk.dir=/caminho/para/o/android-sdk"
    return 1
}

# ==========================================================
# PRÉ-REQUISITOS
# ==========================================================

if ! find_compatible_java; then
    exit 1
fi
export JAVA_HOME
export PATH="$JAVA_HOME/bin:$PATH"

if ! ensure_python_310; then
    exit 1
fi

if ! ensure_android_sdk; then
    exit 1
fi

# ==========================================================
# FFMPEG ANDROID (MUX DE VÍDEO NO YT-DLP LOCAL)
# ==========================================================

echo ""
echo "⬇️  Verificando binários ffmpeg Android (assets)..."
./scripts/fetch-ffmpeg-android.sh || {
    echo ""
    echo "❌ Falha ao obter os binários ffmpeg Android."
    exit 1
}

# ==========================================================
# EXECUTA BUILD GRADLE LOCAL
# ==========================================================

echo ""
echo "🚧 Parando daemons antigos do Gradle (para garantir o ambiente correto)..."
(cd android && ./gradlew --stop >/dev/null 2>&1 || true)

echo ""
echo "🚧 Rodando: ./gradlew :app:assembleRelease"
(cd android && ./gradlew :app:assembleRelease) || {
    echo ""
    echo "❌ O build local falhou."
    exit 1
}

echo ""
echo "✅ Build concluída com sucesso!"

# ==========================================================
# COPIA APK GERADO
# ==========================================================

LOCAL_APK="android/app/build/outputs/apk/release/app-release.apk"

if [ ! -f "$LOCAL_APK" ]; then
    echo ""
    echo "❌ APK não encontrado em: $LOCAL_APK"
    exit 1
fi

APK_FILE="$APK_DIR/LomaTunes-v$NEW_VERSION.apk"

cp "$LOCAL_APK" "$APK_FILE"

echo ""
echo "✅ APK gerado:"
echo "$APK_FILE"


# ==========================================================
# Google OAuth + Google Drive + Gmail
# ==========================================================

set -e



echo ""
echo "=========================================="
echo "     LomaTunes - Google Drive Upload"
echo "=========================================="

# ==========================================================
# CONFIGURAÇÕES
# ==========================================================

TOKEN_FILE=".google-token.json"
CODE_FILE="/tmp/lomatunes-oauth-code.txt"

OAUTH_PORT=8080
REDIRECT_URI="https://cuddly-space-spork-g4w9vg6vg6j4hw955-8080.app.github.dev/"

# ==========================================================
# VERIFICA VARIÁVEIS OBRIGATÓRIAS
# ==========================================================

REQUIRED_VARS=(
    "EMAIL_DESTINO"
    "EMAIL_REMETENTE"
    "GMAIL_APP_PASSWORD"
    "GOOGLE_CLIENT_ID"
    "GOOGLE_CLIENT_SECRET"
)

for VAR_NAME in "${REQUIRED_VARS[@]}"; do

    if [ -z "${!VAR_NAME}" ]; then

        echo ""
        echo "❌ ERRO: $VAR_NAME não está configurada."
        echo ""
        echo "Verifique o arquivo .env."
        exit 1

    fi

done

echo "✅ Variáveis do .env carregadas."

# ==========================================================
# MOSTRA INFORMAÇÕES SEGURAS DO CLIENT ID
# ==========================================================

CLIENT_ID_LENGTH=${#GOOGLE_CLIENT_ID}
CLIENT_SECRET_LENGTH=${#GOOGLE_CLIENT_SECRET}

echo ""
echo "🔐 Configuração OAuth:"
echo "Client ID encontrado: SIM"
echo "Tamanho Client ID: $CLIENT_ID_LENGTH"
echo "Client Secret encontrado: SIM"
echo "Tamanho Client Secret: $CLIENT_SECRET_LENGTH"

# ==========================================================
# VERIFICA DEPENDÊNCIAS
# ==========================================================

for COMMAND in jq curl python3; do

    if ! command -v "$COMMAND" >/dev/null 2>&1; then

        echo ""
        echo "❌ $COMMAND não encontrado."
        exit 1

    fi

done

# ==========================================================
# FUNÇÃO PARA GERAR NOVO TOKEN
# ==========================================================

generate_google_token() {

    echo ""
    echo "=========================================="
    echo "🔐 NOVA AUTORIZAÇÃO DO GOOGLE"
    echo "=========================================="

    rm -f "$CODE_FILE"

    # ------------------------------------------------------
    # MONTA URL DE AUTORIZAÇÃO
    # ------------------------------------------------------

    AUTH_URL="https://accounts.google.com/o/oauth2/v2/auth?client_id=${GOOGLE_CLIENT_ID}&redirect_uri=${REDIRECT_URI}&response_type=code&scope=https://www.googleapis.com/auth/drive&access_type=offline&prompt=consent"

    echo ""
    echo "🌐 Servidor OAuth:"
    echo "$https://cuddly-space-spork-g4w9vg6vg6j4hw955-8$OAUTH_PORT.app.github.dev/"
    echo ""

    # ------------------------------------------------------
    # INICIA SERVIDOR LOCAL
    # ------------------------------------------------------

    python3 - "$OAUTH_PORT" "$CODE_FILE" "$AUTH_URL" <<'PYTHON' &

import sys
import http.server
import urllib.parse
import html

PORT = int(sys.argv[1])
CODE_FILE = sys.argv[2]
AUTH_URL = sys.argv[3]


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

        self.end_headers()

        self.wfile.write(body)

    def do_GET(self):

        parsed = urllib.parse.urlparse(self.path)

        query = urllib.parse.parse_qs(
            parsed.query
        )

        # --------------------------------------------------
        # AUTORIZAÇÃO CONCLUÍDA
        # --------------------------------------------------

        if "code" in query:

            code = query["code"][0]

            with open(
                CODE_FILE,
                "w"
            ) as file:

                file.write(code)

            self.send_html("""
                <html>
                <head>
                    <meta charset="UTF-8">
                    <title>LomaTunes OAuth</title>
                </head>

                <body style="font-family:Arial;padding:30px">

                    <h1>✅ Autorização concluída!</h1>

                    <p>
                        Você pode fechar esta janela.
                    </p>

                </body>
                </html>
            """)

            return

        # --------------------------------------------------
        # ERRO
        # --------------------------------------------------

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
                <html>
                <body style="font-family:Arial;padding:30px">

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

        # --------------------------------------------------
        # PÁGINA INICIAL
        # --------------------------------------------------

        self.send_html(
            f"""
            <html>

            <head>
                <meta charset="UTF-8">
                <title>LomaTunes OAuth</title>
            </head>

            <body style="font-family:Arial;padding:30px">

                <h1>🔐 Login do Google</h1>

                <p>
                    Clique no link abaixo para autorizar:
                </p>

                <p>
                    <a
                        href="{html.escape(AUTH_URL)}"
                        target="_blank"
                    >
                        🔐 Autorizar Google Drive
                    </a>
                </p>

                <p>
                    Se o link não abrir, copie:
                </p>

                <textarea
                    style="width:95%;height:180px"
                    readonly
                >{html.escape(AUTH_URL)}</textarea>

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
    f"OAuth server iniciado na porta {PORT}",
    flush=True
)

server.serve_forever()

PYTHON

    OAUTH_PID=$!

    sleep 2

    # ------------------------------------------------------
    # MOSTRA LINK
    # ------------------------------------------------------

    echo ""
    echo "=========================================="
    echo "🌐 AUTORIZAÇÃO"
    echo "=========================================="

    echo ""
    echo "Abra no navegador:"
    echo ""
    echo "http://localhost:$OAUTH_PORT/"
    echo ""

    echo "Ou use diretamente:"
    echo ""
    echo "$AUTH_URL"
    echo ""

    echo "⏳ Aguardando autorização..."
    echo ""

    # ------------------------------------------------------
    # AGUARDA CÓDIGO
    # ------------------------------------------------------

    while true; do

        if [ -f "$CODE_FILE" ]; then

            CODE=$(cat "$CODE_FILE")

            if [ -n "$CODE" ]; then
                break
            fi

        fi

        sleep 1

    done

    # ------------------------------------------------------
    # FINALIZA SERVIDOR
    # ------------------------------------------------------

    kill "$OAUTH_PID" 2>/dev/null || true

    # ------------------------------------------------------
    # VERIFICA ERRO
    # ------------------------------------------------------

    if [[ "$CODE" == ERROR:* ]]; then

        echo ""
        echo "❌ Erro na autorização:"
        echo "${CODE#ERROR:}"

        exit 1

    fi

    echo ""
    echo "✅ Código OAuth recebido."

    # ======================================================
    # TROCA CODE POR REFRESH TOKEN
    # ======================================================

    echo ""
    echo "🔐 Gerando Refresh Token..."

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

    # ------------------------------------------------------
    # VERIFICA RESPOSTA
    # ------------------------------------------------------

    TOKEN_ERROR=$(echo "$TOKEN_RESPONSE" | jq -r \
        '.error_description // .error // empty'
    )

    if [ -n "$TOKEN_ERROR" ]; then

        echo ""
        echo "❌ Erro ao gerar Refresh Token:"
        echo ""
        echo "$TOKEN_RESPONSE"

        exit 1

    fi

    # ------------------------------------------------------
    # EXTRAI REFRESH TOKEN
    # ------------------------------------------------------

    GOOGLE_REFRESH_TOKEN=$(echo "$TOKEN_RESPONSE" | jq -r \
        '.refresh_token // empty'
    )

    if [ -z "$GOOGLE_REFRESH_TOKEN" ]; then

        echo ""
        echo "❌ Google não retornou um Refresh Token."

        echo ""
        echo "Resposta:"
        echo "$TOKEN_RESPONSE"

        exit 1

    fi

    # ------------------------------------------------------
    # SALVA TOKEN
    # ------------------------------------------------------

    cat > "$TOKEN_FILE" <<EOF
{
    "refresh_token": "$GOOGLE_REFRESH_TOKEN"
}
EOF

    chmod 600 "$TOKEN_FILE"

    echo ""
    echo "✅ Novo Refresh Token gerado."
    echo "📁 Salvo em: $TOKEN_FILE"
}

# ==========================================================
# VERIFICA TOKEN EXISTENTE
# ==========================================================

if [ -f "$TOKEN_FILE" ]; then

    GOOGLE_REFRESH_TOKEN=$(jq -r \
        '.refresh_token // empty' \
        "$TOKEN_FILE"
    )

else

    GOOGLE_REFRESH_TOKEN=""

fi

# ==========================================================
# SE NÃO EXISTIR TOKEN, GERA
# ==========================================================

if [ -z "$GOOGLE_REFRESH_TOKEN" ]; then

    echo ""
    echo "⚠️ Refresh Token não encontrado."

    generate_google_token

    GOOGLE_REFRESH_TOKEN=$(jq -r \
        '.refresh_token // empty' \
        "$TOKEN_FILE"
    )

fi

# ==========================================================
# OBTÉM ACCESS TOKEN
# ==========================================================

echo ""
echo "🔐 Obtendo Access Token do Google..."

TOKEN_RESPONSE=$(curl -sS \
    -X POST \
    "https://oauth2.googleapis.com/token" \
    -H "Content-Type: application/x-www-form-urlencoded" \
    --data-urlencode "client_id=$GOOGLE_CLIENT_ID" \
    --data-urlencode "client_secret=$GOOGLE_CLIENT_SECRET" \
    --data-urlencode "refresh_token=$GOOGLE_REFRESH_TOKEN" \
    --data-urlencode "grant_type=refresh_token"
)

GOOGLE_ACCESS_TOKEN=$(echo "$TOKEN_RESPONSE" | jq -r \
    '.access_token // empty'
)

# ==========================================================
# SE REFRESH TOKEN ESTIVER INVÁLIDO
# ==========================================================

if [ -z "$GOOGLE_ACCESS_TOKEN" ]; then

    TOKEN_ERROR=$(echo "$TOKEN_RESPONSE" | jq -r \
        '.error // empty'
    )

    echo ""
    echo "⚠️ Não foi possível usar o Refresh Token."
    echo "Erro: $TOKEN_ERROR"

    echo ""
    echo "🔄 Será necessário autorizar novamente."

    generate_google_token

    GOOGLE_REFRESH_TOKEN=$(jq -r \
        '.refresh_token // empty' \
        "$TOKEN_FILE"
    )

    # ------------------------------------------------------
    # NOVO ACCESS TOKEN
    # ------------------------------------------------------

    echo ""
    echo "🔐 Obtendo novo Access Token..."

    TOKEN_RESPONSE=$(curl -sS \
        -X POST \
        "https://oauth2.googleapis.com/token" \
        -H "Content-Type: application/x-www-form-urlencoded" \
        --data-urlencode "client_id=$GOOGLE_CLIENT_ID" \
        --data-urlencode "client_secret=$GOOGLE_CLIENT_SECRET" \
        --data-urlencode "refresh_token=$GOOGLE_REFRESH_TOKEN" \
        --data-urlencode "grant_type=refresh_token"
    )

    GOOGLE_ACCESS_TOKEN=$(echo "$TOKEN_RESPONSE" | jq -r \
        '.access_token // empty'
    )

fi

# ==========================================================
# VERIFICA ACCESS TOKEN
# ==========================================================

if [ -z "$GOOGLE_ACCESS_TOKEN" ]; then

    echo ""
    echo "❌ Não foi possível obter o Google Access Token."

    echo ""
    echo "Resposta do Google:"
    echo "$TOKEN_RESPONSE"

    exit 1

fi

echo ""
echo "✅ Google autenticado com sucesso."

# ==========================================================
# VERIFICA APK
# ==========================================================

if [ -z "$APK_FILE" ]; then

    echo ""
    echo "❌ APK_FILE não foi definido."

    echo ""
    echo "Defina antes de executar este script:"
    echo 'APK_FILE="builds/LomaTunes-v1.0.0.apk"'

    exit 1

fi

if [ ! -f "$APK_FILE" ]; then

    echo ""
    echo "❌ APK não encontrado:"
    echo "$APK_FILE"

    exit 1

fi

# ==========================================================
# ENVIA APK PARA GOOGLE DRIVE
# ==========================================================

echo ""
echo "☁️ Enviando APK para o Google Drive..."

UPLOAD_RESPONSE=$(curl -sS \
    -X POST \
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name" \
    -H "Authorization: Bearer $GOOGLE_ACCESS_TOKEN" \
    -F "metadata={\"name\":\"LomaTunes-v${NEW_VERSION}.apk\",\"mimeType\":\"application/vnd.android.package-archive\"};type=application/json;charset=UTF-8" \
    -F "file=@$APK_FILE;type=application/vnd.android.package-archive"
)

echo ""
echo "Resposta do Google Drive:"
echo "$UPLOAD_RESPONSE"

# ==========================================================
# OBTÉM ID
# ==========================================================

FILE_ID=$(echo "$UPLOAD_RESPONSE" | jq -r \
    '.id // empty'
)

if [ -z "$FILE_ID" ]; then

    echo ""
    echo "❌ Erro ao enviar o APK para o Google Drive."

    exit 1

fi

echo ""
echo "=========================================="
echo "✅ APK ENVIADO PARA O GOOGLE DRIVE!"
echo "=========================================="

echo ""
echo "📦 Arquivo: LomaTunes-v${NEW_VERSION}.apk"
echo "🆔 ID: $FILE_ID"

# ==========================================================
# TORNA ARQUIVO PÚBLICO
# ==========================================================

echo ""
echo "🔓 Configurando acesso público..."

PERMISSION_RESPONSE=$(curl -sS \
    -X POST \
    "https://www.googleapis.com/drive/v3/files/$FILE_ID/permissions" \
    -H "Authorization: Bearer $GOOGLE_ACCESS_TOKEN" \
    -H "Content-Type: application/json" \
    -d '{
        "type": "anyone",
        "role": "reader"
    }'
)

echo ""
echo "Resposta da permissão:"
echo "$PERMISSION_RESPONSE"

PERMISSION_ERROR=$(echo "$PERMISSION_RESPONSE" | jq -r \
    '.error.message // empty'
)

if [ -n "$PERMISSION_ERROR" ]; then

    echo ""
    echo "❌ Erro ao configurar acesso público:"
    echo "$PERMISSION_ERROR"

    exit 1

fi

# ==========================================================
# CRIA LINK
# ==========================================================

APK_LINK="https://drive.google.com/file/d/$FILE_ID/view"

echo ""
echo "🔗 Link do APK:"
echo "$APK_LINK"

# ==========================================================
# ENVIA LINK POR GMAIL
# ==========================================================

echo ""
echo "📧 Enviando link do APK por e-mail..."

EMAIL_TEMP=$(mktemp)

cat > "$EMAIL_TEMP" <<EOF
From: LomaTunes <$EMAIL_REMETENTE>
To: $EMAIL_DESTINO
Subject: LomaTunes v$NEW_VERSION - Novo APK
MIME-Version: 1.0
Content-Type: text/html; charset="UTF-8"

<h2>Nova versão do LomaTunes disponível!</h2>

<p><strong>Versão:</strong> $NEW_VERSION</p>

<p><strong>Version Code:</strong> $NEW_VERSION_CODE</p>

<p>Uma nova versão do aplicativo LomaTunes foi gerada com sucesso.</p>

<p>O APK está disponível para download através do Google Drive:</p>

<p>
<a href="$APK_LINK">
📥 Baixar LomaTunes v$NEW_VERSION
</a>
</p>

<p><strong>Link do APK:</strong></p>

<p>$APK_LINK</p>

<p>Atenciosamente,<br>
LomaTunes</p>
EOF

# ==========================================================
# ENVIA E-MAIL
# ==========================================================

if EMAIL_RESPONSE=$(curl \
    --silent \
    --show-error \
    --fail \
    --url "smtp://smtp.gmail.com:587" \
    --ssl-reqd \
    --mail-from "$EMAIL_REMETENTE" \
    --mail-rcpt "$EMAIL_DESTINO" \
    --user "$EMAIL_REMETENTE:$GMAIL_APP_PASSWORD" \
    --upload-file "$EMAIL_TEMP" 2>&1
); then

    rm -f "$EMAIL_TEMP"

    echo ""
    echo "Resposta do servidor SMTP:"
    echo "$EMAIL_RESPONSE"

    echo ""
    echo "=========================================="
    echo "✅ PROCESSO CONCLUÍDO COM SUCESSO!"
    echo "=========================================="

    echo ""
    echo "📦 APK: $APK_FILE"
    echo "☁️ Google Drive: $APK_LINK"
    echo "📧 Enviado para: $EMAIL_DESTINO"

else

    rm -f "$EMAIL_TEMP"

    echo ""
    echo "❌ O APK foi enviado para o Google Drive,"
    echo "mas ocorreu um erro ao enviar o e-mail."

    echo ""
    echo "🔗 Link do APK:"
    echo "$APK_LINK"

    exit 1

fi
