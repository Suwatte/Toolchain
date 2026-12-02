import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  X509Certificate,
} from "crypto";
import fs from "fs/promises";
import path from "path";

/**
 * The TLS identity `suwatte dev` presents to the app. It's self-signed: the
 * app pins its SHA-256 fingerprint when it first pairs, and both pairing
 * proofs cover the fingerprint, so a machine in the middle can't swap in its
 * own certificate.
 */
export type DeviceIdentity = {
  key: string;
  cert: string;
  /** Lowercase hex SHA-256 of the certificate's DER bytes. */
  fingerprint: string;
};

export async function readDeviceIdentity(
  root: string,
): Promise<DeviceIdentity> {
  const directory = path.join(root, ".suwatte");
  const keyFile = path.join(directory, "device-key.pem");
  const certFile = path.join(directory, "device-cert.pem");
  await fs.mkdir(directory, { recursive: true });
  let saved: [string, string] | undefined;
  try {
    saved = await Promise.all([
      fs.readFile(keyFile, "utf8"),
      fs.readFile(certFile, "utf8"),
    ]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (saved) {
    const [key, cert] = saved;
    // Replace a certificate that's expired, doesn't match its key, or
    // doesn't parse (an older version sometimes wrote one OpenSSL refuses).
    try {
      const parsed = new X509Certificate(cert);
      if (
        new Date(parsed.validTo).getTime() > Date.now() + 86_400_000 &&
        parsed.checkPrivateKey(createPrivateKey(key))
      )
        return { key, cert, fingerprint: certificateFingerprint(cert) };
    } catch {
      // Made again below.
    }
  }
  const identity = createDeviceIdentity();
  await fs.writeFile(keyFile, identity.key, { mode: 0o600 });
  await fs.writeFile(certFile, identity.cert, { mode: 0o600 });
  return identity;
}

export function certificateFingerprint(pem: string) {
  return createHash("sha256")
    .update(new X509Certificate(pem).raw)
    .digest("hex");
}

/** A P-256 key and a ten-year self-signed certificate for it. */
export function createDeviceIdentity(
  commonName = "Suwatte Developer",
): DeviceIdentity {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spki = createPublicKey(privateKey).export({
    type: "spki",
    format: "der",
  });
  const ecdsaWithSHA256 = sequence(oid("1.2.840.10045.4.3.2"));
  const name = sequence(
    set(sequence(oid("2.5.4.3"), tlv(0x0c, Buffer.from(commonName, "utf8")))),
  );
  const now = new Date();
  const notBefore = new Date(now.getTime() - 86_400_000);
  const notAfter = new Date(now.getTime() + 10 * 365 * 86_400_000);
  const serial = randomBytes(16);
  serial[0] &= 0x7f; // A positive INTEGER.
  const tbs = sequence(
    tlv(0xa0, integer(Buffer.from([2]))), // v3
    integer(serial),
    ecdsaWithSHA256,
    name,
    sequence(generalizedTime(notBefore), generalizedTime(notAfter)),
    name,
    spki,
  );
  const signature = sign("sha256", tbs, {
    key: privateKey,
    dsaEncoding: "der",
  });
  const der = sequence(
    tbs,
    ecdsaWithSHA256,
    tlv(0x03, Buffer.concat([Buffer.from([0]), signature])),
  );
  const cert = pem("CERTIFICATE", der);
  const key = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  return {
    key,
    cert,
    fingerprint: createHash("sha256").update(der).digest("hex"),
  };
}

// Minimal DER encoding: just the shapes a certificate needs.

function tlv(tag: number, value: Buffer) {
  const length = value.length;
  let header: Buffer;
  if (length < 0x80) header = Buffer.from([tag, length]);
  else {
    const bytes: number[] = [];
    for (let rest = length; rest > 0; rest >>= 8) bytes.unshift(rest & 0xff);
    header = Buffer.from([tag, 0x80 | bytes.length, ...bytes]);
  }
  return Buffer.concat([header, value]);
}

function sequence(...items: Buffer[]) {
  return tlv(0x30, Buffer.concat(items));
}

function set(...items: Buffer[]) {
  return tlv(0x31, Buffer.concat(items));
}

/** DER wants the shortest form: no leading zero bytes, except one that
 * keeps a value with its top bit set positive. */
function integer(value: Buffer) {
  let start = 0;
  while (start < value.length - 1 && value[start] === 0) start += 1;
  const bytes = value.subarray(start);
  return tlv(
    0x02,
    bytes[0] & 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes,
  );
}

function oid(dotted: string) {
  const parts = dotted.split(".").map(Number);
  const bytes = [parts[0] * 40 + parts[1]];
  for (const part of parts.slice(2)) {
    const chunk: number[] = [part & 0x7f];
    for (let rest = part >> 7; rest > 0; rest >>= 7)
      chunk.unshift((rest & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return tlv(0x06, Buffer.from(bytes));
}

/** RFC 5280: UTCTime through 2049, GeneralizedTime after. */
function generalizedTime(date: Date) {
  const text = date.toISOString().replace(/[-:T]/g, "").slice(0, 14) + "Z";
  return date.getUTCFullYear() < 2050
    ? tlv(0x17, Buffer.from(text.slice(2), "ascii"))
    : tlv(0x18, Buffer.from(text, "ascii"));
}

function pem(label: string, der: Buffer) {
  const body = der
    .toString("base64")
    .match(/.{1,64}/g)!
    .join("\n");
  return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;
}
