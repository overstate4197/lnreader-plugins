import { load as parseHTML } from 'cheerio';
import { fetchViaWebview } from '@libs/fetch';
import { Plugin } from '@/types/plugin';
import { FilterTypes, Filters } from '@libs/filterInputs';
import { NovelStatus } from '@libs/novelStatus';

const COVER = 'https://h.syosetu.org/favicon.ico';

// R18 side of Hameln (h.syosetu.org). Same WebView fetching as the
// general Hameln plugin; the age-confirmation page is passed by
// re-requesting with cookie_set=r18, which sets the confirmation
// cookie in the app WebView (verified on-device 2026-12-20).
class HamelnR18 implements Plugin.PluginBase {
  id = 'hameln.r18';
  name = 'Hameln R18';
  icon = 'src/jp/hamelnr18/logo.png';
  site = 'https://h.syosetu.org/';
  version = '1.1.7';

  private isChallenge(body: string): boolean {
    return (
      !body ||
      body.includes('Just a moment...') ||
      body.includes('cf-browser-verification') ||
      body.includes('Enable JavaScript and cookies to continue')
    );
  }

  private async fetchPage(url: string): Promise<string> {
    const res = await fetchViaWebview(url, { timeoutMs: 30000 });
    let body = (res && res.html) || '';
    if (this.isChallenge(body)) {
      throw new Error(
        'Cloudflareの確認画面で止まっています。右上の地球アイコン（WebView）から h.syosetu.org を一度開いて確認を通したあと、再読み込みしてください。',
      );
    }
    if (
      body.includes('R18閲覧確認ページ') ||
      body.includes('あなたは18歳以上ですか？')
    ) {
      const sep = url.includes('?') ? '&' : '?';
      const r18Res = await fetchViaWebview(url + sep + 'cookie_set=r18', {
        timeoutMs: 30000,
      });
      body = (r18Res && r18Res.html) || '';
      if (this.isChallenge(body)) {
        throw new Error(
          'Cloudflareの確認画面で止まっています。右上の地球アイコン（WebView）から h.syosetu.org を一度開いて確認を通したあと、再読み込みしてください。',
        );
      }
    }
    return body;
  }

  // Tag/search results can include general works whose pages live on
  // syosetu.org; the R18 host redirects those cross-host, which the
  // WebView fetch returns as empty. Fall back to the general host.
  private async fetchPath(path: string): Promise<string> {
    try {
      return await this.fetchPage(this.site + path);
    } catch (e) {
      try {
        return await this.fetchPage('https://syosetu.org/' + path);
      } catch (e2) {
        throw e;
      }
    }
  }

  private normalizePath(href: string): string {
    return href
      .replace(/^https?:\/\/(?:h\.)?syosetu\.org\//, '')
      .replace(/^\//, '');
  }

  private parseNovels(html: string): Plugin.NovelItem[] {
    const $ = parseHTML(html);
    const novels: Plugin.NovelItem[] = [];
    const seen = new Set<string>();
    const push = (name: string, href: string) => {
      const path = this.normalizePath(href);
      if (!name || seen.has(path)) return;
      seen.add(path);
      novels.push({ name, path, cover: COVER });
    };

    // Ranking/search cards link the original work as
    // search/?gensaku=原作：<name> (originals use 原作：オリジナル).
    // The link may sit outside the title block, so walk up ancestors
    // until one contains another title link.
    const gensakuIn = (scope: ReturnType<typeof $>): string => {
      let found = '';
      scope.find('a[href*="gensaku="]').each((_, a) => {
        const href = $(a).attr('href') || '';
        let decoded = href;
        try {
          decoded = decodeURIComponent(href);
        } catch (e) {
          // keep raw href; encoded 原作： is checked below
        }
        if (
          decoded.includes('原作：') ||
          href.includes('%E5%8E%9F%E4%BD%9C%EF%BC%9A')
        ) {
          const t = $(a).text().trim();
          if (t && t !== 'オリジナル') found = t;
        }
      });
      if (!found) {
        found = scope
          .find('a[href*="genre_original="]')
          .first()
          .text()
          .trim();
      }
      return found;
    };
    const gensakuFor = (el: unknown): string => {
      let gensaku = gensakuIn($(el as never));
      if (gensaku) return gensaku;
      const parents = $(el as never).parents();
      for (let i = 0; i < parents.length; i++) {
        const anc = parents.eq(i);
        if (anc.find('a.blo_title_link').length > 1) break;
        gensaku = gensakuIn(anc);
        if (gensaku) break;
      }
      return gensaku;
    };
    const withGensaku = (title: string, gensaku: string): string =>
      gensaku && !title.includes(gensaku)
        ? '【' + gensaku + '】' + title
        : title;

    // PC layout (ranking / search results).
    $('.section3.search-result').each((_, el) => {
      const titleEl = $(el).find('a.blo_title_link').first();
      const href = titleEl.attr('href');
      if (!href) return;
      const title = withGensaku(titleEl.text().trim(), gensakuFor(el));
      push(title, href);
    });

    // Mobile layout: the app WebView receives the smartphone HTML,
    // where each entry is a .search_box with the title in h3 a and
    // the 原作 link in a following paragraph.
    if (!novels.length) {
      $('.search_box').each((_, el) => {
        const titleEl = $(el).find('h3 a[href*="/novel/"]').first();
        const href = titleEl.attr('href');
        if (!href) return;
        const name = titleEl
          .clone()
          .find('.search_novel_order')
          .remove()
          .end()
          .text()
          .trim()
          .replace(/^\d+位\s*/, '');
        push(withGensaku(name, gensakuIn($(el))), href);
      });
    }

    // Mobile layout fallback.
    if (!novels.length) {
      $('h3 a.search_novel_title, h3 a[href*="/novel/"]').each((_, el) => {
        const anchor = $(el);
        const href = anchor.attr('href');
        if (!href || !/\/novel\/\d+\/?$/.test(href)) return;
        const name = anchor
          .clone()
          .find('.search_novel_order')
          .remove()
          .end()
          .text()
          .trim();
        push(withGensaku(name, gensakuFor(el)), href);
      });
    }

    return novels;
  }

  async popularNovels(
    pageNo: number,
    { filters }: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    const tag = (filters.tag.value || '').trim();
    if (tag) {
      const body = await this.fetchPage(
        this.site +
          'search/?mode=search_r18&tag=' +
          encodeURIComponent(tag) +
          '&page=' +
          Math.max(1, pageNo || 1) +
          '&cookie_set=r18',
      );
      return this.parseNovels(body);
    }
    if (pageNo > 1) return [];
    const mode = filters.ranking.value || 'rank_r18_day';
    const body = await this.fetchPage(
      this.site + '?mode=' + mode + '&cookie_set=r18',
    );
    return this.parseNovels(body);
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const cleanPath = novelPath.replace(/^\//, '');
    const body = await this.fetchPath(cleanPath);
    const $ = parseHTML(body);

    let name =
      $('span[itemprop="name"]').first().text().trim() ||
      $('h1 a').first().text().trim() ||
      $('h1').first().text().trim() ||
      cleanPath;

    const author =
      $('[itemprop="author"]').first().text().trim() ||
      $('a[href*="/user/"]').first().text().trim() ||
      undefined;

    const genres: string[] = [];
    $('[itemprop="genre"] a, [itemprop="keywords"] a, a.alert_color').each(
      (_, el) => {
        const t = $(el).text().trim();
        if (t && !genres.includes(t)) genres.push(t);
      },
    );

    let summary = '';
    const entryBox = $('#entry_box').first();
    if (entryBox.length) {
      const cloned = entryBox.clone();
      cloned.find('[itemprop="genre"], [itemprop="keywords"], a').remove();
      summary = cloned
        .text()
        .replace(/原作：[\s\S]*?タグ：/g, '')
        .replace(/タグ：/g, '')
        .trim();
    }
    if (!summary) {
      summary = $('.ss .intro, #maind .ss div').first().text().trim();
    }

    // LNReader has no dedicated original-work field, so append the
    // 原作 notation to the title as 【原作名】タイトル. The 原作 name links to
    // sssearch with genre_original=<id>; fall back to the entry box
    // text between 原作： and タグ：.
    let gensaku = $('a[href*="genre_original="]').first().text().trim();
    if (!gensaku) {
      const m = entryBox.text().match(/原作：([\s\S]*?)タグ：/);
      if (m) gensaku = m[1].trim();
    }
    if (gensaku && !name.includes(gensaku)) {
      name = '【' + gensaku + '】' + name;
    }

    const chapters: Plugin.ChapterItem[] = [];
    const seenChapters = new Set<string>();
    const baseNovelUrl = cleanPath.endsWith('/') ? cleanPath : cleanPath + '/';
    const pushChapter = (
      chName: string,
      href: string,
      releaseTime?: string,
    ) => {
      let chPath = href;
      if (chPath.startsWith('./')) {
        chPath = baseNovelUrl + chPath.slice(2);
      } else {
        chPath = this.normalizePath(chPath);
      }
      if (!chPath || seenChapters.has(chPath)) return;
      seenChapters.add(chPath);
      chapters.push({
        name: chName || '第' + (chapters.length + 1) + '話',
        path: chPath,
        releaseTime,
        chapterNumber: chapters.length + 1,
      });
    };

    $('li.episode-list__item a[href]').each((_, el) => {
      const anchor = $(el);
      const href = anchor.attr('href');
      if (!href) return;
      const chName =
        anchor.find('span[id^="sio"]').first().text().trim() ||
        anchor.clone().find('.date, time').remove().end().text().trim();
      const releaseTime =
        anchor.find('time').first().text().trim() ||
        anchor.find('.date').first().text().trim() ||
        undefined;
      pushChapter(chName, href, releaseTime);
    });

    // Fallback: plain chapter links (/novel/<id>/<n>.html).
    if (!chapters.length) {
      const idMatch = cleanPath.match(/novel\/(\d+)/);
      if (idMatch) {
        const linkRe = new RegExp('novel/' + idMatch[1] + '/\\d+\\.html$');
        $('a[href]').each((_, el) => {
          const href = $(el).attr('href') || '';
          if (!linkRe.test(href)) return;
          pushChapter($(el).text().trim(), href);
        });
      }
    }

    // Single-chapter works render the body on the novel page itself.
    if (!chapters.length) {
      chapters.push({ name, path: cleanPath, chapterNumber: 1 });
    }

    return {
      path: cleanPath,
      name,
      cover: COVER,
      author,
      summary: summary || undefined,
      genres: genres.length ? genres.join(', ') : undefined,
      status: NovelStatus.Unknown,
      chapters,
    };
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const cleanPath = chapterPath.replace(/^\//, '');
    const body = await this.fetchPath(cleanPath);
    const $ = parseHTML(body);

    const parts: string[] = [];
    const maegaki = $('#maegaki');
    const honbun = $('#honbun');
    const atogaki = $('#atogaki');
    [maegaki, honbun, atogaki].forEach(el => el.find('script').remove());

    if (maegaki.html() && maegaki.html()?.trim()) {
      parts.push('<div class="maegaki">' + maegaki.html() + '</div><hr>');
    }
    if (honbun.html() && honbun.html()?.trim()) {
      parts.push('<div class="honbun">' + honbun.html() + '</div>');
    }
    if (atogaki.html() && atogaki.html()?.trim()) {
      parts.push('<hr><div class="atogaki">' + atogaki.html() + '</div>');
    }

    return parts.join('\n') || body;
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const url =
      this.site +
      'search/?mode=search_r18&word=' +
      encodeURIComponent(searchTerm) +
      '&page=' +
      Math.max(1, pageNo || 1);
    const body = await this.fetchPage(url);
    return this.parseNovels(body);
  }

  resolveUrl(path: string): string {
    if (/^https?:\/\//i.test(path)) return path;
    return this.site + path.replace(/^\//, '');
  }

  filters = {
    ranking: {
      type: FilterTypes.Picker,
      label: 'R18ランキング',
      value: 'rank_r18_day',
      options: [
        { label: 'R18 日間', value: 'rank_r18_day' },
        { label: 'R18 週間', value: 'rank_r18_week' },
        { label: 'R18 月間', value: 'rank_r18_month' },
        { label: 'R18 四半期', value: 'rank_r18_3month' },
        { label: 'R18 年間', value: 'rank_r18_year' },
        { label: 'R18 累計', value: 'rank_r18_total' },
        { label: 'R18 日間加点', value: 'rank_r18_add_day' },
        { label: 'R18 新作日間', value: 'rank_r18_new' },
        { label: 'R18 ルーキー日間', value: 'rank_r18_new_user' },
        { label: 'R18 完結累計', value: 'rank_r18_complete_total' },
        { label: 'R18 相対評価', value: 'rank_r18_relative' },
        { label: 'R18 完結相対評価', value: 'rank_r18_complete_relative' },
        { label: 'R18 WSI', value: 'rank_r18_wsi' },
        { label: 'R18二次 日間', value: 'rank_r18_2_day' },
        { label: 'R18オリ 日間', value: 'rank_r18_ori_day' },
        { label: 'R18 お気に率', value: 'rank_r18_favo_ratio_nocolor' },
        { label: 'R18 日間加点透明', value: 'rank_r18_add_day2' },
      ],
    },
    tag: {
      type: FilterTypes.TextInput,
      label: 'タグ（入力するとタグ検索）',
      value: '',
    },
  } satisfies Filters;
}

export default new HamelnR18();
