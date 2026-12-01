"""Exercita o firmware Xtensa da Box por UART e HTTP no QEMU."""
import argparse
import base64
from contextlib import contextmanager
import json
import os
from pathlib import Path
import queue
import shutil
import socket
import struct
import subprocess
import tempfile
from threading import Thread
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from run_qemu import command

TRACK = {"id": "e4mULaQ198a", "title": "Faixa de teste", "artist": "LomaTunes"}
RELATED = {"id": "d3lHjaP74Ks", "title": "Outra música", "artist": "LomaTunes"}
CATALOG = {
    "revision": "ba5e-1",
    "profile": {"name": "Pessoa de teste", "guest": False, "plays": 12, "mostPlayedCount": 1, "historyCount": 1},
    "mostPlayed": [TRACK], "history": [TRACK], "mix": ["LomaTunes"],
    "playlists": [{"name": "Minha playlist", "tracks": [TRACK]}],
}
LYRICS = {"id": TRACK["id"], "timed": True, "lines": [
    {"ms": 0, "text": "Primeiro verso"},
    {"ms": 1500, "text": "Segundo verso"},
]}
RATE = 44100
PORT = 18080
QMP = 18444


class Box:
    def __init__(self, process):
        self.process = process
        self.lines = queue.Queue()
        self.key = ""

    def console(self, line):
        self.process.stdin.write(line + "\n")
        self.process.stdin.flush()

    def snapshot(self):
        self.console("status")
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            try:
                line = self.lines.get(timeout=max(0.01, deadline - time.monotonic()))
            except queue.Empty:
                break
            if "QEMU_STATE " in line:
                return dict(field.split("=", 1) for field in line.split("QEMU_STATE ", 1)[1].split())
        raise TimeoutError("O console do ESP32-S3 virtual não respondeu")

    def http(self, route, body=None, status=200, **headers):
        if self.key:
            headers["X-Box-Key"] = self.key
        if isinstance(body, dict):
            headers["Content-Type"] = "application/json"
            body = json.dumps(body).encode()
        request = Request(f"http://127.0.0.1:{PORT}/v1{route}", data=body, headers=headers)
        try:
            response = urlopen(request, timeout=5)
        except HTTPError as exc:
            response = exc
        with response:
            payload = json.load(response)
            assert response.code == status, (route, response.code, status, payload)
            return payload

    def tap(self, x, y):
        self.console(f"tap {x} {y}")
        wait_for(lambda: self.snapshot()["touch"] == "0", 10, self.process)
        time.sleep(0.4)  # Aguarda a animação de navegação da LVGL.

    def screenshot(self, path):
        def reply(stream):
            while True:
                line = stream.readline()
                if not line:
                    raise EOFError("QMP encerrou a conexão")
                result = json.loads(line)
                if "event" not in result:
                    return result

        with socket.create_connection(("127.0.0.1", QMP), timeout=10) as sock:
            with sock.makefile("rwb") as stream:
                assert "QMP" in reply(stream)
                for request in ({"execute": "qmp_capabilities"},
                                {"execute": "screendump", "arguments": {"filename": str(path)}}):
                    stream.write(json.dumps(request).encode() + b"\n")
                    stream.flush()
                    result = reply(stream)
                    assert "return" in result, result


@contextmanager
def boot(flash, log):
    environment = {**os.environ, "SDL_VIDEODRIVER": "dummy"}
    with subprocess.Popen(command(flash, "127.0.0.1", PORT, "sdl", QMP), stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                          encoding="utf-8", errors="replace", env=environment) as process, log.open("w") as output:
        box = Box(process)

        def capture():
            for line in process.stdout:
                output.write(line)
                output.flush()
                if "QEMU_STATE " in line:
                    box.lines.put(line)

        reader = Thread(target=capture, daemon=True)
        reader.start()
        try:
            wait_for(lambda: box.http("/state", status=401), 120, process)
            yield box
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
            reader.join()


def wait_for(check, timeout, process, interval=0.3):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError(f"QEMU encerrou com status {process.returncode}")
        try:
            answer = check()
            if answer:
                return answer
        except OSError:
            pass
        time.sleep(interval)
    raise TimeoutError(f"Condição não atingida em {timeout} segundos")


def frames(box):
    return int(box.snapshot()["frames"])


def check_screen(box, path):
    box.screenshot(path)
    magic, size, depth, pixels = path.read_bytes().split(b"\n", 3)
    assert magic == b"P6" and size.split() == [b"800", b"480"] and depth == b"255"
    for number, color in enumerate((b"\xff\x00\x00", b"\x00\xff\x00", b"\x00\x00\xff",
                                    b"\xff\xff\xff", b"\x00\x00\x00")):
        offset = 3 * (160 * number + 80 + 800 * 150)
        assert pixels[offset:offset + 3] == color, (number, pixels[offset:offset + 3])


def check_cover(box, path):
    box.screenshot(path)
    magic, size, depth, pixels = path.read_bytes().split(b"\n", 3)
    assert magic == b"P6" and size.split() == [b"800", b"480"] and depth == b"255"
    for x, y in ((45, 90), (136, 180), (225, 272)):
        offset = 3 * (x + 800 * y)
        assert pixels[offset:offset + 3] == b"\xff\x00\x00", (x, y, pixels[offset:offset + 3])


def screen_pixel(box, x, y):
    path = Path("qemu-test-frame.ppm").resolve()
    box.screenshot(path)
    try:
        pixels = path.read_bytes().split(b"\n", 3)[3]
        offset = 3 * (x + 800 * y)
        return pixels[offset:offset + 3]
    finally:
        path.unlink(missing_ok=True)


def check_wifi_screen(box):
    box.tap(140, 180)  # Redes Wi-Fi.
    box.screenshot(Path("qemu-wifi.ppm").resolve())
    box.tap(140, 157)  # Rede protegida.
    assert screen_pixel(box, 595, 142) == b"\x18\xba\x52", "A rede protegida deve pedir a senha"
    box.screenshot(Path("qemu-wifi-senha.ppm").resolve())
    box.tap(94, 147)  # Campo senha.
    assert screen_pixel(box, 95, 280) == b"\x21\x20\x21"
    box.tap(450, 228)
    assert screen_pixel(box, 95, 280) != b"\x21\x20\x21"
    box.tap(712, 44)  # Fechar senha.
    box.tap(712, 44)  # Voltar das redes.


def search_from_screen(box, *, capture=False):
    box.tap(300, 84)
    box.tap(70, 155)  # Campo de busca.
    if capture:
        path = Path("qemu-teclado.ppm").resolve()
        box.screenshot(path)
        pixels = path.read_bytes().split(b"\n", 3)[3]
        def pixel(x, y):
            offset = 3 * (x + 800 * y)
            return pixels[offset:offset + 3]
        assert pixel(20, 280) == pixel(95, 280) != pixel(80, 280)  # Teclas especial e comum.
        box.tap(400, 210)
        assert screen_pixel(box, 95, 280) != pixel(95, 280), "Teclado continua aberto após toque fora"
        box.tap(70, 155)
    box.tap(115, 289)  # Q no teclado virtual.
    box.tap(650, 156)  # Buscar.


def request_audio(box):
    assert box.http("/state")["audio"]
    search_from_screen(box, capture=True)
    search = box.http("/state")["request"]
    assert search and search["type"] == "search" and search["query"].lower() == "q", search
    box.http("/results", {"seq": search["seq"], "tracks": [TRACK]})
    time.sleep(0.6)
    box.tap(144, 248)
    play = box.http("/state")["request"]
    assert play and play["type"] == "play" and play["track"] == TRACK, play


def play_and_save(box):
    assert box.http("/state")["sd"]
    parameters = {**TRACK, "rate": RATE, "channels": 2}
    assert box.http("/audio/begin", parameters) == {"cached": False, "offset": 0}
    frame = struct.pack("<hh", 2000, -1000)
    chunk = frame * 16384

    def send(offset, expected=200):
        return box.http("/audio/chunk", chunk, status=expected,
                        **{"X-Track": TRACK["id"], "X-Offset": str(offset)})

    send(len(chunk), 409)
    offset = 0
    for _ in range(9):
        offset = send(offset)["offset"]
    assert send(0)["offset"] == offset  # Uma repetição não acrescenta dados.
    # O celular pausa o envio. O box continua consumindo o que já chegou.
    first = wait_for(lambda: frames(box), 12, box.process)
    state = box.http("/state")
    assert state["lyricsFor"] == TRACK and state["coverFor"] == TRACK["id"], state
    assert state["recommendationsFor"] == TRACK
    assert box.http("/recommendations", {"id": TRACK["id"], "tracks": [TRACK, RELATED, RELATED]})["ok"]
    assert "recommendationsFor" not in box.http("/state")
    assert box.http("/cover", {"id": TRACK["id"], "rgb": "AAA="}, status=400)["error"]
    assert box.http("/lyrics", LYRICS)["ok"]
    assert box.snapshot()["lyrics"] == "2"
    assert "lyricsFor" not in box.http("/state")
    rgb = base64.b64encode(struct.pack("<H", 0xf800) * (112 * 112)).decode()
    assert box.http("/cover", {"id": TRACK["id"], "rgb": rgb})["ok"]
    assert "coverFor" not in box.http("/state")
    time.sleep(0.45)
    check_cover(box, Path("qemu-letra.ppm").resolve())
    time.sleep(0.15)
    assert frames(box) > first
    assert box.http("/audio/begin", parameters)["offset"] == offset
    for _ in range(15):
        offset = send(offset)["offset"]
    box.http("/audio/end", {"id": TRACK["id"], "bytes": offset - len(frame)}, status=409)
    box.http("/audio/end", {"id": TRACK["id"], "bytes": offset})
    expect = offset // len(frame)
    play_button_green = b"\x18\xba\x52"
    wait_for(lambda: screen_pixel(box, 445, 190) != play_button_green, 9, box.process)
    box.screenshot(Path("qemu-letra-expandida.ppm").resolve())
    box.tap(75, 304)
    assert screen_pixel(box, 445, 190) == play_button_green, "Controle do player não voltou ao tocar"
    box.tap(270 + 176 + 24, 275)
    box.screenshot(Path("qemu-recomendacoes.ppm").resolve())
    wait_for(lambda: frames(box) >= expect, 20, box.process)
    pcm = box.snapshot()
    assert int(pcm["frames"]) == expect
    assert int(pcm["sum"]) == 550 * expect  # (2000 - 1000) / 2 × 55%, em dois canais.
    assert int(pcm["rate"]) == RATE and pcm["mono"] == "1"
    assert pcm["saved"] == "1"
    return expect


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("image", type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as folder:
        flash = Path(folder, "flash.bin")
        shutil.copyfile(args.image, flash)
        with boot(flash, Path("qemu-boot.log")) as box:
            wait_for(lambda: box.snapshot()["ip"] != "-", 20, box.process)
            box.screenshot(Path("qemu-interface.ppm").resolve())
            box.tap(700, 84)
            box.tap(200, 380)
            check_wifi_screen(box)
            box.tap(115, 291)
            pin = box.snapshot()["pin"]
            assert pin.isdigit() and len(pin) == 6, pin
            box.http("/pair", {"pin": ("0" if pin[0] != "0" else "1") + pin[1:]}, status=403)
            box.key = box.http("/pair", {"pin": pin})["key"]
            print("Pareamento e autenticação HTTP OK", flush=True)
            state = box.http("/state")
            assert state["content"] == 1 and state["catalogRevision"] == ""
            assert box.http("/catalog", CATALOG)["ok"]
            assert box.http("/state")["catalogRevision"] == CATALOG["revision"]
            box.tap(714, 73)
            box.screenshot(Path("qemu-perfil.ppm").resolve())
            box.tap(100, 84)
            box.screenshot(Path("qemu-inicio.ppm").resolve())
            request_audio(box)
            print("Busca e seleção pela interface com a API do celular OK", flush=True)
            expected = play_and_save(box)
            key = box.key
            print("Envio parcial, retomada, áudio PCM e persistência WAV OK", flush=True)

        with boot(flash, Path("qemu-restart.log")) as box:
            offline = box.snapshot()
            assert offline["live"] == "0" and offline["catalog"] == CATALOG["revision"], offline
            search_from_screen(box)
            cached = box.snapshot()
            assert cached["live"] == "0" and cached["pending"] == "0" and cached["results"] == "1", cached
            box.tap(144, 248)
            wait_for(lambda: box.snapshot()["lyrics"] == "2", 5, box.process)
            assert box.snapshot()["recommendations"] == "1"
            check_cover(box, Path("qemu-capa-offline.ppm").resolve())
            wait_for(lambda: frames(box) >= expected, 20, box.process)
            assert box.snapshot()["live"] == "0"
            box.tap(710, 44)
            box.tap(500, 84)
            box.tap(145, 237)
            wait_for(lambda: frames(box) >= expected * 2, 20, box.process)
            assert box.snapshot()["live"] == "0"
            time.sleep(0.5)
            box.key = key
            assert box.http("/state")["sd"]  # Mesmo token após reinício.
            print("Catálogo, busca, áudio e letra disponíveis sem celular após reinício OK", flush=True)
            box.tap(710, 44)
            box.tap(700, 84)
            box.tap(200, 380)
            box.tap(120, 430)
            time.sleep(0.5)
            check_screen(box, Path("qemu-cores.ppm").resolve())
            wait_for(lambda: frames(box) >= expected * 2 + 30 * 480, 10, box.process)
            assert box.snapshot()["rate"] == "48000"
            print("Diagnóstico LVGL em RGB565 e geração do tom de 400 Hz OK", flush=True)


if __name__ == "__main__":
    main()
