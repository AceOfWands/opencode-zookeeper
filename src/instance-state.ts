import fs from "node:fs/promises";
import path from "node:path";
import type { OpenCodePromptModel } from "./opencode/client.js";

export interface InstanceState {
  sessionId?: string;
  identityFingerprint: string;
  lastAutonomyAt?: number;
  lastInteractionAt?: number;
  pinnedTelegramMessageId?: number;
  legacySessionModels?: Array<{ sessionId: string; model: OpenCodePromptModel }>;
}

export function legacyModelForSession(state: InstanceState, sessionId: string): OpenCodePromptModel | undefined {
  return state.legacySessionModels?.find(entry => entry.sessionId === sessionId)?.model;
}

const updateQueues = new Map<string, Promise<void>>();

async function readState<T>(file: string, initial: T): Promise<T> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return initial;
    throw error;
  }
}

async function atomicWriteJson(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}-${cryptoRandomSuffix()}`;
  try {
    await fs.writeFile(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { recursive: true, force: true });
    throw error;
  }
}

function cryptoRandomSuffix(): string {
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export async function updateInstanceState<T>(
  file: string,
  mutator: (state: T) => T | void | Promise<T | void>,
  initial: T
): Promise<T> {
  const previous = updateQueues.get(file) ?? Promise.resolve();
  let operation!: Promise<T>;

  operation = previous.catch(() => undefined).then(async () => {
    const state = await readState(file, initial);
    const result = await mutator(state);
    const updated = result ?? state;
    await atomicWriteJson(file, updated);
    return updated;
  });

  const queueEntry = operation.then(() => undefined, () => undefined);
  updateQueues.set(file, queueEntry);
  try {
    return await operation;
  } finally {
    if (updateQueues.get(file) === queueEntry) updateQueues.delete(file);
  }
}
