export class SessionGuard {
  private readonly promptQueues = new Map<string, Promise<void>>();
  private readonly pendingInteractionIds = new Map<string, Set<string>>();
  private readonly deletingSessions = new Set<string>();

  isSwitchBlocked(topicId: string): boolean {
    return this.promptQueues.has(topicId)
      || this.deletingSessions.has(topicId)
      || (this.pendingInteractionIds.get(topicId)?.size ?? 0) > 0;
  }

  isDeleting(topicId: string): boolean {
    return this.deletingSessions.has(topicId);
  }

  beginDelete(topicId: string): void {
    this.deletingSessions.add(topicId);
  }

  endDelete(topicId: string): void {
    this.deletingSessions.delete(topicId);
  }

  beginInteraction(topicId: string, interactionId: string): void {
    const ids = this.pendingInteractionIds.get(topicId) ?? new Set<string>();
    ids.add(interactionId);
    this.pendingInteractionIds.set(topicId, ids);
  }

  endInteraction(topicId: string, interactionId: string): void {
    const ids = this.pendingInteractionIds.get(topicId);
    if (!ids) return;
    ids.delete(interactionId);
    if (ids.size === 0) this.pendingInteractionIds.delete(topicId);
  }

  async enqueuePrompt(topicId: string, run: () => Promise<void>): Promise<void> {
    const previous = this.promptQueues.get(topicId) ?? Promise.resolve();
    const operation = previous.catch(() => undefined).then(run);
    this.promptQueues.set(topicId, operation);
    try {
      await operation;
    } finally {
      if (this.promptQueues.get(topicId) === operation) this.promptQueues.delete(topicId);
    }
  }
}
