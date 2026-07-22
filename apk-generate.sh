#!/bin/bash

# ==========================================================
# LomaTunes - Build automático e envio do APK
# Expo/EAS + Google Drive + Gmail SMTP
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

for COMMAND in eas jq curl npx; do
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
# INICIA BUILD
# ==========================================================

echo ""
echo "🏗️ Iniciando compilação do APK..."
echo ""
echo "Versão: $NEW_VERSION"
echo "Version Code: $NEW_VERSION_CODE"
echo ""

BUILD_OUTPUT=$(eas build \
    --platform android \
    --profile preview \
    --non-interactive \
    --wait \
    --json)

echo "$BUILD_OUTPUT" > build-result.json

# ==========================================================
# OBTÉM ID DA BUILD
# ==========================================================

BUILD_ID=$(echo "$BUILD_OUTPUT" | jq -r '.[0].id // .id // empty')

if [ -z "$BUILD_ID" ]; then
    echo ""
    echo "❌ Não foi possível obter o ID da build."
    exit 1
fi

echo ""
echo "✅ Build concluída!"
echo "Build ID: $BUILD_ID"

# ==========================================================
# OBTÉM URL DO APK
# ==========================================================

APK_URL=$(echo "$BUILD_OUTPUT" | jq -r '.[0].artifacts.buildUrl // .artifacts.buildUrl // empty')

if [ -z "$APK_URL" ]; then
    echo ""
    echo "❌ Não foi possível obter a URL do APK."
    exit 1
fi

# ==========================================================
# BAIXA APK
# ==========================================================

echo ""
echo "📥 Baixando APK..."

APK_FILE="$APK_DIR/LomaTunes-v$NEW_VERSION.apk"

curl -fL "$APK_URL" -o "$APK_FILE"

if [ ! -f "$APK_FILE" ]; then
    echo ""
    echo "❌ Falha ao baixar o APK."
    exit 1
fi

echo ""
echo "✅ APK baixado:"
echo "$APK_FILE"

# ==========================================================
# OBTÉM NOVO ACCESS TOKEN DO GOOGLE
# ==========================================================

echo ""
echo "🔐 Obtendo novo Access Token do Google..."

TOKEN_RESPONSE=$(curl -sS \
    -X POST \
    "https://oauth2.googleapis.com/token" \
    -H "Content-Type: application/x-www-form-urlencoded" \
    --data-urlencode "client_id=$GOOGLE_CLIENT_ID" \
    --data-urlencode "client_secret=$GOOGLE_CLIENT_SECRET" \
    --data-urlencode "refresh_token=$GOOGLE_REFRESH_TOKEN" \
    --data-urlencode "grant_type=refresh_token")

GOOGLE_ACCESS_TOKEN=$(echo "$TOKEN_RESPONSE" | jq -r '.access_token // empty')

if [ -z "$GOOGLE_ACCESS_TOKEN" ]; then
    echo ""
    echo "❌ Não foi possível obter o Google Access Token."
    echo ""
    echo "Resposta:"
    echo "$TOKEN_RESPONSE"
    exit 1
fi

echo "✅ Novo Access Token obtido."

# ==========================================================
# ENVIA APK PARA GOOGLE DRIVE
# ==========================================================

echo ""
echo "☁️ Enviando APK para o Google Drive..."

UPLOAD_RESPONSE=$(curl -sS \
    -X POST \
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name" \
    -H "Authorization: Bearer $GOOGLE_ACCESS_TOKEN" \
    -F "metadata={\"name\":\"LomaTunes-v$NEW_VERSION.apk\",\"mimeType\":\"application/vnd.android.package-archive\"};type=application/json;charset=UTF-8" \
    -F "file=@$APK_FILE;type=application/vnd.android.package-archive")

echo ""
echo "Resposta do Google Drive:"
echo "$UPLOAD_RESPONSE"

FILE_ID=$(echo "$UPLOAD_RESPONSE" | jq -r '.id // empty')

if [ -z "$FILE_ID" ]; then
    echo ""
    echo "❌ Erro ao enviar o APK para o Google Drive."
    exit 1
fi

echo ""
echo "✅ APK enviado para o Google Drive."
echo "🆔 ID do arquivo: $FILE_ID"

# ==========================================================
# TORNA ARQUIVO PÚBLICO
# ==========================================================

echo ""
echo "🔓 Configurando acesso público ao arquivo..."

PERMISSION_RESPONSE=$(curl -sS \
    -X POST \
    "https://www.googleapis.com/drive/v3/files/$FILE_ID/permissions" \
    -H "Authorization: Bearer $GOOGLE_ACCESS_TOKEN" \
    -H "Content-Type: application/json" \
    -d '{
        "type": "anyone",
        "role": "reader"
    }')

echo ""
echo "Resposta da permissão:"
echo "$PERMISSION_RESPONSE"

PERMISSION_ERROR=$(echo "$PERMISSION_RESPONSE" | jq -r '.error.message // empty')

if [ -n "$PERMISSION_ERROR" ]; then
    echo ""
    echo "❌ Erro ao configurar o acesso público:"
    echo "$PERMISSION_ERROR"
    exit 1
fi

# ==========================================================
# CRIA LINK DO APK
# ==========================================================

APK_LINK="https://drive.google.com/file/d/$FILE_ID/view"

echo ""
echo "=========================================="
echo "✅ APK ENVIADO PARA O GOOGLE DRIVE!"
echo "=========================================="
echo ""
echo "📦 Arquivo: LomaTunes-v$NEW_VERSION.apk"
echo "🔗 Link: $APK_LINK"

# ==========================================================
# ENVIO DO LINK PELO GMAIL SMTP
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
# ENVIA E-MAIL PELO SMTP DO GMAIL
# ==========================================================

if EMAIL_RESPONSE=$(curl --silent --show-error --fail \
    --url "smtp://smtp.gmail.com:587" \
    --ssl-reqd \
    --mail-from "$EMAIL_REMETENTE" \
    --mail-rcpt "$EMAIL_DESTINO" \
    --user "$EMAIL_REMETENTE:$GMAIL_APP_PASSWORD" \
    --upload-file "$EMAIL_TEMP" 2>&1); then

    rm -f "$EMAIL_TEMP"

    echo ""
    echo "Resposta do servidor SMTP:"
    echo "$EMAIL_RESPONSE"

    echo ""
    echo "=========================================="
    echo "✅ PROCESSO CONCLUÍDO COM SUCESSO!"
    echo "=========================================="
    echo ""
    echo "📦 Versão: $NEW_VERSION"
    echo "📱 APK: $APK_FILE"
    echo "☁️ Google Drive: $APK_LINK"
    echo "📧 Link enviado para: $EMAIL_DESTINO"

else

    rm -f "$EMAIL_TEMP"

    echo ""
    echo "❌ O APK foi enviado para o Google Drive,"
    echo "mas houve erro ao enviar o e-mail."

    echo ""
    echo "🔗 Link do APK:"
    echo "$APK_LINK"

    exit 1

fi
