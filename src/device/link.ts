import { execFile } from "child_process";
import { promisify } from "util";
import QRCode from "qrcode";

const run = promisify(execFile);

export type PairingLinkInput = {
  host: string;
  port: number;
  secret: string;
  fingerprint: string;
  name: string;
};

/**
 * The link a QR code carries. It names the computer's certificate, so the
 * app trusts only that certificate on its first connection, and a one-time
 * secret worth far more than the 6-digit code.
 */
export function pairingLink(input: PairingLinkInput) {
  const fields: [string, string][] = [
    ["v", "3"],
    ["host", input.host],
    ["port", String(input.port)],
    ["secret", input.secret],
    ["fp", input.fingerprint],
    ["name", input.name.slice(0, 128)],
  ];
  // Percent-encoding throughout: URLSearchParams writes spaces as "+", which
  // iOS reads literally in a custom-scheme link.
  const query = fields
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
    .join("&");
  return `suwatte://developer-pair?${query}`;
}

/**
 * The QR code as terminal text: black on white with the four-module quiet
 * zone scanners expect, two rows per line. Nothing when the terminal is too
 * narrow to draw it without wrapping.
 */
export function terminalQRCode(link: string, columns = process.stdout.columns) {
  const { modules } = QRCode.create(link, { errorCorrectionLevel: "M" });
  const margin = 4;
  const width = modules.size + margin * 2;
  if (columns && width > columns) return undefined;
  const dark = (row: number, column: number) =>
    row >= 0 &&
    column >= 0 &&
    row < modules.size &&
    column < modules.size &&
    Boolean(modules.get(row, column));
  const lines: string[] = [];
  for (let row = -margin; row < modules.size + margin; row += 2) {
    let line = "";
    for (let column = -margin; column < modules.size + margin; column++) {
      const top = dark(row, column);
      const bottom = dark(row + 1, column);
      line += top && bottom ? "█" : top ? "▀" : bottom ? "▄" : " ";
    }
    lines.push(`\x1b[47m\x1b[30m${line}\x1b[0m`);
  }
  return lines.join("\n");
}

type SimctlDevices = {
  devices: Record<string, { udid: string; name: string; state: string }[]>;
};

/**
 * Opens the pairing link in a booted simulator. With several booted, names
 * them so one can be chosen.
 */
export async function openInSimulator(
  link: string,
  udid?: string,
): Promise<string> {
  let target = udid;
  if (!target) {
    let booted: { udid: string; name: string }[];
    try {
      const { stdout } = await run("xcrun", [
        "simctl",
        "list",
        "devices",
        "booted",
        "-j",
      ]);
      booted = Object.values((JSON.parse(stdout) as SimctlDevices).devices)
        .flat()
        .filter((device) => device.state === "Booted");
    } catch {
      throw new Error("Couldn't reach the iOS Simulator; is Xcode installed?");
    }
    if (booted.length === 0) throw new Error("No simulator is booted");
    if (booted.length > 1)
      throw new Error(
        `Several simulators are booted; pass one with --simulator <udid>:\n${booted
          .map((device) => `  ${device.udid}  ${device.name}`)
          .join("\n")}`,
      );
    target = booted[0].udid;
  }
  try {
    // One argument, so the shell never sees the link.
    await run("xcrun", ["simctl", "openurl", target, link]);
  } catch (error) {
    // simctl repeats the link, and its secret, in some errors.
    const detail = (error as { stderr?: string }).stderr
      ?.split(link)
      .join("<pairing link>")
      .trim();
    throw new Error(
      `The simulator couldn't open the pairing link${detail ? `: ${detail}` : ""}. Is Suwatte installed on it?`,
    );
  }
  return target;
}
