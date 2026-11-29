using Jellyfin.Plugin.FullUI.Together;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Plugins;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace Jellyfin.Plugin.FullUI;

/// <summary>Registers the watch party (screen mirroring for a SyncPlay group). Everything is in memory.</summary>
public class TogetherServicesRegistrator : IPluginServiceRegistrator
{
    public void RegisterServices(IServiceCollection serviceCollection, IServerApplicationHost applicationHost)
    {
        serviceCollection.TryAddSingleton<ISyncPlayGroups, JellyfinSyncPlayGroups>();
        serviceCollection.AddSingleton<PartyStore>();
        serviceCollection.AddSingleton<MirroredHome>();
    }
}
