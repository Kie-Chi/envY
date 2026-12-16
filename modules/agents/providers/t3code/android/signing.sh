# Public certificate from the envY Production v2 APK, independent of the upstream signer.
productionSigner=3b5fa720d238280f53af5a77682a1636720d7b732ee6b449dc35ce7efec095ed

# No arguments checks the identity. Reopen and recheck it only when signing, after Gradle exits.
production_signing() (
  umask 077
  export SOPS_AGE_KEY_FILE="$signingAgeKey"
  identity=$(mktemp -d /tmp/envy-t3code.XXXXXXXX) || exit 1
  trap 'rm -rf -- "$identity"' EXIT
  password="$identity/password"
  keystore="$identity/release.p12"
  if [[ ! -s $signingAgeKey ]] ||
     ! sops decrypt --extract '["t3code"]["android"]["production"]["password"]' \
       "$signingSecrets" > "$password" 2>/dev/null ||
     ! sops decrypt --extract '["t3code"]["android"]["production"]["keystore"]' \
       "$signingSecrets" 2>/dev/null | python3 -I -c '
import base64, sys
sys.stdout.buffer.write(base64.b64decode(sys.stdin.buffer.read(), validate=True))
' > "$keystore" 2>/dev/null ||
     [[ ! -s $password || ! -s $keystore ]]; then
    echo 'Cannot decrypt t3code/android/production. Check the envY age identity and both signing secrets.' >&2
    exit 1
  fi

  entry=(-keystore "$keystore" -storetype PKCS12 -storepass:file "$password" -alias production)
  if ! keytool -J-Duser.language=en -J-Duser.country=US -list "${entry[@]}" 2>/dev/null | grep -F 'PrivateKeyEntry' >/dev/null ||
     ! keytool -exportcert "${entry[@]}" 2>/dev/null | sha256sum | grep -Fx "$productionSigner  -" >/dev/null; then
    echo 'Invalid Production signing key, password or certificate. Expected the envY Production signer.' >&2
    exit 1
  fi
  if (( $# )); then
    "$1" sign --ks "$keystore" --ks-pass "file:$password" --ks-key-alias production --out "$3" "$2"
  fi
)
