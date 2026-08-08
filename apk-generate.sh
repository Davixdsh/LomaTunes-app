#!/bin/bash


# ==========================================================
# OBTÉM REFRESH TOKEN DO GOOGLE
# ==========================================================

GOOGLE_REFRESH_TOKEN=$(jq -r '.refresh_token // empty' ".google-token.json")

if [ -z "$GOOGLE_REFRESH_TOKEN" ]; then
    echo ""
    echo "❌ Refresh Token não encontrado em .google-token.json."
    exit 1
fi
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
    -F "metadata={\"name\":\"LomaTunes-v1.0.14.apk\",\"mimeType\":\"application/vnd.android.package-archive\"};type=application/json;charset=UTF-8" \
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
I’m 
