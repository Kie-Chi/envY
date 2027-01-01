{ pkgs, package, ota ? false }:
let
  inherit (pkgs) lib;
  inherit (pkgs.stdenv.hostPlatform) system;
  patches = (import ../patches.nix).android;
  # Match the workspace engines and lockfile used by the pinned desktop build.
  workspaceTool = name: lib.findSingle (input: (input.pname or null) == name)
    (throw "Missing T3 Code ${name} input") (throw "Ambiguous T3 Code ${name} input")
    package.unwrapped.nativeBuildInputs;
  ageKey = if pkgs.stdenv.hostPlatform.isDarwin
    then "Library/Application Support/sops/age/keys.txt" else ".config/sops/age/keys.txt";
  # Keep SDK evaluation and license checks out of the flake's normal outputs.
  sdkExpression = ''
    import ${./toolchain.nix} { nixpkgs = ${pkgs.path}; system = "${system}"; }
  '';
  name = if ota then "t3code-ota" else "t3code-android";
  build = pkgs.writeShellApplication {
    inherit name;
    runtimeInputs = with pkgs; [
      coreutils findutils diffutils gnugrep gnused gnupatch git jdk17 (workspaceTool "nodejs") (workspaceTool "pnpm") jq openssl
      curl python3 sops openssh rsync
    ];
    text = ''
      otaDir=${./ota}
      publish=${lib.boolToString ota}
      originalHome=$HOME
      signingAgeKey="$HOME/${ageKey}"
      ${if ota then builtins.readFile ./ota/run.sh else ''
        signingSecrets=${../../../../../secrets/secrets.yaml}
        ${builtins.readFile ./signing.sh}
      ''}
      mapleFont=${pkgs.maple-mono.NF-CN}/share/fonts/truetype/MapleMono-NF-CN-Regular.ttf
      diagnosticsPatch=${../../../../../files/agents/patches/t3code-mobile-diagnostics.patch}
      installerPatch=${../../../../../files/agents/patches/t3code-mobile-apk-installer.patch}
      sheetLifecyclePatch=${../../../../../files/agents/patches/t3code-android-sheet-lifecycle.patch}
      productionHelper=${./production.py}
      progressUI=${../../../../../files/agents/t3code}
      src=${package.unwrapped.src}
      version=${lib.escapeShellArg package.version}
      patches=(${lib.escapeShellArgs (map toStringStore patches)})
      sdkExpression=${lib.escapeShellArg sdkExpression}
      export JAVA_HOME=${pkgs.jdk17.home}
      ${builtins.readFile ./build.sh}
      ${lib.optionalString (!ota) (builtins.readFile ./verify.sh)}
    '';
  };
  toStringStore = patch: "${patch}";
in
# npm ships native ELF binaries for tsrs, Metro and Gradle's dependencies.
if pkgs.stdenv.hostPlatform.isLinux then pkgs.buildFHSEnv {
  inherit name;
  targetPkgs = p: [ p.stdenv.cc.cc.lib p.zlib p.nix ];
  runScript = lib.getExe build;
} else build
