#!/bin/bash
# Builds the Android app without Gradle.
# Needs a JDK, npm, curl, python3, zip, patchelf, dpkg-deb, readelf and the Android SDK.
#   ANDROID_HOME=~/Android/Sdk android/build.sh aarch64 [arm] [x86_64]
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(dirname "$here")
work=${WORK:-$here/work}
mkdir -p "$work" && work=$(cd "$work" && pwd)
out=${OUT:-$root/dist}
bt=$(ls -d "$ANDROID_HOME"/build-tools/* | sort -V | tail -1)
jar=$(ls -d "$ANDROID_HOME"/platforms/android-*/android.jar | sort -V | tail -1)
version=$(node -p "require('$root/package.json').version")
IFS=. read -r a b c <<<"$version"
code=$((a * 10000 + b * 100 + c))
key=${ONNIE_KEYSTORE:-$here/onnie.keystore}
pass=${ONNIE_KEYPASS:-onnie-local}
mkdir -p "$work" "$out"
quiet() { grep -v -e '^Picked up' -e '^Note:' -e '^$' || true; }

# Android only accepts an update signed with the same key, so keep this file. It is never committed.
[ -f "$key" ] || keytool -genkeypair -keystore "$key" -storepass "$pass" -alias onnie -keyalg RSA -keysize 3072 -validity 10950 -dname "CN=Onnie" 2>&1 | quiet

app=$(mktemp -d "$work/build.XXXXXX") # a new folder each time, so nothing old gets packed
mkdir -p "$app"/{classes,gen,dex,assets,engine/android}
cp -r "$root/src" "$root/bin" "$root/package.json" "$app/engine/"
cp "$here/start.mjs" "$app/engine/android/"
if [ -d "$root/node_modules/@anthropic-ai" ]; then
  mkdir -p "$app/engine/node_modules"
  (cd "$root/node_modules" && find . \( -name '*.js' -o -name '*.mjs' -o -name package.json \) -print0 | tar cf - --null -T -) | tar xf - -C "$app/engine/node_modules"
fi
(cd "$app/engine" && zip -qr9X ../assets/engine.zip .)
if [ ! -f "$work/npm.zip" ]; then # npm is plain JavaScript, so the published package works as it is
  mkdir -p "$app/npm"
  (cd "$app/npm" && npm pack --silent npm@11 >/dev/null && tar xzf npm-*.tgz && cd package && zip -qr9X "$work/npm.zip" . -x 'docs/*' 'man/*' '*.md')
fi
cp "$work/npm.zip" "$app/assets/"

"$bt/aapt2" compile --dir "$here/res" -o "$app/res.zip"
"$bt/aapt2" link -o "$app/base.apk" -I "$jar" --manifest "$here/AndroidManifest.xml" -A "$app/assets" --java "$app/gen" \
  --min-sdk-version 26 --target-sdk-version 28 --version-code "$code" --version-name "$version" "$app/res.zip"
find "$here/src" "$app/gen" -name '*.java' -print0 | xargs -0 javac -nowarn --release 11 -classpath "$jar" -d "$app/classes" 2>&1 | quiet
find "$app/classes" -name '*.class' -print0 | xargs -0 "$bt/d8" --release --min-api 26 --lib "$jar" --output "$app/dex" 2>&1 | quiet
[ -f "$app/dex/classes.dex" ] || { echo "The Java code did not compile."; exit 1; }

for arch in "$@"; do
  case $arch in
    aarch64) abi=arm64-v8a ;;
    arm) abi=armeabi-v7a ;;
    x86_64) abi=x86_64 ;;
    *) echo "unknown architecture $arch"; exit 2 ;;
  esac
  [ -d "$work/rt/$arch" ] || python3 "$here/fetch-runtime.py" "$arch" "$work/rt/$arch"
  s="$app/$abi"
  mkdir -p "$s/lib/$abi"
  cp "$work/rt/$arch"/*.so "$s/lib/$abi/"
  cp "$app/dex/classes.dex" "$s/"
  cp "$app/base.apk" "$s/a.apk"
  (cd "$s" && zip -qr9X a.apk classes.dex lib)
  "$bt/zipalign" -f 4 "$s/a.apk" "$s/b.apk"
  apk="$out/onnie-$version-$abi.apk"
  "$bt/apksigner" sign --v4-signing-enabled false --ks "$key" --ks-pass "pass:$pass" --out "$apk" "$s/b.apk" 2>&1 | quiet
  "$bt/apksigner" verify "$apk" 2>&1 | quiet
  ls -la "$apk"
done
