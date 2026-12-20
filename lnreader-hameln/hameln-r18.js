"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
var cheerio_1 = require("cheerio");
var fetch_1 = require("@libs/fetch");
var filterInputs_1 = require("@libs/filterInputs");

var DEFAULT_COVER = "https://h.syosetu.org/favicon.ico";

var HamelnR18 = /** @class */ (function () {
    function HamelnR18() {
        this.id = "syosetuOrgR18";
        this.name = "ハーメルン R18";
        this.icon = "src/jp/hameln/icon.png";
        this.site = "https://h.syosetu.org/";
        this.version = "1.0.0";
        this.filters = {
            ranking: {
                label: "R18ランキング種類",
                value: "rank_r18_day",
                type: filterInputs_1.FilterTypes.Picker,
                options: [
                    { label: "R18総合 日間", value: "rank_r18_day" },
                    { label: "R18総合 週間", value: "rank_r18_week" },
                    { label: "R18総合 月間", value: "rank_r18_month" },
                    { label: "R18総合 四半期", value: "rank_r18_3month" },
                    { label: "R18総合 年間", value: "rank_r18_year" },
                    { label: "R18総合 累計", value: "rank_r18_total" },
                    { label: "R18二次 日間", value: "rank_r18_2_day" },
                    { label: "R18オリ 日間", value: "rank_r18_ori_day" },
                    { label: "R18新作 日間", value: "rank_r18_new" }
                ]
            }
        };
    }

    HamelnR18.prototype.isChallenge = function (body) {
        return (
            !body ||
            body.indexOf("Just a moment...") !== -1 ||
            body.indexOf("cf-browser-verification") !== -1 ||
            body.indexOf("Enable JavaScript and cookies to continue") !== -1
        );
    };

    HamelnR18.prototype.fetchPage = async function (url) {
        var res = await (0, fetch_1.fetchViaWebview)(url, { timeoutMs: 30000 });
        var body = (res && res.html) || "";
        if (this.isChallenge(body)) {
            throw new Error(
                "Cloudflareの確認画面で止まっています。右上の地球アイコン（WebView）から h.syosetu.org を一度開いて確認を通したあと、再読み込みしてください。"
            );
        }
        if (
            body.indexOf("R18閲覧確認ページ") !== -1 ||
            body.indexOf("あなたは18歳以上ですか？") !== -1
        ) {
            var sep = url.indexOf("?") !== -1 ? "&" : "?";
            var r18Res = await (0, fetch_1.fetchViaWebview)(url + sep + "cookie_set=r18", {
                timeoutMs: 30000
            });
            body = (r18Res && r18Res.html) || "";
            if (this.isChallenge(body)) {
                throw new Error(
                    "Cloudflareの確認画面で止まっています。右上の地球アイコン（WebView）から h.syosetu.org を一度開いて確認を通したあと、再読み込みしてください。"
                );
            }
        }
        return body;
    };

    HamelnR18.prototype.normalizeNovelPath = function (href) {
        return href.replace(/^https?:\/\/(?:h\.)?syosetu\.org\//, "").replace(/^\//, "");
    };

    HamelnR18.prototype.parseNovels = function (html) {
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

    HamelnR18.prototype.popularNovels = async function (pageNo, options) {
        if (pageNo > 1) return [];
        var filters = options && options.filters;
        var mode = (filters && filters.ranking && filters.ranking.value) || "rank_r18_day";
        var url = this.site + "?mode=" + mode + "&cookie_set=r18";
        var body = await this.fetchPage(url);
        return this.parseNovels(body);
    };

    HamelnR18.prototype.parseNovel = async function (novelPath) {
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

    HamelnR18.prototype.parseChapter = async function (chapterPath) {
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

    HamelnR18.prototype.searchNovels = async function (searchTerm, pageNo) {
        var url =
            this.site +
            "search/?mode=search_r18&word=" +
            encodeURIComponent(searchTerm) +
            "&page=" +
            pageNo;
        var body = await this.fetchPage(url);
        return this.parseNovels(body);
    };

    return HamelnR18;
}());

exports.default = new HamelnR18();
