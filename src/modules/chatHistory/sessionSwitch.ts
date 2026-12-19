/** Phase 2.3.2-B.3.1：会话切换协调器。
 * 同一时刻只跑一个切换流程。快速切换只取消一次活动请求，只应用最后一次有效 generation。
 * 持久化失败则丢弃全部排队切换，不改活动会话。
 * loop 结束与 finally 清理之间到达的新请求不会被旧 loop 吞掉。
 */

export type SwitchState = "idle" | "cancelling-request" | "loading-session" | "applying-session";

export interface SwitchDeps {
  isDestroyed(): boolean;
  getActiveRequestId(): string | null;
  cancelActive(): void;
  finishCancelled(requestId: string, content: string): Promise<boolean>;
  getPendingText(): string;
  /** 仅当 generation 仍是最新时才提交 UI 与上下文。返回 false 表示未提交。 */
  loadConversation(conversationId: string, generation: number): Promise<boolean>;
  /** 第一次进入一轮协调时调用一次，用于使旧请求的迟到 UI 回调失效。 */
  onSwitchStart(): void;
}

export class SessionSwitchCoordinator {
  private state: SwitchState = "idle";
  private generation = 0;
  private pendingTarget: string | null = null;
  private loop: Promise<void> | null = null;
  private waiters: Array<() => void> = [];
  private persistFailed = false;
  private cancelCount = 0;
  private resolvers = new Map<number, (ok: boolean) => void>();

  constructor(private deps: SwitchDeps) {}

  getState(): SwitchState {
    return this.state;
  }

  getGeneration(): number {
    return this.generation;
  }

  getCancelCount(): number {
    return this.cancelCount;
  }

  isBusy(): boolean {
    return this.state !== "idle" || this.loop !== null || this.pendingTarget !== null;
  }

  didPersistFail(): boolean {
    return this.persistFailed;
  }

  waitIdle(): Promise<void> {
    if (!this.isBusy()) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  requestSwitch(targetId: string): Promise<boolean> {
    this.generation += 1;
    const myGen = this.generation;
    this.pendingTarget = targetId;
    this.persistFailed = false;
    const result = new Promise<boolean>((resolve) => {
      this.resolvers.set(myGen, resolve);
    });
    this.ensureRunning();
    return result;
  }

  private ensureRunning(): void {
    if (this.loop) return;
    this.deps.onSwitchStart();
    this.loop = this.run().finally(() => {
      this.loop = null;
      if (this.pendingTarget && !this.deps.isDestroyed() && !this.persistFailed) {
        this.ensureRunning();
        return;
      }
      if (this.state !== "idle") this.state = "idle";
      this.settleUnresolved(false);
      const pending = this.waiters.splice(0);
      for (const w of pending) w();
    });
  }

  private settle(gen: number, ok: boolean): void {
    const resolve = this.resolvers.get(gen);
    if (!resolve) return;
    this.resolvers.delete(gen);
    resolve(ok);
  }

  private settleUnresolved(ok: boolean): void {
    for (const [gen, resolve] of this.resolvers) {
      this.resolvers.delete(gen);
      resolve(ok);
    }
  }

  private failOlderThan(gen: number): void {
    for (const [older, resolve] of this.resolvers) {
      if (older < gen) {
        this.resolvers.delete(older);
        resolve(false);
      }
    }
  }

  private async run(): Promise<void> {
    const active = this.deps.getActiveRequestId();
    if (active) {
      this.state = "cancelling-request";
      this.cancelCount += 1;
      this.deps.cancelActive();
      const ok = await this.deps.finishCancelled(active, this.deps.getPendingText());
      if (!ok) {
        this.pendingTarget = null;
        this.persistFailed = true;
        this.state = "idle";
        this.settleUnresolved(false);
        return;
      }
    }
    while (this.pendingTarget && !this.deps.isDestroyed()) {
      const target = this.pendingTarget;
      const gen = this.generation;
      this.pendingTarget = null;
      this.state = "loading-session";
      this.state = "applying-session";
      const ok = await this.deps.loadConversation(target, gen);
      if (gen !== this.generation) {
        this.failOlderThan(this.generation);
        continue;
      }
      if (!ok) {
        this.settle(gen, false);
        this.state = "idle";
        return;
      }
      this.failOlderThan(gen);
      this.settle(gen, true);
      this.state = "idle";
    }
  }
}
