import { hostDeviceServer, HostOptions } from "../device/host";

export async function dev(options: HostOptions) {
  const host = await hostDeviceServer(process.cwd(), options);
  try {
    await host.printPairing();
    await host.openSimulator().catch((error: unknown) =>
      console.error(error instanceof Error ? error.message : String(error)),
    );
    // A QR code lapses after 10 minutes; Enter shows a new one.
    const renew = () => void host.printPairing({ renew: true });
    if (process.stdin.isTTY) {
      console.log("Press Enter for a new QR code.");
      process.stdin.on("data", renew);
    }
    console.log(
      "Run tests with `suwatte test --device` or @suwatte/toolchain/device. Press Ctrl+C to stop.",
    );
    await new Promise<void>((resolve) => {
      const shutdown = () => {
        process.stdin.off("data", renew);
        process.stdin.pause();
        process.off("SIGINT", shutdown);
        process.off("SIGTERM", shutdown);
        resolve();
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
  } finally {
    await host.close();
  }
}
