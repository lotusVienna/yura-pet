import type { CharacterPack, PetState } from "../types";

export class CharacterManager {
  private packs: Map<string, CharacterPack> = new Map();
  private currentId: string | null = null;

  register(pack: CharacterPack): boolean {
    if (!pack.id || !pack.name) {
      console.error("Invalid character pack: missing id or name");
      return false;
    }
    this.packs.set(pack.id, pack);
    return true;
  }

  switchTo(id: string): CharacterPack | null {
    const pack = this.packs.get(id);
    if (!pack) return null;
    this.currentId = id;
    return pack;
  }

  get current(): CharacterPack | null {
    return this.currentId ? this.packs.get(this.currentId) ?? null : null;
  }

  list(): CharacterPack[] {
    return Array.from(this.packs.values());
  }

  uninstall(id: string): boolean {
    if (this.currentId === id) this.currentId = null;
    return this.packs.delete(id);
  }

  getDefaultMessage(state: PetState): string | undefined {
    return this.current?.defaultMessages[state];
  }
}

export const characterManager = new CharacterManager();
