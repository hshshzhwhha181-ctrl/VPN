#!/usr/bin/env bash
# The version of this build, as lines for $GITHUB_OUTPUT:
#
#   version=1.2.3     a tag build is named by its tag (v1.2.3), any other build
#                     by desktop/package.json
#   code=1002003      the same as a number for Android, which installs an update
#                     only when this number has not become smaller
set -euo pipefail

if [ "${GITHUB_REF_TYPE:-}" = tag ]; then
  version=${GITHUB_REF_NAME#v}
else
  version=$(sed -n 's/^  "version": "\(.*\)",$/\1/p' "$(dirname "$0")/../../desktop/package.json")
fi

if ! [[ $version =~ ^(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})$ ]]; then
  echo "::error::Версия должна выглядеть как 1.2.3, а тег — как v1.2.3 (каждое число не больше 999)." >&2
  exit 1
fi

echo "version=$version"
echo "code=$((BASH_REMATCH[1] * 1000000 + BASH_REMATCH[2] * 1000 + BASH_REMATCH[3]))"
