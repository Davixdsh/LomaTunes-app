package com.lomatunes.app;

import android.content.Intent;
import android.os.Build;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Rect;
import android.util.Base64;

import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.bridge.ReadableMap;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.IOException;
import java.io.InterruptedIOException;
import java.net.URL;
import java.net.HttpURLConnection;
import java.security.SecureRandom;
import java.util.Locale;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.atomic.AtomicLong;

public final class LomaTunesBoxModule extends ReactContextBaseJavaModule {
    private final ExecutorService control = Executors.newSingleThreadExecutor();
    private final ExecutorService content = Executors.newSingleThreadExecutor();
    private final ExecutorService covers = Executors.newSingleThreadExecutor();
    private final ExecutorService audio = Executors.newSingleThreadExecutor();
    private final AtomicLong audioGeneration = new AtomicLong();

    public LomaTunesBoxModule(ReactApplicationContext context) { super(context); }

    @Override public String getName() { return "LomaTunesBox"; }

    private interface Work { JSONObject run() throws Exception; }

    private void run(ExecutorService executor, Promise promise, Work job) {
        try {
            executor.execute(() -> {
                try {
                    promise.resolve(job.run().toString());
                } catch (LocalBoxHttp.ResponseError e) {
                    promise.reject("BOX_HTTP_" + e.status, e.getMessage());
                } catch (BoxPcmSender.SourceError e) {
                    promise.reject("BOX_SOURCE", e.getMessage());
                } catch (InterruptedIOException e) {
                    promise.reject("BOX_CONNECTION", "O envio ou a conexão com a caixa foi interrompido.");
                } catch (Exception e) {
                    promise.reject("BOX_CONNECTION", "Não foi possível concluir a comunicação com o LomaTunesBox.");
                }
            });
        } catch (RejectedExecutionException e) {
            promise.reject("BOX_CONNECTION", "O serviço da caixa está indisponível.");
        }
    }

    @ReactMethod
    public void pair(String address, String pin, Promise promise) {
        run(control, promise, () -> {
            if (!pin.matches("[0-9]{6}")) throw new LocalBoxHttp.ResponseError(400, "Use o código de seis dígitos da caixa.");
            try (LocalBoxHttp box = new LocalBoxHttp(address, null)) {
                return box.post("/v1/pair", new JSONObject().put("pin", pin));
            }
        });
    }

    @ReactMethod
    public void beginPhonePairing(String address, Promise promise) {
        run(control, promise, () -> {
            SecureRandom random = new SecureRandom();
            String pin = String.format(Locale.ROOT, "%06d", random.nextInt(1000000));
            byte[] randomBytes = new byte[16];
            random.nextBytes(randomBytes);
            StringBuilder ticket = new StringBuilder(32);
            for (byte value : randomBytes) ticket.append(String.format(Locale.ROOT, "%02x", value & 0xff));
            try (LocalBoxHttp box = new LocalBoxHttp(address, null)) {
                JSONObject result = box.post("/v1/pair", new JSONObject().put("mode", "phone")
                    .put("pin", pin).put("ticket", ticket.toString()));
                if (!result.optBoolean("pending")) throw new LocalBoxHttp.ResponseError(400, "Atualize o firmware para gerar o código pelo app.");
                return new JSONObject().put("pin", pin).put("ticket", ticket.toString());
            }
        });
    }

    @ReactMethod
    public void checkPhonePairing(String address, String ticket, Promise promise) {
        run(control, promise, () -> {
            if (!ticket.matches("[a-f0-9]{32}")) throw new LocalBoxHttp.ResponseError(400, "Pareamento inválido.");
            try (LocalBoxHttp box = new LocalBoxHttp(address, null)) {
                return box.post("/v1/pair", new JSONObject().put("mode", "status").put("ticket", ticket));
            }
        });
    }

    @ReactMethod
    public void state(String address, String key, Promise promise) {
        run(control, promise, () -> {
            try (LocalBoxHttp box = new LocalBoxHttp(address, key)) { return box.get("/v1/state"); }
        });
    }

    @ReactMethod
    public void reply(String address, String key, String json, Promise promise) {
        run(control, promise, () -> {
            try (LocalBoxHttp box = new LocalBoxHttp(address, key)) {
                return box.post("/v1/results", new JSONObject(json));
            }
        });
    }

    @ReactMethod
    public void publishContent(String address, String key, String kind, String json, Promise promise) {
        if (!kind.equals("catalog") && !kind.equals("lyrics") && !kind.equals("recommendations")) {
            promise.reject("BOX_CONTENT", "Tipo de conteúdo inválido.");
            return;
        }
        run(content, promise, () -> {
            try (LocalBoxHttp box = new LocalBoxHttp(address, key)) {
                return box.postJson("/v1/" + kind, json);
            }
        });
    }

    @ReactMethod
    public void sendCover(String address, String key, String id, Promise promise) {
        if (!id.matches("[A-Za-z0-9_-]{11}")) {
            promise.reject("BOX_CONTENT", "Faixa inválida.");
            return;
        }
        run(covers, promise, () -> {
            JSONObject packet = new JSONObject().put("id", id).put("rgb", trackCover(id));
            try (LocalBoxHttp box = new LocalBoxHttp(address, key)) {
                // Android JSON can escape "/" in Base64 and nearly double the packet size.
                return box.postJson("/v1/cover", packet.toString().replace("\\/", "/"));
            }
        });
    }

    private static String trackCover(String id) throws IOException {
        final int side = 112;
        final int limit = 512 * 1024;
        HttpURLConnection request = (HttpURLConnection) new URL(
                "https://i.ytimg.com/vi/" + id + "/hqdefault.jpg").openConnection();
        request.setInstanceFollowRedirects(false);
        request.setConnectTimeout(3000);
        request.setReadTimeout(3000);
        byte[] jpeg;
        try (InputStream in = request.getInputStream();
             ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] chunk = new byte[4096];
            for (int size; (size = in.read(chunk)) != -1;) {
                if (out.size() + size > limit) throw new IOException("Capa muito grande.");
                out.write(chunk, 0, size);
            }
            jpeg = out.toByteArray();
        } finally {
            request.disconnect();
        }
        Bitmap image = BitmapFactory.decodeByteArray(jpeg, 0, jpeg.length);
        if (image == null) throw new IOException("Capa indisponível.");
        Bitmap thumbnail = Bitmap.createBitmap(side, side, Bitmap.Config.ARGB_8888);
        try {
            int size = Math.min(image.getWidth(), image.getHeight());
            int x = (image.getWidth() - size) / 2;
            int y = (image.getHeight() - size) / 2;
            new Canvas(thumbnail).drawBitmap(image, new Rect(x, y, x + size, y + size),
                    new Rect(0, 0, side, side), new Paint(Paint.FILTER_BITMAP_FLAG));
            int[] pixels = new int[side * side];
            thumbnail.getPixels(pixels, 0, side, 0, 0, side, side);
            byte[] rgb = new byte[pixels.length * 2];
            for (int i = 0; i < pixels.length; i++) {
                int color = pixels[i];
                int value = ((color >>> 8) & 0xf800) | ((color >>> 5) & 0x07e0) | ((color >>> 3) & 0x001f);
                rgb[i * 2] = (byte) value;
                rgb[i * 2 + 1] = (byte) (value >>> 8);
            }
            return Base64.encodeToString(rgb, Base64.NO_WRAP);
        } finally {
            thumbnail.recycle();
            image.recycle();
        }
    }

    @ReactMethod
    public void setBackground(boolean enabled, Promise promise) {
        ReactApplicationContext context = getReactApplicationContext();
        Intent intent = new Intent(context, LomaTunesBoxService.class);
        try {
            if (!enabled) context.stopService(intent);
            else if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent);
            else context.startService(intent);
            promise.resolve(null);
        } catch (RuntimeException e) {
            promise.reject("BOX_BACKGROUND", "Abra o LomaTunes para ativar o modo em segundo plano.", e);
        }
    }

    @ReactMethod
    public void waitForBackgroundStop(String runId, Promise promise) {
        LomaTunesBoxService.waitForStop(runId, promise);
    }

    @ReactMethod
    public void playSaved(String address, String key, String id, Promise promise) {
        run(control, promise, () -> {
            try (LocalBoxHttp box = new LocalBoxHttp(address, key)) {
                return box.post("/v1/play", new JSONObject().put("id", id));
            }
        });
    }

    @ReactMethod
    public void sendAudio(String address, String key, String url, ReadableMap requestHeaders, String track, Promise promise) {
        final Map<String, String> headers = new HashMap<>();
        for (Map.Entry<String, Object> item : requestHeaders.toHashMap().entrySet()) {
            if (item.getValue() instanceof String && item.getKey().matches("[A-Za-z0-9-]{1,64}")) {
                String value = (String) item.getValue();
                if (!value.contains("\r") && !value.contains("\n")) headers.put(item.getKey(), value);
            }
        }
        final long generation = audioGeneration.get();
        run(audio, promise, () -> {
            if (generation != audioGeneration.get()) throw new InterruptedIOException();
            try (LocalBoxHttp box = new LocalBoxHttp(address, key)) {
                BoxPcmSender sender = new BoxPcmSender(box, new JSONObject(track),
                        () -> generation != audioGeneration.get());
                sender.send(new URL(url), headers, getReactApplicationContext().getCacheDir());
                return new JSONObject().put("ok", true);
            }
        });
    }

    @ReactMethod public void cancelAudio() { audioGeneration.incrementAndGet(); }

    @Override public void invalidate() {
        cancelAudio();
        control.shutdownNow();
        content.shutdownNow();
        covers.shutdownNow();
        audio.shutdownNow();
        super.invalidate();
    }
}
