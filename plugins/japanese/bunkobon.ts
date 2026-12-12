import { fetchApi, fetchFile } from '@libs/fetch';
import { storage } from '@libs/storage';
import { Plugin } from '@/types/plugin';
import { defaultCover } from '@libs/defaultCover';
import { FilterTypes, Filters } from '@libs/filterInputs';
import { NovelStatus } from '@libs/novelStatus';

const SITE = 'https://bunkobon.moe';
const API = SITE + '/api';
const PAGE_SIZE = 40;

type CatalogItem = {
  path?: string;
  cat?: string;
  title?: string;
  ranobedbId?: number;
  date?: string;
  genres?: string[];
  tags?: string[];
  lang?: string;
};

type CatalogResponse = {
  items?: CatalogItem[];
  total?: number;
};

type RecentResponse = {
  uploads?: Record<
    string,
    {
      book_id?: number;
      series_id?: number;
      uploaded_at?: string;
      lang?: string;
      title?: string;
    }
  >;
};

type SeriesBook = {
  id?: number;
  title?: string;
  title_orig?: string;
  sort_order?: number;
  c_release_date?: number;
};

type SeriesResponse = {
  id?: number;
  title?: string;
  title_orig?: string;
  publication_status?: string;
  book_description?: { description?: string; description_ja?: string };
  books?: SeriesBook[];
  staff?: { role_type?: string; name?: string; romaji?: string }[];
  tags?: { name?: string; ttype?: string }[];
  availableLanguages?: string[];
};

// ---------------------------------------------------------------------------
// Minimal EPUB reader: base64 -> bytes -> ZIP entries -> DEFLATE inflate.
// The plugin sandbox has no zip library, and bunkobon serves whole volumes
// as EPUB files, so the pieces below extract just the text documents.
// ---------------------------------------------------------------------------

const B64_TABLE: Int16Array = (() => {
  const table = new Int16Array(128).fill(-1);
  const chars =
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (let i = 0; i < chars.length; i++) table[chars.charCodeAt(i)] = i;
  return table;
})();

function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/[^A-Za-z0-9+/=]/g, '');
  let padding = 0;
  if (clean.endsWith('==')) padding = 2;
  else if (clean.endsWith('=')) padding = 1;
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4) - padding);
  let o = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = B64_TABLE[clean.charCodeAt(i)];
    const c1 = B64_TABLE[clean.charCodeAt(i + 1)];
    const c2 = i + 2 < clean.length ? B64_TABLE[clean.charCodeAt(i + 2)] : -1;
    const c3 = i + 3 < clean.length ? B64_TABLE[clean.charCodeAt(i + 3)] : -1;
    const triple =
      ((c0 & 63) << 18) |
      ((c1 & 63) << 12) |
      ((c2 < 0 ? 0 : c2 & 63) << 6) |
      (c3 < 0 ? 0 : c3 & 63);
    if (o < out.length) out[o++] = (triple >> 16) & 255;
    if (o < out.length) out[o++] = (triple >> 8) & 255;
    if (o < out.length) out[o++] = triple & 255;
  }
  return out;
}

function utf8Decode(bytes: Uint8Array): string {
  let out = '';
  const units: number[] = [];
  const flush = () => {
    if (units.length) {
      out += String.fromCharCode.apply(
        null,
        units as unknown as number[],
      );
      units.length = 0;
    }
  };
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i++];
    let cp = 0;
    if (b0 < 0x80) {
      cp = b0;
    } else if (b0 < 0xe0) {
      cp = ((b0 & 31) << 6) | (bytes[i++] & 63);
    } else if (b0 < 0xf0) {
      cp = ((b0 & 15) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
    } else {
      cp =
        ((b0 & 7) << 18) |
        ((bytes[i++] & 63) << 12) |
        ((bytes[i++] & 63) << 6) |
        (bytes[i++] & 63);
    }
    if (cp < 0x10000) {
      units.push(cp);
    } else {
      cp -= 0x10000;
      units.push(0xd800 + (cp >> 10), 0xdc00 + (cp & 1023));
    }
    if (units.length >= 8192) flush();
  }
  flush();
  return out;
}

class BitReader {
  bitbuf = 0;
  bitcnt = 0;
  pos = 0;
  constructor(private data: Uint8Array) {}
  bits(need: number): number {
    while (this.bitcnt < need) {
      this.bitbuf |=
        (this.pos < this.data.length ? this.data[this.pos++] : 0) <<
        this.bitcnt;
      this.bitcnt += 8;
    }
    const val = this.bitbuf & ((1 << need) - 1);
    this.bitbuf >>>= need;
    this.bitcnt -= need;
    return val;
  }
  alignToByte(): void {
    const used = this.pos * 8 - this.bitcnt;
    this.pos = Math.floor(used / 8) + (used % 8 ? 1 : 0);
    this.bitbuf = 0;
    this.bitcnt = 0;
  }
  byteAt(index: number): number {
    return index < this.data.length ? this.data[index] : 0;
  }
}

type Huffman = { counts: number[]; symbols: number[] };

function buildHuffman(lengths: number[], count: number): Huffman {
  const counts = new Array<number>(16).fill(0);
  for (let i = 0; i < count; i++) counts[lengths[i]]++;
  counts[0] = 0;
  const offs = new Array<number>(16).fill(0);
  for (let i = 1; i < 16; i++) offs[i] = offs[i - 1] + counts[i - 1];
  const symbols = new Array<number>(count);
  for (let i = 0; i < count; i++) {
    if (lengths[i] !== 0) symbols[offs[lengths[i]]++] = i;
  }
  return { counts, symbols };
}

function huffDecode(reader: BitReader, h: Huffman): number {
  let code = 0;
  let first = 0;
  let index = 0;
  for (let len = 1; len <= 15; len++) {
    code |= reader.bits(1);
    const count = h.counts[len];
    if (code - count < first) return h.symbols[index + (code - first)];
    index += count;
    first = (first + count) << 1;
    code <<= 1;
  }
  return -1;
}

const LENGTH_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67,
  83, 99, 115, 131, 163, 195, 227, 258,
];
const LENGTH_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5,
  5, 5, 5, 0,
];
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513,
  769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10,
  11, 11, 12, 12, 13, 13,
];

function inflateBlock(
  reader: BitReader,
  out: number[],
  lit: Huffman,
  dist: Huffman,
): boolean {
  for (;;) {
    const symbol = huffDecode(reader, lit);
    if (symbol < 0) return false;
    if (symbol < 256) {
      out.push(symbol);
    } else if (symbol === 256) {
      return true;
    } else {
      const lenIndex = symbol - 257;
      if (lenIndex >= 29) return false;
      const length =
        LENGTH_BASE[lenIndex] + reader.bits(LENGTH_EXTRA[lenIndex]);
      const distSymbol = huffDecode(reader, dist);
      if (distSymbol < 0 || distSymbol >= 30) return false;
      const distance =
        DIST_BASE[distSymbol] + reader.bits(DIST_EXTRA[distSymbol]);
      if (distance > out.length) return false;
      let from = out.length - distance;
      for (let i = 0; i < length; i++) out.push(out[from++]);
    }
  }
}

function inflate(data: Uint8Array): Uint8Array {
  const reader = new BitReader(data);
  const out: number[] = [];
  for (;;) {
    const bfinal = reader.bits(1);
    const btype = reader.bits(2);
    if (btype === 0) {
      reader.alignToByte();
      const len = reader.byteAt(reader.pos) | (reader.byteAt(reader.pos + 1) << 8);
      reader.pos += 4;
      for (let i = 0; i < len; i++) out.push(reader.byteAt(reader.pos++));
    } else if (btype === 1 || btype === 2) {
      let lit: Huffman;
      let dist: Huffman;
      if (btype === 1) {
        const litLengths = new Array<number>(288);
        for (let i = 0; i < 144; i++) litLengths[i] = 8;
        for (let i = 144; i < 256; i++) litLengths[i] = 9;
        for (let i = 256; i < 280; i++) litLengths[i] = 7;
        for (let i = 280; i < 288; i++) litLengths[i] = 8;
        lit = buildHuffman(litLengths, 288);
        dist = buildHuffman(new Array<number>(30).fill(5), 30);
      } else {
        const hlit = reader.bits(5) + 257;
        const hdist = reader.bits(5) + 1;
        const hclen = reader.bits(4) + 4;
        const order = [
          16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
        ];
        const codeLengths = new Array<number>(19).fill(0);
        for (let i = 0; i < hclen; i++) codeLengths[order[i]] = reader.bits(3);
        const codeHuff = buildHuffman(codeLengths, 19);
        const lengths = new Array<number>(hlit + hdist).fill(0);
        let i = 0;
        while (i < hlit + hdist) {
          const symbol = huffDecode(reader, codeHuff);
          if (symbol < 0) return new Uint8Array(0);
          if (symbol < 16) {
            lengths[i++] = symbol;
          } else if (symbol === 16) {
            const prev = i > 0 ? lengths[i - 1] : 0;
            let repeat = 3 + reader.bits(2);
            while (repeat-- > 0 && i < lengths.length) lengths[i++] = prev;
          } else if (symbol === 17) {
            let repeat = 3 + reader.bits(3);
            while (repeat-- > 0 && i < lengths.length) lengths[i++] = 0;
          } else {
            let repeat = 11 + reader.bits(7);
            while (repeat-- > 0 && i < lengths.length) lengths[i++] = 0;
          }
        }
        lit = buildHuffman(lengths.slice(0, hlit), hlit);
        dist = buildHuffman(lengths.slice(hlit), hdist);
      }
      if (!inflateBlock(reader, out, lit, dist)) break;
    } else {
      break;
    }
    if (bfinal) break;
  }
  return new Uint8Array(out);
}

function u16le(b: Uint8Array, o: number): number {
  return b[o] | (b[o + 1] << 8);
}

function u32le(b: Uint8Array, o: number): number {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}

function asciiAt(b: Uint8Array, o: number, len: number): string {
  let s = '';
  for (let i = 0; i < len; i++) s += String.fromCharCode(b[o + i]);
  return s;
}

/** Extracts the entries whose names pass `wanted` from a ZIP archive. */
function unzip(
  bytes: Uint8Array,
  wanted: (name: string) => boolean,
): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  let eocd = -1;
  const scanStart = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= scanStart; i--) {
    if (u32le(bytes, i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return files;
  const count = u16le(bytes, eocd + 10);
  let p = u32le(bytes, eocd + 16);
  for (let n = 0; n < count; n++) {
    if (u32le(bytes, p) !== 0x02014b50) break;
    const method = u16le(bytes, p + 10);
    const compSize = u32le(bytes, p + 20);
    const nameLen = u16le(bytes, p + 28);
    const extraLen = u16le(bytes, p + 30);
    const commentLen = u16le(bytes, p + 32);
    const localOffset = u32le(bytes, p + 42);
    const name = utf8Decode(bytes.subarray(p + 46, p + 46 + nameLen));
    if (wanted(name) && u32le(bytes, localOffset) === 0x04034b50) {
      const localNameLen = u16le(bytes, localOffset + 26);
      const localExtraLen = u16le(bytes, localOffset + 28);
      const dataStart = localOffset + 30 + localNameLen + localExtraLen;
      const comp = bytes.subarray(dataStart, dataStart + compSize);
      if (method === 0) files.set(name, new Uint8Array(comp));
      else if (method === 8) files.set(name, inflate(comp));
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}


function normalizePath(path: string): string {
  const parts: string[] = [];
  for (const seg of path.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
}

const SKIP_DOC =
  /(^|\/)(cover|titlepage|copyright|toc|newsletter|colophon|frontmatter)[^/]*$/i;

const SKIP_SECTION =
  /cover|insert|title\s?page|copyright|table of contents|newsletter|colophon/i;

function decodeEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .trim();
}

function cleanDocBody(html: string): { body: string; textLength: number } {
  const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  let body = bodyMatch ? bodyMatch[1] : html;
  body = body
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<svg[\s\S]*?<\/svg>/gi, '')
    .replace(/<img\b[^>]*>/gi, '')
    .replace(/<image\b[^>]*\/?>/gi, '');
  const textLength = body.replace(/<[^>]+>/g, '').trim().length;
  return { body, textLength };
}

type TocEntry = { label: string; src: string };

/** Returns the top-level entries of an NCX table of contents. */
function parseNcxTopLevel(ncxText: string): TocEntry[] {
  const entries: TocEntry[] = [];
  const re =
    /<navPoint\b|<\/navPoint>|<navLabel>\s*<text>([^<]*)<\/text>|<content[^>]*src="([^"]+)"/g;
  let depth = 0;
  let current: TocEntry | null = null;
  let m: RegExpExecArray | null;
  while ((m = re.exec(ncxText)) !== null) {
    if (m[0].indexOf('<navPoint') === 0) {
      depth++;
      if (depth === 1) {
        current = { label: '', src: '' };
        entries.push(current);
      }
    } else if (m[0].indexOf('</navPoint') === 0) {
      depth--;
    } else if (m[1] !== undefined) {
      if (current && depth === 1 && !current.label) {
        current.label = decodeEntities(m[1]);
      }
    } else if (m[2] !== undefined) {
      if (current && depth === 1 && !current.src) current.src = m[2];
    }
  }
  return entries.filter(e => e.src);
}

type EpubSection = { title: string; html: string };

/**
 * Splits an EPUB into its table-of-contents sections (front matter and
 * image-only plates removed). Falls back to one section per substantial
 * spine document when the book has no usable TOC.
 */
function parseEpub(bytes: Uint8Array): EpubSection[] {
  const files = unzip(bytes, name => /\.(xhtml|html|opf|ncx|xml)$/i.test(name));
  const container = files.get('META-INF/container.xml');
  if (!container) return [];
  const rootMatch = utf8Decode(container).match(/full-path="([^"]+)"/);
  if (!rootMatch) return [];
  const opfPath = rootMatch[1];
  const opfBytes = files.get(opfPath);
  if (!opfBytes) return [];
  const opfDir = opfPath.includes('/')
    ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1)
    : '';
  const opf = utf8Decode(opfBytes);

  const manifest = new Map<
    string,
    { href: string; type: string; properties: string }
  >();
  const itemRe = /<item\b[^>]*>/g;
  let itemMatch: RegExpExecArray | null;
  while ((itemMatch = itemRe.exec(opf)) !== null) {
    const tag = itemMatch[0];
    const id = (tag.match(/id="([^"]+)"/) || [])[1];
    const href = (tag.match(/href="([^"]+)"/) || [])[1];
    const type = (tag.match(/media-type="([^"]+)"/) || [])[1];
    const properties = (tag.match(/properties="([^"]+)"/) || [])[1] || '';
    if (id && href) {
      manifest.set(id, {
        href: href.replace(/&amp;/g, '&'),
        type,
        properties,
      });
    }
  }

  const spineHrefs: string[] = [];
  const refRe = /<itemref\b[^>]*idref="([^"]+)"/g;
  let refMatch: RegExpExecArray | null;
  while ((refMatch = refRe.exec(opf)) !== null) {
    const item = manifest.get(refMatch[1]);
    if (item && item.type === 'application/xhtml+xml') {
      spineHrefs.push(normalizePath(opfDir + item.href));
    }
  }

  const docs = spineHrefs.map(href => {
    const entry = files.get(href);
    if (!entry) return { href, body: '', textLength: 0 };
    const cleaned = cleanDocBody(utf8Decode(entry));
    return { href, body: cleaned.body, textLength: cleaned.textLength };
  });

  // Table of contents: NCX (EPUB 2) first, nav document (EPUB 3) second.
  // TOC srcs are relative to the TOC file's own directory.
  let tocEntries: TocEntry[] = [];
  let tocDir = opfDir;
  let ncxHref = '';
  let navHref = '';
  manifest.forEach(item => {
    if (item.type === 'application/x-dtbncx+xml') ncxHref = item.href;
    if (item.properties.indexOf('nav') >= 0) navHref = item.href;
  });
  if (ncxHref) {
    const ncxPath = normalizePath(opfDir + ncxHref);
    const ncxBytes = files.get(ncxPath);
    if (ncxBytes) {
      tocEntries = parseNcxTopLevel(utf8Decode(ncxBytes));
      tocDir = ncxPath.includes('/')
        ? ncxPath.slice(0, ncxPath.lastIndexOf('/') + 1)
        : '';
    }
  }
  if (!tocEntries.length && navHref) {
    const navPath = normalizePath(opfDir + navHref);
    const navBytes = files.get(navPath);
    if (navBytes) {
      const navHtml = utf8Decode(navBytes);
      const anchorRe = /<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
      let anchorMatch: RegExpExecArray | null;
      while ((anchorMatch = anchorRe.exec(navHtml)) !== null) {
        const label = decodeEntities(
          anchorMatch[2].replace(/<[^>]+>/g, ''),
        );
        if (label) tocEntries.push({ label, src: anchorMatch[1] });
      }
      tocDir = navPath.includes('/')
        ? navPath.slice(0, navPath.lastIndexOf('/') + 1)
        : '';
    }
  }

  const sections: EpubSection[] = [];
  if (tocEntries.length) {
    const marks: { title: string; start: number }[] = [];
    for (const entry of tocEntries) {
      const docPath = normalizePath(tocDir + entry.src.split('#')[0]);
      const idx = spineHrefs.indexOf(docPath);
      if (idx < 0) continue;
      // Two entries starting in the same document merge into one section.
      if (marks.length && marks[marks.length - 1].start === idx) continue;
      marks.push({ title: entry.label, start: idx });
    }
    for (let i = 0; i < marks.length; i++) {
      const end = i + 1 < marks.length ? marks[i + 1].start : docs.length;
      if (SKIP_SECTION.test(marks[i].title)) continue;
      const bodies: string[] = [];
      let total = 0;
      for (let d = marks[i].start; d < end; d++) {
        if (docs[d].textLength >= 50) {
          bodies.push(docs[d].body);
          total += docs[d].textLength;
        }
      }
      if (total < 300 || !bodies.length) continue;
      sections.push({
        title: marks[i].title || 'Section ' + (sections.length + 1),
        html: bodies.join('\n'),
      });
    }
  }
  if (!sections.length) {
    for (const doc of docs) {
      if (doc.textLength < 300) continue;
      const base = doc.href.split('/').pop() || '';
      if (SKIP_DOC.test(base)) continue;
      const heading = doc.body.match(/<h[12][^>]*>([\s\S]*?)<\/h[12]>/i);
      const title = heading
        ? decodeEntities(heading[1].replace(/<[^>]+>/g, ''))
        : '';
      sections.push({
        title: title || base.replace(/\.[^.]+$/, ''),
        html: doc.body,
      });
    }
  }
  return sections;
}

/** Turns an EPUB (as raw bytes) into one HTML string of its text content. */
function epubToHtml(bytes: Uint8Array): string {
  return parseEpub(bytes)
    .map(s => s.html)
    .join('\n<hr/>\n');
}

type BookResponse = {
  id?: number;
  title?: string;
  title_orig?: string;
  description?: string;
  description_ja?: string;
  editions?: {
    staff?: { role_type?: string; name?: string; romaji?: string }[];
  }[];
  series?: { id?: number; title?: string; tags?: { name?: string }[] };
};

// ---------------------------------------------------------------------------

const sectionsCache = new Map<string, EpubSection[]>();

class Bunkobon implements Plugin.PluginBase {
  id = 'bunkobon';
  name = 'Bunkobon';
  icon = 'src/en/bunkobon/logo.png';
  site = SITE;
  version = '1.7.0';

  private async getJson(url: string): Promise<unknown> {
    try {
      const res = await fetchApi(url);
      return await res.json();
    } catch {
      return null;
    }
  }

  private pathSegments(path: string): string[] {
    return path
      .split(/[?#]/)[0]
      .replace(/^https?:\/\/[^/]+/i, '')
      .replace(/^\/+|\/+$/g, '')
      .split('/')
      .filter(Boolean);
  }

  private bookItem(bookId: number | string, lang: string, title: string) {
    return {
      name: title,
      path: '/book/' + bookId + '/' + lang,
      cover: SITE + '/data/official/books/covers/' + bookId + '.webp',
    };
  }

  private seriesItem(id: number | string, lang: string, name: string) {
    return {
      name,
      path: '/series/' + id + '/' + lang,
      cover: SITE + '/data/official/covers/' + id + '.webp',
    };
  }

  /**
   * The catalog carries only the English display title. For a
   * Japanese edition the real Japanese title (title_orig) comes
   * from the series API; it is cached in plugin storage so each
   * series costs one extra request, once.
   */
  private async seriesDisplayName(
    seriesId: number,
    lang: string,
    fallback: string,
  ): Promise<string> {
    if (lang !== 'jp') return fallback;
    const key = 'bk-title-' + seriesId;
    try {
      const cached = storage.get<string>(key);
      if (cached) return cached;
    } catch {
      // fall through to the API
    }
    const data = (await this.getJson(
      API + '/series?id=' + seriesId + '&lang=jp',
    )) as SeriesResponse | null;
    if (!data) return fallback;
    const name = data.title_orig || data.title || fallback;
    try {
      storage.set(key, name);
    } catch {
      // cache is best-effort
    }
    return name;
  }

  private async catalogItems(
    params: string,
    limit: number,
    offset: number,
  ): Promise<{ items: CatalogItem[]; total?: number }> {
    const json = (await this.getJson(
      API +
        '/catalog?limit=' +
        limit +
        '&offset=' +
        offset +
        (params ? '&' + params : ''),
    )) as CatalogResponse | null;
    return {
      items: (json && json.items) || [],
      total: json ? json.total : undefined,
    };
  }

  private async toNovelItems(
    items: CatalogItem[],
  ): Promise<Plugin.NovelItem[]> {
    return Promise.all(
      items.map(async item => {
        const itemLang = item.lang || item.cat || 'en';
        const name = await this.seriesDisplayName(
          item.ranobedbId as number,
          itemLang,
          item.title || String(item.ranobedbId),
        );
        return this.seriesItem(item.ranobedbId as number, itemLang, name);
      }),
    );
  }

  /**
   * Browse paging state per filter combination. The catalog does
   * not page reliably by offset (search ignores it entirely, and
   * filtered listings can repeat earlier pages), and LNReader's
   * list corrupts into blank rows when the same path is served
   * twice. So remember every served series and keep fetching
   * further offsets until the page is full of new items.
   */
  private browseState = new Map<
    string,
    {
      seen: Set<string>;
      pending: CatalogItem[];
      nextOffset: number;
      done: boolean;
    }
  >();

  private async browseNovels(
    params: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    let state = this.browseState.get(params);
    if (pageNo === 1 || !state) {
      state = {
        seen: new Set<string>(),
        pending: [],
        nextOffset: 0,
        done: false,
      };
      if (this.browseState.size > 20) this.browseState.clear();
      this.browseState.set(params, state);
    }
    const picked: CatalogItem[] = [];
    while (picked.length < PAGE_SIZE) {
      if (state.pending.length) {
        picked.push(state.pending.shift() as CatalogItem);
        continue;
      }
      if (state.done) break;
      const { items: batch } = await this.catalogItems(
        params,
        PAGE_SIZE,
        state.nextOffset,
      );
      if (!batch.length) {
        state.done = true;
        break;
      }
      state.nextOffset += batch.length;
      let added = 0;
      for (const item of batch) {
        if (!item.ranobedbId) continue;
        const key =
          item.ranobedbId + '/' + (item.lang || item.cat || 'en');
        if (state.seen.has(key)) continue;
        state.seen.add(key);
        state.pending.push(item);
        added++;
      }
      if (batch.length < PAGE_SIZE) state.done = true;
      // A whole batch of repeats means the catalog is looping
      // (offset ignored); further pages would only repeat more.
      if (!added) {
        state.done = true;
        break;
      }
    }
    return this.toNovelItems(picked);
  }

  async popularNovels(
    pageNo: number,
    {
      showLatestNovels,
      filters,
    }: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    if (showLatestNovels) {
      if (pageNo > 1) return [];
      const json = (await this.getJson(API + '/recent')) as
        | RecentResponse
        | null;
      const uploads = (json && json.uploads) || {};
      const entries = Object.keys(uploads)
        .map(k => uploads[k])
        .sort((a, b) =>
          (b.uploaded_at || '').localeCompare(a.uploaded_at || ''),
        );
      const seen = new Set<string>();
      const picked: { id: number; lang: string; title: string }[] = [];
      for (const entry of entries) {
        if (!entry.series_id) continue;
        // The user reads the Japanese editions only.
        if (entry.lang && entry.lang !== 'jp') continue;
        const lang = entry.lang || 'jp';
        const key = entry.series_id + '/' + lang;
        if (seen.has(key)) continue;
        seen.add(key);
        picked.push({
          id: entry.series_id,
          lang,
          title: entry.title || String(entry.series_id),
        });
      }
      return Promise.all(
        picked.map(async entry =>
          this.seriesItem(
            entry.id,
            entry.lang,
            await this.seriesDisplayName(entry.id, entry.lang, entry.title),
          ),
        ),
      );
    }
    const params: string[] = [];
    const cat = filters.category.value;
    if (cat && cat !== 'all') params.push('cat=' + cat);
    const sort = filters.sort.value;
    if (sort && sort !== 'popular') params.push('sort=' + sort);
    // Repeated genre parameters combine with AND on the API
    // (verified: action 251, fantasy 530, both 183). Older
    // versions stored a single Picker string; normalize it.
    const rawGenre = filters.genre.value as unknown;
    const genres = (
      Array.isArray(rawGenre)
        ? (rawGenre as string[])
        : rawGenre
          ? [rawGenre as string]
          : []
    )
      .slice()
      .sort();
    for (const genre of genres) {
      params.push('genre=' + encodeURIComponent(genre));
    }
    return this.browseNovels(params.join('&'), pageNo);
  }

  private searchItemsCache = new Map<string, CatalogItem[]>();

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    // Search cannot receive the browse filters, and the user reads
    // the Japanese editions only, so search is scoped to cat=jp.
    // The catalog search does not page reliably by offset (later
    // offsets can return the first page again), and LNReader's
    // result list corrupts into growing blank rows when the same
    // path is served twice. So fetch the whole match set once,
    // de-duplicate it by series, and slice it into pages locally.
    let items = this.searchItemsCache.get(searchTerm);
    if (!items) {
      items = [];
      const seen = new Set<string>();
      for (let offset = 0; offset < 800; offset += 80) {
        const { items: batch, total } = await this.catalogItems(
          'cat=jp&q=' + encodeURIComponent(searchTerm),
          80,
          offset,
        );
        let added = 0;
        for (const item of batch) {
          if (!item.ranobedbId) continue;
          const key =
            item.ranobedbId + '/' + (item.lang || item.cat || 'en');
          if (seen.has(key)) continue;
          seen.add(key);
          items.push(item);
          added++;
        }
        if (!batch.length || !added) break;
        if (total !== undefined && items.length >= total) break;
      }
      if (this.searchItemsCache.size > 20) this.searchItemsCache.clear();
      this.searchItemsCache.set(searchTerm, items);
    }
    const start = (Math.max(1, pageNo) - 1) * PAGE_SIZE;
    return this.toNovelItems(items.slice(start, start + PAGE_SIZE));
  }

  private formatDate(yyyymmdd?: number): string | undefined {
    if (!yyyymmdd) return undefined;
    const s = String(yyyymmdd);
    if (s.length !== 8) return undefined;
    return s.slice(0, 4) + '-' + s.slice(4, 6) + '-' + s.slice(6, 8);
  }

  private chapterName(book: SeriesBook, lang: string): string {
    // The user wants the site's book titles shown as-is, series
    // name included — no prefix stripping.
    const title =
      lang === 'jp'
        ? book.title_orig || book.title || ''
        : book.title || book.title_orig || '';
    return title || 'Vol. ' + (book.sort_order || '');
  }

  /** Series view: one chapter per volume. */
  private async parseSeriesNovel(
    novelPath: string,
    segments: string[],
  ): Promise<Plugin.SourceNovel> {
    const seriesId = segments[1] || '';
    let lang = segments[2] || 'en';
    let json = (await this.getJson(
      API + '/series?id=' + seriesId + '&lang=' + lang,
    )) as SeriesResponse | null;
    if ((!json || !(json.books && json.books.length)) && lang !== 'en') {
      const fallback = (await this.getJson(
        API + '/series?id=' + seriesId + '&lang=en',
      )) as SeriesResponse | null;
      if (fallback && fallback.books && fallback.books.length) {
        json = fallback;
        lang = 'en';
      }
    }
    const data = json || {};
    const seriesTitle = data.title || '';
    const seriesTitleOrig = data.title_orig || '';

    const staffName = (role: string): string | undefined => {
      const entry = (data.staff || []).find(s => s.role_type === role);
      if (!entry) return undefined;
      return lang === 'jp' ? entry.name : entry.romaji || entry.name;
    };

    let summary =
      lang === 'jp'
        ? (data.book_description &&
            (data.book_description.description_ja ||
              data.book_description.description)) ||
          ''
        : (data.book_description && data.book_description.description) || '';
    summary = summary
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]*)\]/g, '$1')
      .trim();

    const books = (data.books || [])
      .slice()
      .sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));
    const chapters: Plugin.ChapterItem[] = books.map((book, i) => ({
      name: this.chapterName(book, lang),
      path: '/book/' + book.id + '/' + lang,
      releaseTime: this.formatDate(book.c_release_date),
      chapterNumber: book.sort_order || i + 1,
    }));

    return {
      path: '/series/' + seriesId + '/' + lang,
      name:
        (lang === 'jp'
          ? seriesTitleOrig || seriesTitle
          : seriesTitle || seriesTitleOrig) || seriesId,
      author: staffName('author'),
      artist: staffName('artist'),
      cover: seriesId
        ? SITE + '/data/official/covers/' + seriesId + '.webp'
        : defaultCover,
      summary: summary || undefined,
      genres: (data.tags || [])
        .map(t => t.name || '')
        .filter(t => t)
        .join(','),
      status:
        data.publication_status === 'completed'
          ? NovelStatus.Completed
          : data.publication_status === 'ongoing'
            ? NovelStatus.Ongoing
            : NovelStatus.Unknown,
      chapters,
    };
  }

  private sectionStorageKey(bookId: string, lang: string): string {
    return 'bk-sections-' + bookId + '-' + lang;
  }

  /**
   * Loads a volume's sections, downloading its EPUB on first use.
   * The section titles are kept in plugin storage so later detail
   * views (and library updates) do not re-download the EPUB.
   */
  private async loadSections(
    bookId: string,
    lang: string,
  ): Promise<EpubSection[]> {
    const key = bookId + '/' + lang;
    const cached = sectionsCache.get(key);
    if (cached) return cached;
    let sections: EpubSection[] = [];
    try {
      const bytes = await this.fetchEpubBytes(
        API + '/reader-epub?id=' + bookId + '&lang=' + lang,
      );
      if (bytes) sections = parseEpub(bytes);
    } catch {
      sections = [];
    }
    if (sections.length) {
      sectionsCache.set(key, sections);
      while (sectionsCache.size > 2) {
        const oldest = sectionsCache.keys().next().value;
        if (oldest === undefined) break;
        sectionsCache.delete(oldest);
      }
      try {
        storage.set(
          this.sectionStorageKey(bookId, lang),
          sections.map(s => s.title),
        );
      } catch {
        // storage is an optimization; ignore failures
      }
    }
    return sections;
  }

  private async parseBookNovel(
    segments: string[],
  ): Promise<Plugin.SourceNovel> {
    const bookId = segments[1] || '';
    const lang = segments[2] || 'en';
    const data = ((await this.getJson(
      API + '/books?id=' + bookId + '&lang=' + lang,
    )) || {}) as BookResponse;

    const staff = (data.editions && data.editions[0]?.staff) || [];
    const staffName = (role: string): string | undefined => {
      const entry = staff.find(s => s.role_type === role);
      if (!entry) return undefined;
      return lang === 'jp' ? entry.name : entry.romaji || entry.name;
    };

    let summary =
      lang === 'jp'
        ? data.description_ja || data.description || ''
        : data.description || '';
    summary = summary
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]*)\]/g, '$1')
      .trim();

    let titles: string[] | undefined;
    try {
      titles = storage.get<string[]>(this.sectionStorageKey(bookId, lang));
    } catch {
      titles = undefined;
    }
    if (!titles || !titles.length) {
      const sections = await this.loadSections(bookId, lang);
      if (sections.length) titles = sections.map(s => s.title);
    }

    const chapters: Plugin.ChapterItem[] = titles?.length
      ? titles.map((title, i) => ({
          name: title,
          path: '/book/' + bookId + '/' + lang + '/' + i,
          chapterNumber: i + 1,
        }))
      : [
          {
            name: 'Full Volume',
            path: '/book/' + bookId + '/' + lang,
            chapterNumber: 1,
          },
        ];

    return {
      path: '/book/' + bookId + '/' + lang,
      name:
        (lang === 'jp'
          ? data.title_orig || data.title
          : data.title || data.title_orig) || bookId,
      author: staffName('author'),
      artist: staffName('artist'),
      cover: bookId
        ? SITE + '/data/official/books/covers/' + bookId + '.webp'
        : defaultCover,
      summary: summary || undefined,
      genres: ((data.series && data.series.tags) || [])
        .map(t => t.name || '')
        .filter(t => t)
        .join(','),
      status: NovelStatus.Completed,
      chapters,
    };
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const segments = this.pathSegments(novelPath);
    if (segments[0] === 'series') {
      return this.parseSeriesNovel(novelPath, segments);
    }
    return this.parseBookNovel(segments);
  }

  /** Downloads one volume's EPUB, trying both binary fetch routes. */
  private async fetchEpubBytes(url: string): Promise<Uint8Array | null> {
    try {
      const res = await fetchApi(url);
      const anyRes = res as unknown as {
        ok?: boolean;
        arrayBuffer?: () => Promise<ArrayBuffer>;
      };
      if (anyRes.ok && typeof anyRes.arrayBuffer === 'function') {
        const bytes = new Uint8Array(await anyRes.arrayBuffer());
        if (bytes.length > 1000) return bytes;
      }
    } catch {
      // fall through to the fetchFile route
    }
    try {
      const b64 = await fetchFile(url);
      if (b64) {
        const bytes = base64ToBytes(b64);
        if (bytes.length > 1000) return bytes;
      }
    } catch {
      // no route worked
    }
    return null;
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const segments = this.pathSegments(chapterPath);
    const bookId = segments[1] || '';
    const lang = segments[2] || 'en';
    const index =
      segments[3] !== undefined ? parseInt(segments[3], 10) : undefined;

    const sections = await this.loadSections(bookId, lang);
    if (!sections.length) {
      return (
        '<p>Failed to load this volume. The EPUB endpoint is ' +
        'rate-limited (a few downloads per minute), so wait a bit ' +
        'and try again.</p>'
      );
    }
    if (
      index !== undefined &&
      !isNaN(index) &&
      index >= 0 &&
      index < sections.length
    ) {
      return sections[index].html;
    }
    return sections.map(s => s.html).join('\n<hr/>\n');
  }

  filters = {
    category: {
      type: FilterTypes.Picker,
      label: 'Category',
      value: 'jp',
      options: [
        { label: 'All', value: 'all' },
        { label: 'Official EN', value: 'en' },
        { label: 'Unofficial EN', value: 'ut' },
        { label: '日本語', value: 'jp' },
      ],
    },
    sort: {
      type: FilterTypes.Picker,
      label: 'Sort',
      value: 'popular',
      options: [
        { label: 'Popular', value: 'popular' },
        { label: 'Trending', value: 'trending' },
        { label: 'Newest', value: 'newest' },
        { label: 'Oldest', value: 'oldest' },
        { label: 'A-Z', value: 'az' },
      ],
    },
    genre: {
      type: FilterTypes.CheckboxGroup,
      label: 'Genre',
      value: [],
      options: [
        { label: 'Action', value: 'action' },
        { label: 'Adventure', value: 'adventure' },
        { label: 'Boys Love', value: 'boys love' },
        { label: 'Comedy', value: 'comedy' },
        { label: 'Drama', value: 'drama' },
        { label: 'Ecchi', value: 'ecchi' },
        { label: 'Fantasy', value: 'fantasy' },
        { label: 'Girls Love', value: 'girls love' },
        { label: 'Hentai', value: 'hentai' },
        { label: 'Horror', value: 'horror' },
        { label: 'Mystery', value: 'mystery' },
        { label: 'Romance', value: 'romance' },
        { label: 'Sci-Fi', value: 'sci-fi' },
        { label: 'Slice of Life', value: 'slice of life' },
        { label: 'Supernatural', value: 'supernatural' },
        { label: 'Thriller', value: 'thriller' },
      ],
    },
  } satisfies Filters;
}

export default new Bunkobon();
