import type { OpenCodeQuestion, OpenCodeQuestionRequest } from "../opencode/client.js";

function parseAnswer(question: OpenCodeQuestion, answer: string): string[] {
  const value = answer.trim();
  if (!value) throw new Error("Every question needs an answer");
  const values = question.multiple ? value.split(";").map(item => item.trim()).filter(Boolean) : [value];
  if (!question.multiple && values.length !== 1) {
    throw new Error("This question accepts only one answer");
  }
  if (values.length === 0) throw new Error("Every question needs an answer");

  return values.map(item => {
    const option = question.options.find(candidate =>
      candidate.label.toLocaleLowerCase() === item.toLocaleLowerCase()
    );
    if (option) return option.label;
    if (/^\d+$/.test(item)) {
      const optionByNumber = question.options[Number(item) - 1];
      if (optionByNumber) return optionByNumber.label;
    }
    if (question.custom || question.options.length === 0) return item;
    throw new Error(`Choose one of the listed options for "${question.question}"`);
  });
}

export function parseQuestionAnswers(request: OpenCodeQuestionRequest, text: string): string[][] {
  const lines = request.questions.length === 1
    ? [text.trim()]
    : text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.length !== request.questions.length) {
    throw new Error(`Reply with one line for each of the ${request.questions.length} questions`);
  }

  return request.questions.map((question, index) => {
    const line = lines[index];
    if (line === undefined) throw new Error("Missing answer for an agent question");
    const answer = line.replace(/^\d+[.)]\s*/, "");
    return parseAnswer(question, answer);
  });
}
