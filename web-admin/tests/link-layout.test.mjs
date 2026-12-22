// What every drawing of the link topology must keep to, checked over many generated
// layouts and widths: labels readable and on their own line, lines clear of cards,
// arrows sharing a card's edge evenly and level cards joined level. A label on another
// line is the one thing a crowded drawing may have to give: chains forwarding column to
// column never do, and other layouts are held to how rarely they do now.
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"
import { createServer } from "vite"

const vite = await createServer({
  root: fileURLToPath(new URL("..", import.meta.url)),
  configFile: false,
  optimizeDeps: { noDiscovery: true, include: [] },
  server: { middlewareMode: true, ws: false, watch: null },
})

/** A small seeded generator, so a failing layout can be drawn again. */
function random(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Cards on a grid and hops between them, mostly forward as forwarding chains run; `chained`,
 * only ever to the next column; `tall`, a fleet of up to a dozen cards a column.
 */
function generate(seed, chained, tall) {
  const rand = random(seed)
  const pick = (list) => list[Math.floor(rand() * list.length)]
  const columns = 2 + Math.floor(rand() * 4), rows = (tall ? 8 : 1) + Math.floor(rand() * 4)
  const cells = new Map()
  let n = 0
  for (let c = 0; c < columns; c++) {
    for (let r = 0; r < rows; r++) {
      if (rand() < 0.3) continue
      const start = c === 0 && rand() < 0.4
      cells.set(start ? `l:${++n}` : `n:${++n}`, { c, r })
    }
  }
  const keys = [...cells.keys()]
  const targets = keys.filter((k) => k.startsWith("n:"))
  const edges = []
  for (const from of keys) {
    const s = cells.get(from)
    const forward = targets.filter((k) => (chained ? cells.get(k).c === s.c + 1 : cells.get(k).c > s.c))
    const count = from.startsWith("l:") ? 1 + Math.floor(rand() * 2) : Math.floor(rand() * 3)
    for (let i = 0; i < count; i++) {
      const roll = rand()
      const to = (chained || roll < 0.8) && forward.length ? pick(forward) : chained ? undefined : pick(targets)
      if (!to || to === from || (from.startsWith("l:") && !forward.includes(to))) continue
      const loss = rand() < 0.15 ? Math.floor(rand() * 60) : 0
      edges.push({
        key: `h${edges.length}`, from, to, port: 443, auto: !from.startsWith("l:"),
        listen: from.startsWith("l:") ? undefined : 1000 + edges.length,
        measurer: Number((from.startsWith("l:") ? to : from).slice(2)),
        ping: from.startsWith("l:") ? { task: 1, interval: 60 } : undefined,
        latency: Math.floor(1 + rand() * (rand() < 0.2 ? 900 : 120)), loss, probe: 1, issue: null,
        state: loss >= 50 ? "down" : rand() < 0.1 ? "high" : "ok",
      })
    }
  }
  return { cells, edges }
}

const ROOMS = [0, 1280, 1000, 800]
const SEEDS = 400
/** Labels on another line across the 1,600 drawings of any layout. */
const CROWDED = 30

try {
  const { measure, routeLines, CARD_H, ROW, MERGE } = await vite.ssrLoadModule("/src/features/links/linkLayout.ts")
  const found = new Map()
  const fail = (rule, where) => {
    const list = found.get(rule) ?? []
    list.push(where)
    found.set(rule, list)
  }
  let drawings = 0
  let crowded = 0
  for (const [chained, tall, seeds] of [[true, false, SEEDS], [false, false, SEEDS], [true, true, SEEDS / 8]]) for (let seed = 1; seed <= seeds; seed++) {
    const { cells, edges } = generate(seed, chained, tall)
    for (const room of ROOMS) {
      const { rows, drawn, labelSize, m } = measure(edges, cells, room, false, undefined, tall ? 128 : undefined)
      const { paths } = routeLines(drawn, cells, rows, m, labelSize)
      drawings++
      const where = (key) => `${tall ? "tall " : ""}${chained ? "chained " : ""}seed ${seed} room ${room}${key ? ` hop ${key}` : ""}`
      const card = ({ c, r }) => [m.x[c], m.pad + r * ROW, m.x[c] + m.card, m.pad + r * ROW + CARD_H]
      const segments = paths.map(({ points }) => points.slice(1).map((p, i) => [points[i], p]))
      const boxes = paths.map(({ e, label: [x, y] }) => {
        const w = labelSize(e)
        return [x - w / 2, y - 10, x + w / 2, y + 10]
      })
      const meets = ([x1, y1, x2, y2], [a, b], inset = 0) =>
        Math.max(a[0], b[0]) > x1 + inset && Math.min(a[0], b[0]) < x2 - inset
        && Math.max(a[1], b[1]) > y1 + inset && Math.min(a[1], b[1]) < y2 - inset
      // A turn keeps off the cards beside its gutter, however many share it.
      if (segments.some((list) => list.some(([a, b]) => a[0] === b[0] && Math.abs(a[1] - b[1]) > CARD_H
        && [...cells.values()].some((cell) => { const [x1, , x2] = card(cell); return a[0] > x1 - 4 && a[0] < x2 + 4 && meets(card(cell), [[x1 + 5, a[1]], [x1 + 5, b[1]]]) })))) fail("a turn touches a card", where())
      const overlaps = (a, b) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3]
      const onLine = ([x, y], list) => list.some(([a, b]) =>
        x >= Math.min(a[0], b[0]) - 1 && x <= Math.max(a[0], b[0]) + 1 && y >= Math.min(a[1], b[1]) - 1 && y <= Math.max(a[1], b[1]) + 1)

      paths.forEach(({ e, label }, i) => {
        if (boxes.some((other, j) => j > i && overlaps(boxes[i], other))) fail("labels overlap", where(e.key))
        if ([...cells.values()].some((cell) => overlaps(boxes[i], card(cell)))) fail("a label covers a card", where(e.key))
        // As the router judges it: a line through the text, not just touching the edge.
        if (segments.some((list, j) => j !== i && list.some((s) => meets(boxes[i], s, 2)))) {
          if (chained) fail("a label covers another line", where(e.key))
          else crowded++
        }
        if (!onLine(label, segments[i])) fail("a label is off its own line", where(e.key))
        if (segments[i].some((s) => [...cells.values()].some((cell) => meets(card(cell), s, 1)))) fail("a line runs through a card", where(e.key))
        // Level cards with nothing between are joined within their row.
        const s = cells.get(e.from), t = cells.get(e.to)
        const clear = s.r === t.r && t.c > s.c && ![...cells.values()].some(({ c, r }) => r === s.r && c > s.c && c < t.c)
        if (clear && paths[i].points.some(([, y]) => Math.abs(y - (card(t)[1] + CARD_H / 2)) > CARD_H / 2)) fail("a level hop leaves its row", where(e.key))
      })
      // The arrows into a card's left side share it evenly about its middle; many join one arrow in the middle.
      for (const [key, cell] of cells) {
        const [x, top] = card(cell)
        const ys = paths.filter(({ e, points }) => e.to === key && points.at(-1)[0] === x).map(({ points }) => points.at(-1)[1]).sort((a, b) => a - b)
        const even = ys.map((_, i) => top + CARD_H / 2 + (ys.length >= MERGE ? 0 : (i - (ys.length - 1) / 2) * (CARD_H / (ys.length + 1))))
        if (ys.some((y, i) => Math.abs(y - even[i]) > 4)) fail("arrows do not share the edge evenly", where(key))
      }
    }
  }
  const report = [...found].map(([rule, list]) => `${rule}: ${list.length}, first ${list[0]}`)
  assert.equal(found.size, 0, `of ${drawings} drawings\n${report.join("\n")}`)
  assert.ok(crowded <= CROWDED, `labels on another line in ${crowded} places, up from ${CROWDED}`)
  console.log(`${drawings} generated drawings keep labels readable, lines clear of cards and arrows even`)
} finally {
  await vite.close()
}
