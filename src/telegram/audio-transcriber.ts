export class AudioTranscriber {
  private readonly endpoint: URL;

  constructor(
    baseUrl: string,
    private readonly apiKey: string,
    private readonly model: string
  ) {
    const normalizedBaseUrl = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
    this.endpoint = new URL("audio/transcriptions", normalizedBaseUrl);
    if (this.endpoint.protocol !== "https:" && this.endpoint.protocol !== "http:") {
      throw new Error("Transcription API base URL must use HTTP or HTTPS");
    }
  }

  async transcribe(audio: Buffer, filename: string, contentType: string): Promise<string> {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(audio)], { type: contentType }), filename);
    form.append("model", this.model);

    const response = await fetch(this.endpoint, {
      method: "POST",
      headers: { authorization: `Bearer ${this.apiKey}` },
      body: form
    });
    const result: unknown = await response.json();
    if (!response.ok) {
      const error = typeof result === "object" && result !== null && "error" in result
        ? result.error
        : `HTTP ${response.status}`;
      throw new Error(`Transcription API request failed: ${typeof error === "string" ? error : JSON.stringify(error)}`);
    }
    if (
      typeof result !== "object"
      || result === null
      || !("text" in result)
      || typeof result.text !== "string"
      || !result.text.trim()
    ) {
      throw new Error("Transcription API returned no transcript");
    }
    return result.text.trim();
  }
}
