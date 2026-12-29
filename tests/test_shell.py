"""Compare programs run through the packaged rhysis-shell with direct invocation."""

import argparse
import json
import os
import signal
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--shell", required=True)
parser.add_argument("--interpreter", required=True)
parser.add_argument("--engine", required=True)
parser.add_argument("--catalog", required=True)
parser.add_argument("--graph", required=True)
args, unittest_args = parser.parse_known_args()
sys.argv = [sys.argv[0], *unittest_args]

LOCAL = [args.shell, "run", "--runtime", "local", "--"]


def run(command, stdin=b"", **options):
    return subprocess.run(
        command, check=False, input=stdin, capture_output=True, timeout=15, **options
    )


class Shell(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="rhysis-shell-test-")
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.marker = self.root / "launched"

    def script(self, name, body, interpreter=f"#!{sys.executable}\n"):
        path = self.root / name
        path.write_text(interpreter + body)
        path.chmod(0o755)
        return str(path)

    def assert_same(self, command, stdin=b""):
        direct, shell = run(command, stdin), run([*LOCAL, *command], stdin)
        self.assertEqual(
            (shell.returncode, shell.stdout, shell.stderr),
            (direct.returncode, direct.stdout, direct.stderr),
        )
        return shell

    def start(self, body):
        """Start a script through the shell and wait until it reports its PID."""
        program = self.script(
            "wait",
            "import os, signal, sys, time\n"
            + body
            + """
print(os.getpid(), flush=True)
time.sleep(60)
""",
        )
        process = subprocess.Popen([*LOCAL, program], stdout=subprocess.PIPE)
        self.addCleanup(process.stdout.close)
        self.addCleanup(process.wait)
        self.addCleanup(process.kill)
        # exec keeps the PID, so no supervisor sits between caller and program.
        self.assertEqual(int(process.stdout.readline()), process.pid)
        return process

    def test_argv_stdio_and_failure_pass_through(self):
        program = self.script(
            "probe",
            """
import os, sys
print([os.fsencode(arg) for arg in sys.argv[1:]], flush=True)
sys.stdout.buffer.write(sys.stdin.buffer.read())
sys.stderr.write("diagnostic\\n")
sys.exit(7)
""",
        )
        arguments = [
            b"two words",
            b"",
            b"$HOME $(id) `id`; * ? ~ | & > out < in # !",
            b"'\"\\",
            b"line\nbreak",
            b"--",
            b"--runtime",
            b"vm",
            b"\xff",
        ]
        stdin = b"\x00binary\xff\nno final newline"
        result = self.assert_same([program, *arguments], stdin)
        self.assertEqual(result.returncode, 7)
        self.assertEqual(result.stdout, repr(arguments).encode() + b"\n" + stdin)
        self.assertEqual(result.stderr, b"diagnostic\n")

    def test_rejections_launch_nothing(self):
        program = self.script("mark", f"open({str(self.marker)!r}, 'w').close()\n")
        cases = [
            ([], "expected the run command"),
            (["exec", "--runtime", "local", "--", program], "expected the run command"),
            (["run", "--", program], "--runtime is required"),
            (["run", "--runtime"], "--runtime is required"),
            (["run", program], "unsupported or repeated option"),
            (["run", "--runtime", "vm", "--", program], "unsupported runtime"),
            (["run", "--runtime", "container", "--", program], "unsupported runtime"),
            (["run", "--runtime", "", "--", program], "unsupported runtime"),
            (
                ["run", "--runtime", "local", "--vm-spec", "vm.json", "--", program],
                "--vm-spec",
            ),
            (
                ["run", "--vm-spec", "vm.json", "--runtime", "vm", "--", program],
                "--vm-spec",
            ),
            (
                ["run", "--runtime", "vm", "--runtime", "local", "--", program],
                "unsupported or repeated option",
            ),
            (["run", "--runtime", "local", program], "unsupported or repeated option"),
            (["run", "--runtime", "local"], "expected --"),
            (["run", "--runtime", "local", "--"], "expected a program"),
            (["run", "--runtime", "local", "--", "mark"], "not an absolute path"),
            (["run", "--runtime", "local", "--", "./mark"], "not an absolute path"),
        ]
        environment = {**os.environ, "PATH": str(self.root)}
        for arguments, message in cases:
            with self.subTest(arguments=arguments):
                result = run([args.shell, *arguments], cwd=self.root, env=environment)
                self.assertEqual(result.returncode, 120)
                self.assertEqual(result.stdout, b"")
                self.assertIn(message, result.stderr.decode())
                self.assertFalse(self.marker.exists())
        # The same program does leave a marker when it is launched.
        self.assertEqual(run([*LOCAL, program]).returncode, 0)
        self.assertTrue(self.marker.exists())

    def test_program_may_exit_with_the_rejection_status(self):
        # 120 is also the shell's rejection status, so only the marker shows a launch.
        program = self.script(
            "exit-120",
            f"""
import sys
with open({str(self.marker)!r}, "a") as marker:
    marker.write("launched\\n")
sys.exit(120)
""",
        )
        self.assertEqual(run([*LOCAL, program]).returncode, 120)
        self.assertEqual(self.marker.read_text(), "launched\n")

    def test_programs_that_cannot_start(self):
        plain = self.root / "plain"
        plain.write_text("")
        # execvp would run a file without a shebang through /bin/sh.
        unrecognized = self.script(
            "unrecognized", f"echo > '{self.marker}'\n", interpreter=""
        )
        for program, code in (
            (str(self.root / "missing"), 127),
            (str(plain), 126),
            (unrecognized, 126),
        ):
            with self.subTest(program=program):
                result = run([*LOCAL, program])
                self.assertEqual(result.returncode, code)
                self.assertEqual(result.stdout, b"")
                self.assertIn(b"cannot execute", result.stderr)
        self.assertFalse(self.marker.exists())

    def test_termination_ends_the_program(self):
        process = self.start("")
        process.send_signal(signal.SIGTERM)
        self.assertEqual(process.wait(15), -signal.SIGTERM)

    def test_program_handles_its_own_signals(self):
        process = self.start("signal.signal(signal.SIGTERM, lambda *_: sys.exit(43))")
        process.send_signal(signal.SIGTERM)
        self.assertEqual(process.wait(15), 43)

    def test_death_by_signal_is_reported(self):
        program = self.script(
            "abort", "import os, signal\nos.kill(os.getpid(), signal.SIGKILL)\n"
        )
        self.assertEqual(self.assert_same([program]).returncode, -signal.SIGKILL)

    def test_sigpipe_has_its_default_action(self):
        # Python programs ignore SIGPIPE themselves, so this fixture is sh.
        # An ignored SIGPIPE makes echo fail and the script exit with 9.
        program = self.script(
            "pipe",
            "while echo x; do :; done\nexit 9\n",
            interpreter=f"#!{args.interpreter}\n",
        )
        process = subprocess.Popen(
            [*LOCAL, program], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL
        )
        self.addCleanup(process.wait)
        self.addCleanup(process.kill)
        process.stdout.readline()
        process.stdout.close()
        self.assertEqual(process.wait(15), -signal.SIGPIPE)

    def test_packaged_node_matches_direct_invocation(self):
        node = json.loads(Path(args.catalog).read_text())["square"]["executable"]
        record = {
            "value": 3,
            "metadata": {"label": "shell", "tags": ["test"]},
            "history": [{"operation": "seed", "inputs": [3]}],
        }
        message = json.dumps({"port": "value", "data": record}).encode() + b"\n"
        result = self.assert_same([node], message)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["data"]["value"], 9)

    def test_engine_runs_directly_and_through_the_shell(self):
        command = [
            args.engine,
            "run",
            args.graph,
            "--catalog",
            args.catalog,
            "--input",
            "generator.value",
            "18",
        ]
        result = self.assert_same(command)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["port"], "cowsay.text")


if __name__ == "__main__":
    unittest.main()
