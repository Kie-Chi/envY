{ pkgs, package }:
let
  inherit (pkgs) lib;
  inherit (pkgs.stdenv.hostPlatform) system;
  patches = (import ../patches.nix).android;
  ageKey = if pkgs.stdenv.hostPlatform.isDarwin
    then "Library/Application Support/sops/age/keys.txt" else ".config/sops/age/keys.txt";
  # Keep SDK evaluation and license checks out of the flake's normal outputs.
  sdkExpression = ''
    import ${./toolchain.nix} { nixpkgs = ${pkgs.path}; system = "${system}"; }
  '';
  build = pkgs.writeShellApplication {
    name = "t3code-android";
    runtimeInputs = with pkgs; [
      coreutils findutils gnugrep gnused gnupatch git jdk17 nodejs_24 pnpm_12 jq openssl
      curl python3 sops
    ];
    text = ''
      # Only the Android app needs these secrets. Decrypt the two fields at runtime.
      signingSecrets=${../../../../../secrets/secrets.yaml}
      signingAgeKey="$HOME/${ageKey}"
      ${builtins.readFile ./signing.sh}
      productionHelper=${./production.py}
      src=${package.unwrapped.src}
      version=${lib.escapeShellArg package.version}
      patches=(${lib.escapeShellArgs (map toStringStore patches)})
      sdkExpression=${lib.escapeShellArg sdkExpression}
      export JAVA_HOME=${pkgs.jdk17.home}
      ${builtins.readFile ./build.sh}
      ${builtins.readFile ./verify.sh}
    '';
  };
  toStringStore = patch: "${patch}";
in
# npm ships native ELF binaries for tsrs, Metro and Gradle's dependencies.
if pkgs.stdenv.hostPlatform.isLinux then pkgs.buildFHSEnv {
  name = "t3code-android";
  targetPkgs = p: [ p.stdenv.cc.cc.lib p.zlib p.nix ];
  runScript = lib.getExe build;
} else build
