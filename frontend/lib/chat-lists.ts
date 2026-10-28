import { deleteJSON, getJSON, postJSON, putJSON } from "./api";

/** A user's own named list of chats (the "+" chips above the chat list). */
export type ChatList = { id: number; name: string; chatIds: string[] };

const BASE = "/api/wa/company/lists";

export const CHAT_LIST_NAME_MAX = 40;

export const listChatLists = () => getJSON<ChatList[]>(BASE, { noStore: true });

export const createChatList = (name: string, chatIds: string[]) => postJSON<ChatList>(BASE, { name, chatIds });

export const updateChatList = (id: number, patch: { name?: string; chatIds?: string[] }) =>
  putJSON<ChatList>(`${BASE}/${id}`, patch);

export const deleteChatList = (id: number) => deleteJSON<void>(`${BASE}/${id}`);
