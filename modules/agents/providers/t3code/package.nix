{ lib, pkgs, package, electron }:

let
  darwinInfo = {
    CFBundleIdentifier = "com.t3tools.t3code";
    CFBundleShortVersionString = lib.head (lib.splitString "-" package.version);
    CFBundleVersion = lib.head (lib.splitString "-" package.version);
    LSApplicationCategoryType = "public.app-category.developer-tools";
    NSAutoFillRequiresTextContentTypeForOneTimeCodeOnMac = true;
    NSLocalNetworkUsageDescription = "T3 Code connects to devices on your local network for remote environments and commands run by terminals and coding agents.";
    NSCalendarsUsageDescription = "Commands you run in T3 Code may need access to your calendars.";
    NSCalendarsFullAccessUsageDescription = "Commands you run in T3 Code may need to read and write your calendar events.";
    NSCalendarsWriteOnlyAccessUsageDescription = "Commands you run in T3 Code may need to add events to your calendars.";
    NSScreenCaptureUsageDescription = "T3 Code captures the active window when you use the window capture shortcut.";
    NSCameraUsageDescription = "T3 Code lets commands run by terminals and coding agents use the camera.";
    NSMicrophoneUsageDescription = "T3 Code lets commands run by terminals and coding agents use the microphone.";
    NSSpeechRecognitionUsageDescription = "T3 Code transcribes your dictation on this Mac when you choose Apple Speech.";
    CFBundleDocumentTypes = [{
      CFBundleTypeName = "Web page";
      CFBundleTypeRole = "Viewer";
      LSHandlerRank = "Alternate";
      LSItemContentTypes = [ "public.html" "public.xhtml" ];
    }];
    CFBundleURLTypes = [
      { CFBundleURLName = "T3 Code"; CFBundleURLSchemes = [ "t3code" "t3code-dev" ]; }
      { CFBundleURLName = "Web site URL"; CFBundleURLSchemes = [ "http" "https" ]; CFBundleTypeRole = "Viewer"; }
    ];
  };
  linuxTsgoPatch = lib.optionalString pkgs.stdenv.hostPlatform.isLinux ''
    for tsrs in node_modules/.pnpm/@effect+tsgo-linux-x64@*/node_modules/@effect/tsgo-linux-x64/artifacts/tsrs/*/tsrs; do
      if [ -x "$tsrs" ]; then
        ${pkgs.patchelf}/bin/patchelf \
          --set-interpreter ${pkgs.glibc}/lib/ld-linux-x86-64.so.2 \
          --set-rpath ${lib.makeLibraryPath [ pkgs.glibc pkgs.stdenv.cc.cc.lib ]} \
          "$tsrs"
        "$tsrs" --version
      fi
    done
  '';
  buildTests = lib.sources.sourceFilesBySuffices ./tests [ ".py" ];
  unwrapped = package.unwrapped.overrideAttrs (old: {
    nativeBuildInputs = (old.nativeBuildInputs or [])
      ++ lib.optionals pkgs.stdenv.hostPlatform.isLinux [ pkgs.patchelf ];
    # Refresh the browser patch context after upstream split the Effect HTTP imports.
    patches = map (patch:
      if baseNameOf (toString patch) == "browser-executable-path.patch"
      then ../../../../files/agents/patches/t3code-browser-executable-path.patch
      else patch
    ) (old.patches or []) ++ (import ./patches.nix).desktop;
    patchFlags = [ "-p1" "--fuzz=0" ];
    preBuild = (old.preBuild or "") + ''
      cp ${../../../../files/agents/t3code}/{Progress*.ts,Progress*.tsx,useDashboard.ts} apps/web/src/
      # npm ships tsrs with an FHS loader path; make it runnable in the Nix sandbox.
      ${linuxTsgoPatch}
      export VITEST_MAX_WORKERS="''${NIX_BUILD_CORES:-1}"
      export GOMAXPROCS="$VITEST_MAX_WORKERS"
      # ChatView relies on compiler memoization for its render-time state guards.
      (
        cd apps/web
        pnpm exec vp test run src/reactCompilerCoverage.test.ts --project unit --reporter=dot \
          -t "ProgressPanel|ProgressClock|ProgressUI|Dashboard|PiContext|HtmlRenderFrame|AssistantSelectionToolbar|MessagesTimeline|TimelineWorkGroupRows|ChatView|ChatComposer|QueueMessageList|QueueMessageControl|ThreadActivityBanners|GoalTaskList|piQueueCommands|useComposerSend|useComposerMenuItems|ComposerBannerStack|ComposerCommandMenu"
      )
      # Queue controls cross the wire and must typecheck on both sides.
      for project in packages/contracts packages/provider-core packages/provider-pi packages/client-runtime apps/server apps/web; do
        pnpm exec effect-tsgo tsrs --noEmit -p "$project/tsconfig.json"
      done
    '';
    postBuild = (old.postBuild or "") + ''
      ${pkgs.python3.interpreter} ${./verify_build.py} apps/server/dist
    '';
    doCheck = true;
    # MCP integration tests initialize repositories in temporary directories.
    nativeCheckInputs = (old.nativeCheckInputs or []) ++ [ pkgs.gitMinimal ];
    checkPhase = ''
      runHook preCheck
      export PYTHONDONTWRITEBYTECODE=1
      T3CODE_VERIFY_BUILD=${./verify_build.py} ${pkgs.python3.interpreter} -m unittest discover -s ${buildTests} -p 'test_*.py'
      (
        cd apps/server
        # Demonstrate the regression against upstream in this isolated build tree.
        cp src/cloud/bootService.ts "$TMPDIR/bootService.patched.ts"
        cp ${package.unwrapped.src}/apps/server/src/cloud/bootService.ts src/cloud/bootService.ts
        redStatus=0
        pnpm exec vp test run --config ../../vite.config.ts src/cloud/bootService.test.ts \
          -t "recognizes darwin Nix generations without pinned runtime state" \
          > "$TMPDIR/nix-service-red.log" 2>&1 || redStatus=$?
        cp "$TMPDIR/bootService.patched.ts" src/cloud/bootService.ts
        if [ "$redStatus" -eq 0 ] || ! grep -q "AssertionError" "$TMPDIR/nix-service-red.log"; then
          cat "$TMPDIR/nix-service-red.log"
          echo "The unpatched Nix service regression did not fail as expected." >&2
          exit 1
        fi
        echo "Unpatched Nix service regression failed as expected."
        pnpm exec vp test run --config ../../vite.config.ts src/usage/UsageLimitSources.test.ts src/persistence/EnvyUpgrade.test.ts src/peer/handoff/HandoffImport.test.ts
        pnpm exec vp test run --config ../../vite.config.ts src/relay/AgentAwarenessRelay.test.ts src/progressExchange.test.ts src/projectDashboard.test.ts src/mcp/toolkits/core.test.ts \
          src/orchestration-v2/WireProjection.test.ts src/assets/AttachmentUpload.test.ts
        pnpm exec vp test run --config ../../vite.config.ts src/orchestration-v2/ProjectionStore.test.ts \
          -t 'counts history inherited by fork shells|SQL shells read a subagent family'
        pnpm exec vp test run --config ../../vite.config.ts src/serverSettings.test.ts \
          -t 'persists and broadcasts progress preferences'
        pnpm exec vp test run --config ../../vite.config.ts src/cli/pair.test.ts \
          -t 'auth pairing create|auth scope options|scripted auth output'
        pnpm exec vp test run --config ../../vite.config.ts src/cloud/bootService.test.ts src/cli/service.test.ts src/cli/update.test.ts src/cloud/selfUpdate.test.ts src/auth/RpcAuthorization.test.ts
      )
      (
        cd packages/contracts
        pnpm exec vp test run --config ../../vite.config.ts src/orchestrationV2ShellWire.test.ts
      )
      (
        cd packages/provider-pi
        pnpm exec vp test run --config ../../vite.config.ts src/server/adapter.test.ts
      )
      (
        cd packages/client-runtime
        pnpm exec vp test run --config ../../vite.config.ts src/state/threads-sync.test.ts -t 'reloads a running side chat'
        pnpm exec vp test run --config ../../vite.config.ts src/work-log/commandLabel.test.ts src/state/commandPermissions.test.ts src/state/threadAlertKinds.test.ts src/state/contextInspector.test.ts src/progress.test.ts src/state/threadShell.test.ts src/state/threadVisits.test.ts src/state/threadHistoryMerge.test.ts
      )
      (
        cd apps/web
        pnpm exec vp test run src/components/chat/GoalTaskList.test.tsx src/components/chat/QueueMessageList.test.tsx src/components/chat/PiContextRow.test.tsx src/components/chat/threadDetailsItems.test.ts \
          src/components/ThreadNotificationCoordinator.logic.test.ts src/components/chat/MessagesTimeline.logic.test.ts src/components/chat/MessagesTimeline.active-tools.test.ts \
          src/components/chat/turnActivity.test.ts src/components/chat/piQueueCommands.test.ts \
          src/components/chat/composerCommandKey.test.ts src/composer-logic.test.ts src/session-logic.test.ts \
          src/composerDraftStore.test.ts src/lib/attachmentUploadQueue.test.ts src/components/chat/composerImagePersistence.test.ts \
          src/ProjectDashboard.logic.test.ts src/ProjectDashboard.test.tsx --project unit
      )
      (
        cd apps/desktop
        # Resolve the Electron import through Nix; the tests supply the app API.
        ELECTRON_OVERRIDE_DIST_PATH=${electron}/bin pnpm exec vp test run --config ../../vite.config.ts src/app/DesktopAppIdentity.test.ts src/app/DesktopEnvironment.test.ts src/settings/DesktopClientSettings.test.ts
      )
      runHook postCheck
    '';
  });
  # Keep the upstream runtime PATH and resource monitor around the native bundle.
  darwinLauncher = pkgs.writeShellScript "t3code-desktop" ''
    if [ -n "''${ENVY_T3_NATIVE_EXECUTABLE:-}" ]; then
      exec "$ENVY_T3_NATIVE_EXECUTABLE" "${unwrapped}/libexec/t3code" "$@"
    fi
    exec ${unwrapped}/bin/t3code-desktop "$@"
  '';
  desktopBase = if pkgs.stdenv.hostPlatform.isDarwin then pkgs.symlinkJoin {
    pname = "t3code-native-launcher";
    inherit (unwrapped) version meta passthru src;
    paths = [ unwrapped ];
    postBuild = ''
      rm "$out/bin/t3code-desktop"
      ln -s ${darwinLauncher} "$out/bin/t3code-desktop"
    '';
  } else unwrapped;
  wrapped = package.override { t3code-unwrapped = desktopBase; };
in
wrapped.overrideAttrs (old: {
  nativeBuildInputs = (old.nativeBuildInputs or [])
    ++ lib.optionals pkgs.stdenv.hostPlatform.isDarwin [ pkgs.rcodesign ];
  # symlinkJoin embeds postBuild in buildCommand before overrideAttrs runs.
  buildCommand = old.buildCommand + ''
    wrapProgram "$out/bin/t3" --set T3CODE_NIX_PACKAGE "$out"
    wrapProgram "$out/bin/t3code-desktop" --unset ELECTRON_RUN_AS_NODE --set T3CODE_DISABLE_AUTO_UPDATE 1 --set ELECTRON_FORCE_IS_PACKAGED true
    if [ -d "$out/share/applications" ]; then
      for desktop in "$out"/share/applications/*.desktop; do
        cp -L "$desktop" "$desktop.copy"
        mv -f "$desktop.copy" "$desktop"
        sed -i 's/^Name=.*/Name=T3 Code/' "$desktop"
      done
    fi
  '' + lib.optionalString pkgs.stdenv.hostPlatform.isDarwin ''
    rm -rf "$out/Applications"
    mkdir -p "$out/Applications"
    app="$out/Applications/T3 Code.app"
    icons=("${unwrapped}"/Applications/*.app/Contents/Resources/t3code.icns)
    ${pkgs.python3.interpreter} ${./bundle.py} "${electron}/Applications/Electron.app" "$app" ${pkgs.writeText "t3code-darwin-info.json" (builtins.toJSON darwinInfo)} "''${icons[0]}"
    native="$app/Contents/MacOS/T3 Code"
    wrapProgram "$out/bin/t3code-desktop" --set ENVY_T3_NATIVE_EXECUTABLE "$native" --set T3CODE_DESKTOP_RESOURCES_PATH "${unwrapped}/libexec/t3code/apps/desktop/prod-resources"
    makeWrapper "$out/bin/t3code-desktop" "$app/Contents/MacOS/T3 Code Launcher"
    rcodesign sign --binary-identifier com.t3tools.t3code "$native"
    rcodesign sign "$app"
  '';
})
