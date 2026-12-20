// oxlint-disable effecttsgo/node-builtin-import -- wallet checksums need a synchronous SHA-256
import * as NodeCrypto from "node:crypto";

import { lintSource } from "@secretlint/core";
import { creator as recommendedRules } from "@secretlint/secretlint-rule-preset-recommend";
import { wordlist } from "@scure/bip39/wordlists/english.js";

export type SecretKind = "api_key" | "private_key" | "wallet" | "credential";

export interface SecretMatch {
  readonly rule: string;
  readonly label: string;
  readonly kind: SecretKind;
  readonly confidence: "high" | "medium";
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

const RULE_PREFIX = "@secretlint/secretlint-rule-";
const LINT_CONFIG = { rules: [{ id: `${RULE_PREFIX}preset-recommend`, rule: recommendedRules }] };
const RULE_KINDS: Readonly<Record<string, SecretKind>> = {
  privatekey: "private_key",
  "database-connection-string": "credential",
  basicauth: "credential",
};

/** `GITHUB_TOKEN` and `PrivateKey` both read as words. */
const ruleLabel = (messageId: string) => {
  const words = messageId
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replaceAll("_", " ")
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** Provider keys, private key blocks and URLs with a password, by formats specific enough to trust. */
async function providerSecrets(text: string): Promise<SecretMatch[]> {
  const result = await lintSource({
    source: { content: text, filePath: "/thread.txt", ext: ".txt", contentType: "text" },
    options: { config: LINT_CONFIG, noPhysicFilePath: true },
  });
  return result.messages.map((message) => {
    const rule = message.ruleId.replace(RULE_PREFIX, "");
    const [start, end] = message.range;
    return {
      rule,
      label: ruleLabel(message.messageId),
      kind: RULE_KINDS[rule] ?? "api_key",
      confidence: "high",
      start,
      end,
      text: text.slice(start, end),
    };
  });
}

function shannonEntropy(text: string) {
  const counts = new Map<string, number>();
  for (const char of text) counts.set(char, (counts.get(char) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values())
    entropy -= (count / text.length) * Math.log2(count / text.length);
  return entropy;
}

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_VALUES = new Map(Array.from(BASE58_ALPHABET, (char, index) => [char, BigInt(index)]));

const sha256 = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest();

function base58checkPayload(text: string): Buffer | null {
  let value = 0n;
  for (const char of text) {
    const digit = BASE58_VALUES.get(char);
    if (digit === undefined) return null;
    value = value * 58n + digit;
  }
  const leadingZeros = text.length - text.replace(/^1+/, "").length;
  const hex = value.toString(16);
  const bytes = Buffer.concat([
    Buffer.alloc(leadingZeros),
    Buffer.from(hex.length % 2 === 0 ? hex : `0${hex}`, "hex"),
  ]);
  if (bytes.length < 5) return null;
  const payload = bytes.subarray(0, -4);
  return sha256(sha256(payload)).subarray(0, 4).equals(bytes.subarray(-4)) ? payload : null;
}

const WALLET_IMPORT_KEY =
  /(?<![1-9A-HJ-NP-Za-km-z])[5KL9c][1-9A-HJ-NP-Za-km-z]{50,51}(?![1-9A-HJ-NP-Za-km-z])/g;
const EXTENDED_PRIVATE_KEY =
  /(?<![1-9A-HJ-NP-Za-km-z])[xyztuv]prv[1-9A-HJ-NP-Za-km-z]{100,110}(?![1-9A-HJ-NP-Za-km-z])/g;

function checksummedKeys(text: string): SecretMatch[] {
  const matches: SecretMatch[] = [];
  const collect = (pattern: RegExp, rule: string, label: string, payloadLengths: number[]) => {
    for (const found of text.matchAll(pattern)) {
      const payload = base58checkPayload(found[0]);
      if (payload === null || !payloadLengths.includes(payload.length)) continue;
      matches.push({
        rule,
        label,
        kind: "wallet",
        confidence: "high",
        start: found.index,
        end: found.index + found[0].length,
        text: found[0],
      });
    }
  };
  collect(WALLET_IMPORT_KEY, "wallet-import-key", "Wallet private key (WIF)", [33, 34]);
  collect(EXTENDED_PRIVATE_KEY, "extended-private-key", "Extended private key", [78]);
  return matches;
}

const WORD_INDEX = new Map(wordlist.map((word, index) => [word, index]));
const SEED_PHRASE_LENGTHS = [24, 21, 18, 15, 12];

/** BIP39: the last bits of a phrase are a SHA-256 checksum of the rest, so prose almost never passes. */
function isSeedPhrase(indices: ReadonlyArray<number>) {
  const bits = indices.map((index) => index.toString(2).padStart(11, "0")).join("");
  const entropyBits = (bits.length * 32) / 33;
  const entropy = Buffer.from(
    Array.from({ length: entropyBits / 8 }, (_, byte) =>
      Number.parseInt(bits.slice(byte * 8, byte * 8 + 8), 2),
    ),
  );
  const checksum = Array.from(sha256(entropy), (byte) => byte.toString(2).padStart(8, "0")).join(
    "",
  );
  return bits.slice(entropyBits) === checksum.slice(0, bits.length - entropyBits);
}

function seedPhrases(text: string): SecretMatch[] {
  const matches: SecretMatch[] = [];
  let run: { index: number; start: number; end: number }[] = [];
  const flush = () => {
    let offset = 0;
    while (run.length - offset >= 12) {
      const size = SEED_PHRASE_LENGTHS.find(
        (length) =>
          length <= run.length - offset &&
          isSeedPhrase(run.slice(offset, offset + length).map((word) => word.index)),
      );
      if (size === undefined) {
        offset += 1;
        continue;
      }
      const start = run[offset]!.start;
      const end = run[offset + size - 1]!.end;
      matches.push({
        rule: "seed-phrase",
        label: "Wallet seed phrase",
        kind: "wallet",
        confidence: "high",
        start,
        end,
        text: text.slice(start, end),
      });
      offset += size;
    }
    run = [];
  };
  for (const found of text.matchAll(/[A-Za-z]+/g)) {
    const index = WORD_INDEX.get(found[0].toLowerCase());
    const previous = run.at(-1);
    if (previous !== undefined && !/^\s+$/.test(text.slice(previous.end, found.index))) flush();
    if (index === undefined) {
      flush();
      continue;
    }
    run.push({ index, start: found.index, end: found.index + found[0].length });
  }
  flush();
  return matches;
}

// A bare 64-digit hex string is usually a hash, so the line has to name it as a key.
const NAMED_HEX_KEY =
  /(?:private[_-]?key|priv[_-]?key|secret[_-]?key|mnemonic|wallet)[^\n]{0,40}?(?<![0-9a-fA-F])((?:0x)?[0-9a-fA-F]{64})(?![0-9a-fA-F])/gi;
// A value led by a UUID is an identifier, such as a page token.
const STARTS_WITH_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const ASSIGNED_CREDENTIAL =
  /(?<![a-z])(?:password|passwd|pwd|secret|token|api[_-]?key)[a-z0-9_-]*["']?\s*[:=]\s*["']?([^\s"'`,;]{8,})/gi;

function namedValues(text: string): SecretMatch[] {
  const matches: SecretMatch[] = [];
  const collect = (
    pattern: RegExp,
    base: Pick<SecretMatch, "rule" | "label" | "kind">,
    accept: (value: string) => boolean,
  ) => {
    for (const found of text.matchAll(pattern)) {
      const value = found[1];
      if (value === undefined || !accept(value)) continue;
      const start = found.index + found[0].lastIndexOf(value);
      matches.push({
        ...base,
        confidence: "medium",
        start,
        end: start + value.length,
        text: value,
      });
    }
  };
  collect(
    NAMED_HEX_KEY,
    { rule: "hex-private-key", label: "Hex private key", kind: "wallet" },
    () => true,
  );
  collect(
    ASSIGNED_CREDENTIAL,
    { rule: "assigned-credential", label: "Assigned password or token", kind: "credential" },
    (value) =>
      /\d/.test(value) &&
      !/[${(<]/.test(value) &&
      value.split("/").length < 3 &&
      !STARTS_WITH_UUID.test(value) &&
      shannonEntropy(value) >= 3.5,
  );
  return matches;
}

/** Secrets in `text`, longest match first where two overlap. */
export async function scanSecrets(text: string): Promise<SecretMatch[]> {
  const candidates: SecretMatch[] = [
    ...(await providerSecrets(text)),
    ...checksummedKeys(text),
    ...seedPhrases(text),
    ...namedValues(text),
  ].toSorted((left, right) => right.end - right.start - (left.end - left.start));
  const kept: SecretMatch[] = [];
  for (const candidate of candidates) {
    if (kept.every((match) => candidate.end <= match.start || candidate.start >= match.end)) {
      kept.push(candidate);
    }
  }
  return kept.toSorted((left, right) => left.start - right.start);
}

/** What a finding may show of a secret: enough to recognize it, never enough to use it. */
export function maskSecret(text: string) {
  // The ends of a key block are its markers, the same for every key.
  if (text.length < 16 || text.startsWith("-----")) return "…";
  return `${text.slice(0, 4)}…${text.slice(-2)}`;
}

export async function redactSecrets(text: string) {
  let redacted = text;
  for (const match of (await scanSecrets(text)).toReversed()) {
    redacted = `${redacted.slice(0, match.start)}[redacted ${match.kind.replace("_", " ")}]${redacted.slice(match.end)}`;
  }
  return redacted;
}
