package com.lomatunes.app;

import android.content.Intent;
import android.os.Build;

import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.bridge.ReadableMap;

import org.json.JSONObject;

import java.io.IOException;
import java.io.InterruptedIOException;
import java.net.URL;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.atomic.AtomicLong;

public final class LomaTunesBoxModule extends ReactContextBaseJavaModule {
    private final ExecutorService control = Executors.newSingleThreadExecutor();
    private final ExecutorService content = Executors.newSingleThreadExecutor();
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
        if (!kind.equals("catalog") && !kind.equals("lyrics")) {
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
        audio.shutdownNow();
        super.invalidate();
    }
}
