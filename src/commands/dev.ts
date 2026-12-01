import path from "path";
import fs from "fs/promises";
import { runBuildPipeline } from "../pipeline/runBuildPipeline";
import { BuildCommandOptions } from "../pipeline/types";
import { readPairingCode, startDeviceServer } from "../device/server";
import { getLocalNetworkAddress } from "../utils/localNetwork";

export async function dev(
  options: BuildCommandOptions & {
    port?: string;
    bonjour?: boolean;
    newCode?: boolean;
  },
) {
  const port = Number(options.port ?? "8765");
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("Port must be between 1 and 65535");
  // One server per project: a second would overwrite the test runners' session file.
  const root = process.cwd();
  const lockDirectory = path.join(root, ".suwatte");
  await fs.mkdir(lockDirectory, { recursive: true });
  const lock = path.join(lockDirectory, "device.lock");
  try {
    await fs.writeFile(lock, String(process.pid), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const pid = Number(await fs.readFile(lock, "utf8"));
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch (failure) {
      alive = (failure as NodeJS.ErrnoException).code !== "ESRCH";
    }
    if (alive && Number.isSafeInteger(pid) && pid > 0)
      throw new Error(
        "A development server already runs for this project; stop it first",
      );
    await fs.unlink(lock);
    await fs.writeFile(lock, String(process.pid), { flag: "wx", mode: 0o600 });
  }
  let server: Awaited<ReturnType<typeof startDeviceServer>> | undefined;
  try {
    await runBuildPipeline(options);
    const code = await readPairingCode(root, options.newCode === true);
    server = await startDeviceServer({
      root,
      output: path.resolve(root, options.folder ?? "dist"),
      port,
      code,
      advertise: options.bonjour !== false,
      rebuild: async () => {
        await runBuildPipeline(options);
      },
      onLog: (log) =>
        console.log(`[${log.level}] [${log.sourceId}] ${log.message}`),
      onDevice: (hello) =>
        console.log(
          hello
            ? `Connected: ${hello.deviceName} (Suwatte ${hello.appVersion})`
            : "Suwatte disconnected.",
        ),
    });
    const address = getLocalNetworkAddress();
    console.log("");
    console.log(`  Pairing code  ${formatCode(server.code)}`);
    console.log(
      `  Address       ${address ? `${address}:${server.port}` : `port ${server.port}`}`,
    );
    console.log("");
    console.log(
      `In Suwatte, open Settings → Advanced → Developer, choose "${server.serviceName}"`,
    );
    console.log(
      "and enter the code. Type the address instead if it isn't listed.",
    );
    console.log(
      "Run tests with @suwatte/toolchain/device. Press Ctrl+C to stop.",
    );
    await new Promise<void>((resolve) => {
      const shutdown = () => {
        process.off("SIGINT", shutdown);
        process.off("SIGTERM", shutdown);
        resolve();
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
  } finally {
    await server?.close();
    await fs.unlink(lock).catch(() => undefined);
  }
}

function formatCode(code: string) {
  return `${code.slice(0, 3)} ${code.slice(3)}`;
}
