#!/bin/bash

# ==========================================================
# LomaTunes - Build automático e envio do APK por e-mail
# ==========================================================

set -e

echo "=========================================="
echo "       LomaTunes APK Builder"
echo "=========================================="

# ==========================================================
# CONFIGURAÇÕES
# ==========================================================

APP_JSON="app.json"
APK_DIR="builds"

# E-mail que receberá o APK
EMAIL_DESTINO="${EMAIL_DESTINO}"

# Remetente configurado no Resend
EMAIL_REMETENTE="${EMAIL_REMETENTE}"

# API Key do Resend
RESEND_API_KEY="${RESEND_API_KEY}"

# ==========================================================
# VERIFICAÇÕES
# ==========================================================

if [ -z "$RESEND_API_KEY" ]; then
    echo "❌ ERRO: RESEND_API_KEY não configurada."
    echo ""
    echo "Execute:"
    echo 'export RESEND_API_KEY="sua_api_key"'
    exit 1
fi

if [ -z "$EMAIL_DESTINO" ]; then
    echo "❌ ERRO: EMAIL_DESTINO não configurado."
    echo ""
    echo "Execute:"
    echo 'export EMAIL_DESTINO="seuemail@email.com"'
    exit 1
fi

if [ -z "$EMAIL_REMETENTE" ]; then
    echo "❌ ERRO: EMAIL_REMETENTE não configurado."
    echo ""
    echo "Execute:"
    echo 'export EMAIL_REMETENTE="LomaTunes <noreply@seudominio.com>"'
    exit 1
fi

if ! command -v eas >/dev/null 2>&1; then
    echo "❌ EAS CLI não encontrado."
    echo "Instale com:"
    echo "npm install -g eas-cli"
    exit 1
fi

if ! command -v jq >/dev/null 2>&1; then
    echo "❌ jq não está instalado."
    echo "Instale com:"
    echo "sudo apt update && sudo apt install jq -y"
    exit 1
fi

# ==========================================================
# VERIFICAÇÃO DO APP.JSON
# ==========================================================

if [ ! -f "$APP_JSON" ]; then
    echo "❌ app.json não encontrado."
    exit 1
fi

echo ""
echo "📦 Lendo versão atual..."

CURRENT_VERSION=$(jq -r '.expo.version' "$APP_JSON")

if [ "$CURRENT_VERSION" = "null" ]; then
    echo "❌ A versão não foi encontrada no app.json."
    exit 1
fi

echo "Versão atual: $CURRENT_VERSION"

# ==========================================================
# ATUALIZAÇÃO DA VERSÃO
# ==========================================================

IFS='.' read -r MAJOR MINOR PATCH <<< "$CURRENT_VERSION"

PATCH=$((PATCH + 1))

NEW_VERSION="$MAJOR.$MINOR.$PATCH"

echo ""
echo "🔄 Atualizando versão:"
echo "$CURRENT_VERSION → $NEW_VERSION"

jq --arg version "$NEW_VERSION" \
   '.expo.version = $version' \
   "$APP_JSON" > app.json.tmp

mv app.json.tmp "$APP_JSON"

# ==========================================================
# ATUALIZAÇÃO DO VERSIONCODE ANDROID
# ==========================================================

CURRENT_VERSION_CODE=$(jq -r '.expo.android.versionCode // 0' "$APP_JSON")

if [ "$CURRENT_VERSION_CODE" = "null" ]; then
    CURRENT_VERSION_CODE=0
fi

NEW_VERSION_CODE=$((CURRENT_VERSION_CODE + 1))

echo ""
echo "📱 Atualizando Android versionCode:"
echo "$CURRENT_VERSION_CODE → $NEW_VERSION_CODE"

jq --argjson versionCode "$NEW_VERSION_CODE" \
   '.expo.android.versionCode = $versionCode' \
   "$APP_JSON" > app.json.tmp

mv app.json.tmp "$APP_JSON"

# ==========================================================
# VALIDAÇÃO DO EXPO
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
# INICIA O BUILD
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
# OBTÉM O ID DA BUILD
# ==========================================================

BUILD_ID=$(echo "$BUILD_OUTPUT" | jq -r '.[0].id // .id')

if [ -z "$BUILD_ID" ] || [ "$BUILD_ID" = "null" ]; then
    echo "❌ Não foi possível obter o ID da build."
    exit 1
fi

echo ""
echo "✅ Build concluída!"
echo "Build ID: $BUILD_ID"

# ==========================================================
# OBTÉM A URL DO APK
# ==========================================================

APK_URL=$(echo "$BUILD_OUTPUT" | jq -r '.[0].artifacts.buildUrl // .artifacts.buildUrl')

if [ -z "$APK_URL" ] || [ "$APK_URL" = "null" ]; then
    echo "❌ Não foi possível obter a URL do APK."
    exit 1
fi

echo ""
echo "📥 Baixando APK..."

APK_FILE="$APK_DIR/LomaTunes-v$NEW_VERSION.apk"

curl -L "$APK_URL" -o "$APK_FILE"

if [ ! -f "$APK_FILE" ]; then
    echo "❌ Falha ao baixar o APK."
    exit 1
fi

echo "✅ APK baixado:"
echo "$APK_FILE"

# ==========================================================
# ENVIA O APK POR E-MAIL
# ==========================================================


echo "📧 Enviando APK por e-mail via SMTP do Gmail..."

# Configurações SMTP do Gmail
GMAIL_SMTP="smtp://smtp.gmail.com:587"
GMAIL_USUARIO="$EMAIL_REMETENTE"
GMAIL_SENHA="$GMAIL_APP_PASSWORD"

# Codifica o APK em Base64
APK_BASE64=$(base64 -w 0 "$APK_FILE")

# Cria o e-mail MIME temporário
EMAIL_TEMP=$(mktemp)

cat > "$EMAIL_TEMP" <<EOF
From: $EMAIL_REMETENTE
To: $EMAIL_DESTINO
Subject: LomaTunes v$NEW_VERSION - Novo APK
MIME-Version: 1.0
Content-Type: multipart/mixed; boundary="BOUNDARY"

--BOUNDARY
Content-Type: text/html; charset="UTF-8"

<h2>Nova versão do LomaTunes disponível!</h2>
<p><strong>Versão:</strong> $NEW_VERSION</p>
<p><strong>Version Code:</strong> $NEW_VERSION_CODE</p>
<p>O APK está anexado a este e-mail.</p>

--BOUNDARY
Content-Type: application/vnd.android.package-archive
Content-Disposition: attachment; filename="LomaTunes-v$NEW_VERSION.apk"
Content-Transfer-Encoding: base64

$APK_BASE64

--BOUNDARY--
EOF

# Envia usando SMTP do Gmail
EMAIL_RESPONSE=$(curl --silent --show-error \
    --url "$GMAIL_SMTP" \
    --ssl-reqd \
    --mail-from "$GMAIL_REMETENTE" \
    --mail-rcpt "$EMAIL_DESTINO" \
    --user "$GMAIL_USUARIO:$GMAIL_APP_PASSWORD" \
    --upload-file "$EMAIL_TEMP" 2>&1)

# Remove o arquivo temporário
rm -f "$EMAIL_TEMP"

echo ""

echo "Resposta do servidor SMTP:"
echo "$EMAIL_RESPONSE"

if [ $? -eq 0 ]; then

    echo ""

    echo "=========================================="

    echo "✅ PROCESSO CONCLUÍDO COM SUCESSO!"

    echo "=========================================="

    echo ""

    echo "📦 Versão: $NEW_VERSION"

    echo "📱 APK: $APK_FILE"

    echo "📧 Enviado para: $EMAIL_DESTINO"

else

    echo ""

    echo "❌ O APK foi gerado, mas houve erro ao enviar o e-mail."

    exit 1

fi