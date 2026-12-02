import { hostDeviceServer, HostOptions } from "../device/host";

export async function dev(options: HostOptions) {
  const host = await hostDeviceServer(process.cwd(), options);
  try {
    host.printPairing();
    console.log(
      "Run tests with `suwatte test --device` or @suwatte/toolchain/device. Press Ctrl+C to stop.",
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
    await host.close();
  }
}
