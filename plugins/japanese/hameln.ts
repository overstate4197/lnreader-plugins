import { load as parseHTML } from 'cheerio';
import { fetchViaWebview } from '@libs/fetch';
import { Plugin } from '@/types/plugin';
import { FilterTypes, Filters } from '@libs/filterInputs';
import { NovelStatus } from '@libs/novelStatus';

const COVER = 'https://syosetu.org/favicon.ico';

// syosetu.org sits behind Cloudflare, so pages are fetched through
// the app WebView, which passes the check like a real browser.
// (Plain plugin fetches get the challenge page, and the older
// waitForSelector variant returned nothing on-device; the plain
// timeout-only call is the one verified working, 2026-12-20.)
class Hameln implements Plugin.PluginBase {
  id = 'hameln';
  name = 'Hameln';
  icon = 'src/jp/hameln/logo.png';
  site = 'https://syosetu.org/';
  version = '1.3.6';

  private async fetchPage(url: string): Promise<string> {
    const res = await fetchViaWebview(url, { timeoutMs: 30000 });
    const body = (res && res.html) || '';
    if (
      !body ||
      body.includes('Just a moment...') ||
      body.includes('cf-browser-verification') ||
      body.includes('Enable JavaScript and cookies to continue')
    ) {
      throw new Error(
        'Cloudflareの確認画面で止まっています。右上の地球アイコン（WebView）から syosetu.org を一度開いて確認を通したあと、再読み込みしてください。',
      );
    }
    return body;
  }

  private normalizePath(href: string): string {
    return href.replace(/^https?:\/\/syosetu\.org\//, '').replace(/^\//, '');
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
          'search/?tag=' +
          encodeURIComponent(tag) +
          '&page=' +
          Math.max(1, pageNo || 1),
      );
      return this.parseNovels(body);
    }
    if (pageNo > 1) return [];
    const mode = filters.ranking.value || 'rank_day';
    const body = await this.fetchPage(this.site + '?mode=' + mode);
    return this.parseNovels(body);
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const cleanPath = novelPath.replace(/^\//, '');
    const body = await this.fetchPage(this.site + cleanPath);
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
    const body = await this.fetchPage(this.site + cleanPath);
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
      'search/?mode=search&word=' +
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
      label: 'ランキング',
      value: 'rank_day',
      options: [
        { label: '総合 日間', value: 'rank_day' },
        { label: '総合 週間', value: 'rank_week' },
        { label: '総合 月間', value: 'rank_month' },
        { label: '総合 四半期', value: 'rank_3month' },
        { label: '総合 年間', value: 'rank_year' },
        { label: '総合 累計', value: 'rank_total' },
        { label: '総合 日間加点', value: 'rank_add_day' },
        { label: '総合 新作日間', value: 'rank_new' },
        { label: '総合 ルーキー日間', value: 'rank_new_user' },
        { label: '総合 完結累計', value: 'rank_complete_total' },
        { label: '総合 相対評価', value: 'rank_relative' },
        { label: '総合 完結相対評価', value: 'rank_complete_relative' },
        { label: '総合 WSI', value: 'rank_wsi' },
        { label: '二次創作 日間', value: 'rank_2_day' },
        { label: '二次創作 週間', value: 'rank_2_week' },
        { label: '二次創作 月間', value: 'rank_2_month' },
        { label: '二次創作 四半期', value: 'rank_2_3month' },
        { label: '二次創作 年間', value: 'rank_2_year' },
        { label: '二次創作 累計', value: 'rank_2_total' },
        { label: '二次創作 日間加点', value: 'rank_2_add_day' },
        { label: '二次創作 新作日間', value: 'rank_2_new' },
        { label: '二次創作 ルーキー日間', value: 'rank_2_new_user' },
        { label: '二次創作 完結累計', value: 'rank_2_complete_total' },
        { label: '二次創作 相対評価', value: 'rank_2_relative' },
        { label: '二次創作 完結相対評価', value: 'rank_2_complete_relative' },
        { label: '二次創作 WSI', value: 'rank_2_wsi' },
        { label: 'オリジナル 日間', value: 'rank_ori_day' },
        { label: 'オリジナル 週間', value: 'rank_ori_week' },
        { label: 'オリジナル 月間', value: 'rank_ori_month' },
        { label: 'オリジナル 四半期', value: 'rank_ori_3month' },
        { label: 'オリジナル 年間', value: 'rank_ori_year' },
        { label: 'オリジナル 累計', value: 'rank_ori_total' },
        { label: 'オリジナル 日間加点', value: 'rank_ori_add_day' },
        { label: 'オリジナル 新作日間', value: 'rank_ori_new' },
        { label: 'オリジナル ルーキー日間', value: 'rank_ori_new_user' },
        { label: 'オリジナル 完結累計', value: 'rank_ori_complete_total' },
        { label: 'オリジナル 相対評価', value: 'rank_ori_relative' },
        { label: 'オリジナル 完結相対評価', value: 'rank_ori_complete_relative' },
        { label: 'オリジナル WSI', value: 'rank_ori_wsi' },
        { label: '短編 日間', value: 'rank_ss_day' },
        { label: '短編 週間', value: 'rank_ss_week' },
        { label: '短編 月間', value: 'rank_ss_month' },
        { label: '短編 四半期', value: 'rank_ss_3month' },
        { label: '短編 年間', value: 'rank_ss_year' },
        { label: '短編 累計', value: 'rank_ss_total' },
        { label: '短編 相対評価', value: 'rank_ss_relative' },
        { label: '短編 WSI', value: 'rank_ss_wsi' },
        { label: 'お気に率', value: 'rank_favo_ratio_nocolor' },
        { label: '日間加点透明', value: 'rank_add_day2' },
        { label: '週間その他原作', value: 'rank_other_week' },
      ],
    },
    tag: {
      type: FilterTypes.TextInput,
      label: 'タグ（入力するとタグ検索）',
      value: '',
    },
  } satisfies Filters;
}

export default new Hameln();
