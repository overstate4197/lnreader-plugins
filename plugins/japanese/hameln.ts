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
  version = '1.2.0';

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

    // PC layout (ranking / search results).
    $('.section3.search-result').each((_, el) => {
      const titleEl = $(el).find('a.blo_title_link').first();
      const href = titleEl.attr('href');
      if (href) push(titleEl.text().trim(), href);
    });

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
        push(name, href);
      });
    }

    return novels;
  }

  async popularNovels(
    pageNo: number,
    { filters }: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    if (pageNo > 1) return [];
    const mode = filters.ranking.value || 'rank_day';
    const body = await this.fetchPage(this.site + '?mode=' + mode);
    return this.parseNovels(body);
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const cleanPath = novelPath.replace(/^\//, '');
    const body = await this.fetchPage(this.site + cleanPath);
    const $ = parseHTML(body);

    const name =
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
        { label: '総合 四半期', value: 'rank_quarter' },
        { label: '総合 年間', value: 'rank_year' },
        { label: '総合 累計', value: 'rank_all' },
        { label: '二次創作 日間', value: 'rank_ss_day' },
        { label: 'オリジナル 日間', value: 'rank_ori_day' },
        { label: '短編 日間', value: 'rank_short_day' },
      ],
    },
  } satisfies Filters;
}

export default new Hameln();
