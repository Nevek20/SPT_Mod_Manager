import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { installModFromArchive, scanMods, readDllModMetadata, toggleMod, uninstallMod, checkSptCompatibility } from "../electron/modManager";

async function test() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spt5-"));
  const server = path.join(root, "SPT_Runtime");
  try {
    const zip = new AdmZip();
    const protectedFiles = [
      "BepInEx/plugins/sptushonka/SPTushonka.Core.dll",
      "BepInEx/patchers/sptushonka-prepatch.dll",
      "BepInEx/core/BepInEx.Core.dll",
      "BepInEx/interop/Assembly-CSharp.dll"
    ];
    for (const file of protectedFiles) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), "original");
      zip.addFile(file, Buffer.from("old"));
    }
    const guid = "com.example.longclientidentifier1234";
    const strings = [guid, "Test Client", "2.0.4"].map(s => Buffer.from(String.fromCharCode(s.length) + s));
    zip.addFile("BepInEx/plugins/Test/Test.dll", Buffer.concat([Buffer.from("MZ\x01\x00"), ...strings, Buffer.alloc(2)]));
    const fields = ["Metadata", " { ", "ModGuid = ", ", Name = ", ", Version = ", ", SptVersion = ",
      "com.example.test", "Test Server", "2.0.4", "~5.0.0-0", "MIT"];
    zip.addFile("SPT_Runtime/user/mods/Test/Test.dll", Buffer.concat([Buffer.from("MZ!"), Buffer.from(fields.join("\0"), "utf16le")]));
    const archive = path.join(root, "test.zip");
    zip.writeZip(archive);
    const result = await installModFromArchive(root, server, archive);
    assert.ok(result.success, result.message);
    const mods = scanMods(root, server);
    assert.equal(mods.length, 2);
    const client = mods.find(m => m.type === "client")!;
    assert.equal(client.guid, guid);
    const meta = readDllModMetadata(path.join(server, "user/mods/Test/Test.dll"), "server");
    assert.equal(meta.version, "2.0.4");
    assert.equal(checkSptCompatibility(meta.sptVersion, "5.0.0"), "compatible");
    assert.equal(checkSptCompatibility(meta.sptVersion, "4.1.6"), "incompatible");
    const core = { ...client, id: "sptushonka" };
    assert.equal(toggleMod(root, server, core).success, false);
    assert.equal(uninstallMod(root, server, core).success, false);
    assert.ok(uninstallMod(root, server, client).success);
    for (const file of protectedFiles) assert.equal(fs.readFileSync(path.join(root, file), "utf8"), "original");
    console.log("SPT 5: metadata, hybrid archive and core protection OK");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
void test();
