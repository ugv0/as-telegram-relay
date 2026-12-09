// scripts/vault.mjs - AES-256-GCM Encrypted Secrets & Session Vault
import crypto from "crypto";
import fs from "fs";
import path from "path";

const VAULT_PATH = path.resolve("vault/secrets.enc");

function deriveKey(masterKey) {
  return crypto.createHash("sha256").update(String(masterKey)).digest();
}

export function encryptVaultObject(obj, masterKey) {
  if (!masterKey) throw new Error("RELAY_MASTER_KEY is required to encrypt vault.");
  const key = deriveKey(masterKey);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify(obj), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  return JSON.stringify(
    {
      v: 1,
      alg: "aes-256-gcm",
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
      data: encrypted.toString("base64"),
    },
    null,
    2
  );
}

export function decryptVaultObject(payloadStr, masterKey) {
  if (!masterKey) throw new Error("RELAY_MASTER_KEY is required to decrypt vault.");
  const parsed = JSON.parse(payloadStr);
  const key = deriveKey(masterKey);
  const iv = Buffer.from(parsed.iv, "base64");
  const tag = Buffer.from(parsed.tag, "base64");
  const data = Buffer.from(parsed.data, "base64");

  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
  return JSON.parse(decrypted.toString("utf8"));
}

export function loadEncryptedVault() {
  const masterKey = process.env.RELAY_MASTER_KEY;
  if (!masterKey) {
    console.log("[Vault] RELAY_MASTER_KEY not set; using direct environment variables.");
    return false;
  }
  if (!fs.existsSync(VAULT_PATH)) {
    console.log("[Vault] No vault/secrets.enc file found; using direct environment variables.");
    return false;
  }
  try {
    const raw = fs.readFileSync(VAULT_PATH, "utf8");
    const secrets = decryptVaultObject(raw, masterKey);
    if (secrets.env && typeof secrets.env === "object") {
      for (const [k, v] of Object.entries(secrets.env)) {
        if (!process.env[k] && v !== undefined && v !== null) {
          process.env[k] = String(v);
        }
      }
    }
    if (secrets.baileysAuth && typeof secrets.baileysAuth === "object") {
      const authDir = path.resolve("config/baileys_auth");
      if (!fs.existsSync(authDir)) fs.mkdirSync(authDir, { recursive: true });
      for (const [fname, contentB64] of Object.entries(secrets.baileysAuth)) {
        const safeName = path.basename(fname);
        fs.writeFileSync(path.join(authDir, safeName), Buffer.from(contentB64, "base64"));
      }
    }
    console.log("[Vault] AES-256-GCM secrets vault decrypted into runtime memory.");
    return true;
  } catch (err) {
    console.error("[Vault] Decryption error:", err.message);
    return false;
  }
}

// CLI mode: node scripts/vault.mjs --encrypt <json_file>
if (process.argv.includes("--encrypt")) {
  const idx = process.argv.indexOf("--encrypt");
  const inputPath = process.argv[idx + 1];
  const masterKey = process.env.RELAY_MASTER_KEY;
  if (!inputPath || !masterKey) {
    console.error("Usage: RELAY_MASTER_KEY=<key> node scripts/vault.mjs --encrypt <json_file>");
    process.exit(1);
  }
  const obj = JSON.parse(fs.readFileSync(inputPath, "utf8"));
  const outDir = path.dirname(VAULT_PATH);
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(VAULT_PATH, encryptVaultObject(obj, masterKey), "utf8");
  console.log("[Vault] Successfully wrote encrypted vault to", VAULT_PATH);
}
