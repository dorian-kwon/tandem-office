const MIN_OUTLINE_LEVEL = 1
const MAX_OUTLINE_LEVEL = 10
/**
 * Deepest outline level a paragraph is given by its own paragraph shape alone. The engine's
 * outline list stops there (see HIGH_OUTLINE_STYLE_RE), so a deeper level without its
 * `개요 9`/`개요 10` style would drop the heading out of the outline.
 */
const MAX_DIRECT_OUTLINE_LEVEL = 8
/** Levels of a numbered (문단 번호) paragraph, as the paragraph shape dialog lists them. */
export const MAX_NUMBER_LEVEL = 7

// Engine `getOutlineNavigation()` caps native outline reporting at level 8 (paraLevel 0..7);
// match levels 9 and 10 via style name + `getParaPropertiesAt` so 1..10 round-trip cleanly.
const HIGH_OUTLINE_STYLE_RE = /^(?:개요|Outline)\s+(9|10)$/

function buildDefaultOutlineStyleMap() {
  const map = {}
  for (let level = MIN_OUTLINE_LEVEL; level <= MAX_OUTLINE_LEVEL; level++) {
    map[`제목 ${level}`] = level
    map[`Heading ${level}`] = level
  }
  return Object.freeze(map)
}

export const DEFAULT_OUTLINE_STYLE_MAP = buildDefaultOutlineStyleMap()

function tryOr(fn, fallback) {
  try {
    return fn()
  } catch {
    return fallback
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

const CANONICAL_OUTLINE_STYLE_RE = /^(?:개요|Outline)\s*(\d{1,2})$/

/**
 * The level a style is named for (`개요 3`, `Outline 3`), or null. The name says what the
 * style is for; whether it still gives that level is read from its paragraph shape.
 */
function canonicalOutlineStyleLevel(style) {
  for (const name of [style?.name, style?.englishName]) {
    const match = typeof name === 'string' ? CANONICAL_OUTLINE_STYLE_RE.exec(name.trim()) : null
    if (!match) continue
    const level = Number(match[1])
    if (level >= MIN_OUTLINE_LEVEL && level <= MAX_OUTLINE_LEVEL) return level
  }
  return null
}

function headOf(props) {
  if (!props || typeof props !== 'object') return null
  const headType = typeof props.headType === 'string' ? props.headType : 'None'
  const paraLevel = Number.isInteger(props.paraLevel) ? props.paraLevel : 0
  return { headType, paraLevel }
}

/**
 * How one outline (개요) or numbered (번호) paragraph moves a level, read from what the
 * document already says instead of from a style's name:
 *
 * - the paragraph's own level is its paragraph shape's (`head`), whatever its style is called;
 * - when the paragraph's style is what gives it that level, it moves to the style that gives
 *   the next one: `개요 N` to `개요 N±1`, a style of the level mapping to the style mapped
 *   there, any other style to the document's own style of that level;
 * - otherwise (the level was set on the paragraph itself, or no such style exists) only the
 *   paragraph's level changes and its style stays.
 *
 * `styles` are the document's paragraph styles (with `paraShapeId`), `headOfStyle(id)` the
 * engine's description of a style's paragraph shape (`getStyleDetail(id).paraProps`). Returns `{ ok: true, headType, fromLevel, toLevel, style }` with
 * `style` the style to apply or null, or `{ ok: false, reason }`.
 */
export function planHeadLevelChange({ head, style, styles, headOfStyle, delta, styleMap }) {
  if (delta !== 1 && delta !== -1) return { ok: false, reason: 'unsupported_place' }
  const own = headOf(head)
  if (!own || (own.headType !== 'Outline' && own.headType !== 'Number')) {
    return { ok: false, reason: 'not_found' }
  }
  const fromLevel = own.paraLevel + 1
  const toLevel = fromLevel + delta
  const deepest = own.headType === 'Outline' ? MAX_OUTLINE_LEVEL : MAX_NUMBER_LEVEL
  if (toLevel < MIN_OUTLINE_LEVEL || toLevel > deepest) {
    return { ok: false, reason: 'level_out_of_range', fromLevel, targetLevel: toLevel }
  }

  const list = Array.isArray(styles) ? styles : []
  // The engine describes a style by the first paragraph that wears it when that paragraph
  // is a numbered one, so a level set on that paragraph reads as the style's. The style
  // list names the style's own shape: a description of another shape is not the style's,
  // and then only a name the engine itself reads the level from (`개요 N`) says it.
  const styleHead = (candidate) => {
    const described = tryOr(() => headOfStyle?.(candidate.id), null)
    const own = headOf(described)
    const itsOwn =
      !Number.isInteger(candidate.paraShapeId) ||
      !Number.isInteger(described?.paraShapeId) ||
      described.paraShapeId === candidate.paraShapeId
    if (own && itsOwn) return own
    const named = canonicalOutlineStyleLevel(candidate)
    return named === null ? null : { headType: 'Outline', paraLevel: named - 1 }
  }
  const gives = (candidate, level) => {
    const candidateHead = styleHead(candidate)
    return candidateHead?.headType === 'Outline' && candidateHead.paraLevel + 1 === level
  }

  const needsNamedStyle = own.headType === 'Outline' && toLevel > MAX_DIRECT_OUTLINE_LEVEL
  let target = null
  const current = style ? (list.find((s) => s.id === style.id) ?? null) : null
  if (own.headType === 'Outline' && current && gives(current, fromLevel)) {
    if (needsNamedStyle) {
      target = list.find(
        (s) =>
          Number(HIGH_OUTLINE_STYLE_RE.exec(s.name || s.englishName)?.[1]) === toLevel &&
          gives(s, toLevel),
      )
    } else if (canonicalOutlineStyleLevel(current) === fromLevel) {
      target = list.find((s) => canonicalOutlineStyleLevel(s) === toLevel && gives(s, toLevel))
    } else {
      const currentName = current.name || current.englishName
      const mapped =
        isPlainObject(styleMap) && Object.prototype.hasOwnProperty.call(styleMap, currentName)
      if (mapped) {
        target = list.find(
          (s) => s.id !== current.id && styleMap[s.name] === toLevel && gives(s, toLevel),
        )
      }
      target ??= list.find(
        (s) => s.id !== current.id && canonicalOutlineStyleLevel(s) === null && gives(s, toLevel),
      )
    }
  }
  target ??= null

  if (!target && needsNamedStyle) {
    return {
      ok: false,
      reason: 'missing_style_in_doc',
      styleName: `개요 ${toLevel}`,
      fromLevel,
      targetLevel: toLevel,
    }
  }
  return {
    ok: true,
    headType: own.headType,
    fromLevel,
    toLevel,
    style: target ? { id: target.id, name: target.name || target.englishName || '' } : null,
  }
}
