/**
 * O 7za do pacote 7zip-bin chega do npm sem permissão de execução no Linux, e
 * dentro do AppImage (squashfs, só leitura) o app não consegue corrigir isso
 * sozinho. Aqui, depois de empacotar e antes de gerar o AppImage, o bit volta.
 */
const fs = require("fs");
const path = require("path");

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== "linux") return;
  const bin = path.join(context.appOutDir, "resources", "app.asar.unpacked", "node_modules", "7zip-bin", "linux", "x64", "7za");
  if (fs.existsSync(bin)) fs.chmodSync(bin, 0o755);
};
