"""Read shareable playlist metadata and produce ordered, playable LomaTunes tracks."""
import hashlib
import re
import unicodedata
from concurrent.futures import ThreadPoolExecutor

import requests
import yt_dlp

from .search import _music_client, _search_music

VIDEO = re.compile(r"[A-Za-z0-9_-]{11}")
YOUTUBE_LIST = re.compile(r"[A-Za-z0-9_-]{10,128}")
UUID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", re.I)
FORMATS = {"youtube": YOUTUBE_LIST, "youtubeMusic": YOUTUBE_LIST,
           "deezer": re.compile(r"[1-9][0-9]{0,19}"), "listenbrainz": UUID}
ACCESS = "Confira o ID. A playlist precisa ser pública ou não listada, quando a plataforma permitir."


def _names(track):
    return [a["name"] for a in track.get("artists") or [] if isinstance(a, dict) and a.get("name")]


def _playable(track):
    video = track.get("videoId") or track.get("id") or ""
    title = str(track.get("title") or "").strip()
    if (not VIDEO.fullmatch(video) or not title or title.lower() in ("[deleted video]", "[private video]")
            or track.get("isAvailable") is False or track.get("availability") in
            ("private", "needs_auth", "subscriber_only", "premium_only")):
        return None
    artists = _names(track)
    artist = track.get("artist") or ", ".join(artists) or track.get("uploader") or track.get("channel") or ""
    return {"id": video, "title": title, "artist": artist, "artists": artists,
            "uri": f"https://www.youtube.com/watch?v={video}",
            "artworkUrl": f"https://i.ytimg.com/vi/{video}/hqdefault.jpg",
            "duration": track.get("duration_seconds") or track.get("duration") or 0}


def _youtube(provider, identifier):
    if identifier.startswith("RD") and not identifier.startswith("RDCLAK"):
        raise ValueError("Esse ID é de uma rádio automática. Escolha uma playlist com uma lista fixa de faixas.")
    if provider == "youtubeMusic":
        info = _music_client().get_playlist(identifier, limit=None)
        entries = info.get("tracks")
    else:
        options = {"extract_flat": "in_playlist", "skip_download": True, "quiet": True,
                   "socket_timeout": 12, "retries": 1}
        with yt_dlp.YoutubeDL(options) as reader:
            info = reader.extract_info(f"https://www.youtube.com/playlist?list={identifier}", download=False)
            if not info or info.get("_type") not in ("playlist", "multi_video"):
                raise ValueError(ACCESS)
            entries = list(info.get("entries") or [])
    if entries is None or str(info.get("privacy") or info.get("availability")).lower() == "private":
        raise ValueError(ACCESS)
    rows = [_playable(t) if isinstance(t, dict) else None for t in entries]
    total = info.get("trackCount") if provider == "youtubeMusic" else info.get("playlist_count")
    omitted = max(0, total - len(rows)) if isinstance(total, int) else 0
    return info.get("title"), rows, omitted


def _public_json(url, **params):
    response = requests.get(url, params=params, timeout=(5, 20))
    if response.status_code in (401, 403, 404):
        raise ValueError(ACCESS)
    response.raise_for_status()
    return response.json()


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
            return info.get("title"), entries
        index += len(batch)


def _listenbrainz(identifier):
    info = _public_json(f"https://api.listenbrainz.org/1/playlist/{identifier}", fetch_metadata="true").get("playlist") or {}
    metadata = (info.get("extension") or {}).get("https://musicbrainz.org/doc/jspf#playlist") or {}
    if metadata.get("public") is False or not isinstance(info.get("track"), list):
        raise ValueError(ACCESS)
    return info.get("title"), [(t.get("title") or "", t.get("creator") or "") for t in info["track"]]


def _key(value):
    plain = unicodedata.normalize("NFKD", value.casefold())
    return " ".join(re.findall(r"[^\W_]+", "".join(c for c in plain if not unicodedata.combining(c))))


def _match_track(pair):
    title, artist = pair
    if not title or not artist:
        return None
    for candidate in _search_music(f"{artist} {title}", 8):
        names = _names(candidate)
        credits = names + [", ".join(names), candidate.get("artist") or ""]
        if _key(candidate["title"]) == _key(title) and any(_key(a) == _key(artist) for a in credits):
            return _playable(candidate)
    return None


def read_playlist(provider, identifier):
    if provider not in FORMATS or not FORMATS[provider].fullmatch(identifier):
        raise ValueError("Informe apenas o ID da playlist da plataforma escolhida.")
    omitted = 0
    if provider in ("youtube", "youtubeMusic"):
        name, rows, omitted = _youtube(provider, identifier)
    else:
        name, entries = (_deezer if provider == "deezer" else _listenbrainz)(identifier)
        unique = list(dict.fromkeys(entries))
        with ThreadPoolExecutor(max_workers=3) as workers:
            matches = dict(zip(unique, workers.map(_match_track, unique)))
        rows = [matches[pair] for pair in entries]
    tracks = [row for row in rows if row]
    if not tracks:
        raise ValueError("A playlist está vazia ou nenhuma faixa disponível foi encontrada no catálogo.")
    snapshot = hashlib.sha256("\n".join(t["id"] for t in tracks).encode()).hexdigest()
    return {"success": True, "name": name or "Playlist importada", "tracks": tracks,
            "skipped": omitted + len(rows) - len(tracks), "snapshot": snapshot}
