"""Abre a imagem de flash da Box na máquina ESP32-S3 do QEMU da Espressif."""
import argparse
from collections import deque
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import threading
import time


def command(flash, bind, port, display, qmp_port=None):
    args = [
        "qemu-system-xtensa", "-machine", "esp32s3", "-m", "8M",
        "-global", "driver=ssi_psram,property=is_octal,value=true",
        "-drive", f"file={flash},if=mtd,format=raw",
        "-nic", f"user,model=open_eth,mac=52:54:00:12:34:56,hostfwd=tcp:{bind}:{port}-:80",
        "-display", display, "-serial", "stdio", "-monitor", "none", "-no-reboot",
    ]
    if qmp_port is not None:
        args += ["-qmp", f"tcp:127.0.0.1:{qmp_port},server=on,wait=off"]
    return args


def display_frames(listener, filename, frames, stopped, errors, wake):
    """Lê a tela pelo QMP sem interromper os eventos da janela."""
    try:
        connection, _ = listener.accept()
        with connection, connection.makefile("rb") as replies:
            connection.settimeout(4)
            if "QMP" not in json.loads(replies.readline()):
                raise RuntimeError("O monitor do QEMU não respondeu.")

            def request(operation, arguments=None):
                packet = {"execute": operation}
                if arguments:
                    packet["arguments"] = arguments
                connection.sendall(json.dumps(packet).encode("utf-8") + b"\n")
                while line := replies.readline():
                    answer = json.loads(line)
                    if "return" in answer or "error" in answer:
                        return answer
                raise RuntimeError("A conexão com o QEMU foi encerrada.")

            if "error" in request("qmp_capabilities"):
                raise RuntimeError("O QEMU recusou a inicialização do monitor.")
            previous = None
            interactive_until = 0.0
            while not stopped.is_set():
                if wake.is_set():
                    wake.clear()
                    interactive_until = time.monotonic() + 0.4
                answer = request("screendump", {"filename": str(filename)})
                if "return" in answer:
                    frame = filename.read_bytes()
                    if frame != previous:
                        frames.append(frame)
                        previous = frame
                wake.wait(0.05 if time.monotonic() < interactive_until else 0.17)
            request("quit")
    except (OSError, ValueError, RuntimeError) as error:
        if not stopped.is_set():
            errors.append(str(error))


def run_with_mouse(flash, bind, port, environment):
    try:
        import tkinter as tk
    except ImportError as error:
        raise RuntimeError("O Python precisa do Tcl/Tk. Verifique com py -3 -m tkinter.") from error

    try:
        window = tk.Tk()
    except tk.TclError as error:
        raise RuntimeError(f"Não foi possível abrir a janela do Box. {error}") from error

    width, height = 800, 480
    window.title("LomaTunesBox")
    window.protocol("WM_DELETE_WINDOW", window.quit)
    window.resizable(False, False)
    screen = tk.Canvas(window, width=width, height=height, bg="#121212", highlightthickness=0)
    screen.pack()
    picture = screen.create_image(0, 0, anchor="nw")
    info = screen.create_text(width // 2, height // 2, text="Iniciando o LomaTunesBox…", fill="white")
    frames, errors = deque(maxlen=1), deque(maxlen=1)
    stopped = threading.Event()
    wake = threading.Event()
    photo = None

    try:
        with tempfile.TemporaryDirectory(prefix="loma-qemu-") as folder, socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen(1)
            listener.settimeout(12)
            args = command(flash, bind, port, "sdl")
            args += ["-qmp", f"tcp:127.0.0.1:{listener.getsockname()[1]},server=off"]
            environment["SDL_VIDEODRIVER"] = "dummy"
            with subprocess.Popen(args, stdin=subprocess.PIPE, env=environment) as process:
                worker = threading.Thread(target=display_frames, args=(
                    listener, Path(folder) / "lcd.ppm", frames, stopped, errors, wake,
                ), daemon=True)
                worker.start()

                def refresh():
                    nonlocal photo
                    if frames:
                        image = tk.PhotoImage(data=frames.popleft(), format="ppm")
                        screen.itemconfigure(picture, image=image)
                        photo = image
                        screen.itemconfigure(info, text="")
                    if process.poll() is not None or errors:
                        message = errors.pop() if errors else f"O QEMU encerrou com código {process.returncode}."
                        screen.itemconfigure(picture, image="")
                        screen.itemconfigure(info, text=message, width=width - 40)
                        return
                    window.after(30, refresh)

                def tap(event):
                    if photo is None or photo.width() != width or photo.height() != height:
                        return
                    if 0 <= event.x < width and 0 <= event.y < height and process.poll() is None:
                        try:
                            process.stdin.write(f"tap {event.x} {event.y}\n".encode("ascii"))
                            process.stdin.flush()
                            wake.set()
                        except OSError as error:
                            errors.append(str(error))

                screen.bind("<ButtonRelease-1>", tap)
                try:
                    refresh()
                    window.mainloop()
                finally:
                    stopped.set()
                    wake.set()
                    try:
                        process.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait()
                    worker.join(timeout=1)
                return process.returncode
    finally:
        window.destroy()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("flash", type=Path)
    parser.add_argument("--bind", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=18080)
    display = parser.add_mutually_exclusive_group()
    display.add_argument("--headless", action="store_true")
    display.add_argument("--mouse", action="store_true", help="abre a tela do Box com cliques do mouse")
    options = parser.parse_args()
    if not options.flash.is_file() or options.flash.stat().st_size != 16 * 1024 * 1024:
        parser.error("use uma imagem de flash QEMU de 16 MiB")
    environment = os.environ.copy()
    if options.headless:
        # O framebuffer virtual precisa de um consumidor de vídeo para concluir os flushes.
        environment["SDL_VIDEODRIVER"] = "dummy"
    try:
        if options.mouse:
            return run_with_mouse(options.flash.resolve(), options.bind, options.port, environment)
        return subprocess.call(command(options.flash.resolve(), options.bind, options.port, "sdl"),
                               env=environment)
    except FileNotFoundError:
        parser.error("qemu-system-xtensa da Espressif não está no PATH")
    except RuntimeError as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    raise SystemExit(main())
