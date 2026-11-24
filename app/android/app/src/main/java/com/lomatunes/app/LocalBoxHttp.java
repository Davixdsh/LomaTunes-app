package com.lomatunes.app;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;

final class LocalBoxHttp implements AutoCloseable {
    private final String address;
    private final String key;
    private Socket socket;
    private BufferedInputStream input;
    private BufferedOutputStream output;

    static final class ResponseError extends IOException {
        final int status;

        ResponseError(int status, String message) {
            super(message);
            this.status = status;
        }
    }

    LocalBoxHttp(String address, String key) throws IOException {
        if (!isPrivateAddress(address)) {
            throw new IOException("Digite o IP local da caixa, por exemplo 192.168.1.20.");
        }
        if (key != null && !key.matches("[0-9a-f]{32}")) {
            throw new IOException("Pareie o celular com a caixa.");
        }
        this.address = address;
        this.key = key;
    }

    static boolean isPrivateAddress(String address) {
        if (address == null || !address.matches("[0-9]{1,3}(\\.[0-9]{1,3}){3}")) return false;
        String[] parts = address.split("\\.");
        int[] octets = new int[4];
        for (int i = 0; i < parts.length; i++) {
            if (parts[i].length() > 1 && parts[i].startsWith("0")) return false;
            octets[i] = Integer.parseInt(parts[i]);
            if (octets[i] > 255) return false;
        }
        if (octets[3] == 0 || octets[3] == 255) return false;
        return octets[0] == 10 || (octets[0] == 192 && octets[1] == 168)
                || (octets[0] == 172 && octets[1] >= 16 && octets[1] <= 31);
    }

    JSONObject get(String path) throws IOException, JSONException {
        return request("GET", path, Collections.emptyMap(), null, 0);
    }

    JSONObject post(String path, JSONObject json) throws IOException, JSONException {
        return postJson(path, json.toString());
    }

    JSONObject postJson(String path, String json) throws IOException, JSONException {
        byte[] bytes = json.getBytes(StandardCharsets.UTF_8);
        return request("POST", path, Collections.singletonMap("Content-Type", "application/json"), bytes, bytes.length);
    }

    JSONObject chunk(String id, int offset, byte[] bytes, int size) throws IOException, JSONException {
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("Content-Type", "application/octet-stream");
        headers.put("X-Track", id);
        headers.put("X-Offset", Integer.toString(offset));
        return request("POST", "/v1/audio/chunk", headers, bytes, size);
    }

    private void connect() throws IOException {
        if (socket != null) return;
        Socket opened = new Socket();
        socket = opened;
        opened.connect(new InetSocketAddress(address, 80), 2400);
        opened.setSoTimeout(6500);
        opened.setTcpNoDelay(true);
        input = new BufferedInputStream(opened.getInputStream());
        output = new BufferedOutputStream(opened.getOutputStream());
    }

    private JSONObject request(String method, String path, Map<String, String> headers, byte[] body, int size)
            throws IOException, JSONException {
        try {
            return exchange(method, path, headers, body, size);
        } catch (IOException | JSONException e) {
            close();
            throw e;
        }
    }

    private JSONObject exchange(String method, String path, Map<String, String> headers, byte[] body, int size)
            throws IOException, JSONException {
        connect();
        StringBuilder request = new StringBuilder(method).append(' ').append(path)
                .append(" HTTP/1.1\r\nHost: ").append(address)
                .append("\r\nConnection: keep-alive\r\nAccept: application/json\r\n");
        if (key != null) request.append("X-Box-Key: ").append(key).append("\r\n");
        for (Map.Entry<String, String> header : headers.entrySet()) {
            request.append(header.getKey()).append(": ").append(header.getValue()).append("\r\n");
        }
        if (body != null) request.append("Content-Length: ").append(size).append("\r\n");
        request.append("\r\n");
        output.write(request.toString().getBytes(StandardCharsets.US_ASCII));
        if (body != null) output.write(body, 0, size);
        output.flush();

        String[] statusLine = line().split(" ", 3);
        if (statusLine.length < 2 || !statusLine[0].startsWith("HTTP/1.")
                || !statusLine[1].matches("[1-5][0-9]{2}")) {
            throw new IOException("Resposta desconhecida da caixa.");
        }
        int status = Integer.parseInt(statusLine[1]);
        int length = -1;
        boolean closing = false;
        for (int i = 0; i < 24; i++) {
            String header = line();
            if (header.isEmpty()) break;
            int colon = header.indexOf(':');
            if (colon <= 0 || i == 23) throw new IOException("Cabeçalho inválido da caixa.");
            String name = header.substring(0, colon).toLowerCase(Locale.ROOT);
            String value = header.substring(colon + 1).trim();
            if (name.equals("content-length") && value.matches("[0-9]{1,5}")) {
                length = Integer.parseInt(value);
            }
            if (name.equals("connection") && value.equalsIgnoreCase("close")) closing = true;
        }
        if (length < 0 || length > 8192) throw new IOException("Resposta longa ou incompleta da caixa.");
        byte[] data = new byte[length];
        for (int offset = 0; offset < length;) {
            int count = input.read(data, offset, length - offset);
            if (count < 0) throw new EOFException("A caixa interrompeu a resposta.");
            offset += count;
        }
        if (closing) close();
        JSONObject json = new JSONObject(new String(data, StandardCharsets.UTF_8));
        if (status >= 300) throw new ResponseError(status, json.optString("error", "A caixa recusou o pedido."));
        return json;
    }

    private String line() throws IOException {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        while (bytes.size() < 768) {
            int value = input.read();
            if (value < 0) throw new EOFException("Sem resposta do LomaTunesBox.");
            if (value == '\r') {
                if (input.read() != '\n') throw new IOException("Cabeçalho inválido da caixa.");
                return bytes.toString("US-ASCII");
            }
            bytes.write(value);
        }
        throw new IOException("Cabeçalho muito longo.");
    }

    @Override public void close() {
        Socket current = socket;
        socket = null;
        if (current != null) {
            try { current.close(); } catch (IOException ignored) { }
        }
    }
}
