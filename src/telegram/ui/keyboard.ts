export interface InlineKeyboardButton {
  text: string;
  callback_data: string;
}

export type InlineKeyboard = InlineKeyboardButton[][];

export function inlineButton(text: string, callbackData: string): InlineKeyboardButton {
  return { text, callback_data: callbackData };
}

export function inlineKeyboard(...rows: InlineKeyboard): InlineKeyboard {
  return rows;
}
