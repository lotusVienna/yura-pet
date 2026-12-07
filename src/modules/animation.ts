import type { AnimationConfig, PetState } from "../types";

const DEFAULT_ANIMATIONS: Record<PetState, AnimationConfig> = {
  idle: { type: "css" },
  working: { type: "css" },
  waiting: { type: "css" },
  done: { type: "css" },
  error: { type: "css" },
  sleeping: { type: "css" },
};

const MAX_FRAMES = 64;
const MAX_FPS = 60;

function safeInt(v: unknown, fallback: number, min: number, max: number): number {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

export class AnimationController {
  private spriteEl: HTMLElement;
  private currentConfig: Record<PetState, AnimationConfig> = { ...DEFAULT_ANIMATIONS };
  private rafId: number | null = null;
  private frame = 0;
  private lastTime = 0;
  private onEnd?: () => void;
  private currentState: PetState = "idle";
  private destroyed = false;
  private generation = 0;

  constructor(spriteEl: HTMLElement) {
    this.spriteEl = spriteEl;
  }

  setCharacterAnimations(configs: Partial<Record<PetState, AnimationConfig>>): void {
    if (this.destroyed) return;
    this.stop();
    this.currentConfig = { ...DEFAULT_ANIMATIONS, ...configs };
    this.play(this.currentState);
  }

  play(state: PetState, onEnd?: () => void): void {
    if (this.destroyed) return;
    this.stop();
    this.generation++;
    const token = this.generation;
    this.currentState = state;
    this.onEnd = onEnd;
    this.frame = 0;
    this.lastTime = 0;

    const cfg = this.currentConfig[state] ?? DEFAULT_ANIMATIONS[state];
    this.spriteEl.className = `sprite ${state}`;
    this.resetElementStyles();

    if (!cfg || cfg.type === "css" || !cfg.src) {
      return;
    }

    if (cfg.type === "gif") {
      this.loadImageOrFallback(cfg.src, token, () => {
        if (this.destroyed || token !== this.generation) return;
        this.spriteEl.style.backgroundImage = `url(${cfg.src})`;
        this.spriteEl.style.backgroundSize = "contain";
        this.spriteEl.style.backgroundRepeat = "no-repeat";
        this.spriteEl.style.backgroundPosition = "center";
      });
      return;
    }

    const frames = safeInt(cfg.frames, 1, 1, MAX_FRAMES);
    const fw = safeInt(cfg.frameWidth, 192, 1, 512);
    const fh = safeInt(cfg.frameHeight, 208, 1, 512);
    const fps = safeInt(cfg.fps, 8, 1, MAX_FPS);
    const horizontal = (cfg.direction ?? "horizontal") === "horizontal";

    this.loadImageOrFallback(cfg.src, token, () => {
      if (this.destroyed || token !== this.generation) return;
      this.spriteEl.style.backgroundImage = `url(${cfg.src})`;
      this.spriteEl.style.backgroundRepeat = "no-repeat";
      this.spriteEl.style.width = `${fw}px`;
      this.spriteEl.style.height = `${fh}px`;
      if (horizontal) {
        this.spriteEl.style.backgroundSize = `${fw * frames}px ${fh}px`;
      } else {
        this.spriteEl.style.backgroundSize = `${fw}px ${fh * frames}px`;
      }
      this.loop({
        ...cfg,
        frames,
        frameWidth: fw,
        frameHeight: fh,
        fps,
        direction: horizontal ? "horizontal" : "vertical",
      });
    });
  }

  private loadImageOrFallback(src: string, token: number, onOk: () => void): void {
    const img = new Image();
    img.onload = () => {
      if (this.destroyed || token !== this.generation) return;
      onOk();
    };
    img.onerror = () => {
      if (this.destroyed || token !== this.generation) return;
      console.warn("Animation resource failed, fallback to CSS:", src);
      this.resetElementStyles();
    };
    img.src = src;
  }

  private resetElementStyles(): void {
    if (this.destroyed) return;
    this.spriteEl.style.backgroundImage = "";
    this.spriteEl.style.backgroundSize = "";
    this.spriteEl.style.backgroundPosition = "";
    this.spriteEl.style.width = "";
    this.spriteEl.style.height = "";
  }

  private loop(cfg: AnimationConfig): void {
    if (this.destroyed || this.rafId !== null) return;

    const frames = cfg.frames ?? 1;
    const fps = cfg.fps ?? 8;
    const interval = 1000 / fps;
    const fw = cfg.frameWidth ?? 192;
    const fh = cfg.frameHeight ?? 208;
    const horizontal = (cfg.direction ?? "horizontal") === "horizontal";
    const loop = cfg.loop !== false;

    const step = (now: number) => {
      if (this.destroyed || this.rafId === null) return;
      if (!this.lastTime) this.lastTime = now;
      const delta = now - this.lastTime;
      if (delta >= interval) {
        this.lastTime = now;
        this.frame++;
        if (this.frame >= frames) {
          if (loop) {
            this.frame = 0;
          } else {
            this.frame = frames - 1;
            this.updatePosition(horizontal, fw, fh);
            const cb = this.onEnd;
            this.onEnd = undefined;
            this.stop();
            try {
              cb?.();
            } catch (err) {
              console.error("Animation onEnd error:", err);
            }
            return;
          }
        }
        this.updatePosition(horizontal, fw, fh);
      }
      this.rafId = requestAnimationFrame(step);
    };

    this.updatePosition(horizontal, fw, fh);
    this.rafId = requestAnimationFrame(step);
  }

  private updatePosition(horizontal: boolean, fw: number, fh: number): void {
    if (this.destroyed) return;
    if (horizontal) {
      this.spriteEl.style.backgroundPosition = `-${this.frame * fw}px 0`;
    } else {
      this.spriteEl.style.backgroundPosition = `0 -${this.frame * fh}px`;
    }
  }

  stop(): void {
    this.generation++; // 使未完成的加载回调失效
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.onEnd = undefined;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.stop();
  }
}
