import { fetchText, fetchViaWebview } from '@libs/fetch';
import { Plugin } from '@/types/plugin';
import { Filters, FilterTypes } from '@libs/filterInputs';
import { load as loadCheerio } from 'cheerio';
import { NovelStatus } from '@libs/novelStatus';

const isChallengePage = (html: string): boolean =>
  html.includes('challenges.cloudflare.com') ||
  html.includes('Just a moment') ||
  html.includes('/cdn-cgi/challenge-platform');

const CHALLENGE_GUIDANCE =
  'Cloudflareの確認画面で止まっています。右上の地球アイコン（WebView）から syosetu.org を一度開いて確認を通したあと、再読み込みしてください。';

class HamelnPlugin implements Plugin.PluginBase {
  id = 'syosetuOrg';
  name = 'ハーメルン';
  icon = 'src/jp/syosetuOrg/icon.png';
  site = 'https://syosetu.org';
  version = '1.0.1';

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

  private async fetchHamelnHtml(url: string, waitForSelector?: string): Promise<string> {
    let challengeHtml = '';
    if (typeof fetchViaWebview === 'function') {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const res = await fetchViaWebview(url, {
            waitForSelector,
            timeoutMs: 30000,
          });
          if (res && res.html) {
            if (!isChallengePage(res.html)) return res.html;
            challengeHtml = res.html;
          }
        } catch {
          // fall through to fetchText
        }
        if (!challengeHtml) break;
      }
    }

    const body = await fetchText(url, { headers: this.fetchHeaders });
    if (body && !isChallengePage(body)) return body;

    const result = challengeHtml || body || '';
    if (result && isChallengePage(result)) {
      throw new Error(CHALLENGE_GUIDANCE);
    }
    return result;
  }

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
      url = `${this.site}/search/?mode=search&type=45&page=${pageNo}`;
    } else {
      if (pageNo > 1) return [];
      const mode = filters?.ranking?.value || 'rank_day';
      url = `${this.site}/?mode=${mode}`;
    }

    const body = await this.fetchHamelnHtml(url, 'a.blo_title_link');
    return this.parseNovelList(body);
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const cleanPath = this.toPath(novelPath);
    const url = `${this.site}${cleanPath}`;
    const body = await this.fetchHamelnHtml(url, '.ss');
    const $ = loadCheerio(body);

    const novel: Plugin.SourceNovel = {
      path: cleanPath,
      name: 'Untitled',
      status: NovelStatus.Ongoing,
    };

    const ssBlock = $('.ss').first();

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
    const body = await this.fetchHamelnHtml(url, '#honbun');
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
    const body = await this.fetchHamelnHtml(url, '.section3.search-result');
    return this.parseNovelList(body);
  }
}

export default new HamelnPlugin();
