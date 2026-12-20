import { load as parseHTML } from 'cheerio';
import { fetchViaWebview } from '@libs/fetch';
import { Plugin } from '@/types/plugin';
import { Filters, FilterTypes } from '@libs/filterInputs';

const DEFAULT_COVER =
  'https://syosetu.org/favicon.ico';

class Hameln implements Plugin.PluginBase {
  id = 'syosetuOrg';
  name = 'ハーメルン';
  icon = 'src/jp/hameln/icon.png';
  site = 'https://syosetu.org/';
  version = '1.0.3';

  filters: Filters = {
    ranking: {
      label: 'ランキング種類',
      value: 'rank_day',
      type: FilterTypes.Picker,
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
  };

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

  private normalizeNovelPath(href: string): string {
    return href
      .replace(/^https?:\/\/syosetu\.org\//, '')
      .replace(/^\//, '');
  }

  private parseNovels(html: string): Plugin.NovelItem[] {
    const $ = parseHTML(html);
    const novels: Plugin.NovelItem[] = [];
    const seen = new Set<string>();

    // PC版レイアウト
    $('.section3.search-result').each((_, el) => {
      const titleEl = $(el).find('a.blo_title_link').first();
      const href = titleEl.attr('href');
      const name = titleEl.text().trim();
      if (!href || !name) return;

      const path = this.normalizeNovelPath(href);
      if (seen.has(path)) return;
      seen.add(path);

      novels.push({ name, path, cover: DEFAULT_COVER });
    });

    // スマホ版レイアウト
    if (novels.length === 0) {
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
        if (!name) return;

        const path = this.normalizeNovelPath(href);
        if (seen.has(path)) return;
        seen.add(path);

        novels.push({ name, path, cover: DEFAULT_COVER });
      });
    }

    return novels;
  }

  async popularNovels(
    pageNo: number,
    { filters }: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    if (pageNo > 1) return [];
    const mode = filters?.ranking?.value || 'rank_day';
    const url = `${this.site}?mode=${mode}`;
    const body = await this.fetchPage(url);
    return this.parseNovels(body);
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const cleanPath = novelPath.replace(/^\//, '');
    const url = `${this.site}${cleanPath}`;
    const body = await this.fetchPage(url);
    const $ = parseHTML(body);

    const name =
      $('span[itemprop="name"]').first().text().trim() ||
      $('h1 a').first().text().trim() ||
      $('h1').first().text().trim() ||
      '無題';

    const author =
      $('[itemprop="author"]').first().text().trim() ||
      $('a[href*="/user/"]').first().text().trim() ||
      '';

    const genres: string[] = [];
    $(
      '[itemprop="genre"] a, [itemprop="keywords"] a, a.alert_color',
    ).each((_, el) => {
      const t = $(el).text().trim();
      if (t && !genres.includes(t)) genres.push(t);
    });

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
    const baseNovelUrl = cleanPath.endsWith('/') ? cleanPath : `${cleanPath}/`;

    $('li.episode-list__item a[href]').each((index, el) => {
      const anchor = $(el);
      const href = anchor.attr('href');
      if (!href) return;

      const chName =
        anchor.find('span[id^="sio"]').first().text().trim() ||
        anchor.clone().find('.date, time').remove().end().text().trim() ||
        `第${index + 1}話`;

      let chPath = href;
      if (chPath.startsWith('./')) {
        chPath = baseNovelUrl + chPath.slice(2);
      } else {
        chPath = this.normalizeNovelPath(chPath);
      }

      const releaseTime =
        anchor.find('time').first().text().trim() ||
        anchor.find('.date').first().text().trim() ||
        undefined;

      chapters.push({
        name: chName,
        path: chPath,
        releaseTime,
        chapterNumber: index + 1,
      });
    });

    if (chapters.length === 0) {
      chapters.push({
        name: '本編',
        path: cleanPath,
        chapterNumber: 1,
      });
    }

    return {
      path: cleanPath,
      name,
      cover: DEFAULT_COVER,
      author,
      summary,
      genres: genres.join(', '),
      status: 'Ongoing',
      chapters,
    };
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const cleanPath = chapterPath.replace(/^\//, '');
    const url = `${this.site}${cleanPath}`;
    const body = await this.fetchPage(url);
    const $ = parseHTML(body);

    const parts: string[] = [];
    const maegaki = $('#maegaki').html();
    const honbun = $('#honbun').html();
    const atogaki = $('#atogaki').html();

    if (maegaki && maegaki.trim()) {
      parts.push(`<div class="maegaki">${maegaki}</div><hr>`);
    }
    if (honbun && honbun.trim()) {
      parts.push(`<div class="honbun">${honbun}</div>`);
    }
    if (atogaki && atogaki.trim()) {
      parts.push(`<hr><div class="atogaki">${atogaki}</div>`);
    }

    return parts.join('\n') || body;
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const url = `${this.site}search/?mode=search&word=${encodeURIComponent(searchTerm)}&page=${pageNo}`;
    const body = await this.fetchPage(url);
    return this.parseNovels(body);
  }
}

export default new Hameln();
