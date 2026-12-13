# Exercise the Production signing boundary with a disposable age identity and PKCS12.
set -euo pipefail
umask 077
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
export HOME="$root/home"
mkdir -p "$HOME"
unset SOPS_AGE_KEY SOPS_AGE_KEY_FILE SOPS_AGE_SSH_PRIVATE_KEY_FILE
signingAgeKey="$root/age key"
signingSecrets="$root/fixture.yaml"
# shellcheck source=/dev/null
source "$1"

age-keygen -o "$signingAgeKey" 2>/dev/null
recipient=$(age-keygen -y "$signingAgeKey")
openssl rand -hex 32 > "$root/password"
entry=(-storetype PKCS12 -keystore "$root/test.p12" -storepass:file "$root/password" -alias production)
keytool -genkeypair "${entry[@]}" -keyalg RSA -keysize 2048 -validity 1 -dname CN=Fixture

fixture() {
  printf 't3code:\n  android:\n    production:\n      password: "%s"\n      keystore: "%s"\n' "$1" "$2" |
    sops --encrypt --config /dev/null --age "$recipient" --input-type yaml --output-type yaml /dev/stdin > "$signingSecrets"
}

reject() {
  if production_signing > "$root/log" 2>&1; then
    echo 'Unexpected signing success' >&2
    exit 1
  fi
  grep -Fq "$1" "$root/log"
  if grep -Fqf "$root/password" "$root/log"; then exit 1; fi
}

encoded=$(base64 < "$root/test.p12" | tr -d '\n')
fixture "$(<"$root/password")" "$encoded"
reject 'Invalid Production signing'
productionSigner=$(keytool -exportcert "${entry[@]}" | sha256sum | cut -d' ' -f1)
production_signing

check_signer() {
  [[ $1 == sign && $2 == --ks && $4 == --ks-pass && $6 == --ks-key-alias && $7 == production ]]
  [[ $8 == --out && $9 == signed.apk && ${10} == unsigned.apk ]]
  cmp "$3" "$root/test.p12"
  [[ $(<"${5#file:}") == "$(<"$root/password")" ]]
  dirname "$3" > "$root/signing-path"
}

production_signing check_signer unsigned.apk signed.apk
[[ ! -e $(<"$root/signing-path") ]]

fixture 'wrong-password' "$encoded"
reject 'Invalid Production signing'
fixture '' "$encoded"
reject 'Cannot decrypt'
fixture "$(<"$root/password")" 'bad-base64!'
reject 'Cannot decrypt'
fixture "$(<"$root/password")" "$encoded"
if production_signing false unsigned.apk signed.apk; then exit 1; fi
signingAgeKey="$root/missing"
reject 'Cannot decrypt'
