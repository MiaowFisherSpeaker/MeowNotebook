// gen/ 由锁定版本的 Tauri CLI 创建。只维护 Android 的定制部分,不提交 Gradle 缓存和生成物。
import { copyFileSync, cpSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));
const app = 'src-tauri/gen/android/app';
const main = app + '/src/main';
const java = main + '/java/io/github/miaowfisherspeaker/meownotebook';
for (const file of ['MainActivity.kt', 'NotebookPlugin.kt', 'TunnelService.kt']) {
  copyFileSync('android/' + file, java + '/' + file);
}
copyFileSync('android/AndroidManifest.xml', main + '/AndroidManifest.xml');
copyFileSync('android/network_security_config.xml', main + '/res/xml/network_security_config.xml');
cpSync('src-tauri/gen/mobile-icons/android', main + '/res', { recursive: true });

// Kotlin 与 JNI 的命名空间保持一致。开发版单独安装,版本号跟随 Actions 的运行序号。
const file = app + '/build.gradle.kts';
const src = readFileSync(file, 'utf8');
// android init 会保留已有的 build.gradle.kts。重复初始化也要同步渠道规则。
const anchor = /^( +versionName = tauriProperties.*$)[\s\S]*?(?=\r?\n    \}\r?\n    buildTypes \{)/m;
if (!anchor.test(src)) throw new Error('Android Gradle 模板已变化,请检查版本配置');
const next = src.replace(anchor, `$1
        val channel = versionName!!.substringAfter('-', "").substringBefore('.')
        manifestPlaceholders["appLabel"] = when (channel) {
            "dev" -> "MeowNotebook Dev"
            "test" -> "MeowNotebook Test"
            else -> "MeowNotebook"
        }
        if (channel == "dev" || channel == "test") {
            applicationIdSuffix = "." + channel
            versionCode = versionName!!.substringAfterLast('.').toInt()
        }`);
if (next !== src) writeFileSync(file, next);
