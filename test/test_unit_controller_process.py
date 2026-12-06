import io
import json
import os
from pathlib import Path
import runpy
import signal
import subprocess
import sys
import unittest
from unittest.mock import MagicMock, patch


ROOT = Path(__file__).resolve().parents[1]


class ControllerProcessTests(unittest.TestCase):
    def simulate(self, script, args, *, owner="", loopback="0", key=None, event="finished", containers="", startup_failure=False):
        # The installed VSIX suite uses real processes. Here each child/owner
        # interleaving is explicit so cancellation never depends on a sleep.
        request = {"args": args, "executable": "controller", "cwd": "/project"}
        if key:
            request["key"] = key
        stream = io.TextIOWrapper(io.BytesIO((json.dumps(request) + "\n").encode()))
        child = MagicMock()
        child.__enter__.return_value = child
        child.poll.side_effect = [None, None, 7]
        child.wait.return_value = 7
        selector = MagicMock()
        selector.__enter__.return_value = selector
        handlers = {}

        def select(timeout):
            self.assertGreater(timeout, 0)
            if event == "signal":
                handlers[signal.SIGTERM](signal.SIGTERM, None)
            return [object()] if event == "input" else []

        selector.select.side_effect = select
        with patch.dict(os.environ, {"EUREKA_DOCKER_OWNER": owner, "EUREKA_DOCKER_HOST_LOOPBACK": loopback}, clear=True), \
             patch.object(sys, "stdin", stream), patch.object(sys, "argv", [str(script), "controller", *args]), \
             patch("signal.signal", side_effect=lambda sig, handler: handlers.update({sig: handler})), \
             patch("selectors.DefaultSelector", return_value=selector), \
             patch("subprocess.Popen", return_value=child, side_effect=FileNotFoundError if startup_failure else None) as launch, \
             patch("subprocess.run") as docker:
            docker.return_value.stdout = containers
            if startup_failure:
                with self.assertRaises(FileNotFoundError):
                    runpy.run_path(str(script))
            else:
                with self.assertRaises(SystemExit) as result:
                    runpy.run_path(str(script))
                self.assertEqual(result.exception.code, 7)
        return launch, child, docker

    def test_runtime_maps_local_model_address_and_forwards_credentials_to_child(self):
        for original, expected in (
            ("http://localhost:8000/v1", "http://host.docker.internal:8000/v1"),
            ("http://[::1]/v1", "http://host.docker.internal/v1"),
            ("https://remote.example/v1", "https://remote.example/v1"),
        ):
            with self.subTest(original=original):
                launch, child, docker = self.simulate(ROOT / "runtime/controller.py", ["--base-url", original], loopback="1", key="fixture")
                argv, = launch.call_args.args
                self.assertEqual(argv, ["controller", "--base-url", expected])
                options = launch.call_args.kwargs
                self.assertEqual(options["cwd"], "/project")
                self.assertEqual(options["env"]["DEEPSEEK_API_KEY"], "fixture")
                self.assertEqual(options["env"]["NO_PROXY"], options["env"]["no_proxy"])
                self.assertIn("host.docker.internal", options["env"]["NO_PROXY"])
                self.assertTrue(options["start_new_session"])
                self.assertEqual(options["stdin"], subprocess.DEVNULL)
                child.terminate.assert_not_called()
                docker.assert_not_called()

    def test_runtime_cancels_and_cleans_only_containers_returned_for_owner(self):
        for event in ("input", "signal"):
            with self.subTest(event=event):
                launch, child, docker = self.simulate(ROOT / "runtime/controller.py", ["--base-url", "http://localhost"],
                                                      event=event, owner="run-42", containers="first\nsecond\n")
                self.assertEqual(launch.call_args.args[0], ["controller", "--base-url", "http://localhost"])
                self.assertNotIn("DEEPSEEK_API_KEY", launch.call_args.kwargs["env"])
                child.terminate.assert_called_once_with()
                self.assertEqual([call.args[0] for call in docker.call_args_list], [
                    ["docker", "ps", "-aq", "--filter", "label=eureka.controller=run-42"], ["docker", "rm", "-f", "first", "second"],
                ])

    def test_startup_failure_checks_owner_and_skips_empty_removal(self):
        _, _, docker = self.simulate(ROOT / "runtime/controller.py", [], owner="run-42", startup_failure=True)
        self.assertEqual(docker.call_count, 1)
        self.assertIn("label=eureka.controller=run-42", docker.call_args.args[0])

    def test_finished_controller_leaves_other_containers_alone(self):
        _, child, docker = self.simulate(ROOT / "runtime/controller.py", [], owner="run-42")
        child.terminate.assert_not_called()
        docker.assert_called_once_with(["docker", "ps", "-aq", "--filter", "label=eureka.controller=run-42"],
                                       capture_output=True, text=True)

    def test_native_launcher_respects_child_exit_owner_input_and_signals(self):
        for event in ("finished", "input", "signal"):
            with self.subTest(event=event):
                launch, child, docker = self.simulate(ROOT / "scripts/native-controller.py", ["prove"], event=event)
                launch.assert_called_once_with(["controller", "prove"], stdin=subprocess.DEVNULL, start_new_session=True)
                self.assertEqual(child.terminate.call_count, int(event != "finished"))
                child.wait.assert_called_once_with()
                docker.assert_not_called()
