import type { PluginManifest } from "../types";

export interface Plugin {
  manifest: PluginManifest;
  onEnable?(): void | Promise<void>;
  onDisable?(): void | Promise<void>;
}

export class PluginManager {
  private plugins: Map<string, Plugin> = new Map();

  register(plugin: Plugin): void {
    this.plugins.set(plugin.manifest.id, plugin);
  }

  async enable(id: string): Promise<boolean> {
    const p = this.plugins.get(id);
    if (!p || p.manifest.enabled) return false;
    try {
      await p.onEnable?.();
      p.manifest.enabled = true;
      return true;
    } catch (err) {
      console.error(`Plugin ${id} enable failed:`, err);
      return false;
    }
  }

  async disable(id: string): Promise<boolean> {
    const p = this.plugins.get(id);
    if (!p || !p.manifest.enabled) return false;
    try {
      await p.onDisable?.();
      p.manifest.enabled = false;
      return true;
    } catch (err) {
      console.error(`Plugin ${id} disable failed:`, err);
      return false;
    }
  }

  list(): PluginManifest[] {
    return Array.from(this.plugins.values()).map((p) => p.manifest);
  }
}

export const pluginManager = new PluginManager();
