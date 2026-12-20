import { fetchText } from '@libs/fetch';
import { Plugin } from '@/types/plugin';
import { Filters, FilterTypes } from '@libs/filterInputs';
import { load as loadCheerio } from 'cheerio';
import { NovelStatus } from '@libs/novelStatus';

class HamelnPlugin implements Plugin.PluginBase {
  id = 'syosetuOrg';
  name = 'ハーメルン';
  icon = 'src/jp/syosetuOrg/icon.png';
  site = 'https://syosetu.org';
  version = '1.0.0';

  filters = {
    ranking: {
      type: FilterTypes.Picker,
      label: 'ランキング',
      value: 'rank_day',
      options: [
        { label: '総合 日間', value: 'rank_day' },
        { label: '総合 日間(加点)', value: 'rank_add_day' },
        { label: '総合 週間', value: 'rank_week' },
        { label: '総合 月間', value: 'rank_month' },
        { label: '総合 四半期', value: 'rank_3month' },
        { label: '総合 年間', value: 'rank_year' },
        { label: '総合 累計', value: 'rank_total' },
        { label: '総合 完結累計', value: 'rank_complete_total' },
        { label: '総合 相対評価', value: 'rank_relative' },
        { label: '新作 日間(加点)', value: 'rank_new' },
        { label: 'ルーキー 日間(加点)', value: 'rank_new_user' },
        { label: '二次創作 日間', value: 'rank_2_day' },
        { label: 'オリジナル 日間', value: 'rank_ori_day' },
        { label: '短編 日間', value: 'rank_ss_day' },
      ],
    },
  } satisfies Filters;

  private fetchHeaders = {
    Cookie: 'over18=off',
  };

  private toPath(href: string, basePath?: string): string {
    if (!href) return '';
    if (href.startsWith('http://') || href.startsWith('https://')) {
      try {
        return new URL(href).pathname;
      } catch {
        return href;
      }
    }
    if (href.startsWith('./') && basePath) {
      const normalizedBase = basePath.endsWith('/') ? basePath : `${basePath}/`;
      return `${normalizedBase}${href.slice(2)}`;
    }
    return href.startsWith('/') ? href : `/${href}`;
  }

  private parseNovelList(html: string): Plugin.NovelItem[] {
    const $ = loadCheerio(html);
    const novels: Plugin.NovelItem[] = [];

    $('.section3.search-result').each((_, el) => {
      const link = $(el).find('a.blo_title_link').first();
      const name = link.text().trim();
      const href = link.attr('href') || '';
      const path = this.toPath(href);
      if (name && path) {
        novels.push({ name, path });
      }
    });

    return novels;
  }

  async popularNovels(
    pageNo: number,
    { showLatestNovels, filters }: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    let url: string;

    if (showLatestNovels) {
      // 最終更新日時(新しい順)
      url = `${this.site}/search/?mode=search&type=45&page=${pageNo}`;
    } else {
      // ハーメルンのランキングは1ページに100件表示（ページングなし）
      if (pageNo > 1) return [];
      const mode = filters?.ranking?.value || 'rank_day';
      url = `${this.site}/?mode=${mode}`;
    }

    const body = await fetchText(url, { headers: this.fetchHeaders });
    return this.parseNovelList(body);
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const cleanPath = this.toPath(novelPath);
    const url = `${this.site}${cleanPath}`;
    const body = await fetchText(url, { headers: this.fetchHeaders });
    const $ = loadCheerio(body);

    const novel: Plugin.SourceNovel = {
      path: cleanPath,
      name: 'Untitled',
      status: NovelStatus.Ongoing,
    };

    const ssBlock = $('.ss').first();

    // 連載小説 vs 短編小説でタイトル・作者のDOM構造が異なる
    const itempropName = ssBlock.find('[itemprop="name"]').first().text().trim();
    if (itempropName) {
      novel.name = itempropName;
      novel.author =
        ssBlock.find('[itemprop="author"] [itemprop="name"]').first().text().trim() ||
        ssBlock.find('[itemprop="author"]').first().text().trim();
    } else {
      novel.name =
        ssBlock.find('p span a[href="./"]').first().text().trim() ||
        $('title').text().replace(/ - ハーメルン$/, '').trim();
      novel.author = ssBlock.find('p a[href*="/user/"]').first().text().trim();
    }

    const genreTags: string[] = [];
    ssBlock.find('[itemprop="genre"] a, a.alert_color, [itemprop="keywords"] a').each((_, el) => {
      const t = $(el).text().trim();
      if (t && !genreTags.includes(t)) genreTags.push(t);
    });
    if (genreTags.length > 0) {
      novel.genres = genreTags.join(',');
    }

    // あらすじ（最初の .ss 内の <hr> で区切られた末尾ブロック付近）
    const ssHtml = ssBlock.html() || '';
    const hrParts = ssHtml.split(/<hr[^>]*>/i);
    if (hrParts.length >= 3) {
      const summaryText = loadCheerio(hrParts[hrParts.length - 1]).text().trim();
      if (summaryText) {
        novel.summary = summaryText;
      }
    }

    if (ssBlock.text().includes('完結')) {
      novel.status = NovelStatus.Completed;
    }

    const chapters: Plugin.ChapterItem[] = [];
    const episodeLinks = $('li.episode-list__item a.episode-list__link');

    if (episodeLinks.length > 0) {
      episodeLinks.each((idx, el) => {
        const a = $(el);
        const name = a.find('.episode-list__title').text().trim() || a.text().trim();
        const href = a.attr('href') || '';
        const path = this.toPath(href, cleanPath);
        const releaseTime = a.find('.episode-list__date').text().trim();
        if (name && path) {
          chapters.push({
            name,
            path,
            releaseTime: releaseTime || undefined,
            chapterNumber: idx + 1,
          });
        }
      });
    } else if ($('#honbun').length > 0) {
      // 短編（目次がなく本文が直接載っている形式）
      chapters.push({
        name: novel.name,
        path: cleanPath,
        chapterNumber: 1,
      });
    }

    novel.chapters = chapters;
    return novel;
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const cleanPath = this.toPath(chapterPath);
    const url = `${this.site}${cleanPath}`;
    const body = await fetchText(url, { headers: this.fetchHeaders });
    const $ = loadCheerio(body);

    const maegaki = $('#maegaki').html()?.trim();
    const honbun = $('#honbun').html()?.trim() || '';
    const atogaki = $('#atogaki').html()?.trim();

    const parts: string[] = [];
    if (maegaki) parts.push(`<div class="maegaki">${maegaki}</div><hr/>`);
    parts.push(`<div class="honbun">${honbun}</div>`);
    if (atogaki) parts.push(`<hr/><div class="atogaki">${atogaki}</div>`);

    return parts.join('\n');
  }

  async searchNovels(searchTerm: string, pageNo: number): Promise<Plugin.NovelItem[]> {
    const url = `${this.site}/search/?mode=search&word=${encodeURIComponent(searchTerm)}&page=${pageNo}`;
    const body = await fetchText(url, { headers: this.fetchHeaders });
    return this.parseNovelList(body);
  }
}

export default new HamelnPlugin();
