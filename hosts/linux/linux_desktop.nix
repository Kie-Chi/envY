{ ... }:

{
  imports = [ ../default.nix ];

  # BEGIN ENVY MANAGED CONFIG
  # `envy config` updates only this block. Other machine policy stays intact.

  # --- AMUX CONFIG ---
  envy.amux.skipPermissions = true;

  # --- BASE CONFIG ---
  envy.user.name = "chi";
  envy.user.home = "/home/chi";

  # --- ENV CONFIG ---
  envy.repository.path = "/home/chi/.envy";

  # --- GIT CONFIG ---
  envy.git.name = "Kie-Chi";
  envy.git.email = "137579437@qq.com";

  # --- HABITS CONFIG ---
  envy.habits.terminalScratchpad.gesture = "F12";
  envy.habits.globalLauncher.gesture = "Option+Space";

  # --- LINUX CONFIG ---
  envy.linux.desktop = "all";
  envy.linux.option = "desktop";

  # --- MIRRORS CONFIG ---
  envy.mirrors.mode = "china";

  # --- STORAGE CONFIG ---
  envy.storage.mode = "manual";
  envy.storage.maintenance.go-modcache = false;
  envy.storage.archive.repository = "";
  envy.storage.archive.mountSource = "";

  # --- T3CODE CONFIG ---
  envy.t3code.service.host = "::";
  envy.t3code.service.port = 3773;
  envy.t3code.service.lan = true;

  # --- VSCODE CONFIG ---
  envy.vscode.mode = "remote";
  # END ENVY MANAGED CONFIG

  # BEGIN ENVY MANAGED SOFTWARE
  # `envy setup` and `envy software` own only these machine-local selections.

  envy.software.npm.tools.include = builtins.fromJSON "[{\"id\":\"chatgpt\",\"name\":\"chatgpt\",\"ref\":\"npm:chatgpt\",\"version\":\"5.2.5\"}]";
  # END ENVY MANAGED SOFTWARE

  # BEGIN ENVY MANAGED AGENTS
  # envY owns agent selections, endpoint metadata, and credential references here.

  # --- LLM CREDENTIALS ---
  envy.llm.credentials.deepseek.kind = "api-key";
  envy.llm.credentials.deepseek.secretPath = "llm/deepseek/apikey";
  envy.llm.credentials.hbapi.kind = "api-key";
  envy.llm.credentials.hbapi.secretPath = "llm/hbapi/apikey";
  envy.llm.credentials.stepfun.kind = "api-key";
  envy.llm.credentials.nisl.secretPath = "llm/nisl/apikey";
  envy.llm.credentials.stepfun.secretPath = "llm/steps/apikey";
  envy.llm.credentials.xikai.kind = "api-key";
  envy.llm.credentials.xikai.secretPath = "llm/xikai/apikey";

  # --- LLM ENDPOINTS ---
  envy.llm.endpoints.deepseek-openai.baseUrl = "https://api.deepseek.com";
  envy.llm.endpoints.deepseek-openai.protocol = "openai-compatible";
  envy.llm.endpoints.stepfun-anthropic.baseUrl = "https://stepfun.com";
  envy.llm.endpoints.stepfun-anthropic.protocol = "anthropic-compatible";
  envy.llm.endpoints.stepfun-openai.baseUrl = "https://stepfun.com/v1";
  envy.llm.endpoints.stepfun-openai.protocol = "openai-compatible";
  envy.llm.endpoints.sub2api-anthropic.baseUrl = "https://49.233.149.230:3389";
  envy.llm.endpoints.sub2api-anthropic.protocol = "anthropic-compatible";
  envy.llm.endpoints.xikai-openai.baseUrl = "https://api.xikai.site/v1";
  envy.llm.endpoints.xikai-openai.protocol = "openai-compatible";
  envy.llm.endpoints.nisl-openai.baseUrl = "https://cn.api.xikai.site:34443/v1";
  envy.llm.endpoints.nisl-openai.protocol = "openai-compatible";

  # --- AGENT PROFILES ---
  envy.agentProfiles.xikai-magpie.api = "openai-responses";
  envy.agentProfiles.xikai-magpie.contextWindow = 272000;
  envy.agentProfiles.xikai-magpie.credential = "xikai";
  envy.agentProfiles.xikai-magpie.endpoint = "xikai-openai";
  envy.agentProfiles.xikai-magpie.maxTokens = 128000;
  envy.agentProfiles.xikai-magpie.model = "gpt-6.1-sol";

  envy.agentProfiles.hb-sub2api.api = "anthropic-messages";
  envy.agentProfiles.hb-sub2api.credential = "hbapi";
  envy.agentProfiles.hb-sub2api.endpoint = "sub2api-anthropic";
  envy.agentProfiles.hb-sub2api.model = "claude-opus-5";

  envy.agentProfiles.stepfun-openai.api = "openai-completions";
  envy.agentProfiles.stepfun-openai.credential = "stepfun";
  envy.agentProfiles.stepfun-openai.endpoint = "stepfun-openai";
  envy.agentProfiles.stepfun-openai.model = "step-3.7-flash";

  envy.agentProfiles.stepfun-anthropic.api = "anthropic-messages";
  envy.agentProfiles.stepfun-anthropic.credential = "stepfun";
  envy.agentProfiles.stepfun-anthropic.endpoint = "stepfun-anthropic";
  envy.agentProfiles.stepfun-anthropic.model = "step-3.7-flash";

  envy.agentProfiles.deepseek.api = "openai-responses";
  envy.agentProfiles.deepseek.credential = "deepseek";
  envy.agentProfiles.deepseek.endpoint = "deepseek-openai";
  envy.agentProfiles.deepseek.model = "deepseek-flash";

  envy.agentProfiles.nisl.api = "openai-responses";
  envy.agentProfiles.nisl.credential = "nisl";
  envy.agentProfiles.nisl.endpoint = "nisl-openai";
  envy.agentProfiles.nisl.model = "deepseek-v4.1-flash";


  # --- AGENTS ---
  envy.agents.cc.adapter = "claude-code";
  envy.agents.cc.aliases = [ "ccli" ];
  envy.agents.cc.credential = "hbapi";
  envy.agents.cc.endpoint = "sub2api-anthropic";
  envy.agents.cc.model = "opus-5";
  envy.agents.codex.adapter = "codex";
  envy.agents.codex.additionalSettings = builtins.fromJSON "{\"model_auto_compact_token_limit\": 244800, \"model_context_window\": 272000}";
  envy.agents.codex.credential = "xikai";
  envy.agents.codex.endpoint = "xikai-openai";
  envy.agents.codex.model = "gpt-6.1-sol";
  envy.agents.pi.adapter = "pi";
  envy.agents.pi.additionalSettings = builtins.fromJSON "{\"compaction\": {\"keepRecentTokens\": 27200, \"reserveTokens\": 27200}, \"defaultTools\": [\"+codemode\"]}";
  envy.agents.pi.contextWindow = 272000;
  envy.agents.pi.maxTokens = 128000;
  envy.agents.pi.models = [
    { profile = "xikai-magpie";}
    { profile = "xikai-magpie"; model = "gpt-6.2-sol";}
    { profile = "xikai-magpie"; model = "gpt-6.2-astra";}
    { profile = "xikai-magpie"; model = "gpt-6.3-astra";}
    { profile = "xikai-magpie"; model = "gpt-6-astra";}
    { profile = "xikai-magpie"; model = "qoder-cn/mmodel_latest";}
    { profile = "xikai-magpie"; model = "zhipu/glm-5.4";}
    { profile = "nisl";}
    { profile = "deepseek";}
  ];
  envy.agents.pi.moreThinking = true;
  envy.agents.pi.profile = "xikai-magpie";
  # END ENVY MANAGED AGENTS

}
