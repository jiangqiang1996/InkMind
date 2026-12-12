// 导入编码检测（单一真源）：BOM 探测 → 严格解码候选序列 → latin1 可逆回退。
// 规则全文见仓库根 AGENTS.md §3 的「外部小说导入」段。
// 纯函数（只吃 Buffer、只出字符串），主进程收编层与单测共用。
// 为什么必须有严格解码：latin1 能「解码成功」任何字节，GBK 文本被按 utf-8 读即为乱码且无任何报错。
// TextDecoder 的 fatal:true 会拒绝非法字节序列，是本模块的主闸门。

/** 探测结果：encoding 为后续所有阶段必须复用的解码标签（行号对齐的前提）。 */
interface DecodedText {
  text: string
  encoding: string
  /** 解码是否被证明为字节级可逆（UTF-8 往返 / latin1 双射 / BOM 权威） */
  provablyLossless: boolean
}

interface DecodeOptions {
  /** 严格解码候选序列（constants novelImport.encodings 传入） */
  candidates: readonly string[]
  /** CJK 占比下限：低于此值的解码结果判为乱码，继续试下一候选（constants novelImport.decode.cjkRatioFloor） */
  cjkRatioFloor: number
}

interface BomProbe {
  encoding: string
  /** BOM 字节长度 */
  length: number
}

function probeBom(bytes: Uint8Array): BomProbe | null {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { encoding: 'utf-8', length: 3 }
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { encoding: 'utf-16le', length: 2 }
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { encoding: 'utf-16be', length: 2 }
  }
  return null
}

function decoder(label: string, fatal: boolean): TextDecoder {
  return new TextDecoder(label, { fatal, ignoreBOM: false })
}

/**
 * CJK 族文本字符判定（单一真源）：ASCII 可见字符 + 汉字（含扩展与兼容区）+ 假名 +
 * 谚文 + 注音 + CJK 标点与全 / 半角形式。
 *
 * 「CJK」按字面覆盖中日韩三种语言：只认汉字会让纯假名 / 谚文文本的可打印占比趋近 0，
 * 于是 UTF-8 日文 / 韩文被二进制闸门当素材归档，声明支持的 shift_jis 解码也会被占比闸门
 * 拒成乱码。符号区（♫、€ 等）刻意不计——那是错解码乱码的典型落点，计入会削弱闸门。
 */
export function isCjkTextChar(code: number): boolean {
  return (code >= 0x20 && code <= 0x7e) ||   // ASCII 可见
    (code >= 0x1100 && code <= 0x11ff) ||   // 谚文字母
    (code >= 0x2e80 && code <= 0x2fdf) ||   // CJK 部首 / 康熙部首
    (code >= 0x3000 && code <= 0x303f) ||   // CJK 标点
    (code >= 0x3040 && code <= 0x30ff) ||   // 平假名 / 片假名
    (code >= 0x3100 && code <= 0x31bf) ||   // 注音 / 谚文兼容字母
    (code >= 0x31c0 && code <= 0x31ff) ||   // CJK 笔画 / 片假名语音扩展
    (code >= 0x3200 && code <= 0x33ff) ||   // 带圈 CJK / CJK 兼容
    (code >= 0x3400 && code <= 0x4dbf) ||   // 统一表意文字扩展 A
    (code >= 0x4e00 && code <= 0x9fff) ||   // 统一表意文字
    (code >= 0xa960 && code <= 0xa97f) ||   // 谚文字母扩展 A
    (code >= 0xac00 && code <= 0xd7ff) ||   // 谚文音节 + 扩展 B
    (code >= 0xf900 && code <= 0xfaff) ||   // 兼容表意文字
    (code >= 0xfe30 && code <= 0xfe4f) ||   // CJK 兼容形式
    (code >= 0xff00 && code <= 0xffef) ||   // 全角 / 半角（含半角假名与谚文）
    (code >= 0x20000 && code <= 0x2fa1f) || // 扩展 B–F / 兼容补充
    (code >= 0x30000 && code <= 0x323af)    // 扩展 G / H
}

/**
 * CJK 族占比：文本字符（见 isCjkTextChar）占「非空白字符」的比例。
 * 用途：gb18030 与 big5 互为超集的一部分，fatal 解码都可能成功，误判会产出乱码。
 * 该比例把文本与错解码乱码区分开（真乱码大量落在符号区与私用区）；注意它不区分
 * 同为汉字的错码结果——候选序列的先后仍是那类歧义的最终裁决（默认中文优先）。
 */
export function cjkRatio(text: string): number {
  let total = 0
  let cjk = 0
  for (const char of text) {
    if (/\s/.test(char)) continue
    total += 1
    if (isCjkTextChar(char.codePointAt(0) ?? 0)) cjk += 1
  }
  if (total === 0) return 0
  return cjk / total
}

/** UTF-8 严格解码 + 字节往返校验（唯一能完全证明可逆的候选）。 */
function tryUtf8(bytes: Uint8Array): DecodedText | null {
  const body = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes
  let text: string
  try {
    text = decoder('utf-8', true).decode(body)
  } catch {
    return null
  }
  // 往返：UTF-8 重新编码必须与去 BOM 后的原始字节逐字节相等
  const roundTrip = new TextEncoder().encode(text)
  if (roundTrip.length !== body.length) return null
  for (let i = 0; i < roundTrip.length; i += 1) {
    if (roundTrip[i] !== body[i]) return null
  }
  return {
    text,
    encoding: 'utf-8',
    provablyLossless: true,
  }
}

/** UTF-16 BOM 分支：权威判定（BOM 即标记），去 BOM 后严格解码。
 *  奇数字节或孤立代理对会被 fatal 解码拒绝（TypeError）——按解码失败处理返回 null，
 *  交回主入口的候选序列/latin1 回退，不让异常穿透整次导入。 */
function tryBomUtf16(bytes: Uint8Array, bom: BomProbe): DecodedText | null {
  const body = bytes.subarray(bom.length)
  let text: string
  try {
    // TextDecoder 的 utf-16le / utf-16be 恒忽略 BOM；这里 body 已剥离，直接严格解码
    text = decoder(bom.encoding, true).decode(body)
  } catch {
    return null
  }
  const roundTrip = utf16Encode(text, bom.encoding)
  return {
    text,
    encoding: bom.encoding,
    provablyLossless: bytesEqual(roundTrip, body),
  }
}

/** 最小 UTF-16 编码器（TextEncoder 只支持 UTF-8，往返校验需要自己写）。
 *  代理对：code 与 next 本身就是高低码元，直接按序写入即可（不得由码点反算，反算会得到错码元）。
 *  输出长度恒为 text.length * 2 字节，直接预分配避免 number[] 中转（大文件下内存放大）。 */
function utf16Encode(text: string, encoding: string): Uint8Array {
  const little = encoding === 'utf-16le'
  const out = new Uint8Array(text.length * 2)
  let offset = 0
  const push = (unit: number): void => {
    out[offset] = little ? unit & 0xff : unit >> 8
    out[offset + 1] = little ? unit >> 8 : unit & 0xff
    offset += 2
  }
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        push(code)
        push(next)
        i += 1
        continue
      }
    }
    push(code)
  }
  return out
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) if (left[i] !== right[i]) return false
  return true
}

/**
 * latin1 回退：逐字节映射到同码位的码点。
 * 不用 TextDecoder('latin1')——WHATWG 把 latin1 标签解析为 windows-1252，0x80-0x9F 会被重映射
 * （0x80 → U+20AC 欧元），字节信息不可逆。逐字节 fromCharCode 才是真正的双射。
 */
function latin1Bijection(bytes: Uint8Array): string {
  let out = ''
  // 分块构造，避免超长文本的单次拼接开销
  const CHUNK = 4096
  for (let start = 0; start < bytes.length; start += CHUNK) {
    const end = Math.min(bytes.length, start + CHUNK)
    let piece = ''
    for (let i = start; i < end; i += 1) piece += String.fromCharCode(bytes[i])
    out += piece
  }
  return out
}

/**
 * 编码探测与解码主入口。
 * 顺序：BOM → utf-8（往返证明）→ 候选序列严格解码（fatal + CJK 占比闸门）→ latin1 双射回退。
 * latin1 分支字节零丢失（双射），只是渲染为乱码，故 provablyLossless 为真。
 */
export function detectAndDecode(bytes: Uint8Array, options: DecodeOptions): DecodedText {
  if (bytes.length === 0) {
    return { text: '', encoding: 'utf-8', provablyLossless: true }
  }

  const bom = probeBom(bytes)
  if (bom) {
    if (bom.encoding === 'utf-8') {
      const utf8 = tryUtf8(bytes)
      if (utf8) return utf8
    } else {
      const utf16 = tryBomUtf16(bytes, bom)
      if (utf16) return utf16
    }
    // BOM 存在但解码失败：按无 BOM 的候选序列继续（BOM 可能是巧合字节）
  }

  const utf8 = tryUtf8(bytes)
  if (utf8) return utf8

  for (const label of options.candidates) {
    const normalized = label.toLowerCase()
    if (normalized === 'utf-8' || normalized === 'utf8') continue
    if (normalized === 'utf-16le' || normalized === 'utf-16be') continue
    let text: string
    try {
      text = decoder(normalized, true).decode(bytes)
    } catch {
      continue
    }
    // CJK 占比闸门：全角假名 / 谚文等非中文语种占比会偏低，对语种无假设时放宽到 0
    if (options.cjkRatioFloor > 0 && cjkRatio(text) < options.cjkRatioFloor) continue
    // 重新严格解码一次即可确认无替换字符残留（fatal 已保证），记录是否证明可逆
    return {
      text,
      encoding: normalized,
      provablyLossless: false,
    }
  }

  return {
    text: latin1Bijection(bytes),
    encoding: 'latin1',
    provablyLossless: true,
  }
}
