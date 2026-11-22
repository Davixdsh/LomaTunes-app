#!/usr/bin/env python3
"""Instala, provisiona e verifica o LomaTunesBox em um Android dedicado."""

import argparse
import json
from pathlib import Path
import re
import shutil
import subprocess
import time


CONFIG_DIR = Path(__file__).resolve().parent
PROFILES = ("rock2f", "rock5c")
BOOT_CHECK_SECONDS = 20


def output(program, *args, timeout=45):
    result = subprocess.run(
        [program, *map(str, args)], capture_output=True, text=True,
        encoding="utf-8", errors="replace", timeout=timeout, check=False,
    )
    if result.returncode:
        detail = result.stderr.strip() or result.stdout.strip()
        raise RuntimeError(detail or f"{Path(program).name} retornou {result.returncode}.")
    return result.stdout.strip()


def admin_component(package, name):
    return f"{package}/{name}"


def owner_state(text, profile):
    if text.strip().lower() == "no owners":
        return "vazio"
    pattern = r"^User\s+(\d+):\s+admin=([^,\s]+),([^\r\n]+)"
    entries = list(re.finditer(pattern, text, re.MULTILINE))
    if not entries:
        raise RuntimeError("Não foi possível interpretar a resposta de 'dpm list-owners'.")
    package = profile["pacote"]
    components = {
        admin_component(package, profile["administrador"]),
        admin_component(package, ".LomaKioskAdmin"),
    }
    if len(entries) == 1:
        user, component, flags = entries[0].groups()
        if user == "0" and component in components and "DeviceOwner" in map(str.strip, flags.split(",")):
            return "caixa"
    return "outro"


def device_info(adb, profile):
    if adb("get-state") != "device":
        raise RuntimeError("A placa precisa estar conectada e autorizada no ADB.")
    model = adb("shell", "getprop", "ro.product.model")
    sdk = adb("shell", "getprop", "ro.build.version.sdk")
    abis = [abi.strip() for abi in adb("shell", "getprop", "ro.product.cpu.abilist").split(",") if abi.strip()]
    supported = profile["abis"] if "abis" in profile else [profile["abi"]]
    if not sdk.isdigit() or int(sdk) < profile["min_sdk"] or not set(abis).intersection(supported):
        raise RuntimeError(f"Android ou arquitetura incompatível (modelo {model}, API {sdk}, ABIs {', '.join(abis)}).")
    if adb("shell", "am", "get-current-user") != "0":
        raise RuntimeError("Use o usuário principal do Android para preparar a caixa.")
    return model, sdk, abis


def check_apk(aapt, apk, package, device_abis):
    if not apk.is_file():
        raise RuntimeError(f"APK não encontrado em {apk}.")
    line = output(aapt, "dump", "badging", apk)
    found = re.search(r"^package: name='([^']+)'", line, re.MULTILINE)
    if found is None or found[1] != package:
        raise RuntimeError(f"Escolha um APK com o pacote {package}.")
    if re.search(r"^application-debuggable\b", line, re.MULTILINE):
        raise RuntimeError("Use o APK release assinado da caixa.")
    native_lines = re.findall(r"^(?:alt-)?native-code:[ \t]*([^\r\n]*)", line, re.MULTILINE)
    apk_abis = {abi for section in native_lines for abi in re.findall(r"'([^']+)'", section)}
    if not apk_abis.intersection(device_abis):
        raise RuntimeError(f"O APK da caixa não contém bibliotecas para as ABIs da placa ({', '.join(device_abis)}).")


def current_owner(adb, profile):
    return owner_state(adb("shell", "dpm", "list-owners"), profile)


def kiosk_status(adb, profile):
    package = profile["pacote"]
    owner = current_owner(adb, profile)
    resolved_home = adb(
        "shell", "cmd", "package", "resolve-activity", "--user", "0", "--brief",
        "-a", "android.intent.action.MAIN", "-c", "android.intent.category.HOME",
    )
    qualified_activity = admin_component(package, profile["atividade"])
    short_activity = admin_component(package, ".MainActivity")
    home = any(line.strip() in {qualified_activity, short_activity} for line in resolved_home.splitlines())
    activity_dump = adb("shell", "dumpsys", "activity")
    locked = bool(re.search(r"\bmLockTaskModeState\s*=\s*LOCKED\b", activity_dump))
    return owner == "caixa", home, locked


def show_status(adb, profile, wait=False):
    deadline = time.monotonic() + (BOOT_CHECK_SECONDS if wait else 0)
    while True:
        owner, home, locked = kiosk_status(adb, profile)
        if (owner and home and locked) or time.monotonic() >= deadline:
            break
        time.sleep(1)
    print(f"Proprietário da caixa: {'sim' if owner else 'não'}")
    print(f"Tela inicial registrada: {'sim' if home else 'não'}")
    print(f"Modo quiosque ativo: {'sim' if locked else 'não'}")
    return 0 if owner and home and locked else 2


def prepare(adb, profile, apk, aapt, device_abis, update=False):
    owner = current_owner(adb, profile)
    if owner == "outro" or (update and owner != "caixa"):
        raise RuntimeError("A configuração de proprietário desta placa não permite a operação solicitada.")
    check_apk(aapt, apk, profile["pacote"], device_abis)
    print(output_install(adb, apk, update or owner == "caixa"))
    if owner == "vazio":
        admin = admin_component(profile["pacote"], profile["administrador"])
        print(adb("shell", "dpm", "set-device-owner", "--user", "0", admin))
        if current_owner(adb, profile) != "caixa":
            raise RuntimeError("O Android ainda não registrou a caixa como proprietário.")
    main = admin_component(profile["pacote"], profile["atividade"])
    response = adb("shell", "am", "start", "-W", "--user", "0", "-n", main)
    if not re.search(r"^Status:\s*ok\b", response, re.MULTILINE):
        raise RuntimeError(f"O Android não confirmou a abertura da caixa. {response}")
    return show_status(adb, profile, wait=True)


def output_install(adb, apk, replace):
    args = ["install"]
    if replace:
        args.append("-r")
    result = adb(*args, apk, timeout=180)
    if not re.search(r"^Success\b", result, re.MULTILINE):
        raise RuntimeError(result or "O Android não confirmou a instalação do APK.")
    return result


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--adb", default=shutil.which("adb") or "adb", help="Caminho do adb ou adb.exe")
    parser.add_argument("--aapt", default=shutil.which("aapt") or "aapt", help="Caminho do aapt ou aapt.exe")
    parser.add_argument("--serial", help="Número de série exibido por adb devices")
    parser.add_argument("--perfil", choices=PROFILES, default="rock2f",
                        help="Perfil da placa (padrão: rock2f)")
    parser.add_argument("acao", choices=["listar", "provisionar", "atualizar", "verificar"])
    parser.add_argument("--apk", type=Path, help="Caminho do APK release da caixa")
    args = parser.parse_args(argv)

    if args.acao != "listar" and not args.serial:
        parser.error("informe --serial com o número da placa.")
    try:
        if args.acao == "listar":
            print(output(args.adb, "devices", "-l"))
            return 0
        profile = json.loads((CONFIG_DIR / f"{args.perfil}.json").read_text(encoding="utf-8"))

        def adb(*command, timeout=45):
            return output(args.adb, "-s", args.serial, *command, timeout=timeout)

        model, sdk, abis = device_info(adb, profile)
        print(f"Perfil {profile['placa']}: {model}, Android API {sdk}, ABIs {', '.join(abis)}, série {args.serial}")
        if args.acao == "verificar":
            return show_status(adb, profile)
        apk = args.apk or (CONFIG_DIR / profile["apk"]).resolve()
        return prepare(adb, profile, apk, args.aapt, abis, update=args.acao == "atualizar")
    except FileNotFoundError as error:
        parser.exit(1, f"Ferramenta ou arquivo não encontrado: {error.filename}. Confira os caminhos e o SDK Android.\n")
    except (RuntimeError, subprocess.TimeoutExpired, OSError, ValueError) as error:
        parser.exit(1, f"Operação interrompida. {error}\n")


if __name__ == "__main__":
    raise SystemExit(main())
