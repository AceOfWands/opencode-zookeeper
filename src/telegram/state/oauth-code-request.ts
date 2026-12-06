export class OAuthCodeRequestStore {
  private readonly pending = new Map<string, string>();

  begin(topicId: string, providerId: string): void {
    this.pending.set(topicId, providerId);
  }

  consume(topicId: string): string | undefined {
    const providerId = this.pending.get(topicId);
    if (providerId) this.pending.delete(topicId);
    return providerId;
  }

  get(topicId: string): string | undefined {
    return this.pending.get(topicId);
  }
}
