"""Machine-owned agent, endpoint, and credential configuration.

The command deliberately edits a small envY-owned block instead of teaching
the generic scalar config editor about every possible agent.  Adapter modules
and the evaluated manifest remain the source of truth for runtime behavior;
this file only stores non-sensitive selections and secret references.
"""

from __future__ import annotations

import json
import re
import shlex
import sys
from contextlib import nullcontext, redirect_stdout
from pathlib import Path
from typing import Any, Optional

import typer

from envy import error, log
from envy.agent_auth import update_auth
from envy.schemas.common.config import valid_thinking_level_map
from envy.agent_models import (
    API_CHOICES, ENDPOINT_PROTOCOLS, GEMINI_API, MODEL_DEFAULT_FIELDS, MODEL_LIMIT_FIELDS,
    gemini_config_error, model_bindings, profile_fields,
)
from envy.agent_codex import CATALOG_NAME, model_catalog
from envy.agent_completion import (
    complete_adapters,
    complete_agent_names,
    complete_agent_paths,
    complete_agent_update_targets,
    complete_agent_values,
    complete_apis,
    complete_credential_paths,
    complete_credentials,
    complete_endpoints,
    complete_managed_agent_names,
    complete_profile_names,
)

from envy.config.machine_nix import machine_config_file
from envy.config.secret_store import read_secrets_data
from envy.config.updates import set_secret_value
from envy.errno import ErrorCode
from envy.evaluation import invalidate_machine_manifest, machine_manifest
from envy.jsonio import emit, emit_error, write_document
from envy.mutation import offer_mutation_commit
from envy.nix_literals import LiteralError, LiteralReader, escape_string
from envy.secure_io import atomic_write_text, ensure_private_directory
from envy.transaction import FileTransaction
from envy.structured_config import ConflictError, merge, update_file
from envy.utils import SECRETS_FILE, current_machine_id
from envy.workflows.agent_update import agent_status, update_agent


MANAGED_START = "  # BEGIN ENVY MANAGED AGENTS"
MANAGED_END = "  # END ENVY MANAGED AGENTS"
_NAME = r"[A-Za-z0-9][A-Za-z0-9_-]*"
_PATH_RE = re.compile(r"^envy\.(agents|agentProfiles|llm\.(?:endpoints|credentials))\." + _NAME + r"(?:\.[A-Za-z0-9_-]+)?$")
_SAFE_SECRET_PATH = re.compile(r"^[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*$")
_KNOWN_ENDPOINTS = {"stepfun-openai", "stepfun-anthropic", "deepseek-openai"}
_KNOWN_CREDENTIALS = {"stepfun", "deepseek"}
_RUNTIME_DIR = Path.home() / ".config" / "envy" / "agent-runtime"
_LIVE_AGENT_FIELDS = {"thinkingLevelMap", "model", "endpoint", "credential", "api", "contextWindow", "maxTokens"}
_LIVE_ENDPOINT_FIELDS = {"baseUrl", "protocol"}
_PROFILE_FIELDS = ("thinkingLevelMap", "api", "contextWindow", "credential", "endpoint", "maxTokens", "model")
_AGENT_FIELDS = (
    "adapter", "additionalSettings", "aliases", "api", "args", "command", "contextWindow",
    "credential", "endpoint", "maxTokens", "model", "models", "moreThinking", "profile", "skills", "thinkingLevelMap",
)
_ENDPOINT_FIELDS = ("baseUrl", "protocol")
_CREDENTIAL_FIELDS = ("kind", "secretPath")
_CREDENTIAL_KINDS = ("api-key", "basic", "token")
_NAMESPACE_RE = re.compile(
    r"envy\.(agents|agentProfiles|llm\.(?:endpoints|credentials))\."
    r"([A-Za-z0-9][A-Za-z0-9_-]*)(?:\.([A-Za-z0-9_-]+))?"
)


def _object_hint(namespace: str, name: str) -> str:
    if namespace == "agentProfiles":
        return (
            "Assign each profile field separately, or run: "
            f"envy agent profile add {name} --endpoint <endpoint> --model <model>"
        )
    if namespace == "agents":
        return f"Assign each agent field separately, or run: envy agent add {name} --adapter <adapter>"
    if namespace == "llm.endpoints":
        return "Assign baseUrl and protocol separately."
    return "Assign kind and secretPath separately."


def _block_pattern() -> re.Pattern[str]:
    return re.compile(rf"(?ms)^{re.escape(MANAGED_START)}$.*?^{re.escape(MANAGED_END)}$")


def _read_values(path: Path | None = None) -> dict[str, Any]:
    values, _present, _errors = read_managed_values(path)
    return values


def read_managed_values(path: Path | None = None) -> tuple[dict[str, Any], bool, list[error.ConfigError]]:
    """Read the agent block and report malformed content without secret values."""
    path = path or machine_config_file()
    if not path.exists():
        return {}, False, [
            error.managed_block_missing(str(path), hint="Create it with: envy config refine")
        ]
    text = path.read_text()
    starts = text.count(MANAGED_START)
    ends = text.count(MANAGED_END)
    if starts == 0 and ends == 0:
        return {}, False, []
    match = _block_pattern().search(text)
    if starts != 1 or ends != 1 or not match:
        return {}, True, [error.managed_block_markers(str(path), starts=starts, ends=ends)]
    values: dict[str, Any] = {}
    errors: list[error.ConfigError] = []
    block = match.group(0)
    reader = LiteralReader(block)
    base_line = text.count("\n", 0, match.start()) + 1

    def line() -> int:
        return base_line + block.count("\n", 0, reader.position)

    while True:
        # Errors name the field and line only, never assignment values.
        field = "agent managed block"
        try:
            if not reader.peek():
                break
            parts = [reader.take()]
            while reader.peek() == ".":
                reader.take()
                parts.append(reader.take())
            field = ".".join(parts)
            reader.expect("=")
            value = reader.value()
            reader.expect(";")
        except LiteralError as exc:
            errors.append(error.syntax(field, str(exc), line=line()))
            # Do not attempt recovery inside a nested attrset: doing so could
            # interpret its members as independent machine assignments.
            break
        if not _PATH_RE.fullmatch(field):
            errors.append(
                error.invalid_path(field, expected="envy.<namespace>.<name>.<field>", line=line())
            )
            break
        if field in values:
            errors.append(error.duplicate(field, line=line()))
            break
        values[field] = value
    log.debug("agents", "managed block parsed", path=str(path), fields=len(values), errors=len(errors))
    return values, True, errors


def _initial_values() -> dict[str, Any]:
    """Return the managed block written for a machine that has none."""
    return {
        "envy.llm.credentials.stepfun.kind": "api-key",
        "envy.llm.credentials.stepfun.secretPath": "llm/steps/apikey",
        "envy.llm.credentials.deepseek.kind": "api-key",
        "envy.llm.credentials.deepseek.secretPath": "llm/deepseek/apikey",
        "envy.llm.endpoints.stepfun-openai.baseUrl": "https://stepfun.com/v1",
        "envy.llm.endpoints.stepfun-openai.protocol": "openai-compatible",
        "envy.llm.endpoints.stepfun-anthropic.baseUrl": "https://stepfun.com",
        "envy.llm.endpoints.stepfun-anthropic.protocol": "anthropic-compatible",
        "envy.llm.endpoints.deepseek-openai.baseUrl": "https://api.deepseek.com",
        "envy.llm.endpoints.deepseek-openai.protocol": "openai-compatible",
        "envy.agents.codex.adapter": "codex",
        "envy.agents.codex.endpoint": "stepfun-openai",
        "envy.agents.codex.credential": "stepfun",
        "envy.agents.codex.model": "step-3.7-flash",
        "envy.agents.cc.adapter": "claude-code",
        "envy.agents.cc.endpoint": "stepfun-anthropic",
        "envy.agents.cc.credential": "stepfun",
        "envy.agents.cc.model": "step-3.7-flash",
        "envy.agents.cc.aliases": ["ccli"],
    }


def _validate_issues(values: dict[str, Any]) -> list[error.ConfigError]:
    """Return one actionable problem per invalid managed field."""
    issues: list[error.ConfigError] = []
    flat_agents: set[str] = set()
    flat_profiles: set[str] = set()
    flat_endpoints: set[str] = set()
    flat_credentials: set[str] = set()
    declared_profiles: set[str] = set()
    declared_endpoints: set[str] = set()
    declared_credentials: set[str] = set()
    for path, value in values.items():
        match = _NAMESPACE_RE.fullmatch(path)
        if not match:
            issues.append(error.invalid_path(path, expected="envy.<namespace>.<name>.<field>"))
            continue
        namespace, name, field = match.groups()
        if namespace == "agentProfiles":
            declared_profiles.add(name)
        elif namespace == "llm.endpoints":
            declared_endpoints.add(name)
        elif namespace == "llm.credentials":
            declared_credentials.add(name)
        if field is None:
            # Report the whole-object assignment once instead of inspecting
            # members that may be legitimate values of a field-less object.
            issues.append(error.unsupported_object(path, hint=_object_hint(namespace, name)))
            continue
        if namespace == "agentProfiles":
            flat_profiles.add(name)
            if field not in _PROFILE_FIELDS:
                issues.append(error.unknown_field(path, _PROFILE_FIELDS))
            elif field == "thinkingLevelMap":
                if not valid_thinking_level_map(value):
                    issues.append(error.invalid_type(path, "a Pi thinking level map or null"))
            elif field in MODEL_LIMIT_FIELDS:
                if value is not None and (
                    isinstance(value, bool) or not isinstance(value, int) or value <= 0
                ):
                    issues.append(error.invalid_type(path, "a positive integer or null"))
            elif field == "api":
                if value is not None and value not in API_CHOICES:
                    issues.append(error.invalid_choice(path, API_CHOICES))
            elif value is not None and not isinstance(value, str):
                issues.append(error.invalid_type(path, "a string or null"))
        elif namespace == "agents":
            flat_agents.add(name)
            if field not in _AGENT_FIELDS:
                issues.append(error.unknown_field(path, _AGENT_FIELDS))
            elif field == "thinkingLevelMap":
                if not valid_thinking_level_map(value):
                    issues.append(error.invalid_type(path, "a Pi thinking level map or null"))
            elif field in MODEL_LIMIT_FIELDS:
                if value is not None and (
                    isinstance(value, bool) or not isinstance(value, int) or value <= 0
                ):
                    issues.append(error.invalid_type(path, "a positive integer or null"))
            elif field in {"args", "aliases", "skills"}:
                if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
                    issues.append(error.invalid_type(path, "a list of strings"))
            elif field == "additionalSettings":
                if not isinstance(value, dict):
                    issues.append(error.invalid_type(path, "an object"))
            elif field == "moreThinking":
                if not isinstance(value, bool):
                    issues.append(error.invalid_type(path, "true or false"))
            elif field == "api":
                if value is not None and value not in API_CHOICES:
                    issues.append(error.invalid_choice(path, API_CHOICES))
            elif field in {"profile", "adapter", "endpoint", "credential", "model", "command"}:
                if value is not None and not isinstance(value, str):
                    issues.append(error.invalid_type(path, "a string or null"))
        elif namespace == "llm.endpoints":
            flat_endpoints.add(name)
            if field not in _ENDPOINT_FIELDS:
                issues.append(error.unknown_field(path, _ENDPOINT_FIELDS))
            elif not isinstance(value, str):
                issues.append(error.invalid_type(path, "a string"))
            elif field == "protocol" and value not in ENDPOINT_PROTOCOLS:
                issues.append(error.invalid_choice(path, ENDPOINT_PROTOCOLS))
            elif field == "baseUrl" and not value.startswith(("http://", "https://")):
                issues.append(error.invalid_value(path, "expected an http:// or https:// URL"))
        else:
            flat_credentials.add(name)
            if field not in _CREDENTIAL_FIELDS:
                issues.append(error.unknown_field(path, _CREDENTIAL_FIELDS))
            elif not isinstance(value, str):
                issues.append(error.invalid_type(path, "a string"))
            elif field == "kind" and value not in _CREDENTIAL_KINDS:
                issues.append(error.invalid_choice(path, _CREDENTIAL_KINDS))
            elif field == "secretPath" and not _SAFE_SECRET_PATH.fullmatch(value):
                issues.append(
                    error.invalid_value(
                        path, "expected slash-separated letters, digits, '_' or '-'"
                    )
                )

    for name in sorted(flat_profiles):
        for required in ("endpoint", "model"):
            if f"envy.agentProfiles.{name}.{required}" not in values:
                issues.append(error.missing_required(f"envy.agentProfiles.{name}", required))
    for name in sorted(flat_agents):
        path = f"envy.agents.{name}.adapter"
        if path not in values:
            issues.append(error.missing_required(path, hint=f"Run: envy agent set {path} <adapter>"))
    for name in sorted(flat_endpoints):
        path = f"envy.llm.endpoints.{name}.baseUrl"
        if path not in values:
            issues.append(error.missing_required(path, hint="Add the endpoint base URL."))
    for name in sorted(flat_credentials):
        path = f"envy.llm.credentials.{name}.secretPath"
        if path not in values:
            issues.append(
                error.missing_required(
                    path,
                    hint=f"Run: envy agent credential-set {name} --secret-path <yaml-path> --stdin",
                )
            )

    for path, value in values.items():
        if path.startswith("envy.agents.") and path.endswith(".profile") and isinstance(value, str):
            if value not in declared_profiles:
                issues.append(
                    error.unknown_reference(
                        path, "profile", name=value, declared=f"envy.agentProfiles.{value}"
                    )
                )
            continue
        if not path.startswith(("envy.agents.", "envy.agentProfiles.")) or not path.endswith((".endpoint", ".credential")):
            continue
        if not isinstance(value, str):
            continue
        if path.endswith(".endpoint") and value not in declared_endpoints | _KNOWN_ENDPOINTS:
            issues.append(
                error.unknown_reference(path, "endpoint", name=value, declared=f"envy.llm.endpoints.{value}.baseUrl")
            )
        if path.endswith(".credential") and value not in declared_credentials | _KNOWN_CREDENTIALS:
            issues.append(
                error.unknown_reference(path, "credential", name=value, declared=f"envy.llm.credentials.{value}.secretPath")
            )

    _, agents = _managed_manifest(values)
    for name, item in agents.items():
        if not isinstance(item, dict):
            continue
        path = f"envy.agents.{name}.models"
        profile = _profile_values(values).get(item.get("profile"), {})
        adapter = item.get("adapter")
        if adapter != "pi":
            if item.get("thinkingLevelMap") is not None or profile.get("thinkingLevelMap") is not None:
                issues.append(error.invalid_value(f"envy.agents.{name}.thinkingLevelMap", "thinkingLevelMap requires the pi adapter"))
            if any(gemini_config_error(
                adapter, _nested_value(values, "envy.llm.endpoints", selection.get("endpoint"), "protocol"),
                selection.get("api"),
            ) for selection in (item, profile)):
                issues.append(error.invalid_value(f"envy.agents.{name}.endpoint", "Gemini requires the pi adapter"))
                continue
        supports_models = (name, item.get("adapter")) in {("pi", "pi"), ("codex", "codex")}
        if item.get("models") and not supports_models:
            issues.append(error.invalid_value(path, "model lists require the pi or codex agent with its matching adapter"))
            continue
        try:
            if item.get("adapter") == "codex":
                _codex_bindings(_initial_values() | values, item, name=name)
            elif item.get("adapter") == "pi" or "models" in item:
                model_bindings(_initial_values() | values, item, name=name)
        except error.ConfigValidationError as exc:
            if not any(issue.path == exc.issue.path and issue.code == exc.issue.code for issue in issues):
                issues.append(exc.issue)
        except (ValueError, TypeError) as exc:
            issues.append(error.invalid_value(path, str(exc)))
    return sorted(set(issues), key=lambda item: (item.path, item.message))


def _validate_values(values: dict[str, Any]) -> list[str]:
    """Return the invalid paths; use _validate_issues when reporting details."""
    return sorted({item.path for item in _validate_issues(values)})


def refine_managed(*, write: bool = True, path: Path | None = None) -> dict[str, Any]:
    """Validate or create the agent block used by config refine/check."""
    values, present, errors = read_managed_values(path)
    result: dict[str, Any] = {"added": [], "removed": [], "warnings": [], "errors": [], "changed": False}
    if errors:
        result["errors"].extend(error.report("agents", errors))
        return result
    if not present:
        initial = _initial_values()
        result["added"] = sorted(initial)
        if write:
            _write_values(initial, path=path)
            result["changed"] = True
            log.fix("agents", "created the managed agent block", count=len(initial))
        else:
            result["errors"].extend(error.report("agents", [
                error.managed_block_missing(
                    "envy agents managed block", hint="Run: envy config refine"
                )
            ]))
        return result

    issues = _validate_issues(values)
    if issues:
        result["errors"].extend(error.report("agents", issues))
    else:
        log.ok("agents", "managed agent selections are valid", fields=len(values))
    return result


def managed_credential_paths() -> dict[str, str]:
    values, _present, _errors = read_managed_values()
    result: dict[str, str] = {}
    for path, value in values.items():
        prefix = "envy.llm.credentials."
        if path.startswith(prefix) and path.endswith(".secretPath") and isinstance(value, str):
            result[path[len(prefix):-len(".secretPath")]] = value
    return result


def _put_nested(root: dict[str, Any], parts: list[str], value: Any) -> None:
    current = root
    for part in parts[:-1]:
        child = current.setdefault(part, {})
        if not isinstance(child, dict):
            return
        current = child
    current[parts[-1]] = value


def _managed_manifest(values: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    """Turn the source managed block into the same shape as the Nix manifest."""
    llm: dict[str, Any] = {"credentials": {}, "endpoints": {}}
    agents: dict[str, Any] = {}
    for path, value in values.items():
        if path.startswith("envy.llm."):
            _put_nested(llm, path.split(".")[2:], value)
        elif path.startswith("envy.agents."):
            _put_nested(agents, path.split(".")[2:], value)
    return llm, agents


def config_view(
    manifest: dict[str, Any] | None = None,
    *,
    secret_data: dict[str, Any] | None = None,
    decrypt_ok: bool | None = None,
) -> dict[str, Any]:
    """Normalize evaluated/source agent configuration for CLI and TUI views.

    Only endpoint metadata, logical credential references, and boolean secret
    status are returned. Secret values never enter this view.
    """
    values = _read_values()
    evaluated = isinstance(manifest, dict) and bool(manifest)
    if evaluated:
        llm = manifest.get("llm", {})
        agents = manifest.get("agents", {})
        llm = llm if isinstance(llm, dict) else {}
        agents = agents if isinstance(agents, dict) else {}
    else:
        llm, agents = _managed_manifest(values)

    if secret_data is None or decrypt_ok is None:
        secret_data, decrypt_ok = read_secrets_data()
    secret_data = secret_data if isinstance(secret_data, dict) else {}

    credentials = llm.get("credentials", {})
    credentials = credentials if isinstance(credentials, dict) else {}
    credentials = {name: dict(item) for name, item in credentials.items() if isinstance(item, dict)}
    for name, credential in credentials.items():
        path = credential.get("secretPath")
        current: Any = secret_data
        for part in str(path or "").split("/"):
            if not part:
                continue
            current = current.get(part, {}) if isinstance(current, dict) else {}
        credential["credentialSet"] = bool(
            path and decrypt_ok and isinstance(current, str) and current
        )
    # Older manifest caches may still carry the scalar compatibility tree.
    # Frontends expose only the current endpoint/credential configuration.
    llm = {"endpoints": llm.get("endpoints", {}), "credentials": credentials}

    normalized_agents: dict[str, Any] = {}
    for name, item in agents.items():
        if not isinstance(item, dict):
            continue
        agent = dict(item)
        if agent.get("adapter") == "pi":
            agent.setdefault("moreThinking", False)
        credential_name = agent.get("credential")
        credential = credentials.get(credential_name, {}) if isinstance(credential_name, str) else {}
        agent["credentialSet"] = bool(credential.get("credentialSet", False))
        normalized_agents[name] = agent

    dynamic_values: dict[str, str] = {}
    fields: list[dict[str, Any]] = []

    def add_field(path: str, value: Any, choices: list[str] | None = None) -> None:
        if value is None:
            value = ""
        if isinstance(value, (str, int, float, bool)):
            rendered = str(value).lower() if isinstance(value, bool) else str(value)
            dynamic_values[path] = rendered
            fields.append({"path": path, "value": rendered, "choices": choices or []})

    endpoints = llm.get("endpoints", {})
    if isinstance(endpoints, dict):
        for name, endpoint in sorted(endpoints.items()):
            if not isinstance(endpoint, dict):
                continue
            add_field(f"envy.llm.endpoints.{name}.baseUrl", endpoint.get("baseUrl"))
            add_field(
                f"envy.llm.endpoints.{name}.protocol",
                endpoint.get("protocol"),
                list(ENDPOINT_PROTOCOLS),
            )

    for name, credential in sorted(credentials.items()):
        add_field(
            f"envy.llm.credentials.{name}.kind",
            credential.get("kind"),
            ["api-key", "token", "basic"],
        )
        add_field(f"envy.llm.credentials.{name}.secretPath", credential.get("secretPath"))

    for name, agent in sorted(normalized_agents.items()):
        for field in ("adapter", "endpoint", "credential", "model", "contextWindow", "maxTokens", "command"):
            add_field(f"envy.agents.{name}.{field}", agent.get(field))
        if agent.get("adapter") in {"pi", "codex"}:
            add_field(
                f"envy.agents.{name}.api",
                agent.get("api"),
                list(API_CHOICES),
            )
        if agent.get("adapter") == "pi":
            add_field(f"envy.agents.{name}.thinkingLevelMap", json.dumps(agent.get("thinkingLevelMap"), ensure_ascii=False))
            add_field(f"envy.agents.{name}.moreThinking", agent["moreThinking"], ["true", "false"])
        if (name, agent.get("adapter")) in {("pi", "pi"), ("codex", "codex")}:
            add_field(f"envy.agents.{name}.models", json.dumps(agent.get("models", []), ensure_ascii=False))

    return {
        "evaluated": evaluated,
        "values": dynamic_values,
        "fields": fields,
        "llm": llm,
        "agents": normalized_agents,
        "managed": values,
    }


def _render_value(value: Any) -> str:
    if isinstance(value, dict):
        encoded = json.dumps(json.dumps(value, ensure_ascii=False, allow_nan=False), ensure_ascii=False)
        return "builtins.fromJSON " + encoded.replace("${", r"\${")
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return str(value)
    if isinstance(value, list):
        def element(item: Any) -> str:
            # Function application inside a Nix list needs parentheses, which
            # the conservative managed reader deliberately does not evaluate.
            if isinstance(item, dict):
                return "{ " + " ".join(
                    f'"{escape_string(key)}" = {_render_value(child)};' for key, child in item.items()
                ) + " }"
            return _render_value(item)
        return "[ " + " ".join(element(item) for item in value) + " ]"
    return f'"{escape_string(str(value))}"'


def _render(values: dict[str, Any]) -> str:
    lines = [MANAGED_START + "\n", "  # envY owns agent selections, endpoint metadata, and credential references here.\n"]
    sections = [
        ("LLM CREDENTIALS", "envy.llm.credentials."),
        ("LLM ENDPOINTS", "envy.llm.endpoints."),
        ("AGENT PROFILES", "envy.agentProfiles."),
        ("AGENTS", "envy.agents."),
    ]
    for title, prefix in sections:
        keys = sorted(key for key in values if key.startswith(prefix))
        if not keys:
            continue
        lines.append(f"\n  # --- {title} ---\n")
        for key in keys:
            lines.append(f"  {key} = {_render_value(values[key])};\n")
    lines.append(MANAGED_END)
    return "".join(lines)


def _write_values(values: dict[str, Any], *, path: Path | None = None) -> Path:
    path = path or machine_config_file()
    if not path.exists():
        raise FileNotFoundError(f"machine configuration is missing: {path}")
    text = path.read_text()
    block = _render(values)
    if _block_pattern().search(text):
        updated = _block_pattern().sub(lambda _: block, text, count=1)
    else:
        closing = text.rfind("\n}")
        if closing < 0:
            raise ValueError(f"cannot locate the top-level closing brace in {path}")
        updated = text[:closing].rstrip() + "\n\n" + block + "\n" + text[closing:]
    atomic_write_text(path, updated if updated.endswith("\n") else updated + "\n")
    invalidate_machine_manifest()
    return path


def _nested_value(values: dict[str, Any], prefix: str, name: str, field: str, default: Any = None) -> Any:
    return values.get(f"{prefix}.{name}.{field}", default)


def _secret_value(data: dict[str, Any], path: str | None) -> str:
    current: Any = data
    for part in str(path or "").split("/"):
        if not part:
            continue
        current = current.get(part) if isinstance(current, dict) else None
    return current if isinstance(current, str) else ""


def _runtime_env(values: dict[str, Any], agent: dict[str, Any], secrets: dict[str, Any]) -> str:
    adapter = str(agent.get("adapter") or "")
    bindings = (model_bindings(_initial_values() | values, agent) if adapter == "pi"
                else _codex_bindings(_initial_values() | values, agent) if adapter == "codex" else [])
    if bindings:
        values = _initial_values() | values
        agent = agent | bindings[0]["selection"]
    endpoint_name = agent.get("endpoint")
    endpoint = {}
    if isinstance(endpoint_name, str):
        endpoint = {
            "baseUrl": _nested_value(values, "envy.llm.endpoints", endpoint_name, "baseUrl", ""),
            "protocol": _nested_value(values, "envy.llm.endpoints", endpoint_name, "protocol", "openai-compatible"),
        }
    credential_name = agent.get("credential")
    secret_path = _nested_value(values, "envy.llm.credentials", str(credential_name), "secretPath", "") if credential_name else ""
    api = agent.get("api") or ("anthropic-messages" if endpoint.get("protocol") == "anthropic-compatible" else "openai-completions")
    is_gemini = api == GEMINI_API
    prefix = "ANTHROPIC" if api == "anthropic-messages" or adapter == "claude-code" else ("STEPFUN" if adapter == "stepgo" else "OPENAI")
    lines = [
        "unset OPENAI_BASE_URL OPENAI_API_KEY OPENAI_MODEL ANTHROPIC_BASE_URL ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_MODEL STEPFUN_BASE_URL STEPFUN_API_KEY STEPFUN_MODEL",
    ]
    if not is_gemini and endpoint.get("baseUrl"):
        lines.append(f"export {prefix}_BASE_URL={shlex.quote(str(endpoint['baseUrl']))}")
    secret = _secret_value(secrets, secret_path)
    if not is_gemini and secret:
        lines.append(f"export {prefix}_API_KEY={shlex.quote(secret)}")
        if prefix == "ANTHROPIC":
            lines.append(f"export ANTHROPIC_AUTH_TOKEN={shlex.quote(secret)}")
    if agent.get("model"):
        if not is_gemini:
            lines.append(f"export {prefix}_MODEL={shlex.quote(str(agent['model']))}")
        lines.append(f"export ENVY_AGENT_MODEL={shlex.quote(str(agent['model']))}")
    else:
        lines.append("unset ENVY_AGENT_MODEL")
    if bindings and adapter == "pi":
        lines.append(f"export ENVY_AGENT_PROVIDER={shlex.quote(bindings[0]['provider'])}")
        keys = {entry["keyVariable"]: entry["selection"]["credential"]
                for entry in bindings if entry["isolatedKey"]}
        for variable, credential in keys.items():
            if credential is not None:
                path = values.get(f"envy.llm.credentials.{credential}.secretPath")
                lines.append(f"export {variable}={shlex.quote(_secret_value(secrets, path))}")
    lines.append("export GPT_IMAGE_MODEL_NAME=gpt-image-2")
    return "\n".join(lines) + "\n"


def _pi_model_data(agent: dict[str, Any], api: str) -> dict[str, Any]:
    model = agent.get("model") or ""
    model_data: dict[str, Any] = {
        "id": model,
        "name": model,
        "reasoning": True,
        "input": ["text", "image"],
    }
    if api == "anthropic-messages":
        model_data["compat"] = {"forceAdaptiveThinking": True}
    if isinstance(agent.get("contextWindow"), int):
        model_data["contextWindow"] = agent["contextWindow"]
    if isinstance(agent.get("maxTokens"), int):
        model_data["maxTokens"] = agent["maxTokens"]
    # Keep in sync with modules/agents/providers/pi/default.nix: adaptive-thinking Anthropic
    # models reject the thinking.type=disabled request Pi sends for "off".
    thinking_level_map: dict[str, str | None] = {"off": None} if api == "anthropic-messages" else {}
    if agent.get("moreThinking") and api != GEMINI_API:
        thinking_level_map.update({"xhigh": "xhigh", "max": "max", "ultra": "ultra"})
    if api in ("openai-completions", "openai-responses") and (
        model == "gpt-6.1-sol" or model.startswith("gpt-6.1-sol-")
        or model in {"stepcode-gpt-6.1-sol", "stepcode-gpt-6.1-sol-eastus2"}
    ):
        # Sol cannot disable reasoning or use minimal/ultra.
        thinking_level_map.update({"off": None, "minimal": None, "ultra": None})
    if agent.get("thinkingLevelMap") is not None:
        thinking_level_map = agent["thinkingLevelMap"]
    if thinking_level_map:
        model_data["thinkingLevelMap"] = thinking_level_map
    return model_data


def _runtime_pi_models(values: dict[str, Any], agent: dict[str, Any]) -> dict[str, Any]:
    providers: dict[str, Any] = {}
    for entry in model_bindings(_initial_values() | values, agent):
        provider = providers.setdefault(entry["provider"], {
            "baseUrl": entry["endpoint"]["baseUrl"] or "https://api.openai.com/v1",
            "api": entry["api"],
            "apiKey": entry["apiKey"],
            "models": [],
        })
        provider["models"].append(_pi_model_data(agent | entry["selection"], entry["api"]))
    return {"providers": providers}


def _codex_provider_id(endpoint_name: str) -> str:
    return f"envy-{endpoint_name}"


def _codex_bindings(values: dict[str, Any], agent: dict[str, Any], *, name: str = "codex") -> list[dict[str, Any]]:
    """Resolve Codex candidates and enforce its single connection and wire API."""
    if "models" in agent and not isinstance(agent["models"], list):
        raise error.ConfigValidationError(error.invalid_type(f"envy.agents.{name}.models", "a list"))
    if not agent.get("models") and not agent.get("profile") and (
        not agent.get("model") or not values.get(f"envy.llm.endpoints.{agent.get('endpoint')}.baseUrl")
    ):
        return []
    bindings = model_bindings(values, agent, name=name, default_api="openai-responses")
    first = bindings[0]["selection"]
    for entry in bindings:
        selection = entry["selection"]
        if entry["api"] != "openai-responses" or entry["endpoint"]["protocol"] != "openai-compatible":
            raise error.ConfigValidationError(error.invalid_value(
                f"envy.agents.{name}.models" if agent.get("models") else f"envy.agents.{name}.api",
                "Codex requires openai-responses on an OpenAI-compatible endpoint; Chat Completions and Anthropic are unsupported",
            ))
        if any(selection[field] != first[field] for field in ("endpoint", "credential")):
            raise error.ConfigValidationError(error.invalid_value(
                f"envy.agents.{name}.models", "Codex models must use the same endpoint and credential",
            ))
        if selection["maxTokens"] != first["maxTokens"]:
            raise error.ConfigValidationError(error.invalid_value(
                f"envy.agents.{name}.models", "Codex models must share one maxTokens limit",
            ))
    return bindings


def _codex_settings(values: dict[str, Any], agent: dict[str, Any]) -> dict[str, Any]:
    """Render one codex instance into the shape Codex reads from config.toml."""
    bindings = _codex_bindings(values, agent)
    if not bindings:
        return {}
    selection = bindings[0]["selection"]
    endpoint_name = selection["endpoint"]
    provider = _codex_provider_id(endpoint_name)
    provider_config: dict[str, Any] = {
        "name": endpoint_name, "base_url": bindings[0]["endpoint"]["baseUrl"], "wire_api": "responses",
    }
    if selection.get("credential") is not None:
        provider_config["requires_openai_auth"] = True
    settings = {
        "model": selection["model"],
        "model_provider": provider,
        "model_providers": {provider: provider_config},
    }
    if agent.get("models"):
        settings["model_catalog_json"] = str(Path.home() / ".codex" / CATALOG_NAME)
    elif isinstance(selection.get("contextWindow"), int):
        settings["model_context_window"] = selection["contextWindow"]
    if isinstance(selection.get("maxTokens"), int):
        settings["model_max_output_tokens"] = selection["maxTokens"]
    return settings


def _codex_runtime(values: dict[str, Any], agents: dict[str, Any]) -> tuple[dict[str, Any], str]:
    """Return the merged Codex declaration and the default instance secret path."""
    codex = {name: agent for name, agent in agents.items()
             if isinstance(agent, dict) and agent.get("adapter") == "codex"}
    if not codex:
        return {}, ""
    data: dict[str, Any] = {}
    # Sorted attribute order matches runtime-files.nix aggregation, so the last
    # instance owns the scalar model and model_provider defaults.
    for name in sorted(codex):
        data = merge(data, _codex_settings(values, codex[name]))
    # The "codex" instance owns the shared auth.json credential, matching
    # providers/codex.nix; fall back to the last instance when it is absent.
    default = codex["codex"] if "codex" in codex else codex[sorted(codex)[-1]]
    bindings = _codex_bindings(values, default)
    credential = bindings[0]["selection"]["credential"] if bindings else None
    secret_path = (
        _nested_value(values, "envy.llm.credentials", credential, "secretPath", "")
        if isinstance(credential, str) else ""
    )
    return data, str(secret_path or "")


class RuntimeRefreshConflict(RuntimeError):
    """A runtime merge conflicted; current files were preserved without rollback."""

    def __init__(self) -> None:
        super().__init__(
            "Configuration changed concurrently. Close the application and retry. "
            "Runtime refresh failed; current runtime files were retained without rollback. "
            "Earlier writes may remain (partial refresh)."
        )


def refresh_runtime(*, values: dict[str, Any] | None = None) -> list[str]:
    """Refresh private overrides; roll back failures except concurrent application writes."""
    values = values if values is not None else _read_values()
    issues = _validate_issues(values)
    if issues:
        raise error.ConfigValidationError(issues[0])
    profiles = _profile_values(values)
    _, agents = _managed_manifest(values)
    for item in agents.values():
        profile_name = item.get("profile")
        # Model-list adapters resolve profiles per binding so shared limits
        # and explicit candidate overrides survive until resolution.
        if item.get("adapter") not in {"pi", "codex"} and isinstance(profile_name, str) and profile_name in profiles:
            item.update(_profile_agent_fields(profiles[profile_name]))
    lookup = _initial_values() | values
    codex_config, codex_secret_path = _codex_runtime(lookup, agents)
    pi_agent = agents.get("pi", {})
    pi_data = _runtime_pi_models(values, pi_agent) if pi_agent.get("adapter") == "pi" else None
    secrets, decrypt_ok = read_secrets_data()
    if not decrypt_ok:
        log.warn("agents", "runtime configuration was not refreshed; sops decryption failed")
        return []
    secrets = secrets if isinstance(secrets, dict) else {}
    rendered = {name: _runtime_env(values, item, secrets) for name, item in agents.items() if item.get("adapter")}
    targets = [_RUNTIME_DIR / f"{name}.env" for name in rendered]
    pi_models = Path.home() / ".pi" / "agent" / "models.json"
    if pi_data is not None:
        targets.append(pi_models)
    codex_key = _secret_value(secrets, codex_secret_path)
    codex_config_target = Path.home() / ".codex" / "config.toml"
    codex_auth_target = Path.home() / ".codex" / "auth.json"
    codex_catalog_target = Path.home() / ".codex" / CATALOG_NAME
    codex_agent = agents.get("codex", {})
    codex_catalog = (model_catalog([entry["selection"] for entry in _codex_bindings(lookup, codex_agent)])
                     if codex_agent.get("adapter") == "codex" and codex_agent.get("models") else None)
    if codex_catalog is not None:
        targets.append(codex_catalog_target)
    if codex_config:
        targets.extend([codex_config_target, codex_auth_target])
    ensure_private_directory(_RUNTIME_DIR)
    with FileTransaction(targets) as transaction:
        try:
            if pi_data is not None:
                ensure_private_directory(pi_models.parent)
                update_file(pi_models, pi_data, managed_key_prefixes={"providers": "envy-pi"})
                pi_models.chmod(0o600)
            if codex_config:
                ensure_private_directory(codex_config_target.parent)
                if codex_catalog is not None:
                    atomic_write_text(codex_catalog_target, json.dumps(codex_catalog, ensure_ascii=False, indent=2) + "\n", mode=0o600)
                update_file(
                    codex_config_target, codex_config, format="toml",
                    managed_key_prefixes={"model_providers": "envy"},
                    managed_keys=["model_catalog_json", "model_context_window", "model_max_output_tokens"],
                )
        except ConflictError as exc:
            # Any snapshot can be stale, including targets written earlier in this refresh.
            transaction.preserve_current()
            raise RuntimeRefreshConflict() from exc
        if codex_key:
            update_auth(codex_auth_target, codex_key)
        for name, env in rendered.items():
            atomic_write_text(_RUNTIME_DIR / f"{name}.env", env, mode=0o600, private_parent=True)
        transaction.commit()
    return list(rendered)


def _refresh_runtime_or_exit(
    command: str, *, json_output: bool, values: dict[str, Any] | None = None,
) -> list[str]:
    """Report partial refresh conflicts through the caller's output contract."""
    try:
        return refresh_runtime(values=values)
    except RuntimeRefreshConflict as exc:
        if json_output:
            emit_error(command, str(exc), code="conflict")
        else:
            log.error("agents", str(exc))
        raise typer.Exit(code=1) from exc


def _profile_values(values: dict[str, Any]) -> dict[str, dict[str, Any]]:
    profiles: dict[str, dict[str, Any]] = {}
    prefix = "envy.agentProfiles."
    for path, value in values.items():
        if path.startswith(prefix):
            parts = path.split(".")
            if len(parts) == 4:
                profiles.setdefault(parts[2], {})[parts[3]] = value
    return profiles


def _profile_agent_fields(profile: dict[str, Any]) -> dict[str, Any]:
    return profile_fields(profile)


def _runtime_change_kind(path: str) -> str:
    parts = path.split(".")
    if len(parts) == 4 and parts[:2] == ["envy", "agents"] and parts[3] in _LIVE_AGENT_FIELDS | {"models", "profile"}:
        return "live"
    if len(parts) == 4 and parts[:2] == ["envy", "agentProfiles"] and parts[3] in _LIVE_AGENT_FIELDS:
        return "live"
    if len(parts) == 5 and parts[:3] == ["envy", "llm", "endpoints"] and parts[4] in _LIVE_ENDPOINT_FIELDS:
        return "live"
    return "apply"


def _validate_path(path: str) -> None:
    if not _PATH_RE.fullmatch(path):
        raise typer.BadParameter(
            error.summary([
                error.invalid_path(
                    path,
                    expected=(
                        "envy.<agents|agentProfiles|llm.endpoints|llm.credentials>"
                        ".<name>.<field>"
                    ),
                )
            ])
        )


def _set(path: str, value: Any) -> Path:
    _validate_path(path)
    whole_object = _NAMESPACE_RE.fullmatch(path)
    if whole_object is not None and whole_object.group(3) is None:
        raise typer.BadParameter(
            error.summary([
                error.unsupported_object(
                    path, hint=_object_hint(whole_object.group(1), whole_object.group(2))
                )
            ])
        )
    if path.endswith(".thinkingLevelMap"):
        try:
            value = json.loads(value) if isinstance(value, str) else value
        except (ValueError, TypeError):
            raise typer.BadParameter(error.summary([error.invalid_type(path, "a JSON object or null")])) from None
    if path.startswith("envy.agents."):
        field = path.rsplit(".", 1)[-1]
        if field in {"args", "aliases", "skills"}:
            if isinstance(value, str):
                try:
                    value = json.loads(value)
                except json.JSONDecodeError as exc:
                    raise typer.BadParameter(error.summary([
                        error.invalid_type(path, "a JSON array of strings")
                    ])) from exc
            if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
                raise typer.BadParameter(error.summary([
                    error.invalid_type(path, "a JSON array of strings")
                ]))
        elif field == "models":
            try:
                value = json.loads(value) if isinstance(value, str) else value
            except (ValueError, TypeError):
                raise typer.BadParameter(error.summary([
                    error.invalid_type(path, "a JSON array of model objects")
                ])) from None
            if not isinstance(value, list):
                raise typer.BadParameter(error.summary([
                    error.invalid_type(path, "a JSON array of model objects")
                ]))
        elif field in {"profile", "endpoint", "credential", "model", "api", "contextWindow", "maxTokens"}:
            if value == "null":
                value = None
            elif field in {"contextWindow", "maxTokens"}:
                try:
                    value = int(value)
                except (TypeError, ValueError):
                    raise typer.BadParameter(error.summary([
                        error.invalid_type(path, "a positive integer or null")
                    ])) from None
                if value <= 0:
                    raise typer.BadParameter(error.summary([
                        error.invalid_type(path, "a positive integer or null")
                    ]))
    if path.startswith("envy.agents.") and path.endswith(".api") and value is not None and value not in API_CHOICES:
        raise typer.BadParameter(error.summary([error.must_be_one_of("api", API_CHOICES)]))
    if path.startswith("envy.agents.") and path.endswith(".additionalSettings"):
        try:
            value = json.loads(value) if isinstance(value, str) else value
            if not isinstance(value, dict):
                raise ValueError
            json.dumps(value, allow_nan=False)
        except (ValueError, TypeError):
            raise typer.BadParameter(error.summary([
                error.invalid_type(path, "a JSON object")
            ])) from None
    if path.startswith("envy.agents.") and path.endswith(".moreThinking"):
        if isinstance(value, str) and value in {"true", "false"}:
            value = value == "true"
        if not isinstance(value, bool):
            raise typer.BadParameter(error.summary([error.invalid_type(path, "true or false")]))
    values, _present, parse_errors = read_managed_values()
    if parse_errors:
        raise typer.BadParameter(
            error.summary(parse_errors, prefix="cannot edit malformed agent managed block")
        )
    if path.startswith("envy.agents.") and path.rsplit(".", 1)[-1] in _LIVE_AGENT_FIELDS:
        agent_prefix = f"envy.agents.{path.split('.')[2]}."
        if values.get(agent_prefix + "adapter") not in {"pi", "codex"} or path.rsplit(".", 1)[-1] not in MODEL_DEFAULT_FIELDS:
            values.pop(agent_prefix + "profile", None)
    values[path] = value
    issues = _validate_issues(values)
    if issues:
        raise typer.BadParameter(error.summary(issues, prefix="invalid agent configuration"))
    return _write_values(values)


def _manifest_agents() -> dict[str, Any]:
    manifest = machine_manifest()
    agents = manifest.get("agents", {}) if isinstance(manifest, dict) else {}
    if not isinstance(agents, dict):
        return {}
    manifest_llm = manifest.get("llm", {}) if isinstance(manifest, dict) else {}
    credentials = manifest_llm.get("credentials", {}) if isinstance(manifest_llm, dict) else {}
    secret_data, decrypt_ok = read_secrets_data()
    result = {}
    for name, agent in agents.items():
        if not isinstance(agent, dict):
            continue
        value = dict(agent)
        credential_name = value.get("credential")
        secret_path = credentials.get(credential_name, {}).get("secretPath") if isinstance(credentials, dict) else None
        current = secret_data if decrypt_ok and isinstance(secret_data, dict) else {}
        for part in str(secret_path or "").split("/"):
            if not part:
                continue
            current = current.get(part, {}) if isinstance(current, dict) else {}
        value["credentialSet"] = bool(secret_path and decrypt_ok and isinstance(current, str) and current)
        result[name] = value
    return result


def _payload(values: dict[str, Any], agents: dict[str, Any]) -> dict[str, Any]:
    return {
        "machine": current_machine_id(),
        "agents": agents,
        "managed": values,
    }


app = typer.Typer(name="agent", help="Manage machine-owned agent instances and connections")
profile_app = typer.Typer(name="profile", help="Manage reusable agent model profiles")
app.add_typer(profile_app, name="profile")


def _version_rows(payload: dict[str, Any], section: str | None) -> list[tuple[str, str, str]]:
    rows = []
    agents = (payload.get(section, {}) if section else payload) if isinstance(payload, dict) else {}
    for name in ("claude", "codex"):
        platforms = agents.get(name, {}).get("platforms", {}) if isinstance(agents, dict) else {}
        rows.append((name, str(platforms.get("linux-x64", {}).get("version", "unknown")),
                     str(platforms.get("linux-arm64", {}).get("version", "unknown"))))
    return rows


@app.command(name="status")
def cmd_agent_status(
    refresh: bool = typer.Option(False, "--refresh", help="Query the registries for newer releases"),
    json_output: bool = typer.Option(False, "--json", help="Emit machine-readable JSON"),
):
    """Show independently locked agent releases and optional registry updates."""
    try:
        payload = agent_status(refresh=refresh)
    except (OSError, RuntimeError, ValueError) as exc:
        if json_output:
            emit_error("agent.status", str(exc), code=ErrorCode.INVALID_VALUE.value)
            raise typer.Exit(code=1) from exc
        raise typer.BadParameter(str(exc)) from exc
    if json_output:
        emit("agent.status", data=payload)
        return
    for name, x64, arm64 in _version_rows(payload["lock"], "agents"):
        latest = {row[0]: row[1:] for row in _version_rows(payload.get("latest", {}), None)} if payload.get("latest") else {}
        current = latest.get(name)
        suffix = f"; latest x64={current[0]}, arm64={current[1]}" if current else ""
        log.console.print(f"{name}: x64={x64}, arm64={arm64}{suffix}")
    if payload.get("errors"):
        for name, message in payload["errors"].items():
            log.warn("agents", "registry status unavailable", agent=name, detail=message)
    log.console.print("pi: independent flake input")
    log.console.print("amux: runtime image updater available")


@app.command(name="update")
def cmd_agent_update(
    target: str = typer.Argument("all", autocompletion=complete_agent_update_targets),
    json_output: bool = typer.Option(False, "--json", help="Emit machine-readable JSON"),
):
    """Update one agent release source or the amux runtime image."""
    try:
        result = update_agent(target)
    except (OSError, RuntimeError, ValueError) as exc:
        if json_output:
            emit_error("agent.update", str(exc), code=ErrorCode.INVALID_VALUE.value)
            raise typer.Exit(code=1) from exc
        raise typer.BadParameter(str(exc)) from exc
    if json_output:
        emit("agent.update", data={"target": target, "result": result})
        return
    log.ok("agents", "agent update completed", target=target)
    if target in {"claude", "codex", "pi", "all"}:
        log.hint("Run: envy apply")


@profile_app.command(name="list")
@profile_app.command(name="ls", rich_help_panel="Aliases")
def cmd_profile_list(json_output: bool = typer.Option(False, "--json")):
    values = _profile_values(_read_values())
    if json_output:
        emit("agent.profile.list", data={"profiles": values})
        return
    for name, profile in sorted(values.items()):
        log.console.print(f"{name}: {profile.get('model', '')} via {profile.get('endpoint', '')}")


@profile_app.command(name="add")
def cmd_profile_add(
    name: str = typer.Argument(...),
    endpoint: str = typer.Option(..., "--endpoint", autocompletion=complete_endpoints),
    model: str = typer.Option(..., "--model"),
    credential: Optional[str] = typer.Option(None, "--credential", autocompletion=complete_credentials),
    api: Optional[str] = typer.Option(None, "--api", autocompletion=complete_apis),
    context_window: Optional[int] = typer.Option(None, "--context-window"),
    max_tokens: Optional[int] = typer.Option(None, "--max-tokens"),
    json_output: bool = typer.Option(False, "--json"),
    yes: bool = typer.Option(False, "--yes", "-y"),
):
    if not re.fullmatch(_NAME, name):
        raise typer.BadParameter(error.summary([error.invalid_name("profile", name)]))
    if api is not None and api not in API_CHOICES:
        raise typer.BadParameter(error.summary([error.must_be_one_of("api", API_CHOICES)]))
    if context_window is not None and context_window <= 0:
        raise typer.BadParameter(error.summary([error.positive_integer("context window")]))
    if max_tokens is not None and max_tokens <= 0:
        raise typer.BadParameter(error.summary([error.positive_integer("max tokens")]))
    values = _read_values()
    prefix = f"envy.agentProfiles.{name}."
    if any(path.startswith(prefix) for path in values):
        raise typer.BadParameter(error.summary([
            error.already_exists(
                "agent profile", name,
                hint=f"Run: envy agent set {prefix}<field> <value>",
            )
        ]))
    values.update({
        prefix + "endpoint": endpoint,
        prefix + "model": model,
        prefix + "credential": credential,
        prefix + "api": api,
        prefix + "contextWindow": context_window,
        prefix + "maxTokens": max_tokens,
    })
    issues = _validate_issues(values)
    if issues:
        raise typer.BadParameter(error.summary(issues, prefix="invalid profile configuration"))
    target = _write_values(values)
    offer_mutation_commit([target], f"chore(agent): add profile {name}", quiet=json_output or yes)
    if json_output:
        emit("agent.profile.add", data={"name": name})
    else:
        log.ok("agents", "profile added", profile=name)
        log.hint("Use: envy agent profile use <agent> " + name)


@profile_app.command(name="use")
def cmd_profile_use(
    agent_name: str = typer.Argument(..., metavar="AGENT", autocompletion=complete_managed_agent_names),
    profile_name: str = typer.Argument(..., metavar="PROFILE", autocompletion=complete_profile_names),
    json_output: bool = typer.Option(False, "--json"),
    yes: bool = typer.Option(False, "--yes", "-y"),
):
    values = _read_values()
    profiles = _profile_values(values)
    profile = profiles.get(profile_name)
    if profile is None:
        raise typer.BadParameter(error.summary([
            error.not_found("agent profile", profile_name, hint="Run: envy agent profile list")
        ]))
    agent_prefix = f"envy.agents.{agent_name}."
    if not values.get(agent_prefix + "adapter"):
        raise typer.BadParameter(error.summary([
            error.not_found("managed agent", agent_name, hint="Run: envy agent list")
        ]))
    for field, value in _profile_agent_fields(profile).items():
        if values[agent_prefix + "adapter"] != "pi" or field not in MODEL_DEFAULT_FIELDS:
            values[agent_prefix + field] = value
    values[agent_prefix + "profile"] = profile_name
    issues = _validate_issues(values)
    if issues:
        raise typer.BadParameter(error.summary(issues, prefix="profile cannot be applied"))
    target = _write_values(values)
    refreshed = _refresh_runtime_or_exit("agent.profile.use", json_output=json_output, values=values)
    offer_mutation_commit([target], f"chore(agent): use profile {profile_name} for {agent_name}", quiet=json_output or yes)
    if json_output:
        emit("agent.profile.use", data={"agent": agent_name, "profile": profile_name, "runtimeRefreshed": bool(refreshed)})
    else:
        log.ok("agents", "profile switched", agent=agent_name, profile=profile_name)
        log.ok("agents", "runtime configuration refreshed", agents=", ".join(refreshed) or "none")
        log.hint("Changes apply to newly started agent processes.")
        log.hint("Review and commit the machine configuration when ready.")


@app.command(name="refresh")
def cmd_refresh(json_output: bool = typer.Option(False, "--json")):
    """Refresh private runtime overrides without running Nix apply."""
    try:
        refreshed = _refresh_runtime_or_exit("agent.refresh", json_output=json_output)
    except error.ConfigValidationError as exc:
        if json_output:
            emit_error("agent.refresh", str(exc), code=exc.issue.code.value)
        else:
            error.report("agents", [exc.issue])
        raise typer.Exit(code=1) from exc
    if json_output:
        emit("agent.refresh", data={"agents": refreshed})
    else:
        log.ok("agents", "runtime configuration refreshed", agents=", ".join(refreshed) or "none")
        log.hint("Changes apply to newly started agent processes.")


@app.command(name="list")
@app.command(name="ls", rich_help_panel="Aliases")
def cmd_list(json_output: bool = typer.Option(False, "--json")):
    """List evaluated agents without exposing secret values."""
    values = _read_values()
    agents = _manifest_agents()
    data = _payload(values, agents)
    if json_output:
        emit("agent.list", data=data)
        return
    for name, agent in sorted(agents.items()):
        status = "ready" if agent.get("endpointConfigured") and agent.get("credentialSet") else "incomplete"
        log.console.print(f"{name}: {agent.get('adapter', 'unknown')} ({status})")


@app.command(name="show")
@app.command(name="sh", rich_help_panel="Aliases")
def cmd_show(
    name: str = typer.Argument(..., autocompletion=complete_agent_names),
    detail: bool = typer.Option(
        False, "--detail", "--details", "-d", help="Include runtime files, settings, and adapter metadata",
    ),
    json_output: bool = typer.Option(False, "--json", help="Emit the complete agent as machine-readable JSON"),
):
    """Show common agent selections; use --detail for all non-sensitive fields."""
    agents = _manifest_agents()
    if name not in agents:
        message = error.summary([error.not_found("agent", name, hint="Run: envy agent list")])
        if json_output:
            emit_error("agent.show", message, code=ErrorCode.NOT_FOUND.value)
            raise typer.Exit(code=1)
        raise typer.BadParameter(message)
    if json_output:
        emit("agent.show", data={"name": name, "agent": agents[name]})
    else:
        selected = agents[name]
        if not detail:
            fields = (
                "adapter", "command", "aliases", "profile", "model", "models", "api",
                "contextWindow", "maxTokens", "moreThinking", "thinkingLevelMap", "endpoint", "credential",
                "endpointConfigured", "credentialSet",
            )
            selected = {
                field: selected[field]
                for field in fields
                if field in selected and selected[field] is not None and selected[field] != []
            }
        write_document({"name": name, "agent": selected})


@app.command(name="set")
def cmd_set(
    path: str = typer.Argument(..., help="For example envy.agents.codex.model", autocompletion=complete_agent_paths),
    value: str = typer.Argument(..., autocompletion=complete_agent_values),
    json_output: bool = typer.Option(False, "--json"),
    yes: bool = typer.Option(False, "--yes", "-y"),
):
    """Set one agent, endpoint, or credential metadata field."""
    try:
        _set(path, value)
    except (OSError, ValueError, typer.BadParameter) as exc:
        if json_output:
            emit_error("agent.set", str(exc), code=ErrorCode.INVALID_VALUE.value)
            raise typer.Exit(code=1) from exc
        raise
    changed_kind = _runtime_change_kind(path)
    refreshed = _refresh_runtime_or_exit("agent.set", json_output=json_output) if changed_kind == "live" else []
    if changed_kind == "live" and not json_output:
        log.ok("agents", "runtime configuration refreshed", agents=", ".join(refreshed) or "none")
        log.hint("Changes apply to newly started agent processes.")
        log.hint("Review and commit the machine configuration when ready.")
    elif changed_kind == "apply" and not json_output:
        log.warn("agents", "this change requires `envy apply` before it takes effect")
        log.hint("Run: envy apply")
    if json_output:
        emit("agent.set", data={"path": path, "value": value, "machine": current_machine_id(), "changeKind": changed_kind, "runtimeRefreshed": bool(refreshed)})


@app.command(name="add")
def cmd_add(
    name: str = typer.Argument(...),
    adapter: str = typer.Option(..., "--adapter", autocompletion=complete_adapters),
    api: Optional[str] = typer.Option(None, "--api", help="Pi wire API override: " + ", ".join(API_CHOICES), autocompletion=complete_apis),
    endpoint: Optional[str] = typer.Option(None, "--endpoint", autocompletion=complete_endpoints),
    credential: Optional[str] = typer.Option(None, "--credential", autocompletion=complete_credentials),
    model: Optional[str] = typer.Option(None, "--model"),
    command: Optional[str] = typer.Option(None, "--command"),
    json_output: bool = typer.Option(False, "--json"),
    yes: bool = typer.Option(False, "--yes", "-y"),
):
    """Create an agent instance from an adapter and optional LLM selection."""
    if not re.fullmatch(_NAME, name):
        raise typer.BadParameter(error.summary([error.invalid_name("agent", name)]))
    values = _read_values()
    prefix = f"envy.agents.{name}."
    if any(key.startswith(prefix) for key in values):
        raise typer.BadParameter(error.summary([
            error.already_exists(
                "managed agent", name, hint=f"Run: envy agent remove {name} first"
            )
        ]))
    if api is not None and api not in API_CHOICES:
        raise typer.BadParameter(error.summary([error.must_be_one_of("api", API_CHOICES)]))
    values[prefix + "adapter"] = adapter
    for field, value in (("api", api), ("endpoint", endpoint), ("credential", credential), ("model", model), ("command", command)):
        if value is not None:
            values[prefix + field] = value
    target = _write_values(values)
    offer_mutation_commit([target], f"chore(agent): add {name}", quiet=json_output or yes)
    if json_output:
        emit("agent.add", data={"name": name, "adapter": adapter, "machine": current_machine_id()})


@app.command(name="remove")
@app.command(name="rm", rich_help_panel="Aliases")
def cmd_remove(name: str = typer.Argument(..., autocompletion=complete_managed_agent_names), json_output: bool = typer.Option(False, "--json"), yes: bool = typer.Option(False, "--yes", "-y")):
    """Remove an envY-managed agent instance."""
    values = _read_values()
    prefix = f"envy.agents.{name}."
    removed = [key for key in values if key.startswith(prefix)]
    if not removed:
        message = error.summary([
            error.not_found("managed agent", name, hint="Run: envy agent list")
        ])
        if json_output:
            emit_error("agent.remove", message, code=ErrorCode.NOT_FOUND.value)
            raise typer.Exit(code=1)
        raise typer.BadParameter(message)
    for key in removed:
        values.pop(key, None)
    target = _write_values(values)
    offer_mutation_commit([target], f"chore(agent): remove {name}", quiet=json_output or yes)
    if json_output:
        emit("agent.remove", data={"name": name, "removed": removed})


@app.command(name="credential-set")
def cmd_credential_set(
    name: str = typer.Argument(..., autocompletion=complete_credentials),
    secret_path: str = typer.Option(..., "--secret-path", help="Encrypted YAML path", autocompletion=complete_credential_paths),
    stdin: bool = typer.Option(False, "--stdin"),
    json_output: bool = typer.Option(False, "--json"),
):
    """Create/update a logical credential and set its encrypted value."""
    if not stdin:
        raise typer.BadParameter(error.summary([
            error.invalid_argument(
                "credential values require --stdin",
                hint="Pipe the value instead of passing it on the command line.",
            )
        ]))
    if not re.fullmatch(r"[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*", secret_path):
        raise typer.BadParameter(error.summary([
            error.invalid_value(
                f"envy.llm.credentials.{name}.secretPath",
                "expected slash-separated letters, digits, '_' or '-'",
            )
        ]))
    value = sys.stdin.read().rstrip("\r\n")
    machine_path = machine_config_file()
    with FileTransaction([machine_path, SECRETS_FILE]) as transaction:
        with redirect_stdout(sys.stderr) if json_output else nullcontext():
            set_secret_value(secret_path, value)
        _set(f"envy.llm.credentials.{name}.secretPath", secret_path)
        transaction.commit()
    refreshed = _refresh_runtime_or_exit("agent.credential-set", json_output=json_output)
    if not json_output:
        log.ok("agents", "credential runtime configuration refreshed", agents=", ".join(refreshed) or "none")
        log.hint("Changes apply to newly started agent processes.")
        log.hint("Review and commit the machine configuration and encrypted secret when ready.")
    if json_output:
        emit("agent.credential-set", data={"name": name, "secretPath": secret_path, "set": bool(value), "runtimeRefreshed": bool(refreshed)})
