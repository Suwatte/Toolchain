import fs from "fs/promises";
import path from "path";
import { runBuildPipeline } from "../pipeline/runBuildPipeline";
import { CatalogManifest } from "../pipeline/types";
import { DeviceTestSession } from "../device";
import { FilterError, selectSources } from "../device/filter";
import {
  deviceServerRunning,
  hostDeviceServer,
  HostOptions,
} from "../device/host";
import { DeviceTestError, type DeviceHello } from "../device/protocol";
import {
  DeviceTestReport,
  newReport,
  readLatestReport,
  readTestInputs,
  rerunIds,
  SourceTestResult,
  testSource,
  toJUnit,
  writeReport,
} from "../device/runner";

export type TestCommandOptions = HostOptions & {
  device?: boolean;
  list?: boolean;
  failed?: boolean;
  clean?: boolean;
  takeover?: boolean;
  timeout?: string;
  wait?: string;
  report?: string;
  junit?: string;
  loopback?: boolean;
  verbose?: boolean;
};

/** Exit codes: what a CI job needs to tell apart. */
export const EXIT = {
  passed: 0,
  failed: 1,
  usage: 2,
  /** The run couldn't finish: no device, a lost connection, a failed build. */
  incomplete: 3,
} as const;

export async function test(filters: string[], options: TestCommandOptions) {
  try {
    process.exitCode = await runTests(filters, options);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode =
      error instanceof FilterError ? EXIT.usage : EXIT.incomplete;
  }
}

async function runTests(filters: string[], options: TestCommandOptions) {
  if (!options.device) {
    console.error(
      "`suwatte test` runs sources in the Suwatte app; pass --device.",
    );
    return EXIT.usage;
  }
  const root = process.cwd();
  const reportDirectory = path.resolve(
    root,
    options.report ?? path.join(".suwatte", "test-runs"),
  );
  const timeoutMs = seconds(options.timeout, 90) * 1000;
  let inputs: Awaited<ReturnType<typeof readTestInputs>>;
  try {
    inputs = await readTestInputs(root);
  } catch (error) {
    console.error((error as Error).message);
    return EXIT.usage;
  }
  let rerun: Set<string> | undefined;
  if (options.failed) {
    const previous = await readLatestReport(reportDirectory);
    if (!previous) {
      console.error("No earlier run to repeat; run without --failed first.");
      return EXIT.usage;
    }
    rerun = rerunIds(previous);
    if (!rerun.size) {
      console.log("Nothing failed or went untested in the last run.");
      return EXIT.passed;
    }
  }

  if (options.list) {
    await runBuildPipeline(options);
    const manifest = JSON.parse(
      await fs.readFile(
        path.resolve(root, options.folder ?? "dist", "sources.json"),
        "utf8",
      ),
    ) as CatalogManifest;
    try {
      const picked = pick(manifest.sources, filters, rerun);
      for (const entry of picked)
        console.log(
          `${entry.id.padEnd(40)} ${entry.name}  [${(entry.languages ?? []).join(",")}, ${entry.environment}]`,
        );
      console.log(`${picked.length} source${picked.length === 1 ? "" : "s"}`);
      return EXIT.passed;
    } catch (error) {
      console.error((error as Error).message);
      return EXIT.usage;
    }
  }

  // Use the project's running `suwatte dev`, or host one for this run.
  let hosted: Awaited<ReturnType<typeof hostDeviceServer>> | undefined;
  let session: DeviceTestSession | undefined;
  let simulatorId: string | undefined;
  let stopping = false;
  const interrupt = () => {
    if (stopping) process.exit(EXIT.incomplete);
    stopping = true;
    console.log("\nStopping after this source (Ctrl+C again to quit now)…");
  };
  process.on("SIGINT", interrupt);
  try {
    if (await deviceServerRunning(root)) {
      // Its connected device may not be the simulator asked for.
      if (options.simulator !== undefined) {
        console.error(
          "`suwatte dev` already hosts the device server; stop it, or start it with --simulator instead.",
        );
        return EXIT.usage;
      }
    } else {
      hosted = await hostDeviceServer(root, {
        ...options,
        loopbackOnly: options.loopback,
        onLog: options.verbose ? undefined : () => undefined,
      });
      // A simulator run always opens the link: the device already connected
      // may be another simulator.
      if (!hosted.server.device || options.simulator !== undefined) {
        await hosted.printPairing();
        try {
          simulatorId = await hosted.openSimulator();
        } catch (error) {
          console.error(error instanceof Error ? error.message : String(error));
          return EXIT.incomplete;
        }
        const waitSeconds = seconds(options.wait, 300);
        console.log(`Waiting up to ${waitSeconds}s for Suwatte to connect…`);
        const deadline = Date.now() + waitSeconds * 1000;
        const ready = () => {
          const device = hosted!.server.device;
          return (
            device &&
            (!simulatorId ||
              device.simulatorId?.toUpperCase() === simulatorId.toUpperCase())
          );
        };
        while (!ready() && Date.now() < deadline && !stopping)
          await new Promise((resolve) => setTimeout(resolve, 500));
        // A getter that the wait above changes, though TypeScript can't tell.
        const connected = hosted.server.device as DeviceHello | undefined;
        if (!connected) {
          console.error("No device connected.");
          return EXIT.incomplete;
        }
        if (!ready()) {
          console.error(
            `${connected.deviceName} connected instead of simulator ${simulatorId}; close Suwatte there and run again.`,
          );
          return EXIT.incomplete;
        }
      }
    }
    try {
      session = await DeviceTestSession.connect({
        root,
        timeoutMs,
        rebuild: !hosted,
        clean: options.clean,
        takeover: options.takeover,
        // The server checks it again just before the run starts.
        simulatorId,
      });
    } catch (error) {
      console.error(`Can't start the run: ${(error as Error).message}`);
      if ((error as DeviceTestError).name === "RunInProgress")
        console.error("Pass --takeover to replace the other run.");
      return EXIT.incomplete;
    }

    let selection;
    try {
      selection = pick(session.catalog, filters, rerun);
    } catch (error) {
      console.error((error as Error).message);
      return EXIT.usage;
    }
    if (!selection.length) {
      console.error(
        rerun
          ? "None of the last run's failures match these filters."
          : "No source matches every filter.",
      );
      return EXIT.usage;
    }

    const report: DeviceTestReport = newReport(filters);
    const status = await DeviceTestSession.status(root).catch(() => undefined);
    if (status?.device) report.device = status.device;
    report.results = selection.map((entry): SourceTestResult => ({
      id: entry.id,
      name: entry.name,
      hash: entry.hash,
      status: "notRun",
      ms: 0,
      steps: [],
    }));
    let file = await writeReport(reportDirectory, report);
    let broken = false;
    for (const [index, entry] of selection.entries()) {
      if (stopping) break;
      process.stdout.write(`[${index + 1}/${selection.length}] ${entry.id} … `);
      const result = await testSource(session, entry, inputs[entry.id]);
      report.results[index] = result;
      file = await writeReport(reportDirectory, report);
      console.log(line(result));
      if (result.category === "infrastructure") {
        broken = true;
        console.error("The device connection broke; stopping the run.");
        break;
      }
    }
    try {
      await session.close();
    } catch {
      broken = true;
    }
    session = undefined;
    report.complete = !broken && !stopping;
    report.finishedAt = new Date().toISOString();
    file = await writeReport(reportDirectory, report);
    if (options.junit)
      await fs.writeFile(path.resolve(root, options.junit), toJUnit(report));

    const count = (kind: SourceTestResult["status"]) =>
      report.results.filter((item) => item.status === kind).length;
    const failed = count("failed");
    console.log(
      `\n${count("passed")} passed, ${count("partial")} partly checked, ${failed} failed, ` +
        `${count("skipped")} skipped, ${count("notRun")} not run.`,
    );
    console.log(`Report: ${path.relative(root, file)}`);
    if (!report.complete) return EXIT.incomplete;
    return failed ? EXIT.failed : EXIT.passed;
  } finally {
    process.off("SIGINT", interrupt);
    await session?.close().catch(() => undefined);
    await hosted?.close();
  }
}

function pick<T extends { id: string; name: string; path: string }>(
  catalog: T[],
  filters: string[],
  rerun?: Set<string>,
) {
  const picked = selectSources(catalog, filters);
  return rerun ? picked.filter((entry) => rerun.has(entry.id)) : picked;
}

function seconds(value: string | undefined, fallback: number) {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0)
    throw new FilterError(`Expected a number of seconds, got "${value}"`);
  return parsed;
}

function line(result: SourceTestResult) {
  const time = `${(result.ms / 1000).toFixed(1)}s`;
  const notes = result.steps
    .filter((step) => step.ok && step.note)
    .map((step) => step.note)
    .join(", ");
  switch (result.status) {
    case "passed":
      return `ok (${time})${notes ? `  ${notes}` : ""}${result.note ? `  [${result.note}]` : ""}`;
    case "partial":
      return `partly checked (${time})  ${result.note ?? ""}`;
    case "skipped":
      return `skipped  ${result.note ?? ""}`;
    default:
      return `FAIL [${result.category}] at ${result.failedStep}: ${result.error ?? ""} (${time})`;
  }
}
