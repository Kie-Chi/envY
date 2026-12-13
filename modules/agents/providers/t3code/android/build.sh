# The launcher supplies the pinned source, patches, SDK expression and JDK.
umask 077
output="$PWD"
check=false
variant=preview
while (( $# )); do
  case "$1" in
    --output) output=${2:?Expected directory after --output}; shift 2 ;;
    --variant) variant=${2:?Expected preview or production}; shift 2 ;;
    --check) check=true; shift ;;
    -h|--help)
      echo 'Usage: nix run path:.#t3code-android -- [--variant preview|production] [--output DIR] [--check]'
      echo 'Build an arm64 APK. Preview (default) coexists with the official app.'
      echo 'Production requires the envY age key for t3code/android/production in secrets/secrets.yaml.'
      echo 'Production conflicts with the official Android app. Test on a separate device.'
      echo '--check only tests and bundles the frontend without the SDK, Production settings or signing.'
      echo 'After accepting https://developer.android.com/studio/terms set NIXPKGS_ACCEPT_ANDROID_SDK_LICENSE=1.'
      echo 'Optional: T3CODE_ANDROID_GOOGLE_SERVICES_FILE=/absolute/path/google-services.json (Preview FCM).'
      exit 0 ;;
    *) echo "Unexpected argument: $1" >&2; exit 2 ;;
  esac
done
output=$(realpath -m "$output")
services=${T3CODE_ANDROID_GOOGLE_SERVICES_FILE:-}
case "$variant" in
  preview)
    package=com.t3tools.t3code.preview
    scheme=t3code-preview ;;
  production)
    package=com.t3tools.t3code
    productionCode=3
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
cp .env.example .env
pnpm install --frozen-lockfile --prefer-offline --ignore-scripts \
  --filter=@t3tools/monorepo --filter=@t3tools/mobile... --filter=@t3tools/scripts...
pnpm exec effect-tsgo tsrs --noEmit -p apps/mobile/tsconfig.json
cd apps/mobile
if [[ $variant == production ]]; then
  cp "$otaDir/signing.pem" ota-signing.pem
  cp "$otaDir/ca.pem" ota-ca.pem
fi
pnpm exec vp test run --project unit app.config.test.ts src/features/updates/app-updates.test.ts src/features/agent-awareness/remoteRegistration.test.ts \
  src/lib/threadActivity.test.ts src/features/threads/thread-feed-scroll-position.test.ts \
  src/features/threads/pending-thread-feed.test.ts src/features/threads/piMobile.test.ts src/features/threads/use-composer-command-menu.test.ts
pnpm exec vp test run --project unit src/reactCompilerCoverage.test.ts \
  -t 'PiQueue|ThreadComposer|ThreadDetailScreen|ThreadFeed|thread-work-log|GoalTasksSheet|PiContext|use-composer-command-menu'
export NODE_ENV=production
if "$publish"; then
  python3 -I "$productionHelper" export "$cache/reference" "$work" "$version"
  services="$work/google-services.json"
elif [[ $variant == production && $check == false ]]; then
  python3 -I "$productionHelper" "$tools" "$cache/reference" "$work" "$version"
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
