import fs from "fs/promises";
import path from "path";
import { runBuildPipeline } from "../pipeline/runBuildPipeline";
import { BuildCommandOptions } from "../pipeline/types";
import { getLocalNetworkAddress } from "../utils/localNetwork";
import { openInSimulator, pairingLink, terminalQRCode } from "./link";
import { DeviceHello, DeviceLog } from "./protocol";
import { readPairingState, startDeviceServer } from "./server";

export type HostOptions = BuildCommandOptions & {
  port?: string;
  bonjour?: boolean;
  newCode?: boolean;
  forgetDevices?: boolean;
  loopbackOnly?: boolean;
  /** The address the pairing link names, when the detected one is wrong. */
  host?: string;
  /** Open the pairing link in a booted simulator (a UDID picks one). */
  simulator?: string | boolean;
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
  const simulator =
    options.simulator !== undefined && options.simulator !== false;
  // A simulator on this computer reaches it over loopback, and nothing else should.
  if (simulator && options.host !== undefined && options.host !== "127.0.0.1")
    throw new Error("--simulator listens on 127.0.0.1 only; leave out --host");
  const loopbackOnly = options.loopbackOnly || simulator;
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
      loopbackOnly,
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
      onCodeChanged: () => {
        if (options.quiet) return;
        // Each code and QR code pairs one device; show the next ones.
        print("\nThat pairing is used up; here's the next one.");
        void printPairing();
      },
    });
    const address = () =>
      options.host ?? (loopbackOnly ? "127.0.0.1" : getLocalNetworkAddress());
    const link = () => {
      const host = address();
      return host
        ? pairingLink({
            host,
            port: server.port,
            secret: server.linkSecret,
            fingerprint: server.fingerprint,
            name: server.serviceName,
          })
        : undefined;
    };
    async function printPairing({ renew = false } = {}) {
      if (renew) server.renewLink();
      const host = address();
      // A QR code in a log file would keep its secret around; only a terminal gets one.
      const qr =
        link() && process.stdout.isTTY ? terminalQRCode(link()!) : undefined;
      console.log("");
      if (qr) {
        console.log(qr);
        console.log(
          "Scan with the Camera app to pair; it opens Suwatte. The QR code works for 10 minutes.",
        );
      } else if (host && process.stdout.isTTY) {
        console.log("(Widen the terminal to show the QR code.)");
      }
      console.log("");
      // Nor the code: anyone reading the log could pair with it.
      console.log(
        `  Pairing code  ${process.stdout.isTTY ? formatCode(server.code) : "(shown only in a terminal)"}`,
      );
      console.log(
        `  Address       ${host ? `${host}:${server.port}` : `port ${server.port}`}`,
      );
      console.log(`  Certificate   ${server.fingerprint.slice(0, 16)}…`);
      console.log("");
      console.log(
        options.bonjour === false || loopbackOnly
          ? "Or in Suwatte, open Settings → Advanced → Developer, type the address above"
          : `Or in Suwatte, open Settings → Advanced → Developer, choose "${server.serviceName}"`,
      );
      console.log("and enter the code. Paired devices reconnect without it.");
    }
    return {
      server,
      close: async () => {
        await server.close();
        await lock.release();
      },
      printPairing,
      /**
       * Opens the pairing link in the simulator, which pairs or reconnects.
       * Returns the simulator's UDID.
       */
      async openSimulator() {
        if (!simulator) return undefined;
        const target = link();
        if (!target)
          throw new Error("No address for the pairing link; pass --host");
        const udid = await openInSimulator(
          target,
          typeof options.simulator === "string" ? options.simulator : undefined,
        );
        print("Opened the pairing link in the simulator.");
        return udid;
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
    return (
      Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid && alive(pid)
    );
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
