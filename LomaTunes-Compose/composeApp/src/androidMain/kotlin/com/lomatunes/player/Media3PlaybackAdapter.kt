package com.lomatunes.player

import android.content.Context
import android.net.Uri
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import com.lomatunes.models.LomaTrack
import com.lomatunes.models.StreamSource
import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Android adapter over a single Media3 [ExoPlayer] (audio and music
 * video share it; only the MediaItem changes, at the aligned position).
 *
 * Signed URLs are fetched with the exact headers extraction returned —
 * the CDN rejects a generic user agent. Headers are applied per load via
 * a fresh [DefaultHttpDataSource.Factory]; they are never logged.
 *
 * The UI layer attaches [exoPlayer] to a PlayerView/Surface for video;
 * this adapter owns no UI. All ExoPlayer calls are marshalled to the
 * main thread, as Media3 requires.
 */
class Media3PlaybackAdapter(
    context: Context,
    private val scope: CoroutineScope
) : NativePlayerAdapter {

    private val appContext = context.applicationContext
    private val _events = MutableSharedFlow<NativePlayerEvent>(extraBufferCapacity = 64)
    override val events: Flow<NativePlayerEvent> = _events.asSharedFlow()

    @Volatile private var generation: Long = 0
    @Volatile private var endedReportedFor: Long = -1

    val exoPlayer: ExoPlayer = ExoPlayer.Builder(appContext).build().apply {
        setHandleAudioBecomingNoisy(true)
        addListener(object : Player.Listener {
            override fun onPlaybackStateChanged(playbackState: Int) {
                if (playbackState == Player.STATE_ENDED) {
                    emitStatus(didJustFinish = true)
                } else {
                    emitStatus()
                }
            }

            override fun onIsPlayingChanged(isPlaying: Boolean) = emitStatus()
            override fun onPositionDiscontinuity(
                oldPosition: Player.PositionInfo,
                newPosition: Player.PositionInfo,
                reason: Int
            ) = emitStatus()

            override fun onPlayerError(error: PlaybackException) {
                val http = httpStatusOf(error)
                emitStatus(
                    error = PlaybackError(
                        code = if (http == 403 || http == 410) {
                            "STREAM_URL_EXPIRED"
                        } else {
                            "PLAYER_LOAD_ERROR"
                        },
                        // Never forward error.message: it can embed the
                        // signed URL.
                        message = "O player não conseguiu reproduzir a fonte.",
                        httpStatus = http.takeIf { it > 0 }
                    )
                )
            }

            override fun onVideoSizeChanged(videoSize: androidx.media3.common.VideoSize) =
                emitStatus()
        })
    }

    private var positionJob: Job? = null

    init {
        // Native position only, sampled like the Windows engine (250 ms).
        positionJob = scope.launch(Dispatchers.Main) {
            while (isActive) {
                if (exoPlayer.isPlaying) emitStatus()
                delay(250)
            }
        }
    }

    override suspend fun load(request: NativeLoadRequest) {
        withContext(Dispatchers.Main) {
            generation = request.generation
            endedReportedFor = -1
            val source = request.source
            val uri = when {
                source.isLocalFile -> Uri.fromFile(File(source.filePath!!))
                source.isRemote -> Uri.parse(source.url)
                else -> null
            }
            if (uri == null) {
                emitStatus(
                    error = PlaybackError(
                        "PLAYER_INVALID_REQUEST",
                        "Fonte de mídia sem URL nem arquivo local."
                    )
                )
                return@withContext
            }
            if (source.isRemote && source.httpHeaders.isNotEmpty()) {
                val httpFactory = DefaultHttpDataSource.Factory()
                    .setDefaultRequestProperties(source.httpHeaders)
                    .setAllowCrossProtocolRedirects(true)
                exoPlayer.setMediaSourceFactory(
                    DefaultMediaSourceFactory(appContext)
                        .setDataSourceFactory(httpFactory)
                )
            }
            val item = MediaItem.Builder()
                .setUri(uri)
                .setMediaId(request.track.id)
                .setMimeType(source.mimeType)
                .setMediaMetadata(metadataOf(request.track))
                .build()
            exoPlayer.setMediaItem(item, request.startPositionMs.coerceAtLeast(0))
            exoPlayer.prepare()
            exoPlayer.playWhenReady = request.autoplay
            emitStatus()
        }
    }

    override fun play() = onMain { exoPlayer.play() }
    override fun pause() = onMain { exoPlayer.pause() }

    override fun stop() = onMain {
        exoPlayer.pause()
        exoPlayer.seekTo(0)
        emitStatus()
    }

    override fun unload() = onMain {
        generation = -generation - 1 // invalidate in-flight events
        exoPlayer.stop()
        exoPlayer.clearMediaItems()
    }

    override fun seekTo(positionMs: Long) = onMain {
        exoPlayer.seekTo(positionMs.coerceAtLeast(0))
        emitStatus()
    }

    override fun setRate(rate: Float) = onMain {
        exoPlayer.setPlaybackSpeed(rate)
        emitStatus()
    }

    @Volatile private var volumeBeforeMute: Float = 1f
    @Volatile private var muted: Boolean = false

    override fun setVolume(volume: Float) = onMain {
        volumeBeforeMute = volume
        if (!muted) exoPlayer.volume = volume
        emitStatus()
    }

    override fun setMuted(muted: Boolean) = onMain {
        this.muted = muted
        exoPlayer.volume = if (muted) 0f else volumeBeforeMute
        emitStatus()
    }

    override fun setMetadata(track: LomaTrack) = onMain {
        val current = exoPlayer.currentMediaItem ?: return@onMain
        exoPlayer.replaceMediaItem(
            exoPlayer.currentMediaItemIndex,
            current.buildUpon().setMediaMetadata(metadataOf(track)).build()
        )
    }

    override fun release() {
        positionJob?.cancel()
        onMain { exoPlayer.release() }
    }

    private fun metadataOf(track: LomaTrack): MediaMetadata =
        MediaMetadata.Builder()
            .setTitle(track.title)
            .setArtist(track.artistDisplay)
            .setAlbumTitle(track.album?.name)
            .setArtworkUri(track.artworkUrl?.let(Uri::parse))
            .build()

    private fun emitStatus(
        didJustFinish: Boolean = false,
        error: PlaybackError? = null
    ) {
        val gen = generation
        if (didJustFinish) {
            if (endedReportedFor == gen) return
            endedReportedFor = gen
        }
        val state = exoPlayer.playbackState
        _events.tryEmit(
            NativePlayerEvent.Status(
                generation = gen,
                isLoaded = state == Player.STATE_READY ||
                    state == Player.STATE_ENDED,
                isPlaying = exoPlayer.isPlaying,
                isBuffering = state == Player.STATE_BUFFERING,
                positionMs = exoPlayer.currentPosition.coerceAtLeast(0),
                durationMs = exoPlayer.duration
                    .takeIf { it != C.TIME_UNSET && it > 0 } ?: 0,
                bufferedMs = exoPlayer.bufferedPosition.coerceAtLeast(0),
                rate = exoPlayer.playbackParameters.speed,
                volume = volumeBeforeMute,
                isMuted = muted,
                videoWidth = exoPlayer.videoSize.width,
                videoHeight = exoPlayer.videoSize.height,
                didJustFinish = didJustFinish,
                error = error
            )
        )
    }

    private fun httpStatusOf(error: PlaybackException): Int {
        var cause: Throwable? = error.cause
        while (cause != null) {
            if (cause is androidx.media3.datasource.HttpDataSource
                    .InvalidResponseCodeException
            ) {
                return cause.responseCode
            }
            cause = cause.cause
        }
        return 0
    }

    private fun onMain(block: () -> Unit) {
        scope.launch(Dispatchers.Main) { block() }
    }
}
