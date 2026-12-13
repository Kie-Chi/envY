umask 077
unset SOPS_AGE_KEY SOPS_AGE_KEY_FILE SOPS_AGE_SSH_PRIVATE_KEY_FILE
case "${1:-}" in
  publish)
    if (( $# != 1 )); then echo 'Usage: t3code-ota publish' >&2; exit 2; fi
    set -- --variant production ;;
  *) export SOPS_AGE_KEY_FILE="$signingAgeKey"; exec python3 -B "$otaDir/client.py" "$@" ;;
esac
