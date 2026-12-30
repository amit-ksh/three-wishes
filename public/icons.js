// Drawn for this app, in lines on a field of 24 by 24
const LINES = {
  plus: "M12 5v14M5 12h14",
  spark: "M12 3l2 6.500 6.500 2.500-6.500 2.500-2 6.500-2-6.500L3.500 12 10 9.500z",
  box: "M4 8l8-4 8 4v8l-8 4-8-4zM4 8l8 4 8-4M12 12v8",
  mic: "M9 6a3 3 0 0 1 6 0v5a3 3 0 0 1-6 0zM5.500 11a6.500 6.500 0 0 0 13 0M12 17.500V21",
  stop: "M7 7h10v10H7z",
  clip: "M20 11l-8 8a5 5 0 0 1-7-7l8.500-8.500a3.300 3.300 0 0 1 4.700 4.700L10 16.500a1.600 1.600 0 0 1-2.300-2.300L15 7",
  send: "M12 20V5M5.500 11.500L12 5l6.500 6.500",
  search: "M4 10.500a6.500 6.500 0 1 0 13 0 6.500 6.500 0 0 0-13 0M15.500 15.500L20 20",
  out: "M10 4H5v16h5M9.500 12H20M16 8l4 4-4 4",
  person: "M8 8a4 4 0 1 0 8 0 4 4 0 0 0-8 0M4.500 20a7.500 7.500 0 0 1 15 0",
  file: "M6 3h8l4 4v14H6zM14 3v4h4",
  folder: "M3 6h6l2 2.500h10V19H3z",
  open: "M14 4h6v6M20 4l-9 9M18 14v6H4V6h6",
  again: "M20 5v5h-5M19.500 10A8 8 0 1 0 20 14",
  back: "M9 6L4 11l5 5M4 11h10a5.500 5.500 0 0 1 0 11h-2",
  run: "M4 5h16v14H4zM7.500 9.500l3 2.500-3 2.500M12.500 15H16",
  eye: "M2.500 12S6 5.500 12 5.500 21.500 12 21.500 12 18 18.500 12 18.500 2.500 12 2.500 12zM9.500 12a2.500 2.500 0 1 0 5 0 2.500 2.500 0 0 0-5 0",
  pen: "M4 20l1-4.500L16 4.500l3.500 3.500-11 11zM13.500 7l3.500 3.500",
  globe: "M3.500 12a8.500 8.500 0 1 0 17 0 8.500 8.500 0 0 0-17 0M3.500 12h17M12 3.500c5 5 5 12 0 17-5-5-5-12 0-17",
  clock: "M3.500 12a8.500 8.500 0 1 0 17 0 8.500 8.500 0 0 0-17 0M12 7v5l3.500 2",
  check: "M5 12.500l4.500 4.500L19 7.500",
  mail: "M3 6h18v12H3zM3 7l9 7 9-7",
  lock: "M6 11h12v9H6zM8.500 11V7.500a3.500 3.500 0 0 1 7 0V11",
  save: "M12 4v11M7 10.500l5 5 5-5M4.500 20h15",
  upload: "M12 16V5M7 9.500l5-5 5 5M4.500 20h15",
  window: "M3.500 5h17v14h-17zM3.500 9.500h17",
  book: "M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3zM5 17a3 3 0 0 1 3-3h11",
  phone: "M7.500 3h9v18h-9zM11 18h2",
  chart: "M4 4v16h16M8 16v-4M12.500 16V8M17 16v-6",
  wrench: "M20 7.500a5 5 0 0 1-6.500 5L7 19a2 2 0 0 1-3-3l6.500-6.500a5 5 0 0 1 6-6.500l-3 3 2.500 2.500z",
  play: "M8 5l11 7-11 7z",
  code: "M9 7l-5 5 5 5M15 7l5 5-5 5",
  copy: "M9 9h11v11H9zM5 15H4V4h11v1",
};
const SVG = "http://www.w3.org/2000/svg";

export function icon(name) {
  const drawn = document.createElementNS(SVG, "svg");
  drawn.setAttribute("viewBox", "0 0 24 24");
  drawn.setAttribute("class", "icon");
  drawn.setAttribute("aria-hidden", "true");
  const line = document.createElementNS(SVG, "path");
  line.setAttribute("d", LINES[name]);
  drawn.append(line);
  return drawn;
}
/** Puts them where a page says data-icon */
for (const node of document.querySelectorAll("[data-icon]")) node.prepend(icon(node.dataset.icon));
