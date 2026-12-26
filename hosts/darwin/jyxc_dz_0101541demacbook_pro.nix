{ pkgs, ... }:

{
  imports = [ ../default.nix ];

  # BEGIN ENVY MANAGED CONFIG
  # `envy config` updates only this block. Other machine policy stays intact.

  # --- AMUX CONFIG ---
  envy.amux.skipPermissions = true;

  # --- BASE CONFIG ---
  envy.user.name = "jyxc-dz-0101541";
  envy.user.home = "/Users/jyxc-dz-0101541";

  # --- DARWIN_SERVICES CONFIG ---
  envy.darwin.services.mihomo.mode = "none";
  envy.darwin.services.mihomo.tun = false;
  envy.darwin.services.openssh.mode = "keep";

  # --- ENV CONFIG ---
  envy.repository.path = "/Users/jyxc-dz-0101541/.envy";

  # --- GIT CONFIG ---
  envy.git.name = "Kie-Chi";
  envy.git.email = "137579437@qq.com";

  # --- HABITS CONFIG ---
  envy.habits.terminalScratchpad.gesture = "F12";
  envy.habits.globalLauncher.gesture = "Option+Space";

  # --- MIRRORS CONFIG ---
  envy.mirrors.mode = "china";

  # --- STORAGE CONFIG ---
  envy.storage.mode = "manual";
  envy.storage.maintenance.go-modcache = false;
  envy.storage.archive.repository = "";
  envy.storage.archive.mountSource = "";

  # --- VSCODE CONFIG ---
  envy.t3code.service.host = "::";
  envy.t3code.service.port = 3773;
  envy.t3code.service.lan = true;
  envy.vscode.mode = "remote";
  # END ENVY MANAGED CONFIG

  # BEGIN ENVY MANAGED MIRROR OVERRIDES
  # `envy mirror` owns this block. Other machine policy stays intact.
  envy.mirrors.overrides.npm.registry = "https://mirrors.cloud.tencent.com/npm/";
  envy.mirrors.overrides.npm.source = "chsrc:npm/tencent";
  # END ENVY MANAGED MIRROR OVERRIDES

  # BEGIN ENVY MANAGED SOFTWARE
  # `envy setup` and `envy software` own only these machine-local selections.

  envy.darwin.software.nix.systemPackages.include = [
    # envy: {"id":"sunshine","ref":"nix:sunshine","sourceId":"nix:nixpkgs"}
    pkgs."sunshine"
  ];
  envy.darwin.software.nix.systemPackages.references = builtins.fromJSON "{\"sunshine\":\"nix:sunshine\"}";

  envy.darwin.software.homebrew.casks.include = [
    "steam"
    "sunlogincontrol"
  ];

  envy.darwin.software.homebrew.casks.exclude = [
    "microsoft-remote-desktop"
    "ticktick"
    "trae"
    "moonlight"
    "dingtalk"
    "neteasemusic"
    "skim"
    "iina"
    "sunlogincontrol"
  ];

  envy.darwin.software.homebrew.formulae.include = [
    "maven"
    "pandoc"
    "tectonic"
  ];

  envy.software.pypi.tools.include = builtins.fromJSON "[{\"id\":\"browser-use\",\"name\":\"browser-use\",\"ref\":\"pypi:browser-use\"}]";
  # END ENVY MANAGED SOFTWARE

  # Explicit Homebrew migration; retain T3 Code user data.
  envy.darwin.software.homebrew.uninstall.casks = [ "t3-code" ];

  # Add hand-maintained machine-specific envy.* policy below this line.

  # BEGIN ENVY MANAGED AGENTS
  # envY owns agent selections, endpoint metadata, and credential references here.

  # --- LLM CREDENTIALS ---
  envy.llm.credentials.deepseek.kind = "api-key";
  envy.llm.credentials.deepseek.secretPath = "llm/deepseek/apikey";
  envy.llm.credentials.hbapi.kind = "api-key";
  envy.llm.credentials.hbapi.secretPath = "llm/hbapi/apikey";
  envy.llm.credentials.mp-go.secretPath = "llm/mp-go/apikey";
  envy.llm.credentials.mp-new.kind = "api-key";
  envy.llm.credentials.mp-new.secretPath = "llm/mp-new/apikey";
  envy.llm.credentials.mp.kind = "api-key";
  envy.llm.credentials.mp.secretPath = "llm/mp/apikey";
  envy.llm.credentials.stepfun.kind = "api-key";
  envy.llm.credentials.stepfun.secretPath = "llm/steps/apikey";
  envy.llm.credentials.xikai.kind = "api-key";
  envy.llm.credentials.xikai.secretPath = "llm/xikai/apikey";

  # --- LLM ENDPOINTS ---
  envy.llm.endpoints.deepseek-openai.baseUrl = "https://api.deepseek.com";
  envy.llm.endpoints.deepseek-openai.protocol = "openai-compatible";
  envy.llm.endpoints.stepfun-anthropic.baseUrl = "https://mp.z01.normandyfunc.com";
  envy.llm.endpoints.stepfun-anthropic.protocol = "anthropic-compatible";
  envy.llm.endpoints.stepfun-gemini.baseUrl = "https://mp.z01.normandyfunc.com/gemini/v1beta";
  envy.llm.endpoints.stepfun-gemini.protocol = "gemini-compatible";
  envy.llm.endpoints.stepfun-openai.baseUrl = "https://mp.z01.normandyfunc.com/v1";
  envy.llm.endpoints.stepfun-openai.protocol = "openai-compatible";
  envy.llm.endpoints.sub2api-anthropic.baseUrl = "https://49.233.149.230:3389";
  envy.llm.endpoints.sub2api-anthropic.protocol = "anthropic-compatible";
  envy.llm.endpoints.xikai-openai.baseUrl = "https://api.xikai.site/v1";
  envy.llm.endpoints.xikai-openai.protocol = "openai-compatible";

  # --- AGENT PROFILES ---
  envy.agentProfiles.mpa.api = "anthropic-messages";
  envy.agentProfiles.mpa.contextWindow = 272000;
  envy.agentProfiles.mpa.endpoint = "stepfun-anthropic";
  envy.agentProfiles.mpa.maxTokens = 128000;
  envy.agentProfiles.mpa.model = "<redacted>";
  envy.agentProfiles.mpo.api = "openai-responses";
  envy.agentProfiles.mpo.contextWindow = 272000;
  envy.agentProfiles.mpo.endpoint = "stepfun-openai";
  envy.agentProfiles.mpo.maxTokens = 128000;
  envy.agentProfiles.mpo.model = "<redacted>";
  envy.agentProfiles.mpg.api = "google-generative-ai";
  envy.agentProfiles.mpg.contextWindow = 272000;
  envy.agentProfiles.mpg.endpoint = "stepfun-gemini";
  envy.agentProfiles.mpg.maxTokens = 128000;
  envy.agentProfiles.mpg.model = "<redacted>";
  envy.agentProfiles.stepfun-anthropic.api = "anthropic-messages";
  envy.agentProfiles.stepfun-anthropic.credential = "mp-new";
  envy.agentProfiles.stepfun-anthropic.endpoint = "stepfun-anthropic";
  envy.agentProfiles.stepfun-anthropic.model = "claude-opus-5-5-qiye";
  envy.agentProfiles.stepfun-gemini.api = "google-generative-ai";
  envy.agentProfiles.stepfun-gemini.credential = "mp-new";
  envy.agentProfiles.stepfun-gemini.endpoint = "stepfun-gemini";
  envy.agentProfiles.stepfun-gemini.model = "gemini-4-neon-working";
  envy.agentProfiles.stepfun-openai-ds.api = "openai-responses";
  envy.agentProfiles.stepfun-openai-ds.credential = "mp-new";
  envy.agentProfiles.stepfun-openai-ds.endpoint = "stepfun-openai";
  envy.agentProfiles.stepfun-openai-ds.model = "deepseek-v4.1-flash-qiye";
  envy.agentProfiles.stepfun-openai-new.api = "openai-responses";
  envy.agentProfiles.stepfun-openai-new.credential = "mp-new";
  envy.agentProfiles.stepfun-openai-new.endpoint = "stepfun-openai";
  envy.agentProfiles.stepfun-openai-new.model = "gpt-6.1-sol-qiye";
  envy.agentProfiles.xikai-magpie.api = "openai-responses";
  envy.agentProfiles.xikai-magpie.contextWindow = 272000;
  envy.agentProfiles.xikai-magpie.credential = "xikai";
  envy.agentProfiles.xikai-magpie.endpoint = "xikai-openai";
  envy.agentProfiles.xikai-magpie.maxTokens = 128000;
  envy.agentProfiles.xikai-magpie.model = "gpt-6.1-sol";

  # --- AGENTS ---
  envy.agents.cc.adapter = "claude-code";
  envy.agents.cc.aliases = [ "ccli" ];
  envy.agents.cc.api = "anthropic-messages";
  envy.agents.cc.credential = "mp-new";
  envy.agents.cc.endpoint = "stepfun-anthropic";
  envy.agents.cc.model = "claude-opus-5-5-qiye";
  envy.agents.cc.profile = "stepfun-anthropic";
  envy.agents.codex.adapter = "codex";
  envy.agents.codex.api = "openai-responses";
  envy.agents.codex.credential = "mp-new";
  envy.agents.codex.endpoint = "stepfun-openai";
  envy.agents.codex.model = "gpt-6.1-sol-qiye";
  envy.agents.codex.profile = "stepfun-openai-new";
  envy.agents.pi.adapter = "pi";
  envy.agents.pi.additionalSettings = builtins.fromJSON "{\"compaction\": {\"keepRecentTokens\": 27200, \"reserveTokens\": 40960}, \"defaultTools\": [\"+codemode\"]}";
  envy.agents.pi.api = "openai-responses";
  envy.agents.pi.contextWindow = 272000;
  envy.agents.pi.credential = "mp-new";
  envy.agents.pi.endpoint = "stepfun-openai";
  envy.agents.pi.maxTokens = 128000;
  envy.agents.pi.model = "gpt-6.1-sol-working";
  envy.agents.pi.models = [ { "profile" = "mpg"; "credential" = "mp-go"; "model" = "gemini-4-neon"; } { "profile" = "mpo"; "credential" = "mp-go"; "model" = "stepcode-gpt-6.1-sol-eastus2"; } { "profile" = "mpo"; "credential" = "mp-go"; "model" = "gpt-6-astra"; } { "profile" = "mpa"; "credential" = "mp-go"; "model" = "claude-opus-5.5"; } { "profile" = "stepfun-openai-new"; "model" = "gpt-6.1-sol-working"; } { "profile" = "stepfun-openai-new"; "model" = "gpt-6.2-sol-working"; } { "profile" = "stepfun-anthropic"; "model" = "claude-opus-5-5-working"; } { "profile" = "stepfun-openai-ds"; } { "profile" = "xikai-magpie"; } { "profile" = "xikai-magpie"; "model" = "gpt-6.2-astra"; } { "profile" = "xikai-magpie"; "model" = "qoder-cn/mmodel_latest"; } { "profile" = "xikai-magpie"; "model" = "gpt-6.2-sol"; } { "profile" = "xikai-magpie"; "model" = "gpt-6.3-astra"; } { "profile" = "stepfun-gemini"; "model" = "gemini-4-neon-working"; } ];
  envy.agents.pi.moreThinking = true;
  envy.agents.pi.profile = "stepfun-openai-new";
  # END ENVY MANAGED AGENTS

}
