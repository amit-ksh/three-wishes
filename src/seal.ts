// What is kept where others could read it, in a visitor's cookie or in the database, is encrypted with the server's secret.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

export function createSeal(secret: string) {
  const key = createHash("sha256").update(`cookies:${secret}`).digest();
  return {
    seal(value: unknown): string {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const sealed = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString("base64url");
    },
    unseal<T>(text: string | undefined): T | undefined {
      if (!text) return;
      try {
        const all = Buffer.from(text, "base64url");
        const decipher = createDecipheriv("aes-256-gcm", key, all.subarray(0, 12)).setAuthTag(all.subarray(12, 28));
        return JSON.parse(Buffer.concat([decipher.update(all.subarray(28)), decipher.final()]).toString("utf8"));
      } catch {
        return;
      }
    },
  };
}
export type Seal = ReturnType<typeof createSeal>;
