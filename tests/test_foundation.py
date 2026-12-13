import asyncio
import io
import os
import socket
import subprocess
import sys
import unittest
from contextlib import redirect_stderr, redirect_stdout, suppress
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import AsyncMock, Mock, patch

import secretstorage

from jarvis import cli, control
from jarvis.config import Profile, Settings, load_settings, stage_settings


class FoundationTest(unittest.TestCase):
    def setUp(self) -> None:
        directory = self.enterContext(TemporaryDirectory(prefix="jarvis-"))
        self.root = Path(directory)
        self.runtime_root = self.root / "run"
        self.runtime_root.mkdir(mode=0o700)
        self.enterContext(
            patch.dict(
                os.environ,
                {
                    "XDG_CONFIG_HOME": str(self.root / "config"),
                    "XDG_RUNTIME_DIR": str(self.runtime_root),
                },
            )
        )
        self.profile = Profile.from_environment()
        self.stdout = self.enterContext(redirect_stdout(io.StringIO()))
        self.stderr = self.enterContext(redirect_stderr(io.StringIO()))

    def test_profile_owner_excludes_a_process_with_another_runtime_root(self) -> None:
        other_root = self.root / "other"
        other_root.mkdir(mode=0o700)

        def setup_elsewhere() -> subprocess.CompletedProcess[str]:
            return subprocess.run(
                [sys.executable, "-m", "jarvis", "setup"],
                env={**os.environ, "XDG_RUNTIME_DIR": str(other_root)},
                capture_output=True,
                text=True,
                timeout=5,
                check=False,
            )

        with control.claim_owner(self.profile):
            rejected = setup_elsewhere()
            self.assertEqual(rejected.returncode, 1)
            self.assertIn("already running or being configured", rejected.stderr)
            self.assertFalse((self.profile.config_dir / "settings.json").exists())

        accepted = setup_elsewhere()
        self.assertEqual(accepted.returncode, 0, accepted.stderr)
        self.assertIn("Saved settings", accepted.stdout)

    def test_setup_preserves_persian_path_and_rejects_non_unicode_path(self) -> None:
        persian = self.root / "مدل‌های بیدارباش"
        persian.mkdir()
        self.assertEqual(cli.main(["setup", "--wake-model-dir", str(persian)]), 0)
        self.assertEqual(load_settings(self.profile).wake_model_dir, persian)
        settings_file = self.profile.config_dir / "settings.json"
        stored = settings_file.read_bytes()

        invalid = self.root / os.fsdecode(b"models-\xff")
        invalid.mkdir()
        self.assertEqual(cli.main(["setup", "--wake-model-dir", str(invalid)]), 1)
        self.assertIn("valid Unicode path", self.stderr.getvalue())
        self.assertEqual(settings_file.read_bytes(), stored)

    def test_consent_denial_preserves_settings_without_accessing_keyring(self) -> None:
        self.assertEqual(cli.main(["setup"]), 0)
        settings_file = self.profile.config_dir / "settings.json"
        stored = settings_file.read_bytes()
        terminal = Mock()
        terminal.isatty.return_value = True
        terminal.readline.return_value = "no\n"
        with (
            patch.object(sys, "stdin", terminal),
            patch.object(self.stderr, "isatty", return_value=True),
            patch.object(secretstorage, "dbus_init") as keyring,
        ):
            exit_code = cli.main(["setup", "--opencode"])
            keyring.assert_not_called()
        self.assertEqual(exit_code, 0)
        self.assertIn("Setup cancelled", self.stdout.getvalue())
        self.assertIn("retention", self.stderr.getvalue())
        self.assertEqual(settings_file.read_bytes(), stored)

        with patch.object(secretstorage, "dbus_init") as keyring:
            self.assertEqual(cli.main(["start"]), 1)
            keyring.assert_not_called()
        self.assertIn("OpenCode audio is disabled", self.stderr.getvalue())

    def test_locked_keyring_blocks_start_before_secret_lookup_or_runtime(self) -> None:
        with control.claim_owner(self.profile):
            with stage_settings(self.profile, Settings(True, None)):
                pass
        collection = Mock()
        collection.ensure_not_locked.side_effect = secretstorage.LockedException(
            "synthetic-private-diagnostic"
        )
        with (
            patch.object(secretstorage, "dbus_init") as keyring,
            patch.object(
                secretstorage, "check_service_availability", return_value=True
            ),
            patch.object(secretstorage, "Collection", return_value=collection),
            patch.object(cli, "serve_runtime") as start,
            patch.dict(os.environ, {"OPENCODE_API_KEY": "synthetic-env-key"}),
        ):
            self.assertEqual(cli.main(["start"]), 1)
            collection.search_items.assert_not_called()
            keyring.return_value.close.assert_called_once()
            start.assert_not_called()
        diagnostics = self.stdout.getvalue() + self.stderr.getvalue()
        self.assertTrue(
            "keyring is locked" in diagnostics, "missing locked-keyring error"
        )
        self.assertFalse("synthetic-private-diagnostic" in diagnostics)
        self.assertFalse("synthetic-env-key" in diagnostics)


class ControlTest(unittest.IsolatedAsyncioTestCase):
    async def test_unix_server_rejects_a_mismatched_peer_before_dispatch(self) -> None:
        with TemporaryDirectory(prefix="jarvis-") as directory:
            root = Path(directory)
            runtime_root = root / "run"
            runtime_root.mkdir(mode=0o700)
            profile = Profile(root / "config" / "jarvis", runtime_root)
            dispatch = AsyncMock(return_value="disarmed")

            with control.claim_owner(profile) as bound:
                path = bound / "control.sock"
                async with control.control_server(bound, dispatch):
                    self.assertEqual(
                        await control.request_command(profile, control.Command.STATUS),
                        "disarmed",
                    )
                    dispatch.assert_awaited_once_with("status")
                    dispatch.reset_mock()

                    different_uid = os.getuid() + 1
                    with patch.object(os, "getuid", return_value=different_uid):
                        with socket.socket(socket.AF_UNIX) as client:
                            client.setblocking(False)
                            loop = asyncio.get_running_loop()
                            async with asyncio.timeout(2):
                                await loop.sock_connect(client, str(path))
                                reply = b""
                                with suppress(ConnectionResetError, BrokenPipeError):
                                    await loop.sock_sendall(client, b"wake\n")
                                    reply = await loop.sock_recv(client, 64)
                    self.assertEqual(reply, b"")
                    dispatch.assert_not_awaited()
                self.assertFalse(path.exists())
