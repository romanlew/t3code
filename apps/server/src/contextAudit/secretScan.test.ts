// oxlint-disable effecttsgo/node-builtin-import -- builds checksummed wallet keys for the fixtures
import * as NodeCrypto from "node:crypto";

import { assert, describe, it } from "@effect/vitest";

import { maskSecret, redactSecrets, scanSecrets } from "./secretScan.ts";

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const ALNUM = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

// Fixtures are assembled at run time so no key-shaped literal sits in the repository.
const filler = (length: number, alphabet = ALNUM) =>
  Array.from({ length }, (_, index) => alphabet[(index * 37 + 11) % alphabet.length]).join("");

const sha256 = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest();

function base58check(payload: Uint8Array) {
  const bytes = Buffer.concat([payload, sha256(sha256(payload)).subarray(0, 4)]);
  let value = BigInt(`0x${bytes.toString("hex")}`);
  let encoded = "";
  while (value > 0n) {
    encoded = BASE58[Number(value % 58n)] + encoded;
    value /= 58n;
  }
  return "1".repeat(bytes.findIndex((byte) => byte !== 0)) + encoded;
}

const keyBytes = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 7 + 3) % 256));
const wif = base58check(Buffer.concat([Buffer.from([0x80]), keyBytes]));
const extendedPrivateKey = base58check(
  Buffer.concat([Buffer.from("0488ade4", "hex"), Buffer.alloc(41, 5), Buffer.from([0]), keyBytes]),
);
const mnemonic = ["legal", "winner", "thank", "year", "wave", "sausage"]
  .concat(["worth", "useful", "legal", "winner", "thank", "yellow"])
  .join(" ");

// "openssh-key-v1" in base64, the fixed start of every OpenSSH key body.
const OPENSSH_KEY_HEADER = "b3BlbnNzaC1rZXktdjEAAAAA";

const kinds = async (text: string) => (await scanSecrets(text)).map((match) => match.kind);

describe("scanSecrets", () => {
  it("does not take a path or a resource name for an assigned password", async () => {
    assert.deepEqual(
      await kinds(`token: projects/${filler(12, "0123456789")}/secrets/api-key-2`),
      [],
    );
  });

  it("finds provider API keys through the rule library", async () => {
    const [match] = await scanSecrets(`export GH=${filler(36).replace(/^/, "ghp_")}`);
    assert.equal(match?.kind, "api_key");
    assert.equal(match?.confidence, "high");
  });

  it("finds PEM private keys", async () => {
    const pem = `-----BEGIN OPENSSH PRIVATE KEY-----\n${OPENSSH_KEY_HEADER}${filler(200)}\n-----END OPENSSH PRIVATE KEY-----`;
    assert.deepEqual(await kinds(pem), ["private_key"]);
  });

  it("finds database URLs with a password", async () => {
    assert.deepEqual(await kinds(`postgres://admin:${filler(18)}@db.internal.example:5432/app`), [
      "credential",
    ]);
  });

  it("finds wallet import keys and extended private keys by their checksum", async () => {
    assert.deepEqual(await kinds(`key ${wif}`), ["wallet"]);
    assert.deepEqual(await kinds(`root ${extendedPrivateKey} end`), ["wallet"]);
  });

  it("ignores wallet-shaped text whose checksum fails", async () => {
    const broken = wif.slice(0, -1) + (wif.endsWith("2") ? "3" : "2");
    assert.deepEqual(await kinds(`key ${broken}`), []);
  });

  it("finds an unlabelled seed phrase", async () => {
    const [match] = await scanSecrets(`notes\n${mnemonic}\nmore notes`);
    assert.equal(match?.kind, "wallet");
    assert.equal(match?.text, mnemonic);
  });

  it("does not take ordinary prose for a seed phrase", async () => {
    assert.deepEqual(
      await kinds("The legal winner will thank us this year once the wave of useful work lands"),
      [],
    );
  });

  it("finds a hex private key only next to a word that names it", async () => {
    const hex = filler(64, "0123456789abcdef");
    assert.deepEqual(await kinds(`PRIVATE_KEY=0x${hex}`), ["wallet"]);
    assert.deepEqual(await kinds(`sha256 ${hex} src/index.ts`), []);
  });

  it("finds assigned passwords and skips placeholders", async () => {
    assert.deepEqual(await kinds(`password = "${filler(20)}"`), ["credential"]);
    assert.deepEqual(await kinds('password = "changeme"'), []);
    assert.deepEqual(await kinds("password: ${DB_PASSWORD}"), []);
  });

  it("does not take an identifier for an assigned token", async () => {
    assert.deepEqual(await kinds("token=9e8c8e7f-d4d3-49ae-ad2b-060cb0b4adab:page%3A2"), []);
  });

  it("does not report identifiers and hashes", async () => {
    assert.deepEqual(
      await kinds(
        "thread 9e8c8e7f-d4d3-49ae-ad2b-060cb0b4adab at node_modules/.pnpm/foo@1.2.3 commit 3f786850e387550fdab836ed7e6dc881de23001b",
      ),
      [],
    );
  });
});

describe("maskSecret", () => {
  it("keeps only the ends of a long secret", async () => {
    assert.equal(maskSecret("ghp_abcdefghijklmnopqrstuvwxyz"), "ghp_…yz");
  });

  it("shows nothing of a key block", () => {
    assert.equal(maskSecret("-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----"), "…");
  });

  it("hides a short secret entirely", async () => {
    assert.equal(maskSecret("hunter2!"), "…");
  });
});

describe("redactSecrets", () => {
  it("replaces every secret and leaves the rest", async () => {
    const redacted = await redactSecrets(`a ${wif} b ${mnemonic} c`);
    assert.equal(redacted, "a [redacted wallet] b [redacted wallet] c");
  });
});
