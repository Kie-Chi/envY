"""Platform-neutral machine and secret fields."""

import os
import subprocess
from dataclasses import dataclass, field
from typing import Callable, Optional

from envy.schemas.validators import (
    is_email,
    is_global_launcher_gesture,
    is_terminal_scratchpad_gesture,
    non_empty,
)
from envy.utils import ENVY_ROOT, HOME_DIR


@dataclass
class FieldDef:
    group: str
    dest: str
    path: str
    yaml_path: str = ""
    prompt: str = ""
    default_fn: Callable[[], str] = field(default_factory=lambda: lambda: "")
    choices: list[str] = field(default_factory=list)
    condition: Optional[Callable[[dict], bool]] = None
    validators: list[Callable[[str], Optional[str]]] = field(default_factory=list)
    error_msg: str = ""
    ignore: bool = False
    required: bool = False
    nix_type: str = "string"


def valid_service_host(value: str) -> Optional[str]:
    if not value or not all(char.isascii() and (char.isalnum() or char in "_.:%-") for char in value):
        return "Service bind address must be a host name or bare IP address"
    return None


def valid_service_port(value: str) -> Optional[str]:
    if not (len(value) <= 5 and value.isascii() and value.isdigit() and 1 <= int(value) <= 65535):
        return "Service port must be an integer from 1 through 65535"
    return None


COMMON_MACHINE_FIELDS = [
    FieldDef(group="T3CODE", dest="machine", path="envy.t3code.service.host",
             prompt="T3 Code service bind address", default_fn=lambda: "127.0.0.1",
             validators=[valid_service_host]),
    FieldDef(group="T3CODE", dest="machine", path="envy.t3code.service.port",
             prompt="T3 Code service port", default_fn=lambda: "3773", nix_type="int",
             validators=[valid_service_port]),
    FieldDef(group="T3CODE", dest="machine", path="envy.t3code.service.lan",
             prompt="Allow T3 Code private network access", default_fn=lambda: "false",
             choices=["true", "false"], nix_type="bool"),
    FieldDef(group="STORAGE", dest="machine", path="envy.storage.mode",
             prompt="Storage lifecycle mode", default_fn=lambda: "manual",
             choices=["manual", "report", "auto"]),
    FieldDef(group="STORAGE", dest="machine", path="envy.storage.maintenance.go-modcache",
             prompt="Allow explicit removal of all Go module downloads",
             default_fn=lambda: "false", choices=["true", "false"], nix_type="bool"),
    FieldDef(group="STORAGE", dest="machine", path="envy.storage.archive.repository",
             prompt="Restic SFTP or mounted repository", default_fn=lambda: ""),
    FieldDef(group="STORAGE", dest="machine", path="envy.storage.archive.mountSource",
             prompt="Expected OS mount source (no password)", default_fn=lambda: "",
             condition=lambda values: values.get("envy.storage.archive.repository", "").startswith("/"),
             validators=[non_empty], required=True),
    FieldDef(group="BASE", dest="machine", path="envy.user.name", prompt="System username",
             default_fn=lambda: os.getenv("USER", "chi"), validators=[non_empty], required=True),
    FieldDef(group="BASE", dest="machine", path="envy.user.home", prompt="Home directory",
             default_fn=lambda: str(HOME_DIR), validators=[non_empty], required=True),
    FieldDef(group="GIT", dest="machine", path="envy.git.name", prompt="Git user name",
             default_fn=lambda: os.getenv("USER", "chi"), validators=[non_empty], required=True),
    FieldDef(group="GIT", dest="machine", path="envy.git.email", prompt="Git user email",
             default_fn=lambda: f"{os.getenv('USER','chi')}@{subprocess.getoutput('hostname -f')}",
             validators=[is_email], required=True),
    FieldDef(group="HABITS", dest="machine", path="envy.habits.terminalScratchpad.gesture",
             prompt="Terminal scratchpad gesture", default_fn=lambda: "F12",
             validators=[is_terminal_scratchpad_gesture], ignore=True, required=True),
    FieldDef(group="HABITS", dest="machine", path="envy.habits.globalLauncher.gesture",
             prompt="Global launcher gesture", default_fn=lambda: "Option+Space",
             validators=[is_global_launcher_gesture], ignore=True, required=True),
    FieldDef(group="ENV", dest="machine", path="envy.repository.path", prompt="envY repository path",
             default_fn=lambda: str(ENVY_ROOT), ignore=True, required=True),
    FieldDef(group="VSCODE", dest="machine", path="envy.vscode.mode", prompt="VS Code config mode",
             default_fn=lambda: "remote", choices=["remote", "local"], required=True),
    FieldDef(group="MIRRORS", dest="machine", path="envy.mirrors.mode", prompt="Network mirror mode",
             default_fn=lambda: os.getenv("ENVY_MIRROR", "china"),
             choices=["upstream", "china"], required=True),
    FieldDef(group="AMUX", dest="machine", path="envy.amux.skipPermissions",
             prompt="Skip agent permission prompts in amux containers", default_fn=lambda: "true",
             choices=["true", "false"], required=True, nix_type="bool"),
]

COMMON_SECRET_FIELDS = [
    FieldDef(group="SECRET", dest="secret", yaml_path="storage/archive/password",
             path="storage_archive_password", prompt="Restic repository password",
             default_fn=lambda: ""),
    FieldDef(group="SECRET", dest="secret", yaml_path="t3code/android/production/password",
             path="t3code_android_production_password", prompt="T3 Code Android Production signing password"),
    FieldDef(group="SECRET", dest="secret", yaml_path="t3code/android/production/keystore",
             path="t3code_android_production_keystore", prompt="T3 Code Android Production PKCS12 (Base64)"),
    FieldDef(group="SECRET", dest="secret", yaml_path="home/passwd", path="home_passwd",
             prompt="System password", default_fn=lambda: os.getenv("USER", ""),
             validators=[non_empty], required=True),
    FieldDef(group="SECRET", dest="secret", yaml_path="llm/steps/apikey", path="llm_steps_apikey",
             prompt="StepFun API Key",
             default_fn=lambda: os.getenv("STEPFUN_API_KEY", os.getenv("API_KEY", "")),
             validators=[non_empty], required=True),
    FieldDef(group="SECRET", dest="secret", yaml_path="llm/deepseek/apikey", path="llm_deepseek_apikey",
             prompt="DeepSeek API Key", default_fn=lambda: ""),
]

OBSOLETE_MACHINE_KEYS = ["envy.llm.dashscope.url", "envy.llm.dashscope.model"]
OBSOLETE_SECRET_PATHS = ["llm/dashscope/apikey"]


PI_THINKING_LEVELS = ("off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra")


def valid_thinking_level_map(value: object) -> bool:
    """Accept Pi level keys mapped to non-empty provider efforts or null."""
    return value is None or (isinstance(value, dict) and all(
        key in PI_THINKING_LEVELS and (effort is None or isinstance(effort, str) and bool(effort))
        for key, effort in value.items()
    ))
