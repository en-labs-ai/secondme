// Runs in the page: measures its design (colours, type, shapes, spacing, layout). No AI, so the numbers are real.

globalThis.secondmeDesign = () => {
  const MAX_ELEMENTS = 5000;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  const known = new Map();

  // Any CSS colour (rgb, oklch, color()...) -> "#rrggbb", or null when it can't be seen.
  function hex(color) {
    if (known.has(color)) return known.get(color);
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
    const result = a < 128 ? null : `#${[r, g, b].map((n) => n.toString(16).padStart(2, "0")).join("")}`.toUpperCase();
    known.set(color, result);
    return result;
  }

  const counter = () => new Map();
  const count = (map, key, weight = 1) => { if (key) map.set(key, (map.get(key) || 0) + weight); };
  const top = (map, limit) => [...map].sort((a, b) => b[1] - a[1]).slice(0, limit);
  const names = (map, limit) => top(map, limit).map(([key]) => key);
  const shares = (map, limit) => {
    const total = [...map.values()].reduce((a, b) => a + b, 0) || 1;
    return top(map, limit).map(([color, n]) => ({ color, percent: Math.round((100 * n) / total) }));
  };
  const family = (value) => value.split(",")[0].trim().replace(/^["']|["']$/g, "");
  const round = (px) => `${Math.round(parseFloat(px) * 10) / 10}px`;

  const visible = (el, style, box) => box.width > 1 && box.height > 1 && style.visibility !== "hidden" && style.opacity !== "0";
  const isButton = (el) => el.matches("button, [role=button], input[type=submit], a[class*=btn i], a[class*=button i]");
  const typeOf = (style) => ({
    font: family(style.fontFamily), size: round(style.fontSize), weight: style.fontWeight,
    line: style.lineHeight === "normal" ? "normal" : String(Math.round((100 * parseFloat(style.lineHeight)) / parseFloat(style.fontSize)) / 100),
    spacing: style.letterSpacing === "normal" ? "0" : round(style.letterSpacing), color: hex(style.color),
  });

  const [backgrounds, texts, accents, borders] = [counter(), counter(), counter(), counter()];
  const [fonts, radii, shadows, spaces] = [counter(), counter(), counter(), counter()];
  const type = {};
  const buttons = counter();
  const layout = { grids: 0, flexRows: 0, sticky: 0 };
  const widths = counter();
  let moving = 0;

  const page = getComputedStyle(document.body);
  const pageColor = hex(page.backgroundColor) || hex(getComputedStyle(document.documentElement).backgroundColor) || "#FFFFFF";
  count(backgrounds, pageColor, innerWidth * Math.max(innerHeight, document.documentElement.scrollHeight) * 0.5);

  for (const el of [...document.body.querySelectorAll("*")].slice(0, MAX_ELEMENTS)) {
    const style = getComputedStyle(el);
    const box = el.getBoundingClientRect();
    if (style.display === "none" || !visible(el, style, box)) continue;
    const area = Math.min(box.width, innerWidth) * box.height;
    const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.data.trim()).join(" ").trim();
    const back = hex(style.backgroundColor);

    if (back) count(backgrounds, back, area);
    if (parseFloat(style.borderTopWidth) > 0 && style.borderTopStyle !== "none") count(borders, hex(style.borderTopColor));
    if (own) {
      count(texts, hex(style.color), own.length);
      count(fonts, family(style.fontFamily), own.length);
      const role = el.closest("h1, h2, h3, nav, button, a, p, li, code")?.localName || "text";
      (type[role] ||= counter());
      count(type[role], JSON.stringify(typeOf(style)), own.length);
    }
    if (isButton(el) && (own || el.textContent.trim())) {
      if (back && back !== pageColor) count(accents, back, 5);
      count(buttons, JSON.stringify({
        background: back || "none", color: hex(style.color), radius: style.borderTopLeftRadius, padding: style.padding,
        border: parseFloat(style.borderTopWidth) ? `${style.borderTopWidth} ${hex(style.borderTopColor)}` : "none",
        size: round(style.fontSize), weight: style.fontWeight,
      }));
    } else if (el.localName === "a" && own) count(accents, hex(style.color));
    if (style.borderTopLeftRadius !== "0px") count(radii, style.borderTopLeftRadius);
    if (style.boxShadow !== "none") count(shadows, style.boxShadow);
    for (const value of [style.paddingTop, style.paddingLeft, style.marginBottom, style.rowGap, style.columnGap]) {
      const px = Math.round(parseFloat(value));
      if (px >= 2 && px <= 200) count(spaces, `${px}px`);
    }
    if (style.display.includes("grid")) layout.grids += 1;
    if (style.display.includes("flex") && style.flexDirection.startsWith("row")) layout.flexRows += 1;
    if (style.position === "sticky" || style.position === "fixed") layout.sticky += 1;
    if (style.maxWidth.endsWith("px") && parseFloat(style.maxWidth) >= 480) count(widths, style.maxWidth);
    if (style.transitionDuration !== "0s" || style.animationName !== "none") moving += 1;
  }

  // The page from top to bottom: its big blocks with their heading and how they are laid out.
  const blocks = [...document.querySelectorAll("header, nav, section, footer, main > div, main > article")]
    .map((el) => [el, el.getBoundingClientRect()])
    .filter(([, box]) => box.height > 40 && box.width > innerWidth * 0.5)
    .sort((a, b) => a[1].top - b[1].top).slice(0, 14)
    .map(([el, box]) => {
      const inside = [...el.querySelectorAll("*")].slice(0, 80).find((child) => getComputedStyle(child).display.includes("grid"));
      const columns = inside ? getComputedStyle(inside).gridTemplateColumns.split(" ").filter((c) => c !== "none").length : 0;
      return {
        block: el.localName, heading: (el.querySelector("h1, h2, h3")?.innerText || "").trim().slice(0, 90),
        height: Math.round(box.height), background: hex(getComputedStyle(el).backgroundColor) || "same", columns: columns || 1,
        images: el.querySelectorAll("img, picture, video, svg").length,
      };
    });

  // The site's own design tokens, when it has them.
  const variables = {};
  for (const sheet of document.styleSheets) {
    let rules = [];
    try { rules = [...sheet.cssRules]; } catch { continue; } // another site's style sheet
    for (const rule of rules) {
      if (!/^(:root|html|body)\b/.test(rule.selectorText || "")) continue;
      for (const name of rule.style) if (name.startsWith("--") && Object.keys(variables).length < 40) variables[name] = rule.style.getPropertyValue(name).trim().slice(0, 80);
    }
  }

  const accentsOnly = new Map([...accents].filter(([color]) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16));
    return Math.max(r, g, b) - Math.min(r, g, b) > 30; // greys are no accent
  }));
  return {
    url: location.href,
    title: document.title || location.hostname,
    dark: [1, 3, 5].reduce((sum, i) => sum + parseInt(pageColor.slice(i, i + 2), 16), 0) < 330,
    colors: { background: shares(backgrounds, 6), text: shares(texts, 5), accent: names(accentsOnly, 5), border: names(borders, 3) },
    fonts: shares(fonts, 4).map(({ color, percent }) => ({ font: color, percent })),
    type: Object.fromEntries(["h1", "h2", "h3", "p", "text", "nav", "a", "button"].filter((role) => type[role])
      .map((role) => [role, JSON.parse(names(type[role], 1)[0])])),
    buttons: names(buttons, 3).map((b) => JSON.parse(b)),
    radius: names(radii, 4), shadows: names(shadows, 3), spacing: names(spaces, 8).sort((a, b) => parseInt(a) - parseInt(b)),
    layout: { ...layout, contentWidth: names(widths, 2), window: innerWidth, blocks },
    animated: moving, variables,
  };
};
