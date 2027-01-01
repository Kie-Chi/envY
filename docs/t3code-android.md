# T3 Code Android 构建与 OTA

## 默认构建策略

当前 Production APK 的构建基线是 v12（versionCode 12）。7098 的原生 runtime 已变化，使用 v11 的设备需要先安装 v12 APK，才能接收该版本的 OTA 更新。

普通 Android 构建命令默认使用 Production，不需要传入 --variant production。

```sh
NIXPKGS_ACCEPT_ANDROID_SDK_LICENSE=1 nix run path:.#t3code-android --
```

Preview 只有在明确需要时才使用。

```sh
NIXPKGS_ACCEPT_ANDROID_SDK_LICENSE=1 nix run path:.#t3code-android -- --variant preview
```

## 版本号规则

只包含 JavaScript、TypeScript、样式、页面布局、业务逻辑、Agent patch 或其他可以通过 OTA 下发的改动时，不提升 APK versionCode。此类改动直接发布 Production OTA。

```sh
nix run path:.#t3code-ota -- publish
```

只有新增或修改 Android 原生能力时才提升 versionCode。原生能力包括 Android 原生模块、Kotlin 或 Java 代码、Expo 原生插件、Manifest、权限、原生资源、网络安全配置、安装器能力和会改变 native fingerprint 的配置。

提升版本号时，必须显式指定新的版本号并确认原生变更。以下示例假设下一次原生升级使用 v13。

```sh
NIXPKGS_ACCEPT_ANDROID_SDK_LICENSE=1 nix run path:.#t3code-android -- --build-number 13 --allow-native-version-bump
```

发布 APK 时附带发布说明。

```sh
NIXPKGS_ACCEPT_ANDROID_SDK_LICENSE=1 nix run path:.#t3code-android -- --build-number 13 --allow-native-version-bump --publish-apk "新增 Android 原生能力"
```

--allow-native-version-bump 是人工确认开关。它不会自动判断补丁是否修改了原生代码，使用前应确认改动确实需要新的 APK。

构建新 Production 版本后，需要把构建脚本中的 currentProductionCode 同步到新 versionCode。这样后续 OTA 会继续使用已安装 APK 的版本基线。

## OTA 与 APK 的选择

| 改动类型 | 操作 | 是否提升 versionCode |
| --- | --- | --- |
| 页面、样式、TypeScript、JavaScript、业务逻辑 | nix run path:.#t3code-ota -- publish | 否 |
| Android 原生模块或原生配置 | Production APK 构建并提升 versionCode | 是 |
| 仅需本地预览 | 显式传入 --variant preview | 不影响 Production 版本 |

OTA 发布会复用当前 Production APK 的 runtime 和 versionCode。OTA 入口不接受 --build-number，避免普通前端改动误生成新的 APK 版本。

## 构建前检查

Android SDK license 只通过当前命令确认，不修改仓库配置。

```sh
NIXPKGS_ACCEPT_ANDROID_SDK_LICENSE=1 nix run path:.#t3code-android -- --check
```

--check 会应用完整 Android patch 链，运行 TypeScript 检查、移动端测试、React Compiler 覆盖测试和 Android bundle 导出，不会生成 APK。

完整 APK 构建还会执行签名、runtime fingerprint、OTA 配置、arm64 ABI、zipalign 和 APK signer 校验。
