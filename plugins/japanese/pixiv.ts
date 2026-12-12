import { fetchApi } from '@libs/fetch';
import { Plugin } from '@/types/plugin';
import { defaultCover } from '@libs/defaultCover';
import { FilterTypes, Filters } from '@libs/filterInputs';
import { NovelStatus } from '@libs/novelStatus';

const API = 'https://www.pixiv.net/ajax';
const LANG = 'lang=en';

type RankEntry = {
  id?: string;
  title?: string;
  url?: string;
  series_id?: string | null;
  series_title?: string | null;
  xRestrict?: number;
};

type GenreThumb = {
  id?: string;
  title?: string;
  seriesId?: string | null;
  seriesTitle?: string | null;
  cover?: {
    urls?: {
      '240x480'?: string;
      '480x960'?: string;
      original?: string;
    };
  };
  xRestrict?: number;
};

type SearchEntry = {
  id?: string;
  title?: string;
  xRestrict?: number;
  seriesId?: string | null;
  seriesTitle?: string | null;
};

type SeriesInfo = {
  id?: string;
  title?: string;
  caption?: string;
  userName?: string;
  cover?: { urls?: { original?: string } };
  isConcluded?: boolean;
};

type SeriesEpisode = {
  id?: string;
  title?: string;
  seriesContentOrder?: number;
};

type NovelBody = {
  id?: string;
  title?: string;
  description?: string;
  content?: string;
  coverUrl?: string;
  userName?: string;
  tags?: { tags?: { tag?: string }[] };
  seriesNavData?: {
    seriesId?: number | string;
    order?: number;
    isConcluded?: boolean;
  } | null;
  // Embedded-illustration pools (present only on illustrated novels).
  textEmbeddedImages?: unknown;
  imageResponseData?: unknown;
  imageResponseOutData?: unknown;
};

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// [[rb:BASE > RUBY]] → <ruby>BASE<rt>RUBY</rt></ruby>, segments escaped
// individually so the markup's own `>` never leaks into output.
function renderRichLine(line: string): string {
  const out: string[] = [];
  const rubyRe = /\[\[rb:(.+?) > (.+?)\]\]/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = rubyRe.exec(line)) !== null) {
    out.push(escapeHtml(line.slice(last, m.index)));
    out.push(
      '<ruby>' + escapeHtml(m[1]) + '<rt>' + escapeHtml(m[2]) + '</rt></ruby>',
    );
    last = m.index + m[0].length;
  }
  out.push(escapeHtml(line.slice(last)));
  return out.join('');
}

function novelContentToHtml(
  content: string,
  images?: Record<string, string>,
): string {
  const parts: string[] = [];
  const blocks = content.split('[newpage]');
  for (let b = 0; b < blocks.length; b++) {
    if (b > 0) parts.push('<hr>');
    const lines = blocks[b].split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      // Preserve the author's blank lines (paragraph spacing) instead of
      // collapsing paragraphs together.
      if (!line.trim()) {
        parts.push('<p><br></p>');
        continue;
      }
      const chapterMatch = line.match(/^\[chapter:(.*)\]$/);
      if (chapterMatch) {
        parts.push('<h2>' + escapeHtml(chapterMatch[1].trim()) + '</h2>');
        continue;
      }
      // Embedded illustration: render when the ajax payload maps the id to
      // a file, otherwise link the artwork page instead of dropping it.
      const imgMatch = line.trim().match(/^\[pixivimage:([^\]]+)\]$/);
      if (imgMatch) {
        const imgId = imgMatch[1].trim();
        const imgUrl = (images && images[imgId]) || '';
        if (imgUrl) {
          parts.push('<p><img src="' + escapeHtml(imgUrl) + '"/></p>');
        } else if (imgId) {
          parts.push(
            '<p><a href="https://www.pixiv.net/artworks/' +
              escapeHtml(imgId) +
              '">[画像]</a></p>',
          );
        }
        continue;
      }
      parts.push('<p>' + renderRichLine(line) + '</p>');
    }
  }
  return parts.join('');
}

// Collect novel-image id → file-url mappings from the ajax payload pools.
// Shapes vary (arrays of {id,url,...} or id-keyed objects, sometimes with a
// nested urls object), so accept anything that looks like an id/url pair.
function pickImageUrl(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    for (const key of [
      'original',
      'master',
      'regular',
      'small',
      'thumb',
      'url',
    ]) {
      const v = o[key];
      if (typeof v === 'string' && v) return v;
    }
    const urls = o['urls'];
    if (urls && typeof urls === 'object') return pickImageUrl(urls);
  }
  return '';
}

function collectNovelImages(body: NovelBody): Record<string, string> {
  const map: Record<string, string> = {};
  const add = (id: unknown, url: unknown) => {
    if (
      (typeof id === 'string' || typeof id === 'number') &&
      typeof url === 'string' &&
      url
    ) {
      map[String(id)] = url;
    }
  };
  const pools = [
    body.textEmbeddedImages,
    body.imageResponseData,
    body.imageResponseOutData,
  ];
  for (const pool of pools) {
    if (!pool || typeof pool !== 'object') continue;
    if (Array.isArray(pool)) {
      for (const entry of pool) {
        if (!entry || typeof entry !== 'object') continue;
        const o = entry as Record<string, unknown>;
        add(
          o['id'] ?? o['novelImageId'] ?? o['illustId'],
          pickImageUrl(o['url'] ?? o['urls'] ?? o['imageUrl'] ?? entry),
        );
      }
    } else {
      for (const [key, value] of Object.entries(pool)) {
        add(key, pickImageUrl(value));
        if (value && typeof value === 'object') {
          const o = value as Record<string, unknown>;
          add(
            o['id'] ?? o['novelImageId'] ?? o['illustId'],
            pickImageUrl(o['url'] ?? o['urls'] ?? o['imageUrl']),
          );
        }
      }
    }
  }
  return map;
}

// Pixiv lists every episode of a series as its own hit sharing one seriesId,
// so one search/ranking page can contain the same /series/<id> path several
// times. Duplicate paths crash app lists keyed by URL — collapse them here.
function dedupeByPath(novels: Plugin.NovelItem[]): Plugin.NovelItem[] {
  const seen = new Set<string>();
  return novels.filter(n => {
    if (seen.has(n.path)) return false;
    seen.add(n.path);
    return true;
  });
}

class Pixiv implements Plugin.PluginBase {
  id = 'pixiv';
  name = 'Pixiv';
  icon = 'src/ja/pixiv/logo.png';
  site = 'https://www.pixiv.net';
  version = '1.3.0';
  imageRequestInit: Plugin.ImageRequestInit = {
    headers: {
      Referer: 'https://www.pixiv.net/',
    },
  };

  private async getJson(url: string): Promise<unknown> {
    try {
      const res = await fetchApi(url);
      return await res.json();
    } catch {
      return null;
    }
  }

  /**
   * Path segments of a stored path or full URL, ignoring query strings.
   * Pixiv moved novel pages to /novel/show.php?id=<id>, so older library
   * entries (/novel/<id>) and new ones must both parse.
   */
  private pathSegments(novelPath: string): string[] {
    return novelPath
      .split(/[?#]/)[0]
      .replace(/^https?:\/\/[^/]+/i, '')
      .replace(/^\/+|\/+$/g, '')
      .split('/')
      .filter(Boolean);
  }

  private queryId(novelPath: string): string {
    const match = novelPath.match(/[?&]id=(\d+)/);
    return match ? match[1] : '';
  }

  private isSeriesPath(novelPath: string): boolean {
    const segments = this.pathSegments(novelPath);
    return (
      segments[0] === 'series' ||
      (segments[0] === 'novel' && segments[1] === 'series')
    );
  }

  private seriesIdFromPath(novelPath: string): string {
    const segments = this.pathSegments(novelPath);
    if (segments[0] === 'series') return segments[1] || '';
    if (segments[0] === 'novel' && segments[1] === 'series') {
      return segments[2] || '';
    }
    return '';
  }

  private novelIdFromPath(novelPath: string): string {
    // New URL: /novel/show.php?id=<id>
    const queryId = this.queryId(novelPath);
    if (queryId) return queryId;

    const segments = this.pathSegments(novelPath);
    // Old URL: /novel/<id>
    if (segments[0] === 'novel' && /^\d+$/.test(segments[1] || '')) {
      return segments[1];
    }
    // Bare id or any other shape: use the last numeric segment.
    for (let i = segments.length - 1; i >= 0; i--) {
      if (/^\d+$/.test(segments[i])) return segments[i];
    }
    return '';
  }

  async popularNovels(
    pageNo: number,
    {
      showLatestNovels,
      filters,
    }: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    // A selected genre browses that genre's popular list instead of
    // the ranking boards (the genre endpoint is session-aware: it
    // serves R-18 entries only when the account may see them).
    // Older versions stored the genre as a single Picker string;
    // normalize whatever the app hands back into a list.
    const rawGenre = filters.genre.value as unknown;
    const genres = Array.isArray(rawGenre)
      ? (rawGenre as string[])
      : rawGenre
        ? [rawGenre as string]
        : [];
    if (genres.length) return this.genreNovels(genres, pageNo);
    const page = Math.max(1, Math.min(pageNo || 1, 2));
    // Ranking API only serves p=1-2. Latest reuses the rookie board.
    const mode = showLatestNovels ? 'rookie' : filters.mode.value;
    if (page === 2) {
      // Episodes collapse to their series path, so page 2 can
      // repeat series page 1 already served. The app renders rows
      // by path; a repeated path corrupts the list (rows that were
      // already shown go blank), so drop anything page 1 had.
      const first = await this.rankingNovels(mode, 1);
      const seenPaths = new Set(first.map(n => n.path));
      const second = await this.rankingNovels(mode, 2);
      return second.filter(n => !seenPaths.has(n.path));
    }
    return this.rankingNovels(mode, page);
  }

  private async rankingNovels(
    mode: string,
    page: number,
  ): Promise<Plugin.NovelItem[]> {
    const json = (await this.getJson(
      API +
        '/ranking/novel?mode=' +
        mode +
        '&content=novel&p=' +
        page +
        '&' +
        LANG,
    )) as { body?: { display_a?: { rank_a?: RankEntry[] } } } | null;
    const entries =
      (json &&
        json.body &&
        json.body.display_a &&
        json.body.display_a.rank_a) ||
      [];
    const novels: Plugin.NovelItem[] = [];
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry.id || entry.xRestrict === 1) continue;
      if (entry.series_id) {
        // Masked entries (e.g. R-18G hidden by account settings)
        // arrive with no title at all; skip them so they do not
        // render as blank rows.
        const name = entry.series_title || entry.title;
        if (!name) continue;
        novels.push({
          name,
          path: '/novel/series/' + entry.series_id,
          cover: entry.url || defaultCover,
        });
      } else {
        if (!entry.title) continue;
        novels.push({
          name: entry.title,
          path: '/novel/show.php?id=' + entry.id,
          cover: entry.url || defaultCover,
        });
      }
    }
    return dedupeByPath(novels);
  }

  private genreComboCache = new Map<string, Plugin.NovelItem[]>();

  private async genreNovels(
    genres: string[],
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    if (genres.length === 1)
      return this.genreNovelsSingle(genres[0], pageNo);
    // The genre endpoint serves one genre at a time, so a
    // combination is the intersection of each genre's popular
    // list: fetch the top pages of every selected genre once,
    // keep only works present in all of them, and slice the
    // result into pages locally. A work that is not popular
    // enough in one of the genres will not appear.
    const key = genres.slice().sort().join('+');
    let items = this.genreComboCache.get(key);
    if (!items) {
      const depth = 10;
      const lists: Plugin.NovelItem[][] = [];
      for (const genre of genres) {
        const pageNumbers: number[] = [];
        for (let p = 1; p <= depth; p++) pageNumbers.push(p);
        const pages = await Promise.all(
          pageNumbers.map(p => this.genrePage(genre, p)),
        );
        const seen = new Set<string>();
        const ordered: Plugin.NovelItem[] = [];
        for (const pageItems of pages) {
          for (const novel of pageItems) {
            if (seen.has(novel.path)) continue;
            seen.add(novel.path);
            ordered.push(novel);
          }
        }
        lists.push(ordered);
      }
      const restSets = lists
        .slice(1)
        .map(list => new Set(list.map(n => n.path)));
      items = lists[0].filter(novel =>
        restSets.every(set => set.has(novel.path)),
      );
      // Do not cache a result built on a failed fetch.
      if (lists.every(list => list.length > 0)) {
        if (this.genreComboCache.size > 10) this.genreComboCache.clear();
        this.genreComboCache.set(key, items);
      }
    }
    const pageSize = 30;
    const start = (Math.max(1, pageNo || 1) - 1) * pageSize;
    return items.slice(start, start + pageSize);
  }

  private async genreNovelsSingle(
    genre: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const page = Math.max(1, pageNo || 1);
    // Same cross-page duplication as search: an episode on a
    // later page can belong to a series an earlier page already
    // listed. Return only paths no earlier page produced.
    const seen = new Set<string>();
    const upto = Math.min(page, 6);
    let result: Plugin.NovelItem[] = [];
    for (let p = 1; p <= upto; p++) {
      const items = await this.genrePage(genre, p);
      if (p < page) {
        items.forEach(n => seen.add(n.path));
      } else {
        result = items.filter(n => !seen.has(n.path));
      }
    }
    if (page > upto) result = await this.genrePage(genre, page);
    return result;
  }

  private async genrePage(
    genre: string,
    page: number,
  ): Promise<Plugin.NovelItem[]> {
    const json = (await this.getJson(
      API + '/genre/novel/' + genre + '?p=' + page + '&' + LANG,
    )) as {
      body?: {
        thumbnails?: {
          novel?: GenreThumb[];
          novelSeries?: GenreThumb[];
        };
      };
    } | null;
    const thumbs = (json && json.body && json.body.thumbnails) || {};
    const novels: Plugin.NovelItem[] = [];
    const pushEntry = (entry: GenreThumb) => {
      // General source: R-18 entries belong to the Pixiv R-18 plugin.
      if (entry.xRestrict === 1) return;
      const urls = (entry.cover && entry.cover.urls) || {};
      const cover =
        urls['240x480'] || urls['480x960'] || urls.original || defaultCover;
      if (entry.seriesId) {
        novels.push({
          name: entry.seriesTitle || entry.title || '' + entry.seriesId,
          path: '/novel/series/' + entry.seriesId,
          cover,
        });
      } else if (entry.id) {
        novels.push({
          name: entry.title || entry.id,
          path: '/novel/show.php?id=' + entry.id,
          cover,
        });
      }
    };
    (thumbs.novelSeries || []).forEach(pushEntry);
    (thumbs.novel || []).forEach(pushEntry);
    return dedupeByPath(novels);
  }

  private async seriesChapters(
    seriesId: string,
  ): Promise<{ chapters: Plugin.ChapterItem[]; info: SeriesInfo | null }> {
    const infoJson = (await this.getJson(
      API + '/novel/series/' + seriesId + '?' + LANG,
    )) as { body?: SeriesInfo } | null;
    const info = (infoJson && infoJson.body) || null;
    const chapters: Plugin.ChapterItem[] = [];
    let lastOrder = 0;
    for (let page = 0; page < 20; page++) {
      const json = (await this.getJson(
        API +
          '/novel/series_content/' +
          seriesId +
          '?limit=30&last_order=' +
          lastOrder +
          '&order_by=asc&' +
          LANG,
      )) as {
        body?: { thumbnails?: { novel?: SeriesEpisode[] } };
      } | null;
      const episodes =
        (json &&
          json.body &&
          json.body.thumbnails &&
          json.body.thumbnails.novel) ||
        [];
      if (!episodes.length) break;
      for (let i = 0; i < episodes.length; i++) {
        const ep = episodes[i];
        if (!ep.id) continue;
        chapters.push({
          name:
            ep.title ||
            'Episode ' + (ep.seriesContentOrder || chapters.length + 1),
          path: '/novel/show.php?id=' + ep.id,
          chapterNumber: ep.seriesContentOrder || chapters.length + 1,
        });
        if (
          typeof ep.seriesContentOrder === 'number' &&
          ep.seriesContentOrder > lastOrder
        ) {
          lastOrder = ep.seriesContentOrder;
        }
      }
      if (episodes.length < 30) break;
      if (!lastOrder) break;
    }
    return { chapters, info };
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    if (this.isSeriesPath(novelPath)) {
      const seriesId = this.seriesIdFromPath(novelPath);
      const path = '/novel/series/' + seriesId;
      const { chapters, info } = await this.seriesChapters(seriesId);
      // The series endpoint carries no tags; borrow them from the
      // first episode so the details screen can show them.
      let tags: string[] = [];
      const firstId = chapters.length
        ? this.novelIdFromPath(chapters[0].path)
        : '';
      if (firstId) {
        const firstJson = (await this.getJson(
          API + '/novel/' + firstId + '?' + LANG,
        )) as { body?: NovelBody } | null;
        const firstBody = (firstJson && firstJson.body) || null;
        if (firstBody && firstBody.tags && firstBody.tags.tags) {
          tags = firstBody.tags.tags.map(t => t.tag || '').filter(t => t);
        }
      }
      const novel: Plugin.SourceNovel = {
        path,
        name: (info && info.title) || seriesId,
        author: (info && info.userName) || '',
        cover:
          (info && info.cover && info.cover.urls && info.cover.urls.original) ||
          defaultCover,
        summary: (info && info.caption) || '',
        genres: tags.length ? tags.join(',') : undefined,
        status:
          info && info.isConcluded
            ? NovelStatus.Completed
            : NovelStatus.Ongoing,
        chapters,
      };
      return novel;
    }

    const novelId = this.novelIdFromPath(novelPath);
    const path = '/novel/show.php?id=' + novelId;
    const json = (await this.getJson(
      API + '/novel/' + novelId + '?' + LANG,
    )) as { body?: NovelBody } | null;
    const body = (json && json.body) || null;
    const novel: Plugin.SourceNovel = {
      path,
      name: (body && body.title) || novelId,
      author: (body && body.userName) || '',
      cover: (body && body.coverUrl) || defaultCover,
      summary: (body && body.description) || '',
      genres:
        (body && body.tags && body.tags.tags
          ? body.tags.tags.map(t => t.tag || '').filter(t => t)
          : []
        ).join(',') || undefined,
      status: NovelStatus.Completed,
      chapters: body
        ? [
            {
              name: body.title || novelId,
              path,
              chapterNumber: 1,
            },
          ]
        : [],
    };
    return novel;
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const novelId = this.novelIdFromPath(chapterPath);
    if (!novelId || this.isSeriesPath(chapterPath)) return '';
    const json = (await this.getJson(
      API + '/novel/' + novelId + '?' + LANG,
    )) as { body?: NovelBody } | null;
    const body = (json && json.body) || null;
    if (!body || !body.content) return '';
    return (
      '<h1>' +
      escapeHtml(body.title || '') +
      '</h1>' +
      novelContentToHtml(body.content, collectNovelImages(body))
    );
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const page = Math.max(1, pageNo || 1);
    const PAGE_SIZE = 20;
    const seen = new Set<string>();
    const all: Plugin.NovelItem[] = [];
    // Search pages overlap once episodes are collapsed to their
    // series: the same series path appears on several pages (in a
    // sample query, 4 of page 2's series were already on page 1).
    // The app renders rows by path, and a repeated path corrupts
    // the list — rows that were already shown go blank. Build the
    // de-duplicated sequence from page 1 and slice out the page
    // the app asked for, so no path is ever served twice.
    let p = 1;
    while (all.length < page * PAGE_SIZE && p <= 12) {
      const json = (await this.getJson(
        API +
          '/search/novels/' +
          encodeURIComponent(searchTerm) +
          '?word=' +
          encodeURIComponent(searchTerm) +
          '&order=date_d&mode=safe&p=' +
          p +
          '&s_mode=s_tag&' +
          LANG,
      )) as { body?: { novel?: { data?: SearchEntry[] } } } | null;
      const entries =
        (json && json.body && json.body.novel && json.body.novel.data) || [];
      if (!entries.length) break;
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (!entry.id || entry.xRestrict === 1) continue;
        const item: Plugin.NovelItem = entry.seriesId
          ? {
              name: entry.seriesTitle || entry.title || entry.id,
              path: '/novel/series/' + entry.seriesId,
              cover: defaultCover,
            }
          : {
              name: entry.title || entry.id,
              path: '/novel/show.php?id=' + entry.id,
              cover: defaultCover,
            };
        if (seen.has(item.path)) continue;
        seen.add(item.path);
        all.push(item);
      }
      if (entries.length < 30) break;
      p++;
    }
    return all.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  }

  resolveUrl(path: string): string {
    if (/^https?:\/\//i.test(path)) return path;
    if (this.isSeriesPath(path)) {
      const seriesId = this.seriesIdFromPath(path);
      return seriesId
        ? this.site + '/novel/series/' + seriesId
        : this.site + '/' + path.replace(/^\/+/, '');
    }
    const novelId = this.novelIdFromPath(path);
    return novelId
      ? this.site + '/novel/show.php?id=' + novelId
      : this.site + '/' + path.replace(/^\/+/, '');
  }

  filters = {
    mode: {
      type: FilterTypes.Picker,
      label: 'Ranking',
      value: 'daily',
      options: [
        { label: 'Daily', value: 'daily' },
        { label: 'Weekly', value: 'weekly' },
        { label: 'Monthly', value: 'monthly' },
        { label: 'Rookie', value: 'rookie' },
        { label: 'Weekly Original', value: 'weekly_original' },
        { label: 'Weekly AI', value: 'weekly_ai' },
        { label: 'Male', value: 'male' },
        { label: 'Female', value: 'female' },
      ],
    },
    genre: {
      type: FilterTypes.CheckboxGroup,
      label: 'Genre',
      value: [],
      options: [
        { label: '恋愛', value: 'romance' },
        { label: '異世界ファンタジー', value: 'isekai_fantasy' },
        { label: '現代ファンタジー', value: 'contemporary_fantasy' },
        { label: 'ミステリー', value: 'mystery' },
        { label: 'ホラー', value: 'horror' },
        { label: 'SF', value: 'sci-fi' },
        { label: '文学', value: 'literature' },
        { label: 'ヒューマンドラマ', value: 'drama' },
        { label: '歴史・時代', value: 'historical_pieces' },
        { label: 'BL', value: 'bl' },
        { label: '百合', value: 'yuri' },
        { label: '子供向け', value: 'for_kids' },
        { label: '詩', value: 'poetry' },
        { label: 'エッセイ・ノンフィクション', value: 'non-fiction' },
        { label: 'シナリオ・台本', value: 'screenplays' },
        { label: '評論・感想', value: 'reviews' },
        { label: 'その他', value: 'other' },
      ],
    },
  } satisfies Filters;
}

export default new Pixiv();
