"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
var cheerio_1 = require("cheerio");
var fetch_1 = require("@libs/fetch");
var filterInputs_1 = require("@libs/filterInputs");

var DEFAULT_COVER = "https://syosetu.org/favicon.ico";

var Hameln = /** @class */ (function () {
    function Hameln() {
        this.id = "syosetuOrg";
        this.name = "ハーメルン";
        this.icon = "src/jp/hameln/icon.png";
        this.site = "https://syosetu.org/";
        this.version = "1.0.3";
        this.filters = {
            ranking: {
                label: "ランキング種類",
                value: "rank_day",
                type: filterInputs_1.FilterTypes.Picker,
                options: [
                    { label: "総合 日間", value: "rank_day" },
                    { label: "総合 週間", value: "rank_week" },
                    { label: "総合 月間", value: "rank_month" },
                    { label: "総合 四半期", value: "rank_quarter" },
                    { label: "総合 年間", value: "rank_year" },
                    { label: "総合 累計", value: "rank_all" },
                    { label: "二次創作 日間", value: "rank_ss_day" },
                    { label: "オリジナル 日間", value: "rank_ori_day" },
                    { label: "短編 日間", value: "rank_short_day" }
                ]
            }
        };
    }

    Hameln.prototype.fetchPage = async function (url) {
        var res = await (0, fetch_1.fetchViaWebview)(url, { timeoutMs: 30000 });
        var body = (res && res.html) || "";
        if (
            !body ||
            body.indexOf("Just a moment...") !== -1 ||
            body.indexOf("cf-browser-verification") !== -1 ||
            body.indexOf("Enable JavaScript and cookies to continue") !== -1
        ) {
            throw new Error(
                "Cloudflareの確認画面で止まっています。右上の地球アイコン（WebView）から syosetu.org を一度開いて確認を通したあと、再読み込みしてください。"
            );
        }
        return body;
    };

    Hameln.prototype.normalizeNovelPath = function (href) {
        return href.replace(/^https?:\/\/syosetu\.org\//, "").replace(/^\//, "");
    };

    Hameln.prototype.parseNovels = function (html) {
        var _this = this;
        var $ = (0, cheerio_1.load)(html);
        var novels = [];
        var seen = {};

        // PC版レイアウト
        $(".section3.search-result").each(function (_, el) {
            var titleEl = $(el).find("a.blo_title_link").first();
            var href = titleEl.attr("href");
            var name = titleEl.text().trim();
            if (!href || !name) return;

            var path = _this.normalizeNovelPath(href);
            if (seen[path]) return;
            seen[path] = true;

            novels.push({ name: name, path: path, cover: DEFAULT_COVER });
        });

        // スマホ版レイアウト
        if (novels.length === 0) {
            $('h3 a.search_novel_title, h3 a[href*="/novel/"]').each(function (_, el) {
                var anchor = $(el);
                var href = anchor.attr("href");
                if (!href || !/\/novel\/\d+\/?$/.test(href)) return;

                var name = anchor
                    .clone()
                    .find(".search_novel_order")
                    .remove()
                    .end()
                    .text()
                    .trim();
                if (!name) return;

                var path = _this.normalizeNovelPath(href);
                if (seen[path]) return;
                seen[path] = true;

                novels.push({ name: name, path: path, cover: DEFAULT_COVER });
            });
        }

        return novels;
    };

    Hameln.prototype.popularNovels = async function (pageNo, options) {
        if (pageNo > 1) return [];
        var filters = options && options.filters;
        var mode = (filters && filters.ranking && filters.ranking.value) || "rank_day";
        var url = this.site + "?mode=" + mode;
        var body = await this.fetchPage(url);
        return this.parseNovels(body);
    };

    Hameln.prototype.parseNovel = async function (novelPath) {
        var _this = this;
        var cleanPath = novelPath.replace(/^\//, "");
        var url = this.site + cleanPath;
        var body = await this.fetchPage(url);
        var $ = (0, cheerio_1.load)(body);

        var name =
            $('span[itemprop="name"]').first().text().trim() ||
            $("h1 a").first().text().trim() ||
            $("h1").first().text().trim() ||
            "無題";

        var author =
            $('[itemprop="author"]').first().text().trim() ||
            $('a[href*="/user/"]').first().text().trim() ||
            "";

        var genres = [];
        $('[itemprop="genre"] a, [itemprop="keywords"] a, a.alert_color').each(function (_, el) {
            var t = $(el).text().trim();
            if (t && genres.indexOf(t) === -1) genres.push(t);
        });

        var summary = "";
        var entryBox = $("#entry_box").first();
        if (entryBox.length) {
            var cloned = entryBox.clone();
            cloned.find('[itemprop="genre"], [itemprop="keywords"], a').remove();
            summary = cloned
                .text()
                .replace(/原作：[\s\S]*?タグ：/g, "")
                .replace(/タグ：/g, "")
                .trim();
        }
        if (!summary) {
            summary = $(".ss .intro, #maind .ss div").first().text().trim();
        }

        var chapters = [];
        var baseNovelUrl = cleanPath.slice(-1) === "/" ? cleanPath : cleanPath + "/";

        $("li.episode-list__item a[href]").each(function (index, el) {
            var anchor = $(el);
            var href = anchor.attr("href");
            if (!href) return;

            var chName =
                anchor.find('span[id^="sio"]').first().text().trim() ||
                anchor.clone().find(".date, time").remove().end().text().trim() ||
                "第" + (index + 1) + "話";

            var chPath = href;
            if (chPath.indexOf("./") === 0) {
                chPath = baseNovelUrl + chPath.slice(2);
            } else {
                chPath = _this.normalizeNovelPath(chPath);
            }

            var releaseTime =
                anchor.find("time").first().text().trim() ||
                anchor.find(".date").first().text().trim() ||
                undefined;

            chapters.push({
                name: chName,
                path: chPath,
                releaseTime: releaseTime,
                chapterNumber: index + 1
            });
        });

        if (chapters.length === 0) {
            chapters.push({
                name: "本編",
                path: cleanPath,
                chapterNumber: 1
            });
        }

        return {
            path: cleanPath,
            name: name,
            cover: DEFAULT_COVER,
            author: author,
            summary: summary,
            genres: genres.join(", "),
            status: "Ongoing",
            chapters: chapters
        };
    };

    Hameln.prototype.parseChapter = async function (chapterPath) {
        var cleanPath = chapterPath.replace(/^\//, "");
        var url = this.site + cleanPath;
        var body = await this.fetchPage(url);
        var $ = (0, cheerio_1.load)(body);

        var parts = [];
        var maegaki = $("#maegaki").html();
        var honbun = $("#honbun").html();
        var atogaki = $("#atogaki").html();

        if (maegaki && maegaki.trim()) {
            parts.push('<div class="maegaki">' + maegaki + "</div><hr>");
        }
        if (honbun && honbun.trim()) {
            parts.push('<div class="honbun">' + honbun + "</div>");
        }
        if (atogaki && atogaki.trim()) {
            parts.push('<hr><div class="atogaki">' + atogaki + "</div>");
        }

        return parts.join("\n") || body;
    };

    Hameln.prototype.searchNovels = async function (searchTerm, pageNo) {
        var url =
            this.site +
            "search/?mode=search&word=" +
            encodeURIComponent(searchTerm) +
            "&page=" +
            pageNo;
        var body = await this.fetchPage(url);
        return this.parseNovels(body);
    };

    return Hameln;
}());

exports.default = new Hameln();
