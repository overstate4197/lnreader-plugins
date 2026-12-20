Object.defineProperty(exports, "__esModule", { value: true });
var fetch_1 = require("@libs/fetch");
var filterInputs_1 = require("@libs/filterInputs");
var cheerio_1 = require("cheerio");
var novelStatus_1 = require("@libs/novelStatus");

function isChallengePage(html) {
    return (
        html.indexOf("challenges.cloudflare.com") !== -1 ||
        html.indexOf("Just a moment") !== -1 ||
        html.indexOf("/cdn-cgi/challenge-platform") !== -1
    );
}

var CHALLENGE_GUIDANCE =
    "Cloudflareの確認画面で止まっています。右上の地球アイコン（WebView）から syosetu.org を一度開いて確認を通したあと、再読み込みしてください。";

var HamelnPlugin = /** @class */ (function () {
    function HamelnPlugin() {
        this.id = "syosetuOrg";
        this.name = "ハーメルン";
        this.icon = "src/jp/syosetuOrg/icon.png";
        this.site = "https://syosetu.org";
        this.version = "1.0.1";
        this.fetchHeaders = {
            Cookie: "over18=off",
        };
        this.filters = {
            ranking: {
                type: filterInputs_1.FilterTypes.Picker,
                label: "ランキング",
                value: "rank_day",
                options: [
                    { label: "総合 日間", value: "rank_day" },
                    { label: "総合 日間(加点)", value: "rank_add_day" },
                    { label: "総合 週間", value: "rank_week" },
                    { label: "総合 月間", value: "rank_month" },
                    { label: "総合 四半期", value: "rank_3month" },
                    { label: "総合 年間", value: "rank_year" },
                    { label: "総合 累計", value: "rank_total" },
                    { label: "総合 完結累計", value: "rank_complete_total" },
                    { label: "総合 相対評価", value: "rank_relative" },
                    { label: "新作 日間(加点)", value: "rank_new" },
                    { label: "ルーキー 日間(加点)", value: "rank_new_user" },
                    { label: "二次創作 日間", value: "rank_2_day" },
                    { label: "オリジナル 日間", value: "rank_ori_day" },
                    { label: "短編 日間", value: "rank_ss_day" },
                ],
            },
        };
    }

    HamelnPlugin.prototype.fetchHamelnHtml = async function (url, waitForSelector) {
        var challengeHtml = "";
        if (typeof fetch_1.fetchViaWebview === "function") {
            for (var attempt = 0; attempt < 2; attempt++) {
                try {
                    var res = await (0, fetch_1.fetchViaWebview)(url, {
                        waitForSelector: waitForSelector,
                        timeoutMs: 30000,
                    });
                    if (res && res.html) {
                        if (!isChallengePage(res.html)) return res.html;
                        challengeHtml = res.html;
                    }
                } catch (e) {
                    // fall through to fetchText
                }
                if (!challengeHtml) break;
            }
        }

        var body = await (0, fetch_1.fetchText)(url, { headers: this.fetchHeaders });
        if (body && !isChallengePage(body)) return body;

        var result = challengeHtml || body || "";
        if (result && isChallengePage(result)) {
            throw new Error(CHALLENGE_GUIDANCE);
        }
        return result;
    };

    HamelnPlugin.prototype.toPath = function (href, basePath) {
        if (!href) return "";
        if (href.indexOf("http://") === 0 || href.indexOf("https://") === 0) {
            try {
                return new URL(href).pathname;
            } catch (e) {
                return href;
            }
        }
        if (href.indexOf("./") === 0 && basePath) {
            var normalizedBase = basePath.charAt(basePath.length - 1) === "/" ? basePath : basePath + "/";
            return normalizedBase + href.slice(2);
        }
        return href.charAt(0) === "/" ? href : "/" + href;
    };

    HamelnPlugin.prototype.parseNovelList = function (html) {
        var self = this;
        var $ = (0, cheerio_1.load)(html);
        var novels = [];
        $(".section3.search-result").each(function (_, el) {
            var link = $(el).find("a.blo_title_link").first();
            var name = link.text().trim();
            var href = link.attr("href") || "";
            var path = self.toPath(href);
            if (name && path) {
                novels.push({ name: name, path: path });
            }
        });
        return novels;
    };

    HamelnPlugin.prototype.popularNovels = async function (pageNo, options) {
        var showLatestNovels = options && options.showLatestNovels;
        var filters = options && options.filters;
        var url;
        if (showLatestNovels) {
            url = this.site + "/search/?mode=search&type=45&page=" + pageNo;
        } else {
            if (pageNo > 1) return [];
            var mode = (filters && filters.ranking && filters.ranking.value) || "rank_day";
            url = this.site + "/?mode=" + mode;
        }
        var body = await this.fetchHamelnHtml(url, "a.blo_title_link");
        return this.parseNovelList(body);
    };

    HamelnPlugin.prototype.parseNovel = async function (novelPath) {
        var self = this;
        var cleanPath = this.toPath(novelPath);
        var url = this.site + cleanPath;
        var body = await this.fetchHamelnHtml(url, ".ss");
        var $ = (0, cheerio_1.load)(body);

        var novel = {
            path: cleanPath,
            name: "Untitled",
            status: novelStatus_1.NovelStatus.Ongoing,
        };

        var ssBlock = $(".ss").first();
        var itempropName = ssBlock.find('[itemprop="name"]').first().text().trim();
        if (itempropName) {
            novel.name = itempropName;
            novel.author =
                ssBlock.find('[itemprop="author"] [itemprop="name"]').first().text().trim() ||
                ssBlock.find('[itemprop="author"]').first().text().trim();
        } else {
            novel.name =
                ssBlock.find('p span a[href="./"]').first().text().trim() ||
                $("title").text().replace(/ - ハーメルン$/, "").trim();
            novel.author = ssBlock.find('p a[href*="/user/"]').first().text().trim();
        }

        var genreTags = [];
        ssBlock.find('[itemprop="genre"] a, a.alert_color, [itemprop="keywords"] a').each(function (_, el) {
            var t = $(el).text().trim();
            if (t && genreTags.indexOf(t) === -1) {
                genreTags.push(t);
            }
        });
        if (genreTags.length > 0) {
            novel.genres = genreTags.join(",");
        }

        var ssHtml = ssBlock.html() || "";
        var hrParts = ssHtml.split(/<hr[^>]*>/i);
        if (hrParts.length >= 3) {
            var summaryText = (0, cheerio_1.load)(hrParts[hrParts.length - 1]).text().trim();
            if (summaryText) {
                novel.summary = summaryText;
            }
        }

        if (ssBlock.text().indexOf("完結") !== -1) {
            novel.status = novelStatus_1.NovelStatus.Completed;
        }

        var chapters = [];
        var episodeLinks = $("li.episode-list__item a.episode-list__link");
        if (episodeLinks.length > 0) {
            episodeLinks.each(function (idx, el) {
                var a = $(el);
                var name = a.find(".episode-list__title").text().trim() || a.text().trim();
                var href = a.attr("href") || "";
                var path = self.toPath(href, cleanPath);
                var releaseTime = a.find(".episode-list__date").text().trim();
                if (name && path) {
                    chapters.push({
                        name: name,
                        path: path,
                        releaseTime: releaseTime || undefined,
                        chapterNumber: idx + 1,
                    });
                }
            });
        } else if ($("#honbun").length > 0) {
            chapters.push({
                name: novel.name,
                path: cleanPath,
                chapterNumber: 1,
            });
        }

        novel.chapters = chapters;
        return novel;
    };

    HamelnPlugin.prototype.parseChapter = async function (chapterPath) {
        var cleanPath = this.toPath(chapterPath);
        var url = this.site + cleanPath;
        var body = await this.fetchHamelnHtml(url, "#honbun");
        var $ = (0, cheerio_1.load)(body);

        var maegakiEl = $("#maegaki");
        var honbunEl = $("#honbun");
        var atogakiEl = $("#atogaki");

        var maegaki = maegakiEl.length ? (maegakiEl.html() || "").trim() : "";
        var honbun = honbunEl.length ? (honbunEl.html() || "").trim() : "";
        var atogaki = atogakiEl.length ? (atogakiEl.html() || "").trim() : "";

        var parts = [];
        if (maegaki) parts.push('<div class="maegaki">' + maegaki + "</div><hr/>");
        parts.push('<div class="honbun">' + honbun + "</div>");
        if (atogaki) parts.push('<hr/><div class="atogaki">' + atogaki + "</div>");

        return parts.join("\n");
    };

    HamelnPlugin.prototype.searchNovels = async function (searchTerm, pageNo) {
        var url = this.site + "/search/?mode=search&word=" + encodeURIComponent(searchTerm) + "&page=" + pageNo;
        var body = await this.fetchHamelnHtml(url, ".section3.search-result");
        return this.parseNovelList(body);
    };

    return HamelnPlugin;
}());

exports.default = new HamelnPlugin();
