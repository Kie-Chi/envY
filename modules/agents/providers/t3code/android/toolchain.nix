# Evaluated only by the explicit APK build. androidenv reads the caller's
# NIXPKGS_ACCEPT_ANDROID_SDK_LICENSE, never a repository-wide acceptance.
{ nixpkgs, system }:
let
  pkgs = import nixpkgs { inherit system; config.allowUnfree = true; };
in
(pkgs.androidenv.composeAndroidPackages {
  platformVersions = [ "37" ];
  # Native libraries use the Android Gradle plugin default alongside the Expo toolchain.
  buildToolsVersions = [ "36.0.0" "37.0.0" ];
  includeNDK = true;
  ndkVersion = "27.1.12297006";
  includeCmake = true;
  cmakeVersions = [ "3.22.1" "3.30.5" ];
  includeEmulator = false;
  includeSystemImages = false;
}).androidsdk
