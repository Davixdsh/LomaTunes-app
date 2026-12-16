#!/bin/bash

set -e

# ==========================================
# CONFIGURATION
# ==========================================

SOURCE="assets/icon.png"
RES_DIR="android/app/src/main/res"

# ==========================================
# CHECKS
# ==========================================

if [ ! -f "$SOURCE" ]; then
    echo "❌ Erro: ícone não encontrado em:"
    echo "$SOURCE"
    exit 1
fi

if ! command -v convert &> /dev/null; then
    echo "❌ Erro: o comando 'convert' não foi encontrado."
    echo "Instale o ImageMagick antes de continuar."
    exit 1
fi

echo "🔄 Atualizando ícones Android..."
echo ""

# ==========================================
# FUNCTION TO GENERATE BOTH ICONS
# ==========================================

generate_icons() {
    FOLDER=$1
    SIZE=$2

    echo "📱 Atualizando $FOLDER ($SIZE)..."

    convert "$SOURCE" -resize "$SIZE" \
        "$RES_DIR/$FOLDER/ic_launcher.png"

    convert "$SOURCE" -resize "$SIZE" \
        "$RES_DIR/$FOLDER/ic_launcher_round.png"
}

# ==========================================
# GENERATE ICONS AT ALL DENSITIES
# ==========================================

generate_icons "mipmap-mdpi" "48x48"

generate_icons "mipmap-hdpi" "72x72"

generate_icons "mipmap-xhdpi" "96x96"

generate_icons "mipmap-xxhdpi" "144x144"

generate_icons "mipmap-xxxhdpi" "192x192"

# ==========================================
# END
# ==========================================

echo ""
echo "✅ Todos os ícones foram atualizados com sucesso!"
echo ""
echo "Arquivos atualizados:"
echo "  ✓ ic_launcher.png"
echo "  ✓ ic_launcher_round.png"