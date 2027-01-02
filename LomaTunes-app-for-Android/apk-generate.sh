#!/bin/bash

# ==========================================================
# LomaTunes - Automatic APK build and upload
# Gradle local + Google Drive + Gmail SMTP
# ==========================================================

set -e

# ==========================================================
# LOAD VARIABLES FROM .ENV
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
# SETTINGS
# ==========================================================

APP_JSON="./app.json"
VERSION_GRADLE="./android/app/build.gradle"
PROFILE_JS="./src/screens/Profile.js"
APK_DIR="builds"
TOKEN_FILE=".google-token.json"

# ==========================================================
# REQUIRED VARIABLES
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
# CHECK GOOGLE TOKEN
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
# CHECK DEPENDENCIES
# ==========================================================

for COMMAND in java jq curl npx; do
    if ! command -v "$COMMAND" >/dev/null 2>&1; then
        echo ""
        echo "❌ $COMMAND não encontrado."
        exit 1
    fi
done

# ==========================================================
# CHECK GRADLE BUILD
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
# CHOOSE APK VARIANT
# ==========================================================

BUILD_VARIANT=""
BUILD_VARIANT_LABEL=""
GRADLE_ARGS=()

while [ -z "$BUILD_VARIANT" ]; do
    echo ""
    echo "Qual APK você quer gerar?"
    echo "  1) Normal"
    echo "  2) Testing (LomaAudioEngine + Crossfade nativo)"
    printf "Escolha 1 ou 2: "

    if ! read -r BUILD_CHOICE; then
        echo ""
        echo "❌ Nenhuma variante escolhida. APK não gerado."
        exit 1
    fi

    case "$BUILD_CHOICE" in
        1|normal|Normal|NORMAL)
            BUILD_VARIANT="normal"
            BUILD_VARIANT_LABEL="Normal"
            ;;
        2|testing|Testing|TESTING)
            BUILD_VARIANT="testing"
            BUILD_VARIANT_LABEL="Testing"
            GRADLE_ARGS=("-PlomaAudioEngineTesting=true")
            ;;
        *)
            echo "Opção inválida. Digite 1 para Normal ou 2 para Testing."
            ;;
    esac
done

echo ""
echo "✅ Variante escolhida: $BUILD_VARIANT_LABEL"

# ==========================================================
# UPDATE VERSION
# ==========================================================

IFS='.' read -r MAJOR MINOR PATCH <<< "$CURRENT_VERSION"

PATCH=$((PATCH + 1))

NEW_VERSION="$MAJOR.$MINOR.$PATCH"

echo ""
echo "🔄 Atualizando versão:"
echo "$CURRENT_VERSION → $NEW_VERSION"

# Update version in app.json
jq --arg version "$NEW_VERSION" \
   '.expo.version = $version' \
   "$APP_JSON" > app.json.tmp

mv app.json.tmp "$APP_JSON"

# Update versionName in build.gradle
sed -i 's/versionName ".*"/versionName "'$NEW_VERSION'"/' "$VERSION_GRADLE"

# Update version shown in Profile.js
sed -i -E "s/Versão [0-9]+\.[0-9]+\.[0-9]+/Versão $NEW_VERSION/" "$PROFILE_JS"

# ==========================================================
# UPDATE ANDROID VERSION CODE
# ==========================================================

CURRENT_VERSION_CODE=$(jq -r '.expo.android.versionCode // 0' "$APP_JSON")

NEW_VERSION_CODE=$((CURRENT_VERSION_CODE + 1))

echo ""
echo "📱 Atualizando Android versionCode:"
echo "$CURRENT_VERSION_CODE → $NEW_VERSION_CODE"

# Update versionCode in app.json
jq --argjson versionCode "$NEW_VERSION_CODE" \
   '.expo.android.versionCode = $versionCode' \
   "$APP_JSON" > app.json.tmp

mv app.json.tmp "$APP_JSON"

# Update versionCode in build.gradle
sed -i 's/versionCode [0-9]*/versionCode '$NEW_VERSION_CODE'/' "$VERSION_GRADLE"

# ==========================================================
# VALIDATE EXPO
# ==========================================================

echo ""
echo "🔍 Validando configuração do Expo..."

npx expo config --json > /dev/null

echo "✅ Configuração válida."

# ==========================================================
# CREATE BUILDS FOLDER
# ==========================================================

mkdir -p "$APK_DIR"

# ==========================================================
# START BUILD (LOCAL - GRADLE)
# ==========================================================

echo ""
echo "🏗️ Iniciando compilação local do APK (Gradle)..."
echo ""
echo "Versão: $NEW_VERSION"
echo "Version Code: $NEW_VERSION_CODE"
echo "Variante: $BUILD_VARIANT_LABEL"
echo ""

# ==========================================================
# HELPER FUNCTIONS - LOCAL BUILD PREREQUISITES
# ==========================================================

# Find a JDK 17-21 (compatible with Gradle 8.8 / AGP 8.2.1)
find_compatible_java() {
    local v

    # 1) JAVA_HOME already set and compatible
    if [ -n "$JAVA_HOME" ] && [ -x "$JAVA_HOME/bin/java" ]; then
        v=$("$JAVA_HOME/bin/java" -version 2>&1 | head -1 | sed -E 's/.*version "([0-9]+).*/\1/')
        if [[ "$v" =~ ^[0-9]+$ ]] && [ "$v" -ge 17 ] && [ "$v" -le 21 ]; then
            echo "✅ JDK $v encontrado em JAVA_HOME ($JAVA_HOME)."
            return 0
        fi
    fi

    # 2) java available on PATH
    if command -v java >/dev/null 2>&1; then
        v=$(java -version 2>&1 | head -1 | sed -E 's/.*version "([0-9]+).*/\1/')
        if [[ "$v" =~ ^[0-9]+$ ]] && [ "$v" -ge 17 ] && [ "$v" -le 21 ]; then
            JAVA_HOME=$(dirname "$(dirname "$(readlink -f "$(command -v java)")")")
            echo "✅ JDK $v encontrado no PATH ($JAVA_HOME)."
            return 0
        fi
        echo "⚠️  java atual é a versão $v; procurando JDK 17-21 em outros locais..."
    fi

    # 3) Common directories (sdkman, /usr/lib/jvm, etc.)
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

# Ensure Python 3.10 on PATH (required by Chaquopy for the build)
ensure_python_310() {
    local found="" dest=".build/python310" arch url

    # Python 3.10 already available on PATH?
    if command -v python3.10 >/dev/null 2>&1; then
        found=$(python3.10 -c 'import sys; print("%d.%d" % sys.version_info[:2])' 2>/dev/null) || found=""
    elif command -v python3 >/dev/null 2>&1; then
        found=$(python3 -c 'import sys; print("%d.%d" % sys.version_info[:2])' 2>/dev/null) || found=""
    fi

    if [ "$found" = "3.10" ]; then
        echo "✅ Python 3.10 encontrado no PATH."
        return 0
    fi

    # Select the portable runtime (python-build-standalone) for the architecture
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

    # Download portable runtime (without installing on the OS)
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

# Ensure Android SDK (ANDROID_HOME or android/local.properties)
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
# PREREQUISITES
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
# GOOGLE LOGIN (YOUTUBE ACCOUNT) CLIENT CONFIG
# ==========================================================
# Same "TVs and Limited Input devices" OAuth client the Windows build
# gets from GitHub variables/secrets. Put LOMATUNES_GOOGLE_CLIENT_ID
# and LOMATUNES_GOOGLE_CLIENT_SECRET in .env (NOT the Drive-upload
# GOOGLE_CLIENT_ID above, which is a different client). The file is
# gitignored and packaged by Chaquopy from ../shared/python/ytdlp/.
OAUTH_CLIENT_JSON="../shared/python/ytdlp/oauth-client.json"
if [ -n "$LOMATUNES_GOOGLE_CLIENT_ID" ] && [ -n "$LOMATUNES_GOOGLE_CLIENT_SECRET" ]; then
    jq -n --arg id "$LOMATUNES_GOOGLE_CLIENT_ID" --arg secret "$LOMATUNES_GOOGLE_CLIENT_SECRET" \
        '{client_id: $id, client_secret: $secret}' > "$OAUTH_CLIENT_JSON"
    echo "✅ Login Google/YouTube: oauth-client.json gerado para o APK (valores não exibidos)."
elif [ -f "$OAUTH_CLIENT_JSON" ]; then
    echo "✅ Login Google/YouTube: usando ../shared/python/ytdlp/oauth-client.json existente."
elif [ -f python/ytdlp/oauth-client.json ]; then
    # Pre-shared/python layout: the old gitignored file survives the
    # move in the working tree; migrate it so login keeps working.
    cp python/ytdlp/oauth-client.json "$OAUTH_CLIENT_JSON"
    echo "✅ Login Google/YouTube: oauth-client.json migrado de python/ytdlp/ para ../shared/python/ytdlp/."
else
    echo "⚠️  Login Google/YouTube ficará indisponível neste APK: defina LOMATUNES_GOOGLE_CLIENT_ID e LOMATUNES_GOOGLE_CLIENT_SECRET no .env (cliente OAuth TVs and Limited Input devices, o mesmo do Windows)."
fi

# ==========================================================
# RUN LOCAL GRADLE BUILD
# ==========================================================

echo ""
echo "🚧 Parando daemons antigos do Gradle (para garantir o ambiente correto)..."
(cd android && ./gradlew --stop >/dev/null 2>&1 || true)

echo ""
echo "🚧 Rodando: ./gradlew :app:assembleRelease ${GRADLE_ARGS[*]}"
(cd android && ./gradlew :app:assembleRelease "${GRADLE_ARGS[@]}") || {
    echo ""
    echo "❌ O build local falhou."
    exit 1
}

echo ""
echo "✅ Build concluída com sucesso!"

# ==========================================================
# COPY GENERATED APK
# ==========================================================

LOCAL_APK="android/app/build/outputs/apk/release/app-release.apk"

if [ ! -f "$LOCAL_APK" ]; then
    echo ""
    echo "❌ APK não encontrado em: $LOCAL_APK"
    exit 1
fi

if [ "$BUILD_VARIANT" = "testing" ]; then
    APK_FILE="$APK_DIR/LomaTunes-v$NEW_VERSION-Testing.apk"
else
    APK_FILE="$APK_DIR/LomaTunes-v$NEW_VERSION.apk"
fi

cp "$LOCAL_APK" "$APK_FILE"
APK_BASENAME=$(basename "$APK_FILE")

echo ""
echo "✅ APK gerado:"
echo "$APK_FILE"

# ==========================================================
# PUBLISH FOR ANDROID "VERIFICAR ATUALIZAÇÕES" (OPTIONAL)
# ==========================================================
# The app reads manifest-<variant>.json from the fixed apkupdate
# branch on GitHub and downloads the APK next to it, hash
# checked, before opening the system installer. Publishing
# replaces that branch with a single commit holding the latest
# APK of each variant, so history never accumulates old APKs.
# Failure here never undoes the generated APK.

publish_apk_update() {
    local sha256 size manifest_name tmpdir remote_url
    sha256=$(sha256sum "$APK_FILE" | awk '{print $1}')
    size=$(stat -c%s "$APK_FILE")
    manifest_name="manifest-$BUILD_VARIANT.json"
    remote_url=$(git -C .. remote get-url origin 2>/dev/null || true)
    if [ -z "$remote_url" ]; then
        echo "⚠️  Sem remote git: atualização do Android não publicada."
        return 1
    fi
    tmpdir=$(mktemp -d)
    if git clone --quiet --depth 1 --branch apkupdate \
            "$remote_url" "$tmpdir/repo" 2>/dev/null; then
        echo "✅ Branch apkupdate encontrada; atualizando a variante $BUILD_VARIANT_LABEL."
    else
        echo "ℹ️  Branch apkupdate ainda não existe; criando."
        mkdir -p "$tmpdir/repo"
        git -C "$tmpdir/repo" init --quiet -b apkupdate
        git -C "$tmpdir/repo" remote add origin "$remote_url"
    fi
    # Drop this variant's previous APK; the other variant stays.
    if [ "$BUILD_VARIANT" = "testing" ]; then
        rm -f "$tmpdir/repo"/LomaTunes-v*-Testing.apk
    else
        for old in "$tmpdir/repo"/LomaTunes-v*.apk; do
            case "$old" in *-Testing.apk) ;; *) rm -f "$old" ;; esac
        done
    fi
    cp "$APK_FILE" "$tmpdir/repo/$APK_BASENAME"
    jq -n \
        --arg variant "$BUILD_VARIANT" \
        --arg version "$NEW_VERSION" \
        --argjson versionCode "$NEW_VERSION_CODE" \
        --arg file "$APK_BASENAME" \
        --arg sha256 "$sha256" \
        --argjson size "$size" \
        '{format: 1, variant: $variant, version: $version,
          versionCode: $versionCode, file: $file,
          sha256: $sha256, size: $size}' \
        > "$tmpdir/repo/$manifest_name"
    git -C "$tmpdir/repo" add -A
    git -C "$tmpdir/repo" \
        -c user.name="$(git -C .. config user.name || echo Davixdsh)" \
        -c user.email="$(git -C .. config user.email || echo 232292695+Davixdsh@users.noreply.github.com)" \
        commit --quiet --amend -m "apkupdate: LomaTunes v$NEW_VERSION $BUILD_VARIANT_LABEL" \
        2>/dev/null || git -C "$tmpdir/repo" \
        -c user.name="$(git -C .. config user.name || echo Davixdsh)" \
        -c user.email="$(git -C .. config user.email || echo 232292695+Davixdsh@users.noreply.github.com)" \
        commit --quiet -m "apkupdate: LomaTunes v$NEW_VERSION $BUILD_VARIANT_LABEL"
    if git -C "$tmpdir/repo" push --quiet --force origin HEAD:apkupdate; then
        echo "✅ Publicado no GitHub (branch apkupdate): $APK_BASENAME + $manifest_name"
        echo "   O Verificar atualizações do Android já enxerga a v$NEW_VERSION."
    else
        echo "⚠️  Não consegui publicar no GitHub; o APK gerado continua válido."
        rm -rf "$tmpdir"
        return 1
    fi
    rm -rf "$tmpdir"
}

echo ""
printf "Publicar no GitHub para o Verificar atualizações do Android? (s/n): "
if read -r PUBLISH_CHOICE; then
    case "$PUBLISH_CHOICE" in
        s|S|sim|Sim|SIM)
            publish_apk_update || true
            ;;
        *)
            echo "ℹ️  Não publicado; o aplicativo não verá esta versão como atualização."
            ;;
    esac
fi

# ==========================================================
# Google OAuth + Google Drive + Gmail
# ==========================================================

set -e



echo ""
echo "=========================================="
echo "     LomaTunes - Google Drive Upload"
echo "=========================================="

# ==========================================================
# SETTINGS
# ==========================================================

TOKEN_FILE=".google-token.json"
CODE_FILE="/tmp/lomatunes-oauth-code.txt"

OAUTH_PORT=8080
REDIRECT_URI="https://cuddly-space-spork-g4w9vg6vg6j4hw955-8080.app.github.dev/"

# ==========================================================
# CHECK REQUIRED VARIABLES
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
# SHOW SAFE CLIENT ID INFORMATION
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
# CHECK DEPENDENCIES
# ==========================================================

for COMMAND in jq curl python3; do

    if ! command -v "$COMMAND" >/dev/null 2>&1; then

        echo ""
        echo "❌ $COMMAND não encontrado."
        exit 1

    fi

done

# ==========================================================
# FUNCTION TO GENERATE A NEW TOKEN
# ==========================================================

generate_google_token() {

    echo ""
    echo "=========================================="
    echo "🔐 NOVA AUTORIZAÇÃO DO GOOGLE"
    echo "=========================================="

    rm -f "$CODE_FILE"

    # ------------------------------------------------------
    # BUILD AUTHORIZATION URL
    # ------------------------------------------------------

    AUTH_URL="https://accounts.google.com/o/oauth2/v2/auth?client_id=${GOOGLE_CLIENT_ID}&redirect_uri=${REDIRECT_URI}&response_type=code&scope=https://www.googleapis.com/auth/drive&access_type=offline&prompt=consent"

    echo ""
    echo "🌐 Servidor OAuth:"
    echo "$https://cuddly-space-spork-g4w9vg6vg6j4hw955-8$OAUTH_PORT.app.github.dev/"
    echo ""

    # ------------------------------------------------------
    # START LOCAL SERVER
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
        # AUTHORIZATION COMPLETE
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
        # ERROR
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
        # HOME PAGE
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
    # SHOW LINK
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
    # WAIT FOR CODE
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
    # STOP SERVER
    # ------------------------------------------------------

    kill "$OAUTH_PID" 2>/dev/null || true

    # ------------------------------------------------------
    # CHECK FOR ERROR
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
    # EXCHANGE CODE FOR REFRESH TOKEN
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
    # CHECK RESPONSE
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
    # EXTRACT REFRESH TOKEN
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
    # SAVE TOKEN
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
# CHECK EXISTING TOKEN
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
# IF NO TOKEN EXISTS, GENERATE ONE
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
# GET ACCESS TOKEN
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
# IF THE REFRESH TOKEN IS INVALID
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
    # NEW ACCESS TOKEN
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
# CHECK ACCESS TOKEN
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
# CHECK APK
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
# UPLOAD APK TO GOOGLE DRIVE
# ==========================================================

echo ""
echo "☁️ Enviando APK para o Google Drive..."

UPLOAD_RESPONSE=$(curl -sS \
    -X POST \
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name" \
    -H "Authorization: Bearer $GOOGLE_ACCESS_TOKEN" \
    -F "metadata={\"name\":\"${APK_BASENAME}\",\"mimeType\":\"application/vnd.android.package-archive\"};type=application/json;charset=UTF-8" \
    -F "file=@$APK_FILE;type=application/vnd.android.package-archive"
)

echo ""
echo "Resposta do Google Drive:"
echo "$UPLOAD_RESPONSE"

# ==========================================================
# GET ID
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
echo "📦 Arquivo: $APK_BASENAME"
echo "🆔 ID: $FILE_ID"

# ==========================================================
# MAKE FILE PUBLIC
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
# CREATE LINK
# ==========================================================

APK_LINK="https://drive.google.com/file/d/$FILE_ID/view"

echo ""
echo "🔗 Link do APK:"
echo "$APK_LINK"

# ==========================================================
# SEND LINK VIA GMAIL
# ==========================================================

echo ""
echo "📧 Enviando link do APK por e-mail..."

EMAIL_TEMP=$(mktemp)

cat > "$EMAIL_TEMP" <<EOF
From: LomaTunes <$EMAIL_REMETENTE>
To: $EMAIL_DESTINO
Subject: LomaTunes v$NEW_VERSION $BUILD_VARIANT_LABEL - Novo APK
MIME-Version: 1.0
Content-Type: text/html; charset="UTF-8"

<h2>Nova versão do LomaTunes disponível!</h2>

<p><strong>Versão:</strong> $NEW_VERSION</p>

<p><strong>Version Code:</strong> $NEW_VERSION_CODE</p>

<p><strong>Variante:</strong> $BUILD_VARIANT_LABEL</p>

<p>Uma nova versão do aplicativo LomaTunes foi gerada com sucesso.</p>

<p>O APK está disponível para download através do Google Drive:</p>

<p>
<a href="$APK_LINK">
📥 Baixar LomaTunes v$NEW_VERSION $BUILD_VARIANT_LABEL
</a>
</p>

<p><strong>Link do APK:</strong></p>

<p>$APK_LINK</p>

<p>Atenciosamente,<br>
LomaTunes</p>
EOF

# ==========================================================
# SEND EMAIL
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
