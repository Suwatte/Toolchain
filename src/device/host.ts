import fs from "fs/promises";
import path from "path";
import { runBuildPipeline } from "../pipeline/runBuildPipeline";
import { BuildCommandOptions } from "../pipeline/types";
import { getLocalNetworkAddress } from "../utils/localNetwork";
import { DeviceHello, DeviceLog } from "./protocol";
import { readPairingState, startDeviceServer } from "./server";

export type HostOptions = BuildCommandOptions & {
  port?: string;
  bonjour?: boolean;
  newCode?: boolean;
  forgetDevices?: boolean;
  loopbackOnly?: boolean;
  quiet?: boolean;
  onLog?: (log: DeviceLog) => void;
};

/**
 * Builds the project and runs its one device server, holding
 * `.suwatte/device.lock` so a second server can't take over the test
 * runners' session file.
 */
export async function hostDeviceServer(root: string, options: HostOptions) {
  const port = Number(options.port ?? "8765");
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error("Port must be between 1 and 65535");
  const lock = await acquireLock(root);
  try {
    await runBuildPipeline(options);
    await readPairingState(root, {
      renewCode: options.newCode === true,
      forgetDevices: options.forgetDevices === true,
    });
    const print = options.quiet ? () => undefined : console.log;
    const server = await startDeviceServer({
      root,
      output: path.resolve(root, options.folder ?? "dist"),
      port,
      advertise: options.bonjour !== false,
      loopbackOnly: options.loopbackOnly,
      rebuild: async () => {
        await runBuildPipeline(options);
      },
      onLog:
        options.onLog ??
        ((log) => print(`[${log.level}] [${log.sourceId}] ${log.message}`)),
      onDevice: (hello?: DeviceHello) =>
        print(
          hello
            ? `Connected: ${hello.deviceName} (Suwatte ${hello.appVersion})`
            : "Suwatte disconnected.",
        ),
      onCodeChanged: (code) =>
        print(`Pairing code is now ${formatCode(code)} (a code pairs one device).`),
    });
    return {
      server,
      close: async () => {
        await server.close();
        await lock.release();
      },
      printPairing() {
        const address = options.loopbackOnly
          ? "127.0.0.1"
          : getLocalNetworkAddress();
        console.log("");
        console.log(`  Pairing code  ${formatCode(server.code)}`);
        console.log(
          `  Address       ${address ? `${address}:${server.port}` : `port ${server.port}`}`,
        );
        console.log(`  Certificate   ${server.fingerprint.slice(0, 16)}…`);
        console.log("");
        console.log(
          options.bonjour === false
            ? "In Suwatte, open Settings → Advanced → Developer, type the address above"
            : `In Suwatte, open Settings → Advanced → Developer, choose "${server.serviceName}"`,
        );
        console.log(
          "and enter the code. Paired devices reconnect without it.",
        );
      },
    };
  } catch (error) {
    await lock.release();
    throw error;
  }
}

/** True when another process holds this project's device server. */
export async function deviceServerRunning(root: string) {
  try {
    const pid = Number(
      await fs.readFile(path.join(root, ".suwatte", "device.lock"), "utf8"),
    );
    return Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid && alive(pid);
  } catch {
    return false;
  }
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (failure) {
    return (failure as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function acquireLock(root: string) {
  const directory = path.join(root, ".suwatte");
  await fs.mkdir(directory, { recursive: true });
  const lock = path.join(directory, "device.lock");
  try {
    await fs.writeFile(lock, String(process.pid), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const pid = Number(await fs.readFile(lock, "utf8"));
    if (Number.isSafeInteger(pid) && pid > 0 && alive(pid))
      throw new Error(
        "A development server already runs for this project; stop it first",
      );
    await fs.unlink(lock);
    await fs.writeFile(lock, String(process.pid), { flag: "wx", mode: 0o600 });
  }
  return { release: () => fs.unlink(lock).catch(() => undefined) };
}

export function formatCode(code: string) {
  return `${code.slice(0, 3)} ${code.slice(3)}`;
}
