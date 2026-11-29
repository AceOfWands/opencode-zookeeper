export type CallbackHandler<TArgs extends unknown[]> = (...args: TArgs) => Promise<void>;

export class CallbackRouter<TArgs extends unknown[]> {
  private readonly routes: Array<{ prefix: string; handler: CallbackHandler<TArgs> }> = [];

  registerPrefix(prefix: string, handler: CallbackHandler<TArgs>): void {
    if (!prefix) throw new Error("Callback prefix cannot be empty");
    if (this.routes.some(route => route.prefix === prefix)) {
      throw new Error(`Callback prefix is already registered: ${prefix}`);
    }
    this.routes.push({ prefix, handler });
  }

  async dispatch(data: string, ...args: TArgs): Promise<boolean> {
    const route = this.routes.find(candidate => data.startsWith(candidate.prefix));
    if (!route) return false;
    await route.handler(...args);
    return true;
  }
}
