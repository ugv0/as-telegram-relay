// scripts/patch_baileys.mjs - Fixes gifted-baileys self-device & dead-device "No sessions" errors
import fs from "fs";
import path from "path";

const target = path.resolve("node_modules/gifted-baileys/lib/Socket/messages-send.js");
if (!fs.existsSync(target)) {
  console.log("[patch_baileys] gifted-baileys not found, skipping.");
  process.exit(0);
}

let src = fs.readFileSync(target, "utf8");
let changed = false;

const oldMeDecode = "const { user: meUser } = (0, WABinary_1.jidDecode)(meId);";
const newMeDecode = "const { user: meUser, device: meDevice } = (0, WABinary_1.jidDecode)(meId);";
if (src.includes(oldMeDecode) && !src.includes(newMeDecode)) {
  src = src.replace(oldMeDecode, newMeDecode);
  changed = true;
}

const oldLoop = `                for (const { user: deviceUser, device } of devices) {
                    const isMe =`;
const newLoop = `                const seenJids = new Set();
                for (const { user: deviceUser, device } of devices) {
                    const isMe =`;
if (src.includes(oldLoop) && !src.includes("const seenJids = new Set();")) {
  src = src.replace(oldLoop, newLoop);
  changed = true;
}

const oldPush = `                    if (isMe) {
                        meJids.push(encodedJid);
                    } else {
                        otherJids.push(encodedJid);
                    }
                    allJids.push(encodedJid);`;
const newPush = `                    if (isMe && device === meDevice) {
                        continue;
                    }
                    if (seenJids.has(encodedJid)) {
                        continue;
                    }
                    seenJids.add(encodedJid);
                    if (isMe) {
                        meJids.push(encodedJid);
                    } else {
                        otherJids.push(encodedJid);
                    }
                    allJids.push(encodedJid);`;
if (src.includes(oldPush) && !src.includes("if (isMe && device === meDevice)")) {
  src = src.replace(oldPush, newPush);
  changed = true;
}

const oldEncrypt = `                const { type, ciphertext } =
                    await signalRepository.encryptMessage({ jid, data: bytes });`;
const newEncrypt = `                let encResult;
                try {
                    encResult = await signalRepository.encryptMessage({ jid, data: bytes });
                } catch (encErr) {
                    if (String(encErr?.message || "").includes("No sessions")) {
                        logger.debug({ jid }, "skipping device without session");
                        return null;
                    }
                    throw encErr;
                }
                const { type, ciphertext } = encResult;`;
if (src.includes(oldEncrypt) && !src.includes("skipping device without session")) {
  src = src.replace(oldEncrypt, newEncrypt);
  changed = true;
}

const oldReturnNodes = `        return { nodes, shouldIncludeDeviceIdentity };`;
const newReturnNodes = `        return { nodes: nodes.filter(Boolean), shouldIncludeDeviceIdentity };`;
if (src.includes(oldReturnNodes) && !src.includes("nodes.filter(Boolean)")) {
  src = src.replace(oldReturnNodes, newReturnNodes);
  changed = true;
}

if (changed) {
  fs.writeFileSync(target, src, "utf8");
  console.log("[patch_baileys] Patched gifted-baileys session handling cleanly.");
} else {
  console.log("[patch_baileys] Already patched.");
}
