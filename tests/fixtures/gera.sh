#!/bin/bash
# Recompila os DLLs desta pasta. Só precisa rodar quem mexer num .cs: os DLLs prontos
# ficam no repositório. Usa o compilador C# do .NET SDK, sem projeto nem NuGet.
set -e
cd "$(dirname "$0")"
SDK=$(dotnet --list-sdks | tail -1 | sed -E 's|^([^ ]+) \[(.*)\]$|\2/\1|')
REF=$(ls -d "$SDK"/../../packs/Microsoft.NETCore.App.Ref/*/ref/net* | tail -1)
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

# compila <saída> <versão> <símbolo> <fonte> [referências]
compila() {
  local saida=$1 versao=$2 simbolo=$3 fonte=$4
  shift 4
  echo "[assembly: System.Reflection.AssemblyVersion(\"$versao\")]" > "$TMP/versao.cs"
  dotnet "$SDK/Roslyn/bincore/csc.dll" -nologo -noconfig -nostdlib -deterministic -optimize -debug- -warn:0 -target:library \
    -r:"$REF/System.Runtime.dll" -r:"$REF/System.Collections.dll" "${@/#/-r:}" -define:"$simbolo" -out:"$saida" "$fonte" "$TMP/versao.cs"
}

mkdir -p "$TMP"/{b5,b6,s10,s40,s41,s50,srv}
compila "$TMP/b5/BepInEx.dll" 5.4.23.0 BepInEx stubs.cs
compila "$TMP/b6/BepInEx.Core.dll" 6.0.0.0 BepInEx stubs.cs
compila "$TMP/s10/spt-common.dll" 1.0.0.0 Common stubs.cs
compila "$TMP/s41/spt-common.dll" 4.1.6.0 Common stubs.cs
compila "$TMP/s40/spt-reflection.dll" 4.0.13.0 Reflection stubs.cs
compila "$TMP/s50/SPTushonka.Common.dll" 5.0.0.0 Tushonka stubs.cs
compila "$TMP/srv/SPTarkov.Server.Core.dll" 4.1.0.0 Server stubs.cs

compila Client40.dll 1.2.3.0 Client40 mods.cs "$TMP/b5/BepInEx.dll" "$TMP/s10/spt-common.dll"
compila Client41.dll 1.0.0.0 Client41 mods.cs "$TMP/b5/BepInEx.dll" "$TMP/s40/spt-reflection.dll" "$TMP/s41/spt-common.dll"
compila Client50.dll 2.0.0.0 Client50 mods.cs "$TMP/b6/BepInEx.Core.dll" "$TMP/s50/SPTushonka.Common.dll"
compila ClientSemSpt.dll 0.1.0.0 ClientSemSpt mods.cs "$TMP/b5/BepInEx.dll"
compila Ajudante40.dll 1.0.0.0 Ajudante40 mods.cs "$TMP/b5/BepInEx.dll" "$TMP/s10/spt-common.dll"
compila Biblioteca.dll 6.0.5.0 Biblioteca mods.cs "$TMP/b5/BepInEx.dll"
compila ServerFika.dll 3.0.0.0 ServerFika mods.cs "$TMP/srv/SPTarkov.Server.Core.dll"
compila ServerNumeros.dll 1.0.0.0 ServerNumeros mods.cs "$TMP/srv/SPTarkov.Server.Core.dll"
compila ServerAssembly.dll 3.4.5.0 ServerAssembly mods.cs "$TMP/srv/SPTarkov.Server.Core.dll"
ls -l *.dll
