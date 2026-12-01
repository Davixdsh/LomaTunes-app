package com.lomatunes.app;

import android.media.AudioFormat;
import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.net.URL;
import java.nio.ByteBuffer;
import java.util.Arrays;
import java.util.Map;

import javax.net.ssl.HttpsURLConnection;

final class BoxPcmSender {
    static final int MAX_AUDIO_BYTES = 128 * 1024 * 1024;
    private static final int BLOCK_BYTES = 64 * 1024;
    private static final long CODEC_WAIT_US = 10_000;
    private static final long STALL_NS = 25_000_000_000L;

    static final class SourceError extends IOException {
        SourceError(String message) { super(message); }
        SourceError(String message, Throwable cause) { super(message, cause); }
    }

    private final LocalBoxHttp box;
    private final JSONObject track;
    interface Cancelled { boolean get(); }
    private final Cancelled cancelled;
    private final String id;
    private final byte[] block = new byte[BLOCK_BYTES];

    private int fill, decoded, sent, rate, channels;
    private long sourceDurationUs;
    private boolean started, cached;

    BoxPcmSender(LocalBoxHttp box, JSONObject track, Cancelled cancelled) throws Exception {
        this.box = box;
        this.track = track;
        this.cancelled = cancelled;
        this.id = track.getString("id");
        if (!id.matches("[A-Za-z0-9_-]{11}")) throw new IOException("Faixa inválida.");
    }

    void send(URL source, Map<String, String> headers, File cacheDir) throws Exception {
        if (!"https".equals(source.getProtocol()) || source.getHost().isEmpty() || source.getUserInfo() != null) {
            throw new SourceError("O app não conseguiu obter uma fonte de áudio HTTPS.");
        }
        try {
            decode(extractor -> extractor.setDataSource(source.toString(), headers));
        } catch (SourceError firstFailure) {
            if (started) throw firstFailure;
            checkCancelled();
            File file = File.createTempFile("box-audio-", ".media", cacheDir);
            try {
                download(source, headers, file);
                fill = 0;
                rate = channels = 0;
                decode(extractor -> extractor.setDataSource(file.getAbsolutePath()));
            } finally {
                file.delete();
            }
        }
        if (cached) return;
        if (!started || decoded + fill == 0) throw new SourceError("A faixa não contém áudio decodificável.");
        long receivedDurationUs = (decoded + fill) * 1_000_000L / (rate * channels * 2);
        if (sourceDurationUs - receivedDurationUs > 3_000_000L) {
            throw new SourceError("O áudio terminou antes do esperado. Tente enviar a faixa novamente.");
        }
        sendBlock();
        if (sent != decoded) throw new IOException("O áudio recebido na caixa está incompleto.");
        JSONObject end = new JSONObject().put("id", id).put("bytes", decoded);
        retry(() -> box.post("/v1/audio/end", end));
    }

    private interface InputSource { void open(MediaExtractor extractor) throws IOException; }

    private void decode(InputSource source) throws Exception {
        MediaExtractor extractor = new MediaExtractor();
        MediaCodec codec = null;
        try {
            checkCancelled();
            MediaFormat firstAudio;
            try {
                source.open(extractor);
                firstAudio = audioTrack(extractor);
                sourceDurationUs = firstAudio.containsKey(MediaFormat.KEY_DURATION)
                        ? firstAudio.getLong(MediaFormat.KEY_DURATION) : 0;
                String mime = firstAudio.getString(MediaFormat.KEY_MIME);
                if (!"audio/raw".equals(mime)) {
                    codec = MediaCodec.createDecoderByType(mime);
                    codec.configure(firstAudio, null, null, 0);
                    codec.start();
                }
            } catch (IOException | RuntimeException e) {
                if (e instanceof InterruptedIOException || started) throw e;
                throw new SourceError("O Android não conseguiu abrir o áudio.", e);
            }
            if (codec == null) {
                readPcmTrack(extractor, firstAudio);
                return;
            }
            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            boolean inputEnded = false, outputEnded = false;
            long progress = System.nanoTime();
            while (!outputEnded && !cached) {
                checkCancelled();
                if (System.nanoTime() - progress > STALL_NS) throw new SourceError("O áudio parou durante a decodificação.");
                int next;
                try {
                    if (!inputEnded) inputEnded = enqueueInput(codec, extractor);
                    next = codec.dequeueOutputBuffer(info, CODEC_WAIT_US);
                } catch (RuntimeException e) {
                    throw new SourceError("O Android não conseguiu decodificar esta faixa.", e);
                }
                if (next == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) pcmFormat(codec.getOutputFormat());
                else if (next >= 0) {
                    try {
                        if (info.size > 0 && (info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) == 0) {
                            if (rate == 0) pcmFormat(codec.getOutputFormat(next));
                            ByteBuffer buffer = codec.getOutputBuffer(next);
                            if (buffer == null) throw new SourceError("O Android retornou um buffer de áudio inválido.");
                            buffer.position(info.offset);
                            buffer.limit(info.offset + info.size);
                            consume(buffer);
                        }
                    } finally {
                        codec.releaseOutputBuffer(next, false);
                    }
                    outputEnded = (info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0;
                    progress = System.nanoTime();
                }
            }
        } finally {
            try {
                if (codec != null) codec.release();
            } finally {
                extractor.release();
            }
        }
    }

    private static MediaFormat audioTrack(MediaExtractor extractor) throws SourceError {
        for (int i = 0; i < extractor.getTrackCount(); i++) {
            MediaFormat format = extractor.getTrackFormat(i);
            String mime = format.getString(MediaFormat.KEY_MIME);
            if (mime != null && mime.startsWith("audio/")) {
                extractor.selectTrack(i);
                return format;
            }
        }
        throw new SourceError("Nenhuma faixa de áudio foi encontrada.");
    }

    private static boolean enqueueInput(MediaCodec codec, MediaExtractor extractor) {
        int slot = codec.dequeueInputBuffer(CODEC_WAIT_US);
        if (slot < 0) return false;
        ByteBuffer buffer = codec.getInputBuffer(slot);
        if (buffer == null) throw new IllegalStateException("Buffer de entrada inválido");
        buffer.clear();
        int bytes = extractor.readSampleData(buffer, 0);
        if (bytes < 0) {
            codec.queueInputBuffer(slot, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
            return true;
        }
        codec.queueInputBuffer(slot, 0, bytes, Math.max(0, extractor.getSampleTime()), 0);
        extractor.advance();
        return false;
    }

    private void readPcmTrack(MediaExtractor extractor, MediaFormat format) throws Exception {
        pcmFormat(format);
        ByteBuffer bytes = ByteBuffer.allocate(BLOCK_BYTES);
        while (!cached) {
            checkCancelled();
            bytes.clear();
            int size = extractor.readSampleData(bytes, 0);
            if (size <= 0) break;
            bytes.position(0);
            bytes.limit(size);
            consume(bytes);
            extractor.advance();
        }
    }

    private void pcmFormat(MediaFormat format) throws SourceError {
        int sampleRate = format.getInteger(MediaFormat.KEY_SAMPLE_RATE);
        int count = format.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
        int encoding = format.containsKey(MediaFormat.KEY_PCM_ENCODING)
                ? format.getInteger(MediaFormat.KEY_PCM_ENCODING) : AudioFormat.ENCODING_PCM_16BIT;
        if (!Arrays.asList(8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000).contains(sampleRate)
                || count < 1 || count > 2 || encoding != AudioFormat.ENCODING_PCM_16BIT
                || (started && (rate != sampleRate || channels != count))) {
            throw new SourceError("Formato fora do perfil da caixa. Use áudio PCM de 16 bits, mono ou estéreo, até 48 kHz.");
        }
        rate = sampleRate;
        channels = count;
    }

    private void consume(ByteBuffer incoming) throws Exception {
        if (incoming.remaining() % (channels * 2) != 0) throw new SourceError("Amostra de áudio incompleta.");
        start();
        while (incoming.hasRemaining() && !cached) {
            int size = Math.min(block.length - fill, incoming.remaining());
            incoming.get(block, fill, size);
            fill += size;
            if (fill == block.length) sendBlock();
        }
    }

    private void start() throws Exception {
        if (started) return;
        JSONObject begin = new JSONObject(track.toString()).put("rate", rate).put("channels", channels);
        JSONObject answer = retry(() -> box.post("/v1/audio/begin", begin));
        cached = answer.optBoolean("cached");
        sent = answer.optInt("offset", 0);
        if (sent < 0 || sent > MAX_AUDIO_BYTES || sent % (channels * 2) != 0) {
            throw new IOException("A caixa retornou um deslocamento inválido.");
        }
        started = true;
    }

    private void sendBlock() throws Exception {
        if (fill == 0 || cached) return;
        int end = decoded + fill;
        if (end > MAX_AUDIO_BYTES) throw new SourceError("A faixa ultrapassa o limite de 128 MiB em WAV.");
        if (end > sent) {
            // Uma retomada pode cair no meio do bloco decodificado pelo Android.
            int skip = Math.max(0, sent - decoded);
            if (skip > 0) System.arraycopy(block, skip, block, 0, fill - skip);
            int offset = decoded + skip;
            int count = fill - skip;
            JSONObject result = retry(() -> box.chunk(id, offset, block, count));
            sent = result.getInt("offset");
            if (sent != end) throw new IOException("A caixa não confirmou todos os bytes do bloco.");
        }
        decoded = end;
        fill = 0;
    }

    private interface Request { JSONObject send() throws Exception; }
    private JSONObject retry(Request request) throws Exception {
        for (int attempt = 0; ; attempt++) {
            checkCancelled();
            try {
                return request.send();
            } catch (LocalBoxHttp.ResponseError rejection) {
                throw rejection;
            } catch (IOException connection) {
                if (attempt == 3) throw connection;
                Thread.sleep(350L * (attempt + 1));
            }
        }
    }

    private void checkCancelled() throws InterruptedIOException {
        if (cancelled.get() || Thread.currentThread().isInterrupted()) {
            throw new InterruptedIOException("Envio cancelado.");
        }
    }

    private void download(URL source, Map<String, String> headers, File file) throws IOException {
        HttpsURLConnection connection = (HttpsURLConnection) source.openConnection();
        connection.setInstanceFollowRedirects(false);
        connection.setConnectTimeout(12000);
        connection.setReadTimeout(12000);
        for (Map.Entry<String, String> header : headers.entrySet()) {
            connection.setRequestProperty(header.getKey(), header.getValue());
        }
        try {
            if (connection.getResponseCode() != 200) throw new SourceError("A origem do áudio expirou ou recusou o acesso.");
            try (InputStream in = connection.getInputStream(); FileOutputStream out = new FileOutputStream(file)) {
                byte[] bytes = new byte[32 * 1024];
                int total = 0;
                for (int n; (n = in.read(bytes)) >= 0;) {
                    checkCancelled();
                    total += n;
                    if (total > MAX_AUDIO_BYTES) throw new SourceError("A faixa excede o limite de tamanho.");
                    out.write(bytes, 0, n);
                }
            }
        } catch (InterruptedIOException | SourceError e) {
            throw e;
        } catch (IOException e) {
            throw new SourceError("Não foi possível obter o áudio no celular.", e);
        } finally {
            connection.disconnect();
        }
    }
}
