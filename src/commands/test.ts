import fs from "fs/promises";
import path from "path";
import { runBuildPipeline } from "../pipeline/runBuildPipeline";
import { CatalogManifest } from "../pipeline/types";
import {
  DEVICE_PARALLEL_SOURCES,
  DeviceTestSession,
  MAX_PLANNED_SOURCES,
} from "../device";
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
  summarize,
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
    console.log(
      "\nStopping after the sources running now (Ctrl+C again to quit now)…",
    );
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
    if (selection.length > MAX_PLANNED_SOURCES) {
      console.error(
        `A run tests at most ${MAX_PLANNED_SOURCES} sources; add filters to pick fewer.`,
      );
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
    let lostVerdicts = 0;
    // The app shows what's coming, and knows a run that stops early.
    try {
      await session.plan(selection);
    } catch (error) {
      console.error(
        `Suwatte didn't accept the run: ${error instanceof Error ? error.message : String(error)}`,
      );
      return EXIT.incomplete;
    }
    console.log(
      `Testing ${selection.length} source${selection.length === 1 ? "" : "s"}, up to ${DEVICE_PARALLEL_SOURCES} at once…`,
    );
    const active = session;
    let next = 0;
    let done = 0;
    // Writes are chained so two finishing at once can't interleave a report.
    let writing = Promise.resolve();
    const worker = async () => {
      while (!stopping && !broken && next < selection.length) {
        const index = next++;
        const entry = selection[index];
        const result = await testSource(active, entry, inputs[entry.id]);
        report.results[index] = result;
        done += 1;
        console.log(
          `[${done}/${selection.length}] ${entry.id}  ${line(result)}`,
        );
        for (const warning of result.steps
          .filter((step) => step.warning)
          .slice(0, 5))
          console.log(`    warn  ${warning.name}: ${warning.note ?? ""}`);
        writing = writing.then(async () => {
          file = await writeReport(reportDirectory, report);
        });
        await writing;
        if (result.category === "infrastructure") {
          if (!broken)
            console.error("The device connection broke; stopping the run.");
          broken = true;
          continue;
        }
        const delivered = await deliverVerdict(active, {
          sourceId: entry.id,
          name: entry.name,
          status: result.status === "notRun" ? "skipped" : result.status,
          summary: summarize(result),
        });
        if (!delivered && !lostVerdicts++)
          console.error(
            "Suwatte didn't get a source's result, so its screen is incomplete.",
          );
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(DEVICE_PARALLEL_SOURCES, selection.length) },
        worker,
      ),
    );
    try {
      await session.close({ savedReport: true });
    } catch {
      broken = true;
    }
    session = undefined;
    report.complete = !broken && !stopping && !lostVerdicts;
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
  switch (result.status) {
    case "passed":
      return `ok (${time})  ${summarize(result)}`;
    case "partial":
      return `partly checked (${time})  ${result.note ?? ""}`;
    case "skipped":
      return `skipped  ${result.note ?? ""}`;
    default:
      return `FAIL [${result.category}] at ${result.failedStep}: ${result.error ?? ""} (${time})`;
  }
}

/**
 * Shows a source's result in the app. The app turns it away while a settings
 * sheet is open there, so a busy device gets a while to finish.
 */
async function deliverVerdict(
  session: DeviceTestSession,
  verdict: Parameters<DeviceTestSession["reportResult"]>[0],
) {
  // A steady clock: changing the computer's time doesn't move the minute.
  const deadline = performance.now() + 60_000;
  for (;;) {
    // Each try ends by the deadline, so a quick refusal can be retried all
    // minute and a slow one can't run past it.
    const left = deadline - performance.now();
    if (left < 1000) return false;
    try {
      await session.reportResult(verdict, left);
      return true;
    } catch (error) {
      if ((error as Error).name !== "DeviceBusy") return false;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}
