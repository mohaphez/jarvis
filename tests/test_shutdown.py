import asyncio
import os
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from jarvis.config import Profile, Settings, stage_settings
from jarvis.control import Command, claim_owner, request_command


class ShutdownTest(unittest.IsolatedAsyncioTestCase):
    async def test_native_cleanup_stall_exits_nonzero_and_releases_socket_and_lock(
        self,
    ) -> None:
        for target in ("device", "detector"):
            with self.subTest(target=target):
                await self.check_foreground_exit(target)

    async def check_foreground_exit(self, target: str) -> None:
        with TemporaryDirectory(prefix="jarvis-") as directory:
            root = Path(directory)
            runtime_root = root / "run"
            runtime_root.mkdir(mode=0o700)
            model_dir = root / "models"
            model_dir.mkdir()
            profile = Profile(root / "config" / "jarvis", runtime_root)
            with claim_owner(profile) as bound:
                path = bound / "control.sock"
                with stage_settings(profile, Settings(True, model_dir)):
                    pass

            proc = await asyncio.create_subprocess_exec(
                sys.executable,
                "-m",
                "tests.native_shutdown_probe",
                target,
                env={
                    **os.environ,
                    "XDG_CONFIG_HOME": str(profile.config_dir.parent),
                    "XDG_RUNTIME_DIR": str(runtime_root),
                },
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            assert proc.stdout is not None and proc.stderr is not None
            assert proc.stdin is not None
            try:
                self.assertEqual(
                    await asyncio.wait_for(proc.stdout.readline(), 5),
                    b"capture opened\n",
                )
                self.assertEqual(
                    await request_command(profile, Command.STATUS), "standby"
                )
                self.assertEqual(
                    await request_command(profile, Command.STOP), "stopped"
                )
                self.assertEqual(
                    await asyncio.wait_for(proc.stdout.readline(), 2),
                    b"cleanup entered\n",
                )
                try:
                    exit_code = await asyncio.wait_for(proc.wait(), 2)
                except TimeoutError:
                    self.fail("foreground held by stalled native cleanup after stop")
                self.assertEqual(exit_code, 1)
                self.assertIn(b"timed out during shutdown", await proc.stderr.read())
                self.assertFalse(path.exists())
                self.assertEqual(
                    await request_command(profile, Command.STATUS), "Jarvis is stopped."
                )
                with claim_owner(profile) as reclaimed:
                    self.assertEqual(reclaimed, bound)
            finally:
                proc.stdin.close()
                try:
                    await asyncio.wait_for(proc.wait(), 3)
                except TimeoutError:
                    proc.kill()
                    await proc.wait()
