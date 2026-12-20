import AsyncStorage from '@react-native-async-storage/async-storage';
import { youtubeHistoryProgress } from '../native/YtDlpBridge';
import { profileScopedKey, onProfileChange } from './profileService';

// Opt-in asked right after YouTube login: 'yes' | 'no' | null (not asked).
// Only 'yes' ever sends progress; the choice survives updates (user data,
// never cleared with cache).
const KEY = '@loma_youtube_history_v1';
let cached; // undefined = not loaded yet
let lastReportAt = 0;
let lastVideoId = null;
let lastPosition = 0;
let lastDuration = 0;
let wasPlaying = false;
let lastTrackRef = null;
// videoId by track object identity: status updates arrive every
// 500ms and the URI regex + id scan ran on every one of them.
const videoIdByTrack = new WeakMap();
// The opt-in belongs to the profile (and its Google account):
// switching profiles must re-read it, never inherit the choice.
onProfileChange(() => { cached = undefined; lastVideoId = null; lastTrackRef = null; wasPlaying = false; });

export async function getYouTubeHistoryChoice() {
  if (cached !== undefined) return cached;
  try {
    cached = await AsyncStorage.getItem(profileScopedKey(KEY));
  } catch (_) {
    cached = null;
  }
  return cached;
}

export async function setYouTubeHistoryChoice(enabled) {
  cached = enabled ? 'yes' : 'no';
  try {
    await AsyncStorage.setItem(profileScopedKey(KEY), cached);
  } catch (_) {}
  return cached;
}

function send(videoId, positionMs, durationMs, state) {
  if (!videoId) return;
  youtubeHistoryProgress({
    enabled: true,
    videoId,
    position: Math.max(0, positionMs || 0) / 1000,
    duration: Math.max(0, durationMs || 0) / 1000,
    state,
  }).catch(() => {});
}

/**
 * Report REAL watched progress from the native player's status updates:
 * every 15s while playing, immediately on pause, finish, or track change
 * (flushing the previous track's last known position). Seeks only move the
 * segment start on the Python side; rt is real elapsed time there.
 */
export function reportYouTubeHistory(track, status) {
  if (cached !== 'yes') {
    if (cached === undefined) getYouTubeHistoryChoice();
    return;
  }
  if (!track || !status?.isLoaded) return;
  const positionMs = status.positionMillis || 0;
  const durationMs = status.durationMillis || 0;
  const now = Date.now();
  // Throttle before any regex: same track still playing inside
  // the 15s report window only refreshes the flush position.
  if (track === lastTrackRef && status.isPlaying && wasPlaying
      && !status.didJustFinish && now - lastReportAt < 15000) {
    lastPosition = positionMs;
    lastDuration = durationMs;
    return;
  }
  let videoId = videoIdByTrack.get(track);
  if (videoId === undefined) {
    // track.id is not always the video id (playlist items carry their
    // own id); an invalid id made Python skip every report silently.
    const uriMatch = String(track?.uri || '').match(/[?&]v=([A-Za-z0-9_-]{11})/);
    videoId = [track?.videoId, uriMatch?.[1], track?.id]
      .find(id => /^[A-Za-z0-9_-]{11}$/.test(String(id || ''))) || null;
    videoIdByTrack.set(track, videoId);
  }
  if (!videoId) return;
  lastTrackRef = track;

  if (lastVideoId && lastVideoId !== videoId) {
    send(lastVideoId, lastPosition, lastDuration, 'paused');
    lastReportAt = 0;
  }
  lastVideoId = videoId;
  lastPosition = positionMs;
  lastDuration = durationMs;

  if (status.didJustFinish) {
    send(videoId, durationMs || positionMs, durationMs, 'ended');
    lastVideoId = null;
    lastTrackRef = null;
    wasPlaying = false;
    return;
  }
  if (!status.isPlaying && wasPlaying) {
    send(videoId, positionMs, durationMs, 'paused');
    lastReportAt = now;
  } else if (status.isPlaying && now - lastReportAt >= 15000 && positionMs > 0) {
    send(videoId, positionMs, durationMs, 'playing');
    lastReportAt = now;
  }
  wasPlaying = !!status.isPlaying;
}

// Load the opt-in choice up front so the first track is not skipped
// while AsyncStorage resolves.
getYouTubeHistoryChoice().catch(() => {});
