import { MEDAL_LABELS, type Medal } from "@racing/shared";

export interface MedalBadgeOptions {
  /** An unearned tier: the Medal's silhouette as an empty slot, drawn in currentColor. */
  empty?: boolean;
  /** Hidden from assistive technology, for where nearby text already names the Medal. */
  decorative?: boolean;
}

interface Insignia {
  highlight: string;
  light: string;
  metal: string;
  shade: string;
  enamel: string;
  symbol: string;
  bevel: string;
}

const INSIGNIA: Record<Medal, Insignia> = {
  bronze: {
    highlight: "#ffedd5",
    light: "#ffbc86",
    metal: "#e57540",
    shade: "#873521",
    enamel: "#421d18",
    symbol: "M32 17 36 25 45 26.5 38.5 33 40 42 32 37.5 24 42 25.5 33 19 26.5 28 25Z",
    bevel:
      "M32 17V30L36 25ZM45 26.5 32 30 38.5 33ZM40 42 32 30V37.5ZM24 42 32 30 25.5 33ZM19 26.5 32 30 28 25Z",
  },
  silver: {
    highlight: "#ffffff",
    light: "#dcf6ff",
    metal: "#a4bfdc",
    shade: "#59749f",
    enamel: "#192c48",
    symbol: "M37 15 20 32H29L26 45 45 25H35Z",
    bevel: "M37 15 32 29 35 25ZM20 32 32 29 29 32ZM45 25 32 29 26 45Z",
  },
  gold: {
    highlight: "#fffcd4",
    light: "#ffec78",
    metal: "#ffb50d",
    shade: "#b76306",
    enamel: "#48200a",
    symbol: "M19 22 26 27 32 17 38 27 45 22 41 35H23ZM23 37H41V40H23Z",
    bevel: "M19 22 26 27 23 35ZM32 17V35L38 27ZM45 22 38 27 41 35ZM32 37H41V40H32Z",
  },
  author: {
    highlight: "#f8ffff",
    light: "#5cfaf8",
    metal: "#a98aff",
    shade: "#6540db",
    enamel: "#23134e",
    symbol: "M18 27 25 19H39L46 27 32 43Z",
    bevel: "M25 19 27 27H18Z",
  },
};

const SHIELD = "M32 5 52 15V34Q52 46 32 58Q12 46 12 34V15Z";
const WING = "M.5 11 18 18V26L5 20ZM3 22 18 28V35L7 30ZM6 32 18 37V44L10 39Z";
const WINGS = `<path d="${WING}"/><path d="${WING}" transform="translate(64) scale(-1 1)"/>`;

const GEM = `
  <path fill="#5be4ff" d="M18 27H27L32 43ZM32 19 37 27H27Z"/>
  <path fill="#ffa8ff" d="M32 19H39L37 27ZM37 27H46L32 43Z"/>
  <path fill="#fff" d="M25 19H32L27 27ZM39 19 46 27H37ZM27 27H32L32 43Z"/>
  <path fill="#c5e4ff" d="M32 27H37L32 43Z"/>
  <path class="medal-sparkle" fill="#fff" d="M49 6 50 13 56 14 50 15 49 22 48 15 42 14 48 13Z"/>
  <path class="medal-sparkle" fill="#fff" d="M18 39 19 44 24 45 19 46 18 51 17 46 12 45 17 44Z"/>`;

// Several copies of a tier can share a page. Keep gradient and clip ids unique.
let serial = 0;

function insignia(medal: Medal, id: string): string {
  const { highlight, light, metal, shade, enamel, symbol, bevel } = INSIGNIA[medal];

  // Strip the indentation so a badge adds no whitespace to its parent's textContent.
  return `<defs>
    <linearGradient id="${id}-rim" x2=".32" y2="1">
      <stop stop-color="${highlight}"/><stop offset=".21" stop-color="${light}"/>
      <stop offset=".46" stop-color="${metal}"/><stop offset=".49" stop-color="${shade}"/>
      <stop offset=".7" stop-color="${metal}"/><stop offset=".84" stop-color="${highlight}"/>
      <stop offset=".9" stop-color="${light}"/><stop offset="1" stop-color="${metal}"/>
    </linearGradient>
    <linearGradient id="${id}-stamp" x2=".14" y2="1">
      <stop stop-color="${highlight}"/><stop offset=".46" stop-color="${light}"/>
      <stop offset=".47" stop-color="${metal}"/><stop offset="1" stop-color="${light}"/>
    </linearGradient>
    <linearGradient id="${id}-face" x2=".4" y2="1">
      <stop stop-color="${shade}"/><stop offset=".54" stop-color="${enamel}"/><stop offset="1" stop-color="#100f1e"/>
    </linearGradient>
    <linearGradient id="${id}-shine">
      <stop stop-color="white" stop-opacity="0"/><stop offset=".5" stop-color="white" stop-opacity=".9"/><stop offset="1" stop-color="white" stop-opacity="0"/>
    </linearGradient>
    <clipPath id="${id}-clip"><path d="${SHIELD}"/></clipPath>
  </defs>
  <g stroke-linejoin="round">
    <g fill="url(#${id}-rim)" stroke="${light}" stroke-width=".55">${WINGS}</g>
    <path d="M.5 11 12 15.6V18ZM63.5 11 52 15.6V18ZM3 22 12 25.6V28ZM61 22 52 25.6V28Z" fill="${highlight}" opacity=".85"/>
    <path d="${SHIELD}" fill="${shade}" stroke="#070b11" stroke-width="1.8" transform="translate(0 1.8)"/>
    <path d="${SHIELD}" fill="url(#${id}-rim)" stroke="${light}" stroke-width=".85"/>
    <path d="M12 15 32 5V10L16 18ZM32 58V51Q48 42 48 34L52 34Q52 46 32 58" fill="${highlight}" opacity=".6"/>
    <path d="M52 15V34L48 34V18ZM32 58V51Q16 42 16 34L12 34Q12 46 32 58" fill="${shade}" opacity=".7"/>
    <path d="M32 10 48 18V34Q48 43 32 51Q16 43 16 34V18Z" fill="url(#${id}-face)" stroke="${enamel}" stroke-width="1.4"/>
    <path d="M32 11 47 18.5V34Q47 42 32 50Q17 42 17 34V18.5Z" fill="none" stroke="url(#${id}-rim)" stroke-width=".7"/>
    <path d="M14 17 32 8 50 17M14 34Q14 44 32 54Q50 44 50 34" stroke="${highlight}" stroke-width=".5" fill="none" opacity=".8"/>
    <path d="M17 18.5 32 11 44 17 17 32Z" fill="#fff" opacity=".06"/>
    <path d="${symbol}" fill="${shade}" transform="translate(0 1.5)"/>
    <path d="${symbol}" fill="url(#${id}-stamp)" stroke="${highlight}" stroke-width=".4"/>
    <path d="${bevel}" fill="${shade}" opacity=".55"/>
  </g>
  ${medal === "author" ? GEM : ""}
  <g clip-path="url(#${id}-clip)">
    <g transform="rotate(24 32 32)"><rect class="medal-shine" x="1" y="-8" width="10" height="80" fill="url(#${id}-shine)" opacity="0"/></g>
  </g>`.replace(/>\s+</g, "><");
}

/** Winged shields with a stamped star, lightning bolt, crown or faceted gem. */
export function medalBadge(
  medal: Medal,
  className = "",
  { empty = false, decorative = false }: MedalBadgeOptions = {},
): string {
  const label = `${MEDAL_LABELS[medal]} medal${empty ? " (not earned)" : ""}`;
  const a11y = decorative ? 'aria-hidden="true"' : `role="img" aria-label="${label}"`;
  const classes = ["medal-badge", `medal-${medal}`, empty ? "medal-empty" : "", className]
    .filter(Boolean)
    .join(" ");
  const body = empty
    ? `<g fill="currentColor" opacity=".5">${WINGS}<path d="${INSIGNIA[medal].symbol}"/></g><path d="${SHIELD}" fill="none" stroke="currentColor" stroke-width="2"/>`
    : insignia(medal, `medal-${++serial}`);
  return `<svg class="${classes}" viewBox="0 0 64 64" ${a11y}>${body}</svg>`;
}
