"""Abre a imagem de flash da Box na máquina ESP32-S3 do QEMU da Espressif."""
import argparse
import os
from pathlib import Path
import subprocess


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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("flash", type=Path)
    parser.add_argument("--bind", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=18080)
    parser.add_argument("--headless", action="store_true")
    options = parser.parse_args()
    if not options.flash.is_file() or options.flash.stat().st_size != 16 * 1024 * 1024:
        parser.error("use uma imagem de flash QEMU de 16 MiB")
    environment = os.environ.copy()
    if options.headless:
        # O framebuffer virtual precisa de um consumidor de vídeo para concluir os flushes.
        environment["SDL_VIDEODRIVER"] = "dummy"
    try:
        return subprocess.call(command(options.flash.resolve(), options.bind, options.port, "sdl"),
                               env=environment)
    except FileNotFoundError:
        parser.error("qemu-system-xtensa da Espressif não está no PATH")


if __name__ == "__main__":
    raise SystemExit(main())
