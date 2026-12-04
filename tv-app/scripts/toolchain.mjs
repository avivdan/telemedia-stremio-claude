// Finds the JDK 17 and Android SDK for a Gradle build (deploy.mjs, release.mjs).
//
// JAVA_HOME / ANDROID_HOME win when they point at a JDK / full SDK.
// Otherwise, in this order:
//   ~/.android-tools/{jdk-17,sdk}            (no Android Studio needed)
//   %LOCALAPPDATA%\Android\{jdk-17,Sdk}       (Android Studio's defaults)

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const isJdk = (p) => !!p && existsSync(join(p, 'bin', process.platform === 'win32' ? 'java.exe' : 'java'));
const isSdk = (p) => !!p && existsSync(join(p, 'platforms'));

const roots = [
  { jdk: join(homedir(), '.android-tools', 'jdk-17'), sdk: join(homedir(), '.android-tools', 'sdk') },
  ...(process.env.LOCALAPPDATA
    ? [{ jdk: join(process.env.LOCALAPPDATA, 'Android', 'jdk-17'), sdk: join(process.env.LOCALAPPDATA, 'Android', 'Sdk') }]
    : []),
];

// Returns env with JAVA_HOME and ANDROID_HOME set; throws if either is missing.
export function withToolchain(env) {
  const out = { ...env };
  if (!isJdk(out.JAVA_HOME)) out.JAVA_HOME = roots.map((r) => r.jdk).find(isJdk) ?? out.JAVA_HOME;
  if (!isSdk(out.ANDROID_HOME)) out.ANDROID_HOME = roots.map((r) => r.sdk).find(isSdk) ?? out.ANDROID_HOME;
  const looked = roots.map((r) => `  ${r.jdk}\n  ${r.sdk}`).join('\n');
  if (!isJdk(out.JAVA_HOME)) throw new Error(`No JDK 17 found. Set JAVA_HOME, or install one here:\n${looked}`);
  if (!isSdk(out.ANDROID_HOME)) throw new Error(`No Android SDK found. Set ANDROID_HOME, or install one here:\n${looked}`);
  return out;
}
