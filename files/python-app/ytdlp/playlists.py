"""Read shareable playlist metadata and produce ordered, playable LomaTunes tracks."""
import hashlib
import re
import unicodedata
from concurrent.futures import ThreadPoolExecutor

import json
import urllib.error
import urllib.parse
import urllib.request

from . import innertube
from .search import _search_music

VIDEO = re.compile(r"[A-Za-z0-9_-]{11}")
YOUTUBE_LIST = re.compile(r"[A-Za-z0-9_-]{10,128}")
UUID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", re.I)
FORMATS = {"youtube": YOUTUBE_LIST, "youtubeMusic": YOUTUBE_LIST,
           "deezer": re.compile(r"[1-9][0-9]{0,19}"), "listenbrainz": UUID}
ACCESS = "Confira o ID. A playlist precisa ser pública ou não listada, quando a plataforma permitir."


def _url_area(url):
    pair = re.search(r"[=-]w(\d+)-h(\d+)(?=[-&#?]|$)", url)
    if pair:
        return int(pair.group(1)) * int(pair.group(2))
    single = re.search(r"[=-][sw](\d+)(?=[-&#?]|$)", url)
    if single:
        return int(single.group(1)) ** 2
    youtube = re.search(r"/(maxresdefault|sddefault|hqdefault|mqdefault|default)\.jpg(?:\?|$)", url, re.I)
    if youtube:
        return {"maxresdefault": 1280 * 720, "sddefault": 640 * 480,
                "hqdefault": 480 * 360, "mqdefault": 320 * 180,
                "default": 120 * 90}[youtube.group(1).lower()]
    return 0


def _largest_thumbnail(source):
    """Largest artwork by pixel area from a track/playlist payload.

    Provider thumbnail lists carry explicit width/height; single URLs
    fall back to their size tokens. Unknown-area URLs keep provider
    preference order (picture_xl first for Deezer-style payloads).
    """
    candidates = []

    def add(url, width=None, height=None):
        if not isinstance(url, str) or not url.startswith(("http://", "https://")):
            return
        area = width * height if isinstance(width, (int, float)) and isinstance(height, (int, float)) \
            and width > 0 and height > 0 else _url_area(url)
        candidates.append((area, -len(candidates), url))

    if isinstance(source, dict):
        for thumb in source.get("thumbnails") or []:
            if isinstance(thumb, dict):
                add(thumb.get("url"), thumb.get("width"), thumb.get("height"))
            else:
                add(thumb)
        for key in ("picture_xl", "cover_xl", "artworkUrl", "thumbnail",
                    "picture_big", "cover_big", "picture_medium", "picture"):
            add(source.get(key))
    elif isinstance(source, list):
        for thumb in source:
            if isinstance(thumb, dict):
                add(thumb.get("url"), thumb.get("width"), thumb.get("height"))
            else:
                add(thumb)
    if not candidates:
        return ""
    best = max(candidates)
    return best[2] if best[0] > 0 else candidates[0][2]


def _names(track):
    names = []
    for entry in track.get("artists") or []:
        name = innertube._clean_artist_name(entry)
        if name and name not in names:
            names.append(name)
    return names


def _playable(track):
    video = track.get("videoId") or track.get("id") or ""
    title = str(track.get("title") or "").strip()
    if (not VIDEO.fullmatch(video) or not title or title.lower() in ("[deleted video]", "[private video]")
            or track.get("isAvailable") is False or track.get("availability") in
            ("private", "needs_auth", "subscriber_only", "premium_only")):
        return None
    artists = _names(track)
    artist = (innertube._clean_artist_name(track.get("artist"))
              or ", ".join(artists)
              or innertube._clean_artist_name(track.get("uploader"))
              or innertube._clean_artist_name(track.get("channel")))
    return {"id": video, "title": title, "artist": artist, "artists": artists,
            "uri": f"https://www.youtube.com/watch?v={video}",
            "artworkUrl": _largest_thumbnail(track) or f"https://i.ytimg.com/vi/{video}/hqdefault.jpg",
            "duration": track.get("duration_seconds") or track.get("duration") or 0}


def _youtube(provider, identifier):
    if identifier.startswith("RD") and not identifier.startswith("RDCLAK"):
        raise ValueError("Esse ID é de uma rádio automática. Escolha uma playlist com uma lista fixa de faixas.")
    try:
        info = innertube.get_playlist(provider, identifier)
    except Exception as exc:
        raise ValueError(ACCESS) from exc
    entries = info.get("tracks") or []
    rows = [_playable(t) if isinstance(t, dict) else None for t in entries]
    return info.get("title"), rows, 0, _largest_thumbnail(info)


def _public_json(url, **params):
    full = url + ("?" + urllib.parse.urlencode(params) if params else "")
    request = urllib.request.Request(full, headers={"User-Agent": "LomaTunes/1.0"})
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            return json.loads(response.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as exc:
        if exc.code in (401, 403, 404):
            raise ValueError(ACCESS) from exc
        raise


def _deezer(identifier):
    url = f"https://api.deezer.com/playlist/{identifier}"
    info = _public_json(url)
    if info.get("error") or info.get("public") is False or str(info.get("id")) != identifier:
        raise ValueError(ACCESS)
    entries = []
    index = 0
    while True:
        page = _public_json(url + "/tracks", index=index, limit=100)
        batch = page.get("data")
        if not isinstance(batch, list) or (not batch and page.get("next")):
            raise ValueError("O Deezer não retornou todas as faixas. Tente novamente.")
        entries.extend((t.get("title") or "", (t.get("artist") or {}).get("name") or "") for t in batch)
        if not page.get("next"):
            return info.get("title"), entries, _largest_thumbnail(info)
        index += len(batch)


def _listenbrainz(identifier):
    info = _public_json(f"https://api.listenbrainz.org/1/playlist/{identifier}", fetch_metadata="true").get("playlist") or {}
    metadata = (info.get("extension") or {}).get("https://musicbrainz.org/doc/jspf#playlist") or {}
    if metadata.get("public") is False or not isinstance(info.get("track"), list):
        raise ValueError(ACCESS)
    return info.get("title"), [(t.get("title") or "", t.get("creator") or "") for t in info["track"]], _largest_thumbnail(info)


def _key(value):
    plain = unicodedata.normalize("NFKD", value.casefold())
    return " ".join(re.findall(r"[^\W_]+", "".join(c for c in plain if not unicodedata.combining(c))))


def _match_track(pair):
    title, artist = pair
    artist = innertube._clean_artist_name(artist)
    if not title or not artist:
        return None
    for candidate in _search_music(f"{artist} {title}", 8):
        names = _names(candidate)
        credits = names + [", ".join(names),
                           innertube._clean_artist_name(candidate.get("artist"))]
        if _key(candidate["title"]) == _key(title) and any(_key(a) == _key(artist) for a in credits):
            return _playable(candidate)
    return None


def read_playlist(provider, identifier):
    if provider not in FORMATS or not FORMATS[provider].fullmatch(identifier):
        raise ValueError("Informe apenas o ID da playlist da plataforma escolhida.")
    omitted = 0
    cover = ""
    if provider in ("youtube", "youtubeMusic"):
        name, rows, omitted, cover = _youtube(provider, identifier)
    else:
        name, entries, cover = (_deezer if provider == "deezer" else _listenbrainz)(identifier)
        unique = list(dict.fromkeys(entries))
        with ThreadPoolExecutor(max_workers=3) as workers:
            matches = dict(zip(unique, workers.map(_match_track, unique)))
        rows = [matches[pair] for pair in entries]
    tracks = [row for row in rows if row]
    if not tracks:
        raise ValueError("A playlist está vazia ou nenhuma faixa disponível foi encontrada no catálogo.")
    snapshot = hashlib.sha256("\n".join(t["id"] for t in tracks).encode()).hexdigest()
    return {"success": True, "name": name or "Playlist importada", "tracks": tracks,
            "artworkUrl": cover or tracks[0]["artworkUrl"],
            "skipped": omitted + len(rows) - len(tracks), "snapshot": snapshot}
