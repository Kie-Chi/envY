# The launcher supplies the pinned source, patches, SDK expression and JDK.
umask 077
output="$PWD"
check=false
variant=production
diagnostics=false
buildNumber=
buildNumberRequested=false
allowNativeVersionBump=false
currentProductionCode=12
releaseNotes=
upload=false
while (( $# )); do
  case "$1" in
    --output) output=${2:?Expected directory after --output}; shift 2 ;;
    --variant) variant=${2:?Expected preview or production}; shift 2 ;;
    --check) check=true; shift ;;
    --diagnostics) diagnostics=true; shift ;;
    --build-number) buildNumber=${2:?Expected Android version code}; buildNumberRequested=true; shift 2 ;;
    --allow-native-version-bump) allowNativeVersionBump=true; shift ;;
    --publish-apk) upload=true; releaseNotes=${2:?Expected release notes}; shift 2 ;;
    -h|--help)
      echo 'Usage: nix run path:.#t3code-android -- [--variant preview|production] [--output DIR] [--check] [--diagnostics] [--build-number N --allow-native-version-bump] [--publish-apk NOTES]'
      echo "Production v$currentProductionCode is the default. Select Preview explicitly with --variant preview."
      echo '--publish-apk builds, verifies, signs and publishes a new Production build on the NAS.'
      echo '--diagnostics adds local runtime logs and uses a separate native runtime (Production v4).'
      echo '--build-number with --allow-native-version-bump is only for new native Android functionality.'
      echo 'Normal JavaScript, UI and style changes must use the Production OTA command.'
      echo 'Build an arm64 APK. Preview coexists with the official app when explicitly selected.'
      echo 'Production requires the envY age key for t3code/android/production in secrets/secrets.yaml.'
      echo 'Production conflicts with the official Android app. Test on a separate device.'
      echo '--check only tests and bundles the frontend without the SDK, Production settings or signing.'
      echo 'After accepting https://developer.android.com/studio/terms set NIXPKGS_ACCEPT_ANDROID_SDK_LICENSE=1.'
      echo 'Optional: T3CODE_ANDROID_GOOGLE_SERVICES_FILE=/absolute/path/google-services.json (Preview FCM).'
      exit 0 ;;
    *) echo "Unexpected argument: $1" >&2; exit 2 ;;
  esac
done
if "$upload" && { "$publish" || "$check" || [[ $variant != production || -z ${releaseNotes//[[:space:]]/} ]]; }; then
  echo 'APK publication requires Production, release notes and a full build.' >&2; exit 2
fi
if "$upload" && { [[ $buildNumberRequested != true ]] || [[ $allowNativeVersionBump != true ]]; }; then
  echo 'APK publication requires --build-number N and --allow-native-version-bump.' >&2
  exit 2
fi
output=$(realpath -m "$output")
services=${T3CODE_ANDROID_GOOGLE_SERVICES_FILE:-}
case "$variant" in
  preview)
    if [[ -n $buildNumber ]]; then echo 'Build number requires Production.' >&2; exit 2; fi
    if "$allowNativeVersionBump"; then echo 'Native version bump requires Production.' >&2; exit 2; fi
    package=com.t3tools.t3code.preview
    scheme=t3code-preview ;;
  production)
    package=com.t3tools.t3code
    if "$diagnostics"; then
      if [[ $buildNumberRequested == true ]]; then echo 'Select either --diagnostics or --build-number.' >&2; exit 2; fi
      if "$allowNativeVersionBump"; then echo 'Diagnostics cannot be combined with a native version bump.' >&2; exit 2; fi
      buildNumber=4
    fi
    if "$allowNativeVersionBump" && [[ -z $buildNumber ]]; then
      echo '--allow-native-version-bump requires --build-number N.' >&2
      exit 2
    fi
    productionCode=${buildNumber:-$currentProductionCode}
    if [[ ! $productionCode =~ ^[1-9][0-9]{0,9}$ ]] || (( productionCode < 3 || productionCode > 2100000000 )); then
      echo 'Expected build number 3 to 2100000000.' >&2; exit 2
    fi
    if [[ $buildNumberRequested == true && $allowNativeVersionBump == false ]]; then
      echo "--build-number requires --allow-native-version-bump for a new native Android build." >&2
      exit 2
    fi
    if "$allowNativeVersionBump" && (( productionCode <= currentProductionCode )); then
      echo "--allow-native-version-bump requires a versionCode greater than v$currentProductionCode." >&2
      exit 2
    fi
    if (( productionCode >= 4 )); then diagnostics=true; fi
    if "$upload" && (( productionCode < currentProductionCode )); then echo "Publish v$currentProductionCode or later." >&2; exit 2; fi
    scheme=t3code
    if [[ -n "$services" ]]; then
      echo 'Unset T3CODE_ANDROID_GOOGLE_SERVICES_FILE. Production uses the pinned APK.' >&2
      exit 2
    fi
    if ! "$publish"; then
      echo 'Local Production signing conflicts with the official app. Test on a separate device.' >&2
    fi ;;
  *) echo 'Expected --variant preview or production.' >&2; exit 2 ;;
esac
if [[ -n "$services" ]]; then
  services=$(realpath -e "$services")
  if ! jq -e --arg id "$package" '
    def present: type == "string" and length > 0;
    (.project_info.project_number | present) and (.project_info.project_id | present) and
    any(.client[]?; .client_info.android_client_info.package_name == $id and
      (.client_info.mobilesdk_app_id | present) and any(.api_key[]?; .current_key | present))
  ' "$services" >/dev/null 2>&1; then
    echo "Expected a Firebase client configuration for $package." >&2
    exit 1
  fi
  echo 'FCM client configured. Delivery requires the official sender project and device verification.'
elif [[ $variant == preview ]]; then
  echo 'No Preview Firebase configuration. This APK will lack background FCM delivery.' >&2
fi
if ! "$check" && ! "$publish" && [[ ${NIXPKGS_ACCEPT_ANDROID_SDK_LICENSE:-} != 1 ]]; then
  echo 'Review https://developer.android.com/studio/terms before setting NIXPKGS_ACCEPT_ANDROID_SDK_LICENSE=1, or use --check.' >&2
  exit 1
fi
cache=${XDG_CACHE_HOME:-$HOME/.cache}/envy/t3code-android
if [[ $variant == production && $check == false && $publish == false ]]; then
  # Fail before SDK setup and keep the credentials out of the frontend and Gradle builds.
  unset SOPS_AGE_KEY SOPS_AGE_KEY_FILE SOPS_AGE_SSH_PRIVATE_KEY_FILE
  production_signing
fi
mkdir -p "$cache"
cache=$(realpath "$cache")
# Keep a separate verified OTA baseline for each installed Production version.
reference="$cache/reference"
if "$diagnostics"; then
  reference="$reference/diagnostics"
  patches+=("$diagnosticsPatch")
fi
if [[ $variant == production ]] && (( productionCode >= 5 )); then
  reference="$cache/reference/v$productionCode"
  export ENVY_ANDROID_BUILD="$productionCode"
  patches+=("$installerPatch")
fi
work=$(mktemp -d "$cache/build.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
if ! "$check" && ! "$publish"; then
  nix build --impure --out-link "$work/sdk" --expr "$sdkExpression"
  ANDROID_HOME=$(realpath "$work/sdk/libexec/android-sdk")
  export ANDROID_HOME ANDROID_SDK_ROOT="$ANDROID_HOME"
  tools="$ANDROID_HOME/build-tools/37.0.0"
  if ! "$tools/aapt2" version || ! "$ANDROID_HOME/cmake/3.22.1/bin/cmake" --version; then
    echo 'Cannot execute Android host tools. Check their architecture (Rosetta may be required on Apple Silicon).' >&2
    exit 1
  fi
fi
export HOME="$cache/home" GRADLE_USER_HOME="$cache/gradle" ANDROID_USER_HOME="$cache/android"
mkdir -p "$HOME" "$ANDROID_USER_HOME"
export CI=1 EXPO_NO_TELEMETRY=1 EXPO_NO_GIT_STATUS=1 EXPO_OFFLINE=1
export APP_VARIANT="$variant"
unset MOBILE_VERSION_POLICY EXPO_UPDATES_FINGERPRINT_OVERRIDE EXPO_UPDATES_WORKFLOW_OVERRIDE
export pnpm_config_store_dir="$cache/pnpm" pnpm_config_pm_on_fail=ignore
export pnpm_config_verify_deps_before_run=false pnpm_config_package_import_method=clone-or-copy
export pnpm_config_trust_lockfile=true
# Avoid an inherited Firebase path or local Expo public overrides in the bundle.
unset T3CODE_ANDROID_GOOGLE_SERVICES_FILE NODE_ENV
for name in "${!EXPO_PUBLIC_@}" "${!T3CODE_@}" "${!VITE_@}"; do
  unset "$name"
done
cp -R "$src" "$work/source"
cd "$work/source"
chmod -R u+rwX .
for patchFile in "${patches[@]}"; do
  patch -p1 --batch --forward --fuzz=0 --no-backup-if-mismatch < "$patchFile"
done
cp "$progressUI"/{Progress*.ts,Progress*.tsx,useDashboard.ts} apps/mobile/src/
cp "$mapleFont" apps/mobile/assets/fonts/
cp .env.example .env
pnpm install --frozen-lockfile --prefer-offline --ignore-scripts \
  --filter=@t3tools/monorepo --filter=@t3tools/mobile... --filter=@t3tools/scripts...
# Keep the native sources for installed v10 and earlier OTA clients unchanged.
if [[ $variant == preview ]] || (( productionCode >= 11 )); then
  patch -d apps/mobile/node_modules/react-native-screens -p1 --batch --forward \
    --fuzz=0 --no-backup-if-mismatch < "$sheetLifecyclePatch"
fi
# Use the locked Expo CLI's browser verifier without changing installed clients' native fingerprints.
verifier=apps/mobile/src/features/updates/generated
mkdir -p "$verifier"
node - "$verifier" <<'JS'
const path = require('node:path');
const cli = require.resolve('@expo/cli', { paths: [path.dirname(require.resolve('expo/package.json', { paths: ['apps/mobile'] }))] });
const forge = require.resolve('node-forge/dist/forge.min.js', { paths: [path.dirname(cli)] });
require('node:fs').copyFileSync(forge, path.join(process.argv[2], 'forge.js'));
JS
openssl x509 -in "$otaDir/signing.pem" -pubkey -noout | jq -Rs . > "$verifier/public-key.json"
pnpm exec effect-tsgo tsrs --noEmit -p apps/mobile/tsconfig.json
pnpm exec vp test run packages/client-runtime/src/work-log/threadFeed.test.ts packages/client-runtime/src/threadMessageJump.test.ts
cd apps/mobile
if [[ $variant == production ]]; then
  cp "$otaDir/signing.pem" ota-signing.pem
  cp "$otaDir/ca.pem" ota-ca.pem
fi
if "$diagnostics"; then
  pnpm exec vp test run --project unit src/features/diagnostics
  pnpm exec vp test run --project compiler src/reactCompilerCoverage.test.ts -t 'SettingsDiagnosticsRouteScreen|RenderErrorBoundary'
fi
T3_MOBILE_TEST_PLATFORM=android pnpm exec vp test run --project react \
  src/ProjectDashboard.test.tsx src/components/ui/FilePreviewSession.test.tsx src/features/threads/HtmlRenderWebView.test.tsx \
  src/features/threads/NewTaskRouteScreen.test.tsx src/features/threads/NewTaskDraftRouteScreen.test.tsx \
  src/TurnChanges.test.tsx src/features/threads/PiSheet.test.tsx src/components/ui/Sheet.android.test.tsx \
  src/features/threads/ThreadScreenHost.test.tsx src/features/threads/thread-switcher-input.test.tsx \
  src/features/threads/RecentChatRefresh.test.tsx src/features/threads/ConversationNavigator.test.tsx \
  src/lib/filePreview.test.ts src/features/threads/ThreadMarkdownImage.test.tsx
pnpm exec vp test run --project unit src/dependency-graph.test.ts app.config.test.ts src/features/updates/ src/features/agent-awareness/remoteRegistration.test.ts \
  src/features/cloud/CloudAuthProvider.test.ts src/features/home/home-list-filter-menu.test.ts src/state/preferences.test.ts \
  src/features/backup/ src/lib/layout.test.ts src/features/threads/thread-feed-scroll-position.test.ts \
  src/features/review/turnEdits.test.ts src/features/threads/threadQueueControlPresentation.test.ts \
  src/state/queued-run-edit.test.ts src/state/edit-pending-thread-message.test.ts src/state/thread-outbox.test.ts \
  src/lib/nativeMarkdownStream.test.ts src/features/review/reviewModel.test.ts \
  src/lib/markdownDocument.test.ts src/lib/mobileThemeRuntime.test.ts src/lib/storage.test.ts \
  src/features/threads/pending-thread-feed.test.ts src/features/threads/piMobile.test.ts src/features/threads/goalTaskSnapshots.test.ts \
  src/features/threads/use-composer-command-menu.test.ts \
  src/features/threads/thread-visit-history.test.ts src/features/threads/legendListAtEnd.test.ts \
  src/features/threads/conversation-navigation.test.ts \
  src/features/threads/thread-command-output.test.tsx src/features/threads/threadOutboxSummary.test.ts src/features/threads/threadList.test.ts \
  src/features/threads/recent-chat-policy.test.ts src/features/threads/recent-removal.test.ts \
  src/ProjectDashboard.logic.test.ts src/features/sharing/ src/features/threads/incomingShareImport.test.ts src/features/threads/imageCanvas.test.ts \
  src/lib/filePreviewGallery.test.ts src/lib/composerImages.test.ts src/state/use-composer-drafts.test.ts src/state/threadOutboxDelivery.test.ts
pnpm exec vp test run --project compiler src/reactCompilerCoverage.test.ts \
  -t 'ProgressPanel|ProgressClock|ProgressUI|Dashboard|HtmlRenderWebView|ImageEditor|IncomingShare|ShareImages|NewTaskDraftScreen|NewTaskRouteScreen|FilePreviewModal|FilePreviewSession|ReviewSheet|useReviewSections|Sheet.android|ThreadQueueControl|ComposerQueuedEdit|useQueueAttachmentPreview|use-thread-composer-state|ThreadFilesRouteScreen|HomeScreen|ApkUpdateDialog|SettingsAboutRouteScreen|PiSheet|PiQueue|SettingsDragHandle|ComposerSurface|ChatOverview|ConversationNavigator|ThreadOutboxSection|ThreadNavigationSidebar|ThreadHeader|ThreadRouteScreen|floating-working-control|ControlPill|thread-command-output|ThreadComposer|ThreadDetailScreen|ThreadFeed|ThreadMarkdownImage|EnrichedMarkdownText|AppearancePreferencesProvider|TextAppearanceSection|thread-work-log|GoalTasksSheet|PiContext|use-composer-command-menu'
export NODE_ENV=production
if "$publish"; then
  python3 -I "$productionHelper" export "$reference" "$work" "$version"
  services="$work/google-services.json"
elif [[ $variant == production && $check == false ]]; then
  python3 -I "$productionHelper" "$tools" "$reference" "$work" "$version"
  services="$work/google-services.json"
elif [[ -n "$services" ]]; then
  cp "$services" "$work/google-services.json"
fi
if [[ -n "$services" ]]; then
  cp "$work/google-services.json" google-services.json
  export T3CODE_ANDROID_GOOGLE_SERVICES_FILE=./google-services.json
fi
pnpm exec expo prebuild --platform android --no-install
manifest=android/app/src/main/AndroidManifest.xml
grep -Fq 'android:scheme="'"$scheme"'"' "$manifest"
grep -Fq 'android:host="'"$package"'.hosted-callback"' "$manifest"
if [[ $variant == production ]]; then
  grep -Fq 'android:name="expo.modules.updates.ENABLED" android:value="true"' "$manifest"
  grep -Fq 'https://nas.home.xikai.site:9443/manifest' "$manifest"
  grep -Fq 'expo.modules.updates.CODE_SIGNING_CERTIFICATE' "$manifest"
  cmp ota-ca.pem android/app/src/main/res/raw/ota_ca.pem
else
  grep -Fq 'android:name="expo.modules.updates.ENABLED" android:value="false"' "$manifest"
fi
if grep -Fq 'u.expo.dev' "$manifest"; then exit 1; fi
grep -Fq 'android.permission.POST_NOTIFICATIONS' "$manifest"
grep -Fq "applicationId '$package'" android/app/build.gradle
if [[ $variant == production ]]; then
  if (( productionCode >= 5 )); then
    grep -Fq 'android.permission.REQUEST_INSTALL_PACKAGES' "$manifest"
  fi
  grep -Eq "^[[:space:]]*versionCode $productionCode$" android/app/build.gradle
fi
if [[ -n "$services" ]]; then
  test -s android/app/google-services.json
  grep -Fq 'com.google.gms.google-services' android/app/build.gradle
fi
if [[ $variant == production && $check == false ]]; then
  pnpm exec expo-updates runtimeversion:resolve --platform android --workflow managed > "$work/runtime.json"
  runtime=$(jq -er '.runtimeVersion | select(test("^[a-f0-9]{40}$"))' "$work/runtime.json")
  echo "Android runtime: $runtime"
  if "$publish"; then
    if [[ $runtime != "$(<"$work/fingerprint")" ]]; then
      echo 'Native fingerprint changed. Build and install a new Production APK first.' >&2
      exit 1
    fi
    pnpm exec expo config --type public --json > "$work/config.json"
  else
    export EXPO_UPDATES_FINGERPRINT_OVERRIDE="$runtime"
  fi
fi
if "$check" || "$publish"; then
  pnpm exec expo export --platform android --output-dir "$work/export" --max-workers 4
  if "$publish"; then
    HOME="$originalHome" SOPS_AGE_KEY_FILE="$signingAgeKey" python3 -B "$otaDir/client.py" publish "$work"
  fi
  exit 0
fi
cd android
# Keep the debug variant untouched. Sign the unsigned release outside Gradle.
sed -i '/^        release {/,/^        }/s/signingConfig signingConfigs.debug/signingConfig null/' app/build.gradle
grep -Fq 'signingConfig null' app/build.gradle
./gradlew --no-daemon --build-cache --max-workers=4 -PreactNativeArchitectures=arm64-v8a \
  -Pandroid.aapt2FromMavenOverride="$tools/aapt2" :app:assembleRelease
