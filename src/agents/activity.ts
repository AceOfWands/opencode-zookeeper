export class AgentActivityCoordinator {
  private readonly activeInteractions = new Map<string, number>();
  private readonly idleStops = new Map<string, Promise<void>>();
  private readonly resumeOperations = new Map<string, Promise<void>>();

  begin(id: string): void {
    this.activeInteractions.set(id, (this.activeInteractions.get(id) ?? 0) + 1);
  }

  end(id: string): void {
    const remaining = (this.activeInteractions.get(id) ?? 1) - 1;
    if (remaining > 0) this.activeInteractions.set(id, remaining);
    else this.activeInteractions.delete(id);
  }

  isProcessing(id: string): boolean {
    return (this.activeInteractions.get(id) ?? 0) > 0;
  }

  getIdleStop(id: string): Promise<void> | undefined {
    return this.idleStops.get(id);
  }

  setIdleStop(id: string, operation: Promise<void>): void {
    this.idleStops.set(id, operation);
  }

  clearIdleStop(id: string, operation: Promise<void>): void {
    if (this.idleStops.get(id) === operation) this.idleStops.delete(id);
  }

  getResumeOperation(id: string): Promise<void> | undefined {
    return this.resumeOperations.get(id);
  }

  setResumeOperation(id: string, operation: Promise<void>): void {
    this.resumeOperations.set(id, operation);
  }

  clearResumeOperation(id: string, operation: Promise<void>): void {
    if (this.resumeOperations.get(id) === operation) this.resumeOperations.delete(id);
  }
}
