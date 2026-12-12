import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { globalConfigPath } from "./config.mjs";

export function createFilePassStore(directory = join(dirname(globalConfigPath()), "passes")) {
  const posix = process.platform !== "win32";

  function filePath(key) {
    if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("Invalid boarding pass cache key.");
    return join(directory, `${key}.json`);
  }

  return {
    async clear(key) {
      const target = filePath(key);
      const dir = await lstat(directory).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!dir) return;
      if (!dir.isDirectory()) throw new Error("The boarding pass cache path must be a directory.");
      await rm(target, { force: true });
    },

    async load(key) {
      const dir = await lstat(directory);
      if (!dir.isDirectory() || (posix && (dir.mode & 0o777) !== 0o700)) return null;
      const handle = await open(filePath(key), constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
      try {
        const file = await handle.stat();
        if (!file.isFile() || (posix && (file.mode & 0o777) !== 0o600) || file.size > 20_000) return null;
        return JSON.parse(await handle.readFile("utf8"));
      } finally {
        await handle.close();
      }
    },

    async save(key, entry) {
      const target = filePath(key);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const dir = await lstat(directory);
      if (!dir.isDirectory()) throw new Error("The boarding pass cache path must be a directory.");
      if (posix && (dir.mode & 0o777) !== 0o700) await chmod(directory, 0o700);

      const temporary = `${target}.${randomUUID()}.tmp`;
      const handle = await open(temporary, "wx", 0o600);
      try {
        try {
          if (posix) await handle.chmod(0o600);
          await handle.writeFile(JSON.stringify(entry), "utf8");
        } finally {
          await handle.close();
        }
        await rename(temporary, target);
      } finally {
        await rm(temporary, { force: true });
      }
    },
  };
}
