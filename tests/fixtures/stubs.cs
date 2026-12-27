// O mínimo do BepInEx e do SPT pra compilar mods.cs. Só existe durante o gera.sh:
// estes DLLs não ficam no repositório.
using System;
using System.Collections.Generic;

#if BepInEx
namespace BepInEx
{
    [AttributeUsage(AttributeTargets.Class)]
    public class BepInPlugin : Attribute { public BepInPlugin(string guid, string name, string version) { } }

    [AttributeUsage(AttributeTargets.Class, AllowMultiple = true)]
    public class BepInDependency : Attribute
    {
        public enum DependencyFlags { HardDependency = 1, SoftDependency = 2 }
        public BepInDependency(string guid, DependencyFlags flags = DependencyFlags.HardDependency) { }
        public BepInDependency(string guid, string version) { }
    }
}
#endif

#if Common
namespace SPT.Common { public class Coisa { } }
#endif

#if Reflection
namespace SPT.Reflection { public class Coisa { } }
#endif

#if Tushonka
namespace SPTushonka.Common { public class Coisa { } }
#endif

#if Server
namespace SPTarkov.Server.Core
{
    public class Version { public Version(string texto) { } public Version(int maior, int menor, int patch) { } }
    public class Range { public Range(string texto) { } }
    public interface IModMetadata
    {
        string ModGuid { get; init; }
        string Name { get; init; }
        string Author { get; init; }
        Version Version { get; init; }
        Range SptVersion { get; init; }
        List<string> Incompatibilities { get; init; }
        Dictionary<string, Range> ModDependencies { get; init; }
    }
}
#endif
