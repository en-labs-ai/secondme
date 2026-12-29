// Reading a tab: its text, its design, a picture of it.

export async function readTab(tabId) {
  return run(tabId, "content/read.js", () => globalThis.secondmeRead());
}

export async function measureTab(tabId) {
  return run(tabId, "content/design.js", () => globalThis.secondmeDesign());
}

async function run(tabId, file, func) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: [file] });
    const [{ result }] = await chrome.scripting.executeScript({ target: { tabId }, func });
    if (result) return result;
  } catch { /* said below */ }
  throw new Error("The browser doesn't let extensions read this page (its own pages, the web store, PDF files)");
}

export const readable = (url) => /^https?:/.test(url || "") && !/^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore|microsoftedge\.microsoft\.com\/addons)/.test(url);

// What is visible in the window now, as a small JPEG data URL; "" when it can't be taken.
export async function screenshot(windowId) {
  try {
    return await jpeg(await visible(windowId), null, 1280, 0.75);
  } catch {
    return "";
  }
}

// The user draws a box in the page: { image, small, text }, or null when they cancel.
export async function pickArea(tabId, windowId) {
  await chrome.scripting.executeScript({ target: { tabId }, files: ["content/pick.js"] }).catch(() => {
    throw new Error("The browser doesn't let extensions read this page (its own pages, the web store, PDF files)");
  });
  // no result when the page was left before a box was drawn
  const picked = (await chrome.scripting.executeScript({ target: { tabId }, func: () => globalThis.secondmePick() }).catch(() => []))[0]?.result;
  const [open] = await chrome.tabs.query({ active: true, windowId });
  if (!picked || open?.id !== tabId) return null;
  const picture = await visible(windowId);
  const scale = picture.width / picked.view; // a sharp screen has more pixels than the page counts
  const { x, y, width, height } = picked.area;
  const area = { x: x * scale, y: y * scale, width: width * scale, height: height * scale };
  return { image: await jpeg(picture, area, 1280, 0.9), small: await jpeg(picture, area, 200, 0.75), text: picked.text };
}

export function cancelPick(tabId) {
  return chrome.scripting.executeScript({ target: { tabId }, func: () => globalThis.secondmePickCancel?.() }).catch(() => {});
}

async function visible(windowId) {
  const shot = await chrome.tabs.captureVisibleTab(windowId, { format: "png" });
  return createImageBitmap(await (await fetch(shot)).blob());
}

async function jpeg(picture, area, longest, quality) {
  const { x, y, width, height } = area || { x: 0, y: 0, width: picture.width, height: picture.height };
  const scale = Math.min(area ? 2 : 1, longest / Math.max(width, height)); // a small part is easier to read enlarged
  const canvas = new OffscreenCanvas(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
  canvas.getContext("2d").drawImage(picture, x, y, width, height, 0, 0, canvas.width, canvas.height);
  const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/jpeg", quality })).arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return `data:image/jpeg;base64,${btoa(binary)}`;
}
