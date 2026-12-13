import schema from './ws.schema.json';

export const CHAT_MESSAGE_MAX_CHARACTERS = schema.$defs.Client_CHAT_MESSAGE.properties.payload.properties.text.maxLength;
export const CHAT_ENTRY_MAX_CHARACTERS = schema.$defs.ChatEntry.properties.text.maxLength;
export const CHAT_TEXT_TOO_LONG = 'CHAT_TEXT_TOO_LONG';

/** JSON Schema measures Unicode code points, even when a character takes two UTF-16 units. */
export function fitsChatText(text: string, limit: number): boolean {
  if (text.length <= limit) return true;
  let characters = 0;
  for (const _ of text) {
    if (++characters > limit) return false;
  }
  return true;
}
