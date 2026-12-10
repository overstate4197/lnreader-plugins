import { fetchApi, fetchFile } from '@libs/fetch';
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

/** Turns an EPUB (as raw bytes) into one HTML string of its text content. */
function epubToHtml(bytes: Uint8Array, report?: string[]): string {
  const files = unzip(bytes, name => /\.(xhtml|html|opf|ncx|xml)$/i.test(name));
  if (report) report.push('unzip entries=' + files.size);
  const container = files.get('META-INF/container.xml');
  if (!container) {
    if (report) report.push('container.xml missing');
    return '';
  }
  const containerText = utf8Decode(container);
  const rootMatch = containerText.match(/full-path="([^"]+)"/);
  if (!rootMatch) {
    if (report) report.push('rootfile not found in container.xml');
    return '';
  }
  const opfPath = rootMatch[1];
  const opfBytes = files.get(opfPath);
  if (!opfBytes) {
    if (report) report.push('opf missing: ' + opfPath);
    return '';
  }
  const opfDir = opfPath.includes('/')
    ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1)
    : '';
  const opf = utf8Decode(opfBytes);

  const manifest = new Map<string, string>();
  const itemRe = /<item\b[^>]*>/g;
  let itemMatch: RegExpExecArray | null;
  while ((itemMatch = itemRe.exec(opf)) !== null) {
    const tag = itemMatch[0];
    const id = (tag.match(/id="([^"]+)"/) || [])[1];
    const href = (tag.match(/href="([^"]+)"/) || [])[1];
    const type = (tag.match(/media-type="([^"]+)"/) || [])[1];
    if (id && href && type === 'application/xhtml+xml') {
      manifest.set(id, href.replace(/&amp;/g, '&'));
    }
  }

  const parts: string[] = [];
  const refRe = /<itemref\b[^>]*idref="([^"]+)"/g;
  let refMatch: RegExpExecArray | null;
  while ((refMatch = refRe.exec(opf)) !== null) {
    const href = manifest.get(refMatch[1]);
    if (!href) continue;
    const base = href.split('/').pop() || '';
    if (SKIP_DOC.test(base)) continue;
    const entry = files.get(normalizePath(opfDir + href));
    if (!entry) continue;
    const html = utf8Decode(entry);
    const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
    let body = bodyMatch ? bodyMatch[1] : html;
    body = body
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<svg[\s\S]*?<\/svg>/gi, '')
      .replace(/<img\b[^>]*>/gi, '')
      .replace(/<image\b[^>]*\/?>/gi, '');
    const textOnly = body.replace(/<[^>]+>/g, '').trim();
    if (textOnly.length < 300) continue;
    parts.push(body);
  }
  if (report) report.push('spine docs kept=' + parts.length);
  return parts.join('\n<hr/>\n');
}

// ---------------------------------------------------------------------------

const volumeCache = new Map<string, string>();

class Bunkobon implements Plugin.PluginBase {
  id = 'bunkobon';
  name = 'Bunkobon';
  icon = 'src/en/bunkobon/logo.png';
  site = SITE;
  version = '1.0.1';

  private async getJson(url: string): Promise<unknown> {
    try {
      const res = await fetchApi(url);
      return await res.json();
    } catch {
      return null;
    }
  }

  private seriesItem(id: number | string, lang: string, name: string) {
    return {
      name,
      path: '/series/' + id + '/' + lang,
      cover: SITE + '/data/official/covers/' + id + '.webp',
    };
  }

  private catalogItem(item: CatalogItem) {
    if (!item.ranobedbId) return null;
    return this.seriesItem(
      item.ranobedbId,
      item.lang || item.cat || 'en',
      item.title || String(item.ranobedbId),
    );
  }

  private async catalogNovels(
    params: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const offset = (Math.max(1, pageNo) - 1) * PAGE_SIZE;
    const json = (await this.getJson(
      API +
        '/catalog?limit=' +
        PAGE_SIZE +
        '&offset=' +
        offset +
        (params ? '&' + params : ''),
    )) as CatalogResponse | null;
    const novels: Plugin.NovelItem[] = [];
    for (const item of (json && json.items) || []) {
      const novel = this.catalogItem(item);
      if (novel) novels.push(novel);
    }
    return novels;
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
      const novels: Plugin.NovelItem[] = [];
      for (const entry of entries) {
        if (!entry.series_id) continue;
        const lang = entry.lang || 'en';
        const key = entry.series_id + '/' + lang;
        if (seen.has(key)) continue;
        seen.add(key);
        novels.push(
          this.seriesItem(
            entry.series_id,
            lang,
            entry.title || String(entry.series_id),
          ),
        );
      }
      return novels;
    }
    const params: string[] = [];
    const cat = filters.category.value;
    if (cat && cat !== 'all') params.push('cat=' + cat);
    const sort = filters.sort.value;
    if (sort && sort !== 'popular') params.push('sort=' + sort);
    const genre = filters.genre.value;
    if (genre) params.push('genre=' + encodeURIComponent(genre));
    return this.catalogNovels(params.join('&'), pageNo);
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    return this.catalogNovels(
      'q=' + encodeURIComponent(searchTerm),
      pageNo,
    );
  }

  private formatDate(yyyymmdd?: number): string | undefined {
    if (!yyyymmdd) return undefined;
    const s = String(yyyymmdd);
    if (s.length !== 8) return undefined;
    return s.slice(0, 4) + '-' + s.slice(4, 6) + '-' + s.slice(6, 8);
  }

  private chapterName(
    book: SeriesBook,
    seriesTitle: string,
    seriesTitleOrig: string,
  ): string {
    const title = book.title || book.title_orig || '';
    for (const base of [seriesTitle, seriesTitleOrig]) {
      if (base && title.indexOf(base) === 0) {
        const rest = title
          .slice(base.length)
          .replace(/^[\s,:\-–—]+/, '')
          .trim();
        if (rest) return /^\d+$/.test(rest) ? 'Vol. ' + rest : rest;
      }
    }
    return title || 'Vol. ' + (book.sort_order || '');
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const segments = novelPath
      .split(/[?#]/)[0]
      .replace(/^https?:\/\/[^/]+/i, '')
      .replace(/^\/+|\/+$/g, '')
      .split('/')
      .filter(Boolean);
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
      name: this.chapterName(book, seriesTitle, seriesTitleOrig),
      path: '/book/' + book.id + '/' + lang,
      releaseTime: this.formatDate(book.c_release_date),
      chapterNumber: book.sort_order || i + 1,
    }));

    const novel: Plugin.SourceNovel = {
      path: '/series/' + seriesId + '/' + lang,
      name: seriesTitle || seriesId,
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
    return novel;
  }

  private errText(e: unknown): string {
    if (e instanceof Error) return e.name + ': ' + e.message;
    return String(e);
  }

  private headHex(bytes: Uint8Array): string {
    let s = '';
    for (let i = 0; i < Math.min(4, bytes.length); i++) {
      s += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
    }
    return s;
  }

  /** Downloads one volume's EPUB, trying both binary fetch routes. */
  private async fetchEpubBytes(
    url: string,
    report: string[],
  ): Promise<Uint8Array | null> {
    try {
      const res = await fetchApi(url);
      const anyRes = res as unknown as {
        status?: number;
        ok?: boolean;
        arrayBuffer?: () => Promise<ArrayBuffer>;
      };
      report.push(
        'fetchApi status=' +
          anyRes.status +
          ' ok=' +
          anyRes.ok +
          ' arrayBuffer=' +
          typeof anyRes.arrayBuffer,
      );
      if (anyRes.ok && typeof anyRes.arrayBuffer === 'function') {
        const buf = await anyRes.arrayBuffer();
        const bytes = new Uint8Array(buf);
        report.push(
          'arrayBuffer bytes=' + bytes.length + ' head=' + this.headHex(bytes),
        );
        if (bytes.length > 1000) return bytes;
      }
    } catch (e) {
      report.push('fetchApi threw: ' + this.errText(e));
    }
    try {
      report.push('fetchFile type=' + typeof fetchFile);
      const b64 = await fetchFile(url);
      report.push('fetchFile len=' + (b64 ? b64.length : 0));
      if (b64) {
        const bytes = base64ToBytes(b64);
        report.push(
          'decoded bytes=' + bytes.length + ' head=' + this.headHex(bytes),
        );
        if (bytes.length > 1000) return bytes;
      }
    } catch (e) {
      report.push('fetchFile threw: ' + this.errText(e));
    }
    return null;
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const segments = chapterPath
      .split(/[?#]/)[0]
      .replace(/^https?:\/\/[^/]+/i, '')
      .replace(/^\/+|\/+$/g, '')
      .split('/')
      .filter(Boolean);
    const bookId = segments[1] || '';
    const lang = segments[2] || 'en';
    const key = bookId + '/' + lang;
    const cached = volumeCache.get(key);
    if (cached) return cached;

    const report: string[] = ['Bunkobon diag 1.0.1 book=' + key];
    let html = '';
    try {
      const bytes = await this.fetchEpubBytes(
        API + '/reader-epub?id=' + bookId + '&lang=' + lang,
        report,
      );
      if (bytes) html = epubToHtml(bytes, report);
    } catch (e) {
      report.push('parse threw: ' + this.errText(e));
    }
    report.push('html length=' + html.length);
    if (!html) {
      return '<pre>' + report.join('\n') + '</pre>';
    }
    volumeCache.set(key, html);
    while (volumeCache.size > 2) {
      const oldest = volumeCache.keys().next().value;
      if (oldest === undefined) break;
      volumeCache.delete(oldest);
    }
    return html;
  }

  filters = {
    category: {
      type: FilterTypes.Picker,
      label: 'Category',
      value: 'all',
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
      type: FilterTypes.Picker,
      label: 'Genre',
      value: '',
      options: [
        { label: '指定なし', value: '' },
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
