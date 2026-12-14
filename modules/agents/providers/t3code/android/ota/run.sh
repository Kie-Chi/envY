umask 077
unset SOPS_AGE_KEY SOPS_AGE_KEY_FILE SOPS_AGE_SSH_PRIVATE_KEY_FILE
case "${1:-}" in
  publish)
    shift
    if ! { (( $# == 0 )) || [[ $# == 1 && $1 == --diagnostics ]] || [[ $# == 2 && $1 == --build-number ]]; }; then
      echo 'Usage: t3code-ota publish [--diagnostics | --build-number N]' >&2; exit 2
    fi
    set -- --variant production "$@" ;;
  publish-apk) echo 'Use t3code-android --variant production --publish-apk NOTES.' >&2; exit 2 ;;
  *) export SOPS_AGE_KEY_FILE="$signingAgeKey"; exec python3 -B "$otaDir/client.py" "$@" ;;
esac
