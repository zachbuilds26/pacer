/**
 * Shared navigation buttons, top-bot style: sub-screens carry
 * ⬅️ Back / 🏠 Main menu and ✖️ Close (deletes the message), so
 * the chat doesn't fill up with stale screens. Callback handlers
 * for these live in bot.ts (nav:close, export:delete).
 */
import { InlineKeyboard } from "grammy";

export const CLOSE_CALLBACK = "nav:close";
export const DELETE_EXPORT_CALLBACK = "export:delete";

export interface NavRowOptions {
  /** Callback for an ⬅️ Back button (e.g. back to wallet). */
  back?: string;
  /** Show 🏠 Main menu (default true). */
  home?: boolean;
  /** Show ✖️ Close (default true). */
  close?: boolean;
}

/** Append a navigation row to an existing keyboard. */
export function addNavRow(
  keyboard: InlineKeyboard,
  options: NavRowOptions = {},
): InlineKeyboard {
  keyboard.row();
  if (options.back) keyboard.text("⬅️ Back", options.back);
  if (options.home !== false) keyboard.text("🏠 Main menu", "menu:home");
  if (options.close !== false) keyboard.text("✖️ Close", CLOSE_CALLBACK);
  return keyboard;
}

/** Keyboard with only a Close button (finished alerts, receipts). */
export function closeKeyboard(): InlineKeyboard {
  return new InlineKeyboard().text("✖️ Close", CLOSE_CALLBACK);
}

/** Button row for the exported-key message: delete it right now
 * instead of waiting for the 60-second auto-delete. */
export function exportKeyKeyboard(): InlineKeyboard {
  return new InlineKeyboard().text(
    "🗑 Delete now",
    DELETE_EXPORT_CALLBACK,
  );
}

export interface ExportedKeyMessage {
  userTelegramId: string;
  chatId: number;
  messageId: number;
}

/**
 * The Delete-now button only works for the exact user/chat/message
 * the key was sent to — a forwarded or stale button deletes nothing.
 */
export function isExportDeleteAllowed(
  entry: ExportedKeyMessage | undefined,
  userTelegramId: string,
  chatId: number | undefined,
  messageId: number | undefined,
): boolean {
  return (
    entry !== undefined &&
    entry.userTelegramId === userTelegramId &&
    entry.chatId === chatId &&
    entry.messageId === messageId
  );
}
