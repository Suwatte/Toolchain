#!/usr/bin/env node

import { Command } from "commander";
import { build } from "./commands/build";
import { serve } from "./commands/serve";
import { dev } from "./commands/dev";
import { test } from "./commands/test";

const json = require("../package.json");

const program = new Command();

program
  .name("suwatte")
  .description("Build and test Suwatte Source plugin catalogs")
  .version(json.version);

program
  .command("build")
  .alias("b")
  .description("Build the source catalog in the current project")
  .option("-f, --folder <folder>", "Set the output folder")
  .option("--timings", "Print build phase timing diagnostics")
  .action(build);

program
  .command("serve")
  .alias("s")
  .description("Build and serve the source catalog on the local network")
  .option("-p, --port <port>", "Set the server port")
  .option("-f, --folder <folder>", "Set the output folder")
  .option("--timings", "Print build phase timing diagnostics")
  .action(serve);

program
  .command("dev")
  .description("Build and test sources in the Suwatte app on a paired device")
  .option("-p, --port <port>", "Set the device server port (default 8765)")
  .option("-f, --folder <folder>", "Set the output folder")
  .option("--no-bonjour", "Don't announce the server on the local network")
  .option("--new-code", "Replace the project's pairing code")
  .option("--forget-devices", "Make every paired device pair again")
  .option("--host <address>", "The address the pairing QR code names (default: this computer's LAN address)")
  .option("--simulator [udid]", "Pair or reconnect the booted iOS Simulator by opening the pairing link in it")
  .option("--timings", "Print build phase timing diagnostics")
  .action(dev);

program
  .command("test")
  .alias("t")
  .description(
    "Test sources in the Suwatte app. Filters: words or globs match ids and names; lang:, env:, rating:, cap: fields; ! excludes",
  )
  .argument("[filters...]", "Which sources to test (default: all)")
  .option("--device", "Run in the Suwatte app on a paired device")
  .option("--list", "Print the sources the filters pick, then stop")
  .option("--failed", "Only sources that failed or weren't reached in the last run")
  .option("--clean", "Clear test sources' saved settings and stored logins first (site cookies are shared with the app and stay)")
  .option("--takeover", "Replace another runner's active run")
  .option("--timeout <seconds>", "Deadline for each call on the device (default 90)")
  .option("--wait <seconds>", "How long to wait for the device to connect (default 300)")
  .option("--report <folder>", "Where to write run reports (default .suwatte/test-runs)")
  .option("--junit <file>", "Also write a JUnit XML report")
  .option("--loopback", "Listen on 127.0.0.1 only, for a simulator on this computer")
  .option("--simulator [udid]", "Pair or reconnect the booted iOS Simulator by opening the pairing link in it (implies --loopback)")
  .option("--host <address>", "The address the pairing QR code names (default: this computer's LAN address)")
  .option("--verbose", "Print source logs while testing")
  .option("-p, --port <port>", "Device server port when none is running (default 8765)")
  .option("-f, --folder <folder>", "Set the output folder")
  .option("--no-bonjour", "Don't announce the server on the local network")
  .action(test);

program.parseAsync(process.argv).catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  process.exitCode = 1;
});
