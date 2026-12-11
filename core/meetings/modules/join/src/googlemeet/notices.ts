import { Page } from "playwright";
import { log } from "../_host";

/**
 * In-call notices Meet keeps on screen until someone acknowledges them, e.g. "Others may see your
 * video differently … Got it" once the bot's camera is on; acknowledged, they leave the recording
 * (AIM-3099). Labels only: the browser UI is pinned to English. Not "Close": the in-call messages
 * panel has one, and the chat watcher needs that panel open.
 */
export const googleNoticeAckLabels: string[] = ["got it", "dismiss"];

/** Click every visible acknowledge button; returns the text of the notices clicked. Runs in the page. */
export function clickGoogleNoticeAcks(labels: string[]): string[] {
  const clicked: string[] = [];
  const buttons = document.querySelectorAll("button");
  for (let i = 0; i < buttons.length; i++) {
    const btn = buttons[i] as HTMLButtonElement;
    const text = (btn.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
    if (labels.indexOf(text) < 0 || btn.disabled) continue;
    const rect = btn.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    const style = btn.ownerDocument.defaultView!.getComputedStyle(btn);
    if (style.visibility === "hidden" || style.display === "none") continue;
    const notice = btn.closest('[role="dialog"], [role="alertdialog"]') || btn.parentElement || btn;
    clicked.push((notice.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80));
    btn.click();
  }
  return clicked;
}

export async function dismissGoogleNotices(page: Page): Promise<void> {
  const clicked = await page.evaluate(clickGoogleNoticeAcks, googleNoticeAckLabels).catch(() => [] as string[]);
  for (const text of clicked) log(`Dismissed Meet notice: ${text}`);
}
