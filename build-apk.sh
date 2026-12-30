#!/usr/bin/env bash
set -e

echo "=== Media-Downloader Android Build Script ==="
cd "$(dirname "$0")"

echo "[1/4] Installing Node dependencies..."
npm install

echo "[2/4] Syncing Capacitor Android assets..."
npx cap sync android

echo "[3/4] Making gradlew executable..."
chmod +x android/gradlew

echo "[4/4] Building Debug APK with Gradle..."
cd android
./gradlew assembleDebug

echo "=== Build Complete! ==="
echo "APK location: Media-Downloader/android/app/build/outputs/apk/debug/app-debug.apk"
