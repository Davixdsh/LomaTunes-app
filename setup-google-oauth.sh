#!/bin/bash

# ==========================================================
# LomaTunes - Configuração inicial do Google OAuth
# Gera e salva o Refresh Token do Google Drive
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

for COMMAND in curl jq; do
    if ! command -v "$COMMAND" >/dev/null 2>&1; then
        echo ""
        echo "❌ $COMMAND não está instalado."

        if [ "$COMMAND" = "jq" ]; then
            echo ""
            echo "Instale com:"
            echo "sudo apt update && sudo apt install jq -y"
        fi

        exit 1
    fi
done

# ==========================================================
# CONFIGURAÇÕES
# ==========================================================

TOKEN_FILE=".google-token.json"

# IMPORTANTE:
# Este Redirect URI deve ser exatamente o mesmo configurado
# no seu OAuth Client do Google.
REDIRECT_URI="http://localhost:8080"

SCOPE="https://www.googleapis.com/auth/drive"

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
# GERA URL DE AUTORIZAÇÃO
# ==========================================================

AUTH_URL="https://accounts.google.com/o/oauth2/v2/auth?client_id=${GOOGLE_CLIENT_ID}&redirect_uri=${REDIRECT_URI}&response_type=code&scope=${SCOPE}&access_type=offline&prompt=consent"

echo ""
echo "🌐 Abra esta URL no navegador:"
echo ""
echo "$AUTH_URL"
echo ""

echo "1. Faça login na sua conta Google."
echo "2. Autorize o acesso ao Google Drive."
echo "3. Depois da autorização, copie o código OAuth."
echo ""

read -r -p "Cole o authorization code aqui: " AUTHORIZATION_CODE

if [ -z "$AUTHORIZATION_CODE" ]; then
    echo ""
    echo "❌ Authorization code não informado."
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
    --data-urlencode "code=$AUTHORIZATION_CODE" \
    --data-urlencode "client_id=$GOOGLE_CLIENT_ID" \
    --data-urlencode "client_secret=$GOOGLE_CLIENT_SECRET" \
    --data-urlencode "redirect_uri=$REDIRECT_URI" \
    --data-urlencode "grant_type=authorization_code")

echo ""
echo "Resposta recebida."

ERROR_MESSAGE=$(echo "$TOKEN_RESPONSE" | jq -r '.error_description // .error // empty')

if [ -n "$ERROR_MESSAGE" ]; then
    echo ""
    echo "❌ Erro ao obter tokens:"
    echo "$ERROR_MESSAGE"
    exit 1
fi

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
# SALVA O REFRESH TOKEN
# ==========================================================

cat > "$TOKEN_FILE" <<EOF
{
    "refresh_token": "$GOOGLE_REFRESH_TOKEN"
}
EOF

chmod 600 "$TOKEN_FILE"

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
