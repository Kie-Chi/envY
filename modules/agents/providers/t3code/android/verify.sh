unsigned=app/build/outputs/apk/release/app-release-unsigned.apk
test -s "$unsigned"
"$tools/zipalign" -P 16 4 "$unsigned" "$work/aligned.apk"
if [[ $variant == production ]]; then
  name="T3Code-envY-production-$version-arm64-v8a-v$productionCode.apk"
  production_signing "$tools/apksigner" "$work/aligned.apk" "$work/$name"
else
  name="T3Code-envY-$version-arm64-v8a.apk"
  keys=${XDG_DATA_HOME:-$originalHome/.local/share}/envy/t3code-android
  # Create a private identity once. Never regenerate one half of a lost key pair.
  if [[ ! -e "$keys" ]]; then
    mkdir -p "$(dirname "$keys")"
    staging=$(mktemp -d "$keys.XXXXXXXX")
    trap 'rm -rf -- "$work" "$staging"' EXIT
    openssl rand -hex 32 > "$staging/password"
    keytool -genkeypair -keystore "$staging/release.p12" -storetype PKCS12 \
      -storepass:file "$staging/password" -keyalg RSA -keysize 3072 -validity 10000 \
      -alias "$variant" -dname "CN=envY T3 Code $variant"
    mv -T "$staging" "$keys"
  fi
  if [[ ! -s "$keys/password" || ! -s "$keys/release.p12" ]]; then
    echo "Incomplete signing identity. Restore both files under $keys from backup." >&2
    exit 1
  fi
  "$tools/apksigner" sign --ks "$keys/release.p12" --ks-pass "file:$keys/password" \
    --ks-key-alias "$variant" --out "$work/$name" "$work/aligned.apk"
fi
cd "$work"
"$tools/apksigner" verify --verbose --print-certs "$name"
"$tools/zipalign" -c -P 16 4 "$name"
"$tools/aapt2" dump badging "$name" > manifest-info.txt
grep -Fq "package: name='$package'" manifest-info.txt
grep -Fxq "native-code: 'arm64-v8a'" manifest-info.txt
if grep -q 'application-debuggable' manifest-info.txt; then echo 'Unexpected debug build.' >&2; exit 1; fi
if [[ $variant == production ]]; then
  grep -Fq "package: name='$package' versionCode='$productionCode'" manifest-info.txt
  python3 -I "$productionHelper" "$tools" "$reference" "$work" "$version" "$work/$name"
fi
sha256sum "$name" > "$name.sha256"
mkdir -p "$output"
install -m 600 "$name" "$name.sha256" "$output/"
cd "$output"
sha256sum --check "$name.sha256"
echo "APK: $output/$name"
if "$upload"; then
  HOME="$originalHome" SOPS_AGE_KEY_FILE="$signingAgeKey" python3 -B "$otaDir/client.py" \
    publish-apk "$output/$name" "$tools" "$productionCode" "$releaseNotes"
fi
if [[ $variant == preview ]]; then
  echo "Back up the private signing directory for upgrades: $keys"
fi
