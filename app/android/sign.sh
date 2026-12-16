#!/usr/bin/env bash
# 输入 Tauri ARM64 release APK。只有独立包名的 test 版允许临时签名。
set -euo pipefail
cd "$(dirname "$0")/.."
version=${1:?请提供 APK 版本号}
tools="$ANDROID_HOME/build-tools/37.0.0"
apk=(src-tauri/gen/android/app/build/outputs/apk/*/release/*-release-unsigned.apk)
[[ ${#apk[@]} == 1 && -f "$apk" ]] || { echo "找不到唯一的 release APK"; exit 1; }

package=io.github.miaowfisherspeaker.meownotebook
case "$version" in
  *-test.*) package+=.test ;;
  *-dev.*) package+=.dev ;;
esac
badging=$("$tools/aapt" dump badging "$apk")
[[ $badging == "package: name='$package' "*"versionName='$version' "* ]] || {
  echo "APK 包名或版本不符，预期 $package $version"; exit 1;
}
"$tools/zipalign" -c -P 16 4 "$apk"

umask 077
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# zipalign 只验证 ZIP 内的偏移,还需检查 ARM64 动态库自身的 LOAD 段。
unzip -p "$apk" lib/arm64-v8a/libmeownotebook_lib.so > "$tmp/client.so"
readelf -lW "$tmp/client.so" | awk '$1 == "LOAD" {print $NF}' > "$tmp/alignment"
[[ -s "$tmp/alignment" ]]
while read -r alignment; do
  (( alignment >= 16384 )) || { echo "ARM64 库未按 16 KiB 对齐"; exit 1; }
done < "$tmp/alignment"
if [[ $package == *.test ]]; then
  ANDROID_KEYSTORE_PASSWORD="$(openssl rand -hex 24)"
  export ANDROID_KEYSTORE_PASSWORD
  export ANDROID_KEY_PASSWORD="$ANDROID_KEYSTORE_PASSWORD"
  ANDROID_KEY_ALIAS=test
  keytool -genkeypair -keystore "$tmp/key.p12" -storepass:env ANDROID_KEYSTORE_PASSWORD \
    -alias test -dname "CN=MeowNotebook Test" -keyalg RSA -keysize 3072 -validity 3650
else
  : "${ANDROID_KEY_ALIAS:?缺少签名别名}" "${ANDROID_KEYSTORE_PASSWORD:?缺少密钥库密码}"
  export ANDROID_KEY_PASSWORD="${ANDROID_KEY_PASSWORD:-$ANDROID_KEYSTORE_PASSWORD}"
  printf %s "${ANDROID_KEYSTORE_BASE64:?缺少签名密钥库}" | tr -d '[:space:]' | base64 --decode > "$tmp/key.p12"
fi
out="MeowNotebook_${version}_arm64-v8a.apk"
mkdir -p src-tauri/target/android
"$tools/apksigner" sign --ks "$tmp/key.p12" --ks-key-alias "$ANDROID_KEY_ALIAS" \
  --ks-pass env:ANDROID_KEYSTORE_PASSWORD --key-pass env:ANDROID_KEY_PASSWORD \
  --v4-signing-enabled false --out "$tmp/$out" "$apk"
"$tools/apksigner" verify --verbose "$tmp/$out"
cd src-tauri/target/android
mv "$tmp/$out" .
sha256sum "$out" | tee SHA256SUMS-Android.txt
