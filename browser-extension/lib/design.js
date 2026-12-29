// The measured design as text: to paste into Claude, SecondMe Code or a document.

export function brief(design) {
  const colors = (list) => list.map((c) => (typeof c === "string" ? c : `${c.color} (${c.percent}%)`)).join(", ") || "none";
  const lines = [
    `# Design notes: ${design.title}`, design.url, "",
    "Use this as inspiration for our own design. Don't copy logos, texts or pictures.", "",
    "## Colours", `- Backgrounds: ${colors(design.colors.background)}`, `- Text: ${colors(design.colors.text)}`,
    `- Accent: ${colors(design.colors.accent)}`, `- Borders: ${colors(design.colors.border)}`, `- Theme: ${design.dark ? "dark" : "light"}`, "",
    "## Type", ...Object.entries(design.type).map(([role, t]) => `- ${role}: ${t.font}, ${t.size}, weight ${t.weight}, line height ${t.line}, ${t.color}`), "",
    "## Shapes and space", `- Radius: ${design.radius.join(", ") || "none"}`, `- Shadows: ${design.shadows.join(" | ") || "none"}`,
    `- Spacing steps: ${design.spacing.join(", ")}`, `- Content width: ${design.layout.contentWidth.join(", ") || "full"}`, "",
    "## Buttons", ...design.buttons.map((b) => `- background ${b.background}, text ${b.color}, radius ${b.radius}, padding ${b.padding}, border ${b.border}, ${b.size}/${b.weight}`), "",
    "## Page from top to bottom", ...design.layout.blocks.map((b, i) => `${i + 1}. ${b.block}${b.heading ? ` "${b.heading}"` : ""}: ${b.height}px high, ${b.columns} column(s), ${b.images} picture(s)`),
  ];
  return lines.join("\n");
}
