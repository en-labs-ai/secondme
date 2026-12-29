// Runs in the page: lets the user draw a box around a part of it, or click one picture or block.
// Gives { area: { x, y, width, height }, view: width of the window, text } or null when cancelled.

globalThis.secondmePick = () => new Promise((resolve) => {
  globalThis.secondmePickCancel?.(); // only one at a time
  const layer = document.createElement("div");
  layer.popover = "manual"; // above everything, also above the page's own dialogs
  layer.style.cssText = "all: initial; position: fixed; inset: 0; width: 100vw; height: 100vh; margin: 0; background: rgba(14, 15, 19, .35); cursor: crosshair; touch-action: none; overflow: hidden;";
  const box = document.createElement("div");
  box.style.cssText = "all: initial; position: fixed; display: none; box-sizing: border-box; border: 2px solid #C6F432; box-shadow: 0 0 0 1px #0E0F13, 0 0 0 9999px rgba(14, 15, 19, .35); pointer-events: none;";
  layer.append(box);
  let start = null;

  const between = (event) => ({
    x: Math.max(0, Math.min(start.x, event.clientX)), y: Math.max(0, Math.min(start.y, event.clientY)),
    right: Math.min(innerWidth, Math.max(start.x, event.clientX)), bottom: Math.min(innerHeight, Math.max(start.y, event.clientY)),
  });
  const finish = (result) => {
    removeEventListener("keydown", onKey, true);
    delete globalThis.secondmePickCancel;
    layer.remove();
    // two frames later the layer is gone from the screen too, so it isn't in the picture
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(result)));
  };
  const onKey = (event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); finish(null); } };

  layer.addEventListener("pointerdown", (event) => {
    if (event.button) return;
    event.preventDefault();
    layer.setPointerCapture(event.pointerId);
    start = { x: event.clientX, y: event.clientY };
  });
  layer.addEventListener("pointermove", (event) => {
    if (!start) return;
    const r = between(event);
    layer.style.background = "transparent"; // the box's shadow darkens the rest
    Object.assign(box.style, { display: "block", left: `${r.x}px`, top: `${r.y}px`, width: `${r.right - r.x}px`, height: `${r.bottom - r.y}px` });
  });
  layer.addEventListener("pointerup", (event) => {
    if (!start) return;
    let r = between(event);
    if (r.right - r.x < 8 || r.bottom - r.y < 8) { // a click: the picture or block under the pointer
      layer.style.display = "none";
      const el = document.elementFromPoint(event.clientX, event.clientY)?.getBoundingClientRect();
      if (el) r = { x: Math.max(0, el.left), y: Math.max(0, el.top), right: Math.min(innerWidth, el.right), bottom: Math.min(innerHeight, el.bottom) };
    }
    const area = { x: r.x, y: r.y, width: r.right - r.x, height: r.bottom - r.y };
    finish(area.width < 4 || area.height < 4 ? null : { area, view: innerWidth, text: textIn(r) });
  });
  addEventListener("keydown", onKey, true);
  globalThis.secondmePickCancel = () => finish(null);
  document.documentElement.append(layer);
  layer.showPopover();

  // The words inside the box, exactly as the page has them.
  function textIn(r) {
    const inside = (b) => b.width && (b.left + b.right) / 2 > r.x && (b.left + b.right) / 2 < r.right && (b.top + b.bottom) / 2 > r.y && (b.top + b.bottom) / 2 < r.bottom;
    const touches = (b) => b.width && b.left < r.right && b.right > r.x && b.top < r.bottom && b.bottom > r.y;
    const lines = [];
    const range = document.createRange();
    const nodes = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (nodes.nextNode()) {
      const node = nodes.currentNode;
      if (!node.data.trim()) continue;
      range.selectNodeContents(node);
      if (!touches(range.getBoundingClientRect()) || !node.parentElement.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      const words = [];
      for (const word of node.data.matchAll(/\S+/g)) {
        range.setStart(node, word.index);
        range.setEnd(node, word.index + word[0].length);
        if (inside(range.getBoundingClientRect())) words.push(word[0]);
      }
      if (words.length) lines.push(words.join(" "));
    }
    return lines.join("\n").slice(0, 8000);
  }
});
