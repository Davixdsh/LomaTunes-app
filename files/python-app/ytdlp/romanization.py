"""Offline reading aids using only the Python standard library.

Provider-supplied transliteration (lyricsEngine) remains preferred and is
handled JS-side before this fallback is called. Without dictionary data,
kanji/hanzi cannot be romanized honestly, so those return unavailable and
the UI keeps the original text instead of inventing readings.
"""
import re
import unicodedata

_KANA = {
    "あ":"a","い":"i","う":"u","え":"e","お":"o","か":"ka","き":"ki","く":"ku","け":"ke","こ":"ko",
    "さ":"sa","し":"shi","す":"su","せ":"se","そ":"so","た":"ta","ち":"chi","つ":"tsu","て":"te","と":"to",
    "な":"na","に":"ni","ぬ":"nu","ね":"ne","の":"no","は":"ha","ひ":"hi","ふ":"fu","へ":"he","ほ":"ho",
    "ま":"ma","み":"mi","む":"mu","め":"me","も":"mo","や":"ya","ゆ":"yu","よ":"yo",
    "ら":"ra","り":"ri","る":"ru","れ":"re","ろ":"ro","わ":"wa","を":"wo","ん":"n",
    "が":"ga","ぎ":"gi","ぐ":"gu","げ":"ge","ご":"go","ざ":"za","じ":"ji","ず":"zu","ぜ":"ze","ぞ":"zo",
    "だ":"da","ぢ":"ji","づ":"zu","で":"de","ど":"do","ば":"ba","び":"bi","ぶ":"bu","べ":"be","ぼ":"bo",
    "ぱ":"pa","ぴ":"pi","ぷ":"pu","ぺ":"pe","ぽ":"po","ぁ":"a","ぃ":"i","ぅ":"u","ぇ":"e","ぉ":"o",
    "ゃ":"ya","ゅ":"yu","ょ":"yo","ゎ":"wa",
}
_KANA_COMBO = {
    "きゃ":"kya","きゅ":"kyu","きょ":"kyo","しゃ":"sha","しゅ":"shu","しょ":"sho",
    "ちゃ":"cha","ちゅ":"chu","ちょ":"cho","にゃ":"nya","にゅ":"nyu","にょ":"nyo",
    "ひゃ":"hya","ひゅ":"hyu","ひょ":"hyo","みゃ":"mya","みゅ":"myu","みょ":"myo",
    "りゃ":"rya","りゅ":"ryu","りょ":"ryo","ぎゃ":"gya","ぎゅ":"gyu","ぎょ":"gyo",
    "じゃ":"ja","じゅ":"ju","じょ":"jo","ぢゃ":"ja","ぢゅ":"ju","ぢょ":"jo",
    "びゃ":"bya","びゅ":"byu","びょ":"byo","ぴゃ":"pya","ぴゅ":"pyu","ぴょ":"pyo",
    "ふぁ":"fa","ふぃ":"fi","ふぇ":"fe","ふぉ":"fo","うぃ":"wi","うぇ":"we","うぉ":"wo",
    "てぃ":"ti","でぃ":"di","とぅ":"tu","どぅ":"du","しぇ":"she","ちぇ":"che","じぇ":"je",
}
for _h, _r in list(_KANA.items()):
    _KANA[chr(ord(_h) + 0x60)] = _r
for _h, _r in list(_KANA_COMBO.items()):
    _KANA_COMBO["".join(chr(ord(c) + 0x60) for c in _h)] = _r

def _romanize_kana(line):
    out, i, geminate = [], 0, False
    while i < len(line):
        pair = line[i:i+2]
        char = line[i]
        if char in "っッ":
            geminate = True
            i += 1
            continue
        if char == "ー":
            if out and out[-1] and out[-1][-1] in "aiueo":
                out.append(out[-1][-1])
            i += 1
            continue
        value = _KANA_COMBO.get(pair)
        step = 2 if value else 1
        if not value:
            value = _KANA.get(char)
        if value:
            if geminate and value[0] not in "aiueon":
                value = ("t" if value.startswith("ch") else value[0]) + value
            geminate = False
            out.append(value)
            i += step
        else:
            out.append(char)
            i += 1
    return "".join(out)

# Revised Romanization jamo tables (initial / medial / final).
_CHO = ["g","kk","n","d","tt","r","m","b","pp","s","ss","","j","jj","ch","k","t","p","h"]
_JUNG = ["a","ae","ya","yae","eo","e","yeo","ye","o","wa","wae","oe","yo","u","wo","we","wi","yu","eu","ui","i"]
_JONG = ["","k","k","ks","n","nj","nh","t","l","lg","lm","lb","ls","lt","lp","lh","m","p","ps","t","t","ng","t","t","k","t","p","t"]

def _romanize_hangul(line):
    out = []
    for char in line:
        code = ord(char)
        if 0xAC00 <= code <= 0xD7A3:
            offset = code - 0xAC00
            cho, jung, jong = offset // 588, (offset % 588) // 28, offset % 28
            out.append(_CHO[cho] + _JUNG[jung] + _JONG[jong])
        else:
            out.append(char)
    return "".join(out)

def _generic(line):
    decomposed = unicodedata.normalize("NFKD", line)
    return "".join(c for c in decomposed if not unicodedata.combining(c))

def romanize_lines(lines, language="auto"):
    if not isinstance(lines, list) or len(lines) > 2000 or any(not isinstance(line, str) for line in lines):
        return {"success": False, "code": "INVALID_LYRICS", "error": "Linhas de letra inválidas."}
    if sum(len(line) for line in lines) > 80000:
        return {"success": False, "code": "LYRICS_TOO_LARGE", "error": "Letra excede o limite de romanização."}
    text = "\n".join(lines)
    selected = language if language in ("ja", "ko", "zh") else (
        "ko" if re.search(r"[가-힣]", text) else
        "ja" if re.search(r"[ぁ-んァ-ヶ]", text) else
        "zh" if re.search(r"[一-鿿]", text) else
        "generic" if any(c.isalpha() and "LATIN" not in unicodedata.name(c, "") for c in text) else
        "original")
    if selected == "zh" or (selected == "ja" and re.search(r"[一-鿿]", text)):
        return {"success": False, "code": "ROMANIZATION_UNAVAILABLE",
                "error": "Romanização sem dicionário indisponível; exibindo o original."}
    convert = {"ja": _romanize_kana, "ko": _romanize_hangul,
               "generic": _generic}.get(selected, str)
    return {"success": True, "language": selected, "lines": [convert(line) for line in lines]}
