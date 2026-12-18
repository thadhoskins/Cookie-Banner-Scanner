// Moving the data directory in or out of the cloud hub, whose data lives on an EFS volume that only
// the hub's functions can reach. A bundle is gzipped JSON lines, one file per line:
//   {"p":"runs/<id>.json","b":"<base64>"}
// Screenshots (evidence/) are not in bundles: in the cloud they are S3 objects under evidence/,
// with the same layout, so scripts/cloud-data.ts copies them to and from S3 directly.
import fs from "node:fs";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

/** Never bundled: screenshots (S3), locks, temp files, the cache generation (rebuilt on import). */
export function bundled(rel: string): boolean {
  const p = rel.split(path.sep).join("/");
  if (p.startsWith("evidence/") || p.startsWith("locks/")) return false;
  if (p.endsWith(".tmp") || p === "latest/.generation") return false;
  return true;
}

function* walk(root: string, rel = ""): Generator<string> {
  const here = path.join(root, rel);
  if (!fs.existsSync(here)) return;
  for (const e of fs.readdirSync(here, { withFileTypes: true })) {
    const r = rel ? path.join(rel, e.name) : e.name;
    if (e.isDirectory()) yield* walk(root, r);
    else if (e.isFile()) yield r;
  }
}

export interface BundleSummary { files: number; bytes: number }

export function packData(dataDir: string): { bundle: Buffer; summary: BundleSummary } {
  const lines: string[] = [];
  let bytes = 0;
  for (const rel of walk(dataDir)) {
    if (!bundled(rel)) continue;
    const b = fs.readFileSync(path.join(dataDir, rel));
    bytes += b.length;
    lines.push(JSON.stringify({ p: rel.split(path.sep).join("/"), b: b.toString("base64") }));
  }
  return { bundle: gzipSync(lines.join("\n")), summary: { files: lines.length, bytes } };
}

/** Paths in a bundle must stay inside the data directory. */
function safeRel(p: unknown): string {
  if (typeof p !== "string" || !p || p.includes("\0") || p.includes("\\")) throw new Error(`Bad path in bundle: ${String(p)}`);
  const norm = path.posix.normalize(p);
  if (norm.startsWith("../") || norm === ".." || path.posix.isAbsolute(norm)) throw new Error(`Bad path in bundle: ${p}`);
  return norm;
}

export interface UnpackOptions {
  /** Keep files already in the data directory when the bundle has the same path. Default false: the bundle wins. */
  keepExisting?: boolean;
}

export function unpackData(bundle: Buffer, dataDir: string, opts: UnpackOptions = {}): BundleSummary & { skipped: number; paths: string[] } {
  const text = gunzipSync(bundle).toString("utf8");
  let files = 0, bytes = 0, skipped = 0;
  const paths: string[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const { p, b } = JSON.parse(line);
    const rel = safeRel(p);
    if (!bundled(rel)) { skipped++; continue; }
    const file = path.join(dataDir, ...rel.split("/"));
    if (opts.keepExisting && fs.existsSync(file)) { skipped++; continue; }
    const body = Buffer.from(String(b), "base64");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.import.tmp`;
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, file);
    files++; bytes += body.length; paths.push(rel);
  }
  return { files, bytes, skipped, paths };
}
