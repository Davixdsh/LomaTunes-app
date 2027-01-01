"""Local DASH manifest for the Windows videoclip (Davi, 2026-12-29).

The clip plays in flow: the separate AVC video and AAC audio streams
the extraction already returns are handed to Shaka Player inside the
WebView2 page through a locally generated MPD, instead of downloading
both sides and remuxing an MP4 first. This is the SegmentBase method
NewPipe/YouTube.js use for YouTube adaptive formats: each
Representation points at the googlevideo file (through our local
Range proxy, never directly) and declares initRange/indexRange so the
player can seek with Range requests.

Exactly one Representation per AdaptationSet: the extraction already
chose 1080p (720p reserve), so there is no ABR ladder to switch --
what was chosen is what plays.
"""
import re
from xml.sax.saxutils import escape, quoteattr

# Virtual hosts the native proxy answers on. The manifest never
# carries a signed googlevideo URL: the native side maps these two
# exact segments to the current load's video/audio URLs and headers.
VIDEO_BASE_URL = "https://lomatunes-media.local/dash-video"
AUDIO_BASE_URL = "https://lomatunes-media.local/dash-audio"


def _range_pair(fmt, key):
    raw = fmt.get(key) if isinstance(fmt, dict) else None
    if not isinstance(raw, dict):
        return None
    try:
        start = int(raw.get("start"))
        end = int(raw.get("end"))
    except (TypeError, ValueError):
        return None
    if start < 0 or end < start:
        return None
    return start, end


def _codecs(fmt):
    mime = str(fmt.get("mimeType") or "")
    match = re.search(r'codecs="([^"]+)"', mime)
    return match.group(1) if match else ""


def _int(fmt, key):
    try:
        return int(fmt.get(key) or 0)
    except (TypeError, ValueError):
        return 0


def dash_format(fmt):
    """Sanitized format metadata the manifest needs, or None.

    Keeps only playback metadata (no URL): the signed URL travels
    separately to the native proxy and is never written into the
    manifest or a log.
    """
    if not isinstance(fmt, dict):
        return None
    init_range = _range_pair(fmt, "initRange")
    index_range = _range_pair(fmt, "indexRange")
    codecs = _codecs(fmt)
    if init_range is None or index_range is None or not codecs:
        return None
    return {
        "itag": str(fmt.get("itag") or ""),
        "mimeType": str(fmt.get("mimeType") or ""),
        "codecs": codecs,
        "bitrate": _int(fmt, "bitrate") or _int(fmt, "averageBitrate"),
        "width": _int(fmt, "width"),
        "height": _int(fmt, "height"),
        "fps": _int(fmt, "fps"),
        "contentLength": _int(fmt, "contentLength"),
        "approxDurationMs": _int(fmt, "approxDurationMs"),
        "audioSampleRate": _int(fmt, "audioSampleRate"),
        "audioChannels": _int(fmt, "audioChannels"),
        "initRange": {"start": init_range[0], "end": init_range[1]},
        "indexRange": {"start": index_range[0], "end": index_range[1]},
    }


def _duration_seconds(video, audio, duration_seconds):
    candidates = [float(duration_seconds or 0)]
    for fmt in (video, audio):
        approx = _int(fmt, "approxDurationMs")
        if approx:
            candidates.append(approx / 1000.0)
    duration = max(candidates)
    return duration if duration > 0 else 0.0


def build_mpd(video_fmt, audio_fmt, duration_seconds=0):
    """MPD text for one AVC video + one AAC audio, or None.

    ``video_fmt``/``audio_fmt`` are dash_format() dicts. Returns None
    when either side lacks the ranges/codecs SegmentBase needs, so
    the caller falls back to the remux path instead of handing the
    player a manifest that cannot seek.
    """
    video = dash_format(video_fmt) if video_fmt and \
        "initRange" in video_fmt and "codecs" not in video_fmt \
        else video_fmt
    audio = dash_format(audio_fmt) if audio_fmt and \
        "initRange" in audio_fmt and "codecs" not in audio_fmt \
        else audio_fmt
    if not video or not audio:
        return None
    for fmt in (video, audio):
        if not fmt.get("codecs") or not _range_pair(fmt, "initRange") \
                or not _range_pair(fmt, "indexRange"):
            return None
    duration = _duration_seconds(video, audio, duration_seconds)
    if duration <= 0:
        return None

    def segment_base(fmt):
        init = _range_pair(fmt, "initRange")
        index = _range_pair(fmt, "indexRange")
        return (
            f'<SegmentBase indexRange="{index[0]}-{index[1]}">'
            f'<Initialization range="{init[0]}-{init[1]}"/>'
            "</SegmentBase>")

    video_attrs = (
        f'id="v{escape(str(video.get("itag") or "0"))}" '
        f'codecs={quoteattr(str(video["codecs"]))} '
        f'bandwidth="{max(1, _int(video, "bitrate"))}"')
    if _int(video, "width"):
        video_attrs += f' width="{_int(video, "width")}"'
    if _int(video, "height"):
        video_attrs += f' height="{_int(video, "height")}"'
    if _int(video, "fps"):
        video_attrs += f' frameRate="{_int(video, "fps")}"'
    audio_attrs = (
        f'id="a{escape(str(audio.get("itag") or "0"))}" '
        f'codecs={quoteattr(str(audio["codecs"]))} '
        f'bandwidth="{max(1, _int(audio, "bitrate"))}"')
    if _int(audio, "audioSampleRate"):
        audio_attrs += \
            f' audioSamplingRate="{_int(audio, "audioSampleRate")}"'
    channels = _int(audio, "audioChannels") or 2
    return (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" '
        'profiles="urn:mpeg:dash:profile:isoff-on-demand:2011" '
        'type="static" '
        f'mediaPresentationDuration="PT{duration:.3f}S" '
        'minBufferTime="PT1.500S">'
        f'<Period duration="PT{duration:.3f}S">'
        '<AdaptationSet id="0" contentType="video" '
        'mimeType="video/mp4" segmentAlignment="true" '
        'startWithSAP="1">'
        f"<Representation {video_attrs}>"
        f"<BaseURL>{VIDEO_BASE_URL}</BaseURL>"
        f"{segment_base(video)}"
        "</Representation></AdaptationSet>"
        '<AdaptationSet id="1" contentType="audio" '
        'mimeType="audio/mp4" segmentAlignment="true" '
        'startWithSAP="1" lang="und">'
        f"<Representation {audio_attrs}>"
        f"<BaseURL>{AUDIO_BASE_URL}</BaseURL>"
        f"{segment_base(audio)}"
        '<AudioChannelConfiguration '
        'schemeIdUri="urn:mpeg:dash:23003:3:audio_channel_configuration:2011" '
        f'value="{channels}"/>'
        "</Representation></AdaptationSet>"
        "</Period></MPD>")
