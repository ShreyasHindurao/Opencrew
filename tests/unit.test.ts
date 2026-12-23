import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PathError, resolveInsideRoot } from "../server/tools.ts";
import { UploadError, validateAndSniff, MAX_UPLOAD_BYTES } from "../server/attachments.ts";
import { redactSecrets } from "../server/redact.ts";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("fake-body")]);

describe("path guard", () => {
  const root = mkdtempSync(join(tmpdir(), "opencrew-root-"));
  writeFileSync(join(root, "notes.md"), "hello");
  writeFileSync(join(root, "..", "outside-secret.txt"), "nope");

  it("allows a path inside the root", () => {
    expect(resolveInsideRoot(root, "notes.md")).toBe(join(root, "notes.md"));
  });

  it("rejects traversal", () => {
    expect(() => resolveInsideRoot(root, "../outside-secret.txt")).toThrow(PathError);
    expect(() => resolveInsideRoot(root, "a/../../outside-secret.txt")).toThrow(PathError);
  });

  it("rejects absolute paths", () => {
    expect(() => resolveInsideRoot(root, "/etc/passwd")).toThrow(PathError);
  });

  it("rejects null bytes", () => {
    expect(() => resolveInsideRoot(root, "notes.md\u0000.txt")).toThrow(PathError);
  });

  it("rejects a symlink escape when the platform supports symlinks", () => {
    try {
      symlinkSync(join(root, "..", "outside-secret.txt"), join(root, "link.txt"));
    } catch {
      return; // Windows without symlink privilege
    }
    expect(() => resolveInsideRoot(root, "link.txt")).toThrow(PathError);
  });

  it("cleans up", () => {
    try {
      rmSync(join(root, "..", "outside-secret.txt"), { force: true });
    } catch {
      // ignore
    }
    rmSync(root, { recursive: true, force: true });
  });
});

describe("upload validation", () => {
  it("accepts a real PNG signature", () => {
    expect(validateAndSniff("image.png", PNG)).toEqual({ mime: "image/png", ext: "png" });
  });

  it("rejects HTML and SVG files", () => {
    expect(() => validateAndSniff("page.html", Buffer.from("<script>alert(1)</script>"))).toThrow(UploadError);
    expect(() => validateAndSniff("icon.svg", Buffer.from("<svg></svg>"))).toThrow(UploadError);
  });

  it("rejects content that does not match the extension", () => {
    expect(() => validateAndSniff("fake.png", Buffer.from("not a png"))).toThrow(UploadError);
  });

  it("accepts plain text and markdown", () => {
    expect(validateAndSniff("notes.txt", Buffer.from("hello")).mime).toBe("text/plain");
    expect(validateAndSniff("readme.md", Buffer.from("# Title")).mime).toBe("text/markdown");
  });

  it("rejects empty and oversized files", () => {
    expect(() => validateAndSniff("empty.txt", Buffer.alloc(0))).toThrow(UploadError);
    const big = Buffer.alloc(MAX_UPLOAD_BYTES + 1, 0x61);
    expect(() => validateAndSniff("big.txt", big)).toThrow(UploadError);
  });

  it("rejects unknown types", () => {
    expect(() => validateAndSniff("run.exe", Buffer.from("MZ"))).toThrow(UploadError);
    expect(() => validateAndSniff("weird.bin", Buffer.from("abc"))).toThrow(UploadError);
  });
});

describe("secret redaction", () => {
  it("redacts common secret shapes", () => {
    const text = "key sk-abcdefghijklmnopqrstuvwxyz and Bearer abcdefghijklmnop and password=hunter22";
    const out = redactSecrets(text);
    expect(out).not.toContain("sk-abcdefghijklmnopqrstuvwxyz");
    expect(out).not.toContain("abcdefghijklmnop");
    expect(out).not.toContain("hunter22");
    expect(out).toContain("[redacted]");
  });

  it("leaves normal text unchanged", () => {
    expect(redactSecrets("Hello world, this is normal text.")).toBe("Hello world, this is normal text.");
  });
});
