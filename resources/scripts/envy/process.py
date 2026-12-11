"""One subprocess boundary with consistent diagnostics and failure semantics."""

from __future__ import annotations

import codecs
import errno
import hashlib
import os
import pty
import re
import select
import shlex
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import IO, Mapping, Sequence
from urllib.parse import urlsplit, urlunsplit

from envy import log


_FLAKE_SOURCE_MIRROR_PRIMED: set[tuple[str, str]] = set()
_ANSI_TERMINAL_CONTROL = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")


def _clean_terminal_diagnostics(value: str) -> str:
    """Remove terminal control sequences before diagnostics are parsed."""
    return _ANSI_TERMINAL_CONTROL.sub("", value)


def prime_flake_sources(
    cwd: Path | str | None = None, env: Mapping[str, str] | None = None,
) -> None:
    """Prime the current checkout's locked Flake sources through its mirror."""
    effective_env = dict(env) if env is not None else os.environ.copy()
    if effective_env.get("ENVY_FLAKE_SOURCE_MIRROR", "1").strip().casefold() in {
        "0", "false", "no", "off",
    }:
        return
    checkout = Path(cwd or effective_env.get("ENVY_ROOT", Path.cwd())).expanduser()
    lock_file = checkout / "flake.lock"
    helper = checkout / "resources" / "scripts" / "flake-source-mirror.sh"
    if not lock_file.is_file() or not helper.is_file():
        return
    key = str(checkout.resolve())
    try:
        lock_signature = hashlib.sha256(lock_file.read_bytes()).hexdigest()
    except OSError:
        return
    state_key = (key, lock_signature)
    if state_key in _FLAKE_SOURCE_MIRROR_PRIMED:
        return
    interactive = sys.stderr.isatty() and not log.is_completion_invocation()
    log.activity("mirror", "prefetching locked Flake sources")
    result = subprocess.run(
        ["bash", str(helper), str(checkout), "prime"],
        cwd=str(checkout),
        env=effective_env,
        capture_output=not interactive,
        text=True,
        check=False,
    )
    if result.returncode != 0:
        log.activity(
            "mirror", "source prefetch incomplete; using locked URLs",
            exit_code=result.returncode,
        )
    elif result.stderr and log.is_debug():
        log.debug("mirror", "flake source prefetch completed", checkout=key)
    _FLAKE_SOURCE_MIRROR_PRIMED.add(state_key)


def _maybe_prime_flake_sources(
    command: Sequence[str], cwd: Path | str | None, env: Mapping[str, str] | None,
) -> None:
    """Prime locked Flake sources once before a Nix Flake command."""
    effective_env = dict(env) if env is not None else os.environ.copy()
    nix_index = next(
        (index for index, part in enumerate(command) if Path(str(part)).name == "nix"),
        None,
    )
    if nix_index is None:
        return
    # Metadata only needs the root source; avoid prefetching every locked input.
    if tuple(command[nix_index + 1:nix_index + 3]) == ("flake", "metadata"):
        return
    nix_commands = {"build", "develop", "eval", "flake", "run", "search"}
    if not any(str(part) in nix_commands for part in command[nix_index + 1:]):
        return
    prime_flake_sources(cwd, effective_env)


class CommandError(subprocess.CalledProcessError):
    """A subprocess failure safe to render once at the CLI boundary."""

    def __init__(self, result: subprocess.CompletedProcess[str]):
        super().__init__(
            result.returncode,
            result.args,
            output=result.stdout,
            stderr=result.stderr,
        )


def command_display(command: Sequence[str]) -> str:
    return shlex.join(_redacted_command(command))


def _redact_url(value: str) -> str:
    try:
        parsed = urlsplit(value)
    except ValueError:
        return value
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        return value
    hostname = parsed.hostname or ""
    if parsed.port:
        hostname += f":{parsed.port}"
    if parsed.username or parsed.password:
        hostname = f"<redacted>@{hostname}"
    query = "<redacted>" if parsed.query else ""
    return urlunsplit((parsed.scheme, hostname, parsed.path, query, ""))


def _redacted_command(command: Sequence[str]) -> list[str]:
    """Keep diagnostics useful without echoing common secret-bearing arguments."""
    sensitive = re.compile(r"(?:pass(?:word)?|token|secret|api[-_]?key|credential)", re.I)
    result: list[str] = []
    redact_next = False
    for raw in command:
        value = str(raw)
        if redact_next:
            result.append("<redacted>")
            redact_next = False
            continue
        if value.startswith("-") and "=" in value:
            option, option_value = value.split("=", 1)
            if sensitive.search(option):
                result.append(f"{option}=<redacted>")
                continue
            value = f"{option}={_redact_url(option_value)}"
        elif value.startswith("-") and sensitive.search(value):
            result.append(value)
            redact_next = True
            continue
        else:
            value = _redact_url(value)
        result.append(value)
    return result


def _activity_label(command: Sequence[str]) -> str:
    names = [Path(str(part)).name for part in command]
    if not names:
        return "external command"
    executable = names[0]
    index = 1
    if executable == "sudo":
        while index < len(names) and names[index].startswith("-"):
            index += 1
        if index < len(names):
            executable = names[index]
            index += 1
    subcommand = next(
        (part for part in names[index:] if not part.startswith("-")),
        "",
    )
    return " ".join(part for part in (executable, subcommand) if part)[:80]


class _ActivityReporter:
    """Emit a low-noise heartbeat while a foreground command is silent."""

    def __init__(self, label: str):
        self.label = label
        self.started = time.monotonic()
        self.stop_event = threading.Event()
        self.announced = False
        self.thread: threading.Thread | None = None

    def start(self, *, suppress: bool = False) -> None:
        enabled = os.environ.get("ENVY_ACTIVITY", "1").strip().casefold()
        if (
            suppress
            or enabled in {"0", "false", "no", "off"}
            or log.is_completion_invocation()
            or not sys.stderr.isatty()
            or threading.current_thread() is not threading.main_thread()
        ):
            return
        delay = 3.0 if log.is_debug() else 5.0
        interval = 5.0 if log.is_debug() else 10.0

        def report() -> None:
            if self.stop_event.wait(delay):
                return
            while not self.stop_event.is_set():
                self.announced = True
                elapsed = int(time.monotonic() - self.started)
                log.activity(
                    "command",
                    "still running; Ctrl-C cancels",
                    task=self.label,
                    elapsed=f"{elapsed}s",
                )
                if self.stop_event.wait(interval):
                    return

        self.thread = threading.Thread(target=report, name="envy-activity", daemon=True)
        self.thread.start()

    def stop(self) -> float:
        self.stop_event.set()
        if self.thread is not None:
            self.thread.join(timeout=0.2)
        return time.monotonic() - self.started


NOTIFY_THRESHOLD_SECONDS = 30.0
_NOTIFY_ENV = "ENVY_NOTIFY"


def _notify_enabled() -> bool:
    """Gate desktop notifications: opt-out env, interactive TTY, non-JSON only."""
    value = os.environ.get(_NOTIFY_ENV, "1").strip().casefold()
    if value in {"0", "false", "no", "off"}:
        return False
    if not sys.stderr.isatty():
        return False
    # Never notify in machine-readable mode. Scanning argv is reliable here
    # because every --json flag in this CLI is a boolean long option.
    if "--json" in sys.argv:
        return False
    return True


def _notify_command(title: str, body: str) -> list[str] | None:
    """Return the platform notification command, or None when unsupported."""
    if sys.platform == "darwin":
        script = f"display notification {shlex.quote(body)} with title {shlex.quote(title)}"
        return ["osascript", "-e", script]
    if sys.platform.startswith("linux"):
        binary = shutil.which("notify-send")
        if binary is None:
            return None
        return [binary, "--app-name=envy", title, body]
    return None


def _fire_completion_notification(label: str, duration: float, exit_code: int) -> None:
    """Fire a detached, best-effort desktop notification; never raise."""
    status = "completed" if exit_code == 0 else f"failed (exit {exit_code})"
    body = f"{label} {status} in {duration:.0f}s"
    command = _notify_command("envy", body)
    if command is None:
        return
    try:
        subprocess.Popen(
            command,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            stdin=subprocess.DEVNULL,
            start_new_session=True,
        )
    except OSError:
        pass


def _run_with_streamed_stderr(
    command: list[str], *, cwd: Path | str | None, env: Mapping[str, str] | None,
    stdin_data: str | None, timeout: int | float | None, terminal_stderr: bool = False,
) -> subprocess.CompletedProcess[str]:
    chunks: list[str] = []
    destination = sys.stderr
    read_fd, write_fd = pty.openpty() if terminal_stderr else os.pipe()
    with os.fdopen(read_fd, "rb") as reader, os.fdopen(write_fd, "wb") as writer:
        with subprocess.Popen(
            command, cwd=str(cwd) if cwd is not None else None,
            env=dict(env) if env is not None else None,
            stdin=subprocess.PIPE if stdin_data is not None else None,
            stdout=subprocess.PIPE, stderr=writer, text=True,
        ) as child:
            writer.close()
            # Keep draining diagnostics even when a tool emits invalid text bytes.
            decoder = codecs.getincrementaldecoder(child.stdout.encoding)(errors="replace")
            stop_relay = threading.Event()
            relay_done = threading.Event()

            def relay() -> None:
                try:
                    writable = True
                    drain_deadline = None
                    while True:
                        # Drain queued diagnostics briefly without waiting for descendant EOF.
                        if stop_relay.is_set() and drain_deadline is None:
                            drain_deadline = time.monotonic() + 0.1
                        if drain_deadline is not None and time.monotonic() >= drain_deadline:
                            data = b""
                        elif select.select([reader], [], [], 0.05)[0]:
                            try:
                                data = os.read(reader.fileno(), 8192)
                            except OSError as exc:
                                # A PTY reports EOF as EIO after its slave closes.
                                if not terminal_stderr or exc.errno != errno.EIO:
                                    raise
                                data = b""
                        elif stop_relay.is_set():
                            data = b""
                        else:
                            continue
                        chunk = decoder.decode(data, final=not data)
                        chunks.append(chunk)
                        if writable and chunk:
                            try:
                                destination.write(chunk)
                                destination.flush()
                            except (OSError, ValueError):
                                writable = False
                        if not data:
                            break

                finally:
                    relay_done.set()

            thread = threading.Thread(target=relay, daemon=True)
            thread.start()
            try:
                output, _ = child.communicate(input=stdin_data, timeout=timeout)
            except subprocess.TimeoutExpired:
                child.kill()
                try:
                    # Descendants can retain stdout even after the direct child exits.
                    output, _ = child.communicate(timeout=0.2)
                except subprocess.TimeoutExpired as partial:
                    child.wait()
                    output = partial.stdout or b""
                    if isinstance(output, bytes):
                        output = output.decode(child.stdout.encoding, errors="replace")
                        output = output.replace("\r\n", "\n").replace("\r", "\n")
                finally:
                    stop_relay.set()
                    relay_done.wait()
                diagnostics = "".join(chunks)
                if terminal_stderr:
                    diagnostics = _clean_terminal_diagnostics(diagnostics)
                raise subprocess.TimeoutExpired(command, timeout, output=output, stderr=diagnostics) from None
            except BaseException:
                stop_relay.set()
                child.kill()
                child.wait()
                raise
            finally:
                try:
                    relay_done.wait()
                finally:
                    stop_relay.set()
                    # Wait for the target itself, even if a previous join was interrupted.
                    relay_done.wait()
                    thread.join()
    diagnostics = "".join(chunks)
    if terminal_stderr:
        diagnostics = _clean_terminal_diagnostics(diagnostics)
    return subprocess.CompletedProcess(command, child.returncode, output, diagnostics)


def run_process(
    command: Sequence[str],
    *,
    cwd: Path | str | None = None,
    env: Mapping[str, str] | None = None,
    stdin_data: str | None = None,
    capture: bool = False,
    stream_stderr: bool = False,
    stdout: IO | int | None = None,
    stderr: IO | int | None = None,
    check: bool = True,
    timeout: int | float | None = None,
    activity: str | None = None,
) -> subprocess.CompletedProcess[str]:
    if stream_stderr and not capture:
        raise ValueError("stream_stderr=True requires capture=True")
    if capture and (stdout is not None or stderr is not None):
        raise ValueError("capture=True cannot be combined with explicit stdout or stderr")
    argv = [str(part) for part in command]
    _maybe_prime_flake_sources(argv, cwd, env)
    displayed = command_display(argv)
    reporter = _ActivityReporter(activity or _activity_label(argv))
    terminal_stderr = stream_stderr and os.name == "posix" and sys.stderr.isatty()
    log.debug(
        "cmd", "start", command=displayed, cwd=str(cwd or Path.cwd()),
        capture=str(capture).lower(), timeout=timeout if timeout is not None else "none",
    )
    reporter.start(suppress=terminal_stderr)
    try:
        try:
            if stream_stderr:
                result = _run_with_streamed_stderr(
                    argv, cwd=cwd, env=env, stdin_data=stdin_data, timeout=timeout,
                    terminal_stderr=terminal_stderr,
                )
            else:
                result = subprocess.run(
                    argv,
                    cwd=str(cwd) if cwd is not None else None,
                    env=dict(env) if env is not None else None,
                    input=stdin_data,
                    text=True,
                    capture_output=capture,
                    stdout=stdout,
                    stderr=stderr,
                    check=False,
                    timeout=timeout,
                )
        except FileNotFoundError as exc:
            result = subprocess.CompletedProcess(argv, 127, "" if capture else None, str(exc))
        except subprocess.TimeoutExpired as exc:
            diagnostic = f"command timed out after {timeout} seconds"
            if stream_stderr and exc.stderr:
                diagnostic = f"{exc.stderr}\n{diagnostic}"
            result = subprocess.CompletedProcess(argv, 124, exc.stdout, diagnostic)
    finally:
        duration = reporter.stop()

    if reporter.announced:
        log.activity(
            "command", "finished", task=reporter.label,
            elapsed=f"{duration:.1f}s", exit_code=result.returncode,
        )
        if _notify_enabled() and duration >= NOTIFY_THRESHOLD_SECONDS:
            _fire_completion_notification(reporter.label, duration, result.returncode)

    if log.is_debug():
        log.debug(
            "cmd", "finish", command=displayed,
            elapsed=f"{duration:.3f}s", exit_code=result.returncode,
            stdout_chars=len(result.stdout or ""), stderr_chars=len(result.stderr or ""),
        )
    if check and result.returncode != 0:
        raise CommandError(result)
    return result


_FAILURE_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (
        re.compile(r"attribute '[^']+' missing", re.I),
        "A configuration attribute is missing. Run: envy host check <machine> to "
        "locate the failing target, or envy config refine to normalize machine values.",
    ),
    (
        re.compile(r"infinite recursion encountered", re.I),
        "Infinite recursion in the Nix evaluation. Run: envy config check to inspect "
        "evaluated values, or compare against a working machine with envy host diff.",
    ),
    (
        re.compile(r"hash mismatch", re.I),
        "A fixed-output hash changed. Run: envy update inputs <name> to refresh "
        "flake.lock, then envy apply.",
    ),
    (
        re.compile(r"builder for '[^']+' failed|build of '[^']+' failed", re.I),
        "A Nix build failed. Run: envy doctor to check toolchain health, then retry "
        "envy apply.",
    ),
    (
        re.compile(r"syntax error", re.I),
        "Nix syntax error in a machine or module file. Run: envy config check to "
        "localize it, or envy edit to open the machine file.",
    ),
    (
        re.compile(r"no matching (?:creation rules|keys)", re.I),
        "SOPS cannot decrypt or re-encrypt secrets with the local age key. Run: "
        "envy key repair, or envy setup to reconfigure the recovery key.",
    ),
    (
        re.compile(r"Permission denied \(publickey\)", re.I),
        "Git SSH authentication failed. Inspect remotes with envy git remote -v and "
        "confirm your SSH key is loaded (ssh-add -l).",
    ),
    (
        re.compile(r"non-fast-forward|failed to push some refs", re.I),
        "Git push was rejected because the branch is behind. Run: envy sync first, "
        "then retry envy push.",
    ),
    (
        re.compile(r"diverged|divergent branches", re.I),
        "Local and remote branches have diverged. Run: envy sync to reconcile before "
        "pushing.",
    ),
]


def translate_failure(command: Sequence[str], stderr: str) -> str | None:
    """Map a known Nix/git/sops failure to one friendly next-step hint."""
    if not stderr:
        return None
    for pattern, hint in _FAILURE_PATTERNS:
        if pattern.search(stderr):
            return hint
    return None


def render_command_error(error: CommandError) -> None:
    command = error.cmd if isinstance(error.cmd, list) else [str(error.cmd)]
    from envy.error import parse_nix_error

    diagnostic = parse_nix_error(str(error.stderr or ""))
    if diagnostic is not None:
        log.error("config", diagnostic.message, code=diagnostic.code.value)
        log.hint("Location: " + diagnostic.path)
        if diagnostic.hint:
            log.hint("Next: " + diagnostic.hint)
        if not log.is_debug():
            return
    log.error("command", "external command failed", exit_code=error.returncode)
    log.hint(command_display(command))
    stderr = str(error.stderr or "")
    if stderr:
        log.console.print(stderr.rstrip(), markup=False, highlight=False)
    translation = translate_failure(command, stderr)
    if translation is not None:
        log.hint(translation)


def environment_with(base: Mapping[str, str] | None = None, **values: str) -> dict[str, str]:
    result = dict(base or os.environ)
    result.update(values)
    return result
