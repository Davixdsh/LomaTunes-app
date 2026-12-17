"""Offline reading aids. Original lyrics/timestamps remain authoritative."""
import re
import unicodedata

_japanese = None
_korean = None


def romanize_lines(lines, language="auto"):
    global _japanese, _korean
    if not isinstance(lines, list) or len(lines) > 2000 or any(not isinstance(line, str) for line in lines):
        return {"success": False, "code": "INVALID_LYRICS", "error": "Linhas de letra inválidas."}
    if sum(len(line) for line in lines) > 80000:
        return {"success": False, "code": "LYRICS_TOO_LARGE", "error": "Letra excede o limite de romanização."}
    text = "\n".join(lines)
    selected = language if language in ("ja", "ko", "zh") else (
        "ko" if re.search(r"[가-힣]", text) else "ja" if re.search(r"[ぁ-んァ-ヶ]", text) else "zh" if re.search(r"[一-鿿]", text) else "generic" if any(char.isalpha() and 'LATIN' not in unicodedata.name(char, '') for char in text) else "original")
    try:
        if selected == "ja":
            from pykakasi import kakasi
            if _japanese is None:
                _japanese = kakasi()

            def convert(line):
                return " ".join(item["hepburn"] for item in _japanese.convert(line)).strip()
        elif selected == "ko":
            from hangul_romanize import Transliter
            from hangul_romanize.rule import academic
            if _korean is None:
                _korean = Transliter(academic)
            convert = _korean.translit
        elif selected == "zh":
            from pypinyin import lazy_pinyin, Style

            def convert(line):
                return " ".join(lazy_pinyin(line, style=Style.NORMAL)).strip()
        elif selected == 'generic':
            from unidecode import unidecode

            def convert(line):
                return unidecode(line, errors='preserve')
        else:
            convert = str
        return {"success": True, "language": selected, "lines": [convert(line) for line in lines]}
    except ImportError as error:
        return {"success": False, "code": "ROMANIZATION_DEPENDENCY_MISSING", "error": f"Romanização não incluída neste build: {error.name}"}
    except Exception as error:
        return {"success": False, "code": "ROMANIZATION_ERROR", "error": type(error).__name__}
