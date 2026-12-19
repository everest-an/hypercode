declare global {
  const OPENCODE_VERSION: string
  const OPENCODE_CHANNEL: string
}

export const InstallationVersion = typeof OPENCODE_VERSION === "string" ? OPENCODE_VERSION : "local"
export const InstallationChannel = typeof OPENCODE_CHANNEL === "string" ? OPENCODE_CHANNEL : "local"
export const InstallationLocal = InstallationChannel === "local"
// HyperCode's packaged builds stamp a private preview version (0.0.0-prod-YYYYMMDDHHMM) that was never
// published to npm. The config loader normally installs @opencode-ai/plugin at InstallationVersion so local
// plugins can resolve its types; asking npm for that private stamp fails on every config dir on every launch.
export const SkipPluginDependencyInstall =
  !InstallationLocal && InstallationChannel === "prod" && InstallationVersion.startsWith("0.0.0-")
