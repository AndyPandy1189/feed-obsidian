import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverFeedLinksFromHtml, parseFeedDocument } from '../src/services/feedParser.ts';
import { generateOpml, parseOpml } from '../src/services/opml.ts';
import {
	estimateReadingTimeMinutes,
	formatReadingTime,
	htmlToMarkdown,
} from '../src/services/htmlUtils.ts';
import { FeedFolder, FeedSubscription } from '../src/types.ts';

test('parseFeedDocument parses RSS 2.0 with CDATA, undeclared media namespace, and sanitizes scripts', () => {
	const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Test &amp; Tech</title>
    <link>https://tech.example.com</link>
    <description>Great engineering posts</description>
    <item>
      <title><![CDATA[Hello <World>]]></title>
      <link>/posts/hello-world</link>
      <guid>post-1</guid>
      <dc:creator>Jane Doe</dc:creator>
      <pubDate>Mon, 10 Nov 2026 12:00:00 GMT</pubDate>
      <media:thumbnail url="https://cdn.example.com/thumb.jpg" />
      <content:encoded><![CDATA[<p>Body text</p><script>alert('xss')</script><img src="https://pixel.wp.com/b.gif" width="1" height="1" />]]></content:encoded>
      <category>Engineering</category>
    </item>
  </channel>
</rss>`;

	const parsed = parseFeedDocument(rssXml, 'https://tech.example.com/rss.xml');
	assert.equal(parsed.title, 'Test & Tech');
	assert.equal(parsed.items.length, 1);
	const item = parsed.items[0];
	assert.equal(item.title, 'Hello');
	assert.equal(item.link, 'https://tech.example.com/posts/hello-world');
	assert.equal(item.author, 'Jane Doe');
	assert.equal(item.imageUrl, 'https://cdn.example.com/thumb.jpg');
	assert.ok(!item.contentHtml.includes('<script'));
	assert.deepEqual(item.categories, ['Engineering']);
});

test('parseFeedDocument parses Atom 1.0 feed', () => {
	const atomXml = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Atom Feed</title>
  <link href="https://atom.example.com/" rel="alternate" />
  <entry>
    <id>tag:atom.example.com,2026:1</id>
    <title>First Entry</title>
    <link href="/entries/1" rel="alternate" />
    <published>2026-11-20T09:30:00Z</published>
    <author><name>Alex</name></author>
    <summary>Short summary here</summary>
    <content type="html">&lt;p&gt;Full &lt;strong&gt;Atom&lt;/strong&gt; content&lt;/p&gt;</content>
    <category term="Design" />
  </entry>
</feed>`;

	const parsed = parseFeedDocument(atomXml, 'https://atom.example.com/feed.atom');
	assert.equal(parsed.title, 'Atom Feed');
	assert.equal(parsed.items.length, 1);
	assert.equal(parsed.items[0].title, 'First Entry');
	assert.equal(parsed.items[0].link, 'https://atom.example.com/entries/1');
	assert.equal(parsed.items[0].author, 'Alex');
	assert.ok(parsed.items[0].contentHtml.includes('<strong>Atom</strong>'));
});

test('parseFeedDocument parses JSON Feed 1.1', () => {
	const jsonFeed = JSON.stringify({
		version: 'https://jsonfeed.org/version/1.1',
		title: 'JSON Blog',
		home_page_url: 'https://jsonblog.dev',
		items: [
			{
				id: '42',
				url: 'https://jsonblog.dev/42',
				title: 'JSON Feeds Rule',
				content_html: '<p>Clean JSON feed post.</p>',
				image: 'https://jsonblog.dev/img/42.png',
				date_published: '2026-11-25T15:00:00Z',
				authors: [{ name: 'Sam' }],
				tags: ['rss', 'json'],
			},
		],
	});

	const parsed = parseFeedDocument(jsonFeed, 'https://jsonblog.dev/feed.json');
	assert.equal(parsed.title, 'JSON Blog');
	assert.equal(parsed.items.length, 1);
	assert.equal(parsed.items[0].author, 'Sam');
	assert.equal(parsed.items[0].imageUrl, 'https://jsonblog.dev/img/42.png');
	assert.deepEqual(parsed.items[0].categories, ['rss', 'json']);
});

test('discoverFeedLinksFromHtml finds alternate RSS and Atom links', () => {
	const html = `<!doctype html>
<html>
<head>
  <link rel="stylesheet" href="/app.css" />
  <link rel="alternate" type="application/rss+xml" title="Main RSS" href="/rss.xml" />
  <link rel="alternate" type="application/atom+xml" title="Atom" href="https://example.org/atom.xml" />
</head>
<body>Hi</body>
</html>`;

	const links = discoverFeedLinksFromHtml(html, 'https://example.org/blog/');
	assert.equal(links.length, 2);
	assert.equal(links[0].url, 'https://example.org/rss.xml');
	assert.equal(links[1].url, 'https://example.org/atom.xml');
});

test('OPML round-trip preserves folders and uncategorized feeds', () => {
	const now = Date.now();
	const folders: FeedFolder[] = [
		{ id: 'f1', name: 'News & Tech', createdAt: now, updatedAt: now },
	];
	const feeds: FeedSubscription[] = [
		{ id: 's1', url: 'https://site1.com/rss', siteUrl: 'https://site1.com', title: 'Site One', folderId: 'f1', createdAt: now, updatedAt: now },
		{ id: 's2', url: 'https://site2.com/atom', title: 'Site Two', folderId: null, createdAt: now, updatedAt: now },
	];

	const xml = generateOpml(folders, feeds);
	const parsed = parseOpml(xml);
	assert.equal(parsed.length, 2);
	const one = parsed.find((e) => e.url === 'https://site1.com/rss');
	const two = parsed.find((e) => e.url === 'https://site2.com/atom');
	assert.equal(one?.folderName, 'News & Tech');
	assert.equal(two?.folderName, null);
});

test('htmlToMarkdown converts headings, links, bold, lists, and code', () => {
	const md = htmlToMarkdown(
		'<h2>Heading</h2><p>Hello <strong>world</strong> with a <a href="https://example.com">link</a>.</p><ul><li>One</li><li>Two</li></ul>',
		'https://example.com'
	);
	assert.ok(md.includes('## Heading'));
	assert.ok(md.includes('**world**'));
	assert.ok(md.includes('[link](https://example.com/)'));
	assert.ok(md.includes('- One'));
	assert.ok(md.includes('- Two'));
});

test('estimateReadingTimeMinutes calculates reading time at 240 WPM', () => {
	const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');

	assert.equal(estimateReadingTimeMinutes('', ''), 0);
	assert.equal(formatReadingTime(0), '');
	assert.equal(estimateReadingTimeMinutes(`<p>${words(120)}</p>`), 1);
	assert.equal(estimateReadingTimeMinutes(`<p>${words(240)}</p>`), 1);
	assert.equal(estimateReadingTimeMinutes(`<p>${words(241)}</p>`), 2);
	assert.equal(estimateReadingTimeMinutes(`<p>${words(720)}</p>`), 3);
	assert.equal(formatReadingTime(estimateReadingTimeMinutes(`<p>${words(720)}</p>`)), '3 min read');
	// Falls back to summary when contentHtml is empty
	assert.equal(estimateReadingTimeMinutes('', words(480)), 2);
});
