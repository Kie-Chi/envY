{ lib, moreThinking, piPackage }:

# Patch Pi's workspace build, which compiles both the library and the bundled
# CLI. Upstream reads package and lock files from `source` while evaluating,
# so a patched source derivation would force import-from-derivation and make
# machines of the other platform unevaluable. Intercepting the workspace
# mkDerivation keeps `source` a plain path; the install checks below fail the
# build if the patches stop landing after an upstream change.
let
  patches = [
    ../../../../files/agents/patches/pi-retry-patterns.patch
    ../../../../files/agents/patches/pi-before-settle-abort.patch
    ../../../../files/agents/patches/pi-freehand-transcript.patch
  ]
    ++ lib.optional moreThinking ../../../../files/agents/patches/pi-ultra-thinking.patch;
in
(piPackage.override (args: {
  stdenv = args.stdenv // {
    mkDerivation = attrs: args.stdenv.mkDerivation (
      if builtins.isAttrs attrs && (attrs.pname or null) == "pi-workspace-packages"
      then attrs // {
        patches = (attrs.patches or [ ]) ++ patches;
        postPatch = (attrs.postPatch or "") + lib.optionalString moreThinking ''
          node --input-type=module -e '
          import fs from "node:fs";

          const file = "packages/coding-agent/schemas/models.schema.json";
          const schema = JSON.parse(fs.readFileSync(file, "utf8"));
          let changed = 0;

          const visit = value => {
            if (!value || typeof value !== "object") return;
            if (value.properties?.max && !value.properties.ultra) {
              value.properties.ultra = JSON.parse(JSON.stringify(value.properties.max));
              changed++;
            }
            for (const child of Object.values(value)) visit(child);
          };

          visit(schema);
          if (changed !== 3) throw new Error("Expected three thinking-level schema entries");
          fs.writeFileSync(file, JSON.stringify(schema, null, 2) + "\n");
          '
        '';
      }
      else attrs);
  };
})).overrideAttrs (old: {
  postInstallCheck = (old.postInstallCheck or "") + ''
    node ${./tests/pi-sse-crlf.mjs} "$out/lib/pi/node_modules"
    node ${./tests/pi-retry.mjs} "$out/lib/pi/node_modules"
  '' + lib.optionalString moreThinking ''
    node ${./tests/pi-thinking.mjs} "$out/lib/pi/node_modules"
  '';
})
