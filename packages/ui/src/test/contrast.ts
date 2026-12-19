/**
 * The WCAG contrast ratio of an element's text (or its pseudo-element's)
 * against the background behind it, from computed styles: for text the
 * accessibility check leaves for review, such as a line number too short for
 * axe to judge or generated content it does not read. Background images are
 * ignored; each ancestor's background colour is composited over the next.
 */
export function textContrast(element: Element, pseudo?: "::before" | "::after"): number {
  const background = [element, ...ancestors(element)]
    .map((each) => rgba(getComputedStyle(each).backgroundColor))
    .reduceRight(over, [255, 255, 255, 1])
  const text = over(background, rgba(getComputedStyle(element, pseudo).color))
  const [lighter, darker] = [luminance(text), luminance(background)].toSorted((a, b) => b - a)
  return (lighter! + 0.05) / (darker! + 0.05)
}

type Rgba = readonly [number, number, number, number]

function* ancestors(element: Element) {
  for (let each = element.parentElement; each; each = each.parentElement) yield each
}

// A canvas resolves any CSS colour (oklch included) to sRGB.
const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!
function rgba(color: string): Rgba {
  context.clearRect(0, 0, 1, 1)
  context.fillStyle = color
  context.fillRect(0, 0, 1, 1)
  const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data
  return [r!, g!, b!, a! / 255]
}

/** `top` composited over `bottom`, which is opaque. */
function over(bottom: Rgba, top: Rgba): Rgba {
  const mix = (i: 0 | 1 | 2) => top[i] * top[3] + bottom[i] * (1 - top[3])
  return [mix(0), mix(1), mix(2), 1]
}

const linear = (v: number) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
const luminance = ([r, g, b]: Rgba) => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
