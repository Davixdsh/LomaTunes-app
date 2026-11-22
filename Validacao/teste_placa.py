"""Testes do utilitário de provisionamento com respostas ADB simuladas."""

import importlib.util
import json
from pathlib import Path
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("preparar", ROOT / "Placa" / "preparar.py")
BOARD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(BOARD)
PROFILE = json.loads((BOARD.CONFIG_DIR / "rock2f.json").read_text(encoding="utf-8"))
OLD_PROFILE = json.loads((BOARD.CONFIG_DIR / "rock5c.json").read_text(encoding="utf-8"))
ARM64 = ["arm64-v8a"]
ARM32 = ["armeabi-v7a"]
ADMIN = "com.lomatunes.app.box/com.lomatunes.app.LomaKioskAdmin"
HOME = "com.lomatunes.app.box/com.lomatunes.app.MainActivity"
BOX_OWNER = f"1 owner:\nUser 0: admin={ADMIN},DeviceOwner,Affiliated"


class FakeAdb:
    def __init__(self, owner="no owners", locked=True):
        self.owner = owner
        self.locked = locked
        self.calls = []

    def __call__(self, *args, **kwargs):
        self.calls.append(args)
        if args == ("shell", "dpm", "list-owners"):
            return self.owner
        if args[:3] == ("shell", "dpm", "set-device-owner"):
            self.owner = BOX_OWNER
            return "Success: Device owner set"
        if args[0] == "install":
            return "Performing Streamed Install\nSuccess"
        if args[:3] == ("shell", "am", "start"):
            return "Status: ok"
        if args[:3] == ("shell", "cmd", "package"):
            return HOME
        if args == ("shell", "dumpsys", "activity"):
            return f"mLockTaskModeState={'LOCKED' if self.locked else 'PINNED'}"
        raise AssertionError(args)


class BoardTest(unittest.TestCase):
    def test_owner_requires_device_owner_on_user_zero(self):
        self.assertEqual(BOARD.owner_state("no owners", PROFILE), "vazio")
        self.assertEqual(BOARD.owner_state(BOX_OWNER, PROFILE), "caixa")
        self.assertEqual(BOARD.owner_state(BOX_OWNER.replace("DeviceOwner", "ProfileOwner"), PROFILE), "outro")
        self.assertEqual(BOARD.owner_state(BOX_OWNER.replace("User 0", "User 10"), PROFILE), "outro")
        with self.assertRaises(RuntimeError):
            BOARD.owner_state("Error: unsupported", PROFILE)

    def test_pin_does_not_count_as_kiosk(self):
        self.assertEqual(BOARD.show_status(FakeAdb(BOX_OWNER, locked=False), PROFILE), 2)

    def test_provision_installs_and_sets_owner_only_on_first_use(self):
        adb = FakeAdb()
        with patch.object(BOARD, "check_apk"):
            self.assertEqual(BOARD.prepare(adb, PROFILE, Path("release.apk"), "aapt", ARM64), 0)
            self.assertEqual(BOARD.prepare(adb, PROFILE, Path("release.apk"), "aapt", ARM64, update=True), 0)
        self.assertIn(("install", Path("release.apk")), adb.calls)
        self.assertIn(("install", "-r", Path("release.apk")), adb.calls)
        self.assertEqual(adb.calls.count(("shell", "dpm", "set-device-owner", "--user", "0", ADMIN)), 1)

    def test_provision_does_not_install_on_a_managed_device(self):
        adb = FakeAdb("1 owner:\nUser 0: admin=outro/.Admin,DeviceOwner")
        with patch.object(BOARD, "check_apk") as check, self.assertRaises(RuntimeError):
            BOARD.prepare(adb, PROFILE, Path("release.apk"), "aapt", ARM64)
        check.assert_not_called()
        self.assertFalse(any(call[0] == "install" for call in adb.calls))

    def test_badging_rejects_regular_or_debuggable_apk(self):
        apk = Path(__file__).resolve()
        with patch.object(BOARD, "output", return_value="package: name='com.lomatunes.app'"):
            with self.assertRaises(RuntimeError):
                BOARD.check_apk("aapt", apk, PROFILE["pacote"], ARM64)
        with patch.object(BOARD, "output", return_value="package: name='com.lomatunes.app.box'\napplication-debuggable"):
            with self.assertRaises(RuntimeError):
                BOARD.check_apk("aapt", apk, PROFILE["pacote"], ARM64)

    def test_badging_checks_apk_abi_before_installing(self):
        apk = Path(__file__).resolve()
        header = "package: name='com.lomatunes.app.box'\n"
        with patch.object(BOARD, "output", return_value=header + "native-code: 'arm64-v8a'"):
            with self.assertRaisesRegex(RuntimeError, "armeabi-v7a"):
                BOARD.check_apk("aapt", apk, PROFILE["pacote"], ARM32)
        with patch.object(BOARD, "output", return_value=header + "native-code: 'arm64-v8a' 'armeabi-v7a'"):
            BOARD.check_apk("aapt", apk, PROFILE["pacote"], ARM32)
            BOARD.check_apk("aapt", apk, PROFILE["pacote"], ARM64)
        with patch.object(
            BOARD, "output", return_value=header + "native-code: 'arm64-v8a'\nalt-native-code: 'armeabi-v7a'"
        ):
            BOARD.check_apk("aapt", apk, PROFILE["pacote"], ARM32)

    def test_device_info_checks_abi_and_android_release(self):
        values = {
            ("get-state",): "device",
            ("shell", "getprop", "ro.product.model"): "ROCK 2F",
            ("shell", "getprop", "ro.build.version.sdk"): "33",
            ("shell", "getprop", "ro.product.cpu.abilist"): "arm64-v8a,armeabi-v7a",
            ("shell", "am", "get-current-user"): "0",
        }
        adb = lambda *args: values[args]
        self.assertEqual(BOARD.device_info(adb, PROFILE), ("ROCK 2F", "33", ARM64 + ARM32))
        values[("shell", "getprop", "ro.product.cpu.abilist")] = "armeabi-v7a"
        self.assertEqual(BOARD.device_info(adb, PROFILE), ("ROCK 2F", "33", ARM32))
        with self.assertRaises(RuntimeError):
            BOARD.device_info(adb, OLD_PROFILE)
        values[("shell", "getprop", "ro.product.cpu.abilist")] = "x86_64"
        with self.assertRaises(RuntimeError):
            BOARD.device_info(adb, PROFILE)
        values[("shell", "getprop", "ro.product.cpu.abilist")] = "arm64-v8a"
        values[("shell", "getprop", "ro.product.model")] = "ROCK 5C"
        values[("shell", "getprop", "ro.build.version.sdk")] = "31"
        self.assertEqual(BOARD.device_info(adb, OLD_PROFILE), ("ROCK 5C", "31", ARM64))
        with self.assertRaises(RuntimeError):
            BOARD.device_info(adb, PROFILE)

    def test_cli_defaults_to_rock2f_and_can_select_rock5c(self):
        for args, profile in (([], PROFILE), (["--perfil", "rock5c"], OLD_PROFILE)):
            with self.subTest(profile=profile["placa"]), patch.object(
                BOARD, "device_info", return_value=(profile["placa"], "33", ARM64)
            ) as device_info, patch.object(BOARD, "show_status", return_value=0) as show_status:
                self.assertEqual(BOARD.main([*args, "--serial", "placa", "verificar"]), 0)
                self.assertEqual(device_info.call_args.args[1], profile)
                self.assertEqual(show_status.call_args.args[1], profile)


if __name__ == "__main__":
    unittest.main()
