// Mods de mentira pros testes do leitor de DLL (electron/dotnet.ts). Cada #if vira
// um DLL desta pasta: ver gera.sh. Nenhum faz nada, só declara metadata.
using System.Collections.Generic;
#if ServerFika || ServerNumeros || ServerAssembly
using SPTarkov.Server.Core;
#else
using BepInEx;
#endif

#if Client40
// SPT 4.0: BepInEx 5, e os DLLs do client do SPT ainda eram todos 1.0.0.0.
[BepInPlugin("com.teste.quarenta", "Cliente 4.0", "1.2.3")]
[BepInDependency("com.teste.minima", "2.1.0")]
[BepInDependency("com.teste.dura")]
[BepInDependency("com.teste.opcional", BepInDependency.DependencyFlags.SoftDependency)]
public class Plugin { public object Usa = new SPT.Common.Coisa(); }
#endif

#if Client41
// SPT 4.1, com uma referência velha junto: vale a versão mais alta, como no SPT.
[BepInPlugin("com.teste.quarentaeum", "Cliente 4.1", "1.0.0")]
public class Plugin { public object Usa = new SPT.Reflection.Coisa(); public object UsaTambem = new SPT.Common.Coisa(); }
#endif

#if Client50
// SPT 5: BepInEx 6. GUID que começa com número e sem ponto, e nome com mais de 127
// letras (o tamanho do texto passa a ocupar 2 bytes).
[BepInPlugin("7teste", "Cliente 5.0 com um nome comprido demais pra caber num byte: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa fim", "2.0.0")]
[BepInDependency("com.teste.faixa", "~2.0.0")]
[BepInDependency("com.teste.exata", "1.5.0")]
public class Plugin { public object Usa = new SPTushonka.Common.Coisa(); }
#endif

#if ClientSemSpt
// Plugin que só usa o BepInEx: não dá pra saber a versão do SPT, só a geração.
[BepInPlugin("com.teste.semspt", "Sem SPT", "0.1.0")]
public class Plugin { }
#endif

#if Ajudante40
// Biblioteca auxiliar esquecida do SPT 4.0: não é plugin, mas o SPT confere também.
public class Ajudante { public object Usa = new SPT.Common.Coisa(); }
#endif

#if Biblioteca
// Biblioteca que um mod traz do lado, como o Tyfon.UIFixes.Net.dll do UI Fixes.
public class Utilidade { }
#endif

#if ServerFika
// A ordem do Fika: nome antes do GUID, os dois iguais, e GUID sem ponto.
public record Meta : IModMetadata
{
    public string Name { get; init; } = "Fika";
    public string Author { get; init; } = "Fika";
    public string ModGuid { get; init; } = "Fika";
    public Version Version { get; init; } = new("3.0.0");
    public Range SptVersion { get; init; } = new("~5.0.0");
    public List<string> Incompatibilities { get; init; } = new() { "com.teste.briga", "com.teste.outra" };
    public Dictionary<string, Range> ModDependencies { get; init; } = new() { { "com.teste.lib", new("~1.4.0") }, { "com.teste.livre", new("*") } };
}
#endif

#if ServerNumeros
// Versão escrita com números, e textos direto no get.
public record Meta : IModMetadata
{
    public string ModGuid { get => "com.teste.numeros"; init { } }
    public string Name { get => "Numeros"; init { } }
    public string Author { get; init; } = "Autor";
    public Version Version { get; init; } = new(2, 1, 12);
    public Range SptVersion { get; init; } = new("~4.1.0");
    public List<string> Incompatibilities { get; init; }
    public Dictionary<string, Range> ModDependencies { get; init; }
}
#endif

#if ServerAssembly
// Versão tirada do próprio assembly (3.4.5, ver gera.sh).
public record Meta : IModMetadata
{
    public string ModGuid { get; init; } = "com.teste.doassembly";
    public string Name { get; init; } = "Do Assembly";
    public string Author { get; init; } = "Autor";
    public Version Version { get; init; } = new(typeof(Meta).Assembly.GetName().Version.ToString(3));
    public Range SptVersion { get; init; } = new(">=4.1.0 <5.0.0");
    public List<string> Incompatibilities { get; init; }
    public Dictionary<string, Range> ModDependencies { get; init; }
}
#endif
