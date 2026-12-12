// Preserve test isolation when a subprocess needs an allowlisted environment.
export function isolatedChildEnv(env = {}) {
  const directory = process.env.XDG_CONFIG_HOME;
  if (!directory) throw new Error("Missing isolated test config directory");
  return { NODE_ENV: "test", ...env, HOME: directory, USERPROFILE: directory, XDG_CONFIG_HOME: directory };
}
